import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ConversationEndpoint} from '../src/conversation.ts';
import {CezarRuntime,MANAGED_PARKED} from '../src/cezar.ts';
import {PersonalExecutionSupervisor} from '../src/personal-execution-supervisor.ts';

// Under serializePlans, a plan whose only live work is a host job waiting for its account's quota (the NexoISP stop of
// 02/12: ajust at its 5-hour limit, one programmer job in quota-wait, 109 plans queued and the Max idle) must not hold the
// serial queue: the next plan is dispatched and reaches the combo's reserve. Ledger, store and runtime are in-memory shells.
const context='71a979e7-0000-4000-8000-000000000003',authority={contextId:context,epoch:1};
type Run={id:string;status:string;error?:string;lastSeq?:number;dispatch?:{parentRunId:string;rootRunId:string}};

function runtimeOver(runs:Map<string,Run>,waiting:string[]){
 const runtime=Object.create(CezarRuntime.prototype);
 Object.assign(runtime,{store:{getRun:(id:string)=>runs.get(id),listRuns:()=>[...runs.values()]},quotaWaitingRuns:new Set(waiting)});
 return runtime as CezarRuntime;
}
const unit=(id:string,root:string,status:string):[string,Run]=>[id,{id,status,dispatch:{parentRunId:root,rootRunId:root}}];

test('a plan live only through a unit waiting for quota is not an active plan; any other live work still is',()=>{
 const runs=new Map<string,Run>([['root-a',{id:'root-a',status:'waiting',error:MANAGED_PARKED}],unit('unit-a','root-a','running')]);
 assert.equal(runtimeOver(runs,[]).hasActiveExecutionPlan(),true,'without the quota mark the running unit keeps the queue');
 const runtime=runtimeOver(runs,['unit-a']);
 assert.equal(runtime.hasActiveExecutionPlan(),false,'the unit waiting for quota alone does not hold the queue');
 assert.equal(runtime.quotaWaitingPlan('root-a'),true);
 runs.get('root-a')!.status='running';
 assert.equal(runtime.hasActiveExecutionPlan(),false,'a running root only coordinates its waiting unit');
 runs.set(...unit('unit-b','root-a','queued'));
 assert.equal(runtime.hasActiveExecutionPlan(),true,'another live unit of the same plan keeps it active');
 assert.equal(runtime.quotaWaitingPlan('root-a'),false);
 runs.delete('unit-b');
 runs.set('root-c',{id:'root-c',status:'running'});
 assert.equal(runtime.hasActiveExecutionPlan(),true,'a second plan really running holds the queue');
 assert.equal(runtime.hasActiveExecutionPlan('root-c'),false,'the second plan itself is not blocked by the waiting one');
 // A job of the root intent itself waiting for quota.
 const own=runtimeOver(new Map([['root-d',{id:'root-d',status:'running'}]]),['root-d']);
 assert.equal(own.hasActiveExecutionPlan(),false);
});

test('refreshQuotaWaiting keeps only jobs the supervisor sees waiting, and a failed read counts every live run again',async()=>{
 const supervisor={supportsAccount:(a:string)=>a==='acc',executorDigest:'e',keyFingerprint:'k',waitingForQuota:async(id:string)=>id==='job-1'};
 let fail=false;const seen:unknown[][]=[];
 const runtime=Object.create(CezarRuntime.prototype);
 Object.assign(runtime,{serializePlans:true,projectId:'project',nativeExecutions:[supervisor],quotaWaitingRuns:new Set(),
  store:{listRuns:()=>[{id:'run-1',status:'running'}]},
  ledger:{pool:{query:async(sql:string,values:unknown[])=>{if(fail)throw new Error('down');seen.push(values);
   assert.match(sql,/exhausted_until>clock_timestamp\(\)/);assert.match(sql,/j\.state='running'/);
   return {rows:[{id:'job-1',account_id:'acc',executor_digest:'e',key_fingerprint:'k',run_id:'run-1'},
    {id:'job-2',account_id:'acc',executor_digest:'e',key_fingerprint:'k',run_id:'run-2'},
    {id:'job-3',account_id:'other',executor_digest:'e',key_fingerprint:'k',run_id:'run-3'}]};}}}});
 await runtime.refreshQuotaWaiting();
 assert.deepEqual(seen,[['project']]);
 assert.equal(runtime.hasActiveExecutionPlan(),false);
 fail=true;
 await assert.rejects(runtime.refreshQuotaWaiting(),/down/);
 assert.equal(runtime.hasActiveExecutionPlan(),true,'no stale exemption after a failed read');
 Object.assign(runtime,{serializePlans:false});fail=false;
 await runtime.refreshQuotaWaiting();
 assert.equal(runtime.hasActiveExecutionPlan(),true,'only serializePlans uses the exemption');
});

test('the host supervisor reports a job waiting only with its quota-wait mark and no stop request',async()=>{
 const root=await mkdtemp(join(tmpdir(),'ac-quota-wait-'));
 try{
  const supervisor=Object.create(PersonalExecutionSupervisor.prototype);
  Object.assign(supervisor,{config:{hostRoot:root}});
  const id=randomUUID();await mkdir(join(root,id));
  assert.equal(await supervisor.waitingForQuota(id),false);
  await writeFile(join(root,id,'quota-wait'),'wait\n');
  assert.equal(await supervisor.waitingForQuota(id),true);
  await writeFile(join(root,id,'stop-requested'),'stop\n');
  assert.equal(await supervisor.waitingForQuota(id),false);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('the next plan is dispatched once while the only live plan waits for quota; the waiting plan is not started again',async()=>{
 const runs=new Map<string,Run>([['run-1',{id:'run-1',status:'waiting',error:MANAGED_PARKED,lastSeq:1}],unit('unit-1','run-1','running')]);
 const created:string[]=[],refreshed:string[]=[];
 const quota=new Set(['unit-1']);
 const shell={store:{getRun:(id:string)=>runs.get(id),listRuns:()=>[...runs.values()]},get quotaWaitingRuns(){return quota;}};
 const runtime={reconcileCancellations:async()=>{},recoverManaged:async()=>[],projectedSettled:new Set<string>(),serializePlans:true,store:shell.store,
  refreshQuotaWaiting:async()=>{refreshed.push('tick');},
  hasActiveExecutionPlan:(exclude?:string)=>CezarRuntime.prototype.hasActiveExecutionPlan.call(shell,exclude),
  quotaWaitingPlan:(id:string)=>CezarRuntime.prototype.quotaWaitingPlan.call(shell,id),
  dispatch:async(i:{run_id:string})=>{if(!runs.has(i.run_id)){created.push(i.run_id);runs.set(i.run_id,{id:i.run_id,status:'running',lastSeq:1});}return runs.get(i.run_id);},
  observe:async(i:{run_id:string})=>runs.get(i.run_id)};
 const plan=(n:number)=>({id:'plan-'+n,run_id:'run-'+n,context_id:context,plan_revision:n,state:n===1?'waiting':'accepted',cancellation_state:null,
  command:{payload:{workflow:'managed-synthetic-v1'}}});
 const intents=[plan(1),plan(2),plan(3)];
 const ledger={
  pool:{query:async(sql:string)=>{
   if(String(sql).includes('FROM ac_events'))return {rows:[]};
   if(String(sql).includes('SELECT paused'))return {rows:[{paused:false}]};
   return {rows:intents,rowCount:intents.length};
  }},
  tx:async(fn:(c:unknown)=>Promise<unknown>)=>fn({query:async()=>({rows:[],rowCount:1})}),
  fence:async()=>{},assertRuntimeRoute:async()=>{},refreshPending:async()=>{},heartbeat:async()=>{},event:async()=>{}};
 const endpoint=Object.create(ConversationEndpoint.prototype);
 Object.assign(endpoint,{ledger,runtime,options:{authority,principal:'owner',sessionId:'session'},conversation:{connectionState:()=>'connected',close:()=>{}},
  lastPendingAt:Date.now(),announced:new Map(),projectionHeld:new Set(),lifecycle:new AbortController(),
  validateLink:async()=>{},receivePending:async()=>{},flushNotifications:async()=>{},notifications:{observe:async()=>{}},processSemanticProposal:async()=>{}});
 await endpoint.tick();
 assert.deepEqual(refreshed,['tick']);
 assert.deepEqual(created,['run-2'],'one new plan, never the waiting one again nor a third at once');
 await endpoint.tick();
 assert.deepEqual(created,['run-2'],'the reserve plan now holds the queue');
 // Without the quota mark the waiting plan holds the queue as before.
 quota.clear();runs.delete('run-2');created.length=0;
 await endpoint.tick();
 assert.deepEqual(created,[]);
});
