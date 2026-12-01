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
 /** Progress lines while the promotion runs (stderr by default, so the outcome stays the last stdout line). */
 log?:(line:string)=>void;
 /** Installs the handler for SIGINT, SIGTERM and SIGHUP while the timers are stopped; returns its removal. */
 onSignal?:(handler:()=>void)=>()=>void;
 /** Ends the process after a signal (process.exit by default). */
 exit?:(code:number)=>void;
 /** Exams in progress on this installation (personal:status); a promotion does not start under one. */
 examsRunning?:(file:string)=>Promise<string[]>;
 /** Verification rounds: paused (PROMOCAO) before the backup, drained, and resumed once the new gateway is stable. */
 rounds?:PromotionRounds;
};
export type PromotionRounds={
 /** Writes the promotion marker (the round driver launches nothing) and pauses the open rounds; returns their ids. */
 pause:()=>Promise<string[]>;
 /** Round steps whose module child still runs. */
 running:()=>Promise<string[]>;
 /** Removes the marker; with `resume`, resumes the rounds the promotion paused (and, when `promoted`, any earlier PROMOCAO-paused rounds whose project is not human-paused). */
 release:(ids:readonly string[],resume:boolean,promoted?:boolean)=>Promise<void>;
};
function defaultRounds(config:Pick<import('./installation.ts').Installation,'databaseUrl'|'dataDirectory'|'installationAuthority'>,log:(line:string)=>void):PromotionRounds{
 const withPool=async<T>(body:(pool:import('pg').Pool)=>Promise<T>)=>{
  const {Ledger}=await import('./ledger.ts');
  const ledger=new Ledger(config.databaseUrl,config.installationAuthority?.token);
  try{return await body(ledger.pool);}finally{await ledger.close();}
 };
 const marker=async()=>(await import('./verification-round-driver.ts')).roundPromotionMarker(config.dataDirectory);
 return {
  async pause(){
   const {writeFile}=await import('node:fs/promises');
   await writeFile(await marker(),JSON.stringify({since:new Date().toISOString(),pid:process.pid})+'\n',{mode:0o600});
   return withPool(async pool=>(await import('./verification-round.ts')).pauseRoundsForPromotion(pool));
  },
  running:()=>withPool(async pool=>(await import('./verification-round.ts')).runningRoundSteps(pool)),
  async release(ids,resume,promoted=false){
   if(resume){
    const outcome=await withPool(async pool=>(await import('./verification-round.ts')).resumeRoundsAfterPromotion(pool,ids,{includeAllPromotionPaused:promoted}));
    if(outcome.keptPaused.length)log(`Rodadas em PROMOCAO mantidas pausadas porque o projeto está pausado pelo titular: ${outcome.keptPaused.join(', ')}.`);
   }
   const {rm}=await import('node:fs/promises');
   await rm(await marker(),{force:true});
  },
 };
}
const signals=['SIGINT','SIGTERM','SIGHUP'] as const;
const defaultOnSignal=(handler:()=>void)=>{
 for(const signal of signals)process.on(signal,handler);
 return ()=>{for(const signal of signals)process.off(signal,handler);};
};
async function defaultExamsRunning(file:string){
 const {runPersonalStatus}=await import('./personal-status-cli.ts');
 return (await runPersonalStatus([file])).rows.filter(row=>row.state==='em-andamento').map(row=>`${row.module} em ${row.projectLabel}`);
}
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

/** Right after the restart the gateway warms the managers and reconciles, so one probe can time out while the panel
 * answers seconds later. Probes again for about a minute, with short pauses. */
async function panelServes(url:string,deps:UpdateDeps){
 const now=deps.now??(()=>performance.now());
 const wait=deps.wait??sleep;
 const probe=deps.panel??panelResponds;
 const deadline=now()+60_000;
 for(;;){
  if(await probe(url).catch(()=>false/* a failed or timed-out probe is one more try, not an error */))return true;
  if(now()>=deadline)return false;
  await wait(2000);
 }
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

/** `changed`: files that differ between the baseline (the last promoted commit, `--desde`, or HEAD when the checkout moves) and the
 * target, which decide the unit rewrites; `first`: no promoted.json yet, so the units are rewritten anyway; `notes`: what the
 * operator must confirm or inspect because the checkout did not move. */
type Promotion={previous:string;target:string;changed:string[];first:boolean;notes:string[]};

const ask=(git:GitRunner,root:string,args:string[],failure:string)=>git(root,args).then(out=>out.trim(),()=>{throw new Error(failure);});
const trackedChanges=(git:GitRunner,root:string)=>ask(git,root,['--no-optional-locks','status','--porcelain','--untracked-files=no'],`Não foi possível ler o estado do checkout ${root}.`);
const inspected=['package-lock.json','upstream/cezar/package-lock.json','upstream/cezar/packages','src/docker-filter.ts','web'];

/** Refuses unless the live checkout is clean, its HEAD is the promoted commit (or --aceitar-head) and `ref` is a fast-forward of
 * it; a runtime lockfile or an upstream source change stops before anything moves. */
async function planPromotion(root:string,ref:string,file:string,git:GitRunner,promoted:string|undefined,acceptHead:boolean,timers:readonly string[],since:string|undefined):Promise<Promotion>{
 if(await trackedChanges(git,root))throw new Error(`O checkout vivo ${root} tem alterações não commitadas. A instalação viva só avança por commit revisado: descarte ou leve as alterações para o worktree de integração e rode de novo.`);
 const previous=await ask(git,root,['rev-parse','--verify','HEAD^{commit}'],`Não foi possível ler o HEAD de ${root}.`);
 if(promoted&&previous!==promoted&&!acceptHead)throw new Error(`O HEAD do checkout vivo (${previous.slice(0,8)}) não é o commit promovido (${promoted.slice(0,8)}). Um commit feito no checkout vivo não é promovido em silêncio: confira-o e repita com --aceitar-head, ou volte o checkout ao commit promovido.`);
 const target=await ask(git,root,['rev-parse','--verify','--end-of-options',`${ref}^{commit}`],`O commit ou ramo ${ref} não existe em ${root}.`);
 await ask(git,root,['merge-base','--is-ancestor',previous,target],`${ref} (${target.slice(0,8)}) não é avanço rápido do HEAD do checkout vivo (${previous.slice(0,8)}). Integre no worktree de integração a partir dele e promova o resultado.`);
 const diff=(from:string)=>ask(git,root,['diff','--name-only',from,target],'Não foi possível comparar os dois commits.').then(out=>out.split('\n').filter(Boolean));
 const moves=previous!==target;
 let baseline:string|undefined;
 if(since!==undefined){
  if(moves)throw new Error(`--desde só vale quando o checkout vivo já está em ${ref}: a base de um avanço é o próprio HEAD (${previous.slice(0,8)}).`);
  baseline=await ask(git,root,['rev-parse','--verify','--end-of-options',`${since}^{commit}`],`O commit ${since} de --desde não existe em ${root}.`);
  await ask(git,root,['merge-base','--is-ancestor',baseline,target],`O commit ${since} de --desde não é ancestral de ${target.slice(0,8)}.`);
 }
 const moving=await diff(moves?previous:baseline??promoted??previous);
 const locks=moving.filter(path=>runtimeLockfiles.has(path)),sources=moving.filter(path=>upstreamSource.test(path));
 const notes:string[]=[];
 if(locks.length||sources.length){
  const steps=[...(locks.length?['rode npm ci no checkout vivo (e npm --prefix upstream/cezar ci, se o lockfile do upstream mudou)']:[]),
   ...(sources.length?['rode o build do upstream (npm --prefix upstream/cezar run build:server), porque o gateway importa o dist']:[])];
  const what=[...locks,...(sources.length?[`fontes do upstream (${sources[0]}${sources.length>1?` e mais ${sources.length-1}`:''})`]:[])];
  // Already at the target (advanced by hand): the manual steps were the operator's; say what they had to cover.
  if(!moves)notes.push(`desde ${(baseline??promoted??previous).slice(0,8)} mudaram ${what.join(', ')}: confirme que já fez: ${steps.join(' e ')}`);
  else throw new Error(`Entre ${previous.slice(0,8)} e ${target.slice(0,8)} mudaram ${what.join(', ')}. Nada foi movido. `
   +`Faça o backup (npm run personal:backup -- ${file}), pare os timers (systemctl --user stop ${timers.join(' ')}), avance à mão com git -C ${root} merge --ff-only ${target}, ${steps.join(' e ')}, e depois rode npm run personal:update -- ${file} --para ${target} --aceitar-head --desde ${previous} (o HEAD avançado à mão é esse mesmo commit).`);
 }
 // After a manual advance HEAD already is the target: what changed since the baseline still decides the unit rewrites.
 const from=baseline??(promoted&&promoted!==previous?promoted:undefined);
 const changed=from?await diff(from).catch(()=>moving):moving;
 if(!moves&&!baseline&&!promoted)notes.push(`o checkout já estava em ${target.slice(0,8)} e não há commit promovido nem --desde: as conferências de lockfile, fontes do upstream, filtro do Docker e painel não foram feitas. `
  +`Confira com git -C ${root} diff --name-only <antes> HEAD -- ${inspected.join(' ')} ou repita com --desde <antes>`);
 return {previous,target,changed,first:!promoted,notes};
}

/** Waits until none of the scheduled oneshots is running; returns true, or the name of the one still running at the deadline.
 * Says which one it waits for at least once a minute. */
async function drainScheduled(services:readonly string[],control:typeof systemctl,deps:UpdateDeps,log:(line:string)=>void):Promise<true|string>{
 const now=deps.now??(()=>performance.now()),wait=deps.wait??sleep;
 const start=now(),deadline=start+SCHEDULED_DRAIN_MS;
 let said=-Infinity;
 for(;;){
  let busy:string|undefined;
  for(const item of services){
   const state=(await gatewayProperties(item,'ActiveState',control).catch(()=>new Map<string,string>())).get('ActiveState')??'unknown';
   if(['active','activating','deactivating','reloading'].includes(state)){busy=item;break;}
  }
  if(!busy)return true;
  if(now()>=deadline)return busy;
  if(now()-said>=60_000){said=now();log(`Esperando ${busy} terminar (${Math.floor((now()-start)/60_000)} de ${SCHEDULED_DRAIN_MS/60_000} min).`);}
  await wait(5000);
 }
}

async function timerStates(timers:readonly string[],control:typeof systemctl){
 const states=new Map<string,{loaded:boolean;enabled:boolean}>();
 for(const timer of timers){
  const row=await gatewayProperties(timer,'LoadState,UnitFileState',control).catch(()=>new Map<string,string>());
  states.set(timer,{loaded:row.get('LoadState')==='loaded',enabled:row.get('UnitFileState')==='enabled'});
 }
 return states;
}

/** Only the timers enabled for this installation come back after a promotion; one the owner disabled stays off. */
async function enabledTimers(timers:readonly string[],control:typeof systemctl){
 return [...(await timerStates(timers,control))].filter(([,state])=>state.enabled).map(([timer])=>timer);
}

export async function runPersonalUpdate(argv:string[],deps:UpdateDeps={}){
 const acceptHead=argv.includes('--aceitar-head');
 let rest=argv.filter(arg=>arg!=='--aceitar-head');
 const take=(flag:string)=>{
  const at=rest.indexOf(flag);if(at<0)return undefined;
  const value=rest[at+1];
  if(!value||value.startsWith('-'))throw new Error(usage);
  rest=[...rest.slice(0,at),...rest.slice(at+2)];
  return value;
 };
 const ref=take('--para'),since=take('--desde');
 if((acceptHead||since!==undefined)&&ref===undefined)throw new Error(usage);
 const args=rest;
 const [installation,name]=args;
 if(!installation||installation.startsWith('-')||args.length>2||(name!==undefined&&(!name||name.startsWith('-'))))throw new Error(usage);
 const checkout=deps.root??root;
 const git=deps.git??runGit;
 const log=deps.log??(line=>console.error(line));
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
 const promotion=ref===undefined?undefined:await planPromotion(checkout,ref,file,git,promoted,acceptHead,timers,since);
 const rounds=deps.rounds??defaultRounds(config,log);
 let pausedRounds:string[]=[],roundsHeld=false;
 const roundsNote=()=>pausedRounds.length?` As rodadas de verificação (${pausedRounds.length}) ficaram pausadas (PROMOCAO): retome cada uma com npm run personal:rodada -- ${file} <projeto> retomar quando o gateway rodar o código certo.`:'';
 if(promotion){
  // The rounds stop launching and finish what runs before anything moves: no module child may cross the switch.
  try{pausedRounds=await rounds.pause();roundsHeld=true;}
  catch{log('Não foi possível pausar as rodadas de verificação (banco indisponível?); a conferência de exames abaixo continua valendo.');}
  if(roundsHeld){
   const now=deps.now??(()=>performance.now()),wait=deps.wait??sleep;
   const start=now();let said=-Infinity;
   for(;;){
    const busy=await rounds.running().catch(()=>[] as string[]);
    if(!busy.length)break;
    if(now()-start>=SCHEDULED_DRAIN_MS){
     await rounds.release(pausedRounds,true,false).catch(()=>{/* the message says how */});
     throw new Error(`Há etapa de rodada de verificação em andamento depois de ${SCHEDULED_DRAIN_MS/60_000} min (${busy.join('; ')}). Nada foi movido e as rodadas foram retomadas. Promova depois que ela terminar (npm run personal:rodada -- ${file} <projeto> status).`);
    }
    if(now()-said>=60_000){said=now();log(`Esperando a etapa da rodada de verificação terminar: ${busy.join('; ')} (${Math.floor((now()-start)/60_000)} de ${SCHEDULED_DRAIN_MS/60_000} min).`);}
    await wait(5000);
   }
  }
  // The old gateway keeps serving until its restart; an exam running across the switch would mix code and schema.
  const exams=await (deps.examsRunning??defaultExamsRunning)(file).catch(()=>[] as string[]);
  if(exams.length){
   if(roundsHeld)await rounds.release(pausedRounds,true,false).catch(()=>{/* best effort; the rounds resume by hand otherwise */});
   throw new Error(`Há exame em andamento (${exams.join('; ')}). Nada foi movido. Espere com npm run personal:status -- ${file} --esperar e promova depois.`);
  }
  for(const note of promotion.notes)log(`Atenção: ${note}.`);
 }
 try{
  const done=await promote();
  if(roundsHeld)await rounds.release(pausedRounds,true,true).catch(()=>{log(`O gateway foi promovido, mas as rodadas de verificação não foram retomadas: rode npm run personal:rodada -- ${file} <projeto> retomar.`);});
  return done;
 }catch(error){
  // A failed promotion leaves the rounds paused (the marker goes, so a resumed round can run again on the right code).
  if(roundsHeld)await rounds.release(pausedRounds,false,false).catch(()=>{/* the marker stays: personal:rodada retomar and removing it by hand */});
  const message=error instanceof Error?error.message:'A atualização falhou.';
  throw new Error(message+roundsNote());
 }
 async function promote(){
 // Before any rewrite: a timer the owner disabled stays disabled.
 const before=promotion?await timerStates(timers,control):new Map<string,{loaded:boolean;enabled:boolean}>();
 await stage(()=> (deps.backup??(path=>run('npm',['run','personal:backup','--',path],checkout)))(file),
  'Backup ou restore-check falhou. Confira o diagnóstico acima, o destino do backup e o acesso ao banco, depois rode personal:update novamente.');
 const moved=promotion!==undefined&&promotion.previous!==promotion.target;
 const startTimers=`systemctl --user start ${timers.join(' ')}`;
 const retry=promotion?` Para repetir: npm run personal:update -- ${file}${name?` ${name}`:''} --para ${promotion.target} --aceitar-head${moved?` --desde ${promotion.previous}`:''}.`:'';
 let fastForwarded=false,filterRestarted=false;
 const filter=`agent-control-docker-filter-${service}.service`;
 const recovery=()=>!promotion?'':(fastForwarded
  ?` O checkout já está em ${promotion.target.slice(0,8)}; para voltar ao código anterior rode git -C ${checkout} reset --hard ${promotion.previous} (decisão do gerente).`
  :'')+` ${config.dataDirectory}/promoted.json não foi gravado.`
  +(filterRestarted?` O filtro do Docker (${filter}) já roda o código novo: depois de voltar o checkout, reinicie-o com systemctl --user restart ${filter}.`:'')
  +(moved?` Os timers ficaram parados: religue-os com ${startTimers} só quando o gateway rodar o código certo.`:` Se os timers foram parados à mão, religue-os com ${startTimers} só quando o gateway rodar o código certo.`)
  +retry;
 let removeSignal:(()=>void)|undefined;
 try{
  if(moved){
   const loaded=timers.filter(timer=>before.get(timer)?.loaded);
   log(`Timers da instalação parados durante a promoção. Se ela for interrompida, religue-os com: ${startTimers}`);
   // Leaves with the timers as they were before the fast-forward, or with the way back after it.
   removeSignal=(deps.onSignal??defaultOnSignal)(()=>{
    void (async()=>{
     if(!fastForwarded){
      await control(['start',...timers.filter(timer=>before.get(timer)?.enabled)]).catch(()=>{/* the line below says how */});
      log(`Promoção interrompida antes do avanço: nada foi movido e os timers habilitados foram religados (confira com systemctl --user list-timers; se faltar algum: ${startTimers}).`);
     }else log(`Promoção interrompida depois do avanço.${recovery()}`);
     (deps.exit??(code=>process.exit(code)))(1);
    })();
   });
   // The timers start fresh processes from the checkout's files: none may run between the fast-forward and the migrated restart.
   // A timer that is not loaded is already stopped.
   if(loaded.length)await stage(()=>control(['stop',...loaded]),`Não foi possível parar os timers da instalação; nada foi movido. Confira systemctl --user list-timers e, se algum ficou parado, rode ${startTimers}.`);
   const drained=await drainScheduled(scheduled,control,deps,log);
   if(drained!==true){
    await control(['start',...timers.filter(timer=>before.get(timer)?.enabled)]).catch(()=>{/* the message says how */});
    throw new Error(`O serviço agendado ${drained} ainda roda depois de ${SCHEDULED_DRAIN_MS/60_000} min; nada foi movido e os timers foram religados (confira com systemctl --user list-timers). Espere ele terminar e rode de novo.`);
   }
   // Stays on its branch: only a fast-forward, checked above.
   await stage(()=>git(checkout,['merge','--ff-only','--end-of-options',promotion.target]),
    `O avanço rápido de ${checkout} para ${promotion.target.slice(0,8)} falhou e os timers estão parados. Confira git -C ${checkout} status e religue os timers com ${startTimers}.`);
   fastForwarded=true;
  }
  const changed=promotion?.changed??[];
  const gatewayFailure=`O gateway não ficou estável após a migração. Rode ${journal}, corrija a falha e confira a unidade antes de usar o painel.`;
  const url=`http://${config.http.listen}:${config.http.port}/`;
  try{
   await stage(()=> (deps.initialize??(path=>run(process.execPath,['--import','tsx','src/server-main.ts','initialize',path],checkout)))(file),
    'Initialize falhou. Confira o erro da migração e o acesso ao banco. O backup foi conferido. Corrija a causa antes de tentar novamente.');
   await checkTarget();
   // The gateway reaches Docker only through the filter (Requires=): new filter code needs its own restart.
   if(changed.includes('src/docker-filter.ts')){
    filterRestarted=true;
    await stage(()=>control(['restart',filter]),`O reinício do filtro do Docker (${filter}) falhou após a migração. Rode journalctl --user -u ${filter} -n 80.`);
   }
   // Right after systemd hit StartLimitBurst a plain restart is refused; clearing the failed state also zeroes NRestarts.
   await control(['reset-failed',unit]).catch(()=>{/* not failed: nothing to clear */});
   await stage(()=>control(['restart',unit]),
    `O reinício de ${unit} falhou após a migração. Confira a unidade instalada e rode ${journal}.`);
   const checkStable=await waitForGateway(unit,deps).catch(()=>{throw new Error(gatewayFailure);});
   await stage(async()=>{
    if(!await panelServes(url,deps))throw new Error('PANEL_UNAVAILABLE');
   },`O painel não serviu HTML em ${url}. Confira o build do painel e rode ${journal}.`);
   await stage(checkStable,gatewayFailure);
  }catch(error){throw new Error((error as Error).message+recovery());}
  if(!promotion)return `Atualização concluída. Gateway estável e painel disponível em ${url}.`;
  removeSignal?.();removeSignal=undefined;
  const notes:string[]=[...promotion.notes];
  if(promotion.first||changed.some(path=>timerTemplates.has(path))){
   await stage(()=> (deps.timers??(path=>run(process.execPath,['scripts/personal-timers.mjs',path],checkout)))(file),
    `O gateway foi promovido, mas a regravação dos timers falhou e eles podem estar parados. Rode npm run personal:timers -- ${file}.`);
   // personal:timers enables every timer: one that was installed but disabled goes back to disabled.
   const disabled=timers.filter(timer=>before.get(timer)?.loaded&&!before.get(timer)?.enabled);
   if(disabled.length)await stage(()=>control(['disable','--now',...disabled]),
    `O gateway foi promovido, mas os timers que estavam desabilitados (${disabled.join(' ')}) ficaram habilitados. Rode systemctl --user disable --now ${disabled.join(' ')}.`);
  }else notes.push('timers sem mudança');
  const enabled=await enabledTimers(timers,control);
  if(enabled.length)await stage(()=>control(['start',...enabled]),`O gateway foi promovido, mas os timers não religaram. Rode ${startTimers}.`);
  if(promotion.first||changed.some(path=>serviceTemplates.has(path)))notes.push(`${promotion.first?'primeira promoção':'o modelo da unidade do gateway mudou'}: rode npm run personal:services -- ${file}${name?` ${name}`:''}`);
  if(changed.some(path=>panelSource.test(path)))notes.push('o painel mudou: construa com npm run personal:painel (primeiro numa pasta temporária)');
  await stage(()=>writePromoted(config.dataDirectory,promotion.target,new Date()),
   `O gateway foi promovido, mas ${config.dataDirectory}/promoted.json não foi gravado; o vigia vai avisar até a próxima atualização.`);
  return `Atualização concluída em ${promotion.target.slice(0,8)} (antes ${promotion.previous.slice(0,8)}). Gateway estável e painel disponível em ${url}.${notes.length?` ${notes.join('; ')}.`:''}`;
 }finally{removeSignal?.();}
 }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 runPersonalUpdate(process.argv.slice(2)).then(console.log,error=>{
  console.error(error instanceof Error?error.message:'A atualização falhou.');
  process.exitCode=1;
 });
}
