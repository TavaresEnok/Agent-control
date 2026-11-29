import {codexAccessExpiresAt,readCredentialText} from './exam-login.ts';
import {DISK_BLOCK_PERCENT,type SpaceVerdict} from './personal-disk.ts';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {GEMINI_TOKEN_FILE,geminiConfigState} from './gemini-cli.ts';

/** One phone notice the watch may send. The same key is not sent again before `repeatMs`. */
export type HealthNotice={key:string;text:string;repeatMs:number};

const hourMs=60*60*1000,dayMs=24*hourMs;
export const ERROR_WINDOW_MINUTES=5;
export const ERROR_THRESHOLD=10;
export const DISK_ALERT_PERCENT=90;
export const LOGIN_WARNING_DAYS=3;

const uuid=/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const longHex=/\b[0-9a-f]{12,}\b/gi;
/** Anything that may carry a secret or a private path is masked before it reaches the phone. */
const url=/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const path=/(?:^|(?<=\s))\/[^\s:]+/g;
/** Long runs with a lower-case letter and a digit. Upper-case failure codes stay readable. */
const token=/\b(?=[A-Za-z0-9_+\/=.-]*[a-z])(?=[A-Za-z0-9_+\/=.-]*[0-9])[A-Za-z0-9_+\/=.-]{24,}\b/g;
/** Failure codes and thrown errors. Plain status lines, JSON events and systemd lines are not errors. */
const errorLine=/(?:^|\s)[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:FAILED|ERROR|UNAVAILABLE)\b|\b[A-Za-z]*Error\b/;
const systemdLine=/^(?:Started|Stopping|Stopped|Starting)\b|\.service:/;

/** The same error line, ids removed, seen `threshold` or more times in the window. */
export function repeatedErrorNotices(log:string,threshold=ERROR_THRESHOLD):HealthNotice[]{
 const counts=new Map<string,number>();
 for(const raw of log.split('\n')){
  const line=raw.trim();
  if(!line||line.startsWith('{')||systemdLine.test(line)||!errorLine.test(line))continue;
  const signature=line.replace(url,'<url>').replace(uuid,'*').replace(longHex,'#').replace(path,'<caminho>').replace(token,'<…>').slice(0,160);
  counts.set(signature,(counts.get(signature)??0)+1);
 }
 return [...counts].filter(([,count])=>count>=threshold).sort((a,b)=>b[1]-a[1]).slice(0,3).map(([signature,count])=>({
  key:'error:'+signature,
  text:`Erro repetido no Agent Control (${count} vezes em ${ERROR_WINDOW_MINUTES} min): ${signature.slice(0,120)}`,
  repeatMs:hourMs,
 }));
}

export function diskNotice(usedPercent:number):HealthNotice|null{
 if(!Number.isFinite(usedPercent)||usedPercent<DISK_ALERT_PERCENT)return null;
 return {key:'disk',text:`Disco do servidor em ${Math.round(usedPercent)}%. ${usedPercent>=DISK_BLOCK_PERCENT?'Novos exames e trabalhadores estão bloqueados. ':''}Confira a retenção com npm run personal:maintenance -- <instalação.json> --retencao-automatica.`,repeatMs:6*hourMs};
}

/** Orçamento do próprio Agent Control (src/personal-space.ts). Medição ausente ou vencida avisa uma vez por dia, sem bloquear. */
/** Carried Docker figures older than this are reported in the watch notice (they still count, fail-closed). */
export const DOCKER_CARRY_NOTICE_MS=24*hourMs;

export function spaceNotice(verdict:SpaceVerdict,installationFile='<instalação.json>',now=Date.now()):HealthNotice|null{
 const gb=(bytes:number)=>(bytes/1e9).toFixed(1).replace('.',',');
 const measure=`npm run personal:espaco -- ${installationFile}`;
 const carriedMs='dockerFrom' in verdict&&verdict.dockerFrom?now-Date.parse(verdict.dockerFrom):0;
 const docker=carriedMs>DOCKER_CARRY_NOTICE_MS?`O Docker não é medido há ${Math.floor(carriedMs/hourMs)} h: imagens, contêineres e volumes seguem com os números de ${(verdict as {dockerFrom:string}).dockerFrom}. Confira o Docker e meça com ${measure}.`:'';
 if(verdict.state==='ok')return docker?{key:'space:docker',repeatMs:6*hourMs,text:docker}:null;
 if(verdict.state==='alerta'||verdict.state==='acima')return {key:'space:'+verdict.state,repeatMs:6*hourMs,
  text:`O Agent Control ocupa ${gb(verdict.acBytes)} GB de ${gb(verdict.budgetGB*1e9)} GB do orçamento. ${verdict.state==='acima'?'Novos exames e trabalhadores estão bloqueados. ':''}Rode a retenção: npm run personal:maintenance -- ${installationFile} --retencao-automatica.${docker?' '+docker:''}`};
 return {key:'space:stale',repeatMs:dayMs,text:`O orçamento de espaço do Agent Control está sem medição recente. Meça com ${measure}.`};
}

const providerName:Record<string,string>={claude:'Claude',grok:'Grok',codex:'Codex',gemini:'Gemini'};
const loginFiles:{provider:string;path:string}[]=[
 {provider:'claude',path:'.credentials.json'},
 {provider:'grok',path:'.grok/auth.json'},
 {provider:'codex',path:'.codex/auth.json'},
 {provider:'gemini',path:GEMINI_TOKEN_FILE},
];

function hasText(value:unknown){return typeof value==='string'&&value.length>0;}

/** What the login file itself says. Null means nothing to warn about. */
export function loginProblem(provider:string,raw:unknown,now:Date):{days:number|null}|null{
 if(!raw||typeof raw!=='object')return {days:null};
 const data=raw as Record<string,any>;
 if(provider==='claude'){
  const oauth=data.claudeAiOauth;
  if(!oauth||!hasText(oauth.refreshToken))return {days:null};
  const until=Number(oauth.refreshTokenExpiresAt);
  if(!Number.isFinite(until)||until<=0)return null;
  const days=(until-now.getTime())/dayMs;
  return days<=LOGIN_WARNING_DAYS?{days:Math.max(0,Math.floor(days))}:null;
 }
 if(provider==='grok'){
  const entries=Object.values(data).filter(item=>item&&typeof item==='object') as Record<string,unknown>[];
  return entries.some(entry=>hasText(entry.refresh_token))?null:{days:null};
 }
 if(provider==='codex'){
  const tokens=data.tokens as Record<string,unknown>|undefined;
  return hasText(data.OPENAI_API_KEY)||hasText(tokens?.refresh_token)?null:{days:null};
 }
 return null;
}

export function loginNoticeText(provider:string,days:number|null,installationFile='<instalação.json>'){
 const name=providerName[provider]??provider;
 const head=days===null?`O ${name} está sem login válido.`:`O login do ${name} ${days===0?'vence hoje':days===1?'vence em 1 dia':`vence em ${days} dias`}.`;
 return `${head} Entre de novo: npm run gateway -- account-add ${installationFile} ${provider} ${name}.`;
}

/** One notice per account whose login file is missing a refresh token, or whose Claude refresh token is close to expiring. */
export async function loginNotices(accountsRoot:string,accounts:readonly {id:string;provider:string}[],now:Date,installationFile?:string,read:(path:string)=>Promise<string>=path=>readFile(path,'utf8')):Promise<HealthNotice[]>{
 const notices:HealthNotice[]=[];
 for(const account of accounts){
  const file=loginFiles.find(item=>item.provider===account.provider);
  if(!file||!/^[0-9a-f-]{36}$/.test(account.id))continue;
  let raw:unknown;
  // The agy token file's format is not part of the product: only a missing or empty file is reported.
  if(account.provider==='gemini')raw=await read(join(accountsRoot,account.id,file.path)).then(text=>text.trim().length>0,()=>false);
  else{
   try{raw=JSON.parse(await read(join(accountsRoot,account.id,file.path)));}
   catch{raw=null;}
  }
  const problem=account.provider==='gemini'?(raw?null:{days:null}):loginProblem(account.provider,raw,now);
  if(problem)notices.push({key:'login:'+account.id,text:loginNoticeText(account.provider,problem.days,installationFile),repeatMs:dayMs});
 }
 return notices;
}

/** Hours before a Codex access token expires when the owner is told: exams read the login read-only and never renew it. */
export const CODEX_EXAM_TOKEN_WARNING_HOURS = 24;

/** One notice per enabled Codex account whose access token (only its `exp` claim is read, never logged) expires within 24 h:
 * an exam would fail with EXAM_LOGIN_STALE and fall to the next reserve. Unreadable files and tokens without `exp` say nothing. */
export async function codexExamTokenNotices(accountsRoot:string,accounts:readonly {id:string;provider:string}[],now:Date,installationFile='<instalação.json>',
 read:(path:string)=>Promise<string|undefined>=readCredentialText):Promise<HealthNotice[]>{
 const notices:HealthNotice[]=[];
 for(const account of accounts){
  if(account.provider!=='codex'||!/^[0-9a-f-]{36}$/.test(account.id))continue;
  let token:unknown;
  // Regular file only, no symlink followed, as the other login readers.
  try{const text=await read(join(accountsRoot,account.id,'.codex','auth.json'));if(text===undefined)continue;
   token=(JSON.parse(text) as {tokens?:{access_token?:unknown}})?.tokens?.access_token;}
  catch{continue;/* a missing or unreadable login is already reported by loginNotices */}
  const expiresAt=codexAccessExpiresAt(token);
  if(expiresAt===null)continue;
  const hours=(expiresAt-now.getTime())/3_600_000;
  if(hours>CODEX_EXAM_TOKEN_WARNING_HOURS)continue;
  const when=hours<=0?'já venceu':`vence em ${Math.max(1,Math.floor(hours))} h`;
  notices.push({key:'codex-exam-token:'+account.id,repeatMs:6*3_600_000,
   text:`O token de acesso do Codex (conta ${account.id.slice(0,8)}) ${when}. Os exames não renovam o login: renove o login do Codex (npm run gateway -- account-add ${installationFile} codex Codex), ou a reserva seguinte examina no lugar dele.`});
 }
 return notices;
}

/** Account files whose content can run a command or start a server beside the login. */
const agentConfigFiles=['settings.json','.claude/settings.json','.claude.json','.codex/config.toml','.codex/hooks.json'];
const jsonRisk=['hooks','statusLine','mcpServers','apiKeyHelper','enabledPlugins'];
const tomlRisk=/^\s*(?:\[\s*(?:mcp_servers|hooks|plugins)\b|notify\s*=)/m;

/** Keys in one account config file that run commands or servers. Unreadable or absent files say nothing. */
export function agentConfigRisks(path:string,text:string):string[]{
 if(path.endsWith('.toml'))return tomlRisk.test(text)?[path]:[];
 if(path.endsWith('hooks.json'))return text.trim()?[path]:[];
 let parsed:unknown;try{parsed=JSON.parse(text);}catch{return [];}
 if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return [];
 const data=parsed as Record<string,unknown>;
 const found=jsonRisk.filter(key=>{
  const value=data[key];
  return value!==undefined&&value!==null&&!(typeof value==='object'&&Object.keys(value as object).length===0);
 });
 // .claude.json keeps MCP servers per project too.
 if(path==='.claude.json'&&data.projects&&typeof data.projects==='object'){
  for(const project of Object.values(data.projects as Record<string,any>))
   if(project&&typeof project==='object'&&project.mcpServers&&Object.keys(project.mcpServers).length){found.push('projects.mcpServers');break;}
 }
 return found.map(key=>path+':'+key);
}

/** One notice per account whose own config runs hooks, MCP servers or plugins. The launches turn those off
 * (src/claude-hardening.ts, CODEX_HARDENING_ARGS), so this is a warning that a job or a person planted one. */
export async function agentConfigNotices(accountsRoot:string,accounts:readonly {id:string;provider?:string}[],read:(path:string)=>Promise<string>=path=>readFile(path,'utf8')):Promise<HealthNotice[]>{
 const notices:HealthNotice[]=[];
 for(const account of accounts){
  if(!/^[0-9a-f-]{36}$/.test(account.id))continue;
  // agy has no switch for its user-level configuration: the product refuses to run that account instead.
  if(account.provider==='gemini'){
   const present=(await geminiConfigState(join(accountsRoot,account.id)).catch(()=>({present:[] as string[]}))).present;
   if(present.length)notices.push({key:'agent-config:'+account.id+':'+present.join(','),
    text:`A conta Gemini ${account.id.slice(0,8)} tem configuração de usuário do agy (${present.join(', ')}). O Agent Control não roda o Gemini nessa conta enquanto ela existir (GEMINI_ACCOUNT_CONFIG_PRESENT). Confira quem gravou, retire e rode npm run gateway -- gemini-repin <instalação> ${account.id}.`,repeatMs:dayMs});
   continue;
  }
  const risks:string[]=[];
  for(const file of agentConfigFiles){
   let text:string;try{text=await read(join(accountsRoot,account.id,file));}catch{continue;}
   risks.push(...agentConfigRisks(file,text));
  }
  if(risks.length)notices.push({key:'agent-config:'+account.id+':'+risks.join(','),
   text:`A conta ${account.id.slice(0,8)} tem configuração que roda comandos (${risks.join(', ')}). Os lançamentos do Agent Control desligam isso, mas confira quem gravou e remova.`,repeatMs:dayMs});
 }
 return notices;
}

/** Account login folder: the installation's accountHomesDirectory, else <dataDirectory>/accounts. */
export function personalAccountRoot(config:{accountHomesDirectory?:string|undefined;dataDirectory:string}){
 return config.accountHomesDirectory??join(config.dataDirectory,'accounts');
}

/** Which notices are due, given when each key was last sent. Old keys are dropped after a week.
 * The caller records a key in `sent` only after its notice went out. */
export function dueNotices(notices:readonly HealthNotice[],sent:Record<string,string>,now:Date){
 const due:HealthNotice[]=[];
 const next:Record<string,string>={};
 for(const [key,at] of Object.entries(sent)){
  const then=Date.parse(at);
  if(Number.isFinite(then)&&now.getTime()-then<7*dayMs)next[key]=at;
 }
 for(const notice of notices){
  const then=Date.parse(next[notice.key]??'');
  if(Number.isFinite(then)&&now.getTime()-then<notice.repeatMs)continue;
  due.push(notice);
 }
 return {due,sent:next};
}
