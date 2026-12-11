import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { debuglog } from 'node:util'
import { atomicWrite } from './files.ts'
import {
  authUrl,
  credentialsFromToken,
  exchangeCode,
  exchangeLongLivedToken,
  fetchFacebookProfile,
  type Credentials,
} from './facebook.ts'

const debug = debuglog('lianshu-backup')
const callbackPath = '/oauth/callback'

type OAuthConfig = {
  appId: string
  appSecret: string
  port: number
  redirectUri?: string
  tunnelName?: string
  cwd: string
}

type TunnelStatus = { name: string, connections?: unknown[] }

function log(message: string): void {
  debug(message)
}

/** Validate a fixed OAuth callback URL. */
export function validateRedirectUri(value: string): string {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.pathname !== callbackPath) {
    throw new Error(`FACEBOOK_REDIRECT_URI must be an HTTPS URL ending in ${callbackPath}`)
  }
  return url.toString()
}

/** Extract a TryCloudflare URL from cloudflared output. */
export function quickTunnelUrl(output: string): string | undefined {
  return output.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i)?.[0]
}

/** Read one named tunnel's status from cloudflared JSON output. */
export function tunnelStatus(output: string, name: string): TunnelStatus | undefined {
  const tunnels = JSON.parse(output) as TunnelStatus[] | null
  if (!Array.isArray(tunnels)) return undefined
  return tunnels.find((tunnel) => tunnel.name === name)
}

function installHint(): string {
  if (process.platform === 'darwin') return 'No cloudflared command. Install cloudflared first. e.g: brew install cloudflared'
  if (process.platform === 'win32') return 'No cloudflared command. Install cloudflared first. e.g: winget install --id Cloudflare.cloudflared'
  return 'No cloudflared command. Install cloudflared first: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/'
}

async function listen(server: Server, port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
}

async function close(server: Server): Promise<void> {
  if (!server.listening) return
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

async function runCloudflared(args: string[]): Promise<string> {
  const child = spawn('cloudflared', args, { stdio: ['ignore', 'pipe', 'pipe'] })
  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.once('error', (error: NodeJS.ErrnoException) => reject(error.code === 'ENOENT' ? new Error(installHint()) : error))
    child.once('close', (code) => code === 0
      ? resolve(stdout)
      : reject(new Error(`cloudflared failed (${code ?? 'signal'}): ${stderr.trim()}`)))
  })
}

async function waitForCallback(redirectUri: string, child?: ChildProcessWithoutNullStreams): Promise<void> {
  const healthUrl = new URL('/health', redirectUri)
  console.log(`Check tunnel ${healthUrl.origin}.`)
  for (let attempt = 0; attempt < 30; attempt++) {
    if (attempt > 0 && attempt % 5 === 0) console.log(`Still checking tunnel ${healthUrl.origin} (${attempt}/30).`)
    if (child && child.exitCode !== null) throw new Error(`cloudflared exited before ${healthUrl.origin} became reachable`)
    try {
      const response = await fetch(healthUrl, { signal: AbortSignal.timeout(2_000) })
      if (response.ok && await response.text() === 'ok') return
    } catch {
      // The connector or DNS route may still be starting.
    }
    await delay(1_000)
  }
  throw new Error(`Fixed tunnel did not reach http://127.0.0.1 through ${healthUrl.origin} within 30 seconds`)
}

async function ensureFixedTunnel(name: string, redirectUri: string, port: number): Promise<ChildProcessWithoutNullStreams | undefined> {
  console.log(`Check Cloudflare tunnel ${name}.`)
  const status = tunnelStatus(await runCloudflared(['tunnel', 'list', '--output', 'json']), name)
  if (!status) throw new Error(`Cloudflare tunnel not found: ${name}`)
  if (status.connections?.length) {
    console.log(`Use active tunnel ${name}.`)
    await waitForCallback(redirectUri)
    log(`Using active tunnel ${name}.`)
    return undefined
  }

  console.log(`Start Cloudflare tunnel ${name}.`)

  const tokenPath = join(tmpdir(), `lianshu-backup-${randomUUID()}.token`)
  let child: ChildProcessWithoutNullStreams | undefined
  try {
    await runCloudflared(['tunnel', 'token', '--cred-file', tokenPath, name])
    child = spawn('cloudflared', [
      'tunnel',
      '--no-autoupdate',
      '--output', 'json',
      'run',
      '--credentials-file', tokenPath,
      '--url', `http://127.0.0.1:${port}`,
      name,
    ], { stdio: ['pipe', 'pipe', 'pipe'] })
    child.stdout.resume()
    child.stderr.resume()
    let startError: Error | undefined
    child.once('error', (error: NodeJS.ErrnoException) => {
      startError = error.code === 'ENOENT' ? new Error(installHint()) : error
    })
    await waitForCallback(redirectUri, child)
    if (startError) throw startError
    log(`Started tunnel ${name}.`)
    return child
  } catch (error) {
    child?.kill('SIGTERM')
    throw error
  } finally {
    await rm(tokenPath, { force: true })
  }
}

async function startQuickTunnel(port: number): Promise<{ process: ChildProcessWithoutNullStreams, redirectUri: string }> {
  console.log('Start Quick Tunnel.')
  const child = spawn('cloudflared', [
    'tunnel',
    '--url', `http://127.0.0.1:${port}`,
    '--no-autoupdate',
    '--output', 'json',
  ], { stdio: ['pipe', 'pipe', 'pipe'] })

  return new Promise((resolve, reject) => {
    let output = ''
    const timeout = setTimeout(() => finish(new Error('cloudflared did not provide a Quick Tunnel URL within 30 seconds')), 30_000)

    const finish = (error?: Error, url?: string): void => {
      clearTimeout(timeout)
      child.off('error', onError)
      child.off('exit', onExit)
      child.stdout.off('data', onData)
      child.stderr.off('data', onData)
      if (error) {
        child.kill('SIGTERM')
        reject(error)
      } else if (url) {
        resolve({ process: child, redirectUri: `${url}${callbackPath}` })
      }
    }
    const onData = (chunk: Buffer): void => {
      output = `${output}${chunk.toString()}`.slice(-16_384)
      const url = quickTunnelUrl(output)
      if (url) finish(undefined, url)
    }
    const onError = (error: NodeJS.ErrnoException): void => {
      finish(error.code === 'ENOENT' ? new Error(installHint()) : error)
    }
    const onExit = (code: number | null): void => finish(new Error(`cloudflared exited before it was ready (${code ?? 'signal'})`))

    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('error', onError)
    child.once('exit', onExit)
  })
}

async function confirmRedirectUri(redirectUri: string): Promise<void> {
  console.log(`\nCallback URL: ${redirectUri}`)
  console.log('Add this exact URL to Meta App > Facebook Login > Settings > Valid OAuth Redirect URIs.')
  const prompt = createInterface({ input: stdin, output: stdout })
  try {
    await prompt.question('Press Enter when it is saved in Meta: ')
  } finally {
    prompt.close()
  }
}

function credentialPath(root: string, account: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(account) || account === '.' || account === '..') throw new Error(`Unsafe Facebook account alias: ${account}`)
  return join(root, `${account}.json`)
}

/** Return safe account names found in the credential directory. */
export async function credentialAccounts(cwd: string): Promise<string[]> {
  const root = join(cwd, '.credentials')
  if (!existsSync(root) || !(await stat(root)).isDirectory()) return []
  return (await readdir(root, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && /^[A-Za-z0-9._-]+\.json$/.test(entry.name))
    .map((entry) => entry.name.slice(0, -5))
    .filter((account) => account !== '.' && account !== '..')
    .sort()
}

async function saveCredentials(root: string, credentials: Credentials): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 })
  await chmod(root, 0o700)
  await atomicWrite(credentialPath(root, credentials.account), `${JSON.stringify(credentials, null, 2)}\n`, 0o600)
}

async function authorize(config: OAuthConfig, credentialsPath: string, account: string, expectedUserId?: string): Promise<Credentials> {
  const state = randomBytes(32).toString('hex')
  let cloudflared: ChildProcessWithoutNullStreams | undefined
  let resolveCode!: (code: string) => void
  let rejectCode!: (error: Error) => void
  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve
    rejectCode = reject
  })
  void codePromise.catch(() => {})
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${config.port}`)
    if (url.pathname !== callbackPath) {
      response.writeHead(url.pathname === '/health' ? 200 : 404)
      response.end(url.pathname === '/health' ? 'ok' : 'Not found')
      return
    }
    if (url.searchParams.get('state') !== state) {
      response.writeHead(400).end('Invalid OAuth state')
      return
    }
    const error = url.searchParams.get('error_description') ?? url.searchParams.get('error')
    const code = url.searchParams.get('code')
    if (error || !code) {
      const message = error || 'Missing OAuth code'
      response.writeHead(400)
      response.end(message)
      if (error) rejectCode(new Error(message))
      return
    }
    response.end('Authorization received. Return to the terminal.')
    resolveCode(code)
  })

  const onSignal = (): void => rejectCode(new Error('Authorization cancelled'))
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  try {
    console.log(`Start local callback on port ${config.port}.`)
    await listen(server, config.port)
    let redirectUri: string
    if (config.redirectUri) {
      redirectUri = validateRedirectUri(config.redirectUri)
      if (config.tunnelName) cloudflared = await ensureFixedTunnel(config.tunnelName, redirectUri, config.port)
    } else {
      const tunnel = await startQuickTunnel(config.port)
      cloudflared = tunnel.process
      redirectUri = tunnel.redirectUri
      await confirmRedirectUri(redirectUri)
    }

    console.log(`\nOpen this URL:\n${authUrl(config.appId, redirectUri, state)}\n`)
    const timeout = setTimeout(() => rejectCode(new Error('OAuth callback timed out after 10 minutes')), 600_000)
    console.log('Wait for Facebook login in the browser.')
    const code = await codePromise.finally(() => clearTimeout(timeout))
    console.log('Exchange Facebook login.')
    const shortToken = await exchangeCode(config.appId, config.appSecret, redirectUri, code)
    const longToken = await exchangeLongLivedToken(config.appId, config.appSecret, shortToken.access_token)
    const profile = await fetchFacebookProfile(longToken.access_token)
    if (expectedUserId && profile.id !== expectedUserId) {
      throw new Error(`Account alias ${account} belongs to a different Facebook profile`)
    }
    const credentials = credentialsFromToken(longToken, profile, account)
    console.log(`Save login for ${account}.`)
    await saveCredentials(credentialsPath, credentials)
    log(`Saved ${credentialPath(credentialsPath, account)}.`)
    return credentials
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    await close(server)
    cloudflared?.kill('SIGTERM')
  }
}

/** Load a saved login or authorize again when requested or expired. */
export async function getCredentials(config: OAuthConfig, account: string, auth = false): Promise<Credentials> {
  const root = join(config.cwd, '.credentials')
  const path = credentialPath(root, account)
  let credentials: Credentials | undefined
  try {
    credentials = JSON.parse(await readFile(path, 'utf8')) as Credentials
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (credentials && (credentials.account !== account || !credentials.user_id || !credentials.access_token)) {
    throw new Error(`Invalid credentials for ${account}`)
  }
  if (!auth && credentials && Date.parse(credentials.expires_at) > Date.now()) {
    console.log(`Use saved login for ${account}.`)
    return credentials
  }
  console.log(`Start login for ${account}.`)
  return authorize(config, root, account, credentials?.user_id)
}
