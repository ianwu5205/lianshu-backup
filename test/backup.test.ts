import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { backupPosts, postDirectory } from '../src/backup.ts'
import { authUrl, configureFacebookApi, FacebookRateLimitError, facebookPosts } from '../src/facebook.ts'

test('Facebook Login requests access to the authorized profile’s posts', () => {
  const url = new URL(authUrl('app', 'https://example.com/oauth/callback', 'state'))
  assert.equal(url.origin, 'https://www.facebook.com')
  assert.equal(url.searchParams.get('scope'), 'user_posts')
  assert.equal(url.searchParams.get('state'), 'state')
})

test('backs up paginated posts, media and replies, then refreshes comments on resume', async (t) => {
  configureFacebookApi({ madmax: true })
  t.after(() => configureFacebookApi({ madmax: false }))
  const cwd = await mkdtemp(join(tmpdir(), 'lianshu-backup-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const graph = 'https://graph.facebook.com/v27.0'
  const image = 'https://cdn.example.com/photo.jpg'
  const video = 'https://cdn.example.com/video.mp4'
  const first = {
    id: '12_34',
    created_time: '2026-12-08T00:00:00+0000',
    attachments: { data: [{ media: { image: { src: image } } }], paging: { next: `${graph}/12_34/attachments` } },
  }
  const older = { id: '12_33', created_time: '2026-12-07T00:00:00+0000' }
  let replyText = 'First reply'
  const fetch = t.mock.method(globalThis, 'fetch', async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.href === image || url.href === video) {
      assert.equal(init, undefined)
      return new Response(url.href === image ? 'photo' : 'video')
    }
    assert.equal(url.origin, new URL(graph).origin)
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer token')
    assert.equal(url.searchParams.has('access_token'), false)
    switch (url.pathname) {
      case '/v27.0/me': {
        const fields = url.searchParams.get('fields') ?? ''
        assert.match(fields, /^posts\.limit\(100\)/)
        if (fields.includes('.until(')) return Response.json({ posts: { data: [older] } })
        return Response.json({
          posts: {
            data: [first],
            paging: { next: `${graph}/12/posts?until=1733616000&access_token=token` },
          },
        })
      }
      case '/v27.0/12_34/attachments':
        return Response.json({ data: [{ media: { source: video } }] })
      case '/v27.0/12_34/comments':
        return Response.json({ data: [{ id: 'comment', comment_count: 1 }] })
      case '/v27.0/comment/comments':
        return Response.json({ data: [{ id: 'reply', message: replyText }] })
      case '/v27.0/12_33/comments':
        return Response.json({ data: [] })
      default:
        throw new Error(`Unexpected request to ${url.pathname}`)
    }
  })

  assert.deepEqual(await backupPosts(cwd, 'token', 'personal'), { saved: 2, failed: 0, stoppedAtExisting: false })
  const directory = postDirectory(cwd, first, 'personal')
  assert.equal(await readFile(join(directory, 'post-1.jpg'), 'utf8'), 'photo')
  assert.equal(await readFile(join(directory, 'post-2.mp4'), 'utf8'), 'video')
  const json = join(directory, '12_34.json')
  assert.equal(JSON.parse(await readFile(json, 'utf8')).comments[0].replies[0].message, replyText)
  assert.equal(fetch.mock.callCount(), 8)
  assert.deepEqual(await backupPosts(cwd, 'token', 'personal'), { saved: 0, failed: 0, stoppedAtExisting: true })
  assert.equal(fetch.mock.callCount(), 9)
  replyText = 'Updated reply'
  assert.deepEqual(await backupPosts(cwd, 'token', 'personal', false, true), { saved: 0, failed: 0, stoppedAtExisting: false })
  assert.equal(JSON.parse(await readFile(json, 'utf8')).comments[0].replies[0].message, 'First reply')
  assert.equal(fetch.mock.callCount(), 11)
  assert.deepEqual(await backupPosts(cwd, 'token', 'personal', false, true, 'backups', true), { saved: 0, failed: 0, stoppedAtExisting: false })
  assert.equal(JSON.parse(await readFile(json, 'utf8')).comments[0].replies[0].message, replyText)
  assert.equal(fetch.mock.callCount(), 16)
})

test('starts listing at --until and skips newer pages', async (t) => {
  configureFacebookApi({ madmax: true })
  t.after(() => configureFacebookApi({ madmax: false }))
  const cwd = await mkdtemp(join(tmpdir(), 'lianshu-backup-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const fields: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input))
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer token')
    if (url.pathname === '/v27.0/me') {
      fields.push(url.searchParams.get('fields') ?? '')
      return Response.json({
        posts: {
          data: [{ id: '12_old', created_time: '2018-10-02T14:50:35+0000' }],
        },
      })
    }
    if (url.pathname === '/v27.0/12_old/comments') return Response.json({ data: [] })
    throw new Error(`Unexpected request to ${url.pathname}`)
  })

  assert.deepEqual(
    await backupPosts(cwd, 'token', 'personal', false, true, 'backups', false, '1538491835'),
    { saved: 1, failed: 0, stoppedAtExisting: false },
  )
  assert.equal(fields.length, 1)
  assert.match(fields[0]!, /^posts\.limit\(100\)\.until\(1538491835\)\{/)
})

test('stops when Facebook returns HTTP 429', async (t) => {
  configureFacebookApi({ madmax: true })
  t.after(() => configureFacebookApi({ madmax: false }))
  t.mock.method(globalThis, 'fetch', async () => Response.json(
    { error: { message: 'User request limit reached', code: 17 } },
    { status: 429 },
  ))
  await assert.rejects(
    async () => {
      for await (const _ of facebookPosts('token')) {
        // drain
      }
    },
    (error: unknown) => {
      assert.ok(error instanceof FacebookRateLimitError)
      assert.match(error.message, /rate limited \(HTTP 429, Graph code 17\)/)
      assert.match(error.message, /resume the backup/)
      return true
    },
  )
})

test('stops backupPosts immediately when rate limited mid-page', async (t) => {
  configureFacebookApi({ madmax: true })
  t.after(() => configureFacebookApi({ madmax: false }))
  const cwd = await mkdtemp(join(tmpdir(), 'lianshu-backup-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const fetch = t.mock.method(globalThis, 'fetch', async (input: URL | string) => {
    const url = new URL(String(input))
    if (url.pathname === '/v27.0/me') {
      return Response.json({
        posts: {
          data: [
            { id: '12_1', created_time: '2026-12-08T00:00:00+0000' },
            { id: '12_2', created_time: '2026-12-07T00:00:00+0000' },
          ],
        },
      })
    }
    if (url.pathname === '/v27.0/12_1/comments') {
      return Response.json({ error: { message: 'Application request limit reached', code: 4 } }, { status: 403 })
    }
    throw new Error(`Unexpected request to ${url.pathname}`)
  })

  await assert.rejects(
    () => backupPosts(cwd, 'token', 'personal'),
    (error: unknown) => {
      assert.ok(error instanceof FacebookRateLimitError)
      assert.equal(error.resumeUntil, String(Date.parse('2026-12-08T00:00:00Z') / 1000 + 1))
      return true
    },
  )
  assert.equal(fetch.mock.callCount(), 2)
})

test('prints a Next command that keeps the backup mode after a rate-limit stop', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'lianshu-backup-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  await mkdir(join(cwd, '.credentials'))
  await writeFile(join(cwd, '.credentials', 'personal.json'), JSON.stringify({
    access_token: 'token', user_id: '12', name: 'Test', account: 'personal', expires_at: '2999-01-01T00:00:00.000Z',
  }))
  const mock = join(cwd, 'mock.mjs')
  await writeFile(mock, `globalThis.fetch = async (input) => {
  if (new URL(String(input)).pathname.endsWith('/me') && !process.env.LIMIT_FIRST_PAGE) {
    return Response.json({ posts: { data: [{ id: '12_1', created_time: '2026-12-08T00:00:00+0000' }] } })
  }
  return Response.json({ error: { code: 4 } }, { status: 403 })
}
`)
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
  const next = (args: string[], env: Record<string, string> = {}): string | undefined => {
    const result = spawnSync(process.execPath, [
      '--experimental-strip-types', '--import', pathToFileURL(mock).href,
      cli, '--account', 'personal', '--madmax', ...args,
    ], {
      cwd,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, FACEBOOK_APP_ID: 'app', FACEBOOK_APP_SECRET: 'secret', ...env },
    })
    assert.equal(result.status, 1, result.stderr)
    return result.stderr.split('\n').find((line) => line.startsWith('Next: '))
  }
  const base = 'Next: node dist/cli.js --account personal'
  const until = `--until ${Date.parse('2026-12-08T00:00:00Z') / 1000 + 1}`

  assert.equal(next([]), `${base} --resume ${until}`)
  assert.equal(next(['--full-backup']), `${base} --full-backup ${until}`)
  assert.equal(next(['--refresh-comments']), `${base} --resume --refresh-comments ${until}`)
  assert.equal(
    next(['--full-backup', '--refresh-comments', '--backup-folder', 'archive']),
    `${base} --full-backup --refresh-comments ${until} --backup-folder archive`,
  )
  assert.equal(next(['--full-backup'], { LIMIT_FIRST_PAGE: '1' }), `${base} --full-backup`)
})
