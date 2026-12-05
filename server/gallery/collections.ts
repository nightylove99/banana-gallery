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
