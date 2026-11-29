import {DISK_BLOCK_PERCENT,diskUsedPercent,installationVolumes,readSpaceVerdict,SPACE_REFRESH_MS} from './personal-disk.ts';
import {measureSpace,writeSpaceRecord} from './personal-space.ts';
import {PERSONAL_EGRESS_DISABLED,PERSONAL_EGRESS_DISABLED_MESSAGE} from './personal-egress.ts';
import {readRetentionReport,runPersonalMaintenance} from './personal-maintenance.ts';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {chmod, readFile, rename, stat, writeFile} from 'node:fs/promises';
import pg from 'pg';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Refusal} from './contracts.ts';
import {GEMINI_TOKEN_FILE,geminiAccessExpiresAt} from './gemini-cli.ts';
import {loadInstallation, type Installation} from './installation.ts';
import {deliverPersonalPush} from './personal-push.ts';
import {diskNotice,spaceNotice,dueNotices,ERROR_WINDOW_MINUTES,loginNotices,agentConfigNotices,codexExamTokenNotices,personalAccountRoot,repeatedErrorNotices,type HealthNotice} from './personal-health.ts';
import {containFailure} from './failure-log.ts';
import {checkPersonalDockerDependencies} from './personal-docker-dependencies.ts';
import {MIGRATION_EXIT_STATUS,migrationRefusal} from './installation-readiness.ts';
import {storageSettings} from './storage-config.ts';
import {promotedCodeNotice} from './personal-promoted.ts';

const hourMs=60*60*1000;
const imageId=/^sha256:[a-f0-9]{64}$/;

export const gatewayDownNotice='Agent Control fora do ar no servidor.';
export const gatewayUpNotice='Agent Control voltou.';
export const imagesRebuiltNotice='Imagens do Agent Control reconstruídas.';
export const migrationsNotice=(installationFile:string)=>`Migração pendente no banco do Agent Control: o gateway não foi reiniciado. Rode npm run personal:update -- ${installationFile}`;
/** A login file not refreshed for this long after its access token expired is reported as expired. */
export const LOGIN_STALE_DAYS=7;
/** The watch runs the retention itself only when the AC is over its target, at most this often; the hourly timer does the rest. */
const RETENTION_REPEAT_MS=30*60*1000;
/** A gateway that systemd gave up on (start limit) is restarted by the watch at most this often. */
export const GATEWAY_RESTART_EVERY_MS=15*60*1000;
/** Same unit as the gateway's budget gate (src/personal-disk.ts): decimal gigabytes. */
const GB=1e9;

type WatchState={consecutiveFailures:number;downNotified:boolean;lastImageRebuildAt:string|null;lastRetentionAt:string|null;
 /** Last restart of a failed gateway by the watch. */
 lastGatewayRestartAt:string|null;
 /** Images were rebuilt and the gateway still has to be restarted onto them (schema pending or not yet known). */
 restartPending:boolean;
 sent:Record<string,string>};
export type GatewayUnitState={activeState:string;exitStatus:number|null};
export type PersonalWatchDeps={
 dockerDependencies?:typeof checkPersonalDockerDependencies;
 retention?:(file:string,apply:boolean)=>Promise<unknown>;
 now?:()=>Date;
 probe?:(url:string)=>Promise<boolean>;
 notify?:(dataDirectory:string,body:string)=>Promise<void>;
 images?:(config:Installation)=>readonly string[];
 inspectImage?:(image:string)=>Promise<boolean>;
 rebuildImages?:(installationFile:string)=>Promise<void>;
 restartGateway?:(unit:string)=>Promise<void>;
 /** ActiveState and ExecMainStatus of the gateway unit; null when unknown. */
 gatewayUnit?:(unit:string)=>Promise<GatewayUnitState|null>;
 /** Whether the hourly retention timer is enabled. While it is not, the watch keeps running the retention every hour. */
 retentionTimerEnabled?:(timer:string)=>Promise<boolean>;
 /** Refusal code when the database schema does not match the code (MIGRATIONS_PENDING and the like), null when it matches. */
 migrations?:(config:Installation)=>Promise<string|null>;
 /** Gateway log lines from the last few minutes. */
 recentLog?:(unit:string,minutes:number)=>Promise<string>;
 /** Highest percent in use among the installation's volumes. */
 diskUsedPercent?:()=>Promise<number>;
 /** Space measurement notices; by default measures again (personal:espaco) when the last reading is older than SPACE_REFRESH_MS. */
 space?:(config:Installation,installationFile:string,now:Date)=>Promise<HealthNotice[]>;
 /** Health notices about logins. */
 logins?:(config:Installation,installationFile:string,now:Date)=>Promise<HealthNotice[]>;
 /** Notice when the checkout the units run from differs from <dataDirectory>/promoted.json; by default asks git in this checkout. */
 promotedCode?:(config:Installation)=>Promise<HealthNotice|null>;
};

const emptyState=():WatchState=>({consecutiveFailures:0,downNotified:false,lastImageRebuildAt:null,lastRetentionAt:null,lastGatewayRestartAt:null,restartPending:false,sent:{}});

export function personalServiceName(installationFile:string){
 const name=basename(dirname(resolve(installationFile))).replace(/[^A-Za-z0-9_-]/g,'-');
 if(!name)throw new Refusal('INVALID_SERVICE_NAME');
 return name;
}

/** Current planning, worker, tools and QA images. Retired digests are not required. */
export function personalWatchImages(config:Installation):string[]{
 const boot=config.nativeBootstrap;
 if(!boot||boot.state==='disabled'||boot.state==='bench')return [];
 return [...new Set([boot.planning.imageId,boot.execution.workerImage,boot.execution.toolsImage,boot.qa.image])];
}

function parseState(value:unknown):WatchState{
 if(!value||typeof value!=='object')return emptyState();
 const row=value as Record<string,unknown>;
 const failures=row.consecutiveFailures;
 const down=row.downNotified;
 const at=row.lastImageRebuildAt;
 if(typeof failures!=='number'||!Number.isInteger(failures)||failures<0||failures>1_000_000)return emptyState();
 if(typeof down!=='boolean')return emptyState();
 if(at!==null&&(typeof at!=='string'||Number.isNaN(Date.parse(at))))return emptyState();
 // Added later: an older state file without them keeps its other fields.
 const time=(value:unknown)=>typeof value==='string'&&!Number.isNaN(Date.parse(value))?value:null;
 const retention=time(row.lastRetentionAt),restartAt=time(row.lastGatewayRestartAt);
 const sent:Record<string,string>={};
 if(row.sent&&typeof row.sent==='object')for(const [key,value] of Object.entries(row.sent as Record<string,unknown>).slice(0,200))if(typeof value==='string'&&!Number.isNaN(Date.parse(value)))sent[key.slice(0,200)]=value;
 return {consecutiveFailures:failures,downNotified:down,lastImageRebuildAt:at,lastRetentionAt:retention,lastGatewayRestartAt:restartAt,restartPending:row.restartPending===true,sent};
}

async function readState(path:string){
 let text:string;
 try{text=await readFile(path,'utf8');}
 catch(error){
  if((error as NodeJS.ErrnoException).code==='ENOENT')return emptyState();
  throw error;
 }
 try{return parseState(JSON.parse(text) as unknown);}
 catch{return emptyState();}
}

async function writeState(path:string,state:WatchState){
 const temporary=`${path}.${randomUUID()}.tmp`;
 await writeFile(temporary,JSON.stringify(state)+'\n',{mode:0o600,flag:'wx'});
 await chmod(temporary,0o600);
 await rename(temporary,path);
 await chmod(path,0o600);
}

async function defaultProbe(url:string){
 const controller=new AbortController();
 const timer=setTimeout(()=>controller.abort(),5000);
 try{
  const response=await fetch(url,{signal:controller.signal,redirect:'manual'});
  // Any answer below 500 means the gateway process is up; the health route itself asks for a session.
  return response.status<500;
 }catch{return false;}
 finally{clearTimeout(timer);}
}

/** Direct Web Push. The gateway is not on this path, so a down gateway can still notify. */
async function defaultNotify(dataDirectory:string,body:string){
 await deliverPersonalPush(dataDirectory,{messageId:'watch-'+randomUUID(),title:'Agent Control',body,url:'/'});
}

function runCommand(command:string,args:string[],timeout:number,inherit:boolean,cwd?:string,env?:NodeJS.ProcessEnv){
 return new Promise<void>((resolvePromise,reject)=>{
  const child=spawn(command,args,{cwd,env,stdio:inherit?'inherit':'ignore'});
  const timer=setTimeout(()=>{child.kill();reject(new Error('TIMEOUT'));},timeout);
  child.on('error',error=>{clearTimeout(timer);reject(error);});
  child.on('close',code=>{clearTimeout(timer);if(code===0)resolvePromise();else reject(new Error(String(code??1)));});
 });
}

async function defaultInspect(image:string){
 if(!imageId.test(image))return false;
 try{await runCommand('docker',['image','inspect',image],30_000,false);return true;}
 catch{return false;}
}

async function defaultRebuild(installationFile:string){
 const root=fileURLToPath(new URL('..',import.meta.url));
 await runCommand('npm',['run','personal:images','--',installationFile],60*60*1000,true,root,process.env);
}

async function defaultRestart(unit:string){
 if(!/^agent-control-gateway-[A-Za-z0-9_-]+$/.test(unit))throw new Error('INVALID_GATEWAY_UNIT');
 // A unit that hit StartLimitBurst refuses a start until its failed state is cleared.
 await runCommand('systemctl',['--user','reset-failed',unit],30_000,true).catch(()=>{/* not failed: nothing to clear */});
 await runCommand('systemctl',['--user','restart',unit],120_000,true);
}

async function defaultRetentionTimerEnabled(timer:string){
 if(!/^agent-control-retention-[A-Za-z0-9_-]+\.timer$/.test(timer))return false;
 try{await runCommand('systemctl',['--user','is-enabled','--quiet',timer],30_000,false);return true;}
 catch{return false;}
}

const gatewayUnit=/^agent-control-gateway-[A-Za-z0-9_-]+$/;

async function defaultGatewayUnit(unit:string){
 if(!gatewayUnit.test(unit))return null;
 return new Promise<GatewayUnitState|null>(resolvePromise=>{
  const child=spawn('systemctl',['--user','show','-p','ActiveState','-p','ExecMainStatus',unit],{stdio:['ignore','pipe','ignore']});
  let text='';
  const timer=setTimeout(()=>child.kill(),30_000);
  child.stdout.on('data',chunk=>{if(text.length<10_000)text+=chunk;});
  child.on('error',()=>{clearTimeout(timer);resolvePromise(null);});
  child.on('close',()=>{
   clearTimeout(timer);
   const value=(key:string)=>new RegExp(`^${key}=(.*)$`,'m').exec(text)?.[1]?.trim();
   const status=Number(value('ExecMainStatus')),activeState=value('ActiveState');
   resolvePromise(activeState?{activeState,exitStatus:Number.isInteger(status)?status:null}:null);
  });
 });
}

async function defaultMigrations(config:Installation){
 const pool=new pg.Pool({connectionString:config.databaseUrl,max:1,connectionTimeoutMillis:5000});
 try{return await migrationRefusal(()=>pool.query('SELECT version,digest FROM ac_schema_migrations ORDER BY version'))??null;}
 finally{await pool.end();}
}

/** Grok keeps a short access token and a refresh token, and the CLI rewrites auth.json when it refreshes. A file whose access
 * token expired days ago and that was not rewritten since was never refreshed. That is evidence, not proof: an account nobody
 * used for a week looks the same, so the notice says "not refreshed" and asks to sign in again only if the CLI refuses.
 * `modifiedMs` is the file's mtime; a rewrite after the expiry counts as a refresh. */
export function staleGrokLogin(raw:unknown,now:Date,modifiedMs:number|null=null):Date|null{
 if(!raw||typeof raw!=='object')return null;
 let latest:number|null=null;
 for(const entry of Object.values(raw as Record<string,unknown>)){
  if(!entry||typeof entry!=='object')continue;
  const at=Date.parse(String((entry as Record<string,unknown>).expires_at??''));
  if(Number.isFinite(at))latest=Math.max(latest??at,at);
 }
 if(latest===null)return null;
 const refreshed=modifiedMs!==null&&Number.isFinite(modifiedMs)?Math.max(latest,modifiedMs):latest;
 if(now.getTime()-refreshed<LOGIN_STALE_DAYS*24*hourMs)return null;
 return new Date(latest);
}

/** Same evidence for the agy login: an access token whose `expiry` passed LOGIN_STALE_DAYS ago in a file not rewritten since
 * was never refreshed. Only the expiry field is read; a file in another format says nothing (null). */
export function staleGeminiLogin(raw:unknown,now:Date,modifiedMs:number|null=null):Date|null{
 const expiry=geminiAccessExpiresAt(raw);
 if(expiry===null)return null;
 const refreshed=modifiedMs!==null&&Number.isFinite(modifiedMs)?Math.max(expiry,modifiedMs):expiry;
 return now.getTime()-refreshed<LOGIN_STALE_DAYS*24*hourMs?null:new Date(expiry);
}

export async function staleLoginNotices(accountRoot:string,accounts:readonly {id:string;provider:string}[],now:Date,installationFile:string,
 read:(path:string)=>Promise<string>=path=>readFile(path,'utf8'),modified:(path:string)=>Promise<number|null>=path=>stat(path).then(info=>info.mtimeMs,()=>null)):Promise<HealthNotice[]>{
 const notices:HealthNotice[]=[];
 for(const account of accounts){
  if((account.provider!=='grok'&&account.provider!=='gemini')||!/^[0-9a-f-]{36}$/.test(account.id))continue;
  const gemini=account.provider==='gemini',name=gemini?'Gemini':'Grok';
  let raw:unknown;
  const file=join(accountRoot,account.id,gemini?GEMINI_TOKEN_FILE:'.grok/auth.json');
  try{raw=JSON.parse(await read(file));}catch{continue;/* a missing file is already reported by loginNotices */}
  const mtime=await modified(file).catch(()=>null);
  const since=gemini?staleGeminiLogin(raw,now,mtime):staleGrokLogin(raw,now,mtime);
  if(!since)continue;
  const day=`${String(since.getUTCDate()).padStart(2,'0')}/${String(since.getUTCMonth()+1).padStart(2,'0')}`;
  // Its own key: loginNotices uses 'login:<id>' for the same account and the two must not silence each other.
  notices.push({key:'login-stale:'+account.id,repeatMs:24*hourMs,
   text:`O login do ${name} (conta ${account.id.slice(0,8)}) não é renovado desde ${day} e a conta continua habilitada. Se o ${name} recusar, entre de novo: npm run gateway -- account-add ${installationFile} ${account.provider} ${name}, ou desabilite a conta.`});
 }
 return notices;
}

/** Last space measurement (<dataDirectory>/space-last.json): bytes the AC uses without projects and the budget it was measured
 * against. Absent or unreadable: unknown. */
export async function lastMeasuredSpace(dataDirectory:string):Promise<{acBytes:number;budgetGB:number|null}|null>{
 try{
  const value=JSON.parse(await readFile(join(dataDirectory,'space-last.json'),'utf8')) as {acBytes?:unknown;budgetGB?:unknown};
  if(typeof value.acBytes!=='number'||!Number.isFinite(value.acBytes)||value.acBytes<0)return null;
  return {acBytes:value.acBytes,budgetGB:typeof value.budgetGB==='number'&&value.budgetGB>0?value.budgetGB:null};
 }catch{return null;}
}

/** Only decides when the watch runs the retention more often: over the target recorded with the reading, else the configured one,
 * in decimal gigabytes, and the target itself already counts as over. It gates nothing and warns of nothing. */
export function spaceOverBudget(space:{acBytes:number;budgetGB:number|null}|null,configuredGB:number){
 return space!==null&&space.acBytes>=(space.budgetGB??configuredGB)*GB;
}

async function defaultRecentLog(unit:string,minutes:number){
 if(!/^agent-control-gateway-[A-Za-z0-9_-]+$/.test(unit))return '';
 return new Promise<string>(resolvePromise=>{
  const child=spawn('journalctl',['--user','-u',unit,'--since',`-${minutes}min`,'--no-pager','-o','cat'],{stdio:['ignore','pipe','ignore']});
  let text='';
  const timer=setTimeout(()=>child.kill(),30_000);
  child.stdout.on('data',chunk=>{if(text.length<8_000_000)text+=chunk;});
  child.on('error',()=>{clearTimeout(timer);resolvePromise('');});
  child.on('close',()=>{clearTimeout(timer);resolvePromise(text);});
 });
}

async function defaultLogins(config:Installation,installationFile:string,now:Date){
 const accountRoot=personalAccountRoot(config);
 const pool=new pg.Pool({connectionString:config.databaseUrl,max:1,connectionTimeoutMillis:5000});
 try{
  const rows=(await pool.query("SELECT id,provider FROM ac_accounts WHERE enabled AND mode='subscription_cli'")).rows as {id:string;provider:string}[];
  return [...await loginNotices(accountRoot,rows,now,installationFile),...await staleLoginNotices(accountRoot,rows,now,installationFile),
   ...await codexExamTokenNotices(accountRoot,rows,now,installationFile),...await agentConfigNotices(accountRoot,rows)];
 }finally{await pool.end();}
}

function due(at:string|null,now:Date,every=hourMs){
 if(!at)return true;
 const then=Date.parse(at);
 if(Number.isNaN(then))return true;
 return now.getTime()-then>=every;
}

/** The hourly retention is late once its last report finished this long ago. */
export const RETENTION_STALE_MS=3*hourMs;

/** Notices from <dataDirectory>/retention-last.json: the last run failed, or no run finished for {@link RETENTION_STALE_MS}
 * (a hung or stopped timer). No report at all (a new installation) says nothing yet. */
export async function retentionNotices(dataDirectory:string,installationFile:string,now:Date):Promise<HealthNotice[]>{
 const report=await readRetentionReport(dataDirectory);
 if(!report)return [];
 const notices:HealthNotice[]=[];
 const service=`agent-control-retention-${personalServiceName(installationFile)}.service`;
 if(report.outcome==='failed')notices.push({key:'retention:failed',repeatMs:6*hourMs,
  text:`A última retenção do Agent Control falhou (${report.failures.map(item=>`${item.label}: ${item.code}`).join('; ').slice(0,300)}). Veja ${join(dataDirectory,'retention-last.json')} e rode npm run personal:maintenance -- ${installationFile} --retencao-automatica.`});
 const finished=Date.parse(report.finishedAt);
 if(!Number.isFinite(finished)||now.getTime()-finished>RETENTION_STALE_MS)notices.push({key:'retention:stale',repeatMs:6*hourMs,
  text:`A retenção do Agent Control não termina desde ${Number.isFinite(finished)?new Date(finished).toISOString():'(data ilegível)'}. Confira systemctl --user status ${service}.`});
 return notices;
}

/** Keeps <dataDirectory>/space-last.json fresh and turns a broken Docker measurement into a notice. */
export async function defaultSpace(config:Installation,installationFile:string,now:Date,measure=(c:Installation)=>measureSpace(c,{now:()=>now})):Promise<HealthNotice[]>{
 let verdict=await readSpaceVerdict(config.dataDirectory,now.getTime());
 const age='measuredAt' in verdict&&verdict.measuredAt?now.getTime()-Date.parse(verdict.measuredAt):Infinity;
 if(!(verdict.state==='ok'||verdict.state==='alerta'||verdict.state==='acima')||!(age<SPACE_REFRESH_MS)){
  await writeSpaceRecord(config.dataDirectory,await measure(config));
  verdict=await readSpaceVerdict(config.dataDirectory,now.getTime());
 }
 const notice=spaceNotice(verdict,installationFile,now.getTime());
 return notice?[notice]:[];
}

/** One check. Two health failures notify; recovery notifies once. At most one image rebuild per hour.
 * A gateway stopped on exit 78 or a schema that does not match the code is reported, never restarted; once the schema
 * matches again (migrations applied by hand), a gateway left failed on exit 78 is recovered like any other.
 * Retention has its own hourly timer; the watch runs it only when the last measurement puts the AC over its budget. */
export async function runPersonalWatch(argv:string[],deps:PersonalWatchDeps={}){
 const [installationArg]=argv;
 if(!installationArg||installationArg.startsWith('--')||argv.length!==1)throw new Refusal('WATCH_USAGE');
 const installationFile=resolve(installationArg);
 const config=await loadInstallation(installationFile);
 if(config.activation!=='personal')throw new Refusal('WATCH_PERSONAL_REQUIRED');
 const now=(deps.now??(()=>new Date()))();
 const probe=deps.probe??defaultProbe;
 const notify=deps.notify??defaultNotify;
 const inspect=deps.inspectImage??defaultInspect;
 const rebuild=deps.rebuildImages??defaultRebuild;
 const restart=deps.restartGateway??defaultRestart;
 const statePath=join(config.dataDirectory,'watch-state.json');
 const unit=`agent-control-gateway-${personalServiceName(installationFile)}`;
 const health:HealthNotice[]=[];
 const migrationNotice=():HealthNotice=>({key:'migrations',text:migrationsNotice(installationFile),repeatMs:hourMs});
 const overBudget=spaceOverBudget(await lastMeasuredSpace(config.dataDirectory),storageSettings(config).budgetGB);
 const retentionTimer=`agent-control-retention-${personalServiceName(installationFile)}.timer`;
 let migrationWarned=false,schemaMismatch=false;
 let loaded:WatchState|undefined;
 // Sampled first: a full disk can break every write below, and the figure must predate the cleanup.
 let usedPercent:number|undefined;
 try{usedPercent=await (deps.diskUsedPercent?.()??diskUsedPercent(installationVolumes(config)));}catch{/* health checks can continue while a volume is unavailable */}
 let retentionFailed=false,retentionRan=false,retentionSkipped=false,stateUnsaved=false,summary='',tail='';
 // A failed write (ENOSPC included) must not stop alerts or the cleanup that frees the space.
 const persist=async(value:WatchState)=>{try{await writeState(statePath,value);return true;}catch{stateUnsaved=true;return false;}};
 try{
 const state=loaded=await readState(statePath).catch(async error=>{
  const alert=usedPercent===undefined?undefined:diskNotice(usedPercent);
  if(alert)await notify(config.dataDirectory,alert.text).catch(containFailure('WATCH_DISK_ALERT_NOT_SENT',undefined));
  throw error;
 });
 const dependencies=await (deps.dockerDependencies??checkPersonalDockerDependencies)(config.dockerDependencies);
 const up=await probe(`http://127.0.0.1:${config.http.port}/api/v1/ac/health`);
 let healthNotice:string|null=null,recover=false;
 if(up){
  if(state.downNotified)healthNotice=gatewayUpNotice;
  state.consecutiveFailures=0;
  state.downNotified=healthNotice?false:state.downNotified;
 }else{
  state.consecutiveFailures+=1;
  if(state.consecutiveFailures>=2&&!state.downNotified)healthNotice=gatewayDownNotice;
  // systemd does not restart exit 78 (RestartPreventExitStatus): the schema must be fixed first.
  let unitState:GatewayUnitState|null=null;
  try{unitState=await (deps.gatewayUnit??defaultGatewayUnit)(unit);}catch{/* unknown, like a running unit */}
  const stopped=unitState!==null&&['failed','inactive'].includes(unitState.activeState);
  let schemaFixed=false;
  if(stopped&&unitState!.exitStatus===MIGRATION_EXIT_STATUS){
   // The owner may have applied the migrations by hand (initialize): with nothing pending the gateway is recovered below.
   let pending:string|null|undefined;
   try{pending=await (deps.migrations??defaultMigrations)(config);}catch{pending=undefined;/* database unreachable: still reported */}
   schemaFixed=pending===null;
   if(!schemaFixed){health.push(migrationNotice());migrationWarned=true;}
  }
  // Any other failure that made systemd give up (StartLimitBurst) is retried here, spaced out. An inactive unit was stopped on purpose.
  if((schemaFixed||!migrationWarned)&&unitState?.activeState==='failed'&&due(state.lastGatewayRestartAt,now,GATEWAY_RESTART_EVERY_MS))recover=true;
 }
 if(healthNotice===gatewayDownNotice)state.downNotified=true;
 if(healthNotice===gatewayUpNotice)state.downNotified=false;
 if(healthNotice){
  try{await notify(config.dataDirectory,healthNotice);}
  catch{state.downNotified=healthNotice===gatewayUpNotice;healthNotice=null;/* not sent: the next check tries again, and the later checks still run */}
 }
 await persist(state);
 const wanted=(deps.images??personalWatchImages)(config).filter(image=>imageId.test(image));
 let imageStatus:'ok'|'skipped'|'rebuilt'|'failed'='ok',restartStatus:''|'done'|'skipped'|'waiting'|'failed'='',imagesNotified=false;
 if(wanted.length>0&&dependencies.failed)imageStatus='skipped';
 else if(wanted.length>0){
  let missing=false;
  for(const image of wanted){
   let present=false;
   try{present=await inspect(image);}catch{present=false;}
   if(!present)missing=true;
  }
  if(!missing)imageStatus='ok';
  else if(usedPercent===undefined||usedPercent>=DISK_BLOCK_PERCENT||!due(state.lastImageRebuildAt,now))imageStatus='skipped';
  else{
   state.lastImageRebuildAt=now.toISOString();
   // Without a recorded attempt the hourly limit cannot hold, so no rebuild.
   if(!await persist(state))imageStatus='skipped';
   else try{
    await rebuild(installationFile);
    imageStatus='rebuilt';
    state.restartPending=true;
   }catch{imageStatus='failed';}
  }
 }
 // The restart after a rebuild waits for the schema check; it stays pending across passes until it happens.
 if(state.restartPending||recover){
  // A restart onto a schema that does not match would only crash the gateway; tell the owner instead.
  let pending:string|null|undefined;
  try{pending=await (deps.migrations??defaultMigrations)(config);}catch{pending=undefined;/* database unreachable: unknown, not pending */}
  if(pending===undefined)restartStatus='waiting';
  else if(pending){if(!migrationWarned)health.push(migrationNotice());restartStatus='skipped';}
  else{
   const afterRebuild=state.restartPending;
   if(recover){state.lastGatewayRestartAt=now.toISOString();await persist(state);}
   try{
    await restart(unit);
    state.restartPending=false;
    restartStatus='done';
    if(afterRebuild)try{await notify(config.dataDirectory,imagesRebuiltNotice);imagesNotified=true;}catch{/* rebuild already happened */}
   }catch{restartStatus='failed';}
  }
 }
 // While the schema does not match this checkout (a promotion half done), the scheduled retention and maintenance skip their runs
 // and the watch skips its own retention: the owner hears it here instead of from a silent journal.
 if(health.some(item=>item.key==='migrations'))schemaMismatch=true;
 else try{if(await (deps.migrations??defaultMigrations)(config)){schemaMismatch=true;health.push(migrationNotice());}}catch{/* database unreachable: unknown, not a mismatch */}
 // Repeated errors, a full disk and logins about to expire. Each notice repeats at most at its own pace.
 health.push(...dependencies.notices);
 try{
  const log=await (deps.recentLog??defaultRecentLog)(unit,ERROR_WINDOW_MINUTES);
  health.push(...repeatedErrorNotices(log));
  if(log.includes(`[${PERSONAL_EGRESS_DISABLED}] Warning: ${PERSONAL_EGRESS_DISABLED_MESSAGE}`))
   health.push({key:'egress',text:PERSONAL_EGRESS_DISABLED_MESSAGE,repeatMs:hourMs});
 }catch{/* no log, no notice */}
 if(usedPercent!==undefined){const disk=diskNotice(usedPercent);if(disk)health.push(disk);}
 try{health.push(...await (deps.space??defaultSpace)(config,installationFile,now));}catch{/* a failed measurement leaves the last reading; the gate only warns once it expires */}
 if((config.retention?.automatic??'preview')!=='off')try{health.push(...await retentionNotices(config.dataDirectory,installationFile,now));}catch{/* unreadable report: nothing to say */}
 try{health.push(...await (deps.logins??defaultLogins)(config,installationFile,now));}catch{/* database or files unavailable */}
 // Warns only: unreviewed code in the live checkout is the manager's to fix, the gateway and the timers keep running.
 try{const code=await (deps.promotedCode??(c=>promotedCodeNotice(c.dataDirectory,fileURLToPath(new URL('..',import.meta.url)))))(config);if(code)health.push(code);}catch{/* git unavailable: nothing to compare */}
 const planned=dueNotices(health,state.sent,now);
 state.sent=planned.sent;
 const delivered:HealthNotice[]=[];
 for(const item of planned.due){
  try{await notify(config.dataDirectory,item.text);state.sent[item.key]=now.toISOString();delivered.push(item);}
  catch{/* not recorded, so the next check tries again */}
 }
 await persist(state);
 const tags=[healthNotice===gatewayDownNotice?'down':'',healthNotice===gatewayUpNotice?'up':'',imagesNotified?'images':'',...delivered.map(item=>item.key.split(':')[0]!)].filter(Boolean);
 const notice=tags.length?` notice=${tags.join('+')}`:'';
 const dockerStatus=dependencies.failed?' docker=failed':config.dockerDependencies?' docker=ok':'';
 summary=`watch gateway=${up?'up':'down'} failures=${state.consecutiveFailures} images=${imageStatus}${restartStatus&&!imagesNotified?` restart=${restartStatus}`:''}${dockerStatus}`;tail=notice;
 }finally{
  // Over budget, after the alerts (the figure above predates the cleanup), and even when the state cannot be read or written:
  // that is when space is short. Below the budget the hourly retention timer is enough; until it is installed
  // (personal:timers), the watch keeps running the retention once an hour.
  try{
   const automatic=(config.retention?.automatic??'preview')!=='off';
   const spacing=overBudget?RETENTION_REPEAT_MS:hourMs;
   if(automatic&&(!loaded||due(loaded.lastRetentionAt,now,spacing))
    &&(overBudget||!await (deps.retentionTimerEnabled??defaultRetentionTimerEnabled)(retentionTimer).catch(()=>false/* timer state unknown: treat it as disabled so retention still runs */))){
    // Not on a schema this checkout does not match (the notice above already told the owner).
    if(schemaMismatch)retentionSkipped=true;
    else{
     if(loaded){loaded.lastRetentionAt=now.toISOString();await persist(loaded);}
     retentionRan=true;
     if(deps.retention)await deps.retention(installationFile,config.retention?.automatic==='apply');
     else await runPersonalMaintenance([installationFile,'--retencao-automatica',...(config.retention?.automatic==='apply'?['--aplicar']:[])]);
    }
   }
  }catch{retentionFailed=true;}
 }
 return `${summary}${retentionRan?` retention=${retentionFailed?'failed':overBudget?'over-budget':'no-timer'}`:retentionSkipped?' retention=schema':''}${stateUnsaved?' state=unsaved':''}${tail}`;
}
