import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Refusal} from '../src/contracts.ts';
import {ConversationEndpoint} from '../src/conversation.ts';

// One run whose status projection conflicts (or whose settled record left the native store) must not stop the
// other runs of the same tick. Ledger and runtime are in-memory shells: the guard itself is ledger.event's.
test('a run with a projection conflict or a pruned record does not hold the other runs of the tick',async()=>{
 const context='71a979e7-0000-4000-8000-000000000001',authority={contextId:context,epoch:1};
 const intent=(n:number)=>({id:'intent-'+n,run_id:'run-'+n,context_id:context,plan_revision:n,state:'queued',cancellation_state:null,
  command:{payload:{workflow:'managed-synthetic-v1'}}});
 const intents=[intent(1),intent(2),intent(3),intent(4)];
 const projected:string[]=[],observed:string[]=[],updated:string[]=[];
 const ledger={
  pool:{query:async()=>({rows:intents,rowCount:intents.length})},
  tx:async(fn:(c:unknown)=>Promise<unknown>)=>fn({query:async(_sql:string,params:unknown[])=>{if(String(_sql).includes('UPDATE ac_intents'))updated.push(String(params[0]));return {rows:[],rowCount:1};}}),
  fence:async()=>{},assertRuntimeRoute:async()=>{},refreshPending:async()=>{},heartbeat:async()=>{},
  event:async(_principal:string,value:{runId:string;seq:number;status:string})=>{
   // run-1 was recreated after pruning: seq 0 already holds 'queued', the new record says 'waiting'.
   if(value.runId==='run-1')throw new Refusal('EVENT_SEQUENCE_CONFLICT',409);
   projected.push(value.runId+'@'+value.seq+':'+value.status);
  }};
 const runtime={reconcileCancellations:async()=>{},recoverManaged:async()=>{},
  dispatch:async(i:{run_id:string})=>{
   if(i.run_id==='run-3')throw new Refusal('RUN_RECORD_PRUNED');
   return {id:i.run_id,status:i.run_id==='run-1'?'waiting':'running',lastSeq:i.run_id==='run-1'?undefined:4};
  },
  observe:async()=>{throw Error('OBSERVE_NOT_EXPECTED');}};
 const endpoint=Object.create(ConversationEndpoint.prototype);
 Object.assign(endpoint,{ledger,runtime,options:{authority,principal:'owner',sessionId:'session'},conversation:{connectionState:()=>'connected'},
  lastPendingAt:Date.now(),announced:new Map(),projectionHeld:new Set(),validateLink:async()=>{},receivePending:async()=>{},flushNotifications:async()=>{},
  notifications:{observe:async(_p:string,_a:unknown,_s:string,value:{entityId:string;source:string})=>{if(value.source==='runtime')observed.push(value.entityId);}}});
 const logged:string[]=[],original=console.error;console.error=(line:unknown)=>{logged.push(String(line));};
 try{await endpoint.tick();await endpoint.tick();}finally{console.error=original;}
 assert.deepEqual(projected,['run-2@4:running','run-4@4:running','run-2@4:running','run-4@4:running']);
 assert.deepEqual(observed,['run-2','run-4','run-2','run-4']);
 assert.ok(updated.includes('intent-1')&&updated.includes('intent-4'));
 // One short line per held run, not one per tick, with no message text.
 assert.deepEqual(logged.map(line=>JSON.parse(line)),[{event:'RUN_PROJECTION_HELD',code:'EVENT_SEQUENCE_CONFLICT',runId:'run-1'},{event:'RUN_PROJECTION_HELD',code:'RUN_RECORD_PRUNED',runId:'run-3'}]);
 // Any other refusal of the projection still stops the tick.
 ledger.event=async()=>{throw new Refusal('PROJECTION_SCOPE_MISMATCH');};
 await assert.rejects(endpoint.tick(),(e:unknown)=>e instanceof Refusal&&e.code==='PROJECTION_SCOPE_MISMATCH');
});
