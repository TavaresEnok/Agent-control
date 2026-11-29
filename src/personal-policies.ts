import type {Ledger} from './ledger.ts';
import {Capacity} from './capacity.ts';
import {Refusal} from './contracts.ts';
import {QualityPolicies, QualityPolicy} from './quality-policy.ts';
import {Templates} from './templates.ts';
import {nativeReviewVerifierDigest} from './native-review-contract.ts';
import {applyPersonalCombo,assertPersonalComboAccounts,builtinCombos,type ComboSlot} from './personal-combos.ts';
import {containFailure} from './failure-log.ts';
import {ComboAccountRefusal,type AccountRoleName,type AccountSettings} from './account-roles.ts';

/** Gives the target project access to the accounts the owner already uses on the source project. */
export async function shareProjectAccounts(ledger:Ledger, owner:string, sourceProjectId:string, targetProjectId:string){
 if(sourceProjectId===targetProjectId)return;
 const accounts=(await ledger.pool.query('SELECT a.id FROM ac_accounts a JOIN ac_account_access x ON x.account_id=a.id WHERE x.project_id=$1 AND a.owner_id=$2 ORDER BY a.id',[sourceProjectId,owner])).rows;
 const capacity=new Capacity(ledger);
 for(const row of accounts)await capacity.shareAccount(owner,String(row.id),targetProjectId);
}

/** Combo a project is born on when it has no capacity revision and the installation has no `accountRoles`. */
export const PERSONAL_FIRST_COMBO='intermediário';
/** Combo a project is born on when installation.json maps every `@<role>` its non-optional titulars name, and those accounts are usable. */
export const PERSONAL_BALANCED_COMBO='equilibrado';
const balanced=builtinCombos.find(combo=>combo.name===PERSONAL_BALANCED_COMBO)!;
const titulars:ComboSlot[]=[balanced.roles.manager,balanced.roles.reviewer,...(balanced.roles.qa?[balanced.roles.qa]:[]),...balanced.roles.programmer.standard,
 ...(balanced.roles.programmer.basic??[]),...(balanced.roles.programmer.delicate??[])].filter(item=>!item.optional);
/** The `@<role>` names the built-in equilibrado needs mapped: those of its non-optional titulars (reserva, claude, codex). */
export const BALANCED_REQUIRED_ROLES=[...new Set(titulars.flatMap(item=>item.account?.startsWith('@')?[item.account.slice(1) as AccountRoleName]:[]))];
/** equilibrado when every alias it needs is mapped; intermediário otherwise. That the accounts are usable is checked by
 * choosePersonalFirstCombo against the ledger. */
export function personalFirstCombo(settings?:AccountSettings){
 return BALANCED_REQUIRED_ROLES.every(name=>settings?.accountRoles?.[name])?PERSONAL_BALANCED_COMBO:PERSONAL_FIRST_COMBO;
}
/** Refusals that mean "an account the first combo needs is not there, or is capped below it". */
export function missingAccountRefusal(error:unknown){
 return error instanceof Refusal&&(String(error.code).endsWith('_ACCOUNT_REQUIRED')||error.code==='COMBO_ACCOUNT_UNAVAILABLE'||error.code==='COMBO_ACCOUNT_ROLE_UNMAPPED'||error.code==='COMBO_ACCOUNT_CAP_EXCEEDED');
}
/** Why a project was born on intermediário although the installation maps accounts for equilibrado. */
export type FirstComboFallback={from:string;to:string;code:string;account?:string};
export type FirstComboChoice={combo:string;fallback?:FirstComboFallback};
/** Read-only. equilibrado when its aliases are mapped and its accounts usable on `projectId`; otherwise intermediário and why.
 * An installation that maps no account at all is not a fallback: intermediário is its normal first combo. */
export async function choosePersonalFirstCombo(db:Ledger['pool'],owner:string,projectId:string,dataDirectory:string,settings?:AccountSettings):Promise<FirstComboChoice>{
 if(personalFirstCombo(settings)!==PERSONAL_BALANCED_COMBO){
  const missing=BALANCED_REQUIRED_ROLES.find(name=>!settings?.accountRoles?.[name]);
  return Object.keys(settings?.accountRoles??{}).length&&missing
   ?{combo:PERSONAL_FIRST_COMBO,fallback:{from:PERSONAL_BALANCED_COMBO,to:PERSONAL_FIRST_COMBO,code:'COMBO_ACCOUNT_ROLE_UNMAPPED',account:'@'+missing}}
   :{combo:PERSONAL_FIRST_COMBO};
 }
 try{await assertPersonalComboAccounts(db,owner,projectId,PERSONAL_BALANCED_COMBO,dataDirectory,settings);return {combo:PERSONAL_BALANCED_COMBO};}
 catch(error){
  if(!missingAccountRefusal(error))throw error;
  const refusal=error as Refusal;
  return {combo:PERSONAL_FIRST_COMBO,fallback:{from:PERSONAL_BALANCED_COMBO,to:PERSONAL_FIRST_COMBO,code:String(refusal.code),...(refusal instanceof ComboAccountRefusal?{account:refusal.account}:{})}};
 }
}
/** One Portuguese line for the fallback, so it is never silent. */
export function describeFirstComboFallback(fallback:FirstComboFallback){
 return `Projeto novo no combo ${fallback.to}, não no ${fallback.from}: ${fallback.code}${fallback.account?` (${fallback.account})`:''}.`;
}

/**
 * Publishes the first capacity and quality revisions when the project has none.
 * A project with no capacity revision is born on personalFirstCombo: equilibrado when the installation maps its accounts,
 * otherwise intermediário (Claude only). A missing account leaves that revision unpublished. An existing revision is left alone.
 * Quality is still copied from the source project when that revision exists.
 */
export async function publishFirstPersonalPolicies(ledger:Ledger, owner:string, projectId:string, sourceProjectId:string, fallback?:{qaVerifierDigest?:string}, dataDirectory?:string, settings?:AccountSettings){
 const result:{combo?:string|null;fallback?:FirstComboFallback;missing?:string}={};
 if(!(await ledger.pool.query('SELECT 1 FROM ac_policy_revisions WHERE project_id=$1 LIMIT 1',[projectId])).rowCount&&dataDirectory){
  const choice=await choosePersonalFirstCombo(ledger.pool,owner,projectId,dataDirectory,settings);
  if(choice.fallback){result.fallback=choice.fallback;console.error(`PERSONAL_FIRST_COMBO_FALLBACK ${describeFirstComboFallback(choice.fallback)}`);}
  try{await applyPersonalCombo(ledger,owner,projectId,choice.combo,dataDirectory,settings);result.combo=choice.combo;}
  catch(error){
   if(!missingAccountRefusal(error))throw error;
   // The project is born without a capacity revision; the caller refuses (ACCOUNTS_REQUIRED) and the log says why.
   result.combo=null;result.missing=String((error as Refusal).code);
   console.error(`PERSONAL_FIRST_COMBO_UNPUBLISHED ${choice.combo} ${result.missing}`);
  }
 }
 if(!(await ledger.pool.query('SELECT 1 FROM ac_quality_policies WHERE project_id=$1 LIMIT 1',[projectId])).rowCount){
  const source=(await ledger.pool.query('SELECT snapshot FROM ac_quality_policies WHERE project_id=$1 ORDER BY revision DESC LIMIT 1',[sourceProjectId])).rows[0];
  const policies=new QualityPolicies(ledger);
  if(source)await policies.publish(owner,projectId,0,QualityPolicy.parse(source.snapshot));
  else if(fallback)await policies.publish(owner,projectId,0,{schemaVersion:1,requiredReviews:1,allowLowRiskQaWaiver:false,requireHumanIntegration:false,verifierDigest:nativeReviewVerifierDigest,...(fallback.qaVerifierDigest?{qaVerifierDigest:fallback.qaVerifierDigest}:{})});
 }
 return result;
}

/** Moves each live conversation template onto the project's latest quality revision.
 * One failed template does not block the others; it is logged and counted in the result. */
export async function refreshPersonalTemplates(ledger:Ledger, projectId:string):Promise<{refreshed:number;failed:number}>{
 const qualityNow=Number((await ledger.pool.query('SELECT max(revision) r FROM ac_quality_policies WHERE project_id=$1',[projectId])).rows[0].r);
 if(!qualityNow)return {refreshed:0,failed:0};
 const stale=(await ledger.pool.query(`SELECT t.context_id,t.revision,t.snapshot,t.published_by FROM ac_context_templates t JOIN ac_contexts x ON x.id=t.context_id
  WHERE x.project_id=$1 AND NOT x.archived AND t.revision=(SELECT max(revision) FROM ac_context_templates WHERE context_id=t.context_id) AND (t.snapshot->>'qualityRevision')::int<>$2`,[projectId,qualityNow])).rows;
 let refreshed=0,failed=0;
 for(const row of stale){
  const ok=await new Templates(ledger).publish(String(row.published_by),String(row.context_id),Number(row.revision),{...row.snapshot,qualityRevision:qualityNow}).then(()=>true,containFailure('PERSONAL_TEMPLATE_REFRESH_FAILED',false));
  if(ok)refreshed++;else failed++;
 }
 return {refreshed,failed};
}
