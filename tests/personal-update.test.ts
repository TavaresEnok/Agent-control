import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {test,type TestContext} from 'node:test';
import {fileURLToPath} from 'node:url';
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
  ['panel',/painel não serviu HTML/,[...afterRestart,'show','show','panel']],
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

function promotionDeps(repo:string,file:string,calls:string[],overrides:Record<string,unknown>={}){
 let elapsed=0;
 return {
  root:repo,
  backup:async()=>{calls.push('backup');},
  initialize:async()=>{calls.push('initialize');},
  timers:async()=>{calls.push('timers');},
  systemctl:async([action,,property]:string[])=>{
   if(property?.includes('ExecStart'))return `WorkingDirectory=${repo}\nLoadState=loaded\nExecStart={ path=/usr/bin/node ; argv[]=/usr/bin/node --import tsx ${join(repo,'src/server-main.ts')} serve ${file} ; ignore_errors=no ; pid=1 }\n`;
   if(action==='restart'){calls.push('restart');return '';}
   if(action==='reset-failed')return '';
   return active;
  },
  now:()=>elapsed,wait:async(ms:number)=>{elapsed+=ms;},panel:async()=>true,
  ...overrides,
 };
}

test('--para fast-forwards the clean live checkout after the backup, refreshes changed timers and records the promoted commit',async t=>{
 const {file,repo,git,data}=await checkout(t);
 const previous=git('rev-parse','HEAD');
 git('checkout','-qb','integracao');
 await writeFile(join(repo,'src/personal-timers.ts'),'novo\n');
 git('add','.');git('commit','-qm','dois');
 const target=git('rev-parse','HEAD');
 git('checkout','-q','vivo');
 const calls:string[]=[];
 const output=await runPersonalUpdate([file,'--para','integracao'],promotionDeps(repo,file,calls,{
  backup:async()=>{assert.equal(git('rev-parse','HEAD'),previous);calls.push('backup');},
  initialize:async()=>{assert.equal(git('rev-parse','HEAD'),target);calls.push('initialize');},
 }));
 assert.deepEqual(calls,['backup','initialize','restart','timers']);
 assert.equal(git('rev-parse','HEAD'),target);
 assert.equal(git('rev-parse','--abbrev-ref','HEAD'),'vivo');
 assert.match(output,new RegExp(`concluída em ${target.slice(0,8)} \\(antes ${previous.slice(0,8)}\\)`));
 const promoted=JSON.parse(await readFile(join(data,'promoted.json'),'utf8')) as {commit:string;at:string};
 assert.equal(promoted.commit,target);
 assert.ok(!Number.isNaN(Date.parse(promoted.at)));
});

test('--para refuses a dirty checkout, a non fast-forward and a lockfile change before the backup, and never resets after a failed initialize',async t=>{
 const {file,repo,git,data}=await checkout(t);
 const first=git('rev-parse','HEAD');
 const calls:string[]=[];
 // Uncommitted edit to tracked code.
 await writeFile(join(repo,'src/a.ts'),'editado\n');
 await assert.rejects(runPersonalUpdate([file,'--para','vivo'],promotionDeps(repo,file,calls)),/alterações não commitadas/);
 git('checkout','-q','--','src/a.ts');
 // A sibling branch is not a fast-forward of HEAD.
 git('checkout','-qb','lado');
 await writeFile(join(repo,'src/b.ts'),'b\n');git('add','.');git('commit','-qm','lado');
 git('checkout','-q','vivo');
 await writeFile(join(repo,'src/c.ts'),'c\n');git('add','.');git('commit','-qm','vivo');
 const live=git('rev-parse','HEAD');
 await assert.rejects(runPersonalUpdate([file,'--para','lado'],promotionDeps(repo,file,calls)),/não é avanço rápido/);
 await assert.rejects(runPersonalUpdate([file,'--para','nao-existe'],promotionDeps(repo,file,calls)),/não existe/);
 await assert.rejects(runPersonalUpdate([file,'--para'],promotionDeps(repo,file,calls)),/Uso:/);
 // Dependencies changed: nothing moves, the manager installs by hand.
 git('checkout','-qb','deps');
 await mkdir(join(repo,'upstream/cezar'),{recursive:true});
 await writeFile(join(repo,'upstream/cezar/package-lock.json'),'{}\n');git('add','.');git('commit','-qm','deps');
 git('checkout','-q','vivo');
 await assert.rejects(runPersonalUpdate([file,'--para','deps'],promotionDeps(repo,file,calls)),/upstream\/cezar\/package-lock\.json.*Nada foi movido.*npm ci/);
 assert.equal(calls.length,0);
 assert.equal(git('rev-parse','HEAD'),live);
 // initialize fails after the fast-forward: the way back is printed, not run.
 git('checkout','-qb','nova');
 await writeFile(join(repo,'src/d.ts'),'d\n');git('add','.');git('commit','-qm','nova');
 const target=git('rev-parse','HEAD');
 git('checkout','-q','vivo');
 await assert.rejects(runPersonalUpdate([file,'--para',target],promotionDeps(repo,file,calls,{initialize:async()=>{calls.push('initialize');throw new Error('x');}})),
  (error:Error)=>error.message.includes('Initialize falhou')&&error.message.includes(`git -C ${repo} reset --hard ${live}`));
 assert.deepEqual(calls,['backup','initialize']);
 assert.equal(git('rev-parse','HEAD'),target);
 await assert.rejects(readFile(join(data,'promoted.json')),{code:'ENOENT'});
 assert.notEqual(first,live);
});
