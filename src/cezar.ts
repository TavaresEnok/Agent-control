import {assertModelAllowed} from './model-policy.ts';
import {workflowRuntimeParkingReason} from './workflow-generations.ts';
import {requireRecoveryInventory} from './recovery-inventory.ts';
import {assertCurrentRuntimeBuild} from './local-workflow-runtime.ts';
import type {NativeImplementation} from './native-implementation.ts';
import type {NativeExecutionSupervisor} from './native-execution-supervisor.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { join,sep } from 'node:path';
import { mkdir, readFile,realpath,lstat } from 'node:fs/promises';
import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { RunManager } from '../upstream/cezar/packages/cezar/dist/workflows/run.js';
import {WorkspaceSemaphore} from '../upstream/cezar/packages/cezar/dist/workspace/semaphore.js';
import { RunStore } from '../upstream/cezar/packages/cezar/dist/runs/store.js';
import { createApp } from '../upstream/cezar/packages/cezar/dist/server/server.js';
import { requireManagedRunnerBoundary } from '../upstream/cezar/packages/cezar/dist/core/runner-factory.js';
import {childTaskEnvelope} from '../upstream/cezar/packages/cezar/dist/dispatch/engine.js';
import type { AgentRunner, AgentSession, AgentEvent, AgentRunResult } from '../upstream/cezar/packages/cezar/dist/core/agent-runner.js';
import { Authority, Command, digest, Refusal } from './contracts.ts';
import {managerWideFailure} from './failure-log.ts';
import { claimWorktreeWriter } from './worktree-lease.ts';
import { refuseCurrentProtectedGate } from './quality.ts';
import { Ledger, type Intent } from './ledger.ts';
import { Capacity } from './capacity.ts';
import { baselineWorkflow,workflowFor } from './workflows.ts';
import {AGENT_CONTROL_RUNTIME_BUILD,AGENT_CONTROL_RUNTIME_VERSION,currentWorkflow,resolveFrozenWorkflow,WORKFLOW_VERSION_RETIRED,type FrozenWorkflowResolution,type WorkflowDef,type WorkflowVersionPin} from './workflow-versions.ts';
import { EngineeringStages,type EngineeringOptions } from './engineering.ts';
import { Template } from './templates.ts';
import {IsolatedImplementation} from './isolated-implementation.ts';
import {IsolatedVerification} from './isolated-verification.ts';
import {IsolatedAdvice} from './isolated-advice.ts';
import {Cancellations} from './cancellation.ts';
import {ReconciliationHistory} from './reconciliation-history.ts';
import type {RemoteOperations} from './remote.ts';
import type {NativePlanningSupervisor} from './native-planning-supervisor.ts';
import {diskGuardFromEnvironment,type DiskGuard} from './disk-admission.ts';
import {assertNativeBootstrapAttachment,type NativeBootstrapAttachment} from './native-bootstrap.ts';
import {ManagedExecutionInput,readManagedInput,readManagedUnit,readManagedRecipe,syntheticManagedCorrectionsAuthorized,syntheticSpecialistAdviceAuthorized,type ManagedRecipe} from './managed-plan.ts';
export { baselineWorkflow } from './workflows.ts';

/** The error a managed run carries while it is parked for authoritative reconciliation (set by the engine at restart). */
export const MANAGED_PARKED='Managed execution awaiting authoritative reconciliation';
const SyntheticReceipt = z.object({ operationId: z.uuid(), base: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/), tree: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  exitCode: z.literal(0), synthetic: z.literal(true) }).strict();
const NativeTaskReceipt=z.object({operationId:z.uuid(),base:z.string().regex(/^[a-f0-9]{40}$/),commit:z.string().regex(/^[a-f0-9]{40}$/),
 tree:z.string().regex(/^[a-f0-9]{40}$/),exitCode:z.literal(0),synthetic:z.literal(false)}).passthrough();
const execFileAsync=promisify(execFile);
const recoveryStateDigest=(run:{workflowDef?:unknown;graphState?:unknown;steps:unknown})=>digest(JSON.parse(JSON.stringify({workflow:run.workflowDef,graphState:run.graphState,steps:run.steps})));
function terminate(child:ChildProcess,signal:NodeJS.Signals){
  if(child.exitCode!==null||child.signalCode!==null)return;
  try{if(child.pid)process.kill(-child.pid,signal);else child.kill(signal);}catch{child.kill(signal);}
}

/** Sole DAG owner is Cezar. This adapter admits a frozen definition and projects its state. */
/** Retention veto. A settled plan run ("Intent <id>", no dispatch parent) stays until its final status is projected.
 * A settled dispatch child stays while its parent is live: the parent's recovery still reads it. */
export function planRunRetained(run:{id:string;task?:string;dispatch?:{parentRunId?:string}},projected:ReadonlySet<string>,parentStatus?:(id:string)=>string|undefined){
  const parent=run.dispatch?.parentRunId;
  if(parent)return ['queued','running','waiting'].includes(String(parentStatus?.(parent)??''));
  return /^Intent [0-9a-f-]{36}$/.test(String(run.task??''))&&!projected.has(run.id);
}
export class CezarRuntime {
  readonly capacity: Capacity;
  readonly engineering:EngineeringStages|undefined;
  readonly store: RunStore;
  readonly manager: RunManager;
  readonly native;
  private readonly invocation = new AsyncLocalStorage<{ intent: Intent; authority: Authority }>();
  private readonly authorities = new Map<string, Authority>();
  private readonly managedPlans = new Map<string,{recipe:ManagedRecipe;used:Set<string>}>();
  private readonly managedRecoveryPermits=new Map<string,{intentId:string;epoch:number;stateDigest:string}>();
  private readonly managedReplayLaunches=new Map<string,number>();
  private readonly specialistPreparedLaunches=new Map<string,number>();
  private readonly admittedWorkflows=new Map<string,unknown>();
  private readonly children = new Set<ChildProcess>();
  private readonly recovering = new Set<string>();
  /** Plan runs whose settled status the manager tick has projected in this process (or that nothing will project). */
  readonly projectedSettled = new Set<string>();
  private orphansAt=0;
  /** A settled plan run whose intent no longer exists in the ledger is never projected: release it to retention.
   * At most once a minute; only runs the hook still retains are looked up. */
  async releaseOrphanSettled(){
    if(Date.now()-this.orphansAt<60_000)return;this.orphansAt=Date.now();
    const candidates=new Map<string,string>();
    for(const run of this.store.listRuns()){
      const match=/^Intent ([0-9a-f-]{36})$/.exec(String(run.task??''));
      if(match&&!['queued','running','waiting'].includes(run.status)&&planRunRetained(run,this.projectedSettled))candidates.set(match[1]!,run.id);
    }
    if(!candidates.size)return;
    const present=new Set((await this.ledger.pool.query('SELECT id FROM ac_intents WHERE id=ANY($1::uuid[])',[[...candidates.keys()]])).rows.map(row=>String(row.id)));
    for(const [intentId,runId] of candidates)if(!present.has(intentId))this.projectedSettled.add(runId);
  }
  /** Per context: plans the last complete recovery pass refused, for the manager tick to report. */
  private readonly recoveryHeld = new Map<string,Map<string,{intent:Intent;error:unknown}>>();
  private readonly recoveryAt = new Map<string,number>();
  private readonly semaphore:WorkspaceSemaphore;
  private budgetRefresh:Promise<void>|undefined;
  private budgetRefreshAt=0;
  private running = true;
  private executionEnabled = true;
  private readonly diskGuard:DiskGuard|undefined;
  private readonly nativePlanning:readonly NativePlanningSupervisor[];
  private readonly nativeExecutions:readonly NativeExecutionSupervisor[];
  readonly nativeImplementation:NativeImplementation|undefined;
  readonly serializePlans:boolean;
  private readonly nativeBootstrapAttachment:NativeBootstrapAttachment|undefined;
  private lock: import('pg').PoolClient | undefined;
  constructor(readonly ledger: Ledger, readonly repo: string, readonly projectId: string, private readonly engineeringOptions?:EngineeringOptions,
    private readonly isolated?:IsolatedImplementation,private readonly remote?:RemoteOperations,
    admissionOptions?:{diskGuard?:DiskGuard;nativePlanning?:NativePlanningSupervisor|readonly NativePlanningSupervisor[];nativeExecutions?:readonly NativeExecutionSupervisor[];nativeImplementation?:NativeImplementation;nativeBootstrap?:NativeBootstrapAttachment;serializePlans?:boolean}) {
    this.serializePlans=Boolean(admissionOptions?.serializePlans);
    this.nativeImplementation=admissionOptions?.nativeImplementation;
    if(this.nativeImplementation&&(this.nativeImplementation.ledger!==ledger||this.nativeImplementation.repository!==repo||this.nativeImplementation.quality!==engineeringOptions?.quality))throw new Refusal('NATIVE_IMPLEMENTATION_CONFIGURATION_INVALID');
    this.nativeExecutions=Object.freeze([...(admissionOptions?.nativeExecutions??[])]);
    if(this.nativeExecutions.length>32||this.nativeExecutions.some(s=>s.ledger!==ledger)||new Set(this.nativeExecutions.map(s=>s.executorDigest+'@'+s.keyFingerprint+'@'+s.scopeId)).size!==this.nativeExecutions.length)throw new Refusal('NATIVE_EXECUTION_REGISTRY_INVALID');
    const native=admissionOptions?.nativePlanning;this.nativePlanning=Object.freeze(native?(Array.isArray(native)?[...native]:[native as NativePlanningSupervisor]):[]);
    if(this.nativePlanning.some(supervisor=>supervisor.ledger!==ledger))throw new Refusal('EXECUTOR_LEDGER_MISMATCH');
    if(this.nativePlanning.length>32||new Set(this.nativePlanning.map(supervisor=>supervisor.executor.id+'@'+supervisor.executor.digest)).size!==this.nativePlanning.length)throw new Refusal('PLANNING_EXECUTOR_REGISTRY_INVALID');
    this.nativeBootstrapAttachment=admissionOptions?.nativeBootstrap;
    if(this.nativeBootstrapAttachment){
      assertNativeBootstrapAttachment(projectId,this.nativeBootstrapAttachment,{implementation:Boolean(this.nativeImplementation),executions:this.nativeExecutions.length,planning:this.nativePlanning.length});
      if(this.nativeBootstrapAttachment.state!=='active')this.executionEnabled=false;
    }
    this.diskGuard=admissionOptions?.diskGuard??diskGuardFromEnvironment();
    if(isolated&&isolated.ledger!==ledger)throw new Refusal('EXECUTOR_LEDGER_MISMATCH');
    isolated?.bindManagedRepository(repo);
    if(remote&&remote.ledger!==ledger)throw new Refusal('EXECUTOR_LEDGER_MISMATCH');
    this.capacity = new Capacity(ledger);
    this.semaphore=new WorkspaceSemaphore({initial:{maxParallel:1,memoryLimitMb:null,autoResumeOnUsageLimit:false},load:async()=>{
      const config=(await ledger.pool.query('SELECT programming_limit,evaluation_limit FROM ac_capacity_config WHERE id=1')).rows[0];
      if(!config)throw new Refusal('CAPACITY_NOT_CONFIGURED');
      // Native flow slots must not silently impose the standalone default of
      // two. Physical workers still require transactional per-role PG grants.
      return {maxParallel:config.programming_limit+config.evaluation_limit,memoryLimitMb:null,autoResumeOnUsageLimit:false};
    }});
    this.engineering=engineeringOptions?new EngineeringStages(ledger,projectId,{...engineeringOptions,
      onAdmissionWait:(runId,key,reason)=>{this.manager.setManagedAdmissionWait(runId,key,reason);},
      ...(isolated?{isolatedVerification:new IsolatedVerification(ledger,isolated.client),isolatedAdvice:new IsolatedAdvice(ledger,isolated.client)}:{})}):undefined;
    if(isolated&&this.engineering)isolated.bindSpecialistGuard(async(c,intent,authority,writer)=>{await this.engineering!.assertSpecialistApproved(c,intent.id,authority,writer);});
    this.store = RunStore.open(join(repo, '.ai/cezar'), { keepLive: true });
    // A settled plan run stays in the store until the manager tick has recorded its final status (ac_events):
    // pruning it earlier would lose that status. Child runs are not projected and follow the normal quota.
    this.store.retainSettled=run=>planRunRetained(run,this.projectedSettled,id=>this.store.getRun(id)?.status);
    requireManagedRunnerBoundary();
    this.manager = new RunManager(this.store, repo, { semaphore:this.semaphore,managed: {
      authorizeStart: (workflow, input, graphOwned) => {
        if (!this.running || !this.lock) throw new Refusal('RUNTIME_NOT_AUTHORIZED');
        if(input.dispatch){
          if(!graphOwned||input.dispatch.rootRunId!==input.dispatch.parentRunId)throw new Refusal('UNAPPROVED_PLAN');
          const parentId=input.dispatch.parentRunId,entry=this.managedPlans.get(parentId),parent=this.store.getRun(parentId);
          if(!entry||!parent)throw new Refusal('UNAPPROVED_PLAN');
          const unit=entry.recipe.units.find(u=>input.task===childTaskEnvelope({objective:`AC_MANAGED_UNIT:${u.id}`},
            {id:parentId,branch:parent.branch},['{{TREE_PATHS}}']));
          if(!unit||entry.used.has(unit.id))throw new Refusal('UNAPPROVED_PLAN');
          const launch=Object.entries(entry.recipe.launches).find(([,ids])=>ids.includes(unit.id));
          if(!launch||parent.graphState?.cursor!==launch[0])throw new Refusal('UNAPPROVED_PLAN');
          const isFork=launch[1].length>1;
          const expected={name:isFork?'(fork branch)':'(planned)',source:'built-in',steps:[{id:'task',name:unit.id,prompt:'{{task}}'}]};
          if(digest(workflow)!==digest(expected))throw new Refusal('UNAPPROVED_PLAN');
          entry.used.add(unit.id);const authority=this.authorities.get(parentId);
          if(!authority)throw new Refusal('EFFECT_AUTHORITY_MISSING');
          this.authorities.set(unit.runId,authority);return unit.runId;
        }
        const current = this.invocation.getStore();
        const managed=current?.intent.command.payload.workflow==='managed-synthetic-v1'
          ?this.managedPlans.get(current.intent.run_id)?.recipe.workflow:undefined;
        // Only the definition reconciled against the frozen snapshot may start. There is no upgrade onto workflowFor(current).
        const admitted=current?this.admittedWorkflows.get(current.intent.run_id):undefined;
        const expected=managed??admitted;
        if (!current || !expected || digest(workflow) !== digest(expected) || input.task !== `Intent ${current.intent.id}`)
          throw new Refusal('UNAPPROVED_PLAN');
        return current.intent.run_id;
      },
      runnerFactory: () => this.runner(),
      beforeNode: (runId,nodeId,cancelled)=>this.awaitNodeAdmission(runId,nodeId,cancelled),
      // Active-agent recovery must reconcile physical handles first (I5); never blindly respawn.
      authorizeRecovery: async run => {
        const current=this.invocation.getStore();
        if(!current||!run.workflowDef||run.id!==current.intent.run_id)return false;
        const permit=this.managedRecoveryPermits.get(run.id);
        if(permit){
          if(permit.intentId!==current.intent.id||permit.epoch!==current.authority.epoch||
             permit.stateDigest!==recoveryStateDigest(run))return false;
          return this.ledger.tx(async c=>{
            await this.ledger.fence(c,current.authority);await this.ledger.assertIntentActive(c,current.authority.contextId,current.intent.id);
            const row=(await c.query('SELECT principal_id,context_id,run_id,operation_id,command FROM ac_intents WHERE id=$1',[current.intent.id])).rows[0];
            if(!row||row.context_id!==current.authority.contextId||row.run_id!==run.id||row.operation_id!==current.intent.operation_id||
              digest(row.command)!==digest(current.intent.command))return false;
            await this.ledger.authorize(c,row.principal_id,current.authority.contextId);return true;
          });
        }
        const cursor=run.graphState?.cursor;
        if(cursor==='implement'){if(current.intent.command.payload.workflow==='engineering-native-v1'){if(!this.nativeImplementation||!await this.nativeImplementation.prepareRecovery(current.intent,current.authority))return false;return true;}if(!this.isolated)return false;}
        else{
          const session=run.steps.find(step=>step.id===cursor)?.sessionId;
          if(!this.engineering||!cursor||!session)return false;
          if(!await this.engineering.canReplayCompleted(current.intent,current.authority,cursor,session)&&
             !await this.engineering.prepareUnstartedNode(current.intent,current.authority,cursor,session))return false;
        }
        return this.ledger.tx(async c=>{
          await this.ledger.fence(c,current.authority);
          await this.ledger.assertIntentActive(c,current.authority.contextId,current.intent.id);
          const bound=(await c.query(`SELECT i.principal_id,i.command,i.plan_revision,i.manager_epoch,o.state,g.state grant_state,j.state job_state,f.digest,f.snapshot,
            p.workflow_version,p.workflow_digest,p.manager_epoch AS pin_epoch,p.runtime_version,p.runtime_build,p.policy
            FROM ac_intents i JOIN ac_operations o ON o.intent_id=i.id
            JOIN ac_capacity_grants g ON g.id=o.grant_id LEFT JOIN ac_sandbox_jobs j ON j.id=o.id
            JOIN ac_frozen_plans f ON f.intent_id=i.id JOIN ac_contexts x ON x.id=i.context_id
            LEFT JOIN ac_workflow_version_pins p ON p.intent_id=i.id
            WHERE i.id=$1 AND i.run_id=$2 AND i.context_id=$3 AND x.project_id=$4 AND o.id=$5`,
            [current.intent.id,run.id,current.authority.contextId,this.projectId,current.intent.operation_id])).rows[0];
          if(!bound)return false;
          await this.ledger.authorize(c,bound.principal_id,current.authority.contextId);
          const pinned=resolveFrozenWorkflow({commandWorkflow:bound.command.payload.workflow,snapshot:bound.snapshot,storedDigest:bound.digest,
            pin:bound.workflow_version?{workflowVersion:bound.workflow_version,workflowDigest:bound.workflow_digest,managerEpoch:Number(bound.pin_epoch),
              runtimeVersion:bound.runtime_version,runtimeBuild:bound.runtime_build,policy:bound.policy}:null,intentEpoch:Number(bound.manager_epoch)});
          return bound.state==='completed'&&bound.grant_state==='released'&&(cursor!=='implement'||bound.job_state==='completed')&&
            bound.plan_revision===current.intent.plan_revision&&digest(bound.command)===digest(current.intent.command)&&
            pinned.ok&&bound.digest===pinned.digest&&digest(run.workflowDef)===bound.digest;
        });
      },
    } });
    this.native = createApp({ repoRoot: repo, store: this.store, manager: this.manager,
      bootProjectId: projectId, semaphore:this.semaphore,version: AGENT_CONTROL_RUNTIME_VERSION });
  }
  async start(mode:'execution'|'administration-only'='execution') {
    if(this.nativeBootstrapAttachment&&this.nativeBootstrapAttachment.state!=='active'&&mode==='execution')throw new Refusal('NATIVE_BOOTSTRAP_ACTIVATION_BLOCKED');
    if(mode==='execution'&&await this.ledger.tx(c=>requireRecoveryInventory(c,this.ledger)))throw new Refusal('RECOVERY_EFFECT_NOT_INSTRUMENTED');
    this.executionEnabled=mode==='execution';
    if(this.executionEnabled)await this.refreshSchedulerBudget();
    const c = await this.ledger.pool.connect();
    const r = await c.query('SELECT pg_try_advisory_lock(hashtextextended($1,1)) AS ok', [this.repo]);
    if (!r.rows[0].ok) { c.release(); throw new Refusal('RUNTIME_ALREADY_ACTIVE'); }
    this.lock = c;
    const lost = () => {
      this.running = false; for (const child of this.children) terminate(child,'SIGKILL');
      this.engineering?.close();
      this.isolated?.close();
    this.nativeImplementation?.close();
      if (this.lock === c) { this.lock = undefined; c.release(true); }
    };
    c.on('error', lost); c.on('end', lost);
    if(this.executionEnabled){
      if(this.nativeBootstrapAttachment&&this.nativeBootstrapAttachment.state!=='active')throw new Refusal('NATIVE_BOOTSTRAP_REPLAY_FORBIDDEN');
      await this.manager.recover();
    }
  }
  /** Local handoff only: the existing Cezar lock remains the writer fence. */
  get ownsRuntimeLock(){return this.running&&Boolean(this.lock);}
  async flushForGenerationHandoff(intent:Intent,authority:Authority){
    if(!this.ownsRuntimeLock)throw new Refusal('RUNTIME_NOT_AUTHORIZED');
    const frozen=await this.reconcileWorkflowVersion(intent,authority,true);
    if(frozen.state==='retired'||frozen.state==='absent')throw new Refusal('WORKFLOW_RUNTIME_MISSING_OR_INCOMPATIBLE');
    const run=this.store.getRun(intent.run_id);
    if(run?.workflowDef&&digest(run.workflowDef)!==frozen.digest)throw new Refusal('FROZEN_PLAN_MISMATCH');
    this.store.flush({throwOnError:true});
  }
  get nativeBootstrapReport(){return this.nativeBootstrapAttachment?.report;}
  /** Authorized bench source only. A missing or closed registry, takeover, or mismatched context, epoch or instance never reaches the resolver. */
  async readAuthorizedBootstrapSource(authority:Authority){
    Authority.parse(authority);
    if(!this.nativeBootstrapAttachment?.readSource)throw new Refusal('NATIVE_BOOTSTRAP_SOURCE_UNAUTHORIZED',403);
    return this.nativeBootstrapAttachment.readSource(authority);
  }
  get nativeExecutionReady(){return this.executionEnabled&&Boolean(this.nativeImplementation&&this.engineering?.options.nativeQa&&this.engineering?.options.nativeVerification);}
  get executionMode():'administration-only'|'execution'{return this.executionEnabled?'execution':'administration-only';}
  /** True when another root execution plan in this repo is actively queued or running. A plan whose root is parked
   * while one of its units was re-queued by recovery is active as well (the unit runs on the plan's behalf). A plan live only
   * through host jobs waiting for quota (refreshQuotaWaiting) is not. */
  hasActiveExecutionPlan(excludeRunId?:string):boolean{
    const plans=new Map<string,{root:boolean;unit:boolean;waiting:boolean}>();
    for(const run of this.store.listRuns()){
      if(run.id===excludeRunId||(excludeRunId&&run.dispatch?.rootRunId===excludeRunId))continue;
      if(run.status!=='running'&&run.status!=='queued')continue;
      if(!this.quotaWaitingRuns?.size)return true;
      const id=run.dispatch?.rootRunId??run.id,plan=plans.get(id)??{root:false,unit:false,waiting:false};plans.set(id,plan);
      if(this.quotaWaitingRuns.has(run.id))plan.waiting=true;else if(run.id===id)plan.root=true;else plan.unit=true;
    }
    // A running root only coordinates its units: with one of them waiting for quota and no other live unit, the plan is idle.
    for(const plan of plans.values())if(plan.unit||(plan.root&&!plan.waiting))return true;
    return false;
  }
  /** True when the plan rooted at `runId` is live only through host jobs waiting for their account's quota. */
  quotaWaitingPlan(runId:string):boolean{
    if(!this.quotaWaitingRuns?.size)return false;
    const runs=this.store.listRuns().filter(run=>(run.id===runId||run.dispatch?.rootRunId===runId)&&(run.status==='running'||run.status==='queued'));
    return runs.some(run=>this.quotaWaitingRuns.has(run.id))&&runs.every(run=>run.id===runId||this.quotaWaitingRuns.has(run.id));
  }
  /** Runs whose host job waits for its account's quota (quota-wait mark, no stop request, account exhausted_until in the
   * future), read once per manager tick. Under serializePlans such a plan does not hold the serial queue, so the next plan
   * reaches the combo's reserve. Limit: one plan really runs plus the ones waiting; when an account is back its waiting job
   * resumes and runs alongside the reserve's plan. A failed read clears the set, so every live run counts as busy again. */
  private quotaWaitingRuns=new Set<string>();
  async refreshQuotaWaiting():Promise<void>{
    if(!this.serializePlans||!this.nativeExecutions.length){this.quotaWaitingRuns=new Set();return;}
    try{
      const rows=(await this.ledger.pool.query(`SELECT j.id,j.account_id,j.executor_digest,j.key_fingerprint,i.run_id FROM ac_native_execution_jobs j
        JOIN ac_intents i ON i.id=j.intent_id AND i.context_id=j.context_id JOIN ac_contexts cx ON cx.id=j.context_id
        JOIN ac_accounts a ON a.id=j.account_id WHERE cx.project_id=$1 AND j.state='running' AND a.exhausted_until>clock_timestamp()`,[this.projectId])).rows;
      const next=new Set<string>();
      for(const job of rows){
        const supervisor=this.nativeExecutions.find(s=>s.supportsAccount(job.account_id)&&s.executorDigest===job.executor_digest&&s.keyFingerprint===job.key_fingerprint);
        if(supervisor&&await supervisor.waitingForQuota(job.id))next.add(String(job.run_id));
      }
      this.quotaWaitingRuns=next;
    }catch(error){this.quotaWaitingRuns=new Set();throw error;}
  }
  private managedExecutionReady():boolean{return this.executionEnabled&&Boolean(this.isolated)&&Boolean(this.engineering);}
  async readManagedSourceArtifacts(intent:Intent,authority:Authority):Promise<readonly {unitId:string;artifactId:string;cwd:string}[]>{
    const bound=await readManagedUnit(this.ledger,intent),input=await readManagedInput(this.ledger,intent.id);
    if(!bound||bound.unit.kind!=='composition'||intent.context_id!==authority.contextId)throw new Refusal('MANAGED_UNIT_MISMATCH');
    const identities=await this.ledger.tx(async c=>{
      await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
      const parent=(await c.query('SELECT principal_id FROM ac_intents WHERE id=$1 AND context_id=$2',[bound.parentIntentId,authority.contextId])).rows[0];
      if(!parent)throw new Refusal('MANAGED_UNIT_MISMATCH');await this.ledger.authorize(c,parent.principal_id,authority.contextId);
      const rows: {unitId:string;artifactId:string;runId:string}[]=[];
      for(const id of input.sources){
        const unit=bound.recipe.units.find(u=>u.id===id);
        if(!unit||unit.kind!=='task')throw new Refusal('MANAGED_SOURCE_MISMATCH');
        const result=(await c.query(`SELECT a.id FROM ac_artifacts a JOIN ac_operations o ON o.intent_id=a.intent_id
          JOIN ac_intents i ON i.id=a.intent_id WHERE i.id=$1 AND i.parent_intent_id=$2 AND i.parent_unit_id=$3
          AND i.context_id=$4 AND o.state='completed' AND o.receipt->>'commit'=a.commit_id
          AND o.receipt->>'tree'=a.tree_id AND o.receipt->>'base'=a.base_id`,
          [unit.intentId,bound.parentIntentId,id,authority.contextId])).rows;
        if(result.length!==1)throw new Refusal('MANAGED_SOURCE_MISMATCH');
        rows.push({unitId:id,artifactId:result[0].id,runId:unit.runId});
      }
      return rows;
    });
    const root=await realpath(join(this.repo,'.ai/cezar/managed'));
    const result=[];
    for(const source of identities){
      const expected=join(root,bound.parentIntentId,source.runId),cwd=await realpath(expected);
      if(cwd!==expected||!cwd.startsWith(root+sep))throw new Refusal('MANAGED_SOURCE_PATH_FORBIDDEN',403);
      result.push({unitId:source.unitId,artifactId:source.artifactId,cwd});
    }
    return result;
  }
  private pinFrom(row: {workflow_version?: string; workflow_digest?: string; pin_epoch?: string|number; runtime_version?: string; runtime_build?: string; policy?: string} | undefined): WorkflowVersionPin | null {
    if(!row?.workflow_version)return null;
    return {workflowVersion:row.workflow_version,workflowDigest:String(row.workflow_digest??''),managerEpoch:Number(row.pin_epoch),
      runtimeVersion:String(row.runtime_version??''),runtimeBuild:String(row.runtime_build??''),policy:String(row.policy??'')};
  }
  private async insertWorkflowVersionBlock(c: import('pg').PoolClient, intent: Intent, reason: 'unregistered'|'divergent', workflowName: string, digestValue: string) {
    const name=/^[A-Za-z0-9._():-]{1,120}$/.test(workflowName)?workflowName:'redacted';
    const detail={intentId:intent.id,cause:WORKFLOW_VERSION_RETIRED,reason,workflowName:name,digest:/^[a-f0-9]{64}$/.test(digestValue)?digestValue:null};
    await c.query(`INSERT INTO ac_audit(context_id,kind,detail)
      SELECT $1,'workflow.version_retired',$2::jsonb
      WHERE NOT EXISTS (SELECT 1 FROM ac_audit WHERE context_id=$1 AND kind='workflow.version_retired'
        AND detail->>'intentId'=$3 AND detail->>'cause'=$4 AND detail->>'reason'=$5)`,
      [intent.context_id,JSON.stringify(detail),intent.id,WORKFLOW_VERSION_RETIRED,reason]);
  }
  private async ensureWorkflowPin(c: import('pg').PoolClient, intent: Intent, decision: Extract<FrozenWorkflowResolution,{ok:true}>) {
    const name=decision.definition.name;
    await c.query(`INSERT INTO ac_workflow_version_pins(intent_id,context_id,manager_epoch,workflow_name,workflow_version,workflow_digest,runtime_version,runtime_build,policy)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pinned') ON CONFLICT(intent_id) DO NOTHING`,
      [intent.id,intent.context_id,Number(intent.manager_epoch),name,decision.version,decision.digest,AGENT_CONTROL_RUNTIME_VERSION,AGENT_CONTROL_RUNTIME_BUILD]);
  }
  /**
   * Bind an already frozen execution to its recorded snapshot. A missing pin is derived and then recorded.
   * Retirement writes one audit and does not reserve capacity, dispatch, or change the operation.
   */
  async reconcileWorkflowVersion(intent: Intent, authority: Authority,administrativeHandoff=false): Promise<
    | {state:'current'|'retained'|'dynamic'; definition: WorkflowDef; version: string; digest: string}
    | {state:'absent'}
    | {state:'retired'; cause: typeof WORKFLOW_VERSION_RETIRED; reason:'unregistered'|'divergent'}> {
    if(this.ledger.runtimeIdentity)await assertCurrentRuntimeBuild(this.ledger.runtimeIdentity.buildId);
    return this.ledger.tx(async c=>{
      await this.ledger.fence(c,authority,administrativeHandoff);
      if(intent.context_id!==authority.contextId)throw new Refusal('EFFECT_SCOPE_MISMATCH');
      await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
      const row=(await c.query(`SELECT i.principal_id,i.context_id,i.run_id,i.operation_id,i.plan_revision,i.manager_epoch,i.command,f.snapshot,f.digest,
        p.workflow_version,p.workflow_digest,p.manager_epoch AS pin_epoch,p.runtime_version,p.runtime_build,p.policy
        FROM ac_intents i LEFT JOIN ac_frozen_plans f ON f.intent_id=i.id
        LEFT JOIN ac_workflow_version_pins p ON p.intent_id=i.id
        WHERE i.id=$1 AND i.context_id=$2`,[intent.id,authority.contextId])).rows[0];
      if(!row||row.context_id!==intent.context_id||row.run_id!==intent.run_id||row.operation_id!==intent.operation_id||
        Number(row.plan_revision)!==Number(intent.plan_revision)||digest(row.command)!==digest(intent.command))throw new Refusal('INTENT_IDENTITY_MISMATCH',403);
      await this.ledger.authorize(c,row.principal_id,authority.contextId);
      if(!row.snapshot)return {state:'absent' as const};
      const decision=resolveFrozenWorkflow({commandWorkflow:row.command.payload.workflow,snapshot:row.snapshot,storedDigest:row.digest,
        pin:this.pinFrom(row),intentEpoch:Number(row.manager_epoch)});
      const snapshotName=row.snapshot&&typeof row.snapshot==='object'&&typeof row.snapshot.name==='string'?row.snapshot.name:'unknown';
      if(!decision.ok){await this.insertWorkflowVersionBlock(c,intent,decision.reason,snapshotName,String(row.digest??''));return {state:'retired' as const,cause:decision.cause,reason:decision.reason};}
      if(Number(row.manager_epoch)!==Number(intent.manager_epoch)){
        await this.insertWorkflowVersionBlock(c,intent,'divergent',snapshotName,decision.digest);return {state:'retired' as const,cause:WORKFLOW_VERSION_RETIRED,reason:'divergent' as const};
      }
      await this.ensureWorkflowPin(c,{...intent,manager_epoch:String(row.manager_epoch)},decision);
      const saved=(await c.query('SELECT workflow_version,workflow_digest,manager_epoch,policy FROM ac_workflow_version_pins WHERE intent_id=$1',[intent.id])).rows[0];
      if(!saved||saved.workflow_version!==decision.version||saved.workflow_digest!==decision.digest||Number(saved.manager_epoch)!==Number(row.manager_epoch)||saved.policy!=='pinned'){
        await this.insertWorkflowVersionBlock(c,intent,'divergent',snapshotName,decision.digest);return {state:'retired' as const,cause:WORKFLOW_VERSION_RETIRED,reason:'divergent' as const};
      }
      const state=decision.kind==='dynamic'?'dynamic':currentWorkflow(decision.definition.name)?.version===decision.version?'current':'retained';
      return {state,definition:decision.definition,version:decision.version,digest:decision.digest};
    });
  }
  async dispatch(intent: Intent, authority: Authority) {
    if(!this.executionEnabled)throw new Refusal('ADMINISTRATION_ONLY');
    if(intent.command.payload.workflow==='engineering-native-v1'&&(!this.nativeImplementation||!this.engineering?.options.nativeQa||!this.engineering?.options.nativeVerification||!this.nativeImplementation.hasSource(authority)))throw new Refusal('NATIVE_EXECUTION_NOT_CONFIGURED');
    if(intent.command.payload.workflow==='semantic-proposal-v1')throw new Refusal('PLANNING_INTENT_NOT_EXECUTION');
    if(intent.command.payload.workflow==='design-readonly-v1')throw new Refusal('DESIGN_INTENT_NOT_EXECUTION');
    if(intent.command.payload.workflow==='security-verify-readonly-v1')throw new Refusal('VERIFY_INTENT_NOT_EXECUTION');
    if (!this.running || !this.lock) throw new Refusal('RUNTIME_NOT_AUTHORIZED');
    const delivery=(await this.ledger.pool.query('SELECT parent_intent_id FROM ac_intents WHERE id=$1',[intent.id])).rows[0];
    if(!delivery)throw new Refusal('INTENT_MISSING');
    if(delivery.parent_intent_id)throw new Refusal('SUBDELIVERY_DISPATCH_FORBIDDEN',403);
    await this.refreshSchedulerBudget();
    const pinned=await this.reconcileWorkflowVersion(intent,authority);
    // Returning the stored run would let the conversation tick project status and events.
    // Retirement stays parked: no reserve, no spawn, no outbox or operation change.
    if(pinned.state==='retired')return;
    const recipe=intent.command.payload.workflow==='managed-synthetic-v1'?await readManagedRecipe(this.ledger,intent.id):undefined;
    if(recipe?.schemaVersion===3&&!syntheticSpecialistAdviceAuthorized(this.ledger))throw new Refusal('MANAGED_SPECIALIST_EXECUTOR_UNAVAILABLE');
    if(recipe&&recipe.mode!=='native'&&recipe.units.some(unit=>(unit.correctionRevision??0)>0)&&!syntheticManagedCorrectionsAuthorized(this.ledger))throw new Refusal('MANAGED_CORRECTION_EXECUTOR_UNAVAILABLE');
    // A native plan uses the programmer, QA and review adapters. It does not require the synthetic sandbox.
    if(recipe?.mode==='native'){if(!this.nativeExecutionReady)throw new Refusal('NATIVE_EXECUTION_NOT_CONFIGURED');}
    else if(recipe&&!this.managedExecutionReady())throw new Refusal('MANAGED_RUNTIME_NOT_READY');
    const workflow=recipe?.workflow??(pinned.state==='absent'?workflowFor(intent.command.payload.workflow):pinned.definition);
    if(pinned.state!=='absent'&&digest(workflow)!==pinned.digest){
      await this.ledger.tx(async c=>{await this.ledger.fence(c,authority);await this.insertWorkflowVersionBlock(c,intent,'divergent',workflow.name,pinned.digest);});
      return;
    }
    if(['engineering-synthetic-v1','engineering-native-v1'].includes(workflow.name)&&!this.engineering)throw new Refusal('ENGINEERING_NOT_CONFIGURED');
    const identity = (await this.ledger.pool.query(`SELECT i.*,o.execution_attempt_id,o.state operation_state,x.project_id
      FROM ac_intents i JOIN ac_operations o ON o.intent_id=i.id JOIN ac_contexts x ON x.id=i.context_id WHERE i.id=$1`,[intent.id])).rows[0];
    if (!identity || identity.operation_id!==intent.operation_id || identity.context_id!==intent.context_id || identity.run_id!==intent.run_id || identity.plan_revision!==intent.plan_revision || digest(identity.command)!==digest(intent.command))
      throw new Refusal('INTENT_IDENTITY_MISMATCH',403);
    if (identity.project_id!==this.projectId) throw new Refusal('PROJECT_RUNTIME_MISMATCH',403);
    const grant = !recipe&&identity.operation_state === 'registered' ? await this.capacity.reserve(identity.principal_id,
      {attemptId:identity.execution_attempt_id,intentId:intent.id,contextId:intent.context_id,role:'programmer'},authority) : null;
    let dispatchedNew=false;
    await this.ledger.tx(async c => {
      await this.ledger.fence(c, authority);
      await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
      if (intent.context_id !== authority.contextId) throw new Refusal('EFFECT_SCOPE_MISMATCH');
      const recorded = (await c.query<Intent>('SELECT * FROM ac_intents WHERE id=$1 FOR UPDATE', [intent.id])).rows[0];
      if (!recorded || recorded.context_id !== intent.context_id || recorded.operation_id !== intent.operation_id ||
        recorded.run_id !== intent.run_id || recorded.plan_revision !== intent.plan_revision || digest(recorded.command)!==digest(intent.command))
        throw new Refusal('INTENT_IDENTITY_MISMATCH', 403);
      const context = await c.query('SELECT project_id FROM ac_contexts WHERE id=$1', [intent.context_id]);
      if (context.rows[0]?.project_id !== this.projectId) throw new Refusal('PROJECT_RUNTIME_MISMATCH', 403);
      const current = await c.query('SELECT state FROM ac_operations WHERE id=$1 FOR UPDATE', [intent.operation_id]);
      if (!current.rowCount) throw new Refusal('OPERATION_MISSING');
      if (grant) {
        if (Number(grant.manager_epoch)!==authority.epoch || grant.state!=='reserved') throw new Refusal('GRANT_RECONCILIATION_REQUIRED');
        await c.query('UPDATE ac_operations SET grant_id=$2 WHERE id=$1 AND (grant_id IS NULL OR grant_id=$2)',[intent.operation_id,grant.id]);
      }
      await c.query(`INSERT INTO ac_frozen_plans VALUES($1,$2,$3,$4,$5) ON CONFLICT(context_id,revision) DO NOTHING`,
        [intent.context_id, intent.plan_revision, intent.id, digest(workflow), workflow]);
      const snapshot = await c.query('SELECT digest FROM ac_frozen_plans WHERE intent_id=$1', [intent.id]);
      if (snapshot.rows[0]?.digest !== digest(workflow)) throw new Refusal('FROZEN_PLAN_MISMATCH');
      if(pinned.state==='absent'){
        const decision=resolveFrozenWorkflow({commandWorkflow:intent.command.payload.workflow,snapshot:workflow,storedDigest:digest(workflow),pin:null,intentEpoch:Number(intent.manager_epoch)});
        if(!decision.ok)throw new Refusal(WORKFLOW_VERSION_RETIRED);
        await this.ensureWorkflowPin(c,intent,decision);
      }
      if(workflow.name==='engineering-synthetic-v1'||workflow.name==='engineering-native-v1'){
        const chosen=(await c.query('SELECT snapshot,digest FROM ac_intent_templates WHERE intent_id=$1',[intent.id])).rows[0];
        if(!chosen)throw new Refusal('TEMPLATE_REQUIRED');
        const template=Template.parse(chosen.snapshot);
        if(digest(template)!==chosen.digest||template.workflow!==workflow.name)throw new Refusal('TEMPLATE_DIGEST_MISMATCH');
        const contract={qualityRevision:template.qualityRevision,targetRef:template.targetRef};
        const allowed=this.engineeringOptions!.allowedTargets??(this.engineeringOptions!.targetRef?[this.engineeringOptions!.targetRef]:[]);
        if(!allowed.includes(contract.targetRef))throw new Refusal('INTEGRATION_TARGET_FORBIDDEN',403);
        await c.query('INSERT INTO ac_execution_contracts VALUES($1,$2,$3,$4,$5) ON CONFLICT(intent_id) DO NOTHING',
          [intent.id,this.projectId,contract.qualityRevision,contract.targetRef,digest(contract)]);
        const stored=(await c.query('SELECT digest FROM ac_execution_contracts WHERE intent_id=$1',[intent.id])).rows[0];
        if(stored.digest!==digest(contract))throw new Refusal('EXECUTION_CONTRACT_MISMATCH');
      }
      const existing = this.store.getRun(intent.run_id);
      if (existing) {
        await c.query("UPDATE ac_outbox SET state='dispatched',attempts=attempts+1 WHERE intent_id=$1 AND state<>'dispatched'", [intent.id]);
        return;
      }
      // Status rows exist only after the run was stored: the native store pruned a settled run. Starting it again
      // would rerun the plan and restart its sequence over the rows already projected (EVENT_SEQUENCE_CONFLICT).
      if ((await c.query('SELECT 1 FROM ac_events WHERE run_id=$1 LIMIT 1', [intent.run_id])).rowCount) throw new Refusal('RUN_RECORD_PRUNED');
      if (current.rows[0].state !== 'registered') throw new Refusal('OPERATION_UNCERTAIN');
      this.admittedWorkflows.set(intent.run_id,workflow);
      this.authorities.set(intent.run_id, authority);
      if(recipe)this.managedPlans.set(intent.run_id,{recipe,used:new Set()});
      // startRun persists a stable run ID before enqueue; the runner checks epoch again at spawn.
      this.invocation.run({ intent, authority }, () => this.manager.startRun(workflow,
        { task: `Intent ${intent.id}`, runner: 'claude', worktree: true, generateFollowups: false }));
      this.store.flush({ throwOnError: true });
      dispatchedNew=true;
    });
    if(dispatchedNew){
      await this.ledger.tx(async c => { await this.ledger.fence(c, authority);
        await c.query("UPDATE ac_outbox SET state='dispatched',attempts=attempts+1 WHERE intent_id=$1", [intent.id]); });
    }
    return this.store.getRun(intent.run_id);
  }
  /** Hold the native cursor, without launching a session or rewriting its plan.
   * No transaction/row lock is held during the wait, so human resume can proceed. */
  private async awaitNodeAdmission(runId:string,nodeId:string,cancelled:()=>boolean){
    let waitingReason:string|undefined;
    for(;;){
      if(!this.running||!this.lock||cancelled())return;
      const authority=this.authorities.get(runId);
      if(!authority)throw new Refusal('EFFECT_AUTHORITY_MISSING');
      try{
        const intent=await this.ledger.tx(async c=>{
          await this.ledger.fence(c,authority);
          const intent=(await c.query<Intent>('SELECT * FROM ac_intents WHERE run_id=$1 AND context_id=$2',[runId,authority.contextId])).rows[0];
          if(!intent)throw new Refusal('INTENT_MISSING');
          await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
          return intent;
        });
        if(this.diskGuard&&!await this.canReplayWithoutDiskAdmission(intent,authority,nodeId))await this.diskGuard.assertAdmission();
        const entry=this.managedPlans.get(runId);
        if(entry?.recipe.launches[nodeId]){
          const requires=entry.recipe.schemaVersion===3&&entry.recipe.launches[nodeId]!.some(id=>entry.recipe.units.find(unit=>unit.id===id)?.requiresSpecialist);
          if(requires){
            if(!this.engineering)throw new Refusal('PREIMPLEMENTATION_ADVICE_REQUIRED');
            if(this.specialistPreparedLaunches.get(`${runId}:${nodeId}`)!==authority.epoch)
              await this.verifyPreparedSpecialistBatch(intent,authority,entry.recipe,nodeId);
            await this.ledger.tx(async c=>{
              await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
              for(const id of entry.recipe.launches[nodeId]!){const unit=entry.recipe.units.find(item=>item.id===id)!;
                if(unit.requiresSpecialist)await this.engineering!.assertSpecialistApproved(c,unit.intentId,authority);}
            });
            this.specialistPreparedLaunches.delete(`${runId}:${nodeId}`);
          }else await this.freezeManagedBatch(intent,authority,entry.recipe,nodeId);
        }
        if(waitingReason)this.manager.setManagedAdmissionWait(runId,'context-admission',null);
        return;
      }catch(error){
        if(error instanceof Refusal&&error.code==='PLAN_CANCELLATION_REQUESTED'){this.manager.cancel(runId);return;}
        if(!(error instanceof Refusal)||!['HUMAN_PAUSED','ADMISSION_CLOSED','STORAGE_LOW_SPACE','DISK_OBSERVATION_UNAVAILABLE'].includes(error.code))throw error;
        if(waitingReason!==error.code){
          this.manager.setManagedAdmissionWait(runId,'context-admission',`${error.code} before ${nodeId}`);waitingReason=error.code;
        }
        await new Promise(resolve=>setTimeout(resolve,250));
      }
    }
  }
  /** Recover only a fully frozen, untouched batch. No directory is recreated and
   * no writer is adopted from a launch or an uncertain process. */
  private async verifyPreparedSpecialistBatch(parent:Intent,authority:Authority,recipe:ManagedRecipe,nodeId:string){
    if(!this.engineering||recipe.schemaVersion!==3)throw new Refusal('PREIMPLEMENTATION_ADVICE_REQUIRED');
    const ids=recipe.launches[nodeId];if(!ids?.length)throw new Refusal('MANAGED_UNIT_MISMATCH');
    const units=ids.map(id=>recipe.units.find(unit=>unit.id===id));
    if(units.some(unit=>!unit||unit.kind!=='task'))throw new Refusal('MANAGED_UNIT_MISMATCH');
    const inputs=await Promise.all(units.map(unit=>readManagedInput(this.ledger,unit!.intentId)));
    if(inputs.some(input=>input.base!==inputs[0]!.base))throw new Refusal('MANAGED_BASE_CHANGED');
    await this.ledger.tx(async c=>{
      await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,parent.id);
      for(const unit of units){
        const row=(await c.query(`SELECT o.state,o.grant_id,o.handle,o.receipt,o.native_session_id,
          EXISTS(SELECT 1 FROM ac_execution_launches l WHERE l.operation_id=o.id) launched,
          EXISTS(SELECT 1 FROM ac_capacity_grants g WHERE g.intent_id=i.id AND g.role='programmer') granted
          FROM ac_intents i JOIN ac_operations o ON o.id=i.operation_id WHERE i.id=$1 AND i.parent_intent_id=$2 AND i.context_id=$3 FOR UPDATE OF o`,
          [unit!.intentId,parent.id,authority.contextId])).rows[0];
        if(!row||row.state!=='registered'||row.grant_id||row.handle||row.receipt||row.native_session_id||row.launched||row.granted)
          throw new Refusal('MANAGED_BATCH_RECONCILIATION_REQUIRED');
        if(unit!.requiresSpecialist)await this.engineering!.assertSpecialistApproved(c,unit!.intentId,authority);
      }
    });
    const env={PATH:'/usr/bin:/bin',HOME:'/nonexistent',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_NO_REPLACE_OBJECTS:'1',GIT_OPTIONAL_LOCKS:'0'};
    for(const [index,unit] of units.entries()){
      const cwd=await this.engineeringOptions!.git.managedPath(parent.id,unit!.runId),input=inputs[index]!;
      const head=await execFileAsync('/usr/bin/git',['-C',cwd,'rev-parse','--verify','HEAD^{commit}'],{env,timeout:10000});
      const status=await execFileAsync('/usr/bin/git',['-C',cwd,'status','--porcelain=v1','--untracked-files=all'],{env,timeout:10000});
      if(head.stdout.trim()!==input.base||status.stdout)throw new Refusal('MANAGED_SOURCE_MISMATCH');
      if(input.correction){const ref=await execFileAsync('/usr/bin/git',['-C',cwd,'rev-parse','--verify','refs/agent-control/correction-source^{commit}'],{env,timeout:10000});
        if(ref.stdout.trim()!==input.correction.priorCommit)throw new Refusal('MANAGED_SOURCE_MISMATCH');}
    }
  }
  private async freezeManagedBatch(parent:Intent,authority:Authority,recipe:ManagedRecipe,nodeId:string){
    if(recipe.schemaVersion>=2)return this.freezeCorrectionBatch(parent,authority,recipe,nodeId);
    const ids=recipe.launches[nodeId];if(!ids?.length)throw new Refusal('MANAGED_UNIT_MISMATCH');
    const units=ids.map(id=>recipe.units.find(u=>u.id===id));
    if(units.some(u=>!u))throw new Refusal('MANAGED_UNIT_MISMATCH');
    const members=units.map(u=>u!);
    const composition=recipe.units.find(u=>u.kind==='composition'&&digest(u.sources)===digest(ids));
    const all=composition?[...members,composition]:members;
    const existing=(await this.ledger.pool.query('SELECT intent_id FROM ac_managed_delivery_inputs WHERE intent_id=ANY($1::uuid[])',[all.map(u=>u.intentId)])).rows;
    if(this.managedReplayLaunches.get(`${parent.run_id}:${nodeId}`)===authority.epoch){
      if(existing.length!==all.length)throw new Refusal('MANAGED_BATCH_PARTIAL');
      const inputs=await Promise.all(all.map(u=>readManagedInput(this.ledger,u.intentId)));
      if(inputs.some(input=>input.base!==inputs[0]!.base))throw new Refusal('MANAGED_BASE_CHANGED');
      // Only an already reconciled batch may revisit the launch node. In
      // particular an existing directory is never proof of an unstarted writer.
      for(const unit of members){
        const operation=(await this.ledger.pool.query('SELECT state FROM ac_operations WHERE id=$1 AND intent_id=$2',[unit.operationId,unit.intentId])).rows[0];
        if(operation?.state!=='completed')throw new Refusal('MANAGED_BATCH_RECONCILIATION_REQUIRED');
      }
      this.managedReplayLaunches.delete(`${parent.run_id}:${nodeId}`);
      return;
    }
    const target=recipe.targetRef,allowed=this.engineeringOptions?.allowedTargets??(this.engineeringOptions?.targetRef?[this.engineeringOptions.targetRef]:[]);
    if(!allowed.includes(target))throw new Refusal('INTEGRATION_TARGET_FORBIDDEN',403);
    const result=await execFileAsync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-C',this.repo,'rev-parse','--verify',`${target}^{commit}`],
      {env:{PATH:'/usr/bin:/bin',HOME:'/nonexistent',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_NO_REPLACE_OBJECTS:'1'},timeout:10000});
    const base=result.stdout.trim();if(!/^[a-f0-9]{40}$/.test(base))throw new Refusal('MANAGED_BASE_INVALID');
    await this.ledger.tx(async c=>{
      await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,parent.id);
      const current=(await c.query('SELECT principal_id FROM ac_intents WHERE id=$1 AND context_id=$2 FOR UPDATE',[parent.id,authority.contextId])).rows[0];
      if(!current)throw new Refusal('INTENT_SCOPE_MISMATCH',403);await this.ledger.authorize(c,current.principal_id,authority.contextId);
      for(const unit of all){
        const input=ManagedExecutionInput.parse({parentIntentId:parent.id,unitId:unit.id,kind:unit.kind,base,
          writePaths:unit.writePaths,acceptanceRefs:unit.acceptanceRefs,sources:unit.sources});
        await c.query('INSERT INTO ac_managed_delivery_inputs(intent_id,base_id,snapshot,digest) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
          [unit.intentId,base,input,digest(input)]);
        const saved=(await c.query('SELECT digest FROM ac_managed_delivery_inputs WHERE intent_id=$1',[unit.intentId])).rows[0];
        if(saved?.digest!==digest(input))throw new Refusal('MANAGED_BASE_CHANGED');
      }
      if(recipe.mode==='native'){
        const projectId=(await c.query('SELECT project_id FROM ac_contexts WHERE id=$1',[authority.contextId])).rows[0]?.project_id;
        if(!projectId)throw new Refusal('INTENT_SCOPE_MISMATCH',403);
        for(const unit of members){
          if(unit.kind!=='task')continue;
          const child=(await c.query('SELECT command FROM ac_intents WHERE id=$1',[unit.intentId])).rows[0];
          const command=Command.parse(child?.command);
          const payload=command.payload;
          if(payload.workflow!=='engineering-native-v1'||payload.targetRef!==unit.targetRef||payload.qualityRevision!==unit.qualityRevision||digest(payload.writePaths)!==digest(unit.writePaths))throw new Refusal('NATIVE_TASK_INPUT_MISMATCH');
          await refuseCurrentProtectedGate(c,projectId,payload.writePaths);
          const frozen={schemaVersion:1,intentId:unit.intentId,contextId:authority.contextId,base,writePaths:payload.writePaths,qualityRevision:payload.qualityRevision,targetRef:payload.targetRef,messageRef:payload.messageRef,messageDigest:payload.messageDigest};
          await c.query('INSERT INTO ac_native_task_inputs VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[unit.intentId,base,frozen,digest(frozen)]);
          const row=(await c.query('SELECT base_id,snapshot,digest FROM ac_native_task_inputs WHERE intent_id=$1',[unit.intentId])).rows[0];
          if(!row||row.base_id!==base||row.digest!==digest(frozen)||digest(row.snapshot)!==row.digest)throw new Refusal('NATIVE_TASK_INPUT_MISMATCH');
        }
      }
    });
    const managedRoot=join(this.repo,'.ai/cezar/managed');await mkdir(managedRoot,{recursive:true,mode:0o700});
    const root=await realpath(managedRoot),repoRoot=await realpath(this.repo);
    if(root!==join(repoRoot,'.ai/cezar/managed'))throw new Refusal('MANAGED_SOURCE_PATH_FORBIDDEN',403);
    const parentDir=join(root,parent.id);await mkdir(parentDir,{recursive:true,mode:0o700});
    if(await realpath(parentDir)!==parentDir)throw new Refusal('MANAGED_SOURCE_PATH_FORBIDDEN',403);
    for(const unit of members){
      if(unit.kind!=='task')continue;
      const claim=await this.ledger.tx(async c=>{
       await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,parent.id);
       return claimWorktreeWriter(c,{parentIntentId:parent.id,runId:unit.runId,intentId:unit.intentId,epoch:authority.epoch});
      });
      const cwd=join(parentDir,unit.runId);
      const existing=await lstat(cwd).catch(()=>null/* absent → null, the caller handles it */);
      if(existing&&(claim.acquired==='new'||existing.isSymbolicLink()||!existing.isDirectory()))throw new Refusal('WORKTREE_RESIDUE');
      if(!existing){
       await mkdir(cwd,{mode:0o700});
       const env={PATH:'/usr/bin:/bin',HOME:'/nonexistent',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_NO_REPLACE_OBJECTS:'1'};
       await execFileAsync('/usr/bin/git',['-c','core.hooksPath=/dev/null','clone','--no-local','--no-hardlinks','--',repoRoot,cwd],{env,timeout:30000});
       await execFileAsync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-C',cwd,'checkout','--detach',base],{env,timeout:10000});
      }
      if(await realpath(cwd)!==cwd)throw new Refusal('MANAGED_SOURCE_PATH_FORBIDDEN',403);
      await this.ledger.tx(async c=>{await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,parent.id);});
    }
  }
  private async freezeCorrectionBatch(parent:Intent,authority:Authority,recipe:ManagedRecipe,nodeId:string){
    const ids=recipe.launches[nodeId];if(!ids?.length)throw new Refusal('MANAGED_UNIT_MISMATCH');
    const members=ids.map(id=>{const unit=recipe.units.find(item=>item.id===id);if(!unit)throw new Refusal('MANAGED_UNIT_MISMATCH');return unit;});
    const existing=(await this.ledger.pool.query('SELECT intent_id FROM ac_managed_delivery_inputs WHERE intent_id=ANY($1::uuid[])',[members.map(unit=>unit.intentId)])).rows;
    if(this.managedReplayLaunches.get(`${parent.run_id}:${nodeId}`)===authority.epoch){
      if(existing.length!==members.length)throw new Refusal('MANAGED_BATCH_PARTIAL');
      const inputs=await Promise.all(members.map(unit=>readManagedInput(this.ledger,unit.intentId)));
      if(inputs.some(input=>input.base!==inputs[0]!.base))throw new Refusal('MANAGED_BASE_CHANGED');
      for(const unit of members){const row=(await this.ledger.pool.query('SELECT state FROM ac_operations WHERE id=$1 AND intent_id=$2',
        [unit.operationId,unit.intentId])).rows[0];if(row?.state!=='completed')throw new Refusal('MANAGED_BATCH_RECONCILIATION_REQUIRED');}
      this.managedReplayLaunches.delete(`${parent.run_id}:${nodeId}`);return;
    }
    if(existing.length)throw new Refusal('MANAGED_BATCH_RECONCILIATION_REQUIRED');
    const target=recipe.targetRef,allowed=this.engineeringOptions?.allowedTargets??(this.engineeringOptions?.targetRef?[this.engineeringOptions.targetRef]:[]);
    if(!allowed.includes(target))throw new Refusal('INTEGRATION_TARGET_FORBIDDEN',403);
    let base:string,correction:ManagedExecutionInput['correction']|undefined,sources:string[]=[];
    if(members.length===1&&members[0]!.kind==='composition'){
      const composition=members[0]!,selected=[];
      for(const logicalId of composition.sources){
        const logical=recipe.units.find(unit=>unit.id===logicalId);
        if(!logical?.taskId)throw new Refusal('MANAGED_SELECTION_MISMATCH');
        const row=(await this.ledger.pool.query('SELECT selected_intent_id FROM ac_managed_task_selections WHERE parent_intent_id=$1 AND task_id=$2',
          [parent.id,logical.taskId])).rows[0];
        const unit=recipe.units.find(item=>item.intentId===row?.selected_intent_id&&item.taskId===logical.taskId);
        if(!unit)throw new Refusal('MANAGED_SELECTION_MISMATCH');selected.push(unit);
      }
      const inputs=await Promise.all(selected.map(unit=>readManagedInput(this.ledger,unit.intentId)));
      if(!inputs.length||inputs.some(input=>input.base!==inputs[0]!.base))throw new Refusal('MANAGED_BASE_CHANGED');
      base=inputs[0]!.base;sources=selected.map(unit=>unit.id);
    }else if(members.length===1&&(members[0]!.correctionRevision??0)>0){
      const unit=members[0]!,row=(await this.ledger.pool.query('SELECT * FROM ac_managed_correction_decisions WHERE parent_intent_id=$1 AND task_id=$2 AND revision=$3',
        [parent.id,unit.taskId,unit.correctionRevision])).rows[0];
      if(!row||row.next_intent_id!==unit.intentId||row.context_id!==authority.contextId)throw new Refusal('MANAGED_CORRECTION_MISMATCH');
      base=row.base_id;correction={taskId:row.task_id,revision:row.revision,priorIntentId:row.prior_intent_id,priorArtifactId:row.prior_artifact_id,
        failedEvidenceIds:row.failed_evidence_ids,priorCommit:row.prior_commit,priorTree:row.prior_tree,decisionDigest:row.decision_digest};
    }else{
      const result=await execFileAsync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-C',this.repo,'rev-parse','--verify',`${target}^{commit}`],
        {env:{PATH:'/usr/bin:/bin',HOME:'/nonexistent',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_NO_REPLACE_OBJECTS:'1'},timeout:10000});
      base=result.stdout.trim();
    }
    if(!/^[a-f0-9]{40}$/.test(base))throw new Refusal('MANAGED_BASE_INVALID');
    await this.ledger.tx(async c=>{
      await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,parent.id);
      const owner=(await c.query('SELECT principal_id FROM ac_intents WHERE id=$1 AND context_id=$2 FOR UPDATE',[parent.id,authority.contextId])).rows[0];
      if(!owner)throw new Refusal('INTENT_SCOPE_MISMATCH',403);await this.ledger.authorize(c,owner.principal_id,authority.contextId);
      for(const unit of members){
        const input=ManagedExecutionInput.parse({parentIntentId:parent.id,unitId:unit.id,kind:unit.kind,base,writePaths:unit.writePaths,
          acceptanceRefs:unit.acceptanceRefs,sources:unit.kind==='composition'?sources:unit.sources,...(correction?{correction}:{})});
        await c.query('INSERT INTO ac_managed_delivery_inputs(intent_id,base_id,snapshot,digest) VALUES($1,$2,$3,$4)',[unit.intentId,base,input,digest(input)]);
      }
      if(recipe.mode==='native'){
        const projectId=(await c.query('SELECT project_id FROM ac_contexts WHERE id=$1',[authority.contextId])).rows[0]?.project_id;
        if(!projectId)throw new Refusal('INTENT_SCOPE_MISMATCH',403);
        for(const unit of members){
          if(unit.kind!=='task')continue;
          const child=(await c.query('SELECT command FROM ac_intents WHERE id=$1',[unit.intentId])).rows[0];
          const command=Command.parse(child?.command),payload=command.payload;
          if(payload.workflow!=='engineering-native-v1'||payload.targetRef!==unit.targetRef||payload.qualityRevision!==unit.qualityRevision||digest(payload.writePaths)!==digest(unit.writePaths))throw new Refusal('NATIVE_TASK_INPUT_MISMATCH');
          await refuseCurrentProtectedGate(c,projectId,payload.writePaths);
          const frozen={schemaVersion:1,intentId:unit.intentId,contextId:authority.contextId,base,writePaths:payload.writePaths,qualityRevision:payload.qualityRevision,targetRef:payload.targetRef,messageRef:payload.messageRef,messageDigest:payload.messageDigest};
          await c.query('INSERT INTO ac_native_task_inputs VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[unit.intentId,base,frozen,digest(frozen)]);
          const saved=(await c.query('SELECT base_id,snapshot,digest FROM ac_native_task_inputs WHERE intent_id=$1',[unit.intentId])).rows[0];
          if(!saved||saved.base_id!==base||saved.digest!==digest(frozen)||digest(saved.snapshot)!==saved.digest)throw new Refusal('NATIVE_TASK_INPUT_MISMATCH');
        }
      }
    });
    for(const unit of members)await readManagedInput(this.ledger,unit.intentId);
    const repoRoot=await realpath(this.repo),managedRoot=join(repoRoot,'.ai/cezar/managed');await mkdir(managedRoot,{recursive:true,mode:0o700});
    if(await realpath(managedRoot)!==managedRoot)throw new Refusal('MANAGED_SOURCE_PATH_FORBIDDEN',403);
    const parentDir=join(managedRoot,parent.id);await mkdir(parentDir,{recursive:true,mode:0o700});
    if(await realpath(parentDir)!==parentDir)throw new Refusal('MANAGED_SOURCE_PATH_FORBIDDEN',403);
    for(const unit of members){
      if(unit.kind!=='task')continue;
      const claim=await this.ledger.tx(async c=>{
       await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,parent.id);
       return claimWorktreeWriter(c,{parentIntentId:parent.id,runId:unit.runId,intentId:unit.intentId,epoch:authority.epoch});
      });
      const cwd=join(parentDir,unit.runId);
      const existing=await lstat(cwd).catch(()=>null/* absent → null, the caller handles it */);
      if(existing&&(claim.acquired==='new'||existing.isSymbolicLink()||!existing.isDirectory()))throw new Refusal('WORKTREE_RESIDUE');
      const env={PATH:'/usr/bin:/bin',HOME:'/nonexistent',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_NO_REPLACE_OBJECTS:'1'};
      if(!existing){
       await mkdir(cwd,{mode:0o700});
       await execFileAsync('/usr/bin/git',['-c','core.hooksPath=/dev/null','clone','--no-local','--no-hardlinks','--',repoRoot,cwd],{env,timeout:30000});
       await execFileAsync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-C',cwd,'checkout','--detach',base],{env,timeout:10000});
      }
      if(correction){
        await execFileAsync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-C',cwd,'fetch','--no-tags',repoRoot,correction.priorCommit],{env,timeout:10000});
        await execFileAsync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-C',cwd,'update-ref','refs/agent-control/correction-source',correction.priorCommit],{env,timeout:10000});
      }
      if(await realpath(cwd)!==cwd)throw new Refusal('MANAGED_SOURCE_PATH_FORBIDDEN',403);
      await this.ledger.tx(async c=>{await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,parent.id);});
    }
  }
  /** A disk gate admits new writes, never suppresses an authenticated completed
   * result replay. The actual runner still validates its durable receipt and
   * artifact identity; no uncertain effect is converted to completed here. */
  private async canReplayWithoutDiskAdmission(intent:Intent,authority:Authority,nodeId:string){
    if(nodeId==='implement'){
      const saved=await this.ledger.pool.query(`SELECT 1 FROM ac_operations o JOIN ac_capacity_grants g ON g.id=o.grant_id
        WHERE o.id=$1 AND o.intent_id=$2 AND o.state='completed' AND g.state='released'`,[intent.operation_id,intent.id]);
      return Boolean(saved.rowCount);
    }
    const sessionId=this.store.getRun(intent.run_id)?.steps.find(step=>step.id===nodeId)?.sessionId;
    return Boolean(sessionId&&this.engineering&&await this.engineering.canReplayCompleted(intent,authority,nodeId,sessionId));
  }
  private async refreshSchedulerBudget(){
    if(this.budgetRefresh)return this.budgetRefresh;
    if(Date.now()-this.budgetRefreshAt<1000)return;
    this.budgetRefresh=this.semaphore.refresh();
    try{await this.budgetRefresh;this.budgetRefreshAt=Date.now();}finally{this.budgetRefresh=undefined;}
  }
  async reconcileCancellations(authority:Authority,principal?:string){
    if(!this.running||!this.lock)throw new Refusal('RUNTIME_NOT_AUTHORIZED');
    const service=new Cancellations(this.ledger),history=new ReconciliationHistory(this.ledger),reconciliationErrors:unknown[]=[];
    const phase=async(name:string,work:()=>Promise<unknown>)=>{try{await work();}catch(error){reconciliationErrors.push(new Error(name,{cause:error}));}};
    // Pre-journal resource waits must be neutralized before cancellation can
    // return their grants. Each supervisor fences and pages its own state root.
    const resourceSupervisors=[...this.nativePlanning,...this.nativeExecutions,...(this.engineering?.options.nativeQa?[this.engineering.options.nativeQa]:[])];
    for(const supervisor of resourceSupervisors)await phase('NATIVE_RESOURCE_RECONCILIATION_FAILED',async()=>{
      if(!principal)throw new Refusal('NATIVE_RESOURCE_PRINCIPAL_REQUIRED');
      await supervisor.reconcileResourceAdmissions(principal,authority);
    });
    await phase('CANCELLATION_STATE_RECONCILIATION_FAILED',()=>service.reconcile(authority,runId=>{this.manager.cancel(runId);}));
    if(this.engineering)await phase('INTEGRATION_RECONCILIATION_FAILED',()=>history.run(authority,'integration','ac_intents',async (ids,retain)=>{
      const canceled=(await this.ledger.pool.query<Intent>(`SELECT i.* FROM ac_intents i JOIN ac_plan_cancellations k ON k.intent_id=i.id
        WHERE i.context_id=$1 AND i.id=ANY($2::uuid[]) AND k.state='requested'`,[authority.contextId,ids])).rows;
      retain(canceled.map(row=>row.id));
      for(const intent of canceled)await phase(`INTEGRATION_RECONCILIATION_FAILED: ${intent.id}`,()=>this.engineering!.reconcileIntegrationResult(intent,authority));
      await service.reconcile(authority,runId=>{this.manager.cancel(runId);});
    }));
    if(this.isolated){
      await phase('SANDBOX_CANCELLATION_RECONCILIATION_FAILED',()=>service.reconcileSandbox(authority,this.isolated!.client));
      await phase('SANDBOX_TERMINAL_RECONCILIATION_FAILED',()=>history.run(authority,'sandbox-terminal','ac_intents',async (ids,retain)=>{
      // Terminal parents are excluded from normal graph replay, but their
      // previously launched children still need physical reconciliation.
      const terminalChildren=(await this.ledger.pool.query<Intent>(`SELECT i.* FROM ac_intents i
        JOIN ac_intents p ON p.id=i.parent_intent_id JOIN ac_execution_launches l ON l.operation_id=i.operation_id
        JOIN ac_sandbox_jobs j ON j.id=i.operation_id
        WHERE i.context_id=$1 AND i.id=ANY($2::uuid[]) AND (i.state IN ('failed','canceled') OR p.state IN ('failed','canceled') OR j.state='failed')
        ORDER BY i.created_at,i.id`,[authority.contextId,ids])).rows;
      const pendingTerminal=new Set(terminalChildren.map(row=>row.id));retain([...pendingTerminal]);
      for(const child of terminalChildren){try{const bound=await readManagedUnit(this.ledger,child);
        if(bound?.unit.kind==='task'){const outcome=await this.isolated!.reconcileManagedTask(child,authority,bound.unit);
          if(outcome!=='uncertain'){pendingTerminal.delete(child.id);retain([...pendingTerminal]);}}
      }catch(error){reconciliationErrors.push(new Error(`SANDBOX_JOB_RECONCILIATION_FAILED: ${child.id}`,{cause:error}));}}
      }));
      await phase('CANCELLATION_STATE_RECONCILIATION_FAILED',()=>service.reconcile(authority,runId=>{this.manager.cancel(runId);}));
    }
    if(this.engineering?.options.nativeQa)await phase('NATIVE_QA_RECONCILIATION_FAILED',async()=>{
      if(!principal)throw new Refusal('NATIVE_QA_PRINCIPAL_REQUIRED');
      await this.engineering!.options.nativeQa!.reconcileContext(principal,authority);
      await service.reconcile(authority,runId=>{this.manager.cancel(runId);});
    });
    if(this.nativePlanning.length)await phase('PLANNING_RECONCILIATION_FAILED',()=>history.run(authority,'planning','ac_semantic_planning_calls',async (ids,retain)=>{
      if(!principal)throw new Refusal('PLANNING_PRINCIPAL_REQUIRED');
      const calls=(await this.ledger.pool.query(`SELECT s.id FROM ac_semantic_planning_calls s
        JOIN ac_plan_cancellations x ON x.intent_id=s.intent_id AND x.context_id=s.context_id
        JOIN ac_native_planning_jobs j ON j.id=s.id WHERE s.context_id=$1 AND s.id=ANY($2::uuid[]) AND x.state='requested' AND s.state='uncertain'
        ORDER BY s.created_at,s.id`,[authority.contextId,ids])).rows;
      retain(calls.map(row=>row.id));
      for(const call of calls)for(const supervisor of this.nativePlanning)await phase(`PLANNING_JOB_RECONCILIATION_FAILED: ${call.id}`,()=>supervisor.reconcileCancellation(principal,authority,call.id));
      await service.reconcile(authority,runId=>{this.manager.cancel(runId);});
    }));
    if(this.nativeExecutions.length)await phase('NATIVE_EXECUTION_RECONCILIATION_FAILED',()=>history.run(authority,'native-execution','ac_native_execution_jobs',async (ids,retain)=>{
      if(!principal)throw new Refusal('NATIVE_EXECUTION_PRINCIPAL_REQUIRED');
      const jobs=(await this.ledger.pool.query(`SELECT j.id,j.role,j.account_id,j.executor_digest,j.key_fingerprint,x.state cancellation_state FROM ac_native_execution_jobs j
        JOIN ac_intents i ON i.id=j.intent_id AND i.context_id=j.context_id
        JOIN ac_contexts cx ON cx.id=j.context_id AND NOT cx.archived
        LEFT JOIN ac_plan_cancellations x ON x.intent_id=j.intent_id AND x.context_id=j.context_id
        WHERE j.context_id=$1 AND j.id=ANY($2::uuid[]) AND i.principal_id=$3 AND cx.project_id=$4
         AND EXISTS(SELECT 1 FROM ac_memberships m WHERE m.project_id=cx.project_id AND m.principal_id=i.principal_id AND m.role<>'viewer')
         AND (j.state IN ('uncertain','running') OR x.state='requested' OR
         (j.state='completed' AND j.role='programmer' AND j.receipt->'payload'->'artifact'->>'commit' IS NOT NULL AND
          NOT EXISTS(SELECT 1 FROM ac_artifacts a WHERE a.intent_id=j.intent_id AND a.commit_id=j.receipt->'payload'->'artifact'->>'commit')) OR
         (j.state='completed' AND j.role IN ('reviewer','judge') AND EXISTS(SELECT 1 FROM ac_stage_operations s WHERE s.id=j.id AND (s.state<>'completed' OR (s.receipt->'verification' IS NOT NULL AND NOT EXISTS(SELECT 1 FROM ac_verification_evidence e WHERE e.session_id=j.session_id))))) OR
         (j.state IN ('completed','failed') AND ((j.role IN ('reviewer','judge') AND (j.state='failed' OR EXISTS(SELECT 1 FROM ac_verification_evidence e WHERE e.session_id=j.session_id) OR EXISTS(SELECT 1 FROM ac_stage_operations s WHERE s.id=j.id AND s.state='completed' AND (s.receipt->>'cancellation'='true' OR s.receipt->>'invalidVerdict'='true')))) OR (j.role='programmer' AND EXISTS(SELECT 1 FROM ac_operations o WHERE o.id=j.id AND i.parent_intent_id IS NULL AND o.state='completed'))) AND NOT EXISTS(SELECT 1 FROM ac_native_terminal_retirements t WHERE t.job_id=j.id AND t.state='removed')) OR
         (j.state IN ('completed','failed') AND j.role='programmer' AND EXISTS(SELECT 1 FROM ac_worktree_writers w JOIN ac_operations o ON o.id=j.id WHERE w.parent_intent_id=i.parent_intent_id AND w.run_id=i.run_id AND w.state='held' AND (j.state='failed' OR o.receipt->>'cancellation'='true'))))
        ORDER BY j.created_at,j.id`,[authority.contextId,ids,principal,this.projectId])).rows;
      retain(jobs.map(row=>row.id));
      for(const job of jobs){
        try{
        const supervisor=this.nativeExecutions.find(s=>s.supportsAccount(job.account_id)&&s.executorDigest===job.executor_digest&&s.keyFingerprint===job.key_fingerprint);
        if(!supervisor)throw new Refusal('NATIVE_EXECUTION_SUPERVISOR_UNAVAILABLE');
        await this.ledger.heartbeat(authority);
        if(job.cancellation_state==='requested')await supervisor.reconcileCancellation(principal,authority,job.id);
        else{
          const outcome=await supervisor.reconcileRegistered(principal,authority,job.id);
          if(outcome.state==='completed'&&job.role==='programmer'&&'artifact' in outcome&&outcome.artifact){
            if(!this.engineering)throw new Refusal('NATIVE_ARTIFACT_REGISTRY_UNAVAILABLE');
            await supervisor.registerArtifact(principal,authority,job.id,this.engineering.options.quality);
          }else if(outcome.state==='completed'&&['reviewer','judge'].includes(job.role)&&!job.cancellation_state){
            const verifier=this.engineering?.options.nativeVerification;if(!verifier)throw new Refusal('NATIVE_VERIFICATION_EXECUTOR_REQUIRED');
            await verifier.record(principal,authority,job.id);
          }
        }
        const terminalRetirement=(await this.ledger.pool.query(`SELECT 1 FROM ac_native_execution_jobs j
          JOIN ac_intents i ON i.id=j.intent_id AND i.context_id=j.context_id LEFT JOIN ac_native_terminal_retirements t ON t.job_id=j.id
          WHERE j.id=$1 AND j.context_id=$2 AND i.principal_id=$3 AND j.state IN ('completed','failed') AND (t.state IS DISTINCT FROM 'removed') AND
           ((j.role='programmer' AND i.parent_intent_id IS NULL AND EXISTS(SELECT 1 FROM ac_operations o WHERE o.id=j.id AND o.state='completed')) OR
            (j.role IN ('reviewer','judge') AND (j.state='failed' OR EXISTS(SELECT 1 FROM ac_verification_evidence e WHERE e.session_id=j.session_id) OR EXISTS(SELECT 1 FROM ac_stage_operations s WHERE s.id=j.id AND s.state='completed' AND (s.receipt->>'cancellation'='true' OR s.receipt->>'invalidVerdict'='true')))))`,[job.id,authority.contextId,principal])).rowCount;
        if(terminalRetirement)await supervisor.retireTerminal(principal,authority,job.id);
        if(job.role==='programmer'){
          const terminal=(await this.ledger.pool.query(`SELECT 1 FROM ac_native_execution_jobs j JOIN ac_operations o ON o.id=j.id
            JOIN ac_intents i ON i.id=j.intent_id JOIN ac_worktree_writers w ON w.parent_intent_id=i.parent_intent_id AND w.run_id=i.run_id
            WHERE j.id=$1 AND j.state IN ('completed','failed') AND o.state='completed' AND w.state='held'
             AND (j.state='failed' OR o.receipt->>'cancellation'='true')`,[job.id])).rowCount;
          if(terminal)await supervisor.retireManagedWriter(principal,authority,job.id);
        }
        }catch(error){reconciliationErrors.push(new Error(`NATIVE_JOB_RECONCILIATION_FAILED: ${job.id}`,{cause:error}));}
      }
      await service.reconcile(authority,runId=>{this.manager.cancel(runId);});
    }));
    if(this.remote)await phase('REMOTE_CANCELLATION_RECONCILIATION_FAILED',async()=>{
      if(!principal)throw new Refusal('REMOTE_PRINCIPAL_REQUIRED');
        await this.remote!.reconcileCancellationRequests(principal,authority);
        await service.reconcile(authority,runId=>{this.manager.cancel(runId);});
    });
    if(reconciliationErrors.length){
      // Only identifiers and codes: the cause names the failing job without any payload.
      const describe=(value:unknown,depth=0):string=>value instanceof Refusal?value.code:value instanceof AggregateError&&depth<3?value.message+'['+value.errors.map(inner=>describe(inner,depth+1)).join('; ')+']':value instanceof Error?value.name+': '+value.message.slice(0,200)+((value as Error&{cause?:unknown}).cause&&depth<3?' <- '+describe((value as Error&{cause?:unknown}).cause,depth+1):''):String(value).slice(0,200);
      for(const item of reconciliationErrors as Error[]){const cause=(item as Error&{cause?:unknown}).cause;console.error('RECONCILIATION_FAILED',item.message,describe(cause));}
      throw new AggregateError(reconciliationErrors,'CANCELLATION_RECONCILIATION_FAILED');
    }
  }
  /** Read an already persisted run while admission is paused. This cannot start a run. */
  async observe(intent:Intent,authority:Authority){
    return this.ledger.tx(async c=>{
      await this.ledger.fence(c,authority,true);
      const row=(await c.query(`SELECT i.context_id,i.run_id,i.operation_id,i.plan_revision,i.command,x.project_id
        FROM ac_intents i JOIN ac_contexts x ON x.id=i.context_id WHERE i.id=$1`,[intent.id])).rows[0];
      if(!row||row.context_id!==authority.contextId||row.context_id!==intent.context_id||row.run_id!==intent.run_id||
         row.operation_id!==intent.operation_id||row.plan_revision!==intent.plan_revision||row.project_id!==this.projectId||
         digest(row.command)!==digest(intent.command))throw new Refusal('INTENT_IDENTITY_MISMATCH',403);
      const run=this.store.getRun(intent.run_id);
      if(intent.command.payload.workflow==='managed-synthetic-v1'&&run?.status==='done'){
        const recipe=await readManagedRecipe(this.ledger,intent.id);
        if(digest(run.workflowDef)!==digest(recipe.workflow))throw new Refusal('FROZEN_PLAN_MISMATCH');
        const children=(await c.query(`SELECT i.id,i.parent_unit_id,o.id operation_id,o.state,o.receipt,o.grant_id,o.handle,o.native_session_id FROM ac_intents i
          JOIN ac_operations o ON o.intent_id=i.id WHERE i.parent_intent_id=$1 AND i.context_id=$2 ORDER BY i.parent_unit_id`,
          [intent.id,authority.contextId])).rows;
        if(children.length!==recipe.units.length||children.some(child=>{
          const unit=recipe.units.find(item=>item.id===child.parent_unit_id&&item.intentId===child.id&&item.operationId===child.operation_id);
          if(recipe.schemaVersion>=2&&child.state==='registered'&&!child.grant_id&&!child.handle&&!child.native_session_id&&!child.receipt)return !unit;
          const receipt=recipe.mode==='native'&&unit?.kind==='task'?NativeTaskReceipt.safeParse(child.receipt):SyntheticReceipt.safeParse(child.receipt);
          return !unit||child.state!=='completed'||!receipt.success||receipt.data.operationId!==child.operation_id;
        }))throw new Refusal('MANAGED_AGGREGATE_INCOMPLETE');
        let selectedIds:Set<string>|undefined;
        if(recipe.schemaVersion>=2){
          if(!this.engineering)throw new Refusal('ENGINEERING_NOT_CONFIGURED');selectedIds=new Set();
          const unused=children.filter(child=>child.state==='registered').map(child=>child.id);
          if(unused.length&&(await c.query(`SELECT 1 WHERE EXISTS(SELECT 1 FROM ac_capacity_grants WHERE intent_id=ANY($1::uuid[])) OR
            EXISTS(SELECT 1 FROM ac_stage_operations WHERE intent_id=ANY($1::uuid[])) OR
            EXISTS(SELECT 1 FROM ac_sandbox_jobs j JOIN ac_operations o ON o.id=j.id WHERE o.intent_id=ANY($1::uuid[]))`,[unused])).rowCount)
            throw new Refusal('MANAGED_AGGREGATE_INCOMPLETE');
          const tasks=recipe.units.filter(unit=>unit.kind==='task'&&unit.correctionRevision===0);
          for(const task of tasks){
            const selection=(await c.query('SELECT * FROM ac_managed_task_selections WHERE parent_intent_id=$1 AND task_id=$2',[intent.id,task.taskId])).rows[0];
            if(!selection||selection.context_id!==authority.contextId||selection.selection_digest!==digest({parentIntentId:intent.id,contextId:selection.context_id,
              taskId:selection.task_id,selectedIntentId:selection.selected_intent_id,artifactId:selection.artifact_id,managerEpoch:Number(selection.manager_epoch)}))
              throw new Refusal('MANAGED_AGGREGATE_INCOMPLETE');
            const unit=recipe.units.find(item=>item.intentId===selection.selected_intent_id&&item.taskId===task.taskId);
            const artifact=await this.engineering.options.quality.assertReady(c,selection.artifact_id,authority);
            if(!unit||artifact.intent_id!==unit.intentId)throw new Refusal('MANAGED_AGGREGATE_INCOMPLETE');selectedIds.add(unit.id);
          }
          for(const child of children.filter(value=>value.state==='completed')){
            const unit=recipe.units.find(item=>item.id===child.parent_unit_id)!;
            if(unit.kind==='composition'||selectedIds.has(unit.id))continue;
            const decision=(await c.query('SELECT * FROM ac_managed_correction_decisions WHERE parent_intent_id=$1 AND prior_intent_id=$2',[intent.id,child.id])).rows[0];
            const next=recipe.units.find(item=>item.intentId===decision?.next_intent_id);
            if(!decision||decision.context_id!==authority.contextId||decision.task_id!==unit.taskId||
              decision.revision!==(unit.correctionRevision??0)+1||!next||next.taskId!==unit.taskId||next.correctionRevision!==decision.revision||
              Number(decision.manager_epoch)>authority.epoch||decision.decision_digest!==digest({parentIntentId:intent.id,contextId:decision.context_id,
               taskId:decision.task_id,revision:decision.revision,priorIntentId:decision.prior_intent_id,priorArtifactId:decision.prior_artifact_id,
               failedEvidenceIds:decision.failed_evidence_ids,priorCommit:decision.prior_commit,priorTree:decision.prior_tree,baseId:decision.base_id,
               nextIntentId:decision.next_intent_id,managerEpoch:Number(decision.manager_epoch)}))throw new Refusal('MANAGED_AGGREGATE_INCOMPLETE');
            const rejected=await this.engineering.options.quality.assertCorrectionFailures(c,decision.prior_artifact_id,decision.failed_evidence_ids,authority);
            if(rejected.intent_id!==unit.intentId||rejected.commit_id!==decision.prior_commit||rejected.tree_id!==decision.prior_tree||rejected.base_id!==decision.base_id)
              throw new Refusal('MANAGED_AGGREGATE_INCOMPLETE');
          }
        }
        for(const unitId of new Set(Object.values(recipe.bindings).filter(binding=>binding.phase==='integrate'&&
          (!selectedIds||selectedIds.has(binding.unitId)||recipe.units.find(unit=>unit.id===binding.unitId)?.kind==='composition')).map(binding=>binding.unitId))){
          const child=children.find(value=>value.parent_unit_id===unitId);if(!child)throw new Refusal('MANAGED_AGGREGATE_INCOMPLETE');
          const integrated=(await c.query(`WITH RECURSIVE lineage(artifact_id) AS (
              SELECT id FROM ac_artifacts WHERE intent_id=$1 AND commit_id=$2 AND tree_id=$3 AND base_id=$4
              UNION ALL
              SELECT r.artifact_id FROM ac_artifact_rebases r JOIN lineage l ON l.artifact_id=r.source_artifact_id
              WHERE r.intent_id=$1 AND r.target_ref=$5
            )
            SELECT 1 FROM lineage l JOIN ac_integration_intents t ON t.artifact_id=l.artifact_id
            WHERE t.target_ref=$5 AND t.state='integrated' LIMIT 1`,
            [child.id,child.receipt.commit,child.receipt.tree,child.receipt.base,recipe.targetRef])).rowCount;
          if(!integrated)throw new Refusal('MANAGED_AGGREGATE_INCOMPLETE');
        }
        const receipt={kind:'managed-aggregate-v1',recipeDigest:digest(recipe),children:children.filter(child=>child.state==='completed').map(child=>({intentId:child.id,unitId:child.parent_unit_id,receiptDigest:digest(child.receipt)}))};
        const updated=await c.query("UPDATE ac_operations SET state='completed',receipt=$2,manager_epoch=$3 WHERE id=$1 AND state='registered' AND grant_id IS NULL RETURNING id",
          [intent.operation_id,receipt,authority.epoch]);
        if(!updated.rowCount){const existing=(await c.query('SELECT state,receipt FROM ac_operations WHERE id=$1',[intent.operation_id])).rows[0];
          if(existing?.state!=='completed'||digest(existing.receipt)!==digest(receipt))throw new Refusal('MANAGED_AGGREGATE_MISMATCH');}
      }
      return run;
    });
  }
  /** Reconcile a previous isolated launch in the original Cezar worktree.
   * No native run is restarted and no new worker is launched by this method. */
  async reconcileIsolated(intent:Intent,authority:Authority){
    if(!this.running||!this.lock||!this.isolated)throw new Refusal('ISOLATED_RECOVERY_NOT_CONFIGURED');
    const run=this.store.getRun(intent.run_id);
    if(!run?.worktreePath)throw new Refusal('RECOVERY_WORKTREE_MISSING');
    const root=await realpath(join(this.repo,'.ai/cezar/worktrees'));
    const worktree=await realpath(run.worktreePath);
    if(!worktree.startsWith(root+sep))throw new Refusal('RECOVERY_WORKTREE_FORBIDDEN',403);
    return this.isolated.reconcileExisting(intent,authority,worktree);
  }
  private async resumeManagedRecord(intent:Intent,authority:Authority,system:boolean){
    const run=this.store.getRun(intent.run_id);
    if(!run?.workflowDef||!run.graphState?.cursor)return false;
    const permit={intentId:intent.id,epoch:authority.epoch,stateDigest:recoveryStateDigest(run)};
    this.managedRecoveryPermits.set(run.id,permit);
    try{return await this.invocation.run({intent,authority},()=>system?this.manager.resumeConfirmedGraphNode(run.id):this.manager.resumeConfirmedNode(run.id));}
    finally{this.managedRecoveryPermits.delete(run.id);}
  }
  /** A parked record whose graph walk never began re-enters the queue, the way a queued run does at restart. The walk
   * persists its cursor before the first node's admission, so a record without a cursor, with every step pending and
   * no session, ran no node and launched no effect; its first node still passes awaitNodeAdmission (capacity). */
  /** 'other' when the record is not a parked one without a cursor; 'uncertain' when it has no cursor but a step
   * that left pending (or a session), so it is not provably unstarted. */
  private unstartedShape(run:ReturnType<RunStore['getRun']>):'unstarted'|'uncertain'|'other'{
    if(!run?.workflowDef||run.status!=='waiting'||run.error!==MANAGED_PARKED||run.askParked||run.attentionRequest||run.graphState?.cursor)return 'other';
    return run.steps.every(step=>step.status==='pending'&&!step.sessionId)?'unstarted':'uncertain';
  }
  private async requeueUnstartedRecord(intent:Intent,authority:Authority){
    const shape=this.unstartedShape(this.store.getRun(intent.run_id));
    if(shape==='other')return false;
    // Not provably unstarted: the plan is refused for itself rather than re-run or left waiting forever.
    if(shape==='uncertain')throw new Refusal('MANAGED_RECOVERY_UNSTARTED_UNCERTAIN');
    if(this.manager.isActive(intent.run_id))return false;
    const permitted=await this.ledger.tx(async c=>{
      await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
      const row=(await c.query('SELECT principal_id,context_id,run_id,operation_id,command FROM ac_intents WHERE id=$1',[intent.id])).rows[0];
      if(!row||row.context_id!==authority.contextId||row.run_id!==intent.run_id||row.operation_id!==intent.operation_id||
        digest(row.command)!==digest(intent.command))return false;
      await this.ledger.authorize(c,row.principal_id,authority.contextId);return true;
    });
    // The store may have moved while the ledger was checked.
    if(!permitted||this.unstartedShape(this.store.getRun(intent.run_id))!=='unstarted'||this.manager.isActive(intent.run_id))return false;
    this.store.updateRun(intent.run_id,{status:'queued',error:undefined,currentStepId:undefined,startedAt:undefined,finishedAt:undefined,activity:undefined});
    this.store.flush({throwOnError:true});
    // The engine's own queue watchdog re-adopts a queued record it does not hold; run it now instead of in a minute.
    await this.manager.rescueStalledQueue();
    return true;
  }
  /** True when no unit of a launch left a durable trace: operation still registered without grant or session, and
   * no capacity grant, frozen input, launch, sandbox or native job. */
  private async launchHasNoEffect(recipe:ManagedRecipe,ids:string[]){
    for(const id of ids){
      const unit=recipe.units.find(value=>value.id===id);if(!unit)return false;
      const row=(await this.ledger.pool.query(`SELECT o.state='registered' AND o.grant_id IS NULL AND o.handle IS NULL AND o.receipt IS NULL AND o.native_session_id IS NULL
        AND NOT EXISTS(SELECT 1 FROM ac_capacity_grants WHERE intent_id=$1)
        AND NOT EXISTS(SELECT 1 FROM ac_managed_delivery_inputs WHERE intent_id=$1)
        AND NOT EXISTS(SELECT 1 FROM ac_execution_launches WHERE operation_id=$2)
        AND NOT EXISTS(SELECT 1 FROM ac_sandbox_jobs WHERE id=$2)
        AND NOT EXISTS(SELECT 1 FROM ac_native_execution_jobs WHERE id=$2) AS clean
        FROM ac_operations o WHERE o.id=$2 AND o.intent_id=$1`,[unit.intentId,unit.operationId])).rows[0];
      if(row?.clean!==true)return false;
    }
    return true;
  }
  private async adoptUnstartedManagedOperation(intent:Intent,authority:Authority){
    await this.ledger.tx(async c=>{
      await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
      const row=(await c.query(`SELECT i.principal_id,o.* FROM ac_intents i JOIN ac_operations o ON o.intent_id=i.id
        WHERE i.id=$1 AND i.context_id=$2 AND i.parent_intent_id IS NOT NULL AND o.id=$3 FOR UPDATE OF o`,
        [intent.id,authority.contextId,intent.operation_id])).rows[0];
      if(!row)throw new Refusal('MANAGED_RECOVERY_IDENTITY_MISMATCH');
      await this.ledger.authorize(c,row.principal_id,authority.contextId);
      if(Number(row.manager_epoch)===authority.epoch||row.state==='completed')return;
      if(Number(row.manager_epoch)>authority.epoch||row.state!=='registered'||row.grant_id||row.handle||row.receipt||row.native_session_id)
        throw new Refusal('OPERATION_RECONCILIATION_REQUIRED');
      const advice=(await c.query("SELECT grant_id FROM ac_specialist_advice WHERE intent_id=$1 AND state='completed'",[intent.id])).rows[0];
      if(advice){if(!this.engineering)throw new Refusal('OPERATION_RECONCILIATION_REQUIRED');
        await this.engineering.assertSpecialistApproved(c,intent.id,authority);}
      const evidence=(await c.query(`SELECT EXISTS(SELECT 1 FROM ac_capacity_grants WHERE intent_id=$1 AND id IS DISTINCT FROM $3::uuid) OR
        EXISTS(SELECT 1 FROM ac_execution_launches WHERE operation_id=$2) OR
        EXISTS(SELECT 1 FROM ac_sandbox_jobs WHERE id=$2) OR
        EXISTS(SELECT 1 FROM ac_stage_operations WHERE intent_id=$1) OR
        EXISTS(SELECT 1 FROM ac_managed_composition_sources WHERE intent_id=$1) OR
        EXISTS(SELECT 1 FROM ac_remote_operations WHERE intent_id=$1) AS found`,[intent.id,intent.operation_id,advice?.grant_id??null])).rows[0];
      if(evidence.found)throw new Refusal('OPERATION_RECONCILIATION_REQUIRED');
      await c.query('UPDATE ac_operations SET manager_epoch=$2 WHERE id=$1',[intent.operation_id,authority.epoch]);
      await c.query("INSERT INTO ac_audit(context_id,kind,detail) VALUES($1,'managed.operation_adopted',$2)",
        [authority.contextId,{intentId:intent.id,operationId:intent.operation_id,previousEpoch:Number(row.manager_epoch),epoch:authority.epoch,proof:advice?'no-writer-launch-or-grant; advice-verified':'no-launch-or-grant'}]);
    });
  }
  /** The units of the launch at the parent's cursor. Every unit is visited (a fork does not stop at its first
   * sibling): a parked one is prepared and resumed, a done one is checked, and one that is running, queued or in the
   * capacity queue is left alone, so its preparation (and execution attempt) is not redone on every pass. A failed or
   * canceled unit, or an identity mismatch, refuses this plan only, after the siblings were handled.
   * Returns true when every unit is done and the parent may replay the launch. */
  private async recoverLaunchedUnits(recipe:ManagedRecipe,ids:string[],authority:Authority,native:boolean){
    let done=true,refusal:Refusal|undefined;
    // Unstarted units are queued again only once every sibling was checked: no work is paid inside a refused plan.
    const unstarted:Intent[]=[];
    for(const id of ids){
      const unit=recipe.units.find(value=>value.id===id)!;
      const child=this.store.getRun(unit.runId);
      const intent=child?(await this.ledger.pool.query<Intent>('SELECT * FROM ac_intents WHERE id=$1',[unit.intentId])).rows[0]:undefined;
      // A unit that left the store (or the ledger) cannot be checked: the plan is refused, never left silently waiting.
      if(!child||!intent){refusal??=new Refusal('MANAGED_RECOVERY_IDENTITY_MISMATCH');done=false;continue;}
      if(['failed','canceled','cancelled'].includes(child.status)){refusal??=new Refusal('MANAGED_RECOVERY_UNIT_FAILED');done=false;continue;}
      const parked=child.status==='waiting'&&child.error===MANAGED_PARKED;
      if(child.status!=='done'&&!parked){done=false;continue;}
      const session=child.steps.find(step=>step.id==='task')?.sessionId;
      const operation=(await this.ledger.pool.query('SELECT state,native_session_id FROM ac_operations WHERE id=$1 AND intent_id=$2',[unit.operationId,intent.id])).rows[0];
      if(!operation){refusal??=new Refusal('MANAGED_RECOVERY_SESSION_MISMATCH');done=false;continue;}
      if(!session||operation.native_session_id!==session){
        // An unstarted native operation has no native session yet, and its child step none either (it never
        // left the admission wait). Only the subsequent fenced preparation can establish that no job or launch
        // exists and adopt it; every other mismatch remains an error.
        if(!native||unit.kind!=='task'||operation.state!=='registered'||operation.native_session_id!==null||
           (await this.ledger.pool.query('SELECT 1 FROM ac_native_execution_jobs WHERE id=$1',[unit.operationId])).rowCount){
          refusal??=new Refusal('MANAGED_RECOVERY_SESSION_MISMATCH');done=false;continue;}
      }
      let ready:boolean;
      if(unit.kind==='composition')ready=await this.engineering!.replayManagedComposition(intent,authority,unit);
      else if(native)ready=await this.nativeImplementation!.prepareRecovery(intent,authority);
      else ready=await this.isolated!.reconcileManagedTask(intent,authority,unit)==='completed';
      if(!ready){done=false;continue;}
      if(parked){
        done=false;
        if(child.graphState?.cursor==='task')await this.resumeManagedRecord(intent,authority,false);
        // A unit that never began its walk (queued when the gateway stopped) is queued again, never left parked.
        else if(!child.graphState?.cursor){
          if(this.unstartedShape(child)==='uncertain')refusal??=new Refusal('MANAGED_RECOVERY_UNSTARTED_UNCERTAIN');
          else unstarted.push(intent);
        }
      }
    }
    if(refusal)throw refusal;
    for(const intent of unstarted)await this.requeueUnstartedRecord(intent,authority);
    return done;
  }
  private async recoverManagedGraph(parent:Intent,authority:Authority){
    const recipe=await readManagedRecipe(this.ledger,parent.id);
    const native=recipe.mode==='native';
    if(native){if(!this.nativeImplementation||!this.engineering)return;}
    else if(!this.isolated||!this.engineering)return;
    const run=this.store.getRun(parent.run_id);if(!run?.workflowDef)return;
    if(recipe.schemaVersion===3&&!syntheticSpecialistAdviceAuthorized(this.ledger))return;
    if(recipe.mode!=='native'&&recipe.units.some(unit=>(unit.correctionRevision??0)>0)&&!syntheticManagedCorrectionsAuthorized(this.ledger))return;
    await this.ledger.tx(async c=>{
      await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,parent.id);
      const row=(await c.query(`SELECT i.principal_id,i.context_id,i.run_id,i.command,i.operation_id,f.digest,x.project_id
        FROM ac_intents i JOIN ac_frozen_plans f ON f.intent_id=i.id JOIN ac_contexts x ON x.id=i.context_id WHERE i.id=$1`,[parent.id])).rows[0];
      if(!row||row.context_id!==authority.contextId||row.run_id!==run.id||row.operation_id!==parent.operation_id||row.project_id!==this.projectId||
         digest(row.command)!==digest(parent.command)||row.digest!==digest(recipe.workflow)||digest(run.workflowDef)!==row.digest)
        throw new Refusal('MANAGED_RECOVERY_IDENTITY_MISMATCH');
      await this.ledger.authorize(c,row.principal_id,authority.contextId);
    });
    const used=new Set<string>();
    for(const unit of recipe.units){
      const child=this.store.getRun(unit.runId);if(!child)continue;
      if(child.dispatch?.parentRunId!==run.id||child.dispatch.rootRunId!==run.id)throw new Refusal('MANAGED_RECOVERY_IDENTITY_MISMATCH');
      const launch=Object.entries(recipe.launches).find(([,ids])=>ids.includes(unit.id));
      const workflow={name:(launch?.[1].length??0)>1?'(fork branch)':'(planned)',source:'built-in',steps:[{id:'task',name:unit.id,prompt:'{{task}}'}]};
      if(!launch||!child.workflowDef||digest(child.workflowDef)!==digest(workflow))throw new Refusal('MANAGED_RECOVERY_IDENTITY_MISMATCH');
      const output=run.graphState?.outputs?.[launch[0]],raw=launch[1].length>1?output?.runIds:output?.runId;
      const persisted=typeof raw==='string'?(launch[1].length>1?raw.split(','):[raw]):[];
      // A unit run the parent never recorded (a launch persisted only in part, or an orphan) is not repaired: the
      // parked plan cannot progress, so it is refused for itself instead of waiting forever.
      if(persisted[launch[1].indexOf(unit.id)]!==unit.runId)throw new Refusal('MANAGED_RECOVERY_PARTIAL_LAUNCH');
      const intent=(await this.ledger.pool.query<Intent>('SELECT * FROM ac_intents WHERE id=$1',[unit.intentId])).rows[0];
      if(!intent||!await readManagedUnit(this.ledger,intent))throw new Refusal('MANAGED_RECOVERY_IDENTITY_MISMATCH');
      used.add(unit.id);this.authorities.set(unit.runId,authority);
    }
    this.managedPlans.set(run.id,{recipe,used});this.authorities.set(run.id,authority);
    const cursor=run.graphState?.cursor;
    // A plan queued when the gateway stopped never began its walk (no unit run exists, checked above).
    if(!cursor){if(used.size)throw new Refusal('MANAGED_RECOVERY_PARTIAL_LAUNCH');await this.requeueUnstartedRecord(parent,authority);return;}
    const ids=recipe.launches[cursor];
    if(ids){
      const output=run.graphState?.outputs?.[cursor];
      const raw=ids.length>1?output?.runIds:output?.runId;
      const saved=typeof raw==='string'?(ids.length>1?raw.split(','):[raw]):[];
      const expected=ids.map(id=>recipe.units.find(unit=>unit.id===id)?.runId);
      if(saved.length!==expected.length||saved.some((id,index)=>!id||id!==expected[index])){
        // A partially persisted fork or orphan is not repaired; the plan is refused for itself, never left waiting.
        if(used.size||saved.length)throw new Refusal('MANAGED_RECOVERY_PARTIAL_LAUNCH');
        // The walk persists the cursor before the node's admission and the outputs only after creating the units, so
        // no output and no unit run means the launch never happened (a pause, a closed admission or low disk before a
        // restart). It is walked again only when the ledger shows no effect of any of its units; else it stays parked.
        if(!await this.launchHasNoEffect(recipe,ids))return;
        await this.resumeManagedRecord(parent,authority,true);return;
      }
      if(!await this.recoverLaunchedUnits(recipe,ids,authority,native))return;
      this.managedReplayLaunches.set(`${run.id}:${cursor}`,authority.epoch);
      if(!await this.resumeManagedRecord(parent,authority,true))this.managedReplayLaunches.delete(`${run.id}:${cursor}`);
      return;
    }
    const binding=recipe.bindings[cursor];
    if(binding?.phase==='specialist'){
      const unit=recipe.units.find(value=>value.id===binding.unitId),session=run.steps.find(step=>step.id===cursor)?.sessionId;
      const launch=Object.entries(recipe.launches).find(([,members])=>members.includes(binding.unitId));
      if(!unit||!session||!launch)return;
      const advice=(await this.ledger.pool.query('SELECT state,session_id FROM ac_specialist_advice WHERE intent_id=$1 AND context_id=$2',[unit.intentId,authority.contextId])).rows[0];
      if(advice?.state!=='completed'||advice.session_id!==session)return;
      // The entire batch must already have durable approved advice. This keeps
      // incomplete, rejected and uncertain specialist processes parked.
      await this.verifyPreparedSpecialistBatch(parent,authority,recipe,launch[0]);
      await this.resumeManagedRecord(parent,authority,false);return;
    }
    if(!binding||binding.phase==='implement'||binding.phase==='select'||binding.phase==='prepare')return;
    const unit=recipe.units.find(value=>value.id===binding.unitId),session=run.steps.find(step=>step.id===cursor)?.sessionId;
    if(!unit||!session)return;
    const child=(await this.ledger.pool.query<Intent>('SELECT * FROM ac_intents WHERE id=$1',[unit.intentId])).rows[0];
    if(!child||!await readManagedUnit(this.ledger,child))throw new Refusal('MANAGED_RECOVERY_IDENTITY_MISMATCH');
    await readManagedInput(this.ledger,child.id);
    if(binding.phase==='integrate')await this.engineering.reconcileIntegrationResult(child,authority);
    await this.engineering.reconcileVerifierResults(child,authority,binding.phase,session);
    if(!await this.engineering.canReplayCompleted(child,authority,binding.phase,session)&&
       !await this.engineering.prepareUnstartedNode(child,authority,binding.phase,session))return;
    await this.resumeManagedRecord(parent,authority,false);
  }
  /** Rejoin the native graph only after reconciling the interrupted implementation.
   * Called by the existing conversation heartbeat, never by a second scheduler. */
  /** Returns the plans the last complete pass of this context could not recover (refused for that plan alone),
   * so the caller tells the owner; a pass skipped by the rate limit returns the previous list. */
  async recoverManaged(authority:Authority):Promise<{intent:Intent;error:unknown}[]>{
    const previous=()=>[...(this.recoveryHeld.get(authority.contextId)?.values()??[])];
    if(!this.running||!this.lock||this.recovering.has(authority.contextId)||
       Date.now()-(this.recoveryAt.get(authority.contextId)??0)<1000)return previous();
    this.recovering.add(authority.contextId);this.recoveryAt.set(authority.contextId,Date.now());
    const held=new Map<string,{intent:Intent;error:unknown}>();
    try{
      const intents=(await this.ledger.pool.query<Intent>(`SELECT i.* FROM ac_intents i JOIN ac_contexts x ON x.id=i.context_id
        WHERE i.context_id=$1 AND x.project_id=$2 AND NOT EXISTS(SELECT 1 FROM ac_plan_cancellations k WHERE k.intent_id=i.id) ORDER BY i.created_at`,[authority.contextId,this.projectId])).rows;
      for(const intent of intents){
        const run=this.store.getRun(intent.run_id);
        if(run?.status!=='waiting'||run.error!==MANAGED_PARKED||run.askParked||run.attentionRequest)continue;
        if(this.serializePlans&&!intent.parent_intent_id&&this.hasActiveExecutionPlan(intent.run_id))continue;
        try{
          const pinned=await this.reconcileWorkflowVersion(intent,authority);
          if(pinned.state==='retired'||pinned.state==='absent')continue;
          if(!run.workflowDef||digest(run.workflowDef)!==pinned.digest){
            await this.ledger.tx(async c=>{await this.ledger.fence(c,authority);await this.insertWorkflowVersionBlock(c,intent,'divergent',String(run.workflowDef&&typeof run.workflowDef==='object'&&'name' in run.workflowDef?run.workflowDef.name:'unknown'),pinned.digest);});
            continue;
          }
          this.admittedWorkflows.set(intent.run_id,pinned.definition);
          if(!this.isolated&&!this.engineering)continue;
          if(intent.command.payload.workflow==='managed-synthetic-v1'){
            await this.recoverManagedGraph(intent,authority);continue;
          }
          if(intent.parent_intent_id)continue;
          const cursor=run.graphState?.cursor;
          if(cursor==='implement'){
            if(intent.command.payload.workflow==='engineering-native-v1'){if(!this.nativeImplementation||!await this.nativeImplementation.prepareRecovery(intent,authority))continue;}
            else if(!this.isolated||await this.reconcileIsolated(intent,authority)!=='completed')continue;
          }else{
            if(!run.worktreePath)throw new Refusal('RECOVERY_WORKTREE_MISSING');
            const root=await realpath(join(this.repo,'.ai/cezar/worktrees')),worktree=await realpath(run.worktreePath);
            if(!worktree.startsWith(root+sep))throw new Refusal('RECOVERY_WORKTREE_FORBIDDEN',403);
            const session=run.steps.find(step=>step.id===cursor)?.sessionId;
            if(!cursor||!session||!this.engineering)continue;
            if(cursor==='integrate')await this.engineering.reconcileIntegrationResult(intent,authority);
            if(intent.command.payload.workflow!=='engineering-native-v1')await this.engineering.reconcileVerifierResults(intent,authority,cursor,session);
            if(!await this.engineering.canReplayCompleted(intent,authority,cursor,session)&&
               !await this.engineering.prepareUnstartedNode(intent,authority,cursor,session))continue;
          }
          this.authorities.set(intent.run_id,authority);
          await this.invocation.run({intent,authority},()=>this.manager.resumeConfirmedNode(intent.run_id));
        }catch(error){
          if(workflowRuntimeParkingReason(error)||error instanceof Refusal&&['HUMAN_PAUSED','ADMISSION_CLOSED'].includes(error.code))continue;
          if(managerWideFailure(error))throw error;
          // One plan that cannot be recovered stays parked; the plans after it are still recovered.
          held.set(intent.id,{intent,error});
        }
      }
      this.recoveryHeld.set(authority.contextId,held);
    }finally{this.recovering.delete(authority.contextId);}
    return previous();
  }
  async recordReceipt(intent: Intent, authority: Authority, receipt: unknown) {
    await this.ledger.tx(async c => {
      if (intent.context_id !== authority.contextId) throw new Refusal('EFFECT_SCOPE_MISMATCH');
      await this.ledger.fence(c, authority, true);
      const parsed = SyntheticReceipt.safeParse(receipt);
      if (!parsed.success || parsed.data.operationId !== intent.operation_id) throw new Refusal('INVALID_SYNTHETIC_RECEIPT');
      const updated = await c.query(`UPDATE ac_operations o SET state='completed',receipt=$2
        FROM ac_intents i WHERE o.id=$1 AND o.intent_id=i.id AND i.id=$4 AND i.context_id=$5
        AND o.state='running' AND o.manager_epoch=$3`,
        [intent.operation_id, parsed.data, authority.epoch, intent.id, authority.contextId]);
      if (!updated.rowCount) throw new Refusal('OPERATION_RECEIPT_STALE');
      const released=await c.query(`UPDATE ac_capacity_grants g SET state='released',physical_receipt=$3
        FROM ac_operations o WHERE o.id=$1 AND o.grant_id=g.id AND g.manager_epoch=$2 AND g.state='running'`,
        [intent.operation_id,authority.epoch,{operationId:intent.operation_id,state:'exited',source:'fixed-synthetic-worker'}]);
      if (!released.rowCount) throw new Refusal('GRANT_RECONCILIATION_REQUIRED');
    });
  }
  private async recordFailedExit(intent:Intent,authority:Authority,pid:number|undefined,code:number|null,signal:string|null){
    await this.ledger.tx(async c=>{
      await this.ledger.fence(c,authority,true);
      const receipt={operationId:intent.operation_id,pid:pid??null,exitCode:code,signal,physicalExited:true,synthetic:true,success:false};
      const operation=await c.query("UPDATE ac_operations SET state='completed',receipt=$2 WHERE id=$1 AND state='running' AND manager_epoch=$3 RETURNING grant_id",
        [intent.operation_id,receipt,authority.epoch]);
      if(!operation.rowCount)throw new Refusal('OPERATION_RECEIPT_STALE');
      const released=await c.query("UPDATE ac_capacity_grants SET state='released',physical_receipt=$2 WHERE id=$1 AND state='running' AND manager_epoch=$3",
        [operation.rows[0].grant_id,{operationId:intent.operation_id,processId:String(pid),state:'exited',exitCode:code,signal,source:'fixed-synthetic-worker'},authority.epoch]);
      if(!released.rowCount)throw new Refusal('GRANT_RECONCILIATION_REQUIRED');
    });
  }
  private runner(): AgentRunner {
    const runtime = this;
    return {
      backend: 'claude',
      async run() { throw new Refusal('ONE_SHOT_DISABLED'); }, async interrupt() {},
      startSession(spec, onEvent): AgentSession {
        const runId=spec.env?.CEZ_TASK_ID;
        const run=runId?runtime.store.getRun(runId):undefined;
        const nodeId=spec.env?.AC_MANAGED_NODE_ID;
        const parentRunId=run?.dispatch?.parentRunId??runId;
        const managed=parentRunId?runtime.managedPlans.get(parentRunId):undefined;
        if(managed&&runId&&nodeId){
          let active:AgentSession|undefined,opened=true,canceled=false;
          const result=(async()=>{
            const authority=runtime.authorities.get(runId)??runtime.authorities.get(parentRunId!);
            if(!authority)throw new Refusal('EFFECT_AUTHORITY_MISSING');
            const binding=runId===parentRunId?managed.recipe.bindings[nodeId]:undefined;
            const unit=binding?managed.recipe.units.find(u=>u.id===binding.unitId):managed.recipe.units.find(u=>u.runId===runId);
            if(!unit||(runId===parentRunId&&!binding)||(runId!==parentRunId&&nodeId!=='task'))throw new Refusal('MANAGED_UNIT_MISMATCH');
            const intent=(await runtime.ledger.pool.query<Intent>('SELECT * FROM ac_intents WHERE id=$1',[unit.intentId])).rows[0];
            if(!intent)throw new Refusal('INTENT_MISSING');
            const verified=await readManagedUnit(runtime.ledger,intent);
            if(!verified||digest(verified.unit)!==digest(unit))throw new Refusal('MANAGED_UNIT_MISMATCH');
            if(binding?.phase==='prepare'){
              const launch=binding.launchId;
              if(managed.recipe.schemaVersion!==3||!launch||!managed.recipe.launches[launch]?.includes(unit.id))throw new Refusal('MANAGED_UNIT_MISMATCH');
              const parent=(await runtime.ledger.pool.query<Intent>('SELECT * FROM ac_intents WHERE id=$1 AND run_id=$2',[verified.parentIntentId,runId])).rows[0];
              if(!parent||canceled)throw new Refusal('STAGE_CANCELED');
              await runtime.freezeManagedBatch(parent,authority,managed.recipe,launch);
              if(canceled)throw new Refusal('STAGE_CANCELED');
              runtime.specialistPreparedLaunches.set(`${runId}:${launch}`,authority.epoch);
              const text='Frozen source prepared for specialist advice.';onEvent?.({type:'text',text});onEvent?.({type:'done'});return {text,toolCalls:[],tokensUsed:0};
            }
            await readManagedInput(runtime.ledger,intent.id);
            if(!binding)await runtime.adoptUnstartedManagedOperation(intent,authority);
            const root=await realpath(join(runtime.repo,'.ai/cezar/managed'));
            const cwd=join(root,verified.parentIntentId,unit.runId);
            if(binding){
              if(!runtime.engineering||binding.phase==='implement'||await realpath(cwd)!==cwd)throw new Refusal('ENGINEERING_NODE_NOT_ADMITTED');
              if(binding.phase==='select'){
                const rebased=(await runtime.ledger.pool.query(`SELECT a.id FROM ac_artifact_rebases r JOIN ac_artifacts a ON a.id=r.artifact_id
                  WHERE r.intent_id=$1 AND r.target_ref=$2 ORDER BY r.attempt DESC LIMIT 1`,[intent.id,unit.targetRef])).rows;
                const row=rebased.length?rebased:(await runtime.ledger.pool.query('SELECT id FROM ac_artifacts WHERE intent_id=$1',[intent.id])).rows;
                const principal=(await runtime.ledger.pool.query('SELECT principal_id FROM ac_intents WHERE id=$1',[intent.id])).rows[0]?.principal_id;
                if(row.length!==1||!principal)throw new Refusal('MANAGED_SELECTION_MISMATCH');
                await runtime.engineering.selectManagedTask(principal,intent,authority,row[0].id);
                const text='Managed task artifact selected.';onEvent?.({type:'text',text});onEvent?.({type:'done'});return {text,toolCalls:[],tokensUsed:0};
              }
              if(binding.phase==='specialist'){
                if(!unit.requiresSpecialist)throw new Refusal('MANAGED_UNIT_MISMATCH');
                active=runtime.engineering.startSpecialist(intent,authority,unit,{...spec,cwd},onEvent);
                if(canceled)active.hardStop?.();return active.result;
              }
              active=runtime.engineering.start(intent,authority,binding.phase,{...spec,cwd},onEvent,false,
                managed.recipe.schemaVersion>=2&&unit.kind==='task'&&(binding.phase==='qa'||binding.phase==='review'));
            }else if(unit.kind==='composition'){
              if(!runtime.engineering)throw new Refusal('ENGINEERING_NOT_CONFIGURED');
              const operation=(await runtime.ledger.pool.query('SELECT state,receipt FROM ac_operations WHERE id=$1 AND intent_id=$2',[intent.operation_id,intent.id])).rows[0];
              if(operation?.state==='completed'){
                if(!await runtime.engineering.replayManagedComposition(intent,authority,unit))throw new Refusal('MANAGED_COMPOSITION_RECONCILIATION_REQUIRED');
                const text=`Managed composition reconciled: ${operation.receipt.commit}`;onEvent?.({type:'text',text});onEvent?.({type:'done'});
                return {text,toolCalls:[],tokensUsed:0};
              }
              const sources=await runtime.readManagedSourceArtifacts(intent,authority);
              if(canceled)throw new Refusal('STAGE_CANCELED');
              const receipt=await runtime.engineering.composeManaged(intent,authority,unit,z.uuid().parse(spec.sessionId),cwd,sources,spec.env?.CEZ_TASK_ID);
              const text=`Managed composition completed: ${receipt.commit}`;onEvent?.({type:'text',text});onEvent?.({type:'done'});
              return {text,toolCalls:[],tokensUsed:0};
            }else if(managed.recipe.mode==='native'){
              if(unit.kind!=='task'||!runtime.nativeImplementation)throw new Refusal('NATIVE_IMPLEMENTATION_NOT_CONFIGURED');
              if(await realpath(cwd)!==cwd)throw new Refusal('MANAGED_SOURCE_PATH_FORBIDDEN');
              active=runtime.nativeImplementation.start(intent,authority,spec,onEvent);
            }else{
              if(!runtime.isolated||await realpath(cwd)!==cwd)throw new Refusal('MANAGED_SOURCE_PATH_FORBIDDEN');
              const principal=(await runtime.ledger.pool.query('SELECT principal_id FROM ac_intents WHERE id=$1',[intent.id])).rows[0]?.principal_id;
              if(!principal)throw new Refusal('INTENT_MISSING');
              const operation=(await runtime.ledger.pool.query('SELECT state FROM ac_operations WHERE id=$1 AND intent_id=$2',[intent.operation_id,intent.id])).rows[0];
              if(operation?.state==='completed'){
                active=runtime.isolated.start(intent,authority,{...spec,cwd},onEvent,unit);
                if(canceled)active.hardStop?.();return active.result;
              }
              let grant;
              for(;;){
                if(canceled||!runtime.running)throw new Refusal('STAGE_CANCELED');
                try{grant=await runtime.capacity.reserve(principal,{attemptId:unit.attemptId,intentId:intent.id,contextId:intent.context_id,role:'programmer',...(unit.taskLevel?{taskLevel:unit.taskLevel}:{})},authority);break;}
                catch(error){if(!(error instanceof Refusal)||!['NO_ELIGIBLE_CAPACITY','CAPACITY_QUEUED','CAPACITY_BUSY','ORIGINAL_RESERVE_NOT_NEEDED'].includes(error.code))throw error;
                  await new Promise(resolve=>setTimeout(resolve,250));}
              }
              await runtime.ledger.tx(async c=>{await runtime.ledger.fence(c,authority);await runtime.ledger.assertIntentActive(c,authority.contextId,intent.id);
                const saved=await c.query("UPDATE ac_operations SET grant_id=$2 WHERE id=$1 AND intent_id=$3 AND state='registered' AND (grant_id IS NULL OR grant_id=$2)",
                  [intent.operation_id,grant.id,intent.id]);if(!saved.rowCount)throw new Refusal('OPERATION_RECONCILIATION_REQUIRED');});
              active=runtime.isolated.start(intent,authority,{...spec,cwd},onEvent,unit);
            }
            if(canceled)active.hardStop?.();return active.result;
          })().finally(()=>{opened=false;});
          return {result,get open(){return opened;},get pid(){return active?.pid;},sendMessage(){return false;},end(){active?.end();},
            interrupt(){canceled=true;return active?.interrupt();},hardStop(){canceled=true;active?.hardStop?.();}};
        }
        if((run?.workflow==='engineering-synthetic-v1'||run?.workflow==='engineering-native-v1')&&nodeId!=='implement'){
          if(!runtime.engineering||!runId||!nodeId)throw new Refusal('ENGINEERING_NODE_NOT_ADMITTED');
          const authority=runtime.authorities.get(runId);if(!authority)throw new Refusal('EFFECT_AUTHORITY_MISSING');
          const result=(async()=>{
            const intent=(await runtime.ledger.pool.query<Intent>('SELECT * FROM ac_intents WHERE run_id=$1',[runId])).rows[0];
            if(!intent)throw new Refusal('INTENT_MISSING');
            return runtime.engineering!.start(intent,authority,nodeId,spec,onEvent);
          })();
          let active:AgentSession|undefined,opened=true,cancelled=false;
          return {result:result.then(session=>{active=session;if(cancelled)session.hardStop?.();return session.result;}).finally(()=>{opened=false;}),
            get open(){return opened;},get pid(){return active?.pid;},sendMessage(){return false;},end(){active?.end();},
            interrupt(){cancelled=true;return active?.interrupt();},hardStop(){cancelled=true;active?.hardStop?.();}};
        }
        if(run?.workflow==='engineering-native-v1'){
          if(!runtime.nativeImplementation||!runId||nodeId!=='implement')throw new Refusal('NATIVE_IMPLEMENTATION_NOT_CONFIGURED');
          const authority=runtime.authorities.get(runId);if(!authority)throw new Refusal('EFFECT_AUTHORITY_MISSING');
          let active:AgentSession|undefined,opened=true,canceled=false;
          const result=(async()=>{const intent=(await runtime.ledger.pool.query<Intent>('SELECT * FROM ac_intents WHERE run_id=$1',[runId])).rows[0];if(!intent)throw new Refusal('INTENT_MISSING');
            active=runtime.nativeImplementation!.start(intent,authority,spec,onEvent);if(canceled)active.hardStop?.();return active.result;})().finally(()=>{opened=false;});
          return {result,get open(){return opened;},sendMessage(){return false;},end(){},interrupt(){canceled=true;active?.interrupt();},hardStop(){canceled=true;active?.hardStop?.();}};
        }
        if(runtime.isolated){
          if(!runId)throw new Refusal('EFFECT_AUTHORITY_MISSING');
          const authority=runtime.authorities.get(runId);if(!authority)throw new Refusal('EFFECT_AUTHORITY_MISSING');
          let active:AgentSession|undefined,opened=true,canceled=false;
          const result=(async()=>{
            const intent=(await runtime.ledger.pool.query<Intent>('SELECT * FROM ac_intents WHERE run_id=$1',[runId])).rows[0];
            if(!intent)throw new Refusal('INTENT_MISSING');
            active=runtime.isolated!.start(intent,authority,spec,onEvent);if(canceled)active.hardStop?.();return active.result;
          })().finally(()=>{opened=false;});
          return {result,get open(){return opened;},sendMessage(){return false;},end(){active?.end();},
            interrupt(){canceled=true;return active?.interrupt();},hardStop(){canceled=true;active?.hardStop?.();}};
        }
        let child: ChildProcess | undefined, open = true, canceled = false;
        let monitor:ReturnType<typeof setInterval>|undefined;
        let completion:Promise<number|null>|undefined;
        const result = (async (): Promise<AgentRunResult> => {
          const runId = spec.env?.CEZ_TASK_ID;
          const authority = runId && runtime.authorities.get(runId);
          if (!runId || !authority) throw new Refusal('EFFECT_AUTHORITY_MISSING');
          const row = await runtime.ledger.pool.query<Intent>('SELECT * FROM ac_intents WHERE run_id=$1', [runId]);
          const intent = row.rows[0]; if (!intent) throw new Refusal('INTENT_MISSING');
          const receiptPath = join(spec.cwd, `receipt-${intent.operation_id}.json`);
          await runtime.ledger.tx(async c => {
            await runtime.ledger.fence(c, authority);await runtime.ledger.assertIntentActive(c,authority.contextId,intent.id);
            if (!runtime.running || canceled) throw new Refusal('RUNTIME_NOT_AUTHORIZED');
            const state = await c.query('SELECT state FROM ac_operations WHERE id=$1 FOR UPDATE', [intent.operation_id]);
            if (state.rows[0].state !== 'registered') throw new Refusal('OPERATION_UNCERTAIN');
            // Persist launch intent before the physical effect. Crash here stays uncertain, never blind retry.
            await c.query("UPDATE ac_operations SET state='uncertain',manager_epoch=$2 WHERE id=$1", [intent.operation_id, authority.epoch]);
          });
          // Lock the authority across this local spawn: takeover cannot cross the effect boundary.
          await runtime.ledger.tx(async c => {
            await runtime.ledger.fence(c, authority);await runtime.ledger.assertIntentActive(c,authority.contextId,intent.id);
            if (!runtime.running || canceled) throw new Refusal('RUNTIME_NOT_AUTHORIZED');
            // Serialize with account/model quota writers before evaluating the
            // status in a fresh READ COMMITTED statement snapshot.
            await c.query(`SELECT a.id FROM ac_accounts a JOIN ac_capacity_grants g ON g.account_id=a.id
              JOIN ac_operations o ON o.grant_id=g.id WHERE o.id=$1 FOR SHARE OF a`,[intent.operation_id]);
            const eligible=await c.query(`SELECT g.id,p.model FROM ac_operations o JOIN ac_capacity_grants g ON g.id=o.grant_id
              JOIN ac_accounts a ON a.id=g.account_id JOIN ac_profiles p ON p.id=g.profile_id
              JOIN ac_quota_observations q ON q.account_id=a.id
              WHERE o.id=$1 AND g.context_id=$2 AND g.manager_epoch=$3 AND g.state='reserved'
              AND a.enabled AND p.enabled AND a.eligibility='documented_supported' AND EXISTS(SELECT 1 FROM ac_account_access x WHERE x.account_id=a.id AND x.project_id=g.project_id)
              AND ac_profile_quota_status(a.id,p.model)='available' FOR UPDATE OF g`,
              [intent.operation_id,authority.contextId,authority.epoch]);
            if (!eligible.rowCount) throw new Refusal('GRANT_NOT_ELIGIBLE');
            assertModelAllowed(eligible.rows[0].model);
            await c.query("UPDATE ac_capacity_grants SET state='running' WHERE id=$1",[eligible.rows[0].id]);
            child = spawn(process.execPath, [new URL('../scripts/synthetic-worker.mjs', import.meta.url).pathname, intent.operation_id], {
              cwd: spec.cwd, env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: spec.cwd,
                GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
                GIT_AUTHOR_NAME: 'Synthetic fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
                GIT_COMMITTER_NAME: 'Synthetic fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' },
              stdio: ['ignore', 'pipe', 'pipe'], detached: true,
            });
            completion=new Promise<number|null>((resolve,reject)=>{
              child!.once('exit',resolve);child!.once('error',reject);
            });
            void completion.catch(()=>{/* marks the rejection handled; the promise is awaited below */});
            runtime.children.add(child);
            child.once('exit',()=>runtime.children.delete(child!));
            // Observe spawn before recording a running handle; spawn errors remain uncertain.
            await new Promise<void>((resolve, reject) => { child!.once('spawn', resolve); child!.once('error', reject); });
            const proc=await readFile(`/proc/${child.pid}/stat`,'utf8');
            const startTime=proc.slice(proc.lastIndexOf(')')+2).split(' ')[19];
            if(!/^\d+$/.test(startTime??''))throw new Refusal('PROCESS_IDENTITY_UNAVAILABLE');
            const bootId=(await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim();
            await c.query("UPDATE ac_operations SET state='running',handle=$2,native_session_id=$3 WHERE id=$1", [intent.operation_id,
              { pid: child.pid, startTime, bootId, operationId: intent.operation_id, epoch: authority.epoch, synthetic: true },z.uuid().parse(spec.sessionId)]);
          });
          if (!child) throw new Refusal('PROCESS_MISSING');
          const processChild = child;
          let checking=false;
          monitor=setInterval(()=>{
            if(checking||!open)return;checking=true;
            void runtime.ledger.tx(c=>runtime.ledger.fence(c,authority,true)).catch(()=>{
              canceled=true;terminate(processChild,'SIGKILL');
            }).finally(()=>{checking=false;});
          },500);
          let output = '';
          processChild.stdout?.on('data', b => { output = (output + String(b)).slice(-4000); });
          processChild.stderr?.resume();
          if(!completion)throw new Refusal('PROCESS_COMPLETION_MISSING');
          const code = await completion;
          runtime.children.delete(processChild); open = false;
          if (code !== 0) {
            await runtime.recordFailedExit(intent,authority,processChild.pid,code,processChild.signalCode);
            throw new Refusal('SYNTHETIC_PROCESS_FAILED');
          }
          const receipt: unknown = JSON.parse(await readFile(receiptPath, 'utf8'));
          await runtime.recordReceipt(intent, authority, receipt);
          const events: AgentEvent[] = [{ type: 'text', text: output }, { type: 'done' }];
          events.forEach(e => onEvent?.(e));
          return { text: output, toolCalls: [], tokensUsed: 0 };
        })().catch(error=>{
          if(child)terminate(child,'SIGKILL');
          throw error;
        }).finally(() => { open = false; if(monitor)clearInterval(monitor); });
        return { result, get open() { return open; }, get pid() { return child?.pid; },
          sendMessage() { return false; }, end() {}, interrupt() { canceled = true; if(child)terminate(child,'SIGTERM'); },
          hardStop() { canceled = true; if(child)terminate(child,'SIGKILL'); } };
      },
    };
  }
  async close() {
    this.store.emit('managed-runtime-close');
    this.running = false; for (const child of this.children) terminate(child,'SIGKILL');
    this.engineering?.close();
    this.isolated?.close();
    this.nativeImplementation?.close();
    this.manager.dispose(); this.store.flush();
    if (this.lock) { await this.lock.query('SELECT pg_advisory_unlock(hashtextextended($1,1))', [this.repo]); this.lock.release(); this.lock = undefined; }
  }
}
