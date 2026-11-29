// The host disk is not what this file proves: a fixed reading keeps a server disk near 95% from refusing these flows.
import {useFixedDisk} from './fixtures/fixed-disk.ts';
useFixedDisk();
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {chmod,lstat,mkdir,mkdtemp,readdir,readFile,realpath,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {addProviderAccount} from '../src/account-add.ts';
import {GEMINI_MODEL} from '../src/account-roles.ts';
import {Capacity,CapacityPolicy} from '../src/capacity.ts';
import {Refusal} from '../src/contracts.ts';
import {resolveExamChain} from '../src/exam-team.ts';
import {assertFreshGeminiSession,GEMINI_TOKEN_FILE,geminiAccessExpiresAt,geminiCliArgs,geminiFailureCode,readGeminiOutput} from '../src/gemini-cli.ts';
import {Ledger} from '../src/ledger.ts';
import {NativeExecutionRequest} from '../src/native-execution-shared.ts';
import {applyPersonalCombo} from '../src/personal-combos.ts';
import {PERSONAL_EGRESS_HOSTS} from '../src/personal-egress.ts';
import {loginNotices} from '../src/personal-health.ts';
import {staleGeminiLogin,staleLoginNotices} from '../src/personal-watch.ts';
import {Projects} from '../src/projects.ts';
import {runSimpleWorker,simpleCliArgs,type HostJob} from '../src/simple-execution-worker.ts';
import {worktreeGit} from '../src/simple-worktree.ts';
import {isolatedDatabase} from './fixtures/isolated-database.ts';

const refused=(code:string)=>(error:unknown)=>error instanceof Refusal&&error.code===code;
const databaseUrl=process.env.AC_TEST_DATABASE_URL;
const skip=databaseUrl?false:'AC_TEST_DATABASE_URL is unset';
const verdictSchema={type:'object',properties:{verdict:{type:'string'}},required:['verdict']};

test('agy argv: a fresh headless session, Neon at high, the programmer edits, every other role plans with commands denied',()=>{
 assert.equal(GEMINI_MODEL,'gemini-4-neon');
 const writer=geminiCliArgs({writer:true,model:GEMINI_MODEL,effort:'xhigh',task:'alterar original'});
 assert.deepEqual(writer.slice(0,6),['--model','gemini-4-neon','--effort','high','--output-format','json']);
 assert.deepEqual(writer.slice(-2),['--print','alterar original']);
 assert.ok(writer.includes('--dangerously-skip-permissions')&&writer[writer.indexOf('--mode')+1]==='accept-edits');
 assert.ok(writer.includes('--disable-slash-commands'));
 assert.deepEqual(JSON.parse(writer[writer.indexOf('--settings')+1]!),{allowNonWorkspaceAccess:false,trustedWorkspaces:[],enableTerminalSandbox:true});
 const reader=geminiCliArgs({writer:false,model:GEMINI_MODEL,effort:'high',task:'revisar',outputSchema:verdictSchema});
 assert.equal(reader[reader.indexOf('--mode')+1],'plan');
 assert.ok(!reader.includes('--dangerously-skip-permissions'));
 assert.deepEqual(JSON.parse(reader[reader.indexOf('--settings')+1]!).permissions,{deny:['command(*)','mcp(*)']});
 assert.deepEqual(JSON.parse(reader[reader.indexOf('--json-schema')+1]!),verdictSchema);
 for(const args of [writer,reader])assertFreshGeminiSession(args);
 for(const flag of ['--continue','-c','--conversation','-r','--resume','--input-format'])
  assert.throws(()=>assertFreshGeminiSession([flag,'x','--print','tarefa']),refused('REVIEW_SESSION_NOT_FRESH'),flag);
 // The prompt may say anything, flags in it do not count; a prompt not right after --print does.
 assertFreshGeminiSession(['--model','m','--print','use --continue -c']);
 assert.throws(()=>assertFreshGeminiSession(['--print','x','extra']),refused('REVIEW_SESSION_NOT_FRESH'));
 assert.throws(()=>geminiCliArgs({writer:true,model:GEMINI_MODEL,effort:'high',task:'x'.repeat(130*1024)}),refused('EXECUTION_TASK_TOO_LARGE'));
});

test('agy reply: tokens, structured verdict, and quota or login failures that move the reserve chain on',()=>{
 const usage={input_tokens:120,output_tokens:30,thinking_tokens:12,cache_read_tokens:40,total_tokens:150};
 const ok=readGeminiOutput(JSON.stringify({conversation_id:'c1',status:'SUCCESS',response:'pronto',usage}),'',0,false);
 assert.deepEqual(ok,{output:'pronto',tokensUsed:150,counters:{input:120,output:30,cache:40,reasoning:12},nativeSessionId:null});
 const verdict=readGeminiOutput(JSON.stringify({status:'SUCCESS',response:'ok',structured_output:{verdict:'approve'},usage}),'',0,true);
 assert.equal(verdict.output,'{"verdict":"approve"}');
 assert.equal(readGeminiOutput(JSON.stringify({status:'SUCCESS',response:'Resultado: {"verdict":"reject"} fim'}),'',0,true).output,'{"verdict":"reject"}');
 // Exactly the document agy 1.5.19 prints without a login (seen offline, no network).
 const noLogin='{"conversation_id":"","status":"ERROR","response":"","error":"authentication failed or timed out","duration_seconds":0,"num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0},"finished_reason":"error"}';
 assert.throws(()=>readGeminiOutput(noLogin,"Error: authentication required. Run 'agy' to log in, then retry.",1,false),refused('PROVIDER_AUTH_FAILED'));
 const limit=JSON.stringify({status:'ERROR',response:'',error:'RESOURCE_EXHAUSTED: You have exhausted your capacity on this model. Your quota will reset after 3h.',finished_reason:'error'});
 assert.throws(()=>readGeminiOutput(limit,'',1,false),refused('PROVIDER_USAGE_LIMIT'));
 assert.throws(()=>readGeminiOutput(JSON.stringify({status:'SUCCESS',response:'parcial',finished_reason:'print_timeout'}),'',0,false),refused('EXECUTION_NATIVE_TURN_FAILED'));
 assert.throws(()=>readGeminiOutput('not json','boom',1,false),refused('EXECUTION_NATIVE_FAILED'));
 assert.equal(geminiFailureCode(['429 Too Many Requests']),'PROVIDER_USAGE_LIMIT');
 assert.equal(geminiFailureCode(['UNAUTHENTICATED: token expired or revoked']),'PROVIDER_AUTH_FAILED');
 assert.equal(geminiFailureCode(['tool failed: file not found']),null);
});

test('login staleness reads only the expiry of the token file, and egress opens just the Gemini API, token and account hosts',async()=>{
 assert.equal(geminiAccessExpiresAt({access_token:'secret-value',expiry:'2026-11-01T00:00:00Z'}),Date.parse('2026-11-01T00:00:00Z'));
 assert.equal(geminiAccessExpiresAt({expiry_date:1_700_000_000}),1_700_000_000_000);
 assert.equal(geminiAccessExpiresAt('opaque'),null);
 const now=new Date('2026-11-29T12:00:00Z');
 assert.equal(staleGeminiLogin({expiry:'2026-11-27T00:00:00Z'},now),null);
 assert.deepEqual(staleGeminiLogin({expiry:'2026-11-10T00:00:00Z'},now),new Date('2026-11-10T00:00:00Z'));
 assert.equal(staleGeminiLogin({expiry:'2026-11-10T00:00:00Z'},now,Date.parse('2026-11-28T00:00:00Z')),null);
 const id=randomUUID();
 const files:Record<string,string>={[join('/r',id,GEMINI_TOKEN_FILE)]:JSON.stringify({expiry:'2026-11-10T00:00:00Z'})};
 const read=async(path:string)=>{if(!(path in files))throw Object.assign(new Error('ENOENT'),{code:'ENOENT'});return files[path]!;};
 const [stale]=await staleLoginNotices('/r',[{id,provider:'gemini'}],now,'inst.json',read,async()=>null);
 assert.match(stale!.text,/O login do Gemini .* account-add inst.json gemini Gemini/);
 assert.deepEqual(await loginNotices('/r',[{id,provider:'gemini'}],now,'inst.json',read),[]);
 const missing=randomUUID();
 assert.match((await loginNotices('/r',[{id:missing,provider:'gemini'}],now,'inst.json',read))[0]!.text,/O Gemini está sem login válido/);
 for(const host of ['cloudcode-pa.googleapis.com','oauth2.googleapis.com','www.googleapis.com'])assert.ok((PERSONAL_EGRESS_HOSTS as readonly string[]).includes(host),host);
 assert.ok(!(PERSONAL_EGRESS_HOSTS as readonly string[]).includes('play.googleapis.com'));
});

test('exam team: a Gemini seat stays skipped in modules 1-9 even when @gemini is mapped',()=>{
 const accounts=[{id:randomUUID(),label:'Gemini',provider:'gemini',enabled:true}];
 const {seats,skipped}=resolveExamChain([{provider:'gemini',model:GEMINI_MODEL,effort:'high',account:'@gemini'}],{accountRoles:{gemini:'Gemini'}},accounts);
 assert.deepEqual(seats,[]);
 assert.deepEqual(skipped.map(item=>item.reason),['EXAM_TEAM_GEMINI_UNSUPPORTED']);
});

/** A fake `agy` on PATH: records argv, HOME, cwd and the environment names, then acts as `$HOME/fake-mode` says. */
const FAKE_AGY=`#!/bin/sh
rec="$HOME/fake-record"
: > "$rec"
for a in "$@"; do printf '%s\\n' "$a" >> "$rec"; done
printf 'HOME=%s\\nPWD=%s\\nDBUS=%s\\n' "$HOME" "$(pwd)" "\${DBUS_SESSION_BUS_ADDRESS:-none}" >> "$rec"
mode=$(cat "$HOME/fake-mode")
case "$mode" in
 write) printf 'changed\\n' > original; printf 'refreshed' >> "$HOME/${GEMINI_TOKEN_FILE}"
  printf '%s' '{"conversation_id":"c","status":"SUCCESS","response":"feito","usage":{"input_tokens":10,"output_tokens":5,"thinking_tokens":1,"cache_read_tokens":2,"total_tokens":15}}';;
 read) if printf 'x' > original 2>/dev/null; then echo WROTE >> "$rec"; else echo DENIED >> "$rec"; fi
  printf '%s' '{"status":"SUCCESS","response":"ok","structured_output":{"verdict":"approve"}}';;
 limit) printf '%s' '{"status":"ERROR","response":"","error":"RESOURCE_EXHAUSTED: quota exceeded for gemini-4-neon","finished_reason":"error"}'; exit 1;;
 auth) echo "Error: authentication required. Run 'agy' to log in, then retry." >&2
  printf '%s' '{"status":"ERROR","response":"","error":"authentication failed or timed out","finished_reason":"error"}'; exit 1;;
esac
`;

async function workerFixture(role:'programmer'|'reviewer'){
 const root=await realpath(await mkdtemp(join(tmpdir(),'ac-gemini-test-'))),repo=join(root,'repo'),data=join(root,'data'),bin=join(root,'bin');
 const home=join(data,'accounts',randomUUID()),job=join(data,'native',randomUUID());
 await mkdir(repo);await mkdir(join(home,'.gemini','antigravity-cli'),{recursive:true,mode:0o700});await mkdir(join(job,'output'),{recursive:true});await mkdir(bin);
 await writeFile(join(home,GEMINI_TOKEN_FILE),JSON.stringify({access_token:'fixture-gemini-access-value',refresh_token:'fixture-gemini-refresh-value',expiry:'2026-11-29T13:00:00Z'}),{mode:0o600});
 await writeFile(join(bin,'agy'),FAKE_AGY,{mode:0o700});
 await worktreeGit(repo,['init','-q']);
 await writeFile(join(repo,'original'),'base\n');
 await worktreeGit(repo,['add','.']);await worktreeGit(repo,['commit','-qm','base']);
 const commit=(await worktreeGit(repo,['rev-parse','HEAD'])).trim();
 const input=NativeExecutionRequest.parse(role==='programmer'
  ?{jobId:randomUUID(),intentId:randomUUID(),grantId:randomUUID(),sessionId:randomUUID(),role,base:commit,writePaths:['original'],task:'alterar original'}
  :{jobId:randomUUID(),intentId:randomUUID(),grantId:randomUUID(),sessionId:randomUUID(),role,base:commit,writePaths:[],artifactId:randomUUID(),outputSchema:verdictSchema,task:'revisar original'});
 const spec:HostJob={input,repo,home,dataDirectory:data,provider:'gemini',model:GEMINI_MODEL,effort:'high'};
 const result=async()=>JSON.parse(await readFile(join(job,'output','execution-result.json'),'utf8'));
 const record=async()=>(await readFile(join(home,'fake-record'),'utf8')).split('\n');
 return {root,repo,home,job,bin,spec,result,record};
}

async function withFakePath<T>(bin:string,run:()=>Promise<T>){
 const path=process.env.PATH,dbus=process.env.DBUS_SESSION_BUS_ADDRESS;
 process.env.PATH=bin+':'+path;process.env.DBUS_SESSION_BUS_ADDRESS='unix:path=/fixture/bus';
 try{return await run();}finally{process.env.PATH=path;if(dbus===undefined)delete process.env.DBUS_SESSION_BUS_ADDRESS;else process.env.DBUS_SESSION_BUS_ADDRESS=dbus;}
}

test('simple worker with a fake agy: the programmer edits its checkout on the real account home and the token refresh stays there',async()=>{
 const f=await workerFixture('programmer');
 try{
  await writeFile(join(f.home,'fake-mode'),'write');
  const before=await stat(join(f.home,GEMINI_TOKEN_FILE));
  await withFakePath(f.bin,()=>runSimpleWorker(f.job,f.spec));
  const result=await f.result();
  assert.equal(result.failureCode,null);
  assert.equal(result.output,'feito');
  assert.equal(result.normalizedTokensUsed,15);
  const record=await f.record();
  assert.ok(record.includes('HOME='+f.home));
  assert.ok(record.includes('DBUS=none'),'no D-Bus: agy keeps the token in its file, never in a keyring');
  assert.ok(record.some(line=>line.startsWith('PWD='+join(f.job,'work'))));
  assert.deepEqual(record.slice(0,4),['--model','gemini-4-neon','--effort','high']);
  assert.ok(record.includes('accept-edits')&&record.includes('--dangerously-skip-permissions'));
  // The refresh wrote the real home (same inode), not a copy.
  const after=await stat(join(f.home,GEMINI_TOKEN_FILE));
  assert.equal(after.ino,before.ino);
  assert.match(await readFile(join(f.home,GEMINI_TOKEN_FILE),'utf8'),/refreshed$/);
  const artifact=JSON.parse(await readFile(join(f.job,'output','artifact.json'),'utf8'));
  assert.equal((await worktreeGit(f.repo,['show',artifact.commit+':original'])).trim(),'changed');
  assert.deepEqual(simpleCliArgs(f.spec,'/x','t').slice(-2),['--print','t']);
 }finally{await rm(f.root,{recursive:true,force:true});}
});

test('simple worker with a fake agy: a reviewer runs in plan mode under Landlock, cannot write the checkout and returns its verdict',async()=>{
 const f=await workerFixture('reviewer');
 try{
  await writeFile(join(f.home,'fake-mode'),'read');
  await withFakePath(f.bin,()=>runSimpleWorker(f.job,f.spec));
  const result=await f.result();
  assert.equal(result.failureCode,null);
  assert.deepEqual(JSON.parse(result.output),{verdict:'approve'});
  const record=await f.record();
  assert.ok(record.includes('DENIED'),'the shared checkout is read-only for the reviewer');
  assert.ok(record.includes('plan')&&!record.includes('--dangerously-skip-permissions'));
  assert.ok(record.includes('--json-schema'));
  assert.equal((await readFile(join(f.repo,'original'),'utf8')).trim(),'base');
 }finally{await rm(f.root,{recursive:true,force:true});}
});

test('simple worker with a fake agy: quota, login refusal and a missing token file end in the codes the reserve chain reads',async()=>{
 for(const [mode,code] of [['limit','PROVIDER_USAGE_LIMIT'],['auth','PROVIDER_AUTH_FAILED']] as const){
  const f=await workerFixture('programmer');
  try{
   await writeFile(join(f.home,'fake-mode'),mode);
   await withFakePath(f.bin,()=>runSimpleWorker(f.job,f.spec));
   assert.equal((await f.result()).failureCode,code,mode);
  }finally{await rm(f.root,{recursive:true,force:true});}
 }
 const f=await workerFixture('programmer');
 try{
  await rm(join(f.home,GEMINI_TOKEN_FILE));
  await writeFile(join(f.home,'fake-mode'),'write');
  await withFakePath(f.bin,()=>runSimpleWorker(f.job,f.spec));
  assert.equal((await f.result()).failureCode,'PROVIDER_AUTH_FAILED');
  await assert.rejects(readFile(join(f.home,'fake-record')),/ENOENT/,'agy never runs without its login');
 }finally{await rm(f.root,{recursive:true,force:true});}
});

async function accountFixture(t:{after:(fn:()=>Promise<void>)=>void},label:string){
 const fixture=await isolatedDatabase(databaseUrl!,label);
 const area=await realpath(await mkdtemp(join(tmpdir(),'ac-gemini-account-')));
 const ledger=new Ledger(fixture.url);
 const path=process.env.PATH;
 t.after(async()=>{process.env.PATH=path;await ledger.close();await fixture.close();await rm(area,{recursive:true,force:true});});
 const repo=join(area,'repo'),data=join(area,'data'),homes=join(data,'accounts'),bin=join(area,'bin');
 await mkdir(repo,{mode:0o700});await mkdir(homes,{recursive:true,mode:0o700});await chmod(data,0o700);await mkdir(bin);
 execFileSync('git',['init','-q','-b','main',repo]);
 const owner='owner@example.com',projectId=randomUUID();
 await ledger.migrate();
 await new Projects(ledger).register([{id:projectId,label:'p',repo,owner}]);
 const config=(extra:Record<string,unknown>={})=>({activation:'personal',accountHomesDirectory:homes,dataDirectory:data,project:{id:projectId,label:'p',repo,owner},projects:[],...extra}) as never;
 const login=async(name:string,mode=0o700)=>{
  const dir=join(homes,name);
  await mkdir(join(dir,'.gemini','antigravity-cli'),{recursive:true});await mkdir(join(dir,'.config','antigravity'),{recursive:true});
  await writeFile(join(dir,GEMINI_TOKEN_FILE),'{"access_token":"fixture-adopt-value"}',{mode:0o600});
  await chmod(dir,mode);
  return dir;
 };
 const accounts=async()=>Number((await ledger.pool.query('SELECT count(*)::int n FROM ac_accounts')).rows[0].n);
 return {ledger,area,homes,bin,config,login,accounts,owner,projectId,path};
}

test('account-add gemini --adotar-home moves the login folder (same inode, no copy) into the new account home and refuses unsafe sources',{skip},async t=>{
 const f=await accountFixture(t,'geminiadopt');
 const add=(dir:string,extra?:Record<string,unknown>)=>addProviderAccount(f.config(extra),f.ledger,{provider:'gemini',label:'Gemini'},{adoptHome:dir});
 // Refusals: nothing moves and no account is registered.
 const outside=join(f.area,'.gemini-fora');
 await mkdir(join(outside,'.gemini','antigravity-cli'),{recursive:true,mode:0o700});await writeFile(join(outside,GEMINI_TOKEN_FILE),'x',{mode:0o600});
 await assert.rejects(add(outside),refused('ACCOUNT_ADOPT_OUTSIDE_HOMES'));
 await symlink(outside,join(f.homes,'.gemini-link'));
 await assert.rejects(add(join(f.homes,'.gemini-link')),refused('ACCOUNT_ADOPT_SOURCE_UNSAFE'));
 const open=await f.login('.gemini-aberta',0o755);
 await assert.rejects(add(open),refused('ACCOUNT_ADOPT_SOURCE_MODE'));
 const empty=await f.login('.gemini-vazia');
 await rm(join(empty,GEMINI_TOKEN_FILE));
 await assert.rejects(add(empty),refused('ACCOUNT_ADOPT_LOGIN_MISSING'));
 const linked=await f.login('.gemini-token-link');
 await rm(join(linked,GEMINI_TOKEN_FILE));await symlink(join(outside,GEMINI_TOKEN_FILE),join(linked,GEMINI_TOKEN_FILE));
 await assert.rejects(add(linked),refused('ACCOUNT_ADOPT_SOURCE_UNSAFE'));
 await assert.rejects(addProviderAccount(f.config(),f.ledger,{provider:'codex',label:'Codex'},{adoptHome:open}),refused('ACCOUNT_ADOPT_PROVIDER_UNSUPPORTED'));
 // The owner's cap applies: Neon is registered at high.
 const good=await f.login('.gemini-ajust');
 await assert.rejects(add(good,{accountCaps:{Gemini:{maxEffort:'medium'}}}),refused('COMBO_ACCOUNT_CAP_EXCEEDED'));
 assert.equal(await f.accounts(),0);
 const before=await lstat(good);
 const added=await add(good,{accountCaps:{Gemini:{models:[GEMINI_MODEL],maxEffort:'high'}}});
 assert.equal(added.state,'active');
 const home=join(f.homes,added.accountId),after=await lstat(home);
 assert.equal(after.ino,before.ino);assert.equal(after.dev,before.dev);
 await assert.rejects(lstat(good),/ENOENT/);
 assert.equal(await readFile(join(home,GEMINI_TOKEN_FILE),'utf8'),'{"access_token":"fixture-adopt-value"}');
 const row=(await f.ledger.pool.query('SELECT home_device,home_inode FROM ac_account_homes WHERE account_id=$1',[added.accountId])).rows[0];
 assert.deepEqual(row,{home_device:String(after.dev),home_inode:String(after.ino)});
 assert.deepEqual((await f.ledger.pool.query('SELECT a.provider,a.enabled,p.model,p.effort,p.role FROM ac_accounts a JOIN ac_profiles p ON p.account_id=a.id WHERE a.id=$1',[added.accountId])).rows,
  [{provider:'gemini',enabled:true,model:'gemini-4-neon',effort:'high',role:'programmer'}]);
 // An account home is never adopted again.
 await assert.rejects(add(home),refused('ACCOUNT_ADOPT_SOURCE_INVALID'));
 assert.equal(await f.accounts(),1);
});

test('account-add gemini logs in through agy in a terminal, and is refused without one',{skip},async t=>{
 const f=await accountFixture(t,'geminilogin');
 const seen=join(f.area,'seen');
 await writeFile(join(f.bin,'agy'),['#!/bin/sh',`printf '%s|%s|%s\\n' "$*" "$HOME" "\${DBUS_SESSION_BUS_ADDRESS:-none}" > "${seen}"`,
  `mkdir -p "$HOME/.gemini/antigravity-cli" "$HOME/.config/antigravity"`,`printf 'tok' > "$HOME/${GEMINI_TOKEN_FILE}"`,`chmod 600 "$HOME/${GEMINI_TOKEN_FILE}"`].join('\n')+'\n',{mode:0o700});
 process.env.PATH=f.bin+':'+f.path;
 await assert.rejects(addProviderAccount(f.config(),f.ledger,{provider:'gemini',label:'Gemini'}),refused('GEMINI_LOGIN_TERMINAL_REQUIRED'));
 await assert.rejects(readFile(seen),/ENOENT/);
 const added=await addProviderAccount(f.config(),f.ledger,{provider:'gemini',label:'Gemini'},{interactive:true});
 assert.equal(added.state,'active');
 const [argv,home,dbus]=(await readFile(seen,'utf8')).trim().split('|');
 assert.equal(argv,'');assert.ok(home!.startsWith(join(f.homes,'.login-')));assert.equal(dbus,'none');
 assert.equal(await readFile(join(f.homes,added.accountId,GEMINI_TOKEN_FILE),'utf8'),'tok');
 assert.ok((await lstat(join(f.homes,added.accountId,'.config','antigravity'))).isDirectory());
 assert.deepEqual((await readdir(f.homes)).filter(name=>name.startsWith('.login-')),[]);
});

test('equilibrado with @gemini mapped puts Gemini Neon high on the optional programmer seat and in the reserve chains',{skip},async t=>{
 const database=await isolatedDatabase(databaseUrl!,'geminicombo'),db=new Ledger(database.url),dir=await mkdtemp(join(tmpdir(),'ac-gemini-combo-'));
 t.after(async()=>{await db.close();await database.close();await rm(dir,{recursive:true,force:true});});
 await db.migrate();
 await db.pool.query("UPDATE ac_installation_activation SET mode='personal' WHERE id=1");
 const principal='gemini-owner',project=randomUUID(),capacity=new Capacity(db);
 await db.pool.query('INSERT INTO ac_projects VALUES($1,$2)',[project,'Gemini']);
 await db.pool.query("INSERT INTO ac_memberships VALUES($1,$2,'owner')",[project,principal]);
 await db.pool.query('INSERT INTO ac_control_admins VALUES($1)',[principal]);
 await capacity.configure(principal,{programmingLimit:10,evaluationLimit:4});
 const ids:Record<string,string>={};
 for(const [provider,label] of [['claude','Claude'],['claude','Enok Max'],['codex','codex-titular'],['gemini','Gemini']] as const){
  const id=randomUUID();ids[label]=id;
  await capacity.addAccount(principal,project,{id,provider,label,resourceIdentity:provider+':'+id,mode:'synthetic',eligibility:'documented_supported',eligibilitySource:'synthetic://gemini',maxConcurrent:4});
  await capacity.observeQuota(principal,id,{status:'available',source:'synthetic://gemini',ttlSeconds:3600});
 }
 const settings={accountRoles:{claude:'Claude',reserva:'Enok Max',codex:'codex-titular',gemini:'Gemini'},accountCaps:{'@gemini':{models:[GEMINI_MODEL],maxEffort:'high' as const}}};
 const applied=await applyPersonalCombo(db,principal,project,'equilibrado',dir,settings);
 assert.deepEqual(applied.skippedSlots??[],[]);
 assert.ok(!(applied.skippedReserves??[]).some(item=>item.provider==='gemini'));
 const snapshot=CapacityPolicy.parse((await db.pool.query('SELECT snapshot FROM ac_policy_revisions WHERE project_id=$1 AND revision=$2',[project,applied.revision])).rows[0].snapshot);
 const geminiProfiles=new Set((await db.pool.query('SELECT id FROM ac_profiles WHERE account_id=$1 AND model=$2 AND effort=$3',[ids.Gemini,GEMINI_MODEL,'high'])).rows.map(row=>String(row.id)));
 assert.ok(geminiProfiles.size>0);
 assert.ok(snapshot.programmerTiers!.standard.some(id=>geminiProfiles.has(id)),'Gemini is a standard programmer');
 assert.ok(snapshot.roles.reviewer!.emergency.some(id=>geminiProfiles.has(id)),'Gemini reserves the reviewer');
 assert.ok(snapshot.roles.qa!.emergency.some(id=>geminiProfiles.has(id)),'Gemini reserves QA');
 // A Gemini cap below high skips the seat instead of running it.
 const capped=await applyPersonalCombo(db,principal,project,'equilibrado',dir,{...settings,accountCaps:{'@gemini':{maxEffort:'medium' as const}}});
 assert.deepEqual((capped.skippedSlots??[]).map(item=>[item.provider,item.reason]),[['gemini','cap']]);
});
