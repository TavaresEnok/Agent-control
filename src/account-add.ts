import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile} from 'node:fs/promises';
import {basename, dirname, isAbsolute, join, resolve} from 'node:path';
import {z} from 'zod';
import {AccountHomes} from './account-homes.ts';
import {Capacity} from './capacity.ts';
import {assertAccountCap,GEMINI_MODEL,geminiModelFor} from './account-roles.ts';
import {GEMINI_BIN,GEMINI_CLI_ENV,GEMINI_TOKEN_FILE,geminiConfigState,geminiSourceBinary,pinGeminiAccount} from './gemini-cli.ts';
import {Refusal} from './contracts.ts';
import {syncInstallationActivation, type Installation} from './installation.ts';
import type {Ledger} from './ledger.ts';

const Provider=z.enum(['codex','claude','grok','gemini']);
export type ProviderLogin={accountId:string;provider:'codex'|'claude'|'grok'|'gemini';label:string;state:'pending'|'active'|'error';url?:string;userCode?:string};
const sessions=new Map<string,ProviderLogin>();
const terminalTimers=new Map<string,ReturnType<typeof setTimeout>>();
let pendingLogins=0;
const loginLifetime=10*60_000;
/** A login CLI that ignores SIGTERM this long after an abort or a timeout gets SIGKILL. */
const killGraceMs=5_000;
/** Device logins still running, by account: the terminal command waits for them before closing the ledger. */
const deviceLogins=new Map<string,Promise<void>>();
type DeviceLoginOptions={signal?:AbortSignal;timeoutMs?:number;keepAlive?:boolean;
 /** True only when the owner runs account-add in a terminal: the Claude and Gemini logins are interactive and need it. */
 interactive?:boolean;
 /** Gemini only: an `agy` login folder already made under the homes root, moved (never copied) to the new account's home. */
 adoptHome?:string};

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
 gemini:[{role:'programmer' as const,model:GEMINI_MODEL}],
};
/** The default profiles of a new account. A Gemini account gets the Gemini model its cap allows (geminiModelFor; Neon without a
 * cap, Hydrogen for the Gemini Plus account); a cap that allows none keeps Neon, so assertAccountCap refuses it. */
function accountAddProfiles(config:Installation,provider:keyof typeof ACCOUNT_ADD_ROLES,account:{id:string;label:string}){
 if(provider!=='gemini')return ACCOUNT_ADD_ROLES[provider];
 const model=geminiModelFor(config,account)??GEMINI_MODEL;
 return ACCOUNT_ADD_ROLES.gemini.map(profile=>({...profile,model}));
}
/** Effort of the default profiles. Gemini runs only at high (owner's cap: Neon or Hydrogen high). */
const ACCOUNT_ADD_EFFORT={codex:'medium',claude:'medium',grok:'medium',gemini:'high'} as const;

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
 const args=['login','--device-auth'];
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

function cliEnv(home:string,provider:'codex'|'claude'|'grok'|'gemini'){
 const env:NodeJS.ProcessEnv={HOME:home};
 for(const name of ['PATH','LANG','LC_ALL','LC_CTYPE','TERM'] as const){
  if(process.env[name]!==undefined)env[name]=process.env[name];
 }
 if(provider==='codex')env.CODEX_HOME=resolve(home,'.codex');
 if(provider==='claude')env.CLAUDE_CONFIG_DIR=home;
 if(provider==='gemini')Object.assign(env,GEMINI_CLI_ENV);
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
  let escalate:ReturnType<typeof setTimeout>|undefined;
  const stop=()=>{
   try{child.kill('SIGTERM');}catch{/* already gone */}
   escalate??=setTimeout(()=>{try{child.kill('SIGKILL');}catch{/* already gone */}},killGraceMs).unref();
  };
  const timer=setTimeout(stop,options.timeoutMs??loginLifetime);
  options.signal?.addEventListener('abort',stop,{once:true});
  const settle=()=>{clearTimeout(timer);clearTimeout(escalate);options.signal?.removeEventListener('abort',stop);};
  child.once('error',()=>{settle();reject(new Refusal('CLAUDE_LOGIN_FAILED',409));});
  child.once('close',()=>{settle();resolveLogin();});
 });
 options.signal?.throwIfAborted();
 // The exit code alone is not trusted: the file is the record of a login.
 await assertClaudeLoginSaved(join(staging,'.credentials.json'));
}

/** The agy login as the product reads it: a private regular token file, not a symlink. Its contents are never read here. */
async function assertGeminiLoginSaved(home:string){
 const info=await lstat(join(home,GEMINI_TOKEN_FILE)).catch((error:NodeJS.ErrnoException)=>{if(error?.code==='ENOENT'||error?.code==='ENOTDIR')return undefined;throw error;});
 if(!info?.isFile()||info.nlink!==1||(info.mode&0o077)!==0||info.uid!==process.geteuid?.())throw new Refusal('GEMINI_LOGIN_NOT_SAVED',409);
}

/**
 * Interactive Gemini login: `agy` opens in the owner's terminal with HOME at a private staging folder (no D-Bus, so the token
 * goes to its file and never to a keyring). The owner signs in and leaves the CLI (`/exit` or Ctrl+C twice). Resolves only when
 * the token file exists; the staging folder is the caller's to move or remove.
 */
async function runGeminiLogin(staging:string,options:DeviceLoginOptions){
 const env=cliEnv(staging,'gemini');
 await new Promise<void>((resolveLogin,reject)=>{
  let child:ReturnType<typeof spawn>;
  try{child=spawn(GEMINI_BIN,[],{env,cwd:staging,stdio:'inherit'});}
  catch{reject(new Refusal('GEMINI_LOGIN_FAILED',409));return;}
  let escalate:ReturnType<typeof setTimeout>|undefined;
  const stop=()=>{
   try{child.kill('SIGTERM');}catch{/* already gone */}
   escalate??=setTimeout(()=>{try{child.kill('SIGKILL');}catch{/* already gone */}},killGraceMs).unref();
  };
  const timer=setTimeout(stop,options.timeoutMs??loginLifetime);
  options.signal?.addEventListener('abort',stop,{once:true});
  const settle=()=>{clearTimeout(timer);clearTimeout(escalate);options.signal?.removeEventListener('abort',stop);};
  child.once('error',()=>{settle();reject(new Refusal('GEMINI_LOGIN_FAILED',409));});
  child.once('close',()=>{settle();resolveLogin();});
 });
 options.signal?.throwIfAborted();
 await assertGeminiLoginSaved(staging);
}

/** Staging folders (`.login-*`) left by a login that outlived twice its lifetime (a killed process never ran its cleanup). */
async function sweepStaleStaging(root:string,now=Date.now()){
 for(const name of await readdir(root)){
  if(!name.startsWith('.login-'))continue;
  const path=join(root,name);
  const info=await lstat(path).catch(()=>undefined/* gone meanwhile */);
  if(info?.isDirectory()&&info.uid===process.geteuid?.()&&now-info.mtimeMs>2*loginLifetime)await rm(path,{recursive:true,force:true});
 }
}

/** agy >= 1.5.22 writes its own login cwd into `trustedWorkspaces` in `.gemini/antigravity-cli/settings.json` on startup.
 * Strip ONLY entries pointing to the login folder itself before pinning; every other trusted workspace or risky key stays
 * untouched so `pinGeminiAccount` still refuses with GEMINI_ACCOUNT_CONFIG_PRESENT. */
export async function stripLoginFolderTrustedWorkspaces(home:string,loginDirs:readonly string[]){
 // Verify every parent directory component is a real non-symlink directory before touching settings.json.
 for(const dir of [home,join(home,'.gemini'),join(home,'.gemini','antigravity-cli')]){
  const dirInfo=await lstat(dir).catch((error:NodeJS.ErrnoException)=>{if(error?.code==='ENOENT'||error?.code==='ENOTDIR')return undefined;throw error;});
  if(!dirInfo||dirInfo.isSymbolicLink()||!dirInfo.isDirectory())return;
 }
 const settingsPath=join(home,'.gemini','antigravity-cli','settings.json');
 const info=await lstat(settingsPath).catch((error:NodeJS.ErrnoException)=>{if(error?.code==='ENOENT'||error?.code==='ENOTDIR')return undefined;throw error;});
 if(!info||info.isSymbolicLink()||!info.isFile())return;
 const raw=await readFile(settingsPath,'utf8');
 let parsed:unknown;
 try{parsed=JSON.parse(raw);}catch{return /* invalid JSON stays for pinGeminiAccount to refuse */;}
 if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return;
 const record=parsed as Record<string,unknown>;
 if(!Array.isArray(record.trustedWorkspaces))return;
 const normalize=(value:string)=>{const resolved=resolve(value);return resolved.length>1?resolved.replace(/\/+$/,''):resolved;};
 const allowed=new Set<string>();
 for(const dir of [...loginDirs,home]){
  if(!dir)continue;
  allowed.add(normalize(dir));
  const real=await realpath(dir).catch(()=>undefined /* folder may not exist or already moved */);
  if(real)allowed.add(normalize(real));
 }
 const kept=record.trustedWorkspaces.filter(entry=>typeof entry!=='string'||!isAbsolute(entry)||!allowed.has(normalize(entry)));
 if(kept.length===record.trustedWorkspaces.length)return;
 if(kept.length===0)delete record.trustedWorkspaces;
 else record.trustedWorkspaces=kept;
 const tmp=`${settingsPath}.${randomUUID()}.tmp`;
 try{
  await writeFile(tmp,`${JSON.stringify(record,null,2)}\n`,{mode:0o600,flag:'wx'});
  await chmod(tmp,0o600);
  await rename(tmp,settingsPath);
 }catch(error){
  await rm(tmp,{force:true}).catch(()=>{/* best-effort temp cleanup on write failure */});
  throw error;
 }
}

/** An account registered by an add that did not finish (or whose login ended in error) stays, but disabled. */
async function disableAccount(ledger:Ledger,accountId:string){
 await ledger.pool.query('UPDATE ac_accounts SET enabled=false,revision=revision+1 WHERE id=$1 AND enabled',[accountId]);
}

/** Resolves when the device login started for `accountId` ended and, on error or abort, its account was disabled. */
export function deviceLoginSettled(accountId:string){return deviceLogins.get(accountId)??Promise.resolve();}

/** Registers one real subscription account and starts device login. Secrets stay in the private home.
 * A login file is never copied: two homes would share one refresh token, and the first renewal in one of them
 * rotates it and logs the other out (possibly the owner's own CLI). `authFile` is accepted only to refuse it. */
export async function addProviderAccount(config:Installation,ledger:Ledger,raw:{provider:string;label:string;authFile?:string},options:DeviceLoginOptions={}){
 if(raw.authFile!==undefined)throw new Refusal('AUTH_FILE_COPY_REFUSED',400);
 if(config.activation!=='personal')throw new Refusal('PERSONAL_ACTIVATION_REQUIRED',403);
 const provider=Provider.parse(raw.provider);
 const label=z.string().trim().min(1).max(100).parse(raw.label);
 const root=config.accountHomesDirectory;if(!root)throw new Refusal('ACCOUNT_HOMES_NOT_CONFIGURED',403);
 // The default profiles stay within the cap that installation.json sets for this account (its id, its label or an `@<role>`
 // mapped to either), before any login or ledger write.
 const accountId=randomUUID();
 const effort=ACCOUNT_ADD_EFFORT[provider];
 const profiles=accountAddProfiles(config,provider,{id:accountId,label});
 for(const profile of profiles)assertAccountCap(config,{id:accountId,label},profile.model,effort);
 if(options.adoptHome!==undefined&&provider!=='gemini')throw new Refusal('ACCOUNT_ADOPT_PROVIDER_UNSUPPORTED',400);
 // Claude and Gemini log in interactively and save their own refresh token. The panel and other non-terminal callers cannot drive it.
 if(provider==='claude'&&!options.interactive)throw new Refusal('CLAUDE_LOGIN_TERMINAL_REQUIRED',409);
 if(provider==='gemini'&&options.adoptHome===undefined&&!options.interactive)throw new Refusal('GEMINI_LOGIN_TERMINAL_REQUIRED',409);
 options.signal?.throwIfAborted();
 let release:(()=>void)|undefined=reserveDeviceLogin();
 let staging:string|undefined,registered:string|undefined,finished=false;
 const repositories=[config.project.repo,...config.projects.map(project=>project.repo)];
 const homes=new AccountHomes(ledger,root,repositories);
 try{
  // Create the private homes directory before any ledger write, so a missing directory cannot leave an account without a home,
  // and refuse an unsafe one before the login: credentials never land in a folder the product would not use.
  await mkdir(root,{recursive:true,mode:0o700});
  await homes.checkRoot();
  await sweepStaleStaging(root);
  // An adopted login must be a folder directly under the homes root (same file system, so the move is one rename).
  let adoptName:string|undefined;
  if(options.adoptHome!==undefined){
   const source=resolve(options.adoptHome);
   if(dirname(source)!==resolve(root))throw new Refusal('ACCOUNT_ADOPT_OUTSIDE_HOMES',400);
   adoptName=basename(source);
   await homes.checkAdoptable(adoptName,GEMINI_TOKEN_FILE);
   await geminiSourceBinary();
   await stripLoginFolderTrustedWorkspaces(source,[source]);
   if((await geminiConfigState(source)).present.length)throw new Refusal('GEMINI_ACCOUNT_CONFIG_PRESENT');
  }
  // The Claude login runs before any ledger write: a login that saves nothing leaves no account behind.
  if(provider==='claude'){
   staging=await mkdtemp(join(root,'.login-'));
   await chmod(staging,0o700);
   await runClaudeLogin(staging,options);
  }
  if(provider==='gemini'&&adoptName===undefined){
   await geminiSourceBinary();
   staging=await mkdtemp(join(root,'.login-'));
   await chmod(staging,0o700);
   await runGeminiLogin(staging,options);
   await stripLoginFolderTrustedWorkspaces(staging,[staging]);
   if((await geminiConfigState(staging)).present.length)throw new Refusal('GEMINI_ACCOUNT_CONFIG_PRESENT');
  }
  await syncInstallationActivation(ledger,config.activation);
  const owner=config.project.owner,projectId=config.project.id;
  await ledger.pool.query('INSERT INTO ac_control_admins VALUES($1) ON CONFLICT DO NOTHING',[owner]);
  const capacity=new Capacity(ledger);
  if(!(await ledger.pool.query('SELECT 1 FROM ac_capacity_config WHERE id=1')).rowCount)
   await capacity.configure(owner,{programmingLimit:4,evaluationLimit:2});
  const subject=createHash('sha256').update(provider+'\0'+accountId).digest('hex');
  for(const profile of profiles)
   await capacity.registerModel(owner,{provider,model:profile.model,efforts:provider==='gemini'?['high']:['low','medium','high'],roles:[...ACCOUNT_ADD_MODEL_ROLES],source:'personal://account-add'});
  registered=accountId;
  await capacity.addAccount(owner,projectId,{id:accountId,provider,label,resourceIdentity:provider+':'+subject,mode:'subscription_cli',eligibility:'documented_supported',eligibilitySource:'personal://owner',maxConcurrent:2});
  for(const profile of profiles)
   await capacity.addProfile(owner,projectId,{id:randomUUID(),accountId,model:profile.model,effort,role:profile.role});
  await capacity.observeQuota(owner,accountId,{status:'available',source:'personal://account-add',ttlSeconds:3600});
  const login:ProviderLogin={accountId,provider,label,state:'pending'};
  if(adoptName!==undefined){
   const adoptSource=join(resolve(root),adoptName);
   await homes.adopt(owner,projectId,accountId,adoptName,GEMINI_TOKEN_FILE);
   const home=resolve(root,accountId);
   // The pin (agy binary and account configuration) is what every later run is checked against. If it cannot be recorded
   // after adoption, the login goes back to the folder the owner named and the account stays disabled.
   try{
    await stripLoginFolderTrustedWorkspaces(home,[adoptSource,home]);
    await assertGeminiLoginSaved(home);
    await pinGeminiAccount(config.dataDirectory,accountId,home);
   }catch(error){await homes.unadopt(home,adoptSource);throw error;}
   finished=true;
   rememberTerminal(login,'active');
   return sessions.get(accountId)!;
  }
  await homes.initialize(owner,projectId,accountId);
  const home=resolve(root,accountId);
  if(staging&&provider==='gemini'){
   // agy keeps its state in two folders of HOME; both move (rename) into the account home.
   for(const name of ['.gemini','.config'])if(await lstat(join(staging,name)).then(info=>info.isDirectory()&&!info.isSymbolicLink(),()=>false))await rename(join(staging,name),join(home,name));
   await assertGeminiLoginSaved(home);
   await pinGeminiAccount(config.dataDirectory,accountId,home);
   finished=true;
   rememberTerminal(login,'active');
   return sessions.get(accountId)!;
  }
  if(staging){
   const target=join(home,'.credentials.json');
   await rename(join(staging,'.credentials.json'),target);
   await chmod(target,0o600);
   await assertClaudeLoginSaved(target);
   finished=true;
   rememberTerminal(login,'active');
   return sessions.get(accountId)!;
  }
  const reserved=release!;
  release=undefined;
  const ended=startDeviceLogin(login,home,options,reserved);
  finished=true;
  // A device login that ends in error, times out or is canceled leaves its account disabled, so it cannot shadow a good one.
  // A login that completed just as it was canceled or timed out left its file: that account is logged in and stays enabled.
  const authFile=join(home,provider==='grok'?'.grok':'.codex','auth.json');
  const settled=ended.then(async()=>{
   if(sessions.get(accountId)?.state==='active')return;
   if(await lstat(authFile).then(info=>info.isFile(),()=>false)){rememberTerminal(login,'active');return;}
   await disableAccount(ledger,accountId);
  })
   .catch(()=>{console.error('PROVIDER_LOGIN_DISABLE_FAILED');})
   .finally(()=>{deviceLogins.delete(accountId);});
  deviceLogins.set(accountId,settled);
  const deadline=Date.now()+4000;
  while(Date.now()<deadline&&sessions.get(accountId)?.state==='pending'&&!sessions.get(accountId)?.url)await new Promise(resolve=>setTimeout(resolve,200));
  return sessions.get(accountId)??{...login,state:'error' as const};
 }catch(error){
  if(registered&&!finished)await disableAccount(ledger,registered).catch(()=>{console.error('ACCOUNT_ADD_DISABLE_FAILED');});
  if(options.signal?.aborted)throw new Refusal('ACCOUNT_ADD_CANCELED',409);
  throw error;
 }finally{
  release?.();
  if(staging)await rm(staging,{recursive:true,force:true});
 }
}

/** After the owner reviewed an agy update or the account's configuration: records a new pin (refused while user-level
 * configuration is present) and makes the account available again. `ref` is the account id or label. */
export async function repinGeminiAccount(config:Installation,ledger:Ledger,ref:string){
 const root=config.accountHomesDirectory;if(!root)throw new Refusal('ACCOUNT_HOMES_NOT_CONFIGURED',403);
 const rows=(await ledger.pool.query("SELECT id FROM ac_accounts WHERE provider='gemini' AND enabled AND (id::text=$1 OR label=$1)",[ref])).rows;
 if(rows.length!==1)throw new Refusal(rows.length?'GEMINI_ACCOUNT_AMBIGUOUS':'GEMINI_ACCOUNT_NOT_FOUND',404);
 const accountId=String(rows[0]!.id);
 await new AccountHomes(ledger,root,[config.project.repo,...config.projects.map(project=>project.repo)]).inspect(config.project.owner,config.project.id,accountId);
 const pin=await pinGeminiAccount(config.dataDirectory,accountId,resolve(root,accountId));
 await new Capacity(ledger).observeQuota(config.project.owner,accountId,{status:'available',source:'personal://gemini-repin',ttlSeconds:3600});
 return {accountId,binary:pin.binary.copy,sha256:pin.binary.sha256,pinnedAt:pin.pinnedAt};
}
