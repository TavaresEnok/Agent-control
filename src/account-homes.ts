import {constants} from 'node:fs';
import {lstat,mkdir,open,readdir,readFile,readlink,realpath,rename} from 'node:fs/promises';
import type {FileHandle} from 'node:fs/promises';
import {isAbsolute,join,resolve,sep} from 'node:path';
import {Id,Refusal,type Authority} from './contracts.ts';
import {Ledger} from './ledger.ts';
import type pg from 'pg';

type Identity={device:string;inode:string;uid:string};
export type AccountHomeMetadata={accountId:string;projectId:string;ownerId:string;uid:string;device:string;inode:string};
const flags=constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW;
const inside=(path:string,parent:string)=>path===parent||path.startsWith(parent+sep);
function identity(stat:{dev:number|bigint;ino:number|bigint;uid:number|bigint}):Identity{
 return {device:String(stat.dev),inode:String(stat.ino),uid:String(stat.uid)};
}
function same(a:Identity,b:Identity){return a.device===b.device&&a.inode===b.inode&&a.uid===b.uid;}
/** Folder names an adoption may name: not an account id, not a login staging folder (`.login-*`, which the sweep removes). */
const ADOPTABLE_NAME=/^\.?[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
function assertAdoptableName(name:string){
 if(!ADOPTABLE_NAME.test(name)||name.startsWith('.login-')||Id.safeParse(name).success)throw new Refusal('ACCOUNT_ADOPT_SOURCE_INVALID');
}
/** No symlink anywhere under the CLI's state folders. The one exception is agy's own log pointer
 * `.gemini/antigravity-cli/cli.log`, a relative link to a file name in its `log/` folder. */
async function assertNoLinks(base:string,relative:string,depth=0):Promise<void>{
 const path=join(base,relative),info=await lstat(path).catch((error:NodeJS.ErrnoException)=>{if(error?.code==='ENOENT'||error?.code==='ENOTDIR')return undefined;throw error;});
 if(!info)return;
 if(info.isSymbolicLink()){
  if(relative==='.gemini/antigravity-cli/cli.log'&&/^log\/[A-Za-z0-9._-]+$/.test(await readlink(path)))return;
  throw new Refusal('ACCOUNT_ADOPT_SOURCE_UNSAFE');
 }
 if(!info.isDirectory())return;
 if(depth>12)throw new Refusal('ACCOUNT_ADOPT_SOURCE_UNSAFE');
 for(const name of await readdir(path))await assertNoLinks(base,join(relative,name),depth+1);
}
/** True when a live process has `path` (or anything under it) as its cwd, root, executable or an open file, or as its HOME. */
export async function folderInUse(path:string){
 const under=(target:string)=>target===path||target.startsWith(path+sep);
 for(const pid of await readdir('/proc').catch(()=>[] as string[])){
  if(!/^[1-9][0-9]*$/.test(pid)||Number(pid)===process.pid)continue;
  try{
   const targets=await Promise.all(['cwd','root','exe'].map(link=>readlink(join('/proc',pid,link)).catch(()=>'')));
   for(const fd of await readdir(join('/proc',pid,'fd')).catch(()=>[] as string[]))targets.push(await readlink(join('/proc',pid,'fd',fd)).catch(()=>''));
   const home=(await readFile(join('/proc',pid,'environ'),'utf8').catch(()=>'')).split('\0').find(item=>item.startsWith('HOME='))?.slice(5);
   const realHome=home?await realpath(resolve(home)).catch(()=>resolve(home)):undefined;
   if(targets.some(under)||(home&&(under(resolve(home))||under(realHome!))))return true;
  }catch{/* the process ended */}
 }
 return false;
}
/** A login folder that may become an account home: a private directory of `uid` on the root's device, not a symlink, not in use
 * by any process, with no symlink under `.gemini` and `.config`, whose `requiredFile` (and every folder on the way) is not a
 * symlink and the file is a private regular file of `uid`. */
async function assertAdoptableHome(path:string,root:Identity,uid:string,requiredFile:string,realPath:string){
 const info=await lstat(path,{bigint:true}).catch(()=>{throw new Refusal('ACCOUNT_ADOPT_SOURCE_MISSING');});
 if(info.isSymbolicLink()||!info.isDirectory())throw new Refusal('ACCOUNT_ADOPT_SOURCE_UNSAFE');
 if(String(info.uid)!==uid)throw new Refusal('ACCOUNT_ADOPT_SOURCE_FOREIGN');
 if((info.mode&0o7777n)!==0o700n)throw new Refusal('ACCOUNT_ADOPT_SOURCE_MODE');
 if(String(info.dev)!==root.device)throw new Refusal('ACCOUNT_ADOPT_SOURCE_UNSAFE');
 const parts=requiredFile.split('/');
 if(!parts.length||parts.some(part=>!part||part==='.'||part==='..'))throw new Refusal('ACCOUNT_ADOPT_SOURCE_INVALID');
 let current=path;
 for(const [index,part] of parts.entries()){
  current=join(current,part);
  const step=await lstat(current,{bigint:true}).catch((error:NodeJS.ErrnoException)=>{if(error?.code==='ENOENT'||error?.code==='ENOTDIR')return undefined;throw error;});
  if(!step)throw new Refusal('ACCOUNT_ADOPT_LOGIN_MISSING');
  if(step.isSymbolicLink()||String(step.uid)!==uid)throw new Refusal('ACCOUNT_ADOPT_SOURCE_UNSAFE');
  const last=index===parts.length-1;
  if(last?(!step.isFile()||step.nlink!==1n||(step.mode&0o077n)!==0n):!step.isDirectory())throw new Refusal(last?'ACCOUNT_ADOPT_LOGIN_UNSAFE':'ACCOUNT_ADOPT_SOURCE_UNSAFE');
 }
 for(const top of ['.gemini','.config'])await assertNoLinks(path,top);
 if(await folderInUse(realPath))throw new Refusal('ACCOUNT_ADOPT_SOURCE_BUSY');
}

/** Private, controller-owned directories only. No CLI, mount, credentials,
 * content listing or network operation is performed by this class. */
export class AccountHomes{
 private readonly root:string;
 private readonly repositories:readonly string[];
 constructor(readonly ledger:Ledger,rootPrivateDirectory:string,protectedRepositories:readonly string[]){
  if(!isAbsolute(rootPrivateDirectory)||protectedRepositories.some(path=>!isAbsolute(path)))throw new Refusal('ACCOUNT_HOME_PATH_INVALID');
  this.root=resolve(rootPrivateDirectory);this.repositories=protectedRepositories.map(path=>resolve(path));
 }
 private async owner(c:pg.PoolClient,principal:string,projectId:string,accountId:string){
  const account=(await c.query(`SELECT a.id,a.owner_id,a.mode,a.enabled FROM ac_accounts a
   JOIN ac_account_access x ON x.account_id=a.id JOIN ac_memberships m ON m.project_id=x.project_id
   WHERE a.id=$1 AND x.project_id=$2 AND a.owner_id=$3 AND m.principal_id=$3 AND m.role='owner' FOR UPDATE OF a FOR SHARE OF x,m`,
   [accountId,projectId,principal])).rows[0];
  if(!account)throw new Refusal('ACCOUNT_FORBIDDEN',403);
  if(account.mode!=='synthetic'){
   const personal=Boolean((await c.query("SELECT 1 FROM ac_installation_activation WHERE id=1 AND mode='personal'")).rowCount);
   if(!personal&&(account.enabled||(await c.query('SELECT 1 FROM ac_profiles WHERE account_id=$1 AND enabled LIMIT 1',[accountId])).rowCount))
    throw new Refusal('PROVIDER_RUNTIME_NOT_ACTIVATED');
  }
  return account;
 }
 private async rootHandle(){
  const uid=process.geteuid?.();if(uid===undefined)throw new Refusal('ACCOUNT_HOME_PLATFORM_UNSUPPORTED');
  for(const path of this.repositories){
   const repo=await realpath(path);
   if(inside(this.root,repo)||inside(repo,this.root))throw new Refusal('ACCOUNT_HOME_REPOSITORY_OVERLAP');
  }
  const info=await lstat(this.root,{bigint:true});
  if(info.isSymbolicLink()||!info.isDirectory()||(info.mode&0o7777n)!==0o700n||info.uid!==BigInt(uid)||await realpath(this.root)!==this.root)
   throw new Refusal('ACCOUNT_HOME_ROOT_UNSAFE');
  const handle=await open(this.root,flags);
  try{
   const opened=await handle.stat({bigint:true});
   if(!opened.isDirectory()||(opened.mode&0o7777n)!==0o700n||opened.uid!==BigInt(uid)||!same(identity(info),identity(opened)))throw new Refusal('ACCOUNT_HOME_ROOT_UNSAFE');
   return {handle,info:identity(opened),uid:String(uid)};
  }catch(error){await handle.close();throw error;}
 }
 /** Refuses an unsafe homes root, or one that overlaps a protected repository, without creating anything. */
 async checkRoot(){const root=await this.rootHandle();await root.handle.close();}
 private async homeInfo(root:FileHandle,rootIdentity:Identity,accountId:string,uid:string){
  const expected=join(this.root,accountId),anchored=join('/proc/self/fd',String(root.fd),accountId);
  const info=await lstat(anchored,{bigint:true});
  if(info.isSymbolicLink()||!info.isDirectory()||(info.mode&0o7777n)!==0o700n||String(info.uid)!==uid||
     String(info.dev)!==rootIdentity.device||String(info.ino)===rootIdentity.inode||await realpath(expected)!==expected)
   throw new Refusal('ACCOUNT_HOME_IDENTITY_MISMATCH');
  const home=await open(anchored,flags);
  try{
   const opened=await home.stat({bigint:true});
   if(!opened.isDirectory()||(opened.mode&0o7777n)!==0o700n||String(opened.uid)!==uid||!same(identity(info),identity(opened)))throw new Refusal('ACCOUNT_HOME_IDENTITY_MISMATCH');
   const current=await lstat(this.root,{bigint:true});
   if(current.isSymbolicLink()||!current.isDirectory()||(current.mode&0o7777n)!==0o700n||!same(identity(current),rootIdentity)||await realpath(this.root)!==this.root)
    throw new Refusal('ACCOUNT_HOME_ROOT_UNSAFE');
   return identity(opened);
  }finally{await home.close();}
 }
 private result(accountId:string,projectId:string,principal:string,home:Identity):AccountHomeMetadata{
  return {accountId,projectId,ownerId:principal,uid:home.uid,device:home.device,inode:home.inode};
 }
 private checkStored(row:pg.QueryResultRow,principal:string,projectId:string,root:Identity,home:Identity){
  if(row.project_id!==projectId||row.owner_id!==principal||row.root_path!==this.root||row.root_device!==root.device||row.root_inode!==root.inode||
    row.home_device!==home.device||row.home_inode!==home.inode||row.owner_uid!==home.uid)throw new Refusal('ACCOUNT_HOME_IDENTITY_MISMATCH');
 }
 async initialize(principal:string,projectId:string,accountId:string):Promise<AccountHomeMetadata>{
  Id.parse(projectId);Id.parse(accountId);
  return this.ledger.tx(async c=>{
   await this.owner(c,principal,projectId,accountId);
   const root=await this.rootHandle();
   try{
    const saved=(await c.query('SELECT * FROM ac_account_homes WHERE account_id=$1',[accountId])).rows[0];
    if(saved){const home=await this.homeInfo(root.handle,root.info,accountId,root.uid);this.checkStored(saved,principal,projectId,root.info,home);
     return this.result(accountId,projectId,principal,home);}
    const anchored=join('/proc/self/fd',String(root.handle.fd),accountId);
    try{await mkdir(anchored,{mode:0o700});}catch(error){if((error as NodeJS.ErrnoException).code==='EEXIST')throw new Refusal('ACCOUNT_HOME_UNREGISTERED');throw error;}
    const home=await this.homeInfo(root.handle,root.info,accountId,root.uid);
    await c.query(`INSERT INTO ac_account_homes(account_id,project_id,owner_id,root_path,root_device,root_inode,home_device,home_inode,owner_uid)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[accountId,projectId,principal,this.root,root.info.device,root.info.inode,home.device,home.inode,home.uid]);
    return this.result(accountId,projectId,principal,home);
   }finally{await root.handle.close();}
  });
 }
 /** Makes an existing login folder, a direct child of the homes root, the home of `accountId`: one rename on the same file
  * system, never a copy, so the login keeps a single refresh token. The folder must be a private (0700) directory of this user,
  * not a symlink and not already an account home, and hold `requiredFile` as a private regular file. Its device and inode are
  * registered as for a created home; a failed registration renames it back. */
 async adopt(principal:string,projectId:string,accountId:string,sourceName:string,requiredFile:string):Promise<AccountHomeMetadata>{
  Id.parse(projectId);Id.parse(accountId);assertAdoptableName(sourceName);
  const source=join(this.root,sourceName),target=join(this.root,accountId);
  let moved=false;
  try{
   return await this.ledger.tx(async c=>{
    await this.owner(c,principal,projectId,accountId);
    const root=await this.rootHandle();
    try{
     if((await c.query('SELECT 1 FROM ac_account_homes WHERE account_id=$1',[accountId])).rowCount)throw new Refusal('ACCOUNT_HOME_UNREGISTERED');
     const anchoredSource=join('/proc/self/fd',String(root.handle.fd),sourceName),anchoredTarget=join('/proc/self/fd',String(root.handle.fd),accountId);
     await assertAdoptableHome(anchoredSource,root.info,root.uid,requiredFile,source);
     if(await lstat(anchoredTarget).then(()=>true,()=>false))throw new Refusal('ACCOUNT_HOME_UNREGISTERED');
     await rename(anchoredSource,anchoredTarget);moved=true;
     const home=await this.homeInfo(root.handle,root.info,accountId,root.uid);
     await c.query(`INSERT INTO ac_account_homes(account_id,project_id,owner_id,root_path,root_device,root_inode,home_device,home_inode,owner_uid)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[accountId,projectId,principal,this.root,root.info.device,root.info.inode,home.device,home.inode,home.uid]);
     return this.result(accountId,projectId,principal,home);
    }finally{await root.handle.close();}
   });
  }catch(error){
   // A failed check, insert or commit leaves the login where the owner put it, never inside an unregistered home.
   if(moved)await this.unadopt(target,source);
   throw error;
  }
 }
 /** Moves an adopted login back to its original folder (a later step of account-add failed). Never overwrites anything. */
 async unadopt(home:string,source:string){
  if(!await lstat(source).then(()=>true,()=>false))await rename(home,source).catch(()=>{console.error('ACCOUNT_ADOPT_ROLLBACK_FAILED');});
  else console.error('ACCOUNT_ADOPT_ROLLBACK_FAILED');
 }
 /** Checks an adoption source without changing anything (see adopt). */
 async checkAdoptable(sourceName:string,requiredFile:string){
  assertAdoptableName(sourceName);
  const root=await this.rootHandle();
  try{await assertAdoptableHome(join('/proc/self/fd',String(root.handle.fd),sourceName),root.info,root.uid,requiredFile,join(this.root,sourceName));}
  finally{await root.handle.close();}
 }
 async inspect(principal:string,projectId:string,accountId:string):Promise<AccountHomeMetadata>{
  Id.parse(projectId);Id.parse(accountId);
  return this.ledger.tx(async c=>{
   await this.owner(c,principal,projectId,accountId);
   const saved=(await c.query('SELECT * FROM ac_account_homes WHERE account_id=$1',[accountId])).rows[0];
   if(!saved)throw new Refusal('ACCOUNT_HOME_NOT_INITIALIZED');
   const root=await this.rootHandle();
   try{const home=await this.homeInfo(root.handle,root.info,accountId,root.uid);this.checkStored(saved,principal,projectId,root.info,home);
    return this.result(accountId,projectId,principal,home);
   }finally{await root.handle.close();}
  });
 }
 /** Broker-only metadata check for an existing admitted grant. An account home
  * belongs to the account owner; its original project is provisioning history,
  * not a reason to duplicate credentials for every authorized shared project. */
 /** `states`: a host job launched again after a quota wait holds its grant as `running`, possibly from an earlier manager
  * epoch (a gateway restart during the wait): a running grant of an older epoch is accepted, as validateReplay does. */
 async inspectGranted(principal:string,grantId:string,authority:Authority,states:readonly ('reserved'|'running')[]=['reserved']):Promise<AccountHomeMetadata>{
  Id.parse(grantId);return this.ledger.tx(async c=>{
   const context=await this.ledger.authorize(c,principal,authority.contextId);await this.ledger.fence(c,authority);
   const row=(await c.query(`SELECT h.*,a.owner_id account_owner,g.account_id FROM ac_capacity_grants g
    JOIN ac_accounts a ON a.id=g.account_id JOIN ac_profiles p ON p.id=g.profile_id AND p.account_id=a.id
    JOIN ac_account_access x ON x.account_id=a.id AND x.project_id=g.project_id JOIN ac_account_homes h ON h.account_id=a.id
    JOIN ac_intents i ON i.id=g.intent_id AND i.context_id=g.context_id
    WHERE g.id=$1 AND g.context_id=$2 AND g.project_id=$3 AND g.state=ANY($6::text[])
     AND (g.manager_epoch=$4 OR (g.state='running' AND g.manager_epoch<$4))
     AND g.resource_kind='model' AND a.enabled AND p.enabled AND p.role=g.role AND i.principal_id=$5
     AND a.mode IN ('synthetic','subscription_cli') FOR UPDATE OF g FOR SHARE OF a,p,x`,
    [grantId,authority.contextId,context.project_id,authority.epoch,principal,states])).rows[0];
   if(!row||row.owner_id!==row.account_owner)throw new Refusal('ACCOUNT_HOME_GRANT_FORBIDDEN',403);
   const root=await this.rootHandle();
   try{const home=await this.homeInfo(root.handle,root.info,row.account_id,root.uid);
    this.checkStored(row,row.account_owner,row.project_id,root.info,home);
    return this.result(row.account_id,context.project_id,row.account_owner,home);
   }finally{await root.handle.close();}
  });
 }
 async loadMetadata(principal:string,projectId:string,accountId:string){return this.inspect(principal,projectId,accountId);}
}
