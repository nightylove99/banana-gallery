import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import request from 'supertest'
import {afterEach,expect,it,vi} from 'vitest'
import {JsonGalleryRepository} from '../../server/gallery/json-gallery-repository'
import {createApp} from '../../server/app'
const roots:string[]=[]
afterEach(()=>{for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true})})
function fixture(resources:Record<string,unknown>={},workIds:string[]=[]){const root=fs.mkdtempSync(path.join(os.tmpdir(),'banana-organize-'));roots.push(root);const dataFile=path.join(root,'gallery-data.json');fs.writeFileSync(dataFile,JSON.stringify({resources,images:Array.from({length:21},(_,i)=>({id:String(i),filename:'a.png',prompt:'same prompt',referenceImages:[],tags:['gemini-web'],favorited:false,createdAt:'2026-09-11',width:1,height:1,assetType:workIds.includes(String(i))?'work':'recipe'}))}));const app=createApp({ai:{models:{generateContent:async()=>({candidates:[]})}},strategy:{mode:'apiKey',apiKey:'fixture'},dataFile,imagesDir:path.join(root,'images'),referencesDir:path.join(root,'references'),userAuthMode:'local',localAuthSession:{user:{id:'test',email:'test@local'},workspace:{id:'test',name:'Test'}}});fs.writeFileSync(path.join(root,'images','a.png'),'fixture bytes');return {app,dataFile}}
it('modifies only explicit IDs, reports missing/conflicting items, and preserves independent prompts',async()=>{
 const {app}=fixture();const targets=Array.from({length:20},(_,i)=>({id:String(i),version:0}));
 const response=await request(app).post('/api/organization/batch').send({targets:[...targets,{id:'missing',version:0}],action:{type:'addTags',tags:['portrait']}})
 expect(response.status).toBe(200);expect(response.body.results.filter((r:{ok:boolean})=>r.ok)).toHaveLength(20);expect(response.body.results.at(-1).ok).toBe(false)
 expect((await request(app).get('/api/images/20')).body.tags).toEqual(['gemini-web'])
 const conflict=await request(app).post('/api/organization/batch').send({targets:[{id:'0',version:0}],action:{type:'favorite',value:true}});expect(conflict.body.results[0].ok).toBe(false)
})
it('persists groups, validates cover and best membership, and keeps membership through trash/restore',async()=>{
 const {app,dataFile}=fixture();const group=await request(app).post('/api/groups').send({name:'光线实验',imageIds:['0','1']});expect(group.status).toBe(201)
 const id=group.body.id;expect(JSON.parse(fs.readFileSync(dataFile,'utf8')).resources.groups[0].id).toBe(id)
 expect((await request(app).patch(`/api/groups/${id}`).send({expectedVersion:0,bestId:'20'})).status).toBe(400)
 expect((await request(app).patch(`/api/groups/${id}`).send({expectedVersion:0,bestId:'1',coverId:'0'})).status).toBe(200)
 await request(app).delete('/api/images/1');await request(app).post('/api/trash/1/restore')
 expect((await request(app).get('/api/groups')).body[0].imageIds).toEqual(['0','1'])
 expect((await request(app).get('/api/groups')).body[0].bestId).toBe('1')
 const backup=await request(app).post('/api/personal/backups');expect(backup.status).toBe(201)
 const snapshot=JSON.parse(fs.readFileSync(path.join(path.dirname(dataFile),'backups',backup.body.id,'gallery-data.json'),'utf8'))
 expect(snapshot.resources.groups[0].bestId).toBe('1')
})
it('creates empty collections and assigns their first member as cover without changing image likes',async()=>{
 const {app}=fixture()
 const created=await request(app).post('/api/groups').send({name:'居家系列',imageIds:[]})
 expect(created.status).toBe(201);expect(created.body.imageIds).toEqual([])
 const added=await request(app).patch(`/api/groups/${created.body.id}`).send({expectedVersion:0,imageIds:['0']})
 expect(added.status).toBe(200);expect(added.body.coverId).toBe('0')
 expect((await request(app).get('/api/images/0')).body.favorited).toBe(false)
 expect((await request(app).delete(`/api/groups/${created.body.id}`).send({expectedVersion:1})).status).toBe(200)
 expect((await request(app).get('/api/images/0')).status).toBe(200)
})

const legacyGroup = (id:string,imageIds:string[]) => ({id,name:id,imageIds,coverId:imageIds[0],bestId:imageIds.at(-1),version:2,createdAt:'2026-01-01',updatedAt:'2026-01-02'})
it('reads a split legacy snapshot as one gallery and merges duplicates without losing recoverability', async () => {
 const groups = [
  {...legacyGroup('work-folder',['1']),assetType:'work'},
  {...legacyGroup('recipe-folder',['0','missing']),assetType:'recipe'},
  legacyGroup('mixed',['0','1']),
 ]
 const {app,dataFile}=fixture({groups},['1'])
 const raw=JSON.parse(fs.readFileSync(dataFile,'utf8'))
 Object.assign(raw.images[0],{
  sourceAssetId:'1',title:'Copy title',notes:'Copy notes',tags:['copy'],
  favorited:true,pinned:true,updatedAt:'2026-11-01',
 })
 fs.writeFileSync(dataFile,JSON.stringify(raw))
 const before=fs.readFileSync(dataFile,'utf8')
 const {bestId, ...recipeFolder} = groups[1]
 void bestId
 expect((await request(app).get('/api/groups')).body).toEqual([groups[0], {...recipeFolder,imageIds:['0']}, groups[2]])
 expect((await request(app).get('/api/images?group=mixed')).body.map((image:{id:string})=>image.id)).toEqual(['0','1'])
 expect((await request(app).get('/api/gallery/stats?group=mixed')).body.total).toBe(2)
 const images=(await request(app).get('/api/images')).body
 expect(images).toHaveLength(21)
 const original=images.find((image:{id:string})=>image.id==='1')
 const copy=images.find((image:{id:string})=>image.id==='0')
 expect(original.workCode).toBe('#DE3B4WZZ6K')
 expect(copy.workCode).toMatch(/^#[0-9A-Z]{10}$/)
 for (const route of ['/api/images?limit=10','/api/v1/works?limit=10','/api/v1/recipes?limit=10']) {
  const response=await request(app).get(route+'&q='+encodeURIComponent(copy.workCode.toLowerCase()))
  expect(response.body.items).toMatchObject([{id:'0',workCode:copy.workCode}])
  expect(response.body.total).toBe(1)
 }
 expect((await request(app).get('/api/gallery/stats?q='+encodeURIComponent(copy.workCode))).body.total).toBe(1)
 expect((await request(app).get('/api/gallery/works/by-code/'+encodeURIComponent(copy.workCode))).body.id).toBe('0')
 const duplicates=await request(app).get('/api/gallery/duplicate-pairs').expect(200)
 expect(duplicates.body.groups[0]).toMatchObject({filename:'a.png',identical:true,keepId:'1',
  entries:expect.arrayContaining([expect.objectContaining({id:'0',tags:['copy'],updatedAt:'2026-11-01',
   groups:[{id:'recipe-folder',name:'recipe-folder'},{id:'mixed',name:'mixed'}]})]),
 })
 expect(fs.readFileSync(dataFile,'utf8')).toBe(before)

 await request(app).post('/api/gallery/duplicate-pairs/merge').send({keepId:'1',mergeIds:['0']}).expect(200)
 expect((await request(app).get('/api/images/1')).body).toMatchObject({title:'Copy title',notes:'Copy notes',
  tags:['gemini-web','copy'],favorited:true,pinned:true,workCode:original.workCode})
 expect((await request(app).get('/api/images?group=recipe-folder')).body.map((image:{id:string})=>image.id)).toEqual(['1'])
 const trash=(await request(app).get('/api/trash')).body
 expect(trash).toMatchObject([{id:'0',workCode:copy.workCode,tags:['copy']}])
 expect(fs.readFileSync(path.join(path.dirname(dataFile),'images','a.png'),'utf8')).toBe('fixture bytes')
 await request(app).post('/api/trash/0/restore').send({expectedVersion:trash[0].version}).expect(200)
 expect((await request(app).get('/api/images/0')).body).toMatchObject({workCode:copy.workCode,title:'Copy title'})
 expect((await request(app).get('/api/groups')).body[1].imageIds).toEqual(['0','1'])
})

it('allows any active entry in a legacy typed collection without changing unrelated resources',async()=>{
 const {app,dataFile}=fixture({groups:[{...legacyGroup('old',['0']),assetType:'recipe'}],preferences:{marker:'keep'}},['1'])
 const before=fs.readFileSync(dataFile,'utf8')
 const save=vi.spyOn(JsonGalleryRepository.prototype,'saveResources').mockRejectedValueOnce(new Error('disk unavailable'))
 try {
  await request(app).patch('/api/groups/old').send({expectedVersion:2,name:'new',imageIds:['0','1']}).expect(500)
  expect(fs.readFileSync(dataFile,'utf8')).toBe(before)
 } finally {save.mockRestore()}
 await request(app).patch('/api/groups/old').send({expectedVersion:2,name:'new',imageIds:['0','1'],coverId:'1'}).expect(200)
 await request(app).post('/api/groups').send({name:'mixed',imageIds:['0','1']}).expect(201)
 const stored=JSON.parse(fs.readFileSync(dataFile,'utf8')).resources
 expect(stored.preferences).toEqual({marker:'keep'})
 expect(stored.groups[0]).toMatchObject({name:'new',version:3,imageIds:['0','1'],coverId:'1'})
})

it('rejects stale and incompatible merges and leaves edited copies untouched', async () => {
 const {app,dataFile}=fixture({groups:[legacyGroup('originals',['1'])]},['1'])
 const raw=JSON.parse(fs.readFileSync(dataFile,'utf8'))
 raw.images[0].prompt='A different prompt'
 raw.images[2].filename='other.png'
 fs.writeFileSync(dataFile,JSON.stringify(raw))
 const before=fs.readFileSync(dataFile,'utf8')
 const api=request(app)
 const scan=await api.get('/api/gallery/duplicate-pairs').expect(200)
 expect(scan.body.groups[0].identical).toBe(false)
 const mergeRoute='/api/gallery/duplicate-pairs/merge'
 await api.post(mergeRoute).send({keepId:'1',mergeIds:['0'],onlyIdentical:true}).expect(409)
 await api.post(mergeRoute).send({keepId:'1',mergeIds:['0'],expectedVersions:{'0':0,'1':1}}).expect(409)
 await api.post(mergeRoute).send({keepId:'1',mergeIds:['0','2']}).expect(409)
 expect(fs.readFileSync(dataFile,'utf8')).toBe(before)
 await api.post(mergeRoute).send({keepId:'1',mergeIds:['0'],expectedVersions:{'0':0,'1':0}}).expect(200)
 expect((await api.get('/api/images/1')).body.prompt).toBe('same prompt')
 expect((await api.get('/api/trash')).body[0].prompt).toBe('A different prompt')
})

it('merges multiple duplicate groups atomically in a single batch request', async () => {
 const {app,dataFile} = fixture({groups:[legacyGroup('folder',['0','3'])]})
 const raw = JSON.parse(fs.readFileSync(dataFile,'utf8'))
 raw.images = [
  {...raw.images[0],id:'0',filename:'a.png',prompt:'same a'},
  {...raw.images[1],id:'1',filename:'a.png',prompt:'same a'},
  {...raw.images[0],id:'2',filename:'b.png',prompt:'same b'},
  {...raw.images[1],id:'3',filename:'b.png',prompt:'same b'},
 ]
 fs.writeFileSync(dataFile,JSON.stringify(raw))
 const saveSpy = vi.spyOn(JsonGalleryRepository.prototype,'saveImagesAndGroups')
 try {
  const res = await request(app).post('/api/gallery/duplicate-pairs/merge').send({
   merges: [
    {keepId:'1',mergeIds:['0'],onlyIdentical:true,expectedVersions:{'0':0,'1':0}},
    {keepId:'2',mergeIds:['3'],onlyIdentical:true,expectedVersions:{'2':0,'3':0}},
   ],
  }).expect(200)
  expect(res.body).toEqual({mergedIds:['0','3'],mergedCount:2,groupCount:2})
  expect(saveSpy).toHaveBeenCalledTimes(1)
 } finally { saveSpy.mockRestore() }
 expect((await request(app).get('/api/trash')).body.map((item:{id:string})=>item.id).sort()).toEqual(['0','3'])
 expect((await request(app).get('/api/images?group=folder')).body.map((image:{id:string})=>image.id).sort()).toEqual(['1','2'])
 expect((await request(app).get('/api/groups')).body[0].imageIds.sort()).toEqual(['0','1','2','3'])
})

it.each([true, false])('recovers a collection slot after removing a member (legacy orphan: %s)', async legacy => {
 const members = Array.from({length: 500}, (_, index) => String(index))
 const {app,dataFile} = fixture({groups:[{...legacyGroup('full',members),bestId:'0'}]})
 const raw = JSON.parse(fs.readFileSync(dataFile,'utf8'))
 raw.images = Array.from({length: 501}, (_, index) => ({...raw.images[0],id:String(index)}))
 if (legacy) raw.images.shift()
 fs.writeFileSync(dataFile,JSON.stringify(raw))
 const api = request(app)
 if (!legacy) {
  await api.delete('/api/images/0').expect(200)
  expect((await api.get('/api/groups')).body[0].imageIds).toHaveLength(500)
  await api.delete('/api/trash/0').send({confirm:true}).expect(200)
  expect(JSON.parse(fs.readFileSync(dataFile,'utf8')).resources.groups[0].imageIds).toHaveLength(499)
 }
 const {body:[group]} = await api.get('/api/groups').expect(200)
 expect(group.imageIds).toEqual(members.slice(1))
 expect(group.coverId).toBeUndefined()
 expect(group.bestId).toBeUndefined()
 // Even a legacy client submitting its stale, unfiltered membership can save.
 const added = await api.patch('/api/groups/full').send({expectedVersion:group.version,imageIds:[...members,'500']}).expect(200)
 expect(added.body.imageIds).toEqual([...members.slice(1),'500'])
})

it('ignores absent legacy member and cover IDs on collection writes without admitting new trashed members', async () => {
 const {app} = fixture({groups:[legacyGroup('legacy',['missing','0'])]})
 const api = request(app)
 const {body:group} = await api.patch('/api/groups/legacy')
  .send({expectedVersion:2,name:'renamed',coverId:'missing',bestId:'missing'}).expect(200)
 expect(group.imageIds).toEqual(['0'])
 expect(group.coverId).toBeUndefined()
 expect(group.bestId).toBeUndefined()
 const missing = Array.from({length:500},(_, index) => `orphan-${index}`)
 const created = await api.post('/api/groups').send({name:'old selection',imageIds:[...missing,'0']}).expect(201)
 expect(created.body.imageIds).toEqual(['0'])
 await api.delete('/api/images/1').expect(200)
 await api.post('/api/groups').send({name:'new',imageIds:['1']}).expect(404)
})
