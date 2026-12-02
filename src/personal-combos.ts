import {randomUUID} from 'node:crypto';
import {chmod,lstat,mkdir,readFile,rename,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {z} from 'zod';
import {Capacity,CapacityPolicy,type Role} from './capacity.ts';
import {Id,Refusal} from './contracts.ts';
import {Effort} from './effort.ts';
import type {Ledger} from './ledger.ts';
import {examTeamSeats} from './exam-team.ts';
import {AccountRef,accountCapAllows,ComboAccountRefusal,GEMINI_MODEL,geminiHostRunsAllowed,resolveAccountAlias,type AccountRoles,type AccountSettings} from './account-roles.ts';

/** Gemini runs through the Antigravity CLI (`agy`) on the host (simple isolation); its entries resolve like any other provider's. */
const Provider=z.enum(['claude','grok','codex','gemini']);
export {GEMINI_MODEL} from './account-roles.ts';
const ComboReserve=z.object({provider:Provider,model:z.string().min(1).max(100),effort:Effort,account:AccountRef.optional()}).strict();
export type ComboReserve=z.infer<typeof ComboReserve>;
/** Files written before the reserve chain name one `reserve`; it becomes the only entry of `reserves`. */
function legacyReserve(value:unknown){
 if(!value||typeof value!=='object'||Array.isArray(value)||!Object.hasOwn(value,'reserve')||Object.hasOwn(value,'reserves'))return value;
 const {reserve,...rest}=value as Record<string,unknown>;
 return {...rest,reserves:reserve===undefined?[]:[reserve]};
}
/** `account` binds the slot to one account: its id, its label or `@<role>` from installation.json `accountRoles`. Absent means
 * the first usable account of the provider. `reserves` are tried in order after the titular. `optional` (programmers only)
 * skips the slot with a notice when its account is missing, instead of refusing the combo. */
export const ComboSlot=z.preprocess(legacyReserve,z.object({
 provider:Provider,model:z.string().min(1).max(100),effort:Effort,count:z.number().int().min(1).max(10).default(1),
 account:AccountRef.optional(),optional:z.boolean().optional(),reserves:z.array(ComboReserve).max(4).default([]),
}).strict());
export type ComboSlot=z.infer<typeof ComboSlot>;
const ProgrammerSlots=z.array(ComboSlot).min(1).max(4);
export const PersonalCombo=z.object({
 name:z.string().trim().min(1).max(80),
 roles:z.object({
  manager:ComboSlot,reviewer:ComboSlot,qa:ComboSlot.optional(),
  /** delicate: hard or delicate tasks and every task that writes front-end files (planning.ts frontEndPath). */
  programmer:z.object({standard:ProgrammerSlots,basic:z.array(ComboSlot).max(4).optional(),delicate:z.array(ComboSlot).max(4).optional()}).strict(),
 }).strict(),
}).strict();
export type PersonalCombo=z.infer<typeof PersonalCombo>;
const ComboFile=z.object({schemaVersion:z.literal(1),combos:z.array(PersonalCombo).max(40)}).strict();

type SlotOptions={account?:string;optional?:boolean};
const slot=(provider:ComboSlot['provider'],model:string,effort:ComboSlot['effort'],count=1,reserves:ComboReserve[]=[],options:SlotOptions={}):ComboSlot=>
 ({provider,model,effort,count,...(options.account?{account:options.account}:{}),...(options.optional?{optional:true}:{}),reserves});

const sonnet=(effort:ComboSlot['effort'],account?:string):ComboReserve=>({provider:'claude',model:'claude-sonnet-5-5',effort,...(account?{account}:{})});
const opus=(effort:ComboSlot['effort']):ComboReserve=>({provider:'claude',model:'claude-opus-5-5',effort});
const codex=(model:string):ComboReserve=>({provider:'codex',model,effort:'high'});
const gemini:ComboReserve={provider:'gemini',model:GEMINI_MODEL,effort:'high',account:'@gemini'};
/** Delicate tier of the Claude-only combos: Opus medium on the first Claude account whose cap allows it (the big account when
 * caps are set). Optional, so a cap that allows Opus nowhere skips it with a notice instead of refusing the combo. */
const delicateOpus=slot('claude','claude-opus-5-5','medium',1,[],{optional:true});
/** complexo, intermediário and economia are Claude only (AGENTS.md; Grok was retired): common work on Sonnet, grave work on Opus,
 * each reserve the other Claude model, never the slot itself. Their reviewer is Opus, a model other than the Sonnet programmers,
 * and always runs in a new session (assertFreshReviewLaunch); its Codex reserve is skipped without a logged-in Codex account.
 * equilibrado spreads the team over the installation's accounts (`accountRoles`): each role on its own account, then Gemini,
 * then the big account (@reserva) last. A Gemini entry is skipped while `@gemini` has no account. Counts are explicit so the JSON stays stable. */
export const builtinCombos:PersonalCombo[]=[
 {name:'complexo',roles:{
  manager:slot('claude','claude-opus-5-5','high',1,[sonnet('high')]),
  reviewer:slot('claude','claude-opus-5-5','high',1,[codex('gpt-6.1-sol')]),
  programmer:{
   standard:[slot('claude','claude-sonnet-5-5','high',3,[opus('medium')])],
   basic:[slot('claude','claude-sonnet-5-5','medium',1,[opus('medium')])],
   delicate:[delicateOpus],
  },
  qa:slot('claude','claude-sonnet-5-5','high',1,[opus('medium')]),
 }},
 {name:'intermediário',roles:{
  manager:slot('claude','claude-sonnet-5-5','high',1,[opus('medium')]),
  reviewer:slot('claude','claude-opus-5-5','high',1,[codex('gpt-6.1-sol')]),
  programmer:{standard:[slot('claude','claude-sonnet-5-5','medium',3,[opus('medium')])],delicate:[delicateOpus]},
  qa:slot('claude','claude-sonnet-5-5','medium',1,[opus('medium')]),
 }},
 {name:'economia',roles:{
  manager:slot('claude','claude-sonnet-5-5','medium',1,[opus('medium')]),
  reviewer:slot('claude','claude-opus-5-5','medium',1,[codex('gpt-6.1-terra')]),
  programmer:{standard:[slot('claude','claude-sonnet-5-5','medium',3,[opus('medium')])],delicate:[delicateOpus]},
 }},
 {name:'equilibrado',roles:{
  manager:slot('claude','claude-opus-5-5','medium',1,[],{account:'@reserva'}),
  reviewer:slot('claude','claude-opus-5-5','medium',1,[sonnet('high','@claude'),{provider:'codex',model:'gpt-6.2-sol',effort:'medium',account:'@codex'},gemini],{account:'@reserva'}),
  programmer:{
   standard:[
    slot('claude','claude-sonnet-5-5','high',1,[gemini,sonnet('medium','@reserva')],{account:'@claude'}),
    slot('codex','gpt-6.2-sol','medium',1,[gemini,sonnet('medium','@reserva')],{account:'@codex'}),
    slot('claude','claude-sonnet-5-5','medium',1,[sonnet('high','@claude')],{account:'@reserva'}),
    slot('gemini',GEMINI_MODEL,'high',1,[],{account:'@gemini',optional:true}),
   ],
   delicate:[slot('claude','claude-opus-5-5','medium',1,[],{account:'@reserva'})],
  },
  qa:slot('claude','claude-sonnet-5-5','high',1,[gemini,sonnet('medium','@reserva')],{account:'@claude'}),
 }},
].map(combo=>PersonalCombo.parse(combo));

const catalogRoles=['manager','programmer','reviewer','qa','specialist','judge'] as const;

function programmerSlots(combo:PersonalCombo){
 return [...combo.roles.programmer.standard,...(combo.roles.programmer.basic??[]),...(combo.roles.programmer.delicate??[])];
}
/** A combo needs a manager, a reviewer and one standard programmer that is not optional. Reserves are recommended, not required.
 * Only programmer slots may be optional: the other roles have a single worker. */
export function assertComboMinimum(combo:PersonalCombo){
 if(!combo.roles.programmer.standard.some(item=>!item.optional))throw new Refusal('COMBO_MINIMUM_REQUIRED');
 for(const item of [combo.roles.manager,combo.roles.reviewer,...(combo.roles.qa?[combo.roles.qa]:[])])if(item.optional)throw new Refusal('COMBO_SLOT_OPTIONAL_INVALID');
}
for(const combo of builtinCombos)assertComboMinimum(combo);

export function combosPath(dataDirectory:string){
 if(!dataDirectory||resolve(dataDirectory)!==dataDirectory)throw new Refusal('COMBOS_DIRECTORY_INVALID');
 return join(dataDirectory,'combos.json');
}

export async function readOwnerCombos(dataDirectory:string):Promise<PersonalCombo[]>{
 let text:string;
 try{text=await readFile(combosPath(dataDirectory),'utf8');}
 catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;}
 try{return ComboFile.parse(JSON.parse(text)).combos;}
 catch{throw new Refusal('COMBOS_FILE_INVALID');}
}

/** Inserts or replaces one owner combo. The file is mode 600. A custom name hides the built-in of the same name. */
export async function writeOwnerCombo(dataDirectory:string,raw:unknown){
 const combo=PersonalCombo.parse(raw);
 assertComboMinimum(combo);
 const current=await readOwnerCombos(dataDirectory);
 const index=current.findIndex(item=>item.name===combo.name);
 if(index>=0)current[index]=combo;else current.push(combo);
 if(current.length>40)throw new Refusal('COMBO_LIMIT');
 const path=combosPath(dataDirectory),temporary=path+'.tmp';
 await mkdir(dataDirectory,{recursive:true,mode:0o700});
 const body=JSON.stringify({schemaVersion:1,combos:current})+'\n';
 await writeFile(temporary,body,{mode:0o600});await chmod(temporary,0o600);await rename(temporary,path);await chmod(path,0o600);
 return combo;
}

export async function listPersonalCombos(dataDirectory:string){
 const custom=await readOwnerCombos(dataDirectory);
 const hidden=new Set(custom.map(combo=>combo.name));
 return {current:null as string|null,combos:[...custom,...builtinCombos.filter(combo=>!hidden.has(combo.name))]};
}

/** The combo as the panel's Equipe screen reads it today: no Gemini entries (its provider list has no Gemini yet) and the
 * first reserve also as `reserve`. Accounts, the full chain and the delicate tier stay in the object. A combo the screen
 * cannot show without Gemini (a Gemini manager, reviewer or QA, or only Gemini standard programmers) is null: the caller
 * leaves it out of the list and names it in `unsupported`, so the screen never fails to parse the list. */
export function panelComboView(combo:PersonalCombo){
 const view=(item:ComboSlot)=>{const reserves=item.reserves.filter(entry=>entry.provider!=='gemini');return {...item,reserves,...(reserves[0]?{reserve:reserves[0]}:{})};};
 const many=(items:ComboSlot[]|undefined)=>items?.filter(item=>item.provider!=='gemini').map(view);
 const single=[combo.roles.manager,combo.roles.reviewer,...(combo.roles.qa?[combo.roles.qa]:[])];
 const standard=many(combo.roles.programmer.standard)!;
 if(single.some(item=>item.provider==='gemini')||!standard.length)return null;
 return {...combo,roles:{manager:view(combo.roles.manager),reviewer:view(combo.roles.reviewer),...(combo.roles.qa?{qa:view(combo.roles.qa)}:{}),
  programmer:{standard,...(combo.roles.programmer.basic?{basic:many(combo.roles.programmer.basic)}:{}),
   ...(combo.roles.programmer.delicate?{delicate:many(combo.roles.programmer.delicate)}:{})}}};
}
/** The fields the panel's Equipe editor cannot edit yet: accounts, a reserve chain longer than one, optional slots, Gemini
 * entries and the delicate tier. Saving from that editor writes none of them. */
function panelOnlyFields(combo:PersonalCombo){
 const slots=[combo.roles.manager,combo.roles.reviewer,...(combo.roles.qa?[combo.roles.qa]:[]),...programmerSlots(combo)];
 const entries=slots.flatMap(item=>[item,...item.reserves]);
 return {account:entries.some(item=>item.account),chain:slots.some(item=>item.reserves.length>1),optional:slots.some(item=>item.optional),
  gemini:entries.some(item=>item.provider==='gemini'),delicate:Boolean(combo.roles.programmer.delicate?.length)};
}
/** Refuses a panel save that would replace (or hide, for a built-in) a combo of the same name and drop fields the panel cannot
 * edit. Those combos are edited in combos.json. */
export async function assertPanelComboSave(dataDirectory:string,incoming:PersonalCombo){
 const custom=await readOwnerCombos(dataDirectory);
 const existing=custom.find(item=>item.name===incoming.name)??builtinCombos.find(item=>item.name===incoming.name);
 if(!existing)return;
 const before=panelOnlyFields(existing),after=panelOnlyFields(incoming);
 if((Object.keys(before) as Array<keyof typeof before>).some(key=>before[key]&&!after[key]))throw new Refusal('COMBO_PANEL_EDIT_UNSUPPORTED',409);
}

/** Name stored on the project's assigned capacity policy. Null when no combo was applied. */
export async function projectComboName(db:{query:(text:string,values?:unknown[])=>Promise<{rows:Array<Record<string,unknown>>}>},projectId:string){
 const row=(await db.query(`SELECT r.snapshot->>'combo' AS combo FROM ac_contexts x JOIN ac_policy_revisions r ON r.project_id=x.project_id AND r.revision=x.capacity_policy_revision WHERE x.project_id=$1 AND NOT x.archived AND jsonb_typeof(r.snapshot->'combo')='string' ORDER BY x.id LIMIT 1`,[projectId])).rows[0];
 const name=row?.combo;
 return typeof name==='string'&&name.length>0?name:null;
}

/** Custom combos win on an exact name. Otherwise one case-insensitive match, custom first. */
export function findPersonalCombo(name:string,custom:readonly PersonalCombo[]):PersonalCombo{
 const wanted=name.trim();
 const exact=custom.find(combo=>combo.name===wanted)??builtinCombos.find(combo=>combo.name===wanted);
 if(exact)return exact;
 const fold=(value:string)=>value.toLocaleLowerCase('pt-BR');
 const folded=fold(wanted);
 const customHits=custom.filter(combo=>fold(combo.name)===folded);
 if(customHits.length>1)throw new Refusal('COMBO_NAME_AMBIGUOUS');
 if(customHits.length===1)return customHits[0]!;
 const builtinHits=builtinCombos.filter(combo=>fold(combo.name)===folded);
 if(builtinHits.length===1)return builtinHits[0]!;
 throw new Refusal('COMBO_NOT_FOUND',404);
}

type Tier='standard'|'basic'|'delicate';
type SlotUse={role:Role;tier?:Tier;slot:ComboSlot};
function slotsOf(combo:PersonalCombo):SlotUse[]{
 const uses:SlotUse[]=[{role:'manager',slot:combo.roles.manager},{role:'reviewer',slot:combo.roles.reviewer}];
 if(combo.roles.qa)uses.push({role:'qa',slot:combo.roles.qa});
 for(const slot of combo.roles.programmer.standard)uses.push({role:'programmer',tier:'standard',slot});
 for(const slot of combo.roles.programmer.basic??[])uses.push({role:'programmer',tier:'basic',slot});
 for(const slot of combo.roles.programmer.delicate??[])uses.push({role:'programmer',tier:'delicate',slot});
 return uses;
}

type SkipReason='unmapped'|'missing'|'disabled'|'login'|'provider'|'ambiguous'|'unsupported'|'cap'|'isolation';
export type AppliedCombo={
 name:string;revision:number;maxProgrammersPerContext:number;qaModel:boolean;
 manager:string[];reviewer:string[];programmerStandard:string[];programmerBasic:string[];qa:string[];
 programmerDelicate?:string[];
 /** Reserves left out: a provider whose accounts have no login (no account at all is skipped silently), a reserve above the
 * cap of every account it could use (`cap`), or an account-bound reserve whose account is missing, disabled, without login,
 * or named by an unmapped `@<role>`. */
 skippedReserves:Array<{role:Role;provider:string;account?:string;reason?:SkipReason}>;
 /** Optional programmer slots left out because their account is missing. */
 skippedSlots?:Array<{role:Role;provider:string;account?:string;reason:SkipReason}>;
 /** The installation mapping used for `@<role>`, so the summary can name the accounts. */
 accountRoles?:AccountRoles;
 combo:PersonalCombo;
};

const ROLE_TEXT:Partial<Record<Role,string>>={manager:'gerente',reviewer:'revisor',programmer:'programador',qa:'QA'};
const PROVIDER_TEXT:Record<string,string>={codex:'Codex',claude:'Claude',grok:'Grok',gemini:'Gemini'};
const REASON_TEXT:Record<SkipReason,string>={unmapped:'sem conta mapeada',missing:'sem conta',disabled:'conta desativada',login:'sem login',
 provider:'conta de outro provedor',ambiguous:'mais de uma conta com esse nome',unsupported:'provedor ainda sem suporte',
 cap:'acima do teto da conta',isolation:'só roda no isolamento simples'};
function accountText(account:string|undefined,roles:AccountRoles|undefined){
 if(!account)return '';
 if(!account.startsWith('@'))return ` · conta ${account}`;
 const mapped=resolveAccountAlias(account,{accountRoles:roles});
 return ` · conta ${account}${mapped?` (${mapped})`:' (sem conta mapeada)'}`;
}
function entryText(entry:{provider:string;model:string;effort:string;account?:string},roles?:AccountRoles){
 return `${entry.provider} · ${entry.model} · ${entry.effort}${accountText(entry.account,roles)}`;
}
/** One slot with its account and the whole reserve chain, in order. */
export function comboSlotText(item:ComboSlot,roles?:AccountRoles){
 const base=`${item.count} × ${entryText(item,roles)}${item.optional?' (opcional)':''}`;
 if(!item.reserves.length)return base;
 return `${base}; ${item.reserves.length===1?'reserva':'reservas'}: ${item.reserves.map(entry=>entryText(entry,roles)).join(' → ')}`;
}
/** The role lines shared by `describeAppliedCombo` and `personal:combo list`. */
export function comboRoleLines(combo:PersonalCombo,roles?:AccountRoles){
 const text=(item:ComboSlot)=>comboSlotText(item,roles);
 const lines=[
  `Gerente: ${text(combo.roles.manager)}`,
  `Revisor: ${text(combo.roles.reviewer)}`,
  `Programadores padrão: ${combo.roles.programmer.standard.map(text).join('; ')}`,
 ];
 if(combo.roles.programmer.basic?.length)lines.push(`Programadores básicos: ${combo.roles.programmer.basic.map(text).join('; ')}`);
 if(combo.roles.programmer.delicate?.length)lines.push(`Programadores delicados (difíceis e front-end): ${combo.roles.programmer.delicate.map(text).join('; ')}`);
 lines.push(combo.roles.qa?`QA: ${text(combo.roles.qa)}`:'QA: script automático do projeto (sem modelo)');
 return lines;
}
/** Portuguese summary shown after "use o combo". */
export function describeAppliedCombo(applied:AppliedCombo){
 const lines=[`Combo ${applied.name} em uso.`,...comboRoleLines(applied.combo,applied.accountRoles),`Programadores por contexto: ${applied.maxProgrammersPerContext}`];
 for(const item of applied.skippedReserves??[]){
  const who=`${PROVIDER_TEXT[item.provider]??item.provider}${item.account?`, ${item.account}`:''}`;
  lines.push(`Reserva do ${ROLE_TEXT[item.role]??item.role} (${who}) ${item.reason?REASON_TEXT[item.reason]:'sem login'}, pulada.`);
 }
 for(const item of applied.skippedSlots??[])
  lines.push(`Vaga opcional de ${ROLE_TEXT[item.role]??item.role} (${PROVIDER_TEXT[item.provider]??item.provider}${item.account?`, ${item.account}`:''}) ${REASON_TEXT[item.reason]}, pulada.`);
 return lines.join('\n');
}

const accountRequired=(provider:string)=>provider==='codex'?'CODEX_ACCOUNT_REQUIRED':provider==='claude'?'CLAUDE_ACCOUNT_REQUIRED':provider==='grok'?'GROK_ACCOUNT_REQUIRED':provider==='gemini'?'GEMINI_ACCOUNT_REQUIRED':'PROVIDER_ACCOUNT_REQUIRED';

/** A real Codex account is logged in only when `.codex/auth.json` is on its home. */
export async function requireCodexAuthFile(accountHome:string){
 let info;try{info=await lstat(join(accountHome,'.codex','auth.json'));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')throw new Refusal('CODEX_LOGIN_REQUIRED');throw error;}
 if(!info.isFile())throw new Refusal('CODEX_LOGIN_REQUIRED');
}

/** Profile ids named by a capacity snapshot, including emergency and programmer-tier reserves. */
export function snapshotProfileIds(snapshot:unknown):string[]{
 const parsed=CapacityPolicy.safeParse(snapshot);
 if(!parsed.success)return [];
 const ids:string[]=[];
 for(const chain of Object.values(parsed.data.roles))if(chain)ids.push(...chain.regular,...chain.emergency);
 const tiers=parsed.data.programmerTiers;
 if(tiers)ids.push(...tiers.standard,...tiers.basic,...(tiers.standardReserve??[]),...(tiers.basicReserve??[]),...(tiers.delicate??[]),...(tiers.delicateReserve??[]));
 return ids;
}

type Queryable={query:(text:string,values?:unknown[])=>Promise<{rows:Array<Record<string,unknown>>}>};
/** An enabled Codex account is usable when it is not a CLI subscription, or its home holds `.codex/auth.json`. */
async function codexLoggedIn(c:Queryable,row:Record<string,unknown>){
 if(String(row.mode??'')!=='subscription_cli')return true;
 const home=(await c.query('SELECT root_path FROM ac_account_homes WHERE account_id=$1',[String(row.id)])).rows[0];
 if(typeof home?.root_path!=='string')return false;
 try{await requireCodexAuthFile(join(home.root_path,String(row.id)));return true;}
 catch(error){if(error instanceof Refusal)return false;throw error;}
}

type Entry={provider:string;model:string;effort:Effort;account?:string};
type Target={accountId:string;label:string}|{skip:SkipReason;label?:string};
/**
 * Resolves the account of every titular and reserve. An entry without `account` uses the first enabled account per provider the
 * project can use; for Codex, the first one logged in, so a stale account left by an abandoned device login does not hide a good
 * one. Refuses when the provider of a titular has none, or no Codex account has its login. A reserve whose provider has no usable
 * account is left out and skipped, so a Claude-only project still applies the built-in combos (their reviewer reserve is Codex).
 * An entry with `account` uses exactly that account (id, label, or `@<role>` through `accountRoles`); a titular whose account is
 * unusable refuses with the account's name, an optional slot or a reserve is skipped and reported. Caps (`accountCaps`): an entry without `account` takes the first account of its
 * provider whose cap allows its model and effort; a titular above every cap refuses with COMBO_ACCOUNT_CAP_EXCEEDED, a reserve
 * or an optional slot above it is skipped (`cap`) and reported. Read-only.
 */
async function comboAccounts(c:Queryable,owner:string,projectId:string,uses:readonly SlotUse[],settings:AccountSettings|undefined){
 const accountRows=(await c.query(`SELECT a.id,a.provider,a.mode,a.label,a.enabled FROM ac_accounts a JOIN ac_account_access x ON x.account_id=a.id
  WHERE x.project_id=$1 AND a.owner_id=$2 ORDER BY a.id`,[projectId,owner])).rows;
 const enabledRows=accountRows.filter(row=>row.enabled===true);
 const labels=new Map(accountRows.map(row=>[String(row.id),String(row.label)]));
 const accounts=new Map<string,string>(),unlogged=new Set<string>();
 for(const row of enabledRows)if(!accounts.has(String(row.provider)))accounts.set(String(row.provider),String(row.id));
 const unbound=(entry:Entry)=>!entry.account;
 const titular=(provider:string)=>uses.some(use=>unbound(use.slot)&&!use.slot.optional&&use.slot.provider===provider);
 for(const provider of ['claude','grok','codex','gemini'] as const)if(titular(provider)&&!accounts.has(provider))throw new Refusal(accountRequired(provider));
 const loginCache=new Map<string,boolean>();
 const loggedIn=async(row:Record<string,unknown>)=>{const id=String(row.id);if(!loginCache.has(id))loginCache.set(id,await codexLoggedIn(c,row));return loginCache.get(id)!;};
 if(accounts.has('codex')&&uses.some(use=>(unbound(use.slot)&&use.slot.provider==='codex')||use.slot.reserves.some(entry=>unbound(entry)&&entry.provider==='codex'))){
  let chosen:string|undefined;
  for(const row of enabledRows)if(String(row.provider)==='codex'&&await loggedIn(row)){chosen=String(row.id);break;}
  if(chosen)accounts.set('codex',chosen);
  else if(titular('codex'))throw new Refusal('CODEX_LOGIN_REQUIRED');
  else{accounts.delete('codex');unlogged.add('codex');}
 }
 const resolveEntry=async(entry:Entry):Promise<Target>=>{
  // Gemini (agy) runs only as a host job in simple isolation: in strict mode its seats are skipped, never scheduled to fail.
  if(entry.provider==='gemini'&&!geminiHostRunsAllowed(settings))return {skip:'isolation'};
  const allows=(row:Record<string,unknown>)=>accountCapAllows(settings,{id:String(row.id),label:String(row.label)},entry.model,entry.effort);
  if(!entry.account){
   if(!accounts.has(entry.provider))return {skip:unlogged.has(entry.provider)?'login':'missing'};
   // The first enabled account of the provider (Codex: logged in) whose cap allows this model and effort.
   for(const row of enabledRows){
    if(String(row.provider)!==entry.provider||(entry.provider==='codex'&&!await loggedIn(row)))continue;
    if(allows(row))return {accountId:String(row.id),label:String(row.label)};
   }
   return {skip:'cap',label:labels.get(accounts.get(entry.provider)!)};
  }
  const name=resolveAccountAlias(entry.account,settings);
  if(name===null)return {skip:'unmapped'};
  const hits=accountRows.filter(row=>String(row.id)===name||String(row.label)===name);
  if(!hits.length)return {skip:'missing'};
  // An exact id wins. A label shared by several accounts names the enabled one, then the one of the entry's provider.
  let candidates=hits.filter(row=>String(row.id)===name);
  if(!candidates.length){
   const enabled=hits.filter(row=>row.enabled===true);
   if(!enabled.length)return {skip:'disabled'};
   const sameProvider=enabled.filter(row=>String(row.provider)===entry.provider);
   candidates=enabled.length>1&&sameProvider.length?sameProvider:enabled;
  }
  if(candidates.length>1)return {skip:'ambiguous'};
  const row=candidates[0]!;
  if(row.enabled!==true)return {skip:'disabled'};
  if(String(row.provider)!==entry.provider)return {skip:'provider'};
  if(entry.provider==='codex'&&!await loggedIn(row))return {skip:'login'};
  if(!allows(row))return {skip:'cap',label:String(row.label)};
  return {accountId:String(row.id),label:String(row.label)};
 };
 const plan:Array<{use:SlotUse;titular:Target;reserves:Array<{entry:ComboReserve;target:Target}>}>=[];
 for(const use of uses){
  const titularTarget=await resolveEntry(use.slot);
  if('skip' in titularTarget&&!use.slot.optional){
   if(titularTarget.skip==='cap')throw new ComboAccountRefusal('COMBO_ACCOUNT_CAP_EXCEEDED',titularTarget.label??use.slot.account??use.slot.provider,`${use.slot.model} ${use.slot.effort}`);
   if(titularTarget.skip==='unmapped')throw new ComboAccountRefusal('COMBO_ACCOUNT_ROLE_UNMAPPED',use.slot.account??use.slot.provider);
   throw new ComboAccountRefusal('COMBO_ACCOUNT_UNAVAILABLE',use.slot.account??use.slot.provider,titularTarget.skip);
  }
  const reserves=[];
  for(const entry of use.slot.reserves)reserves.push({entry,target:await resolveEntry(entry)});
  plan.push({use,titular:titularTarget,reserves});
 }
 return {plan,unlogged};
}

/** Read-only check that `name` could be applied with the accounts of `projectId`. Same refusals as applyPersonalCombo; writes nothing. */
export async function assertPersonalComboAccounts(db:Queryable,owner:string,projectId:string,name:string,dataDirectory:string,settings?:AccountSettings){
 Id.parse(projectId);
 const combo=findPersonalCombo(name,await readOwnerCombos(dataDirectory));
 assertComboMinimum(combo);
 await comboAccounts(db,owner,projectId,slotsOf(combo),settings);
}

/**
 * Publishes one capacity revision for the combo, or changes nothing.
 * Selection uses the profile ids in this project's chains. A profile row is disabled only when
 * no vigente policy of any project still names it: another project's latest revision, or the
 * revision assigned to one of its live contexts. Profiles are never deleted.
 * A combo without model QA keeps the enabled QA profiles so script QA can still reserve.
 * Each role's emergency chain is its slots' reserves in order. A reserve equal to an entry already in the same role and tier
 * (same account, model and effort) is left out: the chain already walks it.
 */
export async function applyPersonalCombo(ledger:Ledger,owner:string,projectId:string,name:string,dataDirectory:string,settings?:AccountSettings):Promise<AppliedCombo>{
 Id.parse(projectId);
 const combo=findPersonalCombo(name,await readOwnerCombos(dataDirectory));
 assertComboMinimum(combo);
 const uses=slotsOf(combo);
 if(programmerSlots(combo).reduce((sum,item)=>sum+item.count,0)>10)throw new Refusal('COMBO_TOO_MANY_PROGRAMMERS');
 return ledger.tx(async c=>{
  const capacity=new Capacity(ledger,c);
  await c.query('SELECT id FROM ac_projects WHERE id=$1 FOR UPDATE',[projectId]);
  const membership=await c.query("SELECT 1 FROM ac_memberships WHERE project_id=$1 AND principal_id=$2 AND role='owner'",[projectId,owner]);
  if(!membership.rowCount)throw new Refusal('PROJECT_OWNER_REQUIRED',403);
  const {plan,unlogged}=await comboAccounts(c,owner,projectId,uses,settings);
  const skippedReserves:AppliedCombo['skippedReserves']=[];
  const skippedSlots:NonNullable<AppliedCombo['skippedSlots']>=[];
  for(const item of plan){
   if('skip' in item.titular)skippedSlots.push({role:item.use.role,provider:item.use.slot.provider,...(item.use.slot.account?{account:item.use.slot.account}:{}),reason:item.titular.skip});
   for(const {entry,target} of item.reserves){
    if(!('skip' in target))continue;
    // Without `account`, only a provider whose accounts lack login, or are all capped below the entry, is reported;
    // a provider with no account is skipped silently.
    const report=entry.account?{role:item.use.role,provider:entry.provider,account:entry.account,reason:target.skip}
     :target.skip==='cap'?{role:item.use.role,provider:entry.provider,reason:target.skip}
     :unlogged.has(entry.provider)?{role:item.use.role,provider:entry.provider}:null;
    if(report&&!skippedReserves.some(seen=>seen.role===report.role&&seen.provider===report.provider&&seen.account===report.account))skippedReserves.push(report);
   }
  }
  const seenModels=new Set<string>();
  for(const item of plan)for(const [entry,target] of [[item.use.slot,item.titular] as const,...item.reserves.map(r=>[r.entry,r.target] as const)]){
   if('skip' in target)continue;
   const key=entry.provider+'\0'+entry.model;
   if(seenModels.has(key))continue;seenModels.add(key);
   const existing=await c.query('SELECT 1 FROM ac_model_catalog WHERE provider=$1 AND model=$2',[entry.provider,entry.model]);
   if(!existing.rowCount)await capacity.registerModel(owner,{provider:entry.provider,model:entry.model,efforts:['low','medium','high'],roles:[...catalogRoles],source:'personal://account-add'});
  }
  const used=new Set<string>();
  const take=async(role:Role,accountId:string,spec:{model:string;effort:Effort},count:number)=>{
   const rows=(await c.query(`SELECT id,enabled,revision FROM ac_profiles
    WHERE account_id=$1 AND model=$2 AND effort=$3 AND role=$4 AND NOT (id=ANY($5::uuid[]))
    ORDER BY enabled DESC,id`,[accountId,spec.model,spec.effort,role,[...used]])).rows;
   const ids:string[]=[];
   for(const row of rows){
    if(ids.length>=count)break;
    if(!row.enabled)await capacity.setEnabled(owner,projectId,'profile',{id:String(row.id),enabled:true,expectedRevision:Number(row.revision)});
    ids.push(String(row.id));used.add(String(row.id));
   }
   while(ids.length<count){
    const id=randomUUID();
    await capacity.addProfile(owner,projectId,{id,accountId,model:spec.model,effort:spec.effort,role});
    ids.push(id);used.add(id);
   }
   return ids;
  };
  // The big account (accountRoles.reserva): its programmer titulars are taken last (CapacityPolicy programmerTiers.lastResort).
  const reservaName=settings?.accountRoles?.reserva;
  const reservaIds=new Set(reservaName?(await c.query('SELECT id FROM ac_accounts WHERE id::text=$1 OR label=$1',[reservaName])).rows.map(row=>String(row.id)):[]);
  const lastResort:string[]=[];
  /** Titulars of one role and tier first, then their reserves in slot order, so a reserve equal to a titular is not added twice. */
  const group=async(role:Role,tier?:Tier)=>{
   const items=plan.filter(item=>item.use.role===role&&item.use.tier===tier);
   const regular:string[]=[],emergency:string[]=[],known=new Set<string>();
   for(const item of items){
    if('skip' in item.titular)continue;
    const ids=await take(role,item.titular.accountId,item.use.slot,item.use.slot.count);
    regular.push(...ids);
    if(role==='programmer'&&reservaIds.has(item.titular.accountId))lastResort.push(...ids);
    known.add(item.titular.accountId+'\0'+item.use.slot.model+'\0'+item.use.slot.effort);
   }
   for(const item of items)for(const {entry,target} of item.reserves){
    if('skip' in target)continue;
    const key=target.accountId+'\0'+entry.model+'\0'+entry.effort;
    if(known.has(key))continue;known.add(key);
    emergency.push(...await take(role,target.accountId,entry,1));
   }
   return {regular,emergency};
  };
  const manager=await group('manager');
  const reviewer=await group('reviewer');
  const standard=await group('programmer','standard');
  const basic=await group('programmer','basic');
  const delicate=await group('programmer','delicate');
  const previous=(await c.query('SELECT snapshot FROM ac_policy_revisions WHERE project_id=$1 ORDER BY revision DESC LIMIT 1',[projectId])).rows[0];
  const prev=previous?CapacityPolicy.parse(previous.snapshot):null;
  let qa:string[]=[];let qaReserve:string[]=[];
  if(combo.roles.qa){const taken=await group('qa');qa=taken.regular;qaReserve=taken.emergency;}
  else if(prev?.roles.qa){
   const still=(await c.query('SELECT id FROM ac_profiles WHERE id=ANY($1::uuid[]) AND enabled',[prev.roles.qa.regular])).rows.map(row=>String(row.id));
   const live=new Set(still);
   qa=prev.roles.qa.regular.filter(id=>live.has(id));
  }
  const keep=new Set([...used,...qa]);
  const held=new Set<string>();
  const live=(await c.query(`SELECT r.snapshot FROM ac_policy_revisions r JOIN (
    SELECT project_id,max(revision) AS revision FROM ac_policy_revisions WHERE project_id<>$1 GROUP BY project_id
    UNION
    SELECT project_id,capacity_policy_revision FROM ac_contexts
    WHERE project_id<>$1 AND NOT archived AND capacity_policy_revision IS NOT NULL
   ) live ON live.project_id=r.project_id AND live.revision=r.revision`,[projectId])).rows;
  for(const row of live)for(const id of snapshotProfileIds(row.snapshot))held.add(id);
  const sweep=['manager','reviewer','programmer',...(combo.roles.qa?['qa']:[])];
  const extras=(await c.query(`SELECT p.id,p.revision FROM ac_profiles p JOIN ac_account_access x ON x.account_id=p.account_id
   WHERE x.project_id=$1 AND p.enabled AND p.role=ANY($2::text[])`,[projectId,sweep])).rows;
  for(const row of extras)if(!keep.has(String(row.id))&&!held.has(String(row.id)))
   await capacity.setEnabled(owner,projectId,'profile',{id:String(row.id),enabled:false,expectedRevision:Number(row.revision)});
  const expected=Number((await c.query('SELECT COALESCE(max(revision),0) revision FROM ac_policy_revisions WHERE project_id=$1',[projectId])).rows[0].revision);
  const programmerCount=standard.regular.length+basic.regular.length+delicate.regular.length;
  const roles:CapacityPolicy['roles']={
   manager:{regular:manager.regular,emergency:manager.emergency},reviewer:{regular:reviewer.regular,emergency:reviewer.emergency},
   programmer:{regular:[...standard.regular,...basic.regular,...delicate.regular],emergency:[...standard.emergency,...basic.emergency,...delicate.emergency]},
  };
  if(qa.length)roles.qa={regular:qa,emergency:qaReserve};
  if(prev?.roles.specialist)roles.specialist=prev.roles.specialist;
  // Exam team (src/exam-team.ts): each examiner, confirmer and reserve needs its specialist profile in the chain. A missing one is
  // added at the end of the emergency list, so the order the design preparation keeps in `regular` stays as it was.
  const teamAccounts=(await c.query(`SELECT a.id::text AS id,a.label,a.provider,a.enabled FROM ac_accounts a JOIN ac_account_access x ON x.account_id=a.id
   WHERE x.project_id=$1 AND a.owner_id=$2 ORDER BY a.id`,[projectId,owner])).rows.map(row=>({id:String(row.id),label:String(row.label),provider:String(row.provider),enabled:row.enabled===true}));
  const teamSeats=examTeamSeats(settings,teamAccounts);
  // Profiles added only for the team stay team-only (CapacityPolicy.teamOnlyProfiles): the generic specialist paths never pick them.
  const teamOnly=new Set((prev?.teamOnlyProfiles??[]).filter(id=>[...(roles.specialist?.regular??[]),...(roles.specialist?.emergency??[])].includes(id)));
  if(teamSeats.length){
   const specialist={regular:[...(roles.specialist?.regular??[])],emergency:[...(roles.specialist?.emergency??[])]};
   const inChain=new Set([...specialist.regular,...specialist.emergency]);
   const chainRows=(await c.query('SELECT id::text AS id,account_id::text AS account_id,model,effort FROM ac_profiles WHERE id=ANY($1::uuid[]) AND role=$2',[[...inChain],'specialist'])).rows;
   for(const item of teamSeats){
    if(chainRows.some(row=>String(row.account_id)===item.accountId&&String(row.model)===item.model&&String(row.effort)===item.effort))continue;
    const known=await c.query('SELECT 1 FROM ac_model_catalog WHERE provider=$1 AND model=$2',[item.provider,item.model]);
    if(!known.rowCount)await capacity.registerModel(owner,{provider:item.provider,model:item.model,efforts:['low','medium','high'],roles:[...catalogRoles],source:'personal://account-add'});
    const [id]=await take('specialist',item.accountId,item,1);
    // A policy without a specialist chain starts one: Capacity needs at least one regular profile.
    (specialist.regular.length?specialist.emergency:specialist.regular).push(id!);
    teamOnly.add(id!);
    chainRows.push({id,account_id:item.accountId,model:item.model,effort:item.effort});
   }
   if(specialist.regular.length)roles.specialist=specialist;
  }
  if(prev?.roles.judge)roles.judge=prev.roles.judge;
  const programmerTiers:NonNullable<CapacityPolicy['programmerTiers']>={standard:standard.regular,basic:basic.regular};
  if(standard.emergency.length)programmerTiers.standardReserve=standard.emergency;
  if(basic.emergency.length)programmerTiers.basicReserve=basic.emergency;
  if(delicate.regular.length)programmerTiers.delicate=delicate.regular;
  if(delicate.emergency.length)programmerTiers.delicateReserve=delicate.emergency;
  if(lastResort.length)programmerTiers.lastResort=lastResort;
  const policy=CapacityPolicy.parse({
   schemaVersion:1,maxProgrammersPerContext:programmerCount,maxEvaluatorsPerContext:prev?.maxEvaluatorsPerContext??(teamSeats.length?1:2),roles,
   combo:combo.name,programmerTiers,qaModel:Boolean(combo.roles.qa),...(teamOnly.size?{teamOnlyProfiles:[...teamOnly]}:{}),
  });
  const revision=await capacity.publish(owner,projectId,expected,policy);
  const contexts=(await c.query('SELECT id FROM ac_contexts WHERE project_id=$1 AND NOT archived ORDER BY id',[projectId])).rows;
  for(const row of contexts)await capacity.assignPolicy(owner,String(row.id),revision);
  return {name:combo.name,revision,maxProgrammersPerContext:programmerCount,qaModel:Boolean(combo.roles.qa),manager:manager.regular,reviewer:reviewer.regular,
   programmerStandard:standard.regular,programmerBasic:basic.regular,...(delicate.regular.length?{programmerDelicate:delicate.regular}:{}),qa,skippedReserves,
   ...(skippedSlots.length?{skippedSlots}:{}),...(settings?.accountRoles?{accountRoles:settings.accountRoles}:{}),combo};
 });
}

/**
 * Changes only how many evaluators (examiner, reviewers, confirmations) one context may hold at once, keeping the rest of the
 * project's current policy. Every open context of the project moves to the new revision. The account limit still applies.
 */
export async function setPersonalEvaluators(ledger:Ledger,owner:string,projectId:string,count:number):Promise<{revision:number;maxEvaluatorsPerContext:number}>{
 Id.parse(projectId);
 if(!Number.isInteger(count)||count<1||count>4)throw new Refusal('COMBO_USAGE');
 return ledger.tx(async c=>{
  const capacity=new Capacity(ledger,c);
  await c.query('SELECT id FROM ac_projects WHERE id=$1 FOR UPDATE',[projectId]);
  const membership=await c.query("SELECT 1 FROM ac_memberships WHERE project_id=$1 AND principal_id=$2 AND role='owner'",[projectId,owner]);
  if(!membership.rowCount)throw new Refusal('PROJECT_OWNER_REQUIRED',403);
  const latest=(await c.query('SELECT revision,snapshot FROM ac_policy_revisions WHERE project_id=$1 ORDER BY revision DESC LIMIT 1',[projectId])).rows[0];
  if(!latest)throw new Refusal('POLICY_REQUIRED',409);
  const policy=CapacityPolicy.parse({...latest.snapshot,maxEvaluatorsPerContext:count});
  const revision=await capacity.publish(owner,projectId,Number(latest.revision),policy);
  const contexts=(await c.query('SELECT id FROM ac_contexts WHERE project_id=$1 AND NOT archived ORDER BY id',[projectId])).rows;
  for(const row of contexts)await capacity.assignPolicy(owner,String(row.id),revision);
  return {revision,maxEvaluatorsPerContext:count};
 });
}
