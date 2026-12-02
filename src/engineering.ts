import {stageReport} from './personal-team-feed.ts';
import {ownerRequest} from './personal-owner-request.ts';
import {contextQaModel} from './qa-model.ts';
import {assertModelAllowed} from './model-policy.ts';
import {requireProjectEnvironmentLaunch} from './project-environments.ts';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile, lstat, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { z } from 'zod';
import { Authority, canonical, digest, Id, Refusal } from './contracts.ts';
import { Ledger, type Intent } from './ledger.ts';
import { Capacity } from './capacity.ts';
import { GitArtifacts } from './git.ts';
import { Quality,QualityPolicy, VerificationReceipt,type ArtifactRow,expectedArtifactRisk,explicitQaWaiverStageReady,settleExplicitQaWaiver } from './quality.ts';
import { qaWaiverStageReceipt } from './qa-waiver-binding.ts';
import { Integrator } from './integration.ts';
import {IsolatedVerification,type IsolatedVerificationResult} from './isolated-verification.ts';
import type {NativeQa} from './native-qa.ts';
import type {NativeVerification} from './native-verification.ts';
import {IsolatedAdvice} from './isolated-advice.ts';
import {assertPreimplementationAdvice,signPreimplementationAdvice,PreimplementationAdviceReceipt} from './preimplementation-advice.ts';
import {backoffMs} from './manager-discipline.ts';
import {managedId,readManagedInput,readManagedUnit,type ManagedUnit} from './managed-plan.ts';
import {frontEndScopeOf} from './planning.ts';
import {classifyReviewRisk,type ReviewRisk} from './review-risk.ts';
import type { AgentRunSpec, AgentSession, AgentEvent } from '../upstream/cezar/packages/cezar/dist/core/agent-runner.js';
export type EngineeringOptions={nativeQa?:NativeQa;nativeVerification?:NativeVerification;quality:Quality;git:GitArtifacts;qualityRevision?:number;targetRef?:string;allowedTargets?:readonly string[];verifierKey:Uint8Array;isolatedVerification?:IsolatedVerification;isolatedAdvice?:IsolatedAdvice;
 onAdmissionWait?:(runId:string,key:string,reason:string|null)=>void;syntheticVerifierPath?:string};
const nodeSchema=z.enum(['qa','review','judge','integrate']);
function artifactId(intentId:string,commit:string){const h=digest({domain:'artifact-v1',intentId,commit});return `${h.slice(0,8)}-${h.slice(8,12)}-5${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`;}
/** A reviewer that finishes without a usable verdict is asked again: first the same reviewer, then another account. Each retry has its own stage, so a restart replays the chain. */
const MAX_VERDICT_RETRIES=2;
const MAX_INTEGRATION_REBASES=3;
function verdictRetrySession(parent:string,attempt:number){const h=digest({domain:'review-verdict-retry-v1',parent,attempt});return `${h.slice(0,8)}-${h.slice(8,12)}-5${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`;}
function rebaseStageSession(parent:string,attempt:number,node:'qa'|'review'|'judge'){const h=digest({domain:'integration-rebase-stage-v1',parent,attempt,node});return `${h.slice(0,8)}-${h.slice(8,12)}-5${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`;}
function reviewSession(parent:string,index:number){const h=digest({domain:'review-session-v1',parent,index});return `${h.slice(0,8)}-${h.slice(8,12)}-5${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`;}
/** All deterministic child stage sessions (base + verdict-retry chains) belonging to one rebase attempt. */
function rebaseAttemptSessions(parent:string,attempt:number,requiredReviews:number):string[]{
 const withRetries=(base:string)=>{const chain=[base];let cur=base;for(let r=1;r<=MAX_VERDICT_RETRIES;r++){cur=verdictRetrySession(cur,r);chain.push(cur);}return chain;};
 const reviewBase=rebaseStageSession(parent,attempt,'review');
 const reviewHeads=requiredReviews>1?Array.from({length:requiredReviews},(_,i)=>reviewSession(reviewBase,i)):[reviewBase];
 return [rebaseStageSession(parent,attempt,'qa'),...withRetries(rebaseStageSession(parent,attempt,'judge')),...reviewHeads.flatMap(withRetries)];
}
function stop(child:ChildProcess|undefined){if(!child||child.exitCode!==null||child.signalCode!==null)return;try{if(child.pid)process.kill(-child.pid,'SIGKILL');}catch{child.kill('SIGKILL');}}
type CorrectionClient=Parameters<Quality['assertCorrectionFailures']>[0];
/** A finished reviewer turn may reject. Container/host exit other than zero is infrastructure, not a verdict, and must not open a correction. Judge output never does. */
export function nativeReviewCorrectionEvidenceAccepted(input:{kind:string;sessionId:string;grantId:string;intentId:string;stageId:string;physical:unknown;payload:unknown;executionSignature:unknown}){
 const physical=input.physical as Record<string,unknown>|null,payload=input.payload as Record<string,unknown>|null;
 const common=input.kind==='review'&&!!payload&&!!physical&&digest(physical)===payload.physicalDigest&&
  payload.sessionId===input.sessionId&&payload.grantId===input.grantId&&payload.intentId===input.intentId&&payload.jobId===input.stageId&&
  payload.exitCode===0&&payload.workerExitCode===0&&physical.exitCode===0&&physical.workerExitCode===0&&physical.jobId===input.stageId&&
  typeof input.executionSignature==='string'&&/^[a-f0-9]{128}$/.test(input.executionSignature);
 if(!common)return false;
 const strictDocker=physical.synthetic===false&&
  /^[a-f0-9]{64}$/.test(String(physical.containerId??''))&&/^[a-f0-9]{64}$/.test(String(physical.toolsContainerId??''))&&
  Number.isFinite(Date.parse(String(physical.finishedAt)))&&!String(physical.finishedAt).startsWith('0001-');
 const simpleHost=physical.isolation==='simple'&&payload.isolation==='simple'&&physical.synthetic!==true&&payload.synthetic!==true&&
  physical.state==='exited'&&physical.failureCode===null&&
  ((physical.unit===`ac-simple-${input.stageId}.service`&&physical.launcher===undefined)||(physical.launcher==='child'&&physical.unit===undefined));
 return strictDocker||simpleHost;
}
const nativeReviewGate=new WeakSet<Quality>();
function installNativeReviewCorrectionGate(quality:Quality,verifierKey:Buffer){
 if(nativeReviewGate.has(quality))return;nativeReviewGate.add(quality);
 const original=quality.assertCorrectionFailures.bind(quality);
 quality.assertCorrectionFailures=async(c:CorrectionClient,artifactId:string,evidenceIds:readonly string[],authority:Authority)=>{
  const ids=z.array(Id).min(1).max(32).parse(evidenceIds);
  if(new Set(ids).size!==ids.length)return original(c,artifactId,ids,authority);
  try{return await original(c,artifactId,ids,authority);}
  catch(error){
   if(!(error instanceof Refusal)||error.code!=='CORRECTION_EVIDENCE_INVALID')throw error;
   let artifact:ArtifactRow|undefined,sawReview=false;
   for(const id of ids){
    try{artifact=await original(c,artifactId,[id],authority);}
    catch(inner){
     if(!(inner instanceof Refusal)||inner.code!=='CORRECTION_EVIDENCE_INVALID')throw inner;
     artifact=await assertSingleNativeReviewRejection(quality,verifierKey,c,artifactId,id,authority);sawReview=true;
    }
   }
   if(!sawReview||!artifact)throw error;return artifact;
  }
 };
}
async function assertSingleNativeReviewRejection(quality:Quality,verifierKey:Buffer,c:CorrectionClient,artifactId:string,evidenceId:string,authority:Authority){
 await quality.ledger.fence(c,authority,true);
 const artifact=(await c.query<ArtifactRow>('SELECT * FROM ac_artifacts WHERE id=$1 AND context_id=$2',[Id.parse(artifactId),authority.contextId])).rows[0];
 if(!artifact)throw new Refusal('ARTIFACT_FORBIDDEN',403);
 await quality.ledger.assertIntentActive(c,authority.contextId,artifact.intent_id);
 const row=(await c.query(`SELECT e.*,s.id stage_id,s.intent_id stage_intent,s.node_id,s.session_id stage_session,s.grant_id stage_grant,
   s.manager_epoch stage_epoch,s.state stage_state,s.receipt stage_receipt,g.state grant_state,g.role grant_role,
   g.resource_kind,g.intent_id grant_intent,g.context_id grant_context,g.manager_epoch grant_epoch,g.physical_receipt
   FROM ac_verification_evidence e JOIN ac_stage_operations s ON s.grant_id=e.grant_id AND s.session_id=e.session_id
   JOIN ac_capacity_grants g ON g.id=e.grant_id WHERE e.id=$1 AND e.artifact_id=$2`,[evidenceId,artifact.id])).rows[0];
 const parsed=VerificationReceipt.safeParse(row?.receipt),signature=row?.stage_receipt?.signature,receipt=parsed.success?parsed.data:undefined;
 const mac=receipt&&typeof signature==='string'&&/^[a-f0-9]{64}$/.test(signature)?createHmac('sha256',verifierKey).update(canonical(receipt)).digest():undefined;
 const execution=row?.stage_receipt?.nativeExecution;
 if(!row||!receipt||!mac||!timingSafeEqual(mac,Buffer.from(signature,'hex'))||digest(receipt)!==row.receipt_digest||!row.stage_receipt?.verification||digest(row.stage_receipt.verification)!==digest(receipt)||
  receipt.id!==row.id||receipt.artifactId!==artifact.id||row.kind!==receipt.kind||receipt.status!=='failed'||row.status!=='failed'||receipt.exitCode<=0||
  receipt.commit!==artifact.commit_id||receipt.tree!==artifact.tree_id||receipt.base!==artifact.base_id||receipt.policyRevision!==artifact.policy_revision||
  receipt.sessionId===artifact.implementation_session_id||receipt.grantId===artifact.implementation_grant_id||
  receipt.sessionId!==row.stage_session||receipt.grantId!==row.stage_grant||row.stage_intent!==artifact.intent_id||row.grant_intent!==artifact.intent_id||
  row.grant_context!==artifact.context_id||row.stage_state!=='completed'||row.grant_state!=='released'||row.resource_kind!=='model'||
  row.node_id!=='review'||row.grant_role!=='reviewer'||row.kind!=='review'||
  Number(row.stage_epoch)!==Number(row.grant_epoch)||Number(row.stage_epoch)>authority.epoch||
  !nativeReviewCorrectionEvidenceAccepted({kind:receipt.kind,sessionId:receipt.sessionId,grantId:receipt.grantId,intentId:artifact.intent_id,stageId:row.stage_id,physical:row.physical_receipt,payload:execution?.payload,executionSignature:execution?.signature}))
  throw new Refusal('CORRECTION_EVIDENCE_INVALID');
 return artifact;
}

/** Fixed engineering template adapter. Every invocation comes from an existing Cezar node.
 * Verifiers are synthetic; the isolated runtime uses broker containers for each session. */
export class EngineeringStages{
 private readonly key:Buffer;
 private running=true;
 private readonly children=new Set<ChildProcess>();
 private readonly preRebaseInFlight=new Map<string,Promise<ArtifactRow|null>>();
 constructor(readonly ledger:Ledger,readonly projectId:string,readonly options:EngineeringOptions){
  if(options.nativeQa&&(options.nativeQa.ledger!==ledger||options.nativeQa.quality!==options.quality))throw new Refusal('EXECUTOR_LEDGER_MISMATCH');
  if(options.nativeVerification&&(options.nativeVerification.ledger!==ledger||options.nativeVerification.quality!==options.quality))throw new Refusal('EXECUTOR_LEDGER_MISMATCH');
  if(options.isolatedVerification&&options.isolatedVerification.ledger!==ledger)throw new Refusal('EXECUTOR_LEDGER_MISMATCH');
  if(options.isolatedAdvice&&options.isolatedAdvice.ledger!==ledger)throw new Refusal('EXECUTOR_LEDGER_MISMATCH');
  this.key=Buffer.from(options.verifierKey);if(this.key.length<32)throw Error('VERIFIER_KEY_TOO_SHORT');
  installNativeReviewCorrectionGate(options.quality,this.key);
 }
 /** Script QA first. The combo model, when named, sees the diff only after that script passed. */
 private async runNativeQa(principal:string,intent:Intent,authority:Authority,stage:{id:string;session_id:string},grantId:string,artifact:ArtifactRow,isCanceled:()=>boolean){
  const qaModel=await contextQaModel(this.ledger.pool,authority.contextId);
  const beforeRecord=qaModel?async()=>{
   if(!this.options.nativeVerification||!this.options.nativeQa)throw new Refusal('QA_MODEL_UNAVAILABLE');
   const diff=await this.options.git.diff(artifact.commit_id,artifact.base_id);
   const testTail=await this.options.nativeQa.testLogTail(stage.id);
   await this.options.nativeVerification.evaluateQaModel(principal,intent,authority,stage.id,artifact,{diff:diff.diff,truncated:diff.truncated,diffBytes:diff.diffBytes,files:diff.files,filesTotal:diff.filesTotal,ownerRequest:await ownerRequest(authority.contextId,intent.id),testTail},isCanceled);
  }:undefined;
  return this.options.nativeQa!.run(principal,intent,authority,stage,grantId,artifact,isCanceled,beforeRecord);
 }
 async assertSpecialistApproved(c:import('pg').PoolClient,intentId:string,authority:Authority,writer?:{sessionId:string;grantId:string}){
  return assertPreimplementationAdvice(c,this.key,intentId,authority,writer);
 }
 startSpecialist(intent:Intent,authority:Authority,unit:ManagedUnit,spec:AgentRunSpec,onEvent?:((event:AgentEvent)=>void)):AgentSession{
  let open=true,canceled=false;const sessionId=z.uuid().parse(spec.sessionId);
  const wait=(reason:string|null)=>{const runId=spec.env?.CEZ_TASK_ID;if(runId)this.options.onAdmissionWait?.(runId,`specialist:${intent.operation_id}`,reason);};
  const result=(async()=>{
   if(!this.running||!this.options.isolatedAdvice)throw new Refusal('SPECIALIST_EXECUTOR_UNAVAILABLE');
   const bound=await readManagedUnit(this.ledger,intent),input=await readManagedInput(this.ledger,intent.id);
   if(!bound||bound.recipe.schemaVersion!==3||!unit.requiresSpecialist||digest(bound.unit)!==digest(unit)||unit.kind!=='task')throw new Refusal('SPECIALIST_INPUT_MISMATCH');
   const adviceId=managedId(bound.parentIntentId,unit.id,'specialist-operation'),attemptId=managedId(bound.parentIntentId,unit.id,'specialist-attempt');
   const inputDigest=digest(input),scopeDigest=digest({writePaths:input.writePaths,acceptanceRefs:input.acceptanceRefs});
   const assertWriterNotStarted=async(c:import('pg').PoolClient)=>{
    const op=(await c.query('SELECT state,grant_id,handle,receipt,native_session_id FROM ac_operations WHERE id=$1 AND intent_id=$2 FOR UPDATE',[intent.operation_id,intent.id])).rows[0];
    if(!op||op.state!=='registered'||op.grant_id||op.handle||op.receipt||op.native_session_id||
      (await c.query('SELECT 1 FROM ac_execution_launches WHERE operation_id=$1 UNION ALL SELECT 1 FROM ac_artifacts WHERE intent_id=$2 LIMIT 1',[intent.operation_id,intent.id])).rowCount)
      throw new Refusal('SPECIALIST_WRITER_ALREADY_STARTED');
   };
   const setup=await this.ledger.tx(async c=>{
    await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
    await assertWriterNotStarted(c);
    const owner=(await c.query(`SELECT i.principal_id,p.snapshot,p.digest FROM ac_intents i JOIN ac_execution_contracts x ON x.intent_id=i.id
      JOIN ac_quality_policies p ON p.project_id=x.project_id AND p.revision=x.quality_revision
      WHERE i.id=$1 AND i.context_id=$2 AND x.project_id=$3 AND x.quality_revision=$4`,[intent.id,authority.contextId,this.projectId,unit.qualityRevision])).rows[0];
    if(!owner)throw new Refusal('SPECIALIST_INPUT_MISMATCH');await this.ledger.authorize(c,owner.principal_id,authority.contextId);
    const policy=QualityPolicy.parse(owner.snapshot);if(digest(policy)!==owner.digest||!policy.requireSpecialistBeforeImplementation||!policy.specialistVerifierDigest)throw new Refusal('SPECIALIST_POLICY_MISMATCH');
    await c.query(`INSERT INTO ac_specialist_advice(id,intent_id,context_id,unit_id,operation_id,policy_revision,base_id,scope_digest,input_digest,policy_digest,session_id,attempt_id,manager_epoch,state)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'registered') ON CONFLICT(intent_id) DO NOTHING`,
      [adviceId,intent.id,authority.contextId,unit.id,intent.operation_id,unit.qualityRevision,input.base,scopeDigest,inputDigest,owner.digest,sessionId,attemptId,authority.epoch]);
    const row=(await c.query('SELECT * FROM ac_specialist_advice WHERE intent_id=$1 FOR UPDATE',[intent.id])).rows[0];
    if(!row||row.id!==adviceId||row.context_id!==authority.contextId||row.unit_id!==unit.id||row.operation_id!==intent.operation_id||
      row.policy_revision!==unit.qualityRevision||row.base_id!==input.base||row.scope_digest!==scopeDigest||row.input_digest!==inputDigest||
      row.policy_digest!==owner.digest||row.session_id!==sessionId||row.attempt_id!==attemptId||Number(row.manager_epoch)>authority.epoch||
      (row.state!=='completed'&&Number(row.manager_epoch)!==authority.epoch))
      throw new Refusal('SPECIALIST_RECONCILIATION_REQUIRED');
    return {principal:owner.principal_id,policyDigest:owner.digest,verifierDigest:policy.specialistVerifierDigest,state:row.state};
   });
   if(setup.state==='completed'){
    await this.ledger.tx(async c=>{await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
     await this.assertSpecialistApproved(c,intent.id,authority);});
    const text='Authenticated specialist advice replayed.';onEvent?.({type:'text',text});onEvent?.({type:'done'});return {text,toolCalls:[],tokensUsed:0};
   }
   if(setup.state!=='registered')throw new Refusal('SPECIALIST_RECONCILIATION_REQUIRED');
   const capacity=new Capacity(this.ledger);let grant:Awaited<ReturnType<Capacity['reserve']>>;
   try{for(;;){
    if(canceled||!this.running)throw new Refusal('STAGE_CANCELED');
    await this.ledger.tx(async c=>{await this.ledger.fence(c,authority,true);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);});
    try{grant=await capacity.reserve(setup.principal,{attemptId,intentId:intent.id,contextId:authority.contextId,role:'specialist'},authority);break;}
    catch(error){if(!(error instanceof Refusal)||!['CAPACITY_BUSY','CAPACITY_QUEUED','NO_ELIGIBLE_CAPACITY','HUMAN_PAUSED','ADMISSION_CLOSED'].includes(error.code))throw error;
     wait(error.code);await new Promise(resolve=>setTimeout(resolve,250));}
   }}finally{wait(null);}
   await this.ledger.tx(async c=>{
    await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
    const updated=await c.query("UPDATE ac_specialist_advice SET grant_id=$2 WHERE id=$1 AND state='registered' AND manager_epoch=$3 AND (grant_id IS NULL OR grant_id=$2)",[adviceId,grant.id,authority.epoch]);
    if(!updated.rowCount)throw new Refusal('SPECIALIST_RECONCILIATION_REQUIRED');
   });
   const physical=await this.options.isolatedAdvice.run(setup.principal,adviceId,grant.id,authority,spec.cwd,
    {intentId:intent.id,unitId:unit.id,policyRevision:unit.qualityRevision,scopeDigest,inputDigest,policyDigest:setup.policyDigest,base:input.base},()=>canceled||!this.running);
   if(physical.advice.verifierDigest!==setup.verifierDigest)throw new Refusal('SPECIALIST_POLICY_MISMATCH');
   const receipt=PreimplementationAdviceReceipt.parse({schemaVersion:1,kind:'preimplementation_advice',adviceId,contextId:authority.contextId,
    intentId:intent.id,operationId:intent.operation_id,unitId:unit.id,policyRevision:unit.qualityRevision,policyDigest:setup.policyDigest,
    sourceBase:input.base,scopeDigest,inputDigest,sessionId,grantId:grant.id,status:physical.advice.verdict==='proceed'?'approved':'rejected',
    exitCode:physical.exitCode,verifierDigest:physical.advice.verifierDigest});
   const signature=signPreimplementationAdvice(this.key,receipt);
   await this.ledger.tx(async c=>{
    await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
    await assertWriterNotStarted(c);
    const updated=await c.query("UPDATE ac_specialist_advice SET state='completed',receipt=$2,signature=$3 WHERE id=$1 AND state IN ('uncertain','running') AND manager_epoch=$4",
     [adviceId,receipt,signature,authority.epoch]);
    if(!updated.rowCount)throw new Refusal('SPECIALIST_RECONCILIATION_REQUIRED');
    await assertPreimplementationAdvice(c,this.key,intent.id,authority,undefined,'record');
   });
   if(receipt.status!=='approved')throw new Refusal('SPECIALIST_REJECTED');
   const text='Independent specialist advice approved.';onEvent?.({type:'text',text});onEvent?.({type:'done'});return {text,toolCalls:[],tokensUsed:0};
  })().finally(()=>{open=false;wait(null);});
  return {result,get open(){return open;},sendMessage(){return false;},end(){},interrupt(){canceled=true;},hardStop(){canceled=true;}};
 }
 private async verifierBytes(expected?:string){
  if(!this.options.syntheticVerifierPath){
   for(const name of ['synthetic-verifier.mjs','synthetic-verifier-wide.mjs']){const bytes=await readFile(new URL('../scripts/'+name,import.meta.url));if(!expected||createHash('sha256').update(bytes).digest('hex')===expected)return bytes;}
   throw new Refusal('VERIFIER_VERSION_MISMATCH');
  }
  const path=resolve(this.options.syntheticVerifierPath),info=await lstat(path);
  if(path!==this.options.syntheticVerifierPath||info.isSymbolicLink()||!info.isFile()||info.size>1024*1024||await realpath(path)!==path)
   throw new Refusal('VERIFIER_PATH_FORBIDDEN');
  return readFile(path);
 }
 /** Persist a correction only for an authenticated, physically completed rejection. */
 async recordManagedCorrection(principal:string,intent:Intent,authority:Authority,next:ManagedUnit,artifactId:string,evidenceIds:readonly string[]){
  const bound=await readManagedUnit(this.ledger,intent);
  if(!bound||bound.recipe.schemaVersion<2||bound.unit.kind!=='task'||next.kind!=='task'||!bound.unit.taskId||
    next.taskId!==bound.unit.taskId||next.correctionRevision!==(bound.unit.correctionRevision??0)+1||
    next.qualityRevision!==bound.unit.qualityRevision||next.targetRef!==bound.unit.targetRef||
    digest(next.writePaths)!==digest(bound.unit.writePaths)||digest(next.acceptanceRefs)!==digest(bound.unit.acceptanceRefs)||
    !bound.recipe.units.some(unit=>digest(unit)===digest(next)))throw new Refusal('MANAGED_CORRECTION_MISMATCH');
  const input=await readManagedInput(this.ledger,intent.id);
  const ids=[...evidenceIds].sort();if(new Set(ids).size!==ids.length||!ids.length||ids.length>16)throw new Refusal('CORRECTION_EVIDENCE_INVALID');
  return this.ledger.tx(async c=>{
   await this.ledger.authorize(c,principal,authority.contextId);await this.ledger.fence(c,authority);
   await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
   if((await c.query("SELECT 1 FROM ac_capacity_grants WHERE intent_id=$1 AND state<>'released' LIMIT 1",[intent.id])).rowCount)
    throw new Refusal('CORRECTION_EVIDENCE_UNCERTAIN');
   const nextRow=(await c.query('SELECT * FROM ac_intents WHERE id=$1 AND parent_intent_id=$2 AND context_id=$3 FOR UPDATE',
    [next.intentId,bound.parentIntentId,authority.contextId])).rows[0];
   if(!nextRow||nextRow.parent_unit_id!==next.id||nextRow.run_id!==next.runId||nextRow.operation_id!==next.operationId)
    throw new Refusal('MANAGED_CORRECTION_MISMATCH');
   const artifact=await this.options.quality.assertCorrectionFailures(c,artifactId,ids,authority);
   const baseMatches=artifact.base_id===input.base||Boolean((await c.query(
    `WITH RECURSIVE lineage(source_id) AS (
       SELECT r.source_artifact_id FROM ac_artifact_rebases r WHERE r.artifact_id=$1 AND r.intent_id=$2
       UNION ALL
       SELECT r.source_artifact_id FROM ac_artifact_rebases r JOIN lineage l ON r.artifact_id=l.source_id WHERE r.intent_id=$2
     )
     SELECT 1 FROM lineage l JOIN ac_artifacts src ON src.id=l.source_id WHERE src.intent_id=$2 AND src.base_id=$3 LIMIT 1`,
    [artifact.id,intent.id,input.base])).rowCount);
   if(artifact.intent_id!==intent.id||artifact.project_id!==this.projectId||artifact.policy_revision!==next.qualityRevision||!baseMatches)
    throw new Refusal('MANAGED_CORRECTION_MISMATCH');
   const existing=(await c.query('SELECT * FROM ac_managed_correction_decisions WHERE parent_intent_id=$1 AND task_id=$2 AND revision=$3',
    [bound.parentIntentId,bound.unit.taskId,next.correctionRevision])).rows[0];
   const epoch=existing?Number(existing.manager_epoch):authority.epoch;
   const snapshot={parentIntentId:bound.parentIntentId,contextId:authority.contextId,taskId:bound.unit.taskId,revision:next.correctionRevision!,
    priorIntentId:intent.id,priorArtifactId:artifact.id,failedEvidenceIds:ids,priorCommit:artifact.commit_id,priorTree:artifact.tree_id,
    baseId:artifact.base_id,nextIntentId:next.intentId,managerEpoch:epoch};
   const hash=digest(snapshot);
   if(existing){if(existing.decision_digest!==hash||epoch>authority.epoch)throw new Refusal('MANAGED_CORRECTION_MISMATCH');return {decisionDigest:hash,...snapshot};}
   await c.query(`INSERT INTO ac_managed_correction_decisions(parent_intent_id,context_id,task_id,revision,prior_intent_id,prior_artifact_id,
    failed_evidence_ids,prior_commit,prior_tree,base_id,next_intent_id,manager_epoch,decision_digest) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [snapshot.parentIntentId,snapshot.contextId,snapshot.taskId,snapshot.revision,snapshot.priorIntentId,snapshot.priorArtifactId,
     ids,snapshot.priorCommit,snapshot.priorTree,snapshot.baseId,snapshot.nextIntentId,epoch,hash]);
   return {decisionDigest:hash,...snapshot};
  });
 }
 async selectManagedTask(principal:string,intent:Intent,authority:Authority,artifactId:string){
  const bound=await readManagedUnit(this.ledger,intent);
  if(!bound||bound.recipe.schemaVersion<2||bound.unit.kind!=='task'||!bound.unit.taskId)throw new Refusal('MANAGED_SELECTION_MISMATCH');
  return this.ledger.tx(async c=>{
   await this.ledger.authorize(c,principal,authority.contextId);await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
   const artifact=await this.options.quality.assertReady(c,artifactId,authority);
   if(artifact.intent_id!==intent.id||artifact.project_id!==this.projectId)throw new Refusal('MANAGED_SELECTION_MISMATCH');
   const existing=(await c.query('SELECT * FROM ac_managed_task_selections WHERE parent_intent_id=$1 AND task_id=$2',
    [bound.parentIntentId,bound.unit.taskId])).rows[0];
   const epoch=existing?Number(existing.manager_epoch):authority.epoch;
   const hash=digest({parentIntentId:bound.parentIntentId,contextId:authority.contextId,taskId:bound.unit.taskId,
    selectedIntentId:intent.id,artifactId:artifact.id,managerEpoch:epoch});
   if(existing){if(existing.selection_digest!==hash||epoch>authority.epoch)throw new Refusal('MANAGED_SELECTION_MISMATCH');return hash;}
   await c.query(`INSERT INTO ac_managed_task_selections(parent_intent_id,context_id,task_id,selected_intent_id,artifact_id,selection_digest,manager_epoch)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,[bound.parentIntentId,authority.contextId,bound.unit.taskId,intent.id,artifact.id,hash,epoch]);return hash;
  });
 }
 async replayManagedComposition(intent:Intent,authority:Authority,unit:ManagedUnit):Promise<boolean>{
  const bound=await readManagedUnit(this.ledger,intent),input=await readManagedInput(this.ledger,intent.id);
  if(!bound||unit.kind!=='composition'||digest(bound.unit)!==digest(unit))throw new Refusal('MANAGED_UNIT_MISMATCH');
  const saved=await this.ledger.tx(async c=>{
   await this.ledger.fence(c,authority,true);
   const row=(await c.query(`SELECT i.principal_id,o.state,o.manager_epoch,o.receipt,o.handle,o.native_session_id,
    g.state grant_state,g.role,g.resource_kind,g.account_id,g.profile_id,g.attempt_id,g.intent_id grant_intent,g.context_id grant_context,g.manager_epoch grant_epoch,g.physical_receipt,s.snapshot,s.digest
    FROM ac_intents i JOIN ac_operations o ON o.intent_id=i.id LEFT JOIN ac_capacity_grants g ON g.id=o.grant_id
    LEFT JOIN ac_managed_composition_sources s ON s.intent_id=i.id WHERE i.id=$1 AND i.context_id=$2 AND o.id=$3 FOR UPDATE OF o`,
    [intent.id,authority.contextId,intent.operation_id])).rows[0];
   if(!row)throw new Refusal('MANAGED_RECEIPT_MISMATCH');await this.ledger.authorize(c,row.principal_id,authority.contextId);
   if(row.state!=='completed'||row.grant_state!=='released')return null;
   if(row.role!=='programmer'||row.attempt_id!==unit.attemptId||row.grant_intent!==intent.id||row.grant_context!==authority.contextId||
      !((row.resource_kind==='local_compositor'&&row.account_id===null&&row.profile_id===null)||
        (row.resource_kind==='model'&&row.account_id!==null&&row.profile_id!==null))||
      Number(row.manager_epoch)!==Number(row.grant_epoch)||Number(row.manager_epoch)>authority.epoch||!row.native_session_id||
      row.receipt?.operationId!==intent.operation_id||row.receipt?.base!==input.base||row.receipt?.exitCode!==0||row.receipt?.synthetic!==true||
      row.physical_receipt?.state!=='exited'||row.physical_receipt?.exitCode!==0||row.physical_receipt?.source!=='managed-git-compositor'||
      !Number.isInteger(row.handle?.pid)||row.handle.pid<=0||row.handle?.operationId!==intent.operation_id||Number(row.handle?.epoch)!==Number(row.manager_epoch)||
      row.physical_receipt?.processId!==String(row.handle?.pid)||!row.snapshot||digest(row.snapshot)!==row.digest)
    throw new Refusal('MANAGED_RECEIPT_MISMATCH');
   const schema=z.array(z.object({unitId:z.string(),artifactId:z.uuid(),commit:z.string().regex(/^[a-f0-9]{40}$/),tree:z.string().regex(/^[a-f0-9]{40}$/),base:z.string().regex(/^[a-f0-9]{40}$/),writePaths:z.array(z.string())}).strict()).min(2).max(10);
   const sources=schema.parse(row.snapshot);
   if(digest(sources.map(s=>s.unitId))!==digest(input.sources))throw new Refusal('MANAGED_RECEIPT_MISMATCH');
   for(const source of sources){
    const frozen=bound.recipe.units.find(u=>u.id===source.unitId),artifact=await this.options.quality.assertReady(c,source.artifactId,authority);
    if(!frozen||frozen.kind!=='task'||artifact.intent_id!==frozen.intentId||artifact.project_id!==this.projectId||artifact.base_id!==input.base||
      artifact.commit_id!==source.commit||artifact.tree_id!==source.tree||source.base!==input.base||digest(source.writePaths)!==digest(frozen.writePaths))
     throw new Refusal('MANAGED_RECEIPT_MISMATCH');
    const evidence=(await c.query(`SELECT o.state,o.receipt,g.state grant_state,g.physical_receipt,j.state job_state,j.receipt job_receipt
     FROM ac_operations o JOIN ac_capacity_grants g ON g.id=o.grant_id JOIN ac_sandbox_jobs j ON j.id=o.id
     WHERE o.id=$1 AND o.intent_id=$2`,[frozen.operationId,frozen.intentId])).rows[0];
    if(evidence?.state!=='completed'||evidence.grant_state!=='released'||evidence.job_state!=='completed'||
      evidence.receipt?.commit!==source.commit||evidence.receipt?.tree!==source.tree||evidence.receipt?.base!==source.base||
      digest(evidence.physical_receipt)!==digest(evidence.job_receipt)||digest(evidence.receipt)!==digest(evidence.job_receipt?.implementation))
     throw new Refusal('MANAGED_RECEIPT_MISMATCH');
   }
   return {receipt:row.receipt,sources};
  });
  if(!saved)return false;
  for(const source of saved.sources){const frozen=bound.recipe.units.find(u=>u.id===source.unitId)!;
   const cwd=await this.options.git.managedPath(bound.parentIntentId,frozen.runId),identity=await this.options.git.identityAt(cwd,source.commit,source.base);
   if(identity.tree!==source.tree)throw new Refusal('MANAGED_RECEIPT_MISMATCH');}
  const cwd=await this.options.git.managedPath(bound.parentIntentId,unit.runId);
  const identity=await this.options.git.verifyComposition(cwd,saved.receipt.commit,saved.receipt.base,saved.sources.map(s=>s.commit));
  const registered=await this.options.git.identity(saved.receipt.commit,saved.receipt.base);
  if(identity.tree!==saved.receipt.tree||registered.tree!==saved.receipt.tree)throw new Refusal('MANAGED_RECEIPT_MISMATCH');
  return true;
 }
 async composeManaged(intent:Intent,authority:Authority,unit:ManagedUnit,sessionId:string,destination:string,
  sources:readonly {unitId:string;artifactId:string;cwd:string}[],runId?:string){
  z.uuid().parse(sessionId);
  const bound=await readManagedUnit(this.ledger,intent),input=await readManagedInput(this.ledger,intent.id);
  if(!bound||digest(bound.unit)!==digest(unit)||unit.kind!=='composition'||digest(sources.map(s=>s.unitId))!==digest(input.sources))
   throw new Refusal('MANAGED_UNIT_MISMATCH');
  await this.options.git.assertManagedPath(bound.parentIntentId,unit.runId,destination,false);
  const principal=(await this.ledger.pool.query('SELECT principal_id FROM ac_intents WHERE id=$1 AND context_id=$2',[intent.id,authority.contextId])).rows[0]?.principal_id;
  if(!principal)throw new Refusal('INTENT_SCOPE_MISMATCH',403);
  const identities=await this.ledger.tx(async c=>{
   await this.ledger.authorize(c,principal,authority.contextId);await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
   const items=[];
   for(const source of sources){
    const frozen=bound.recipe.units.find(u=>u.id===source.unitId);
    if(!frozen||frozen.kind!=='task')throw new Refusal('MANAGED_SOURCE_MISMATCH');
    const artifact=await this.options.quality.assertReady(c,source.artifactId,authority);
    if(artifact.intent_id!==frozen.intentId||artifact.context_id!==intent.context_id||artifact.base_id!==input.base)throw new Refusal('MANAGED_SOURCE_MISMATCH');
    items.push({commit:artifact.commit_id,tree:artifact.tree_id,base:artifact.base_id,writePaths:frozen.writePaths});
   }
   return items;
  });
  for(const source of sources){const frozen=bound.recipe.units.find(u=>u.id===source.unitId)!;
   await this.options.git.assertManagedPath(bound.parentIntentId,frozen.runId,source.cwd,true);}
  const capacity=new Capacity(this.ledger);let grant:Awaited<ReturnType<Capacity['reserveLocalCompositor']>>;
  const admissionWait=(reason:string|null)=>{if(runId)this.options.onAdmissionWait?.(runId,`composition:${intent.operation_id}`,reason);};
  try{
   for(;;){
    if(!this.running)throw new Refusal('RUNTIME_NOT_AUTHORIZED');
    // Pausing admission must not hide a cancellation or an expired fence.
    await this.ledger.tx(async c=>{await this.ledger.fence(c,authority,true);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);});
    try{grant=await capacity.reserveLocalCompositor(principal,{attemptId:unit.attemptId,intentId:intent.id,contextId:intent.context_id},authority);break;}
    catch(error){
     if(!(error instanceof Refusal)||!['CAPACITY_BUSY','CAPACITY_QUEUED','HUMAN_PAUSED','ADMISSION_CLOSED'].includes(error.code))throw error;
     admissionWait(error.code);await new Promise(resolve=>setTimeout(resolve,250));
    }
   }
  }finally{admissionWait(null);}
  await this.ledger.tx(async c=>{
   await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
   const snapshot=identities.map((value,index)=>({unitId:sources[index]!.unitId,artifactId:sources[index]!.artifactId,...value}));
   await c.query('INSERT INTO ac_managed_composition_sources(intent_id,snapshot,digest) VALUES($1,$2,$3) ON CONFLICT(intent_id) DO NOTHING',[intent.id,JSON.stringify(snapshot),digest(snapshot)]);
   const stored=(await c.query('SELECT snapshot,digest FROM ac_managed_composition_sources WHERE intent_id=$1',[intent.id])).rows[0];
   if(!stored||stored.digest!==digest(snapshot)||digest(stored.snapshot)!==stored.digest)throw new Refusal('MANAGED_SOURCE_MISMATCH');
   await requireProjectEnvironmentLaunch(c,{intentId:intent.id,base:input.base});
   const changed=await c.query("UPDATE ac_operations SET state='uncertain',grant_id=$2 WHERE id=$1 AND intent_id=$3 AND state='registered' AND manager_epoch=$4 AND (grant_id IS NULL OR grant_id=$2)",[intent.operation_id,grant.id,intent.id,authority.epoch]);
   if(!changed.rowCount)throw new Refusal('OPERATION_RECONCILIATION_REQUIRED');
  });
  let child:ChildProcess|undefined,monitor:ReturnType<typeof setInterval>|undefined;
  try{
   const result=await this.options.git.composeSupervised(input.base,identities.map((value,index)=>({...value,sourceRepo:sources[index]!.cwd})),destination,async processChild=>{
    child=processChild;this.children.add(processChild);processChild.once('exit',()=>this.children.delete(processChild));
    await new Promise<void>((ok,fail)=>{processChild.once('spawn',ok);processChild.once('error',fail);});
    const stat=await readFile(`/proc/${processChild.pid}/stat`,'utf8'),startTime=stat.slice(stat.lastIndexOf(')')+2).split(' ')[19];
    const bootId=(await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim();
    if(!/^\d+$/.test(startTime??''))throw new Refusal('PROCESS_IDENTITY_UNAVAILABLE');
    await this.ledger.tx(async c=>{
     await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
     for(const source of sources)await this.options.quality.assertReady(c,source.artifactId,authority);
     const eligible=await c.query(`SELECT g.id FROM ac_capacity_grants g JOIN ac_operations o ON o.grant_id=g.id JOIN ac_intents i ON i.id=o.intent_id
      WHERE g.id=$1 AND g.context_id=$2 AND g.manager_epoch=$3 AND g.state='reserved' AND g.intent_id=$4 AND g.attempt_id=$5
      AND g.project_id=$6 AND g.role='programmer' AND g.resource_kind='local_compositor' AND g.account_id IS NULL AND g.profile_id IS NULL
      AND o.id=$7 AND o.intent_id=$4 AND o.manager_epoch=$3 AND o.execution_attempt_id=$5 AND o.state='uncertain'
      AND i.parent_intent_id=$8 AND i.parent_unit_id=$9 AND i.run_id=$10 FOR UPDATE OF g,o`,
      [grant.id,authority.contextId,authority.epoch,intent.id,unit.attemptId,this.projectId,intent.operation_id,bound.parentIntentId,unit.id,unit.runId]);
     if(!eligible.rowCount)throw new Refusal('GRANT_NOT_ELIGIBLE');
     await c.query("UPDATE ac_capacity_grants SET state='running' WHERE id=$1",[grant.id]);
     const changed=await c.query("UPDATE ac_operations SET state='running',native_session_id=$2,handle=$3 WHERE id=$1 AND state='uncertain' AND manager_epoch=$4",[intent.operation_id,sessionId,{pid:processChild.pid,startTime,bootId,operationId:intent.operation_id,epoch:authority.epoch,synthetic:true},authority.epoch]);
     if(!changed.rowCount)throw new Refusal('OPERATION_RECONCILIATION_REQUIRED');
    });
    let checking=false;monitor=setInterval(()=>{if(checking)return;checking=true;void this.ledger.tx(async c=>{await this.ledger.fence(c,authority,true);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);}).catch(()=>stop(child)).finally(()=>{checking=false;});},500);
   });
   const identity=await this.options.git.identity(result.commit,result.base);
   if(identity.tree!==result.tree)throw new Refusal('MANAGED_COMPOSITION_MISMATCH');
   const receipt={operationId:intent.operation_id,commit:result.commit,tree:result.tree,base:result.base,exitCode:0,synthetic:true};
   await this.ledger.tx(async c=>{
    await this.ledger.fence(c,authority,true);
    const released=await c.query("UPDATE ac_capacity_grants SET state='released',physical_receipt=$2 WHERE id=$1 AND manager_epoch=$3 AND state='running' AND resource_kind='local_compositor' AND intent_id=$4 AND attempt_id=$5 AND context_id=$6 AND role='programmer' AND account_id IS NULL AND profile_id IS NULL",[grant.id,{state:'exited',processId:String(child?.pid),exitCode:0,source:'managed-git-compositor'},authority.epoch,intent.id,unit.attemptId,authority.contextId]);
    const completed=await c.query("UPDATE ac_operations SET state='completed',receipt=$2 WHERE id=$1 AND intent_id=$4 AND grant_id=$5 AND state='running' AND manager_epoch=$3",[intent.operation_id,receipt,authority.epoch,intent.id,grant.id]);
    if(!released.rowCount||!completed.rowCount)throw new Refusal('OPERATION_RECONCILIATION_REQUIRED');
   });
   return receipt;
  }finally{if(monitor)clearInterval(monitor);stop(child);}
 }
 /** Reattach a completed node after controller loss. Only saved, authenticated
  * results are replayable here; uncertain or absent effects are never relaunched. */
 async canReplayCompleted(intent:Intent,authority:Authority,nodeId:string,sessionId:string){
  const parsed=nodeSchema.safeParse(nodeId);if(!parsed.success||!z.uuid().safeParse(sessionId).success)return false;
  const node=parsed.data;
  const saved=await this.ledger.tx(async c=>{
   await this.ledger.fence(c,authority,true);
   await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
   const bound=(await c.query(`SELECT i.principal_id,x.quality_revision,x.target_ref,x.digest,p.snapshot,p.digest policy_digest
    FROM ac_intents i JOIN ac_execution_contracts x ON x.intent_id=i.id
    JOIN ac_quality_policies p ON p.project_id=x.project_id AND p.revision=x.quality_revision
    WHERE i.id=$1 AND i.run_id=$2 AND i.context_id=$3 AND x.project_id=$4`,[intent.id,intent.run_id,authority.contextId,this.projectId])).rows[0];
   if(!bound)return null;
   await this.ledger.authorize(c,bound.principal_id,authority.contextId);
   if(bound.digest!==digest({qualityRevision:bound.quality_revision,targetRef:bound.target_ref})||digest(bound.snapshot)!==bound.policy_digest)
    throw new Refusal('EXECUTION_CONTRACT_MISMATCH');
   const allowed=this.options.allowedTargets??(this.options.targetRef?[this.options.targetRef]:[]);
   if(!allowed.includes(bound.target_ref))throw new Refusal('INTEGRATION_TARGET_FORBIDDEN',403);
   const policy=QualityPolicy.parse(bound.snapshot);
   if((await c.query("SELECT 1 FROM ac_capacity_grants WHERE intent_id=$1 AND state<>'released' LIMIT 1",[intent.id])).rowCount)return null;
   const sessions=node==='review'&&policy.requiredReviews>1?Array.from({length:policy.requiredReviews},(_,index)=>reviewSession(sessionId,index)):[sessionId];
   const stages=(await c.query(`SELECT s.*,g.state grant_state,g.physical_receipt,j.state job_state FROM ac_stage_operations s
    LEFT JOIN ac_capacity_grants g ON g.id=s.grant_id LEFT JOIN ac_sandbox_jobs j ON j.id=s.id
    WHERE s.intent_id=$1 AND s.node_id=$2 AND s.session_id=ANY($3::uuid[])`,[intent.id,node,sessions])).rows;
   if(node==='judge'&&!policy.requireJudge)return {principal:bound.principal_id,stages:[],skip:true};
   if(stages.length!==sessions.length||stages.some(s=>s.state!=='completed'||Number(s.manager_epoch)>authority.epoch))return null;
   for(const stage of stages){
    const waiver=node==='qa'?qaWaiverStageReceipt(stage.receipt):null;
    if(waiver){
     if(stage.grant_id||!await explicitQaWaiverStageReady(c,authority.contextId,waiver.artifactId))return null;
     continue;
    }
    if(node==='integrate'){
     const applied=(await c.query(`SELECT x.receipt FROM ac_integration_intents x JOIN ac_artifacts a ON a.id=x.artifact_id
      LEFT JOIN ac_artifact_rebases r ON r.artifact_id=a.id
      WHERE a.intent_id=$1 AND x.target_ref=$2 AND x.state IN ('integrated','rejected')
      ORDER BY (x.state='integrated') DESC, COALESCE(r.attempt,0) DESC LIMIT 1`,[intent.id,bound.target_ref])).rows[0];
     if(!applied||!stage.receipt?.integration||digest(applied.receipt)!==digest(stage.receipt.integration))return null;
    }else if(stage.grant_state!=='released'||!stage.physical_receipt||
      (stage.job_state!==null&&!['completed','failed'].includes(stage.job_state))||
      stage.receipt?.verification?.sessionId!==stage.session_id||stage.receipt?.verification?.grantId!==stage.grant_id||
      stage.receipt?.verification?.policyRevision!==bound.quality_revision||
      stage.receipt?.verification?.kind!==(node==='review'?'review':node))return null;
   }
   return {principal:bound.principal_id,stages,skip:false};
  });
  if(!saved)return false;
  for(const stage of saved.stages){
   if(node==='integrate'||qaWaiverStageReceipt(stage.receipt))continue;
   await this.options.quality.record(saved.principal,stage.receipt.verification,stage.receipt.signature,authority);
  }
  return true;
 }
 /** Adopt only preparations whose durable state proves no executor launched.
  * Running/uncertain effects remain owned by physical reconciliation. */
 async prepareUnstartedNode(intent:Intent,authority:Authority,nodeId:string,sessionId:string){
  const parsed=nodeSchema.safeParse(nodeId);if(!parsed.success||!z.uuid().safeParse(sessionId).success)return false;
  const node=parsed.data;
  const saved=await this.ledger.tx(async c=>{
   await this.ledger.fence(c,authority,true);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
   const bound=(await c.query(`SELECT i.principal_id,x.quality_revision,x.target_ref,x.digest,p.snapshot,p.digest policy_digest
    FROM ac_intents i JOIN ac_execution_contracts x ON x.intent_id=i.id
    JOIN ac_quality_policies p ON p.project_id=x.project_id AND p.revision=x.quality_revision
    WHERE i.id=$1 AND i.run_id=$2 AND i.context_id=$3 AND x.project_id=$4`,[intent.id,intent.run_id,authority.contextId,this.projectId])).rows[0];
   if(!bound)return null;
   await this.ledger.authorize(c,bound.principal_id,authority.contextId);
   if(bound.digest!==digest({qualityRevision:bound.quality_revision,targetRef:bound.target_ref})||digest(bound.snapshot)!==bound.policy_digest)throw new Refusal('EXECUTION_CONTRACT_MISMATCH');
   const allowed=this.options.allowedTargets??(this.options.targetRef?[this.options.targetRef]:[]);
   if(!allowed.includes(bound.target_ref))throw new Refusal('INTEGRATION_TARGET_FORBIDDEN',403);
   const policy=QualityPolicy.parse(bound.snapshot);
   const sessions=node==='review'&&policy.requiredReviews>1?Array.from({length:policy.requiredReviews},(_,index)=>reviewSession(sessionId,index)):[sessionId];
   const stages=(await c.query(`SELECT s.*,g.id old_grant,g.state grant_state,g.physical_receipt,
    EXISTS(SELECT 1 FROM ac_stage_execution_launches l WHERE l.stage_id=s.id) launched,
    EXISTS(SELECT 1 FROM ac_sandbox_jobs j WHERE j.id=s.id) has_job
    FROM ac_stage_operations s LEFT JOIN ac_capacity_grants g ON g.attempt_id=s.attempt_id
    WHERE s.intent_id=$1 AND s.node_id=$2 FOR UPDATE OF s`,[intent.id,node])).rows;
   if(stages.some(s=>!sessions.includes(s.session_id)||Number(s.manager_epoch)>authority.epoch))return null;
   const integrations=node==='integrate'?(await c.query(`SELECT t.*,COALESCE(r.attempt,0) rebase_attempt
    FROM ac_integration_intents t JOIN ac_artifacts a ON a.id=t.artifact_id
    LEFT JOIN ac_artifact_rebases r ON r.artifact_id=a.id
    WHERE a.intent_id=$1 AND t.target_ref=$2 ORDER BY COALESCE(r.attempt,0) DESC`,[intent.id,bound.target_ref])).rows:[];
   const integration=integrations[0]??null;
   const latestIntegrationRebase=node==='integrate'?(await c.query<{attempt:number;integration_rebases:number}>(`SELECT r.attempt,
    (SELECT count(*)::int FROM ac_artifact_rebases r2 WHERE r2.intent_id=$1 AND r2.target_ref=$2
      AND EXISTS(SELECT 1 FROM ac_integration_intents prev WHERE prev.artifact_id=r2.source_artifact_id AND prev.target_ref=r2.target_ref
        AND prev.state='rejected' AND prev.receipt->>'reason'='BASE_MOVED')) AS integration_rebases
    FROM ac_artifact_rebases r WHERE r.intent_id=$1 AND r.target_ref=$2
      AND EXISTS(SELECT 1 FROM ac_integration_intents prev WHERE prev.artifact_id=r.source_artifact_id AND prev.target_ref=r.target_ref
        AND prev.state='rejected' AND prev.receipt->>'reason'='BASE_MOVED')
    ORDER BY r.attempt DESC LIMIT 1`,[intent.id,bound.target_ref])).rows[0]:undefined;
   const latestRebaseAttempt=latestIntegrationRebase?Number(latestIntegrationRebase.attempt):0;
   const integrationRebaseCount=latestIntegrationRebase?Number(latestIntegrationRebase.integration_rebases):0;
   const canResumeRebase=node==='integrate'&&typeof this.options.git.rebase==='function'&&
    !integrations.some(t=>Number(t.manager_epoch)>authority.epoch||t.state==='uncertain'||t.state==='integrated'||
     (t.state==='rejected'&&t.receipt?.reason!=='BASE_MOVED'))&&
    (latestRebaseAttempt>0
      ?(integrationRebaseCount<=MAX_INTEGRATION_REBASES&&(!integration||Number(integration.rebase_attempt)<latestRebaseAttempt||integration.state==='registered'||(integration.state==='rejected'&&integrationRebaseCount<MAX_INTEGRATION_REBASES)))
      :(integration?.state==='rejected'&&integration?.receipt?.reason==='BASE_MOVED'));
   if(!canResumeRebase&&integration&&(integration.state!=='registered'||Number(integration.manager_epoch)>authority.epoch))return null;
   const rebaseChildStages=canResumeRebase&&latestRebaseAttempt>0?(await c.query(`SELECT s.*,g.id old_grant,g.state grant_state,g.physical_receipt,
    EXISTS(SELECT 1 FROM ac_stage_execution_launches l WHERE l.stage_id=s.id) launched,
    EXISTS(SELECT 1 FROM ac_sandbox_jobs j WHERE j.id=s.id) has_job
    FROM ac_stage_operations s LEFT JOIN ac_capacity_grants g ON g.attempt_id=s.attempt_id
    WHERE s.intent_id=$1 AND s.session_id=ANY($2::uuid[]) FOR UPDATE OF s`,
    [intent.id,rebaseAttemptSessions(sessionId,latestRebaseAttempt,policy.requiredReviews)])).rows:[];
   if(rebaseChildStages.some(s=>Number(s.manager_epoch)>authority.epoch))return null;
   const preparations=[...stages.filter(s=>s.state!=='completed'),...rebaseChildStages.filter(s=>s.state!=='completed')];
   for(const stage of preparations){
    const beforeCas=stage.node_id==='integrate'&&(integration?.state==='registered'||canResumeRebase);
    if((stage.state!=='registered'&&!beforeCas)||stage.handle||stage.started_at||stage.launched||stage.has_job)return null;
    if(stage.old_grant&&(stage.grant_state!=='reserved'&&!(stage.grant_state==='released'&&stage.physical_receipt?.state==='not_started')))return null;
    if(stage.grant_state==='reserved'&&stage.physical_receipt)return null;
   }
   const safeGrants=preparations.filter(s=>s.old_grant).map(s=>s.old_grant);
   if((await c.query("SELECT 1 FROM ac_capacity_grants WHERE intent_id=$1 AND state<>'released' AND NOT(id=ANY($2::uuid[])) LIMIT 1",[intent.id,safeGrants])).rowCount)return null;
   if((await c.query(`SELECT 1 FROM ac_sandbox_jobs j JOIN ac_capacity_grants g ON g.id=j.grant_id
    WHERE g.intent_id=$1 AND j.state NOT IN ('completed','failed') LIMIT 1`,[intent.id])).rowCount)return null;
   if((await c.query(`SELECT 1 FROM ac_remote_operations WHERE intent_id=$1 AND state NOT IN ('completed','failed','canceled_confirmed') LIMIT 1`,[intent.id])).rowCount)return null;
   const completed=stages.filter(s=>s.state==='completed');
   if(node==='integrate'&&completed.length)return null; // terminal path belongs to canReplayCompleted
   for(const stage of completed){
    if(stage.grant_state!=='released'||!stage.physical_receipt||stage.receipt?.verification?.sessionId!==stage.session_id||
     stage.receipt?.verification?.grantId!==stage.old_grant||stage.receipt?.verification?.policyRevision!==bound.quality_revision||
     stage.receipt?.verification?.kind!==(node==='review'?'review':node))return null;
   }
   for(const stage of preparations){
    if(Number(stage.manager_epoch)===authority.epoch&&stage.state==='registered'&&!stage.old_grant)continue;
    if(stage.grant_state==='reserved')await c.query("UPDATE ac_capacity_grants SET state='released',physical_receipt=$2 WHERE id=$1 AND state='reserved'",
     [stage.old_grant,{state:'not_started',source:'fenced-stage-adoption',stageId:stage.id}]);
    const nextAttempt=randomUUID();
    await c.query('DELETE FROM ac_capacity_waits WHERE attempt_id=$1',[stage.attempt_id]);
    await c.query("UPDATE ac_stage_operations SET manager_epoch=$2,attempt_id=$3,grant_id=NULL,state='registered' WHERE id=$1",[stage.id,authority.epoch,nextAttempt]);
    await c.query("INSERT INTO ac_audit(context_id,kind,detail) VALUES($1,'stage.adopted_before_launch',$2)",
     [authority.contextId,{stageId:stage.id,oldEpoch:Number(stage.manager_epoch),oldAttemptId:stage.attempt_id,attemptId:nextAttempt}]);
   }
   if(integration&&integration.state==='registered'&&Number(integration.manager_epoch)<authority.epoch)await c.query("UPDATE ac_integration_intents SET manager_epoch=$2 WHERE id=$1 AND state='registered'",[integration.id,authority.epoch]);
   return {principal:bound.principal_id,completed};
  });
  if(!saved)return false;
  for(const stage of saved.completed)await this.options.quality.record(saved.principal,stage.receipt.verification,stage.receipt.signature,authority);
  return true;
 }
 start(intent:Intent,authority:Authority,nodeId:string,spec:AgentRunSpec,onEvent?:((event:AgentEvent)=>void),internalReview=false,qualityVerdict=false,verdictRetry=0,verdictChain:readonly string[]=[],overrideArtifact?:ArtifactRow):AgentSession{
  const node=nodeSchema.parse(nodeId),sessionId=z.uuid().parse(spec.sessionId);
  const notify=onEvent;
  if(qualityVerdict)onEvent=event=>{if(event.type!=='done')notify?.(event);};
  let child:ChildProcess|undefined,open=true,canceled=false;
  const nested=new Set<AgentSession>();
  const admissionWait=(reason:string|null)=>{const runId=spec.env?.CEZ_TASK_ID;if(runId)this.options.onAdmissionWait?.(runId,`stage:${node}:${sessionId}`,reason);};
  const retryVerdict=async()=>{
   if(verdictRetry>=MAX_VERDICT_RETRIES)throw new Refusal('NATIVE_VERIFICATION_VERDICT_INVALID');
   onEvent?.({type:'text',text:`Stage ${node} had no usable verdict. Retry ${verdictRetry+1} of ${MAX_VERDICT_RETRIES}.`});
   // The retry returns its raw result; this session's own quality wrapper reports the verdict once.
   const retry=this.start(intent,authority,node,{...spec,sessionId:verdictRetrySession(sessionId,verdictRetry+1)},onEvent,node==='review'?true:internalReview,false,verdictRetry+1,[...verdictChain,sessionId],overrideArtifact);
   nested.add(retry);
   try{return await retry.result;}finally{nested.delete(retry);}
  };
  const result=(async()=>{
   if(!this.running)throw new Refusal('RUNTIME_NOT_AUTHORIZED');
   const contract=await this.ledger.tx(async c=>{
    await this.ledger.fence(c,authority,true);
    const row=(await c.query('SELECT * FROM ac_execution_contracts WHERE intent_id=$1 AND project_id=$2',[intent.id,this.projectId])).rows[0];
    if(!row||row.digest!==digest({qualityRevision:row.quality_revision,targetRef:row.target_ref}))throw new Refusal('EXECUTION_CONTRACT_MISMATCH');
    const allowed=this.options.allowedTargets??(this.options.targetRef?[this.options.targetRef]:[]);
    if(!allowed.includes(row.target_ref))throw new Refusal('INTEGRATION_TARGET_FORBIDDEN',403);
    return row;
   });
   if(node==='judge'){
    const row=(await this.ledger.pool.query('SELECT snapshot,digest FROM ac_quality_policies WHERE project_id=$1 AND revision=$2',
      [this.projectId,contract.quality_revision])).rows[0];
    const policy=QualityPolicy.parse(row?.snapshot);
    if(digest(policy)!==row.digest)throw new Refusal('QUALITY_POLICY_DIGEST_MISMATCH');
    if(!policy.requireJudge){const text='Synthetic judge not required by the frozen policy.';onEvent?.({type:'text',text});onEvent?.({type:'done'});return {text,toolCalls:[],tokensUsed:0};}
   }
   if(node==='review'&&!internalReview){
    const stored=(await this.ledger.pool.query('SELECT snapshot,digest FROM ac_quality_policies WHERE project_id=$1 AND revision=$2',
      [this.projectId,contract.quality_revision])).rows[0];
    if(!stored)throw new Refusal('QUALITY_POLICY_REQUIRED');
    const policy=QualityPolicy.parse(stored.snapshot);
    if(digest(policy)!==stored.digest)throw new Refusal('QUALITY_POLICY_DIGEST_MISMATCH');
    if(policy.requiredReviews>1){
     let next=0;
     const worker=async()=>{
      for(;;){
       const index=next++;if(index>=policy.requiredReviews)return;
       let announced=false,reviewerWaits=0;
       for(;;){
        if(canceled||!this.running)throw new Refusal('STAGE_CANCELED');
        const reviewer=this.start(intent,authority,'review',{...spec,sessionId:reviewSession(sessionId,index)},undefined,true,false,0,[],overrideArtifact);
        nested.add(reviewer);
        try{await reviewer.result;onEvent?.({type:'text',text:`Synthetic reviewer ${index+1}/${policy.requiredReviews} completed.`});break;}
        catch(error){
         if(!(error instanceof Refusal)||!['CAPACITY_BUSY','CAPACITY_QUEUED','NO_ELIGIBLE_CAPACITY','HUMAN_PAUSED','ADMISSION_CLOSED'].includes(error.code))throw error;
         if(!announced){onEvent?.({type:'text',text:`Synthetic reviewer ${index+1} waiting for an authorized slot.`});announced=true;}
         await new Promise(resolve=>setTimeout(resolve,backoffMs(reviewerWaits++,1000,5000)));
        }finally{nested.delete(reviewer);}
       }
      }
     };
     try{await Promise.all(Array.from({length:policy.requiredReviews},()=>worker()));}
     finally{for(const reviewer of nested)reviewer.hardStop?.();}
     const text=`Synthetic review council completed: ${policy.requiredReviews} independent sessions.`;
     onEvent?.({type:'text',text});onEvent?.({type:'done'});return {text,toolCalls:[],tokensUsed:0};
    }
   }
   const principal=(await this.ledger.pool.query('SELECT principal_id FROM ac_intents WHERE id=$1 AND context_id=$2',[intent.id,authority.contextId])).rows[0]?.principal_id;
   if(!principal)throw new Refusal('INTENT_SCOPE_MISMATCH',403);
   const stage=await this.ledger.tx(async c=>{
    await this.ledger.authorize(c,principal,authority.contextId);await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
    const frozen=(await c.query('SELECT digest FROM ac_execution_contracts WHERE intent_id=$1 AND project_id=$2',[intent.id,this.projectId])).rows[0];
    if(!frozen||frozen.digest!==contract.digest)throw new Refusal('EXECUTION_CONTRACT_MISMATCH');
    const inserted=await c.query(`INSERT INTO ac_stage_operations(id,intent_id,node_id,session_id,attempt_id,manager_epoch,state)
     VALUES($1,$2,$3,$4,$5,$6,'registered') ON CONFLICT(intent_id,node_id,session_id) DO NOTHING RETURNING *`,
     [randomUUID(),intent.id,node,sessionId,randomUUID(),authority.epoch]);
    return inserted.rows[0]??(await c.query('SELECT * FROM ac_stage_operations WHERE intent_id=$1 AND node_id=$2 AND session_id=$3',[intent.id,node,sessionId])).rows[0];
   });
   if(Number(stage.manager_epoch)>authority.epoch||(stage.state!=='completed'&&Number(stage.manager_epoch)!==authority.epoch))throw new Refusal('STAGE_RECONCILIATION_REQUIRED');
   if(stage.state==='completed'){
    if(node==='integrate'){
     if(stage.receipt?.integration?.status!=='integrated')throw new Refusal(typeof stage.receipt?.rebaseFailureCode==='string'?stage.receipt.rebaseFailureCode:'INTEGRATION_REJECTED');
    }else{
     const waiver=node==='qa'?qaWaiverStageReceipt(stage.receipt):null;
     if(waiver){
      if(!await this.ledger.tx(c=>explicitQaWaiverStageReady(c,authority.contextId,waiver.artifactId)))throw new Refusal('QA_WAIVER_STALE');
     }else{
      const expected=node==='review'?'review':node;
      if(stage.receipt?.invalidVerdict===true&&(node==='review'||node==='judge'))return await retryVerdict();
      if(stage.receipt?.verification?.kind!==expected)throw new Refusal('VERIFICATION_RECEIPT_MISSING');
      await this.options.quality.record(principal,stage.receipt.verification,stage.receipt.signature,authority);
      if(stage.receipt.verification.status!=='passed'||stage.receipt.verification.exitCode!==0)throw new Refusal('VERIFICATION_FAILED');
     }
    }
    return {text:`Recorded ${node} result ${stage.id}`,toolCalls:[],tokensUsed:0};
   }
   if(stage.state!=='registered'){
    if(node==='qa'&&stage.grant_id&&this.options.nativeQa&&(stage.state==='uncertain'||stage.state==='running')){
     const job=(await this.ledger.pool.query('SELECT state,artifact_id FROM ac_native_qa_jobs WHERE id=$1 AND context_id=$2',[stage.id,authority.contextId])).rows[0];
     if(job&&(job.state==='completed'||job.state==='failed')){
      const resumed=(await this.ledger.pool.query<ArtifactRow>('SELECT * FROM ac_artifacts WHERE id=$1 AND context_id=$2 AND intent_id=$3',[job.artifact_id,authority.contextId,intent.id])).rows[0];
      if(!resumed)throw new Refusal('NATIVE_QA_ARTIFACT_MISMATCH');
      const verified=await this.runNativeQa(principal,intent,authority,stage,stage.grant_id,resumed,()=>canceled||!this.running);
      if(verified.status!=='passed')throw new Refusal('VERIFICATION_FAILED');
      const text=`Recorded qa result ${stage.id}`;onEvent?.({type:'text',text});onEvent?.({type:'done'});return {text,toolCalls:[],tokensUsed:0};
     }
    }
    throw new Refusal('STAGE_RECONCILIATION_REQUIRED');
   }
   const implementation=(await this.ledger.pool.query('SELECT * FROM ac_operations WHERE intent_id=$1',[intent.id])).rows[0];
   if(implementation?.state!=='completed'||!implementation.receipt?.commit||!implementation.native_session_id)throw new Refusal('IMPLEMENTATION_EVIDENCE_MISSING');
   const source=implementation.receipt;
   const managed=await readManagedUnit(this.ledger,intent);
   const nativeStage=source.synthetic===false||managed?.recipe.mode==='native';
   const taskId=managed?.unit.kind==='task'?managed.unit.taskId??null:null;
   const correctionRevision=managed?.unit.correctionRevision??0;
   const risk=await this.ledger.tx(c=>expectedArtifactRisk(c,intent.id,authority.contextId,contract.quality_revision));
   if(nativeStage&&node==='qa'&&risk!=='low'&&!this.options.nativeQa)throw new Refusal('NATIVE_QA_EXECUTOR_REQUIRED');
   if(nativeStage&&node!=='qa'&&node!=='integrate'&&!this.options.nativeVerification)throw new Refusal('NATIVE_VERIFICATION_EXECUTOR_REQUIRED');
   if(managed?.unit.kind==='task'&&source.synthetic!==false){
    await this.options.git.assertManagedPath(managed.parentIntentId,managed.unit.runId,spec.cwd,true);
    await this.ledger.tx(async c=>{
     await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
     const operation=(await c.query("SELECT receipt,state FROM ac_operations WHERE id=$1 AND intent_id=$2 FOR UPDATE",[intent.operation_id,intent.id])).rows[0];
     if(operation?.state!=='completed'||digest(operation.receipt)!==digest(source))throw new Refusal('IMPLEMENTATION_EVIDENCE_MISSING');
     const imported=await this.options.git.import(spec.cwd,source.commit,source.base);
     if(imported.tree!==source.tree)throw new Refusal('MANAGED_SOURCE_MISMATCH');
    });
   }
   const declaredWritePaths=async():Promise<string[]>=>{
    if(managed?.unit.writePaths?.length)return [...managed.unit.writePaths];
    const row=(await this.ledger.pool.query('SELECT snapshot FROM ac_native_task_inputs WHERE intent_id=$1',[intent.id])).rows[0];
    const paths=row?.snapshot?.writePaths;
    return Array.isArray(paths)&&paths.every((p:unknown)=>typeof p==='string')?paths:[];
   };
   const baseArtifact=overrideArtifact??await this.options.quality.register(principal,{id:artifactId(intent.id,source.commit),contextId:intent.context_id,intentId:intent.id,
    implementationGrantId:implementation.grant_id,implementationSessionId:implementation.native_session_id,policyRevision:contract.quality_revision,
    commit:source.commit,tree:source.tree,base:source.base,risk},authority);
   const latestRebase=overrideArtifact?undefined:(await this.ledger.pool.query<ArtifactRow&{attempt:number;is_integration_rebase:boolean;integration_rebases:number}>(`SELECT a.*,r.attempt,
    EXISTS(SELECT 1 FROM ac_integration_intents prev WHERE prev.artifact_id=r.source_artifact_id AND prev.target_ref=r.target_ref
      AND prev.state='rejected' AND prev.receipt->>'reason'='BASE_MOVED') AS is_integration_rebase,
    (SELECT count(*)::int FROM ac_artifact_rebases r2 WHERE r2.intent_id=$1 AND r2.target_ref=$2
      AND EXISTS(SELECT 1 FROM ac_integration_intents prev WHERE prev.artifact_id=r2.source_artifact_id AND prev.target_ref=r2.target_ref
        AND prev.state='rejected' AND prev.receipt->>'reason'='BASE_MOVED')) AS integration_rebases
    FROM ac_artifact_rebases r JOIN ac_artifacts a ON a.id=r.artifact_id
    WHERE r.intent_id=$1 AND r.target_ref=$2 ORDER BY r.attempt DESC LIMIT 1`,[intent.id,contract.target_ref])).rows[0];
   let artifact:ArtifactRow=overrideArtifact??latestRebase??baseArtifact;
   if(canceled||!this.running)throw new Refusal('STAGE_CANCELED');
   // Rebase onto current targetRef before paying for first QA/review whenever this unit integrates directly and targetRef already moved.
   if(!overrideArtifact&&!latestRebase&&(node==='qa'||node==='review')&&typeof this.options.git.rebase==='function'&&typeof this.options.git.resolveTarget==='function'){
    const directTarget=!managed||Object.values(managed.recipe.bindings).some(b=>b.unitId===managed.unit.id&&b.phase==='integrate');
    if(directTarget){
     const key=`${intent.id}:${contract.target_ref}`;
     let pending=this.preRebaseInFlight.get(key);
     if(!pending){
      pending=(async()=>{
       const hasEvidence=Boolean((await this.ledger.pool.query('SELECT 1 FROM ac_verification_evidence WHERE artifact_id=$1 LIMIT 1',[baseArtifact.id])).rowCount);
       if(hasEvidence)return null;
       const targetHead=await this.options.git.resolveTarget(contract.target_ref);
       if(targetHead===baseArtifact.base_id)return null;
       if(canceled||!this.running)throw new Refusal('STAGE_CANCELED');
       const rebased=await this.options.git.rebase(baseArtifact.commit_id,baseArtifact.base_id,contract.target_ref,await declaredWritePaths());
       if(rebased.status==='conflict')throw new Refusal('INTEGRATION_REBASE_CONFLICT');
       if(rebased.status==='empty')throw new Refusal('INTEGRATION_REBASE_EMPTY');
       if(rebased.status!=='rebased')return null;
       return await this.options.quality.registerRebased(principal,{
        id:artifactId(intent.id,rebased.commit),sourceArtifactId:baseArtifact.id,targetRef:contract.target_ref,
        attempt:1,commit:rebased.commit,tree:rebased.tree,base:rebased.base},authority);
      })();
      this.preRebaseInFlight.set(key,pending);
      void pending.finally(()=>{if(this.preRebaseInFlight.get(key)===pending)this.preRebaseInFlight.delete(key);}).catch(()=>{/* caller awaits pending directly */});
     }
     const rebasedArtifact=await pending;
     if(rebasedArtifact){
      artifact=rebasedArtifact;
      onEvent?.({type:'text',text:`Base moved on ${contract.target_ref}; rebased onto ${rebasedArtifact.base_id.slice(0,12)} before ${node}.`});
     }
    }
   }
   if(canceled||!this.running)throw new Refusal('STAGE_CANCELED');
   if(node==='qa'&&!overrideArtifact){
    const settled=await this.ledger.tx(c=>settleExplicitQaWaiver(c,{contextId:authority.contextId,artifactId:artifact.id,taskId,correctionRevision}));
    if(settled.disposition==='blocked')throw new Refusal('VERIFICATION_NOT_PASSED');
    if(settled.disposition==='not_required'){
     await this.ledger.tx(async c=>{
      await this.ledger.fence(c,authority,true);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
      const updated=await c.query("UPDATE ac_stage_operations SET state='completed',receipt=$2,finished_at=clock_timestamp() WHERE id=$1 AND state='registered' AND grant_id IS NULL",[stage.id,settled.receipt]);
      if(!updated.rowCount)throw new Refusal('STAGE_RECONCILIATION_REQUIRED');
     });
     const text=`QA not required for artifact ${artifact.id}`;onEvent?.({type:'text',text});onEvent?.({type:'done'});
     return {text,toolCalls:[],tokensUsed:0};
    }
   }
   if(nativeStage&&node==='qa'&&!this.options.nativeQa)throw new Refusal('NATIVE_QA_EXECUTOR_REQUIRED');
   if(node==='judge')await this.ledger.tx(c=>this.options.quality.assertReady(c,artifact.id,authority,{ignoreJudge:true}));
   if(node==='integrate'){
    const waitPrepare=async(targetArtifact:ArtifactRow)=>{
     const prepare=()=>this.options.quality.prepareIntegration(principal,targetArtifact.id,authority,contract.target_ref);
     let announced=false,integrationWaits=0;
     for(;;){
      if(canceled||!this.running)throw new Refusal('STAGE_CANCELED');
      try{const prepared=await prepare();admissionWait(null);return prepared;}
      catch(error){
       if(!(error instanceof Refusal)||!['INTEGRATION_APPROVAL_REQUIRED','HUMAN_PAUSED','ADMISSION_CLOSED'].includes(error.code))throw error;
       admissionWait(error.code);
       if(!announced){onEvent?.({type:'text',text:'Integration is waiting for an authorized approval or admission. No Git effect started.'});announced=true;}
       await new Promise(resolve=>setTimeout(resolve,backoffMs(integrationWaits++,1000,5000)));
      }
     }
    };
    const runNestedStage=async(stageNode:'qa'|'review'|'judge',attempt:number,targetArtifact:ArtifactRow)=>{
     const childSession=this.start(intent,authority,stageNode,{...spec,sessionId:rebaseStageSession(sessionId,attempt,stageNode)},undefined,false,false,0,[],targetArtifact);
     nested.add(childSession);
     try{await childSession.result;}finally{nested.delete(childSession);}
    };
    const verifyRebasedArtifact=async(attempt:number,targetArtifact:ArtifactRow,priorReceipt:unknown)=>{
     try{
      await runNestedStage('qa',attempt,targetArtifact);
      await runNestedStage('review',attempt,targetArtifact);
      await runNestedStage('judge',attempt,targetArtifact);
     }catch(error){
      if(error instanceof Refusal&&(error.code==='VERIFICATION_FAILED'||error.code==='QA_MODEL_REJECTED')){
       await this.ledger.tx(async c=>{await this.ledger.fence(c,authority,true);
        await c.query("UPDATE ac_stage_operations SET state='completed',receipt=$2,finished_at=clock_timestamp() WHERE id=$1",[stage.id,{integration:priorReceipt,rebaseFailureCode:error.code}]);});
      }
      throw error;
     }
    };
    let currentArtifact:ArtifactRow=latestRebase??baseArtifact;
    let rebaseAttempt=latestRebase?Number(latestRebase.attempt):0;
    let integrationRebases=latestRebase?Number(latestRebase.integration_rebases):0;
    const existingIntegration=(await this.ledger.pool.query('SELECT id,state,receipt FROM ac_integration_intents WHERE artifact_id=$1 AND target_ref=$2',[currentArtifact.id,contract.target_ref])).rows[0];
    if(existingIntegration?.state==='uncertain')throw new Refusal('STAGE_RECONCILIATION_REQUIRED');
    const integrator=new Integrator(this.ledger,this.options.quality,this.options.git,this.projectId,contract.target_ref);
    let receipt:Awaited<ReturnType<Integrator['integrate']>>;
    if(existingIntegration?.state==='integrated'||existingIntegration?.state==='rejected'){
     await this.ledger.tx(async c=>{await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
      await c.query("UPDATE ac_stage_operations SET state='uncertain' WHERE id=$1 AND state='registered'",[stage.id]);});
     receipt=existingIntegration.receipt;
    }else{
     if(latestRebase?.is_integration_rebase){
      const priorReceipt=(await this.ledger.pool.query(`SELECT t.receipt FROM ac_integration_intents t JOIN ac_artifacts a ON a.id=t.artifact_id
       LEFT JOIN ac_artifact_rebases r ON r.artifact_id=a.id WHERE a.intent_id=$1 AND t.target_ref=$2 AND t.state='rejected'
       ORDER BY COALESCE(r.attempt,0) DESC LIMIT 1`,[intent.id,contract.target_ref])).rows[0]?.receipt??{status:'rejected',reason:'BASE_MOVED'};
      await this.ledger.tx(async c=>{await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
       await c.query("UPDATE ac_stage_operations SET state='uncertain' WHERE id=$1 AND state='registered'",[stage.id]);});
      await verifyRebasedArtifact(rebaseAttempt,currentArtifact,priorReceipt);
     }
     const integration=await waitPrepare(currentArtifact);
     await this.ledger.tx(async c=>{await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
      await c.query("UPDATE ac_stage_operations SET state='uncertain' WHERE id=$1 AND state='registered'",[stage.id]);});
     receipt=await integrator.integrate(principal,integration.id,authority);
    }
    let rebaseFailureCode:string|undefined;
    while(receipt.status==='rejected'&&receipt.reason==='BASE_MOVED'&&integrationRebases<MAX_INTEGRATION_REBASES&&typeof this.options.git.rebase==='function'){
     if(canceled||!this.running)throw new Refusal('STAGE_CANCELED');
     rebaseAttempt++;integrationRebases++;
     const writePaths=await declaredWritePaths();
     onEvent?.({type:'text',text:`Base moved on ${contract.target_ref}; rebasing artifact ${currentArtifact.id} (attempt ${integrationRebases}/${MAX_INTEGRATION_REBASES}).`});
     const rebased=await this.options.git.rebase(currentArtifact.commit_id,currentArtifact.base_id,contract.target_ref,writePaths);
     if(rebased.status==='conflict'){rebaseFailureCode='INTEGRATION_REBASE_CONFLICT';break;}
     if(rebased.status==='empty'){rebaseFailureCode='INTEGRATION_REBASE_EMPTY';break;}
     if(rebased.status==='unchanged'){rebaseFailureCode='INTEGRATION_REJECTED';break;}
     const rebasedArtifact=await this.options.quality.registerRebased(principal,{
      id:artifactId(intent.id,rebased.commit),sourceArtifactId:currentArtifact.id,targetRef:contract.target_ref,
      attempt:rebaseAttempt,commit:rebased.commit,tree:rebased.tree,base:rebased.base},authority);
     onEvent?.({type:'text',text:`Rebased onto ${rebased.base.slice(0,12)}; re-running QA and independent review before integration.`});
     await verifyRebasedArtifact(rebaseAttempt,rebasedArtifact,receipt);
     currentArtifact=rebasedArtifact;
     const integration=await waitPrepare(currentArtifact);
     receipt=await integrator.integrate(principal,integration.id,authority);
    }
    await this.ledger.tx(async c=>{await this.ledger.fence(c,authority,true);
     await c.query("UPDATE ac_stage_operations SET state='completed',receipt=$2,finished_at=clock_timestamp() WHERE id=$1",[stage.id,{integration:receipt,...(rebaseFailureCode?{rebaseFailureCode}:{})}]);});
    if(receipt.status!=='integrated')throw new Refusal(rebaseFailureCode??'INTEGRATION_REJECTED');
   }else{
    // The second verdict retry avoids every account that already answered this stage without a usable verdict.
    const avoidAccounts=verdictRetry>=2?(await this.ledger.pool.query(`SELECT g.account_id FROM ac_stage_operations s JOIN ac_capacity_grants g ON g.id=s.grant_id
     WHERE s.intent_id=$1 AND s.node_id=$2 AND s.session_id=ANY($3::uuid[]) AND s.state='completed' AND s.receipt->>'invalidVerdict'='true' AND g.account_id IS NOT NULL
     GROUP BY g.account_id ORDER BY min(s.finished_at) LIMIT 8`,[intent.id,node,verdictChain])).rows.map(row=>String(row.account_id)):[];
    let reviewSelection:{reviewRisk:ReviewRisk;avoidAuthorProvider?:string;avoidAuthorAccount?:string}|undefined;
    if(node==='review'){
     const authorRow=(await this.ledger.pool.query<{provider:string;account_id:string}>(
      'SELECT a.provider,g.account_id::text AS account_id FROM ac_capacity_grants g JOIN ac_accounts a ON a.id=g.account_id WHERE g.id=$1',
      [artifact.implementation_grant_id],
     )).rows[0];
     const authorProvider=authorRow?.provider;
     const authorAccountId=authorRow?.account_id;
     const writePaths=await declaredWritePaths();
     let changedFiles:string[]|undefined;
     let diffIncomplete=false;
     if(typeof this.options.git.diff==='function'){
      try{
       const diff=await this.options.git.diff(artifact.commit_id,artifact.base_id);
       if(Array.isArray(diff.files)){
        changedFiles=diff.files.map(file=>file.path);
        if(typeof diff.filesTotal==='number'&&diff.filesTotal>diff.files.length)diffIncomplete=true;
       }else diffIncomplete=true;
      }catch{diffIncomplete=true;}
     }else diffIncomplete=true;
     let protectedGatePaths:readonly string[]|undefined;
     let frontEndScope:ReturnType<typeof frontEndScopeOf>|undefined;
     const qualityRow=(await this.ledger.pool.query('SELECT snapshot,digest FROM ac_quality_policies WHERE project_id=$1 AND revision=$2',
      [this.projectId,contract.quality_revision])).rows[0];
     const parsedPolicy=qualityRow?QualityPolicy.safeParse(qualityRow.snapshot):null;
     if(parsedPolicy?.success&&digest(parsedPolicy.data)===qualityRow.digest){
      protectedGatePaths=parsedPolicy.data.protectedGatePaths;
      frontEndScope=frontEndScopeOf(parsedPolicy.data);
     }else diffIncomplete=true;
     let sourceLocalId:string|null=null;
     if(managed){
      let revision:number|undefined=managed.recipe.proposalRevision;
      for(let depth=0;depth<5&&revision!==undefined;depth++){
       const srcRow=(await this.ledger.pool.query(
        `SELECT i.command FROM ac_semantic_planning_calls s JOIN ac_intents i ON i.id=s.intent_id
         WHERE s.context_id=$1 AND s.state='published' AND (s.result->>'revision')::int=$2 LIMIT 1`,
        [authority.contextId,revision],
       )).rows[0];
       const localId=typeof srcRow?.command?.payload?.localId==='string'?srcRow.command.payload.localId:null;
       if(!localId)break;
       sourceLocalId=localId;
       const replanMatch=/^replan-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(localId);
       if(!replanMatch)break;
       const prevParent=(await this.ledger.pool.query(
        'SELECT command FROM ac_intents WHERE id=$1 AND context_id=$2',
        [replanMatch[1],authority.contextId],
       )).rows[0];
       const prevRev=Number(prevParent?.command?.payload?.proposalRevision);
       revision=Number.isSafeInteger(prevRev)?prevRev:undefined;
      }
     }else if(typeof (intent.command as {payload?:{localId?:unknown}}|undefined)?.payload?.localId==='string'){
      sourceLocalId=String((intent.command as {payload:{localId:string}}).payload.localId);
     }
     const unitTaskLevel=managed?.unit.taskLevel==='delicate'||(managed?.unit.kind==='composition'&&managed.recipe.units.some(u=>u.taskLevel==='delicate'))
      ?'delicate':(managed?.unit.taskLevel??null);
     const reviewRisk=classifyReviewRisk({
      sourceLocalId,taskLevel:unitTaskLevel,writePaths,changedFiles,diffIncomplete,protectedGatePaths,frontEndScope,
     });
     reviewSelection={reviewRisk,...(authorProvider?{avoidAuthorProvider:authorProvider}:{}),...(authorAccountId?{avoidAuthorAccount:authorAccountId}:{})};
    }
    const reserve=()=>new Capacity(this.ledger).reserve(principal,{attemptId:stage.attempt_id,intentId:intent.id,contextId:intent.context_id,
     role:node==='qa'?'qa':node==='judge'?'judge':'reviewer',...(avoidAccounts.length?{avoidAccounts}:{}),...(reviewSelection??{})},authority);
    // Capacity exhaustion is an admission wait in this same native session,
    // not failed verification. Reuse the persisted stage/attempt on every poll.
    let grant:Awaited<ReturnType<typeof reserve>>;let waitReason:string|undefined;let capacityWaits=0;
    for(;;){
     if(canceled||!this.running)throw new Refusal('STAGE_CANCELED');
     try{grant=await reserve();admissionWait(null);break;}
     catch(error){
      if(!(error instanceof Refusal)||!['CAPACITY_BUSY','CAPACITY_QUEUED','NO_ELIGIBLE_CAPACITY','HUMAN_PAUSED','ADMISSION_CLOSED'].includes(error.code))throw error;
      admissionWait(error.code);
      if(waitReason!==error.code){onEvent?.({type:'text',text:`Stage ${node} waiting: ${error.code}. No verifier launched.`});waitReason=error.code;}
      await new Promise(resolve=>setTimeout(resolve,backoffMs(capacityWaits++,1000,5000)));
     }
    }
    if(Number(grant.manager_epoch)!==authority.epoch||grant.state!=='reserved')throw new Refusal('GRANT_RECONCILIATION_REQUIRED');
    if(nativeStage){
     let verified;
     if(node==='qa')verified=await this.runNativeQa(principal,intent,authority,stage,grant.id,artifact,()=>canceled||!this.running);
     else{
      try{verified=await this.options.nativeVerification!.run(principal,intent,authority,stage,grant.id,artifact,node,()=>canceled||!this.running);}
      catch(error){if(error instanceof Refusal&&error.code==='NATIVE_VERIFICATION_VERDICT_INVALID')return await retryVerdict();throw error;}
     }
     if(verified.status!=='passed')throw new Refusal('VERIFICATION_FAILED');
    }else if(this.options.isolatedVerification){
     const qualityRow=(await this.ledger.pool.query('SELECT snapshot,digest FROM ac_quality_policies WHERE project_id=$1 AND revision=$2',
      [this.projectId,contract.quality_revision])).rows[0];
     const policy=QualityPolicy.parse(qualityRow?.snapshot);
     const verifierDigest=createHash('sha256').update(await this.verifierBytes(policy.verifierDigest)).digest('hex');
     if(digest(policy)!==qualityRow.digest||policy.verifierDigest!==verifierDigest)throw new Refusal('VERIFIER_VERSION_MISMATCH');
     const verified=await this.options.isolatedVerification.run(principal,stage.id,grant.id,authority,spec.cwd,
      {id:artifact.id,commit:artifact.commit_id,tree:artifact.tree_id,base:artifact.base_id},intent.operation_id,node,verifierDigest,()=>canceled||!this.running);
     await this.saveIsolatedResult(principal,intent,authority,stage,grant.id,artifact,node,verified);
     if(verified.exitCode!==0)throw new Refusal('VERIFICATION_FAILED');
    }else{
    const parent=resolve('.state/verifier-workspaces');await mkdir(parent,{recursive:true,mode:0o700});
    const temporary=await mkdtemp(join(parent,'stage-'));let monitor:ReturnType<typeof setInterval>|undefined;
    try{
     const qualityRow=(await this.ledger.pool.query('SELECT snapshot,digest FROM ac_quality_policies WHERE project_id=$1 AND revision=$2',
       [this.projectId,contract.quality_revision])).rows[0];
     const policy=QualityPolicy.parse(qualityRow?.snapshot);
     const script=await this.verifierBytes(policy.verifierDigest);const verifierDigest=createHash('sha256').update(script).digest('hex');
     if(digest(policy)!==qualityRow.digest||policy.verifierDigest!==verifierDigest)throw new Refusal('VERIFIER_VERSION_MISMATCH');
     const verifierPath=join(temporary,'verifier.mjs');await writeFile(verifierPath,script,{mode:0o500});
     const snapshot=await this.options.git.snapshot(artifact.commit_id,artifact.base_id,join(temporary,'snapshot'));
     if(snapshot.tree!==artifact.tree_id)throw new Refusal('ARTIFACT_TREE_MISMATCH');
     await this.ledger.tx(async c=>{await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
      await c.query("UPDATE ac_stage_operations SET state='uncertain',grant_id=$2 WHERE id=$1 AND state='registered'",[stage.id,grant.id]);});
     let completion:Promise<number|null>|undefined;
     let output='',overLimit=false;
     await this.ledger.tx(async c=>{
      await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
      if(canceled||!this.running)throw new Refusal('STAGE_CANCELED');
      await c.query('SELECT a.id FROM ac_accounts a JOIN ac_capacity_grants g ON g.account_id=a.id WHERE g.id=$1 FOR SHARE OF a',[grant.id]);
      const eligible=await c.query(`SELECT g.id,p.model FROM ac_capacity_grants g JOIN ac_accounts a ON a.id=g.account_id JOIN ac_profiles p ON p.id=g.profile_id
       JOIN ac_quota_observations q ON q.account_id=a.id WHERE g.id=$1 AND g.context_id=$2 AND g.manager_epoch=$3 AND g.state='reserved'
       AND a.enabled AND p.enabled AND a.eligibility='documented_supported' AND EXISTS(SELECT 1 FROM ac_account_access x WHERE x.account_id=a.id AND x.project_id=g.project_id) AND ac_profile_quota_status(a.id,p.model)='available' FOR UPDATE OF g FOR SHARE OF a,p`,
       [grant.id,authority.contextId,authority.epoch]);
      if(!eligible.rowCount)throw new Refusal('GRANT_NOT_ELIGIBLE');assertModelAllowed(eligible.rows[0].model);
      child=spawn(process.execPath,[verifierPath,snapshot.snapshot,intent.operation_id,node],
       {cwd:snapshot.snapshot,env:{PATH:'/usr/local/bin:/usr/bin:/bin',HOME:temporary},stdio:['ignore','pipe','pipe'],detached:true});
      this.children.add(child);child.once('exit',()=>this.children.delete(child!));
      completion=new Promise((ok,fail)=>{child!.once('exit',ok);child!.once('error',fail);});void completion.catch(()=>{/* marks the rejection handled; the promise is awaited below */});
      const append=(chunk:Buffer)=>{output+=chunk.toString();if(output.length>65536){overLimit=true;stop(child);}};
      child.stdout!.on('data',append);child.stderr!.on('data',append);
      await new Promise<void>((ok,fail)=>{child!.once('spawn',ok);child!.once('error',fail);});
      const stat=await readFile(`/proc/${child.pid}/stat`,'utf8');const startTime=stat.slice(stat.lastIndexOf(')')+2).split(' ')[19];
      if(!/^\d+$/.test(startTime??''))throw new Refusal('PROCESS_IDENTITY_UNAVAILABLE');
      const bootId=(await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim();
      await c.query("UPDATE ac_capacity_grants SET state='running' WHERE id=$1",[grant.id]);
      await c.query("UPDATE ac_stage_operations SET state='running',handle=$2,started_at=clock_timestamp() WHERE id=$1",[stage.id,{pid:child.pid,startTime,bootId,sessionId}]);
     });
     let checking=false;
     monitor=setInterval(()=>{if(checking)return;checking=true;void this.ledger.tx(c=>this.ledger.fence(c,authority,true)).catch(()=>stop(child)).finally(()=>{checking=false;});},500);
     if(!completion)throw new Refusal('PROCESS_COMPLETION_MISSING');
     const code=await completion;
     if(overLimit)throw new Refusal('VERIFIER_OUTPUT_LIMIT');
     const logs=resolve('.state/verification-logs');await mkdir(logs,{recursive:true,mode:0o700});
     await writeFile(join(logs,stage.id+'.log'),output,{mode:0o600});
     const receipt:VerificationReceipt={schemaVersion:1,id:randomUUID(),artifactId:artifact.id,kind:node==='qa'?'qa':node==='judge'?'judge':'review',sessionId,
      grantId:grant.id,policyRevision:contract.quality_revision,commit:artifact.commit_id,tree:artifact.tree_id,base:artifact.base_id,
      status:code===0?'passed':'failed',exitCode:code??-1,verifierDigest,logSha256:createHash('sha256').update(output).digest('hex'),
      commandDigest:digest({executor:'fixed-verifier-v1',verifierDigest,node,commit:artifact.commit_id,tree:artifact.tree_id,base:artifact.base_id}),verifierVersion:'synthetic-fixed-verifier-v1/'+process.version};
     const signature=createHmac('sha256',this.key).update(canonical(receipt)).digest('hex');
     await this.ledger.tx(async c=>{
      await this.ledger.fence(c,authority,true);
      const released=await c.query("UPDATE ac_capacity_grants SET state='released',physical_receipt=$2 WHERE id=$1 AND manager_epoch=$3 AND state='running'",
       [grant.id,{state:'exited',processId:String(child?.pid),exitCode:code,source:'synthetic-verifier-parent'},authority.epoch]);
      if(!released.rowCount)throw new Refusal('GRANT_RECONCILIATION_REQUIRED');
      await c.query("UPDATE ac_stage_operations SET state='completed',receipt=$2,finished_at=clock_timestamp() WHERE id=$1",[stage.id,{verification:receipt,signature}]);
     });
     await this.options.quality.record(principal,receipt,signature,authority);
     if(code!==0)throw new Refusal('VERIFICATION_FAILED');
    }finally{if(monitor)clearInterval(monitor);stop(child);await rm(temporary,{recursive:true,force:true});}
    }
   }
   const report=await stageReport(intent.id,node);if(report)onEvent?.({type:'text',text:report});
   const text=`Synthetic ${node} completed for artifact ${artifact.id}`;onEvent?.({type:'text',text});onEvent?.({type:'done'});
   return {text,toolCalls:[],tokensUsed:0};
  })();
  const finalResult=qualityVerdict?result.then(value=>{
   const text=`${value.text}\nCEZ:VERDICT pass`;notify?.({type:'text',text:'\nCEZ:VERDICT pass'});notify?.({type:'turn-end'});notify?.({type:'done'});return {...value,text};
  },async error=>{
   if(!(error instanceof Refusal)||error.code!=='VERIFICATION_FAILED'||(node!=='qa'&&node!=='review'))throw error;
   const bound=await readManagedUnit(this.ledger,intent);
   if(!bound||bound.recipe.schemaVersion<2||!bound.unit.taskId)throw error;
   const failed=await this.ledger.tx(async c=>{
    await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
    const rows=(await c.query(`SELECT e.id,e.artifact_id,COALESCE(r.attempt,0) AS attempt FROM ac_verification_evidence e JOIN ac_artifacts a ON a.id=e.artifact_id
      LEFT JOIN ac_artifact_rebases r ON r.artifact_id=a.id
      WHERE a.intent_id=$1 AND e.kind=$2 AND e.status='failed' ORDER BY COALESCE(r.attempt,0) DESC, e.id`,[intent.id,node])).rows;
    const topAttempt=rows[0]?.attempt;
    const latestRows=rows.filter(row=>Number(row.attempt)===Number(topAttempt));
    if(!latestRows.length||new Set(latestRows.map(row=>row.artifact_id)).size!==1)throw new Refusal('CORRECTION_EVIDENCE_INVALID');
    const ids=latestRows.map(row=>row.id);await this.options.quality.assertCorrectionFailures(c,latestRows[0].artifact_id,ids,authority);
    return {artifactId:latestRows[0].artifact_id,ids};
   });
   const next=bound.recipe.units.find(unit=>unit.kind==='task'&&unit.taskId===bound.unit.taskId&&unit.correctionRevision===(bound.unit.correctionRevision??0)+1);
   if(next){const principal=(await this.ledger.pool.query('SELECT principal_id FROM ac_intents WHERE id=$1',[intent.id])).rows[0]?.principal_id;
    if(!principal)throw new Refusal('INTENT_SCOPE_MISMATCH',403);
    await this.recordManagedCorrection(principal,intent,authority,next,failed.artifactId,failed.ids);}
   const text='CEZ:VERDICT reject';notify?.({type:'text',text});notify?.({type:'turn-end'});notify?.({type:'done'});return {text,toolCalls:[],tokensUsed:0};
  }):result;
  const settled=finalResult.finally(()=>{open=false;admissionWait(null);});
  return {result:settled,get open(){return open;},get pid(){return child?.pid;},sendMessage(){return false;},end(){},interrupt(){canceled=true;stop(child);for(const reviewer of nested)reviewer.interrupt();},hardStop(){canceled=true;stop(child);for(const reviewer of nested)reviewer.hardStop?.();}};
 }
 private async saveIsolatedResult(principal:string,intent:Intent,authority:Authority,stage:{id:string;session_id:string},grantId:string,
  artifact:ArtifactRow,node:'qa'|'review'|'judge',verified:IsolatedVerificationResult){
  if(verified.artifactId!==artifact.id||verified.operationId!==intent.operation_id||verified.kind!==node||verified.commit!==artifact.commit_id||
   verified.tree!==artifact.tree_id||verified.base!==artifact.base_id)throw new Refusal('SANDBOX_VERIFICATION_INVALID');
  const logs=resolve('.state/verification-logs');await mkdir(logs,{recursive:true,mode:0o700});
  await writeFile(join(logs,stage.id+'.log'),verified.output,{mode:0o600});
  const receipt:VerificationReceipt={schemaVersion:1,id:randomUUID(),artifactId:artifact.id,kind:node,sessionId:stage.session_id,
   grantId,policyRevision:artifact.policy_revision,commit:artifact.commit_id,tree:artifact.tree_id,base:artifact.base_id,
   status:verified.exitCode===0?'passed':'failed',exitCode:verified.exitCode,verifierDigest:verified.verifierDigest,
   logSha256:createHash('sha256').update(verified.output).digest('hex'),
   commandDigest:digest({executor:'isolated-fixed-verifier-v1',verifierDigest:verified.verifierDigest,node,commit:artifact.commit_id,tree:artifact.tree_id,base:artifact.base_id}),
   verifierVersion:'synthetic-isolated-verifier-v1/'+verified.nodeVersion};
  const signature=createHmac('sha256',this.key).update(canonical(receipt)).digest('hex');
  await this.ledger.tx(async c=>{
   await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
   const physical=(await c.query(`SELECT g.state,g.physical_receipt,j.state job_state,j.receipt job_receipt,s.session_id,s.node_id,s.grant_id,
    x.quality_revision FROM ac_capacity_grants g JOIN ac_sandbox_jobs j ON j.id=$2 JOIN ac_stage_operations s ON s.id=j.id
    JOIN ac_execution_contracts x ON x.intent_id=s.intent_id WHERE g.id=$1 AND s.intent_id=$3 FOR UPDATE OF g,j,s`,[grantId,stage.id,intent.id])).rows[0];
   if(physical?.state!=='released'||!['completed','failed'].includes(physical.job_state)||digest(physical.physical_receipt)!==digest(physical.job_receipt)||
    physical.session_id!==stage.session_id||physical.node_id!==node||physical.grant_id!==grantId||physical.quality_revision!==artifact.policy_revision||
    physical.physical_receipt?.jobId!==stage.id||physical.physical_receipt?.containerId!==verified.containerId||
    physical.physical_receipt?.exitCode!==verified.exitCode||digest(physical.physical_receipt?.verification)!==digest({artifactId:verified.artifactId,operationId:verified.operationId,
      kind:verified.kind,commit:verified.commit,tree:verified.tree,base:verified.base,verifierDigest:verified.verifierDigest,output:verified.output,nodeVersion:verified.nodeVersion}))
    throw new Refusal('VERIFIER_EXECUTION_UNCONFIRMED');
   const updated=await c.query("UPDATE ac_stage_operations SET state='completed',receipt=$2,finished_at=clock_timestamp() WHERE id=$1 AND intent_id=$3 AND manager_epoch<=$4 AND state IN ('uncertain','running') RETURNING id",
    [stage.id,{verification:receipt,signature},intent.id,authority.epoch]);
   if(!updated.rowCount)throw new Refusal('STAGE_RESULT_CONFLICT');
  });
  await this.options.quality.record(principal,receipt,signature,authority);
  try{await this.options.isolatedVerification!.cleanup(stage.id,grantId,authority);}
  catch(error){
   await this.ledger.tx(async c=>{await this.ledger.fence(c,authority,true);
    await c.query("INSERT INTO ac_audit(context_id,kind,detail) VALUES($1,'sandbox.cleanup_pending',$2)",[authority.contextId,{stageId:stage.id,reason:error instanceof Refusal?error.code:'TRANSPORT_UNCERTAIN'}]);});
  }
 }
 async reconcileVerifierResults(intent:Intent,authority:Authority,nodeId:string,sessionId:string){
  if(!this.options.isolatedVerification||(nodeId!=='qa'&&nodeId!=='review'&&nodeId!=='judge'))return;
  const node=nodeId;
  const saved=await this.ledger.tx(async c=>{
   await this.ledger.fence(c,authority,true);await this.ledger.assertIntentActive(c,authority.contextId,intent.id);
   const bound=(await c.query(`SELECT i.principal_id,p.snapshot,p.digest FROM ac_intents i JOIN ac_execution_contracts x ON x.intent_id=i.id
    JOIN ac_quality_policies p ON p.project_id=x.project_id AND p.revision=x.quality_revision
    WHERE i.id=$1 AND i.context_id=$2 AND x.project_id=$3`,[intent.id,authority.contextId,this.projectId])).rows[0];
   if(!bound)return null;
   await this.ledger.authorize(c,bound.principal_id,authority.contextId);
   const policy=QualityPolicy.parse(bound.snapshot);if(digest(policy)!==bound.digest)throw new Refusal('QUALITY_POLICY_DIGEST_MISMATCH');
   const sessions=node==='review'&&policy.requiredReviews>1?Array.from({length:policy.requiredReviews},(_,index)=>reviewSession(sessionId,index)):[sessionId];
   const stages=(await c.query(`SELECT s.* FROM ac_stage_operations s JOIN ac_stage_execution_launches l ON l.stage_id=s.id
    WHERE s.intent_id=$1 AND s.node_id=$2 AND s.session_id=ANY($3::uuid[]) AND s.state IN ('uncertain','running') AND s.manager_epoch<$4`,
    [intent.id,node,sessions,authority.epoch])).rows;
   const artifact=(await c.query<ArtifactRow>(`SELECT a.* FROM ac_artifacts a JOIN ac_operations o ON o.intent_id=a.intent_id
    LEFT JOIN ac_artifact_rebases r ON r.artifact_id=a.id
    WHERE a.intent_id=$1 AND ((a.commit_id=o.receipt->>'commit' AND a.tree_id=o.receipt->>'tree') OR r.artifact_id IS NOT NULL)
    ORDER BY COALESCE(r.attempt,0) DESC LIMIT 1`,[intent.id])).rows[0];
   if(!artifact)return null;
   return {principal:bound.principal_id,stages,artifact,verifierDigest:policy.verifierDigest};
  });
  if(!saved?.verifierDigest)return;
  for(const stage of saved.stages){
   const result=await this.options.isolatedVerification.reconcile(saved.principal,stage.id,stage.grant_id,authority,
    {id:saved.artifact.id,commit:saved.artifact.commit_id,tree:saved.artifact.tree_id,base:saved.artifact.base_id},intent.operation_id,node,saved.verifierDigest);
   if(result)await this.saveIsolatedResult(saved.principal,intent,authority,stage,stage.grant_id,saved.artifact,node,result);
  }
 }
 async reconcileIntegrationResult(intent:Intent,authority:Authority){
  const saved=await this.ledger.tx(async c=>{
   await this.ledger.fence(c,authority,true);
   const bound=(await c.query<{principal_id:string;quality_revision:number;target_ref:string;digest:string;stage_id:string;stage_session_id:string;integration_id:string|null;integration_state:string|null;rebase_attempt:number;is_integration_rebase:boolean;integration_rebases:number;is_canceled:boolean;policy_snapshot:unknown;policy_digest:string}>(`SELECT i.principal_id,x.quality_revision,x.target_ref,x.digest,s.id stage_id,s.session_id stage_session_id,
    t.id integration_id,t.state integration_state,COALESCE(r.attempt,0) rebase_attempt,
    (r.artifact_id IS NOT NULL AND EXISTS(SELECT 1 FROM ac_integration_intents prev WHERE prev.artifact_id=r.source_artifact_id AND prev.target_ref=r.target_ref AND prev.state='rejected' AND prev.receipt->>'reason'='BASE_MOVED')) AS is_integration_rebase,
    (SELECT count(*)::int FROM ac_artifact_rebases r2 WHERE r2.intent_id=i.id AND r2.target_ref=x.target_ref
      AND EXISTS(SELECT 1 FROM ac_integration_intents prev WHERE prev.artifact_id=r2.source_artifact_id AND prev.target_ref=r2.target_ref AND prev.state='rejected' AND prev.receipt->>'reason'='BASE_MOVED')) AS integration_rebases,
    EXISTS(SELECT 1 FROM ac_plan_cancellations p WHERE p.intent_id=i.id) is_canceled,
    q.snapshot policy_snapshot,q.digest policy_digest
    FROM ac_intents i JOIN ac_execution_contracts x ON x.intent_id=i.id
    JOIN ac_quality_policies q ON q.project_id=x.project_id AND q.revision=x.quality_revision
    JOIN ac_stage_operations s ON s.intent_id=i.id AND s.node_id='integrate'
    JOIN ac_operations o ON o.intent_id=i.id
    JOIN ac_artifacts a ON a.intent_id=i.id AND (
     (a.commit_id=o.receipt->>'commit' AND a.tree_id=o.receipt->>'tree')
     OR EXISTS(SELECT 1 FROM ac_artifact_rebases r WHERE r.artifact_id=a.id AND r.intent_id=i.id AND r.target_ref=x.target_ref)
    )
    LEFT JOIN ac_artifact_rebases r ON r.artifact_id=a.id
    LEFT JOIN ac_integration_intents t ON t.artifact_id=a.id AND t.target_ref=x.target_ref
    WHERE i.id=$1 AND i.context_id=$2 AND x.project_id=$3 AND s.state IN ('uncertain','running') AND s.manager_epoch<=$4
    ORDER BY COALESCE(r.attempt,0) DESC, (t.state='uncertain') DESC, (t.state='integrated') DESC LIMIT 1`,
    [intent.id,authority.contextId,this.projectId,authority.epoch])).rows[0];
   if(!bound)return null;
   await this.ledger.authorize(c,bound.principal_id,authority.contextId);
   if(bound.digest!==digest({qualityRevision:bound.quality_revision,targetRef:bound.target_ref}))throw new Refusal('EXECUTION_CONTRACT_MISMATCH');
   const allowed=this.options.allowedTargets??(this.options.targetRef?[this.options.targetRef]:[]);
   if(!allowed.includes(bound.target_ref))throw new Refusal('INTEGRATION_TARGET_FORBIDDEN',403);
   const rebaseAttempt=Number(bound.rebase_attempt);
   const integrationRebases=Number(bound.integration_rebases);
   if(!bound.integration_id||bound.integration_state==='registered'){
    // A canceled intent interrupted mid-rebase (before CAS started on the latest rebased artifact) has no uncertain Git CAS:
    // once all grants and rebase child stages are settled, close integrate with the prior BASE_MOVED receipt so cancellation confirms.
    if(!bound.is_canceled||!bound.is_integration_rebase||rebaseAttempt<=0)return null;
    if((await c.query(`SELECT 1 FROM ac_integration_intents t JOIN ac_artifacts a ON a.id=t.artifact_id
      WHERE a.intent_id=$1 AND t.target_ref=$2 AND t.state='uncertain' LIMIT 1`,[intent.id,bound.target_ref])).rowCount)return null;
    if((await c.query("SELECT 1 FROM ac_capacity_grants WHERE intent_id=$1 AND state<>'released' LIMIT 1",[intent.id])).rowCount)return null;
    if(digest(bound.policy_snapshot)!==bound.policy_digest)throw new Refusal('QUALITY_POLICY_DIGEST_MISMATCH');
    const policy=QualityPolicy.parse(bound.policy_snapshot);
    const integrationAttempts=(await c.query<{attempt:number}>(`SELECT r.attempt FROM ac_artifact_rebases r
      WHERE r.intent_id=$1 AND r.target_ref=$2
        AND EXISTS(SELECT 1 FROM ac_integration_intents prev WHERE prev.artifact_id=r.source_artifact_id AND prev.target_ref=r.target_ref AND prev.state='rejected' AND prev.receipt->>'reason'='BASE_MOVED')`,
      [intent.id,bound.target_ref])).rows.map(r=>Number(r.attempt));
    const childSessions=integrationAttempts.flatMap(attempt=>rebaseAttemptSessions(bound.stage_session_id,attempt,policy.requiredReviews));
    if(childSessions.length&&(await c.query("SELECT 1 FROM ac_stage_operations WHERE intent_id=$1 AND session_id=ANY($2::uuid[]) AND state IN ('uncertain','running') LIMIT 1",[intent.id,childSessions])).rowCount)return null;
    const priorReceipt=(await c.query(`SELECT t.receipt FROM ac_integration_intents t JOIN ac_artifacts a ON a.id=t.artifact_id
      LEFT JOIN ac_artifact_rebases r ON r.artifact_id=a.id WHERE a.intent_id=$1 AND t.target_ref=$2 AND t.state='rejected'
      ORDER BY COALESCE(r.attempt,0) DESC LIMIT 1`,[intent.id,bound.target_ref])).rows[0]?.receipt??{status:'rejected',reason:'BASE_MOVED'};
    await c.query("UPDATE ac_stage_operations SET state='completed',receipt=$2,finished_at=clock_timestamp() WHERE id=$1 AND state IN ('uncertain','running') AND manager_epoch<=$3",
      [bound.stage_id,{integration:priorReceipt,rebaseFailureCode:'STAGE_CANCELED'},authority.epoch]);
    return null;
   }
   return {...bound,integration_id:bound.integration_id,rebase_attempt:rebaseAttempt,integration_rebases:integrationRebases};
  });
  if(!saved)return;
  const receipt=await new Integrator(this.ledger,this.options.quality,this.options.git,this.projectId,saved.target_ref)
   .reconcile(saved.principal_id,saved.integration_id,authority);
  if(!receipt)return;
  // When BASE_MOVED can still be rebased on a live intent, keep the integrate stage open so prepareUnstartedNode + start resume the rebase.
  if(receipt.status==='rejected'&&receipt.reason==='BASE_MOVED'&&!saved.is_canceled&&typeof this.options.git.rebase==='function'&&saved.integration_rebases<MAX_INTEGRATION_REBASES)return;
  await this.ledger.tx(async c=>{await this.ledger.fence(c,authority,true);
   await c.query("UPDATE ac_stage_operations SET state='completed',receipt=$2,finished_at=clock_timestamp() WHERE id=$1 AND state IN ('uncertain','running') AND manager_epoch<=$3",
    [saved.stage_id,{integration:receipt},authority.epoch]);
  });
 }
 close(){this.running=false;for(const child of this.children)stop(child);this.options.isolatedVerification?.close();}
}

