import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,generateKeyPairSync} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PersonalExecutionSupervisor} from '../src/personal-execution-supervisor.ts';
import {Ledger} from '../src/ledger.ts';
import {digest,Refusal} from '../src/contracts.ts';
import {isolatedDatabase} from './fixtures/isolated-database.ts';

// A host (simple) programmer job that ran in a later manager epoch than the claim of its managed copy
// (gateway restart in between) retires that writer; a writer claimed after the job's epoch is refused.
let fixture:Awaited<ReturnType<typeof isolatedDatabase>>,db:Ledger,area:string;
before(async()=>{const base=process.env.AC_TEST_DATABASE_URL;if(!base)throw Error('ISOLATED_DATABASE_REQUIRED');
 fixture=await isolatedDatabase(base,'writerepoch');db=new Ledger(fixture.url);await db.migrate();area=await mkdtemp(join(tmpdir(),'ac-writer-epoch-'));});
after(async()=>{await db?.close();await fixture?.close();if(area)await rm(area,{recursive:true,force:true});});

async function scenario(writerEpoch:number,jobEpoch:number){
 const project=randomUUID();
 await db.pool.query('INSERT INTO ac_projects VALUES($1,$2)',[project,'Writer epoch fixture']);
 await db.pool.query("INSERT INTO ac_memberships VALUES($1,'owner','owner')",[project]);
 const context=await db.createContext('owner',project,'session-'+randomUUID());
 const authority=await db.acquire('owner',context,randomUUID(),'manager');
 const intent=async(parent:string|null)=>{
  const id=randomUUID(),command={action:'synthetic',payload:{workflow:'synthetic'}};
  await db.pool.query(`INSERT INTO ac_intents(id,context_id,principal_id,digest,command,operation_id,run_id,manager_epoch,plan_revision,parent_intent_id,parent_unit_id)
   VALUES($1,$2,'owner',$3,$4,$5,$6,1,1,$7,$8)`,[id,context,digest(command),command,randomUUID(),randomUUID(),parent,parent?'unit-1':null]);
  return id;
 };
 const parent=await intent(null),child=await intent(parent);
 const runId=(await db.pool.query('SELECT run_id FROM ac_intents WHERE id=$1',[child])).rows[0].run_id;
 await db.pool.query("INSERT INTO ac_worktree_writers(parent_intent_id,run_id,holder_intent_id,manager_epoch,state) VALUES($1,$2,$3,$4,'held')",[parent,runId,child,writerEpoch]);
 const keys=generateKeyPairSync('ed25519'),image='sha256:'+'c'.repeat(64),jobId=randomUUID();
 const supervisor=new PersonalExecutionSupervisor(db,{id:'claude-native-execution',simple:true,provider:'claude',workerImage:image,toolsImage:image,
  hostRoot:join(area,'spool'),accountRoot:join(area,'accounts'),protectedRepositories:[],signingKeyPem:keys.privateKey.export({format:'pem',type:'pkcs8'}).toString(),
  providerNetworkId:'d'.repeat(64),socketPath:'/no-operational-docker.sock',accountSubjects:[],workerEnv:[],toolsEnv:[]},{assertAdmission:async()=>{}});
 // The terminal retirement (process gone, receipt sealed) is covered elsewhere; here only the writer release is under test.
 Object.assign(supervisor as object,{
  hostRow:async()=>({id:jobId,launch_digest:digest('personal-host-child-v1'),intent_id:child,manager_epoch:jobEpoch}),
  retireTerminal:async()=>({state:'removed'}),
 });
 const writer=async()=>(await db.pool.query('SELECT state,manager_epoch,revocation_job_id FROM ac_worktree_writers WHERE parent_intent_id=$1 AND run_id=$2',[parent,runId])).rows[0];
 return {retire:()=>supervisor.retireManagedWriter('owner',authority,jobId),writer,jobId};
}

test('a writer claimed in an earlier epoch than the host job is retired, and a repeat is a no-op',async()=>{
 const s=await scenario(1,2);
 assert.deepEqual(await s.retire(),{state:'neutralized'});
 assert.deepEqual(await s.writer(),{state:'neutralized',manager_epoch:'1',revocation_job_id:s.jobId});
 assert.deepEqual(await s.retire(),{state:'neutralized'});
});

test('a writer of the same epoch is retired as before',async()=>{
 const s=await scenario(2,2);
 assert.deepEqual(await s.retire(),{state:'neutralized'});
 assert.equal((await s.writer()).state,'neutralized');
});

test('a writer claimed in a later epoch than the host job is refused and stays held',async()=>{
 const s=await scenario(3,2);
 await assert.rejects(s.retire(),(e:unknown)=>e instanceof Refusal&&e.code==='NATIVE_RETIREMENT_UNCONFIRMED');
 assert.deepEqual(await s.writer(),{state:'held',manager_epoch:'3',revocation_job_id:null});
});
