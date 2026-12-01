import {test} from 'node:test';
import assert from 'node:assert/strict';
import {digest,Refusal} from '../src/contracts.ts';
import {ConversationEndpoint} from '../src/conversation.ts';
import {CezarRuntime} from '../src/cezar.ts';

// One intent whose dispatch, observation or status projection is refused must not stop the other intents of the
// same tick; only a manager-wide failure does. Ledger and runtime are in-memory shells. The event table keeps the
// replay guard of ledger.event (same seq, other status: EVENT_SEQUENCE_CONFLICT).
const context='71a979e7-0000-4000-8000-000000000001',authority={contextId:context,epoch:1};
const intent=(n:number)=>({id:'intent-'+n,run_id:'run-'+n,context_id:context,plan_revision:n,state:'queued',cancellation_state:null,
 command:{payload:{workflow:'managed-synthetic-v1'}}});

function endpointWith(intents:ReturnType<typeof intent>[],dispatch:(i:{run_id:string})=>Promise<unknown>,events=new Map<string,string>()){
 const observed:string[]=[],logged:string[]=[];
 const ledger={
  pool:{query:async(sql:string)=>{
   if(String(sql).includes('FROM ac_events')){
    const last=new Map<string,{run_id:string;seq:number;status:string}>();
    for(const [key,status] of events){const [run,seq]=key.split('@');if(!last.has(run!)||last.get(run!)!.seq<Number(seq))last.set(run!,{run_id:run!,seq:Number(seq),status});}
    return {rows:[...last.values()]};
   }
   return {rows:intents,rowCount:intents.length};
  }},
  tx:async(fn:(c:unknown)=>Promise<unknown>)=>fn({query:async()=>({rows:[],rowCount:1})}),
  fence:async()=>{},assertRuntimeRoute:async()=>{},refreshPending:async()=>{},heartbeat:async()=>{},
  event:async(_principal:string,value:{runId:string;seq:number;status:string})=>{
   const key=value.runId+'@'+value.seq,prior=events.get(key);
   if(prior!==undefined&&prior!==value.status)throw new Refusal('EVENT_SEQUENCE_CONFLICT',409);
   events.set(key,value.status);
  }};
 const runtime={reconcileCancellations:async()=>{},recoverManaged:async()=>{},dispatch,projectedSettled:new Set<string>(),
  observe:async()=>{throw new Refusal('MANAGED_AGGREGATE_INCOMPLETE');}};
 const endpoint=Object.create(ConversationEndpoint.prototype);
 Object.assign(endpoint,{ledger,runtime,options:{authority,principal:'owner',sessionId:'session'},conversation:{connectionState:()=>'connected'},
  lastPendingAt:Date.now(),announced:new Map(),projectionHeld:new Set(),validateLink:async()=>{},receivePending:async()=>{},flushNotifications:async()=>{},
  notifications:{observe:async(_p:string,_a:unknown,_s:string,value:{entityId:string;source:string})=>{if(value.source==='runtime')observed.push(value.entityId);}}});
 const tick=async()=>{const original=console.error;console.error=(line:unknown)=>{logged.push(String(line));};try{await endpoint.tick();}finally{console.error=original;}};
 return {tick,observed,logged,events,runtime};
}

test('a refusal about one intent holds that intent only, once per process; the other runs still project',async()=>{
 const s=endpointWith([intent(1),intent(2),intent(3),intent(4),intent(5)],async(i)=>{
  if(i.run_id==='run-2')throw new Refusal('RUN_RECORD_PRUNED');
  // Capacity refused: observe is consulted, and its own per-intent refusal is held too.
  if(i.run_id==='run-3')throw new Refusal('CAPACITY_QUEUED');
  if(i.run_id==='run-4')throw new Refusal('MANAGED_RECOVERY_SESSION_MISMATCH');
  return {id:i.run_id,status:i.run_id==='run-5'?'done':'running',lastSeq:4};
 });
 await assert.rejects(s.tick(),(e:unknown)=>e instanceof Refusal&&e.code==='CAPACITY_QUEUED');
 await assert.rejects(s.tick(),(e:unknown)=>e instanceof Refusal&&e.code==='CAPACITY_QUEUED');
 assert.deepEqual(s.observed,['run-1','run-5','run-1','run-5']);
 assert.deepEqual(s.logged.map(line=>JSON.parse(line)),[
  {event:'RUN_PROJECTION_HELD',code:'RUN_RECORD_PRUNED',runId:'run-2'},
  {event:'RUN_PROJECTION_HELD',code:'MANAGED_AGGREGATE_INCOMPLETE',runId:'run-3'},
  {event:'RUN_PROJECTION_HELD',code:'MANAGED_RECOVERY_SESSION_MISMATCH',runId:'run-4'}]);
 // The settled plan run is now projected, so retention may prune it; the running one is not.
 assert.deepEqual([...s.runtime.projectedSettled],['run-5']);
});

test('a status changed without a new event is projected after the last row, never as a conflict',async()=>{
 // Projected before a restart: queued at 0 and running at 6. The restart parks the run as waiting, still at seq 6;
 // a recreated plan run starts again at seq 0 over its old rows.
 const events=new Map([['run-1@0','queued'],['run-1@6','running'],['run-2@0','queued'],['run-2@38','done']]);
 const s=endpointWith([intent(1),intent(2)],async(i)=>({id:i.run_id,status:'waiting',lastSeq:i.run_id==='run-1'?6:undefined}),events);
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

test('managed recovery holds one plan that cannot be recovered and recovers the plans after it',async()=>{
 const runtime=Object.create(CezarRuntime.prototype);
 const recovered:string[]=[],logged:string[]=[];
 const intents=[intent(1),intent(2),intent(3)];
 let stop:unknown;
 Object.assign(runtime,{running:true,lock:{},recovering:new Set(),recoveryAt:new Map(),recoveryHeld:new Set(),admittedWorkflows:new Map(),projectId:'p',engineering:{},
  ledger:{pool:{query:async()=>({rows:intents})}},
  store:{getRun:(id:string)=>({id,status:'waiting',error:'Managed execution awaiting authoritative reconciliation',workflowDef:{}})},
  // The workflow digest check compares the run definition with the pin.
  reconcileWorkflowVersion:async()=>({state:'current',digest:digest({}),definition:{}}),
  recoverManagedGraph:async(i:{id:string})=>{
   if(stop&&i.id==='intent-2')throw stop;
   if(i.id==='intent-1')throw new Refusal('MANAGED_RECOVERY_SESSION_MISMATCH');
   recovered.push(i.id);
  }});
 const original=console.error;console.error=(line:unknown)=>{logged.push(String(line));};
 try{
  await runtime.recoverManaged(authority);runtime.recoveryAt.clear();await runtime.recoverManaged(authority);
  assert.deepEqual(recovered,['intent-2','intent-3','intent-2','intent-3']);
  assert.deepEqual(logged.map(line=>JSON.parse(line)),[{event:'MANAGED_RECOVERY_HELD',code:'MANAGED_RECOVERY_SESSION_MISMATCH',intentId:'intent-1'}]);
  stop=new Refusal('STALE_MANAGER',409);runtime.recoveryAt.clear();
  await assert.rejects(runtime.recoverManaged(authority),(e:unknown)=>e===stop);
 }finally{console.error=original;}
});
