import {assertDiskSpaceForLaunch} from './personal-disk.ts';
import {assertModelAllowed,modelDisabledByPolicy} from './model-policy.ts';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type pg from 'pg';
import { Authority, digest, Id, Refusal } from './contracts.ts';
import { ChainProfileFacts, classifyProfileExclusion, orderedProfileExclusions } from './capacity-exclusions.ts';
import { Ledger } from './ledger.ts';
import {ManagedRecipe} from './managed-plan.ts';
import {DesignPurpose} from './design-types.ts';
import {Effort} from './effort.ts';

/** A capacity wait not asked about again for this long was abandoned by its requester (every live one polls within seconds):
 * it is skipped as queue head, so it cannot hold live requests in CAPACITY_QUEUED. */
export const CAPACITY_WAIT_ABANDONED_SECONDS = 120;
const WAIT_ABANDONED = `interval '${CAPACITY_WAIT_ABANDONED_SECONDS} seconds'`;
export const Role = z.enum(['manager', 'programmer', 'reviewer', 'qa', 'specialist', 'judge']);
export type Role = z.infer<typeof Role>;
export const AccountInput = z.object({ id: Id, provider: z.string().min(1).max(80), label: z.string().min(1).max(100),
  resourceIdentity: z.string().min(1).max(200), mode: z.enum(['synthetic','subscription_cli','api']),
  eligibility: z.enum(['documented_supported','requires_clarification','unsupported_for_mode','not_assessed']),
  eligibilitySource: z.string().min(1).max(500), maxConcurrent: z.number().int().min(1).max(128) }).strict();
export const ProfileInput = z.object({ id: Id, accountId: Id, model: z.string().min(1).max(100),
  effort: Effort, role: Role }).strict();
export const ProfileRevisionInput=z.object({sourceProfileId:Id,expectedDigest:z.string().regex(/^[a-f0-9]{64}$/),newId:Id,
 model:z.string().min(1).max(100),effort:Effort,role:Role}).strict().refine(v=>v.sourceProfileId!==v.newId);
export const AccountRenameInput=z.object({id:Id,label:z.string().min(1).max(100).refine(v=>v.trim()===v&&!/[\x00-\x1f\x7f]/.test(v)),expectedRevision:z.number().int().positive()}).strict();
const ProfileDigestValue=z.object({id:Id,accountId:Id,model:z.string(),effort:Effort,role:Role,revision:z.number().int().positive(),enabled:z.boolean()}).strict();
export function profileConfigDigest(row:{id:string;account_id:string;model:string;effort:string;role:string;revision:number;enabled:boolean}){
 return digest(ProfileDigestValue.parse({id:row.id,accountId:row.account_id,model:row.model,effort:row.effort,role:row.role,revision:row.revision,enabled:row.enabled}));
}
const Chain = z.object({ regular: z.array(Id).min(1).max(20), emergency: z.array(Id).max(20).default([]) }).strict();
export const CapacityPolicy = z.object({ schemaVersion: z.literal(1),
  maxProgrammersPerContext: z.number().int().min(1).max(10),
  maxEvaluatorsPerContext: z.number().int().min(1).max(10),
  roles: z.object({ manager: Chain.optional(), programmer: Chain.optional(), reviewer: Chain.optional(),
    qa: Chain.optional(), specialist: Chain.optional(), judge: Chain.optional() }).strict(),
  /** Set when a personal combo published this revision. Old snapshots omit it. */
  combo: z.string().min(1).max(80).optional(),
  /** Programmer profile ids by task level. Absent on policies published before combos.
   * Reserve ids are the emergency chain for that level, tried in order. Old snapshots omit them.
   * delicate: hard or delicate tasks and front-end tasks; absent on combos without that tier. */
  programmerTiers: z.object({
    standard: z.array(Id).min(1).max(20), basic: z.array(Id).max(20),
    standardReserve: z.array(Id).max(20).optional(), basicReserve: z.array(Id).max(20).optional(),
    delicate: z.array(Id).max(20).optional(), delicateReserve: z.array(Id).max(20).optional(),
    /** Titular profiles on the big account (`@reserva`): chosen only when no other usable titular of the tier has a seat. */
    lastResort: z.array(Id).max(60).optional(),
  }).strict().optional(),
  /** True only when the combo named a model QA profile. Absent means script QA only. */
  qaModel: z.boolean().optional(),
  /** Specialist profiles added only for the exam team (src/exam-team.ts): funded only when a request names them in
   * requiredProfileId, so paths without a team (personal:verify --url, the generic chain) never pick them. */
  teamOnlyProfiles: z.array(Id).max(20).optional(),
}).strict().superRefine((p, ctx) => {
  for (const [role, chain] of Object.entries(p.roles)) if (chain) {
    const ids = [...chain.regular,...chain.emergency];
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', path: ['roles',role], message: 'DUPLICATE_PROFILE' });
  }
});
export type CapacityPolicy = z.infer<typeof CapacityPolicy>;
export const QuotaInput = z.object({ status: z.enum(['available','exhausted','rate_limited','auth_required','unknown','unreachable','disabled','configuration_error']),
  source: z.string().min(1).max(200), ttlSeconds: z.number().int().min(1).max(3600) }).strict();
export const GrantRequest = z.object({ attemptId: Id, intentId: Id, contextId: Id, role: Role,
  taskLevel: z.enum(['basic','standard','delicate']).optional(),
  /** Accounts a verdict retry or second high-finding reviewer should not use again. Ignored when no other profile is eligible. */
  avoidAccounts: z.array(Id).max(8).optional(),
  /** Specific profile in this role's chain to try first (keeps avoidAccounts precedence). */
  preferredProfileId: Id.optional(),
  /** Only this profile in the published chain may fund the request. */
  requiredProfileId: Id.optional(),
  designPurpose: DesignPurpose.optional(),
  /** Design exam effort chosen by the project (create is always high). Recorded in the grant for the launch check. */
  designEffort: z.enum(['medium', 'high']).optional(),
  /** Exam-reviewer-only contract: prepared specialist reviewer profiles prioritized over examiner-account avoidance while still preferring non-avoided accounts first. */
  examReviewer: z.object({
    preparedProfiles: z.array(Id).max(20),
    avoidExaminerAccounts: z.array(Id).max(20).optional(),
  }).strict().optional(),
  /** Restrict runtime seats and surface quota exhaustion when none of them can be reserved. */
  allowedAccounts: z.array(Id).min(1).max(8).optional(),
  /** The project's own account restriction (`allowedAccountIds`), recorded in the grant so the launch check applies it again. */
  projectAllowedAccounts: z.array(Id).min(1).max(8).optional(),
  /** Profiles excluded for this reservation (never fallen back to). */
  avoidProfiles: z.array(Id).max(20).optional(),
  /** Restrict selection to profiles on this provider (never fallen back to another). */
  provider: z.string().min(1).max(80).optional(),
  /** Deterministic review risk tier computed by fixed rules (never by a model). Only valid for role='reviewer'. */
  reviewRisk: z.enum(['common', 'high']).optional(),
  /** Provider that authored the artifact under review; reviewer prefers a different provider family when available. Only valid for role='reviewer'. */
  avoidAuthorProvider: z.string().min(1).max(80).optional(),
  /** Account that authored the artifact under review; reviewer prefers a different account even within the same family. Only valid for role='reviewer'. */
  avoidAuthorAccount: Id.optional() }).strict().refine(
    request => !request.examReviewer || (request.role === 'specialist' && request.provider === 'claude'),
    {path: ['examReviewer'], message: 'EXAM_REVIEWER_REQUIRES_CLAUDE_SPECIALIST'},
  ).refine(
    request => (!request.reviewRisk && !request.avoidAuthorProvider && !request.avoidAuthorAccount) || request.role === 'reviewer',
    {path: ['reviewRisk'], message: 'REVIEW_SELECTION_REQUIRES_REVIEWER'},
  );
/** Basic tasks use the combo's basic profiles and delicate tasks its delicate profiles, when that list exists. Every other
 * programmer task uses standard. Policies without tiers keep the full chain.
 * A level's reserve list, when present, is the only emergency chain for that level. Older snapshots leave the list out and keep filtering emergency by the regular ids. */
export function programmerChain(policy:CapacityPolicy,role:string,chain:{regular:string[];emergency:string[]},taskLevel?:'basic'|'standard'|'delicate'){
 if(role!=='programmer'||!policy.programmerTiers)return chain;
 const tiers=policy.programmerTiers;
 const level=taskLevel==='basic'&&tiers.basic.length>0?'basic':taskLevel==='delicate'&&tiers.delicate?.length?'delicate':'standard';
 const regularIds=new Set(level==='basic'?tiers.basic:level==='delicate'?tiers.delicate!:tiers.standard);
 const listed=level==='basic'?tiers.basicReserve:level==='delicate'?tiers.delicateReserve:tiers.standardReserve;
 const emergencyIds=listed?new Set(listed):regularIds;
 return {regular:chain.regular.filter(id=>regularIds.has(id)),emergency:chain.emergency.filter(id=>emergencyIds.has(id))};
}
export type Grant = { id: string; attempt_id: string; context_id: string; account_id: string; profile_id: string;
  resource_kind:'model'; state: string; manager_epoch: string; request_digest: string; emergency: boolean };
export const LocalCompositorGrantRequest=z.object({attemptId:Id,intentId:Id,contextId:Id}).strict();
export type LocalCompositorGrant={id:string;attempt_id:string;intent_id:string;context_id:string;manager_epoch:string;
 resource_kind:'local_compositor';account_id:null;profile_id:null;role:'programmer';state:string;request_digest:string;emergency:false};

type LoadedProfile = ChainProfileFacts & { accountId: string | null; maxConcurrent: number | null; provider: string | null; model: string | null };
export type ReservedSeatGrant = { grant: Grant; provider: string; model: string };
const evaluations: Role[] = ['reviewer','qa','specialist','judge'];

/** Only the PG ledger admits capacity. This service never advances a Cezar DAG. */
export class Capacity {
  constructor(readonly ledger: Ledger, private readonly client?: pg.PoolClient) {}
  private tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> { return this.client ? fn(this.client) : this.ledger.tx(fn); }
  private async owner(c: pg.PoolClient, principal: string, projectId: string) {
    const result = await c.query("SELECT 1 FROM ac_memberships WHERE project_id=$1 AND principal_id=$2 AND role='owner'", [projectId, principal]);
    if (!result.rowCount) throw new Refusal('PROJECT_OWNER_REQUIRED', 403);
  }
  private async admin(c: pg.PoolClient, principal: string) {
    if (!(await c.query('SELECT 1 FROM ac_control_admins WHERE principal_id=$1', [principal])).rowCount)
      throw new Refusal('CONTROL_ADMIN_REQUIRED', 403);
  }
  /** Same transaction as the account write. Missing row stays locked. */
  private async personal(c: pg.PoolClient) {
    return Boolean((await c.query("SELECT 1 FROM ac_installation_activation WHERE id=1 AND mode='personal'")).rowCount);
  }
  async configure(principal: string, value: { programmingLimit: number; evaluationLimit: number; expectedRevision?: number; originalFallback?: {accountId:string;programmingLimit:number;evaluationLimit:number}|null }) {
    const input = z.object({ programmingLimit: z.number().int().min(1).max(128), evaluationLimit: z.number().int().min(1).max(128),
      expectedRevision:z.number().int().nonnegative().optional(),
      originalFallback:z.object({accountId:Id,programmingLimit:z.number().int().min(1).max(128),evaluationLimit:z.number().int().min(1).max(128)}).strict().nullable().optional() }).strict().parse(value);
    await this.tx(async c => {
      await this.admin(c, principal);
      await c.query('SELECT pg_advisory_xact_lock(189234,4)');
      const current=(await c.query('SELECT * FROM ac_capacity_config WHERE id=1 FOR UPDATE')).rows[0];
      if(input.expectedRevision!==undefined&&input.expectedRevision!==(current?.revision??0))throw new Refusal('CAPACITY_CONFIG_CONFLICT');
      const original=input.originalFallback===undefined?(current?.original_account_id?{accountId:current.original_account_id,programmingLimit:current.original_programming_limit,evaluationLimit:current.original_evaluation_limit}:null):input.originalFallback;
      await c.query(`INSERT INTO ac_capacity_config(id,revision,programming_limit,evaluation_limit,original_account_id,original_programming_limit,original_evaluation_limit)
        VALUES(1,1,$1,$2,$3,$4,$5) ON CONFLICT(id) DO UPDATE SET revision=ac_capacity_config.revision+1,
        programming_limit=$1,evaluation_limit=$2,original_account_id=$3,original_programming_limit=$4,original_evaluation_limit=$5`,
        [input.programmingLimit,input.evaluationLimit,original?.accountId??null,original?.programmingLimit??null,original?.evaluationLimit??null]);
    });
  }
  async registerModel(principal: string, raw: {provider: string; model: string; efforts: string[]; roles: Role[]; source: string}) {
    const input=z.object({provider:z.string().min(1).max(80),model:z.string().min(1).max(100),
      efforts:z.array(Effort).min(1).max(5),roles:z.array(Role).min(1).max(6),source:z.string().min(1).max(500)}).strict().parse(raw);
    assertModelAllowed(input.model);
    await this.tx(async c=>{await this.admin(c,principal);
      await c.query('INSERT INTO ac_model_catalog VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
        [input.provider,input.model,input.efforts,input.roles,input.source]);
      const saved=(await c.query('SELECT efforts,roles,source FROM ac_model_catalog WHERE provider=$1 AND model=$2',[input.provider,input.model])).rows[0];
      if(digest(saved)!==digest({efforts:input.efforts,roles:input.roles,source:input.source}))throw new Refusal('CATALOG_ENTRY_CONFLICT');
    });
  }
  /** The owner of a project the account serves changes how many sessions the account runs at once (1 to 8). */
  async setAccountConcurrency(principal: string, projectId: string, accountId: string, maxConcurrent: number) {
    const value = z.number().int().min(1).max(8).parse(maxConcurrent);
    Id.parse(accountId);
    return this.tx(async c => {
      await this.owner(c, principal, projectId);
      const updated = await c.query(
        'UPDATE ac_accounts a SET max_concurrent=$2 FROM ac_account_access x WHERE a.id=$1 AND x.account_id=a.id AND x.project_id=$3 RETURNING a.max_concurrent',
        [accountId, value, projectId]);
      if (!updated.rowCount) throw new Refusal('NOT_FOUND', 404);
      return {accountId, maxConcurrent: value};
    });
  }

  async addAccount(principal: string, projectId: string, raw: z.input<typeof AccountInput>) {
    const a = AccountInput.parse(raw);
    await this.tx(async c => {
      await this.owner(c, principal, projectId);
      const admit=a.mode==='synthetic'||await this.personal(c);
      await c.query('INSERT INTO ac_accounts(id,owner_id,provider,label,resource_identity,mode,eligibility,eligibility_source,max_concurrent,enabled) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [a.id, principal, a.provider, a.label, a.resourceIdentity, a.mode, a.eligibility, a.eligibilitySource, a.maxConcurrent,admit]);
      await c.query('INSERT INTO ac_account_access VALUES($1,$2)', [a.id, projectId]);
    });
  }
  async shareAccount(principal: string, accountId: string, projectId: string) {
    await this.tx(async c => {
      await this.owner(c, principal, projectId);
      if (!(await c.query('SELECT 1 FROM ac_accounts WHERE id=$1 AND owner_id=$2', [Id.parse(accountId), principal])).rowCount)
        throw new Refusal('ACCOUNT_FORBIDDEN', 403);
      await c.query('INSERT INTO ac_account_access VALUES($1,$2) ON CONFLICT DO NOTHING', [accountId, projectId]);
    });
  }
  async setEnabled(principal:string,projectId:string,kind:'account'|'profile',raw:{id:string;enabled:boolean;expectedRevision:number}){
    const input=z.object({id:Id,enabled:z.boolean(),expectedRevision:z.number().int().positive()}).strict().parse(raw);
    await this.tx(async c=>{
      await this.owner(c,principal,projectId);
      await c.query('SELECT id FROM ac_capacity_config WHERE id=1 FOR UPDATE');
      const row=(await c.query(kind==='account'
        ?`SELECT a.revision,a.mode FROM ac_accounts a JOIN ac_account_access x ON x.account_id=a.id
          WHERE a.id=$1 AND a.owner_id=$2 AND x.project_id=$3 FOR UPDATE OF a`
        :`SELECT p.revision,a.mode FROM ac_profiles p JOIN ac_accounts a ON a.id=p.account_id JOIN ac_account_access x ON x.account_id=a.id
          WHERE p.id=$1 AND a.owner_id=$2 AND x.project_id=$3 FOR UPDATE OF p`,[input.id,principal,projectId])).rows[0];
      if(!row)throw new Refusal('ACCOUNT_PROFILE_FORBIDDEN',403);
      if(row.revision!==input.expectedRevision)throw new Refusal('ACCOUNT_PROFILE_REVISION_CONFLICT');
      if(input.enabled&&row.mode!=='synthetic'&&!await this.personal(c))throw new Refusal('PROVIDER_RUNTIME_NOT_ACTIVATED');
      await c.query(kind==='account'?'UPDATE ac_accounts SET enabled=$2,revision=revision+1 WHERE id=$1':
        'UPDATE ac_profiles SET enabled=$2,revision=revision+1 WHERE id=$1',[input.id,input.enabled]);
    });
  }
  async renameAccount(principal:string,projectId:string,raw:z.input<typeof AccountRenameInput>){
    const input=AccountRenameInput.parse(raw);
    await this.tx(async c=>{
      const membership=await c.query("SELECT 1 FROM ac_memberships WHERE project_id=$1 AND principal_id=$2 AND role='owner' FOR SHARE",[projectId,principal]);
      if(!membership.rowCount)throw new Refusal('PROJECT_OWNER_REQUIRED',403);
      await c.query('SELECT id FROM ac_capacity_config WHERE id=1 FOR UPDATE');
      const row=(await c.query(`SELECT a.revision FROM ac_accounts a JOIN ac_account_access x ON x.account_id=a.id
       WHERE a.id=$1 AND a.owner_id=$2 AND x.project_id=$3 FOR UPDATE OF a FOR SHARE OF x`,[input.id,principal,projectId])).rows[0];
      if(!row)throw new Refusal('ACCOUNT_FORBIDDEN',403);
      if(row.revision!==input.expectedRevision)throw new Refusal('ACCOUNT_PROFILE_REVISION_CONFLICT');
      await c.query('UPDATE ac_accounts SET label=$2,revision=revision+1 WHERE id=$1',[input.id,input.label]);
    });
  }
  async reviseProfile(principal:string,projectId:string,raw:z.input<typeof ProfileRevisionInput>){
    const input=ProfileRevisionInput.parse(raw);assertModelAllowed(input.model);
    await this.tx(async c=>{
      const membership=await c.query("SELECT 1 FROM ac_memberships WHERE project_id=$1 AND principal_id=$2 AND role='owner' FOR SHARE",[projectId,principal]);
      if(!membership.rowCount)throw new Refusal('PROJECT_OWNER_REQUIRED',403);
      const source=(await c.query(`SELECT p.*,a.mode,a.enabled account_enabled FROM ac_profiles p JOIN ac_accounts a ON a.id=p.account_id
       JOIN ac_account_access x ON x.account_id=a.id WHERE p.id=$1 AND a.owner_id=$2 AND x.project_id=$3 FOR UPDATE OF a,p FOR SHARE OF x`,[input.sourceProfileId,principal,projectId])).rows[0];
      if(!source)throw new Refusal('ACCOUNT_PROFILE_FORBIDDEN',403);
      if(profileConfigDigest(source)!==input.expectedDigest)throw new Refusal('ACCOUNT_PROFILE_REVISION_CONFLICT');
      if(!source.account_enabled)throw new Refusal('ACCOUNT_DISABLED',409);
      if(!(await c.query(`SELECT 1 FROM ac_model_catalog WHERE provider=(SELECT provider FROM ac_accounts WHERE id=$1) AND model=$2 AND ($3=ANY(efforts) OR ($3 IN ('xhigh','max') AND 'high'=ANY(efforts))) AND $4=ANY(roles)`,[source.account_id,input.model,input.effort,input.role])).rowCount)throw new Refusal('MODEL_EFFORT_NOT_IN_CATALOG');
      if((await c.query('SELECT 1 FROM ac_profiles WHERE id=$1',[input.newId])).rowCount)throw new Refusal('PROFILE_ID_CONFLICT');
      const inserted=await c.query('INSERT INTO ac_profiles(id,account_id,model,effort,role,enabled) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO NOTHING RETURNING id',[input.newId,source.account_id,input.model,input.effort,input.role,source.mode==='synthetic'||await this.personal(c)]);
      if(!inserted.rowCount)throw new Refusal('PROFILE_ID_CONFLICT');
      await c.query('INSERT INTO ac_profile_lineage(new_profile_id,source_profile_id,source_digest,created_by) VALUES($1,$2,$3,$4)',[input.newId,input.sourceProfileId,input.expectedDigest,principal]);
    });
  }
  async addProfile(principal: string, projectId: string, raw: z.input<typeof ProfileInput>) {
    const p = ProfileInput.parse(raw);assertModelAllowed(p.model);
    await this.tx(async c => {
      await this.owner(c, principal, projectId);
      const account=(await c.query('SELECT a.mode FROM ac_accounts a JOIN ac_account_access x ON x.account_id=a.id WHERE a.id=$1 AND a.owner_id=$2 AND x.project_id=$3 FOR UPDATE OF a', [p.accountId, principal, projectId])).rows[0];
      if (!account)
        throw new Refusal('ACCOUNT_FORBIDDEN', 403);
      if(!(await c.query(`SELECT 1 FROM ac_model_catalog m JOIN ac_accounts a ON a.provider=m.provider
        WHERE a.id=$1 AND m.model=$2 AND ($3=ANY(m.efforts) OR ($3 IN ('xhigh','max') AND 'high'=ANY(m.efforts))) AND $4=ANY(m.roles)`,[p.accountId,p.model,p.effort,p.role])).rowCount)
        throw new Refusal('MODEL_EFFORT_NOT_IN_CATALOG');
      await c.query('INSERT INTO ac_profiles(id,account_id,model,effort,role,enabled) VALUES($1,$2,$3,$4,$5,$6)', [p.id,p.accountId,p.model,p.effort,p.role,account.mode==='synthetic'||await this.personal(c)]);
    });
  }
  async observeQuota(principal: string, accountId: string, raw: z.input<typeof QuotaInput>) {
    const q = QuotaInput.parse(raw);
    await this.tx(async c => {
      if (!(await c.query('SELECT 1 FROM ac_accounts WHERE id=$1 AND owner_id=$2 FOR UPDATE', [Id.parse(accountId), principal])).rowCount)
        throw new Refusal('ACCOUNT_FORBIDDEN', 403);
      // No process is made eligible merely because an observation expired.
      await c.query(`INSERT INTO ac_quota_observations VALUES($1,$2,$3,clock_timestamp(),clock_timestamp()+$4*interval '1 second')
        ON CONFLICT(account_id) DO UPDATE SET status=excluded.status,source=excluded.source,observed_at=excluded.observed_at,expires_at=excluded.expires_at`,
        [accountId, q.status, q.source, q.ttlSeconds]);
      // New account observations invalidate prior model evidence unless this capture also reports it.
      await c.query('UPDATE ac_model_quota_observations SET expires_at=greatest(observed_at+interval \'1 microsecond\',clock_timestamp()) WHERE account_id=$1',[accountId]);
    });
  }
  /** Exact model observation. This promotes the account to scoped mode permanently;
   * an account-only result cannot silently restore availability for other models. */
  async observeModelQuota(principal:string,accountId:string,model:string,raw:z.input<typeof QuotaInput>){
    const q=QuotaInput.parse(raw);z.string().min(1).max(100).parse(model);
    await this.tx(async c=>{
      const account=(await c.query('SELECT id FROM ac_accounts WHERE id=$1 AND owner_id=$2 FOR UPDATE',[Id.parse(accountId),principal])).rowCount;
      if(!account)throw new Refusal('ACCOUNT_FORBIDDEN',403);
      await c.query("UPDATE ac_accounts SET quota_scope_mode='model' WHERE id=$1",[accountId]);
      await c.query(`INSERT INTO ac_model_quota_observations(account_id,model,status,source,observed_at,expires_at)
       VALUES($1,$2,$3,$4,clock_timestamp(),clock_timestamp()+$5*interval '1 second')
       ON CONFLICT(account_id,model) DO UPDATE SET status=excluded.status,source=excluded.source,observed_at=excluded.observed_at,expires_at=excluded.expires_at`,[accountId,model,q.status,q.source,q.ttlSeconds]);
    });
  }
  async publish(principal: string, projectId: string, expectedRevision: number, raw: CapacityPolicy) {
    const policy = CapacityPolicy.parse(raw);
    return this.tx(async c => {
      await this.owner(c, principal, projectId);
      await c.query('SELECT id FROM ac_projects WHERE id=$1 FOR UPDATE', [projectId]);
      const revision = Number((await c.query('SELECT COALESCE(max(revision),0) revision FROM ac_policy_revisions WHERE project_id=$1', [projectId])).rows[0].revision);
      if (revision !== expectedRevision) throw new Refusal('POLICY_CONFLICT');
      for (const [role, chain] of Object.entries(policy.roles)) if (chain) for (const id of [...chain.regular,...chain.emergency]) {
        const found = await c.query(`SELECT p.model,EXISTS(SELECT 1 FROM ac_model_catalog m JOIN ac_accounts a ON a.provider=m.provider WHERE a.id=p.account_id AND m.model=p.model AND (p.effort=ANY(m.efforts) OR (p.effort IN ('xhigh','max') AND 'high'=ANY(m.efforts))) AND p.role=ANY(m.roles)) catalog_valid FROM ac_profiles p JOIN ac_account_access x ON x.account_id=p.account_id
          WHERE p.id=$1 AND p.role=$2 AND x.project_id=$3`, [id,role,projectId]);
        if (!found.rowCount) throw new Refusal('POLICY_PROFILE_FORBIDDEN', 403);
        assertModelAllowed(found.rows[0].model);
        if(!found.rows[0].catalog_valid)throw new Refusal('MODEL_EFFORT_NOT_IN_CATALOG');
      }
      await c.query('INSERT INTO ac_policy_revisions(project_id,revision,digest,snapshot,published_by) VALUES($1,$2,$3,$4,$5)',
        [projectId,revision+1,digest(policy),policy,principal]);
      return revision+1;
    });
  }
  async assignPolicy(principal: string, contextId: string, revision: number) {
    await this.tx(async c => {
      const context = await this.ledger.authorize(c, principal, Id.parse(contextId));
      await this.owner(c, principal, context.project_id);
      const stored=(await c.query('SELECT snapshot FROM ac_policy_revisions WHERE project_id=$1 AND revision=$2',[context.project_id,revision])).rows[0];
      if(!stored)throw new Refusal('POLICY_MISSING');
      const policy=CapacityPolicy.parse(stored.snapshot);
      for(const [role,chain] of Object.entries(policy.roles))if(chain)for(const id of [...chain.regular,...chain.emergency]){
        const profile=(await c.query(`SELECT p.model,EXISTS(SELECT 1 FROM ac_model_catalog m JOIN ac_accounts a ON a.provider=m.provider WHERE a.id=p.account_id AND m.model=p.model AND (p.effort=ANY(m.efforts) OR (p.effort IN ('xhigh','max') AND 'high'=ANY(m.efforts))) AND p.role=ANY(m.roles)) catalog_valid
         FROM ac_profiles p JOIN ac_account_access x ON x.account_id=p.account_id WHERE p.id=$1 AND p.role=$2 AND x.project_id=$3`,[id,role,context.project_id])).rows[0];
        if(!profile)throw new Refusal('POLICY_PROFILE_FORBIDDEN',403);
        assertModelAllowed(profile.model);if(!profile.catalog_valid)throw new Refusal('MODEL_EFFORT_NOT_IN_CATALOG');
      }
      await c.query('UPDATE ac_contexts SET capacity_policy_revision=$2 WHERE id=$1', [contextId,revision]);
      await c.query("INSERT INTO ac_audit(context_id,kind,detail) VALUES($1,'capacity.policy.assigned',$2)", [contextId,{revision}]);
    });
  }
  /** Read-only chain lookup. Missing ids stay in order so the refusal can name them. */
  private async chainFacts(c: pg.PoolClient, ids: string[], projectId: string): Promise<LoadedProfile[]> {
    const found = await c.query<{profile_id:string;model:string;catalog_valid:boolean;mode:string;account_enabled:boolean;profile_enabled:boolean;eligibility:string;project_access:boolean;fresh_quota:string|null;account_id:string;max_concurrent:number;provider:string}>(
      `SELECT p.id profile_id,p.model,EXISTS(SELECT 1 FROM ac_model_catalog m WHERE m.provider=a.provider AND m.model=p.model AND (p.effort=ANY(m.efforts) OR (p.effort IN ('xhigh','max') AND 'high'=ANY(m.efforts))) AND p.role=ANY(m.roles)) catalog_valid,a.mode,a.enabled account_enabled,p.enabled profile_enabled,a.eligibility,
        EXISTS(SELECT 1 FROM ac_account_access x WHERE x.account_id=a.id AND x.project_id=$2) project_access,
        CASE WHEN a.exhausted_until>clock_timestamp() THEN 'exhausted' ELSE ac_profile_quota_status(a.id,p.model) END fresh_quota,
        a.id account_id,a.max_concurrent,a.provider
        FROM ac_profiles p JOIN ac_accounts a ON a.id=p.account_id
        LEFT JOIN ac_quota_observations q ON q.account_id=a.id WHERE p.id=ANY($1::uuid[])`, [ids, projectId]);
    const byId = new Map(found.rows.map(row => [row.profile_id, row]));
    return ids.map(profileId => {
      const row = byId.get(profileId);
      if (!row) return { profileId, profilePresent: false, projectAccess: false, mode: null, accountEnabled: false, profileEnabled: false, eligibility: null, freshQuotaStatus: null, accountId: null, maxConcurrent: null, provider: null, model: null };
      return { profileId, profilePresent: true, projectAccess: row.project_access, mode: row.mode, accountEnabled: row.account_enabled, profileEnabled: row.profile_enabled, modelDisabled:modelDisabledByPolicy(row.model), catalogValid:row.catalog_valid, eligibility: row.eligibility, freshQuotaStatus: row.fresh_quota, accountId: row.account_id, maxConcurrent: row.max_concurrent, provider: row.provider, model: row.model };
    });
  }
  async reserve(principal: string, raw: z.input<typeof GrantRequest>, authority: Authority): Promise<Grant> {
    return (await this.reserveModelGrant(principal, raw, authority, false)).grant;
  }
  /** Reserves a model grant and reads seat provider/model inside the same transaction to eliminate post-reserve lookup windows. */
  async reserveWithSeat(principal: string, raw: z.input<typeof GrantRequest>, authority: Authority): Promise<ReservedSeatGrant> {
    return this.reserveModelGrant(principal, raw, authority, true);
  }
  private async reserveModelGrant(principal: string, raw: z.input<typeof GrantRequest>, authority: Authority, requireSeatMetadata: boolean): Promise<ReservedSeatGrant> {
    const request = GrantRequest.parse(raw);
    const result = await this.tx<ReservedSeatGrant|{blockedCode:string}>(async c => {
      const context = await this.ledger.authorize(c, principal, request.contextId);
      if (request.contextId !== authority.contextId) throw new Refusal('AUTHORITY_SCOPE_MISMATCH',403);
      await this.ledger.fence(c, authority);
      await this.ledger.assertIntentActive(c,request.contextId,request.intentId);
      // One lock coordinates all accounts/contexts/processes; no local semaphore is an authority.
      const config = (await c.query('SELECT * FROM ac_capacity_config WHERE id=1 FOR UPDATE')).rows[0];
      if (!config) throw new Refusal('CAPACITY_NOT_CONFIGURED');
      const hash = digest(request);
      const old = (await c.query<Grant>('SELECT * FROM ac_capacity_grants WHERE attempt_id=$1', [request.attemptId])).rows[0];
      if (old) {
        if (old.resource_kind!=='model'||old.request_digest !== hash) throw new Refusal('ATTEMPT_PAYLOAD_CONFLICT');
        if (Number(old.manager_epoch)!==authority.epoch) throw new Refusal('GRANT_RECONCILIATION_REQUIRED');
        if(!(await c.query("SELECT 1 FROM ac_accounts WHERE id=$1 AND (mode='synthetic' OR ac_activation_personal())",[old.account_id])).rowCount)
          throw new Refusal('PROVIDER_RUNTIME_NOT_ACTIVATED');
        if (!requireSeatMetadata) return { grant: old, provider: '', model: '' };
        const seatRow = (await c.query<{provider:string;model:string}>(
          'SELECT a.provider, p.model FROM ac_profiles p JOIN ac_accounts a ON a.id=p.account_id WHERE p.id=$1 AND a.id=$2',
          [old.profile_id, old.account_id],
        )).rows[0];
        if (!seatRow?.provider || !seatRow.model || !old.account_id || !old.profile_id) throw new Refusal('GRANT_FORBIDDEN', 403);
        return { grant: old, provider: String(seatRow.provider), model: String(seatRow.model) };
      }
      if (!(await c.query('SELECT 1 FROM ac_intents WHERE id=$1 AND context_id=$2', [request.intentId,request.contextId])).rowCount)
        throw new Refusal('INTENT_SCOPE_MISMATCH',403);
      const stored = (await c.query('SELECT snapshot,digest FROM ac_policy_revisions WHERE project_id=$1 AND revision=$2', [context.project_id,context.capacity_policy_revision])).rows[0];
      if (!stored) throw new Refusal('CAPACITY_POLICY_REQUIRED');
      const policy = CapacityPolicy.parse(stored.snapshot);
      if (digest(stored.snapshot)!==stored.digest) throw new Refusal('POLICY_DIGEST_MISMATCH');
      const storedChain = policy.roles[request.role];
      if (!storedChain) throw new Refusal('ROLE_NOT_CONFIGURED');
      const chain = programmerChain(policy, request.role, storedChain, request.taskLevel);
      const priority=request.role==='manager'?100:evaluations.includes(request.role)?50:0;
      const wait=await c.query(`INSERT INTO ac_capacity_waits(attempt_id,context_id,intent_id,role,request_digest,manager_epoch,priority)
        VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(attempt_id) DO UPDATE SET manager_epoch=excluded.manager_epoch,polled_at=clock_timestamp()
        WHERE ac_capacity_waits.resource_kind='model' AND ac_capacity_waits.request_digest=excluded.request_digest RETURNING attempt_id`,
        [request.attemptId,request.contextId,request.intentId,request.role,hash,authority.epoch,priority]);
      if(!wait.rowCount)throw new Refusal('ATTEMPT_PAYLOAD_CONFLICT');
      const preferred = (await c.query('SELECT profile_id FROM ac_regular_selections WHERE context_id=$1 AND role=$2 AND policy_revision=$3',
        [request.contextId,request.role,context.capacity_policy_revision])).rows[0]?.profile_id;
      // Combo programmers are balanced across accounts below, so the sticky selection does not reorder them.
      const balanced = request.role === 'programmer' && Boolean(policy.programmerTiers) && !request.requiredProfileId && !request.preferredProfileId;
      const reviewRouted = request.role === 'reviewer' && Boolean(request.reviewRisk || request.avoidAuthorProvider || request.avoidAuthorAccount) && !request.examReviewer && !request.requiredProfileId && !request.preferredProfileId;
      const regular = !balanced && !reviewRouted && preferred && chain.regular.includes(preferred) ? [preferred,...chain.regular.filter(p=>p!==preferred)] : chain.regular;
      const baseIds = [...regular,...chain.emergency];
      const priorityOrder = [
        ...(request.preferredProfileId ? [request.preferredProfileId] : []),
        ...(request.examReviewer?.preparedProfiles ?? []),
      ].filter((id, index, all) => baseIds.includes(id) && all.indexOf(id) === index);
      const prioritySet = new Set(priorityOrder);
      const ids = priorityOrder.length > 0
        ? [...priorityOrder, ...baseIds.filter(p => !prioritySet.has(p))]
        : baseIds;
      const loaded = await this.chainFacts(c, ids, context.project_id);
      // Saturation is a later gate. This path never writes quota and never leaves the chain.
      // Regular is walked first. A titular profile excluded as quota_exhausted (also exhausted_until)
      // or authentication_required yields, and the next eligible profile is reserved. That next
      // profile is the emergency reserve when every regular profile yielded. The plan is refused
      // only when the reserve is missing or itself ineligible — not because the titular is out.
      const personal=await this.personal(c);
      // A new attempt only: the replay above returns before this gate, so reconciliation never waits on disk.
      if(personal)await assertDiskSpaceForLaunch(this.ledger.launchVolumes??['/']);
      // Reviewer and judge may share the writer's provider and account: independence is a fresh session (assertFreshReviewLaunch).
      const teamOnly = new Set(policy.teamOnlyProfiles ?? []);
      // agy keeps conversations and user configuration in the account home, which its programmer can write: an evaluator never
      // runs on a Gemini account that held a Gemini programmer grant in the same intent tree (the request's intent, its parent
      // and the parent's other children). A hard filter, not a preference.
      const geminiWriters = ['reviewer','qa','judge'].includes(request.role) ? new Set((await c.query<{account_id:string}>(
        `WITH r AS (SELECT coalesce(parent_intent_id,id) root FROM ac_intents WHERE id=$1 AND context_id=$2),
          tree AS (SELECT i.id FROM ac_intents i,r WHERE i.context_id=$2 AND (i.id=r.root OR i.parent_intent_id=r.root))
         SELECT DISTINCT g.account_id FROM ac_capacity_grants g JOIN ac_accounts a ON a.id=g.account_id
         WHERE g.context_id=$2 AND g.intent_id IN (SELECT id FROM tree) AND g.role='programmer' AND a.provider='gemini'`,
        [request.intentId,request.contextId])).rows.map(row=>String(row.account_id))) : new Set<string>();
      const matchesRequest = (row: LoadedProfile) => !(request.provider&&row.provider!==request.provider)
        && !(row.provider==='gemini' && row.accountId!==null && geminiWriters.has(row.accountId))
        && (!teamOnly.has(row.profileId) || request.requiredProfileId === row.profileId)
        && (!request.requiredProfileId || request.requiredProfileId === row.profileId)
        && !request.avoidProfiles?.includes(row.profileId)
        && (!request.allowedAccounts || (row.accountId !== null && request.allowedAccounts.includes(row.accountId)));
      const usable = (row: LoadedProfile) => matchesRequest(row)
        && classifyProfileExclusion(row,{personal}) === null && row.accountId && row.maxConcurrent != null;
      const notAvoidedAccount = (row: LoadedProfile) => !request.avoidAccounts?.includes(row.accountId!);
      let choice: LoadedProfile | undefined;
      if (request.examReviewer) {
        const preparedSet = new Set(request.examReviewer.preparedProfiles);
        const examinerAccounts = request.examReviewer.avoidExaminerAccounts;
        const notExaminerAccount = (row: LoadedProfile) => !examinerAccounts?.includes(row.accountId!);
        const eligible = loaded.filter(usable);
        const pick = (candidates: LoadedProfile[]) =>
          candidates.find(row => notAvoidedAccount(row) && preparedSet.has(row.profileId) && notExaminerAccount(row))
          ?? candidates.find(row => notAvoidedAccount(row) && preparedSet.has(row.profileId))
          ?? candidates.find(row => notAvoidedAccount(row) && notExaminerAccount(row))
          ?? candidates.find(notAvoidedAccount)
          ?? candidates.find(row => preparedSet.has(row.profileId) && notExaminerAccount(row))
          ?? candidates.find(row => preparedSet.has(row.profileId))
          ?? candidates.find(notExaminerAccount)
          ?? candidates[0];
        choice = pick(eligible);
        if (choice && notAvoidedAccount(choice) && request.avoidAccounts?.length) {
          // Under the config lock, only a full first choice can yield to an
          // eligible avoided account with room; all other waits keep that choice.
          const {rows} = await c.query<{account_id: string; occupied: string}>(
            `SELECT account_id, count(*) AS occupied FROM ac_capacity_grants
             WHERE state<>'released' AND account_id=ANY($1::uuid[]) GROUP BY account_id`,
            [eligible.map(row => row.accountId)],
          );
          const occupied = new Map(rows.map(row => [row.account_id, Number(row.occupied)]));
          if ((occupied.get(choice.accountId!) ?? 0) >= choice.maxConcurrent!) {
            choice = pick(eligible.filter(row => !notAvoidedAccount(row)
              && (occupied.get(row.accountId!) ?? 0) < row.maxConcurrent!)) ?? choice;
          }
        }
      } else {
        if (balanced) {
          // A combo's programmers are spread over the accounts. Among the usable titulars of the tier: an account with a free seat
          // (all roles) first; titulars on the big account (lastResort) only when no other has a seat; then the fewest running
          // programmers, the oldest last programmer grant (none first), and chain order. With no seat anywhere, the request waits
          // on the least-loaded account. The reserve chain is only reached when no titular is usable.
          const titulars = loaded.filter(row => chain.regular.includes(row.profileId) && usable(row) && notAvoidedAccount(row));
          if (titulars.length > 1) {
            // Bounded: running grants, and released ones of the last 7 days for the "last grant" order.
            const {rows} = await c.query<{account_id: string; active: string; programmers: string; last: Date | null}>(
              `SELECT account_id, count(*) FILTER (WHERE state<>'released') AS active,
               count(*) FILTER (WHERE state<>'released' AND role='programmer') AS programmers,
               max(created_at) FILTER (WHERE role='programmer') AS last FROM ac_capacity_grants
               WHERE account_id=ANY($1::uuid[]) AND (state<>'released' OR created_at>clock_timestamp()-interval '7 days') GROUP BY account_id`,
              [[...new Set(titulars.map(row => row.accountId))]]);
            const facts = new Map(rows.map(row => [row.account_id, {active: Number(row.active), programmers: Number(row.programmers), last: row.last ? row.last.getTime() : -Infinity}]));
            const fact = (row: LoadedProfile) => facts.get(row.accountId!) ?? {active: 0, programmers: 0, last: -Infinity};
            const lastResort = new Set(policy.programmerTiers?.lastResort ?? []);
            const seat = (row: LoadedProfile) => fact(row).active < row.maxConcurrent!;
            const rank = (row: LoadedProfile) => [seat(row) ? 0 : 1, lastResort.has(row.profileId) ? 1 : 0, fact(row).programmers,
              seat(row) ? fact(row).last : fact(row).active / Math.max(1, row.maxConcurrent!), titulars.indexOf(row)];
            const compare = (a: LoadedProfile, b: LoadedProfile) => { const x = rank(a), y = rank(b); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i]! - y[i]!; return 0; };
            choice = [...titulars].sort(compare)[0];
          } else choice = titulars[0];
        }
        if (reviewRouted) {
          const eligible = loaded.filter(usable);
          const isOpus = (row: LoadedProfile) => /\bopus\b/i.test(row.model ?? '');
          const nonGemini = (row: LoadedProfile) => row.provider !== 'gemini';
          const otherFamily = (row: LoadedProfile) => !request.avoidAuthorProvider || row.provider !== request.avoidAuthorProvider;
          const otherAccount = (row: LoadedProfile) => !request.avoidAuthorAccount || row.accountId !== request.avoidAuthorAccount;
          const inRegular = (row: LoadedProfile) => chain.regular.includes(row.profileId);
          const pickCommon = (pool: LoadedProfile[]) =>
            pool.find(row => !isOpus(row) && nonGemini(row) && otherFamily(row) && otherAccount(row))
            ?? pool.find(row => !isOpus(row) && nonGemini(row) && otherAccount(row))
            ?? pool.find(row => !isOpus(row) && nonGemini(row))
            ?? pool.find(row => !isOpus(row) && otherFamily(row) && otherAccount(row))
            ?? pool.find(row => !isOpus(row) && otherAccount(row))
            ?? pool.find(row => !isOpus(row))
            ?? pool.find(row => otherFamily(row) && otherAccount(row))
            ?? pool.find(otherAccount)
            ?? pool[0];
          const pickHigh = (pool: LoadedProfile[]) =>
            pool.find(row => inRegular(row) && otherFamily(row) && otherAccount(row))
            ?? pool.find(row => inRegular(row) && otherAccount(row))
            ?? pool.find(inRegular)
            ?? pool.find(row => isOpus(row) && otherAccount(row))
            ?? pool.find(isOpus)
            ?? pool.find(row => otherFamily(row) && otherAccount(row))
            ?? pool.find(otherAccount)
            ?? pool[0];
          const preferredPool = eligible.filter(notAvoidedAccount);
          const pick = request.reviewRisk === 'common' ? pickCommon : pickHigh;
          choice = pick(preferredPool) ?? pick(eligible);
        }
        choice ??=
          loaded.find(row => usable(row) && notAvoidedAccount(row))
          ?? loaded.find(usable);
      }
      if (!choice?.accountId || choice.maxConcurrent == null) {
        const exclusions = orderedProfileExclusions(loaded,{personal});
        const hasLimitedRuntimeSeat = request.allowedAccounts && loaded.some(row => {
          if (!matchesRequest(row)) return false;
          const reason = classifyProfileExclusion(row,{personal});
          return reason === 'quota_exhausted' || reason === 'quota_rate_limited';
        });
        await c.query("UPDATE ac_capacity_waits SET desired_profile=NULL,reason='NO_ELIGIBLE_CAPACITY',exclusions=$2::jsonb WHERE attempt_id=$1",[request.attemptId, JSON.stringify(exclusions)]);
        return {blockedCode: hasLimitedRuntimeSeat ? 'PROVIDER_USAGE_LIMIT' : 'NO_ELIGIBLE_CAPACITY'};
      }
      const selected = { id: choice.profileId, account_id: choice.accountId, max_concurrent: choice.maxConcurrent };
      await c.query('UPDATE ac_capacity_waits SET desired_profile=$2,exclusions=NULL WHERE attempt_id=$1',[request.attemptId,selected.id]);
      const isEvaluation = evaluations.includes(request.role);
      const group = isEvaluation ? evaluations : request.role==='programmer' ? ['programmer'] : ['manager'];
      const counts = (await c.query(`SELECT
        count(*) FILTER(WHERE account_id=$1) account,
        count(*) FILTER(WHERE account_id=$1 AND role=ANY($3::text[])) account_role,
        count(*) FILTER(WHERE context_id=$2 AND role=ANY($3::text[])) context,
        count(*) FILTER(WHERE role=ANY($3::text[])) global
        FROM ac_capacity_grants WHERE state<>'released'`, [selected.account_id,request.contextId,group])).rows[0];
      const localLimit = isEvaluation ? policy.maxEvaluatorsPerContext : request.role==='programmer' ? policy.maxProgrammersPerContext : 1;
      const globalLimit = isEvaluation ? config.evaluation_limit : request.role==='programmer' ? config.programming_limit : Infinity;
      let originalLimit=Infinity;
      if(config.original_account_id===selected.account_id&&(request.role==='programmer'||isEvaluation)){
        const other=(await c.query(`SELECT 1 FROM ac_contexts x JOIN ac_managers m ON m.context_id=x.id
          JOIN ac_policy_revisions r ON r.project_id=x.project_id AND r.revision=x.capacity_policy_revision
          CROSS JOIN LATERAL jsonb_each(r.snapshot->'roles') chain
          CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(chain.value->'regular','[]'::jsonb)||COALESCE(chain.value->'emergency','[]'::jsonb)) member
          JOIN ac_profiles p ON p.id=member.value::uuid JOIN ac_accounts a ON a.id=p.account_id
          JOIN ac_account_access access ON access.account_id=a.id AND access.project_id=x.project_id
          JOIN ac_quota_observations q ON q.account_id=a.id
          WHERE NOT x.paused AND m.lease_until>clock_timestamp() AND a.id<>$1 AND a.enabled AND p.enabled AND (a.mode='synthetic' OR ac_activation_personal())
          AND (a.exhausted_until IS NULL OR a.exhausted_until<=clock_timestamp())
          AND (($2='programmer' AND p.role='programmer') OR ($2<>'programmer' AND p.role IN ('reviewer','qa','specialist','judge')))
          AND a.eligibility='documented_supported'
          AND ac_profile_quota_status(a.id,p.model)='available' LIMIT 1`,[selected.account_id,request.role])).rowCount;
        if(other&&request.role==='programmer'){
          await c.query("UPDATE ac_capacity_waits SET desired_profile=NULL,reason='ORIGINAL_RESERVE_NOT_NEEDED' WHERE attempt_id=$1",[request.attemptId]);
          return {blockedCode:'ORIGINAL_RESERVE_NOT_NEEDED'};
        }
        if(!other)originalLimit=isEvaluation?config.original_evaluation_limit:config.original_programming_limit;
      }
      if (Number(counts.account)>=selected.max_concurrent || Number(counts.context)>=localLimit || Number(counts.global)>=globalLimit || Number(counts.account_role)>=originalLimit)
        {await c.query("UPDATE ac_capacity_waits SET reason='CAPACITY_BUSY' WHERE attempt_id=$1",[request.attemptId]);return {blockedCode:'CAPACITY_BUSY'};}
      const first=(await c.query(`SELECT w.attempt_id FROM ac_capacity_waits w JOIN ac_profiles p ON p.id=w.desired_profile
        JOIN ac_accounts a ON a.id=p.account_id
        JOIN ac_quota_observations q ON q.account_id=a.id
        JOIN ac_contexts x ON x.id=w.context_id JOIN ac_managers m ON m.context_id=x.id
        JOIN ac_intents i ON i.id=w.intent_id
        JOIN ac_policy_revisions r ON r.project_id=x.project_id AND r.revision=x.capacity_policy_revision
        CROSS JOIN LATERAL (SELECT EXISTS(SELECT 1 FROM ac_contexts ox JOIN ac_managers om ON om.context_id=ox.id
          JOIN ac_policy_revisions opr ON opr.project_id=ox.project_id AND opr.revision=ox.capacity_policy_revision
          CROSS JOIN LATERAL jsonb_each(opr.snapshot->'roles') chain
          CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(chain.value->'regular','[]'::jsonb)||COALESCE(chain.value->'emergency','[]'::jsonb)) member
          JOIN ac_profiles op ON op.id=member.value::uuid JOIN ac_accounts oa ON oa.id=op.account_id
          JOIN ac_account_access access ON access.account_id=oa.id AND access.project_id=ox.project_id
          JOIN ac_quota_observations oq ON oq.account_id=oa.id
          WHERE NOT ox.paused AND om.lease_until>clock_timestamp() AND oa.id<>a.id AND oa.enabled AND op.enabled AND (oa.mode='synthetic' OR ac_activation_personal())
          AND (oa.exhausted_until IS NULL OR oa.exhausted_until<=clock_timestamp())
          AND ((w.role='programmer' AND op.role='programmer') OR (w.role<>'programmer' AND op.role IN ('reviewer','qa','specialist','judge')))
          AND oa.eligibility='documented_supported' AND ac_profile_quota_status(oa.id,op.model)='available') AS available) alternative
        WHERE w.resource_kind='model'  AND w.polled_at>clock_timestamp()-${WAIT_ABANDONED} AND p.account_id=$1 AND p.enabled AND a.enabled AND (a.mode='synthetic' OR ac_activation_personal())
        AND (a.exhausted_until IS NULL OR a.exhausted_until<=clock_timestamp())
        AND a.eligibility='documented_supported' AND ac_profile_quota_status(a.id,p.model)='available'
        AND EXISTS(SELECT 1 FROM ac_account_access access WHERE access.account_id=a.id AND access.project_id=x.project_id)
        AND i.state NOT IN ('done','review','failed','canceled','cancelled') AND NOT x.paused AND NOT x.archived
        AND (i.parent_intent_id IS NULL OR NOT EXISTS(SELECT 1 FROM ac_intents pi WHERE pi.id=i.parent_intent_id AND pi.state IN ('done','review','failed','canceled','cancelled')))
        AND NOT EXISTS(SELECT 1 FROM ac_plan_cancellations k WHERE k.intent_id IN (i.id,i.parent_intent_id))
        AND ((COALESCE(r.snapshot->'roles'->w.role->'regular','[]'::jsonb)||COALESCE(r.snapshot->'roles'->w.role->'emergency','[]'::jsonb)) ? p.id::text) AND m.epoch=w.manager_epoch AND m.lease_until>clock_timestamp()
        AND (SELECT count(*) FROM ac_capacity_grants g WHERE g.state<>'released' AND g.context_id=w.context_id
          AND ((w.role='programmer' AND g.role='programmer') OR (w.role='manager' AND g.role='manager')
            OR (w.role IN ('reviewer','qa','specialist','judge') AND g.role IN ('reviewer','qa','specialist','judge'))))
          < CASE WHEN w.role='programmer' THEN (r.snapshot->>'maxProgrammersPerContext')::integer
            WHEN w.role='manager' THEN 1 ELSE (r.snapshot->>'maxEvaluatorsPerContext')::integer END
        AND (w.role='manager' OR (SELECT count(*) FROM ac_capacity_grants g WHERE g.state<>'released'
          AND ((w.role='programmer' AND g.role='programmer') OR
            (w.role IN ('reviewer','qa','specialist','judge') AND g.role IN ('reviewer','qa','specialist','judge'))))
          < CASE WHEN w.role='programmer' THEN $2::integer ELSE $3::integer END)
        AND (a.id IS DISTINCT FROM $4::uuid OR w.role='manager' OR
          (alternative.available AND w.role<>'programmer') OR (NOT alternative.available AND
            (SELECT count(*) FROM ac_capacity_grants g WHERE g.state<>'released' AND g.account_id=a.id AND
              ((w.role='programmer' AND g.role='programmer') OR (w.role<>'programmer' AND g.role IN ('reviewer','qa','specialist','judge'))))
              < CASE WHEN w.role='programmer' THEN $5::integer ELSE $6::integer END))
        ORDER BY (w.created_at <= clock_timestamp()-interval '5 minutes') DESC,
          CASE WHEN w.created_at > clock_timestamp()-interval '5 minutes' THEN w.priority ELSE 0 END DESC,w.sequence LIMIT 1`,[selected.account_id,config.programming_limit,config.evaluation_limit,config.original_account_id,config.original_programming_limit,config.original_evaluation_limit])).rows[0];
      if(first?.attempt_id!==request.attemptId){await c.query("UPDATE ac_capacity_waits SET reason='CAPACITY_QUEUED' WHERE attempt_id=$1",[request.attemptId]);return {blockedCode:'CAPACITY_QUEUED'};}
      const emergency = chain.emergency.includes(selected.id);
      const pos = ids.indexOf(selected.id);
      const skippedCandidates = orderedProfileExclusions(loaded.slice(0, pos), {personal});
      const selectionReason = !emergency && preferred === selected.id ? 'sticky' : pos === 0 ? 'first_eligible' : 'fallback';
      const selection: Record<string, unknown> = {
        accountId: selected.account_id, profileId: selected.id, policyRevision: context.capacity_policy_revision,
        configRevision: config.revision, chain: emergency ? 'emergency' : 'regular', position: pos + 1,
        reason: selectionReason, preferredProfileId: preferred ?? null,
      };
      if (request.designPurpose) selection.designPurpose = request.designPurpose;
      if (request.designEffort) selection.designEffort = request.designEffort;
      if (request.projectAllowedAccounts) selection.projectAllowedAccounts = request.projectAllowedAccounts;
      if (request.reviewRisk) selection.reviewRisk = request.reviewRisk;
      if (request.avoidAuthorProvider) selection.authorProvider = request.avoidAuthorProvider;
      if (request.avoidAuthorAccount) selection.authorAccountId = request.avoidAuthorAccount;
      if (skippedCandidates.length === pos) selection.skippedCandidates = skippedCandidates;
      const grant = (await c.query<Grant>(`INSERT INTO ac_capacity_grants
        (id,attempt_id,intent_id,context_id,manager_epoch,account_id,profile_id,role,project_id,policy_revision,config_revision,request_digest,emergency,state,selection)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'reserved',$14::jsonb) RETURNING *`,
        [randomUUID(),request.attemptId,request.intentId,request.contextId,authority.epoch,selected.account_id,selected.id,request.role,
          context.project_id,context.capacity_policy_revision,config.revision,hash,emergency,JSON.stringify(selection)])).rows[0];
      if (!emergency && !request.preferredProfileId && !request.requiredProfileId && !request.examReviewer && !request.avoidProfiles?.length && !request.reviewRisk && !request.avoidAuthorProvider && !request.avoidAuthorAccount) await c.query(`INSERT INTO ac_regular_selections VALUES($1,$2,$3,$4)
        ON CONFLICT(context_id,role) DO UPDATE SET profile_id=excluded.profile_id,policy_revision=excluded.policy_revision`,
        [request.contextId,request.role,selected.id,context.capacity_policy_revision]);
      await c.query("INSERT INTO ac_audit(context_id,kind,detail) VALUES($1,'capacity.reserved',$2)", [request.contextId,{grantId:grant.id,attemptId:request.attemptId,profileId:selected.id,emergency}]);
      await c.query('DELETE FROM ac_capacity_waits WHERE attempt_id=$1',[request.attemptId]);
      if (requireSeatMetadata && (!choice.provider || !choice.model || !grant.account_id || !grant.profile_id)) {
        throw new Refusal('GRANT_FORBIDDEN', 403);
      }
      return { grant, provider: choice.provider ?? '', model: choice.model ?? '' };
    });
    if('blockedCode' in result)throw new Refusal(result.blockedCode);
    return result;
  }
  /** Local deterministic composition shares programmer slots but has no model
   * account or quota. It can only bind the exact frozen managed unit. */
  async reserveLocalCompositor(principal:string,raw:z.input<typeof LocalCompositorGrantRequest>,authority:Authority):Promise<LocalCompositorGrant>{
    const request=LocalCompositorGrantRequest.parse(raw);
    const result=await this.tx<LocalCompositorGrant|{blockedCode:string}>(async c=>{
      const context=await this.ledger.authorize(c,principal,request.contextId);
      if(request.contextId!==authority.contextId)throw new Refusal('AUTHORITY_SCOPE_MISMATCH',403);
      await this.ledger.fence(c,authority);await this.ledger.assertIntentActive(c,request.contextId,request.intentId);
      const config=(await c.query('SELECT * FROM ac_capacity_config WHERE id=1 FOR UPDATE')).rows[0];
      if(!config)throw new Refusal('CAPACITY_NOT_CONFIGURED');
      const parent=(await c.query('SELECT parent_intent_id FROM ac_intents WHERE id=$1 AND context_id=$2',[request.intentId,request.contextId])).rows[0]?.parent_intent_id;
      if(!parent)throw new Refusal('LOCAL_COMPOSITOR_BINDING_INVALID');
      await c.query('SELECT id FROM ac_intents WHERE id=$1 FOR UPDATE',[parent]);
      await c.query('SELECT id FROM ac_intents WHERE id=$1 FOR UPDATE',[request.intentId]);
      const binding=(await c.query(`SELECT i.id,i.context_id,i.parent_intent_id,i.parent_unit_id,i.operation_id,i.run_id,i.principal_id,i.plan_revision,
        p.context_id parent_context,p.principal_id parent_principal,p.plan_revision parent_revision,o.state operation_state,o.manager_epoch operation_epoch,
        o.execution_attempt_id,e.recipe,e.recipe_digest
        FROM ac_intents i JOIN ac_intents p ON p.id=i.parent_intent_id JOIN ac_operations o ON o.intent_id=i.id
        JOIN ac_managed_executions e ON e.parent_intent_id=p.id AND e.context_id=i.context_id
        WHERE i.id=$1 AND i.context_id=$2 FOR UPDATE OF o`,[request.intentId,request.contextId])).rows[0];
      const recipe=ManagedRecipe.safeParse(binding?.recipe);
      if(!binding||!recipe.success||digest(recipe.data)!==binding.recipe_digest||recipe.data.parentIntentId!==binding.parent_intent_id||
        binding.parent_context!==request.contextId||binding.parent_principal!==binding.principal_id||binding.parent_revision!==binding.plan_revision||
        binding.execution_attempt_id!==request.attemptId)throw new Refusal('LOCAL_COMPOSITOR_BINDING_INVALID');
      const matches=recipe.data.units.filter(u=>u.id===binding.parent_unit_id);
      if(matches.length!==1||matches[0]!.kind!=='composition'||matches[0]!.intentId!==request.intentId||
        matches[0]!.operationId!==binding.operation_id||matches[0]!.runId!==binding.run_id||matches[0]!.attemptId!==request.attemptId)
        throw new Refusal('LOCAL_COMPOSITOR_BINDING_INVALID');
      await this.ledger.assertIntentActive(c,request.contextId,request.intentId);
      const hash=digest({resourceKind:'local_compositor',...request});
      const old=(await c.query<LocalCompositorGrant>('SELECT * FROM ac_capacity_grants WHERE attempt_id=$1',[request.attemptId])).rows[0];
      if(old){
        if(old.resource_kind!=='local_compositor'||old.request_digest!==hash||old.intent_id!==request.intentId||old.context_id!==request.contextId)
          throw new Refusal('ATTEMPT_PAYLOAD_CONFLICT');
        if(Number(old.manager_epoch)!==authority.epoch)throw new Refusal('GRANT_RECONCILIATION_REQUIRED');
        return old;
      }
      if(binding.operation_state!=='registered'||Number(binding.operation_epoch)!==authority.epoch)throw new Refusal('OPERATION_RECONCILIATION_REQUIRED');
      const stored=(await c.query('SELECT snapshot,digest FROM ac_policy_revisions WHERE project_id=$1 AND revision=$2',
        [context.project_id,context.capacity_policy_revision])).rows[0];
      if(!stored)throw new Refusal('CAPACITY_POLICY_REQUIRED');
      const policy=CapacityPolicy.parse(stored.snapshot);if(digest(stored.snapshot)!==stored.digest)throw new Refusal('POLICY_DIGEST_MISMATCH');
      const waiting=await c.query(`INSERT INTO ac_capacity_waits(attempt_id,context_id,intent_id,role,request_digest,manager_epoch,priority,resource_kind)
        VALUES($1,$2,$3,'programmer',$4,$5,0,'local_compositor') ON CONFLICT(attempt_id) DO UPDATE SET manager_epoch=excluded.manager_epoch,polled_at=clock_timestamp()
        WHERE ac_capacity_waits.resource_kind='local_compositor' AND ac_capacity_waits.request_digest=excluded.request_digest RETURNING attempt_id`,
        [request.attemptId,request.contextId,request.intentId,hash,authority.epoch]);
      if(!waiting.rowCount)throw new Refusal('ATTEMPT_PAYLOAD_CONFLICT');
      const counts=(await c.query(`SELECT count(*) FILTER(WHERE context_id=$1)::int context,count(*)::int global
        FROM ac_capacity_grants WHERE state<>'released' AND role='programmer'`,[request.contextId])).rows[0];
      if(counts.context>=policy.maxProgrammersPerContext||counts.global>=config.programming_limit){
        await c.query("UPDATE ac_capacity_waits SET reason='CAPACITY_BUSY' WHERE attempt_id=$1",[request.attemptId]);return {blockedCode:'CAPACITY_BUSY'};
      }
      const first=(await c.query(`SELECT w.attempt_id FROM ac_capacity_waits w JOIN ac_contexts x ON x.id=w.context_id
        JOIN ac_managers m ON m.context_id=x.id JOIN ac_intents i ON i.id=w.intent_id
        JOIN ac_operations o ON o.id=i.operation_id AND o.intent_id=i.id AND o.execution_attempt_id=w.attempt_id
        JOIN ac_policy_revisions r ON r.project_id=x.project_id AND r.revision=x.capacity_policy_revision
        WHERE w.resource_kind='local_compositor' AND w.polled_at>clock_timestamp()-${WAIT_ABANDONED} AND w.role='programmer' AND NOT x.paused AND NOT x.archived
        AND i.context_id=w.context_id AND o.state='registered' AND o.manager_epoch=m.epoch
        AND i.state NOT IN ('done','review','failed','canceled','cancelled') AND m.epoch=w.manager_epoch AND m.lease_until>clock_timestamp()
        AND (i.parent_intent_id IS NULL OR NOT EXISTS(SELECT 1 FROM ac_intents pi WHERE pi.id=i.parent_intent_id AND pi.state IN ('done','review','failed','canceled','cancelled')))
        AND (SELECT count(*) FROM ac_capacity_grants g WHERE g.context_id=w.context_id AND g.role='programmer' AND g.state<>'released') <
          CASE WHEN r.snapshot->>'maxProgrammersPerContext' ~ '^(10|[1-9])$' THEN (r.snapshot->>'maxProgrammersPerContext')::int ELSE 0 END
        AND NOT EXISTS(SELECT 1 FROM ac_plan_cancellations k WHERE k.intent_id IN (i.id,i.parent_intent_id))
        ORDER BY (w.created_at <= clock_timestamp()-interval '5 minutes') DESC,
          CASE WHEN w.created_at > clock_timestamp()-interval '5 minutes' THEN w.priority ELSE 0 END DESC,w.sequence LIMIT 1`)).rows[0];
      if(first?.attempt_id!==request.attemptId){await c.query("UPDATE ac_capacity_waits SET reason='CAPACITY_QUEUED' WHERE attempt_id=$1",[request.attemptId]);return {blockedCode:'CAPACITY_QUEUED'};}
      const grant=(await c.query<LocalCompositorGrant>(`INSERT INTO ac_capacity_grants
        (id,attempt_id,intent_id,context_id,manager_epoch,account_id,profile_id,role,project_id,policy_revision,config_revision,request_digest,emergency,state,resource_kind)
        VALUES($1,$2,$3,$4,$5,NULL,NULL,'programmer',$6,$7,$8,$9,false,'reserved','local_compositor') RETURNING *`,
        [randomUUID(),request.attemptId,request.intentId,request.contextId,authority.epoch,context.project_id,context.capacity_policy_revision,config.revision,hash])).rows[0]!;
      await c.query("INSERT INTO ac_audit(context_id,kind,detail) VALUES($1,'capacity.local_compositor_reserved',$2)",
        [request.contextId,{grantId:grant.id,attemptId:request.attemptId}]);
      await c.query('DELETE FROM ac_capacity_waits WHERE attempt_id=$1',[request.attemptId]);return grant;
    });
    if('blockedCode' in result)throw new Refusal(result.blockedCode);return result;
  }
  async cancelWait(principal:string,attemptId:string,authority:Authority){
    await this.tx(async c=>{await this.ledger.authorize(c,principal,authority.contextId);await this.ledger.fence(c,authority,true);
      await c.query('DELETE FROM ac_capacity_waits WHERE attempt_id=$1 AND context_id=$2',[Id.parse(attemptId),authority.contextId]);});
  }
  async transition(principal: string, grantId: string, authority: Authority, next: 'running'|'uncertain'|'released', receipt?: { processId: string; state: 'exited'|'not_started' }) {
    const parsedReceipt = receipt === undefined ? undefined : z.object({ processId: z.string().min(1).max(200), state: z.enum(['exited','not_started']) }).strict().parse(receipt);
    await this.tx(async c => {
      await this.ledger.authorize(c, principal, authority.contextId);
      await this.ledger.fence(c, authority, true);
      await c.query('SELECT id FROM ac_capacity_config WHERE id=1 FOR UPDATE');
      const grant = (await c.query('SELECT * FROM ac_capacity_grants WHERE id=$1 AND context_id=$2 FOR UPDATE', [Id.parse(grantId),authority.contextId])).rows[0];
      if (!grant) throw new Refusal('GRANT_FORBIDDEN',403);
      if (Number(grant.manager_epoch)!==authority.epoch) throw new Refusal('GRANT_RECONCILIATION_REQUIRED');
      await this.transitionLockedGrant(c,grant,next,parsedReceipt);
    });
  }

  private async transitionLockedGrant(c: pg.PoolClient, grant: {id:string;state:string},
    next: 'running'|'uncertain'|'released', receipt?: Record<string,unknown>) {
    if (grant.state==='released') { if (next==='released') return; throw new Refusal('GRANT_ALREADY_RELEASED'); }
    if (next==='running' && grant.state!=='reserved') throw new Refusal('INVALID_GRANT_TRANSITION');
    if (next==='released' && !receipt) throw new Refusal('PHYSICAL_RECEIPT_REQUIRED');
    if (next==='released' && receipt?.state==='not_started' && grant.state!=='reserved') throw new Refusal('PROCESS_MUST_EXIT');
    await c.query('UPDATE ac_capacity_grants SET state=$2,physical_receipt=$3 WHERE id=$1', [grant.id,next,receipt??null]);
  }

  /** The native exam recovery owns the context and grant locks and has proved physical absence.
   * Keep the grant's original epoch and any immutable receipt from an earlier release. */
  async releaseOrphanedNativeExamTx(c: pg.PoolClient, grant: {id:string;state:string}, physical: Record<string,unknown>) {
    await this.transitionLockedGrant(c,grant,'released',physical);
  }
}
