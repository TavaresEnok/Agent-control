import {execFile,spawn} from 'node:child_process';
import {isAbsolute,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {promisify} from 'node:util';
import {loadInstallation} from './installation.ts';
import {personalServiceName} from './personal-watch.ts';
import {runGit,writePromoted,type GitRunner} from './personal-promoted.ts';

const root=resolve(fileURLToPath(new URL('..',import.meta.url)));
const exec=promisify(execFile);
const usage='Uso: npm run personal:update -- <instalação.json> [nome-do-serviço] [--para <commit-ou-ramo>]';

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
/** A change here needs npm ci (and the upstream build) by hand before the promoted code can run. */
const lockfile=/^(?:upstream\/.+\/)?package-lock\.json$/;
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

type Promotion={previous:string;target:string;changed:string[]};

/** Refuses unless the live checkout is clean and `ref` is a fast-forward of its HEAD; a lockfile change stops before anything moves. */
async function planPromotion(root:string,ref:string,file:string,git:GitRunner):Promise<Promotion>{
 const ask=(args:string[],failure:string)=>git(root,args).then(out=>out.trim(),()=>{throw new Error(failure);});
 const dirty=await ask(['status','--porcelain','--untracked-files=no'],`Não foi possível ler o estado do checkout ${root}.`);
 if(dirty)throw new Error(`O checkout vivo ${root} tem alterações não commitadas. A instalação viva só avança por commit revisado: descarte ou leve as alterações para o worktree de integração e rode de novo.`);
 const previous=await ask(['rev-parse','--verify','HEAD^{commit}'],`Não foi possível ler o HEAD de ${root}.`);
 const target=await ask(['rev-parse','--verify','--end-of-options',`${ref}^{commit}`],`O commit ou ramo ${ref} não existe em ${root}.`);
 await ask(['merge-base','--is-ancestor',previous,target],`${ref} (${target.slice(0,8)}) não é avanço rápido do commit promovido ${previous.slice(0,8)}. Integre no worktree de integração a partir dele e promova o resultado.`);
 const changed=(await ask(['diff','--name-only',previous,target],'Não foi possível comparar os dois commits.')).split('\n').filter(Boolean);
 const locks=changed.filter(path=>lockfile.test(path));
 if(locks.length)throw new Error(`Dependências mudaram entre ${previous.slice(0,8)} e ${target.slice(0,8)} (${locks.join(', ')}). Nada foi movido. Faça o backup, avance à mão com git -C ${root} merge --ff-only ${target}, rode npm ci (e o build do upstream) no checkout vivo e depois npm run personal:update -- ${file} --para ${target}.`);
 return {previous,target,changed};
}

export async function runPersonalUpdate(argv:string[],deps:UpdateDeps={}){
 const at=argv.indexOf('--para');
 const ref=at<0?undefined:argv[at+1];
 if(at>=0&&(!ref||ref.startsWith('-')))throw new Error(usage);
 const args=at<0?argv:[...argv.slice(0,at),...argv.slice(at+2)];
 const [installation,name]=args;
 if(!installation||installation.startsWith('-')||args.length>2||(name!==undefined&&(!name||name.startsWith('-'))))throw new Error(usage);
 const checkout=deps.root??root;
 const git=deps.git??runGit;
 const file=resolve(installation);
 const config=await loadInstallation(file).catch(()=>{throw new Error('Instalação inválida. Confira o caminho, o JSON e as permissões do arquivo.');});
 if(config.activation!=='personal')throw new Error('A atualização exige uma instalação pessoal.');
 const unit=`agent-control-gateway-${name?.replace(/[^A-Za-z0-9_-]/g,'-')??personalServiceName(file)}.service`;
 const journal=`journalctl --user -u ${unit} -n 80`;
 const control=deps.systemctl??systemctl;
 const checkTarget=()=>stage(()=>checkGatewayTarget(unit,file,control,checkout),
  `Não foi possível confirmar a unidade ${unit} para este checkout e arquivo de instalação. Confira systemctl --user cat ${unit} e o nome usado em personal:services.`);
 await checkTarget();
 const promotion=ref===undefined?undefined:await planPromotion(checkout,ref,file,git);
 await stage(()=> (deps.backup??(path=>run('npm',['run','personal:backup','--',path],checkout)))(file),
  'Backup ou restore-check falhou. Confira o diagnóstico acima, o destino do backup e o acesso ao banco, depois rode personal:update novamente.');
 const moved=promotion!==undefined&&promotion.previous!==promotion.target;
 // Stays on its branch: only a fast-forward, checked above.
 if(moved)await stage(()=>git(checkout,['merge','--ff-only','--end-of-options',promotion.target]),
  `O avanço rápido de ${checkout} para ${promotion.target.slice(0,8)} falhou. Confira git -C ${checkout} status.`);
 const goBack=moved?` O checkout já está em ${promotion.target.slice(0,8)}; para voltar ao código anterior rode git -C ${checkout} reset --hard ${promotion.previous} (decisão do gerente).`:'';
 await stage(()=> (deps.initialize??(path=>run(process.execPath,['--import','tsx','src/server-main.ts','initialize',path],checkout)))(file),
  'Initialize falhou. Confira o erro da migração e o acesso ao banco. O backup foi conferido. Corrija a causa antes de tentar novamente.'+goBack);
 await checkTarget();
 // Right after systemd hit StartLimitBurst a plain restart is refused; clearing the failed state also zeroes NRestarts.
 await control(['reset-failed',unit]).catch(()=>{/* not failed: nothing to clear */});
 await stage(()=>control(['restart',unit]),
  `O reinício de ${unit} falhou após a migração. Confira a unidade instalada e rode ${journal}.`);
 const gatewayFailure=`O gateway não ficou estável após a migração. Rode ${journal}, corrija a falha e confira a unidade antes de usar o painel.`;
 const checkStable=await waitForGateway(unit,deps).catch(()=>{throw new Error(gatewayFailure);});
 const url=`http://${config.http.listen}:${config.http.port}/`;
 await stage(async()=>{
  if(!await (deps.panel??panelResponds)(url))throw new Error('PANEL_UNAVAILABLE');
 },`O painel não serviu HTML em ${url}. Confira o build do painel e rode ${journal}.`);
 await stage(checkStable,gatewayFailure);
 if(!promotion)return `Atualização concluída. Gateway estável e painel disponível em ${url}.`;
 const notes:string[]=[];
 if(promotion.changed.some(path=>timerTemplates.has(path)))await stage(()=> (deps.timers??(path=>run(process.execPath,['scripts/personal-timers.mjs',path],checkout)))(file),
  `O gateway foi promovido, mas a regravação dos timers falhou. Rode npm run personal:timers -- ${file}.`);
 else notes.push('timers sem mudança');
 if(promotion.changed.some(path=>serviceTemplates.has(path)))notes.push(`o modelo da unidade do gateway mudou: rode npm run personal:services -- ${file}${name?` ${name}`:''}`);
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
