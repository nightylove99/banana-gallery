import fs from 'node:fs/promises'
import { once } from 'node:events'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import request from 'supertest'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { createApp } from '../../server/app'
import { JsonGalleryRepository } from '../../server/gallery/json-gallery-repository'
import { encodeWorkJpeg, formatWorkJpegFilename, resolveWorkDate } from '../../server/gallery/work-download'
import type { GalleryImage } from '../../src/types'

let root: string
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'banana-work-download-')) })
afterEach(async () => {
  vi.unstubAllEnvs()
  await fs.rm(root, { recursive: true, force: true })
})

const work: GalleryImage = {
  id: 'workspace-image-1', filename: 'original.png', prompt: 'private prompt', referenceImages: [],
  tags: [], favorited: false, createdAt: '2026-11-26T01:00:00Z', width: 16, height: 8, assetType: 'work',
}

it('uses the creation date in the explicit or configured timezone, falling back to local time', () => {
  const date = new Date(work.createdAt)
  const localDate = [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map(value => String(value).padStart(2, '0')).join('-')
  vi.stubEnv('BANANA_GALLERY_TIMEZONE', undefined)
  expect(resolveWorkDate(work.createdAt)).toBe(localDate)
  vi.stubEnv('BANANA_GALLERY_TIMEZONE', 'Asia/Shanghai')
  expect(formatWorkJpegFilename(work)).toBe('2026-11-26_#F75G25XX80.jpg')
  expect(formatWorkJpegFilename(work, 'America/Los_Angeles')).toBe('2026-11-25_#F75G25XX80.jpg')
  vi.stubEnv('BANANA_GALLERY_TIMEZONE', 'not/an-IANA-zone')
  expect(resolveWorkDate(work.createdAt)).toBe(localDate)
  expect(resolveWorkDate(work.createdAt, '+02:00')).toBe(localDate)
})

it('flattens transparent pixels to white and writes a 4:4:4 JPEG without shrinking', async () => {
  const source = path.join(root, 'transparent.png')
  await sharp({ create: { width: 16, height: 8, channels: 4, background: '#0055ff00' } }).png().toFile(source)
  const jpeg = await encodeWorkJpeg(source, { workCode: '#F75G25XX80' })
  expect(await sharp(jpeg).metadata()).toMatchObject({
    format: 'jpeg', space: 'srgb', width: 16, height: 8, hasAlpha: false, chromaSubsampling: '4:4:4',
  })
  expect((await sharp(jpeg).raw().toBuffer()).every(channel => channel === 255)).toBe(true)
})

it('rotates from EXIF without carrying over the source description, GPS or orientation', async () => {
  const source = path.join(root, 'rotated.jpg')
  await sharp({ create: { width: 16, height: 8, channels: 3, background: 'red' } })
    .withExif({ IFD0: { ImageDescription: work.prompt }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '40/1 1/1 2/1' } })
    .withMetadata({ orientation: 6 })
    .jpeg().toFile(source)
  const original = await sharp(source).metadata()
  expect(original.orientation).toBe(6)
  expect(original.exif!.toString()).toContain(work.prompt)
  const jpeg = await encodeWorkJpeg(source, { workCode: '#F75G25XX80' })
  const metadata = await sharp(jpeg).metadata()
  expect(metadata).toMatchObject({ width: 8, height: 16 })
  expect(metadata.orientation).toBeUndefined()
  const exif = metadata.exif!
  const tiff = exif.subarray(6)
  const littleEndian = tiff.subarray(0, 2).toString() === 'II'
  const ifdOffset = littleEndian ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4)
  const entryCount = littleEndian ? tiff.readUInt16LE(ifdOffset) : tiff.readUInt16BE(ifdOffset)
  expect(entryCount).toBe(1)
  expect(exif.toString()).toContain('Banana Gallery #F75G25XX80')
  expect(metadata.exif!.toString()).not.toContain(work.prompt)
  // The GPS IFD pointer (0x8825) is absent from the output.
  const gpsTag = original.exif!.subarray(6, 8).toString() === 'II' ? [0x25, 0x88] : [0x88, 0x25]
  expect(original.exif!.includes(Buffer.from(gpsTag))).toBe(true)
  expect(metadata.exif!.includes(Buffer.from(gpsTag))).toBe(false)
})

it('uses only the first frame of animated images', async () => {
  const source = path.join(root, 'animated.gif')
  const input = Buffer.concat([Buffer.from([255, 0, 0]), Buffer.from([0, 0, 255])])
  await sharp(input, { raw: { width: 1, height: 2, channels: 3, pageHeight: 1 } }).gif({ delay: [100, 100] }).toFile(source)
  expect((await sharp(source).metadata()).pages).toBe(2)
  const output = await sharp(await encodeWorkJpeg(source, { workCode: '#TEST' })).raw().toBuffer()
  expect(output).toHaveLength(3)
  expect(output[0]).toBeGreaterThan(240)
  expect(output[2]).toBeLessThan(15)
})

const session = {
  user: { id: 'local-user', email: 'local-user@banana.gallery' },
  workspace: { id: 'local-workspace', name: 'Local Workspace' },
}
const scope = { workspaceId: session.workspace.id, ownerUserId: session.user.id, userId: session.user.id }
const downloadUrl = (id: string) => '/api/images/' + encodeURIComponent(id) + '/download'

async function setupApp(options: Partial<Parameters<typeof createApp>[0]> = {}) {
  const dataFile = path.join(root, 'gallery-data.json')
  const imagesDir = path.join(root, 'images')
  const galleryRepository = new JsonGalleryRepository(dataFile)
  const app = createApp({
    strategy: { mode: 'apiKey', apiKey: 'unused' }, dataFile, galleryRepository, imagesDir,
    referencesDir: path.join(root, 'references'), localAuthSession: session, agentApiToken: 'test-agent',
    ...options,
  })
  await galleryRepository.saveImages([
    work, { ...work, id: 'recipe', assetType: 'recipe' },
    { ...work, id: 'trash', deletedAt: work.createdAt }, { ...work, id: 'purge', purgePending: true },
    { ...work, id: 'missing-file', filename: 'missing.png' },
  ], scope)
  await sharp({ create: { width: 16, height: 8, channels: 3, background: 'red' } })
    .png().toFile(path.join(imagesDir, work.filename))
  return app
}

it('serves a private JPEG attachment without changing the original asset', async () => {
  vi.stubEnv('BANANA_GALLERY_TIMEZONE', 'UTC')
  const app = await setupApp()
  const response = await request(app).get(downloadUrl(work.id))
    .expect(200).expect('Content-Type', 'image/jpeg').expect('Cache-Control', 'private, no-store')
    .expect('Content-Disposition', 'attachment; filename="2026-11-26_#F75G25XX80.jpg"')
  expect((await sharp(response.body).metadata()).format).toBe('jpeg')
  await request(app).head(downloadUrl(work.id)).expect(200).expect('Content-Type', 'image/jpeg')
  await request(app).get('/api/assets/images/original.png').expect(200).expect('Content-Type', 'image/png')
  expect((await request(app).get('/api/settings/runtime')).body.serverArchiveEnabled).toBe(false)
})

it('returns 404 for unavailable works and rejects scoped Agent tokens', async () => {
  const app = await setupApp()
  await request(app).get(downloadUrl('recipe')).expect(200).expect('Content-Type', 'image/jpeg')
  for (const id of ['trash', 'purge', 'missing-file', 'unknown']) {
    await request(app).get(downloadUrl(id)).expect(404)
  }
  await request(app).get(downloadUrl(work.id)).set('Authorization', 'Bearer test-agent').expect(403)
  await request(app).get('/api/v1/works').set('Authorization', 'Bearer test-agent').expect(200)
})

it('requires the Cloudflare Access session on the remote listener', async () => {
  const listener = net.createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const address = listener.address() as net.AddressInfo
  await new Promise<void>(resolve => listener.close(() => resolve()))
  const app = await setupApp({
    localAuthSession: undefined, userAuthMode: 'cloudflare_access',
    cloudflareAccessSession: session, localAccessPort: 0, remoteAccessPort: address.port,
    cloudflareAccessVerifier: { verify: async assertion => assertion === 'valid' ? { email: 'test@local' } : null },
  })
  const server = app.listen(address.port, '127.0.0.1')
  try {
    await once(server, 'listening')
    await request(server).get(downloadUrl(work.id)).expect(401)
    await request(server).get(downloadUrl(work.id)).set('Cf-Access-Jwt-Assertion', 'valid').expect(200)
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})
