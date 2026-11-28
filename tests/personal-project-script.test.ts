import {describe,test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {chmod,mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {addProviderAccount} from '../src/account-add.ts';
import {Refusal} from '../src/contracts.ts';

const script=join(import.meta.dirname,'..','scripts/personal-project.mjs');

/** Runs the real script with a fake `node` on PATH: the last step (personal-connect) behaves as `last` says. */
async function runScript(last:string,options:{setup?:string;extra?:string[]}={}){
 const base=await realpath(await mkdtemp(join(tmpdir(),'ac-pscript-')));
 try{
  const repo=join(base,'repo'),home=join(base,'home'),bin=join(base,'bin');
  await mkdir(repo);await mkdir(home);await mkdir(bin);
  const git=(...a:string[])=>spawnSync('git',['-C',repo,...a],{stdio:'ignore'});
  git('init','-q','-b','main');git('-c','user.name=F','-c','user.email=f@invalid','commit','--allow-empty','-m','base');
  const marker=join(base,'steps.log');
  await writeFile(join(bin,'node'),`#!/bin/sh
echo "$*" >> "${marker}"
case "$*" in
 *native-setup*) echo '${options.setup??'{"state":"ready"}'}'; exit 0;;
 *personal-connect*) ${last};;
 *) exit 0;;
esac
`);
  await chmod(join(bin,'node'),0o755);
  const sha='sha256:'+'a'.repeat(64);
  const result=spawnSync(process.execPath,[script,repo,'--db','postgresql://u:p@127.0.0.1:1/x','--label','probe','--local',...(options.extra??[])],{
   encoding:'utf8',env:{...process.env,HOME:home,PATH:`${bin}:${process.env.PATH}`,AC_NATIVE_PLANNING_IMAGE:sha,AC_NATIVE_WORKER_IMAGE:sha,AC_NATIVE_TOOLS_IMAGE:sha},
  });
  return {result,steps:await readFile(marker,'utf8').catch(()=>'')};
 }finally{await rm(base,{recursive:true,force:true});}
}

describe('personal-project script exit handling',{concurrency:false},()=>{
const connected=`echo '{"state":"connected"}'; exit 0`;
test('all steps with status 0 print the conclusion and exit 0',async()=>{
 const {result,steps}=await runScript(connected);
 assert.equal(result.status,0,result.stderr);
 assert.match(result.stdout,/Pronto\./);
 assert.match(steps,/personal-connect/);
});
test('the last step exiting 4 prints no conclusion and exits non-zero',async()=>{
 const {result}=await runScript('exit 4');
 assert.equal(result.status,4);
 assert.doesNotMatch(result.stdout,/Pronto\./);
});
test('the last step killed by a signal (status null) prints no conclusion and exits non-zero',async()=>{
 const {result,steps}=await runScript('kill -KILL $$');
 assert.match(steps,/personal-connect/);
 assert.notEqual(result.status,0);
 assert.doesNotMatch(result.stdout,/Pronto\./);
});
test('personal-connect answering accounts_required exits non-zero with the device login and no conclusion',async()=>{
 const {result,steps}=await runScript(`echo '{"state":"accounts_required","next":"x"}'; exit 0`);
 assert.match(steps,/personal-connect/);
 assert.equal(result.status,1);
 assert.doesNotMatch(result.stdout,/Pronto\./);
 assert.match(result.stdout,/account-add .* claude Claude/);
});
test('native-setup answering account_required stops with exit 1 before connecting, and never copies a login',async()=>{
 const {result,steps}=await runScript(connected,{setup:'{"state":"account_required"}'});
 assert.equal(result.status,1);
 assert.doesNotMatch(steps,/personal-connect|--auth-file/);
 assert.match(result.stdout,/account-add .* claude Claude/);
 assert.match(result.stdout,/account-add .* codex Codex/);
 assert.doesNotMatch(result.stdout,/import-logins/i);
});
test('--import-logins is refused before anything runs',async()=>{
 const {result,steps}=await runScript(connected,{extra:['--import-logins']});
 assert.equal(result.status,1);
 assert.equal(steps,'');
 assert.match(result.stderr,/refresh token/);
});
});

test('account-add --auth-file is refused before any ledger or file write',async()=>{
 const ledger={pool:{query:async()=>{throw new Error('LEDGER_TOUCHED');}}};
 const config={activation:'personal',accountHomesDirectory:join(tmpdir(),'ac-never-created-'+process.pid),project:{id:'x',owner:'o',repo:'/r',label:'l'},projects:[]};
 await assert.rejects(addProviderAccount(config as never,ledger as never,{provider:'claude',label:'Claude',authFile:'/home/someone/.claude/.credentials.json'}),
  (error:unknown)=>error instanceof Refusal&&error.code==='AUTH_FILE_COPY_REFUSED');
 await assert.rejects(readFile(config.accountHomesDirectory),/ENOENT/);
});
