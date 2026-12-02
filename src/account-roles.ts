import {z} from 'zod';
import {Refusal} from './contracts.ts';
import type {Effort} from './effort.ts';

/** Gemini 4 Neon as `agy --model` names it (agy 1.5.19; the effort goes in `--effort`, so no `-high` suffix). The default Gemini model. */
export const GEMINI_MODEL='gemini-4-neon';
/** Gemini models the product runs, in order of preference: Neon, then Hydrogen (`gemini-4-hydrogen` in agy's model list), for an
 * account whose plan has no Neon (the Gemini Plus account). Each account's model comes from its `accountCaps` entry. */
export const GEMINI_MODELS=[GEMINI_MODEL,'gemini-4-hydrogen'] as const;
/** Names a combo slot may use as `@<name>`. Each installation maps them to one of its own accounts. `geminiplus` is a second
 * Gemini account (its cap names its model). */
export const ACCOUNT_ROLE_NAMES=['reserva','claude','codex','gemini','geminiplus'] as const;
export type AccountRoleName=typeof ACCOUNT_ROLE_NAMES[number];
const plain=(value:string)=>value.trim()===value&&!/[\x00-\x1f\x7f]/.test(value);
/** An account id or label (ac_accounts.label). */
export const AccountName=z.string().min(1).max(100).refine(value=>plain(value)&&!value.startsWith('@'),'ACCOUNT_NAME_INVALID');
/** What a combo slot or a cap key may name: an account id, a label, or `@<role>`. */
export const AccountRef=z.string().min(1).max(100).refine(value=>plain(value)&&(!value.startsWith('@')||(ACCOUNT_ROLE_NAMES as readonly string[]).includes(value.slice(1))),'ACCOUNT_REF_INVALID');
/** installation.json `accountRoles`: which account plays each role on this installation. */
export const AccountRoles=z.object(Object.fromEntries(ACCOUNT_ROLE_NAMES.map(name=>[name,AccountName.optional()])) as Record<AccountRoleName,z.ZodOptional<typeof AccountName>>).strict();
export type AccountRoles=z.infer<typeof AccountRoles>;
const CapEffort=z.enum(['low','medium','high']);
/** The most a combo may ask of one account: allowed models and the highest effort (low < medium < high). */
export const AccountCap=z.object({models:z.array(z.string().min(1).max(100)).min(1).max(20).optional(),maxEffort:CapEffort.optional()}).strict()
 .refine(cap=>cap.models!==undefined||cap.maxEffort!==undefined,'ACCOUNT_CAP_EMPTY');
export type AccountCap=z.infer<typeof AccountCap>;
/** installation.json `accountCaps`, keyed by account id, label or `@<role>`. */
export const AccountCaps=z.record(AccountRef,AccountCap).refine(caps=>Object.keys(caps).length<=16,'ACCOUNT_CAPS_TOO_MANY');
export type AccountCaps=z.infer<typeof AccountCaps>;
/** The installation settings that combos and exam teams read. All optional. */
export type AccountSettings={accountRoles?:AccountRoles;accountCaps?:AccountCaps;examTeam?:import('./exam-team.ts').ExamTeam;
 /** The installation's mode: Gemini runs only on the host, in simple isolation (installation.ts simpleIsolation). */
 activation?:string;isolation?:'simple'|'strict'};
/** False when the installation says it is not in simple isolation; unknown counts as simple (the supervisor still refuses). */
export function geminiHostRunsAllowed(settings:AccountSettings|undefined){
 return settings?.isolation!=='strict'&&(settings?.activation===undefined||settings.activation==='personal');
}

const EFFORT_RANK:Record<Effort,number>={low:0,medium:1,high:2,xhigh:3,max:4};

/** Refusal that names the account the owner has to fix. */
export class ComboAccountRefusal extends Refusal{
 constructor(code:string,readonly account:string,readonly detail?:string){super(code);}
}

/** The account a reference points at, after `@<role>` is looked up. Null when the alias has no mapping. */
export function resolveAccountAlias(ref:string,settings:AccountSettings|undefined):string|null{
 if(!ref.startsWith('@'))return ref;
 return settings?.accountRoles?.[ref.slice(1) as AccountRoleName]??null;
}

/** True when `model` at `effort` is within every cap key that names the account `{id,label}`. */
export function accountCapAllows(settings:AccountSettings|undefined,account:{id:string;label:string},model:string,effort:Effort){
 for(const [key,cap] of Object.entries(settings?.accountCaps??{})){
  const target=resolveAccountAlias(key,settings);
  if(target!==account.id&&target!==account.label)continue;
  if(cap.models&&!cap.models.includes(model))return false;
  if(cap.maxEffort&&EFFORT_RANK[effort]>EFFORT_RANK[cap.maxEffort])return false;
 }
 return true;
}

/** Refuses a model or effort above the cap of the account `{id,label}`. Every cap key that names this account applies. */
export function assertAccountCap(settings:AccountSettings|undefined,account:{id:string;label:string},model:string,effort:Effort){
 if(!accountCapAllows(settings,account,model,effort))throw new ComboAccountRefusal('COMBO_ACCOUNT_CAP_EXCEEDED',account.label,`${model} ${effort}`);
}

/** The Gemini model of the account `{id,label}`: the first of GEMINI_MODELS its caps allow at high (Neon when it has no cap). Null when none. */
export function geminiModelFor(settings:AccountSettings|undefined,account:{id:string;label:string}){
 return GEMINI_MODELS.find(model=>accountCapAllows(settings,account,model,'high'))??null;
}
