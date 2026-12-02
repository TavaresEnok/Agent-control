import {test} from 'node:test';
import assert from 'node:assert/strict';
import {digest} from '../src/contracts.ts';
import {ConversationEndpoint} from '../src/conversation.ts';
import {CezarRuntime,MANAGED_PARKED} from '../src/cezar.ts';

// Under serializePlans, plans parked by gateway restarts ("awaiting authoritative reconciliation") that recovery did
// not re-queue cannot progress: they must not keep the serial queue busy forever (the NexoISP impasse of 02/12, 142
// parked plans and no new work). A parked plan whose unit recovery re-queued is still active, and recovery itself
// re-queues one plan at a time. Ledger, store and runtime are in-memory shells.
const context='71a979e7-0000-4000-8000-000000000002',authority={contextId:context,epoch:1};
type Run={id:string;status:string;error?:string;askParked?:boolean;lastSeq?:number;dispatch?:{parentRunId:string;rootRunId:string};workflowDef?:unknown;graphState?:{cursor?:string}};

function runtimeOver(runs:Map<string,Run>){
 const runtime=Object.create(CezarRuntime.prototype);
 Object.assign(runtime,{store:{getRun:(id:string)=>runs.get(id),listRuns:()=>[...runs.values()]}});
 return runtime as CezarRuntime;
}

test('a parked root counts as an active plan only while one of its units was re-queued',()=>{
 const runs=new Map<string,Run>([
  ['root-a',{id:'root-a',status:'waiting',error:MANAGED_PARKED}],
  ['root-b',{id:'root-b',status:'waiting',error:MANAGED_PARKED}],
  ['child-a',{id:'child-a',status:'waiting',error:MANAGED_PARKED,dispatch:{parentRunId:'root-a',rootRunId:'root-a'}}],
 ]);
 const runtime=runtimeOver(runs);
 assert.equal(runtime.hasActiveExecutionPlan(),false,'parked plans alone are not active');
 runs.get('child-a')!.status='queued';
 assert.equal(runtime.hasActiveExecutionPlan(),true,'a re-queued unit makes its plan active');
 assert.equal(runtime.hasActiveExecutionPlan('root-b'),true,'another plan still waits for it');
 assert.equal(runtime.hasActiveExecutionPlan('root-a'),false,'the plan itself is not blocked by its own unit');
});

function endpointWith(intents:Record<string,unknown>[],runs:Map<string,Run>){
 const processed:string[]=[];
 const ledger={
  pool:{query:async(sql:string)=>{
   if(String(sql).includes('FROM ac_events'))return {rows:[]};
   if(String(sql).includes('SELECT paused'))return {rows:[{paused:false}]};
   return {rows:intents,rowCount:intents.length};
  }},
  tx:async(fn:(c:unknown)=>Promise<unknown>)=>fn({query:async()=>({rows:[],rowCount:1})}),
  fence:async()=>{},assertRuntimeRoute:async()=>{},refreshPending:async()=>{},heartbeat:async()=>{},event:async()=>{}};
 const runtime={reconcileCancellations:async()=>{},recoverManaged:async()=>[],projectedSettled:new Set<string>(),serializePlans:true,
  store:{getRun:(id:string)=>runs.get(id),listRuns:()=>[...runs.values()]},
  hasActiveExecutionPlan:(exclude?:string)=>CezarRuntime.prototype.hasActiveExecutionPlan.call({store:{listRuns:()=>[...runs.values()]}},exclude),
  dispatch:async(i:{run_id:string})=>runs.get(i.run_id),observe:async(i:{run_id:string})=>runs.get(i.run_id)};
 const endpoint=Object.create(ConversationEndpoint.prototype);
 Object.assign(endpoint,{ledger,runtime,options:{authority,principal:'owner',sessionId:'session'},conversation:{connectionState:()=>'connected',close:()=>{}},
  lastPendingAt:Date.now(),announced:new Map(),projectionHeld:new Set(),lifecycle:new AbortController(),
  validateLink:async()=>{},receivePending:async()=>{},flushNotifications:async()=>{},
  notifications:{observe:async()=>{}},
  processSemanticProposal:async(row:{id:string})=>{processed.push(row.id);}});
 return {tick:()=>endpoint.tick(),processed};
}

const plan=(n:number)=>({id:'plan-'+n,run_id:'run-'+n,context_id:context,plan_revision:n,state:'waiting',cancellation_state:null,
 command:{payload:{workflow:'managed-synthetic-v1'}}});
const proposal={id:'proposal-9',run_id:'proposal-run-9',context_id:context,plan_revision:9,state:'accepted',cancellation_state:null,
 command:{action:'plan.propose',payload:{workflow:'semantic-proposal-v1',localId:'verify-fix-9'}}};

test('plans parked for reconciliation that recovery left parked do not keep the serial queue busy',async()=>{
 const runs=new Map<string,Run>([1,2,3].map(n=>['run-'+n,{id:'run-'+n,status:'waiting',error:MANAGED_PARKED,lastSeq:1}]));
 const s=endpointWith([plan(1),plan(2),plan(3),proposal],runs);
 await s.tick();
 assert.deepEqual(s.processed,['proposal-9'],'the next proposal is planned instead of a permanent impasse');
});

test('a parked plan whose unit was re-queued, or a plan waiting for its owner, still keeps the queue busy',async()=>{
 const runs=new Map<string,Run>([[ 'run-1',{id:'run-1',status:'waiting',error:MANAGED_PARKED,lastSeq:1}],
  ['unit-1',{id:'unit-1',status:'queued',dispatch:{parentRunId:'run-1',rootRunId:'run-1'}}]]);
 const s=endpointWith([plan(1),proposal],runs);
 await s.tick();
 assert.deepEqual(s.processed,[]);
 const asking=new Map<string,Run>([['run-1',{id:'run-1',status:'waiting',error:MANAGED_PARKED,askParked:true,lastSeq:1}]]);
 const t=endpointWith([plan(1),proposal],asking);
 await t.tick();
 assert.deepEqual(t.processed,[]);
});

test('one recovery pass re-queues a single parked plan; the others wait for it under serializePlans',async()=>{
 const workflowDef={name:'managed-plan',steps:[]};
 const runs=new Map<string,Run>([1,2,3].map(n=>['run-'+n,{id:'run-'+n,status:'waiting',error:MANAGED_PARKED,workflowDef}]));
 const visited:string[]=[];
 const runtime=Object.create(CezarRuntime.prototype);
 Object.assign(runtime,{running:true,lock:{},serializePlans:true,recovering:new Set(),recoveryAt:new Map(),recoveryHeld:new Map(),
  admittedWorkflows:new Map(),authorities:new Map(),isolated:{},engineering:{},
  store:{getRun:(id:string)=>runs.get(id),listRuns:()=>[...runs.values()]},
  ledger:{pool:{query:async()=>({rows:[1,2,3].map(plan)})}},
  reconcileWorkflowVersion:async()=>({state:'pinned',digest:digest(workflowDef),definition:workflowDef}),
  // A plan that never began its walk: recovery queues it again.
  recoverManagedGraph:async(intent:{run_id:string})=>{visited.push(intent.run_id);runs.get(intent.run_id)!.status='queued';},
 });
 assert.deepEqual(await runtime.recoverManaged(authority),[]);
 assert.deepEqual(visited,['run-1']);
 runs.get('run-1')!.status='done';runtime.recoveryAt.clear();
 await runtime.recoverManaged(authority);
 assert.deepEqual(visited,['run-1','run-2']);
});
