import {execFile,spawn} from 'node:child_process';
import {isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {promisify} from 'node:util';
import {loadInstallation} from './installation.ts';
import {personalServiceName} from './personal-watch.ts';
import {readPromoted,runGit,writePromoted,type GitRunner} from './personal-promoted.ts';
import {personalTimerUnits} from './personal-timers.ts';

const root=resolve(fileURLToPath(new URL('..',import.meta.url)));
const exec=promisify(execFile);
const usage='Uso: npm run personal:update -- <instalação.json> [nome-do-serviço] [--para <commit-ou-ramo> [--aceitar-head]]';

function run(command:string,args:string[],cwd=root){
 return new Promise<void>((done,fail)=>{
  const child=spawn(command,args,{cwd,stdio:'inherit'});
  child.once('error',fail);
  child.once('close',code=>code===0?done():fail(new Error('COMMAND_FAILED')));
 });
}

type UpdateDeps={
 backup?:(file:string)=>Promise<void>;
 initialize?:(file:string)=>Promise<void>;
 systemctl?:(args:string[])=>Promise<string>;
 wait?:(ms:number)=>Promise<void>;
 now?:()=>number;
 panel?:(url:string)=>Promise<boolean>;
 /** The live checkout the units run from; tests point it at a scratch repository. */
 root?:string;
 git?:GitRunner;
 /** Rewrites the timer units (personal:timers) after a promotion that changed their template. */
 timers?:(file:string)=>Promise<void>;
};
/** Runtime lockfiles: a change needs npm ci by hand before the promoted code can run. */
const runtimeLockfiles=new Set(['package-lock.json','upstream/cezar/package-lock.json']);
/** Sources of the upstream packages the gateway imports from their git-ignored `dist`: a change needs the upstream build by hand. */
const upstreamSource=/^upstream\/cezar\/packages\/(?!web\/|desktop\/)[^/]+\/src\//;
const panelSource=/^(?:web|upstream\/cezar\/packages\/web)\//;
/** How long a promotion waits for a scheduled run (watch, retention, backup, maintenance) already in progress to finish. */
const SCHEDULED_DRAIN_MS=15*60_000;
/** Sources of the timer units and of the gateway unit. */
const timerTemplates=new Set(['src/personal-timers.ts','src/personal-timers-cli.ts','scripts/personal-timers.mjs']);
const serviceTemplates=new Set(['scripts/personal-services.mjs','scripts/systemd-exec.mjs']);
const systemctl=async(args:string[])=>(await exec('systemctl',['--user',...args],{timeout:args[0]==='restart'?120_000:5_000})).stdout;

async function gatewayProperties(unit:string,properties:string,control:typeof systemctl){
 const output=await control(['show',unit,`--property=${properties}`]);
 return new Map(output.split('\n').filter(line=>line.includes('=')).map(line=>{
  const delimiter=line.indexOf('=');
  return [line.slice(0,delimiter),line.slice(delimiter+1)];
 }));
}

async function checkGatewayTarget(unit:string,file:string,control:typeof systemctl,root:string){
 const row=await gatewayProperties(unit,'LoadState,WorkingDirectory,ExecStart',control);
 const command=row.get('ExecStart')??'';
 const executable=/^\{ path=(.+?) ; argv\[\]=/.exec(command)?.[1];
 // systemctl show prints the argv for the loaded unit, including any drop-ins.
 const expected=`{ path=${executable} ; argv[]=${executable} --import tsx ${join(root,'src/server-main.ts')} serve ${file} ; ignore_errors=no ;`;
 if(row.get('LoadState')!=='loaded'||row.get('WorkingDirectory')!==root||!executable||!isAbsolute(executable)||!command.startsWith(expected))
  throw new Error('GATEWAY_TARGET_MISMATCH');
}

async function panelResponds(url:string){
 const response=await fetch(url,{redirect:'manual',signal:AbortSignal.timeout(5_000)});
 await response.body?.cancel();
 return response.status===200&&/^text\/html(?:;|$)/i.test(response.headers.get('content-type')??'');
}

async function waitForGateway(unit:string,deps:UpdateDeps){
 const now=deps.now??(()=>performance.now());
 const wait=deps.wait??sleep;
 const show=async()=>{
  const row=await gatewayProperties(unit,'LoadState,ActiveState,SubState,MainPID,NRestarts',deps.systemctl??systemctl);
  if(row.get('LoadState')!=='loaded'||row.get('NRestarts')!=='0'||
   row.get('ActiveState')==='failed'||row.get('SubState')==='auto-restart')throw new Error('GATEWAY_UNSTABLE');
  const pid=row.get('MainPID')??'';
  return row.get('ActiveState')==='active'&&row.get('SubState')==='running'&&/^[1-9][0-9]*$/.test(pid)?pid:undefined;
 };
 const deadline=now()+60_000;
 let pid:string|undefined,activeSince=0;
 while(now()<deadline){
  const current=await show();
  if(pid&&current!==pid)throw new Error('GATEWAY_UNSTABLE');
  if(!pid&&current){pid=current;activeSince=now();}
  if(pid&&now()-activeSince>=15_000){
   return async()=>{if(await show()!==pid)throw new Error('GATEWAY_UNSTABLE');};
  }
  await wait(1000);
 }
 throw new Error('GATEWAY_TIMEOUT');
}

async function stage(action:()=>Promise<unknown>,failure:string){
 try{await action();}catch{throw new Error(failure);}
}

/** `changed`: files that differ between the last promoted commit (or HEAD, before the first promotion) and the target, which
 * decide the unit rewrites; `first`: no promoted.json yet, so the units are rewritten anyway. */
type Promotion={previous:string;target:string;changed:string[];first:boolean};

const ask=(git:GitRunner,root:string,args:string[],failure:string)=>git(root,args).then(out=>out.trim(),()=>{throw new Error(failure);});
const trackedChanges=(git:GitRunner,root:string)=>ask(git,root,['--no-optional-locks','status','--porcelain','--untracked-files=no'],`Não foi possível ler o estado do checkout ${root}.`);

/** Refuses unless the live checkout is clean, its HEAD is the promoted commit (or --aceitar-head) and `ref` is a fast-forward of
 * it; a runtime lockfile or an upstream source change stops before anything moves. */
async function planPromotion(root:string,ref:string,file:string,git:GitRunner,promoted:string|undefined,acceptHead:boolean,timers:readonly string[]):Promise<Promotion>{
 if(await trackedChanges(git,root))throw new Error(`O checkout vivo ${root} tem alterações não commitadas. A instalação viva só avança por commit revisado: descarte ou leve as alterações para o worktree de integração e rode de novo.`);
 const previous=await ask(git,root,['rev-parse','--verify','HEAD^{commit}'],`Não foi possível ler o HEAD de ${root}.`);
 if(promoted&&previous!==promoted&&!acceptHead)throw new Error(`O HEAD do checkout vivo (${previous.slice(0,8)}) não é o commit promovido (${promoted.slice(0,8)}). Um commit feito no checkout vivo não é promovido em silêncio: confira-o e repita com --aceitar-head, ou volte o checkout ao commit promovido.`);
 const target=await ask(git,root,['rev-parse','--verify','--end-of-options',`${ref}^{commit}`],`O commit ou ramo ${ref} não existe em ${root}.`);
 await ask(git,root,['merge-base','--is-ancestor',previous,target],`${ref} (${target.slice(0,8)}) não é avanço rápido do HEAD do checkout vivo (${previous.slice(0,8)}). Integre no worktree de integração a partir dele e promova o resultado.`);
 const diff=(from:string)=>ask(git,root,['diff','--name-only',from,target],'Não foi possível comparar os dois commits.').then(out=>out.split('\n').filter(Boolean));
 const moving=await diff(previous);
 const locks=moving.filter(path=>runtimeLockfiles.has(path)),sources=moving.filter(path=>upstreamSource.test(path));
 if(locks.length||sources.length){
  const steps=[...(locks.length?['rode npm ci no checkout vivo (e npm --prefix upstream/cezar ci, se o lockfile do upstream mudou)']:[]),
   ...(sources.length?['rode o build do upstream (npm --prefix upstream/cezar run build:server), porque o gateway importa o dist']:[])];
  const what=[...locks,...(sources.length?[`fontes do upstream (${sources[0]}${sources.length>1?` e mais ${sources.length-1}`:''})`]:[])];
  throw new Error(`Entre ${previous.slice(0,8)} e ${target.slice(0,8)} mudaram ${what.join(', ')}. Nada foi movido. `
   +`Faça o backup (npm run personal:backup -- ${file}), pare os timers (systemctl --user stop ${timers.join(' ')}), avance à mão com git -C ${root} merge --ff-only ${target}, ${steps.join(' e ')}, e depois rode npm run personal:update -- ${file} --para ${target} --aceitar-head (o HEAD avançado à mão é esse mesmo commit).`);
 }
 // After a manual advance HEAD already is the target: what changed since the last promotion still decides the unit rewrites.
 const changed=promoted&&promoted!==previous?await diff(promoted).catch(()=>moving):moving;
 return {previous,target,changed,first:!promoted};
}

/** Waits until none of the scheduled oneshots is running; returns true, or the name of the one still running at the deadline. */
async function drainScheduled(services:readonly string[],control:typeof systemctl,deps:UpdateDeps):Promise<true|string>{
 const now=deps.now??(()=>performance.now()),wait=deps.wait??sleep;
 const deadline=now()+SCHEDULED_DRAIN_MS;
 for(;;){
  let busy:string|undefined;
  for(const item of services){
   const state=(await gatewayProperties(item,'ActiveState',control).catch(()=>new Map<string,string>())).get('ActiveState')??'unknown';
   if(['active','activating','deactivating','reloading'].includes(state)){busy=item;break;}
  }
  if(!busy)return true;
  if(now()>=deadline)return busy;
  await wait(5000);
 }
}

/** Only the timers enabled for this installation come back after a promotion; one the owner disabled stays off. */
async function enabledTimers(timers:readonly string[],control:typeof systemctl){
 const enabled:string[]=[];
 for(const timer of timers)
  if((await gatewayProperties(timer,'UnitFileState',control).catch(()=>new Map<string,string>())).get('UnitFileState')==='enabled')enabled.push(timer);
 return enabled;
}

export async function runPersonalUpdate(argv:string[],deps:UpdateDeps={}){
 const acceptHead=argv.includes('--aceitar-head');
 const rest=argv.filter(arg=>arg!=='--aceitar-head');
 const at=rest.indexOf('--para');
 const ref=at<0?undefined:rest[at+1];
 if((at>=0&&(!ref||ref.startsWith('-')))||(acceptHead&&at<0))throw new Error(usage);
 const args=at<0?rest:[...rest.slice(0,at),...rest.slice(at+2)];
 const [installation,name]=args;
 if(!installation||installation.startsWith('-')||args.length>2||(name!==undefined&&(!name||name.startsWith('-'))))throw new Error(usage);
 const checkout=deps.root??root;
 const git=deps.git??runGit;
 const file=resolve(installation);
 const config=await loadInstallation(file).catch(()=>{throw new Error('Instalação inválida. Confira o caminho, o JSON e as permissões do arquivo.');});
 if(config.activation!=='personal')throw new Error('A atualização exige uma instalação pessoal.');
 const service=name?.replace(/[^A-Za-z0-9_-]/g,'-')??personalServiceName(file);
 const unit=`agent-control-gateway-${service}.service`;
 const journal=`journalctl --user -u ${unit} -n 80`;
 const control=deps.systemctl??systemctl;
 const checkTarget=()=>stage(()=>checkGatewayTarget(unit,file,control,checkout),
  `Não foi possível confirmar a unidade ${unit} para este checkout e arquivo de instalação. Confira systemctl --user cat ${unit} e o nome usado em personal:services.`);
 await checkTarget();
 const promoted=(await readPromoted(config.dataDirectory))?.commit;
 const timerPlan=personalTimerUnits({name:personalServiceName(file),root:checkout,installationFile:file,execPath:process.execPath});
 const timers=timerPlan.enable,scheduled=timerPlan.remove.filter(item=>item.endsWith('.service'));
 if(ref===undefined&&promoted){
  // Without --para only the promoted code is re-applied: a moved or edited live checkout is not blessed silently.
  const head=await ask(git,checkout,['rev-parse','--verify','HEAD^{commit}'],`Não foi possível ler o HEAD de ${checkout}.`);
  const dirty=await trackedChanges(git,checkout);
  if(head!==promoted||dirty)throw new Error(`O checkout vivo (${head.slice(0,8)}${dirty?' com alterações':''}) difere do commit promovido (${promoted.slice(0,8)}). Sem --para a atualização só reaplica o código promovido: promova com npm run personal:update -- ${file} --para <commit>, ou volte o checkout ao commit promovido.`);
 }
 const promotion=ref===undefined?undefined:await planPromotion(checkout,ref,file,git,promoted,acceptHead,timers);
 await stage(()=> (deps.backup??(path=>run('npm',['run','personal:backup','--',path],checkout)))(file),
  'Backup ou restore-check falhou. Confira o diagnóstico acima, o destino do backup e o acesso ao banco, depois rode personal:update novamente.');
 const moved=promotion!==undefined&&promotion.previous!==promotion.target;
 const startTimers=`systemctl --user start ${timers.join(' ')}`;
 if(moved){
  // The timers start fresh processes from the checkout's files: none may run between the fast-forward and the migrated restart.
  await stage(()=>control(['stop',...timers]),`Não foi possível parar os timers da instalação; nada foi movido. Confira systemctl --user list-timers e, se algum ficou parado, rode ${startTimers}.`);
  const drained=await drainScheduled(scheduled,control,deps);
  if(drained!==true){
   await control(['start',...await enabledTimers(timers,control)]).catch(()=>{/* the message says how */});
   throw new Error(`O serviço agendado ${drained} ainda roda depois de ${SCHEDULED_DRAIN_MS/60_000} min; nada foi movido e os timers foram religados (confira com systemctl --user list-timers). Espere ele terminar e rode de novo.`);
  }
  // Stays on its branch: only a fast-forward, checked above.
  await stage(()=>git(checkout,['merge','--ff-only','--end-of-options',promotion.target]),
   `O avanço rápido de ${checkout} para ${promotion.target.slice(0,8)} falhou e os timers estão parados. Confira git -C ${checkout} status e religue os timers com ${startTimers}.`);
 }
 const recovery=moved?` O checkout já está em ${promotion.target.slice(0,8)}; para voltar ao código anterior rode git -C ${checkout} reset --hard ${promotion.previous} (decisão do gerente). ${config.dataDirectory}/promoted.json não foi gravado. Os timers ficaram parados: religue-os com ${startTimers} só quando o gateway rodar o código certo.`:'';
 const changed=promotion?.changed??[];
 const filter=`agent-control-docker-filter-${service}.service`;
 const gatewayFailure=`O gateway não ficou estável após a migração. Rode ${journal}, corrija a falha e confira a unidade antes de usar o painel.`;
 const url=`http://${config.http.listen}:${config.http.port}/`;
 try{
  await stage(()=> (deps.initialize??(path=>run(process.execPath,['--import','tsx','src/server-main.ts','initialize',path],checkout)))(file),
   'Initialize falhou. Confira o erro da migração e o acesso ao banco. O backup foi conferido. Corrija a causa antes de tentar novamente.');
  await checkTarget();
  // The gateway reaches Docker only through the filter (Requires=): new filter code needs its own restart.
  if(changed.includes('src/docker-filter.ts'))await stage(()=>control(['restart',filter]),
   `O reinício do filtro do Docker (${filter}) falhou após a migração. Rode journalctl --user -u ${filter} -n 80.`);
  // Right after systemd hit StartLimitBurst a plain restart is refused; clearing the failed state also zeroes NRestarts.
  await control(['reset-failed',unit]).catch(()=>{/* not failed: nothing to clear */});
  await stage(()=>control(['restart',unit]),
   `O reinício de ${unit} falhou após a migração. Confira a unidade instalada e rode ${journal}.`);
  const checkStable=await waitForGateway(unit,deps).catch(()=>{throw new Error(gatewayFailure);});
  await stage(async()=>{
   if(!await (deps.panel??panelResponds)(url))throw new Error('PANEL_UNAVAILABLE');
  },`O painel não serviu HTML em ${url}. Confira o build do painel e rode ${journal}.`);
  await stage(checkStable,gatewayFailure);
 }catch(error){throw new Error((error as Error).message+recovery);}
 if(!promotion)return `Atualização concluída. Gateway estável e painel disponível em ${url}.`;
 const notes:string[]=[];
 if(promotion.first||changed.some(path=>timerTemplates.has(path)))await stage(()=> (deps.timers??(path=>run(process.execPath,['scripts/personal-timers.mjs',path],checkout)))(file),
  `O gateway foi promovido, mas a regravação dos timers falhou e eles podem estar parados. Rode npm run personal:timers -- ${file}.`);
 else notes.push('timers sem mudança');
 const enabled=await enabledTimers(timers,control);
 if(enabled.length)await stage(()=>control(['start',...enabled]),`O gateway foi promovido, mas os timers não religaram. Rode ${startTimers}.`);
 if(promotion.first||changed.some(path=>serviceTemplates.has(path)))notes.push(`${promotion.first?'primeira promoção':'o modelo da unidade do gateway mudou'}: rode npm run personal:services -- ${file}${name?` ${name}`:''}`);
 if(changed.some(path=>panelSource.test(path)))notes.push('o painel mudou: construa com npm run personal:painel (primeiro numa pasta temporária)');
 await stage(()=>writePromoted(config.dataDirectory,promotion.target,new Date()),
  `O gateway foi promovido, mas ${config.dataDirectory}/promoted.json não foi gravado; o vigia vai avisar até a próxima atualização.`);
 return `Atualização concluída em ${promotion.target.slice(0,8)} (antes ${promotion.previous.slice(0,8)}). Gateway estável e painel disponível em ${url}.${notes.length?` ${notes.join('; ')}.`:''}`;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 runPersonalUpdate(process.argv.slice(2)).then(console.log,error=>{
  console.error(error instanceof Error?error.message:'A atualização falhou.');
  process.exitCode=1;
 });
}
