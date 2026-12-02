// @vitest-environment jsdom
import { act, cleanup, render as renderInDOM, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createRef, type ReactNode } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { GalleryGrid, type GalleryGridHandle } from '../../src/components/GalleryGrid'
import { ImageCard } from '../../src/components/ImageCard'
import { activateThumbnailSession, clearThumbnailSession } from '../../src/lib/thumbnail-loader'
import type { GalleryImage } from '../../src/types'

const render = (ui: ReactNode) => renderInDOM(ui, { wrapper: MemoryRouter })

const image=(id:string):GalleryImage=>({id,filename:`${id}.png`,thumbnailVersion:'v1',prompt:`fixture ${id}`,referenceImages:[],tags:[],favorited:false,assetType:'work',createdAt:'2026-10-12',width:100,height:150})
afterEach(async()=>{cleanup();await clearThumbnailSession(false);vi.unstubAllGlobals();vi.restoreAllMocks()})
async function login(){
 Object.defineProperty(URL,'createObjectURL',{configurable:true,value:vi.fn(()=>`blob:thumbnail-${Math.random()}`)})
 Object.defineProperty(URL,'revokeObjectURL',{configurable:true,value:vi.fn()})
 await activateThumbnailSession('local',{user:{id:'one',email:'one@local'},workspace:{id:'one',name:'Local'}})
}
it('loads gallery images through scoped blobs and reuses them after remount',async()=>{
 const fetcher=vi.fn(async()=>new Response('thumbnail',{headers:{'content-type':'image/webp'}}));vi.stubGlobal('fetch',fetcher)
 await login()
 const props={images:[image('one')],loading:false,emptyTitle:'empty',emptyDescription:'',onOpen:()=>{},onToggleFavorite:()=>{}}
 const view=render(<div><GalleryGrid {...props}/></div>)
 await waitFor(()=>expect(view.container.querySelector('img')?.src).toMatch(/^blob:/))
 expect(fetcher).toHaveBeenCalledTimes(1)
 view.unmount();const second=render(<div><GalleryGrid {...props}/></div>)
 await waitFor(()=>expect(second.container.querySelector('img')?.src).toMatch(/^blob:/))
 expect(fetcher).toHaveBeenCalledTimes(1)
})
it('requests only visible standard thumbnails while scrolling, then prefetches two rows in the scroll direction', async () => {
 const calls: string[] = []
 vi.stubGlobal('fetch', async (url: string) => {
  calls.push(url)
  return new Response('thumbnail', { headers: { 'content-type': 'image/webp' } })
 })
 await login()
 const ref = createRef<GalleryGridHandle>()
 const view = render(<div><GalleryGrid ref={ref} images={Array.from({ length: 5000 }, (_, i) => image(String(i)))} loading={false} emptyTitle="empty" emptyDescription="" onOpen={() => {}} onToggleFavorite={() => {}}/></div>)
 await waitFor(() => expect(view.container.querySelector('#asset-0 img')?.src).toMatch(/^blob:/))
 calls.length = 0
 act(() => { ref.current!.scrollToImage('2000') })
 await waitFor(() => expect(calls.some(url => url.includes('/2000.png?'))).toBe(true))
 const requestedIds = () => calls.map(url => Number(url.match(/images\/(\d+)\.png/)?.[1]))
 expect(requestedIds().every(id => id >= 2000 && id < 2012)).toBe(true)
 await waitFor(() => expect(requestedIds()).toContain(2019))
 expect(requestedIds().every(id => id >= 2000 && id < 2020)).toBe(true)
 expect(calls.every(url => url.includes('size=standard'))).toBe(true)
 expect(new Set(calls).size).toBe(calls.length)
 expect(view.container.querySelectorAll('[data-asset-id]').length).toBeLessThanOrEqual(120)

 calls.length = 0
 act(() => { ref.current!.scrollToImage('1200') })
 await waitFor(() => expect(requestedIds()).toContain(1192))
 expect(requestedIds().every(id => id >= 1192 && id < 1212)).toBe(true)
})
it('shows a recoverable thumbnail failure without requesting the original',async()=>{
 const fetcher=vi.fn(async()=>new Response('busy',{status:503}));vi.stubGlobal('fetch',fetcher);await login()
 render(<div><GalleryGrid images={[image('one')]} loading={false} emptyTitle="empty" emptyDescription="" onOpen={()=>{}} onToggleFavorite={()=>{}}/></div>)
 await screen.findByRole('button',{name:'重试加载'})
 expect(fetcher.mock.calls[0][0]).toContain('size=standard')
})

it('treats the legacy preview prop as standard without a second request', async () => {
 const fetcher = vi.fn<typeof fetch>(async () => new Response('thumbnail', { headers: { 'content-type': 'image/webp' } }))
 vi.stubGlobal('fetch', fetcher)
 await login()
 const props = { image: image('one'), onOpen: () => {}, onToggleFavorite: () => {} }
 const view = render(<ImageCard {...props} preview />)
 await waitFor(() => expect(view.container.querySelector('img')?.getAttribute('data-thumbnail-size')).toBe('standard'))
 view.rerender(<ImageCard {...props} preview={false}/>)
 expect(fetcher).toHaveBeenCalledTimes(1)
 expect(fetcher.mock.calls[0][0]).toContain('size=standard')
})


it('does not prefetch offscreen thumbnails with saveData enabled', async () => {
 const calls: string[] = []
 vi.stubGlobal('fetch', async (url: string) => {
  calls.push(url)
  return new Response('thumbnail', { headers: { 'content-type': 'image/webp' } })
 })
 const original = Object.getOwnPropertyDescriptor(navigator, 'connection')
 Object.defineProperty(navigator, 'connection', { configurable: true, value: { saveData: true } })
 try {
  await login()
  const ref = createRef<GalleryGridHandle>()
  render(<div><GalleryGrid ref={ref} images={Array.from({ length: 100 }, (_, i) => image(String(i)))} loading={false} emptyTitle="empty" emptyDescription="" onOpen={() => {}} onToggleFavorite={() => {}}/></div>)
  await waitFor(() => expect(calls).toHaveLength(12))
  calls.length = 0
  act(() => { ref.current!.scrollToImage('40') })
  await waitFor(() => expect(calls).toHaveLength(12))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 180)) })
  expect(calls).toHaveLength(12)
 } finally {
  if (original) Object.defineProperty(navigator, 'connection', original)
  else Reflect.deleteProperty(navigator, 'connection')
 }
})
