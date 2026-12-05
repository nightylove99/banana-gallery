// @vitest-environment jsdom
import { useState } from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { DetailModal } from '../../src/components/DetailModal'
import type { GalleryImage } from '../../src/types'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const first: GalleryImage = {
  id: 'a', filename: 'a.png', title: '第一张', prompt: '原提示词', referenceImages: [], tags: [],
  favorited: false, createdAt: '2026-09-12', assetType: 'work', width: 1, height: 1,
}
const second = { ...first, id: 'b', filename: 'b.png', title: '第二张' }

function mount() {
  const close = vi.fn()
  function Harness() {
    const [image, setImage] = useState<GalleryImage | null>(first)
    const { pathname } = useLocation()
    return <>
      <output>{pathname}</output>
      <DetailModal image={image} onClose={() => { close(); setImage(null) }} onNext={image?.id === first.id ? () => setImage(second) : undefined}
        onToggleFavorite={() => {}} onUpdateTags={() => {}} onUpdatePrompt={() => {}} />
    </>
  }
  render(<MemoryRouter><Harness /></MemoryRouter>)
  return close
}

function pendingReference() {
  const creation = Promise.withResolvers<Response>()
  const fetch = vi.fn(() => creation.promise)
  vi.stubGlobal('fetch', fetch)
  return { fetch, finish: () => act(async () => creation.resolve(Response.json({
    asset: { currentVersionId: 'v1', versions: [{ id: 'v1', filename: 'ref.png' }] },
  }))) }
}

it('does not close or navigate when reference creation finishes on a different work', async () => {
  const close = mount()
  const reference = pendingReference()
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: '用这张图继续修改' }))
  await user.click(screen.getByRole('button', { name: '下一张' }))
  await user.click(screen.getByRole('button', { name: '编辑提示词' }))
  await user.type(screen.getByRole('textbox', { name: '编辑提示词' }), '，新草稿')
  await reference.finish()

  expect(close).not.toHaveBeenCalled()
  expect(screen.queryByText('/generate')).toBeNull()
  expect(screen.getByRole('dialog', { name: '第二张' })).toBeTruthy()
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '编辑提示词' }).value).toBe('原提示词，新草稿')
})

it('requests confirmation for edits made on the same work while creating a reference', async () => {
  const close = mount()
  const reference = pendingReference()
  const user = userEvent.setup()
  const button = screen.getByRole('button', { name: '用这张图继续修改' })
  await user.click(button)
  await user.click(screen.getByRole('button', { name: '编辑提示词' }))
  await user.type(screen.getByRole('textbox', { name: '编辑提示词' }), '，新草稿')
  await reference.finish()

  expect(close).not.toHaveBeenCalled()
  expect(screen.getByRole('dialog', { name: '修改尚未保存' })).toBeTruthy()
  await user.click(screen.getByRole('button', { name: '放弃修改' }))
  expect(close).toHaveBeenCalledOnce()
  expect(screen.getByText('/generate')).toBeTruthy()
})

it('prevents repeated reference creation while the first request is pending', async () => {
  mount()
  const reference = pendingReference()
  const user = userEvent.setup()
  const button = screen.getByRole<HTMLButtonElement>('button', { name: '用这张图继续修改' })
  await user.click(button)
  await user.click(button)
  expect(button.disabled).toBe(true)
  expect(reference.fetch).toHaveBeenCalledOnce()
  await reference.finish()
})

it('keeps Esc in the tag input from opening the unsaved-changes dialog', async () => {
  const close = mount()
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: /更多信息/ }))
  await user.click(screen.getByRole('button', { name: '添加' }))
  await user.type(screen.getByPlaceholderText('标签名'), '新标签')
  await user.keyboard('{Escape}')

  expect(screen.queryByPlaceholderText('标签名')).toBeNull()
  expect(screen.queryByText('修改尚未保存')).toBeNull()
  expect(close).not.toHaveBeenCalled()
})

it('keeps a prompt draft when Esc is pressed in the prompt editor', async () => {
  const close = mount()
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: '编辑提示词' }))
  const textarea = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '编辑提示词' })
  await user.type(textarea, '，新草稿')
  await user.keyboard('{Escape}')

  expect(screen.queryByText('修改尚未保存')).toBeNull()
  expect(close).not.toHaveBeenCalled()
  expect(textarea.value).toBe('原提示词，新草稿')
})

it('does not mark more information as dirty for a prompt-only draft', async () => {
  mount()
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: '编辑提示词' }))
  await user.type(screen.getByRole('textbox', { name: '编辑提示词' }), '，新草稿')
  expect(screen.getByRole('button', { name: /更多信息/ }).textContent).not.toContain('有未保存修改')
})
