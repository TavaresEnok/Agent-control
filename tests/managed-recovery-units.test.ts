import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Refusal} from '../src/contracts.ts';
import {CezarRuntime} from '../src/cezar.ts';

// Recovery of the units launched at a managed plan's cursor (recoverLaunchedUnits). Ledger, store and native
// implementation are in-memory shells: what is checked is which units are prepared or resumed, and when the plan
// is refused for itself.
const PARKED='Managed execution awaiting authoritative reconciliation';
type Child={status:string;error?:string;session?:string;cursor?:string;stepStatus?:string};
type Op={state:string;native_session_id:string|null};

function runtimeWith(children:Record<string,Child>,operations:Record<string,Op>,jobs:string[]=[]){
 const ids=Object.keys(children);
 const recipe={units:ids.map(id=>({id,kind:'task',runId:'run-'+id,intentId:'intent-'+id,operationId:'op-'+id}))};
 const prepared:string[]=[],resumed:string[]=[],requeued:string[]=[];
 const runtime=Object.create(CezarRuntime.prototype);
 Object.assign(runtime,{
  store:{getRun:(runId:string)=>{const child=children[runId.slice(4)];return child&&{id:runId,status:child.status,error:child.error,workflowDef:{name:'(planned)'},
   graphState:child.cursor?{cursor:child.cursor}:undefined,steps:[{id:'task',status:child.stepStatus??'pending',sessionId:child.session}]};}},
  ledger:{pool:{query:async(sql:string,params:string[])=>{
   if(sql.startsWith('SELECT * FROM ac_intents'))return {rows:[{id:params[0]}]};
   if(sql.includes('FROM ac_operations')){const op=operations[String(params[0]).slice(3)];return {rows:op?[op]:[]};}
   if(sql.includes('ac_native_execution_jobs'))return {rows:[],rowCount:jobs.includes(String(params[0]).slice(3))?1:0};
   throw Error('UNEXPECTED_QUERY '+sql);
  }}},
  nativeImplementation:{prepareRecovery:async(intent:{id:string})=>{prepared.push(intent.id.slice(7));return true;}},
  resumeManagedRecord:async(intent:{id:string})=>{resumed.push(intent.id.slice(7));return true;},
  requeueUnstartedRecord:async(intent:{id:string})=>{requeued.push(intent.id.slice(7));return true;},
 });
 return {recover:()=>runtime.recoverLaunchedUnits(recipe,ids,{contextId:'c',epoch:2},true) as Promise<boolean>,prepared,resumed,requeued,prune:(id:string)=>{delete children[id];}};
}
const started=(session:string):Op=>({state:'registered',native_session_id:session});

test('a fork recovers every parked sibling; a running, queued or capacity-waiting sibling is not prepared again',async()=>{
 const s=runtimeWith({
  a:{status:'running',session:'s-a'},
  b:{status:'queued'},
  c:{status:'waiting',error:'Waiting for capacity',session:'s-c'},
  d:{status:'waiting',error:PARKED,session:'s-d',cursor:'task'},
  e:{status:'waiting',error:PARKED,session:'s-e',cursor:'task'},
 },{a:started('s-a'),b:started('x'),c:started('s-c'),d:started('s-d'),e:started('s-e')});
 assert.equal(await s.recover(),false);
 assert.deepEqual(s.prepared,['d','e']);assert.deepEqual(s.resumed,['d','e']);
});

test('a failed sibling refuses the plan after the other sibling was recovered',async()=>{
 const s=runtimeWith({a:{status:'failed',session:'s-a'},b:{status:'waiting',error:PARKED,session:'s-b',cursor:'task'}},{a:started('s-a'),b:started('s-b')});
 await assert.rejects(s.recover(),(e:unknown)=>e instanceof Refusal&&e.code==='MANAGED_RECOVERY_UNIT_FAILED');
 assert.deepEqual(s.prepared,['b']);assert.deepEqual(s.resumed,['b']);
});

test('a unit that never left the admission wait has no session and is adopted, not refused',async()=>{
 const s=runtimeWith({a:{status:'waiting',error:PARKED}},{a:{state:'registered',native_session_id:null}});
 assert.equal(await s.recover(),false);
 assert.deepEqual(s.prepared,['a']);
 // Without a cursor the child never began its walk: it is queued again (not resumed at a node), never left parked.
 assert.deepEqual(s.resumed,[]);assert.deepEqual(s.requeued,['a']);
 // A session recorded on the operation (or a job) without one on the child is still a mismatch.
 const started=runtimeWith({a:{status:'waiting',error:PARKED}},{a:{state:'registered',native_session_id:'s-a'}});
 await assert.rejects(started.recover(),(e:unknown)=>e instanceof Refusal&&e.code==='MANAGED_RECOVERY_SESSION_MISMATCH');
 const launched=runtimeWith({a:{status:'waiting',error:PARKED}},{a:{state:'registered',native_session_id:null}},['a']);
 await assert.rejects(launched.recover(),(e:unknown)=>e instanceof Refusal&&e.code==='MANAGED_RECOVERY_SESSION_MISMATCH');
});

test('a unit missing from the store refuses the plan after its sibling was recovered',async()=>{
 const s=runtimeWith({a:{status:'waiting',error:PARKED,session:'s-a',cursor:'task'},b:{status:'done',session:'s-b'}},{a:started('s-a'),b:started('s-b')});
 // b was pruned: only a is left in the store.
 s.prune('b');
 await assert.rejects(s.recover(),(e:unknown)=>e instanceof Refusal&&e.code==='MANAGED_RECOVERY_IDENTITY_MISMATCH');
 assert.deepEqual(s.prepared,['a']);assert.deepEqual(s.resumed,['a']);
});

test('every unit done lets the parent replay the launch',async()=>{
 const s=runtimeWith({a:{status:'done',session:'s-a'},b:{status:'done',session:'s-b'}},{a:started('s-a'),b:started('s-b')});
 assert.equal(await s.recover(),true);
 assert.deepEqual(s.prepared,['a','b']);assert.deepEqual(s.resumed,[]);
});

test('a plan that will be refused queues none of its healthy unstarted units again',async()=>{
 // a ran a step without a cursor: not provably unstarted. b is healthy but would be paid inside a refused plan.
 const s=runtimeWith({a:{status:'waiting',error:PARKED,stepStatus:'running'},b:{status:'waiting',error:PARKED}},
  {a:{state:'registered',native_session_id:null},b:{state:'registered',native_session_id:null}});
 await assert.rejects(s.recover(),(e:unknown)=>e instanceof Refusal&&e.code==='MANAGED_RECOVERY_UNSTARTED_UNCERTAIN');
 assert.deepEqual(s.prepared,['a','b']);assert.deepEqual(s.requeued,[]);
 const failed=runtimeWith({a:{status:'failed',session:'s-a'},b:{status:'waiting',error:PARKED}},{a:started('s-a'),b:{state:'registered',native_session_id:null}});
 await assert.rejects(failed.recover(),(e:unknown)=>e instanceof Refusal&&e.code==='MANAGED_RECOVERY_UNIT_FAILED');
 assert.deepEqual(failed.prepared,['b']);assert.deepEqual(failed.requeued,[]);
});

// requeueUnstartedRecord itself: store, manager and ledger shells.
function requeueWith(run:Record<string,unknown>,options:{active?:boolean;identity?:boolean}={}){
 const record:Record<string,unknown>={id:'run-a',workflowDef:{name:'(planned)'},status:'waiting',error:PARKED,steps:[{id:'task',status:'pending'}],...run};
 const calls={rescued:0,flushed:0,fenced:0};
 const intent={id:'intent-a',run_id:'run-a',context_id:'c',operation_id:'op-a',command:{payload:{workflow:'engineering-native-v1'}}};
 const runtime=Object.create(CezarRuntime.prototype);
 Object.assign(runtime,{
  store:{getRun:()=>record,updateRun:(_id:string,patch:Record<string,unknown>)=>Object.assign(record,patch),flush:()=>{calls.flushed++;}},
  manager:{isActive:()=>Boolean(options.active),rescueStalledQueue:async()=>{calls.rescued++;}},
  ledger:{
   tx:async(fn:(c:unknown)=>Promise<unknown>)=>fn({query:async()=>({rows:[{principal_id:'p',context_id:'c',run_id:'run-a',operation_id:options.identity===false?'other':'op-a',command:intent.command}]})}),
   fence:async()=>{calls.fenced++;},assertIntentActive:async()=>{},authorize:async()=>{},
  },
 });
 return {requeue:()=>runtime.requeueUnstartedRecord(intent,{contextId:'c',epoch:2}) as Promise<boolean>,record,calls};
}

test('a parked record that never began its walk is queued again through the engine watchdog, under the fence',async()=>{
 const s=requeueWith({});
 assert.equal(await s.requeue(),true);
 assert.equal(s.record.status,'queued');assert.equal(s.record.error,undefined);
 assert.deepEqual(s.calls,{rescued:1,flushed:1,fenced:1});
});

test('a record with a cursor, an active record or a ledger identity mismatch is not queued again',async()=>{
 for(const [label,s] of [['cursor',requeueWith({graphState:{cursor:'task'}})],['active',requeueWith({},{active:true})],['identity',requeueWith({},{identity:false})],
  ['not parked',requeueWith({status:'queued',error:undefined})]] as const){
  const before=s.record.status;
  assert.equal(await s.requeue(),false,label);assert.equal(s.record.status,before,label);assert.equal(s.calls.rescued,0,label);
 }
});

test('a parked record without a cursor whose step left pending or has a session is refused, never re-run',async()=>{
 for(const steps of [[{id:'task',status:'running'}],[{id:'task',status:'pending',sessionId:'s-a'}]]){
  const s=requeueWith({steps});
  await assert.rejects(s.requeue(),(e:unknown)=>e instanceof Refusal&&e.code==='MANAGED_RECOVERY_UNSTARTED_UNCERTAIN');
  assert.equal(s.record.status,'waiting');assert.equal(s.calls.rescued,0);
 }
});
