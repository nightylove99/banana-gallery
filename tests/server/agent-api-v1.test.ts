import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import request from 'supertest'
import { afterEach, expect, it } from 'vitest'
import { createApp } from '../../server/app'
import { loadAppEnv, type UserAuthMode } from '../../server/config/env'
import { workCode } from '../../server/gallery/work-code'
import type { GalleryImage, GenerationTask } from '../../src/types'

const token = 'fixture-agent-token'
const session = { user: { id: 'u', email: 'fixture@example.test' }, workspace: { id: 'w', name: 'Fixture' } }
const work: GalleryImage = {
  id: 'work', filename: 'old.png', prompt: 'original prompt', referenceImages: [],
  tags: [], favorited: false, assetType: 'work', createdAt: '2026-01-01T00:00:00Z', width: 1, height: 1,
}
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC', 'base64')
const diagnostics = 'private-provider-response at /private/upstream/debug.txt'
const task: GenerationTask = {
  id: 'old-task', key: 'old-key', scope: { workspaceId: 'w', userId: 'u' },
  status: 'failed', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  input: { prompt: 'old', provider: 'demo', model: 'banana-demo-v1', aspectRatio: '1:1', referenceFilenames: [] },
  error: diagnostics, workSaveError: diagnostics, upstreamTaskId: diagnostics, runnerId: diagnostics,
  failure: { category: 'unknown', message: diagnostics, requestId: diagnostics, detail: diagnostics, retryable: false, uncertain: false },
}

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
})

function fixture(mode: UserAuthMode = 'local', apiToken = token, images = [work]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'banana-agent-api-'))
  const dataFile = path.join(root, 'gallery-data.json')
  fs.writeFileSync(dataFile, JSON.stringify({ images, resources: { generationTasks: [task] } }))
  const app = createApp({
    ai: { models: { generateContent: async () => ({ candidates: [] }) } },
    strategy: { mode: 'demo', model: 'banana-demo-v1' },
    imageGenerationProviders: {
      google: { generateImage: async () => ({ buffer: png, mimeType: 'image/png' }) },
    },
    dataFile, imagesDir: path.join(root, 'images'), referencesDir: path.join(root, 'references'),
    userAuthMode: mode, agentApiToken: apiToken,
    localAuthSession: mode === 'local' ? session : undefined,
    cloudflareAccessSession: mode === 'cloudflare_access' ? session : undefined,
    cloudflareAccessVerifier: { verify: async () => null },
    allowServerSideImport: true,
  })
  fs.writeFileSync(path.join(root, 'images', 'old.png'), png)
  cleanup.push(async () => {
    await app.locals.stopTaskQueue()
    fs.rmSync(root, { recursive: true, force: true })
  })
  return { api: request(app), dataFile }
}

it('loads an optional instance token without changing the default', () => {
  expect(loadAppEnv({}).agentApiToken).toBeUndefined()
  expect(loadAppEnv({ BANANA_GALLERY_API_TOKEN: token }).agentApiToken).toBe(token)
})

it.each(['local', 'cloudflare_access'] as const)('restricts agent credentials in %s mode', async mode => {
  const { api, dataFile } = fixture(mode)
  const auth = { Authorization: `Bearer ${token}` }
  const before = fs.readFileSync(dataFile, 'utf8')
  await api.get('/api/v1/models').set(auth).expect(200)
  await api.get('/api/v1/models').set('Authorization', 'Bearer invalid-secret').expect(401)
  await api.get('/api/v1/models').expect(mode === 'local' ? 200 : 401)
  await api.delete('/api/images/work').set(auth).expect(403)
  await api.get('/api/trash').set(auth).expect(403)
  await api.delete('/api/trash/work').set(auth).send({ confirm: true, expectedVersion: 1 }).expect(403)
  await api.post('/api/trash/work/restore').set(auth).send({ expectedVersion: 1 }).expect(403)
  await api.post('/api/generation-tasks/trash-all').set(auth).expect(403)
  await api.post('/api/import').set(auth).send({ markdownPath: 'not-allowed', vaultImagesPath: 'not-allowed' }).expect(403)
  await api.post('/api/gallery/duplicate-pairs/merge').set(auth).send({ keepId: 'work' }).expect(403)
  await api.post('/api/organization/batch').set(auth).send({ favorited: true }).expect(403)
  await api.post('/api/images/work/copy').set(auth).expect(403)
  await api.post('/api/v1/works/import/extra').set(auth).expect(403)
  await api.post('/api/v1/works/work/copy/extra').set(auth).expect(403)
  await api.get('/api/personal/backups').set(auth).expect(403)
  await api.post('/api/personal/backups').set(auth).expect(403)
  await api.patch('/api/images/work').set(auth).send({ title: 'not allowed' }).expect(403)
  await api.post('/api/images').set(auth).attach('image', png, 'not-allowed.png').expect(403)
  expect(fs.readFileSync(dataFile, 'utf8')).toBe(before)
})

it('keeps zero-config local web and v1 access', async () => {
  const { api } = fixture('local', '')
  await api.get('/api/v1/models').expect(200)
  await api.get('/api/v1/tasks/old-task').expect(200)
    .expect(({ text }) => expect(text).not.toContain(diagnostics))
  await api.get('/api/generation-tasks/old-task').expect(200)
    .expect(({ body }) => expect(body.error).toBe(diagnostics))
  await api.delete('/api/images/work').expect(200)
})

it.each([false, true])('imports client bytes and copies active gallery entries (Agent token: %s)', async agent => {
  const generation = { provider: 'google', model: 'gemini-nano-banana-2.1', aspectRatio: '1:1' } as const
  const source: GalleryImage = {
    ...work, assetType: 'recipe', sourceType: 'gemini-web', sourceAssetId: 'ancestor',
    generation, referenceImages: ['first.png', 'second.png'], referenceNotes: ['one', 'two'], tags: ['old'],
  }
  const { api, dataFile } = fixture(agent ? 'cloudflare_access' : 'local', agent ? token : '', [
    source, { ...work, id: 'trashed', deletedAt: '2026-01-02T00:00:00Z' },
  ])
  const auth = agent ? { Authorization: `Bearer ${token}` } : {}
  const upload = () => api.post('/api/v1/works/import').set(auth)
  await upload().send({ path: '/old.png', prompt: 'no server path' }).expect(400)
  await upload().attach('image', png, 'sample.png').field('prompt', '  ').expect(400)
  await upload().attach('image', png, 'sample.png').field('prompt', 'valid').field('tags', '[1]').expect(400)
  await upload().attach('image', png, 'sample.png').field('prompt', 'valid').field('path', '/old.png').expect(400)
  const imported = (await upload().attach('image', png, 'sample.png')
    .field('prompt', 'Imported').field('title', 'Outside').field('tags', '["one","two"]')
    .field('sourceType', 'seedream').expect(200)).body
  expect(imported).toMatchObject({
    workCode: workCode(imported.id), assetType: 'work', prompt: 'Imported', title: 'Outside',
    tags: ['one', 'two'], sourceType: 'seedream',
  })
  await api.get(`/api/assets/images/${imported.filename}`).set(auth).expect(200)

  const copy = (reference: string) => api.post(`/api/v1/works/${encodeURIComponent(reference)}/copy`).set(auth)
  await copy(source.id).type('text').send('not JSON').expect(400)
  await copy(source.id).send([]).expect(400)
  const group = (await api.post('/api/v1/groups').set(auth)
    .send({ name: 'Source group', workCodes: [workCode(source.id)] }).expect(201)).body
  const copied = (await copy(workCode(source.id)).send({ title: 'Copy' }).expect(200)).body
  expect(copied).toMatchObject({
    workCode: workCode(copied.id), assetType: 'work', filename: source.filename,
    prompt: source.prompt, sourceAssetId: 'ancestor', sourceType: 'gemini-web', title: 'Copy',
    generation, referenceImages: source.referenceImages, referenceNotes: source.referenceNotes, tags: ['old'],
  })
  expect(copied.id).not.toBe(source.id)
  expect(copied.workCode).not.toBe(workCode(source.id))
  const overridden = (await copy(source.id).send({ tags: [], sourceType: 'openai' }).expect(200)).body
  expect(overridden).toMatchObject({ sourceType: 'openai', tags: [] })
  expect(overridden.id).not.toBe(copied.id)
  await api.get(`/api/v1/works?group=${group.id}`).set(auth).expect(200)
    .expect(({ body }) => expect(body.items.map((item: { id: string }) => item.id)).toEqual([source.id]))
  for (const reference of ['trashed', workCode('trashed'), 'nonexistent']) {
    await copy(reference).send({}).expect(404)
  }
  const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'))
  expect(saved.images).toHaveLength(5)
  expect(fs.readdirSync(path.join(path.dirname(dataFile), 'images')).sort()).toEqual([imported.filename, work.filename].sort())
})

it('validates the actual raster and sanitizes filenames on authenticated agent uploads', async () => {
  const { api } = fixture('cloudflare_access')
  const auth = { Authorization: `Bearer ${token}` }
  const upload = () => api.post('/api/v1/references/upload').set(auth)
  for (const [bytes, contentType] of [
    [Buffer.from('not an image'), 'image/png'],
    [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'), 'image/png'],
    [png, 'image/jpeg'],
  ] as const) {
    await upload().attach('references', bytes, { filename: 'ref.png', contentType }).expect(400)
  }
  const result = await upload().attach('references', png, { filename: 'reference.html', contentType: 'image/png' }).expect(200)
  expect(result.body.filenames).toEqual([expect.stringMatching(/^ref_[a-z0-9-]+\.png$/)])
})

it('serves public v1 works, recipes, references and shared task receipts', async () => {
  const { api } = fixture('cloudflare_access')
  const auth = { Authorization: `Bearer ${token}` }
  await api.get('/api/v1/health').expect(200).expect(({ body }) => expect(body.status).toBe('ok'))
  await api.get('/api/v1/works?assetType=work').set(auth).expect(200)
    .expect(({ body }) => expect(body.items).toMatchObject([{ workCode: workCode('work') }]))
  await api.get(`/api/v1/works/${encodeURIComponent(workCode('work'))}/context`).set(auth).expect(200)
    .expect(({ body }) => expect(body.prompt).toBe(work.prompt))
  await api.get('/api/assets/images/old.png').set(auth).expect(200)
  await api.post('/api/v1/recipes').set(auth).send({ workId: 'work', title: 'Copied', tags: ['test'] }).expect(200)
    .expect(({ body }) => expect(body).toMatchObject({ assetType: 'recipe', title: 'Copied', tags: ['test'], sourceAssetId: 'work' }))
  await api.post('/api/v1/recipes').set(auth).field('prompt', 'Uploaded recipe').attach('image', png, 'sample.png').expect(200)
    .expect(({ body }) => expect(body).toMatchObject({ assetType: 'recipe', prompt: 'Uploaded recipe' }))
  await api.get('/api/v1/recipes?fields=full').set(auth).expect(200)
    .expect(({ body }) => expect(body.items).toHaveLength(3))
  await api.get('/api/v1/works').set(auth).expect(200)
    .expect(({ body }) => expect(body.items).toHaveLength(3))

  const uploaded = await api.post('/api/v1/references/upload').set(auth).attach('references', png, 'sample.png').expect(200)
  expect(uploaded.body.filenames).toHaveLength(1)
  const input = {
    key: 'shared-key', provider: 'google', model: 'gemini-nano-banana-2.1',
    prompt: 'reference test', referenceFilenames: uploaded.body.filenames,
  }
  const submitted = await api.post('/api/v1/tasks').set(auth).send(input).expect(202)
  expect(submitted.body.input.referenceFilenames).toEqual(uploaded.body.filenames)
  expect(submitted.body).not.toHaveProperty('scope')
  await api.post('/api/v1/tasks').set(auth).send(input).expect(202)
    .expect(({ body }) => expect(body.id).toBe(submitted.body.id))
  await api.get('/api/generation-tasks/by-key/shared-key').set(auth).expect(200)
    .expect(({ body }) => expect(body.id).toBe(submitted.body.id))
  await api.post('/api/v1/tasks').set(auth).send({ ...input, prompt: 'changed' }).expect(409)
  await api.get('/api/v1/tasks/by-key/missing').set(auth).expect(404)
    .expect(({ body }) => expect(body.code).toBe('TASK_KEY_NOT_FOUND'))
  await api.post('/api/v1/tasks').set(auth).type('json').send('{malformed').expect(400)
    .expect(({ body }) => expect(body.error).toBe('Invalid request body'))

  for (const route of ['/api/v1/tasks?view=raw', '/api/v1/tasks/old-task', '/api/v1/tasks/by-key/old-key',
    '/api/generation-tasks', '/api/generation-tasks/old-task', '/api/generation-tasks/by-key/old-key']) {
    const response = await api.get(route).set(auth).expect(200)
    expect(response.text).not.toMatch(/private-provider-response|runnerId|upstreamTaskId|requestId|responseEvidence|debug.txt/)
    if (route === '/api/v1/tasks?view=raw') {
      expect(response.body.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'old-task' })]))
    }
  }
})

it('reports queue context and streams task completion over SSE for agent tokens', async () => {
  const { api } = fixture('cloudflare_access')
  const auth = { Authorization: `Bearer ${token}` }

  await api.get('/api/v1/tasks/events').set(auth).expect(400)
    .expect(({ body }) => expect(body.code).toBe('INVALID_TASK_IDS'))

  const receipt = await api.get('/api/v1/tasks/old-task').set(auth).expect(200)
  expect(receipt.body.queueSummary).toEqual({ running: 0, queued: 0 })

  const settledStream = await api.get('/api/v1/tasks/events?ids=old-task').set(auth).expect(200)
  expect(settledStream.headers['content-type']).toContain('text/event-stream')
  expect(settledStream.text).toContain('event: snapshot')
  expect(settledStream.text).toContain('event: done')
  expect(settledStream.text).toContain('"id":"old-task"')

  const submitted = await api.post('/api/v1/tasks').set(auth).send({
    key: 'sse-live-01', provider: 'google', model: 'gemini-nano-banana-2.1', prompt: 'sse live test',
  }).expect(202)
  const liveStream = await api.get(`/api/v1/tasks/events?ids=${encodeURIComponent(submitted.body.id)}`).set(auth).expect(200)
  expect(liveStream.text).toContain('event: done')
  expect(liveStream.text).toContain('"status":"completed"')
  expect(liveStream.text).toContain('"workCode":"#')
})

it('resolves work images and reference slots via from-work and supports compact/filtered works queries', async () => {
  const { api } = fixture('cloudflare_access')
  const auth = { Authorization: `Bearer ${token}` }
  const code = workCode('work')

  // 1. Resolve active work's generated image as a claimable reference (idempotent!)
  const fromImage = await api.post('/api/v1/references/from-work').set(auth)
    .send({ workCode: code, source: 'image' }).expect(200)
  expect(fromImage.body.filename).toMatch(/^ref_[a-f0-9-]{36}\.png$/)
  expect(fromImage.body.workCode).toBe(code)
  const fromImageAgain = await api.post('/api/v1/references/from-work').set(auth)
    .send({ workCode: code, source: 'image' }).expect(200)
  expect(fromImageAgain.body.filename).toBe(fromImage.body.filename)

  // Submit a task using the resolved server reference filename directly (no re-upload)
  const taskFromWork = await api.post('/api/v1/tasks').set(auth).send({
    key: 'from-work-ref-01', provider: 'google', model: 'gemini-nano-banana-2.1',
    prompt: 'reuse work image', referenceFilenames: [fromImage.body.filename],
  }).expect(202)
  const settled = await api.get(`/api/v1/tasks/events?ids=${encodeURIComponent(taskFromWork.body.id)}`).set(auth).expect(200)
  expect(settled.text).toContain('"status":"completed"')
  const savedCodeMatch = settled.text.match(/"workCode":"(#[A-Z0-9]+)"/)
  expect(savedCodeMatch).toBeTruthy()
  const newCode = savedCodeMatch![1]

  // 2. Resolve reference slot 1 from the newly saved work
  const fromRefSlot = await api.post('/api/v1/references/from-work').set(auth)
    .send({ workCode: newCode, source: 'reference', referenceIndex: 1 }).expect(200)
  expect(fromRefSlot.body.filename).toBe(fromImage.body.filename)

  // Out-of-range slot and unknown code return 400 / 404
  await api.post('/api/v1/references/from-work').set(auth)
    .send({ workCode: code, source: 'reference', referenceIndex: 1 }).expect(400)
  await api.post('/api/v1/references/from-work').set(auth)
    .send({ workCode: '#NONEXISTENT', source: 'image' }).expect(404)

  // 3. Compact works digest and filters
  const compact = await api.get('/api/v1/works?fields=compact&limit=200').set(auth).expect(200)
  expect(compact.body.items.length).toBeGreaterThanOrEqual(2)
  expect(compact.body.items[0]).toHaveProperty('workCode')
  expect(compact.body.items[0]).toHaveProperty('favorited')
  expect(compact.body.items[0]).not.toHaveProperty('promptExcerpt')
  expect(compact.body.items[0]).not.toHaveProperty('prompt')

  const favOnly = await api.get('/api/v1/works?favorites=true&fields=compact').set(auth).expect(200)
  expect(favOnly.body.items).toEqual([])
})

it('serves contact sheets and scoped v1 organization while blocking favorites/deletes', async () => {
  const { api } = fixture('cloudflare_access')
  const auth = { Authorization: `Bearer ${token}` }
  const code = workCode('work')

  // 1. Contact sheet JPEG stitched on server
  const sheet = await api.post('/api/v1/works/contact-sheet').set(auth)
    .send({ workCodes: [code], tileSize: 256 }).expect(200)
  expect(sheet.headers['content-type']).toContain('image/jpeg')
  expect(sheet.headers['x-contact-sheet-codes']).toBe(code)
  expect(sheet.body.length).toBeGreaterThan(100)

  // 3. Scoped tags & notes updates via /api/v1
  const tagged = await api.post(`/api/v1/works/${encodeURIComponent(code)}/tags`).set(auth)
    .send({ add: ['alpha', 'beta'] }).expect(200)
  expect(tagged.body.tags).toEqual(['alpha', 'beta'])
  const tagsWithCounts = await api.get('/api/v1/tags?counts=true').set(auth).expect(200)
  expect(tagsWithCounts.body.items).toEqual([{ tag: 'alpha', count: 1 }, { tag: 'beta', count: 1 }])

  const untagged = await api.post(`/api/v1/works/${encodeURIComponent(code)}/tags`).set(auth)
    .send({ remove: ['beta'] }).expect(200)
  expect(untagged.body.tags).toEqual(['alpha'])

  const annotated = await api.post(`/api/v1/works/${encodeURIComponent(code)}/notes`).set(auth)
    .send({ title: 'Agent Title', notes: 'Checked angle' }).expect(200)
  expect(annotated.body).toMatchObject({ title: 'Agent Title', notes: 'Checked angle' })
  await api.post(`/api/v1/works/${encodeURIComponent(code)}/notes`).set(auth)
    .send({ title: 'x'.repeat(201) }).expect(400)

  // 4. Scoped groups create / list / add / remove via /api/v1
  const group = await api.post('/api/v1/groups').set(auth)
    .send({ name: 'Agent Picks', assetType: 'work', workCodes: [code] }).expect(201)
  expect(group.body.imageIds).toEqual(['work'])
  const groups = await api.get('/api/v1/groups?assetType=work').set(auth).expect(200)
  expect(groups.body.items).toHaveLength(1)
  const removed = await api.post(`/api/v1/groups/${encodeURIComponent(group.body.id)}/items`).set(auth)
    .send({ remove: [code] }).expect(200)
  expect(removed.body.imageIds).toEqual([])

  // 5. Favorites and destructive routes remain strictly forbidden for Agent tokens
  await api.patch('/api/images/work').set(auth).send({ favorited: true }).expect(403)
  await api.delete('/api/images/work').set(auth).expect(403)
  await api.delete(`/api/groups/${encodeURIComponent(group.body.id)}`).set(auth).expect(403)
})
