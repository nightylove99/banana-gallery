import { carryCollectionMembership, pruneCollectionMembers } from '../gallery/collections'
import { duplicateGroups, mergeDuplicateEntries } from '../gallery/duplicates'
import { isAvailableWork, withWorkCode } from '../gallery/work-code'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { galleryExportEntries, zipEntries } from '../gallery/export'
import type { AssetStorage } from '../storage/asset-storage'
import {Router,type Request} from 'express'
import {randomUUID} from 'node:crypto'
import type {GalleryImage,ResultGroup} from '../../src/types'
import type {GalleryRepository} from '../gallery/gallery-repository'
import {JsonGalleryRepository} from '../gallery/json-gallery-repository'
import type {GalleryWriteCoordinator} from '../gallery/write-coordinator'
function existingMemberIds(input: unknown, existingIds: { has(id: string): boolean }): string[] | undefined {
 if (!Array.isArray(input) || input.some(id => typeof id !== 'string')) return undefined
 return [...new Set<string>(input)].filter(id => existingIds.has(id))
}

export function createOrganizationRouter(repository:GalleryRepository,coordinator:GalleryWriteCoordinator,assetStorage:AssetStorage,withArchiveWrite:<T>(operation:()=>Promise<T>)=>Promise<T>){
 const router=Router()
 router.use((req,res,next)=>{if(!req.authSession)return res.status(401).json({error:'UNAUTHORIZED'});next()})
 const scope=(req:Request)=>({workspaceId:req.authSession!.workspace.id,ownerUserId:req.authSession!.user.id})
 router.post('/organization/batch',async(req,res)=>{
  const {targets,action}=req.body||{}
  if(!Array.isArray(targets)||targets.length<1||targets.length>500||targets.some(t=>!t||typeof t.id!=='string'||!Number.isInteger(t.version)||t.version<0)||new Set(targets.map(t=>t.id)).size!==targets.length)return res.status(400).json({error:'请选择 1–500 个不同条目并提供版本'})
  if(!action||!['addTags','removeTags','favorite','assetType','trash'].includes(action.type))return res.status(400).json({error:'不支持的批量操作'})
  if(['addTags','removeTags'].includes(action.type)&&(!Array.isArray(action.tags)||action.tags.length>50||action.tags.some((t:unknown)=>typeof t!=='string'||!t.trim()||t.length>80)))return res.status(400).json({error:'标签格式无效'})
  if(action.type==='favorite'&&typeof action.value!=='boolean'||action.type==='assetType'&&!['work','recipe'].includes(action.value))return res.status(400).json({error:'操作值无效'})
  const write = action.type === 'trash' ? withArchiveWrite : coordinator.run.bind(coordinator)
  return write(async () => {
   const images=await repository.listImages(scope(req));const changes=new Map<string,GalleryImage>()
   const results=targets.map((target:{id:string;version:number})=>{
    const image=images.find(i=>i.id===target.id&&isAvailableWork(i))
    if(!image)return {id:target.id,ok:false,error:'条目不存在或已移入回收站'}
    if((image.version||0)!==target.version)return {id:target.id,ok:false,error:'条目已变化，请重新读取后重试'}
    const next={...image,version:(image.version||0)+1,updatedAt:new Date().toISOString()}
    if(action.type==='addTags')next.tags=[...new Set([...image.tags,...action.tags.map((t:string)=>t.trim())])] as string[]
    if(action.type==='removeTags')next.tags=image.tags.filter(t=>!action.tags.includes(t))
    if(action.type==='favorite')next.favorited=action.value
    if(action.type==='assetType')next.assetType=action.value
    if(action.type==='trash')next.deletedAt=new Date().toISOString()
    changes.set(image.id,next);return {id:image.id,ok:true,image:withWorkCode(next)}
   })
   try{if(changes.size)await repository.saveImages(images.map(i=>changes.get(i.id)||i),scope(req))}
   catch{return res.json({results:results.map(r=>r.ok?{id:r.id,ok:false,error:'保存失败，原记录未确认修改，请刷新核对后重试'}:r)})}
   res.json({results})
  })
 })
 router.post('/organization/export',async(req,res)=>{
  const ids=req.body?.imageIds
  if(!Array.isArray(ids)||ids.length<1||ids.length>100||ids.some(id=>typeof id!=='string')||new Set(ids).size!==ids.length)return res.status(400).json({error:'每次请选择 1–100 项导出'})
  let temporary:string|undefined
  try{
   const entries=await coordinator.run(async()=>{
    const images=await repository.listImages(scope(req)),selected=ids.map(id=>images.find(image=>image.id===id&&!image.deletedAt))
    if(selected.some(image=>!image))throw new Error('包含不可访问条目，请刷新后重选')
    const entries=await galleryExportEntries(selected as GalleryImage[],assetStorage)
    temporary=await fs.mkdtemp(path.join(os.tmpdir(),'banana-export-'))
    for(const entry of entries)if(entry.file){const target=path.join(temporary,entry.name);await fs.mkdir(path.dirname(target),{recursive:true});await fs.copyFile(entry.file,target);entry.file=target}
    return entries
   })
   res.setHeader('Content-Type','application/zip');res.setHeader('Content-Disposition','attachment; filename="banana-gallery-export.zip"');res.setHeader('Cache-Control','no-store')
   await pipeline(Readable.from(zipEntries(entries)),res)
  }catch(error){if(!res.headersSent)res.status(400).json({error:error instanceof Error?error.message:'导出失败'});else res.destroy()}
  finally{if(temporary)await fs.rm(temporary,{recursive:true,force:true})}
 })
 router.get('/groups',async(req,res)=>{
  if (repository instanceof JsonGalleryRepository) {
   return res.json(repository.readOnlyGallerySnapshot().resources.groups || [])
  }
  const resources = await repository.readResources?.(scope(req))
  const images = await repository.listImages(scope(req))
  res.json(pruneCollectionMembers(resources?.groups || [], new Set(images.map(image => image.id))))
 })
 router.get('/gallery/duplicate-pairs', async (req,res) => {
  const images = await repository.listImages(scope(req))
  const resources = await repository.readResources?.(scope(req))
  res.set('Cache-Control','no-store')
  res.json({groups:duplicateGroups(images,resources?.groups || [],resources?.generationTasks || [])})
 })
 router.post('/gallery/duplicate-pairs/merge', async (req,res) => withArchiveWrite(async () => {
  if (!repository.saveImagesAndGroups) return res.status(503).json({error:'当前存储不支持原子合并'})
  const body = req.body || {}
  const batch = Array.isArray(body.merges)
  const items = batch ? body.merges : [body]
  if (!items.length) return res.status(400).json({error:'请选择一个保留条目与不同的副本'})
  for (const item of items) {
   const {keepId,mergeIds,onlyIdentical} = item || {}
   if (typeof keepId !== 'string' || !keepId || !Array.isArray(mergeIds) || !mergeIds.length ||
       mergeIds.some(id => typeof id !== 'string' || !id || id === keepId) || new Set(mergeIds).size !== mergeIds.length ||
       (onlyIdentical !== undefined && typeof onlyIdentical !== 'boolean')) {
    return res.status(400).json({error:'请选择一个保留条目与不同的副本'})
   }
  }
  const galleryScope = scope(req)
  const images = await repository.listImages(galleryScope)
  const byId = new Map(images.filter(isAvailableWork).map(image => [image.id,image]))
  const now = new Date().toISOString()
  const resources = await repository.readResources?.(galleryScope)
  let groups = resources?.groups || []
  const touched = new Set<string>()
  const mergedById = new Map<string, GalleryImage>()
  const allCopyIds = new Set<string>()
  const allMergedIds: string[] = []
  let lastMerged: GalleryImage | undefined
  for (const item of items) {
   const {keepId,mergeIds,expectedVersions,onlyIdentical} = item as {
    keepId: string; mergeIds: string[]; expectedVersions?: Record<string, number>; onlyIdentical?: boolean
   }
   if (touched.has(keepId) || mergeIds.some(id => touched.has(id))) {
    return res.status(400).json({error:'批量合并包含重复条目'})
   }
   const keep = byId.get(keepId)
   const copies = mergeIds.flatMap(id => byId.get(id) || [])
   if (!keep || copies.length !== mergeIds.length || copies.some(copy => copy.filename !== keep.filename)) {
    return res.status(409).json({error:'条目已变化或不共享同一原图，请刷新后重试'})
   }
   if (expectedVersions !== undefined && [keep,...copies].some(image => expectedVersions?.[image.id] !== (image.version ?? 0))) {
    return res.status(409).json({error:'副本已编辑，请重新预览后再合并'})
   }
   const merged = mergeDuplicateEntries(keep,copies,now,onlyIdentical)
   if (!merged) return res.status(409).json({error:'提示词或参考图已不同，请重新预览后再合并'})
   touched.add(keep.id)
   const copyIds = new Set<string>(mergeIds)
   for (const id of mergeIds) { touched.add(id); allCopyIds.add(id); allMergedIds.push(id) }
   mergedById.set(keep.id, merged)
   lastMerged = merged
   groups = carryCollectionMembership(groups,keep.id,copyIds,now)
  }
  const nextImages = images.map(image => {
   const updated = mergedById.get(image.id)
   if (updated) return updated
   if (allCopyIds.has(image.id)) return {...image,deletedAt:now,updatedAt:now,version:(image.version ?? 0)+1}
   return image
  })
  await repository.saveImagesAndGroups(nextImages,groups,galleryScope)
  if (batch) return res.json({mergedIds:allMergedIds,mergedCount:allMergedIds.length,groupCount:items.length})
  res.json({image:withWorkCode(lastMerged!),mergedIds:allMergedIds})
 }))
 router.post('/groups',async(req,res)=>coordinator.run(async()=>{
  if(!repository.readResources||!repository.saveResources)return res.status(503).json({error:'当前存储不支持收藏夹'})
  const {name,imageIds}=req.body||{}
  if (typeof name !== 'string' || !name.trim() || name.length > 100) return res.status(400).json({error:'请填写收藏夹名称'})
  const images = await repository.listImages(scope(req))
  const byId = new Map(images.map(image => [image.id, image]))
  const members = existingMemberIds(imageIds, byId)
  if (!members || members.length > 500) return res.status(400).json({error:'收藏夹最多收纳 500 个条目'})
  if (members.some(id => !isAvailableWork(byId.get(id)!))) return res.status(404).json({error:'包含不可用条目'})
  const group:ResultGroup={id:randomUUID(),name:name.trim(),imageIds:members,coverId:members[0],version:0,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()}
  const resources=await repository.readResources(scope(req));await repository.saveResources({...resources,groups:[...(resources.groups||[]),group]},scope(req));res.status(201).json(group)
 }))
 router.patch('/groups/:id',async(req,res)=>coordinator.run(async()=>{
  if(!repository.readResources||!repository.saveResources)return res.status(503).json({error:'当前存储不支持收藏夹'})
  const resources=await repository.readResources(scope(req)),images=await repository.listImages(scope(req)),groups=resources.groups||[],group=groups.find(g=>g.id===req.params.id)
  const activeIds=new Set(images.filter(isAvailableWork).map(image=>image.id))
  const existingIds = new Set(images.map(image => image.id))
  if(!group)return res.status(404).json({error:'收藏夹不存在'})
  if(req.body.expectedVersion!==group.version)return res.status(409).json({error:'收藏夹已变化，请刷新后重试'})
  const next={...group,version:group.version+1,updatedAt:new Date().toISOString()}
  if(req.body.name!==undefined){if(typeof req.body.name!=='string'||!req.body.name.trim()||req.body.name.length>100)return res.status(400).json({error:'收藏夹名称无效'});next.name=req.body.name.trim()}
  if(req.body.imageIds!==undefined){
   const members = existingMemberIds(req.body.imageIds, existingIds)
   if (!members || members.some(id => !group.imageIds.includes(id) && !activeIds.has(id))) return res.status(400).json({error:'收藏夹成员无效'})
   if (members.length > 500) return res.status(400).json({error:'收藏夹最多收纳 500 个条目'})
   next.imageIds = members
   if(!next.imageIds.includes(next.coverId||''))next.coverId=next.imageIds.find(id=>activeIds.has(id))
   if(!next.imageIds.includes(next.bestId||''))delete next.bestId
  }
  for (const key of ['coverId','bestId'] as const) {
   const id: unknown = req.body[key]
   if (id === undefined) continue
   if (id === null || (typeof id === 'string' && !existingIds.has(id))) delete next[key]
   else if (typeof id === 'string' && next.imageIds.includes(id) && (id === group[key] || activeIds.has(id))) next[key] = id
   else return res.status(400).json({error:'封面与最佳结果必须属于本收藏夹'})
  }
  await repository.saveResources({...resources,groups:groups.map(g=>g.id===group.id?next:g)},scope(req));res.json(next)
 }))
 router.delete('/groups/:id',async(req,res)=>coordinator.run(async()=>{
  if(!repository.readResources||!repository.saveResources)return res.status(503).json({error:'当前存储不支持收藏夹'})
  const resources=await repository.readResources(scope(req)),groups=resources.groups||[];const group=groups.find(g=>g.id===req.params.id)
  if(group&&req.body.expectedVersion!==group.version)return res.status(409).json({error:'收藏夹已变化，请刷新后重试'})
  await repository.saveResources({...resources,groups:groups.filter(g=>g.id!==req.params.id)},scope(req));res.json({ok:true})
 }))
 return router
}
