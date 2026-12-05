// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Toaster } from 'sonner'
import { CompareModal } from '../../src/components/CompareModal'
import type { GalleryImage } from '../../src/types'

afterEach(() => { cleanup() })

const sample = (id: string, title: string, prompt: string, favorited = false): GalleryImage => ({
  id,
  workCode: '#' + id.toUpperCase(),
  filename: `${id}.png`,
  title,
  prompt,
  referenceImages: [],
  tags: [],
  favorited,
  createdAt: '2026-11-24T00:00:00Z',
  assetType: 'work',
  width: 1600,
  height: 2400,
  generation: { provider: 'google', model: 'gemini-nano-banana-2.1', aspectRatio: '2:3', imageSize: '2K' },
})

describe('CompareModal', () => {
  it('renders side-by-side without zoom controls, expands on click, navigates with arrows, and toggles info panel', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const onToggleFavorite = vi.fn()
    const onDelete = vi.fn()
    const images = [sample('a', '第一张', '提示词 A'), sample('b', '第二张', '提示词 B', true)]

    render(<CompareModal images={images} onClose={onClose} onToggleFavorite={onToggleFavorite} onDelete={onDelete} />)

    const dialog = screen.getByRole('dialog')
    expect(within(dialog).queryByRole('slider')).toBeNull()
    expect(within(dialog).queryByText('提示词 A')).toBeNull()
    await user.click(within(dialog).getByRole('button', { name: '复制图片编号 #A' }))
    expect(await navigator.clipboard.readText()).toBe('#A')

    // Toggle info panel and verify prompt diff is shown
    await user.click(within(dialog).getByRole('button', { name: /参数与提示词/ }))
    expect(within(dialog).getByText('提示词 A')).toBeTruthy()
    expect(within(dialog).getByText('提示词 B')).toBeTruthy()

    // Click image to open single fullscreen view, navigate with ArrowRight, Escape returns to side-by-side
    await user.click(within(dialog).getByRole('button', { name: '放大查看 第一张' }))
    expect(within(dialog).getByRole('button', { name: '返回并排对比' })).toBeTruthy()
    expect(within(dialog).getByText(/第一张 · 1 \/ 2/)).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: '复制图片编号 #A' })).toBeTruthy()

    await user.keyboard('{ArrowRight}')
    expect(within(dialog).getByText(/第二张 · 2 \/ 2/)).toBeTruthy()

    await user.keyboard('{Escape}')
    expect(onClose).not.toHaveBeenCalled()
    expect(within(dialog).getByRole('button', { name: '放大查看 第一张' })).toBeTruthy()

    // Favorite & delete actions work directly from compare cards
    const cardActions = within(dialog).getByRole('group', { name: '第一张 操作' })
    await user.click(within(cardActions).getByRole('button', { name: '喜欢' }))
    expect(onToggleFavorite).toHaveBeenCalledWith('a')
    await user.click(within(cardActions).getByRole('button', { name: '移入回收站' }))
    expect(onDelete).toHaveBeenCalledWith('a')
  })
})

it('keeps the image the user navigated to while a different image was deleted', async () => {
  const user = userEvent.setup()
  const images = [sample('a', '第一张', 'A'), sample('b', '第二张', 'B'), sample('c', '第三张', 'C')]
  const deletion = Promise.withResolvers<void>()
  const onClose = vi.fn()
  const onDelete = () => deletion.promise
  const view = render(<CompareModal images={images} onClose={onClose} onDelete={onDelete} />)
  await user.click(screen.getByRole('button', { name: '放大查看 第一张' }))
  await user.click(screen.getByRole('button', { name: '移入回收站' }))
  await user.keyboard('{ArrowRight}{ArrowRight}')
  expect(screen.getByRole('dialog', { name: '第三张 · 3 / 3' })).toBeTruthy()

  view.rerender(<CompareModal images={images.slice(1)} onClose={onClose} onDelete={onDelete} />)
  await act(async () => deletion.resolve())
  expect(screen.getByRole('dialog', { name: '第三张 · 2 / 2' })).toBeTruthy()
})

it('reports a rejected delete without removing or navigating away from the item', async () => {
  const user = userEvent.setup()
  const onDelete = async () => { throw new Error('无法删除这张图') }
  const images = [sample('a', '第一张', 'A'), sample('b', '第二张', 'B')]
  render(<><CompareModal images={images} onClose={vi.fn()} onDelete={onDelete} /><Toaster /></>)
  await user.click(screen.getByRole('button', { name: '放大查看 第一张' }))
  await user.click(screen.getByRole('button', { name: '移入回收站' }))
  expect(await screen.findByText('无法删除这张图')).toBeTruthy()
  expect(screen.getByRole('dialog', { name: '第一张 · 1 / 2' })).toBeTruthy()
})

it('shows quality and reference note differences even when resolution and references match', async () => {
  const user = userEvent.setup()
  const first = { ...sample('a', '第一张', '相同提示词'), referenceImages: ['guide.png'], referenceNotes: ['保持角色'] }
  const second = { ...first, id: 'b', title: '第二张', referenceNotes: ['沿用背景'] }
  render(<CompareModal images={[
    { ...first, generation: { ...first.generation, aspectRatio: '2:3', quality: 'medium' } },
    { ...second, generation: { ...second.generation, aspectRatio: '2:3', quality: 'high' } },
  ]} onClose={vi.fn()} />)
  await user.click(screen.getByRole('button', { name: /参数与提示词/ }))
  expect(screen.getByLabelText('存在差异')).toBeTruthy()
  for (const label of ['质量', '参考图备注']) {
    expect(screen.getAllByText(label).every(node => node.classList.contains('text-amber-300'))).toBe(true)
  }
  expect(screen.getByText('保持角色')).toBeTruthy()
  expect(screen.getByText('沿用背景')).toBeTruthy()
})
