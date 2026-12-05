import fs from 'node:fs/promises'
import os from 'node:os'
import { existsSync } from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import request from 'supertest'
import { afterEach, expect, it, vi } from 'vitest'
import { createApp } from '../../server/app'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })))
})

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'banana-intake-regression-'))
  roots.push(root)
  const imagesDir = path.join(root, 'images')
  const referencesDir = path.join(root, 'references')
  const dataFile = path.join(root, 'gallery.json')
  await fs.writeFile(dataFile, JSON.stringify({ images: [] }))
  const appOptions: Parameters<typeof createApp>[0] = {
    ai: { models: { generateContent: async () => ({ candidates: [] }) } },
    strategy: { mode: 'googleUnavailable' }, dataFile, imagesDir, referencesDir,
    userAuthMode: 'local', allowServerSideImport: true,
    localAuthSession: { user: { id: 'test', email: 'test@local' }, workspace: { id: 'test', name: 'Test' } },
    thumbnailCache: { get: async source => source, warm: async source => source },
  }
  return { root, app: createApp(appOptions), appOptions, imagesDir, referencesDir, dataFile }
}

const makeImage = (background: string) => sharp({ create: { width: 64, height: 64, channels: 3, background } })
const entry = (prompt: string, attachment: string) => '\x60\x60\x60text\n' + prompt + '\n\x60\x60\x60\n![[' + attachment + ']]\n'

it.each([
  ['jpeg', 'image/jpeg', 'jpg'],
  ['png', 'image/png', 'png'],
  ['webp', 'image/webp', 'webp'],
  ['gif', 'image/gif', 'gif'],
  ['avif', 'image/avif', 'avif'],
] as const)('stores genuine %s using a server-generated filename and serves it with safe headers', async (format, contentType, extension) => {
  const { app, imagesDir } = await fixture()
  const bytes = await makeImage('blue')[format]().toBuffer()
  const { body: work } = await request(app).post('/api/images')
    .attach('image', bytes, { filename: 'input.图片', contentType }).expect(200)
  expect(work.filename).toMatch(new RegExp(`^[a-z0-9-]+\\.${extension}$`))
  expect(await fs.readFile(path.join(imagesDir, work.filename))).toEqual(bytes)
  await request(app).get('/api/assets/images/' + work.filename)
    .expect('Content-Type', contentType)
    .expect('X-Content-Type-Options', 'nosniff')
    .expect(200)
})

it.each(['upload', 'append', 'edit', 'extension'])('rejects a mixed batch of valid and truncated references during %s', async route => {
  const { app, imagesDir, referencesDir, dataFile } = await fixture()
  const png = await makeImage('red').png().toBuffer()
  const jpeg = await makeImage('blue').jpeg().toBuffer()
  const truncated = jpeg.subarray(0, -12)
  expect((await sharp(truncated).metadata()).width).toBe(64)
  const { body: work } = await request(app).post('/api/images').attach('image', png, 'main.png').expect(200)
  const originalData = await fs.readFile(dataFile, 'utf8')
  const referenceRoute = '/api/images/' + work.id + '/references'
  const upload = route === 'upload' ? request(app).post('/api/references/upload')
    : route === 'append' ? request(app).post(referenceRoute)
    : route === 'edit' ? request(app).put(referenceRoute).field('baseReferences', '[]').field('order', '[{"upload":0},{"upload":1}]')
    : request(app).post('/api/external/gemini-web/import').field('metadata', '{"prompt":"test"}').attach('image', png, 'main.png')
  await upload.attach('references', png, 'real.png').attach('references', truncated, 'broken.jpg').expect(400)
  expect(await fs.readdir(imagesDir)).toEqual([work.filename])
  expect(await fs.readdir(referencesDir)).toEqual([])
  expect(await fs.readFile(dataFile, 'utf8')).toBe(originalData)
})

it.each(['png', 'gif'] as const)('rejects a %s with intact pixels but a truncated end marker', async format => {
  const { app, referencesDir } = await fixture()
  const bytes = await makeImage('green')[format]().toBuffer()
  const truncated = bytes.subarray(0, -1)
  expect((await sharp(truncated).metadata()).width).toBe(64)
  await request(app).post('/api/references/upload').attach('references', truncated, 'ref.' + format).expect(400)
  expect(await fs.readdir(referencesDir)).toEqual([])
})

it('rejects an owned legacy document instead of returning it as an executable asset', async () => {
  const { app, imagesDir, referencesDir, dataFile } = await fixture()
  const body = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'
  await fs.writeFile(path.join(imagesDir, 'legacy.svg'), body)
  await fs.writeFile(path.join(referencesDir, 'legacy.html'), '<p>not an image</p>')
  await fs.writeFile(dataFile, JSON.stringify({ images: [{
    id: 'legacy', filename: 'legacy.svg', referenceImages: ['legacy.html'], tags: [],
    prompt: '', favorited: false, createdAt: '2026-12-01', width: 1, height: 1,
  }] }))
  await request(app).get('/api/assets/images/legacy.svg').expect('X-Content-Type-Options', 'nosniff').expect(404)
  await request(app).get('/api/assets/references/legacy.html').expect('X-Content-Type-Options', 'nosniff').expect(404)
})

it('serves a genuine raster stored under a legacy suffix without trusting that suffix', async () => {
  const { app, imagesDir, dataFile } = await fixture()
  const png = await makeImage('red').png().toBuffer()
  await fs.writeFile(path.join(imagesDir, 'legacy.html'), png)
  await fs.writeFile(dataFile, JSON.stringify({ images: [{
    id: 'legacy', filename: 'legacy.html', referenceImages: [], tags: [],
    prompt: '', favorited: false, createdAt: '2026-12-01', width: 64, height: 64,
  }] }))
  await request(app).get('/api/assets/images/legacy.html')
    .expect('Content-Type', 'image/png')
    .expect('X-Content-Type-Options', 'nosniff')
    .expect(200)
})

it('releases an uploaded WebP original so it can be purged without restarting', async () => {
  const { app, imagesDir } = await fixture()
  const webp = await makeImage('red').webp().toBuffer()
  const { body: work } = await request(app).post('/api/images').attach('image', webp, 'original.webp').expect(200)
  expect(await fs.readFile(path.join(imagesDir, work.filename))).toEqual(webp)
  await request(app).delete('/api/images/' + work.id).expect(200)
  await request(app).delete('/api/trash/' + work.id).send({ confirm: true }).expect(200)
  expect(await fs.readdir(imagesDir)).toEqual([])
})

it('commits concurrent reference retries once and remembers the key after an app restart', async () => {
  const { app, appOptions, referencesDir } = await fixture()
  const png = await makeImage('red').png().toBuffer()
  const { body: work } = await request(app).post('/api/images').attach('image', png, 'main.png').expect(200)
  const append = (target: typeof app) => request(target).post('/api/images/' + work.id + '/references')
  const send = () => append(app).set('X-Idempotency-Key', 'append-1').attach('references', png, 'ref.png').expect(200)
  const [first, retry] = await Promise.all([send(), send()])
  const afterRestart = await append(createApp(appOptions)).field('idempotencyKey', 'append-1')
    .attach('references', png, 'ref.png').expect(200)
  expect(first.body.referenceImages).toHaveLength(1)
  expect(retry.body).toEqual(first.body)
  expect(afterRestart.body).toEqual(first.body)
  expect(await fs.readdir(referencesDir)).toEqual(first.body.referenceImages)
  const unkeyed = await append(app).attach('references', png, 'ref.png').expect(200)
  expect(unkeyed.body.referenceImages).toHaveLength(2)
})

it('skips Markdown attachments outside the chosen real directory, non-files and invalid image data', async () => {
  const { app, root, imagesDir } = await fixture()
  const vaultImagesPath = path.join(root, 'vault')
  await fs.mkdir(path.join(vaultImagesPath, 'sub'), { recursive: true })
  const png = await makeImage('red').png().toBuffer()
  await fs.writeFile(path.join(root, 'outside.png'), png)
  await fs.symlink(path.join(root, 'outside.png'), path.join(vaultImagesPath, 'linked.png'))
  await fs.writeFile(path.join(vaultImagesPath, 'broken.png'), png.subarray(0, 45))
  await makeImage('green').tiff().toFile(path.join(vaultImagesPath, 'unsupported.png'))
  await fs.writeFile(path.join(vaultImagesPath, 'sub', 'valid.png'), png)
  await fs.symlink(path.join(vaultImagesPath, 'sub', 'valid.png'), path.join(vaultImagesPath, 'internal.png'))
  const markdownPath = path.join(root, 'recipes.md')
  await fs.writeFile(markdownPath, [
    entry('outside', '../outside.png'), entry('linked', 'linked.png'),
    entry('broken', 'broken.png'), entry('directory', 'sub'), entry('unsupported', 'unsupported.png'),
    entry('allowed', 'internal.png'),
  ].join('\n'))
  const result = await request(app).post('/api/import').send({ markdownPath, vaultImagesPath }).expect(200)
  expect(result.body).toMatchObject({ imported: 1, skipped: 5, total: 6, duplicateSkipped: 0 })
  expect(result.body.missingImages).toHaveLength(5)
  expect((await request(app).get('/api/images')).body.map((image: { prompt: string }) => image.prompt)).toEqual(['allowed'])
  expect(await fs.readdir(imagesDir)).toHaveLength(1)
})

it('deduplicates Markdown by canonical note, full prompt and image bytes across and within batches', async () => {
  const { app, root, imagesDir } = await fixture()
  const a = await makeImage('red').png().toBuffer()
  const b = await makeImage('blue').png().toBuffer()
  await fs.writeFile(path.join(root, 'a.png'), a)
  await fs.writeFile(path.join(root, 'a-copy.png'), a)
  await fs.writeFile(path.join(root, 'b.png'), b)
  const markdownPath = path.join(root, 'recipes.md')
  const prefix = 'Common prompt prefix '.repeat(3)
  await fs.writeFile(markdownPath, [
    entry(prefix + 'first', 'a.png'), entry(prefix + 'second', 'a.png'),
    entry(prefix + 'first', 'b.png'), entry(prefix + 'first', 'a-copy.png'),
  ].join('\n'))
  const send = (note: string) => request(app).post('/api/import').send({ markdownPath: note, vaultImagesPath: root }).expect(200)
  expect((await send(markdownPath)).body).toEqual({ imported: 3, skipped: 1, total: 4, duplicateSkipped: 1, missingImages: [] })
  const alias = path.join(root, 'note-alias.md')
  await fs.symlink(markdownPath, alias)
  expect((await send(alias)).body).toEqual({ imported: 0, skipped: 4, total: 4, duplicateSkipped: 4, missingImages: [] })
  const otherDir = path.join(root, 'other')
  await fs.mkdir(otherDir)
  const sameBasename = path.join(otherDir, 'recipes.md')
  await fs.writeFile(sameBasename, entry(prefix + 'first', 'a.png'))
  expect((await send(sameBasename)).body).toEqual({ imported: 1, skipped: 0, total: 1, duplicateSkipped: 0, missingImages: [] })
  expect(await fs.readdir(imagesDir)).toHaveLength(4)
})

it.each(['/api/images', '/api/external/gemini-web/import'])('rejects a header-readable but truncated main image on %s', async route => {
  const { app, imagesDir, referencesDir, dataFile } = await fixture()
  const before = await fs.readFile(dataFile, 'utf8')
  const jpeg = await makeImage('green').jpeg().toBuffer()
  const truncated = jpeg.subarray(0, jpeg.length - 12)
  expect((await sharp(truncated).metadata()).width).toBe(64)
  let upload = request(app).post(route)
  if (route !== '/api/images') {
    const reference = await makeImage('red').png().toBuffer()
    upload = upload.field('metadata', '{"prompt":"test"}').attach('references', reference, 'ref.png')
  }
  const result = await upload.attach('image', truncated, 'broken.jpg').expect(400)
  expect(result.body.error).toMatch(/有效|解码/)
  expect(await fs.readdir(imagesDir)).toEqual([])
  expect(await fs.readdir(referencesDir)).toEqual([])
  expect(await fs.readFile(dataFile, 'utf8')).toBe(before)
})

it.each(['/api/images', '/api/external/gemini-web/import'])('validates incoming bytes outside the shared write lock on %s', async route => {
  const { app, imagesDir, dataFile } = await fixture()
  const source = await makeImage('red').png().toBuffer()
  const observed: boolean[] = []
  const original = fs.open
  const open = vi.spyOn(fs, 'open').mockImplementation((file, ...options) => {
    if (typeof file === 'string' && path.dirname(file) === imagesDir) {
      observed.push(existsSync(dataFile + '.lock'))
    }
    return original(file, ...options)
  })
  try {
    let upload = request(app).post(route)
    if (route !== '/api/images') upload = upload.field('metadata', '{"prompt":"test"}')
    await upload.attach('image', source, 'main.png').expect(200)
    expect(observed).toEqual([false])
  } finally {
    open.mockRestore()
  }
})

it('prepares local attachments without the write lock and publishes concurrent imports once', async () => {
  const { app, root, imagesDir, dataFile } = await fixture()
  const vault = path.join(root, 'vault')
  await fs.mkdir(vault)
  const attachment = path.join(vault, 'example.png')
  const note = path.join(root, 'recipes.md')
  await makeImage('green').png().toFile(attachment)
  await fs.writeFile(note, entry('example', 'example.png'))
  const canonicalAttachment = await fs.realpath(attachment)
  const observed: boolean[] = []
  const original = fs.open
  const open = vi.spyOn(fs, 'open').mockImplementation((file, ...options) => {
    if (file === canonicalAttachment) observed.push(existsSync(dataFile + '.lock'))
    return original(file, ...options)
  })
  try {
    const send = () => request(app).post('/api/import').send({ markdownPath: note, vaultImagesPath: vault }).expect(200)
    // Inspect an uncontended intake, then race importers for a new entry.
    expect((await send()).body.imported).toBe(1)
    expect(observed).toEqual([false])
    await fs.writeFile(note, entry('second entry', 'example.png'))
    const results = await Promise.all([send(), send()])
    expect(results.map(result => result.body.imported).sort()).toEqual([0, 1])
    expect(await fs.readdir(imagesDir)).toHaveLength(2)
  } finally {
    open.mockRestore()
  }
})

it('validates a replacement reference before locking and still checks the edit version', async () => {
  const { app, referencesDir, dataFile } = await fixture()
  const png = await makeImage('blue').png().toBuffer()
  const { body: work } = await request(app).post('/api/images').attach('image', png, 'main.png').expect(200)
  const observed: boolean[] = []
  const original = fs.open
  const open = vi.spyOn(fs, 'open').mockImplementation((file, ...options) => {
    if (typeof file === 'string' && path.dirname(file) === referencesDir) {
      observed.push(existsSync(dataFile + '.lock'))
    }
    return original(file, ...options)
  })
  try {
    const edit = () => request(app).put('/api/images/' + work.id + '/references')
      .field('expectedVersion', '0').field('baseReferences', '[]').field('order', '[{"upload":0}]')
      .attach('references', png, 'new.png')
    const { body: updated } = await edit().expect(200)
    expect(observed).toEqual([false])
    await edit().expect(409)
    expect(await fs.readdir(referencesDir)).toEqual(updated.referenceImages)
  } finally {
    open.mockRestore()
  }
})

it('returns the same ordinary upload across concurrent retries and a restart', async () => {
  const {app,appOptions,imagesDir} = await fixture()
  const png = await makeImage('blue').png().toBuffer()
  const send = (server: typeof app) => request(server).post('/api/images').field('uploadRequestId','upload-1').attach('image',png,'main.png').expect(200)
  const [first,retry] = await Promise.all([send(app),send(app)])
  expect(retry.body.id).toBe(first.body.id)
  expect((await send(createApp(appOptions))).body.id).toBe(first.body.id)
  expect(await fs.readdir(imagesDir)).toEqual([first.body.filename])
})

it('never spans an unpaired fence and reports which prompts need images', async () => {
  const {app,root} = await fixture()
  await makeImage('blue').png().toFile(path.join(root,'ok.png'))
  const note = path.join(root,'prompts.md')
  await fs.writeFile(note, '```text\nUnpaired prompt\n```\n\n' + entry('Good prompt','ok.png') + entry('Broken link','missing.png') + entry('Good prompt','ok.png'))
  const response = await request(app).post('/api/import').send({markdownPath:note,vaultImagesPath:root}).expect(200)
  expect((await request(app).get('/api/images')).body.map((image:{prompt:string}) => image.prompt)).toEqual(['Good prompt'])
  expect(response.body).toMatchObject({ imported:1, skipped:3, total:4, duplicateSkipped:1, missingImages:[
    {line:1,prompt:'Unpaired prompt'}, {line:9,prompt:'Broken link',imageFilename:'missing.png'},
  ] })
})
