import {createHash} from 'node:crypto';
import {constants,createReadStream} from 'node:fs';
import {chmod,copyFile,lstat,mkdir,readdir,readFile,readlink,realpath,rename,rm,stat,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from 'zod';
import {Refusal} from './contracts.ts';
import {cliEffort,Effort} from './effort.ts';
import {extractJsonObject} from './codex-personal.ts';
import type {UsageCountersValue} from './native-usage.ts';

/** The Antigravity CLI (`agy` 1.5.19) that runs Gemini on the owner's Gemini subscription. */
export const GEMINI_BIN='agy';
/** Where `agy` keeps the OAuth login, relative to the account home (HOME). The file is never copied. */
export const GEMINI_TOKEN_FILE=join('.gemini','antigravity-cli','antigravity-oauth-token');
/** argv carries the prompt (`--print <prompt>`, a dash is a literal prompt), and Linux caps one argument at 128 KiB. */
export const GEMINI_MAX_PROMPT_BYTES=120*1024;

/** Environment of every agy run and of the login: no self-update (the binary is pinned, see geminiBinaryDigest) and the token
 * always in its file, never in a keyring. Both names are in the agy 1.5.19 binary; the value `1` is not proven by a run. */
export const GEMINI_CLI_ENV={AGY_CLI_DISABLE_AUTO_UPDATE:'1',AGY_CLI_FORCE_FILE_TOKEN_STORAGE:'1'} as const;
/** Permission rule kinds found in the agy 1.5.19 binary. Every role is denied shell commands (`command`, `unsandboxed`), MCP
 * tools and network tools (`read_url`, `execute_url`, `download_url`); evaluators also `write_file`. No role gets
 * `--dangerously-skip-permissions`, so whatever is not allowed is soft-denied in a headless run. The rules are not validated by
 * agy at startup, so their effect is not proven by a run: the kernel (Landlock in the simple worker) is the write boundary. */
export const GEMINI_DENY_ALL=['command(*)','unsandboxed(*)','mcp(*)','read_url(*)','execute_url(*)','download_url(*)'] as const;

/** Settings for this session only (`--settings`, never saved). Keys and values checked offline against agy 1.5.19, which
 * refuses unknown keys and values: no access outside the working directory, no trusted workspace (workspace hooks, skills and
 * plugins of a project load only in a trusted folder), commands in the terminal sandbox, and the deny rules above. agy accepts no
 * session key for telemetry or memory (every candidate was refused offline). */
export function geminiSessionSettings(writer:boolean){
 return JSON.stringify({allowNonWorkspaceAccess:false,trustedWorkspaces:[],enableTerminalSandbox:true,
  permissions:{deny:[...GEMINI_DENY_ALL,...(writer?[]:['write_file(*)'])]}});
}

/** Argv of one headless `agy` run. Every run is a new conversation: no `--continue`, `-c`, `--conversation`, `-r` or
 * `--resume`. The programmer runs in accept-edits (file edits in its checkout go through, everything else is denied, so it has no
 * shell; QA runs the tests); every other role runs in plan mode. Slash commands and skills in the prompt are not expanded. A
 * structured verdict is enforced with `--json-schema` (root must be an object). */
export function geminiCliArgs(input:{writer:boolean;model:string;effort:string;task:string;outputSchema?:Record<string,unknown>}){
 if(Buffer.byteLength(input.task)>GEMINI_MAX_PROMPT_BYTES)throw new Refusal('EXECUTION_TASK_TOO_LARGE');
 const effort=cliEffort('gemini',Effort.parse(input.effort));
 return ['--model',input.model,'--effort',effort,'--output-format','json','--disable-slash-commands',
  '--settings',geminiSessionSettings(input.writer),
  '--mode',input.writer?'accept-edits':'plan',
  ...(input.outputSchema?['--json-schema',JSON.stringify(input.outputSchema)]:[]),
  '--print',input.task];
}

/** Flags that reopen or name an earlier conversation. */
export const GEMINI_REUSE_FLAGS=['--continue','-c','--conversation','-r','--resume','--remote-agent','--prompt-interactive','-i','--input-format'] as const;
export function assertFreshGeminiSession(args:readonly string[]){
 // The prompt is the last argument and may contain any text, so only the flags before it count.
 const flags=args.slice(0,-1);
 if(GEMINI_REUSE_FLAGS.some(flag=>flags.includes(flag))||flags.includes('--dangerously-skip-permissions')||args.at(-2)!=='--print')throw new Refusal('REVIEW_SESSION_NOT_FRESH');
}

/** The single JSON document `agy --print --output-format json` writes (seen offline in 1.5.19). */
const Reply=z.object({status:z.string(),response:z.string().optional(),error:z.string().optional(),finished_reason:z.string().optional(),
 conversation_id:z.string().optional(),structured_output:z.unknown().optional(),
 usage:z.object({input_tokens:z.number().optional(),output_tokens:z.number().optional(),thinking_tokens:z.number().optional(),
  cache_read_tokens:z.number().optional(),total_tokens:z.number().optional()}).passthrough().optional()}).passthrough();
const count=(n:unknown)=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0?n:null;

const LIMIT=/\bRESOURCE_EXHAUSTED\b|\bHTTP 429\b|\b429 Too Many Requests\b|\bToo Many Requests\b/;
const AUTH=/\bUNAUTHENTICATED\b|\bHTTP 401\b|\b401 Unauthorized\b|^(?:Error: )?authentication (?:required|failed)\b/i;
/** agy's own diagnostic lines on stderr (`Error: …`, `error: …`, `AGY_ERROR: …`, `[agy] …`); other stderr text is ignored. */
export function geminiStderrLines(stderr:string){
 return stderr.split('\n').map(line=>line.trim()).filter(line=>/^(?:Error:|error:|AGY_ERROR:|\[agy\])/.test(line))
  .map(line=>line.replace(/^(?:error:\s*|AGY_ERROR:\s*|\[agy\]\s*)/,''));
}
/** PROVIDER_USAGE_LIMIT for a spent Gemini allowance (the reserve chain then moves on), PROVIDER_AUTH_FAILED for a missing,
 * expired or revoked login, otherwise null. Read only from the reply's `error` field and agy's own stderr lines, never from the
 * model's answer, and only on specific markers. A limit wins over an auth marker. */
export function geminiFailureCode(error:string|null|undefined,stderr=''):'PROVIDER_USAGE_LIMIT'|'PROVIDER_AUTH_FAILED'|null{
 const texts=[...(typeof error==='string'?[error]:[]),...geminiStderrLines(stderr)];
 if(texts.some(text=>LIMIT.test(text)))return 'PROVIDER_USAGE_LIMIT';
 return texts.some(text=>AUTH.test(text))?'PROVIDER_AUTH_FAILED':null;
}

/** agy's error text for the failure log: the reply's `error` field and agy's own stderr lines, never the model's answer. */
export function geminiErrorTexts(stdout:string,stderr:string){
 let value:unknown;try{value=JSON.parse(stdout.trim());}catch{value=undefined;}
 const reply=Reply.safeParse(value),error=reply.success?reply.data.error:undefined;
 return [...(typeof error==='string'?[error]:[]),...geminiStderrLines(stderr)];
}

export type GeminiResult={output:string;tokensUsed:number|null;counters:UsageCountersValue|null;nativeSessionId:string|null};
/** Reads the reply. Only `status: SUCCESS` without `finished_reason` (agy sets it for a timeout, an interrupt or an error) is a
 * finished turn. An evaluator's verdict is `structured_output`, or the one JSON object in `response`. */
export function readGeminiOutput(stdout:string,stderr:string,exitCode:number,evaluator:boolean):GeminiResult{
 let value:unknown;try{value=JSON.parse(stdout.trim());}catch{value=undefined;}
 const reply=Reply.safeParse(value);
 if(!reply.success||exitCode!==0||reply.data.status!=='SUCCESS'||reply.data.finished_reason){
  const error=reply.success?reply.data.error:undefined;
  throw new Refusal(geminiFailureCode(error,stderr)??(reply.success?'EXECUTION_NATIVE_TURN_FAILED':'EXECUTION_NATIVE_FAILED'));
 }
 const u=reply.data.usage;
 const input=count(u?.input_tokens),output=count(u?.output_tokens);
 const counters=u?{input,output,cache:count(u.cache_read_tokens),reasoning:count(u.thinking_tokens)}:null;
 const tokensUsed=count(u?.total_tokens)??(input!==null&&output!==null?input+output:null);
 let text=reply.data.response??'';
 if(evaluator){
  const structured=reply.data.structured_output;
  const parsed=structured&&typeof structured==='object'?structured:extractJsonObject(text);
  if(parsed!==undefined)text=JSON.stringify(parsed);
 }
 if(Buffer.byteLength(text)>256*1024)throw new Refusal('EXECUTION_OUTPUT_TOO_LARGE');
 return {output:text,tokensUsed,counters,nativeSessionId:null};
}

/** Expiry of the saved access token, when the file is JSON with an `expiry`, `expires_at` or `expiry_date` field. Only that
 * field is read; anything else (another format, no field) is unknown. */
export function geminiAccessExpiresAt(raw:unknown):number|null{
 if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;
 const record=raw as Record<string,unknown>;
 for(const key of ['expiry','expires_at','expiry_date']){
  const value=record[key];
  const at=typeof value==='number'?(value<1e12?value*1000:value):typeof value==='string'?Date.parse(value):NaN;
  if(Number.isFinite(at)&&at>0)return at;
 }
 return null;
}

/** User-level agy configuration that would steer every later run of the account: rules files, hooks, MCP servers, plugins,
 * skills, extensions and custom agents. Paths are relative to the account home. Present means a non-empty file (an MCP file only
 * when it names a server) or a non-empty folder. */
export const GEMINI_CONFIG_FILES=['.gemini/GEMINI.md','.gemini/AGENTS.md','.gemini/config/GEMINI.md','.gemini/config/AGENTS.md',
 '.gemini/hooks.json','.gemini/config/hooks.json','.gemini/antigravity-cli/hooks.json','.gemini/mcp_config.json','.gemini/config/mcp_config.json',
 '.gemini/config/skills.json','.gemini/config/rules.json','.gemini/config/plugins.json','.gemini/config/agents.json'] as const;
export const GEMINI_CONFIG_DIRS=['.agents','.gemini/skills','.gemini/plugins','.gemini/extensions','.gemini/agents','.gemini/rules',
 '.gemini/config/skills','.gemini/config/plugins','.gemini/config/rules','.gemini/config/agents','.gemini/config/extensions',
 '.gemini/antigravity-cli/plugins','.gemini/antigravity-cli/skills'] as const;
/** The trees the fingerprint covers, whole. */
export const GEMINI_FINGERPRINT_ROOTS=['.gemini','.config/antigravity','.agents'] as const;
/** What agy itself rewrites or adds while it runs, left out of the fingerprint: the login and its scope, conversation state,
 * caches, logs, the updater, per-workspace project records and crash reports. Names checked against the owner's adopted login
 * folder (file names only). `settings.json` is left out of the hash but read for its security keys (geminiSettingsRisks). */
export const GEMINI_VOLATILE=['.gemini/antigravity-cli/antigravity-oauth-token','.gemini/antigravity-cli/jetski_state.pbtxt',
 '.gemini/antigravity-cli/settings.json','.gemini/antigravity-cli/installation_id','.gemini/antigravity-cli/last_check.timestamp',
 '.gemini/antigravity-cli/conversation_summaries.db','.gemini/antigravity-cli/implicit/','.gemini/antigravity-cli/cache/',
 '.gemini/antigravity-cli/updater/','.gemini/antigravity-cli/log/','.gemini/antigravity-cli/conversations/','.gemini/antigravity-cli/brain/',
 '.gemini/antigravity-cli/crashes/','.gemini/config/projects/','.config/antigravity/credential-user-scope'] as const;
/** agy's own pointer to its current log, the only link allowed in the trees. */
const GEMINI_LOG_LINK='.gemini/antigravity-cli/cli.log';
const volatile=(relative:string)=>GEMINI_VOLATILE.some(entry=>entry.endsWith('/')?relative===entry.slice(0,-1)||relative.startsWith(entry):relative===entry);

/** Keys of agy's saved settings that would loosen a run: allow rules, trusted folders, access outside the workspace, the terminal
 * sandbox off, MCP servers, hooks, plugins, a status line command, custom model endpoints. Unreadable JSON is a risk too. */
export function geminiSettingsRisks(text:string):string[]{
 if(!text.trim())return [];
 let value:Record<string,unknown>;
 try{value=JSON.parse(text) as Record<string,unknown>;if(!value||typeof value!=='object'||Array.isArray(value))return ['settings.json'];}catch{return ['settings.json'];}
 const nonEmpty=(item:unknown)=>Array.isArray(item)?item.length>0:Boolean(item)&&typeof item==='object'?Object.keys(item as object).length>0:item!==undefined&&item!==null&&item!=='';
 const risks:string[]=[];
 const permissions=value.permissions as Record<string,unknown>|undefined;
 if(permissions&&typeof permissions==='object'&&nonEmpty(permissions.allow))risks.push('permissions.allow');
 if(nonEmpty(value.trustedWorkspaces))risks.push('trustedWorkspaces');
 if(value.allowNonWorkspaceAccess===true)risks.push('allowNonWorkspaceAccess');
 if(value.enableTerminalSandbox===false)risks.push('enableTerminalSandbox');
 for(const key of ['mcpServers','hooks','enabledPlugins','statusLine','customModels','customModelsConfig'])if(nonEmpty(value[key]))risks.push(key);
 return risks;
}

async function walk(home:string,relative:string,out:string[],links:string[],depth=0){
 if(volatile(relative))return;
 const path=join(home,relative),info=await lstat(path).catch((error:NodeJS.ErrnoException)=>{if(error?.code==='ENOENT'||error?.code==='ENOTDIR')return undefined;throw error;});
 if(!info)return;
 if(info.isSymbolicLink()){
  if(relative===GEMINI_LOG_LINK&&/^log\/[A-Za-z0-9._-]+$/.test(await readlink(path)))return;
  links.push(relative);out.push(relative+'\0link');return;
 }
 if(info.isFile()){out.push(relative+'\0file\0'+(info.mode&0o777).toString(8)+'\0'+createHash('sha256').update(await readFile(path)).digest('hex'));return;}
 if(!info.isDirectory()||depth>12){links.push(relative);out.push(relative+'\0other');return;}
 const names=(await readdir(path)).sort();
 out.push(relative+'\0dir');
 for(const name of names)await walk(home,join(relative,name),out,links,depth+1);
}
function mcpNamesServer(text:string){
 if(!text.trim())return false;
 try{
  const value=JSON.parse(text) as Record<string,unknown>;
  const servers=value?.mcpServers;
  const empty=servers===undefined||(Boolean(servers)&&typeof servers==='object'&&!Object.keys(servers as object).length);
  return !(value&&typeof value==='object'&&Object.keys(value).every(key=>key==='mcpServers')&&empty);
 }catch{return true;}
}
/** What the account home holds of agy configuration: the paths that are present (known config names, any link other than
 * agy's log pointer, risky saved settings) and one digest over the whole `.gemini/`, `.config/antigravity/` and `.agents/` trees
 * minus GEMINI_VOLATILE, so any new or changed file there is a change. Every folder on the way is lstat'ed. Contents are hashed,
 * never returned. */
export async function geminiConfigState(home:string):Promise<{present:string[];digest:string}>{
 const entries:string[]=[],links:string[]=[],present:string[]=[];
 for(const root of GEMINI_FINGERPRINT_ROOTS){
  // A link or a file standing in for a folder on the way to a root is itself a change.
  const parts=root.split('/');
  let ok=true;
  for(let index=1;index<parts.length;index++){
   const step=await lstat(join(home,...parts.slice(0,index))).catch((error:NodeJS.ErrnoException)=>{if(error?.code==='ENOENT'||error?.code==='ENOTDIR')return undefined;throw error;});
   if(step&&(!step.isDirectory()||step.isSymbolicLink())){links.push(parts.slice(0,index).join('/'));ok=false;break;}
  }
  if(ok)await walk(home,root,entries,links);
 }
 for(const relative of GEMINI_CONFIG_FILES){
  const info=await lstat(join(home,relative)).catch((error:NodeJS.ErrnoException)=>{if(error?.code==='ENOENT'||error?.code==='ENOTDIR')return undefined;throw error;});
  if(!info||(info.isFile()&&!info.size))continue;
  if(!info.isFile()||!relative.endsWith('mcp_config.json')||mcpNamesServer(await readFile(join(home,relative),'utf8')))present.push(relative);
 }
 for(const relative of GEMINI_CONFIG_DIRS){
  const info=await lstat(join(home,relative)).catch((error:NodeJS.ErrnoException)=>{if(error?.code==='ENOENT'||error?.code==='ENOTDIR')return undefined;throw error;});
  if(info&&(!info.isDirectory()||(await readdir(join(home,relative))).length))present.push(relative);
 }
 for(const relative of ['.gemini/antigravity-cli/settings.json','.gemini/settings.json']){
  const info=await lstat(join(home,relative)).catch((error:NodeJS.ErrnoException)=>{if(error?.code==='ENOENT'||error?.code==='ENOTDIR')return undefined;throw error;});
  if(!info)continue;
  if(!info.isFile()){present.push(relative);continue;}
  present.push(...geminiSettingsRisks(await readFile(join(home,relative),'utf8')).map(key=>relative+':'+key));
 }
 present.push(...links.filter(link=>!present.includes(link)));
 return {present:[...new Set(present)],digest:createHash('sha256').update(entries.join('\n')).digest('hex')};
}

/** The first executable `agy` on PATH, resolved to its real file. */
export async function geminiSourceBinary(path=process.env.PATH??''){
 for(const dir of path.split(':').filter(item=>item.startsWith('/'))){
  const candidate=join(dir,GEMINI_BIN);
  const info=await stat(candidate).catch((error:NodeJS.ErrnoException)=>{if(error?.code==='ENOENT'||error?.code==='ENOTDIR')return undefined;throw error;});
  if(info?.isFile()&&info.mode&0o111)return realpath(candidate);
 }
 throw new Refusal('GEMINI_CLI_MISSING');
}
async function sha256File(path:string){
 const hash=createHash('sha256');
 for await(const chunk of createReadStream(path))hash.update(chunk as Buffer);
 return hash.digest('hex');
}

/** What the owner accepted for one Gemini account: a private copy of the agy binary (`<dataDirectory>/gemini-bin/<sha256>`,
 * folder 0700, file 0500, the one that runs, so a later self-update of the owner's agy changes nothing) and the account's
 * configuration fingerprint. Both live outside the account home, where no agy run can write. */
const Pin=z.object({schemaVersion:z.literal(2),accountId:z.uuid(),binary:z.object({source:z.string().min(1),copy:z.string().min(1),
 sha256:z.string().regex(/^[a-f0-9]{64}$/),size:z.number().int().positive()}).strict(),configDigest:z.string().regex(/^[a-f0-9]{64}$/),pinnedAt:z.string()}).strict();
export type GeminiPin=z.infer<typeof Pin>;
export const geminiPinPath=(dataDirectory:string,accountId:string)=>join(dataDirectory,'gemini-pins',z.uuid().parse(accountId)+'.json');
const readPin=async(dataDirectory:string,accountId:string)=>{
 try{const pin=Pin.parse(JSON.parse(await readFile(geminiPinPath(dataDirectory,accountId),'utf8')));if(pin.accountId===accountId)return pin;}catch{/* below */}
 throw new Refusal('GEMINI_CLI_CHANGED');
};

/** Records the pin once the login is in the account home: copies the agy found on PATH and fingerprints the configuration.
 * Refuses a home that already holds user-level configuration. `gemini-repin` calls it again (a new copy when agy changed). */
export async function pinGeminiAccount(dataDirectory:string,accountId:string,home:string,path=process.env.PATH){
 const config=await geminiConfigState(home);
 if(config.present.length)throw new Refusal('GEMINI_ACCOUNT_CONFIG_PRESENT');
 const source=await geminiSourceBinary(path);
 const binDir=join(dataDirectory,'gemini-bin');
 await mkdir(binDir,{recursive:true,mode:0o700});await chmod(binDir,0o700);
 const pending=join(binDir,'.copy-'+process.pid+'-'+Date.now());
 await copyFile(source,pending,constants.COPYFILE_EXCL);
 let sha256:string;
 try{sha256=await sha256File(pending);await chmod(pending,0o500);}catch(error){await rm(pending,{force:true});throw error;}
 const copy=join(binDir,sha256);
 if(await lstat(copy).then(info=>info.isFile()&&(info.mode&0o777)===0o500,()=>false)&&await sha256File(copy)===sha256)await rm(pending,{force:true});
 else{await rm(copy,{force:true});await rename(pending,copy);}
 const size=(await stat(copy)).size;
 const pin:GeminiPin={schemaVersion:2,accountId,binary:{source,copy,sha256,size},configDigest:config.digest,pinnedAt:new Date().toISOString()};
 await mkdir(join(dataDirectory,'gemini-pins'),{recursive:true,mode:0o700});
 const file=geminiPinPath(dataDirectory,accountId),pinPending=file+'.pending';
 await writeFile(pinPending,JSON.stringify(pin),{mode:0o600});
 await rename(pinPending,file);
 return pin;
}

/** At supervisor start: the pinned copy still hashes to its name. A copy that does not is removed, so every run of the account
 * refuses with GEMINI_CLI_CHANGED until gemini-repin. */
export async function verifyGeminiPinnedCopy(dataDirectory:string,accountId:string){
 const pin=await readPin(dataDirectory,accountId);
 if(await sha256File(pin.binary.copy).catch(()=>'')!==pin.binary.sha256){await rm(pin.binary.copy,{force:true});throw new Refusal('GEMINI_CLI_CHANGED');}
 return pin.binary.copy;
}

/** Before and after every run: the pinned copy is in place (private regular file, its size; its hash is checked at pin time and at
 * supervisor start) and the account configuration matches the fingerprint with nothing present. Returns the copy, which is what
 * runs. GEMINI_CLI_CHANGED for a missing pin or copy, GEMINI_ACCOUNT_CONFIG_PRESENT otherwise. */
export async function assertGeminiPinned(dataDirectory:string,accountId:string,home:string){
 const pin=await readPin(dataDirectory,accountId);
 const info=await lstat(pin.binary.copy).catch((error:NodeJS.ErrnoException)=>{if(error?.code==='ENOENT'||error?.code==='ENOTDIR')return undefined;throw error;});
 if(!info?.isFile()||info.nlink!==1||(info.mode&0o777)!==0o500||info.uid!==process.geteuid?.()||info.size!==pin.binary.size||
  pin.binary.copy!==join(dataDirectory,'gemini-bin',pin.binary.sha256))throw new Refusal('GEMINI_CLI_CHANGED');
 const config=await geminiConfigState(home);
 if(config.present.length||config.digest!==pin.configDigest)throw new Refusal('GEMINI_ACCOUNT_CONFIG_PRESENT');
 return pin.binary.copy;
}

/** What a Gemini run may read besides its HOME, TMPDIR and working folder: the system files a dynamically linked Go program needs
 * to start, resolve names and check TLS. No other account home, no installation data, no user files. */
export const GEMINI_READ_PATHS=['/usr','/lib','/lib64','/etc/ssl','/etc/ca-certificates','/etc/pki','/etc/resolv.conf','/etc/hosts',
 '/etc/nsswitch.conf','/etc/host.conf','/etc/gai.conf','/etc/passwd','/etc/group','/etc/ld.so.cache','/etc/localtime',
 '/dev/null','/dev/urandom','/dev/random'] as const;
/** Wrapper options for a Gemini run: reads limited to GEMINI_READ_PATHS and the job's folders, execution to the pinned copy and the
 * ELF loader. agy then cannot start a shell, git, rg or any other program. */
export async function geminiLandlockOptions(copy:string,writable:readonly string[]){
 const loader=await realpath('/lib64/ld-linux-x86-64.so.2').catch(()=>realpath('/lib/ld-linux-aarch64.so.1'));
 return [...writable.flatMap(dir=>['--write',dir]),...GEMINI_READ_PATHS.flatMap(path=>['--read',path]),'--exec',copy,'--exec',loader,'--proc-self','--'];
}
