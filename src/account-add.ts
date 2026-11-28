import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {chmod, lstat, mkdir, mkdtemp, readFile, rename, rm} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {z} from 'zod';
import {AccountHomes} from './account-homes.ts';
import {Capacity} from './capacity.ts';
import {Refusal} from './contracts.ts';
import {syncInstallationActivation, type Installation} from './installation.ts';
import type {Ledger} from './ledger.ts';

const Provider=z.enum(['codex','claude','grok']);
export type ProviderLogin={accountId:string;provider:'codex'|'claude'|'grok';label:string;state:'pending'|'active'|'error';url?:string;userCode?:string};
const sessions=new Map<string,ProviderLogin>();
const terminalTimers=new Map<string,ReturnType<typeof setTimeout>>();
let pendingLogins=0;
const loginLifetime=10*60_000;
type DeviceLoginOptions={signal?:AbortSignal;timeoutMs?:number;keepAlive?:boolean;
 /** True only when the owner runs account-add in a terminal: the Claude login is interactive and needs it. */
 interactive?:boolean};

function reserveDeviceLogin(){
 if(pendingLogins>=3)throw new Refusal('PROVIDER_LOGIN_LIMIT',409);
 pendingLogins++;
 return ()=>{pendingLogins--;};
}

function rememberTerminal(login:ProviderLogin,state:'active'|'error'){
 const {accountId,provider,label}=login;
 sessions.set(accountId,{accountId,provider,label,state});
 const forget=(id:string)=>{
  clearTimeout(terminalTimers.get(id));
  terminalTimers.delete(id);
  sessions.delete(id);
 };
 terminalTimers.set(accountId,setTimeout(()=>forget(accountId),loginLifetime).unref());
 if(terminalTimers.size>128)forget(terminalTimers.keys().next().value!);
}
/** Roles each model registered by account-add may serve. The team itself comes from the project's combo. */
export const ACCOUNT_ADD_MODEL_ROLES=['manager','programmer','reviewer','qa','specialist','judge'] as const;
/** Profiles each new account gets, and the roles its models are registered for (specialist is the module exam reviewer). */
export const ACCOUNT_ADD_ROLES={
 codex:[] as {role:'manager'|'programmer'|'reviewer'|'qa';model:string}[],
 claude:[{role:'manager' as const,model:'claude-sonnet-5-5'},{role:'reviewer' as const,model:'claude-sonnet-5-5'},{role:'qa' as const,model:'claude-sonnet-5-5'}],
 grok:[{role:'programmer' as const,model:'grok-4.6'}],
};

export function providerLogin(accountId:string){return sessions.get(accountId)??null;}

function capture(accountId:string,chunk:Buffer){
 const current=sessions.get(accountId);if(current?.state!=='pending')return;
 const text=chunk.toString('utf8');
 const url=text.match(/https:\/\/[^\s"'<>]+/)?.[0];
 const userCode=text.match(/(?:code|código|enter)[:\s]+([A-Z0-9-]{4,16})/i)?.[1];
 sessions.set(accountId,{...current,...(url&&url.length<=2048?{url}:{}),...(userCode?{userCode}:{})});
}

export function startDeviceLogin(login:ProviderLogin,home:string,options:DeviceLoginOptions={},release=reserveDeviceLogin()){
 const {provider,accountId}=login;
 const args=provider==='claude'?['setup-token']:['login','--device-auth'];
 const env=cliEnv(home,provider);
 let child:ReturnType<typeof spawn>;
 try{
  options.signal?.throwIfAborted();
  child=spawn(provider,args,{env,stdio:['ignore','pipe','pipe'],detached:true});
 }catch(error){release();throw error;}
 sessions.set(accountId,login);
 child.stdout!.on('data',(chunk:Buffer)=>capture(accountId,chunk));
 child.stderr!.on('data',(chunk:Buffer)=>capture(accountId,chunk));
 const kill=()=>{
  if(!child.pid)return;
  try{process.kill(-child.pid,'SIGKILL');}
  catch(error){if((error as NodeJS.ErrnoException).code!=='ESRCH')console.error('PROVIDER_LOGIN_CANCEL_FAILED');}
 };
 const cancel=()=>{
  if(sessions.get(accountId)?.state==='pending')rememberTerminal(login,'error');
  kill();
 };
 const timer=setTimeout(cancel,options.timeoutMs??loginLifetime);
 options.signal?.addEventListener('abort',cancel,{once:true});
 child.once('exit',kill);
 child.once('error',cancel);
 const done=new Promise<void>(resolveDone=>child.once('close',code=>{
  clearTimeout(timer);
  options.signal?.removeEventListener('abort',cancel);
  if(sessions.get(accountId)?.state==='pending')rememberTerminal(login,code===0?'active':'error');
  release();
  resolveDone();
 }));
 if(!options.keepAlive){
  timer.unref();
  child.unref();
  for(const stream of [child.stdout,child.stderr])(stream as {unref?:()=>void}|null)?.unref?.();
 }
 return done;
}

function cliEnv(home:string,provider:'codex'|'claude'|'grok'){
 const env:NodeJS.ProcessEnv={HOME:home};
 for(const name of ['PATH','LANG','LC_ALL','LC_CTYPE','TERM'] as const){
  if(process.env[name]!==undefined)env[name]=process.env[name];
 }
 if(provider==='codex')env.CODEX_HOME=resolve(home,'.codex');
 if(provider==='claude')env.CLAUDE_CONFIG_DIR=home;
 return env;
}

/** `.credentials.json` as the product reads it: a regular file with a Claude OAuth access and refresh token. */
async function assertClaudeLoginSaved(file:string){
 try{
  const info=await lstat(file);
  if(!info.isFile())throw new Refusal('CLAUDE_LOGIN_NOT_SAVED',409);
  const parsed=JSON.parse(await readFile(file,'utf8')) as {claudeAiOauth?:{accessToken?:unknown;refreshToken?:unknown}};
  const oauth=parsed?.claudeAiOauth;
  if(typeof oauth?.accessToken!=='string'||!oauth.accessToken||typeof oauth.refreshToken!=='string'||!oauth.refreshToken)
   throw new Refusal('CLAUDE_LOGIN_NOT_SAVED',409);
 }catch(error){
  if(error instanceof Refusal)throw error;
  throw new Refusal('CLAUDE_LOGIN_NOT_SAVED',409);
 }
}

/**
 * Interactive Claude subscription login (`claude auth login --claudeai`) in a private staging folder under the
 * homes directory, with the owner's terminal. Resolves only when the CLI saved `.credentials.json` with a refresh
 * token; the staging folder is the caller's to remove.
 */
async function runClaudeLogin(staging:string,options:DeviceLoginOptions){
 const env=cliEnv(staging,'claude');
 await new Promise<void>((resolveLogin,reject)=>{
  let child:ReturnType<typeof spawn>;
  try{child=spawn('claude',['auth','login','--claudeai'],{env,stdio:'inherit'});}
  catch{reject(new Refusal('CLAUDE_LOGIN_FAILED',409));return;}
  const stop=()=>{try{child.kill('SIGTERM');}catch{/* already gone */}};
  const timer=setTimeout(stop,options.timeoutMs??loginLifetime);
  options.signal?.addEventListener('abort',stop,{once:true});
  child.once('error',()=>{clearTimeout(timer);options.signal?.removeEventListener('abort',stop);reject(new Refusal('CLAUDE_LOGIN_FAILED',409));});
  child.once('close',()=>{clearTimeout(timer);options.signal?.removeEventListener('abort',stop);resolveLogin();});
 });
 options.signal?.throwIfAborted();
 // The exit code alone is not trusted: the file is the record of a login.
 await assertClaudeLoginSaved(join(staging,'.credentials.json'));
}

/** Registers one real subscription account and starts device login. Secrets stay in the private home.
 * A login file is never copied: two homes would share one refresh token, and the first renewal in one of them
 * rotates it and logs the other out (possibly the owner's own CLI). `authFile` is accepted only to refuse it. */
export async function addProviderAccount(config:Installation,ledger:Ledger,raw:{provider:string;label:string;authFile?:string},options:DeviceLoginOptions={}){
 if(raw.authFile!==undefined)throw new Refusal('AUTH_FILE_COPY_REFUSED',400);
 if(config.activation!=='personal')throw new Refusal('PERSONAL_ACTIVATION_REQUIRED',403);
 const provider=Provider.parse(raw.provider);
 const label=z.string().trim().min(1).max(100).parse(raw.label);
 const root=config.accountHomesDirectory;if(!root)throw new Refusal('ACCOUNT_HOMES_NOT_CONFIGURED',403);
 // Claude logs in interactively and saves its own refresh token. The panel and other non-terminal callers cannot drive it.
 if(provider==='claude'&&!options.interactive)throw new Refusal('CLAUDE_LOGIN_TERMINAL_REQUIRED',409);
 options.signal?.throwIfAborted();
 let release:(()=>void)|undefined=reserveDeviceLogin();
 let staging:string|undefined;
 try{
  // Create the private homes directory before any ledger write, so a missing directory cannot leave an account without a home.
  await mkdir(root,{recursive:true,mode:0o700});
  // The Claude login runs before any ledger write: a login that saves nothing leaves no account behind.
  if(provider==='claude'){
   staging=await mkdtemp(join(root,'.login-'));
   await chmod(staging,0o700);
   await runClaudeLogin(staging,options);
  }
  await syncInstallationActivation(ledger,config.activation);
  const owner=config.project.owner,projectId=config.project.id;
  await ledger.pool.query('INSERT INTO ac_control_admins VALUES($1) ON CONFLICT DO NOTHING',[owner]);
  const capacity=new Capacity(ledger);
  if(!(await ledger.pool.query('SELECT 1 FROM ac_capacity_config WHERE id=1')).rowCount)
   await capacity.configure(owner,{programmingLimit:4,evaluationLimit:2});
  const accountId=randomUUID();
  const subject=createHash('sha256').update(provider+'\0'+accountId).digest('hex');
  for(const profile of ACCOUNT_ADD_ROLES[provider])
   await capacity.registerModel(owner,{provider,model:profile.model,efforts:['low','medium','high'],roles:[...ACCOUNT_ADD_MODEL_ROLES],source:'personal://account-add'});
  await capacity.addAccount(owner,projectId,{id:accountId,provider,label,resourceIdentity:provider+':'+subject,mode:'subscription_cli',eligibility:'documented_supported',eligibilitySource:'personal://owner',maxConcurrent:2});
  for(const profile of ACCOUNT_ADD_ROLES[provider])
   await capacity.addProfile(owner,projectId,{id:randomUUID(),accountId,model:profile.model,effort:'medium',role:profile.role});
  await capacity.observeQuota(owner,accountId,{status:'available',source:'personal://account-add',ttlSeconds:3600});
  const repositories=[config.project.repo,...config.projects.map(project=>project.repo)];
  await new AccountHomes(ledger,root,repositories).initialize(owner,projectId,accountId);
  const home=resolve(root,accountId);
  const login:ProviderLogin={accountId,provider,label,state:'pending'};
  if(staging){
   const target=join(home,'.credentials.json');
   await rename(join(staging,'.credentials.json'),target);
   await chmod(target,0o600);
   await assertClaudeLoginSaved(target);
   rememberTerminal(login,'active');
   return sessions.get(accountId)!;
  }
  const reserved=release!;
  release=undefined;
  void startDeviceLogin(login,home,options,reserved);
  const deadline=Date.now()+4000;
  while(Date.now()<deadline&&sessions.get(accountId)?.state==='pending'&&!sessions.get(accountId)?.url)await new Promise(resolve=>setTimeout(resolve,200));
  return sessions.get(accountId)??{...login,state:'error' as const};
 }finally{
  release?.();
  if(staging)await rm(staging,{recursive:true,force:true});
 }
}
