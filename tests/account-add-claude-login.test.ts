import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {chmod,lstat,mkdir,mkdtemp,readdir,readFile,realpath,rm,utimes,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {addProviderAccount,deviceLoginSettled} from '../src/account-add.ts';
import {Refusal} from '../src/contracts.ts';
import {Ledger} from '../src/ledger.ts';
import {Projects} from '../src/projects.ts';
import {isolatedDatabase} from './fixtures/isolated-database.ts';

const databaseUrl=process.env.AC_TEST_DATABASE_URL;
const fixtureLogin=JSON.stringify({claudeAiOauth:{accessToken:'fixture-access-token',refreshToken:'fixture-refresh-token',expiresAt:Date.now()+3600_000}});

test('claude account-add runs the interactive login and registers the account only when .credentials.json has a refresh token',{skip:databaseUrl?false:'AC_TEST_DATABASE_URL is unset'},async t=>{
 const fixture=await isolatedDatabase(databaseUrl!,'claudelogin');
 const area=await realpath(await mkdtemp(join(tmpdir(),'ac-claude-login-')));
 const path=process.env.PATH;
 const ledger=new Ledger(fixture.url);
 t.after(async()=>{process.env.PATH=path;await ledger.close();await fixture.close();await rm(area,{recursive:true,force:true});});
 const repo=join(area,'repo'),data=join(area,'data'),homes=join(data,'accounts'),bin=join(area,'bin'),seen=join(area,'seen');
 await mkdir(repo,{mode:0o700});await mkdir(data,{mode:0o700});await mkdir(bin);
 execFileSync('git',['init','-q','-b','main',repo]);
 const owner='owner@example.com',projectId=randomUUID();
 await ledger.migrate();
 await new Projects(ledger).register([{id:projectId,label:'p',repo,owner}]);
 const config={activation:'personal',accountHomesDirectory:homes,dataDirectory:data,project:{id:projectId,label:'p',repo,owner},projects:[]} as never;
 // The fake CLI records its argv and the dirs it was given, and writes a login file as `mode` says.
 const fake=(mode:'good'|'nothing'|'no-refresh')=>writeFile(join(bin,'claude'),[
  '#!/bin/sh',
  `printf '%s\\n%s\\n%s\\n' "$*" "$CLAUDE_CONFIG_DIR" "$HOME" > "${seen}"`,
  mode==='good'?`printf '%s' '${fixtureLogin}' > "$CLAUDE_CONFIG_DIR/.credentials.json"; chmod 644 "$CLAUDE_CONFIG_DIR/.credentials.json"`
   :mode==='no-refresh'?`printf '%s' '{"claudeAiOauth":{"accessToken":"only-access"}}' > "$CLAUDE_CONFIG_DIR/.credentials.json"`:'true',
  'exit 0',
 ].join('\n')+'\n',{mode:0o700});
 process.env.PATH=`${bin}:${path}`;
 const accounts=async()=>Number((await ledger.pool.query('SELECT count(*)::int n FROM ac_accounts')).rows[0].n);
 const staging=async()=>(await readdir(homes).catch(()=>[] as string[])).filter(name=>name.startsWith('.login-'));

 // Panel and any non-terminal caller: refused before the CLI runs or anything is written.
 await fake('good');
 await assert.rejects(addProviderAccount(config,ledger,{provider:'claude',label:'Claude'}),(error:unknown)=>error instanceof Refusal&&error.code==='CLAUDE_LOGIN_TERMINAL_REQUIRED');
 await assert.rejects(readFile(seen),/ENOENT/);
 assert.equal(await accounts(),0);

 // A login that saves nothing, or saves no refresh token, leaves no account and no staging folder.
 for(const mode of ['nothing','no-refresh'] as const){
  await fake(mode);
  await assert.rejects(addProviderAccount(config,ledger,{provider:'claude',label:'Claude'},{interactive:true}),(error:unknown)=>error instanceof Refusal&&error.code==='CLAUDE_LOGIN_NOT_SAVED');
  assert.equal(await accounts(),0);
  assert.deepEqual(await staging(),[]);
 }

 await fake('good');
 const result=await addProviderAccount(config,ledger,{provider:'claude',label:'Claude'},{interactive:true});
 assert.equal(result.state,'active');
 assert.equal(result.provider,'claude');
 const [argv,configDir,home]=(await readFile(seen,'utf8')).split('\n');
 assert.equal(argv,'auth login --claudeai');
 assert.equal(configDir,home);
 assert.ok(configDir!.startsWith(join(homes,'.login-')));
 const credential=join(homes,result.accountId,'.credentials.json');
 assert.equal((await lstat(credential)).mode&0o777,0o600);
 assert.equal(JSON.parse(await readFile(credential,'utf8')).claudeAiOauth.refreshToken,'fixture-refresh-token');
 assert.deepEqual(await staging(),[]);
 assert.equal(await accounts(),1);
 assert.deepEqual((await ledger.pool.query('SELECT provider,enabled FROM ac_accounts WHERE id=$1',[result.accountId])).rows[0],{provider:'claude',enabled:true});
});

test('account-add checks the homes root before the login, sweeps stale staging, cancels cleanly and disables a Codex account whose device login failed',{skip:databaseUrl?false:'AC_TEST_DATABASE_URL is unset'},async t=>{
 const fixture=await isolatedDatabase(databaseUrl!,'accountadd');
 const area=await realpath(await mkdtemp(join(tmpdir(),'ac-account-add-')));
 const path=process.env.PATH;
 const ledger=new Ledger(fixture.url);
 t.after(async()=>{process.env.PATH=path;await ledger.close();await fixture.close();await rm(area,{recursive:true,force:true});});
 const repo=join(area,'repo'),data=join(area,'data'),homes=join(data,'accounts'),bin=join(area,'bin'),seen=join(area,'seen');
 await mkdir(repo,{mode:0o700});await mkdir(data,{mode:0o700});await mkdir(bin);
 execFileSync('git',['init','-q','-b','main',repo]);
 const owner='owner@example.com',projectId=randomUUID();
 await ledger.migrate();
 await new Projects(ledger).register([{id:projectId,label:'p',repo,owner}]);
 const config={activation:'personal',accountHomesDirectory:homes,dataDirectory:data,project:{id:projectId,label:'p',repo,owner},projects:[]} as never;
 process.env.PATH=`${bin}:${path}`;
 const accounts=async()=>Number((await ledger.pool.query('SELECT count(*)::int n FROM ac_accounts')).rows[0].n);

 // An unsafe homes root is refused before the CLI runs.
 await writeFile(join(bin,'claude'),`#!/bin/sh\ntouch "${seen}"\nexit 0\n`,{mode:0o700});
 await mkdir(homes,{mode:0o755});await chmod(homes,0o755);
 await assert.rejects(addProviderAccount(config,ledger,{provider:'claude',label:'Claude'},{interactive:true}),(error:unknown)=>error instanceof Refusal&&error.code==='ACCOUNT_HOME_ROOT_UNSAFE');
 await assert.rejects(readFile(seen),/ENOENT/);
 await chmod(homes,0o700);

 // A staging folder older than twice the login lifetime leaves; a recent one (a login in progress) stays.
 await mkdir(join(homes,'.login-old'),{mode:0o700});await mkdir(join(homes,'.login-new'),{mode:0o700});
 const old=new Date(Date.now()-21*60_000);
 await utimes(join(homes,'.login-old'),old,old);
 const recent=new Date(Date.now()-11*60_000);
 await utimes(join(homes,'.login-new'),recent,recent);

 // Ctrl-C during the Claude login: a CLI that ignores SIGTERM is killed, and the refusal says canceled; no account.
 await writeFile(join(bin,'claude'),`#!/bin/sh\ntrap '' TERM\ntouch "${seen}"\nwhile true; do sleep 0.1; done\n`,{mode:0o700});
 const cancel=new AbortController();
 const pending=addProviderAccount(config,ledger,{provider:'claude',label:'Claude'},{interactive:true,signal:cancel.signal});
 while(!await readFile(seen).then(()=>true,()=>false))await new Promise(resolve=>setTimeout(resolve,50));
 cancel.abort();
 await assert.rejects(pending,(error:unknown)=>error instanceof Refusal&&error.code==='ACCOUNT_ADD_CANCELED');
 assert.equal(await accounts(),0);
 assert.deepEqual((await readdir(homes)).filter(name=>name.startsWith('.login-')),['.login-new']);

 // A Codex device login that ends in error leaves its account disabled; one that ends well stays enabled.
 for(const [code,enabled] of [[1,false],[0,true]] as const){
  await writeFile(join(bin,'codex'),`#!/bin/sh\necho 'Open https://auth.example.test/device and enter code: ABCD-1234'\nexit ${code}\n`,{mode:0o700});
  const added=await addProviderAccount(config,ledger,{provider:'codex',label:'Codex '+code});
  await deviceLoginSettled(added.accountId);
  assert.equal((await ledger.pool.query('SELECT enabled FROM ac_accounts WHERE id=$1',[added.accountId])).rows[0].enabled,enabled,`exit ${code}`);
 }
 // A login that saved its file and still ended in error (canceled right after finishing) keeps the account enabled.
 await writeFile(join(bin,'codex'),`#!/bin/sh\nmkdir -p "$CODEX_HOME"\nprintf '{}' > "$CODEX_HOME/auth.json"\nexit 1\n`,{mode:0o700});
 const late=await addProviderAccount(config,ledger,{provider:'codex',label:'Codex tardio'});
 await deviceLoginSettled(late.accountId);
 assert.equal((await ledger.pool.query('SELECT enabled FROM ac_accounts WHERE id=$1',[late.accountId])).rows[0].enabled,true);
});
