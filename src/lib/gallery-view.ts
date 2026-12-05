import type { GalleryImage } from '@/types'

export function getGalleryTags(images: GalleryImage[]) {
  const tags = new Set<string>()
  for (const image of images) {
    for (const tag of image.tags) tags.add(tag)
  }
  return [...tags].sort((a, b) => a.localeCompare(b, 'zh-CN'))
}
