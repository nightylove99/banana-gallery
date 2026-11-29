// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'

import type { GalleryImage } from '../../src/types'

vi.mock('@/api', () => ({
  imageAssetUrl: (filename: string) => `/api/assets/images/${filename}`,
}))

import { ImageCard } from '../../src/components/ImageCard'

const baseImage: GalleryImage = {
  id: 'image-1',
  filename: 'image-1.png',
  prompt: 'banana prompt',
  referenceImages: [],
  tags: [],
  favorited: false,
  createdAt: '2026-03-20T00:00:00.000Z',
  width: 1024,
  height: 1024,
  assetType: 'work',
}

afterEach(() => {
  cleanup()
})

describe('ImageCard UI', () => {
  it('使用固定 2:3 缩略图比例', () => {
    const { container } = render(
      <ImageCard image={baseImage} onOpen={() => {}} onToggleFavorite={() => {}} />,
      { wrapper: MemoryRouter },
    )

    const card = container.firstElementChild
    const img = screen.getByRole('img')

    expect(card?.classList.contains('aspect-[2/3]')).toBe(true)
    expect(img.classList.contains('h-full')).toBe(true)
    expect(img.classList.contains('w-full')).toBe(true)
    expect(img.classList.contains('object-cover')).toBe(true)
  })

  it('不再显示左上角的作品或配方角标', () => {
    render(
      <div>
        <ImageCard image={baseImage} onOpen={() => {}} onToggleFavorite={() => {}} />
        <ImageCard
          image={{ ...baseImage, id: 'recipe-1', filename: 'recipe-1.png', assetType: 'recipe' }}
          onOpen={() => {}}
          onToggleFavorite={() => {}}
        />
      </div>, { wrapper: MemoryRouter },
    )

    expect(screen.queryByText('作品')).toBeNull()
    expect(screen.queryByText('配方')).toBeNull()
  })
})

it('keeps the picture clean and groups six actions beside, not inside, the open button', () => {
  const { container } = render(<ImageCard image={{ ...baseImage, workCode: '#AA42', favorited: true }}
    onOpen={() => {}} onToggleFavorite={() => {}} onAddToCollection={() => {}}
    {...{ onExtractRecipe: () => {}, onDelete: () => {} }} />, { wrapper: MemoryRouter })
  expect(screen.queryByText(baseImage.prompt)).toBeNull()
  expect(container.querySelector('#asset-image-1')?.querySelector('button, a')).toBeNull()
  const dock = within(screen.getByRole('group', { name: '卡片操作', hidden: true }))
  expect(dock.getAllByRole('button', { hidden: true }).map(button => button.getAttribute('aria-label')))
    .toEqual(['取消喜欢', '加入收藏夹', '提炼成配方', '复制图片编号 #AA42', '移入回收站'])
  expect(dock.getByTitle('复制图片编号 #AA42').textContent).toBe('#')
  expect(dock.getByTitle('转入生成').querySelector('svg')?.getAttribute('class')).toContain('lucide-wand')
  expect(dock.getByTitle('提炼成配方').querySelector('svg')?.getAttribute('class')).toContain('lucide-sparkles')
})

it.each([['work', '转入生成'], ['recipe', '用此配方生成']] as const)(
  'shows the detail action label for a %s and only intercepts a regular click', (assetType, label) => {
    const open = vi.fn()
    function LocationProbe() {
      const { pathname, search, state } = useLocation()
      return <output aria-label="位置">{JSON.stringify({ pathname, search, state })}</output>
    }
    const { container } = render(<><ImageCard image={{ ...baseImage, assetType }} onOpen={open} onToggleFavorite={() => {}} /><LocationProbe /></>,
      { wrapper: MemoryRouter })

    const link = screen.getByRole('link', { name: label })
    expect(link.getAttribute('title')).toBe(label)
    expect(link.getAttribute('href')).toBe('/generate?fromAsset=image-1')
    expect(link.getAttribute('target')).toBeNull()
    for (const options of [{ metaKey: true }, { ctrlKey: true }, { button: 1 }]) {
      const observeNativeClick = vi.fn((event: MouseEvent) => {
        const cancelledByRouter = event.defaultPrevented
        event.preventDefault() // jsdom cannot open a new tab; only the test suppresses default navigation.
        return cancelledByRouter
      })
      container.addEventListener('click', observeNativeClick, { once: true })
      fireEvent.click(link, options)
      expect(observeNativeClick).toHaveReturnedWith(false)
      expect(screen.getByLabelText('位置').textContent).toContain('"pathname":"/"')
    }
    fireEvent.click(link)
    expect(JSON.parse(screen.getByLabelText('位置').textContent!)).toEqual({
      pathname: '/generate', search: '?fromAsset=image-1', state: { fromAssetMode: 'incoming' },
    })
    expect(open).not.toHaveBeenCalled()
  },
)
