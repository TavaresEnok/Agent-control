import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Refusal} from '../src/contracts.ts';
import {CezarRuntime} from '../src/cezar.ts';

// Recovery of the units launched at a managed plan's cursor (recoverLaunchedUnits). Ledger, store and native
// implementation are in-memory shells: what is checked is which units are prepared or resumed, and when the plan
// is refused for itself.
const PARKED='Managed execution awaiting authoritative reconciliation';
type Child={status:string;error?:string;session?:string;cursor?:string};
type Op={state:string;native_session_id:string|null};

function runtimeWith(children:Record<string,Child>,operations:Record<string,Op>,jobs:string[]=[]){
 const ids=Object.keys(children);
 const recipe={units:ids.map(id=>({id,kind:'task',runId:'run-'+id,intentId:'intent-'+id,operationId:'op-'+id}))};
 const prepared:string[]=[],resumed:string[]=[];
 const runtime=Object.create(CezarRuntime.prototype);
 Object.assign(runtime,{
  store:{getRun:(runId:string)=>{const child=children[runId.slice(4)];return child&&{id:runId,status:child.status,error:child.error,
   graphState:child.cursor?{cursor:child.cursor}:undefined,steps:[{id:'task',sessionId:child.session}]};}},
  ledger:{pool:{query:async(sql:string,params:string[])=>{
   if(sql.startsWith('SELECT * FROM ac_intents'))return {rows:[{id:params[0]}]};
   if(sql.includes('FROM ac_operations')){const op=operations[String(params[0]).slice(3)];return {rows:op?[op]:[]};}
   if(sql.includes('ac_native_execution_jobs'))return {rows:[],rowCount:jobs.includes(String(params[0]).slice(3))?1:0};
   throw Error('UNEXPECTED_QUERY '+sql);
  }}},
  nativeImplementation:{prepareRecovery:async(intent:{id:string})=>{prepared.push(intent.id.slice(7));return true;}},
  resumeManagedRecord:async(intent:{id:string})=>{resumed.push(intent.id.slice(7));return true;},
 });
 return {recover:()=>runtime.recoverLaunchedUnits(recipe,ids,{contextId:'c',epoch:2},true) as Promise<boolean>,prepared,resumed,prune:(id:string)=>{delete children[id];}};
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
 // Without a cursor on the child there is nothing to resume yet.
 assert.deepEqual(s.resumed,[]);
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
