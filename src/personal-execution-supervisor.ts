import {execFile,spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID,sign} from 'node:crypto';
import {lstat,mkdir,readFile,realpath,rename,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {z} from 'zod';
import {AccountHomes} from './account-homes.ts';
import {canonical,digest,Refusal,type Authority} from './contracts.ts';
import {NativeExecutionSupervisor,NativeExecutionRequest} from './native-execution-supervisor.ts';
import {withGrantLaunchLock,type NativeExecutionOutcome,type NativeExecutionRecovery} from './native-execution-shared.ts';
import {NativeArtifactIdentity} from './native-artifact-finalizer.ts';
import {assertDiskSpaceForLaunch} from './personal-disk.ts';
import {assertModelAllowed} from './model-policy.ts';
import {requireProjectEnvironmentLaunch} from './project-environments.ts';
import {removeSimpleWorktree,releaseIdleSharedWorktrees} from './simple-worktree.ts';
import {Usage} from './usage.ts';
import {futureResetMs,isProviderLimit,limitResetFromText,noteProviderExhaustion,providerLimitDisposition,resetFromUsage} from './quota-exhaustion.ts';

const exec=promisify(execFile);
export const hostLaunchDigest=digest('personal-host-systemd-v1');
const directLaunchDigest=digest('personal-host-child-v1');
export const hostLaunchDigests=[hostLaunchDigest,directLaunchDigest];
const unit=(id:string)=>'ac-simple-'+z.uuid().parse(id)+'.service';
const worker=fileURLToPath(new URL('./simple-execution-worker.'+(import.meta.url.endsWith('.ts')?'ts':'js'),import.meta.url));
async function activeUnit(id:string){
 const {stdout}=await exec('systemctl',['--user','show',unit(id),'--property=ActiveState','--value']);
 return !['inactive','failed'].includes(stdout.trim());
}

// The child waits for stdin before it opens the job. A gateway crash before
// publication of its pid closes the pipe and the child exits without running.
async function launchDirect(root:string,args:string[]){
 const child=spawn(process.execPath,[...args,'--direct'],{detached:true,stdio:['pipe','ignore','ignore']});
 child.stdin.on('error',()=>{}); // an early worker exit is reconciled from its result
 await once(child,'spawn');
 try{
  const pending=join(root,'worker.pid.pending');
  await writeFile(pending,String(child.pid),{mode:0o600,flag:'wx'});
  await rename(pending,join(root,'worker.pid'));
  child.stdin.write('start');
 }finally{child.stdin.end();child.unref();}
}

async function directWorkerPid(root:string){
 let pid:number;
 try{pid=z.coerce.number().int().min(2).parse(await readFile(join(root,'worker.pid'),'utf8'));}
 catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
 try{
  // A reused pid cannot identify a new worker as this particular job.
  const args=(await readFile('/proc/'+pid+'/cmdline','utf8')).split('\0');
  if(args.at(-4)===worker&&args.at(-3)===join(root,'host-job.json')&&args.at(-2)==='--direct')return pid;
 }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
}

/** Codes after which a Gemini account must not take the next seat: its login, its pinned agy binary or its configuration. */
export const GEMINI_ACCOUNT_BLOCKING=new Set(['PROVIDER_AUTH_FAILED','GEMINI_ACCOUNT_CONFIG_PRESENT','GEMINI_CLI_CHANGED','GEMINI_CLI_MISSING']);
/** A Gemini host job that hit its limit marks the account exhausted until the reset; one refused for its login, binary or
 * configuration marks it `auth_required` for a day (the quota renewal leaves that alone), so the reserve chain moves on until
 * the owner runs gemini-repin (or the mark expires). */
export async function noteGeminiHostFailure(c:{query:(sql:string,values:unknown[])=>Promise<unknown>},accountId:string,failureCode:string|null,usage?:unknown){
 // The reset the provider stated, else one hour (resetFromUsage).
 if(failureCode==='PROVIDER_USAGE_LIMIT'){const until=resetFromUsage(usage).toISOString();
  await c.query('UPDATE ac_accounts SET exhausted_until=$2 WHERE id=$1 AND (exhausted_until IS NULL OR exhausted_until<$2)',[accountId,until]);}
 else if(failureCode&&GEMINI_ACCOUNT_BLOCKING.has(failureCode))await c.query(`INSERT INTO ac_quota_observations(account_id,status,source,observed_at,expires_at)
  VALUES($1,'auth_required','personal://gemini-host',clock_timestamp(),clock_timestamp()+interval '24 hours')
  ON CONFLICT(account_id) DO UPDATE SET status=excluded.status,source=excluded.source,observed_at=excluded.observed_at,expires_at=excluded.expires_at`,[accountId]);
}

/** Masked CLI error tail the worker kept after the status line of worker-terminal.log (never the model's answer). */
export function workerLogDiagnostic(log:string){return log.split('\n').slice(1).join('\n');}
/** Usage observation for a limit: the worker's own, else the reset stated in the CLI error tail; null keeps the one-hour fallback. */
export function hostLimitUsage(usageWindows:unknown,log:string,now=Date.now()){
 if(futureResetMs(usageWindows,now)!==null)return usageWindows;
 const resetsAt=limitResetFromText([workerLogDiagnostic(log)],now);
 return resetsAt===null?null:{windows:[{id:'terminal-limit',status:'blocked',usedPercent:100,resetsAt}]};
}
/** Present while a host job waits for its account's quota; removed when the job is launched again or sealed. */
const QUOTA_WAIT='quota-wait',QUOTA_RESULT='result.quota-limit';
/** Last QUOTA_RELAUNCH_DEFERRED logged per job, so a refusing guard is not logged on every look. */
const deferredLog=new Map<string,{code:string;at:number}>();
const ignoreMissing=(error:NodeJS.ErrnoException)=>{if(error.code!=='ENOENT')throw error;};

export class PersonalExecutionSupervisor extends NativeExecutionSupervisor{
 /** Starts the worker of a prepared job directory, under systemd when `systemd`, else as a detached child. */
 private async launchWorker(root:string,input:z.infer<typeof NativeExecutionRequest>,systemd:boolean){
  const args=['--import',import.meta.resolve('tsx'),worker,join(root,'host-job.json')];
  if(!systemd)await launchDirect(root,args);
  else await exec('systemd-run',['--user','--quiet','--collect','--unit',unit(input.jobId),'--property=Type=exec','--property=KillMode=control-group','--property=TimeoutStopSec=5',
   '--property=RuntimeMaxSec='+Math.ceil(input.timeoutMs/1000+60),'--property=UMask=0077','--property=StandardOutput=null','--property=StandardError=null',
   '--setenv=PATH='+process.env.PATH,'--working-directory='+process.cwd(),'--',process.execPath,...args],{timeout:30000});
 }
/** The launch guards of start(), again before a job runs after its quota wait: disk, admission, personal activation, model
  * policy, project environment (programmer) and the account home of the grant, which is `running` by then. */
 private async assertRelaunchAllowed(principal:string,authority:Authority,input:z.infer<typeof NativeExecutionRequest>){
  if(!this.active)throw new Refusal('NATIVE_EXECUTION_NOT_ELIGIBLE');
  await assertDiskSpaceForLaunch([...(this.ledger.launchVolumes??[]),this.config.hostRoot]);
  await this.diskGuard?.assertAdmission();
  await this.ledger.tx(async c=>{
   if(!(await c.query('SELECT 1 WHERE ac_activation_personal()')).rowCount)throw new Refusal('PERSONAL_ACTIVATION_REQUIRED');
   const grant=(await c.query('SELECT p.model FROM ac_capacity_grants g JOIN ac_profiles p ON p.id=g.profile_id WHERE g.id=$1',[input.grantId])).rows[0];
   if(!grant)throw new Refusal('NATIVE_EXECUTION_NOT_ELIGIBLE');
   assertModelAllowed(grant.model);
   if(input.role==='programmer')await requireProjectEnvironmentLaunch(c,{intentId:input.intentId,base:input.base});
  });
  await new AccountHomes(this.ledger,this.config.accountRoot,this.config.protectedRepositories).inspectGranted(principal,input.grantId,authority,['reserved','running']);
 }
 /** A limit ends the run before any paid work is kept, and the worker always opens a new CLI session: the same job runs again
  * on the same grant once the quota is back. The limited result stays aside until the new worker has started. */
 private async relaunchAfterLimit(row:{launch_digest:string},input:z.infer<typeof NativeExecutionRequest>,contextId:string){
  const p=this.paths(input.jobId),result=join(p.output,'execution-result.json'),kept=join(p.output,QUOTA_RESULT);
  if(await lstat(p.work).catch(ignoreMissing)){
   const ctx=(await this.ledger.pool.query('SELECT project_id FROM ac_contexts WHERE id=$1',[contextId])).rows[0];
   await removeSimpleWorktree(await this.jobRepository(this.ledger.pool,ctx.project_id),p.work);
  }
  await rm(join(p.root,'cli-tmp'),{recursive:true,force:true});
  await rm(join(p.root,'worker.pid'),{force:true});
  await rename(result,kept);
  try{await this.launchWorker(p.root,input,row.launch_digest===hostLaunchDigest);}
  catch(error){await rename(kept,result);throw error;}
  await rm(kept,{force:true});
  await rm(join(p.root,QUOTA_WAIT),{force:true});
 }
 /** A host job with its quota-wait mark and no stop request (the caller checks the account's exhausted_until). */
 override async waitingForQuota(jobId:string){
  const root=this.paths(jobId).root;
  return Boolean(await lstat(join(root,QUOTA_WAIT)).catch(ignoreMissing))&&!await lstat(join(root,'stop-requested')).catch(ignoreMissing);
 }
 private async hostRow(id:string){
  return (await this.ledger.pool.query('SELECT * FROM ac_native_execution_jobs WHERE id=$1 AND launch_digest=ANY($2::text[])',[id,hostLaunchDigests])).rows[0];
 }
 private async activeHostJob(row:{id:string;launch_digest:string}){
  return row.launch_digest===directLaunchDigest?Boolean(await directWorkerPid(this.paths(row.id).root)):activeUnit(row.id);
 }
 private launcher(row:{id:string;launch_digest:string}){
  return row.launch_digest===directLaunchDigest?{launcher:'child'}:{unit:unit(row.id)};
 }
 override async start(principal:string,authority:Authority,raw:z.input<typeof NativeExecutionRequest>,signal?:AbortSignal){
  const input=NativeExecutionRequest.parse(raw);
  // Replays use the recorded mode even after the installation toggles isolation.
  // A host reconciliation takes its own grant lock.
  const prior=(await this.ledger.pool.query('SELECT launch_digest FROM ac_native_execution_jobs WHERE id=$1',[input.jobId])).rows[0];
  if(prior)return this.reconcile(principal,authority,input);
  const workflow=!this.config.simple||input.designPurpose?undefined:(await this.ledger.pool.query("SELECT command->'payload'->>'workflow' workflow FROM ac_intents WHERE id=$1",[input.intentId])).rows[0]?.workflow;
  // The worker images carry no agy and the container path has no Gemini adapter: Gemini runs only as a host job.
  if(this.config.provider==='gemini'&&(!this.config.simple||input.designPurpose||input.moduleExam||workflow==='design-readonly-v1'))throw new Refusal('GEMINI_SIMPLE_ISOLATION_REQUIRED');
  if(!this.config.simple||input.designPurpose)return super.start(principal,authority,input,signal);
  if(workflow==='design-readonly-v1')return super.start(principal,authority,input,signal);
  const launched=await withGrantLaunchLock(this.ledger,input.grantId,async()=>{
   const concurrent=await this.hostRow(input.jobId);
   if(concurrent)return false;
   if(!this.active||!this.config.provider||input.model||input.effort)throw new Refusal('NATIVE_EXECUTION_NOT_ELIGIBLE');
   await assertDiskSpaceForLaunch([...(this.ledger.launchVolumes??[]),this.config.hostRoot]);
   await this.diskGuard?.assertAdmission();
   signal?.throwIfAborted();
   const p=this.paths(input.jobId);
   const g=await this.ledger.tx(async c=>{
    const grant=await this.identity(c,principal,authority,input);
    if(!(await c.query('SELECT 1 WHERE ac_activation_personal()')).rowCount)throw new Refusal('PERSONAL_ACTIVATION_REQUIRED');
    assertModelAllowed(grant.model);
    if(input.role==='programmer')await requireProjectEnvironmentLaunch(c,{intentId:input.intentId,base:input.base});
    return grant;
   });
   await new AccountHomes(this.ledger,this.config.accountRoot,this.config.protectedRepositories).inspectGranted(principal,input.grantId,authority);
   const repo=await this.jobRepository(this.ledger.pool,g.project_id);
   const reviewBase=input.artifactId&&!input.moduleExam&&input.role!=='programmer'
    ?(await this.ledger.pool.query('SELECT base_id FROM ac_artifacts WHERE id=$1 AND commit_id=$2',[input.artifactId,input.base])).rows[0]?.base_id:undefined;
   const correctionPriorCommit=input.role==='programmer'
    ?(await this.ledger.pool.query<{prior_commit:string}>(`SELECT d.prior_commit FROM ac_managed_correction_decisions d
      JOIN ac_managed_delivery_inputs m ON m.intent_id=d.next_intent_id
      WHERE d.next_intent_id=$1 AND d.context_id=$2 AND d.base_id=$3 AND m.base_id=$3`,[input.intentId,authority.contextId,input.base])).rows[0]?.prior_commit:undefined;
   const systemd=await exec('systemd-run',['--user','--quiet','--wait','--collect','--','/bin/true'],{timeout:5000}).then(()=>true,()=>false);
   await this.directory(this.config.hostRoot);
   await mkdir(p.root,{mode:0o700});
   try{
    await mkdir(p.output,{mode:0o700});
    await writeFile(join(p.root,'request.json'),JSON.stringify(input),{mode:0o600,flag:'wx'});
    const home=join(this.config.accountRoot,g.account_id);
    await writeFile(join(p.root,'host-job.json'),JSON.stringify({input,repo,home,reviewBase,...(correctionPriorCommit?{correctionPriorCommit}:{}),provider:this.config.provider,model:g.model,effort:g.effort,dataDirectory:this.config.dataDirectory}),{mode:0o600,flag:'wx'});
    await this.ledger.tx(async c=>{
     const current=await this.identity(c,principal,authority,input);
     if(this.profileDigest(current)!==this.profileDigest(g))throw new Refusal('NATIVE_EXECUTION_GRANT_MISMATCH');
     await c.query(`INSERT INTO ac_native_execution_jobs(id,grant_id,intent_id,context_id,manager_epoch,session_id,executor_digest,key_fingerprint,input_digest,base_id,role,account_id,profile_id,profile_digest,eligibility_revision,state,launch_digest)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,1,'uncertain',$15)`,[input.jobId,input.grantId,input.intentId,authority.contextId,authority.epoch,input.sessionId,this.executorDigest,this.fingerprint,digest(input),input.base,input.role,g.account_id,g.profile_id,this.profileDigest(g),systemd?hostLaunchDigest:directLaunchDigest]);
     await c.query("UPDATE ac_capacity_grants SET state='uncertain' WHERE id=$1",[input.grantId]);
     if(input.role==='programmer')await c.query("UPDATE ac_operations SET state='uncertain',native_session_id=$2 WHERE id=$1",[input.jobId,input.sessionId]);
     else await c.query("UPDATE ac_stage_operations SET state='uncertain' WHERE id=$1",[input.jobId]);
    });
   }catch(error){if(!await this.hostRow(input.jobId))await rm(p.root,{recursive:true,force:true});throw error;}
   try{
    signal?.throwIfAborted();
    await this.launchWorker(p.root,input,systemd);
   }catch{return false;} // Reconcile a failure or lost acknowledgement under the same grant lock.
   await this.ledger.tx(async c=>{
    await this.scope(c,principal,authority,input,true);
    await c.query("UPDATE ac_native_execution_jobs SET state='running' WHERE id=$1",[input.jobId]);
    await c.query("UPDATE ac_capacity_grants SET state='running' WHERE id=$1",[input.grantId]);
    if(input.role==='programmer')await c.query("UPDATE ac_operations SET state='running' WHERE id=$1",[input.jobId]);
    else await c.query("UPDATE ac_stage_operations SET state='running' WHERE id=$1",[input.jobId]);
   });
   return true;
  });
  return launched?{state:'running' as const}:this.reconcile(principal,authority,input);
 }

 override async reconcile(principal:string,authority:Authority,raw:z.input<typeof NativeExecutionRequest>):Promise<NativeExecutionOutcome>{
  const input=NativeExecutionRequest.parse(raw);
  const job=await this.hostRow(input.jobId);
  if(!job||['completed','failed'].includes(job.state))return super.reconcile(principal,authority,input);
  await this.validateReplay(principal,authority,input,job);
  const p=this.paths(input.jobId);
  // Waiting for the quota: no worker runs, so neither systemd nor the result needs a look until the account is back.
  if(await lstat(join(p.root,QUOTA_WAIT)).catch(ignoreMissing)&&!await lstat(join(p.root,'stop-requested')).catch(ignoreMissing)&&
   (await this.ledger.pool.query('SELECT 1 FROM ac_accounts WHERE id=$1 AND exhausted_until>clock_timestamp()',[job.account_id])).rowCount)return {state:'running'};
  await withGrantLaunchLock(this.ledger,input.grantId,async()=>{
   const row=await this.hostRow(input.jobId);
   if(['completed','failed'].includes(row.state)||await this.activeHostJob(row))return;
   const resultPath=join(p.output,'execution-result.json');
   // A relaunch interrupted between setting the limited result aside and starting the worker gets it back.
   if(!await lstat(resultPath).catch(ignoreMissing))await rename(join(p.output,QUOTA_RESULT),resultPath).catch(ignoreMissing);
   const result=await this.readResult(input,1);
   const stopRequested=Boolean(await lstat(join(p.root,'stop-requested')).catch(ignoreMissing));
   // Paid work is never lost to a quota: a limited job waits for the account's reset (the one the provider stated, else one
   // hour) and then runs again on the same grant, instead of failing the stage and spending a replan. Module exams keep
   // their own seat switch.
   if(!stopRequested&&!input.moduleExam&&result.jobId===input.jobId&&isProviderLimit(result.failureCode)){
    const log=await readFile(join(p.root,'worker-terminal.log'),'utf8').catch(()=>'');
    const finished=(await lstat(resultPath)).mtimeMs;
    const recorded=Boolean(await lstat(join(p.root,QUOTA_WAIT)).catch(ignoreMissing));
    const disposition=await providerLimitDisposition(this.ledger,row.account_id,result.failureCode,hostLimitUsage(result.usageWindows,log,finished),Date.now(),finished,recorded);
    if(disposition==='wait'){await writeFile(join(p.root,QUOTA_WAIT),'wait\n',{mode:0o600});return;}
    if(disposition==='resume'){
     // A guard that refuses (disk, admission, policy, account home) keeps the job waiting; the next look tries again.
     try{await this.assertRelaunchAllowed(principal,authority,input);}
     catch(error){
      const code=error instanceof Refusal?error.code:'GUARD_FAILED',last=deferredLog.get(input.jobId),at=Date.now();
      // Logged when the refusal changes, else at most once a minute per job.
      if(!last||last.code!==code||at-last.at>=60000){deferredLog.set(input.jobId,{code,at});console.error(JSON.stringify({event:'QUOTA_RELAUNCH_DEFERRED',jobId:input.jobId,code}));}
      await writeFile(join(p.root,QUOTA_WAIT),'wait\n',{mode:0o600});return;
     }
     deferredLog.delete(input.jobId);
     await this.relaunchAfterLimit(row,input,authority.contextId);return;
    }
   }
   if(result.jobId!==input.jobId)throw new Refusal('NATIVE_EXECUTION_OUTPUT_INVALID');
   // A limit sealed here (module exam, or a stop request) still marks the account until the reset the provider stated.
   const limited=isProviderLimit(result.failureCode)?hostLimitUsage(result.usageWindows,await readFile(join(p.root,'worker-terminal.log'),'utf8').catch(()=>''),(await lstat(resultPath)).mtimeMs):undefined;
   if(limited!==undefined)await noteProviderExhaustion(this.ledger,row.account_id,limited);
   await rm(join(p.root,QUOTA_WAIT),{force:true});
   await rm(join(p.output,QUOTA_RESULT),{force:true});
   deferredLog.delete(input.jobId);
   if(stopRequested){
    result.exitCode=1;result.failureCode='EXECUTION_NATIVE_STOPPED';result.output='';
    const pending=join(p.output,'result.stopped');
    await writeFile(pending,JSON.stringify(result),{mode:0o600});
    await rename(pending,join(p.output,'execution-result.json'));
   }
   let artifact=result.exitCode===0&&input.role==='programmer'?NativeArtifactIdentity.parse(JSON.parse(await readFile(join(p.output,'artifact.json'),'utf8'))):null;
   const frontEnd=artifact?await this.frontEndChangeFailure(input,artifact):null;
   if(frontEnd){
    // The artifact is not offered for review: the task is re-planned on the delicate tier.
    artifact=null;result.exitCode=1;result.failureCode=frontEnd;
    const pending=join(p.output,'result.frontend');
    await writeFile(pending,JSON.stringify(result),{mode:0o600});
    await rename(pending,join(p.output,'execution-result.json'));
   }
   if(await lstat(p.work).catch((e:NodeJS.ErrnoException)=>{if(e.code!=='ENOENT')throw e;})){
    const ctx=(await this.ledger.pool.query('SELECT project_id FROM ac_contexts WHERE id=$1',[authority.contextId])).rows[0];
    await removeSimpleWorktree(await this.jobRepository(this.ledger.pool,ctx.project_id),p.work);
   }
   if(input.role!=='programmer'&&this.config.dataDirectory){
    const ctx=(await this.ledger.pool.query('SELECT project_id FROM ac_contexts WHERE id=$1',[authority.contextId])).rows[0];
    await releaseIdleSharedWorktrees(this.config.dataDirectory,await this.jobRepository(this.ledger.pool,ctx.project_id),true,input.base);
   }
   await rm(join(p.root,'cli-tmp'),{recursive:true,force:true});
   await rm(join(p.root,'host-job.json'),{force:true});
   // The worker's own log keeps its masked failure tail when it names the same result.
   const log=join(p.root,'worker-terminal.log'),status=result.failureCode??'completed';
   if((await readFile(log,'utf8').catch(()=>'')).split('\n',1)[0]!==status)await writeFile(log,status+'\n',{mode:0o600});
   const physical={isolation:'simple',jobId:input.jobId,...this.launcher(row),state:'exited',exitCode:result.exitCode,workerExitCode:result.exitCode,normalizedTokensUsed:result.normalizedTokensUsed,failureCode:result.failureCode};
   const payload={schemaVersion:1,isolation:'simple',jobId:input.jobId,intentId:input.intentId,grantId:input.grantId,contextId:authority.contextId,
    sessionId:input.sessionId,accountId:row.account_id,profileId:row.profile_id,profileDigest:row.profile_digest,epoch:Number(row.manager_epoch),
    inputDigest:row.input_digest,executorDigest:this.executorDigest,outputDigest:digest(result.output),physicalDigest:digest(physical),exitCode:result.exitCode,workerExitCode:result.exitCode,artifact};
   // The quality gate and independent exam session still consume this terminal result.
   const receipt={payload,signature:sign(null,Buffer.from('agent-control:native-execution-receipt:v1\n'+canonical(payload)),this.key).toString('hex')};
   await this.ledger.tx(async c=>{
    const ctx=await this.scope(c,principal,authority,input,true);
    if(!this.config.disabledMeasurementProjects?.includes(ctx.project_id))await new Usage(this.ledger).recordInTransaction(c,principal,authority,{grantId:input.grantId,eventId:input.jobId,seq:1,counters:result.usageCounters??{input:null,output:null,cache:null,reasoning:null}},input.jobId);
    await c.query("UPDATE ac_native_execution_jobs SET state=$2,receipt=$3 WHERE id=$1",[input.jobId,result.exitCode===0?'completed':'failed',receipt]);
    await c.query("UPDATE ac_capacity_grants SET state='released',physical_receipt=$2 WHERE id=$1",[input.grantId,physical]);
    if(input.role==='programmer')await c.query("UPDATE ac_operations SET state='completed',receipt=$2 WHERE id=$1",[input.jobId,{operationId:input.jobId,...artifact,exitCode:result.exitCode,synthetic:false,nativeExecution:receipt,failureCode:result.failureCode}]);
    if(this.config.provider==='gemini')await noteGeminiHostFailure(c,row.account_id,result.failureCode,limited);
   });
  });
  const updated=await this.hostRow(input.jobId);
  return ['running','uncertain'].includes(updated.state)?{state:updated.state}:super.reconcile(principal,authority,input);
 }

 override async stop(principal:string,authority:Authority,raw:z.input<typeof NativeExecutionRequest>){
  const input=NativeExecutionRequest.parse(raw),row=await this.hostRow(input.jobId);
  if(!row)return super.stop(principal,authority,input);
  await this.validateReplay(principal,authority,input,row);
  await withGrantLaunchLock(this.ledger,input.grantId,async()=>{
   const root=this.paths(input.jobId).root;
   // A job waiting for its quota has no worker: the stop request alone makes the next reconcile seal it as stopped.
   if(['completed','failed'].includes(row.state))return;
   const active=await this.activeHostJob(row);
   if(active||await lstat(join(root,QUOTA_WAIT)).catch(ignoreMissing))await writeFile(join(root,'stop-requested'),'stop\n',{mode:0o600});
   if(active){
    if(row.launch_digest===directLaunchDigest){
     const pid=await directWorkerPid(this.paths(input.jobId).root);
     if(pid)try{process.kill(-pid,'SIGKILL');}catch(error){if((error as NodeJS.ErrnoException).code!=='ESRCH')throw error;}
    }else await exec('systemctl',['--user','stop',unit(input.jobId)]);
   }
  });
  await this.reconcile(principal,authority,input);
  return {state:'stop_requested' as const};
 }

 override async recover(principal:string,authority:Authority,id:string){
  if(!await this.hostRow(id))return super.recover(principal,authority,id);
  const status=await this.reconcileRegistered(principal,authority,id);
  if(status.state==='completed'||status.state==='failed')return {state:'acknowledged',interval:'ack_lost',grant:'released',removed:[],replayed:false,receipt:status.receipt} satisfies NativeExecutionRecovery;
  return {state:'uncertain',interval:'before_terminal_evidence',grant:'preserved',removed:[],replayed:false} satisfies NativeExecutionRecovery;
 }

 override async recoverOrphanedExam(principal:string,id:string,scope:{contextId:string;projectId:string;repository:string},apply:boolean){
  const row=await this.hostRow(id);
  if(!row)return super.recoverOrphanedExam(principal,id,scope,apply);
  const context=await this.ledger.tx(c=>this.ledger.authorize(c,principal,scope.contextId));
  if(context.role!=='owner'||context.project_id!==scope.projectId||row.context_id!==scope.contextId||
     await this.jobRepository(this.ledger.pool,scope.projectId)!==await realpath(scope.repository))
   throw new Refusal('NATIVE_EXECUTION_SCOPE_MISMATCH');
  const exam=await this.ledger.pool.query(`SELECT 1 FROM ac_intents i WHERE id=$1 AND command->'payload'->>'workflow'='security-verify-readonly-v1'`,[row.intent_id]);
  if(!exam.rowCount||row.role!=='specialist')throw new Refusal('NATIVE_EXECUTION_NOT_ELIGIBLE');
  if(await this.activeHostJob(row))throw new Refusal('NATIVE_EXECUTION_BUSY');
  if(!apply)return 'eligible' as const;
  const authority=await this.ledger.acquire(principal,scope.contextId,randomUUID(),'personal-host-recovery',60);
  try{
   await this.retireTerminal(principal,authority,id);
   return 'recovered' as const;
  }finally{await this.ledger.releaseLease(authority);}
 }

 override async retireTerminal(principal:string,authority:Authority,id:string){
  const row=await this.hostRow(id);
  if(!row)return super.retireTerminal(principal,authority,id);
  const outcome=await this.reconcileRegistered(principal,authority,id);
  if(outcome.state!=='completed'&&outcome.state!=='failed')throw new Refusal('NATIVE_RETIREMENT_UNCONFIRMED');
  const proof={isolation:'simple',jobId:id,...this.launcher(row),state:'exited',terminalDigest:digest(outcome.receipt)};
  await this.ledger.pool.query("INSERT INTO ac_native_terminal_retirements(job_id,binding,state,proof) VALUES($1,$2,'removed',$2) ON CONFLICT(job_id) DO NOTHING",[id,proof]);
  return {state:'removed' as const};
 }
 override async retireManagedWriter(principal:string,authority:Authority,id:string){
  const row=await this.hostRow(id);
  if(!row)return super.retireManagedWriter(principal,authority,id);
  await this.retireTerminal(principal,authority,id);
  // The copy may have been claimed in an earlier manager epoch than the job that used it (a restart between claim and
  // launch). Same holder, copy and context; a writer from a later epoch than the job is never retired by it.
  const proof={isolation:'simple',jobId:id,state:'exited',...this.launcher(row)};
  await this.ledger.tx(async c=>{
   await this.ledger.fence(c,authority,true);
   const updated=await c.query(`UPDATE ac_worktree_writers w SET state='neutralized',proof_digest=$2,revocation_job_id=$1,revocation_proof=$3
    FROM ac_intents i WHERE i.id=$4 AND i.context_id=$5 AND w.parent_intent_id=i.parent_intent_id AND w.run_id=i.run_id AND w.holder_intent_id=i.id AND w.state='held' AND w.manager_epoch<=$6`,[id,digest(proof),proof,row.intent_id,authority.contextId,row.manager_epoch]);
   if(!updated.rowCount&&!(await c.query("SELECT 1 FROM ac_worktree_writers WHERE revocation_job_id=$1 AND proof_digest=$2 AND state='neutralized'",[id,digest(proof)])).rowCount)
    throw new Refusal('NATIVE_RETIREMENT_UNCONFIRMED');
  });
  return {state:'neutralized' as const};
 }
}
