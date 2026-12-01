import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import {test,type TestContext} from 'node:test';
import {fileURLToPath} from 'node:url';
import {writePromoted} from '../src/personal-promoted.ts';
import {runPersonalUpdate} from '../src/personal-update-cli.ts';

async function fixture(t:TestContext){
 const root=await mkdtemp(join(tmpdir(),'personal-update-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const file=join(root,'installation.json');
 await writeFile(file,JSON.stringify({
  schemaVersion:1,mode:'administration-only',activation:'personal',
  databaseUrl:'postgresql://postgres@127.0.0.1:1/disposable',dataDirectory:join(root,'data'),
  project:{id:randomUUID(),label:'Test',repo:join(root,'repo'),owner:'test'},
  http:{listen:'127.0.0.1',port:8765,publicOrigin:'http://127.0.0.1:8765'},
 }),{mode:0o600});
 return file;
}

const active='LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=532\nNRestarts=0\n';
const root=resolve(fileURLToPath(new URL('..',import.meta.url)));
const target=(file:string)=>`WorkingDirectory=${root}\nLoadState=loaded\nExecStart={ path=/usr/bin/node ; argv[]=/usr/bin/node --import tsx ${join(root,'src/server-main.ts')} serve ${file} ; ignore_errors=no ; pid=1 }\n`;

test('update waits for the verified backup and migration before restart, then proves stability and checks the panel',async t=>{
 const file=await fixture(t);
 const calls:string[]=[];
 let elapsed=0;
 let checks=0;
 const output=await runPersonalUpdate([file,'my setup'],{
  backup:async path=>{assert.equal(path,file);calls.push('backup');},
  initialize:async path=>{assert.equal(path,file);calls.push('initialize');},
  systemctl:async([action,unit,property])=>{
   assert.equal(unit,'agent-control-gateway-my-setup.service');
   if(action==='restart'||action==='reset-failed'){calls.push(action);return '';}
   if(property?.includes('ExecStart')){calls.push('target');return target(file);}
   calls.push('show');
   if(++checks===1)return active.replace('ActiveState=active','ActiveState=activating').replace('SubState=running','SubState=start');
   return active;
  },
  now:()=>elapsed,
  wait:async ms=>{elapsed+=ms;},
  panel:async url=>{
   assert.equal(elapsed,16000);
   assert.equal(url,'http://127.0.0.1:8765/');
   calls.push('panel');
   return true;
  },
 });
 assert.deepEqual(calls.slice(0,6),['target','backup','initialize','target','reset-failed','restart']);
 assert(calls.slice(6,-2).every(call=>call==='show'));
 assert.deepEqual(calls.slice(-2),['panel','show']);
 assert.match(output,/Atualização concluída/);
});

test('panel slow right after the restart is probed again until it serves HTML',async t=>{
 const file=await fixture(t);
 let elapsed=0;
 const probes:number[]=[];
 const output=await runPersonalUpdate([file],{
  backup:async()=>{},initialize:async()=>{},
  systemctl:async([action,,property])=>property?.includes('ExecStart')?target(file):action==='restart'||action==='reset-failed'?'':active,
  now:()=>elapsed,
  wait:async ms=>{elapsed+=ms;},
  // Busy gateway: the first probes time out (a rejected fetch), then a non-HTML answer, then the panel.
  panel:async()=>{probes.push(elapsed);if(probes.length<=3)throw new Error('TimeoutError');return probes.length>4;},
 });
 assert.match(output,/Atualização concluída/);
 assert.equal(probes.length,5);
 assert.deepEqual(probes.map(at=>at-probes[0]!),[0,2000,4000,6000,8000]);
});

test('update stops at every failure and reports the stage',async t=>{
 const file=await fixture(t);
 const beforeRestart=['target','backup','initialize','target'];
 const afterRestart=[...beforeRestart,'reset-failed','restart'];
 const cases=[
  ['wrongUnit',/confirmar a unidade/,['target']],
  ['backup',/restore-check/,['target','backup']],
  ['initialize',/Initialize falhou/,['target','backup','initialize']],
  ['changedUnit',/confirmar a unidade/,beforeRestart],
  ['reset-failed',/Atualização concluída/,[...afterRestart,'show','show','panel','show']],
  ['restart',/reinício.*falhou/,afterRestart],
  ['loop',/não ficou estável/,[...afterRestart,'show','show']],
  ['timeout',/não ficou estável/,[...afterRestart,'show','show']],
  // The panel is probed again for about a minute (each fake wait here is 15 s) before the stage fails.
  ['panel',/painel não serviu HTML/,[...afterRestart,'show','show','panel','panel','panel','panel','panel']],
  ['afterPanel',/não ficou estável/,[...afterRestart,'show','show','panel','show']],
 ] as const;
 for(const [failed,message,expected] of cases){
  const calls:string[]=[];
  let elapsed=0,checks=0,targets=0;
  const call=(name:string)=>{calls.push(name);if(name===failed&&name!=='panel')throw Error('synthetic failure');};
  const update=runPersonalUpdate([file],{
   backup:async()=>call('backup'),
   initialize:async()=>call('initialize'),
   systemctl:async([action,,property])=>{
    if(property?.includes('ExecStart')){
     calls.push('target');
     targets++;
     return target(failed==='wrongUnit'||(failed==='changedUnit'&&targets===2)?file+'.other':file);
    }
    call(action!);
    if(action==='restart'||action==='reset-failed')return '';
    checks++;
    if((failed==='loop'&&checks===2)||(failed==='afterPanel'&&checks===3))return active.replace('NRestarts=0','NRestarts=1');
    if(failed==='timeout')return active.replace('ActiveState=active','ActiveState=activating');
    return active;
   },
   now:()=>elapsed,
   wait:async()=>{elapsed+=failed==='timeout'?30_000:15_000;},
   panel:async()=>{call('panel');return failed!=='panel';},
  });
  // A reset-failed refused (the unit was not failed) does not stop the update.
  if(failed==='reset-failed')assert.match(await update,message);else await assert.rejects(update,message);
  assert.deepEqual(calls,expected,failed);
 }
});

/** A scratch live checkout on branch `vivo` with one commit, and an integration branch to promote. */
async function checkout(t:TestContext){
 const file=await fixture(t);
 const repo=join(dirname(file),'checkout');
 const git=(...args:string[])=>execFileSync('git',['-C',repo,'-c','user.name=t','-c','user.email=t@localhost','-c','commit.gpgsign=false',...args],{encoding:'utf8'}).trim();
 await mkdir(join(repo,'src'),{recursive:true});
 await mkdir(join(dirname(file),'data'),{mode:0o700});
 execFileSync('git',['init','-q','-b','vivo',repo]);
 await writeFile(join(repo,'src/a.ts'),'1\n');
 git('add','.');git('commit','-qm','um');
 return {file,repo,git,data:join(dirname(file),'data')};
}


type Fake={calls:string[];busy?:Set<string>;disabled?:Set<string>;missing?:Set<string>;fail?:string;logs?:string[];signal?:()=>void;exits?:number[];onWait?:()=>Promise<void>;
 rounds?:string[];paused?:string[];roundsBusy?:string[][];roundsForever?:boolean};
/** systemctl, backup, initialize and the timer rewrite as fakes; calls records what touched the units, in order. */
function promotionDeps(repo:string,file:string,fake:Fake,overrides:Record<string,unknown>={}){
 let elapsed=0;
 const {calls}=fake,name=basename(dirname(file));
 const step=(name:string)=>{calls.push(name);if(fake.fail===name)throw new Error('synthetic '+name);};
 return {
  root:repo,
  backup:async()=>step('backup'),
  initialize:async()=>step('initialize'),
  timers:async()=>step('timers'),
  examsRunning:async()=>[],
  rounds:{
   pause:async()=>{(fake.rounds??=[]).push('pause');return fake.paused??[];},
   running:async()=>fake.roundsForever?['qa em P']:fake.roundsBusy?.shift()??[],
   release:async(ids:readonly string[],resume:boolean)=>{(fake.rounds??=[]).push(`${resume?'resume':'release'} ${ids.join(',')}`);},
  },
  log:(line:string)=>{(fake.logs??=[]).push(line);},
  onSignal:(handler:()=>void)=>{fake.signal=handler;return ()=>{fake.signal=undefined;};},
  exit:(code:number)=>{(fake.exits??=[]).push(code);},
  systemctl:async(argv:string[])=>{
   const [action,unit,property]=argv;
   if(action==='show'){
    if(property?.includes('ExecStart'))return `WorkingDirectory=${repo}\nLoadState=loaded\nExecStart={ path=/usr/bin/node ; argv[]=/usr/bin/node --import tsx ${join(repo,'src/server-main.ts')} serve ${file} ; ignore_errors=no ; pid=1 }\n`;
    if(property==='--property=ActiveState')return `ActiveState=${fake.busy?.has(unit!)?'active':'inactive'}\n`;
    if(property==='--property=LoadState,UnitFileState')return fake.missing?.has(unit!)?'LoadState=not-found\nUnitFileState=\n'
     :`LoadState=loaded\nUnitFileState=${fake.disabled?.has(unit!)?'disabled':'enabled'}\n`;
    return active;
   }
   if(action==='reset-failed')return '';
   step(`${action} ${argv.slice(1).map(item=>item.replace(/^agent-control-/,'').replace(`-${name}.`,'.')).join(' ')}`);
   return '';
  },
  now:()=>elapsed,wait:async(ms:number)=>{elapsed+=ms;await fake.onWait?.();},panel:async()=>true,
  ...overrides,
 };
}
const allTimers='watch.timer retention.timer backup.timer maintenance.timer restore-proof.timer';

async function commitOn(git:(...args:string[])=>string,repo:string,branch:string,files:Record<string,string>){
 git('checkout','-qB',branch);
 for(const [path,text] of Object.entries(files)){await mkdir(dirname(join(repo,path)),{recursive:true});await writeFile(join(repo,path),text);}
 git('add','.');git('commit','-qm',branch);
 const commit=git('rev-parse','HEAD');
 git('checkout','-q','vivo');
 return commit;
}

test('--para stops the timers before the fast-forward, restarts what changed and only then brings the enabled timers back',async t=>{
 const {file,repo,git,data}=await checkout(t);
 const previous=git('rev-parse','HEAD');
 const target=await commitOn(git,repo,'integracao',{'src/docker-filter.ts':'novo\n','web/index.html':'x\n','upstream/cezar/docs/site/package-lock.json':'{}\n'});
 const fake:Fake={calls:[],disabled:new Set(['agent-control-restore-proof-'+basename(dirname(file))+'.timer'])};
 const output=await runPersonalUpdate([file,'--para','integracao'],promotionDeps(repo,file,fake,{
  backup:async()=>{assert.equal(git('rev-parse','HEAD'),previous);fake.calls.push('backup');},
  initialize:async()=>{assert.equal(git('rev-parse','HEAD'),target);fake.calls.push('initialize');},
 }));
 // First promotion (no promoted.json): the timer units are rewritten and the gateway unit hint is printed anyway.
 assert.deepEqual(fake.calls,['backup',`stop ${allTimers}`,'initialize','restart docker-filter.service','restart gateway.service','timers','disable --now restore-proof.timer',
  'start watch.timer retention.timer backup.timer maintenance.timer']);
 assert.equal(git('rev-parse','HEAD'),target);
 assert.equal(git('rev-parse','--abbrev-ref','HEAD'),'vivo');
 assert.match(output,new RegExp(`concluída em ${target.slice(0,8)} \\(antes ${previous.slice(0,8)}\\)`));
 assert.match(output,/primeira promoção: rode npm run personal:services/);
 assert.match(output,/o painel mudou: construa com npm run personal:painel/);
 const promoted=JSON.parse(await readFile(join(data,'promoted.json'),'utf8')) as {commit:string;at:string};
 assert.equal(promoted.commit,target);
 assert.ok(!Number.isNaN(Date.parse(promoted.at)));
 // Next promotion without template changes: nothing is rewritten.
 const next=await commitOn(git,repo,'integracao',{'src/e.ts':'e\n'});
 const again:Fake={calls:[]};
 const second=await runPersonalUpdate([file,'--para',next],promotionDeps(repo,file,again));
 assert.deepEqual(again.calls,['backup',`stop ${allTimers}`,'initialize','restart gateway.service',`start ${allTimers}`]);
 assert.match(second,/timers sem mudança/);
 assert.doesNotMatch(second,/personal:services|personal:painel/);
});

test('after a manual advance (lockfiles) --para rewrites the timers from what changed since the promoted commit',async t=>{
 const {file,repo,git,data}=await checkout(t);
 await writePromoted(data,git('rev-parse','HEAD'),new Date());
 const target=await commitOn(git,repo,'deps',{'package-lock.json':'{}\n','src/personal-timers.ts':'novo\n'});
 const fake:Fake={calls:[]};
 await assert.rejects(runPersonalUpdate([file,'--para','deps'],promotionDeps(repo,file,fake)),
  (error:Error)=>/package-lock\.json.*Nada foi movido.*systemctl --user stop .*merge --ff-only.*npm ci.*--aceitar-head/.test(error.message));
 assert.deepEqual(fake.calls,[]);
 // The manager moves by hand and installs; HEAD now is the target, which still has to be named explicitly.
 git('merge','-q','--ff-only','deps');
 await assert.rejects(runPersonalUpdate([file,'--para',target],promotionDeps(repo,file,fake)),/não é o commit promovido/);
 const output=await runPersonalUpdate([file,'--para',target,'--aceitar-head'],promotionDeps(repo,file,fake));
 assert.deepEqual(fake.calls,['backup','initialize','restart gateway.service','timers',`start ${allTimers}`]);
 assert.doesNotMatch(output,/timers sem mudança/);
});

test('--para and the plain update refuse unreviewed live code, upstream sources and a busy scheduled run before anything moves',async t=>{
 const {file,repo,git,data}=await checkout(t);
 const fake:Fake={calls:[]};
 const run=(...args:string[])=>runPersonalUpdate([file,...args],promotionDeps(repo,file,fake));
 // Uncommitted edit to tracked code.
 await writeFile(join(repo,'src/a.ts'),'editado\n');
 await assert.rejects(run('--para','vivo'),/alterações não commitadas/);
 git('checkout','-q','--','src/a.ts');
 await assert.rejects(run('--para','nao-existe'),/não existe/);
 await assert.rejects(run('--para'),/Uso:/);
 await assert.rejects(run('--aceitar-head'),/Uso:/);
 // A sibling branch is not a fast-forward of HEAD.
 await commitOn(git,repo,'lado',{'src/b.ts':'b\n'});
 await writeFile(join(repo,'src/c.ts'),'c\n');git('add','.');git('commit','-qm','vivo');
 await assert.rejects(run('--para','lado'),/não é avanço rápido do HEAD do checkout vivo/);
 // Upstream sources need the build of the git-ignored dist.
 await commitOn(git,repo,'fonte',{'upstream/cezar/packages/cezar/src/index.ts':'x\n'});
 await assert.rejects(run('--para','fonte'),/fontes do upstream.*Nada foi movido.*build:server/);
 // A scheduled run still going after the drain limit: the timers come back and nothing moved.
 const busy=await commitOn(git,repo,'ocupado',{'src/f.ts':'f\n'});
 const name=basename(dirname(file));
 const held:Fake={calls:[],busy:new Set([`agent-control-backup-${name}.service`])};
 await assert.rejects(runPersonalUpdate([file,'--para',busy],promotionDeps(repo,file,held)),/backup-.*ainda roda.*nada foi movido/);
 assert.deepEqual(held.calls,['backup',`stop ${allTimers}`,`start ${allTimers}`]);
 assert.deepEqual(fake.calls,[]);
 const live=git('rev-parse','HEAD');
 // Once promoted, a hand-made commit in the live checkout is neither re-applied nor promoted from silently.
 await writePromoted(data,live,new Date());
 await writeFile(join(repo,'src/g.ts'),'g\n');git('add','.');git('commit','-qm','à mão');
 await assert.rejects(run(),/difere do commit promovido.*--para/);
 const onTop=await commitOn(git,repo,'depois',{'src/i.ts':'i\n'});
 await assert.rejects(run('--para',onTop),/não é o commit promovido.*--aceitar-head/);
 assert.deepEqual(fake.calls,[]);
 assert.match(await run('--para',onTop,'--aceitar-head'),/Atualização concluída/);
 // HEAD is the promoted commit again: the plain update re-applies it.
 fake.calls.length=0;
 assert.match(await run(),/Atualização concluída\. Gateway estável/);
 assert.deepEqual(fake.calls,['backup','initialize','restart gateway.service']);
});

test('a failure after the fast-forward leaves the timers stopped, says how to go back and writes no promoted.json',async t=>{
 const {file,repo,git,data}=await checkout(t);
 const live=git('rev-parse','HEAD');
 const target=await commitOn(git,repo,'nova',{'src/d.ts':'d\n'});
 for(const fail of ['initialize','restart gateway.service']){
  if(git('rev-parse','HEAD')!==live)git('reset','-q','--hard',live);
  const fake:Fake={calls:[],fail};
  await assert.rejects(runPersonalUpdate([file,'--para',target],promotionDeps(repo,file,fake)),
   (error:Error)=>error.message.includes(`git -C ${repo} reset --hard ${live}`)&&error.message.includes('promoted.json não foi gravado')&&error.message.includes('systemctl --user start agent-control-watch-'));
  assert.ok(!fake.calls.some(call=>call.startsWith('start ')),fail);
  assert.equal(git('rev-parse','HEAD'),target);
  await assert.rejects(readFile(join(data,'promoted.json')),{code:'ENOENT'});
 }
});

test('a signal while the timers are stopped brings them back before the fast-forward, or prints the way back after it',async t=>{
 const {file,repo,git,data}=await checkout(t);
 const live=git('rev-parse','HEAD');
 const target=await commitOn(git,repo,'nova',{'src/d.ts':'d\n'});
 const name=basename(dirname(file));
 // During the drain: nothing moved, the enabled timers start again, exit 1.
 const before:Fake={calls:[],busy:new Set([`agent-control-watch-${name}.service`]),disabled:new Set([`agent-control-backup-${name}.timer`])};
 let interrupted=false;
 before.onWait=async()=>{if(!interrupted){interrupted=true;before.signal!();await new Promise(resolve=>setTimeout(resolve,20));}before.busy!.clear();};
 // The fake exit does not end the process, so the run goes on; only what the handler did matters here.
 await runPersonalUpdate([file,'--para',target],promotionDeps(repo,file,before)).catch(()=>{});
 assert.deepEqual(before.exits,[1]);
 assert.ok(before.calls.includes('start watch.timer retention.timer maintenance.timer restore-proof.timer'));
 assert.ok(before.logs!.some(line=>line.startsWith('Timers da instalação parados durante a promoção')&&line.includes('systemctl --user start agent-control-watch-')));
 assert.ok(before.logs!.some(line=>line.startsWith('Esperando agent-control-watch-')));
 assert.ok(before.logs!.some(line=>line.includes('interrompida antes do avanço: nada foi movido')));
 // During initialize, after the fast-forward: the way back and the retry are printed, the timers stay stopped.
 if(git('rev-parse','HEAD')!==live)git('reset','-q','--hard',live);
 await rm(join(data,'promoted.json'),{force:true});
 const after:Fake={calls:[]};
 await runPersonalUpdate([file,'--para',target],promotionDeps(repo,file,after,{
  initialize:async()=>{after.calls.push('initialize');after.signal!();await new Promise(resolve=>setTimeout(resolve,20));},
 }));
 assert.deepEqual(after.exits,[1]);
 const line=after.logs!.find(item=>item.startsWith('Promoção interrompida depois do avanço'))!;
 assert.ok(line.includes(`reset --hard ${live}`)&&line.includes('promoted.json não foi gravado')&&line.includes(`--para ${target} --aceitar-head --desde ${live}`),line);
 // The handler is gone once the promotion ends.
 assert.equal(after.signal,undefined);
});

test('--para skips timers that are not loaded, keeps disabled ones disabled, refuses under an exam and names the filter after a rollback',async t=>{
 const {file,repo,git}=await checkout(t);
 const name=basename(dirname(file));
 const live=git('rev-parse','HEAD');
 const target=await commitOn(git,repo,'nova',{'src/docker-filter.ts':'novo\n'});
 const exam:Fake={calls:[]};
 await assert.rejects(runPersonalUpdate([file,'--para',target],promotionDeps(repo,file,exam,{examsRunning:async()=>['segurança em P']})),/exame em andamento \(segurança em P\).*Nada foi movido/);
 assert.deepEqual(exam.calls,[]);
 // The filter already runs the new code when the gateway restart fails: the message says to restart it after going back.
 const failing:Fake={calls:[],fail:'restart gateway.service'};
 await assert.rejects(runPersonalUpdate([file,'--para',target],promotionDeps(repo,file,failing)),
  (error:Error)=>error.message.includes(`systemctl --user restart agent-control-docker-filter-${name}.service`)&&error.message.includes(`reset --hard ${live}`));
 git('reset','-q','--hard',live);
 const fake:Fake={calls:[],missing:new Set([`agent-control-restore-proof-${name}.timer`]),disabled:new Set([`agent-control-backup-${name}.timer`])};
 await runPersonalUpdate([file,'--para',target],promotionDeps(repo,file,fake));
 // First promotion: personal:timers rewrites and enables all; the one the owner disabled is disabled again.
 assert.deepEqual(fake.calls,['backup','stop watch.timer retention.timer backup.timer maintenance.timer','initialize','restart docker-filter.service',
  'restart gateway.service','timers','disable --now backup.timer','start watch.timer retention.timer maintenance.timer']);
});

test('without movement --desde gives the baseline; without it a first promotion says which checks were not done',async t=>{
 const {file,repo,git}=await checkout(t);
 const base=git('rev-parse','HEAD');
 const target=await commitOn(git,repo,'nova',{'src/docker-filter.ts':'novo\n','package-lock.json':'{}\n'});
 git('merge','-q','--ff-only','nova');
 const fake:Fake={calls:[]};
 await assert.rejects(runPersonalUpdate([file,'--desde',base],promotionDeps(repo,file,fake)),/Uso:/);
 await assert.rejects(runPersonalUpdate([file,'--para',target,'--desde','nao-existe'],promotionDeps(repo,file,fake)),/--desde não existe/);
 const side=await commitOn(git,repo,'lado',{'src/x.ts':'x\n'});
 await assert.rejects(runPersonalUpdate([file,'--para',target,'--desde',side],promotionDeps(repo,file,fake)),/não é ancestral/);
 const blind=await runPersonalUpdate([file,'--para',target],promotionDeps(repo,file,fake));
 assert.match(blind,/não foram feitas.*diff --name-only <antes> HEAD -- package-lock\.json .*--desde <antes>/);
 assert.ok(!fake.calls.includes('restart docker-filter.service'));
 const seen:Fake={calls:[]};
 const output=await runPersonalUpdate([file,'--para',target,'--aceitar-head','--desde',base],promotionDeps(repo,file,seen));
 assert.ok(seen.calls.includes('restart docker-filter.service'));
 assert.match(output,/mudaram package-lock\.json: confirme que já fez: rode npm ci/);
 // --desde with a moving checkout is refused: the baseline of a fast-forward is HEAD itself.
 const later=await commitOn(git,repo,'depois',{'src/y.ts':'y\n'});
 await assert.rejects(runPersonalUpdate([file,'--para',later,'--desde',base],promotionDeps(repo,file,{calls:[]})),/--desde só vale/);
});

test('--para pauses the verification rounds, waits for their running module, and resumes them only on success',async t=>{
 const scenario=async(fake:Fake)=>{
  const {file,repo,git}=await checkout(t);
  const target=await commitOn(git,repo,'rodada',{'src/r.ts':'r\n'});
  return runPersonalUpdate([file,'--para',target],promotionDeps(repo,file,fake));
 };
 const ok:Fake={calls:[],paused:['round-1'],roundsBusy:[['qa em P'],['qa em P']]};
 assert.match(await scenario(ok),/Atualização concluída/);
 assert.deepEqual(ok.rounds,['pause','resume round-1']);
 assert.ok(ok.logs?.some(line=>/Esperando a etapa da rodada de verificação terminar: qa em P/.test(line)));
 assert.equal(ok.calls[0],'backup','the backup comes after the round drained');
 // A failed promotion leaves the rounds paused and says so.
 const failed:Fake={calls:[],paused:['round-2'],fail:'initialize'};
 await assert.rejects(scenario(failed),(error:Error)=>/ficaram pausadas \(PROMOCAO\)/.test(error.message));
 assert.deepEqual(failed.rounds,['pause','release round-2']);
 // A module that never finishes: nothing moves and the rounds come back.
 const stuck:Fake={calls:[],paused:['round-3'],roundsForever:true};
 await assert.rejects(scenario(stuck),/rodada de verificação em andamento.*Nada foi movido e as rodadas foram retomadas/);
 assert.deepEqual(stuck.calls,[]);
 assert.deepEqual(stuck.rounds,['pause','resume round-3']);
});
