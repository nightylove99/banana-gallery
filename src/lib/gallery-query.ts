import type { GalleryAssetType, GalleryImage } from '../types'
export interface GalleryQuery {
  view?: 'overview' | 'all'
  inbox?: 'unnamed' | 'untagged' | 'recent'
  groupId?: string
  q?: string
  assetType?: GalleryAssetType
  favorites?: boolean
  pinned?: boolean
  pinFirst?: boolean
  tags?: string[]
  source?: string
  model?: string
  dateFrom?: string
  dateTo?: string
  sort?: 'newest' | 'oldest' | 'updated'
}
export const assetTitle = (image: GalleryImage) => image.title ?? image.generation?.title ?? ''
export const assetNotes = (image: GalleryImage) => image.notes ?? image.generation?.notes ?? ''
export const assetModel = (image: GalleryImage) => image.generation?.model ? `${image.generation.provider || 'unknown'}:${image.generation.model}` : 'unknown'
export const assetSource = (image: GalleryImage) => image.sourceType || image.sourceFile || 'unknown'
export const gallerySourceLabel = (source: string) => ({
  unknown: '未记录',
  generated: '应用生成',
  'gemini-web': 'Gemini 网页',
  seedream: 'Seedream',
  openai: 'OpenAI',
} as Record<string, string>)[source] || source
const time = (value?: string) => value ? Date.parse(value) || 0 : 0
function localDay(value: string) {
  // Legacy entries may already contain a calendar date rather than an instant.
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value
  const date = new Date(value)
  if (!Number.isFinite(date.valueOf())) return value.slice(0, 10)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${String(date.getFullYear()).padStart(4, '0')}-${month}-${day}`
}
const compareId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
export function filterGalleryImages(images: readonly GalleryImage[], query: GalleryQuery, { includeWorkCode = false } = {}): GalleryImage[] {
  const words = (query.q || '').normalize('NFC').toLocaleLowerCase().trim().split(/\s+/).filter(Boolean)
  const sorted = images.filter(image => {
    if (image.deletedAt || image.purgePending || (query.assetType && image.assetType !== query.assetType) || (query.favorites && !image.favorited) || (query.pinned && !image.pinned)) return false
    if (query.inbox === 'unnamed' && assetTitle(image).trim()) return false
    if (query.inbox === 'untagged' && image.tags.some(tag => !['gemini-web', 'generated', 'imported'].includes(tag))) return false
    if (query.inbox === 'recent' && Date.parse(image.capturedAt || image.createdAt) < Date.now() - 7 * 86400000) return false
    if (query.tags?.some(tag => !image.tags.includes(tag))) return false
    if (query.source && assetSource(image) !== query.source) return false
    if (query.model && assetModel(image) !== query.model) return false
    if (query.dateFrom || query.dateTo) {
      const day = localDay(image.createdAt)
      if ((query.dateFrom && day < query.dateFrom) || (query.dateTo && day > query.dateTo)) return false
    }
    if (!words.length) return true
    const haystack = [image.prompt, assetTitle(image), assetNotes(image), includeWorkCode ? image.workCode : undefined, ...image.tags].join('\n').normalize('NFC').toLocaleLowerCase()
    return words.every(word => haystack.includes(word))
  }).map(image => ({ image, timestamp: time(query.sort === 'updated' ? image.updatedAt || image.createdAt : image.createdAt) }))
  const direction = query.sort === 'oldest' ? 1 : -1
  sorted.sort((a, b) => {
    const pinned = Number(!!b.image.pinned) - Number(!!a.image.pinned)
    if (query.pinFirst !== false && pinned) return pinned
    return direction * (a.timestamp - b.timestamp) || compareId(a.image.id, b.image.id)
  })
  return sorted.map(({ image }) => image)
}
export function galleryQueryFromParams(params: URLSearchParams): GalleryQuery {
  const assetType = params.get('assetType')
  const sort = params.get('sort')
  return {
    inbox: ['unnamed', 'untagged', 'recent'].includes(params.get('inbox') || '') ? params.get('inbox') as GalleryQuery['inbox'] : undefined,
    groupId: params.get('group') || '',
    view: params.get('view') === 'all' ? 'all' : 'overview',
    q: params.get('q') || '',
    ...(assetType === 'recipe' || assetType === 'work' ? { assetType } : {}),
    favorites: params.get('favorites') === 'true', pinned: params.get('pinned') === 'true',
    tags: params.getAll('tag').filter(Boolean), source: params.get('source') || '', model: params.get('model') || '',
    dateFrom: params.get('from') || '', dateTo: params.get('to') || '',
    ...(params.get('pinFirst') === '0' ? { pinFirst: false } : {}),
    sort: sort === 'oldest' || sort === 'updated' ? sort : 'newest',
  }
}
/** The web gallery is unified; API clients may still use explicit asset types. */
export function galleryBrowserQueryFromParams(params: URLSearchParams): GalleryQuery {
  const query = galleryQueryFromParams(params)
  delete query.assetType
  if (params.get('view') !== 'overview' || query.groupId) delete query.view
  return query
}
export function galleryQueryToParams(query: GalleryQuery): URLSearchParams {
  const params = new URLSearchParams()
  if (query.view) params.set('view', query.view)
  if (query.inbox) params.set('inbox', query.inbox)
  if (query.groupId) params.set('group', query.groupId)
  if (query.q) params.set('q', query.q)
  if (query.assetType) params.set('assetType', query.assetType)
  if (query.favorites) params.set('favorites', 'true')
  if (query.pinned) params.set('pinned', 'true')
  if (query.pinFirst === false) params.set('pinFirst', '0')
  for (const tag of query.tags || []) params.append('tag', tag)
  if (query.source) params.set('source', query.source)
  if (query.model) params.set('model', query.model)
  if (query.dateFrom) params.set('from', query.dateFrom)
  if (query.dateTo) params.set('to', query.dateTo)
  if (query.sort && query.sort !== 'newest') params.set('sort', query.sort)
  return params
}
