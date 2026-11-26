import fs from 'node:fs/promises'
import { constants } from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import { once } from 'node:events'
import path from 'node:path'
import { createHash } from 'node:crypto'
import sharp from 'sharp'
import request from 'supertest'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApp } from '../../server/app'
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
const status = () => request(app!).get('/api/archive/status').expect(200)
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
  app = undefined
  vi.restoreAllMocks()
  await fs.rm(root, { recursive: true, force: true })
})

function makeApp(options: Partial<Parameters<typeof createApp>[0]> = {}) {
  app = createApp({
    ai: { models: { generateContent: async () => ({ candidates: [] }) } }, strategy: { mode: 'apiKey', apiKey: 'unused' },
    dataFile, imagesDir: path.join(root, 'images'), referencesDir: path.join(root, 'references'),
    localAuthSession: session, agentApiToken: 'archive-test-agent', galleryRepository: repository,
    archiveDir: target, archiveRetryBaseDelayMs: 40,
    imageGenerationProvider: { generateImage: async () => ({ buffer: png, mimeType: 'image/png' }) },
    ...options,
  })
  return app
}

async function initialize(config: { defaultSubdir?: string; rules?: Array<{ match: string; subdir: string }> } = {}) {
  const { initializeArchive } = await import('../../server/gallery/archive-config')
  await fs.mkdir(target)
  return initializeArchive(dataFile, target, config)
}

async function manualSave(id: string, assetType: 'work' | 'recipe' = 'work') {
  const filename = `${id}.png`
  await fs.writeFile(path.join(root, 'images', filename), png)
  const at = '2026-11-26T09:00:00.000Z'
  const task: GenerationTask = {
    id, key: id, scope, status: 'completed', input: { ...input, referenceFilenames: [] },
    createdAt: at, updatedAt: at, completedAt: at, attemptCount: 1,
    result: { ...input, filename, width: 3, height: 2 },
  }
  const resources = await repository.readResources()
  await repository.saveResources({ ...resources, generationTasks: [...(resources.generationTasks ?? []), task] })
  return (await request(app!).post('/api/generate/save').send({ taskId: id, assetType, prompt: 'ignored' }).expect(200)).body as GalleryImage
}

async function waitForCount(state: string, count: number) {
  await vi.waitFor(async () => expect((await status()).body.counts[state]).toBe(count))
}

it('leaves archive disabled if the host target was not initialized and denies Agent access', async () => {
  makeApp()
  expect((await status()).body).toMatchObject({ enabled: false, counts: { published: 0 } })
  await request(app!).get('/api/archive/status').set('Authorization', 'Bearer archive-test-agent').expect(403)
  await request(app!).post('/api/archive/retry').set('Authorization', 'Bearer archive-test-agent').expect(403)
  await request(app!).post('/api/archive/retry').send({ path: target }).expect(400)
  await request(app!).post('/api/archive/retry').type('text').send(target).expect(400)
  await request(app!).post('/api/archive/retry').query({ path: target }).expect(400)
})

it('validates cross-platform directory names and never initializes an absent root', async () => {
  const { initializeArchive, validArchiveSubdir } = await import('../../server/gallery/archive-config')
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

it('archives only new server-confirmed works, with first-match sorting and legacy index compatibility', async () => {
  const old: GalleryImage = { id: 'old', filename: 'old.png', prompt: 'blue', width: 3, height: 2, tags: [],
    referenceImages: [], favorited: false, createdAt: '2026-10-01', assetType: 'work' }
  await fs.writeFile(dataFile, JSON.stringify({ images: [old] }))
  await initialize({ rules: [{ match: 'bLuE', subdir: 'First' }, { match: '三视图', subdir: '三视图' }] })
  makeApp()
  expect((await status()).body.counts.pending).toBe(0)
  expect((await request(app!).get('/api/settings/runtime').expect(200)).body.serverArchiveEnabled).toBe(true)
  const manual = await manualSave('manual')
  await manualSave('recipe-only', 'recipe')
  // A legacy caller may save an existing asset, but it cannot attest generation provenance.
  await fs.writeFile(path.join(root, 'images', old.filename), png)
  await request(app!).post('/api/generate/save').send({ filename: old.filename, prompt: 'blue' }).expect(200)
  expect((await records())).toEqual([expect.objectContaining({
    workId: manual.id, relativePath: `First/${formatWorkJpegFilename(manual)}`, status: 'pending',
  })])
  expect((await index()).images).toEqual(expect.arrayContaining([expect.objectContaining({ id: manual.id }), old]))
  await app!.locals.startWorkArchive()
  const taskId = (await request(app!).post('/api/generation-tasks').send({
    ...input, key: 'auto', prompt: 'No matching keyword',
  }).expect(202)).body.id
  await waitForCount('published', 2)
  const journal = await records()
  const automatic = (await request(app!).get(`/api/generation-tasks/${taskId}`).expect(200)).body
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
  makeApp()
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
  await request(app!).post('/api/archive/retry').expect(202)
  await waitForCount('waiting_disk', 2)
  expect(await fs.readdir(target)).toEqual([marker])
  await request(app!).delete(`/api/images/${parked.id}`).expect(200)
  await request(app!).delete(`/api/images/${cancelled.id}`).expect(200)
  await request(app!).delete(`/api/trash/${cancelled.id}`).send({ confirm: true }).expect(200)
  await waitForCount('cancelled', 1)
  await fs.rename(target, path.join(root, 'foreign'))
  await fs.rename(moved, target)
  await request(app!).post('/api/archive/retry').expect(202)
  expect(await fs.readdir(target)).toEqual([marker])
  await request(app!).post(`/api/trash/${parked.id}/restore`).expect(200)
  await waitForCount('published', 1)
  const external = path.join(target, formatWorkJpegFilename(parked))
  const jpeg = await fs.readFile(external)
  await request(app!).delete(`/api/images/${parked.id}`).expect(200)
  await request(app!).delete(`/api/trash/${parked.id}`).send({ confirm: true }).expect(200)
  expect(await fs.readFile(external)).toEqual(jpeg)
  await waitForCount('published', 1)
})

it('never overwrites conflicts, and uses exclusive copy when hard links are unsupported', async () => {
  await initialize()
  makeApp()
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
  makeApp()
  await manualSave('unsafe')
  const outside = path.join(root, 'outside')
  await fs.mkdir(outside)
  await fs.symlink(outside, path.join(target, 'linked'), 'junction')
  await app!.locals.startWorkArchive()
  await waitForCount('failed', 1)
  expect(await fs.readdir(outside)).toEqual([])
})

it('reconciles an already published file on restart without re-encoding or changing the frozen path', async () => {
  await initialize({ defaultSubdir: 'Original' })
  makeApp()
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
  const { initializeArchive } = await import('../../server/gallery/archive-config')
  await initializeArchive(dataFile, target, { defaultSubdir: 'Updated' })
  makeApp()
  await app!.locals.startWorkArchive()
  await waitForCount('published', 1)
  expect(await fs.readFile(path.join(target, relativePath))).toEqual(existing)
  expect(await fs.readdir(target)).toEqual(expect.arrayContaining(['Original', marker]))
  await expect(fs.lstat(path.join(target, 'Updated'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('automatically backfills a waiting item after the authorized disk returns, without a retry request', async () => {
  const config = await initialize()
  makeApp()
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
  await new Promise<void>(resolve => probe.close(() => resolve()))
  const server = makeApp({
    userAuthMode: 'cloudflare_access', localAccessPort: 0, remoteAccessPort: address.port,
    cloudflareAccessSession: session,
    cloudflareAccessVerifier: { verify: async assertion => assertion === 'valid' ? { email: session.user.email } : null },
  }).listen(address.port, '127.0.0.1')
  try {
    await once(server, 'listening')
    const remote = request(server)
    await remote.get('/api/archive/status').expect(401)
    await remote.post('/api/archive/retry').expect(401)
    await remote.get('/api/archive/status').set('Authorization', 'Bearer archive-test-agent').expect(403)
    await remote.post('/api/archive/retry').set('Authorization', 'Bearer archive-test-agent').expect(403)
    const response = await remote.get('/api/archive/status').set('Cf-Access-Jwt-Assertion', 'valid').expect(200)
    expect(response.body.enabled).toBe(true)
    expect(JSON.stringify(response.body)).not.toContain(target)
    await remote.post('/api/archive/retry').set('Cf-Access-Jwt-Assertion', 'valid').expect(202)
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})
