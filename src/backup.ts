import { access, readFile } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { debuglog } from 'node:util'
import { atomicDownload, atomicWrite } from './files.ts'
import { expandAttachments, FacebookRateLimitError, facebookPosts, fetchComments, type Attachment, type FacebookPost } from './facebook.ts'

const debug = debuglog('lianshu-backup')

export type BackupSummary = { saved: number, failed: number, stoppedAtExisting: boolean }


function safeId(id: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Unsafe Facebook post ID: ${id}`)
  return id
}

function safeAccount(account: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(account) || account === '.' || account === '..') {
    throw new Error(`Unsafe Facebook account alias: ${account}`)
  }
  return account
}

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** Return the requested output directory for one post. */
export function postDirectory(cwd: string, post: FacebookPost, account: string, backupFolder = 'backups'): string {
  const date = new Date(String(post.created_time ?? ''))
  if (Number.isNaN(date.valueOf())) throw new Error(`Post ${post.id} has an invalid timestamp`)
  const stamp = [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
  ].join('-')
  return join(resolve(cwd, backupFolder), safeAccount(account), String(date.getUTCFullYear()), `${stamp}-${safeId(post.id)}`)
}

function jsonPath(cwd: string, post: FacebookPost, account: string, backupFolder: string): string {
  return join(postDirectory(cwd, post, account, backupFolder), `${safeId(post.id)}.json`)
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return false
  }
}

function mediaExtension(url: string, contentType: string | null): string {
  const extension = extname(new URL(url).pathname).toLowerCase()
  if (/^\.[a-z0-9]{1,5}$/.test(extension)) return extension
  const mimeExtensions: Record<string, string> = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'video/mp4': '.mp4',
    'video/quicktime': '.mov',
  }
  return mimeExtensions[contentType?.split(';', 1)[0].trim().toLowerCase() ?? ''] ?? '.bin'
}

function mediaUrls(attachments: Attachment[]): string[] {
  const urls = new Set<string>()
  function visit(attachment: Attachment): void {
    for (const url of [attachment.media?.image?.src, attachment.media?.source]) {
      if (typeof url === 'string' && url.startsWith('https://')) urls.add(url)
    }
    for (const child of attachment.subattachments?.data ?? []) visit(child)
  }
  for (const attachment of attachments) visit(attachment)
  return [...urls]
}

async function downloadMedia(directory: string, prefix: string, attachments: Attachment[]): Promise<void> {
  const urls = mediaUrls(attachments)
  for (const [index, url] of urls.entries()) {
    const response = await fetch(url)
    if (!response.ok) throw new Error(`Media download failed (${response.status})`)
    const extension = mediaExtension(url, response.headers.get('content-type'))
    await atomicDownload(join(directory, `${prefix}-${index + 1}${extension}`), response)
  }
}

/** Back up new posts, re-fetch everything, or resume past existing posts. */
export async function backupPosts(
  cwd: string,
  accessToken: string,
  account: string,
  fullBackup = false,
  resume = false,
  backupFolder = 'backups',
  refreshComments = false,
  until?: string,
): Promise<BackupSummary> {
  const summary: BackupSummary = { saved: 0, failed: 0, stoppedAtExisting: false }
  let seen = 0
  let resumeUntil = until
  try {
    for await (const post of facebookPosts(accessToken, until)) {
      seen++
      const created = Date.parse(post.created_time)
      if (!Number.isNaN(created)) resumeUntil = String(Math.floor(created / 1000) + 1)
      if (await backupPost(post) === 'stop') break
    }
  } catch (error) {
    if (error instanceof FacebookRateLimitError) error.resumeUntil = resumeUntil
    throw error
  }
  return summary

  async function backupPost(post: FacebookPost): Promise<'stop' | undefined> {
    try {
      const path = jsonPath(cwd, post, account, backupFolder)
      const savedAlready = !fullBackup && await exists(path)
      if (savedAlready && !resume && !refreshComments) {
        console.log(`Stop at existing post ${post.id} (${post.created_time}).`)
        summary.stoppedAtExisting = true
        return 'stop'
      }
      if (savedAlready && !refreshComments) {
        console.log(`Skip existing post ${seen}: ${post.id} (${post.created_time}).`)
        return
      }
      console.log(savedAlready
        ? `Refresh comments for post ${seen}: ${post.id} (${post.created_time}).`
        : `Save post ${seen}: ${post.id} (${post.created_time}).`)
      const comments = await fetchComments(post.id, accessToken)
      const directory = postDirectory(cwd, post, account, backupFolder)
      const saved = savedAlready ? JSON.parse(await readFile(path, 'utf8')) as FacebookPost : post
      if (!savedAlready && post.attachments) {
        saved.attachments = await expandAttachments(post.attachments, accessToken)
        await downloadMedia(directory, 'post', saved.attachments.data)
      }
      for (const comment of comments) {
        for (const item of [comment, ...(comment.replies ?? [])]) {
          if (item.attachment) await downloadMedia(directory, `comment-${safeId(item.id)}`, [item.attachment])
        }
      }
      await atomicWrite(path, `${JSON.stringify({ ...saved, comments }, null, 2)}\n`)
      if (!savedAlready) summary.saved++
    } catch (error) {
      if (error instanceof FacebookRateLimitError) throw error
      summary.failed++
      console.error(`Post ${post.id}: ${error instanceof Error ? error.message : String(error)}`)
      debug('Run with --resume to retry failed posts.')
    }
  }
}
