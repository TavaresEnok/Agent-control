import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {chmod,link,lstat,mkdir,mkdtemp,readdir,readFile,rm,symlink,unlink,utimes,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Refusal} from '../src/contracts.ts';
import {runPersonalRestoreCheck} from '../src/personal-backup.ts';
import {OffsiteCopyRefusal,RestoreCheckRefusal,RetentionDegradedRefusal,backupRotateStatusFile,retentionDegradedNotice,retentionRepeatedNotice,offsiteFailedNotice,parseOffsiteDestination,personalBackupDefaultDestination,personalBackupRotateStamp,personalOffsiteRsyncPlan,restoreCheckFailedNotice,runPersonalBackupRotate,type RsyncPlan} from '../src/personal-backup-rotate.ts';

async function fixture(extra:Record<string,unknown>={}){
 const root=await mkdtemp(join(tmpdir(),'personal-rotate-'));
 const data=join(root,'data'),repo=join(root,'repo'),id=randomUUID();
 await mkdir(data,{recursive:true,mode:0o700});
 await mkdir(repo,{recursive:true});
 const file=join(data,'installation.json');
 const body={schemaVersion:1,mode:'administration-only',activation:'personal',databaseUrl:'postgresql://ac:s3cret@127.0.0.1:54329/agent_control',dataDirectory:data,
  accountHomesDirectory:join(data,'accounts'),
  project:{id,label:'IspAgent',repo,owner:'owner@example.com'},projects:[],
  http:{listen:'127.0.0.1',port:8765,publicOrigin:'http://127.0.0.1:8765'},...extra};
 await writeFile(file,JSON.stringify(body)+'\n',{mode:0o600});
 await chmod(file,0o600);
 await mkdir(join(data,'accounts'),{recursive:true});
 await writeFile(join(data,'marker.txt'),'s3cret-marker',{mode:0o600});
 return {root,data,file,id};
}

const dump=async(file:string)=>{await writeFile(file,'PGDMP-fake',{mode:0o600});};
const listDump=async()=>{};

/** A dated folder in the shape personal:backup-rotate writes, owned by the installation `id`. */
async function legacyBackup(dest:string,stamp:string,id:string,dataDirectory:string){
 const inner=join(dest,stamp,'agent-control-IspAgent-202001010330');
 await mkdir(inner,{recursive:true});
 await writeFile(join(inner,'installation.json'),JSON.stringify({project:{id},dataDirectory}));
 const config=await readFile(join(inner,'installation.json'));
 const hash=(data:string|Buffer)=>createHash('sha256').update(data).digest('hex');
 await writeFile(join(inner,'MANIFEST.txt'),hash(config)+'  installation.json\n'+hash('old')+'  database.dump\n');
 await writeFile(join(inner,'database.dump'),'old');
}

async function stampDirs(directory:string){
 const names:string[]=[];
 for(const name of await readdir(directory)){
  const info=await lstat(join(directory,name));
  if(/^\d{8}-\d{6}$/.test(name)&&info.isDirectory()&&!info.isSymbolicLink())names.push(name);
 }
 names.sort();
 return names;
}

test('rotation keeps seven dated backups of this installation and deletes only recognized real directories inside the destination',async()=>{
 const env=await fixture();
 const dest=join(env.root,'backups');
 const outside=join(env.root,'outside');
 await mkdir(dest,{recursive:true});
 await mkdir(outside,{recursive:true});
 await writeFile(join(outside,'keep'),'stay');
 await writeFile(join(dest,'notes.txt'),'keep-me');
 await symlink(outside,join(dest,'19990101-000000'));
 await legacyBackup(dest,'20190101-000000',env.id,env.data);
 await symlink(join(outside,'keep'),join(dest,'20190101-000000','agent-control-IspAgent-202001010330','leak'));
 await mkdir(join(dest,'20180101-000000'));
 try{
  let last='';
  for(let second=0;second<9;second++){
   const now=new Date(2026,0,1,3,30,second);
   last=personalBackupRotateStamp(now);
   const lines=await runPersonalBackupRotate([env.file,dest],{now,dump,listDump});
   assert.equal(lines.some(line=>line.includes('s3cret')),false);
   assert.match(lines.at(-1)??'',/^Mantidos: \d+$/);
  }
  const kept=await stampDirs(dest);
  // 7 newest + earliest same-day baseline (03:30:00) + 2 unrecognized (2018, 2019) = 10; 03:30:01 is pruned.
  assert.equal(kept.length,10);
  assert.equal(kept.includes('20190101-000000'),true);
  assert.equal(kept.includes('20180101-000000'),true);
  assert.equal(kept.includes(personalBackupRotateStamp(new Date(2026,0,1,3,30,0))),true);
  assert.equal(kept.includes(personalBackupRotateStamp(new Date(2026,0,1,3,30,1))),false);
  assert.equal(kept.includes(last),true);
  assert.equal((await lstat(join(dest,'19990101-000000'))).isSymbolicLink(),true);
  assert.equal(await readFile(join(outside,'keep'),'utf8'),'stay');
  assert.equal(await readFile(join(dest,'notes.txt'),'utf8'),'keep-me');
  const newest=await readdir(join(dest,last));
  const backup=newest.find(name=>name.startsWith('agent-control-'));
  assert.ok(backup);
  assert.match(await readFile(join(dest,last,backup,'MANIFEST.txt'),'utf8'),/database\.dump/);
  assert.equal(await readFile(join(dest,last,backup,'database.dump'),'utf8'),'PGDMP-fake');
  await assert.rejects(runPersonalBackupRotate([env.file,join(env.data,'inside')],{now:new Date(2026,0,1,4,0,0),dump,listDump}),(error:unknown)=>error instanceof Refusal&&error.code==='BACKUP_DESTINATION_INSIDE_DATA');
 }finally{await rm(env.root,{recursive:true,force:true});}
});

test('a failed offsite copy notifies and deletes nothing',async()=>{
 const env=await fixture();
 const dest=join(env.root,'backups');
 const outside=join(env.root,'outside');
 await mkdir(dest,{recursive:true});
 await mkdir(outside,{recursive:true});
 await writeFile(join(outside,'keep'),'stay');
 await symlink(outside,join(dest,'19990101-000000'));
 for(let day=1;day<=7;day++)await legacyBackup(dest,`2020010${day}-000000`,env.id,env.data);
 await writeFile(join(env.data,'backup-offsite'),'usuario@backup.example:/srv/agent-control\n',{mode:0o600});
 await mkdir(join(env.data,'ssh'),{mode:0o700});
 await writeFile(join(env.data,'ssh/id_ed25519'),'BEGIN KEY s3cret',{mode:0o600});
 await writeFile(join(env.data,'ssh/known_hosts'),'backup.example ssh-ed25519 AAAA\n',{mode:0o600});
 const sent:string[]=[];
 let rsyncs=0;
 const now=new Date(2026,10,13,3,30,5);
 try{
  await assert.rejects(runPersonalBackupRotate([env.file,dest],{now,dump,listDump,rsync:async()=>{rsyncs+=1;throw new Error('ssh down');},notify:async(_dir,body)=>{sent.push(body);}}),(error:unknown)=>error instanceof OffsiteCopyRefusal&&error.code==='BACKUP_OFFSITE_FAILED'&&error.lines.every(line=>!line.includes('backup.example')&&!line.includes('s3cret')));
  assert.equal(rsyncs,1);
  assert.deepEqual(sent,[offsiteFailedNotice]);
  const kept=await stampDirs(dest);
  assert.equal(kept.length,8);
  assert.equal(kept.includes('20200101-000000'),true);
  assert.equal(kept.includes(personalBackupRotateStamp(now)),true);
  assert.equal((await lstat(join(dest,'19990101-000000'))).isSymbolicLink(),true);
  assert.equal(await readFile(join(outside,'keep'),'utf8'),'stay');
 }finally{await rm(env.root,{recursive:true,force:true});}
});

test('a successful offsite copy prunes to 14 daily and the rsync plan carries the installation key',async()=>{
 const env=await fixture();
 const dest=join(env.root,'backups');
 await mkdir(dest,{recursive:true});
 for(let day=1;day<=14;day++)await legacyBackup(dest,`202001${String(day).padStart(2,'0')}-000000`,env.id,env.data);
 await writeFile(join(env.data,'backup-offsite'),'usuario@backup.example:/srv/agent-control\n',{mode:0o600});
 await mkdir(join(env.data,'ssh'),{mode:0o700});
 await writeFile(join(env.data,'ssh/id_ed25519'),'BEGIN KEY',{mode:0o600});
 await writeFile(join(env.data,'ssh/known_hosts'),'host-line\n',{mode:0o600});
 const plans:RsyncPlan[]=[];
 const now=new Date(2026,10,13,3,30,5);
 try{
  const lines=await runPersonalBackupRotate([env.file,dest],{now,dump,listDump,rsync:async plan=>{plans.push(plan);},notify:async()=>{throw new Error('should not notify');}});
  assert.equal(lines.some(line=>line.includes('backup.example')||line.includes('BEGIN KEY')),false);
  assert.equal(lines.at(-1),`Mantidos: 14`);
  assert.equal(lines.includes('Cópia externa feita.'),true);
  const kept=await stampDirs(dest);
  assert.deepEqual(kept,[...Array.from({length:13},(_,i)=>`202001${String(i+2).padStart(2,'0')}-000000`),personalBackupRotateStamp(now)]);
  assert.equal(plans.length,1);
  const plan=plans[0]!;
  assert.equal(plan.command,'rsync');
  assert.equal(plan.args[0],'-a');
  assert.equal(plan.args.includes('--'),true);
  assert.equal(plan.args.at(-1),'usuario@backup.example:/srv/agent-control/');
  assert.match(plan.args[2]??'',/IdentityFile=/);
  assert.match(plan.args[2]??'',/known_hosts/);
  assert.equal(plan.args.some(arg=>arg.includes('BEGIN KEY')||arg.includes('s3cret')),false);
 }finally{await rm(env.root,{recursive:true,force:true});}
});

test('offsite destination parsing rejects paths that leave the remote folder',()=>{
 assert.deepEqual(parseOffsiteDestination('usuario@host.example:/caminho'),{user:'usuario',host:'host.example',path:'/caminho'});
 assert.equal(parseOffsiteDestination('usuario@host:caminho'),null);
 assert.equal(parseOffsiteDestination('usuario@host:/caminho/../../etc'),null);
 assert.equal(parseOffsiteDestination('usuario@host:/ok/'),null);
 assert.equal(parseOffsiteDestination('a b@host:/ok'),null);
 assert.equal(personalOffsiteRsyncPlan('/srv/backup','user@host:/x/../../etc','/keys/id','/keys/known_hosts'),null);
 const plan=personalOffsiteRsyncPlan('/srv/backup','usuario@host.example:/caminho','/keys/my id','/known hosts');
 assert.ok(plan);
 assert.equal(plan.args[0],'-a');
 assert.equal(plan.args[4],'/srv/backup');
 assert.equal(plan.args[5],'usuario@host.example:/caminho/');
 assert.ok(plan.args[2].includes("'IdentityFile=/keys/my id'"));
 assert.ok(plan.args[2].includes("'UserKnownHostsFile=/known hosts'"));
});

test('an invalid offsite file notifies and deletes nothing',async()=>{
 const env=await fixture();
 const dest=join(env.root,'backups');
 await mkdir(dest,{recursive:true});
 await mkdir(join(dest,'20200101-000000'));
 await symlink(join(env.root,'elsewhere'),join(env.data,'backup-offsite'));
 const sent:string[]=[];
 try{
  await assert.rejects(runPersonalBackupRotate([env.file,dest],{now:new Date(2026,10,13,3,30,9),dump,listDump,notify:async(_dir,body)=>{sent.push(body);}}),(error:unknown)=>error instanceof OffsiteCopyRefusal);
  assert.deepEqual(sent,[offsiteFailedNotice]);
  assert.equal((await stampDirs(dest)).includes('20200101-000000'),true);
  assert.equal((await stampDirs(dest)).length,2);
 }finally{await rm(env.root,{recursive:true,force:true});}
});

test('the default destination keeps the 3 newest and 7 daily baselines of this installation, after restore-check, and leaves everything else alone',async()=>{
 const env=await fixture();
 const defaultRoot=join(env.root,'padrao');
 const dest=join(defaultRoot,'data');
 const outside=join(env.root,'outside');
 await mkdir(dest,{recursive:true});
 await mkdir(outside,{recursive:true});
 await writeFile(join(outside,'keep'),'stay');
 for(let day=1;day<=9;day++)await legacyBackup(dest,`2020010${day}-000000`,env.id,env.data);
 await legacyBackup(dest,'20191231-000000',env.id,join(env.root,'outra-instalacao'));
 await mkdir(join(dest,'20191230-000000','agent-control-X'),{recursive:true});
 await symlink(outside,join(dest,'20191229-000000'));
 await writeFile(join(dest,'relatorio.txt'),'report');
 const checked:string[]=[];
 const now=new Date(2026,10,20,3,30,0);
 try{
  assert.equal(personalBackupDefaultDestination(env.file,defaultRoot),dest);
  const lines=await runPersonalBackupRotate([env.file],{now,dump,defaultRoot,listDump:async file=>{checked.push(file);}});
  assert.ok(checked.length>=1);
  assert.ok(checked[0]!.includes(personalBackupRotateStamp(now)));
  assert.equal(lines.includes(`Destino padrão: ${dest}`),true);
  assert.equal(lines.includes('Retenção: 3 mais recentes e 7 diários (destino padrão).'),true);
  assert.equal(lines.at(-1),'Mantidos: 7');
  const kept=await stampDirs(dest);
  assert.deepEqual(kept,['20191230-000000','20191231-000000','20200104-000000','20200105-000000','20200106-000000','20200107-000000','20200108-000000','20200109-000000',personalBackupRotateStamp(now)]);
  assert.equal((await lstat(join(dest,'20191229-000000'))).isSymbolicLink(),true);
  assert.equal(await readFile(join(dest,'relatorio.txt'),'utf8'),'report');
  assert.equal(await readFile(join(outside,'keep'),'utf8'),'stay');
  assert.equal((await readdir(dest)).some(name=>name.startsWith('.removendo-')||name==='.rotacao.lock'),false);
 }finally{await rm(env.root,{recursive:true,force:true});}
});

test('multiple same-day promotion backups keep the 3 newest, preserve the morning baseline, and keep prior days',async()=>{
 const env=await fixture();
 const defaultRoot=join(env.root,'padrao');
 const dest=join(defaultRoot,'data');
 await mkdir(dest,{recursive:true});
 for(let day=24;day<=30;day++)await legacyBackup(dest,`202611${day}-033000`,env.id,env.data);
 for(const time of ['033000','184239','193026','193219'])await legacyBackup(dest,`20261201-${time}`,env.id,env.data);
 const now=new Date(2026,11,1,19,35,0);
 try{
  const lines=await runPersonalBackupRotate([env.file],{now,dump,defaultRoot,listDump});
  assert.equal(lines.at(-1),'Mantidos: 10');
  const kept=await stampDirs(dest);
  assert.equal(kept.includes('20261124-033000'),false,'day 8 drops out of 7-day window');
  assert.equal(kept.includes('20261125-033000'),true,'prior 6 days stay');
  assert.equal(kept.includes('20261130-033000'),true);
  assert.equal(kept.includes('20261201-033000'),true,'morning daily baseline survives same-day promotions');
  assert.equal(kept.includes('20261201-184239'),false,'older intermediate same-day promotion is pruned');
  assert.equal(kept.includes('20261201-193026'),true);
  assert.equal(kept.includes('20261201-193219'),true);
  assert.equal(kept.includes('20261201-193500'),true);
 }finally{await rm(env.root,{recursive:true,force:true});}
});

test('an older clock stamp does not displace a newer verified backup',async()=>{
 const env=await fixture();
 const defaultRoot=join(env.root,'padrao');
 const dest=join(defaultRoot,'data');
 await mkdir(dest,{recursive:true});
 for(let day=1;day<=7;day++)await legacyBackup(dest,`2030010${day}-000000`,env.id,env.data);
 const now=new Date(2026,10,20,3,30,0);
 try{
  await runPersonalBackupRotate([env.file],{now,dump,defaultRoot,listDump});
  const kept=await stampDirs(dest);
  assert.equal(kept.includes(personalBackupRotateStamp(now)),false);
  assert.equal(kept.length,7);
 }finally{await rm(env.root,{recursive:true,force:true});}
});

test('a failed restore-check keeps every backup, including the new one, and notifies',async()=>{
 const env=await fixture();
 const defaultRoot=join(env.root,'padrao');
 const dest=join(defaultRoot,'data');
 await mkdir(dest,{recursive:true});
 for(let day=1;day<=4;day++)await legacyBackup(dest,`2020010${day}-000000`,env.id,env.data);
 const sent:string[]=[];
 const now=new Date(2026,10,20,3,30,0);
 try{
  await assert.rejects(runPersonalBackupRotate([env.file],{now,dump,defaultRoot,listDump:async()=>{throw new Error('pg_restore: bad archive');},notify:async(_dir,body)=>{sent.push(body);}}),(error:unknown)=>error instanceof RestoreCheckRefusal&&error.code==='BACKUP_RESTORE_CHECK_FAILED'&&error.cause==='RESTORE_DUMP_UNREADABLE'&&error.lines.every(line=>!line.includes('s3cret')));
  assert.deepEqual(sent,[restoreCheckFailedNotice]);
  const kept=await stampDirs(dest);
  assert.equal(kept.length,5);
  assert.equal(kept.includes(personalBackupRotateStamp(now)),true);
  assert.equal((await readdir(dest)).includes('.rotacao.lock'),false);
 }finally{await rm(env.root,{recursive:true,force:true});}
});

test('an explicit destination only prunes this installation and keeps 7 recent and 14 daily',async()=>{
 const env=await fixture();
 const dest=join(env.root,'compartilhada');
 await mkdir(dest,{recursive:true});
 for(let day=1;day<=15;day++)await legacyBackup(dest,`202001${String(day).padStart(2,'0')}-000000`,env.id,env.data);
 for(let day=1;day<=6;day++)await legacyBackup(dest,`2019010${day}-000000`,'outra-instalacao',env.data);
 try{
  const lines=await runPersonalBackupRotate([env.file,dest],{now:new Date(2026,10,20,3,30,2),dump,listDump,defaultRoot:join(env.root,'padrao')});
  assert.equal(lines.includes(`Destino: ${dest}`),true);
  assert.equal(lines.includes('Retenção: 7 mais recentes e 14 diários.'),true);
  assert.equal(lines.at(-1),'Mantidos: 14');
  const kept=await stampDirs(dest);
  assert.equal(kept.filter(name=>name.startsWith('2019')).length,6);
  assert.equal(kept.includes('20200102-000000'),false);
  assert.equal(kept.includes('20200103-000000'),true);
  assert.equal(kept.filter(name=>name.startsWith('2020')).length,13);
 }finally{await rm(env.root,{recursive:true,force:true});}
});

test('concurrent rotation is refused and the directory lock releases after completion',async()=>{
 const env=await fixture();
 const dest=join(env.root,'backups');
 const now=new Date(2026,10,20,3,30,3);
 try{
  await runPersonalBackupRotate([env.file,dest],{now,listDump,dump:async file=>{
   await assert.rejects(runPersonalBackupRotate([env.file,dest],{now,dump,listDump}),
    (error:unknown)=>error instanceof Refusal&&error.code==='BACKUP_ROTATE_BUSY');
   await dump(file);
  }});
  await runPersonalBackupRotate([env.file,dest],{now:new Date(now.getTime()+1000),dump,listDump});
  assert.equal((await stampDirs(dest)).length,2);
 }finally{await rm(env.root,{recursive:true,force:true});}
});

test('a folder of uncertain ownership is preserved and never counted',async()=>{
 const env=await fixture();
 const defaultRoot=join(env.root,'padrao');
 const dest=join(defaultRoot,'data');
 await mkdir(join(dest,'.removendo-20200101-000000','agent-control-IspAgent-1'),{recursive:true});
 await legacyBackup(dest,'20200102-000000',env.id,env.data);
 try{
  await runPersonalBackupRotate([env.file],{now:new Date(2026,10,20,3,30,4),dump,listDump,defaultRoot});
  assert.equal((await readdir(dest)).some(name=>name.startsWith('.removendo-')),true);
  assert.equal((await stampDirs(dest)).length,2);
 }finally{await rm(env.root,{recursive:true,force:true});}
});

test('the backup leaves out verify-db and the Grype and Trivy caches but keeps reports',async()=>{
 const env=await fixture();
 const dest=join(env.root,'backups');
 for(const dir of ['verify-db/grype','.cache/grype','.cache/trivy','cache/trivy','reports','.cache/other'])await mkdir(join(env.data,dir),{recursive:true});
 await writeFile(join(env.data,'verify-db/grype/db.sqlite'),'BIG');
 await writeFile(join(env.data,'verify-db/current.json'),'{}');
 await writeFile(join(env.data,'.cache/grype/x'),'BIG');
 await writeFile(join(env.data,'.cache/trivy/x'),'BIG');
 await writeFile(join(env.data,'cache/trivy/x'),'BIG');
 await writeFile(join(env.data,'reports/relatorio.json'),'REPORT');
 await writeFile(join(env.data,'.cache/other/x'),'OTHER');
 try{
  const lines=await runPersonalBackupRotate([env.file,dest],{now:new Date(2026,10,20,3,30,5),dump,listDump});
  const stamp=personalBackupRotateStamp(new Date(2026,10,20,3,30,5));
  const inner=(await readdir(join(dest,stamp))).find(name=>name.startsWith('agent-control-'))!;
  const manifest=await readFile(join(dest,stamp,inner,'MANIFEST.txt'),'utf8');
  assert.doesNotMatch(manifest,/verify-db|grype|trivy/);
  assert.match(manifest,/data\/reports\/relatorio\.json/);
  assert.match(manifest,/data\/\.cache\/other\/x/);
  assert.equal(lines.length>0,true);
 }finally{await rm(env.root,{recursive:true,force:true});}
});

test('the CLI prints the default destination without running a backup',async()=>{
 const env=await fixture();
 try{
  const {execFile}=await import('node:child_process');
  const out=await new Promise<string>((resolvePromise,reject)=>execFile(process.execPath,['--import','tsx','src/personal-backup-rotate-cli.ts','--destino-padrao',env.file],{cwd:join(import.meta.dirname,'..')},(error,stdout)=>error?reject(error):resolvePromise(stdout)));
  assert.equal(out.trim(),'/home/app/backups-agent-control/data');
  assert.deepEqual(await readdir(env.root),['data','repo']);
 }finally{await rm(env.root,{recursive:true,force:true});}
});

test('dois dumps ilegíveis e arquivos alheios não expulsam as três cópias recuperáveis',async()=>{
 const env=await fixture(),defaultRoot=join(env.root,'padrao'),dest=join(defaultRoot,'data');
 try{
  for(let day=1;day<=5;day++)await legacyBackup(dest,`2020010${day}-000000`,env.id,env.data);
  for(const day of [4,5])await writeFile(join(dest,`2020010${day}-000000`,'agent-control-IspAgent-202001010330','database.dump'),'corrupt');
  await writeFile(join(dest,'20200101-000000','dados-alheios'),'preservar');
  await runPersonalBackupRotate([env.file],{defaultRoot,dump,listDump,now:new Date(2026,10,20)});
  assert.equal((await stampDirs(dest)).length,6);
  assert.equal(await readFile(join(dest,'20200101-000000','dados-alheios'),'utf8'),'preservar');
 }finally{await rm(env.root,{recursive:true,force:true});}
});


test('retoma exclusão interrompida só para o inode comprovado da instalação',async()=>{
 const env=await fixture(),defaultRoot=join(env.root,'padrao'),dest=join(defaultRoot,'data');
 try{
  await mkdir(dest,{recursive:true});
  const setup=async(matches:boolean)=>{
   const id=randomUUID(),dir=join(dest,'.removendo-'+id),marker=join(dest,'.retencao-'+id+'.json');
   await mkdir(dir);
   const info=await lstat(dir,{bigint:true});
   await writeFile(marker,JSON.stringify({projectId:env.id,dataDirectory:env.data,dev:String(info.dev),ino:matches?String(info.ino):'0'}));
   return dir;
  };
  const pending=await setup(true),foreign=await setup(false);
  await runPersonalBackupRotate([env.file],{defaultRoot,dump,listDump});
  await assert.rejects(lstat(pending),{code:'ENOENT'});
  assert.ok((await lstat(foreign)).isDirectory());
 }finally{await rm(env.root,{recursive:true,force:true});}
});

test('retenção degradada em rodadas seguidas repete o alerta com a contagem e zera quando volta ao normal',async()=>{
 const env=await fixture(),defaultRoot=join(env.root,'padrao'),dest=join(defaultRoot,'data');
 await mkdir(dest,{recursive:true});
 for(let day=1;day<=7;day++)await legacyBackup(dest,`2020010${day}-000000`,env.id,env.data);
 const sent:string[]=[];
 const degradedRound=async(day:number)=>{
  let checks=0;
  const guardedList=async()=>{checks+=1;if(checks===1)return;await chmod(dest,0o500);};
  await assert.rejects(runPersonalBackupRotate([env.file],{now:new Date(2026,10,day,3,30,0),dump,defaultRoot,listDump:guardedList,notify:async(_dir,body)=>{sent.push(body);}}),RetentionDegradedRefusal);
  await chmod(dest,0o700);
 };
 try{
  await degradedRound(20);await degradedRound(21);await degradedRound(22);
  assert.deepEqual(sent,[retentionDegradedNotice,retentionRepeatedNotice(2),retentionRepeatedNotice(3)]);
  assert.equal(JSON.parse(await readFile(join(env.data,backupRotateStatusFile),'utf8')).degradedRounds,3);
  await runPersonalBackupRotate([env.file],{now:new Date(2026,10,23,3,30,0),dump,defaultRoot,listDump,notify:async()=>{}});
  const status=JSON.parse(await readFile(join(env.data,backupRotateStatusFile),'utf8'));
  assert.equal(status.retention,'ok');assert.equal(status.degradedRounds,0);
 }finally{await chmod(dest,0o700).catch(()=>{});await rm(env.root,{recursive:true,force:true});}
});

test('backup novo íntegro com falha ao apagar os antigos: estados distintos, aviso e saída de degradação',async()=>{
 const env=await fixture();
 const defaultRoot=join(env.root,'padrao');
 const dest=join(defaultRoot,'data');
 await mkdir(dest,{recursive:true});
 for(let day=1;day<=7;day++)await legacyBackup(dest,`2020010${day}-000000`,env.id,env.data);
 const sent:string[]=[];
 const now=new Date(2026,10,20,3,30,0);
 // Depois da conferência do backup novo a pasta pai fica só de leitura: a retirada dos antigos falha.
 let checks=0;
 const guardedList=async()=>{checks+=1;if(checks===1)return;await chmod(dest,0o500);};
 try{
  await assert.rejects(
   runPersonalBackupRotate([env.file],{now,dump,defaultRoot,listDump:guardedList,notify:async(_dir,body)=>{sent.push(body);}}),
   (error:unknown)=>error instanceof RetentionDegradedRefusal&&error.code==='BACKUP_RETENTION_DEGRADED'&&error.failed>=1
    &&error.lines.some(line=>line.includes('cópia ok; envio externo não configurado; retenção degradada'))
    &&error.lines.some(line=>line.startsWith('Alerta:'))&&error.lines.every(line=>!line.includes('s3cret')));
  assert.deepEqual(sent,[retentionDegradedNotice]);
  await chmod(dest,0o700);
  const kept=await stampDirs(dest);
  assert.equal(kept.includes(personalBackupRotateStamp(now)),true,'o backup novo continua lá');
  assert.equal(kept.length,8,'nada antigo foi perdido nem meio apagado');
  const status=JSON.parse(await readFile(join(env.data,backupRotateStatusFile),'utf8'));
  assert.equal(status.copy,'ok');assert.equal(status.offsite,'not-configured');assert.equal(status.retention,'degraded');assert.ok(status.failed>=1);
  // A rodada seguinte, com a pasta de novo gravável, termina o serviço e volta a zero.
  const lines=await runPersonalBackupRotate([env.file],{now:new Date(2026,10,21,3,30,0),dump,defaultRoot,listDump,notify:async()=>{}});
  assert.ok(lines.some(line=>line.includes('retenção ok')));
  assert.equal((await stampDirs(dest)).length,7);
  assert.equal(JSON.parse(await readFile(join(env.data,backupRotateStatusFile),'utf8')).retention,'ok');
 }finally{await chmod(dest,0o700).catch(()=>{});await rm(env.root,{recursive:true,force:true});}
});

/** The only `agent-control-*` folder inside one dated backup. */
async function innerOf(dest:string,stamp:string){
 const name=(await readdir(join(dest,stamp))).find(entry=>entry.startsWith('agent-control-'));
 assert.ok(name);
 return join(dest,stamp,name);
}

async function stableData(data:string){
 await mkdir(join(data,'accounts','claude'),{recursive:true,mode:0o700});
 await writeFile(join(data,'accounts','claude','login.json'),'{"login":"estavel"}',{mode:0o600});
 await mkdir(join(data,'verificacoes'),{recursive:true,mode:0o700});
 await writeFile(join(data,'verificacoes','relatorio.json'),'{"ok":true}',{mode:0o600});
}

test('com dedupe os arquivos iguais ao backup anterior são o mesmo inode e o restore-check passa',async()=>{
 const env=await fixture();
 const dest=join(env.root,'backups');
 await stableData(env.data);
 try{
  const first=new Date(2026,10,20,3,30,0),second=new Date(2026,10,21,3,30,0);
  await runPersonalBackupRotate([env.file,dest],{now:first,dump,listDump});
  await writeFile(join(env.data,'marker.txt'),'mudou',{mode:0o600});
  const lines=await runPersonalBackupRotate([env.file,dest],{now:second,dump,listDump});
  assert.ok(lines.some(line=>/^Deduplicação: 3 arquivo\(s\) iguais/.test(line)),lines.join('\n'));
  const older=await innerOf(dest,personalBackupRotateStamp(first)),newer=await innerOf(dest,personalBackupRotateStamp(second));
  for(const rel of ['accounts/claude/login.json','verificacoes/relatorio.json']){
   const a=await lstat(join(older,'data',rel)),b=await lstat(join(newer,'data',rel));
   assert.equal(b.ino,a.ino,rel);
   assert.equal(b.nlink,2);
   assert.equal(b.mode&0o777,0o600);
  }
  assert.notEqual((await lstat(join(newer,'data','marker.txt'))).ino,(await lstat(join(older,'data','marker.txt'))).ino,'o arquivo que mudou é cópia nova');
  assert.equal(await readFile(join(newer,'data','marker.txt'),'utf8'),'mudou');
  assert.equal(await readFile(join(older,'data','marker.txt'),'utf8'),'s3cret-marker');
  for(const live of ['accounts/claude/login.json','marker.txt'])assert.equal((await lstat(join(env.data,live))).nlink,1,'o arquivo vivo nunca é ligado');
  assert.match((await runPersonalRestoreCheck([newer],{listDump})).join(' '),/^MANIFEST.txt confere \(\d+ arquivos\)\. database.dump é legível\.$/);
  assert.match((await runPersonalRestoreCheck([older],{listDump})).join(' '),/^MANIFEST.txt confere /);
 }finally{await rm(env.root,{recursive:true,force:true});}
});

test('dedupe desligado copia tudo, e um backup anterior adulterado nunca liga o arquivo vivo',async()=>{
 const off=await fixture({storage:{backups:{dedupe:false}}});
 const on=await fixture();
 try{
  await stableData(off.data);
  const dest=join(off.root,'backups');
  const first=new Date(2026,10,20,3,30,0),second=new Date(2026,10,21,3,30,0);
  await runPersonalBackupRotate([off.file,dest],{now:first,dump,listDump});
  const lines=await runPersonalBackupRotate([off.file,dest],{now:second,dump,listDump});
  assert.equal(lines.some(line=>line.startsWith('Deduplicação')),false);
  assert.equal((await lstat(join(await innerOf(dest,personalBackupRotateStamp(second)),'data','accounts','claude','login.json'))).nlink,1);

  await stableData(on.data);
  const target=join(on.root,'backups');
  await runPersonalBackupRotate([on.file,target],{now:first,dump,listDump});
  const older=await innerOf(target,personalBackupRotateStamp(first));
  // Um diretório do backup anterior trocado por link para os dados vivos, e um arquivo que já é o inode vivo.
  await rm(join(older,'data','accounts'),{recursive:true});
  await symlink(join(on.data,'accounts'),join(older,'data','accounts'));
  await unlink(join(older,'data','verificacoes','relatorio.json'));
  await link(join(on.data,'verificacoes','relatorio.json'),join(older,'data','verificacoes','relatorio.json'));
  await runPersonalBackupRotate([on.file,target],{now:second,dump,listDump}).catch(()=>undefined);
  const newer=await innerOf(target,personalBackupRotateStamp(second));
  const live=await lstat(join(on.data,'verificacoes','relatorio.json'));
  assert.notEqual((await lstat(join(newer,'data','verificacoes','relatorio.json'))).ino,live.ino);
  assert.notEqual((await lstat(join(newer,'data','accounts','claude','login.json'))).ino,(await lstat(join(on.data,'accounts','claude','login.json'))).ino);
  assert.equal(live.nlink,2,'só o vínculo feito pelo teste');
  await runPersonalRestoreCheck([newer],{listDump});
 }finally{
  await rm(off.root,{recursive:true,force:true});
  await rm(on.root,{recursive:true,force:true});
 }
});

test('avulso velho com o prefixo da instalação sai só depois de um backup datado aprovado; os de outro prefixo ficam',async()=>{
 const env=await fixture();
 const defaultRoot=join(env.root,'padrao');
 const dest=personalBackupDefaultDestination(env.file,defaultRoot);
 const prefix=dest.slice(defaultRoot.length+1);
 const now=new Date();
 const old=new Date(now.getTime()-10*24*60*60*1000),recent=new Date(now.getTime()-2*24*60*60*1000);
 const age=async(paths:string[],when:Date)=>{for(const path of paths.reverse())await utimes(path,when,when);};
 /** A copy of an installation in the personal:backup shape, owned by `id`. */
 const loose=async(name:string,when:Date,id=env.id,dataDirectory=env.data)=>{
  const folder=join(defaultRoot,name),inner=join(folder,'agent-control-IspAgent-202611200358');
  await mkdir(inner,{recursive:true});
  await writeFile(join(inner,'installation.json'),JSON.stringify({project:{id},dataDirectory}));
  await age([folder,inner,join(inner,'installation.json')],when);
  return folder;
 };
 /** A folder holding only the files given, by name. */
 const files=async(name:string,when:Date,...names:string[])=>{
  const folder=join(defaultRoot,name);
  await mkdir(folder,{recursive:true});
  for(const file of names)await writeFile(join(folder,file),'x');
  await age([folder,...names.map(file=>join(folder,file))],when);
  return folder;
 };
 try{
  await mkdir(dest,{recursive:true});
  const gone=await loose(`${prefix}-antes-retirada-20261120`,old);
  const dbOnly=await files(`${prefix}-db-pre116-abc`,old,'database.dump');
  const fresh=await loose(`${prefix}-antes-hoje`,recent);
  const other=await loose('nexo-antes-imagem-20261120',old);
  const otherKind=await files(`${prefix}-outra-coisa`,old,'database.dump');
  const keys=await files(`${prefix}-antes-chaves`,old,'chaves.txt');
  const mixed=await files(`${prefix}-db-com-nota`,old,'database.dump','LEIA.txt');
  const foreign=await loose(`${prefix}-antes-alheia`,old,randomUUID());
  const elsewhere=await loose(`${prefix}-antes-outro-dado`,old,env.id,join(env.root,'outro'));
  const dated=join(defaultRoot,`${prefix}-antes-destino`);
  await mkdir(join(dated,'20261101-030000'),{recursive:true});
  await age([dated,join(dated,'20261101-030000')],old);
  const outside=join(env.root,'fora');
  await mkdir(outside);
  await utimes(outside,old,old);
  await symlink(outside,join(defaultRoot,`${prefix}-antes-link`));
  // Conferência do backup novo falha: nenhum avulso sai.
  await assert.rejects(runPersonalBackupRotate([env.file],{now,dump,defaultRoot,listDump:async()=>{throw new Error('ilegível');}}),RestoreCheckRefusal);
  for(const folder of [gone,dbOnly])await lstat(folder);
  const later=new Date(now.getTime()+1000);
  const lines=await runPersonalBackupRotate([env.file],{now:later,dump,defaultRoot,listDump});
  assert.match(lines.join('\n'),/Removidos: 2/);
  await assert.rejects(lstat(gone));
  await assert.rejects(lstat(dbOnly));
  for(const folder of [fresh,other,otherKind,keys,mixed,foreign,elsewhere,dated])assert.equal((await lstat(folder)).isDirectory(),true,folder);
  assert.equal((await readFile(join(keys,'chaves.txt'),'utf8')),'x');
  assert.equal((await lstat(join(defaultRoot,`${prefix}-antes-link`))).isSymbolicLink(),true);
  await lstat(outside);
  assert.equal((await readdir(defaultRoot)).some(name=>name.startsWith('.removendo-')||name.startsWith('.retencao-')),false);
 }finally{await rm(env.root,{recursive:true,force:true});}
});

test('storage.backups.keepLoose guarda o avulso pelo nome',async()=>{
 const env=await fixture();
 const defaultRoot=join(env.root,'padrao');
 const prefix=personalBackupDefaultDestination(env.file,defaultRoot).slice(defaultRoot.length+1);
 const kept=`${prefix}-antes-opus-high-20261120-035847`,dropped=`${prefix}-antes-t6-20261120-1751`;
 const body=JSON.parse(await readFile(env.file,'utf8'));
 body.storage={backups:{keepLoose:[kept]}};
 await writeFile(env.file,JSON.stringify(body)+'\n',{mode:0o600});
 const old=new Date(Date.now()-10*24*60*60*1000);
 try{
  for(const folder of [kept,dropped]){
   const inner=join(defaultRoot,folder,'agent-control-IspAgent-202611200358');
   await mkdir(inner,{recursive:true});
   await writeFile(join(inner,'installation.json'),JSON.stringify({project:{id:env.id},dataDirectory:env.data}));
   for(const path of [join(inner,'installation.json'),inner,join(defaultRoot,folder)])await utimes(path,old,old);
  }
  const lines=await runPersonalBackupRotate([env.file],{now:new Date(),dump,defaultRoot,listDump});
  assert.match(lines.join('\n'),/Removidos: 1/);
  await lstat(join(defaultRoot,kept));
  await assert.rejects(lstat(join(defaultRoot,dropped)));
 }finally{await rm(env.root,{recursive:true,force:true});}
});
