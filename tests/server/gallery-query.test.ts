import { expect, it, vi } from 'vitest'
import type { GalleryImage } from '../../src/types'
const image = (id: string, extra: Partial<GalleryImage> = {}): GalleryImage => ({ id, filename: `${id}.png`, prompt: 'LONG English prompt 夕阳', referenceImages: [], tags: ['风景', 'gemini-web'], assetType: 'recipe', createdAt: '2026-09-11T00:00:00Z', favorited: false, width: 1, height: 1, ...extra })
it('searches complete prompt and common or legacy title/notes with case insensitive AND terms', async () => {
  const { filterGalleryImages } = await import('../../src/lib/gallery-query')
  const images = [image('a', { generation: { aspectRatio: '1:1', title: '海边', notes: '柔和' } }), image('b', { ...{ title: '城市', notes: '夜晚' }, prompt: 'urban english' })]
  expect(filterGalleryImages(images, { q: '海边 ENGLISH 柔和 夕阳' }).map(image => image.id)).toEqual(['a'])
  expect(filterGalleryImages(images, { q: '夜晚 english' }).map(image => image.id)).toEqual(['b'])
  expect(filterGalleryImages(images, { q: '不存在' })).toEqual([])
})
it('combines tags, recipe favorites, model/source/date and stable pin sorting', async () => {
  const { filterGalleryImages } = await import('../../src/lib/gallery-query')
  const images = [image('b', { favorited: true, sourceFile: 'gemini-web' }), image('a', { favorited: true, sourceFile: 'gemini-web' }), image('p', { ...{ pinned: true }, createdAt: '2025-01-01' }), image('trash', { deletedAt: '2026-09-11' })]
  expect(filterGalleryImages(images, {}).map(image => image.id)).toEqual(['p', 'a', 'b'])
  expect(filterGalleryImages(images, { favorites: true, assetType: 'recipe', source: 'gemini-web', model: 'unknown', dateFrom: '2026-01-01', tags: ['风景', 'gemini-web'] }).map(image => image.id)).toEqual(['a', 'b'])
  expect(filterGalleryImages(images, { tags: ['风景', '人物'] })).toEqual([])
})

it('can sort oldest or recently updated without promoting pinned rows', async () => {
 const { filterGalleryImages } = await import('../../src/lib/gallery-query')
 const rows = [image('p', {pinned:true}), image('a', {createdAt:'2025-01-01', updatedAt:'2027-01-01'})]
 for (const sort of ['oldest', 'updated'] as const) {
   expect(filterGalleryImages(rows, {pinFirst:false, sort}).map(row=>row.id)).toEqual(['a','p'])
 }
})

it('avoids reading search text without terms and parses each eligible sort timestamp once', async () => {
  const { filterGalleryImages } = await import('../../src/lib/gallery-query')
  const rows = Array.from({ length: 12 }, (_, i) => image(String(i), { updatedAt: `2027-01-${String(i + 1).padStart(2, '0')}` }))
  const readPrompt = vi.fn(() => 'searchable prompt')
  Object.defineProperty(rows[0], 'prompt', { get: readPrompt })
  const parse = vi.spyOn(Date, 'parse')
  try {
    const result = filterGalleryImages(rows, { q: ' \t ', sort: 'updated' })
    expect(result.map(row => row.id)).toEqual(rows.map(row => row.id).reverse())
    expect(readPrompt).not.toHaveBeenCalled()
    expect(parse).toHaveBeenCalledTimes(rows.length)
  } finally { parse.mockRestore() }
})

it('uses the viewer’s calendar day for timestamps while preserving date-only entries', async () => {
  const { filterGalleryImages } = await import('../../src/lib/gallery-query')
  vi.stubEnv('TZ', 'America/Los_Angeles')
  try {
    const rows = [
      image('morning', { createdAt: '2026-09-11T07:01:00Z' }),
      image('night', { createdAt: '2026-09-12T06:59:00Z' }),
      image('legacy', { createdAt: '2026-09-11' }),
      image('next', { createdAt: '2026-09-12T07:01:00Z' }),
    ]
    expect(filterGalleryImages(rows, { dateFrom: '2026-09-11', dateTo: '2026-09-11' }).map(row => row.id).sort())
      .toEqual(['legacy', 'morning', 'night'])
  } finally { vi.unstubAllEnvs() }
})
