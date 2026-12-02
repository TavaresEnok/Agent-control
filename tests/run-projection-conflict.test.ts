import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {digest,Refusal} from '../src/contracts.ts';
import {ConversationEndpoint} from '../src/conversation.ts';
import {CezarRuntime,planRunRetained} from '../src/cezar.ts';
import {RunStore} from '../upstream/cezar/packages/cezar/dist/runs/store.js';

// One intent whose dispatch, observation, projection or recovery is refused must not stop the other intents of the
// same tick; only a manager-wide failure does. A held intent is reported once: stderr, a blocker for the owner and an
// `intent.held` audit row. Ledger and runtime are in-memory shells; the event table keeps the replay guard of
// ledger.event (same seq, other status: EVENT_SEQUENCE_CONFLICT).
const context='71a979e7-0000-4000-8000-000000000001',authority={contextId:context,epoch:1};
const intent=(n:number,cancellation_state:string|null=null)=>({id:'intent-'+n,run_id:'run-'+n,context_id:context,plan_revision:n,state:'queued',cancellation_state,
 command:{payload:{workflow:'managed-synthetic-v1'}}});

function endpointWith(intents:ReturnType<typeof intent>[],dispatch:(i:{run_id:string})=>Promise<unknown>,options:{events?:Map<string,string>;recovery?:unknown[]}={}){
 const events=options.events??new Map<string,string>();
 const observed:string[]=[],logged:string[]=[],blocked:{entityId:string;reason:string}[]=[],audits:unknown[]=[],eventReads:unknown[][]=[];
 const ledger={
  pool:{query:async(sql:string,params:unknown[])=>{
   if(String(sql).includes('FROM ac_events')){
    eventReads.push(params);
    const last=new Map<string,{run_id:string;seq:number;status:string}>();
    for(const [key,status] of events){const [run,seq]=key.split('@');if(!(params[1] as string[]).includes(run!))continue;
     if(!last.has(run!)||last.get(run!)!.seq<Number(seq))last.set(run!,{run_id:run!,seq:Number(seq),status});}
    return {rows:[...last.values()]};
   }
   if(String(sql).includes("'intent.held'")){audits.push(params[1]);return {rows:[],rowCount:1};}
   return {rows:intents,rowCount:intents.length};
  }},
  tx:async(fn:(c:unknown)=>Promise<unknown>)=>fn({query:async()=>({rows:[],rowCount:1})}),
  fence:async()=>{},assertRuntimeRoute:async()=>{},refreshPending:async()=>{},heartbeat:async()=>{},
  event:async(_principal:string,value:{runId:string;seq:number;status:string})=>{
   const key=value.runId+'@'+value.seq,prior=events.get(key);
   if(prior!==undefined&&prior!==value.status)throw new Refusal('EVENT_SEQUENCE_CONFLICT',409);
   events.set(key,value.status);
  }};
 const runtime={reconcileCancellations:async()=>{},recoverManaged:async()=>options.recovery??[],dispatch,projectedSettled:new Set<string>(),
  observe:async()=>{throw new Refusal('MANAGED_AGGREGATE_INCOMPLETE');}};
 const endpoint=Object.create(ConversationEndpoint.prototype);
 Object.assign(endpoint,{ledger,runtime,options:{authority,principal:'owner',sessionId:'session'},conversation:{connectionState:()=>'connected',close:()=>{}},
  lastPendingAt:Date.now(),announced:new Map(),projectionHeld:new Set(),lifecycle:new AbortController(),
  validateLink:async()=>{},receivePending:async()=>{},flushNotifications:async()=>{},
  notifications:{observe:async(_p:string,_a:unknown,_s:string,value:{entityId:string;source:string;status:string;reason:string})=>{
   if(value.source==='runtime')observed.push(value.entityId);
   if(value.source==='manager'&&(value.status==='blocked'||value.status==='recovered'))blocked.push({entityId:value.entityId,reason:value.status==='recovered'?'recovered':value.reason});
  }}});
 const quiet=async<T>(body:()=>Promise<T>)=>{const original=console.error;console.error=(line:unknown)=>{logged.push(String(line));};try{return await body();}finally{console.error=original;}};
 return {endpoint,tick:()=>quiet(()=>endpoint.tick()),quiet,observed,logged,blocked,audits,events,runtime,eventReads};
}

test('a refusal about one intent holds that intent only and is reported once; the other runs still project',async()=>{
 const recovering={...intent(6),run_id:'run-6'};
 const s=endpointWith([intent(1),intent(2),intent(3),intent(4),intent(5)],async(i)=>{
  if(i.run_id==='run-2')throw new Refusal('RUN_RECORD_PRUNED');
  // Capacity refused: observe is consulted, and its own per-intent refusal is held too.
  if(i.run_id==='run-3')throw new Refusal('CAPACITY_QUEUED');
  if(i.run_id==='run-4')throw new Refusal('MANAGED_RECOVERY_SESSION_MISMATCH');
  return {id:i.run_id,status:i.run_id==='run-5'?'done':'running',lastSeq:4};
 },{recovery:[{intent:recovering,error:new Refusal('MANAGED_RECOVERY_UNIT_FAILED')}]});
 await assert.rejects(s.tick(),(e:unknown)=>e instanceof Refusal&&e.code==='CAPACITY_QUEUED');
 await assert.rejects(s.tick(),(e:unknown)=>e instanceof Refusal&&e.code==='CAPACITY_QUEUED');
 assert.deepEqual(s.observed,['run-1','run-5','run-1','run-5']);
 const held=[['intent-6','run-6','MANAGED_RECOVERY_UNIT_FAILED'],['intent-2','run-2','RUN_RECORD_PRUNED'],['intent-3','run-3','MANAGED_AGGREGATE_INCOMPLETE'],['intent-4','run-4','MANAGED_RECOVERY_SESSION_MISMATCH']];
 assert.deepEqual(s.logged.map(line=>JSON.parse(line)),held.map(([intentId,runId,code])=>({event:'INTENT_HELD',code,intentId,runId})));
 assert.deepEqual(s.audits,held.map(([intentId,,code])=>({intentId,code})));
 assert.deepEqual(s.blocked.map(row=>row.entityId),['run-6','run-2','run-3','run-4']);
 // The settled plan run is now projected, so retention may prune it; the running one is not.
 assert.deepEqual([...s.runtime.projectedSettled],['run-5']);
 // Only the runs of this tick are read from ac_events.
 assert.deepEqual(s.eventReads[0],[context,['run-1','run-2','run-3','run-4','run-5']]);
});

test('a manager-wide blocker is cleared and announced as recovered even while a plan stays held',async()=>{
 // A plan held for itself on every pass, and a disk blocker on the first tick only.
 const s=endpointWith([intent(1)],async()=>({id:'run-1',status:'running',lastSeq:1}),{recovery:[{intent:intent(2),error:new Refusal('MANAGED_RECOVERY_UNIT_FAILED')}]});
 let ticks=0;
 s.runtime.reconcileCancellations=async()=>{if(++ticks===1)throw new Refusal('STORAGE_LOW_SPACE');};
 await s.quiet(async()=>{s.endpoint.armTick();await new Promise(resolve=>setTimeout(resolve,900));s.endpoint.close();});
 assert.ok(ticks>=2);
 assert.equal(s.endpoint.lastError,undefined);
 // The plan's own blocker (its run), the manager blocker, then the manager's recovery, once.
 assert.deepEqual(s.blocked,[{entityId:'run-2',reason:'RUNTIME_UNAVAILABLE'},{entityId:context,reason:'STORAGE_LOW_SPACE'},{entityId:context,reason:'recovered'}]);
});

test('a status changed without a new event is projected after the last row, never as a conflict',async()=>{
 // Projected before a restart: queued at 0 and running at 6. The restart parks the run as waiting, still at seq 6;
 // a recreated plan run starts again at seq 0 over its old rows.
 const events=new Map([['run-1@0','queued'],['run-1@6','running'],['run-2@0','queued'],['run-2@38','done']]);
 const s=endpointWith([intent(1),intent(2)],async(i)=>({id:i.run_id,status:'waiting',lastSeq:i.run_id==='run-1'?6:undefined}),{events});
 await s.tick();await s.tick();
 assert.equal(events.get('run-1@7'),'waiting');assert.equal(events.get('run-2@39'),'waiting');
 assert.equal(events.size,6);assert.deepEqual(s.logged,[]);
 assert.deepEqual(s.observed,['run-1','run-2','run-1','run-2']);
});

test('a manager-wide failure still stops the tick',async()=>{
 for(const error of [new Refusal('STALE_MANAGER',409),new Refusal('CONTEXT_FORBIDDEN',403),new Error('connection terminated')]){
  const s=endpointWith([intent(1),intent(2)],async()=>{throw error;});
  await assert.rejects(s.tick(),(e:unknown)=>e===error);
  assert.deepEqual(s.observed,[]);
 }
});

test('managed recovery returns the plans it could not recover and recovers the plans after them',async()=>{
 const runtime=Object.create(CezarRuntime.prototype);
 const recovered:string[]=[];
 const intents=[intent(1),intent(2),intent(3)];
 let stop:unknown;
 Object.assign(runtime,{running:true,lock:{},recovering:new Set(),recoveryAt:new Map(),recoveryHeld:new Map(),admittedWorkflows:new Map(),projectId:'p',engineering:{},
  ledger:{pool:{query:async()=>({rows:intents})}},
  store:{getRun:(id:string)=>({id,status:'waiting',error:'Managed execution awaiting authoritative reconciliation',workflowDef:{}})},
  // The workflow digest check compares the run definition with the pin.
  reconcileWorkflowVersion:async()=>({state:'current',digest:digest({}),definition:{}}),
  recoverManagedGraph:async(i:{id:string})=>{
   if(stop&&i.id==='intent-2')throw stop;
   if(i.id==='intent-1')throw new Refusal('MANAGED_RECOVERY_SESSION_MISMATCH');
   recovered.push(i.id);
  }});
 const first=await runtime.recoverManaged(authority);
 assert.deepEqual(first.map((row:{intent:{id:string};error:Refusal})=>[row.intent.id,row.error.code]),[['intent-1','MANAGED_RECOVERY_SESSION_MISMATCH']]);
 // A pass skipped by the rate limit still returns the plans held by the last pass.
 assert.deepEqual((await runtime.recoverManaged(authority)).map((row:{intent:{id:string}})=>row.intent.id),['intent-1']);
 assert.deepEqual(recovered,['intent-2','intent-3']);
 stop=new Refusal('STALE_MANAGER',409);runtime.recoveryAt.clear();
 await assert.rejects(runtime.recoverManaged(authority),(e:unknown)=>e===stop);
});

test('a canceled or orphaned plan run is released to retention, a plan run not yet projected is kept',async()=>{
 const folder=await mkdtemp(join(tmpdir(),'ac-plan-retention-'));
 const previous=process.env.CEZ_RUNS_KEEP;process.env.CEZ_RUNS_KEEP='1';
 try{
  const store=RunStore.open(folder),projected=new Set<string>();
  store.retainSettled=run=>planRunRetained(run,projected);
  const plan=(status:'cancelled'|'failed',createdAt:string)=>{const run=store.createRun({title:'plan',workflow:'w',task:'Intent '+randomUUID(),steps:[]});store.updateRun(run.id,{status,createdAt});return run;};
  const filler=()=>{const run=store.createRun({title:'filler',workflow:'w',task:'other',steps:[]});store.updateRun(run.id,{status:'done'});return run;};
  const canceled=plan('cancelled','2000-01-01T00:00:00.000Z'),orphan=plan('failed','2000-01-01T00:00:01.000Z');
  filler();filler();filler();
  assert.ok(store.getRun(canceled.id)&&store.getRun(orphan.id),'not projected: kept past the quota');
  // The tick marks the run of a confirmed cancellation.
  const s=endpointWith([{...intent(1,'confirmed'),run_id:canceled.id}],async()=>{throw Error('NO_DISPATCH_EXPECTED');});
  s.runtime.projectedSettled=projected;
  await s.tick();
  assert.ok(projected.has(canceled.id));
  // The runtime marks a settled plan run whose intent is gone from the ledger.
  const runtime=Object.create(CezarRuntime.prototype);
  Object.assign(runtime,{store,projectedSettled:projected,orphansAt:0,ledger:{pool:{query:async()=>({rows:[]})}}});
  await runtime.releaseOrphanSettled();
  assert.ok(projected.has(orphan.id));
  filler();
  assert.equal(store.getRun(canceled.id),undefined);assert.equal(store.getRun(orphan.id),undefined);
  // A settled dispatch child stays while its parent plan is live, and follows the quota once the parent settled.
  store.retainSettled=run=>planRunRetained(run,projected,id=>store.getRun(id)?.status);
  // Both are the oldest runs, so the quota prunes them first once nothing keeps them.
  const parent=store.createRun({title:'plan',workflow:'w',task:'Intent '+randomUUID(),steps:[]});store.updateRun(parent.id,{status:'waiting',createdAt:'2000-01-01T00:00:00.000Z'});
  const child=store.createRun({title:'unit',workflow:'w',task:'unit',steps:[]});
  store.updateRun(child.id,{status:'done',createdAt:'2000-01-01T00:00:01.000Z',dispatch:{parentRunId:parent.id,rootRunId:parent.id}});
  filler();filler();
  assert.ok(store.getRun(child.id),'child of a live parent is kept');
  store.updateRun(parent.id,{status:'done'});projected.add(parent.id);
  filler();filler();
  assert.equal(store.getRun(child.id),undefined);assert.equal(store.getRun(parent.id),undefined);
 }finally{if(previous===undefined)delete process.env.CEZ_RUNS_KEEP;else process.env.CEZ_RUNS_KEEP=previous;await rm(folder,{recursive:true,force:true});}
});

test('settled terminal intents are skipped without dispatch, claude limit notices are memoized, and serializePlans dispatches one plan at a time',async()=>{
 const dispatched:string[]=[];
 const doneIntent={...intent(1),state:'done'};
 const planA={...intent(2),state:'accepted'};
 const planB={...intent(3),state:'accepted'};
 const runs=new Map<string,{id:string;status:string;lastSeq:number}>();
 const events=new Map<string,string>([['run-1@2','done']]);
 const s=endpointWith([doneIntent,planA,planB],async i=>{
  dispatched.push(i.run_id);
  const created={id:i.run_id,status:'running',lastSeq:1};
  runs.set(i.run_id,created);
  return created;
 },{events});
 Object.assign(s.runtime,{
  serializePlans:true,
  store:{getRun:(id:string)=>runs.get(id),listRuns:()=>[...runs.values()]},
  hasActiveExecutionPlan:(exclude?:string)=>[...runs.values()].some(r=>r.id!==exclude&&(r.status==='running'||r.status==='queued')),
 });
 await s.tick();
 assert.deepEqual(dispatched,['run-2'],'done intent is skipped and planB waits while planA is running');
 assert.equal(s.runtime.projectedSettled.has('run-1'),true);
 // Once planA settles, planB dispatches on the next tick.
 runs.set('run-2',{id:'run-2',status:'done',lastSeq:2});
 planA.state='done';
 events.set('run-2@2','done');
 await s.tick();
 assert.deepEqual(dispatched,['run-2','run-3']);
});

test('automated product work orders bypass managerChat.decide and serializePlans defers semantic proposals while work is active',async()=>{
 let decideCalls=0,acceptedCount=0;
 const proposal1={...intent(10),state:'accepted',command:{action:'plan.propose',payload:{workflow:'semantic-proposal-v1',localId:'verify-fix-1'}}};
 const proposal2={...intent(11),state:'accepted',command:{action:'plan.propose',payload:{workflow:'semantic-proposal-v1',localId:'verify-fix-2'}}};
 const activePlan={...intent(12),state:'accepted'};
 const runs=new Map<string,{id:string;status:string;lastSeq:number}>([['run-12',{id:'run-12',status:'running',lastSeq:1}]]);
 const processedProposals:string[]=[];
 const s=endpointWith([proposal1,proposal2,activePlan],async i=>runs.get(i.run_id)??{id:i.run_id,status:'running',lastSeq:1});
 Object.assign(s.runtime,{
  serializePlans:true,
  executionMode:'execution',
  repo:process.cwd(),
  store:{getRun:(id:string)=>runs.get(id),listRuns:()=>[...runs.values()]},
  hasActiveExecutionPlan:(exclude?:string)=>[...runs.values()].some(r=>r.id!==exclude&&(r.status==='running'||r.status==='queued')),
 });
 Object.assign(s.endpoint,{
  processSemanticProposal:async(row:{id:string})=>{processedProposals.push(row.id);},
  claudeLimitAnnouncement:async()=>null,
  options:{...s.endpoint.options,personalConversation:false,semanticPlanning:false,managerChat:{decide:async()=>{decideCalls++;return {kind:'answer',answer:'nope'};}}},
  wakeTick:()=>{},
 });
 Object.assign(s.endpoint.ledger,{authorize:async()=>{}});
 // 1. While an execution plan is running, serializePlans defers semantic proposals so they plan against the post-integration HEAD.
 await s.tick();
 assert.deepEqual(processedProposals,[]);
 // Once the execution plan finishes, only one semantic proposal runs per tick.
 runs.set('run-12',{id:'run-12',status:'done',lastSeq:2});
 activePlan.state='done';
 s.events.set('run-12@2','done');
 await s.tick();
 assert.deepEqual(processedProposals,['intent-10']);
 // A held execution intent (e.g. RUN_RECORD_PRUNED) must NOT starve subsequent semantic proposals under serializePlans.
 const heldPlan={...intent(13),state:'accepted'};
 const proposal3={...intent(14),state:'accepted',command:{action:'plan.propose',payload:{workflow:'semantic-proposal-v1',localId:'verify-fix-3'}}};
 const s2=endpointWith([heldPlan,proposal3],async i=>{if(i.run_id==='run-13')throw new Refusal('RUN_RECORD_PRUNED');return {id:i.run_id,status:'running',lastSeq:1};});
 const processed2:string[]=[];
 Object.assign(s2.runtime,{serializePlans:true,hasActiveExecutionPlan:()=>false,store:{getRun:()=>undefined,listRuns:()=>[]}});
 Object.assign(s2.endpoint,{processSemanticProposal:async(row:{id:string})=>{processed2.push(row.id);}});
 await s2.tick();
 await s2.tick();
 assert.deepEqual(processed2,['intent-14'],'held execution intent must not permanently starve semantic proposals');
 // 2. Automated work order (verify-fix-*) skips managerChat.decide() completely.
 s.endpoint.options.personalConversation=true;
 const tempRepo=await mkdtemp(join(tmpdir(),'ac-auto-order-'));
 try{
  Object.assign(s.runtime,{repo:tempRepo});
  const origQuery=s.endpoint.ledger.pool.query;
  s.endpoint.ledger.pool.query=async(sql:string,params:unknown[])=>{
   if(String(sql).includes('FROM ac_contexts'))return {rows:[{snapshot:null,digest:null}]};
   if(String(sql).includes('SELECT command FROM ac_intents'))return {rows:[]};
   return origQuery(sql,params);
  };
  s.endpoint.ledger.accept=async()=>{acceptedCount++;return {id:'accepted-1'};};
  const res=await s.endpoint.accept({localId:'verify-fix-abc',text:'Corrija o achado ACH-001 em src/app.ts'});
  assert.equal(res.handled,true);
  assert.equal(decideCalls,0,'automated verify-fix work order must not call managerChat.decide');
  assert.equal(acceptedCount,1);
 }finally{await rm(tempRepo,{recursive:true,force:true});}
});

test('serializePlans prioritizes owner requests over automated verify-fix orders, notifies queued waits, and resets admission notices across pause/unpause',async()=>{
 const admissionEvents:{entityId:string;status:string;reason?:string}[]=[];
 const autoFix={...intent(20),state:'accepted',command:{action:'plan.propose',payload:{workflow:'semantic-proposal-v1',localId:'verify-fix-older'}}};
 const ownerReq={...intent(21),state:'accepted',command:{action:'plan.propose',payload:{workflow:'semantic-proposal-v1',localId:'owner-manual-request'}}};
 const processed:string[]=[];
 const s=endpointWith([autoFix,ownerReq],async i=>({id:i.run_id,status:'running',lastSeq:1}));
 Object.assign(s.runtime,{serializePlans:true,hasActiveExecutionPlan:()=>false,store:{getRun:()=>undefined,listRuns:()=>[]}});
 Object.assign(s.endpoint,{
  processSemanticProposal:async(row:{id:string})=>{processed.push(row.id);},
  notifications:{observe:async(_p:string,_a:unknown,_s:string,value:{entityId:string;source:string;status:string;reason?:string})=>{
   if(value.source==='admission')admissionEvents.push({entityId:value.entityId,status:value.status,reason:value.reason});
  }},
 });
 // Even though verify-fix-older is earlier in created_at, owner-manual-request runs first and autoFix emits a waiting notice instead of stalling silently.
 await s.tick();
 assert.deepEqual(processed,['intent-21'],'manual owner request must run ahead of queued verify-fix-* orders');
 assert.deepEqual(admissionEvents,[{entityId:'intent-20',status:'waiting',reason:'CAPACITY_QUEUED'}]);

 // Pause -> unpause -> pause cycle on an execution plan must always re-emit recovered on unpause and waiting on a later pause.
 let paused=false;
 const execPlan={...intent(22),state:'accepted'};
 const runs=new Map<string,{id:string;status:string;lastSeq:number}>();
 const pauseEvents:{status:string;reason?:string}[]=[];
 const s2=endpointWith([execPlan],async i=>{const r={id:i.run_id,status:'running',lastSeq:1};runs.set(i.run_id,r);return r;});
 const origQuery=s2.endpoint.ledger.pool.query;
 s2.endpoint.ledger.pool.query=async(sql:string,params:unknown[])=>{
  if(String(sql).includes('SELECT paused FROM ac_contexts'))return {rows:[{paused}]};
  return origQuery(sql,params);
 };
 Object.assign(s2.runtime,{serializePlans:true,store:{getRun:(id:string)=>runs.get(id),listRuns:()=>[...runs.values()]},hasActiveExecutionPlan:()=>false});
 Object.assign(s2.endpoint,{
  notifications:{observe:async(_p:string,_a:unknown,_s:string,value:{entityId:string;source:string;status:string;reason?:string})=>{
   if(value.source==='admission'&&value.entityId==='run-22')pauseEvents.push({status:value.status,reason:value.reason});
  }},
 });
 await s2.tick(); // dispatch succeeds -> recovered
 runs.clear(); // simulate restart/unstarted while paused
 paused=true;
 await s2.tick(); // paused -> waiting (HUMAN_PAUSED), clears admission-ok
 paused=false;
 await s2.tick(); // unpaused -> dispatch succeeds -> MUST emit recovered again!
 runs.clear();
 paused=true;
 await s2.tick(); // second pause -> MUST emit waiting again!
 assert.deepEqual(pauseEvents,[
  {status:'recovered',reason:undefined},
  {status:'waiting',reason:'HUMAN_PAUSED'},
  {status:'recovered',reason:undefined},
  {status:'waiting',reason:'HUMAN_PAUSED'},
 ]);
});

test('personal sweep hydrates published manager local_ids once per process, throttles queued-child storms, and preserves replan crash recovery',async()=>{
 const published:string[]=[],replans:string[]=[];
 let hydrateQueries=0,paused=true,replanExists=false;
 const claudeUntil=new Date(Date.now()+60*60_000).toISOString();
 const s=endpointWith([],async()=>({id:'run-x',status:'done',lastSeq:1}));
 const origQuery=s.endpoint.ledger.pool.query;
 s.endpoint.ledger.pool.query=async(sql:string,params:unknown[])=>{
  const text=String(sql);
  if(text.includes('SELECT paused FROM ac_contexts'))return {rows:[{paused}]};
  if(text.includes('SELECT local_id FROM ac_personal_messages')){
   hydrateQueries++;
   return {rows:[{local_id:'progress-child-old-integrado'},{local_id:'plan-failed-plan-crash'},{local_id:'claude-limit-'+claudeUntil}]};
  }
  if(text.includes('parent_intent_id IS NOT NULL'))return {rows:[
   {id:'child-old',state:'done',parent_intent_id:'p1',parent_unit_id:'u1'},
   {id:'child-q1',state:'accepted',parent_intent_id:'p2',parent_unit_id:'u2'},
   {id:'child-q2',state:'accepted',parent_intent_id:'p2',parent_unit_id:'u3'},
   {id:'child-q3',state:'accepted',parent_intent_id:'p2',parent_unit_id:'u4'},
  ]};
  if(text.includes("i.state='failed'"))return {rows:[{id:'plan-crash'}]};
  if(text.includes('FROM ac_accounts'))return {rows:[{until:claudeUntil}]};
  if(text.includes('FROM ac_personal_messages')&&text.includes('age_ms'))return {rows:[]};
  return origQuery(sql,params);
 };
 Object.assign(s.endpoint.ledger,{authorize:async()=>{}});
 Object.assign(s.runtime,{projectId:'p',store:{listRuns:()=>[],getRun:()=>undefined}});
 Object.assign(s.endpoint,{
  options:{...s.endpoint.options,personalConversation:true},
  replanned:new Set<string>(),
  titled:new Set<string>(),
  conversation:{...s.endpoint.conversation,publishManagerText:async(localId:string)=>{published.push(localId);}},
  replanAlreadyRequested:async()=>replanExists,
  replan:async(id:string)=>{replans.push(id);replanExists=true;},
  recoverProposalStarts:async()=>{},
 });
 // Tick 1 (paused): claude-limit and child-old skipped; queued children skipped while paused; plan-crash recovers replan without re-publishing plan-failed.
 await s.tick();
 assert.equal(hydrateQueries,1);
 assert.deepEqual(published,[],'already-published notices and paused queued children must not publish');
 assert.deepEqual(replans,['plan-crash'],'crash between plan-failed notice and replan must still trigger replan');
 assert.equal(s.logged.filter(l=>l.includes('PERSONAL_NOTICE_SUPPRESSED')).length,0);
 // Tick 2 (unpaused): hydration is NOT queried again; 3 queued children emit at most 1 notice with 0 PERSONAL_NOTICE_SUPPRESSED.
 paused=false;
 s.endpoint.lastPersonalSweepAt=0;
 await s.tick();
 assert.equal(hydrateQueries,1,'hydration query must run only once per process');
 assert.deepEqual(published,['progress-child-q1-na fila'],'multiple queued children must emit at most one queue notice in memory');
 assert.equal(s.logged.filter(l=>l.includes('PERSONAL_NOTICE_SUPPRESSED')).length,0,'no PERSONAL_NOTICE_SUPPRESSED storm');
});

test('a failed managed plan that exhausted its in-branch correction cap parks and notifies owner without replanning',async()=>{
 const published:{localId:string;text:string}[]=[],replans:string[]=[],audits:{kind:string;detail:unknown}[]=[];
 const s=endpointWith([],async()=>({id:'run-cap',status:'failed',lastSeq:1}));
 const origQuery=s.endpoint.ledger.pool.query;
 const parentId='11111111-1111-4111-8111-111111111111';
 const corrIntentId='22222222-2222-4222-8222-222222222222';
 s.endpoint.ledger.pool.query=async(sql:string,params:unknown[])=>{
  const text=String(sql);
  if(text.includes('SELECT paused FROM ac_contexts'))return {rows:[{paused:false}]};
  if(text.includes('SELECT local_id FROM ac_personal_messages'))return {rows:[]};
  if(text.includes('parent_intent_id IS NOT NULL'))return {rows:[]};
  if(text.includes("i.state='failed'"))return {rows:[{id:parentId}]};
  if(text.includes('FROM ac_managed_executions'))return {rows:[{recipe:{units:[
   {kind:'task',taskId:'fix-auth',correctionRevision:0,intentId:'00000000-0000-4000-8000-000000000000'},
   {kind:'task',taskId:'fix-auth',correctionRevision:1,intentId:corrIntentId},
  ]}}]};
  if(text.includes('FROM ac_managed_correction_decisions'))return {rows:[{task_id:'fix-auth',revision:1,next_intent_id:corrIntentId}]};
  if(text.includes('FROM ac_verification_evidence'))return {rowCount:1,rows:[{1:1}]};
  if(text.includes("INSERT INTO ac_audit")&&text.includes('correction.cap_parked')){
   audits.push({kind:'correction.cap_parked',detail:JSON.parse(String(params[1]))});
   return {rowCount:1,rows:[]};
  }
  if(text.includes('FROM ac_accounts'))return {rows:[]};
  if(text.includes('FROM ac_personal_messages')&&text.includes('age_ms'))return {rows:[]};
  return origQuery(sql,params);
 };
 Object.assign(s.endpoint.ledger,{authorize:async()=>{}});
 Object.assign(s.runtime,{projectId:'p',store:{listRuns:()=>[],getRun:()=>undefined}});
 Object.assign(s.endpoint,{
  options:{...s.endpoint.options,personalConversation:true},
  replanned:new Set<string>(),
  titled:new Set<string>(),
  conversation:{...s.endpoint.conversation,publishManagerText:async(localId:string,text:string)=>{published.push({localId,text});}},
  replanAlreadyRequested:async()=>false,
  replan:async(id:string)=>{replans.push(id);},
  recoverProposalStarts:async()=>{},
 });
 await s.tick();
 assert.deepEqual(replans,[],'must not replan from scratch after exhausting in-branch correction cap');
 assert.equal(audits.length,1);
 assert.deepEqual(audits[0]!.detail,{intentId:parentId,taskId:'fix-auth',attempts:1});
 assert.equal(published.length,1);
 assert.equal(published[0]!.localId,'correction-cap-'+parentId);
 assert.match(published[0]!.text,/^Atenção — .*fix-auth.*teto de 1 tentativa\(s\).*estacionada.*não foi descartado/);

 // Transient DB error in exhaustedCorrectionSummary must defer without setting announced or failing open into replan().
 const published2:{localId:string;text:string}[]=[],replans2:string[]=[],audits2:number[]=[];
 let dbFails=true;
 const s2=endpointWith([],async()=>({id:'run-cap-2',status:'failed',lastSeq:1}));
 const origQuery2=s2.endpoint.ledger.pool.query;
 s2.endpoint.ledger.pool.query=async(sql:string,params:unknown[])=>{
  const text=String(sql);
  if(text.includes('SELECT paused FROM ac_contexts'))return {rows:[{paused:false}]};
  if(text.includes('SELECT local_id FROM ac_personal_messages'))return {rows:[]};
  if(text.includes('parent_intent_id IS NOT NULL'))return {rows:[]};
  if(text.includes("i.state='failed'"))return {rows:[{id:parentId}]};
  if(text.includes('FROM ac_managed_executions')){
   if(dbFails)throw new Error('ECONNRESET');
   return {rows:[{recipe:{units:[
    {kind:'task',taskId:'fix-auth',correctionRevision:0,intentId:'00000000-0000-4000-8000-000000000000'},
    {kind:'task',taskId:'fix-auth',correctionRevision:1,intentId:corrIntentId},
   ]}}]};
  }
  if(text.includes('FROM ac_managed_correction_decisions'))return {rows:[{task_id:'fix-auth',revision:1,next_intent_id:corrIntentId}]};
  if(text.includes('FROM ac_verification_evidence'))return {rowCount:1,rows:[{1:1}]};
  if(text.includes('INSERT INTO ac_audit')&&text.includes('correction.cap_parked')){audits2.push(1);return {rowCount:1,rows:[]};}
  if(text.includes('FROM ac_accounts'))return {rows:[]};
  if(text.includes('FROM ac_personal_messages')&&text.includes('age_ms'))return {rows:[]};
  return origQuery2(sql,params);
 };
 Object.assign(s2.endpoint.ledger,{authorize:async()=>{}});
 Object.assign(s2.runtime,{projectId:'p',store:{listRuns:()=>[],getRun:()=>undefined}});
 Object.assign(s2.endpoint,{
  options:{...s2.endpoint.options,personalConversation:true},
  replanned:new Set<string>(),
  titled:new Set<string>(),
  conversation:{...s2.endpoint.conversation,publishManagerText:async(localId:string,text:string)=>{published2.push({localId,text});}},
  replanAlreadyRequested:async()=>false,
  replan:async(id:string)=>{replans2.push(id);},
  recoverProposalStarts:async()=>{},
 });
 await s2.tick();
 assert.deepEqual(replans2,[],'transient DB failure must NOT fail open into replan()');
 assert.equal(published2.length,0,'transient DB failure must defer notice until next tick');
 // Once DB recovers, the next personal sweep tick parks and notifies cleanly.
 dbFails=false;
 (s2.endpoint as {lastPersonalSweepAt?:number}).lastPersonalSweepAt=0;
 await s2.tick();
 assert.deepEqual(replans2,[]);
 assert.equal(published2.length,1);
 assert.equal(audits2.length,1);
});

test('holdIntent deduplicates intent.held audit, stderr, and blocker notice across restarts per (intentId, code)',async()=>{
 const persisted=new Set<string>();
 const recordedAudits:unknown[]=[];
 const makeInstance=(errorCode:string)=>{
  const s=endpointWith([intent(99)],async()=>{throw new Refusal(errorCode);});
  const origQuery=s.endpoint.ledger.pool.query;
  s.endpoint.ledger.pool.query=async(sql:string,params:unknown[])=>{
   const text=String(sql);
   if(text.includes("'intent.held'")){
    assert.match(text,/WHERE NOT EXISTS.*detail->>'intentId'=\$3 AND detail->>'code'=\$4/s);
    const key=`${String(params[2])}|${String(params[3])}`;
    if(persisted.has(key))return {rows:[],rowCount:0};
    persisted.add(key);
    recordedAudits.push(params[1]);
    return {rows:[{id:1}],rowCount:1};
   }
   return origQuery(sql,params);
  };
  return s;
 };
 // First process holds intent-99 with MANAGED_RECOVERY_UNIT_FAILED -> emits once.
 const first=makeInstance('MANAGED_RECOVERY_UNIT_FAILED');
 await first.tick();
 assert.equal(recordedAudits.length,1);
 assert.equal(first.blocked.length,1);
 assert.equal(first.logged.filter(line=>line.includes('INTENT_HELD')).length,1);
 // Simulated gateway restart (fresh ConversationEndpoint with empty projectionHeld) holding the same intent+code -> silent.
 const afterRestart=makeInstance('MANAGED_RECOVERY_UNIT_FAILED');
 await afterRestart.tick();
 assert.equal(recordedAudits.length,1,'must not insert duplicate intent.held audit across restart');
 assert.equal(afterRestart.blocked.length,0,'must not emit duplicate blocker notice across restart');
 assert.equal(afterRestart.logged.filter(line=>line.includes('INTENT_HELD')).length,0,'must not emit duplicate stderr line across restart');
 // A different error code on the same intent still emits once.
 const differentCode=makeInstance('PARTIAL_LAUNCH');
 await differentCode.tick();
 assert.equal(recordedAudits.length,2);
 assert.equal(differentCode.blocked.length,1);
 assert.equal(differentCode.logged.filter(line=>line.includes('INTENT_HELD')).length,1);
});
