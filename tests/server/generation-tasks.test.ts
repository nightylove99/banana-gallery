import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {afterEach,expect,it,vi} from 'vitest'
import {JsonGalleryRepository} from '../../server/gallery/json-gallery-repository'
import {GalleryWriteCoordinator} from '../../server/gallery/write-coordinator'
import {GenerationTaskQueue,TaskError} from '../../server/generation/task-queue'
import type {GenerateResult} from '../../src/types'
import {hasOriginalResult} from '../../src/lib/generation-task-actions'
const roots:string[]=[]
afterEach(()=>{for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true})})
const scope={workspaceId:'test',ownerUserId:'test',userId:'test'}
const input={prompt:'frozen prompt',referenceFilenames:[],provider:'google' as const,model:'gemini-nano-banana-2.1',aspectRatio:'1:1',imageSize:'2K'}
it('limits local GPU jobs without blocking other providers and freezes its execution seed',async()=>{
 const {repo,coordinator}=fixture()
 const execute=vi.fn(()=>new Promise<never>(()=>{}))
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute,maxConcurrentByProvider:{'qwen-local':1}})
 const local={...input,provider:'qwen-local' as const,model:'qwen-image-2.1-UC-Q8_0'}
 try{
  const a=await queue.submit(scope,'gpu-a',local)
  const b=await queue.submit(scope,'gpu-b',local)
  await queue.submit(scope,'cloud',input)
  await vi.waitFor(()=>expect(execute).toHaveBeenCalledTimes(2))
  const jobs=await queue.list(scope)
  expect(jobs.find(j=>j.id===b.id)?.status).toBe('queued')
  expect(jobs.find(j=>j.id===a.id)?.input.execution?.seed).toBeTypeOf('number')
  expect((await queue.submit(scope,'gpu-a',local)).input.execution).toEqual(jobs.find(j=>j.id===a.id)?.input.execution)
 }finally{await queue.stop()}
})
function fixture(){const root=fs.mkdtempSync(path.join(os.tmpdir(),'banana-tasks-'));roots.push(root);const file=path.join(root,'gallery.json');fs.writeFileSync(file,JSON.stringify({images:[]}));return {repo:new JsonGalleryRepository(file),coordinator:new GalleryWriteCoordinator(file)}}
it('persists inputs, returns the same id for duplicate submission, and cancels queued work without provider calls',async()=>{
 const {repo,coordinator}=fixture();const finishes=new Map<string,(value:unknown)=>void>()
 const execute=vi.fn((job:import('../../src/types').GenerationTask)=>new Promise(resolve=>{finishes.set(job.key,resolve)}))
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute:execute as never})
 try{
 const first=await queue.submit(scope,'same-key',input)
 expect((await queue.submit(scope,'same-key',input)).id).toBe(first.id)
 await vi.waitFor(()=>expect(execute).toHaveBeenCalledTimes(1))
 for(let index=2;index<=3;index++) await queue.submit(scope,`active-${index}`,{...input,prompt:`active ${index}`})
 await vi.waitFor(()=>expect(execute).toHaveBeenCalledTimes(3))
 const second=await queue.submit(scope,'second-key',{...input,prompt:'next'})
 await queue.cancel(scope,second.id)
 finishes.get('same-key')!({filename:'result.png',width:1,height:1,...input})
 await vi.waitFor(async()=>expect((await queue.list(scope)).find(j=>j.id===first.id)?.status).toBe('completed'))
 expect(execute).toHaveBeenCalledTimes(3)
 expect((await repo.readResources()).generationTasks?.[0].input.prompt).toBe('frozen prompt')
 }finally{await queue.stop()}
})
it('starts three requests per channel and starts the fourth when a channel slot frees',async()=>{
 const {repo,coordinator}=fixture();const finishes=new Map<string,(value:unknown)=>void>()
 const execute=vi.fn((job:import('../../src/types').GenerationTask)=>new Promise(resolve=>{finishes.set(job.key,resolve)}))
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute:execute as never})
 try{
  for(let index=1;index<=4;index++) await queue.submit(scope,`parallel-${index}`,{...input,prompt:`prompt ${index}`})
  await vi.waitFor(()=>expect(execute).toHaveBeenCalledTimes(3))
  expect((await queue.list(scope)).filter(job=>job.status==='running')).toHaveLength(3)
  expect((await queue.list(scope)).find(job=>job.key==='parallel-4')?.status).toBe('queued')
  finishes.get('parallel-1')!({filename:'result.png',width:1,height:1,...input})
  await vi.waitFor(()=>expect(execute).toHaveBeenCalledTimes(4))
  expect((await queue.list(scope)).find(job=>job.key==='parallel-4')?.status).toBe('running')
 }finally{await queue.stop()}
})
it('aborts a timed-out adapter and releases its slot even when the adapter ignores abort', async () => {
 const {repo,coordinator}=fixture()
 let finish!: (result: import('../../src/types').GenerateResult) => void
 let aborted = false
 const queue = new GenerationTaskQueue({repository:repo,coordinator,maxConcurrentByProvider:{google:1},
  execute: async (job, control) => {
   if (job.key === 'slow') {
    control.signal?.addEventListener('abort', () => { aborted = true })
    return new Promise(resolve => { finish = resolve })
   }
   return {...input,filename:'next.png',width:1,height:1}
  },
 })
 vi.useFakeTimers()
 try {
  await queue.submit(scope,'slow',input)
  await queue.submit(scope,'next',input)
  await vi.advanceTimersByTimeAsync(20 * 60_000 - 1)
  expect(aborted).toBe(false)
  expect((await queue.list(scope)).find(job=>job.key==='next')?.status).toBe('queued')
  await vi.advanceTimersByTimeAsync(1)
  await vi.waitFor(async()=>expect((await queue.list(scope)).find(job=>job.key==='next')?.status).toBe('completed'))
  expect(aborted).toBe(true)
  finish({...input,filename:'late.png',width:1,height:1})
  await vi.waitFor(async()=>expect((await queue.list(scope)).find(job=>job.key==='slow')).toMatchObject({status:'queued',retryCount:1,maxRetries:2}))
  expect((await queue.list(scope)).find(job=>job.key==='slow')?.result).toBeUndefined()
 } finally { await queue.stop(); vi.useRealTimers() }
})
it('Google cooldown frees its channel, retry waits for that channel, and other channels keep executing',async()=>{
 const {repo,coordinator}=fixture(),finishes=new Map<string,()=>void>(),attempts=new Map<string,number>()
 const execute=async(job:import('../../src/types').GenerationTask)=>{
  const attempt=(attempts.get(job.key)??0)+1;attempts.set(job.key,attempt)
  if(job.key==='limited'&&attempt===1)throw new TaskError('rate limited',429,false,true)
  await new Promise<void>(resolve=>finishes.set(job.key,resolve))
  return {filename:`${job.key}.png`,width:1,height:1,...input}
 }
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute,maxConcurrentByProvider:{google:1},retryDelayMs:()=>200})
 try{
  const limited=await queue.submit(scope,'limited',input)
  await vi.waitFor(async()=>expect((await queue.list(scope)).find(j=>j.id===limited.id)?.nextRetryAt).toBeTruthy())
  const retryAt=Date.parse((await queue.list(scope)).find(j=>j.id===limited.id)!.nextRetryAt!)
  await queue.submit(scope,'replacement',input)
  await queue.submit(scope,'other',{...input,provider:'seedream'})
  await vi.waitFor(()=>expect([...finishes.keys()]).toEqual(['other']))
  await vi.waitFor(()=>expect(Date.now()).toBeGreaterThanOrEqual(retryAt))
  await vi.waitFor(()=>expect(attempts.get('limited')).toBe(2))
  expect((await queue.list(scope)).find(j=>j.key==='other')?.status).toBe('running')
  finishes.get('limited')!()
  await vi.waitFor(async()=>expect((await queue.list(scope)).find(j=>j.id===limited.id)?.status).toBe('completed'))
 }finally{await queue.stop()}
})
it.each([429, 503])('retries the oldest Google task first when HTTP %i cooldown ends', async status => {
 const {repo,coordinator}=fixture()
 const calls: string[] = []
 const queue = new GenerationTaskQueue({repository:repo,coordinator,execute:async job => {
  calls.push(job.key)
  if (calls.length === 1) throw Object.assign(new Error('provider overloaded'), {status})
  return new Promise<never>(() => {})
 }})
 vi.useFakeTimers()
 const rng = vi.spyOn(Math,'random').mockReturnValueOnce(0).mockReturnValue(0.99)
 try {
  const first = await queue.submit(scope,'oldest',input)
  await vi.waitFor(async () => expect((await queue.list(scope)).find(job => job.id === first.id)?.retryCount).toBe(1))
  const resources = await repo.readResources()
  const cooldownUntil = resources.generationProviderStates!.google!.cooldownUntil
  await vi.advanceTimersByTimeAsync(1) // Give the second task a strictly later creation time.
  const second = await queue.submit(scope,'later',input)
  await vi.advanceTimersByTimeAsync(Date.parse(cooldownUntil) - Date.now() - 1)
  expect(calls).toEqual(['oldest'])
  await vi.advanceTimersByTimeAsync(1)
  await vi.waitFor(() => expect(calls).toHaveLength(2))
  expect(calls).toEqual(['oldest','oldest'])
  expect(resources.generationTasks?.find(job => job.id === first.id)?.nextRetryAt).toBe(cooldownUntil)
  expect((await queue.list(scope)).find(job => job.id === second.id)?.status).toBe('queued')
 } finally {
  await queue.stop()
  rng.mockRestore()
  vi.useRealTimers()
 }
})
it('auto-retries temporary failures with backoff and does not block later tasks',async()=>{
 const {repo,coordinator}=fixture()
 let attempts=0
 const execute=vi.fn(async()=>{
  attempts++
  if(attempts===1)throw new TaskError('rate limited',429,false,true)
  return {filename:'retried.png',width:1,height:1,...input}
 })
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute:execute as never,retryDelayMs:()=>10,maxRetries:3})
 try{
  const first=await queue.submit(scope,'retry-key',input)
  await vi.waitFor(async()=>expect((await queue.list(scope)).find(j=>j.id===first.id)?.status).toBe('completed'))
  const retried=await queue.list(scope)
  expect(execute).toHaveBeenCalledTimes(2)
  expect(retried.find(j=>j.id===first.id)?.retryCount).toBe(1)
  expect(retried.find(j=>j.id===first.id)?.result?.filename).toBe('retried.png')
 }finally{await queue.stop()}
})
it('retries a 503 using the explicit test budget',async()=>{
 const {repo,coordinator}=fixture()
 const execute=vi.fn(async (_job: unknown, control: import('../../server/generation/task-queue').TaskControl)=>{await control.onRequestStarted(); throw new TaskError('upstream unavailable',503,true,true)})
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute:execute as never,retryDelayMs:()=>5,maxRetries:2})
 try{
  const first=await queue.submit(scope,'fail-key',{...input,prompt:'first'})
  await vi.waitFor(async()=>expect((await queue.list(scope)).find(j=>j.id===first.id)?.status).toBe('failed'))
  expect(execute).toHaveBeenCalledTimes(3)
  expect((await queue.list(scope)).find(j=>j.id===first.id)).toMatchObject({maxRetries:2,retryCount:2,attemptCount:3})
 }finally{await queue.stop()}
})
it('keeps completed results through restart and marks an interrupted request failed without resubmitting',async()=>{
 const {repo,coordinator}=fixture();const execute=vi.fn(async()=>({filename:'persisted.png',width:1,height:1,...input}))
 const first=new GenerationTaskQueue({repository:repo,coordinator,execute});const job=await first.submit(scope,'completed-key',input)
 await vi.waitFor(async()=>expect((await first.list(scope))[0].status).toBe('completed'));await first.stop()
 const resources=await repo.readResources();resources.generationTasks!.push({...resources.generationTasks![0],id:'interrupted',key:'lost-key',status:'running',result:undefined,runnerId:'old-runner',runnerPid:process.pid});await repo.saveResources(resources)
 const second=new GenerationTaskQueue({repository:repo,coordinator,execute})
 try{await second.start();const jobs=await second.list(scope);expect(jobs.find(j=>j.id===job.id)?.result?.filename).toBe('persisted.png');expect(jobs.find(j=>j.id==='interrupted')?.status).toBe('failed');expect(execute).toHaveBeenCalledTimes(1)}finally{await second.stop()}
})
it('continues polling the original upstream job on restart and lets later tasks run after a timeout',async()=>{
 const {repo,coordinator}=fixture()
 await repo.saveResources({generationTasks:[{id:'resume',key:'resume-key',scope,input:{...input,provider:'kling'},status:'running',runnerPid:process.pid,runnerId:'expired',upstreamTaskId:'upstream-original',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()}]})
 const execute=vi.fn(async(job:import('../../src/types').GenerationTask)=>{expect(job.upstreamTaskId).toBe('upstream-original');return {filename:'resumed.png',width:1,height:1,...input}})
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute,resumable:()=>true})
 try{await queue.start();await vi.waitFor(async()=>expect((await queue.list(scope))[0].status).toBe('completed'));expect(execute).toHaveBeenCalledTimes(1)}finally{await queue.stop()}
 const slow=vi.fn((job:import('../../src/types').GenerationTask)=>job.key==='timeout'?new Promise<never>(()=>{}):Promise.resolve({filename:'later.png',width:1,height:1,...input}))
 const timeoutQueue=new GenerationTaskQueue({repository:repo,coordinator,execute:slow as never,timeoutMs:10})
 try{
  await timeoutQueue.submit(scope,'timeout',input)
  await vi.waitFor(async()=>expect((await timeoutQueue.list(scope)).at(-1)).toMatchObject({status:'queued',retryCount:1,maxRetries:2}))
  const next=await timeoutQueue.submit(scope,'after-timeout',input)
  await vi.waitFor(()=>expect(slow).toHaveBeenCalledTimes(2))
  expect((await timeoutQueue.list(scope)).find(job=>job.id===next.id)?.status).not.toBe('queued')
 }finally{await timeoutQueue.stop()}
})

it('keeps completed results pending for library saving without blocking the next generation',async()=>{
 const {repo,coordinator}=fixture()
 const execute=vi.fn(async()=>({filename:'result.png',width:1,height:1,...input}))
 const saveWork=vi.fn(async()=>{throw new Error('library unavailable')})
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute,saveWork})
 try{
  await queue.submit(scope,'save-first',input)
  await vi.waitFor(async()=>expect((await queue.list(scope))[0].workSaveError).toContain('library unavailable'))
  await queue.submit(scope,'save-next',input)
  await vi.waitFor(()=>expect(execute).toHaveBeenCalledTimes(2))
  await vi.waitFor(async()=>expect((await queue.list(scope)).every(job=>job.status==='completed')).toBe(true))
  expect((await queue.list(scope)).every(job=>job.workSavePending)).toBe(true)
 }finally{await queue.stop()}
})

it('keeps preparation uncounted, persists send time, and leaves other work running during provider cooldown',async()=>{
 const {repo,coordinator}=fixture()
 let send!:()=>Promise<void>
 const execute=vi.fn(async(job:import('../../src/types').GenerationTask,control:import('../../server/generation/task-queue').TaskControl)=>{
  if(job.key==='cooldown'){
   await new Promise<void>(resolve=>{send=async()=>{await control.onRequestStarted();resolve()}})
   throw Object.assign(new Error('rate limited'),{status:429,retryAfterMs:120000})
  }
  await control.onRequestStarted()
  return {filename:'other.png',width:1,height:1,...input}
 })
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute,retryDelayMs:()=>10})
 try{
  const first=await queue.submit(scope,'cooldown',input)
  await vi.waitFor(()=>expect(send).toBeTypeOf('function'))
  expect((await queue.list(scope))[0].requestStartedAt).toBeUndefined()
  await send()
  await vi.waitFor(async()=>expect((await queue.list(scope))[0].nextRetryAt).toBeTruthy())
  const failed=(await queue.list(scope))[0]
  expect(failed.requestStartedAt).toBeTruthy()
  expect(Date.parse(failed.nextRetryAt!)-Date.parse(failed.updatedAt)).toBeGreaterThanOrEqual(119000)
  await queue.submit(scope,'other',{...input,provider:'seedream'})
  await vi.waitFor(async()=>expect((await queue.list(scope)).find(j=>j.key==='other')?.status).toBe('completed'))
  expect((await queue.list(scope)).find(j=>j.id===first.id)?.retryCount).toBe(1)
  expect(execute).toHaveBeenCalledTimes(2)
 }finally{await queue.stop()}
})
it('re-queries a resumable job after network failure without resetting request time',async()=>{
 const {repo,coordinator}=fixture()
 const started='2026-10-01T01:00:00.000Z'
 await repo.saveResources({generationTasks:[{id:'resume-clock',key:'resume-clock',scope,input:{...input,provider:'kling'},status:'running',runnerId:'expired',runnerPid:process.pid,upstreamTaskId:'original',requestStartedAt:started,createdAt:started,updatedAt:started}]})
 const execute=vi.fn(async(job:import('../../src/types').GenerationTask)=>{
  expect(job.upstreamTaskId).toBe('original');expect(job.requestStartedAt).toBe(started)
  if(execute.mock.calls.length===1)throw new Error('fetch failed')
  return {filename:'resumed.png',width:1,height:1,...input}
 })
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute,resumable:()=>true,retryDelayMs:()=>5})
 try{
  await queue.start()
  await vi.waitFor(async()=>expect((await queue.list(scope))[0].status).toBe('completed'),{timeout:5000})
  expect(execute).toHaveBeenCalledTimes(2)
  expect((await queue.list(scope))[0].requestStartedAt).toBe(started)
 }finally{await queue.stop()}
})
it('does not submit when the send marker cannot be persisted',async()=>{
 const {repo,coordinator}=fixture()
 const save=repo.saveResources.bind(repo)
 vi.spyOn(repo,'saveResources').mockImplementation(async(resources,...args)=>{
  if(resources.generationTasks?.some(j=>j.requestStartedAt))throw new Error('disk full')
  return save(resources,...args)
 })
 const submitted=vi.fn()
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute:async(_job,control)=>{
  await control.onRequestStarted();submitted()
  return {filename:'never.png',width:1,height:1,...input}
 }})
 try{
  await queue.submit(scope,'marker-fails',input)
  await vi.waitFor(async()=>expect((await queue.list(scope))[0].status).toBe('failed'))
  expect(submitted).not.toHaveBeenCalled()
 }finally{await queue.stop()}
})
it.each([[429,4],[503,4],[500,2],[502,2],['fetch failed',2]] as const)('bounds automatic retries for %s to %d',async(failure,maxRetries)=>{
 const {repo,coordinator}=fixture()
 const execute=vi.fn(async()=>{throw typeof failure==='number' ? Object.assign(new Error('upstream'),{status:failure}) : new Error(failure)})
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute,retryDelayMs:()=>10})
 try{
  await queue.submit(scope,'bounded-retries',input)
  await vi.waitFor(async()=>expect((await queue.list(scope))[0].status).toBe('failed'),{timeout:5000})
  expect(execute).toHaveBeenCalledTimes(maxRetries+1)
  expect((await queue.list(scope))[0]).toMatchObject({maxRetries,retryCount:maxRetries,attemptCount:maxRetries+1})
 }finally{await queue.stop()}
})
it('re-queries a timed-out resumable task without waiting for a late rejection', async () => {
 const {repo,coordinator}=fixture()
 let rejectOriginal!: (error:Error)=>void
 const execute=vi.fn(async(job:import('../../src/types').GenerationTask,control:import('../../server/generation/task-queue').TaskControl)=>{
  if(execute.mock.calls.length===1){
   await control.onRequestStarted()
   await control.onUpstreamTask('original-after-timeout')
   return new Promise<never>((_resolve,reject)=>{rejectOriginal=reject})
  }
  expect(job.upstreamTaskId).toBe('original-after-timeout')
  return {...input,filename:'recovered.png',width:1,height:1}
 })
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute,resumable:()=>true,timeoutMs:80,retryDelayMs:()=>10})
 try {
  await queue.submit(scope,'late-network-failure',{...input,provider:'kling'})
  await vi.waitFor(async()=>expect((await queue.list(scope))[0].status).toBe('completed'))
  rejectOriginal(new Error('fetch failed'))
  const job = (await queue.list(scope))[0]
  expect(job).toMatchObject({status:'completed',upstreamTaskId:'original-after-timeout',attemptCount:2})
  expect(job.requestStartedAt).toBe(job.attempts?.[0].requestStartedAt)
  expect(execute).toHaveBeenCalledTimes(2)
 } finally {await queue.stop()}
})

it('Google 429 cools all Google jobs, persists across restart and retains failed attempts after success',async()=>{
 const {repo,coordinator}=fixture(),calls:string[]=[]
 const execute=async(job:import('../../src/types').GenerationTask,control:import('../../server/generation/task-queue').TaskControl)=>{
  await control.onRequestStarted();calls.push(job.key)
  if(job.key==='limited')throw new TaskError('limited',429,false,true)
  return {filename:'ok.png',width:1,height:1,...input}
 }
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute,maxConcurrentByProvider:{google:1},retryDelayMs:()=>10000,maxRetries:0})
 try{
  await queue.submit(scope,'limited',input)
  await vi.waitFor(async()=>expect((await queue.list(scope))[0].status).toBe('failed'))
  await queue.submit(scope,'new-google',input)
  await queue.submit(scope,'seedream-during-cooldown',{...input,provider:'seedream'})
  await vi.waitFor(()=>expect(calls).toContain('seedream-during-cooldown'))
  expect(calls).not.toContain('new-google')
  expect((await repo.readResources()).generationProviderStates?.google?.consecutiveRateLimits).toBe(1)
 }finally{await queue.stop()}
 const resumed=new GenerationTaskQueue({repository:repo,coordinator,execute,maxConcurrentByProvider:{google:1}})
 try{
  await resumed.start();await resumed.submit(scope,'seedream-after-restart',{...input,provider:'seedream'})
  await vi.waitFor(()=>expect(calls).toContain('seedream-after-restart'))
  expect(calls).not.toContain('new-google')
  const resources=await repo.readResources();resources.generationProviderStates!.google!.cooldownUntil=new Date(Date.now()-1).toISOString();await repo.saveResources(resources)
  await resumed.submit(scope,'wake',{...input,provider:'seedream'})
  await vi.waitFor(()=>expect(calls).toContain('new-google'))
  expect((await resumed.list(scope))[0].attempts?.[0]).toMatchObject({outcome:'failed',failure:{httpStatus:429},sent:true})
  expect((await repo.readResources()).generationProviderStates?.google?.consecutiveRateLimits).toBe(0)
 }finally{await resumed.stop()}
})
it('successful retry retains both attempt outcomes instead of erasing its first error',async()=>{
 const {repo,coordinator}=fixture();let count=0
 const queue=new GenerationTaskQueue({repository:repo,coordinator,retryDelayMs:()=>5,execute:async(_job,control)=>{
  await control.onRequestStarted();if(++count===1)throw new TaskError('limited',429,false,true)
  return {filename:'ok.png',width:1,height:1,...input}
 }})
 try{
  await queue.submit(scope,'attempt-history',input)
  await vi.waitFor(async()=>expect((await queue.list(scope))[0].status).toBe('completed'))
  expect((await queue.list(scope))[0].attempts?.map(a=>a.outcome)).toEqual(['failed','completed'])
 }finally{await queue.stop()}
})
it.each([[0,0,0,8000],[0,1,0,10000],[1,0,0,18000],[2,0,0,35000],[3,0,0,60000],[10,0,0,60000],[1,0,900000,900000]] as const)('Seedream channel backoff count=%i jitter=%i server=%i yields %i ms',async(previous,random,server,expected)=>{
 const {repo,coordinator}=fixture(),now=Date.now()
 const clock=vi.spyOn(Date,'now').mockReturnValue(now),rng=vi.spyOn(Math,'random').mockReturnValue(random)
 await repo.saveResources({generationProviderStates:{seedream:{consecutiveRateLimits:previous,cooldownUntil:new Date(0).toISOString()}}})
 const queue=new GenerationTaskQueue({repository:repo,coordinator,maxRetries:0,execute:async()=>{throw new TaskError('limited',429,false,true,{category:'rate_limit',message:'limited',retryable:true,uncertain:false,retryAfterMs:server})}})
 try{
  await queue.submit(scope,'backoff-boundary',{...input,provider:'seedream'})
  await vi.waitFor(async()=>expect((await queue.list(scope))[0].status).toBe('failed'))
  const state=(await repo.readResources()).generationProviderStates!.seedream!
  expect(Date.parse(state.cooldownUntil)-now).toBe(expected)
  expect(state.consecutiveRateLimits).toBe(previous+1)
 }finally{await queue.stop();clock.mockRestore();rng.mockRestore()}
})
it('attempt history stays bounded while the total count survives',async()=>{
 const {repo,coordinator}=fixture();let finish!:(v:import('../../src/types').GenerateResult)=>void
 const queue=new GenerationTaskQueue({repository:repo,coordinator,timeoutMs:10,maxRetries:0,execute:async(_job,control)=>{
  await control.onRequestStarted();return new Promise(resolve=>{finish=resolve})
 }})
 try{
  const job=await queue.submit(scope,'late-attempt',input)
  await vi.waitFor(async()=>expect((await queue.list(scope))[0].status).toBe('failed'))
  finish({filename:'late.png',width:1,height:1,...input})
  expect((await queue.list(scope))[0].attempts).toHaveLength(1)
  expect((await queue.list(scope))[0].attempts![0].outcome).toBe('failed')
  const resources=await repo.readResources(),stored=resources.generationTasks!.find(j=>j.id===job.id)!
  stored.attemptCount=12;stored.attempts=Array.from({length:8},(_,i)=>({...stored.attempts![0],sequence:i+5}));stored.status='queued';delete stored.result
  await repo.saveResources(resources)
  await queue.submit(scope,'wake-bound',{...input,provider:'seedream'})
  await vi.waitFor(async()=>expect((await queue.list(scope))[0].attemptCount).toBe(13))
  expect((await queue.list(scope))[0].attempts?.map(a=>a.sequence)).toEqual([6,7,8,9,10,11,12,13])
 }finally{await queue.stop()}
})
it('recovery marks the interrupted running attempt failed without fabricating an old attempt',async()=>{
 const {repo,coordinator}=fixture(),time=new Date().toISOString()
 await repo.saveResources({generationTasks:[{id:'interrupted-attempt',key:'interrupted-attempt',scope,input,status:'running',runnerId:'gone',runnerPid:process.pid,createdAt:time,updatedAt:time,attemptCount:1,attempts:[{sequence:1,startedAt:time,requestStartedAt:time,sent:true,outcome:'running'}]}]})
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute:async()=>{throw Error('must not send')}})
 try{
  await queue.start();const job=(await queue.list(scope))[0]
  expect(job.status).toBe('failed');expect(job.attempts?.[0]).toMatchObject({outcome:'failed',endedAt:expect.any(String)})
 }finally{await queue.stop()}
})
it('a long Google cooldown does not delay an earlier retry on another provider',async()=>{
 const {repo,coordinator}=fixture();let peerCalls=0
 const queue=new GenerationTaskQueue({repository:repo,coordinator,retryDelayMs:()=>50,execute:async(job)=>{
  if(job.input.provider==='google')throw new TaskError('limited',429,false,true,{category:'rate_limit',message:'limited',retryable:true,uncertain:false,retryAfterMs:10000})
  if(++peerCalls===1)throw new TaskError('limited',429,false,true)
  return {filename:'peer.png',width:1,height:1,...input}
 }})
 try{
  await queue.submit(scope,'early-peer',{...input,provider:'seedream'})
  await vi.waitFor(async()=>expect((await queue.list(scope))[0].retryCount).toBe(1),{interval:5})
  await queue.submit(scope,'late-google',input)
  await vi.waitFor(()=>expect(peerCalls).toBe(2),{timeout:700,interval:10})
 }finally{await queue.stop()}
})
it('手动续查取回原结果，忽略之前执行超时后的迟到图片',async()=>{
 const {repo,coordinator}=fixture();let release!:()=>void
 const execute=vi.fn(async(job:import('../../src/types').GenerationTask,control:import('../../server/generation/task-queue').TaskControl)=>{
  if(job.upstreamTaskId) return {...job.input,filename:'resumed.png',width:1,height:1}
  await control.onRequestStarted()
  await control.onUpstreamTask('upstream-original')
  await new Promise<void>(resolve=>{release=resolve})
  return {...job.input,filename:'late.png',width:1,height:1}
 })
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute,resumable:()=>true,timeoutMs:100,maxRetries:0})
 try {
  const job=await queue.submit(scope,'timeout-original',{...input,provider:'kling',model:'kling/kling-v3-omni-image-generation'})
  await vi.waitFor(async()=>expect((await queue.list(scope))[0].status).toBe('failed'))
  await queue.resumeQuery(scope,job.id,'recover-request',0)
  await vi.waitFor(async()=>expect((await queue.list(scope))[0].status).toBe('completed'))
  release()
  await new Promise(resolve=>setImmediate(resolve))
  expect((await queue.list(scope))[0]).toMatchObject({upstreamTaskId:'upstream-original',result:{filename:'resumed.png'}})
  expect(execute).toHaveBeenCalledTimes(2)
 } finally {release?.();await queue.stop()}
})

it('旧的恢复回执重试不能覆盖后来的一轮恢复，累计尝试保留而原请求不重置',async()=>{
 const {repo,coordinator}=fixture()
 const original={id:'recover',key:'old',scope,input:{...input,provider:'kling' as const,model:'kling/kling-v3-omni-image-generation'},status:'uncertain' as const,upstreamTaskId:'remote',createdAt:'2026-11-04',updatedAt:'2026-11-04',requestStartedAt:'2026-11-04T00:00:00Z',attemptCount:1}
 await repo.saveResources!({generationTasks:[original]},scope)
 const execute=vi.fn(async()=>{throw new TaskError('上游结果未知',409,true,false,{category:'unknown',message:'上游结果未知',uncertain:true,retryable:false})})
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute,resumable:()=>true,maxRetries:0})
 try{
  await queue.resumeQuery(scope,'recover','A',0)
  await vi.waitFor(async()=>expect((await queue.list(scope))[0].status).toBe('failed'))
  await queue.resumeQuery(scope,'recover','A',0);expect(execute).toHaveBeenCalledTimes(1)
  await queue.resumeQuery(scope,'recover','B',1)
  await vi.waitFor(async()=>expect((await queue.list(scope))[0].status).toBe('failed'))
  await expect(queue.resumeQuery(scope,'recover','A',0)).rejects.toMatchObject({status:409})
  const job=(await queue.list(scope))[0];expect(job.attemptCount).toBe(3);expect(job.requestStartedAt).toBe(original.requestStartedAt);expect(execute).toHaveBeenCalledTimes(2)
 }finally{await queue.stop()}
})

it('shares one active-task count across entry limits and releases slots at terminal status', async () => {
 const {repo,coordinator}=fixture()
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute:()=>new Promise(()=>{})})
 try {
  for (let i=0;i<20;i++) await queue.submit(scope,`remote-${i}`,input)
  await expect(queue.submit(scope,'remote-full',input)).rejects.toMatchObject({status:429,code:'QUEUE_FULL'})
  for (let i=20;i<100;i++) await queue.submit(scope,`local-${i}`,input,{maxActive:100})
  await expect(queue.submit(scope,'local-full',input,{maxActive:100})).rejects.toMatchObject({status:429,code:'QUEUE_FULL'})
  const queued=(await queue.list(scope)).find(job=>job.key==='local-99')!
  await queue.cancel(scope,queued.id)
  await expect(queue.submit(scope,'local-replacement',input,{maxActive:100})).resolves.toMatchObject({key:'local-replacement'})
  await expect(queue.submit(scope,'remote-still-full',input)).rejects.toMatchObject({code:'QUEUE_FULL'})
 } finally {await queue.stop()}
})

it('polls an idle JSON queue without cloning resources or acquiring the write lock, but notices an external replacement', async () => {
 const {repo,coordinator}=fixture()
 const time=new Date().toISOString()
 const finished={id:'finished',key:'finished',scope,input,status:'failed' as const,createdAt:time,updatedAt:time}
 await repo.saveResources({generationTasks:[finished]})
 const writes=vi.spyOn(coordinator,'run'), reads=vi.spyOn(repo,'readResources')
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute:async()=>{throw Error('must not send')}})
 vi.useFakeTimers()
 try {
  await queue.start()
  await vi.advanceTimersByTimeAsync(0)
  writes.mockClear(); reads.mockClear()
  await vi.advanceTimersByTimeAsync(6_000)
  expect(writes).not.toHaveBeenCalled()
  expect(reads).not.toHaveBeenCalled()

  const file=path.join(roots.at(-1)!,'gallery.json')
  const replacement=file+'.external'
  fs.writeFileSync(replacement,JSON.stringify({images:[],resources:{generationTasks:[{
   ...finished,id:'external',scope:{...scope,workspaceId:'external'},status:'running',runnerId:'gone',runnerPid:process.pid,
  }]}}))
  fs.renameSync(replacement,file)
  await vi.advanceTimersByTimeAsync(2_000)
  expect((await repo.readResources()).generationTasks?.[0].status).toBe('failed')
 } finally { await queue.stop(); vi.useRealTimers() }
})

it('backs off repeated automatic library failures without writing the same error again', async () => {
 const {repo,coordinator}=fixture()
 const time=new Date().toISOString()
 await repo.saveResources({generationTasks:[{id:'pending',key:'pending',scope,input,status:'completed',workSavePending:true,createdAt:time,updatedAt:time}]})
 const save=vi.spyOn(repo,'saveResources')
 const saveWork=vi.fn(async()=>{throw new Error('library unavailable')})
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute:async()=>{throw Error('must not send')},saveWork})
 vi.useFakeTimers()
 try {
  await queue.start()
  await vi.advanceTimersByTimeAsync(0)
  expect((await queue.list(scope))[0].workSaveError).toBe('library unavailable')
  expect(saveWork).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(saveWork).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(8_000)
  expect(saveWork).toHaveBeenCalledTimes(2)
  expect(save).toHaveBeenCalledTimes(1)
 } finally { await queue.stop(); vi.useRealTimers() }
})

it('retries only the terminal write and releases the same-provider slot', async () => {
 const {repo,coordinator}=fixture()
 const save=repo.saveResources.bind(repo)
 let rejected=0
 vi.spyOn(repo,'saveResources').mockImplementation(async resources=>{
  if (!rejected && resources.generationTasks?.some(job=>job.key==='first' && job.status==='completed')) {
   rejected++
   throw new Error('temporary disk failure')
  }
  await save(resources)
 })
 let release!:()=>void
 const firstMayFinish=new Promise<void>(resolve=>{release=resolve})
 const execute=vi.fn(async (job:import('../../src/types').GenerationTask)=>{
  if(job.key==='first') await firstMayFinish
  return {...input,filename:job.key+'.png',width:1,height:1}
 })
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute,maxConcurrentByProvider:{google:1}})
 try {
  await queue.submit(scope,'first',input)
  await queue.submit(scope,'second',input)
  expect((await queue.list(scope)).find(job=>job.key==='second')?.status).toBe('queued')
  release()
  await vi.waitFor(async()=>expect((await queue.list(scope)).map(job=>job.status)).toEqual(['completed','completed']),{timeout:3000})
  expect(rejected).toBe(1)
  expect(execute.mock.calls.map(([job])=>job.key)).toEqual(['first','second'])
 } finally { release();await queue.stop() }
})

it('never resubmits an interrupted task, even when the send marker was absent',async()=>{
 const {repo,coordinator}=fixture(),time=new Date().toISOString()
 const base={scope,input,status:'running' as const,runnerId:'gone',runnerPid:process.pid,createdAt:time,updatedAt:time}
 await repo.saveResources({generationTasks:[
  {...base,id:'unsent',key:'unsent',attemptCount:1,attempts:[{sequence:1,startedAt:time,sent:false,outcome:'running'}]},
  {...base,id:'sent',key:'sent',requestStartedAt:time,attemptCount:1,attempts:[{sequence:1,startedAt:time,sent:true,outcome:'running'}]},
  {...base,id:'legacy',key:'legacy'},
  {...base,id:'original',key:'original',upstreamTaskId:'old-remote',attemptCount:1,attempts:[{sequence:1,startedAt:time,sent:false,outcome:'running'}]},
 ]})
 const execute=vi.fn(async (job:import('../../src/types').GenerationTask)=>({...input,filename:job.key+'.png',width:1,height:1}))
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute})
 try {
  await queue.start()
  await vi.waitFor(async()=>expect((await queue.list(scope)).map(job=>job.status)).toEqual(['failed','failed','failed','failed']))
  expect(execute).not.toHaveBeenCalled()
 } finally {await queue.stop()}
})

it('aborts an active run on stop and refuses new submissions', async () => {
 const {repo,coordinator}=fixture()
 let signal: AbortSignal | undefined
 const queue = new GenerationTaskQueue({repository:repo,coordinator,execute:async (_job, control) => {
  signal = control.signal
  return new Promise<never>(() => {})
 }})
 try {
  await queue.submit(scope,'running-at-shutdown',input)
  await vi.waitFor(()=>expect(signal).toBeDefined())
  await queue.stop()
  expect(signal?.aborted).toBe(true)
  await expect(queue.submit(scope,'new-at-shutdown',input)).rejects.toMatchObject({status:503})
 } finally {await queue.stop()}
})

it('uses the short backoff and preserves the classifier’s definitive pre-send diagnosis',async()=>{
 const {repo,coordinator}=fixture()
 const rng=vi.spyOn(Math,'random').mockReturnValue(0)
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute:async(_job,control)=>{
  await control.onRequestStarted()
  throw new TaskError('DNS lookup failed',500,false,false,{category:'network',message:'DNS lookup failed',retryable:false,uncertain:false})
 }})
 try{
  await queue.submit(scope,'pre-send',input)
  await vi.waitFor(async()=>{
   const [job]=await queue.list(scope)
   expect(job).toMatchObject({status:'queued',maxRetries:2,retryCount:1,failure:{uncertain:false,message:'DNS lookup failed'}})
   expect(Date.parse(job.nextRetryAt!)-Date.parse(job.updatedAt)).toBeGreaterThanOrEqual(4900)
   expect(Date.parse(job.nextRetryAt!)-Date.parse(job.updatedAt)).toBeLessThanOrEqual(5000)
  })
 }finally{await queue.stop();rng.mockRestore()}
})
it('allows only one half-open cloud probe; success then restores normal concurrency',async()=>{
 const {repo,coordinator}=fixture(), executing=new Map<string,()=>void>()
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute:async job=>{
  await new Promise<void>(resolve=>executing.set(job.key,resolve))
  return {...job.input,filename:'probe.png',width:1,height:1}
 }})
 try{
  await repo.saveResources({generationProviderStates:{seedream:{consecutiveRateLimits:1,cooldownUntil:new Date(0).toISOString()}}})
  for(const key of ['probe-a','probe-b','probe-c'])await queue.submit(scope,key,{...input,provider:'seedream'})
  await queue.submit(scope,'different-channel',input)
  await vi.waitFor(()=>expect(executing.size).toBe(2))
  expect([...executing.keys()].filter(key=>key.startsWith('probe-'))).toHaveLength(1)
  const probe = [...executing].find(([key])=>key.startsWith('probe-'))!
  probe[1]()
  await vi.waitFor(()=>expect(executing.size).toBe(4))
  expect((await repo.readResources()).generationProviderStates?.seedream?.consecutiveRateLimits).toBe(0)
 }finally{await queue.stop()}
})
it('logs each settled outbound attempt without user input or provider diagnostics',async()=>{
 const {repo,coordinator}=fixture()
 const log=vi.spyOn(console,'info').mockImplementation(()=>{})
 const queue=new GenerationTaskQueue({repository:repo,coordinator,retryDelayMs:()=>5,execute:async(job,control)=>{
  await control.onRequestStarted()
  if(job.attemptCount===1)throw Object.assign(new Error('Bearer fixture-key https://host.test/signed'),{status:429})
  return {...job.input,filename:'private-output.png',width:1,height:1}
 }})
 try{
  await queue.submit(scope,'private-task',{...input,model:'custom-private-model',referenceFilenames:['private-ref.png']})
  await vi.waitFor(async()=>expect((await queue.list(scope))[0].status).toBe('completed'))
  expect(log.mock.calls.map(([line])=>line)).toEqual([
   expect.stringMatching(/^\[generation-attempt\] provider=google model=custom attempt=1\/5 outcome=rate_limit status=429 retryInMs=\d+ durationMs=\d+ pacingGear=0$/),
   expect.stringMatching(/^\[generation-attempt\] provider=google model=custom attempt=2\/5 outcome=success durationMs=\d+ pacingGear=1 gapFromPrevMs=\d+ probe=1$/),
  ])
 }finally{await queue.stop();log.mockRestore()}
})

it('does not reapply shared cooldown after an in-flight request from the old config fails',async()=>{
 const {repo,coordinator}=fixture()
 let rejectOld!: (error: Error)=>void
 const execute = vi.fn(async (job: import('../../src/types').GenerationTask) => {
  if (job.key === 'old-credentials') return new Promise<never>((_resolve,reject)=>{rejectOld=reject})
  return {...job.input,filename:'new-credentials.png',width:1,height:1}
 })
 const queue = new GenerationTaskQueue({repository:repo,coordinator,execute,maxConcurrentByProvider:{google:1}})
 try {
  await queue.submit(scope,'old-credentials',input)
  await vi.waitFor(()=>expect(rejectOld).toBeTypeOf('function'))
  await queue.clearProviderCooldowns(scope,['google'])
  rejectOld(Object.assign(new Error('upstream busy'),{providerCode:'ServiceUnavailable',retryAfterMs:60_000}))
  await vi.waitFor(async()=>expect((await queue.list(scope))[0]).toMatchObject({status:'queued',retryCount:1,maxRetries:4}))
  expect(await queue.providerCooldowns(scope)).toEqual({})
  await queue.submit(scope,'new-credentials',input)
  await vi.waitFor(async()=>expect((await queue.list(scope))[1]?.status).toBe('completed'))
 } finally {await queue.stop()}
})

it.each([
 ['kling', 'paid-kling-id'],
 ['qwen', 'https://dashscope.aliyuncs.com/paid-qwen.png'],
] as const)('keeps a paid %s receipt received while another writer holds the lock through timeout', async (provider, upstreamTaskId) => {
 const {repo,coordinator}=fixture()
 let releaseWrite!: () => void
 let registered!: () => void
 const receiptRegistered = new Promise<void>(resolve => { registered = resolve })
 const hold = new Promise<void>(resolve => { releaseWrite = resolve })
 const execute = vi.fn(async (job: import('../../src/types').GenerationTask, control: import('../../server/generation/task-queue').TaskControl) => {
  if (!job.upstreamTaskId && execute.mock.calls.length === 1) {
   await control.onRequestStarted()
   const lock = coordinator.run(() => hold)
   const saved = control.onUpstreamTask(upstreamTaskId)
   registered()
   await saved
   await lock
   control.signal.throwIfAborted()
  }
  expect(job.upstreamTaskId).toBe(upstreamTaskId)
  return {...input,filename:'recovered.png',width:1,height:1}
 })
 const queue = new GenerationTaskQueue({repository:repo,coordinator,execute,resumable:hasOriginalResult,timeoutMs:100,retryDelayMs:()=>1})
 try {
  await queue.submit(scope,'receipt-lock',{...input,provider})
  await receiptRegistered
  await new Promise(resolve => setTimeout(resolve, 150))
  releaseWrite()
  await vi.waitFor(async()=>expect((await queue.list(scope))[0]).toMatchObject({status:'completed',upstreamTaskId,attemptCount:2}))
 } finally {
  releaseWrite()
  await queue.stop()
 }
})

const successfulImage = {...input,filename:'output.png',width:1,height:1}
const limited = (retryAfterMs?: number) => new TaskError('limited',429,false,true,{
 category:'rate_limit',message:'limited',retryable:true,uncertain:false,retryAfterMs,
})

it.each([[39_000,21_000],[62_000,15_000],[66_000,28_000]])(
 'backs off by the right Google delay for a recent or idle send (%i ms gap, %i ms delay)',
 async (elapsed,expectedDelay) => {
  const {repo,coordinator}=fixture()
  vi.useFakeTimers()
  const rng=vi.spyOn(Math,'random').mockReturnValue(0)
  const queue=new GenerationTaskQueue({repository:repo,coordinator,maxRetries:0,execute:async(job,control)=>{
   await control.onRequestStarted()
   if(job.key==='limited') throw limited()
   return successfulImage
  }})
  try{
   await queue.submit(scope,'healthy',input)
   await vi.waitFor(async()=>expect((await queue.list(scope))[0]).toMatchObject({status:'completed'}))
   const state=(await repo.readResources()).generationProviderStates!.google!
   expect(state.pacingGear??0).toBe(0)
   expect(state.lastSuccessStartedAt).toBe(state.lastRequestStartedAt)
   vi.setSystemTime(Date.parse(state.lastSuccessStartedAt!)+elapsed)
   await queue.submit(scope,'limited',input)
   await vi.waitFor(async()=>expect((await queue.list(scope)).find(job=>job.key==='limited')).toMatchObject({status:'failed'}))
   const over=(await repo.readResources()).generationProviderStates!.google!
   const deadline = elapsed < 40_000
    ? Date.parse(state.lastSuccessStartedAt!) + 60_000
    : Date.parse(over.lastOverloadAt!) + expectedDelay
   expect(Date.parse(over.cooldownUntil)).toBe(deadline)
   expect(over.lastSuccessStartedAt).toBe(state.lastSuccessStartedAt)
  }finally{
   await queue.stop()
   rng.mockRestore()
   vi.useRealTimers()
  }
 }
)

it('paces Google from each actual send and steps down from gear 2 through gear 1 to healthy concurrency', async () => {
 const {repo,coordinator}=fixture()
 vi.useFakeTimers()
 const execute=vi.fn(async(job:import('../../src/types').GenerationTask,control:import('../../server/generation/task-queue').TaskControl)=>{
  await control.onRequestStarted()
  if(job.key.startsWith('limited')) throw limited()
  return successfulImage
 })
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute,maxRetries:0,retryDelayMs:()=>1000})
 const googleState=async()=>(await repo.readResources()).generationProviderStates!.google!
 const submit=async(key:string)=>queue.submit(scope,key,input)
 const completed=async(key:string)=>vi.waitFor(async()=>expect((await queue.list(scope)).find(job=>job.key===key)).toMatchObject({status:'completed'}))
 const overload=async(key:string,gear:1|2,successes:number)=>{
  await submit(key)
  await vi.waitFor(async()=>expect(await googleState()).toMatchObject({consecutiveRateLimits:1,pacingGear:gear,pacingRemainingSuccesses:successes}))
  await submit(`probe-${key}`)
  const deadline=Date.parse((await googleState()).cooldownUntil)
  expect(deadline-Date.parse((await googleState()).lastOverloadAt!)).toBe(1000)
  await vi.advanceTimersByTimeAsync(deadline-Date.now())
  await completed(`probe-${key}`)
  expect(await googleState()).toMatchObject({consecutiveRateLimits:0,pacingGear:gear,pacingRemainingSuccesses:successes})
 }
 const paced=async(key:string,interval:number)=>{
  const last=Date.parse((await googleState()).lastRequestStartedAt!)
  await submit(key)
  expect(await queue.providerWaits(scope)).toEqual({google:{reason:'pacing',until:new Date(last+interval).toISOString()}})
  await vi.advanceTimersByTimeAsync(last+interval-Date.now()-1)
  expect(execute.mock.calls.some(([job])=>job.key===key)).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  await completed(key)
  expect(Date.parse((await googleState()).lastRequestStartedAt!)).toBeGreaterThanOrEqual(last+interval)
 }
 try{
  // Keep wall time fixed: healthy sends do not require any time to elapse between them.
  const start=Date.now()
  await submit('healthy-a')
  await completed('healthy-a')
  vi.setSystemTime(start)
  await submit('healthy-b')
  await completed('healthy-b')
  expect(Date.parse((await googleState()).lastRequestStartedAt!)-start).toBeLessThan(1000)
  expect(await queue.providerWaits(scope)).toEqual({})
  await overload('limited-first',1,2)
  await paced('gear1-first',45_000)
  expect(await googleState()).toMatchObject({pacingGear:1,pacingRemainingSuccesses:1})
  await paced('gear1-second',45_000)
  expect((await googleState()).pacingGear).toBeUndefined()
  await overload('limited-again',2,6)
  for(let index=0;index<6;index++){
   await paced(`gear2-${index}`,55_000)
   expect(await googleState()).toMatchObject(index===5
    ? {pacingGear:1,pacingRemainingSuccesses:2,pacingIntervalMs:45_000}
    : {pacingGear:2,pacingRemainingSuccesses:5-index,pacingIntervalMs:55_000})
  }
  await paced('gear1-downshift-a',45_000)
  await paced('gear1-downshift-b',45_000)
  expect(await googleState()).not.toHaveProperty('pacingGear')
  await overload('limited-after-recovery',1,2)
  vi.setSystemTime(Date.parse((await googleState()).lastRequestStartedAt!)+600_000)
  expect(await queue.providerWaits(scope)).toEqual({})
  await submit('idle-reset')
  await completed('idle-reset')
  expect(await googleState()).not.toHaveProperty('pacingGear')
  expect(await googleState()).not.toHaveProperty('pacingIntervalMs')
  expect(await googleState()).not.toHaveProperty('pacingRemainingSuccesses')
 }finally{
  await queue.stop()
  vi.useRealTimers()
 }
})

it('preserves a 180 s upstream wait across restart without pausing another channel', async()=>{
 const {repo,coordinator}=fixture()
 vi.useFakeTimers()
 const execute=vi.fn(async(job:import('../../src/types').GenerationTask,control:import('../../server/generation/task-queue').TaskControl)=>{
  await control.onRequestStarted()
  if(job.key==='upstream-limited') throw limited(180_000)
  return successfulImage
 })
 const options={repository:repo,coordinator,execute,maxRetries:0,retryDelayMs:()=>1000}
 let queue=new GenerationTaskQueue(options)
 try{
  await queue.submit(scope,'upstream-limited',input)
  await vi.waitFor(async()=>expect((await queue.list(scope))[0]).toMatchObject({status:'failed'}))
  const state=(await repo.readResources()).generationProviderStates!.google!
  expect(state.cooldownUntil).toBe(state.upstreamRetryUntil)
  expect(Date.parse(state.upstreamRetryUntil!)-Date.parse(state.lastOverloadAt!)).toBe(180_000)
  await queue.stop()
  queue=new GenerationTaskQueue(options)
  const queued=await queue.submit(scope,'blocked-after-restart',input)
  await queue.submit(scope,'peer',{...input,provider:'seedream'})
  await vi.waitFor(async()=>expect((await queue.list(scope)).find(job=>job.key==='peer')).toMatchObject({status:'completed'}))
  await vi.advanceTimersByTimeAsync(Date.parse(state.lastOverloadAt!)+90_001-Date.now())
  expect(execute.mock.calls.map(([job])=>job.key)).toEqual(['upstream-limited','peer'])
  expect(await queue.providerWaits(scope)).toEqual({google:{until:state.upstreamRetryUntil,reason:'upstream_retry'}})
  await expect(queue.retryNow(scope,queued.id)).rejects.toMatchObject({status:409,message:'上游服务要求等待，暂不能提前重试'})
  await vi.advanceTimersByTimeAsync(Date.parse(state.upstreamRetryUntil!)-Date.now())
  await vi.waitFor(async()=>expect((await queue.list(scope)).find(job=>job.id===queued.id)).toMatchObject({status:'completed'}))
 }finally{
  await queue.stop()
  vi.useRealTimers()
 }
})

function gate<T>() {
 let resolve!: (value: T) => void
 let reject!: (error: Error) => void
 const result = new Promise<T>((done,fail)=>{ resolve=done; reject=fail })
 return {result,resolve,reject}
}

it('allows only the first overload in a concurrent wave to advance the cooldown and pacing gear', async()=>{
 const {repo,coordinator}=fixture()
 const sent=new Map<string,ReturnType<typeof gate<GenerateResult>>>()
 const execute=vi.fn(async(job:import('../../src/types').GenerationTask,control:import('../../server/generation/task-queue').TaskControl)=>{
  await control.onRequestStarted()
  const response=gate<GenerateResult>()
  sent.set(job.key,response)
  return response.result
 })
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute,maxRetries:0,retryDelayMs:()=>60_000})
 const googleState=async()=>(await repo.readResources()).generationProviderStates!.google!
 try{
  for(const key of ['first-overload','old-success','old-overload']) await queue.submit(scope,key,input)
  await vi.waitFor(()=>expect(sent.size).toBe(3))
  sent.get('first-overload')!.reject(limited())
  await vi.waitFor(async()=>expect(await googleState()).toMatchObject({cooldownEpoch:1,consecutiveRateLimits:1,pacingGear:1}))
  const first=await googleState()
  sent.get('old-overload')!.reject(limited(180_000))
  await vi.waitFor(async()=>expect((await queue.list(scope)).find(job=>job.key==='old-overload')).toMatchObject({status:'failed'}))
  const extended=await googleState()
  expect(extended).toMatchObject({
   cooldownEpoch:1,consecutiveRateLimits:1,pacingGear:1,pacingRemainingSuccesses:2,lastOverloadAt:first.lastOverloadAt,
  })
  expect(Date.parse(extended.upstreamRetryUntil!)).toBeGreaterThan(Date.parse(first.cooldownUntil))
  expect(extended.cooldownUntil).toBe(extended.upstreamRetryUntil)
  sent.get('old-success')!.resolve(successfulImage)
  await vi.waitFor(async()=>expect((await queue.list(scope)).find(job=>job.key==='old-success')).toMatchObject({status:'completed'}))
  expect(await googleState()).toMatchObject({
   cooldownUntil:extended.cooldownUntil,upstreamRetryUntil:extended.upstreamRetryUntil,cooldownEpoch:1,
   consecutiveRateLimits:1,pacingGear:1,pacingRemainingSuccesses:2,lastSuccessStartedAt:expect.any(String),
  })
 }finally{await queue.stop()}
})

it('keeps legacy provider state intact when recovering a paid local receipt',async()=>{
 const {repo,coordinator}=fixture(),time=new Date().toISOString()
 const legacyState={consecutiveRateLimits:2,cooldownUntil:new Date(Date.now()+60_000).toISOString()}
 await repo.saveResources({
  generationProviderStates:{google:legacyState},
  generationTasks:[{id:'old-receipt',key:'old-receipt',scope,input,status:'running',runnerId:'gone',runnerPid:process.pid,createdAt:time,updatedAt:time,requestStartedAt:time}],
 })
 const execute=vi.fn(async()=>successfulImage)
 const queue=new GenerationTaskQueue({
  repository:repo,coordinator,execute,
  readReceipt:async()=>({result:successfulImage,outputBytes:16,completedAt:time}),
 })
 try{
  expect((await repo.readResources()).generationProviderStates).toEqual({google:legacyState})
  await queue.start()
  expect((await queue.list(scope))[0]).toMatchObject({status:'completed',result:{filename:'output.png'}})
  expect(await queue.providerWaits(scope)).toEqual({google:{until:legacyState.cooldownUntil,reason:'cooldown'}})
  expect((await repo.readResources()).generationProviderStates?.google).toMatchObject(legacyState)
  await queue.submit(scope,'new-while-recovering',input)
  expect(execute).not.toHaveBeenCalled()
 }finally{await queue.stop()}
})

it('rolls back an unsent attempt if a peer enters cooldown while it prepares',async()=>{
 const {repo,coordinator}=fixture()
 const preparing=gate<void>()
 const maySend=gate<void>()
 const sent:string[]=[]
 const queue=new GenerationTaskQueue({repository:repo,coordinator,maxRetries:0,retryDelayMs:()=>60_000,execute:async(job,control)=>{
  if(job.key==='still-preparing'){
   preparing.resolve()
   await maySend.result
  }
  await control.onRequestStarted()
  sent.push(job.key)
  throw limited()
 }})
 try{
  const unsent=await queue.submit(scope,'still-preparing',input)
  await preparing.result
  await queue.submit(scope,'overload-during-preparation',input)
  await vi.waitFor(async()=>expect((await repo.readResources()).generationProviderStates?.google).toMatchObject({consecutiveRateLimits:1}))
  maySend.resolve()
  await vi.waitFor(async()=>expect((await queue.list(scope)).find(job=>job.id===unsent.id)).toMatchObject({status:'queued'}))
  const pending=(await queue.list(scope)).find(job=>job.id===unsent.id)!
  expect(pending.attemptCount??0).toBe(0)
  expect(pending.retryCount??0).toBe(0)
  expect(pending.attempts?.some(attempt=>attempt.sent)??false).toBe(false)
  expect(pending.requestStartedAt).toBeUndefined()
  expect(pending.runnerId).toBeUndefined()
  expect(pending.runnerPid).toBeUndefined()
  expect(sent).toEqual(['overload-during-preparation'])
 }finally{await queue.stop()}
})

it('reserves one early probe, leaves other tasks on hold, and skips pacing for only one task',async()=>{
 const {repo,coordinator}=fixture()
 vi.useFakeTimers()
 const probe=gate<GenerateResult>()
 const bypass=gate<GenerateResult>()
 const execute=vi.fn(async(job:import('../../src/types').GenerationTask,control:import('../../server/generation/task-queue').TaskControl)=>{
  await control.onRequestStarted()
  if(job.key==='cooldown-source') throw limited()
  if(job.key==='early-probe') return probe.result
  if(job.key==='bypass-pacing') return bypass.result
  return successfulImage
 })
 const queue=new GenerationTaskQueue({repository:repo,coordinator,execute,maxRetries:0,retryDelayMs:()=>60_000})
 try{
  await queue.submit(scope,'cooldown-source',input)
  await vi.waitFor(async()=>expect(await queue.providerWaits(scope)).toMatchObject({google:{reason:'cooldown'}}))
  const first=await queue.submit(scope,'early-probe',input)
  const second=await queue.submit(scope,'bypass-pacing',input)
  const third=await queue.submit(scope,'stays-paced',input)
  // Concurrent calls cover both an outstanding reservation and a probe executing.
  const [accepted,rejected]=await Promise.allSettled([queue.retryNow(scope,first.id),queue.retryNow(scope,second.id)])
  expect(accepted.status).toBe('fulfilled')
  expect(rejected).toMatchObject({status:'rejected',reason:{status:409,message:'该通道已有提前试一次任务等待执行'}})
  await vi.waitFor(()=>expect(execute.mock.calls.map(([job])=>job.key)).toEqual(['cooldown-source','early-probe']))
  await expect(queue.retryNow(scope,third.id)).rejects.toMatchObject({status:409,message:'该通道已有提前试一次任务等待执行'})
  expect(await queue.providerWaits(scope)).toMatchObject({google:{reason:'cooldown'}})
  probe.resolve(successfulImage)
  await vi.waitFor(async()=>expect(await queue.providerWaits(scope)).toMatchObject({google:{reason:'pacing'}}))
  await queue.retryNow(scope,second.id)
  await vi.waitFor(()=>expect(execute.mock.calls.map(([job])=>job.key)).toEqual(['cooldown-source','early-probe','bypass-pacing']))
  bypass.resolve(successfulImage)
  await vi.waitFor(async()=>expect((await queue.list(scope)).find(job=>job.id===second.id)).toMatchObject({status:'completed'}))
  expect((await queue.list(scope)).find(job=>job.id===third.id)?.status).toBe('queued')
  expect(await queue.providerWaits(scope)).toMatchObject({google:{reason:'pacing'}})
 }finally{
  await queue.stop()
  vi.useRealTimers()
 }
})

it('does not count a non-overload failure as a cooldown reset or a pacing success',async()=>{
 const {repo,coordinator}=fixture()
 vi.useFakeTimers()
 const queue=new GenerationTaskQueue({repository:repo,coordinator,maxRetries:0,retryDelayMs:()=>1000,execute:async(job,control)=>{
  await control.onRequestStarted()
  if(job.key==='overload') throw limited()
  if(job.key.startsWith('blocked-')) throw new TaskError('blocked',400,false,false,{
   category:'blocked',message:'blocked',retryable:false,uncertain:false,
  })
  return successfulImage
 }})
 const state=async()=>(await repo.readResources()).generationProviderStates!.google!
 const settled=async(key:string,status:string)=>{
  await vi.waitFor(async()=>expect((await queue.list(scope)).find(job=>job.key===key)).toMatchObject({status}))
 }
 const release=async(key:string,until:string)=>{
  await queue.submit(scope,key,input)
  await vi.advanceTimersByTimeAsync(Date.parse(until)-Date.now())
 }
 try{
  await queue.submit(scope,'overload',input)
  await settled('overload','failed')
  const cooling=await state()
  await release('blocked-probe',cooling.cooldownUntil)
  await settled('blocked-probe','failed')
  expect(await state()).toMatchObject({
   cooldownUntil:cooling.cooldownUntil,consecutiveRateLimits:1,cooldownEpoch:1,pacingGear:1,pacingRemainingSuccesses:2,
  })
  await queue.submit(scope,'healthy-probe',input)
  await settled('healthy-probe','completed')
  const pacing=(await queue.providerWaits(scope)).google!
  expect(pacing.reason).toBe('pacing')
  await release('blocked-while-paced',pacing.until)
  await settled('blocked-while-paced','failed')
  expect(await state()).toMatchObject({consecutiveRateLimits:0,pacingGear:1,pacingRemainingSuccesses:2})
 }finally{
  await queue.stop()
  vi.useRealTimers()
 }
})

it('defers stale preparation after the cooldown timestamp and admits just one new probe',async()=>{
 const {repo,coordinator}=fixture()
 const entered=new Map<string,number>()
 const prepare=gate<void>()
 const probe=gate<GenerateResult>()
 const probeSends:string[]=[]
 vi.useFakeTimers()
 const time=new Date().toISOString()
 const previousAttempts=Array.from({length:8},(_,index)=>({
  sequence:index+1,startedAt:time,requestStartedAt:time,endedAt:time,sent:true,outcome:'failed' as const,
 }))
 await repo.saveResources({
  generationTasks:[{id:'old-prep',key:'old-prep',scope,input,status:'queued',createdAt:time,updatedAt:time,attemptCount:8,attempts:previousAttempts}],
 })
 const writes=vi.spyOn(repo,'saveResources')
 const queue=new GenerationTaskQueue({repository:repo,coordinator,maxRetries:0,retryDelayMs:()=>1000,execute:async(job,control)=>{
  const count=(entered.get(job.key)??0)+1
  entered.set(job.key,count)
  if(job.key!=='overload-at-prep' && count===1) await prepare.result
  await control.onRequestStarted()
  if(job.key==='overload-at-prep') throw limited()
  probeSends.push(job.key)
  return probe.result
 }})
 try{
  await queue.start()
  await vi.advanceTimersByTimeAsync(1)
  await queue.submit(scope,'other-prep',input)
  await vi.waitFor(()=>expect([...entered.keys()]).toEqual(['old-prep','other-prep']))
  await queue.submit(scope,'overload-at-prep',input)
  await vi.waitFor(async()=>expect(await queue.providerWaits(scope)).toMatchObject({google:{reason:'cooldown'}}))
  const until=Date.parse((await queue.providerWaits(scope)).google!.until)
  await vi.advanceTimersByTimeAsync(until-Date.now()+1)
  prepare.resolve()
  await vi.waitFor(()=>{
   expect(probeSends).toEqual(['old-prep'])
   expect(entered.get('old-prep')).toBe(2)
  })
  const rolledBack=writes.mock.calls.flatMap(([resources])=>resources.generationTasks??[]).find(job=>job.key==='old-prep' && job.status==='queued')
  expect(rolledBack?.attempts).toEqual(previousAttempts)
  const jobs=await queue.list(scope)
  expect(jobs.find(job=>job.key==='old-prep')).toMatchObject({status:'running',attemptCount:9})
  expect(jobs.find(job=>job.key==='old-prep')?.attempts?.map(attempt=>attempt.sequence)).toEqual([2,3,4,5,6,7,8,9])
  expect(jobs.find(job=>job.key==='other-prep')).toMatchObject({status:'queued',attemptCount:0})
  expect(entered.get('other-prep')).toBe(1)
  probe.resolve(successfulImage)
  await vi.waitFor(async()=>expect((await repo.readResources()).generationProviderStates!.google!.consecutiveRateLimits).toBe(0))
  expect(probeSends).toEqual(['old-prep'])
 }finally{
  await queue.stop()
  vi.useRealTimers()
 }
})
