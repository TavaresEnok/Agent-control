import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {readFile,rename,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';
import type {HealthNotice} from './personal-health.ts';

const exec=promisify(execFile);
const commitPattern=/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** Tracked paths whose uncommitted edits change what the gateway and the timers run. */
export const PROMOTED_CODE_PATHS=['src','scripts','deploy','db'] as const;
export const PROMOTED_NOTICE_REPEAT_MS=6*60*60*1000;

export type PromotedRecord={commit:string;at:string};

export const promotedFile=(dataDirectory:string)=>join(dataDirectory,'promoted.json');

/** Records the commit `personal:update --para` left the live checkout on. */
export async function writePromoted(dataDirectory:string,commit:string,at:Date){
 if(!commitPattern.test(commit))throw new Error('PROMOTED_COMMIT_INVALID');
 const path=promotedFile(dataDirectory),temporary=`${path}.${randomUUID()}.tmp`;
 try{
  await writeFile(temporary,JSON.stringify({commit,at:at.toISOString()})+'\n',{mode:0o600,flag:'wx'});
  await rename(temporary,path);
 }catch(error){await rm(temporary,{force:true});throw error;}
}

/** Absent (an installation never promoted) or unreadable: null. */
export async function readPromoted(dataDirectory:string):Promise<PromotedRecord|null>{
 try{
  const value=JSON.parse(await readFile(promotedFile(dataDirectory),'utf8')) as Partial<PromotedRecord>;
  return typeof value.commit==='string'&&commitPattern.test(value.commit)&&typeof value.at==='string'?{commit:value.commit,at:value.at}:null;
 }catch{return null;}
}

export type GitRunner=(root:string,args:string[])=>Promise<string>;
export const runGit:GitRunner=async(root,args)=>(await exec('git',['-C',root,...args],{timeout:30_000,maxBuffer:4*1024*1024})).stdout;

/** One notice when the checkout the live units run from is not the promoted commit, or has uncommitted edits to tracked code.
 * Only a warning: the gateway and the timers keep running. No promoted.json yet: nothing to compare. */
export async function promotedCodeNotice(dataDirectory:string,root:string,git:GitRunner=runGit):Promise<HealthNotice|null>{
 const promoted=await readPromoted(dataDirectory);
 if(!promoted)return null;
 const head=(await git(root,['rev-parse','HEAD'])).trim();
 const dirty=(await git(root,['--no-optional-locks','status','--porcelain','--untracked-files=no','--',...PROMOTED_CODE_PATHS])).trim()!=='';
 if(head===promoted.commit&&!dirty)return null;
 const shown=`${head.slice(0,8)}${dirty?' com alterações':''}`;
 return {key:'promoted-code',repeatMs:PROMOTED_NOTICE_REPEAT_MS,
  text:`O código da instalação viva difere do promovido (${shown} ≠ ${promoted.commit.slice(0,8)}). Volte o checkout ao commit promovido ou promova com npm run personal:update -- <instalação> --para <commit>.`};
}
