#!/usr/bin/env node
/**
 * render-agent.js — the in-container agent for a Render.com virtual computer.
 *
 * Render exposes exactly one HTTP port per service, so every channel of the
 * webtop virtual computer is multiplexed through this single HTTP server on
 * `$PORT`:
 *
 *   - `/`            — reverse proxy to the webtop desktop UI on 127.0.0.1:3000
 *                     (plain HTTP and WebSocket upgrades — Selkies streams
 *                     over websockets, so this is the desktop stream).
 *   - `/healthz`     — `{ ok: true }`
 *   - `/exec`        — run a shell command in /workspace
 *   - `/screenshot`  — whole-desktop JPEG (scrot + ImageMagick)
 *   - `/input`       — xdotool desktop input (click/drag/type/key)
 *   - `/windows`     — list open desktop windows
 *   - `/window`      — manage a window (focus/close/move/resize/maximize/…)
 *   - `/cdp`         — WebSocket proxy to the Chromium CDP endpoint
 *   - `/cdp/json/*`  — HTTP proxy for CDP discovery endpoints
 *   - `/files/*`     — read/write/list/delete files under /workspace
 *   - `/browser/ensure` — idempotently start Chromium + socat inside the container
 *
 * Zero dependencies — Node built-ins only (the webtop Alpine image has
 * `nodejs` available via apk). The Chromium CDP discovery URL is rewritten
 * here: the client cannot reach 127.0.0.1 inside the container, so the agent
 * resolves the browser WebSocket path and bridges the client's `/cdp`
 * upgrade to it.
 *
 * @packageDocumentation
 */

const http = require('node:http')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const PORT = Number(process.env.PORT || 10000)
const WEBTOP = 3000
const CDP_BRIDGE = 9223 // socat → 127.0.0.1:9222 (Chromium)
const WORKSPACE = process.env.ASTRA_AGENT_WORKSPACE || '/workspace'
const DISPLAY = ':1'

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' }

// ─── helpers ────────────────────────────────────────────────────────────────

function sendJson(res, status, body) {
  const data = JSON.stringify(body)
  res.writeHead(status, JSON_HEADERS)
  res.end(data)
}

function sendText(res, status, text, contentType) {
  res.writeHead(status, { 'content-type': contentType || 'text/plain; charset=utf-8' })
  res.end(text)
}

function readBody(req, limit = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function readJson(req) {
  const raw = await readBody(req)
  if (!raw.trim()) return {}
  try {
    return JSON.parse(raw)
  } catch {
    const err = new Error('invalid JSON body')
    err.status = 400
    throw err
  }
}

/** Shell command with combined output; never rejects (returns exit info). */
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      env: { ...process.env, DISPLAY: opts.display ?? DISPLAY },
      cwd: opts.cwd || WORKSPACE,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (d) => (output += d))
    child.stderr.on('data', (d) => (output += d))
    let settled = false
    const timer =
      opts.timeoutMs == null
        ? null
        : setTimeout(() => {
            if (settled) return
            settled = true
            child.kill('SIGKILL')
            resolve({ output: `${output}\n[timed out]`, exitCode: 124, timedOut: true })
          }, opts.timeoutMs)
    child.on('error', (err) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve({ output: String(err.message), exitCode: 127, timedOut: false })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve({ output, exitCode: code ?? 1, timedOut: false })
    })
  })
}

/** Ensure /workspace exists (the disk may mount lazily). */
function ensureWorkspace() {
  fs.mkdirSync(WORKSPACE, { recursive: true })
}

/** Resolve a workspace-relative path, rejecting any traversal outside it. */
function wsPath(rel) {
  if (typeof rel !== 'string') return null
  const base = path.resolve(WORKSPACE)
  const joined = path.resolve(base, `.${rel.startsWith('/') ? rel : `/${rel}`}`)
  if (joined !== base && !joined.startsWith(`${base}${path.sep}`)) return null
  return joined
}

/** GET a small JSON from an http endpoint; returns null on any failure. */
function httpJson(port, urlPath, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, timeout: timeoutMs }, (res) => {
      let data = ''
      res.on('data', (d) => (data += d))
      res.on('end', () => {
        try {
          resolve(JSON.parse(data))
        } catch {
          resolve(null)
        }
      })
    })
    req.on('timeout', () => {
      req.destroy()
      resolve(null)
    })
    req.on('error', () => resolve(null))
  })
}

/** Whether Chromium CDP answers through the socat bridge. */
async function cdpReady() {
  const version = await httpJson(CDP_BRIDGE, '/json/version', 2000)
  return Boolean(version?.webSocketDebuggerUrl)
}

/** Whether the X server on :1 is up. */
async function xReady() {
  const probe = await run('sh', ['-c', 'xdotool getdisplaygeometry >/dev/null 2>&1'], {
    display: DISPLAY,
  })
  return probe.exitCode === 0
}

// ─── window / input helpers (xdotool on the visible desktop) ────────────────

const KEY_MAP = {
  Enter: 'Return',
  Escape: 'Escape',
  Tab: 'Tab',
  Backspace: 'BackSpace',
  Delete: 'Delete',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Home: 'Home',
  End: 'End',
  PageUp: 'Page_Up',
  PageDown: 'Page_Down',
}

/** List desktop windows: [{ id, title, geometry: { x, y, width, height } }]. */
async function listWindows() {
  const { output, exitCode } = await run(
    'sh',
    [
      '-c',
      `DISPLAY=${DISPLAY} xdotool search --onlyvisible --name '' 2>/dev/null | while read id; do
        title=$(xdotool getwindowname "$id" 2>/dev/null)
        geom=$(xdotool getwindowgeometry --shell "$id" 2>/dev/null | awk -F= '/^(X|Y|WIDTH|HEIGHT)=/{printf "%s ", $2}')
        [ -n "$title" ] && echo "$id|$title|$geom"
      done; true`,
    ],
    { cwd: '/' },
  )
  if (exitCode !== 0) throw new Error(`window list failed: ${output.slice(0, 200)}`)
  const windows = []
  for (const line of output.trim().split('\n')) {
    const [id, title, geom] = line.split('|')
    if (!id || !title) continue
    const coords = (geom ?? '').trim().split(/\s+/).map(Number)
    windows.push({
      id: Number(id),
      title,
      geometry: {
        x: coords[0] || 0,
        y: coords[1] || 0,
        width: coords[2] || 0,
        height: coords[3] || 0,
      },
    })
  }
  return windows.filter((win) => win.geometry.width > 10 && win.geometry.height > 10)
}

/** Resolve a target (numeric window id or title substring) to a window id. */
async function resolveWindow(target, windows) {
  const list = windows ?? (await listWindows())
  const win =
    list.find((w) => String(w.id) === target) ??
    list.find((w) => w.title.toLowerCase().includes(String(target).toLowerCase()))
  return win ?? null
}

// ─── CDP WebSocket proxy ─────────────────────────────────────────────────────

/**
 * Forward an upgrade request to a WebSocket URL inside the container,
 * answering the original client socket. The client's own handshake headers
 * are preserved (including Sec-WebSocket-Key) so its computed accept value
 * matches what the upstream returns.
 */
function bridgeUpgrade(clientReq, clientSocket, upstreamUrl, clientHead) {
  const u = new URL(upstreamUrl)
  const headers = {
    host: `${u.hostname}:${u.port}`,
    upgrade: clientReq.headers.upgrade || 'websocket',
    connection: clientReq.headers.connection || 'Upgrade',
    'sec-websocket-key': clientReq.headers['sec-websocket-key'],
    'sec-websocket-version': clientReq.headers['sec-websocket-version'] || '13',
  }
  if (clientReq.headers['sec-websocket-protocol']) {
    headers['sec-websocket-protocol'] = clientReq.headers['sec-websocket-protocol']
  }
  if (clientReq.headers['sec-websocket-extensions']) {
    headers['sec-websocket-extensions'] = clientReq.headers['sec-websocket-extensions']
  }
  const innerReq = http.request(
    {
      host: u.hostname,
      port: Number(u.port) || 80,
      method: 'GET',
      path: `${u.pathname}${u.search}`,
      headers,
    },
    (res) => {
      // Non-101 answer (e.g. 404) — relay to the client and close.
      clientSocket.write(`HTTP/1.1 ${res.statusCode} ${res.statusMessage}\r\n`)
      clientSocket.write('Connection: close\r\n\r\n')
      clientSocket.destroy()
      res.resume()
    },
  )
  innerReq.on('upgrade', (_res, upstreamSocket, upstreamHead) => {
    clientSocket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        `Upgrade: ${_res.headers.upgrade || 'websocket'}\r\n` +
        `Connection: ${_res.headers.connection || 'Upgrade'}\r\n` +
        `Sec-WebSocket-Accept: ${_res.headers['sec-websocket-accept']}\r\n\r\n`,
    )
    if (upstreamHead && upstreamHead.length > 0) clientSocket.write(upstreamHead)
    upstreamSocket.pipe(clientSocket)
    clientSocket.pipe(upstreamSocket)
    upstreamSocket.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstreamSocket.destroy())
  })
  innerReq.on('error', () => {
    clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
    clientSocket.destroy()
  })
  // Any buffered bytes the client sent alongside the upgrade.
  if (clientHead && clientHead.length > 0) innerReq.write(clientHead)
  innerReq.end()
}

/** Resolve the browser-level CDP WebSocket URL, retrying while Chromium boots. */
async function resolveCdpWsUrl(timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const version = await httpJson(CDP_BRIDGE, '/json/version', 2000)
    if (version?.webSocketDebuggerUrl) return version.webSocketDebuggerUrl
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  throw new Error(`CDP websocket did not become ready within ${timeoutMs / 1000}s`)
}

// ─── webtop reverse proxy ────────────────────────────────────────────────────

function proxyToWebtop(clientReq, clientRes, clientSocket, head) {
  const target = { host: '127.0.0.1', port: WEBTOP }
  if (clientSocket) {
    // WebSocket upgrade to the desktop UI (Selkies uses many ws paths).
    bridgeUpgrade(clientReq, clientSocket, `ws://127.0.0.1:${WEBTOP}${clientReq.url}`, head)
    return
  }
  const upstream = http.request(
    {
      host: target.host,
      port: target.port,
      method: clientReq.method,
      path: clientReq.url,
      headers: { ...clientReq.headers, host: `127.0.0.1:${WEBTOP}` },
    },
    (res) => {
      clientRes.writeHead(res.statusCode, res.headers)
      res.pipe(clientRes)
    },
  )
  upstream.on('error', () => {
    if (!clientRes.headersSent) {
      sendText(clientRes, 502, 'webtop desktop is not up yet')
    } else {
      clientRes.destroy()
    }
  })
  clientReq.pipe(upstream)
}

// ─── route handlers ──────────────────────────────────────────────────────────

async function handleExec(res, body) {
  if (typeof body.command !== 'string' || body.command.length === 0) {
    return sendJson(res, 400, { error: 'command is required' })
  }
  ensureWorkspace()
  const timeoutMs =
    typeof body.timeoutMs === 'number' && body.timeoutMs > 0
      ? Math.min(body.timeoutMs, 300_000)
      : 120_000
  const result = await run('/bin/sh', ['-c', body.command], { timeoutMs, display: DISPLAY })
  sendJson(res, 200, { output: result.output, exitCode: result.exitCode })
}

async function handleScreenshot(res) {
  const name = `/tmp/screen-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const png = `${name}.png`
  const jpg = `${name}.jpg`
  const shot = await run(
    'sh',
    [
      '-c',
      `DISPLAY=${DISPLAY} scrot -o ${png} 2>/dev/null && convert ${png} -resize '1024x640>' -strip -quality 45 ${jpg} && rm -f ${png}`,
    ],
    { cwd: '/' },
  )
  if (shot.exitCode !== 0) {
    return sendText(res, 500, `desktop screenshot failed: ${shot.output.slice(0, 300)}`)
  }
  try {
    const data = fs.readFileSync(jpg)
    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' })
    res.end(data)
  } catch (err) {
    sendText(res, 500, `desktop screenshot failed: ${err.message}`)
  } finally {
    fs.rmSync(jpg, { force: true })
  }
}

async function handleInput(res, body) {
  const kind = body.kind
  if (kind === 'click') {
    const button = body.button === 'right' ? 3 : 1
    const r = await run('sh', [
      '-c',
      `DISPLAY=${DISPLAY} xdotool mousemove --sync ${Number(body.x) || 0} ${Number(body.y) || 0} click ${button}`,
    ])
    if (r.exitCode !== 0) return sendText(res, 500, `click failed: ${r.output.slice(0, 200)}`)
    return sendJson(res, 200, { result: `clicked ${body.x},${body.y}` })
  }
  if (kind === 'drag') {
    const r = await run('sh', [
      '-c',
      `DISPLAY=${DISPLAY} xdotool mousemove --sync ${Number(body.fromX) || 0} ${Number(body.fromY) || 0} mousedown 1 mousemove --sync ${Number(body.toX) || 0} ${Number(body.toY) || 0} mouseup 1`,
    ])
    if (r.exitCode !== 0) return sendText(res, 500, `drag failed: ${r.output.slice(0, 200)}`)
    return sendJson(res, 200, {
      result: `dragged ${body.fromX},${body.fromY} → ${body.toX},${body.toY}`,
    })
  }
  if (kind === 'type') {
    if (typeof body.text !== 'string') return sendJson(res, 400, { error: 'text is required' })
    // Escape through stdin instead of argv so any text works.
    const child = spawn('sh', ['-c', `DISPLAY=${DISPLAY} xdotool type --delay 20 --file -`], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    child.on('close', (code) => {
      if (code !== 0) return sendText(res, 500, `typing failed: ${out.slice(0, 200)}`)
      sendJson(res, 200, { result: `typed ${body.text.length} characters` })
    })
    child.stdin.end(body.text)
    return
  }
  if (kind === 'key') {
    if (typeof body.key !== 'string' || !body.key) {
      return sendJson(res, 400, { error: 'key is required' })
    }
    const xkey = KEY_MAP[body.key] ?? body.key
    const r = await run('sh', ['-c', `DISPLAY=${DISPLAY} xdotool key --clearmodifiers ${xkey}`])
    if (r.exitCode !== 0) return sendText(res, 500, `key press failed: ${r.output.slice(0, 200)}`)
    return sendJson(res, 200, { result: `pressed ${body.key}` })
  }
  sendJson(res, 400, { error: `unknown input kind: ${kind}` })
}

async function handleWindows(res) {
  try {
    const windows = await listWindows()
    sendJson(res, 200, { windows })
  } catch (err) {
    sendText(res, 500, String(err.message))
  }
}

async function handleWindow(res, body) {
  const action = body.action
  const target = body.id != null ? String(body.id) : body.target
  try {
    if (action === 'open') {
      const app = body.app ?? 'terminal'
      if (app === 'terminal') {
        const r = await run('sh', [
          '-c',
          `DISPLAY=${DISPLAY} nohup xfce4-terminal --working-directory ${WORKSPACE} --title terminal >/dev/null 2>&1 &`,
        ])
        if (r.exitCode !== 0)
          return sendText(res, 500, `failed to open terminal: ${r.output.slice(0, 200)}`)
        return sendJson(res, 200, { result: 'opened a terminal window in /workspace' })
      }
      if (app === 'files') {
        const r = await run('sh', [
          '-c',
          `DISPLAY=${DISPLAY} nohup thunar ${WORKSPACE} >/dev/null 2>&1 &`,
        ])
        if (r.exitCode !== 0)
          return sendText(res, 500, `failed to open file manager: ${r.output.slice(0, 200)}`)
        return sendJson(res, 200, { result: 'opened the file manager in /workspace' })
      }
      if (app === 'browser') {
        const url = String(body.url ?? 'about:blank').replace(/'/g, '')
        const r = await run('sh', [
          '-c',
          `DISPLAY=${DISPLAY} nohup chromium --no-sandbox --disable-dev-shm-usage --disable-gpu --user-data-dir=${WORKSPACE}/.browser-profile --no-first-run --no-default-browser-check --disable-infobars --disable-blink-features=AutomationControlled --window-size=1280,800 '${url}' >/dev/null 2>&1 &`,
        ])
        if (r.exitCode !== 0)
          return sendText(res, 500, `failed to open browser: ${r.output.slice(0, 200)}`)
        return sendJson(res, 200, { result: `opened a browser window at ${url}` })
      }
      return sendJson(res, 400, { error: `unknown app: ${app}` })
    }
    if (action === 'list') return sendJson(res, 200, { windows: await listWindows() })
    if (target == null)
      return sendJson(res, 400, { error: 'target (window id or title) is required' })
    const win = await resolveWindow(target)
    if (!win) return sendJson(res, 200, { result: `no open window matches "${target}"` })
    switch (action) {
      case 'focus': {
        const r = await run('sh', [
          '-c',
          `DISPLAY=${DISPLAY} xdotool windowactivate --sync ${win.id}`,
        ])
        return sendJson(res, r.exitCode === 0 ? 200 : 500, {
          result:
            r.exitCode === 0
              ? `focused "${win.title.slice(0, 60)}"`
              : `focus failed: ${r.output.slice(0, 200)}`,
        })
      }
      case 'close': {
        const r = await run('sh', [
          '-c',
          `DISPLAY=${DISPLAY} xdotool windowclose ${win.id} || xdotool windowkill ${win.id}`,
        ])
        return sendJson(res, r.exitCode === 0 ? 200 : 500, {
          result:
            r.exitCode === 0
              ? `closed "${win.title.slice(0, 60)}"`
              : `close failed: ${r.output.slice(0, 200)}`,
        })
      }
      case 'move': {
        const r = await run('sh', [
          '-c',
          `DISPLAY=${DISPLAY} xdotool windowmove ${win.id} ${Number(body.x) || 0} ${Number(body.y) || 0}`,
        ])
        return sendJson(res, r.exitCode === 0 ? 200 : 500, {
          result:
            r.exitCode === 0
              ? `moved "${win.title.slice(0, 40)}" to ${body.x},${body.y}`
              : r.output.slice(0, 200),
        })
      }
      case 'resize': {
        const r = await run('sh', [
          '-c',
          `DISPLAY=${DISPLAY} xdotool windowsize ${win.id} ${Number(body.width) || 100} ${Number(body.height) || 100}`,
        ])
        return sendJson(res, r.exitCode === 0 ? 200 : 500, {
          result:
            r.exitCode === 0
              ? `resized "${win.title.slice(0, 40)}" to ${body.width}x${body.height}`
              : r.output.slice(0, 200),
        })
      }
      case 'maximize':
      case 'minimize': {
        const prop = action === 'maximize' ? '1' : '0'
        const r = await run('sh', [
          '-c',
          `DISPLAY=${DISPLAY} /lsiopy/bin/python3 -c "
import Xlib.display, Xlib.X, Xlib.protocol.event
try:
    disp = Xlib.display.Display('${DISPLAY}')
    root = disp.screen().root
    ev = Xlib.protocol.event.ClientMessage(
        window=${win.id},
        client_type=disp.intern_atom('_NET_WM_STATE'),
        data=(32, [${prop}, disp.intern_atom('_NET_WM_STATE_MAXIMIZED_HORZ'), disp.intern_atom('_NET_WM_STATE_MAXIMIZED_VERT'), 1, 0])
    )
    root.send_event(ev, event_mask=Xlib.X.SubstructureRedirectMask | Xlib.X.SubstructureNotifyMask)
    disp.flush()
except Exception as e:
    import sys; print(e, file=sys.stderr); sys.exit(1)
"`,
        ])
        return sendJson(res, r.exitCode === 0 ? 200 : 500, {
          result:
            r.exitCode === 0
              ? `${action}d "${win.title.slice(0, 40)}"`
              : `failed to ${action}: ${r.output.slice(0, 200)}`,
        })
      }
      default:
        return sendJson(res, 400, { error: `unknown window action: ${action}` })
    }
  } catch (err) {
    return sendText(res, 500, String(err.message))
  }
}

async function handleFiles(res, req, method) {
  const url = new URL(req.url, 'http://localhost')
  const body = ['read', 'write', 'delete'].includes(method) ? await readJson(req) : {}
  const rel = method === 'list' ? (url.searchParams.get('path') ?? '') : body.path
  const resolved = wsPath(rel)
  if (!resolved) return sendJson(res, 400, { error: 'path must stay inside /workspace' })
  try {
    if (method === 'read') {
      const content = fs.readFileSync(resolved, 'utf8')
      return sendText(res, 200, content)
    }
    if (method === 'write') {
      if (typeof body.content !== 'string')
        return sendJson(res, 400, { error: 'content is required' })
      fs.mkdirSync(path.dirname(resolved), { recursive: true })
      fs.writeFileSync(resolved, body.content, 'utf8')
      return sendJson(res, 200, { ok: true })
    }
    if (method === 'delete') {
      fs.rmSync(resolved, { recursive: true, force: true })
      return sendJson(res, 200, { ok: true })
    }
    // list
    if (!fs.existsSync(resolved)) return sendJson(res, 200, { files: [] })
    const st = fs.statSync(resolved)
    if (!st.isDirectory()) return sendJson(res, 200, { files: [] })
    const files = fs
      .readdirSync(resolved, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith('.') && entry.name !== 'browser-profile')
      .map((entry) => {
        const full = path.join(resolved, entry.name)
        let size = 0
        try {
          size = entry.isDirectory() ? 0 : fs.statSync(full).size
        } catch {
          size = 0
        }
        const name = entry.name
        const relPrefix = rel.replace(/^\/+/, '')
        return {
          name,
          path: relPrefix ? `${relPrefix}/${name}` : name,
          isDir: entry.isDirectory(),
          size,
        }
      })
      .sort((a, b) => a.name.localeCompare(b.name))
    return sendJson(res, 200, { files })
  } catch (err) {
    return sendText(res, 500, String(err.message))
  }
}

/** Idempotently ensure Chromium (CDP on 9222 → socat bridge on 9223) runs. */
async function handleBrowserEnsure(res) {
  const reply = async () => {
    if (await cdpReady()) return sendJson(res, 200, { ok: true, ready: true })
    // Chromium may still be booting — poll briefly so callers don't retry.
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1000))
      if (await cdpReady()) return sendJson(res, 200, { ok: true, ready: true })
    }
    return sendJson(res, 503, { ok: false, ready: false, error: 'chromium CDP not ready' })
  }
  try {
    if (await cdpReady()) return reply()
    // Wait for the X server first — Chromium needs a live DISPLAY to start.
    const xDeadline = Date.now() + 60_000
    while (Date.now() < xDeadline) {
      if (await xReady()) break
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
    const profile = '/config/chromium-profile'
    fs.mkdirSync(profile, { recursive: true })
    await run('sh', [
      '-c',
      `rm -f ${profile}/Singleton* 2>/dev/null; pkill -f remote-debugging-port 2>/dev/null; pkill -f 'socat.*9223' 2>/dev/null; sleep 1; true`,
    ])
    await run(
      'sh',
      [
        '-c',
        `DISPLAY=${DISPLAY} nohup chromium --no-sandbox --disable-dev-shm-usage --disable-gpu --user-data-dir=${profile} ` +
          `--no-first-run --no-default-browser-check --remote-debugging-port=9222 ` +
          `--remote-allow-origins='*' --noerrdialogs --disable-session-crashed-bubble ` +
          `--hide-crash-restore-bubble --disable-features=SessionRestore --disable-infobars ` +
          `--disable-blink-features=AutomationControlled ` +
          `--start-maximized about:blank ` +
          `>/tmp/chromium.log 2>&1 &`,
      ],
      { cwd: '/' },
    )
    await run('sh', [
      '-c',
      `nohup socat TCP-LISTEN:9223,fork,bind=0.0.0.0 TCP:127.0.0.1:9222 >/dev/null 2>&1 &`,
    ])
    // Wait for CDP to answer (first launch warms the profile).
    const deadline = Date.now() + 90_000
    while (Date.now() < deadline) {
      if (await cdpReady()) return sendJson(res, 200, { ok: true, ready: true })
      await new Promise((resolve) => setTimeout(resolve, 1500))
    }
    const log = await run('sh', ['-c', 'tail -5 /tmp/chromium.log 2>/dev/null'], { cwd: '/' })
    return sendJson(res, 503, {
      ok: false,
      ready: false,
      error: `chromium did not start: ${log.output.slice(0, 300)}`,
    })
  } catch (err) {
    return sendText(res, 500, String(err.message))
  }
}

// ─── server ──────────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url ?? '/').split('?')[0] ?? '/'
  try {
    if (req.method === 'GET' && urlPath === '/healthz') {
      return sendJson(res, 200, { ok: true })
    }
    if (req.method === 'GET' && urlPath === '/screenshot') {
      return await handleScreenshot(res)
    }
    if (req.method === 'GET' && urlPath === '/windows') {
      return await handleWindows(res)
    }
    if (req.method === 'GET' && urlPath === '/files/list') {
      return await handleFiles(res, req, 'list')
    }
    if (urlPath.startsWith('/cdp/json/')) {
      // HTTP proxy: CDP discovery endpoints (version, list, …).
      const targetPath = urlPath.slice('/cdp'.length)
      const upstream = http.get(
        { host: '127.0.0.1', port: CDP_BRIDGE, path: targetPath },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers)
          upRes.pipe(res)
        },
      )
      upstream.on('error', () => sendText(res, 502, 'chromium CDP is not up yet'))
      return
    }
    if (req.method === 'POST' && urlPath === '/exec') {
      return await handleExec(res, await readJson(req))
    }
    if (req.method === 'POST' && urlPath === '/input') {
      return await handleInput(res, await readJson(req))
    }
    if (req.method === 'POST' && urlPath === '/window') {
      return await handleWindow(res, await readJson(req))
    }
    if (
      req.method === 'POST' &&
      (urlPath === '/files/read' || urlPath === '/files/write' || urlPath === '/files/delete')
    ) {
      return await handleFiles(res, req, urlPath.split('/').pop())
    }
    if (req.method === 'POST' && urlPath === '/browser/ensure') {
      return await handleBrowserEnsure(res)
    }
    // Everything else is the webtop desktop UI.
    return proxyToWebtop(req, res)
  } catch (err) {
    const status = err?.status ?? 500
    if (!res.headersSent) {
      sendJson(res, status, { error: err instanceof Error ? err.message : String(err) })
    } else {
      res.destroy()
    }
  }
})

// WebSocket upgrades: CDP at /cdp, everything else goes to the webtop UI.
server.on('upgrade', (req, socket, head) => {
  const urlPath = (req.url ?? '/').split('?')[0] ?? '/'
  if (urlPath === '/cdp') {
    resolveCdpWsUrl()
      .then((wsUrl) => bridgeUpgrade(req, socket, wsUrl, head))
      .catch(() => {
        socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
        socket.destroy()
      })
    return
  }
  proxyToWebtop(req, null, socket, head)
})

ensureWorkspace()
server.listen(PORT, '0.0.0.0', () => {
  console.log(`[render-agent] listening on ${PORT}`)
})
server.on('error', (err) => {
  console.error('[render-agent] server error:', err)
  process.exit(1)
})
