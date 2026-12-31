import { setTimeout as delay } from 'node:timers/promises'

const graphOrigin = 'https://graph.facebook.com'
const version = 'v27.0'

type Token = { access_token: string, expires_in: number }
type Profile = { id: string, name: string }

export type FacebookApiOptions = { madmax?: boolean }

let apiOptions: FacebookApiOptions = {}
let lastGraphRequestAt = 0
let graphGate = Promise.resolve()

/** Configure Graph API pacing. Default is one request per second; `--madmax` skips that. */
export function configureFacebookApi(options: FacebookApiOptions): void {
  apiOptions = { ...options }
}

export class FacebookRateLimitError extends Error {
  /** Unix seconds to pass as `--until` to continue from the interrupted post. */
  resumeUntil?: string

  constructor(status: number, code?: number) {
    const detail = code === undefined ? `HTTP ${status}` : `HTTP ${status}, Graph code ${code}`
    super(`Facebook rate limited (${detail}). Stopped. Wait, then rerun with --resume.`)
    this.name = 'FacebookRateLimitError'
  }
}

function isRateLimited(status: number, code?: number): boolean {
  return status === 429 || status === 409 || code === 4 || code === 17
}

async function throttleGraphRequest(): Promise<void> {
  if (apiOptions.madmax) return
  let release!: () => void
  const turn = new Promise<void>((resolve) => {
    release = resolve
  })
  const previous = graphGate
  graphGate = previous.then(() => turn)
  await previous
  try {
    const wait = Math.max(0, 1_000 - (Date.now() - lastGraphRequestAt))
    if (wait > 0) await delay(wait)
    lastGraphRequestAt = Date.now()
  } finally {
    release()
  }
}

export type Credentials = {
  access_token: string
  user_id: string
  name: string
  account: string
  expires_at: string
}

export type Page<T> = { data: T[], paging?: { next?: string } }
export type Attachment = {
  media?: { image?: { src?: string }, source?: string }
  subattachments?: Page<Attachment>
}

export type Comment = {
  id: string
  attachment?: Attachment
  comment_count?: number
  replies?: Comment[]
}

export type FacebookPost = {
  id: string
  created_time: string
  attachments?: Page<Attachment>
  comments?: Comment[]
}

function endpoint(path: string): URL {
  return new URL(`/${version}/${path}`, graphOrigin)
}

async function graphJson<T>(url: URL, accessToken?: string): Promise<T> {
  if (url.origin !== graphOrigin) throw new Error('Unexpected Facebook Graph API URL')
  await throttleGraphRequest()
  const response = await fetch(url, {
    redirect: 'error',
    headers: accessToken ? { authorization: `Bearer ${accessToken}` } : undefined,
  })
  if (!response.ok) {
    if (url.pathname.endsWith('/oauth/access_token')) throw new Error(`Facebook token exchange failed (${response.status})`)
    const error = await response.json().catch(() => undefined) as { error?: { code?: number } } | undefined
    const code = error?.error?.code
    if (isRateLimited(response.status, code)) throw new FacebookRateLimitError(response.status, code)
    throw new Error(`Facebook API failed (${response.status}, Graph code ${code ?? 'unknown'})`)
  }
  return response.json() as Promise<T>
}

export function authUrl(appId: string, redirectUri: string, state: string): string {
  const url = new URL(`https://www.facebook.com/${version}/dialog/oauth`)
  url.search = new URLSearchParams({
    client_id: appId, redirect_uri: redirectUri, response_type: 'code', scope: 'user_posts', state,
  }).toString()
  return url.toString()
}

function tokenRequest(appId: string, appSecret: string, params: Record<string, string>): Promise<Token> {
  const url = endpoint('oauth/access_token')
  url.search = new URLSearchParams({ client_id: appId, client_secret: appSecret, ...params }).toString()
  return graphJson(url)
}

export function exchangeCode(appId: string, appSecret: string, redirectUri: string, code: string): Promise<Token> {
  return tokenRequest(appId, appSecret, { redirect_uri: redirectUri, code })
}

export function exchangeLongLivedToken(appId: string, appSecret: string, accessToken: string): Promise<Token> {
  return tokenRequest(appId, appSecret, { grant_type: 'fb_exchange_token', fb_exchange_token: accessToken })
}

export function credentialsFromToken(token: Token, profile: Profile, account: string): Credentials {
  return {
    access_token: token.access_token,
    user_id: profile.id,
    name: profile.name,
    account,
    expires_at: new Date(Date.now() + token.expires_in * 1000).toISOString(),
  }
}

export function fetchFacebookProfile(accessToken: string): Promise<Profile> {
  const url = endpoint('me')
  url.searchParams.set('fields', 'id,name')
  return graphJson(url, accessToken)
}

function edge(path: string, fields: string): URL {
  const url = endpoint(path)
  url.searchParams.set('fields', fields)
  url.searchParams.set('limit', '100')
  return url
}

async function* pages<T>(url: URL, token: string): AsyncGenerator<T> {
  const visited = new Set<string>()
  for (;;) {
    url.searchParams.delete('access_token')
    if (visited.has(url.href)) throw new Error('Facebook returned a repeated pagination URL')
    visited.add(url.href)
    const page = await graphJson<Page<T>>(url, token)
    yield* page.data
    if (!page.paging?.next) return
    url = new URL(page.paging.next)
  }
}

const postFields = 'id,message,story,created_time,updated_time,permalink_url,attachments{type,media,url,subattachments{type,media,url}}'

/** Read `until` from a Graph paging URL without following the unsupported `/posts` edge. */
function untilFromPaging(next?: string): string | undefined {
  if (!next) return undefined
  try {
    const until = new URL(next).searchParams.get('until')
    return until && /^\d+$/.test(until) ? until : undefined
  } catch {
    return undefined
  }
}

function oldestCreatedUnix(posts: FacebookPost[]): string | undefined {
  let oldest: number | undefined
  for (const post of posts) {
    const ts = Date.parse(post.created_time)
    if (Number.isNaN(ts)) continue
    const unix = Math.floor(ts / 1000)
    oldest = oldest === undefined ? unix : Math.min(oldest, unix)
  }
  return oldest === undefined ? undefined : String(oldest)
}

/**
 * Page through the authorized profile's posts.
 * Professional / New Pages Experience accounts reject `/me/posts`, so this uses
 * `me?fields=posts...` and continues with `.until(...)` instead of the edge URL.
 * Pass `startUntil` (unix seconds) to skip newer pages after a rate-limit stop.
 */
export async function* facebookPosts(token: string, startUntil?: string): AsyncGenerator<FacebookPost> {
  if (startUntil !== undefined && !/^\d+$/.test(startUntil)) {
    throw new Error(`Invalid until timestamp: ${startUntil}`)
  }
  const seen = new Set<string>()
  let until: string | undefined = startUntil
  let pageNumber = 0
  for (;;) {
    pageNumber++
    const nested = until === undefined
      ? `posts.limit(100){${postFields}}`
      : `posts.limit(100).until(${until}){${postFields}}`
    const url = endpoint('me')
    url.searchParams.set('fields', nested)
    console.log(until === undefined
      ? `Fetch Facebook posts page ${pageNumber}.`
      : `Fetch Facebook posts page ${pageNumber} (until ${until}).`)
    const waiting = setInterval(() => {
      console.log(`Still waiting for Facebook posts page ${pageNumber}...`)
    }, 10_000)
    let body: { posts?: Page<FacebookPost> }
    try {
      body = await graphJson<{ posts?: Page<FacebookPost> }>(url, token)
    } finally {
      clearInterval(waiting)
    }
    const page = body.posts
    if (!page?.data.length) {
      console.log(`Facebook posts page ${pageNumber} is empty.`)
      return
    }

    let newCount = 0
    for (const post of page.data) {
      if (seen.has(post.id)) continue
      seen.add(post.id)
      newCount++
      yield post
    }
    console.log(`Facebook posts page ${pageNumber}: ${newCount} new of ${page.data.length}.`)
    if (newCount === 0) return

    // Prefer `until` from paging.next (the `/posts` edge URL itself is unusable).
    // If Graph omits next on a full page, fall back to the oldest created_time.
    const nextUntil = untilFromPaging(page.paging?.next)
      ?? (page.data.length >= 100 ? oldestCreatedUnix(page.data) : undefined)
    if (nextUntil === undefined || nextUntil === until) return
    until = nextUntil
  }
}

/** Load additional attachment pages without persisting pagination URLs. */
export async function expandAttachments(page: Page<Attachment>, token: string): Promise<Page<Attachment>> {
  const attachments = [...page.data]
  if (page.paging?.next) {
    for await (const attachment of pages<Attachment>(new URL(page.paging.next), token)) attachments.push(attachment)
  }
  const data: Attachment[] = []
  for (const attachment of attachments) {
    const children = attachment.subattachments
    data.push(children ? { ...attachment, subattachments: await expandAttachments(children, token) } : attachment)
  }
  return { data }
}

export async function fetchComments(id: string, token: string): Promise<Comment[]> {
  const fields = 'id,message,from,created_time,attachment'
  const comments: Comment[] = []
  const topLevel = edge(`${encodeURIComponent(id)}/comments`, `${fields},comment_count`)
  topLevel.searchParams.set('filter', 'toplevel')
  for await (const comment of pages<Comment>(topLevel, token)) {
    const replies: Comment[] = []
    if (comment.comment_count) {
      const url = edge(`${encodeURIComponent(comment.id)}/comments`, fields)
      for await (const reply of pages<Comment>(url, token)) replies.push(reply)
    }
    comments.push({ ...comment, replies })
  }
  return comments
}
