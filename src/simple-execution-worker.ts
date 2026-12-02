import {execFile} from 'node:child_process';
import {mkdir,readFile,rm,writeFile,rename} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {NativeExecutionRequest,Result,type Input} from './native-execution-shared.ts';
import {cliEffort,Effort} from './effort.ts';
import {extractJsonObject} from './codex-personal.ts';
import {redactSecrets} from '../upstream/cezar/packages/cezar/dist/core/secret-redaction.js';
import {readMountedCredentialSecrets} from './native-worker-security.ts';
import {assertNoNativeTaskSecrets} from './native-execution-redaction.ts';
import {Refusal} from './contracts.ts';
import {GitArtifacts} from './git.ts';
import {pinRetainedArtifact} from './native-work-retention.ts';
import {addSimpleWorktree,removeSimpleWorktree,sharedSimpleWorktree,trustedWorktreeGit,type TrustedWorktree} from './simple-worktree.ts';
import {claudeLimitFromText,codexLimitFromText} from './quota-exhaustion.ts';
import {usageWindowsObservationSchema} from '../upstream/cezar/packages/contract/src/usage-windows.ts';
import {providerFailureCode} from './exam-login.ts';
import {CLAUDE_NO_AUTO_MEMORY_ENV} from './claude-hardening.ts';
import {assertFreshGeminiSession,assertGeminiPinned,GEMINI_CLI_ENV,geminiCliArgs,geminiErrorTexts,geminiLandlockOptions,readGeminiOutput} from './gemini-cli.ts';
import {basename} from 'node:path';
import {redactText,redactUnknownSecrets} from './verify-redact.ts';

export type HostJob={input:Input;repo:string;dataDirectory:string;home:string;reviewBase?:string;correctionPriorCommit?:string;provider:'codex'|'claude'|'grok'|'gemini';model:string;effort:string};

/** Every CLI run is a new conversation that is never saved: no resume, continue or fixed session id, so a reviewer on the
 * programmer's provider and account still cannot read or extend the programmer's conversation. Refuses otherwise. */
export function assertFreshCliSession(provider:HostJob['provider'],args:readonly string[]){
 if(provider==='gemini'){assertFreshGeminiSession(args);return;}
 const flags=provider==='grok'?args.slice(0,-1):args;
 const reused=['--resume','-r','--continue','--session-id','--fork-session','--last','resume',...(provider==='claude'?['-c']:[])].some(flag=>flags.includes(flag));
 const fresh=provider==='claude'?args.includes('--no-session-persistence'):provider==='codex'?args[0]==='exec'&&args.includes('--ephemeral'):true;
 if(reused||!fresh)throw new Refusal('REVIEW_SESSION_NOT_FRESH');
}

/** Same account home for every role: auto-memory stays off so no note of one run reaches the next. agy keeps its login and
 * state under HOME (`.gemini/`, `.config/antigravity/`); with no D-Bus session bus in this environment it uses the token file,
 * never a keyring, and the programmer's token refresh lands in the real account home. */
export function simpleCliEnv(home:string,scratch:string,provider?:HostJob['provider']){
 return {HOME:home,PATH:process.env.PATH,LANG:'C.UTF-8',CLAUDE_CONFIG_DIR:home,CODEX_HOME:join(home,'.codex'),TMPDIR:scratch,...CLAUDE_NO_AUTO_MEMORY_ENV,
  ...(provider==='gemini'?GEMINI_CLI_ENV:{})};
}

export function simpleCliArgs(job:HostJob,cwd:string,task:string){
 const {input,provider,model}=job;
 const effort=cliEffort(provider,Effort.parse(job.effort)),writer=input.role==='programmer';
 let args:string[];
 if(provider==='claude'){
  args=['--print','--model',model,'--effort',effort,'--output-format','json','--no-session-persistence',
   '--setting-sources','user','--strict-mcp-config','--mcp-config','{"mcpServers":{}}',
   ...(writer?['--permission-mode','acceptEdits']:['--tools',input.moduleExam?'':'Read,Grep,Glob','--permission-mode','dontAsk']),
   ...(input.outputSchema?['--json-schema',JSON.stringify(input.outputSchema)]:[])];
 }else if(provider==='codex'){
  args=['exec','--ephemeral','--model',model,'-c','model_reasoning_effort='+JSON.stringify(effort),'--sandbox',writer?'workspace-write':'read-only','--json','-'];
 }else if(provider==='gemini'){
  args=geminiCliArgs({writer,model,effort,task,...(input.outputSchema?{outputSchema:input.outputSchema}:{})});
 }else{
  args=['--model',model,'--reasoning-effort',effort,'--cwd',cwd,'--no-subagents','--disable-web-search',
   ...(writer?['--no-plan','--always-approve']:['--permission-mode','plan',...(input.moduleExam?['--tools','']:[])]),'--output-format','plain','-p',task];
 }
 assertFreshCliSession(provider,args);
 return args;
}

/** The CLI's own error text from its stdout. The model's answer is never read for a limit: an exam that writes about a
 * missing "rate limit" is a finding, not a quota stop. Claude prints one JSON reply (its `result` counts only when
 * `is_error`), Codex prints JSONL events (only `error` and `turn.failed` count); other stdout is kept as it is. */
export function cliErrorText(provider:HostJob['provider'],out:string){
 const text=out.trim();
 if(provider==='claude'){
  try{const reply=JSON.parse(text);if(reply&&typeof reply==='object'&&!Array.isArray(reply))return reply.is_error?String(reply.result??''):'';}catch{/* plain text: the CLI's own message */}
  return text;
 }
 if(provider==='codex')return text.split('\n').map(line=>{
  try{const event=JSON.parse(line);return event?.type==='error'?String(event.message??''):event?.type==='turn.failed'?String(event.error?.message??''):'';}catch{return line;}
 }).filter(Boolean).join('\n');
 return text;
}

/** The last lines of a failure, for worker-terminal.log. Raw here; runSimpleWorker masks them before writing. */
export function failureTail(texts:readonly string[]){
 return texts.join('\n').split('\n').map(line=>line.trim()).filter(Boolean).slice(-6).map(line=>line.slice(0,300)).join('\n');
}
const cliFailure=(code:string,texts:readonly string[],usageWindows:unknown=null)=>Object.assign(new Refusal(code),{diagnostic:failureTail(texts),usageWindows});
/** The CLI's own limit text, read with the parser of its provider: the reset it states travels with the failure. */
function cliLimit(provider:HostJob['provider'],texts:readonly string[]){
 return provider==='codex'?codexLimitFromText(texts)??claudeLimitFromText(texts):claudeLimitFromText(texts);
}

async function runCli(job:HostJob,cwd:string,task:string,scratch:string){
 const {input,provider,home}=job;
 const writer=input.role==='programmer';
 const env=simpleCliEnv(home,scratch,provider);
 const args=simpleCliArgs(job,cwd,task);
 let geminiReply:{out:string;err:string;code:number}|undefined;
 // Gemini runs only the pinned copy of agy, on the account configuration the owner pinned, checked again after the run.
 const geminiBin=provider==='gemini'?await assertGeminiPinned(job.dataDirectory,basename(home),home):undefined;
 // Gemini roles: writes to HOME, TMPDIR and (programmer) the worktree; reads to those, the working folder and the system files;
 // execution to the pinned copy and the loader. Other providers' readers: writes to HOME and TMPDIR only.
 const landlock=geminiBin?await geminiLandlockOptions(geminiBin,writer?[cwd]:[]):[];
 if(geminiBin&&!writer)landlock.splice(landlock.length-1,0,'--read',cwd);
 const stdout=await new Promise<string>((done,fail)=>{
  const wrapper=fileURLToPath(new URL('../scripts/personal-readonly-cli.py',import.meta.url));
  const confined=!writer||provider==='gemini';
  const command=geminiBin??provider;
  const child=execFile(confined?'/usr/bin/python3':command,confined?['-I','-S',wrapper,...landlock,command,...args]:args,{cwd,env,timeout:input.timeoutMs,killSignal:'SIGKILL',maxBuffer:4*1024*1024},(error,out,err)=>{
   // agy reports its own failures in the JSON reply on stdout; it is read below.
   if(provider==='gemini'){geminiReply={out,err,code:error?(typeof error.code==='number'?error.code:1):0};done(out);return;}
   if(error){const reply=cliErrorText(provider,out),limit=cliLimit(provider,[err,reply]);
    // Killed by execFile's own timeout: the call ran out of time, not the infrastructure.
    const timedOut=error.killed===true&&error.signal==='SIGKILL';
    fail(cliFailure(limit?.failureCode??providerFailureCode(err)??(timedOut?'EXECUTION_TIMEOUT':'EXECUTION_NATIVE_FAILED'),[err,reply],limit?.usageWindows));}
   else done(out);
  });
  child.stdin?.on('error',()=>{});child.stdin?.end(provider==='grok'||provider==='gemini'?'':task);
 });
 let output=stdout.trim(),tokens:null|number=null;
 let usageCounters=null;
 if(provider==='gemini'){
  const reply=geminiReply!;
  await assertGeminiPinned(job.dataDirectory,basename(home),home);
  let read:ReturnType<typeof readGeminiOutput>;
  // agy's own error text (never the answer) goes to the log, where the supervisor reads a stated reset.
  try{read=readGeminiOutput(reply.out,reply.err,reply.code,Boolean(input.outputSchema)&&!writer);}
  catch(error){if(error instanceof Refusal&&error.code==='PROVIDER_USAGE_LIMIT')throw cliFailure(error.code,geminiErrorTexts(reply.out,reply.err));throw error;}
  output=read.output;tokens=read.tokensUsed;usageCounters=read.counters;
 }else if(provider==='claude'){
  const reply=JSON.parse(output);
  if(reply.is_error){const limit=claudeLimitFromText([String(reply.result)]);throw cliFailure(limit?.failureCode??'EXECUTION_NATIVE_FAILED',[String(reply.result)],limit?.usageWindows);}
  output=reply.structured_output===undefined?String(reply.result??''):JSON.stringify(reply.structured_output);
  const u=reply.usage;
  if(u){usageCounters={input:u.input_tokens??null,output:u.output_tokens??null,cache:(u.cache_creation_input_tokens??0)+(u.cache_read_input_tokens??0),reasoning:null};
   tokens=(u.input_tokens??0)+(u.output_tokens??0);}
 }else if(provider==='codex'){
  output='';
  let completed=false;
  for(const line of stdout.trim().split('\n')){
   const event=JSON.parse(line);
   if(event.type==='item.completed'&&event.item?.type==='agent_message')output=event.item.text;
   if(event.type==='turn.completed'){
    completed=true;
    if(event.usage){const u=event.usage;tokens=u.input_tokens+u.output_tokens;usageCounters={input:u.input_tokens,output:u.output_tokens,cache:u.cached_input_tokens??null,reasoning:null};}
   }
  }
  if(!completed)throw new Refusal('EXECUTION_NATIVE_TURN_FAILED');
 }
 if(input.outputSchema){const obj=extractJsonObject(output);if(!obj)throw new Refusal('NATIVE_EXECUTION_OUTPUT_INVALID');output=JSON.stringify(obj);}
 if(Buffer.byteLength(output)>262144)throw new Refusal('EXECUTION_OUTPUT_TOO_LARGE');
 return {output,normalizedTokensUsed:tokens,usageCounters};
}

export async function finalizeSimpleWork(repo:string,worktree:TrustedWorktree,input:Input,secrets:string[]){
 const git=(args:string[])=>trustedWorktreeGit(worktree,args);
 await git(['add','-A','--','.']);
 const tree=(await git(['write-tree'])).trim();
 const changed=(await git(['diff','--no-ext-diff','--no-textconv','--name-only','--no-renames','-z',input.base,tree])).split('\0').filter(Boolean);
 if(!changed.length||changed.some(name=>!input.writePaths.some(path=>name===path||name.startsWith(path+'/'))))throw new Refusal('NATIVE_FINALIZER_SCOPE_MISMATCH');
 const commit=(await git(['commit-tree',tree,'-p',input.base,'-m','Agent Control '+input.jobId])).trim();
 const artifacts=new GitArtifacts(repo);
 await artifacts.assertNoNewArtifactSecrets(commit,input.base,secrets);
 const artifact=await artifacts.identity(commit,input.base);
 if(!['kept','created'].includes(await pinRetainedArtifact(repo,input.jobId,commit,tree)))throw new Refusal('NATIVE_ARTIFACT_IDENTITY_MISMATCH');
 return artifact;
}

export async function runSimpleWorker(root:string,job:HostJob,invoke=runCli){
 const input=NativeExecutionRequest.parse(job.input);
 const dir=join(root,'output'),work=join(root,'work'),scratch=join(root,'cli-tmp');
 let release:(()=>Promise<unknown>)|undefined,worktree:TrustedWorktree|undefined,secrets:string[]=[],diagnostic='';
 let result:ReturnType<typeof Result.parse>={schemaVersion:1,jobId:input.jobId,output:'',exitCode:1,failureCode:'EXECUTION_NATIVE_FAILED',nativeSessionId:null,normalizedTokensUsed:null,usageWindows:null};
 try{
  await mkdir(scratch,{mode:0o700});
  secrets=await readMountedCredentialSecrets(job.provider,job.home);
  assertNoNativeTaskSecrets(input.task,secrets);
  let cwd=work;
  if(input.role==='programmer'){
   const priorCommit=job.correctionPriorCommit;
   if(priorCommit!==undefined&&!/^[a-f0-9]{40}$/.test(priorCommit))throw new Refusal('MANAGED_CORRECTION_MISMATCH');
   worktree=await addSimpleWorktree(job.repo,priorCommit??input.base,work);
   release=()=>removeSimpleWorktree(job.repo,work);
  }else{
   const shared=await sharedSimpleWorktree(job.dataDirectory,job.repo,input.base);
   cwd=shared.path;release=shared.release;
  }
  const change=job.reviewBase?await new GitArtifacts(job.repo).diff(input.base,job.reviewBase):undefined;
  const material=change?'\nChanged files: '+JSON.stringify(change.files)+'\nDiff against base:\n'+change.diff+
   (change.truncated?'\nInspect the remaining changed files in the current checkout.':''):'';
  const task=input.task+material+(input.outputSchema?'\nReturn JSON matching '+JSON.stringify(input.outputSchema):'');
  assertNoNativeTaskSecrets(task,secrets);
  const response=await invoke(job,cwd,task,scratch);
  if(input.role==='programmer'){
   const artifact=await finalizeSimpleWork(job.repo,worktree!,input,secrets);
   await writeFile(join(dir,'artifact.json'),JSON.stringify(artifact),{flag:'wx',mode:0o600});
  }
  result=Result.parse({...result,...response,output:redactSecrets(response.output,secrets),exitCode:0,failureCode:null});
 }catch(error){
  result.failureCode=error instanceof Refusal?error.code:'EXECUTION_NATIVE_FAILED';
  const windows=usageWindowsObservationSchema.safeParse((error as {usageWindows?:unknown}).usageWindows);
  if(windows.success)result.usageWindows=windows.data;
  // A short, masked tail of the provider's own error, so the next PROVIDER_USAGE_LIMIT or failure can be explained.
  const raw=(error as {diagnostic?:unknown}).diagnostic;
  if(typeof raw==='string'&&raw)diagnostic=redactUnknownSecrets(redactSecrets(redactText(failureTail([raw]),secrets),secrets)).slice(0,2000);
 }
 finally{try{await release?.();}finally{await rm(scratch,{recursive:true,force:true});}}
 const pending=join(dir,'result.pending');
 await writeFile(pending,JSON.stringify(result),{mode:0o600});
 await rename(pending,join(dir,'execution-result.json'));
 await writeFile(join(root,'worker-terminal.log'),(result.failureCode??'completed')+'\n'+(diagnostic?diagnostic+'\n':''),{mode:0o600});
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 if(process.argv[3]==='--direct'){
  let signal='';
  for await(const chunk of process.stdin)signal+=chunk.toString();
  if(signal!=='start')process.exit(1);
 }
 const root=dirname(resolve(process.argv[2]!));
 const job=JSON.parse(await readFile(join(root,'host-job.json'),'utf8')) as HostJob;
 await runSimpleWorker(root,job);
}
