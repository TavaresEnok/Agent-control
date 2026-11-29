import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {chmod,mkdir,mkdtemp,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {AccountHomes} from '../src/account-homes.ts';
import {Capacity} from '../src/capacity.ts';
import {Refusal} from '../src/contracts.ts';
import {Ledger} from '../src/ledger.ts';
import {applyPersonalCombo,assertPersonalComboAccounts,describeAppliedCombo,builtinCombos,findPersonalCombo,readOwnerCombos,setPersonalEvaluators,writeOwnerCombo,type ComboSlot} from '../src/personal-combos.ts';
import {personalComboRefusal} from '../src/personal-conversation.ts';
import {isolatedDatabase} from './fixtures/isolated-database.ts';

test('the Claude-only built-in combos have an Opus reviewer on a Codex reserve, follow the AGENTS.md queue and never reserve a slot with itself',()=>{
 const c=(model:string,effort:string)=>({provider:'claude',model,effort});
 const x=(model:string,effort:string)=>({provider:'codex',model,effort});
 const opus='claude-opus-5-5',sonnet='claude-sonnet-5-5';
 const pick=(slot:ComboSlot|undefined)=>slot&&{provider:slot.provider,model:slot.model,effort:slot.effort,count:slot.count,reserves:slot.reserves};
 const complexo=builtinCombos.find(item=>item.name==='complexo')!;
 assert.deepEqual(pick(complexo.roles.manager),{...c(opus,'high'),count:1,reserves:[c(sonnet,'high')]});
 assert.deepEqual(pick(complexo.roles.reviewer),{...c(opus,'high'),count:1,reserves:[x('gpt-6.1-sol','high')]});
 assert.deepEqual(complexo.roles.programmer.standard.map(pick),[{...c(sonnet,'high'),count:3,reserves:[c(opus,'medium')]}]);
 assert.deepEqual(complexo.roles.programmer.basic?.map(pick),[{...c(sonnet,'medium'),count:1,reserves:[c(opus,'medium')]}]);
 assert.deepEqual(pick(complexo.roles.qa),{...c(sonnet,'high'),count:1,reserves:[c(opus,'medium')]});
 const middle=builtinCombos.find(item=>item.name==='intermediário')!;
 assert.deepEqual(pick(middle.roles.manager),{...c(sonnet,'high'),count:1,reserves:[c(opus,'medium')]});
 assert.deepEqual(pick(middle.roles.reviewer),{...c(opus,'high'),count:1,reserves:[x('gpt-6.1-sol','high')]});
 assert.deepEqual(middle.roles.programmer.standard.map(pick),[{...c(sonnet,'medium'),count:3,reserves:[c(opus,'medium')]}]);
 assert.equal(middle.roles.programmer.basic,undefined);
 assert.deepEqual(pick(middle.roles.qa),{...c(sonnet,'medium'),count:1,reserves:[c(opus,'medium')]});
 const cheap=builtinCombos.find(item=>item.name==='economia')!;
 assert.deepEqual(pick(cheap.roles.manager),{...c(sonnet,'medium'),count:1,reserves:[c(opus,'medium')]});
 assert.deepEqual(pick(cheap.roles.reviewer),{...c(opus,'medium'),count:1,reserves:[x('gpt-6.1-terra','high')]});
 assert.deepEqual(cheap.roles.programmer.standard.map(pick),[{...c(sonnet,'medium'),count:3,reserves:[c(opus,'medium')]}]);
 assert.equal(cheap.roles.qa,undefined);
 const claudeOnly=builtinCombos.filter(item=>item.name!=='equilibrado');
 const slots=claudeOnly.flatMap(item=>[item.roles.manager,item.roles.reviewer,...(item.roles.qa?[item.roles.qa]:[]),...item.roles.programmer.standard,...(item.roles.programmer.basic??[])]);
 const providers=claudeOnly.flatMap(item=>[item.roles.manager,...(item.roles.qa?[item.roles.qa]:[]),...item.roles.programmer.standard,...(item.roles.programmer.basic??[])])
  .flatMap(slot=>[slot.provider,...slot.reserves.map(entry=>entry.provider)]);
 assert.deepEqual([...new Set(providers)],['claude']);
 // The reviewer is a model other than the programmers' (they are Sonnet); Codex appears only as its reserve.
 for(const item of claudeOnly){
  assert.equal(item.roles.reviewer.provider,'claude');
  assert.deepEqual(item.roles.reviewer.reserves.map(entry=>entry.provider),['codex']);
  for(const programmer of item.roles.programmer.standard)assert.notEqual(programmer.model,item.roles.reviewer.model);
 }
 for(const slot of slots)for(const entry of slot.reserves)assert.notDeepEqual([entry.model,entry.effort],[slot.model,slot.effort]);
 assert.equal(findPersonalCombo('Complexo',[]).name,'complexo');
 assert.deepEqual(builtinCombos.map(item=>item.name).sort(),['complexo','economia','equilibrado','intermediário'].sort());
});

test('a combo whose reviewer shares the programmers provider is accepted: independence is a fresh session',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'ac-combos-'));
 try{
  const base=builtinCombos.find(item=>item.name==='intermediário')!;
  const claudeReviewer={...base,name:'so-claude',roles:{...base.roles,reviewer:{provider:'claude' as const,model:'claude-opus-5-5',effort:'medium' as const,count:1,reserves:[{provider:'claude' as const,model:'claude-sonnet-5-5',effort:'high' as const}]}}};
  await writeOwnerCombo(dir,claudeReviewer);
  assert.equal((await readOwnerCombos(dir))[0]?.roles.reviewer.reserves[0]?.provider,'claude');
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('the owner reads why a combo was refused and what to do',()=>{
 assert.match(personalComboRefusal('CODEX_LOGIN_REQUIRED'),/account-remove/);
});

test('a custom combo naming codex or grok in the old single-reserve format still loads',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'ac-combos-'));
 try{
  const base=builtinCombos.find(item=>item.name==='economia')!;
  const legacy={...base,name:'antigo',roles:{...base.roles,reviewer:{provider:'codex' as const,model:'gpt-6.1-sol',effort:'high' as const,count:1,reserve:{provider:'grok' as const,model:'grok-4.6',effort:'medium' as const}}}};
  await writeFile(join(dir,'combos.json'),JSON.stringify({schemaVersion:1,combos:[legacy]})+'\n');
  const loaded=(await readOwnerCombos(dir))[0]!;
  assert.equal(loaded.roles.reviewer.provider,'codex');
  assert.deepEqual(loaded.roles.reviewer.reserves,[{provider:'grok',model:'grok-4.6',effort:'medium'}]);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('owner combo file is mode 600 and overrides a built-in name',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'ac-combos-'));
 try{
  const custom=builtinCombos.find(item=>item.name==='intermediário')!;
  const overridden={...custom,roles:{...custom.roles,manager:{...custom.roles.manager,effort:'medium' as const}}};
  await writeOwnerCombo(dir,overridden);
  assert.equal((await stat(join(dir,'combos.json'))).mode&0o777,0o600);
  assert.equal(findPersonalCombo('intermediário',[overridden]).roles.manager.effort,'medium');
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('one programmer and no reserves are accepted; a combo without a usable standard programmer is refused',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'ac-combos-'));
 try{
  const base=builtinCombos.find(item=>item.name==='economia')!;
  const single={...base,name:'um',roles:{...base.roles,manager:{...base.roles.manager,reserves:[]},programmer:{standard:[{...base.roles.programmer.standard[0]!,count:1,reserves:[]}]}}};
  assert.equal((await writeOwnerCombo(dir,single)).name,'um');
  const onlyOptional={...base,name:'opcional',roles:{...base.roles,programmer:{standard:[{...base.roles.programmer.standard[0]!,optional:true}]}}};
  await assert.rejects(writeOwnerCombo(dir,onlyOptional),(error:unknown)=>error instanceof Refusal&&error.code==='COMBO_MINIMUM_REQUIRED');
  await assert.rejects(writeOwnerCombo(dir,{...base,name:'vazio',roles:{...base.roles,programmer:{standard:[]}}}));
 }finally{await rm(dir,{recursive:true,force:true});}
});

const databaseUrl=process.env.AC_TEST_DATABASE_URL;
test('complexo refuses without Claude and publishes Opus regular, Sonnet emergency and five programmers (one delicate)',{skip:databaseUrl?false:'AC_TEST_DATABASE_URL is unset'},async()=>{
 const database=await isolatedDatabase(databaseUrl!,'combos'),db=new Ledger(database.url),dir=await mkdtemp(join(tmpdir(),'ac-combos-'));
 try{
  await db.migrate();
  const principal='combo-owner',project=randomUUID(),capacity=new Capacity(db);
  await db.pool.query('INSERT INTO ac_projects VALUES($1,$2)',[project,'Combos']);
  await db.pool.query("INSERT INTO ac_memberships VALUES($1,$2,'owner')",[project,principal]);
  await db.pool.query('INSERT INTO ac_control_admins VALUES($1)',[principal]);
  await capacity.configure(principal,{programmingLimit:10,evaluationLimit:4});
  const add=async(provider:'claude'|'grok'|'codex')=>{
   const id=randomUUID();
   await capacity.addAccount(principal,project,{id,provider,label:provider,resourceIdentity:provider+':'+id,mode:'synthetic',eligibility:'documented_supported',eligibilitySource:'synthetic://combos',maxConcurrent:4});
   return id;
  };
  await add('codex');
  const context=await db.createContext(principal,project,randomUUID());
  const counts=async()=>{
   const profiles=Number((await db.pool.query('SELECT count(*)::int n FROM ac_profiles')).rows[0].n);
   const policies=Number((await db.pool.query('SELECT count(*)::int n FROM ac_policy_revisions')).rows[0].n);
   const catalog=Number((await db.pool.query('SELECT count(*)::int n FROM ac_model_catalog')).rows[0].n);
   return {profiles,policies,catalog};
  };
  const before=await counts();
  const base=builtinCombos.find(item=>item.name==='economia')!;
  const short={...base,name:'curto',roles:{...base.roles,programmer:{standard:[{...base.roles.programmer.standard[0]!,optional:true}]}}};
  await writeFile(join(dir,'combos.json'),JSON.stringify({schemaVersion:1,combos:[short]})+'\n');
  await assert.rejects(applyPersonalCombo(db,principal,project,'curto',dir),(error:unknown)=>error instanceof Refusal&&error.code==='COMBO_MINIMUM_REQUIRED');
  await assert.rejects(applyPersonalCombo(db,principal,project,'complexo',dir),(error:unknown)=>error instanceof Refusal&&error.code==='CLAUDE_ACCOUNT_REQUIRED');
  assert.deepEqual(await counts(),before);
  assert.equal((await db.pool.query('SELECT capacity_policy_revision FROM ac_contexts WHERE id=$1',[context])).rows[0].capacity_policy_revision,null);
  await add('claude');
  const applied=await applyPersonalCombo(db,principal,project,'complexo',dir);
  assert.equal(applied.maxProgrammersPerContext,5);
  assert.equal(applied.programmerStandard.length,3);
  assert.equal(applied.programmerBasic.length,1);
  // The delicate tier: Opus medium, so front-end plans work right after an upgrade.
  assert.equal(applied.programmerDelicate?.length,1);
  assert.equal(applied.qaModel,true);
  const snapshot=(await db.pool.query('SELECT snapshot FROM ac_policy_revisions WHERE project_id=$1 AND revision=$2',[project,applied.revision])).rows[0].snapshot;
  const model=async(id:string)=>String((await db.pool.query('SELECT model FROM ac_profiles WHERE id=$1',[id])).rows[0].model);
  assert.equal(snapshot.combo,'complexo');
  assert.equal(await model(snapshot.roles.manager.regular[0]),'claude-opus-5-5');
  assert.equal(await model(snapshot.roles.manager.emergency[0]),'claude-sonnet-5-5');
  assert.equal(snapshot.maxProgrammersPerContext,5);
  assert.equal(snapshot.programmerTiers.standard.length,3);
  assert.equal(snapshot.programmerTiers.basic.length,1);
  assert.equal(snapshot.programmerTiers.standardReserve.length,1);
  assert.equal(snapshot.programmerTiers.basicReserve.length,1);
  assert.equal(snapshot.roles.programmer.regular.length,5);
  assert.deepEqual(snapshot.roles.programmer.regular,[...applied.programmerStandard,...applied.programmerBasic,...applied.programmerDelicate!]);
  assert.equal(Number((await db.pool.query('SELECT capacity_policy_revision FROM ac_contexts WHERE id=$1',[context])).rows[0].capacity_policy_revision),applied.revision);
  // Only the evaluator limit changes; roles and the rest of the policy stay, and the open context moves to the new revision.
  await assert.rejects(setPersonalEvaluators(db,principal,project,5),(error:unknown)=>error instanceof Refusal&&error.code==='COMBO_USAGE');
  await assert.rejects(setPersonalEvaluators(db,'outro',project,4),(error:unknown)=>error instanceof Refusal&&error.code==='PROJECT_OWNER_REQUIRED');
  const set=await setPersonalEvaluators(db,principal,project,4);
  assert.equal(set.revision,applied.revision+1);
  const after=(await db.pool.query('SELECT snapshot FROM ac_policy_revisions WHERE project_id=$1 AND revision=$2',[project,set.revision])).rows[0].snapshot;
  assert.equal(after.maxEvaluatorsPerContext,4);
  assert.deepEqual({...after,maxEvaluatorsPerContext:snapshot.maxEvaluatorsPerContext},snapshot);
  assert.equal(Number((await db.pool.query('SELECT capacity_policy_revision FROM ac_contexts WHERE id=$1',[context])).rows[0].capacity_policy_revision),set.revision);
 }finally{await db.close();await database.close();await rm(dir,{recursive:true,force:true});}
});

test('applying a combo on one project leaves a profile that another project still uses enabled',{skip:databaseUrl?false:'AC_TEST_DATABASE_URL is unset'},async()=>{
 const database=await isolatedDatabase(databaseUrl!,'share'),db=new Ledger(database.url),dir=await mkdtemp(join(tmpdir(),'ac-combos-'));
 try{
  await db.migrate();
  const principal='combo-owner',projectA=randomUUID(),projectB=randomUUID(),capacity=new Capacity(db);
  await db.pool.query('INSERT INTO ac_projects VALUES($1,$2)',[projectA,'A']);
  await db.pool.query('INSERT INTO ac_projects VALUES($1,$2)',[projectB,'B']);
  await db.pool.query("INSERT INTO ac_memberships VALUES($1,$2,'owner')",[projectA,principal]);
  await db.pool.query("INSERT INTO ac_memberships VALUES($1,$2,'owner')",[projectB,principal]);
  await db.pool.query('INSERT INTO ac_control_admins VALUES($1)',[principal]);
  await capacity.configure(principal,{programmingLimit:10,evaluationLimit:4});
  for(const provider of ['claude','codex'] as const){
   const id=randomUUID();
   await capacity.addAccount(principal,projectA,{id,provider,label:provider,resourceIdentity:provider+':'+id,mode:'synthetic',eligibility:'documented_supported',eligibilitySource:'synthetic://combos',maxConcurrent:4});
   await capacity.shareAccount(principal,id,projectB);
  }
  await db.createContext(principal,projectB,randomUUID());
  const onA=await applyPersonalCombo(db,principal,projectA,'complexo',dir);
  const onB=await applyPersonalCombo(db,principal,projectB,'complexo',dir);
  assert.equal(onB.manager[0],onA.manager[0]);
  const opus=onA.manager[0]!;
  const enabled=async(id:string)=>Boolean((await db.pool.query('SELECT enabled FROM ac_profiles WHERE id=$1',[id])).rows[0].enabled);
  await applyPersonalCombo(db,principal,projectA,'economia',dir);
  assert.equal(await enabled(opus),true);
  const left=(await db.pool.query('SELECT snapshot FROM ac_policy_revisions WHERE project_id=$1 ORDER BY revision DESC LIMIT 1',[projectA])).rows[0].snapshot;
  assert.equal(left.combo,'economia');
  assert.equal(left.roles.manager.regular.includes(opus),false);
  await applyPersonalCombo(db,principal,projectB,'economia',dir);
  assert.equal(await enabled(opus),false);
 }finally{await db.close();await database.close();await rm(dir,{recursive:true,force:true});}
});

test('a Codex account without login left first in the list does not hide a logged-in one',{skip:databaseUrl?false:'AC_TEST_DATABASE_URL is unset'},async()=>{
 const database=await isolatedDatabase(databaseUrl!,'codexlogin'),db=new Ledger(database.url),dir=await mkdtemp(join(tmpdir(),'ac-combos-'));
 try{
  await db.migrate();
  await db.pool.query("UPDATE ac_installation_activation SET mode='personal' WHERE id=1");
  const principal='combo-owner',project=randomUUID(),capacity=new Capacity(db),accounts=join(dir,'accounts'),repo=join(dir,'repo');
  await mkdir(accounts,{mode:0o700});await chmod(dir,0o700);await mkdir(repo,{mode:0o700});
  await db.pool.query('INSERT INTO ac_projects VALUES($1,$2)',[project,'Codex']);
  await db.pool.query("INSERT INTO ac_memberships VALUES($1,$2,'owner')",[project,principal]);
  await db.pool.query('INSERT INTO ac_control_admins VALUES($1)',[principal]);
  await capacity.configure(principal,{programmingLimit:10,evaluationLimit:4});
  const homes=new AccountHomes(db,accounts,[repo]);
  const add=async(provider:'claude'|'codex',id:string)=>{
   await capacity.addAccount(principal,project,{id,provider,label:provider,resourceIdentity:provider+':'+id,mode:'subscription_cli',eligibility:'documented_supported',eligibilitySource:'personal://owner',maxConcurrent:4});
   await homes.initialize(principal,project,id);
   return id;
  };
  // ORDER BY id puts the stale account (abandoned device login, no auth.json) first.
  const stale=await add('codex','00000000-0000-4000-8000-'+randomUUID().slice(-12));
  const good=await add('codex','ffffffff-0000-4000-8000-'+randomUUID().slice(-12));
  await add('claude',randomUUID());
  // A titular Codex reviewer needs a logged-in Codex account; the built-in combos only reserve on Codex and skip it.
  const base=builtinCombos.find(item=>item.name==='complexo')!;
  await writeOwnerCombo(dir,{...base,name:'revisor-codex',roles:{...base.roles,reviewer:{provider:'codex',model:'gpt-6.1-sol',effort:'high',count:1,reserve:{provider:'claude',model:'claude-opus-5-5',effort:'high'}}}});
  await assert.rejects(assertPersonalComboAccounts(db.pool,principal,project,'revisor-codex',dir),(error:unknown)=>error instanceof Refusal&&error.code==='CODEX_LOGIN_REQUIRED');
  await assertPersonalComboAccounts(db.pool,principal,project,'complexo',dir);
  const skipped=await applyPersonalCombo(db,principal,project,'complexo',dir);
  const policy=async(revision:number)=>(await db.pool.query('SELECT snapshot FROM ac_policy_revisions WHERE project_id=$1 AND revision=$2',[project,revision])).rows[0].snapshot;
  assert.deepEqual((await policy(skipped.revision)).roles.reviewer.emergency,[]);
  // A Codex account without login is said, not hidden.
  assert.deepEqual(skipped.skippedReserves,[{role:'reviewer',provider:'codex'}]);
  assert.match(describeAppliedCombo(skipped),/Reserva do revisor \(Codex\) sem login, pulada\./);
  await mkdir(join(accounts,good,'.codex'),{mode:0o700});
  await writeFile(join(accounts,good,'.codex','auth.json'),'{}',{mode:0o600});
  await assertPersonalComboAccounts(db.pool,principal,project,'revisor-codex',dir);
  const accountOf=async(profile:string)=>(await db.pool.query('SELECT account_id FROM ac_profiles WHERE id=$1',[profile])).rows[0].account_id;
  const applied=await applyPersonalCombo(db,principal,project,'complexo',dir);
  assert.deepEqual(applied.skippedReserves,[]);
  assert.doesNotMatch(describeAppliedCombo(applied),/pulada/);
  const reserve=await accountOf((await policy(applied.revision)).roles.reviewer.emergency[0]);
  assert.equal(reserve,good);
  assert.notEqual(reserve,stale);
  const codexReviewer=await applyPersonalCombo(db,principal,project,'revisor-codex',dir);
  assert.equal(await accountOf((await policy(codexReviewer.revision)).roles.reviewer.regular[0]),good);
 }finally{await db.close();await database.close();await rm(dir,{recursive:true,force:true});}
});
