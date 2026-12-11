import { randomBytes, createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { post } from './transport.mjs'

const clientId = 'app_EMoamEEZ73f0CkXaXp7hrann'
const directory = join(process.env.LOCALAPPDATA || homedir(), 'OpenBotAgent')
const file = join(directory, 'codex-auth.json')
const refreshSkew = 5 * 60_000
let refreshInFlight

export class LoginRequired extends Error {}

export function openBrowser (url) {
  const browser = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
    stdio: 'ignore', windowsHide: true
  })
  browser.on('error', () => console.warn('无法打开默认浏览器。'))
  browser.unref()
}

function accountId (jwt) {
  try {
    const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString())
    return payload['https://api.openai.com/auth']?.chatgpt_account_id
  } catch {}
}

export async function readCredentials () {
  try {
    const auth = JSON.parse(await readFile(file, 'utf8'))
    if (auth.access && auth.refresh && auth.accountId && Number.isFinite(auth.expires)) return auth
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
  }
  throw new LoginRequired('需要登录 Codex')
}

async function exchange (fields, previous, parentSignal) {
  const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(20000)].filter(Boolean))
  const response = await post('https://auth.openai.com/oauth/token',
    { 'Content-Type': 'application/x-www-form-urlencoded' },
    new URLSearchParams({ client_id: clientId, ...fields }).toString(), signal)
  if (response.status !== 200) {
    if (previous && /invalid_grant|invalid_refresh_token|refresh_token_reused|token_revoked/i.test(response.text)) {
      throw new LoginRequired('Codex 登录已失效，请重新授权')
    }
    throw new Error('Codex 授权服务返回 HTTP ' + response.status)
  }
  const data = JSON.parse(response.text)
  const auth = {
    access: data.access_token,
    refresh: data.refresh_token || previous?.refresh,
    accountId: accountId(data.access_token) || accountId(data.id_token) || previous?.accountId,
    expires: Date.now() + (Number(data.expires_in) || 3600) * 1000
  }
  if (!auth.access || !auth.refresh || !auth.accountId) throw new Error('Codex 授权响应缺少凭据信息')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const tmp = file + '.' + randomBytes(8).toString('hex') + '.tmp'
  try {
    await writeFile(tmp, JSON.stringify(auth), { mode: 0o600, flag: 'wx' })
    await rename(tmp, file)
  } finally {
    await unlink(tmp).catch(() => {})
  }
  return auth
}

export async function credentials (rejectedAccess, signal) {
  const auth = await readCredentials()
  if (refreshInFlight) return refreshInFlight
  if (auth.access !== rejectedAccess && auth.expires - Date.now() > refreshSkew) return auth
  refreshInFlight = exchange({ grant_type: 'refresh_token', refresh_token: auth.refresh }, auth, signal)
    .finally(() => { refreshInFlight = undefined })
  return refreshInFlight
}

export function login (signal, open = openBrowser) {
  signal.throwIfAborted()
  const verifier = randomBytes(32).toString('base64url')
  const state = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return new Promise((resolve, reject) => {
    let redirect
    let accepted = false
    let done = false
    function finish (error, auth) {
      if (done) return
      done = true
      signal.removeEventListener('abort', abort)
      clearTimeout(timer)
      server.close()
      if (error) reject(error)
      else resolve(auth)
    }
    const abort = () => finish(signal.reason)
    const timer = setTimeout(() => finish(new Error('Codex 登录等待超时')), 180000)
    const server = createServer(async (req, res) => {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Referrer-Policy', 'no-referrer')
      let url
      try { url = new URL(req.url, 'http://localhost:1455') } catch { return res.writeHead(400).end() }
      if (req.method !== 'GET' || url.pathname !== '/auth/callback') return res.writeHead(404).end()
      if (accepted || url.searchParams.get('state') !== state) return res.writeHead(400).end('登录回调无效。')
      accepted = true
      try {
        const code = url.searchParams.get('code')
        if (url.searchParams.has('error') || !code) throw new Error('Codex 授权未完成')
        const auth = await exchange({
          grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect
        }, undefined, signal)
        res.end('Codex 登录已保存。请返回 OpenBot Agent 的实时画面页面。')
        finish(undefined, auth)
      } catch (error) {
        res.writeHead(400).end('Codex 登录失败。请返回控制器页面重试。')
        finish(error)
      }
    })
    server.requestTimeout = 10000
    server.on('error', finish)
    signal.addEventListener('abort', abort, { once: true })
    server.listen(1455, '127.0.0.1', () => {
      redirect = 'http://localhost:1455/auth/callback'
      const parameters = {
        response_type: 'code', client_id: clientId, redirect_uri: redirect,
        scope: 'openid profile email offline_access api.connectors.read api.connectors.invoke',
        code_challenge: challenge, code_challenge_method: 'S256', state,
        id_token_add_organizations: 'true', codex_cli_simplified_flow: 'true',
        originator: 'codex_cli_rs'
      }
      const query = Object.entries(parameters).map(([key, value]) => key + '=' + encodeURIComponent(value)).join('&')
      open('https://auth.openai.com/oauth/authorize?' + query)
    })
  })
}