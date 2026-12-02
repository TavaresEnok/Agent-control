import {requireProjectEnvironmentLaunch} from './project-environments.ts';
import { createHash, createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type pg from 'pg';
import { Authority, Id, digest, canonical, Refusal } from './contracts.ts';
import { Ledger } from './ledger.ts';
import type { GitArtifacts } from './git.ts';
import { QualityPolicy,QualityPolicies } from './quality-policy.ts';
import { writePathsIntersectProtectedGate } from './quality-gate-paths.ts';
import {ManagedRecipe} from './managed-plan.ts';
import { evaluateQaWaiverGate, type QaWaiverBindingRecord } from './qa-waiver-binding.ts';
import { Template } from './templates.ts';
export { QualityPolicy } from './quality-policy.ts';
const GitId=z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const ArtifactInput=z.object({id:Id,contextId:Id,intentId:Id,implementationGrantId:Id,implementationSessionId:Id,
  policyRevision:z.number().int().positive(),commit:GitId,tree:GitId,base:GitId,risk:z.enum(['low','medium','high'])}).strict();
export const RebasedArtifactInput=z.object({id:Id,sourceArtifactId:Id,targetRef:z.string().regex(/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9/_-]*$/),
  attempt:z.number().int().min(1).max(10),commit:GitId,tree:GitId,base:GitId}).strict();
export const VerificationReceipt=z.object({schemaVersion:z.literal(1),id:Id,artifactId:Id,kind:z.enum(['qa','review','judge']),
  sessionId:Id,grantId:Id,policyRevision:z.number().int().positive(),commit:GitId,tree:GitId,base:GitId,
  status:z.enum(['passed','failed','canceled','missing_result','stale']),exitCode:z.number().int(),
  verifierDigest:z.string().regex(/^[a-f0-9]{64}$/),logSha256:z.string().regex(/^[a-f0-9]{64}$/),commandDigest:z.string().regex(/^[a-f0-9]{64}$/),
  verifierVersion:z.string().min(1).max(100)}).strict();
export type VerificationReceipt=z.infer<typeof VerificationReceipt>;
export type ArtifactRow={id:string;context_id:string;intent_id:string;implementation_grant_id:string;implementation_session_id:string;
  project_id:string;policy_revision:number;commit_id:string;tree_id:string;base_id:string;identity_digest:string;risk:string};

export const QaWaiverBinding=z.object({
  policyRevision:z.number().int().positive(),
  templateId:Id,
  templateRevision:z.number().int().positive(),
  taskId:z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/),
  riskRule:z.literal('explicit-low'),
}).strict();
export type QaWaiverBinding=z.infer<typeof QaWaiverBinding>;
export const QaWaiverRevocation=z.object({authorizationId:Id}).strict();

/** Revocation is append-only; the row lock serializes it with waiver gate checks. */
export async function revokeExplicitQaWaiver(c:pg.PoolClient,principal:string,contextId:string,raw:z.input<typeof QaWaiverRevocation>){
  const {authorizationId}=QaWaiverRevocation.parse(raw), context=Id.parse(contextId);
  const row=(await c.query(`SELECT a.id,a.project_id FROM ac_qa_waiver_authorizations a JOIN ac_contexts x ON x.project_id=a.project_id
    WHERE a.id=$1 AND x.id=$2 AND NOT x.archived FOR UPDATE OF a`,[authorizationId,context])).rows[0];
  if(!row)throw new Refusal('QA_WAIVER_AUTHORIZATION_NOT_FOUND',404);
  if(!(await c.query("SELECT 1 FROM ac_memberships WHERE project_id=$1 AND principal_id=$2 AND role='owner'",[row.project_id,principal])).rowCount)
    throw new Refusal('PROJECT_OWNER_REQUIRED',403);
  const inserted=await c.query(`INSERT INTO ac_qa_waiver_revocations(authorization_id,principal_id) VALUES($1,$2)
    ON CONFLICT(authorization_id) DO NOTHING RETURNING authorization_id`,[authorizationId,principal]);
  if(inserted.rowCount)await c.query("INSERT INTO ac_audit(context_id,kind,detail) VALUES($1,'qa.waiver_revoked',$2)",[context,{authorizationId}]);
  return {authorizationId,revoked:true as const};
}

async function authorizationActive(c:pg.PoolClient,authorizationId:string|null){
  if(!authorizationId)return false;
  const row=await c.query('SELECT id FROM ac_qa_waiver_authorizations WHERE id=$1 FOR SHARE',[authorizationId]);
  if(!row.rowCount)return false;
  return !(await c.query('SELECT 1 FROM ac_qa_waiver_revocations WHERE authorization_id=$1',[authorizationId])).rowCount;
}

/** Owner decision before a waiver. It does not create a QA receipt or attach
 * itself to an artifact. A later commit needs its own waiver. */
export async function authorizeExplicitQaWaiver(c:pg.PoolClient,principal:string,contextId:string,raw:z.input<typeof QaWaiverBinding>){
  const binding=QaWaiverBinding.parse(raw),context=Id.parse(contextId);
  const scope=(await c.query('SELECT project_id FROM ac_contexts WHERE id=$1 AND NOT archived',[context])).rows[0];
  if(!scope)throw new Refusal('CONTEXT_FORBIDDEN',403);
  if(!(await c.query("SELECT 1 FROM ac_memberships WHERE project_id=$1 AND principal_id=$2 AND role='owner'",[scope.project_id,principal])).rowCount)
    throw new Refusal('PROJECT_OWNER_REQUIRED',403);
  const policyRow=(await c.query('SELECT snapshot,digest FROM ac_quality_policies WHERE project_id=$1 AND revision=$2',[scope.project_id,binding.policyRevision])).rows[0];
  if(!policyRow)throw new Refusal('QUALITY_POLICY_REQUIRED');
  const policy=QualityPolicy.parse(policyRow.snapshot);
  if(digest(policy)!==policyRow.digest)throw new Refusal('QUALITY_POLICY_DIGEST_MISMATCH');
  if(!policy.allowLowRiskQaWaiver)throw new Refusal('QA_WAIVER_FORBIDDEN',403);
  const templateRow=(await c.query('SELECT snapshot,digest FROM ac_project_templates WHERE project_id=$1 AND template_id=$2 AND revision=$3',
    [scope.project_id,binding.templateId,binding.templateRevision])).rows[0];
  if(!templateRow)throw new Refusal('PROJECT_TEMPLATE_NOT_FOUND');
  const template=Template.parse(templateRow.snapshot);
  if(digest(template)!==templateRow.digest)throw new Refusal('PROJECT_TEMPLATE_DIGEST_MISMATCH');
  const id=randomUUID();
  const inserted=await c.query(`INSERT INTO ac_qa_waiver_authorizations(id,project_id,policy_revision,policy_digest,template_id,template_revision,template_digest,task_id,risk_rule,principal_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(project_id,policy_revision,template_id,template_revision,task_id) DO NOTHING RETURNING id`,
    [id,scope.project_id,binding.policyRevision,policyRow.digest,binding.templateId,binding.templateRevision,templateRow.digest,binding.taskId,binding.riskRule,principal]);
  if(!inserted.rowCount){
    const prior=(await c.query(`SELECT id,policy_digest,template_digest,risk_rule,principal_id FROM ac_qa_waiver_authorizations
      WHERE project_id=$1 AND policy_revision=$2 AND template_id=$3 AND template_revision=$4 AND task_id=$5`,
      [scope.project_id,binding.policyRevision,binding.templateId,binding.templateRevision,binding.taskId])).rows[0];
    if(!prior||prior.principal_id!==principal||prior.policy_digest!==policyRow.digest||prior.template_digest!==templateRow.digest||prior.risk_rule!==binding.riskRule)
      throw new Refusal('QA_WAIVER_AUTHORIZATION_CONFLICT');
    if(!await authorizationActive(c,prior.id))throw new Refusal('QA_WAIVER_AUTHORIZATION_REVOKED');
    return {authorizationId:prior.id as string};
  }
  await c.query("INSERT INTO ac_audit(context_id,kind,detail) VALUES($1,'qa.waiver_authorized',$2)",[context,{authorizationId:id,taskId:binding.taskId,policyRevision:binding.policyRevision}]);
  return {authorizationId:id};
}

/** Invoke only within the authenticated control transaction. The waiver does
 * not create a QA receipt, remove failed evidence or approve integration. */
export async function waiveQaInTransaction(c:pg.PoolClient,principal:string,contextId:string,artifactId:string,reasonRef:string,raw:z.input<typeof QaWaiverBinding>){
  const binding=QaWaiverBinding.parse(raw);
  const context=Id.parse(contextId),artifact=Id.parse(artifactId),reason=z.string().min(1).max(200).parse(reasonRef);
  const row=(await c.query(`SELECT a.*,p.snapshot,p.digest policy_digest FROM ac_artifacts a JOIN ac_quality_policies p
    ON p.project_id=a.project_id AND p.revision=a.policy_revision WHERE a.id=$1 AND a.context_id=$2`,[artifact,context])).rows[0];
  if(!row)throw new Refusal('ARTIFACT_FORBIDDEN',403);
  if(!(await c.query("SELECT 1 FROM ac_memberships WHERE project_id=$1 AND principal_id=$2 AND role='owner'",[row.project_id,principal])).rowCount)
    throw new Refusal('PROJECT_OWNER_REQUIRED',403);
  const policy=QualityPolicy.parse(row.snapshot);
  if(digest(policy)!==row.policy_digest)throw new Refusal('QUALITY_POLICY_DIGEST_MISMATCH');
  if(row.risk!=='low'||!policy.allowLowRiskQaWaiver)throw new Refusal('QA_WAIVER_FORBIDDEN',403);
  if(Number(binding.policyRevision)!==Number(row.policy_revision))throw new Refusal('QA_WAIVER_STALE');
  const authorization=(await c.query(`SELECT * FROM ac_qa_waiver_authorizations WHERE project_id=$1 AND policy_revision=$2
    AND template_id=$3 AND template_revision=$4 AND task_id=$5 AND risk_rule='explicit-low'`,
    [row.project_id,binding.policyRevision,binding.templateId,binding.templateRevision,binding.taskId])).rows[0];
  if(!authorization)throw new Refusal('QA_WAIVER_AUTHORIZATION_REQUIRED');
  if(!await authorizationActive(c,authorization.id))throw new Refusal('QA_WAIVER_AUTHORIZATION_REVOKED');
  if(authorization.principal_id!==principal||authorization.policy_digest!==row.policy_digest)throw new Refusal('QA_WAIVER_AUTHORIZATION_CONFLICT');
  const template=(await c.query('SELECT digest FROM ac_project_templates WHERE project_id=$1 AND template_id=$2 AND revision=$3',
    [row.project_id,binding.templateId,binding.templateRevision])).rows[0];
  if(!template||template.digest!==authorization.template_digest)throw new Refusal('QA_WAIVER_STALE');
  const record:QaWaiverBindingRecord={policyRevision:row.policy_revision,policyDigest:row.policy_digest,templateId:binding.templateId,
    templateRevision:binding.templateRevision,templateDigest:authorization.template_digest,riskRule:'explicit-low',taskId:binding.taskId,artifactDigest:row.identity_digest};
  const inserted=await c.query(`INSERT INTO ac_qa_waivers(artifact_id,principal_id,reason_ref,policy_revision,policy_digest,template_id,template_revision,template_digest,risk_rule,task_id,artifact_digest,authorization_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING RETURNING artifact_id`,
    [artifact,principal,reason,record.policyRevision,record.policyDigest,record.templateId,record.templateRevision,record.templateDigest,record.riskRule,record.taskId,record.artifactDigest,authorization.id]);
  if(!inserted.rowCount){
    const prior=(await c.query(`SELECT principal_id,reason_ref,policy_revision,policy_digest,template_id,template_revision,template_digest,risk_rule,task_id,artifact_digest,authorization_id
      FROM ac_qa_waivers WHERE artifact_id=$1`,[artifact])).rows[0];
    if(!prior||prior.principal_id!==principal||prior.reason_ref!==reason||Number(prior.policy_revision)!==record.policyRevision||prior.policy_digest!==record.policyDigest||
      prior.template_id!==record.templateId||Number(prior.template_revision)!==record.templateRevision||prior.template_digest!==record.templateDigest||
      prior.risk_rule!==record.riskRule||prior.task_id!==record.taskId||prior.artifact_digest!==record.artifactDigest||prior.authorization_id!==authorization.id)
      throw new Refusal('QA_WAIVER_CONFLICT');
  }else await c.query("INSERT INTO ac_audit(context_id,kind,detail) VALUES($1,'qa.waived',$2)",[context,{artifactId:artifact,reasonRef:reason,taskId:record.taskId,authorizationId:authorization.id}]);
  return {artifactId:artifact,waived:true as const};
}

async function managedTaskBinding(c:pg.PoolClient,intentId:string,contextId:string){
  const row=(await c.query(`SELECT i.parent_intent_id,i.parent_unit_id,m.recipe,m.recipe_digest FROM ac_intents i
    LEFT JOIN ac_managed_executions m ON m.parent_intent_id=i.parent_intent_id
    WHERE i.id=$1 AND i.context_id=$2`,[intentId,contextId])).rows[0];
  if(!row?.parent_intent_id)return {taskId:null as string|null,correctionRevision:0};
  if(!row.recipe)throw new Refusal('MANAGED_RECIPE_MISMATCH');
  const recipe=ManagedRecipe.parse(row.recipe);
  if(digest(recipe)!==row.recipe_digest||recipe.parentIntentId!==row.parent_intent_id)throw new Refusal('MANAGED_RECIPE_MISMATCH');
  const unit=recipe.units.find(value=>value.id===row.parent_unit_id);
  if(!unit||unit.kind!=='task'||!unit.taskId)return {taskId:null as string|null,correctionRevision:0};
  return {taskId:unit.taskId,correctionRevision:unit.correctionRevision??0};
}

export async function findUniqueExplicitQaWaiver(c:pg.PoolClient,projectId:string,policyRevision:number,taskId:string){
  const rows=(await c.query(`SELECT id,principal_id,policy_revision,template_id,template_revision,task_id,risk_rule
    FROM ac_qa_waiver_authorizations WHERE project_id=$1 AND policy_revision=$2 AND task_id=$3 AND risk_rule='explicit-low'`,
    [projectId,policyRevision,taskId])).rows;
  if(rows.length!==1)return null;
  return await authorizationActive(c,rows[0].id)?rows[0]:null;
}

async function activeCatalogTemplate(c:pg.PoolClient,contextId:string){
  const row=(await c.query(`SELECT t.source_project_id,t.source_template_id,t.source_revision,x.project_id
    FROM ac_contexts x JOIN ac_context_templates t ON t.context_id=x.id AND t.revision=x.active_template_revision
    WHERE x.id=$1`,[contextId])).rows[0];
  if(!row?.source_template_id||row.source_project_id!==row.project_id||!row.source_revision)return null;
  return {templateId:row.source_template_id as string,revision:Number(row.source_revision)};
}

/** Low only when one owner authorization names this first attempt and the active catalog template. A correction stays high. */
export async function expectedArtifactRisk(c:pg.PoolClient,intentId:string,contextId:string,policyRevision:number){
  const scope=(await c.query('SELECT project_id FROM ac_contexts WHERE id=$1',[contextId])).rows[0];
  if(!scope)return 'high' as const;
  const task=await managedTaskBinding(c,intentId,contextId);
  if(!task.taskId||task.correctionRevision>0)return 'high' as const;
  const template=await activeCatalogTemplate(c,contextId);
  const authorization=await findUniqueExplicitQaWaiver(c,scope.project_id,policyRevision,task.taskId);
  return authorization&&template&&authorization.template_id===template.templateId&&Number(authorization.template_revision)===template.revision?'low' as const:'high' as const;
}

/** Apply the owner authorization to this artifact only. No QA receipt is written.
 * Failed or incomplete QA evidence blocks. A passed receipt keeps the normal verifier path. */
export async function settleExplicitQaWaiver(c:pg.PoolClient,input:{contextId:string;artifactId:string;taskId:string|null;correctionRevision:number}){
  if(!input.taskId||input.correctionRevision>0)return {disposition:'run' as const};
  const artifact=(await c.query(`SELECT a.*,p.digest policy_digest FROM ac_artifacts a JOIN ac_quality_policies p
    ON p.project_id=a.project_id AND p.revision=a.policy_revision WHERE a.id=$1 AND a.context_id=$2`,[input.artifactId,input.contextId])).rows[0];
  if(!artifact||artifact.risk!=='low')return {disposition:'run' as const};
  const authorization=await findUniqueExplicitQaWaiver(c,artifact.project_id,Number(artifact.policy_revision),input.taskId);
  const template=await activeCatalogTemplate(c,input.contextId);
  if(!authorization||!template||authorization.template_id!==template.templateId||Number(authorization.template_revision)!==template.revision)return {disposition:'run' as const};
  const evidence=(await c.query(`SELECT status FROM ac_verification_evidence WHERE artifact_id=$1 AND kind='qa'`,[artifact.id])).rows;
  if(evidence.some(row=>row.status!=='passed'))return {disposition:'blocked' as const};
  if(evidence.length)return {disposition:'run' as const};
  const binding={policyRevision:Number(artifact.policy_revision),templateId:authorization.template_id,templateRevision:Number(authorization.template_revision),taskId:authorization.task_id,riskRule:'explicit-low' as const};
  await waiveQaInTransaction(c,authorization.principal_id,input.contextId,artifact.id,`authorization:${authorization.id}`,binding);
  return {disposition:'not_required' as const,receipt:{qaWaiver:{schemaVersion:1 as const,basis:'not_required' as const,artifactId:artifact.id,authorizationId:authorization.id,taskId:authorization.task_id}}};
}

export async function explicitQaWaiverStageReady(c:pg.PoolClient,contextId:string,artifactId:string){
  const artifact=(await c.query<ArtifactRow>('SELECT * FROM ac_artifacts WHERE id=$1 AND context_id=$2',[artifactId,contextId])).rows[0];
  if(!artifact)return false;
  const policy=(await c.query('SELECT snapshot,digest FROM ac_quality_policies WHERE project_id=$1 AND revision=$2',[artifact.project_id,artifact.policy_revision])).rows[0];
  if(!policy)return false;
  let parsed;
  try{parsed=QualityPolicy.parse(policy.snapshot);}catch{return false;}
  if(digest(parsed)!==policy.digest)return false;
  const stored=(await c.query(`SELECT authorization_id,policy_revision,policy_digest,template_id,template_revision,template_digest,risk_rule,task_id,artifact_digest
    FROM ac_qa_waivers WHERE artifact_id=$1`,[artifact.id])).rows[0];
  const template=stored?.template_id?(await c.query('SELECT digest FROM ac_project_templates WHERE project_id=$1 AND template_id=$2 AND revision=$3',
    [artifact.project_id,stored.template_id,stored.template_revision])).rows[0]:undefined;
  const evidence=(await c.query('SELECT kind,status FROM ac_verification_evidence WHERE artifact_id=$1',[artifact.id])).rows;
  const waiver:QaWaiverBindingRecord|null=stored?.policy_digest&&await authorizationActive(c,stored.authorization_id)?{policyRevision:Number(stored.policy_revision),policyDigest:stored.policy_digest,
    templateId:stored.template_id,templateRevision:Number(stored.template_revision),templateDigest:stored.template_digest,riskRule:stored.risk_rule,
    taskId:stored.task_id,artifactDigest:stored.artifact_digest}:null;
  const decision=evaluateQaWaiverGate({allowLowRiskQaWaiver:parsed.allowLowRiskQaWaiver,risk:artifact.risk,evidence,
    policyRevision:Number(artifact.policy_revision),policyDigest:policy.digest,artifactDigest:artifact.identity_digest,waiver,templateDigest:template?.digest??null});
  return decision.ok&&decision.basis==='not_required';
}

/** The project's latest policy is the one in force when a native task input is frozen.
 * An absent or empty protectedGatePaths list leaves the historical scope check unchanged. */
export async function refuseCurrentProtectedGate(c:pg.PoolClient,projectId:string,writePaths:readonly string[]){
  const row=(await c.query('SELECT snapshot,digest FROM ac_quality_policies WHERE project_id=$1 ORDER BY revision DESC LIMIT 1',[projectId])).rows[0];
  if(!row)return;
  const policy=QualityPolicy.parse(row.snapshot);
  if(digest(policy)!==row.digest)throw new Refusal('QUALITY_POLICY_DIGEST_MISMATCH');
  if(writePathsIntersectProtectedGate(writePaths,policy.protectedGatePaths??[]))throw new Refusal('QUALITY_GATE_PATH_PROTECTED');
}

/** Gates only: Cezar remains the sole owner of sequencing and correction loops. */
export class Quality {
  constructor(readonly ledger:Ledger,private readonly verifierKey:Uint8Array,private readonly git:Pick<GitArtifacts,'identity'> & Partial<Pick<GitArtifacts,'protectedPathsChanged'|'resolveTarget'>>){
    if(verifierKey.byteLength<32)throw Error('VERIFIER_KEY_TOO_SHORT');
  }
  async publish(principal:string,projectId:string,expectedRevision:number,raw:z.input<typeof QualityPolicy>){
    return new QualityPolicies(this.ledger).publish(principal,projectId,expectedRevision,raw);
  }
  async register(principal:string,raw:z.input<typeof ArtifactInput>,authority:Authority){
    const value=ArtifactInput.parse(raw);
    const gitIdentity=await this.git.identity(value.commit,value.base);
    if(gitIdentity.tree!==value.tree)throw new Refusal('ARTIFACT_TREE_MISMATCH');
    return this.ledger.tx(async c=>{
      const context=await this.ledger.authorize(c,principal,value.contextId);
      if(value.contextId!==authority.contextId)throw new Refusal('AUTHORITY_SCOPE_MISMATCH',403);
      await this.ledger.fence(c,authority,true);
      const implementation=await c.query(`SELECT g.id,g.resource_kind,g.account_id,g.profile_id,g.attempt_id,g.manager_epoch grant_epoch,
        g.physical_receipt,i.parent_intent_id,i.parent_unit_id,i.run_id,i.operation_id,o.execution_attempt_id,o.manager_epoch operation_epoch,
        o.native_session_id,o.handle,o.receipt operation_receipt,m.recipe,m.recipe_digest FROM ac_capacity_grants g JOIN ac_intents i ON i.id=g.intent_id
        JOIN ac_operations o ON o.grant_id=g.id AND o.intent_id=i.id AND o.id=i.operation_id
        LEFT JOIN ac_managed_executions m ON m.parent_intent_id=i.parent_intent_id
        WHERE g.id=$1 AND g.context_id=$2 AND i.context_id=g.context_id AND g.project_id=$7 AND g.intent_id=$3 AND g.role='programmer' AND g.state='released'
        AND g.physical_receipt IS NOT NULL AND o.state='completed'
        AND o.receipt->>'commit'=$4 AND o.receipt->>'tree'=$5 AND o.receipt->>'base'=$6`,
        [value.implementationGrantId,value.contextId,value.intentId,value.commit,value.tree,value.base,context.project_id]);
      if(!implementation.rowCount)throw new Refusal('IMPLEMENTATION_EVIDENCE_MISSING');
      const grant=implementation.rows[0];
      if(grant.resource_kind==='local_compositor'){
        const recipe=ManagedRecipe.parse(grant.recipe),unit=recipe.units.find(item=>item.id===grant.parent_unit_id);
        if(grant.account_id!==null||grant.profile_id!==null||recipe.parentIntentId!==grant.parent_intent_id||digest(recipe)!==grant.recipe_digest||
           !unit||unit.kind!=='composition'||unit.intentId!==value.intentId||unit.runId!==grant.run_id||unit.operationId!==grant.operation_id||
           unit.attemptId!==grant.attempt_id||grant.execution_attempt_id!==grant.attempt_id||Number(grant.grant_epoch)!==Number(grant.operation_epoch)||
           Number(grant.grant_epoch)>authority.epoch||grant.native_session_id!==value.implementationSessionId||
           grant.operation_receipt?.operationId!==grant.operation_id||grant.operation_receipt?.exitCode!==0||grant.operation_receipt?.synthetic!==true||
           !Number.isInteger(grant.handle?.pid)||grant.handle.pid<=0||grant.handle?.operationId!==grant.operation_id||
           Number(grant.handle?.epoch)!==Number(grant.operation_epoch)||
           grant.physical_receipt?.state!=='exited'||grant.physical_receipt?.exitCode!==0||
           grant.physical_receipt?.source!=='managed-git-compositor'||grant.physical_receipt?.processId!==String(grant.handle?.pid))
          throw new Refusal('IMPLEMENTATION_EVIDENCE_MISSING');
      }else if(grant.resource_kind!=='model'||!grant.account_id||!grant.profile_id)throw new Refusal('IMPLEMENTATION_EVIDENCE_MISSING');
      await this.assertFreshCorrectionSession(c,value.intentId,value.implementationSessionId,value.implementationGrantId,authority);
      if((await expectedArtifactRisk(c,value.intentId,value.contextId,value.policyRevision))!==value.risk)throw new Refusal('ARTIFACT_RISK_MISMATCH');
      if(!(await c.query('SELECT 1 FROM ac_quality_policies WHERE project_id=$1 AND revision=$2',[context.project_id,value.policyRevision])).rowCount)
        throw new Refusal('QUALITY_POLICY_REQUIRED');
      const identity=digest({commit:value.commit,tree:value.tree,base:value.base});
      const row=(await c.query<ArtifactRow>(`INSERT INTO ac_artifacts VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        ON CONFLICT(id) DO NOTHING RETURNING *`,[value.id,value.contextId,value.intentId,value.implementationGrantId,
        value.implementationSessionId,context.project_id,value.policyRevision,value.commit,value.tree,value.base,identity,value.risk])).rows[0];
      if(row)return row;
      const prior=(await c.query<ArtifactRow>('SELECT * FROM ac_artifacts WHERE id=$1',[value.id])).rows[0];
      if(!prior||prior.context_id!==value.contextId||prior.intent_id!==value.intentId||prior.identity_digest!==identity||prior.policy_revision!==value.policyRevision||
        prior.implementation_grant_id!==value.implementationGrantId||prior.implementation_session_id!==value.implementationSessionId||prior.risk!==value.risk)
        throw new Refusal('ARTIFACT_ID_CONFLICT');
      return prior;
    });
  }
  /** Registers an immutable rebased artifact derived from an authenticated artifact, either after BASE_MOVED or before
   * first QA/review when targetRef already moved. Always marked risk='high' so QA and independent review must pass. */
  async registerRebased(principal:string,raw:z.input<typeof RebasedArtifactInput>,authority:Authority){
    const value=RebasedArtifactInput.parse(raw);
    const gitIdentity=await this.git.identity(value.commit,value.base);
    if(gitIdentity.tree!==value.tree)throw new Refusal('ARTIFACT_TREE_MISMATCH');
    const targetHead=typeof this.git.resolveTarget==='function'?await this.git.resolveTarget(value.targetRef):undefined;
    return this.ledger.tx(async c=>{
      await this.ledger.authorize(c,principal,authority.contextId);
      await this.ledger.fence(c,authority,true);
      const source=(await c.query<ArtifactRow>('SELECT * FROM ac_artifacts WHERE id=$1 AND context_id=$2 FOR UPDATE',[value.sourceArtifactId,authority.contextId])).rows[0];
      if(!source)throw new Refusal('ARTIFACT_FORBIDDEN',403);
      await this.ledger.assertIntentActive(c,authority.contextId,source.intent_id);
      const rejected=(await c.query(`SELECT 1 FROM ac_integration_intents WHERE artifact_id=$1 AND context_id=$2 AND target_ref=$3
        AND state='rejected' AND receipt->>'reason'='BASE_MOVED'`,[source.id,authority.contextId,value.targetRef])).rowCount;
      const existingRebase=(await c.query<ArtifactRow>(
        `SELECT a.* FROM ac_artifact_rebases r JOIN ac_artifacts a ON a.id=r.artifact_id
         WHERE r.source_artifact_id=$1 AND r.attempt=$2 AND r.target_ref=$3`,
        [source.id,value.attempt,value.targetRef])).rows[0];
      if(existingRebase){
        if(!rejected&&value.attempt===1)return existingRebase;
        if(existingRebase.id===value.id&&existingRebase.identity_digest===digest({commit:value.commit,tree:value.tree,base:value.base}))return existingRebase;
        throw new Refusal('ARTIFACT_ID_CONFLICT');
      }
      if(!rejected){
        const contractOk=Boolean((await c.query('SELECT 1 FROM ac_execution_contracts WHERE intent_id=$1 AND target_ref=$2',[source.intent_id,value.targetRef])).rowCount);
        const alreadyRebased=Boolean((await c.query('SELECT 1 FROM ac_artifact_rebases WHERE artifact_id=$1',[source.id])).rowCount);
        const hasEvidence=Boolean((await c.query('SELECT 1 FROM ac_verification_evidence WHERE artifact_id=$1 LIMIT 1',[source.id])).rowCount);
        const preVerificationOk=value.attempt===1&&value.base!==source.base_id&&targetHead!==undefined&&targetHead!==source.base_id&&contractOk&&!alreadyRebased&&!hasEvidence;
        if(!preVerificationOk)throw new Refusal('INTEGRATION_REBASE_NOT_AUTHORIZED');
      }
      await this.assertFreshCorrectionSession(c,source.intent_id,source.implementation_session_id,source.implementation_grant_id,authority);
      const identity=digest({commit:value.commit,tree:value.tree,base:value.base});
      const risk='high' as const;
      const inserted=(await c.query<ArtifactRow>(`INSERT INTO ac_artifacts VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        ON CONFLICT(id) DO NOTHING RETURNING *`,[value.id,source.context_id,source.intent_id,source.implementation_grant_id,
        source.implementation_session_id,source.project_id,source.policy_revision,value.commit,value.tree,value.base,identity,risk])).rows[0];
      const artifact=inserted??(await c.query<ArtifactRow>('SELECT * FROM ac_artifacts WHERE id=$1',[value.id])).rows[0];
      if(!artifact||artifact.context_id!==source.context_id||artifact.intent_id!==source.intent_id||artifact.identity_digest!==identity||
        artifact.policy_revision!==source.policy_revision||artifact.implementation_grant_id!==source.implementation_grant_id||
        artifact.implementation_session_id!==source.implementation_session_id||artifact.risk!==risk)
        throw new Refusal('ARTIFACT_ID_CONFLICT');
      const lineageDigest=digest({artifactId:artifact.id,sourceArtifactId:source.id,intentId:source.intent_id,targetRef:value.targetRef,attempt:value.attempt,sourceBase:source.base_id,newBase:value.base,commit:value.commit,tree:value.tree});
      const insertedRebase=await c.query(`INSERT INTO ac_artifact_rebases(artifact_id,source_artifact_id,context_id,intent_id,target_ref,attempt,source_base_id,new_base_id,manager_epoch,rebase_digest)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(artifact_id) DO NOTHING RETURNING artifact_id`,
        [artifact.id,source.id,source.context_id,source.intent_id,value.targetRef,value.attempt,source.base_id,value.base,authority.epoch,lineageDigest]);
      const lineage=(await c.query('SELECT source_artifact_id,rebase_digest FROM ac_artifact_rebases WHERE artifact_id=$1',[artifact.id])).rows[0];
      if(!lineage||lineage.source_artifact_id!==source.id||lineage.rebase_digest!==lineageDigest)throw new Refusal('ARTIFACT_ID_CONFLICT');
      if(insertedRebase.rowCount)await c.query("INSERT INTO ac_audit(context_id,kind,detail) VALUES($1,'integration.rebased',$2)",
        [authority.contextId,{intentId:source.intent_id,sourceArtifactId:source.id,artifactId:artifact.id,attempt:value.attempt,sourceBase:source.base_id,newBase:value.base,commit:value.commit,preVerification:!rejected}]);
      return artifact;
    });
  }
  async record(principal:string,raw:VerificationReceipt,signature:string,authority:Authority){
    const receipt=VerificationReceipt.parse(raw);
    const expected=createHmac('sha256',this.verifierKey).update(canonical(receipt)).digest();
    if(!/^[a-f0-9]{64}$/.test(signature)||!timingSafeEqual(expected,Buffer.from(signature,'hex')))
      throw new Refusal('UNTRUSTED_VERIFICATION',403);
    return this.ledger.tx(async c=>{
      await this.ledger.authorize(c,principal,authority.contextId);
      await this.ledger.fence(c,authority,true);
      const artifact=(await c.query<ArtifactRow>('SELECT * FROM ac_artifacts WHERE id=$1 AND context_id=$2',[receipt.artifactId,authority.contextId])).rows[0];
      if(!artifact)throw new Refusal('ARTIFACT_FORBIDDEN',403);
      if(receipt.commit!==artifact.commit_id||receipt.tree!==artifact.tree_id||receipt.base!==artifact.base_id||receipt.policyRevision!==artifact.policy_revision)
        throw new Refusal('VERIFICATION_ARTIFACT_MISMATCH');
      const recordedPolicy=(await c.query('SELECT snapshot,digest FROM ac_quality_policies WHERE project_id=$1 AND revision=$2',
        [artifact.project_id,artifact.policy_revision])).rows[0];
      const policy=QualityPolicy.parse(recordedPolicy?.snapshot);
      const expectedVerifier=receipt.kind==='qa'?(policy.qaVerifierDigest??policy.verifierDigest):policy.verifierDigest;
      if(digest(policy)!==recordedPolicy.digest||!expectedVerifier||expectedVerifier!==receipt.verifierDigest)
        throw new Refusal('VERIFIER_VERSION_MISMATCH');
      if(receipt.sessionId===artifact.implementation_session_id||receipt.grantId===artifact.implementation_grant_id)
        throw new Refusal('VERIFICATION_NOT_INDEPENDENT');
      await this.assertFreshCorrectionSession(c,artifact.intent_id,receipt.sessionId,receipt.grantId,authority);
      const role=receipt.kind==='qa'?'qa':receipt.kind==='judge'?'judge':'reviewer';
      if(receipt.kind==='judge')await this.assertReady(c,artifact.id,authority,{ignoreJudge:true});
      const grant=await c.query(`SELECT 1 FROM ac_capacity_grants WHERE id=$1 AND context_id=$2 AND intent_id=$3
        AND role=$4 AND resource_kind='model' AND state='released' AND physical_receipt IS NOT NULL`,[receipt.grantId,artifact.context_id,artifact.intent_id,role]);
      if(!grant.rowCount)throw new Refusal('VERIFIER_EXECUTION_UNCONFIRMED');
      if(receipt.status==='passed'&&receipt.exitCode!==0)throw new Refusal('VERIFICATION_EXIT_FAILED');
      const hash=digest(receipt);
      const prior=(await c.query('SELECT id,receipt_digest FROM ac_verification_evidence WHERE id=$1 OR (artifact_id=$2 AND kind=$3 AND session_id=$4)',
        [receipt.id,receipt.artifactId,receipt.kind,receipt.sessionId])).rows[0];
      if(prior){if(prior.id!==receipt.id||prior.receipt_digest!==hash)throw new Refusal('VERIFICATION_ID_CONFLICT');return prior.id;}
      await c.query('INSERT INTO ac_verification_evidence(id,artifact_id,kind,session_id,grant_id,policy_revision,status,receipt,receipt_digest) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [receipt.id,receipt.artifactId,receipt.kind,receipt.sessionId,receipt.grantId,receipt.policyRevision,receipt.status,receipt,hash]);
      return receipt.id;
    });
  }
  /** A correction may follow only authenticated verifier failure with a
   * matching terminal physical receipt. Infrastructure loss and cancellation
   * are not review verdicts. Called inside the decision transaction. */
  async assertCorrectionFailures(c:pg.PoolClient,artifactId:string,evidenceIds:readonly string[],authority:Authority){
    const ids=z.array(Id).min(1).max(32).parse(evidenceIds);
    if(new Set(ids).size!==ids.length)throw new Refusal('CORRECTION_EVIDENCE_INVALID');
    await this.ledger.fence(c,authority,true);
    const artifact=(await c.query<ArtifactRow>('SELECT * FROM ac_artifacts WHERE id=$1 AND context_id=$2',[Id.parse(artifactId),authority.contextId])).rows[0];
    if(!artifact)throw new Refusal('ARTIFACT_FORBIDDEN',403);
    await this.ledger.assertIntentActive(c,authority.contextId,artifact.intent_id);
    const rows=(await c.query(`SELECT e.*,s.id stage_id,s.intent_id stage_intent,s.node_id,s.session_id stage_session,s.grant_id stage_grant,
      s.manager_epoch stage_epoch,s.state stage_state,s.handle,s.receipt stage_receipt,g.state grant_state,g.role grant_role,
      g.resource_kind,g.intent_id grant_intent,g.context_id grant_context,g.manager_epoch grant_epoch,g.physical_receipt,
      j.state job_state,j.receipt job_receipt,nq.state native_qa_state,nq.receipt native_qa_receipt,nq.contract_digest native_qa_contract,i.operation_id FROM ac_verification_evidence e
      JOIN ac_stage_operations s ON s.grant_id=e.grant_id AND s.session_id=e.session_id
      JOIN ac_capacity_grants g ON g.id=e.grant_id JOIN ac_intents i ON i.id=s.intent_id LEFT JOIN ac_sandbox_jobs j ON j.id=s.id LEFT JOIN ac_native_qa_jobs nq ON nq.id=s.id
      WHERE e.id=ANY($1::uuid[]) AND e.artifact_id=$2`,[ids,artifact.id])).rows;
    if(rows.length!==ids.length)throw new Refusal('CORRECTION_EVIDENCE_INVALID');
    for(const row of rows){
      const parsed=VerificationReceipt.safeParse(row.receipt),signature=row.stage_receipt?.signature;
      if(!parsed.success||typeof signature!=='string'||!/^[a-f0-9]{64}$/.test(signature))throw new Refusal('CORRECTION_EVIDENCE_INVALID');
      const r=parsed.data,mac=createHmac('sha256',this.verifierKey).update(canonical(r)).digest();
      if(!timingSafeEqual(mac,Buffer.from(signature,'hex'))||digest(r)!==row.receipt_digest||!row.stage_receipt?.verification||digest(row.stage_receipt.verification)!==digest(r)||
       r.id!==row.id||r.artifactId!==artifact.id||row.kind!==r.kind||r.status!=='failed'||row.status!=='failed'||r.exitCode<=0||
       r.commit!==artifact.commit_id||r.tree!==artifact.tree_id||r.base!==artifact.base_id||r.policyRevision!==artifact.policy_revision||
       r.sessionId===artifact.implementation_session_id||r.grantId===artifact.implementation_grant_id||
       r.sessionId!==row.stage_session||r.grantId!==row.stage_grant||row.stage_intent!==artifact.intent_id||row.grant_intent!==artifact.intent_id||
       row.grant_context!==artifact.context_id||row.stage_state!=='completed'||row.grant_state!=='released'||row.resource_kind!=='model'||
       row.node_id!==(r.kind==='review'?'review':r.kind)||row.grant_role!==(r.kind==='review'?'reviewer':r.kind)||
       Number(row.stage_epoch)!==Number(row.grant_epoch)||Number(row.stage_epoch)>authority.epoch)throw new Refusal('CORRECTION_EVIDENCE_INVALID');
      const physical=row.physical_receipt;
      const local=physical?.source==='synthetic-verifier-parent'&&physical?.state==='exited'&&physical?.exitCode===r.exitCode&&
       Number.isInteger(row.handle?.pid)&&physical.processId===String(row.handle.pid);
      const isolated=row.job_state==='failed'&&row.job_receipt&&physical&&digest(row.job_receipt)===digest(physical)&&physical?.jobId===row.stage_id&&
       physical?.exitCode===r.exitCode&&physical?.verification?.artifactId===artifact.id&&physical?.verification?.operationId===row.operation_id&&physical?.verification?.commit===r.commit&&
       physical?.verification?.tree===r.tree&&physical?.verification?.base===r.base&&physical?.verification?.kind===r.kind&&physical?.verification?.verifierDigest===r.verifierDigest&&
       typeof physical?.verification?.output==='string'&&createHash('sha256').update(physical.verification.output).digest('hex')===r.logSha256;
      const nativeQa=r.kind==='qa'&&row.native_qa_state==='failed'&&row.native_qa_receipt&&physical&&row.stage_receipt?.nativeQa&&
       digest(row.native_qa_receipt)===digest(physical)&&digest(row.stage_receipt.nativeQa)===digest(physical)&&
       row.native_qa_contract===r.verifierDigest&&physical.contractDigest===r.verifierDigest&&physical.jobId===row.stage_id&&
       physical.artifactId===artifact.id&&physical.grantId===r.grantId&&physical.sessionId===r.sessionId&&physical.status==='failed'&&physical.exitCode===r.exitCode&&
       physical.logSha256===r.logSha256&&physical.logsAvailable===true&&physical.synthetic===false&&physical.modelInference===false&&
       /^[a-f0-9]{64}$/.test(physical.containerId??'')&&Number.isFinite(Date.parse(physical.finishedAt))&&!String(physical.finishedAt).startsWith('0001-');
      if(!local&&!isolated&&!nativeQa)throw new Refusal('CORRECTION_EVIDENCE_INVALID');
    }
    return artifact;
  }
  /** Do not reuse implementation or verifier sessions across correction revisions. */
  private async assertFreshCorrectionSession(c:pg.PoolClient,intentId:string,sessionId:string,grantId:string,authority:Authority){
    const current=(await c.query(`SELECT i.parent_intent_id,i.parent_unit_id,m.recipe,m.recipe_digest FROM ac_intents i
      LEFT JOIN ac_managed_executions m ON m.parent_intent_id=i.parent_intent_id WHERE i.id=$1 AND i.context_id=$2`,[intentId,authority.contextId])).rows[0];
    if(!current?.parent_intent_id)return;
    const recipe=ManagedRecipe.parse(current.recipe);
    if(digest(recipe)!==current.recipe_digest||recipe.parentIntentId!==current.parent_intent_id)throw new Refusal('MANAGED_RECIPE_MISMATCH');
    if(recipe.schemaVersion===1)return;
    let unit=recipe.units.find(value=>value.id===current.parent_unit_id&&value.intentId===intentId);
    if(!unit)throw new Refusal('MANAGED_CORRECTION_MISMATCH');
    let revision=unit.correctionRevision??0;
    if(revision===0)return;
    const taskId=unit.taskId,visited=new Set<string>([intentId]);let nextIntentId=intentId;
    for(let depth=0;revision>0;depth++,revision--){
      if(depth>=5||!taskId)throw new Refusal('MANAGED_CORRECTION_MISMATCH');
      const decision=(await c.query('SELECT * FROM ac_managed_correction_decisions WHERE next_intent_id=$1 AND parent_intent_id=$2 AND task_id=$3 AND revision=$4',
        [nextIntentId,current.parent_intent_id,taskId,revision])).rows[0];
      if(!decision||decision.context_id!==authority.contextId||Number(decision.manager_epoch)>authority.epoch||visited.has(decision.prior_intent_id)||decision.decision_digest!==digest({
        parentIntentId:decision.parent_intent_id,contextId:decision.context_id,taskId:decision.task_id,revision:decision.revision,
        priorIntentId:decision.prior_intent_id,priorArtifactId:decision.prior_artifact_id,failedEvidenceIds:decision.failed_evidence_ids,
        priorCommit:decision.prior_commit,priorTree:decision.prior_tree,baseId:decision.base_id,nextIntentId:decision.next_intent_id,
        managerEpoch:Number(decision.manager_epoch)}))throw new Refusal('MANAGED_CORRECTION_MISMATCH');
      unit=recipe.units.find(value=>value.intentId===decision.prior_intent_id&&value.taskId===taskId&&value.kind==='task'&&(value.correctionRevision??0)===revision-1);
      if(!unit)throw new Refusal('MANAGED_CORRECTION_MISMATCH');
      const prior=await this.assertCorrectionFailures(c,decision.prior_artifact_id,decision.failed_evidence_ids,authority);
      if(prior.intent_id!==decision.prior_intent_id||prior.commit_id!==decision.prior_commit||prior.tree_id!==decision.prior_tree||prior.base_id!==decision.base_id)
        throw new Refusal('MANAGED_CORRECTION_MISMATCH');
      if(prior.implementation_session_id===sessionId||prior.implementation_grant_id===grantId||
       (await c.query('SELECT 1 FROM ac_verification_evidence WHERE artifact_id=$1 AND (session_id=$2 OR grant_id=$3)',[prior.id,sessionId,grantId])).rowCount)
        throw new Refusal('VERIFICATION_NOT_INDEPENDENT');
      visited.add(decision.prior_intent_id);nextIntentId=decision.prior_intent_id;
    }
  }
  async assertReady(c:pg.PoolClient,artifactId:string,authority:Authority,options:{ignoreJudge?:boolean}={}):Promise<ArtifactRow>{
    await this.ledger.fence(c,authority,true);
    const artifact=(await c.query<ArtifactRow>('SELECT * FROM ac_artifacts WHERE id=$1 AND context_id=$2',[artifactId,authority.contextId])).rows[0];
    if(!artifact)throw new Refusal('ARTIFACT_FORBIDDEN',403);
    const row=(await c.query('SELECT snapshot,digest FROM ac_quality_policies WHERE project_id=$1 AND revision=$2',[artifact.project_id,artifact.policy_revision])).rows[0];
    const policy=QualityPolicy.parse(row?.snapshot);
    if(digest(policy)!==row.digest)throw new Refusal('QUALITY_POLICY_DIGEST_MISMATCH');
    const evidence=(await c.query('SELECT kind,status,session_id,grant_id FROM ac_verification_evidence WHERE artifact_id=$1',[artifactId])).rows;
    if(new Set(evidence.map(e=>e.session_id)).size!==evidence.length||new Set(evidence.map(e=>e.grant_id)).size!==evidence.length)
      throw new Refusal('VERIFICATION_NOT_INDEPENDENT');
    const stored=(await c.query(`SELECT authorization_id,policy_revision,policy_digest,template_id,template_revision,template_digest,risk_rule,task_id,artifact_digest
      FROM ac_qa_waivers WHERE artifact_id=$1`,[artifactId])).rows[0];
    const template=stored?.template_id?(await c.query('SELECT digest FROM ac_project_templates WHERE project_id=$1 AND template_id=$2 AND revision=$3',
      [artifact.project_id,stored.template_id,stored.template_revision])).rows[0]:undefined;
    const waiver:QaWaiverBindingRecord|null=stored?.policy_digest&&await authorizationActive(c,stored.authorization_id)?{policyRevision:Number(stored.policy_revision),policyDigest:stored.policy_digest,
      templateId:stored.template_id,templateRevision:Number(stored.template_revision),templateDigest:stored.template_digest,riskRule:stored.risk_rule,
      taskId:stored.task_id,artifactDigest:stored.artifact_digest}:null;
    const decision=evaluateQaWaiverGate({allowLowRiskQaWaiver:policy.allowLowRiskQaWaiver,risk:artifact.risk,evidence,
      policyRevision:artifact.policy_revision,policyDigest:row.digest,artifactDigest:artifact.identity_digest,waiver,templateDigest:template?.digest??null});
    if(!decision.ok)throw new Refusal(decision.code);
    if(evidence.filter(e=>e.kind==='review').length<policy.requiredReviews)throw new Refusal('REVIEWS_MISSING');
    if(policy.requireJudge&&!options.ignoreJudge&&evidence.filter(e=>e.kind==='judge').length!==1)throw new Refusal('JUDGMENT_MISSING');
    const native=(await c.query('SELECT snapshot,digest FROM ac_native_task_inputs WHERE intent_id=$1',[artifact.intent_id])).rows[0];
    if(native){
      if(digest(native.snapshot)!==native.digest)throw new Refusal('NATIVE_TASK_INPUT_CONFLICT');
      const declared=native.snapshot?.writePaths;
      if(!Array.isArray(declared)||declared.some((path:unknown)=>typeof path!=='string'))throw new Refusal('NATIVE_TASK_INPUT_CONFLICT');
      if(writePathsIntersectProtectedGate(declared,policy.protectedGatePaths??[]))throw new Refusal('QUALITY_GATE_PATH_PROTECTED');
    }
    const protectedPaths=policy.protectedGatePaths??[];
    if(protectedPaths.length){
      if(!this.git.protectedPathsChanged)throw new Refusal('QUALITY_GATE_DIFF_UNAVAILABLE');
      const actual=await this.git.protectedPathsChanged(artifact.commit_id,artifact.base_id,protectedPaths);
      if(actual.tree!==artifact.tree_id)throw new Refusal('ARTIFACT_TREE_MISMATCH');
      if(actual.protectedChanged)throw new Refusal('QUALITY_GATE_PATH_PROTECTED');
    }
    return artifact;
  }
  async prepareIntegration(principal:string,artifactId:string,authority:Authority,targetRef:string){
    const ref=z.string().regex(/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9/_-]*$/).parse(targetRef);
    return this.ledger.tx(async c=>{
      await this.ledger.authorize(c,principal,authority.contextId);
      await this.ledger.fence(c,authority);
      const artifact=await this.assertReady(c,artifactId,authority);
      await this.ledger.assertIntentActive(c,authority.contextId,artifact.intent_id);
      await this.assertHumanApproval(c,artifact,ref);
      const prior=(await c.query('SELECT * FROM ac_integration_intents WHERE artifact_id=$1',[artifactId])).rows[0];
      if(prior){if(prior.target_ref!==ref)throw new Refusal('INTEGRATION_TARGET_CONFLICT');return prior;}
      await requireProjectEnvironmentLaunch(c,{intentId:artifact.intent_id,base:artifact.base_id,targetRef:ref,integration:true});
      return (await c.query(`INSERT INTO ac_integration_intents(id,artifact_id,context_id,manager_epoch,target_ref,state)
        VALUES($1,$2,$3,$4,$5,'registered') RETURNING *`,[randomUUID(),artifact.id,artifact.context_id,authority.epoch,ref])).rows[0];
    });
  }
  async assertHumanApproval(c:pg.PoolClient,artifact:ArtifactRow,targetRef:string){
    const row=(await c.query('SELECT snapshot,digest FROM ac_quality_policies WHERE project_id=$1 AND revision=$2',[artifact.project_id,artifact.policy_revision])).rows[0];
    const policy=QualityPolicy.parse(row?.snapshot);if(digest(policy)!==row.digest)throw new Refusal('QUALITY_POLICY_DIGEST_MISMATCH');
    if(policy.requireHumanIntegration&&!(await c.query('SELECT 1 FROM ac_integration_approvals WHERE artifact_id=$1 AND target_ref=$2 AND artifact_digest=$3 AND policy_revision=$4',
      [artifact.id,targetRef,artifact.identity_digest,artifact.policy_revision])).rowCount)throw new Refusal('INTEGRATION_APPROVAL_REQUIRED');
  }
}
