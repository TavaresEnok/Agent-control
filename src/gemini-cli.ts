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

/** Settings for this session only (`--settings`, never saved). Keys and values checked offline against agy 1.5.19, which
 * refuses unknown keys and values: no access outside the working directory, no trusted workspace (workspace hooks, skills and
 * plugins of a project load only in a trusted folder), commands in the terminal sandbox. Evaluators also deny every command and
 * MCP tool. */
export function geminiSessionSettings(writer:boolean){
 return JSON.stringify({allowNonWorkspaceAccess:false,trustedWorkspaces:[],enableTerminalSandbox:true,
  ...(writer?{}:{permissions:{deny:['command(*)','mcp(*)']}})});
}

/** Argv of one headless `agy` run. Every run is a new conversation: no `--continue`, `-c`, `--conversation`, `-r` or
 * `--resume`. The programmer edits its checkout without prompts (accept-edits, permissions skipped); every other role runs in
 * plan mode with the deny rules above, where agy soft-denies anything that needs approval. Slash commands and skills in the
 * prompt are not expanded. A structured verdict is enforced with `--json-schema` (root must be an object). */
export function geminiCliArgs(input:{writer:boolean;model:string;effort:string;task:string;outputSchema?:Record<string,unknown>}){
 if(Buffer.byteLength(input.task)>GEMINI_MAX_PROMPT_BYTES)throw new Refusal('EXECUTION_TASK_TOO_LARGE');
 const effort=cliEffort('gemini',Effort.parse(input.effort));
 return ['--model',input.model,'--effort',effort,'--output-format','json','--disable-slash-commands',
  '--settings',geminiSessionSettings(input.writer),
  ...(input.writer?['--mode','accept-edits','--dangerously-skip-permissions']:['--mode','plan']),
  ...(input.outputSchema?['--json-schema',JSON.stringify(input.outputSchema)]:[]),
  '--print',input.task];
}

/** Flags that reopen or name an earlier conversation. */
export const GEMINI_REUSE_FLAGS=['--continue','-c','--conversation','-r','--resume','--remote-agent','--prompt-interactive','-i','--input-format'] as const;
export function assertFreshGeminiSession(args:readonly string[]){
 // The prompt is the last argument and may contain any text, so only the flags before it count.
 const flags=args.slice(0,-1);
 if(GEMINI_REUSE_FLAGS.some(flag=>flags.includes(flag))||args.at(-2)!=='--print')throw new Refusal('REVIEW_SESSION_NOT_FRESH');
}

/** The single JSON document `agy --print --output-format json` writes (seen offline in 1.5.19). */
const Reply=z.object({status:z.string(),response:z.string().optional(),error:z.string().optional(),finished_reason:z.string().optional(),
 conversation_id:z.string().optional(),structured_output:z.unknown().optional(),
 usage:z.object({input_tokens:z.number().optional(),output_tokens:z.number().optional(),thinking_tokens:z.number().optional(),
  cache_read_tokens:z.number().optional(),total_tokens:z.number().optional()}).passthrough().optional()}).passthrough();
const count=(n:unknown)=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0?n:null;

const LIMIT=/\bRESOURCE_EXHAUSTED\b|\b429\b|\btoo many requests\b|\bquota\b|\brate[ _-]?limit|\busage[ _-]?limit|\bout of credits\b|\bcredits? (?:exhausted|depleted)\b|\bexhausted your\b/i;
const AUTH=/\bauthentication (?:required|failed)\b|\bUNAUTHENTICATED\b|\b401\b|\bnot logged in(?:to)?\b|\bnot signed in\b|\bsign-in update needed\b|\binvalid_grant\b|\bexpired or revoked\b|\brun\s+'?agy'?\s+to log in\b/i;
/** PROVIDER_USAGE_LIMIT for a spent Gemini allowance (the reserve chain then moves on to the next account), PROVIDER_AUTH_FAILED
 * for a missing, expired or revoked login, otherwise null. A limit wins over an auth word in the same text. */
export function geminiFailureCode(texts:readonly (string|null|undefined)[]):'PROVIDER_USAGE_LIMIT'|'PROVIDER_AUTH_FAILED'|null{
 const text=texts.filter((item):item is string=>typeof item==='string').join('\n');
 return LIMIT.test(text)?'PROVIDER_USAGE_LIMIT':AUTH.test(text)?'PROVIDER_AUTH_FAILED':null;
}

export type GeminiResult={output:string;tokensUsed:number|null;counters:UsageCountersValue|null;nativeSessionId:string|null};
/** Reads the reply. Only `status: SUCCESS` without `finished_reason` (agy sets it for a timeout, an interrupt or an error) is a
 * finished turn. An evaluator's verdict is `structured_output`, or the one JSON object in `response`. */
export function readGeminiOutput(stdout:string,stderr:string,exitCode:number,evaluator:boolean):GeminiResult{
 let value:unknown;try{value=JSON.parse(stdout.trim());}catch{value=undefined;}
 const reply=Reply.safeParse(value);
 if(!reply.success||exitCode!==0||reply.data.status!=='SUCCESS'||reply.data.finished_reason){
  const error=reply.success?reply.data.error:undefined;
  throw new Refusal(geminiFailureCode([error,stderr,reply.success?undefined:stdout.slice(0,4096)])??(reply.success?'EXECUTION_NATIVE_TURN_FAILED':'EXECUTION_NATIVE_FAILED'));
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
