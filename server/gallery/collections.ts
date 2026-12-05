import type { ResultGroup } from '../../src/types'

/** Keep the originals' membership so restoring a copy also restores its placement. */
export function carryCollectionMembership(
  groups: readonly ResultGroup[], keepId: string, copyIds: Set<string>, updatedAt: string,
): ResultGroup[] {
  return groups.map(group => {
    if (group.imageIds.includes(keepId) || !group.imageIds.some(id => copyIds.has(id))) return group
    return { ...group, imageIds: [...group.imageIds, keepId], version: group.version + 1, updatedAt }
  })
}

/** The complete index includes trash: only truly absent entries lose membership. */
export function pruneCollectionMembers(
  groups: readonly ResultGroup[], existingIds: ReadonlySet<string>, updatedAt?: string,
): ResultGroup[] {
  return groups.map(group => {
    if (!Array.isArray(group?.imageIds)) return group
    const imageIds = group.imageIds.filter(id => existingIds.has(id))
    const coverId = group.coverId && existingIds.has(group.coverId) ? group.coverId : undefined
    const bestId = group.bestId && existingIds.has(group.bestId) ? group.bestId : undefined
    if (imageIds.length === group.imageIds.length && coverId === group.coverId && bestId === group.bestId) return group
    return { ...group, imageIds, coverId, bestId, ...(updatedAt ? { updatedAt, version: group.version + 1 } : {}) }
  })
}
