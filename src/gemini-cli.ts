import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat,mkdir,readdir,readFile,realpath,rename,stat,writeFile} from 'node:fs/promises';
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
 * skills, extensions, custom agents and memory. Paths are relative to the account home. Present means a non-empty file (an MCP
 * file only when it names a server) or a non-empty folder; any symlink on these paths is present too. */
export const GEMINI_CONFIG_FILES=['.gemini/GEMINI.md','.gemini/AGENTS.md','.gemini/config/GEMINI.md','.gemini/config/AGENTS.md',
 '.gemini/hooks.json','.gemini/config/hooks.json','.gemini/antigravity-cli/hooks.json','.gemini/mcp_config.json','.gemini/config/mcp_config.json',
 '.gemini/config/skills.json','.gemini/config/rules.json','.gemini/config/plugins.json','.gemini/config/agents.json'] as const;
export const GEMINI_CONFIG_DIRS=['.agents','.gemini/skills','.gemini/plugins','.gemini/extensions','.gemini/agents','.gemini/rules',
 '.gemini/config/skills','.gemini/config/plugins','.gemini/config/rules','.gemini/config/agents','.gemini/config/extensions',
 '.gemini/antigravity-cli/plugins','.gemini/antigravity-cli/skills'] as const;
/** Also fingerprinted (not refused when present): the CLI's own settings files and its bundled skills and plugins. */
const GEMINI_FINGERPRINTED=['.gemini/antigravity-cli/settings.json','.gemini/settings.json','.gemini/config/config.json','.gemini/antigravity-cli/builtin'] as const;

async function treeEntries(root:string,relative:string,out:string[],depth=0):Promise<boolean>{
 const path=join(root,relative);
 const info=await lstat(path).catch(()=>undefined);
 if(!info)return false;
 if(info.isSymbolicLink()){out.push(relative+'\0link');return true;}
 if(info.isFile()){out.push(relative+'\0file\0'+createHash('sha256').update(await readFile(path)).digest('hex'));return info.size>0;}
 if(!info.isDirectory()||depth>8){out.push(relative+'\0other');return true;}
 const names=(await readdir(path)).sort();
 out.push(relative+'\0dir\0'+names.length);
 for(const name of names)await treeEntries(root,join(relative,name),out,depth+1);
 return names.length>0;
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
/** What the account home holds of user-level agy configuration: the paths that are present (see GEMINI_CONFIG_FILES) and one
 * digest over every watched path, so a run can refuse a home that changed since the owner pinned it. Contents are hashed, never
 * returned. */
export async function geminiConfigState(home:string):Promise<{present:string[];digest:string}>{
 const entries:string[]=[],present:string[]=[];
 for(const relative of GEMINI_CONFIG_FILES){
  const before=entries.length;
  if(!await treeEntries(home,relative,entries))continue;
  const kind=entries[before]!.split('\0')[1];
  if(kind!=='file'||!relative.endsWith('mcp_config.json')||mcpNamesServer(await readFile(join(home,relative),'utf8')))present.push(relative);
 }
 for(const relative of GEMINI_CONFIG_DIRS){
  const before=entries.length;
  if(await treeEntries(home,relative,entries)||entries.slice(before).some(entry=>entry.endsWith('\0link')))present.push(relative);
 }
 for(const relative of GEMINI_FINGERPRINTED){
  const before=entries.length;
  await treeEntries(home,relative,entries);
  if(entries.slice(before).some(entry=>entry.endsWith('\0link')||entry.endsWith('\0other')))present.push(relative);
 }
 return {present,digest:createHash('sha256').update(entries.join('\n')).digest('hex')};
}

/** The `agy` the product runs: the first executable on PATH, resolved to its real file, and the sha256 of that file. */
export async function geminiBinaryDigest(path=process.env.PATH??''){
 for(const dir of path.split(':').filter(item=>item.startsWith('/'))){
  const candidate=join(dir,GEMINI_BIN);
  const info=await stat(candidate).catch(()=>undefined);
  if(!info?.isFile()||!(info.mode&0o111))continue;
  const real=await realpath(candidate);
  const hash=createHash('sha256');
  for await(const chunk of createReadStream(real))hash.update(chunk as Buffer);
  return {path:real,sha256:hash.digest('hex')};
 }
 throw new Refusal('GEMINI_CLI_MISSING');
}

/** What the owner accepted for one Gemini account: the agy binary and the account's configuration fingerprint. Kept outside the
 * account home (`<dataDirectory>/gemini-pins/<account>.json`, 0600), where no agy run can write. */
const Pin=z.object({schemaVersion:z.literal(1),accountId:z.uuid(),binary:z.object({path:z.string().min(1),sha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),
 configDigest:z.string().regex(/^[a-f0-9]{64}$/),pinnedAt:z.string()}).strict();
export type GeminiPin=z.infer<typeof Pin>;
export const geminiPinPath=(dataDirectory:string,accountId:string)=>join(dataDirectory,'gemini-pins',z.uuid().parse(accountId)+'.json');

/** Records the pin once the login is in the account home. Refuses a home that already holds user-level configuration. */
export async function pinGeminiAccount(dataDirectory:string,accountId:string,home:string,path=process.env.PATH){
 const config=await geminiConfigState(home);
 if(config.present.length)throw new Refusal('GEMINI_ACCOUNT_CONFIG_PRESENT');
 const binary=await geminiBinaryDigest(path);
 const pin:GeminiPin={schemaVersion:1,accountId,binary,configDigest:config.digest,pinnedAt:new Date().toISOString()};
 await mkdir(join(dataDirectory,'gemini-pins'),{recursive:true,mode:0o700});
 const file=geminiPinPath(dataDirectory,accountId),pending=file+'.pending';
 await writeFile(pending,JSON.stringify(pin),{mode:0o600});
 await rename(pending,file);
 return pin;
}

/** Before and after every run: the same agy binary and the same account configuration the owner pinned, and no user-level
 * configuration. GEMINI_CLI_CHANGED for another binary (an update) or no pin, GEMINI_ACCOUNT_CONFIG_PRESENT otherwise.
 * Returns the binary's real path, which is what runs. */
export async function assertGeminiPinned(dataDirectory:string,accountId:string,home:string,path=process.env.PATH){
 let pin:GeminiPin;
 try{pin=Pin.parse(JSON.parse(await readFile(geminiPinPath(dataDirectory,accountId),'utf8')));}catch{throw new Refusal('GEMINI_CLI_CHANGED');}
 if(pin.accountId!==accountId)throw new Refusal('GEMINI_CLI_CHANGED');
 const binary=await geminiBinaryDigest(path);
 if(binary.path!==pin.binary.path||binary.sha256!==pin.binary.sha256)throw new Refusal('GEMINI_CLI_CHANGED');
 const config=await geminiConfigState(home);
 if(config.present.length||config.digest!==pin.configDigest)throw new Refusal('GEMINI_ACCOUNT_CONFIG_PRESENT');
 return binary.path;
}
