import {Refusal} from './contracts.ts';

/** Failures a caller deliberately does not propagate still leave one line on stderr.
 * Only a short code leaves: never the message, which may carry paths, tokens or owner text. */

/** Short, content-free label: the product refusal or database error code, otherwise the error name. */
export function failureCode(error:unknown):string{
 const code=(error as {code?:unknown}|null)?.code;
 const raw=typeof code==='string'&&code?code:error instanceof Error?error.name:'UNKNOWN';
 return raw.replace(/[^\w.-]/g,'').slice(0,64)||'UNKNOWN';
}

/** Logs a contained failure as {"event":EVENT,"code":CODE}. Never throws. */
export function logContainedFailure(event:string,error?:unknown):void{
 try{console.error(JSON.stringify(error===undefined?{event}:{event,code:failureCode(error)}));}
 catch{/* stderr itself failed: nothing else can report it */}
}

/** A .catch handler that logs and resolves to the given fallback. */
export function containFailure<T>(event:string,fallback:T):(error:unknown)=>T{
 return error=>{logContainedFailure(event,error);return fallback;};
}

/** Refusals that concern the whole manager, not one intent, so they still stop the tick or the recovery pass:
 * - authority: the lease, context, project, key or runtime lock is no longer this manager's, so nothing else may act;
 * - installation: the runtime is not configured or ready for any intent, and the owner must see one blocker, not a list.
 * Anything that is not a product refusal (database failure, contract/schema error, programming error) is also
 * manager-wide. Every other refusal names a problem of one intent: it holds that intent and the others go on. */
const MANAGER_WIDE_REFUSALS=new Set([
 'STALE_MANAGER','CONTEXT_FORBIDDEN','AUTHORITY_SCOPE_MISMATCH','PROJECT_RUNTIME_MISMATCH','CONTEXT_KEY_UNAUTHORIZED','SESSION_CONTEXT_MISMATCH','RUNTIME_NOT_AUTHORIZED',
 'ADMINISTRATION_ONLY','NATIVE_EXECUTION_NOT_CONFIGURED','MANAGED_RUNTIME_NOT_READY','ENGINEERING_NOT_CONFIGURED','NATIVE_IMAGE_MISSING',
]);
export function managerWideFailure(error:unknown):boolean{
 return !(error instanceof Refusal)||MANAGER_WIDE_REFUSALS.has(error.code);
}
