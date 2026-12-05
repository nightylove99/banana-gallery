import assert from 'node:assert/strict'
import test from 'node:test'

import { getGalleryTags } from '../src/lib/gallery-view.ts'
import { filterGalleryImages, galleryBrowserQueryFromParams, galleryQueryFromParams } from '../src/lib/gallery-query.ts'
import type { GalleryImage } from '../src/types.ts'

const demoImages: GalleryImage[] = [
  {
    id: 'work-a',
    filename: 'work-a.jpg',
    prompt: '作品 A',
    referenceImages: [],
    tags: ['城市', '夜景'],
    favorited: true,
    createdAt: '2026-03-20T00:00:00.000Z',
    width: 1024,
    height: 1024,
    assetType: 'work',
  },
  {
    id: 'work-b',
    filename: 'work-b.jpg',
    prompt: '作品 B',
    referenceImages: [],
    tags: ['人像'],
    favorited: false,
    createdAt: '2026-03-20T00:00:00.000Z',
    width: 1024,
    height: 1024,
    assetType: 'work',
  },
  {
    id: 'recipe-a',
    filename: 'recipe-a.jpg',
    prompt: '配方 A',
    referenceImages: [],
    tags: ['城市', '电影感'],
    favorited: true,
    createdAt: '2026-03-20T00:00:00.000Z',
    width: 1024,
    height: 1024,
    assetType: 'recipe',
  },
]

test('图库标签合并两种旧类型并去重排序', () => {
  assert.deepEqual(getGalleryTags(demoImages), ['城市', '电影感', '人像', '夜景'])
})

test('网页忽略旧资源分区但保留来源筛选，API 仍识别旧类型', () => {
  const params = new URLSearchParams('assetType=work&view=overview&favorites=true&source=generated')
  const images = demoImages.map(image => ({ ...image, sourceType: image.id === 'work-b' ? 'gemini-web' : 'generated' } as GalleryImage))
  assert.deepEqual(filterGalleryImages(images, galleryBrowserQueryFromParams(params)).map(image => image.id), ['recipe-a', 'work-a'])
  assert.deepEqual(filterGalleryImages(images, galleryQueryFromParams(params)).map(image => image.id), ['work-a'])
})

test('图库按编号搜索所有旧类型，但不返回正在清理的条目', () => {
  const images = [
    { ...demoImages[0], workCode: '#AB123' },
    { ...demoImages[2], workCode: '#CD456' },
    { ...demoImages[1], workCode: '#EF789', purgePending: true },
  ] satisfies GalleryImage[]
  const query = (q: string) => filterGalleryImages(images, { q }, { includeWorkCode: true }).map(image => image.id)
  assert.deepEqual(query(' #ab123 '), ['work-a'])
  assert.deepEqual(query(' #cd456 '), ['recipe-a'])
  assert.deepEqual(query(' #ef789 '), [])
})
