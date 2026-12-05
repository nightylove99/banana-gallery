import fs from 'node:fs/promises'
import { constants } from 'node:fs'
import type { Server } from 'node:http'
import os from 'node:os'
import net from 'node:net'
import { once } from 'node:events'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import sharp from 'sharp'
import request from 'supertest'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApp } from '../../server/app'
import { archiveSubdir, initializeArchive, readArchiveConfig } from '../../server/gallery/archive-config'
import { JsonGalleryRepository } from '../../server/gallery/json-gallery-repository'
import { formatWorkJpegFilename } from '../../server/gallery/work-download'
import type { GalleryImage, GenerationTask } from '../../src/types'

const session = { user: { id: 'owner', email: 'owner@local' }, workspace: { id: 'personal', name: 'Personal' } }
const scope = { userId: 'owner', ownerUserId: 'owner', workspaceId: 'personal' }
const input = {
  prompt: 'Draw a 三视图, BLUE on white', provider: 'google', model: 'gemini-nano-banana-2.1',
  referenceFilenames: [], aspectRatio: '1:1', imageSize: '2K',
} as const
let root: string
let target: string
let dataFile: string
let repository: JsonGalleryRepository
let png: Buffer
let app: ReturnType<typeof createApp> | undefined
let server: Server | undefined
const localRequest = () => request(server!)
const status = () => localRequest().get('/api/archive/status').expect(200)
const index = () => fs.readFile(dataFile, 'utf8').then(JSON.parse)
const records = async () => (await index()).archiveRecords
const marker = '.banana-gallery-archive.json'

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'banana-local-archive-'))
  target = path.join(root, 'mounted')
  dataFile = path.join(root, 'gallery-data.json')
  repository = new JsonGalleryRepository(dataFile)
  png = await sharp({ create: { width: 3, height: 2, channels: 3, background: 'blue' } }).png().toBuffer()
})
afterEach(async () => {
  await app?.locals.stopTaskQueue()
  await app?.locals.stopWorkArchive?.()
  if (server) await closeServer(server)
  server = undefined
  app = undefined
  vi.restoreAllMocks()
  await fs.rm(root, { recursive: true, force: true })
})

function closeServer(listener: net.Server) {
  return new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
}

async function makeApp(options: Partial<Parameters<typeof createApp>[0]> = {}, port = 0) {
  if (server) await closeServer(server)
  app = createApp({
    ai: { models: { generateContent: async () => ({ candidates: [] }) } }, strategy: { mode: 'apiKey', apiKey: 'unused' },
    dataFile, imagesDir: path.join(root, 'images'), referencesDir: path.join(root, 'references'),
    localAuthSession: session, agentApiToken: 'archive-test-agent', galleryRepository: repository,
    archiveDir: target, archiveRetryBaseDelayMs: 40,
    // Thumbnail warmup is unrelated to archiving and can race temp-directory cleanup.
    thumbnailCache: { get: async source => source, warm: async source => source },
    imageGenerationProvider: { generateImage: async () => ({ buffer: png, mimeType: 'image/png' }) },
    ...options,
  })
  server = app.listen(port, '127.0.0.1')
  await once(server, 'listening')
}

async function initialize(config: Parameters<typeof initializeArchive>[2] = {}) {
  await fs.mkdir(target)
  return initializeArchive(dataFile, target, config)
}

async function manualSave(id: string, assetType: 'work' | 'recipe' = 'work', prompt: string = input.prompt) {
  const filename = `${id}.png`
  await fs.writeFile(path.join(root, 'images', filename), png)
  const at = '2026-11-26T09:00:00.000Z'
  const task: GenerationTask = {
    id, key: id, scope, status: 'completed', input: { ...input, prompt, referenceFilenames: [] },
    createdAt: at, updatedAt: at, completedAt: at, attemptCount: 1,
    result: { ...input, prompt, filename, width: 3, height: 2 },
  }
  const resources = await repository.readResources()
  await repository.saveResources({ ...resources, generationTasks: [...(resources.generationTasks ?? []), task] })
  return (await localRequest().post('/api/generate/save').send({ taskId: id, assetType, prompt: 'ignored' }).expect(200)).body as GalleryImage
}

async function waitForCount(state: string, count: number) {
  await vi.waitFor(async () => expect((await status()).body.counts[state]).toBe(count))
}

it('leaves archive disabled if the host target was not initialized and denies Agent access', async () => {
  await makeApp()
  expect((await status()).body).toMatchObject({ enabled: false, counts: { published: 0 } })
  await localRequest().get('/api/archive/status').set('Authorization', 'Bearer archive-test-agent').expect(403)
  await localRequest().post('/api/archive/retry').set('Authorization', 'Bearer archive-test-agent').expect(403)
  await localRequest().post('/api/archive/retry').send({ path: target }).expect(400)
  await localRequest().post('/api/archive/retry').type('text').send(target).expect(400)
  await localRequest().post('/api/archive/retry').query({ path: target }).expect(400)
})

it('validates cross-platform directory names and never initializes an absent root', async () => {
  const { validArchiveSubdir } = await import('../../server/gallery/archive-config')
  for (const name of ['../bad', 'a/b', 'a\\b', '.', '..', 'a..b', 'CON.txt', 'lpt9', 'COM¹', 'x.', 'x ', 'x:y', 'a\0b']) {
    expect(validArchiveSubdir(name), name).toBe(false)
  }
  for (const name of ['', '三视图', 'Blue images']) expect(validArchiveSubdir(name), name).toBe(true)
  await expect(initializeArchive(dataFile, target)).rejects.toThrow()
  await expect(fs.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' })
  const first = await initialize()
  const second = await initializeArchive(dataFile, target)
  expect(second.targetToken).toBe(first.targetToken)
})

it('continues to the next matching rule on any case-insensitive exclusion', async () => {
  await initialize({ rules: [
    { match: '三视图', exclude: ['参考图', 'Reference Only'], subdir: 'Views' },
    { match: 'BLUE', exclude: [], subdir: 'Blue' },
  ] })
  await makeApp()
  const reference = await manualSave('reference', 'work', '以本次上传的角色三视图参考图为唯一人物依据，blue')
  const english = await manualSave('english', 'work', '三视图 (REFERENCE ONLY), Blue')
  const actual = await manualSave('actual')
  expect((await records()).map((row: { relativePath: string }) => row.relativePath)).toEqual([
    `Blue/${formatWorkJpegFilename(reference)}`,
    `Blue/${formatWorkJpegFilename(english)}`,
    `Views/${formatWorkJpegFilename(actual)}`,
  ])
})

it('initializes targets from overrides and completes a hand-edited config without a token', async () => {
  const secondary = await fs.mkdtemp(path.join(root, 'secondary-'))
  const additional = await fs.mkdtemp(path.join(root, 'additional-'))
  const first = await initialize({ targets: { secondary: { dir: secondary + path.sep } } })
  expect(first.targets?.secondary).toEqual({
    dir: secondary, ...JSON.parse(await fs.readFile(path.join(secondary, marker), 'utf8')),
  })
  const file = path.join(root, '.archive-config.json')
  await fs.writeFile(file, JSON.stringify({
    ...first, targets: { ...first.targets, additional: { dir: additional } },
    rules: [{ match: '三视图', target: 'additional' }],
  }))
  expect(() => readArchiveConfig(dataFile, target)).toThrow('归档配置无效')
  const completed = await initializeArchive(dataFile, target)
  expect(completed.targetToken).toBe(first.targetToken)
  expect(completed.targets?.secondary).toEqual(first.targets?.secondary)
  expect(completed.targets?.additional).toEqual({
    dir: additional, ...JSON.parse(await fs.readFile(path.join(additional, marker), 'utf8')),
  })
  expect(readArchiveConfig(dataFile, target)).toEqual(completed)
})

it('accepts legacy config and same-directory aliases, but rejects ambiguous tokens and malformed rules or targets', async () => {
  const config = await initialize({ rules: [{ match: 'blue', subdir: 'Old' }] })
  expect(readArchiveConfig(dataFile, target)).toEqual(config)
  expect(archiveSubdir('Blue', config)).toBe('Old')
  const file = path.join(root, '.archive-config.json')
  const other = path.join(root, 'other')
  const token = randomUUID()
  const writeConfig = (overrides: object) => fs.writeFile(file, JSON.stringify({ ...config, ...overrides }))
  for (const invalid of [
    { targets: [] }, { targets: null }, { targets: { ' ': { dir: other, targetToken: token } } },
    { targets: { invalid: { dir: 'relative', targetToken: token } } },
    { targets: { invalid: { dir: other, targetToken: 'bad' } } },
    { targets: { invalid: { dir: other, targetToken: config.targetToken } } },
    { targets: { a: { dir: other, targetToken: token }, b: { dir: target, targetToken: token } } },
    { rules: [{ match: 'blue', target: 'toString', subdir: '' }] },
    { rules: [{ match: 'blue', target: 'missing', subdir: '' }] },
    { rules: [{ match: 'blue' }] },
    { targets: { a: { dir: other, targetToken: token } }, rules: [{ match: 'blue', target: 'a', subdir: '../bad' }] },
    ...[null, 'blue', ['  '], [42]].map(exclude => ({ rules: [{ match: 'blue', subdir: '', exclude }] })),
  ]) {
    await writeConfig(invalid)
    expect(() => readArchiveConfig(dataFile, target), JSON.stringify(invalid)).toThrow('归档配置无效')
  }
  await writeConfig({ targets: { alias: { dir: target + path.sep, targetToken: config.targetToken } } })
  expect(readArchiveConfig(dataFile, target)?.targets?.alias).toEqual({ dir: target, targetToken: config.targetToken })
})

it('does not initialize an absent or symlinked independent target', async () => {
  await fs.mkdir(target)
  const missing = path.join(root, 'absent')
  const linked = path.join(root, 'linked')
  const outside = await fs.mkdtemp(path.join(root, 'outside-'))
  await fs.symlink(outside, linked, 'junction')
  await expect(initializeArchive(dataFile, target, { targets: { extra: { dir: missing } } })).rejects.toThrow()
  await expect(fs.lstat(missing)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(initializeArchive(dataFile, target, { targets: { extra: { dir: linked } } })).rejects.toThrow()
  expect(await fs.readdir(outside)).toEqual([])
})

it('rejects an independent marker copied from the main disk without rewriting the config', async () => {
  await initialize()
  const secondary = await fs.mkdtemp(path.join(root, 'secondary-'))
  await fs.copyFile(path.join(target, marker), path.join(secondary, marker))
  const file = path.join(root, '.archive-config.json')
  const previous = await fs.readFile(file, 'utf8')
  await expect(initializeArchive(dataFile, target, {
    targets: { secondary: { dir: secondary } },
  })).rejects.toThrow('归档配置无效')
  expect(await fs.readFile(file, 'utf8')).toBe(previous)
})

it('publishes directly to an independent root or its selected subdir without persisting or exposing host paths', async () => {
  const secondary = await fs.mkdtemp(path.join(root, 'secondary-'))
  const config = await initialize({
    targets: { secondary: { dir: secondary } },
    rules: [
      { match: 'folder', target: 'secondary', subdir: 'Views' },
      { match: '三视图', target: 'secondary' },
    ],
  })
  await makeApp()
  const direct = await manualSave('direct')
  const nested = await manualSave('nested', 'work', 'folder 三视图')
  const primary = await manualSave('primary', 'work', 'unmatched')
  const token = config.targets?.secondary.targetToken
  expect(await records()).toEqual([
    expect.objectContaining({ targetToken: token, relativePath: formatWorkJpegFilename(direct) }),
    expect.objectContaining({ targetToken: token, relativePath: `Views/${formatWorkJpegFilename(nested)}` }),
    expect.objectContaining({ targetToken: config.targetToken, relativePath: formatWorkJpegFilename(primary) }),
  ])
  await app!.locals.startWorkArchive()
  await waitForCount('published', 3)
  for (const file of [
    path.join(secondary, formatWorkJpegFilename(direct)),
    path.join(secondary, 'Views', formatWorkJpegFilename(nested)),
    path.join(target, formatWorkJpegFilename(primary)),
  ]) {
    expect((await sharp(await fs.readFile(file)).metadata()).format).toBe('jpeg')
  }
  const encodedPath = JSON.stringify(secondary).slice(1, -1)
  expect(await fs.readFile(dataFile, 'utf8')).not.toContain(encodedPath)
  const response = await status()
  expect(response.text).not.toContain(encodedPath)
  expect(response.text).not.toContain(token)
})

it.each(['missing', 'wrong marker', 'symlinked root', 'removed config'])(
  'keeps an independent archive waiting without falling back to the main disk: %s', async scenario => {
    const secondary = await fs.mkdtemp(path.join(root, 'secondary-'))
    await initialize({
      targets: { secondary: { dir: secondary } },
      rules: [{ match: '三视图', target: 'secondary' }],
    })
    await makeApp()
    await manualSave('waiting')
    const moved = path.join(root, 'unplugged')
    if (scenario === 'wrong marker') {
      await fs.writeFile(path.join(secondary, marker), JSON.stringify({ targetToken: randomUUID() }))
    } else if (scenario === 'removed config') {
      await app!.locals.stopTaskQueue()
      await initializeArchive(dataFile, target, { targets: {}, rules: [] })
      await makeApp()
    } else {
      await fs.rename(secondary, moved)
      if (scenario === 'symlinked root') await fs.symlink(moved, secondary, 'junction')
    }
    await app!.locals.startWorkArchive()
    await waitForCount('waiting_disk', 1)
    const response = await status()
    expect(response.body.recentErrors[0].status).toBe('waiting_disk')
    expect(response.text).not.toContain(JSON.stringify(secondary).slice(1, -1))
    expect(await fs.readdir(target)).toEqual([marker])
    if (scenario === 'missing') await expect(fs.lstat(secondary)).rejects.toMatchObject({ code: 'ENOENT' })
    else expect(await fs.readdir(secondary)).toEqual([marker])
  },
)

it('archives only new server-confirmed works, with first-match sorting and legacy index compatibility', async () => {
  const old: GalleryImage = { id: 'old', filename: 'old.png', prompt: 'blue', width: 3, height: 2, tags: [],
    referenceImages: [], favorited: false, createdAt: '2026-10-01', assetType: 'work' }
  await fs.writeFile(dataFile, JSON.stringify({ images: [old] }))
  await initialize({ rules: [{ match: 'bLuE', subdir: 'First' }, { match: '三视图', subdir: '三视图' }] })
  await makeApp()
  expect((await status()).body.counts.pending).toBe(0)
  expect((await localRequest().get('/api/settings/runtime').expect(200)).body.serverArchiveEnabled).toBe(true)
  const manual = await manualSave('manual')
  await manualSave('recipe-only', 'recipe')
  // A legacy caller may save an existing asset, but it cannot attest generation provenance.
  await fs.writeFile(path.join(root, 'images', old.filename), png)
  await localRequest().post('/api/generate/save').send({ filename: old.filename, prompt: 'blue' }).expect(200)
  expect((await records())).toEqual([expect.objectContaining({
    workId: manual.id, relativePath: `First/${formatWorkJpegFilename(manual)}`, status: 'pending',
  })])
  expect((await index()).images).toEqual(expect.arrayContaining([expect.objectContaining({ id: manual.id }), old]))
  await app!.locals.startWorkArchive()
  const taskId = (await localRequest().post('/api/generation-tasks').send({
    ...input, key: 'auto', prompt: 'No matching keyword',
  }).expect(202)).body.id
  await waitForCount('published', 2)
  const journal = await records()
  const automatic = (await localRequest().get(`/api/generation-tasks/${taskId}`).expect(200)).body
  expect(automatic.workCode).toMatch(/^#[A-Z0-9]+$/)
  const autoRecord = journal.find((row: { relativePath: string }) => row.relativePath.endsWith(`_${automatic.workCode}.jpg`))
  expect(autoRecord.relativePath).toMatch(/^\d{4}-\d{2}-\d{2}_#[A-Z0-9]+\.jpg$/)
  for (const row of journal) {
    const jpeg = await fs.readFile(path.join(target, row.relativePath))
    expect((await sharp(jpeg).metadata()).format).toBe('jpeg')
    expect(row.sha256).toBe(createHash('sha256').update(jpeg).digest('hex'))
  }
})

it('waits for the authorized disk, pauses trashed work, and cancels permanently deleted work', async () => {
  await initialize()
  await makeApp()
  const parked = await manualSave('parked')
  const cancelled = await manualSave('cancelled')
  const moved = path.join(root, 'unplugged')
  await fs.rename(target, moved)
  await app!.locals.startWorkArchive()
  await waitForCount('waiting_disk', 2)
  expect((await status()).body.enabled).toBe(true)
  await expect(fs.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' })
  await fs.mkdir(target)
  await fs.writeFile(path.join(target, marker), JSON.stringify({ targetToken: 'foreign-disk' }))
  await localRequest().post('/api/archive/retry').expect(202)
  await waitForCount('waiting_disk', 2)
  expect(await fs.readdir(target)).toEqual([marker])
  await localRequest().delete(`/api/images/${parked.id}`).expect(200)
  await localRequest().delete(`/api/images/${cancelled.id}`).expect(200)
  await localRequest().delete(`/api/trash/${cancelled.id}`).send({ confirm: true }).expect(200)
  await waitForCount('cancelled', 1)
  await fs.rename(target, path.join(root, 'foreign'))
  await fs.rename(moved, target)
  await localRequest().post('/api/archive/retry').expect(202)
  expect(await fs.readdir(target)).toEqual([marker])
  await localRequest().post(`/api/trash/${parked.id}/restore`).expect(200)
  await waitForCount('published', 1)
  const external = path.join(target, formatWorkJpegFilename(parked))
  const jpeg = await fs.readFile(external)
  await localRequest().delete(`/api/images/${parked.id}`).expect(200)
  await localRequest().delete(`/api/trash/${parked.id}`).send({ confirm: true }).expect(200)
  expect(await fs.readFile(external)).toEqual(jpeg)
  await waitForCount('published', 1)
})

it('never overwrites conflicts, and uses exclusive copy when hard links are unsupported', async () => {
  await initialize()
  await makeApp()
  const conflicting = await manualSave('conflicting')
  const fallback = await manualSave('fallback')
  const existing = path.join(target, formatWorkJpegFilename(conflicting))
  await fs.writeFile(existing, 'do not overwrite')
  const link = fs.link.bind(fs)
  vi.spyOn(fs, 'link').mockImplementation((source, destination) =>
    destination === path.join(target, formatWorkJpegFilename(fallback))
      ? Promise.reject(Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }))
      : link(source, destination))
  const copy = vi.spyOn(fs, 'copyFile')
  await app!.locals.startWorkArchive()
  await waitForCount('conflict', 1)
  await waitForCount('published', 1)
  expect(await fs.readFile(existing, 'utf8')).toBe('do not overwrite')
  expect(copy).toHaveBeenCalledWith(expect.any(String), path.join(target, formatWorkJpegFilename(fallback)), constants.COPYFILE_EXCL)
  const body = (await status()).body
  expect(body.recentErrors[0]).toMatchObject({ status: 'conflict', message: expect.any(String) })
  expect(JSON.stringify(body)).not.toContain(root)
})

it('rejects a symlink at the selected subdirectory without writing through it', async () => {
  await initialize({ defaultSubdir: 'linked' })
  await makeApp()
  await manualSave('unsafe')
  const outside = path.join(root, 'outside')
  await fs.mkdir(outside)
  await fs.symlink(outside, path.join(target, 'linked'), 'junction')
  await app!.locals.startWorkArchive()
  await waitForCount('failed', 1)
  expect(await fs.readdir(outside)).toEqual([])
})

it('reconciles an old receipt without re-encoding or rerouting it to a new independent target', async () => {
  await initialize({ defaultSubdir: 'Original' })
  await makeApp()
  const work = await manualSave('receipt')
  const journal = repository.saveArchiveRecords.bind(repository)
  const failReceipt = vi.spyOn(repository, 'saveArchiveRecords').mockImplementation(rows => {
    if (rows.some(row => row.status === 'published')) throw new Error('index temporarily unavailable')
    journal(rows)
  })
  await app!.locals.startWorkArchive()
  await waitForCount('failed', 1)
  await app!.locals.stopWorkArchive()
  failReceipt.mockRestore()
  const [{ sha256, relativePath }] = await records()
  expect(relativePath).toBe(`Original/${formatWorkJpegFilename(work)}`)
  const existing = await fs.readFile(path.join(target, relativePath))
  expect(sha256).toBe(createHash('sha256').update(existing).digest('hex'))
  await fs.unlink(path.join(root, 'images', work.filename))
  const secondary = await fs.mkdtemp(path.join(root, 'secondary-'))
  await initializeArchive(dataFile, target, {
    defaultSubdir: 'Updated',
    targets: { secondary: { dir: secondary } },
    rules: [{ match: '三视图', target: 'secondary' }],
  })
  await makeApp()
  await app!.locals.startWorkArchive()
  await waitForCount('published', 1)
  expect(await fs.readFile(path.join(target, relativePath))).toEqual(existing)
  expect(await fs.readdir(secondary)).toEqual([marker])
  expect(await fs.readdir(target)).toEqual(expect.arrayContaining(['Original', marker]))
  await expect(fs.lstat(path.join(target, 'Updated'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('automatically backfills a waiting item after the authorized disk returns, without a retry request', async () => {
  const config = await initialize()
  await makeApp()
  const work = await manualSave('automatic-backfill')
  const unplugged = path.join(root, 'unplugged')
  await fs.rename(target, unplugged)
  await app!.locals.startWorkArchive()
  await waitForCount('waiting_disk', 1)
  expect((await records())[0]).toMatchObject({ targetToken: config.targetToken, nextAttemptAt: expect.any(Number) })
  await fs.rename(unplugged, target)
  await waitForCount('published', 1)
  expect(await fs.readdir(target)).toEqual(expect.arrayContaining([marker, formatWorkJpegFilename(work)]))
})

it('keeps archive status and retry behind the Cloudflare Access session on the remote listener', async () => {
  await initialize()
  const probe = net.createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const address = probe.address() as net.AddressInfo
  await closeServer(probe)
  await makeApp({
    userAuthMode: 'cloudflare_access', localAccessPort: 0, remoteAccessPort: address.port,
    cloudflareAccessSession: session,
    cloudflareAccessVerifier: { verify: async assertion => assertion === 'valid' ? { email: session.user.email } : null },
  }, address.port)
  const remote = localRequest()
  await remote.get('/api/archive/status').expect(401)
  await remote.post('/api/archive/retry').expect(401)
  await remote.get('/api/archive/status').set('Authorization', 'Bearer archive-test-agent').expect(403)
  await remote.post('/api/archive/retry').set('Authorization', 'Bearer archive-test-agent').expect(403)
  const response = await remote.get('/api/archive/status').set('Cf-Access-Jwt-Assertion', 'valid').expect(200)
  expect(response.body.enabled).toBe(true)
  expect(JSON.stringify(response.body)).not.toContain(target)
  await remote.post('/api/archive/retry').set('Cf-Access-Jwt-Assertion', 'valid').expect(202)
})

it('serializes batch trash with an archive already publishing its JPEG', async () => {
  await initialize()
  await makeApp()
  const work = await manualSave('publication-race')
  const filename = formatWorkJpegFilename(work)
  const link = fs.link.bind(fs)
  let entered!: () => void
  const publishing = new Promise<void>(resolve => { entered = resolve })
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  vi.spyOn(fs, 'link').mockImplementation(async (source, destination) => {
    if (destination === path.join(target, filename)) { entered(); await held }
    return link(source, destination)
  })
  await app!.locals.startWorkArchive()
  await publishing
  const batch = localRequest().post('/api/organization/batch')
    .send({targets:[{id:work.id,version:work.version ?? 0}],action:{type:'trash'}}).then(response => response)
  try {
    // Other gallery requests can proceed; trash cannot complete while publication holds its gate.
    await localRequest().get('/api/trash').expect(200)
    const completedWhilePublishing = await Promise.race([batch.then(() => true), new Promise<false>(resolve => setTimeout(() => resolve(false), 150))])
    expect(completedWhilePublishing).toBe(false)
  } finally {
    release()
    expect((await batch).body.results[0].ok).toBe(true)
  }
  expect((await localRequest().get('/api/trash')).body[0].id).toBe(work.id)
})
