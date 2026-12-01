import {mock,test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,generateKeyPairSync} from 'node:crypto';
import {chmod,lstat,mkdir,mkdtemp,readFile,rm,utimes,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {claudeLimitFromText,codexLimitFromText,limitResetFromText,resetFromUsage} from '../src/quota-exhaustion.ts';
import {hostLimitUsage,noteGeminiHostFailure,PersonalExecutionSupervisor} from '../src/personal-execution-supervisor.ts';
import {cliErrorText} from '../src/simple-execution-worker.ts';
import {NativeExecutionRequest} from '../src/native-execution-supervisor.ts';
import {Ledger} from '../src/ledger.ts';
import {Capacity} from '../src/capacity.ts';
import {digest,Refusal} from '../src/contracts.ts';
import {isolatedDatabase} from './fixtures/isolated-database.ts';

const MIN=60*1000,HOUR=60*MIN,DAY=24*HOUR;
const near=(actual:number|Date|null|undefined,expected:number,slack=2000)=>{
 const value=actual instanceof Date?actual.getTime():actual;
 assert.ok(typeof value==='number'&&Math.abs(value-expected)<=slack,`expected ${new Date(expected).toISOString()} got ${value===null||value===undefined?value:new Date(value).toISOString()}`);
};
const MONTH=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
/** "Dec 6, 4:05am (UTC)" for an instant, as the Claude CLI prints a reset. */
const claudeStamp=(ms:number)=>{const d=new Date(ms),h=d.getUTCHours();
 return `${MONTH[d.getUTCMonth()]} ${d.getUTCDate()}, ${h%12||12}:${String(d.getUTCMinutes()).padStart(2,'0')}${h<12?'am':'pm'} (UTC)`;};
const minute=(ms:number)=>Math.floor(ms/MIN)*MIN;

test('the reset stated by the provider error is read in the Claude, Codex and Gemini formats seen on 01/12',()=>{
 const now=Date.parse('2026-12-01T15:22:00Z');
 // Claude ajust and Max at 15:22 UTC.
 near(limitResetFromText(["You've hit your 5-hour limit · resets 5:10pm (UTC)"],now),Date.parse('2026-12-01T17:10:00Z'),0);
 // Codex weekly limit at 15:31 UTC: the date has no zone, so it is the host's local time.
 const codex='You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 6th, 2026 4:05 AM.';
 near(limitResetFromText([codex],now),new Date(2026,11,6,4,5).getTime(),0);
 near(resetFromUsage(codexLimitFromText([codex],now)?.usageWindows,now),new Date(2026,11,6,4,5).getTime(),0);
 near(resetFromUsage(claudeLimitFromText(["You've hit your 5-hour limit · resets 5:10pm (UTC)"],now)?.usageWindows,now),Date.parse('2026-12-01T17:10:00Z'),0);
 // Other Claude forms: an IANA zone, a date with a zone, a clock already past today (tomorrow), 24-hour clock.
 near(limitResetFromText(['5-hour limit reached ∙ resets 3pm (America/Sao_Paulo)'],now),Date.parse('2026-12-01T18:00:00Z'),0);
 near(limitResetFromText(['Weekly limit reached · resets Dec 8, 5pm (America/New_York)'],now),Date.parse('2026-12-08T22:00:00Z'),0);
 near(limitResetFromText(['usage limit · resets 3:00pm (UTC)'],now),Date.parse('2026-12-02T15:00:00Z'),0);
 near(limitResetFromText(['usage limit · resets 17:10 UTC'],now),Date.parse('2026-12-01T17:10:00Z'),0);
 // Gemini (agy): RESOURCE_EXHAUSTED with a retry delay.
 near(limitResetFromText(['RESOURCE_EXHAUSTED: Quota exceeded. Please retry in 23.5s.'],now),now+23500,0);
 near(limitResetFromText(['429 Too Many Requests {"retryDelay": "40s"}'],now),now+40000,0);
 // A year is never read as the hour ("2026" is not 20:00), and IANA zones may carry a hyphen.
 assert.equal(limitResetFromText(['usage limit · resets Dec 6, 2026'],now),null);
 near(limitResetFromText(['usage limit · resets Dec 2, 2026 5pm (UTC)'],now),Date.parse('2026-12-02T17:00:00Z'),0);
 near(limitResetFromText(['5-hour limit reached ∙ resets 3pm (America/Port-au-Prince)'],now),Date.parse('2026-12-01T20:00:00Z'),0);
 near(limitResetFromText(['usage limit · resets Dec 2, 5pm (America/Port-au-Prince)'],now),Date.parse('2026-12-02T22:00:00Z'),0);
 // Relative forms keep working.
 near(limitResetFromText(['Claude usage limit reached. Try again in 6 hours.'],now),now+6*HOUR,0);
});

test('an absurd or missing reset falls back to one hour',()=>{
 const now=Date.parse('2026-12-01T15:22:00Z');
 for(const text of [
  'usage limit reached',
  "You've hit your usage limit. try again at Dec 25th, 2026 4:05 AM.", // more than 8 days
  'usage limit · resets Nov 30, 5pm (UTC)', // past: next year, far beyond 8 days
  "You've hit your usage limit. try again at Nov 30th, 2026 4:05 AM.", // past with a year
  'usage limit · resets 5pm (Mars/Olympus_Mons)', // unknown zone
  'usage limit · resets Dec 2, 13:70 (UTC)',
 ]){
  assert.equal(limitResetFromText([text],now),null,text);
  near(resetFromUsage(claudeLimitFromText([text],now)?.usageWindows,now),now+HOUR,0);
 }
 // Up to 8 days is believed (a weekly window).
 near(limitResetFromText(["You've hit your usage limit. try again at Dec 8th, 2026 4:05 AM."],now),new Date(2026,11,8,4,5).getTime(),0);
});

test('the reset is read only from the CLI error, never from the model answer',()=>{
 const now=Date.now();
 // A Claude reply that is not an error: its result (the model's words) is not CLI error text.
 assert.equal(cliErrorText('claude',JSON.stringify({is_error:false,result:'The usage limit resets 5:10pm (UTC).'})),'');
 // The host job reads only what follows the status line of worker-terminal.log, which the worker fills with the CLI error tail.
 assert.equal(hostLimitUsage(null,'PROVIDER_USAGE_LIMIT\n',now),null);
 assert.equal(hostLimitUsage(null,'resets 5:10pm (UTC)\n',now),null);
 const usage=hostLimitUsage(null,`PROVIDER_USAGE_LIMIT\nYou've hit your weekly limit · resets ${claudeStamp(now+3*HOUR)}\n`,now);
 near(resetFromUsage(usage,now),minute(now+3*HOUR),0);
 // The worker's own observation wins over the log.
 const own={windows:[{status:'blocked',usedPercent:100,resetsAt:now+2*HOUR}]};
 assert.equal(hostLimitUsage(own,`PROVIDER_USAGE_LIMIT\nresets ${claudeStamp(now+5*HOUR)}\n`,now),own);
});

test('a Gemini host limit records the stated reset, else one hour',async()=>{
 const now=Date.now(),written:Date[]=[];
 const client={query:async(_sql:string,values:unknown[])=>{written.push(new Date(String(values[1])));return {rows:[]};}};
 await noteGeminiHostFailure(client,'a','PROVIDER_USAGE_LIMIT',{windows:[{status:'blocked',usedPercent:100,resetsAt:now+5*HOUR}]});
 await noteGeminiHostFailure(client,'a','PROVIDER_USAGE_LIMIT');
 near(written[0],now+5*HOUR);near(written[1],now+HOUR);
});

/** A host job in a temporary spool with an in-memory account: the database, systemd and the CLI are replaced. */
async function hostJob(){
 const area=await mkdtemp(join(tmpdir(),'ac-quota-wait-')),spool=join(area,'spool'),accounts=join(area,'accounts');
 for(const path of [spool,accounts])await mkdir(path,{mode:0o700});
 const accountId=randomUUID(),jobId=randomUUID();
 const account={exhausted_until:null as Date|null};
 const ledger={tx:async()=>{throw Error('SEAL_REACHED');},pool:{query:async(sql:string,values:unknown[])=>{
  const text=sql.replace(/\s+/g,' ').trim();
  assert.equal(values[0],accountId);
  if(text==='SELECT exhausted_until FROM ac_accounts WHERE id=$1')return {rows:[{exhausted_until:account.exhausted_until}],rowCount:1};
  if(text.startsWith('UPDATE ac_accounts SET exhausted_until=$2 WHERE id=$1')){
   const until=new Date(String(values[1]));
   if(!account.exhausted_until||account.exhausted_until<until){account.exhausted_until=until;return {rows:[],rowCount:1};}
   return {rows:[],rowCount:0};
  }
  if(text==='SELECT 1 FROM ac_accounts WHERE id=$1 AND exhausted_until>clock_timestamp()'){
   const live=Boolean(account.exhausted_until&&account.exhausted_until.getTime()>Date.now());
   return {rows:live?[{}]:[],rowCount:live?1:0};
  }
  throw Error('UNEXPECTED_QUERY '+text);
 }}} as unknown as Ledger;
 const keys=generateKeyPairSync('ed25519'),image='sha256:'+'c'.repeat(64);
 const supervisor=new PersonalExecutionSupervisor(ledger,{id:'claude-native-execution',simple:true,provider:'claude',workerImage:image,toolsImage:image,
  hostRoot:spool,accountRoot:accounts,protectedRepositories:[],signingKeyPem:keys.privateKey.export({format:'pem',type:'pkcs8'}).toString(),
  providerNetworkId:'d'.repeat(64),socketPath:'/no-operational-docker.sock',accountSubjects:[{accountId,subjectDigest:'a'.repeat(64)}],workerEnv:[],toolsEnv:[]},
  {assertAdmission:async()=>{}});
 const input=NativeExecutionRequest.parse({jobId,intentId:randomUUID(),grantId:randomUUID(),sessionId:randomUUID(),base:'e'.repeat(40),role:'reviewer',
  task:'synthetic review',writePaths:[],artifactId:randomUUID(),outputSchema:{type:'object'}});
 // A job launched as a direct child (no worker.pid: no worker runs) that is still running in the ledger.
 const row={id:jobId,launch_digest:digest('personal-host-child-v1'),state:'running',account_id:accountId,context_id:randomUUID(),intent_id:input.intentId,grant_id:input.grantId,
  profile_id:randomUUID(),profile_digest:'f'.repeat(64),manager_epoch:1,input_digest:digest(input)};
 const launches:string[]=[];let failLaunch=false,refuse=false;
 Object.assign(supervisor as object,{
  hostRow:async()=>row,validateReplay:async()=>{},
  assertRelaunchAllowed:async()=>{if(refuse)throw new Refusal('DISK_SPACE_LOW');},
  launchWorker:async(root:string)=>{launches.push(root);if(failLaunch)throw Error('LAUNCH_FAILED');},
 });
 const root=join(spool,jobId),output=join(root,'output'),result=join(output,'execution-result.json');
 await mkdir(root,{mode:0o700});await mkdir(output,{mode:0o700});
 await writeFile(join(root,'host-job.json'),'{}',{mode:0o600});
 const limited=async(log:string,finishedAt=Date.now(),usageWindows:unknown=null)=>{
  await writeFile(result,JSON.stringify({schemaVersion:1,jobId,output:'',exitCode:1,failureCode:'PROVIDER_USAGE_LIMIT',nativeSessionId:null,normalizedTokensUsed:null,usageWindows}),{mode:0o600});
  await chmod(result,0o600);await utimes(result,finishedAt/1000,finishedAt/1000);
  await writeFile(join(root,'worker-terminal.log'),'PROVIDER_USAGE_LIMIT\n'+log+'\n',{mode:0o600});
 };
 const reconcile=()=>supervisor.reconcile('owner',{contextId:row.context_id,instanceId:'fixture',epoch:1} as never,input);
 const exists=(path:string)=>lstat(path).then(()=>true,()=>false);
 return {area,root,result,account,launches,supervisor,input,row,limited,reconcile,exists,setFailLaunch:(value:boolean)=>{failLaunch=value;},setRefuse:(value:boolean)=>{refuse=value;},
  cleanup:()=>rm(area,{recursive:true,force:true})};
}

test('a host job that hits the limit waits for the stated reset instead of failing, then runs again on the same grant',async()=>{
 const job=await hostJob();
 try{
  const now=Date.now();
  // The Claude limit of 01/12: the reset the CLI stated, not one hour.
  await job.limited(`You've hit your 5-hour limit · resets ${claudeStamp(now+2*HOUR)}`,now);
  assert.deepEqual(await job.reconcile(),{state:'running'});
  near(job.account.exhausted_until,minute(now+2*HOUR),0);
  assert.equal(job.row.state,'running','the job and its grant stay open: the stage and the plan do not fail');
  assert.ok(await job.exists(join(job.root,'quota-wait')));
  assert.ok(await job.exists(job.result));
  assert.deepEqual(job.launches,[]);
  // While the account is still out, the job keeps waiting without a new launch.
  assert.deepEqual(await job.reconcile(),{state:'running'});
  assert.deepEqual(job.launches,[]);

  // The reset passed but a launch guard refuses (disk, admission, policy, account home): the job keeps waiting, unsealed.
  const earlier=now-3*HOUR;
  await job.limited(`You've hit your 5-hour limit · resets ${claudeStamp(earlier+HOUR)}`,earlier);
  job.account.exhausted_until=new Date(minute(earlier+HOUR));
  job.setRefuse(true);
  const logged=mock.method(console,'error',()=>{});
  try{
   assert.deepEqual(await job.reconcile(),{state:'running'});
   assert.deepEqual(await job.reconcile(),{state:'running'});
  }finally{logged.mock.restore();}
  // The same refusal is logged once, not on every look.
  assert.equal(logged.mock.calls.filter(call=>String(call.arguments[0]).includes('QUOTA_RELAUNCH_DEFERRED')).length,1);
  assert.deepEqual(job.launches,[]);
  assert.ok(await job.exists(join(job.root,'quota-wait')));
  assert.ok(await job.exists(job.result));
  // Once the guard allows it, the same job is launched again; the limited result is not kept as the job's outcome.
  job.setRefuse(false);
  assert.deepEqual(await job.reconcile(),{state:'running'});
  assert.deepEqual(job.launches,[job.root]);
  assert.equal(await job.exists(job.result),false);
  assert.equal(await job.exists(join(job.root,'output','result.quota-limit')),false);
  assert.equal(await job.exists(join(job.root,'quota-wait')),false);

  // A launch that fails keeps the limited result, so the next look retries instead of sealing the job without a result.
  await job.limited(`You've hit your 5-hour limit · resets ${claudeStamp(earlier+HOUR)}`,earlier);
  job.setFailLaunch(true);
  await assert.rejects(job.reconcile(),/LAUNCH_FAILED/);
  assert.equal(JSON.parse(await readFile(job.result,'utf8')).failureCode,'PROVIDER_USAGE_LIMIT');
  job.setFailLaunch(false);
  assert.deepEqual(await job.reconcile(),{state:'running'});
  assert.equal(job.launches.length,3);

  // A clock-only reset ("resets 5:10pm (UTC)") is read at the time the job hit the limit, not at the time of the look:
  // once that hour passed the job runs again instead of waiting for the same hour on the next day.
  const at=new Date(earlier+HOUR),clock=`${at.getUTCHours()%12||12}:${String(at.getUTCMinutes()).padStart(2,'0')}${at.getUTCHours()<12?'am':'pm'} (UTC)`;
  await job.limited(`You've hit your 5-hour limit · resets ${clock}`,earlier);
  near(resetFromUsage(hostLimitUsage(null,`PROVIDER_USAGE_LIMIT\nresets ${clock} · usage limit`,earlier),earlier),minute(earlier+HOUR),0);
  assert.deepEqual(await job.reconcile(),{state:'running'});
  assert.equal(job.launches.length,4);
  assert.equal(job.account.exhausted_until?.getTime(),minute(earlier+HOUR),'an old limit does not move the recorded reset');

  // The relaunched job hits the limit again after the recorded reset: it waits again (one hour when no reset is legible).
  const again=Date.now();
  await job.limited('usage limit reached',again);
  assert.deepEqual(await job.reconcile(),{state:'running'});
  near(job.account.exhausted_until,again+HOUR);
  assert.equal(job.launches.length,4);
 }finally{await job.cleanup();}
});

test('a Codex weekly limit holds the account until the stated day, not for one hour',async()=>{
 const job=await hostJob();
 try{
  const now=Date.now(),back=new Date(now+4*DAY);back.setSeconds(0,0);
  const local=`${MONTH[back.getMonth()]} ${back.getDate()}th, ${back.getFullYear()} ${back.getHours()%12||12}:${String(back.getMinutes()).padStart(2,'0')} ${back.getHours()<12?'AM':'PM'}`;
  await job.limited(`You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at ${local}.`,now);
  assert.deepEqual(await job.reconcile(),{state:'running'});
  near(job.account.exhausted_until,back.getTime(),0);
 }finally{await job.cleanup();}
});

test('stopping a job that waits for its quota seals it as stopped on the next reconcile',async()=>{
 const job=await hostJob();
 try{
  await job.limited(`resets ${claudeStamp(Date.now()+HOUR)} · usage limit`);
  assert.deepEqual(await job.reconcile(),{state:'running'});
  // stop() writes the request and runs the real reconcile, which leaves the wait and rewrites the result as stopped before
  // the ledger seal (the in-memory ledger stops there).
  await assert.rejects(job.supervisor.stop('owner',{contextId:job.row.context_id,instanceId:'fixture',epoch:1} as never,job.input),/SEAL_REACHED/);
  assert.ok(await job.exists(join(job.root,'stop-requested')));
  assert.equal(JSON.parse(await readFile(job.result,'utf8')).failureCode,'EXECUTION_NATIVE_STOPPED');
  assert.equal(await job.exists(join(job.root,'quota-wait')),false);
  assert.deepEqual(job.launches,[]);
 }finally{await job.cleanup();}
});

test('a job waiting for its quota runs again when the owner releases the account',async()=>{
 const job=await hostJob();
 try{
  await job.limited(`You've hit your 5-hour limit · resets ${claudeStamp(Date.now()+2*HOUR)}`);
  assert.deepEqual(await job.reconcile(),{state:'running'});
  assert.ok(job.account.exhausted_until);
  job.account.exhausted_until=null; // releasePersonalAccount
  assert.deepEqual(await job.reconcile(),{state:'running'});
  assert.equal(job.launches.length,1);
  assert.equal(job.account.exhausted_until,null,'the released account is not marked out again by the same limit');
 }finally{await job.cleanup();}
});

test('an abandoned capacity wait does not hold the queue, and a wait is served once the account reset passes',{skip:!process.env.AC_TEST_DATABASE_URL},async()=>{
 const database=await isolatedDatabase(process.env.AC_TEST_DATABASE_URL!,'capacityabandon'),db=new Ledger(database.url),capacity=new Capacity(db);
 try{
  await db.migrate();
  const principal='abandon-'+randomUUID(),project=randomUUID();
  await db.pool.query('INSERT INTO ac_projects VALUES($1,$2)',[project,'abandon']);
  await db.pool.query("INSERT INTO ac_memberships VALUES($1,$2,'owner')",[project,principal]);
  await db.pool.query('INSERT INTO ac_control_admins VALUES($1)',[principal]);
  await capacity.configure(principal,{programmingLimit:4,evaluationLimit:4});
  await capacity.registerModel(principal,{provider:'synthetic',model:'fixture',efforts:['medium'],roles:['programmer'],source:'fixture'});
  const account=randomUUID(),programmer=randomUUID();
  await capacity.addAccount(principal,project,{id:account,provider:'synthetic',label:'fixture',resourceIdentity:randomUUID(),mode:'synthetic',eligibility:'documented_supported',eligibilitySource:'fixture',maxConcurrent:1});
  await capacity.addProfile(principal,project,{id:programmer,accountId:account,model:'fixture',effort:'medium',role:'programmer'});
  await capacity.observeQuota(principal,account,{status:'available',source:'fixture',ttlSeconds:3600});
  const revision=await capacity.publish(principal,project,0,{schemaVersion:1,maxProgrammersPerContext:2,maxEvaluatorsPerContext:1,roles:{programmer:{regular:[programmer],emergency:[]}}});
  const contexts=await Promise.all([0,1,2].map(()=>db.createContext(principal,project,randomUUID())));
  const authorities=await Promise.all(contexts.map(context=>db.acquire(principal,context,randomUUID(),'fixture',60)));
  for(const context of contexts)await capacity.assignPolicy(principal,context,revision);
  const intents=await Promise.all(contexts.map((contextId,i)=>db.accept(principal,{schemaVersion:1,intentId:randomUUID(),deliveryAttemptId:randomUUID(),contextId,policyRevision:1,action:'plan.start',payload:{workflow:'baseline-synthetic-v1',messageRef:'encrypted:fixture'}},authorities[i]!,'api')));
  const req=(i:number)=>({attemptId:randomUUID(),intentId:intents[i]!.id,contextId:contexts[i]!,role:'programmer' as const});
  const release=(grant:{id:string},i:number)=>capacity.transition(principal,grant.id,authorities[i]!,'released',{processId:'fixture',state:'not_started'});

  const holder=await capacity.reserve(principal,req(0),authorities[0]!);
  const abandoned=req(1),live=req(2);
  await assert.rejects(capacity.reserve(principal,abandoned,authorities[1]!),/CAPACITY_BUSY/);
  await assert.rejects(capacity.reserve(principal,live,authorities[2]!),/CAPACITY_BUSY/);
  await release(holder,0);
  // The older wait is still asked about: it keeps its turn.
  await assert.rejects(capacity.reserve(principal,live,authorities[2]!),/CAPACITY_QUEUED/);
  // Its stage stopped asking (its plan failed while its task intent kept its state): it no longer holds the head.
  await db.pool.query("UPDATE ac_capacity_waits SET polled_at=clock_timestamp()-interval '3 minutes' WHERE attempt_id=$1",[abandoned.attemptId]);
  const served=await capacity.reserve(principal,live,authorities[2]!);
  assert.equal(served.profile_id,programmer);
  await release(served,2);
  // A requester that comes back takes its place in the queue again.
  const back=await capacity.reserve(principal,abandoned,authorities[1]!);
  await release(back,1);

  // An exhausted account: the wait is re-evaluated on every ask and served once exhausted_until passes, with no seat released.
  await db.pool.query("UPDATE ac_accounts SET exhausted_until=clock_timestamp()+interval '1 hour' WHERE id=$1",[account]);
  const waiting=req(1);
  await assert.rejects(capacity.reserve(principal,waiting,authorities[1]!),/NO_ELIGIBLE_CAPACITY/);
  await db.pool.query("UPDATE ac_accounts SET exhausted_until=clock_timestamp()-interval '1 second' WHERE id=$1",[account]);
  const resumed=await capacity.reserve(principal,waiting,authorities[1]!);
  assert.equal(resumed.profile_id,programmer);
  assert.equal((await db.pool.query('SELECT count(*)::int n FROM ac_capacity_waits WHERE attempt_id=$1',[waiting.attemptId])).rows[0].n,0);
 }finally{await db.close();await database.close();}
});
