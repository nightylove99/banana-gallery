import { isDeepStrictEqual } from 'node:util'
import { assetNotes, assetTitle } from '../../src/lib/gallery-query'
import type { DuplicateGalleryEntry, DuplicateGalleryGroup, GalleryImage, GenerationTask, ResultGroup } from '../../src/types'
import { isAvailableWork, workCode } from './work-code'

function hasSameContent(image: GalleryImage, other: GalleryImage) {
  return image.prompt === other.prompt &&
    isDeepStrictEqual(image.referenceImages, other.referenceImages) &&
    isDeepStrictEqual(image.referenceNotes || [], other.referenceNotes || [])
}

export function duplicateGroups(
  images: readonly GalleryImage[], groups: readonly ResultGroup[], tasks: readonly GenerationTask[],
): DuplicateGalleryGroup[] {
  const byFilename = new Map<string, GalleryImage[]>()
  for (const image of images) {
    if (!isAvailableWork(image)) continue
    const matches = byFilename.get(image.filename)
    if (matches) matches.push(image)
    else byFilename.set(image.filename, [image])
  }
  const memberships = new Map<string, DuplicateGalleryEntry['groups']>()
  for (const { id, name, imageIds } of groups) {
    for (const imageId of imageIds) {
      const membership = memberships.get(imageId)
      if (membership) membership.push({ id, name })
      else memberships.set(imageId, [{ id, name }])
    }
  }
  const linkedIds = new Set(tasks.map(task => task.workAssetId))
  const duplicates = []
  for (const [filename, matches] of byFilename) {
    if (matches.length < 2) continue
    const matchIds = new Set(matches.map(image => image.id))
    const copyParents = new Set(matches.map(image => image.sourceAssetId).filter(id => id && matchIds.has(id)))
    const lineageScore = (image: GalleryImage) => Number(copyParents.has(image.id)) - Number(copyParents.has(image.sourceAssetId))
    matches.sort((a, b) => Number(linkedIds.has(b.id)) - Number(linkedIds.has(a.id)) ||
      lineageScore(b) - lineageScore(a) || Number(b.assetType === 'work') - Number(a.assetType === 'work') ||
      a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    const [keep, ...copies] = matches
    duplicates.push({
      priority: copyParents.size ? 2 : matches.some(image => image.assetType !== keep.assetType) ? 1 : 0,
      group: {
        filename, identical: copies.every(copy => hasSameContent(copy, keep)), keepId: keep.id,
        entries: matches.map(image => ({
          id: image.id, workCode: workCode(image.id), prompt: image.prompt,
          referenceImages: image.referenceImages, referenceNotes: image.referenceNotes,
          title: assetTitle(image), notes: assetNotes(image), tags: image.tags,
          updatedAt: image.updatedAt || image.createdAt, version: image.version ?? 0,
          groups: memberships.get(image.id) || [],
        })),
      },
    })
  }
  return duplicates.sort((a, b) => b.priority - a.priority || a.group.filename.localeCompare(b.group.filename))
    .map(({ group }) => group)
}

export function mergeDuplicateEntries(
  keep: GalleryImage, copies: GalleryImage[], updatedAt: string, onlyIdentical = false,
): GalleryImage | undefined {
  if (onlyIdentical && copies.some(copy => !hasSameContent(keep, copy))) return
  const title = assetTitle(keep).trim() ? keep.title : copies.map(assetTitle).find(value => value.trim()) ?? keep.title
  const notes = assetNotes(keep).trim() ? keep.notes : copies.map(assetNotes).find(value => value.trim()) ?? keep.notes
  return {
    ...keep, title, notes, updatedAt, version: (keep.version ?? 0) + 1,
    tags: [...new Set([keep, ...copies].flatMap(image => image.tags))],
    favorited: [keep, ...copies].some(image => image.favorited),
    pinned: [keep, ...copies].some(image => image.pinned),
  }
}
