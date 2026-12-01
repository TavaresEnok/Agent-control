import type {Ledger} from './ledger.ts';
import type {UsageWindowsObservation} from '../upstream/cezar/packages/contract/src/usage-windows.ts';

const LIMIT=/usage.?limit|quota|rate.?limit|exhausted|PROVIDER_USAGE_LIMIT/i;
/** Phrases already recognized by the Claude usage-limit parser. */
const LIMIT_PHRASE=/\b(?:usage|rate|session|weekly|hourly)[\s-]?limit\b|\b\d+[\s-]hours?\s+limit\b|\brate[_-]?limit(?:_error|ed)?\b|\bquota\s+(?:exceeded|reached)\b|\bout\s+of\s+(?:credits|quota)\b/i;
const CLAUDE_MARKER=/claude(?:\s+ai)?\s+usage\s+limit\s+reached\s*\|\s*(\d{9,16})/i;
const RESET_AT=/(?:resets?|reset[s]?\s+at|try\s+again|retry|available\s+again|unlocks?)\b[^\n]{0,24}?\b(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?)/i;
const RESET_IN=/(?:try\s+again|retry|resets?|available\s+again)\b[^\n]{0,16}?\b(?:in|after)\s+(\d{1,7}(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/i;
const RETRY_AFTER=/\bretry[-_\s]?after\b\s*[:=]?\s*(\d{1,7})\b|\bretry[-_]?delay\b"?\s*[:=]\s*"?(\d{1,7}(?:\.\d+)?)s\b/i;
/** "try again at Dec 6th, 2026 4:05 AM" (Codex), "resets Dec 6, 5pm (UTC)", "resets Dec 6 at 5:10pm (America/Sao_Paulo)" (Claude). */
const RESET_DATE=/(?:resets?|try\s+again|retry|available\s+again)\b[^\n]{0,12}?\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?(?:\s+(\d{4}))?,?(?:\s+at)?\s+(\d{1,2})(?!\d)(?::(\d{2})(?!\d))?\s*(?:([ap])\.?m\.?)?(?:\s*\(\s*(UTC|GMT|[A-Za-z]+\/[A-Za-z_-]+(?:\/[A-Za-z_-]+)?)\s*\)|\s+(UTC|GMT)\b)?/i;
/** "resets 5:10pm (UTC)", "reset at 3pm (America/Sao_Paulo)", "resets 17:10 UTC" (Claude): the next time the clock shows that hour. */
const RESET_CLOCK=/(?:resets?|try\s+again|available\s+again)(?:\s+at)?\s+(\d{1,2})(?!\d)(?::(\d{2})(?!\d))?\s*(?:([ap])\.?m\.?)?(?:\s*\(\s*(UTC|GMT|[A-Za-z]+\/[A-Za-z_-]+(?:\/[A-Za-z_-]+)?)\s*\)|\s+(UTC|GMT)\b)?/i;
const MONTHS=['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
const UNIT_MS:Record<string,number>={s:1000,sec:1000,secs:1000,second:1000,seconds:1000,m:60000,min:60000,mins:60000,minute:60000,minutes:60000,h:3600000,hr:3600000,hrs:3600000,hour:3600000,hours:3600000};
/** A stated reset already past or further than this is not believed: the one-hour fallback applies. */
const MAX_WAIT_MS=8*24*60*60*1000;
export function isProviderLimit(code:string|null|undefined){return Boolean(code&&LIMIT.test(code));}

function usableReset(ms:number,now:number){return Number.isFinite(ms)&&ms>now&&ms-now<=MAX_WAIT_MS;}

const UTC_ZONE=/^(?:UTC|GMT)$/i;
/** Calendar date of `at` in `zone` (UTC, an IANA name, or the host's own zone when absent); null for an unknown zone. */
function zonedDate(at:number,zone:string|undefined){
 const date=new Date(at);
 if(!zone)return {year:date.getFullYear(),month:date.getMonth(),day:date.getDate()};
 if(UTC_ZONE.test(zone))return {year:date.getUTCFullYear(),month:date.getUTCMonth(),day:date.getUTCDate()};
 try{
  const part=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:zone,year:'numeric',month:'numeric',day:'numeric'}).formatToParts(date).filter(p=>p.type!=='literal').map(p=>[p.type,Number(p.value)]));
  return {year:part.year!,month:part.month!-1,day:part.day!};
 }catch{return null;}
}
/** Epoch ms of a wall-clock time in `zone` (UTC, an IANA name, or the host's own zone when absent). NaN for an unknown zone. */
function zonedTime(year:number,month:number,day:number,hour:number,minute:number,zone:string|undefined){
 if(!zone)return new Date(year,month,day,hour,minute).getTime();
 const wall=Date.UTC(year,month,day,hour,minute);
 if(UTC_ZONE.test(zone))return wall;
 let format:Intl.DateTimeFormat;
 try{format=new Intl.DateTimeFormat('en-US',{timeZone:zone,hourCycle:'h23',year:'numeric',month:'numeric',day:'numeric',hour:'numeric',minute:'numeric',second:'numeric'});}catch{return Number.NaN;}
 const offset=(at:number)=>{const part:Record<string,number>={};for(const item of format.formatToParts(new Date(at)))if(item.type!=='literal')part[item.type]=Number(item.value);
  return Date.UTC(part.year!,part.month!-1,part.day!,part.hour!%24,part.minute!,part.second!)-at;};
 return wall-offset(wall-offset(wall));
}
/** 24-hour clock from "5" or "17" and an optional am/pm letter; null when out of range. */
function clockHour(raw:string,meridiem:string|undefined){
 const hour=Number(raw);
 if(!meridiem)return hour<=23?hour:null;
 if(hour<1||hour>12)return null;
 return hour%12+(meridiem.toLowerCase()==='p'?12:0);
}

function readReset(text:string,now:number){
 const marker=CLAUDE_MARKER.exec(text);
 if(marker){const raw=Number(marker[1]);const ms=raw>=1e12?raw:raw*1000;if(usableReset(ms,now))return Math.floor(ms);}
 if(!LIMIT_PHRASE.test(text)&&!/\blimit\b|\bquota\b|RESOURCE_EXHAUSTED|\b429\b|too many requests/i.test(text))return null;
 const at=RESET_AT.exec(text);
 if(at){const stamp=at[1]!.includes('T')?at[1]!:at[1]!.replace(' ','T');const parsed=Date.parse(stamp.includes('T')?stamp:`${stamp}T00:00`);if(usableReset(parsed,now))return Math.floor(parsed);}
 const date=RESET_DATE.exec(text);
 if(date){
  const month=MONTHS.indexOf(date[1]!.toLowerCase()),day=Number(date[2]),hour=clockHour(date[4]!,date[6]),minute=Number(date[5]??0),zone=date[7]??date[8];
  if(hour!==null&&minute<60&&day>=1&&day<=31){
   const year=date[3]?Number(date[3]):zonedDate(now,zone)?.year;
   if(year===undefined)return null;
   let parsed=zonedTime(year,month,day,hour,minute,zone);
   // Without a year, a date already past is next year's (a reset stated in December for January).
   if(!date[3]&&Number.isFinite(parsed)&&parsed<=now)parsed=zonedTime(year+1,month,day,hour,minute,zone);
   return usableReset(parsed,now)?Math.floor(parsed):null;
  }
 }
 const clock=RESET_CLOCK.exec(text);
 if(clock&&(clock[2]!==undefined||clock[3]!==undefined)){
  const hour=clockHour(clock[1]!,clock[3]),minute=Number(clock[2]??0),zone=clock[4]??clock[5],today=zonedDate(now,zone);
  if(hour!==null&&minute<60&&today){
   // The next time the clock shows that hour in the stated zone: today, else tomorrow.
   let parsed=zonedTime(today.year,today.month,today.day,hour,minute,zone);
   if(Number.isFinite(parsed)&&parsed<=now)parsed=zonedTime(today.year,today.month,today.day+1,hour,minute,zone);
   if(usableReset(parsed,now))return Math.floor(parsed);
  }
 }
 const relative=RESET_IN.exec(text);
 if(relative){const unit=UNIT_MS[relative[2]!.toLowerCase()];if(unit!==undefined&&usableReset(now+Number(relative[1])*unit,now))return Math.floor(now+Number(relative[1])*unit);}
 const header=RETRY_AFTER.exec(text);
 const seconds=header?Number(header[1]??header[2]):Number.NaN;
 if(header&&usableReset(now+seconds*1000,now))return Math.floor(now+seconds*1000);
 return null;
}

/** Reset instant stated by a provider's own error text (Claude, Codex or Gemini CLI), or null when none is legible.
 * Callers pass only the CLI's error output, never the model's answer. */
export function limitResetFromText(texts:readonly (string|null|undefined)[],now=Date.now()){
 const text=texts.filter((item):item is string=>typeof item==='string'&&item.trim().length>0).join('\n');
 return text?limitReset(text,now):null;
}

function isClaudeLimitText(text:string){return CLAUDE_MARKER.test(text)||LIMIT_PHRASE.test(text)||(/\blimit\b/i.test(text)&&RESET_AT.test(text));}
/** Phrases `codex exec` prints when the ChatGPT allowance is spent. */
const CODEX_LIMIT=/you(?:'|’)ve hit your usage limit|\bcodex\b[^\n]{0,48}\busage\s+limit\b|\busage_limit_reached\b/i;
function isCodexLimitText(text:string){return CODEX_LIMIT.test(text)||LIMIT_PHRASE.test(text)||(/\blimit\b/i.test(text)&&RESET_AT.test(text));}

/** A per-minute rate limit (429, rate_limit_error) that names no usage window passes in minutes, not hours. */
const SHORT_RATE=/\brate[_-]?limit(?:_error|ed)?\b|\b429\b|\btoo many requests\b/i;
const LONG_LIMIT=/\b(?:usage|session|weekly|hourly|daily|monthly)[\s-]?limits?\b|\bquota\b|\bcredits?\b|\b\d+[\s-]hours?\s+limit\b|usage_limit_reached|hit your usage limit|claude(?:\s+ai)?\s+usage\s+limit/i;
export const SHORT_RATE_LIMIT_WAIT_MS=5*60*1000;
/** Reset for a limit text: the one it states, else five minutes for a bare rate limit, else none (one hour downstream). */
function limitReset(text:string,now:number){
 const stated=readReset(text,now);
 if(stated!==null)return stated;
 return SHORT_RATE.test(text)&&!LONG_LIMIT.test(text)?now+SHORT_RATE_LIMIT_WAIT_MS:null;
}

/** Claude CLI limit text from a result, stderr tail, or error event. No reset means wait one hour. */
export function claudeLimitFromText(texts:readonly (string|null|undefined)[],now=Date.now()):{failureCode:'PROVIDER_USAGE_LIMIT';usageWindows:UsageWindowsObservation|null}|null{
 const text=texts.filter((item):item is string=>typeof item==='string'&&item.trim().length>0).join('\n');
 if(!text||!isClaudeLimitText(text))return null;
 const resetsAt=limitReset(text,now);
 const usageWindows=resetsAt===null?null:{provider:'claude' as const,source:'claude-stream' as const,observedAt:now,windows:[{id:'terminal-limit',kind:'other' as const,applicability:'all' as const,models:[],resetsAt,durationMinutes:null,usedPercent:100,status:'blocked' as const,observedAt:now}]};
 return {failureCode:'PROVIDER_USAGE_LIMIT',usageWindows};
}

/** Codex CLI limit text from stdout or stderr. No reset means wait one hour. */
export function codexLimitFromText(texts:readonly (string|null|undefined)[],now=Date.now()):{failureCode:'PROVIDER_USAGE_LIMIT';usageWindows:UsageWindowsObservation|null}|null{
 const text=texts.filter((item):item is string=>typeof item==='string'&&item.trim().length>0).join('\n');
 if(!text||!isCodexLimitText(text))return null;
 const resetsAt=limitReset(text,now);
 const usageWindows=resetsAt===null?null:{provider:'codex' as const,source:'codex-notification' as const,observedAt:now,windows:[{id:'terminal-limit',kind:'other' as const,applicability:'all' as const,models:[],resetsAt,durationMinutes:null,usedPercent:100,status:'blocked' as const,observedAt:now}]};
 return {failureCode:'PROVIDER_USAGE_LIMIT',usageWindows};
}

/** Keep a stream observation when it already names a future reset. */
export function preferredLimitUsage<T>(existing:T|null,parsed:T|null){return futureResetMs(existing)!==null?existing:parsed;}

export function claudeLimitNotice(until:Date){
 const hour=String(until.getHours()).padStart(2,'0'),minute=String(until.getMinutes()).padStart(2,'0');
 return `Limite do Claude atingido. Retomo sozinho às ${hour}:${minute}.`;
}

/** Wait applied only when the observation carries no usable reset instant. */
export const NO_RESET_WAIT_MS=60*60*1000;

/**
 * The single reading of a provider observation. Every reset-looking field with a usable future instant counts.
 * A window the provider reports as blocked (status or 100% used) is what holds the account, so the limit lifts
 * when the last blocked window resets. Without any blocked window with a usable reset the earliest future reset
 * is used. No usable reset at all returns null; the caller decides the fallback.
 */
export function futureResetMs(usage:unknown,now=Date.now()){
 const all:number[]=[],blocked:number[]=[];
 const visit=(value:unknown,depth:number)=>{
  if(!value||typeof value!=='object'||depth>6)return;
  const record=value as Record<string,unknown>;
  const holds=record.status==='blocked'||(typeof record.usedPercent==='number'&&record.usedPercent>=100);
  for(const [key,item] of Object.entries(record)){
   if(/reset/i.test(key)&&(typeof item==='number'||typeof item==='string')){
    const parsed=typeof item==='number'?item:Date.parse(item);
    if(Number.isFinite(parsed)){const ms=parsed>1e12?parsed:parsed>1e9?parsed*1000:NaN;if(usableReset(ms,now)){all.push(ms);if(holds)blocked.push(ms);}}
   }else if(item&&typeof item==='object')visit(item,depth+1);
  }
 };
 visit(usage,0);
 if(blocked.length)return Math.max(...blocked);
 return all.length?Math.min(...all):null;
}

/** Reset instant to persist: the observed one, or one hour only when the observation has none usable. */
export function resetFromUsage(usage:unknown,now=Date.now()){
 return new Date(futureResetMs(usage,now)??now+NO_RESET_WAIT_MS);
}

export async function noteProviderExhaustion(ledger:Ledger,accountId:string,usage?:unknown,now=Date.now()){
 const until=resetFromUsage(usage,now);
 await ledger.pool.query('UPDATE ac_accounts SET exhausted_until=$2 WHERE id=$1 AND (exhausted_until IS NULL OR exhausted_until<$2)',[accountId,until.toISOString()]);
}

/** A provider limit waits until the recorded reset, then the same job may run again.
 * `observedAt` is when the job hit the limit (the container's finish time). A limit hit after the recorded
 * reset is a new one, so it waits again instead of restarting the job straight into the same limit. A limit observed
 * before a recorded reset that already passed resumes (last branch). */
export async function providerLimitDisposition(ledger:Ledger,accountId:string,failureCode:string|null|undefined,usage:unknown,now=Date.now(),observedAt?:number,recorded=false):Promise<'seal'|'wait'|'resume'>{
 if(!isProviderLimit(failureCode))return 'seal';
 const row=(await ledger.pool.query('SELECT exhausted_until FROM ac_accounts WHERE id=$1',[accountId])).rows[0];
 const current=row?.exhausted_until?new Date(row.exhausted_until).getTime():0;
 // `recorded`: this same limit was already written to the account. No mark now means the owner released the account
 // (releasePersonalAccount) after it, so the job runs again instead of marking the account out once more.
 if(recorded&&!current)return 'resume';
 const future=futureResetMs(usage,now);
 if(future!==null&&(!current||current+1000<future)){await noteProviderExhaustion(ledger,accountId,usage);return 'wait';}
 if(!current){await noteProviderExhaustion(ledger,accountId,usage);return 'wait';}
 if(observedAt!==undefined&&Number.isFinite(observedAt)&&observedAt>current){await noteProviderExhaustion(ledger,accountId,usage);return 'wait';}
 if(current>now)return 'wait';
 return 'resume';
}
