/**
 * dsh-remote-access — password-protected remote access gateway for the
 * DeepSeek Harness WebUI.
 *
 * The plugin starts a small HTTP reverse proxy that listens on a configurable
 * remote interface/port. Every request must first pass a password check
 * (login cookie or HTTP Basic auth); authenticated traffic is then forwarded
 * to the local DSH web server. The proxy rewrites Host/Origin to the local
 * loopback authority so DSH's existing /api browser-trust fence accepts the
 * proxied requests while the DSH server itself stays bound to 127.0.0.1.
 *
 * The plugin exposes a "Remote" settings section in the DSH WebUI so users can
 * change the password, remote port, and enabled flag without editing YAML.
 */

import { createServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { createDecipheriv, createCipheriv, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings'

/** Stable Cordis plugin name. */
export const name = 'dsh-remote-access'

/** Services required before the remote gateway can learn the local DSH port. */
export const inject = ['webServer']

/** Settings namespace shared with the browser half. */
const REMOTE_SETTINGS_NS = settingsNamespace('dsh-remote-access')

/** Plugin configuration. */
export interface Config {
  /** Set false to load the plugin without opening a remote gateway. */
  enabled: boolean
  /** Interface the remote gateway binds to. Use 0.0.0.0 for all interfaces. */
  remoteHost: string
  /** Port the remote gateway listens on. */
  remotePort: number
  /** DSH web server host to forward to. */
  targetHost: string
  /** DSH web server port; 0 means use the active webServer service port. */
  targetPort: number
  /** Password required to access the WebUI. Must be non-empty when enabled. */
  password: string
  /** Whether the login page requires a CAPTCHA. */
  enableCaptcha: boolean
  /** Maximum failed login attempts per IP in a rolling 24-hour window. */
  maxAttemptsPerDay: number
  /** Maximum failed login attempts per IP in a rolling 5-hour window. */
  maxAttemptsPer5h: number
  /** Lifetime of one login session cookie. */
  sessionTtlMs: number
  /** Maximum number of concurrent in-memory sessions. */
  maxSessions: number
  /** Page title shown on the login screen. */
  title: string
}

export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  remoteHost: z.string().default('0.0.0.0'),
  remotePort: z.natural().max(65535).default(3081),
  targetHost: z.string().default('127.0.0.1'),
  targetPort: z.natural().max(65535).default(0),
  password: z.string().default(''),
  enableCaptcha: z.boolean().default(false),
  maxAttemptsPerDay: z.natural().min(1).default(20),
  maxAttemptsPer5h: z.natural().min(1).default(10),
  sessionTtlMs: z.natural().min(60_000).default(7 * 24 * 60 * 60 * 1000),
  maxSessions: z.natural().min(1).default(100),
  title: z.string().default('DeepSeek Harness Remote Access'),
})

/** Structural type for the subset of webServer used to register plugin routes. */
interface WebServerLike {
  register(route: {
    kind: 'exact'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

const COOKIE_NAME = 'dsh_remote_access'

interface Authenticator {
  isAuthorized(req: IncomingMessage): boolean
  isPasswordUsable(): boolean
  verifyPassword(candidate: string): boolean
  createSession(): string
  destroySession(token: string | undefined): void
  renderLogin(returnTo: string, error?: string, captcha?: CaptchaInfo): string
}

/** One generated CAPTCHA challenge presented on the login page. */
interface CaptchaInfo {
  id: string
  question: string
}

/** Per-IP failed-login rate limiting. */
interface LoginGuard {
  isAllowed(ip: string): boolean
  recordFailure(ip: string): void
}

/** One-time CAPTCHA challenges. */
interface CaptchaStore {
  create(): CaptchaInfo
  verify(id: string, answer: string): boolean
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

const ENC_PREFIX = 'enc:v1:'

function resolveDshHome(): string {
  return process.env.DSH_HOME && process.env.DSH_HOME.length > 0 ? process.env.DSH_HOME : join(homedir(), '.dsh')
}

function getOrCreateEncryptionKey(): Buffer {
  const dir = resolveDshHome()
  const keyPath = join(dir, '.dsh-remote-access.key')
  if (existsSync(keyPath)) {
    const raw = readFileSync(keyPath)
    if (raw.length === 32) return raw
    throw new Error(`dsh-remote-access: encryption key file ${keyPath} is invalid`)
  }
  mkdirSync(dir, { recursive: true })
  const key = randomBytes(32)
  writeFileSync(keyPath, key, { mode: 0o600 })
  return key
}

function encryptPassword(plaintext: string): string {
  const key = getOrCreateEncryptionKey()
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${ENC_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`
}

function decryptPassword(stored: string): { ok: true; password: string } | { ok: false } {
  if (!stored.startsWith(ENC_PREFIX)) {
    // Legacy plaintext is accepted for migration; the settings UI never writes it.
    return { ok: true, password: stored }
  }
  try {
    const key = getOrCreateEncryptionKey()
    const payload = stored.slice(ENC_PREFIX.length)
    const parts = payload.split(':')
    if (parts.length !== 3) return { ok: false }
    const [ivB64, tagB64, dataB64] = parts as [string, string, string]
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'))
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
    const decrypted = Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()])
    return { ok: true, password: decrypted.toString('utf8') }
  } catch {
    return { ok: false }
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char]!))
}

function safeReturnTo(value: string | undefined): string {
  if (!value) return '/'
  if (!value.startsWith('/') || value.startsWith('//')) return '/'
  if (/[\r\n]/.test(value) || value.length > 2048) return '/'
  return value
}

function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {}
  if (!header) return result
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index === -1) continue
    const key = part.slice(0, index).trim()
    const rawValue = part.slice(index + 1).trim()
    if (!key) continue
    try {
      result[key] = decodeURIComponent(rawValue)
    } catch {
      result[key] = rawValue
    }
  }
  return result
}

function parseBasicAuth(header: string | undefined): { password: string } | undefined {
  if (!header?.startsWith('Basic ')) return undefined
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8')
  const index = decoded.indexOf(':')
  if (index === -1) return undefined
  return { password: decoded.slice(index + 1) }
}

function createAuthenticator(config: Config): Authenticator {
  const sessions = new Map<string, number>()
  const resolved = decryptPassword(config.password)
  const passwordUsable = resolved.ok
  const password = resolved.ok ? resolved.password : ''

  const prune = (): void => {
    const now = Date.now()
    for (const [token, expires] of sessions) {
      if (expires <= now) sessions.delete(token)
    }
  }

  const isAuthorized = (req: IncomingMessage): boolean => {
    if (!passwordUsable) return false
    const basic = parseBasicAuth(req.headers.authorization)
    if (basic && safeEqual(basic.password, password)) {
      return true
    }
    const token = parseCookies(req.headers.cookie)[COOKIE_NAME]
    if (!token) return false
    const expires = sessions.get(token)
    if (expires === undefined) return false
    if (expires <= Date.now()) {
      sessions.delete(token)
      return false
    }
    return true
  }

  const isPasswordUsable = (): boolean => passwordUsable

  const verifyPassword = (candidate: string): boolean => passwordUsable && safeEqual(candidate, password)

  const createSession = (): string => {
    prune()
    if (sessions.size >= config.maxSessions) {
      const oldest = sessions.keys().next().value as string | undefined
      if (oldest !== undefined) sessions.delete(oldest)
    }
    const token = randomBytes(32).toString('hex')
    sessions.set(token, Date.now() + config.sessionTtlMs)
    return token
  }

  const destroySession = (token: string | undefined): void => {
    if (token) sessions.delete(token)
  }

  const renderLogin = (returnTo: string, error?: string, captcha?: CaptchaInfo): string => {
    const safeReturn = escapeHtml(returnTo)
    const errorHtml = error ? `<p class="error">${escapeHtml(error)}</p>` : ''
    const warningHtml = passwordUsable ? '' : '<p class="warning">无法解密已保存的访问密码，登录已被阻止。请在本地 DSH 设置中重新设置密码。</p>'
    const captchaHtml = captcha === undefined ? '' : `
      <input type="hidden" name="captchaId" value="${escapeHtml(captcha.id)}">
      <label for="captchaAnswer">验证码</label>
      <div class="captcha-row">
        <span class="captcha-question">${escapeHtml(captcha.question)}</span>
        <input id="captchaAnswer" name="captchaAnswer" type="text" autocomplete="off" required>
      </div>`
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(config.title)}</title>
<style>
  :root {
    color-scheme: light;
    --ds-bg: #f9fafb;
    --ds-surface: #ffffff;
    --ds-surface-2: #f9fafb;
    --ds-border: rgba(0, 0, 0, 0.1);
    --ds-text: #0f1115;
    --ds-text-secondary: #6b7280;
    --ds-primary: #4176e6;
    --ds-primary-hover: #679efe;
    --ds-danger: #dc2626;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      color-scheme: dark;
      --ds-bg: #151517;
      --ds-surface: #2c2c2e;
      --ds-surface-2: #232324;
      --ds-border: rgba(255, 255, 255, 0.12);
      --ds-text: #f9fafb;
      --ds-text-secondary: #9aa0a6;
      --ds-primary: #679efe;
      --ds-primary-hover: #4176e6;
      --ds-danger: #f87171;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: grid;
    place-items: center;
    background: var(--ds-bg);
    color: var(--ds-text);
    font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
  }
  .card {
    width: min(380px, calc(100vw - 32px));
    padding: 24px;
    border: 1px solid var(--ds-border);
    border-radius: 12px;
    background: var(--ds-surface);
    box-shadow: 0 12px 40px rgba(0, 0, 0, 0.08);
  }
  h1 {
    margin: 0 0 4px;
    font-size: 18px;
    line-height: 26px;
    font-weight: 600;
  }
  .sub {
    margin: 0 0 20px;
    color: var(--ds-text-secondary);
  }
  label {
    display: block;
    margin: 14px 0 6px;
    font-size: 12px;
    font-weight: 500;
    color: var(--ds-text-secondary);
  }
  input {
    width: 100%;
    height: 32px;
    padding: 0 10px;
    border: 1px solid var(--ds-border);
    border-radius: 8px;
    background: var(--ds-surface-2);
    color: var(--ds-text);
    font: inherit;
    font-size: 14px;
  }
  input:focus {
    outline: none;
    border-color: var(--ds-primary);
  }
  button {
    width: 100%;
    height: 36px;
    margin-top: 20px;
    border: 0;
    border-radius: 18px;
    background: var(--ds-primary);
    color: white;
    font: inherit;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
  }
  button:hover {
    background: var(--ds-primary-hover);
  }
  .captcha-row {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .captcha-question {
    flex: none;
    min-width: 72px;
    padding: 6px 10px;
    border: 1px solid var(--ds-border);
    border-radius: 8px;
    background: var(--ds-surface-2);
    font-size: 14px;
    font-weight: 600;
    text-align: center;
  }
  .warning {
    margin: 16px 0 0;
    padding: 8px 10px;
    border-radius: 8px;
    background: rgba(245, 158, 11, 0.12);
    color: #d97706;
  }
  .error {
    margin: 16px 0 0;
    padding: 8px 10px;
    border-radius: 8px;
    background: rgba(220, 38, 38, 0.1);
    color: var(--ds-danger);
  }
</style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(config.title)}</h1>
    <p class="sub">请输入访问密码</p>
    ${warningHtml}
    <form method="post" action="/login">
      <input type="hidden" name="returnTo" value="${safeReturn}">
      <label for="password">密码</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
      ${captchaHtml}
      <button type="submit">进入</button>
    </form>
    ${errorHtml}
  </main>
</body>
</html>`
  }

  return { isAuthorized, isPasswordUsable, verifyPassword, createSession, destroySession, renderLogin }
}

function getClientIp(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for']
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0]!.trim()
  }
  return req.socket.remoteAddress ?? 'unknown'
}

function createLoginGuard(config: Config): LoginGuard {
  const failures = new Map<string, number[]>()
  const DAY_MS = 24 * 60 * 60 * 1000
  const FIVE_HOURS_MS = 5 * 60 * 60 * 1000

  const prune = (ip: string): void => {
    const now = Date.now()
    const list = (failures.get(ip) ?? []).filter(timestamp => now - timestamp < DAY_MS)
    if (list.length === 0) failures.delete(ip)
    else failures.set(ip, list)
  }

  return {
    isAllowed(ip: string): boolean {
      prune(ip)
      const now = Date.now()
      const list = failures.get(ip) ?? []
      const dayCount = list.length
      const fiveHourCount = list.filter(timestamp => now - timestamp < FIVE_HOURS_MS).length
      return dayCount < config.maxAttemptsPerDay && fiveHourCount < config.maxAttemptsPer5h
    },
    recordFailure(ip: string): void {
      prune(ip)
      const list = failures.get(ip) ?? []
      list.push(Date.now())
      failures.set(ip, list)
    },
  }
}

function createCaptchaStore(): CaptchaStore {
  const captchas = new Map<string, { answer: number; expires: number }>()
  const TTL_MS = 5 * 60 * 1000

  const prune = (): void => {
    const now = Date.now()
    for (const [id, entry] of captchas) {
      if (entry.expires <= now) captchas.delete(id)
    }
  }

  return {
    create(): CaptchaInfo {
      prune()
      const left = 1 + Math.floor(Math.random() * 9)
      const right = 1 + Math.floor(Math.random() * 9)
      const id = randomBytes(16).toString('hex')
      captchas.set(id, { answer: left + right, expires: Date.now() + TTL_MS })
      return { id, question: `${left} + ${right} = ?` }
    },
    verify(id: string, answer: string): boolean {
      prune()
      const entry = captchas.get(id)
      if (entry === undefined) return false
      captchas.delete(id)
      return entry.expires > Date.now() && String(entry.answer) === answer.trim()
    },
  }
}

function isHtmlRequest(req: IncomingMessage): boolean {
  const accept = req.headers.accept ?? ''
  return accept.includes('text/html') || req.method === 'GET' && accept === ''
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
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

async function handleLogin(
  auth: Authenticator,
  guard: LoginGuard,
  captcha: CaptchaStore,
  config: Config,
  req: IncomingMessage,
  res: ServerResponse,
  returnTo: string,
): Promise<void> {
  const ip = getClientIp(req)
  const limited = !guard.isAllowed(ip)

  if (!auth.isPasswordUsable()) {
    res.writeHead(503, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(auth.renderLogin(returnTo, '密码无法解密，登录已被阻止。'))
    return
  }

  const render = (error?: string, status = 200): void => {
    if (limited) {
      res.writeHead(429, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(auth.renderLogin(returnTo, error ?? '尝试次数过多，请稍后再试。'))
      return
    }
    const challenge = config.enableCaptcha ? captcha.create() : undefined
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(auth.renderLogin(returnTo, error, challenge))
  }

  if (req.method !== 'POST') {
    render()
    return
  }

  let body: string
  try {
    body = await readBody(req, 16 * 1024)
  } catch {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Bad Request')
    return
  }

  const params = new URLSearchParams(body)
  const password = params.get('password') ?? ''
  const redirectTo = safeReturnTo(params.get('returnTo') ?? returnTo)

  if (limited) {
    render('尝试次数过多，请稍后再试。', 429)
    return
  }

  if (config.enableCaptcha) {
    const captchaId = params.get('captchaId') ?? ''
    const captchaAnswer = params.get('captchaAnswer') ?? ''
    if (!captcha.verify(captchaId, captchaAnswer)) {
      guard.recordFailure(ip)
      render('验证码错误，请重试。', 401)
      return
    }
  }

  if (!auth.verifyPassword(password)) {
    guard.recordFailure(ip)
    render('密码错误，请重试。', 401)
    return
  }

  const token = auth.createSession()
  res.writeHead(302, {
    Location: redirectTo,
    'Set-Cookie': `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(config.sessionTtlMs / 1000)}`,
    'Cache-Control': 'no-store',
  })
  res.end()
}

function writeUnauthorized(res: ServerResponse): void {
  res.writeHead(401, {
    'content-type': 'application/json',
    'www-authenticate': 'Basic realm="DeepSeek Harness"',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify({ error: 'unauthorized' }))
}

function forward(
  req: IncomingMessage,
  res: ServerResponse,
  targetHost: string,
  targetPort: number,
): void {
  const headers = { ...req.headers }
  headers.host = `${targetHost}:${targetPort}`
  if (headers.origin) headers.origin = `http://${targetHost}:${targetPort}`
  delete headers['sec-fetch-site']
  delete headers['proxy-connection']

  const proxyReq = httpRequest({
    protocol: 'http:',
    hostname: targetHost,
    port: targetPort,
    method: req.method,
    path: req.url ?? '/',
    headers,
  }, (proxyRes) => {
    res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers)
    proxyRes.pipe(res)
  })

  proxyReq.on('error', (error) => {
    console.error('[dsh-remote-access] proxy request failed', error)
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
    }
    res.end('Bad Gateway')
  })

  req.on('aborted', () => proxyReq.destroy())
  req.pipe(proxyReq)
}

async function handleHttp(
  auth: Authenticator,
  guard: LoginGuard,
  captcha: CaptchaStore,
  config: Config,
  targetPort: number,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://proxy.local')
  const pathname = url.pathname
  const returnTo = safeReturnTo(url.searchParams.get('returnTo') ?? '/')

  if (pathname === '/login') {
    if (auth.isAuthorized(req)) {
      res.writeHead(302, { Location: '/' })
      res.end()
      return
    }
    await handleLogin(auth, guard, captcha, config, req, res, returnTo)
    return
  }

  if (pathname === '/logout') {
    const token = parseCookies(req.headers.cookie)[COOKIE_NAME]
    auth.destroySession(token)
    res.writeHead(302, {
      Location: '/login',
      'Set-Cookie': `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`,
      'Cache-Control': 'no-store',
    })
    res.end()
    return
  }

  const authorized = auth.isAuthorized(req)
  if (!authorized && req.headers.authorization) {
    const ip = getClientIp(req)
    if (!guard.isAllowed(ip)) {
      res.writeHead(429, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify({ error: 'too many requests' }))
      return
    }
    guard.recordFailure(ip)
  }
  if (!authorized) {
    if (isHtmlRequest(req)) {
      const ip = getClientIp(req)
      if (!guard.isAllowed(ip)) {
        res.writeHead(429, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(auth.renderLogin(returnTo, '尝试次数过多，请稍后再试。'))
        return
      }
      const challenge = config.enableCaptcha ? captcha.create() : undefined
      res.writeHead(401, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(auth.renderLogin(returnTo, '请输入访问密码。', challenge))
      return
    }
    writeUnauthorized(res)
    return
  }

  forward(req, res, config.targetHost, targetPort)
}

function handleUpgrade(
  auth: Authenticator,
  guard: LoginGuard,
  config: Config,
  targetPort: number,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): void {
  const authorized = auth.isAuthorized(req)
  if (!authorized) {
    if (req.headers.authorization) {
      const ip = getClientIp(req)
      if (!guard.isAllowed(ip)) {
        socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      guard.recordFailure(ip)
    }
    socket.write('HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="DeepSeek Harness"\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return
  }

  const headers = { ...req.headers }
  headers.host = `${config.targetHost}:${targetPort}`
  if (headers.origin) headers.origin = `http://${config.targetHost}:${targetPort}`
  delete headers['sec-fetch-site']
  delete headers['proxy-connection']

  const proxyReq = httpRequest({
    protocol: 'http:',
    hostname: config.targetHost,
    port: targetPort,
    method: req.method ?? 'GET',
    path: req.url ?? '/',
    headers,
  })

  proxyReq.on('upgrade', (proxyRes, proxySocket, proxyHead) => {
    socket.on('error', () => proxySocket.destroy())
    proxySocket.on('error', () => socket.destroy())
    const status = proxyRes.statusCode ?? 101
    const message = proxyRes.statusMessage ?? 'Switching Protocols'
    socket.write(`HTTP/1.1 ${String(status)} ${message}\r\n`)
    for (const [key, value] of Object.entries(proxyRes.headers)) {
      socket.write(`${key}: ${Array.isArray(value) ? value.join(', ') : String(value)}\r\n`)
    }
    socket.write('\r\n')
    if (head.length > 0) proxySocket.write(head)
    if (proxyHead.length > 0) socket.write(proxyHead)
    socket.pipe(proxySocket)
    proxySocket.pipe(socket)
  })

  proxyReq.on('response', (proxyRes) => {
    const status = proxyRes.statusCode ?? 502
    const message = proxyRes.statusMessage ?? ''
    socket.write(`HTTP/1.1 ${String(status)} ${message}\r\n`)
    for (const [key, value] of Object.entries(proxyRes.headers)) {
      socket.write(`${key}: ${Array.isArray(value) ? value.join(', ') : String(value)}\r\n`)
    }
    socket.write('\r\n')
    proxyRes.pipe(socket)
  })

  proxyReq.on('error', (error) => {
    console.error('[dsh-remote-access] websocket proxy failed', error)
    socket.destroy()
  })

  proxyReq.end()
}

function startServer(server: Server, config: Config): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      server.off('error', onError)
      server.on('error', (error) => {
        console.error('[dsh-remote-access] remote gateway error', error)
      })
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : config.remotePort
      resolve(port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    try {
      server.listen(config.remotePort, config.remoteHost)
    } catch (error) {
      server.off('listening', onListening)
      reject(error)
    }
  })
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  })
}

/**
 * Serve the plugin's own settings read/write routes. This bypasses DSH's
 * apiproxy allowlist so an external plugin can still expose a settings UI.
 * @param ctx - plugin context.
 * @param source - current resolved config thunk.
 * @param req - incoming HTTP request.
 * @param res - outgoing HTTP response.
 */
async function handleSettingsRoute(
  ctx: Context,
  source: () => Config,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (req.method === 'GET') {
    const current = source()
    res.writeHead(200, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify({
      enabled: current.enabled,
      remotePort: current.remotePort,
      password: '',
      passwordConfigured: current.password.length > 0,
      enableCaptcha: current.enableCaptcha,
      maxAttemptsPerDay: current.maxAttemptsPerDay,
      maxAttemptsPer5h: current.maxAttemptsPer5h,
    }))
    return
  }

  if (req.method !== 'POST') {
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Method Not Allowed')
    return
  }

  let body: string
  try {
    body = await readBody(req, 16 * 1024)
  } catch {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Bad Request')
    return
  }

  let payload: unknown
  try {
    payload = JSON.parse(body)
  } catch {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Bad Request')
    return
  }
  const obj = payload as Partial<Config> & { passwordConfigured?: boolean }
  if (typeof obj.enabled !== 'boolean'
    || typeof obj.remotePort !== 'number'
    || typeof obj.password !== 'string'
    || typeof obj.enableCaptcha !== 'boolean'
    || typeof obj.maxAttemptsPerDay !== 'number'
    || typeof obj.maxAttemptsPer5h !== 'number') {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Bad Request')
    return
  }

  const settings = ctx.get('settings') as { update(ns: unknown, patch: object): Promise<void> } | undefined
  if (!settings) {
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Settings service unavailable')
    return
  }

  const patch: Record<string, unknown> = {
    enabled: obj.enabled,
    remotePort: obj.remotePort,
    enableCaptcha: obj.enableCaptcha,
    maxAttemptsPerDay: obj.maxAttemptsPerDay,
    maxAttemptsPer5h: obj.maxAttemptsPer5h,
  }
  if (obj.password !== '') {
    try {
      patch.password = encryptPassword(obj.password)
    } catch (error) {
      console.error('[dsh-remote-access] failed to encrypt password', error)
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('Failed to encrypt password')
      return
    }
  }

  try {
    await settings.update(REMOTE_SETTINGS_NS, patch)
  } catch (error) {
    console.error('[dsh-remote-access] failed to save remote settings', error)
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Failed to save settings')
    return
  }

  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ok: true }))
}

/**
 * Apply the plugin: register the settings section and start the remote gateway
 * from the active settings source.
 * @param ctx - plugin context carrying the DSH webServer service.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  let source: () => Config = () => config
  let disposeServer: (() => Promise<void>) | undefined
  let chain: Promise<void> = Promise.resolve()

  const stopServer = async (): Promise<void> => {
    const dispose = disposeServer
    disposeServer = undefined
    if (dispose) await dispose()
  }

  const startGateway = async (cfg: Config): Promise<void> => {
    await stopServer()
    if (!cfg.enabled) {
      console.log('[dsh-remote-access] disabled, no remote gateway started')
      return
    }
    if (!cfg.password) {
      console.error('[dsh-remote-access] password must be configured; remote gateway not started')
      return
    }

    const webServer = ctx.get('webServer') as { port: number } | undefined
    if (!webServer) {
      throw new Error('dsh-remote-access: webServer service is not available')
    }
    const targetPort = cfg.targetPort || webServer.port
    const auth = createAuthenticator(cfg)
    const guard = createLoginGuard(cfg)
    const captcha = createCaptchaStore()
    const server = createServer((req, res) => {
      void handleHttp(auth, guard, captcha, cfg, targetPort, req, res).catch((error: unknown) => {
        console.error('[dsh-remote-access] request handling failed', error)
        if (!res.headersSent) {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
        }
        res.end('Bad Request')
      })
    })

    server.on('upgrade', (req, socket, head) => {
      handleUpgrade(auth, guard, cfg, targetPort, req, socket, head)
    })
    server.on('clientError', (_error, socket) => {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
    })

    const port = await startServer(server, cfg)
    console.log(`[dsh-remote-access] remote gateway listening on http://${cfg.remoteHost}:${String(port)} -> http://${cfg.targetHost}:${String(targetPort)}`)
    disposeServer = () => closeServer(server)
  }

  const restart = (): void => {
    chain = chain
      .then(() => startGateway(source()))
      .catch((error: unknown) => {
        console.error('[dsh-remote-access] failed to apply remote settings', error)
      })
  }

  ctx.effect(() => async () => {
    await chain
    await stopServer()
  }, 'dsh-remote-access: remote gateway')

  installSettingsSection(ctx, REMOTE_SETTINGS_NS, Config, config, {
    setSource: (current) => {
      source = current as () => Config
    },
    onChange: () => {
      restart()
    },
  })

  const webServer = ctx.get('webServer') as WebServerLike | undefined
  if (webServer) {
    webServer.register({
      kind: 'exact',
      path: '/plugins/dsh-remote-access/settings',
      handler: (req, res) => handleSettingsRoute(ctx, source, req, res),
    })
  }
}
