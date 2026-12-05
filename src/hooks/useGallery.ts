import { useState, useCallback, useMemo, useSyncExternalStore } from 'react'
import type { GalleryImage, ViewFilter } from '../types'
import { useGalleryStore } from './GalleryProvider'
import { filterGalleryImages, type GalleryQuery } from '../lib/gallery-query'
import { deleteImage, patchImage } from '../api'
import { getGalleryTags } from '../lib/gallery-view'

export function useGallery(initialQuery: GalleryQuery = {}) {
  const [query, setQuery] = useState<GalleryQuery>(initialQuery)
  const store = useGalleryStore()
  const { trashCount, groups, groupsLoading, groupsError, allImages, loading, loadingMore, total, stats, error, pendingImages, pendingCount } = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const [filter, setFilter] = useState<ViewFilter>(initialQuery.favorites ? 'favorites' : 'all')
  const images = useMemo(
    () => filterGalleryImages(allImages, { ...query, favorites: filter === 'favorites', tags: [...new Set([...(query.tags || []), ...(filter.startsWith('tag:') ? [filter.slice(4)] : [])])] }, { includeWorkCode: true }),
    [allImages, filter, query],
  )

  const tags = useMemo(() => getGalleryTags(allImages), [allImages])
  const favoriteCount = useMemo(
    () => loadingMore && stats ? stats.favorites : allImages.filter(image => image.favorited).length,
    [allImages, loadingMore, stats],
  )

  const toggleFavorite = useCallback(async (id: string) => {
    const image = allImages.find(item => item.id === id)
    if (!image) return
    const updated = await patchImage(id, { favorited: !image.favorited }, image.version || 0)
    store.replace(updated)
    return updated
  }, [allImages, store])

  const updateImage = useCallback(async (id: string, updates: Partial<GalleryImage>, expectedVersion?: number) => {
    const updated = await patchImage(id, updates, expectedVersion ?? allImages.find(image => image.id === id)?.version ?? 0)
    store.replace(updated)
    return updated
  }, [allImages, store])

  const removeImage = useCallback(async (id: string) => {
    const result = await deleteImage(id)
    store.remove(id)
    void store.refreshTrashCount()
    return result
  }, [store])
  const loadImages = useCallback(() => store.reload(), [store])
  const replaceImages = useCallback((images: readonly GalleryImage[]) => {
    store.replaceMany(images)
    if (images.some(image => image.deletedAt)) void store.refreshTrashCount()
  }, [store])
  const replaceImage = useCallback((image: GalleryImage) => replaceImages([image]), [replaceImages])
  const addImage = store.add

  return {
    trashCount, refreshTrashCount: store.refreshTrashCount,
    groups, groupsLoading, groupsError, reloadGroups: store.reloadGroups, setGroups: store.setGroups,
    loadingMore, total, query, setQuery, error, pendingImages, pendingCount, applyPending: store.applyPending,
    images,
    allImages,
    tags,
    filter,
    setFilter,
    loading,
    favoriteCount,
    reload: loadImages,
    toggleFavorite,
    updateImage,
    removeImage,
    addImage,
    replaceImage,
    replaceImages,
  }
}
