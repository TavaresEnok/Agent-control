// The host disk is not what this file proves: a fixed reading keeps a server disk near 95% from refusing these flows.
import {useFixedDisk} from './fixtures/fixed-disk.ts';
useFixedDisk();
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Capacity,CapacityPolicy,GrantRequest,programmerChain} from '../src/capacity.ts';
import {reserveYieldReason} from '../src/capacity-exclusions.ts';
import {projectCapacitySelection} from '../src/control.ts';
import {Refusal, type Command} from '../src/contracts.ts';
import {reserveSpecialistExamSeat} from '../src/exam-provider.ts';
import {Ledger} from '../src/ledger.ts';
import {applyPersonalCombo,writeOwnerCombo} from '../src/personal-combos.ts';
import {reserveAssumptionNotices,reserveAssumptionText} from '../src/personal-team-feed.ts';
import {isolatedDatabase} from './fixtures/isolated-database.ts';

test('reserve yield is quota exhaustion or a required login',()=>{
 assert.equal(reserveYieldReason('quota_exhausted'),true);
 assert.equal(reserveYieldReason('authentication_required'),true);
 assert.equal(reserveYieldReason('quota_unknown'),false);
 assert.equal(reserveYieldReason(null),false);
 assert.equal(reserveAssumptionText('claude','manager','gpt-6.1-sol'),'Cota de claude esgotada: Gerente segue com gpt-6.1-sol.');
 assert.equal(reserveAssumptionText('grok','programmer','gpt-6.1-sol'),'Cota de grok esgotada: Programador segue com gpt-6.1-sol.');
 assert.equal(reserveAssumptionText('codex','reviewer','grok-4.6'),'Cota de codex esgotada: Revisor segue com grok-4.6.');
});

test('each programmer level keeps its own reserve chain',()=>{
 const standard=randomUUID(),basic=randomUUID(),standardReserve=randomUUID(),basicReserve=randomUUID();
 const chain={regular:[standard,basic],emergency:[standardReserve,basicReserve]};
 const policy:CapacityPolicy={schemaVersion:1,maxProgrammersPerContext:4,maxEvaluatorsPerContext:1,roles:{programmer:chain},
  programmerTiers:{standard:[standard],basic:[basic],standardReserve:[standardReserve],basicReserve:[basicReserve]}};
 assert.deepEqual(programmerChain(policy,'programmer',chain,'standard'),{regular:[standard],emergency:[standardReserve]});
 assert.deepEqual(programmerChain(policy,'programmer',chain,'basic'),{regular:[basic],emergency:[basicReserve]});
 const legacy=CapacityPolicy.parse({schemaVersion:1,maxProgrammersPerContext:2,maxEvaluatorsPerContext:1,roles:{programmer:chain},programmerTiers:{standard:[standard],basic:[basic]}});
 assert.deepEqual(programmerChain(legacy,'programmer',chain).emergency,[]);
});

// Written in the old single-`reserve` format on purpose: it still loads as a one-entry `reserves` list.
const proved={
 name:'reserva-prova',
 roles:{
  manager:{provider:'claude',model:'claude-opus-5-5',effort:'high',count:1,reserve:{provider:'codex',model:'gpt-6.1-sol',effort:'high'}},
  reviewer:{provider:'claude',model:'claude-opus-5-5',effort:'high',count:1,reserve:{provider:'grok',model:'grok-4.6',effort:'high'}},
  programmer:{
   standard:[{provider:'codex',model:'gpt-6.1-sol',effort:'high',count:3,reserve:{provider:'grok',model:'grok-4.6',effort:'high'}}],
   basic:[{provider:'grok',model:'grok-4.6',effort:'high',count:1,reserve:{provider:'codex',model:'gpt-6.1-sol',effort:'high'}}],
  },
  qa:{provider:'grok',model:'grok-4.6',effort:'high',count:1,reserve:{provider:'claude',model:'claude-sonnet-5-5',effort:'medium'}},
 },
};

const databaseUrl=process.env.AC_TEST_DATABASE_URL;
test('exhausted titular yields to the reserve and a reviewer may share the writer provider',{skip:databaseUrl?false:'AC_TEST_DATABASE_URL is unset'},async()=>{
 const database=await isolatedDatabase(databaseUrl!,'reserve'),db=new Ledger(database.url),dir=await mkdtemp(join(tmpdir(),'ac-reserve-'));
 try{
  await db.migrate();
  const principal='reserve-owner',project=randomUUID(),capacity=new Capacity(db);
  await db.pool.query('INSERT INTO ac_projects VALUES($1,$2)',[project,'Reserve']);
  await db.pool.query("INSERT INTO ac_memberships VALUES($1,$2,'owner')",[project,principal]);
  await db.pool.query('INSERT INTO ac_control_admins VALUES($1)',[principal]);
  await db.pool.query("UPDATE ac_installation_activation SET mode='personal' WHERE id=1");
  await capacity.configure(principal,{programmingLimit:10,evaluationLimit:4});
  for(const provider of ['claude','grok','codex'] as const){
   await capacity.addAccount(principal,project,{id:randomUUID(),provider,label:provider,resourceIdentity:provider+':'+randomUUID(),mode:'synthetic',eligibility:'documented_supported',eligibilitySource:'synthetic://reserve',maxConcurrent:4});
  }
  await writeOwnerCombo(dir,proved);
  const applied=await applyPersonalCombo(db,principal,project,proved.name,dir);
  const snapshot=(await db.pool.query('SELECT snapshot FROM ac_policy_revisions WHERE project_id=$1 AND revision=$2',[project,applied.revision])).rows[0].snapshot;
  const managerModel=async(id:string)=>String((await db.pool.query('SELECT model FROM ac_profiles WHERE id=$1',[id])).rows[0].model);
  assert.equal(await managerModel(snapshot.roles.manager.regular[0]),'claude-opus-5-5');
  assert.equal(await managerModel(snapshot.roles.manager.emergency[0]),'gpt-6.1-sol');
  assert.equal(snapshot.programmerTiers.standard.length,3);
  assert.equal(snapshot.programmerTiers.basic.length,1);
  assert.equal(snapshot.programmerTiers.standardReserve.length,1);
  assert.equal(snapshot.programmerTiers.basicReserve.length,1);
  const account=async(provider:string)=>String((await db.pool.query('SELECT id FROM ac_accounts WHERE provider=$1',[provider])).rows[0].id);
  const claude=await account('claude'),grok=await account('grok'),codex=await account('codex');
  for(const id of [claude,grok,codex])await capacity.observeQuota(principal,id,{status:'available',source:'synthetic://reserve',ttlSeconds:3600});
  const context=await db.createContext(principal,project,randomUUID());
  await capacity.assignPolicy(principal,context,applied.revision);
  const authority=await db.acquire(principal,context,randomUUID(),'reserve',60);
  const open=async()=>{
   const command:Command={schemaVersion:1,intentId:randomUUID(),deliveryAttemptId:randomUUID(),contextId:context,policyRevision:applied.revision,action:'plan.start',payload:{workflow:'baseline-synthetic-v1',messageRef:'encrypted:reserve'}};
   return (await db.accept(principal,command,authority,'api')).id;
  };
  const providerOf=async(profileId:string)=>String((await db.pool.query('SELECT a.provider FROM ac_profiles p JOIN ac_accounts a ON a.id=p.account_id WHERE p.id=$1',[profileId])).rows[0].provider);
  const intent=await open();
  const reserve=(role:'manager'|'programmer'|'reviewer',taskLevel?:'basic'|'standard')=>capacity.reserve(principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role,...(taskLevel?{taskLevel}:{})},authority);
  const release=async(id:string)=>capacity.transition(principal,id,authority,'released',{processId:'synthetic-reserve',state:'not_started'});
  const titular=await reserve('manager');
  assert.equal(titular.emergency,false);
  assert.equal(await providerOf(titular.profile_id),'claude');
  await release(titular.id);
  await capacity.observeQuota(principal,claude,{status:'exhausted',source:'synthetic://reserve',ttlSeconds:3600});
  const fallen=await reserve('manager');
  assert.equal(fallen.emergency,true);
  assert.equal(await managerModel(fallen.profile_id),'gpt-6.1-sol');
  const notices=await reserveAssumptionNotices(db.pool,context);
  assert.deepEqual(notices,[{localId:'cota-claude-manager-gpt-6.1-sol',text:'Cota de claude esgotada: Gerente segue com gpt-6.1-sol.'}]);
  const writer=await reserve('programmer','standard');
  assert.equal(writer.emergency,false);
  assert.equal(await providerOf(writer.profile_id),'codex');
  const reviewer=await reserve('reviewer');
  assert.equal(reviewer.emergency,true);
  assert.equal(await providerOf(reviewer.profile_id),'grok');
  assert.notEqual(await providerOf(reviewer.profile_id),await providerOf(writer.profile_id));
  const other=await open();
  const basic=await capacity.reserve(principal,{attemptId:randomUUID(),intentId:other,contextId:context,role:'programmer',taskLevel:'basic'},authority);
  assert.equal(await providerOf(basic.profile_id),'grok');
  // The grok writer gets the grok reviewer reserve: independence is a fresh session, not another provider.
  const sameProvider=await capacity.reserve(principal,{attemptId:randomUUID(),intentId:other,contextId:context,role:'reviewer'},authority);
  assert.equal(await providerOf(sameProvider.profile_id),'grok');
  await release(sameProvider.id);
  await release(fallen.id);
  await capacity.observeQuota(principal,claude,{status:'auth_required',source:'synthetic://reserve',ttlSeconds:3600});
  const login=await reserve('manager');
  assert.equal(login.emergency,true);
  assert.equal(await managerModel(login.profile_id),'gpt-6.1-sol');
  // A verdict retry skips the reviewer that answered without a usable verdict, and falls back to it when nothing else is left.
  await capacity.observeQuota(principal,claude,{status:'available',source:'synthetic://reserve',ttlSeconds:3600});
  const retried=await open();
  await capacity.reserve(principal,{attemptId:randomUUID(),intentId:retried,contextId:context,role:'programmer',taskLevel:'standard'},authority);
  const first=await capacity.reserve(principal,{attemptId:randomUUID(),intentId:retried,contextId:context,role:'reviewer'},authority);
  assert.equal(await providerOf(first.profile_id),'claude');
  await release(first.id);
  const avoided=await capacity.reserve(principal,{attemptId:randomUUID(),intentId:retried,contextId:context,role:'reviewer',avoidAccounts:[claude]},authority);
  assert.equal(await providerOf(avoided.profile_id),'grok');
  await release(avoided.id);
  const fallback=await capacity.reserve(principal,{attemptId:randomUUID(),intentId:retried,contextId:context,role:'reviewer',avoidAccounts:[claude,grok]},authority);
  assert.equal(await providerOf(fallback.profile_id),'claude');
 }finally{await db.close();await database.close();await rm(dir,{recursive:true,force:true});}
});

test('a reviewer chain entirely on the writer provider and account still reserves a reviewer',{skip:databaseUrl?false:'AC_TEST_DATABASE_URL is unset'},async()=>{
 const database=await isolatedDatabase(databaseUrl!,'revsame'),db=new Ledger(database.url);
 try{
  await db.migrate();
  const principal='reserve-owner',project=randomUUID(),capacity=new Capacity(db);
  await db.pool.query('INSERT INTO ac_projects VALUES($1,$2)',[project,'Same']);
  await db.pool.query("INSERT INTO ac_memberships VALUES($1,$2,'owner')",[project,principal]);
  await db.pool.query('INSERT INTO ac_control_admins VALUES($1)',[principal]);
  await db.pool.query("UPDATE ac_installation_activation SET mode='personal' WHERE id=1");
  await capacity.configure(principal,{programmingLimit:10,evaluationLimit:4});
  const account=randomUUID();
  await capacity.addAccount(principal,project,{id:account,provider:'claude',label:'claude',resourceIdentity:'claude:'+randomUUID(),mode:'synthetic',eligibility:'documented_supported',eligibilitySource:'synthetic://same',maxConcurrent:4});
  await capacity.observeQuota(principal,account,{status:'available',source:'synthetic://same',ttlSeconds:3600});
  const profile=async(model:string,role:'manager'|'programmer'|'reviewer')=>{
   await capacity.registerModel(principal,{provider:'claude',model,efforts:['medium'],roles:['manager','programmer','reviewer'],source:'synthetic://same'});
   const id=randomUUID();await capacity.addProfile(principal,project,{id,accountId:account,model,effort:'medium',role});return id;
  };
  const manager=await profile('claude-sonnet-5-5','manager'),programmer=await profile('claude-sonnet-5-5','programmer'),reviewer=await profile('claude-opus-5-5','reviewer');
  const revision=await capacity.publish(principal,project,0,{schemaVersion:1,maxProgrammersPerContext:2,maxEvaluatorsPerContext:2,
   roles:{manager:{regular:[manager],emergency:[]},programmer:{regular:[programmer],emergency:[]},reviewer:{regular:[reviewer],emergency:[]}}});
  const context=await db.createContext(principal,project,randomUUID());
  await capacity.assignPolicy(principal,context,revision);
  const authority=await db.acquire(principal,context,randomUUID(),'same',60);
  const command:Command={schemaVersion:1,intentId:randomUUID(),deliveryAttemptId:randomUUID(),contextId:context,policyRevision:revision,action:'plan.start',payload:{workflow:'baseline-synthetic-v1',messageRef:'encrypted:same'}};
  const intent=(await db.accept(principal,command,authority,'api')).id;
  const writer=await capacity.reserve(principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'programmer'},authority);
  const granted=await capacity.reserve(principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'reviewer'},authority);
  assert.equal(granted.profile_id,reviewer);
  assert.equal(granted.account_id,writer.account_id);
 }finally{await db.close();await database.close();}
});

test('a project with only a Claude account applies the built-in intermediário and its review stage gets an Opus reviewer',{skip:databaseUrl?false:'AC_TEST_DATABASE_URL is unset'},async()=>{
 const database=await isolatedDatabase(databaseUrl!,'claudeonly'),db=new Ledger(database.url),dir=await mkdtemp(join(tmpdir(),'ac-claude-only-'));
 try{
  await db.migrate();
  const principal='reserve-owner',project=randomUUID(),capacity=new Capacity(db);
  await db.pool.query('INSERT INTO ac_projects VALUES($1,$2)',[project,'Claude only']);
  await db.pool.query("INSERT INTO ac_memberships VALUES($1,$2,'owner')",[project,principal]);
  await db.pool.query('INSERT INTO ac_control_admins VALUES($1)',[principal]);
  await db.pool.query("UPDATE ac_installation_activation SET mode='personal' WHERE id=1");
  await capacity.configure(principal,{programmingLimit:10,evaluationLimit:4});
  const account=randomUUID();
  await capacity.addAccount(principal,project,{id:account,provider:'claude',label:'claude',resourceIdentity:'claude:'+randomUUID(),mode:'synthetic',eligibility:'documented_supported',eligibilitySource:'synthetic://claude-only',maxConcurrent:4});
  await capacity.observeQuota(principal,account,{status:'available',source:'synthetic://claude-only',ttlSeconds:3600});
  const context=await db.createContext(principal,project,randomUUID());
  // The Codex reserve of the reviewer is skipped: no Codex account, no refusal.
  const applied=await applyPersonalCombo(db,principal,project,'intermediário',dir);
  const snapshot=(await db.pool.query('SELECT snapshot FROM ac_policy_revisions WHERE project_id=$1 AND revision=$2',[project,applied.revision])).rows[0].snapshot;
  assert.deepEqual(snapshot.roles.reviewer.emergency,[]);
  // No Codex account at all: skipped silently.
  assert.deepEqual(applied.skippedReserves,[]);
  assert.equal((await db.pool.query("SELECT count(*)::int n FROM ac_model_catalog WHERE provider='codex'")).rows[0].n,0);
  const authority=await db.acquire(principal,context,randomUUID(),'claude-only',60);
  const command:Command={schemaVersion:1,intentId:randomUUID(),deliveryAttemptId:randomUUID(),contextId:context,policyRevision:applied.revision,action:'plan.start',payload:{workflow:'baseline-synthetic-v1',messageRef:'encrypted:claude-only'}};
  const intent=(await db.accept(principal,command,authority,'api')).id;
  const writer=await capacity.reserve(principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'programmer',taskLevel:'standard'},authority);
  const reviewer=await capacity.reserve(principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'reviewer'},authority);
  const model=async(id:string)=>String((await db.pool.query('SELECT model FROM ac_profiles WHERE id=$1',[id])).rows[0].model);
  assert.equal(await model(writer.profile_id),'claude-sonnet-5-5');
  assert.equal(await model(reviewer.profile_id),'claude-opus-5-5');
  assert.equal(reviewer.emergency,false);
  assert.equal(reviewer.account_id,account);
 }finally{await db.close();await database.close();await rm(dir,{recursive:true,force:true});}
});

test('preferredProfileId, avoidProfiles e provider selecionam perfil específico sem fallback proibido',{skip:databaseUrl?false:'AC_TEST_DATABASE_URL is unset'},async()=>{
 const database=await isolatedDatabase(databaseUrl!,'specprof'),db=new Ledger(database.url);
 try{
  await db.migrate();
  const principal='spec-owner',project=randomUUID(),capacity=new Capacity(db);
  await db.pool.query('INSERT INTO ac_projects VALUES($1,$2)',[project,'Specialist Reserve']);
  await db.pool.query("INSERT INTO ac_memberships VALUES($1,$2,'owner')",[project,principal]);
  await db.pool.query('INSERT INTO ac_control_admins VALUES($1)',[principal]);
  await db.pool.query("UPDATE ac_installation_activation SET mode='personal' WHERE id=1");
  await capacity.configure(principal,{programmingLimit:10,evaluationLimit:4});
  await capacity.registerModel(principal,{provider:'claude',model:'claude-opus-5-5',efforts:['medium'],roles:['specialist'],source:'synthetic://spec'});
  await capacity.registerModel(principal,{provider:'claude',model:'claude-sonnet-5-5',efforts:['medium'],roles:['specialist'],source:'synthetic://spec'});
  await capacity.registerModel(principal,{provider:'grok',model:'grok-4.6',efforts:['medium'],roles:['specialist'],source:'synthetic://spec'});
  const claudeA=randomUUID(),grokA=randomUUID();
  await capacity.addAccount(principal,project,{id:claudeA,provider:'claude',label:'claude-a',resourceIdentity:`claude:${claudeA}`,mode:'synthetic',eligibility:'documented_supported',eligibilitySource:'synthetic://spec',maxConcurrent:4});
  await capacity.addAccount(principal,project,{id:grokA,provider:'grok',label:'grok-a',resourceIdentity:`grok:${grokA}`,mode:'synthetic',eligibility:'documented_supported',eligibilitySource:'synthetic://spec',maxConcurrent:4});
  await capacity.observeQuota(principal,claudeA,{status:'available',source:'synthetic://spec',ttlSeconds:3600});
  await capacity.observeQuota(principal,grokA,{status:'available',source:'synthetic://spec',ttlSeconds:3600});
  const pOpus=randomUUID(),pSonnet=randomUUID(),pGrok=randomUUID();
  await capacity.addProfile(principal,project,{id:pOpus,accountId:claudeA,model:'claude-opus-5-5',effort:'medium',role:'specialist'});
  await capacity.addProfile(principal,project,{id:pSonnet,accountId:claudeA,model:'claude-sonnet-5-5',effort:'medium',role:'specialist'});
  await capacity.addProfile(principal,project,{id:pGrok,accountId:grokA,model:'grok-4.6',effort:'medium',role:'specialist'});
  const rev=await capacity.publish(principal,project,0,{
   schemaVersion:1,maxProgrammersPerContext:1,maxEvaluatorsPerContext:2,
   roles:{specialist:{regular:[pGrok,pOpus],emergency:[pSonnet]}},
  });
  const context=await db.createContext(principal,project,randomUUID());
  await capacity.assignPolicy(principal,context,rev);
  const authority=await db.acquire(principal,context,randomUUID(),'spec-reserve',60);
  const command:Command={schemaVersion:1,intentId:randomUUID(),deliveryAttemptId:randomUUID(),contextId:context,policyRevision:rev,action:'plan.start',payload:{workflow:'baseline-synthetic-v1',messageRef:'spec'}};
  const intentId=(await db.accept(principal,command,authority,'api')).id;
  const release=async(id:string)=>capacity.transition(principal,id,authority,'released',{processId:'spec',state:'not_started'});
  const selectionOf=async(id:string)=>projectCapacitySelection((await db.pool.query('SELECT * FROM ac_capacity_grants WHERE id=$1',[id])).rows[0]);

  const claudeOnly=await capacity.reserve(principal,{attemptId:randomUUID(),intentId,contextId:context,role:'specialist',provider:'claude'},authority);
  assert.equal(claudeOnly.profile_id,pOpus);
  assert.ok(await selectionOf(claudeOnly.id));
  await release(claudeOnly.id);

  const preferredReviewer=await capacity.reserve(principal,{attemptId:randomUUID(),intentId,contextId:context,role:'specialist',provider:'claude',preferredProfileId:pSonnet,avoidProfiles:[pOpus]},authority);
  assert.equal(preferredReviewer.profile_id,pSonnet);
  assert.equal(preferredReviewer.emergency,true);
  assert.ok(await selectionOf(preferredReviewer.id));
  await release(preferredReviewer.id);

  // Contrato geral mantido: avoidAccounts continua vencendo preferredProfileId fora do contrato específico de revisor de exame.
  const claudeB=randomUUID(),pSonnetB=randomUUID();
  await capacity.addAccount(principal,project,{id:claudeB,provider:'claude',label:'claude-b',resourceIdentity:`claude:${claudeB}`,mode:'synthetic',eligibility:'documented_supported',eligibilitySource:'synthetic://spec',maxConcurrent:4});
  await capacity.observeQuota(principal,claudeB,{status:'available',source:'synthetic://spec',ttlSeconds:3600});
  await capacity.addProfile(principal,project,{id:pSonnetB,accountId:claudeB,model:'claude-sonnet-5-5',effort:'medium',role:'specialist'});
  const revWithB=await capacity.publish(principal,project,rev,{
   schemaVersion:1,maxProgrammersPerContext:1,maxEvaluatorsPerContext:2,
   roles:{specialist:{regular:[pGrok,pOpus],emergency:[pSonnet,pSonnetB]}},
  });
  await capacity.assignPolicy(principal,context,revWithB);
  const avoidWinsOverPreferred=await capacity.reserve(principal,{attemptId:randomUUID(),intentId,contextId:context,role:'specialist',provider:'claude',preferredProfileId:pOpus,avoidAccounts:[claudeA]},authority);
  assert.equal(avoidWinsOverPreferred.profile_id,pSonnetB);
  assert.equal(avoidWinsOverPreferred.account_id,claudeB);
  await release(avoidWinsOverPreferred.id);
  await capacity.assignPolicy(principal,context,rev);

  await assert.rejects(
   capacity.reserve(principal,{attemptId:randomUUID(),intentId,contextId:context,role:'specialist',provider:'claude',avoidProfiles:[pOpus,pSonnet]},authority),
   (error:unknown)=>error instanceof Refusal&&error.code==='NO_ELIGIBLE_CAPACITY',
  );
 }finally{await db.close();await database.close();}
});

test('examReviewer exige papel specialist e provedor Claude explícito',()=>{
 const request={attemptId:randomUUID(),intentId:randomUUID(),contextId:randomUUID(),examReviewer:{preparedProfiles:[]}};
 assert.equal(GrantRequest.safeParse({...request,role:'specialist',provider:'claude'}).success,true);
 for(const scope of [{role:'reviewer',provider:'claude'},{role:'specialist',provider:'codex'},{role:'specialist'}]){
  const parsed=GrantRequest.safeParse({...request,...scope});
  assert.equal(parsed.success,false);
  assert.deepEqual(parsed.error?.issues[0]?.path,['examReviewer']);
 }
});

test('perfil revisor preparado vence preferência por outra conta e preserva alternativa legítima',{skip:databaseUrl?false:'AC_TEST_DATABASE_URL is unset'},async()=>{
 const database=await isolatedDatabase(databaseUrl!,'revpref'),db=new Ledger(database.url);
 try{
  await db.migrate();
  const principal='revpref-owner',project=randomUUID(),capacity=new Capacity(db);
  await db.pool.query('INSERT INTO ac_projects VALUES($1,$2)',[project,'Reviewer Preference']);
  await db.pool.query("INSERT INTO ac_memberships VALUES($1,$2,'owner')",[project,principal]);
  await db.pool.query('INSERT INTO ac_control_admins VALUES($1)',[principal]);
  await db.pool.query("UPDATE ac_installation_activation SET mode='personal' WHERE id=1");
  await capacity.configure(principal,{programmingLimit:10,evaluationLimit:4});
  await capacity.registerModel(principal,{provider:'claude',model:'claude-opus-5-5',efforts:['medium'],roles:['specialist'],source:'synthetic://revpref'});
  await capacity.registerModel(principal,{provider:'claude',model:'claude-sonnet-5-5',efforts:['medium'],roles:['specialist'],source:'synthetic://revpref'});
  const claudeA=randomUUID(),claudeB=randomUUID(),claudeC=randomUUID();
  for(const [id,label] of [[claudeA,'claude-a'],[claudeB,'claude-b'],[claudeC,'claude-c']] as const){
   await capacity.addAccount(principal,project,{id,provider:'claude',label,resourceIdentity:`claude:${id}`,mode:'synthetic',eligibility:'documented_supported',eligibilitySource:'synthetic://revpref',maxConcurrent:id===claudeA?2:1});
   await capacity.observeQuota(principal,id,{status:'available',source:'synthetic://revpref',ttlSeconds:3600});
  }
  const pCreateB=randomUUID(),pExaminerA=randomUUID(),pReviewerA=randomUUID(),pReviewerB=randomUUID(),pCreateC=randomUUID();
  await capacity.addProfile(principal,project,{id:pCreateB,accountId:claudeB,model:'claude-opus-5-5',effort:'medium',role:'specialist'});
  await capacity.addProfile(principal,project,{id:pExaminerA,accountId:claudeA,model:'claude-sonnet-5-5',effort:'medium',role:'specialist'});
  await capacity.addProfile(principal,project,{id:pReviewerA,accountId:claudeA,model:'claude-sonnet-5-5',effort:'medium',role:'specialist'});
  await capacity.addProfile(principal,project,{id:pReviewerB,accountId:claudeB,model:'claude-sonnet-5-5',effort:'medium',role:'specialist'});
  await capacity.addProfile(principal,project,{id:pCreateC,accountId:claudeC,model:'claude-opus-5-5',effort:'medium',role:'specialist'});
  const rev1=await capacity.publish(principal,project,0,{
   schemaVersion:1,maxProgrammersPerContext:1,maxEvaluatorsPerContext:2,
   roles:{specialist:{regular:[pCreateB,pExaminerA],emergency:[pReviewerA]}},
  });
  const context=await db.createContext(principal,project,randomUUID());
  await capacity.assignPolicy(principal,context,rev1);
  const authority=await db.acquire(principal,context,randomUUID(),'revpref',60);
  const command:Command={schemaVersion:1,intentId:randomUUID(),deliveryAttemptId:randomUUID(),contextId:context,policyRevision:rev1,action:'plan.start',payload:{workflow:'baseline-synthetic-v1',messageRef:'revpref'}};
  const intentId=(await db.accept(principal,command,authority,'api')).id;
  const release=async(id:string)=>capacity.transition(principal,id,authority,'released',{processId:'revpref',state:'not_started'});

  // 1) Mesmo com pCreateB em outra conta (claudeB), o perfil revisor preparado pReviewerA (em claudeA) vence.
  const onlyPreparedA=await reserveSpecialistExamSeat({
   capacity,ledger:db,principal,authority,intentId,purpose:'reviewer',
   avoidProfileId:pExaminerA,avoidAccountId:claudeA,releaseGrant:release,
  });
  assert.equal(onlyPreparedA.profileId,pReviewerA);
  assert.equal(onlyPreparedA.accountId,claudeA);
  await release(onlyPreparedA.grantId);

  // 2) Havendo dois revisores preparados, escolhe o revisor preparado em outra conta (pReviewerB).
  const rev2=await capacity.publish(principal,project,rev1,{
   schemaVersion:1,maxProgrammersPerContext:1,maxEvaluatorsPerContext:4,
   roles:{specialist:{regular:[pCreateB,pExaminerA,pCreateC],emergency:[pReviewerA,pReviewerB]}},
  });
  await capacity.assignPolicy(principal,context,rev2);
  const preparedB=await reserveSpecialistExamSeat({
   capacity,ledger:db,principal,authority,intentId,purpose:'reviewer',
   avoidProfileId:pExaminerA,avoidAccountId:claudeA,releaseGrant:release,
  });
  assert.equal(preparedB.profileId,pReviewerB);
  assert.equal(preparedB.accountId,claudeB);
  await release(preparedB.grantId);

  // 3) Se pReviewerB ficar inelegível, cai no outro revisor preparado pReviewerA antes de usar pCreateB.
  await capacity.setEnabled(principal,project,'profile',{id:pReviewerB,enabled:false,expectedRevision:1});
  const fallbackPreparedA=await reserveSpecialistExamSeat({
   capacity,ledger:db,principal,authority,intentId,purpose:'reviewer',
   avoidProfileId:pExaminerA,avoidAccountId:claudeA,releaseGrant:release,
  });
  assert.equal(fallbackPreparedA.profileId,pReviewerA);
  await release(fallbackPreparedA.grantId);

  // 4) Sem revisor preparado elegível, mantém a alternativa legítima em outra conta (pCreateB).
  await capacity.setEnabled(principal,project,'profile',{id:pReviewerA,enabled:false,expectedRevision:1});
  const regularFallbackB=await reserveSpecialistExamSeat({
   capacity,ledger:db,principal,authority,intentId,purpose:'reviewer',
   avoidProfileId:pExaminerA,avoidAccountId:claudeA,releaseGrant:release,
  });
  assert.equal(regularFallbackB.profileId,pCreateB);
  assert.equal(regularFallbackB.accountId,claudeB);
  await release(regularFallbackB.grantId);

  // 5) Reabilitando pReviewerA: no 2º revisor de achado alto, avoidReviewerAccountIds=[claudeA] prefere pCreateB (outra conta disponível), e sem pCreateB volta a claudeA.
  await capacity.setEnabled(principal,project,'profile',{id:pReviewerA,enabled:true,expectedRevision:2});
  const secondReviewerOtherAccount=await reserveSpecialistExamSeat({
   capacity,ledger:db,principal,authority,intentId,purpose:'reviewer',
   avoidProfileId:pExaminerA,avoidAccountId:claudeA,avoidReviewerAccountIds:[claudeA],releaseGrant:release,
  });
  assert.equal(secondReviewerOtherAccount.profileId,pCreateB);
  assert.equal(secondReviewerOtherAccount.accountId,claudeB);
  await release(secondReviewerOtherAccount.grantId);

  await capacity.setEnabled(principal,project,'profile',{id:pReviewerB,enabled:true,expectedRevision:2});
  const preferredWhenFree=await capacity.reserve(principal,{
   intentId,contextId:context,role:'specialist',provider:'claude',attemptId:randomUUID(),
   avoidAccounts:[claudeA],avoidProfiles:[pExaminerA],examReviewer:{preparedProfiles:[pReviewerB,pReviewerA]},
  },authority);
  assert.equal(preferredWhenFree.profile_id,pReviewerB);
  await release(preferredWhenFree.id);
  // B está ocupada, C está livre e A não tem perfil permitido: espera em B.
  const basicRequest={intentId,contextId:context,role:'specialist',provider:'claude'} as const;
  const holdB=await capacity.reserve(principal,{...basicRequest,attemptId:randomUUID(),preferredProfileId:pCreateB},authority);
  const noA={...basicRequest,attemptId:randomUUID(),avoidAccounts:[claudeA],avoidProfiles:[pExaminerA,pReviewerA],examReviewer:{preparedProfiles:[pReviewerB]}};
  await assert.rejects(()=>capacity.reserve(principal,noA,authority),(error:unknown)=>error instanceof Refusal&&error.code==='CAPACITY_BUSY');
  assert.deepEqual((await db.pool.query('SELECT desired_profile,reason FROM ac_capacity_waits WHERE attempt_id=$1',[noA.attemptId])).rows,
   [{desired_profile:pReviewerB,reason:'CAPACITY_BUSY'}]);
  await capacity.cancelWait(principal,noA.attemptId,authority);
  const ordinary={...basicRequest,attemptId:randomUUID(),avoidAccounts:[claudeA],preferredProfileId:pCreateB};
  await assert.rejects(()=>capacity.reserve(principal,ordinary,authority),(error:unknown)=>error instanceof Refusal&&error.code==='CAPACITY_BUSY');
  assert.deepEqual((await db.pool.query('SELECT desired_profile,reason FROM ac_capacity_waits WHERE attempt_id=$1',[ordinary.attemptId])).rows,
   [{desired_profile:pCreateB,reason:'CAPACITY_BUSY'}]);
  await capacity.cancelWait(principal,ordinary.attemptId,authority);

  // B continua cheia e A tem só uma vaga. Duas tentativas disputam essa vaga, com C livre.
  const holdA=await capacity.reserve(principal,{...basicRequest,attemptId:randomUUID(),preferredProfileId:pReviewerA},authority);
  assert.equal(holdB.account_id,claudeB);
  assert.equal(holdA.account_id,claudeA);
  const secondRequest={...basicRequest,avoidAccounts:[claudeA],avoidProfiles:[pExaminerA],examReviewer:{preparedProfiles:[pReviewerB,pReviewerA]}};
  const otherContext=await db.createContext(principal,project,randomUUID());
  await capacity.assignPolicy(principal,otherContext,rev2);
  const otherAuthority=await db.acquire(principal,otherContext,randomUUID(),'revpref-other',60);
  const otherIntent=(await db.accept(principal,{
   ...command,contextId:otherContext,intentId:randomUUID(),deliveryAttemptId:randomUUID(),
  },otherAuthority,'api')).id;
  const requests=[
   {request:{...secondRequest,attemptId:randomUUID()},authority},
   {request:{...secondRequest,attemptId:randomUUID(),contextId:otherContext,intentId:otherIntent},authority:otherAuthority},
  ];
  const reserveSecond=(entry:(typeof requests)[number])=>capacity.reserveWithSeat(principal,entry.request,entry.authority);
  const outcomes=await Promise.allSettled(requests.map(reserveSecond));
  const granted=outcomes.find(outcome=>outcome.status==='fulfilled');
  assert.ok(granted);
  assert.equal(granted.value.grant.account_id,claudeA);
  assert.equal(granted.value.grant.profile_id,pReviewerA);
  const blockedIndex=outcomes.findIndex(outcome=>outcome.status==='rejected');
  const blocked=outcomes[blockedIndex];
  assert.ok(blocked?.status==='rejected'&&blocked.reason instanceof Refusal);
  assert.equal(blocked.reason.code,'CAPACITY_BUSY');
  const wait=()=>db.pool.query('SELECT attempt_id,desired_profile,reason FROM ac_capacity_waits WHERE context_id=ANY($1::uuid[])',[[context,otherContext]]);
  assert.deepEqual((await wait()).rows,[{attempt_id:requests[blockedIndex].request.attemptId,desired_profile:pReviewerB,reason:'CAPACITY_BUSY'}]);

  // A mesma tentativa troca de B para A quando abre vaga em A, mantendo B cheia.
  await release(holdA.id);
  const retried=await reserveSecond(requests[blockedIndex]);
  assert.equal(retried.grant.account_id,claudeA);
  assert.equal(retried.grant.profile_id,pReviewerA);
  assert.deepEqual((await wait()).rows,[]);
  for(const grant of [retried.grant,granted.value.grant]){
   const manager=grant.context_id===context?authority:otherAuthority;
   await capacity.transition(principal,grant.id,manager,'released',{processId:'revpref',state:'not_started'});
  }
  await release(holdB.id);

  const revSingleAccount=await capacity.publish(principal,project,rev2,{
   schemaVersion:1,maxProgrammersPerContext:1,maxEvaluatorsPerContext:2,
   roles:{specialist:{regular:[pExaminerA],emergency:[pReviewerA]}},
  });
  await capacity.assignPolicy(principal,context,revSingleAccount);
  const secondReviewerSameAccount=await reserveSpecialistExamSeat({
   capacity,ledger:db,principal,authority,intentId,purpose:'reviewer',
   avoidProfileId:pExaminerA,avoidAccountId:claudeA,avoidReviewerAccountIds:[claudeA],releaseGrant:release,
  });
  assert.equal(secondReviewerSameAccount.profileId,pReviewerA);
  assert.equal(secondReviewerSameAccount.accountId,claudeA);
  await release(secondReviewerSameAccount.grantId);
 }finally{await db.close();await database.close();}
});

test('reserveSpecialistExamSeat lê metadados na reserva (sem janela) e trata falha transitória e persistente de releaseGrant',{skip:databaseUrl?false:'AC_TEST_DATABASE_URL is unset'},async()=>{
 const database=await isolatedDatabase(databaseUrl!,'seatleak'),db=new Ledger(database.url);
 try{
  await db.migrate();
  const principal='leak-owner',project=randomUUID(),capacity=new Capacity(db);
  await db.pool.query('INSERT INTO ac_projects VALUES($1,$2)',[project,'Seat Leak']);
  await db.pool.query("INSERT INTO ac_memberships VALUES($1,$2,'owner')",[project,principal]);
  await db.pool.query('INSERT INTO ac_control_admins VALUES($1)',[principal]);
  await db.pool.query("UPDATE ac_installation_activation SET mode='personal' WHERE id=1");
  await capacity.configure(principal,{programmingLimit:10,evaluationLimit:4});
  await capacity.registerModel(principal,{provider:'claude',model:'claude-sonnet-5-5',efforts:['medium'],roles:['specialist'],source:'synthetic://leak'});
  await capacity.registerModel(principal,{provider:'grok',model:'grok-4.6',efforts:['medium'],roles:['specialist'],source:'synthetic://leak'});
  const claudeId=randomUUID(),grokId=randomUUID();
  for(const [id,provider] of [[claudeId,'claude'],[grokId,'grok']] as const){
   await capacity.addAccount(principal,project,{id,provider,label:provider,resourceIdentity:`${provider}:${id}`,mode:'synthetic',eligibility:'documented_supported',eligibilitySource:'synthetic://leak',maxConcurrent:4});
   await capacity.observeQuota(principal,id,{status:'available',source:'synthetic://leak',ttlSeconds:3600});
  }
  const pExaminer=randomUUID(),pReviewer=randomUUID(),pGrok=randomUUID();
  await capacity.addProfile(principal,project,{id:pExaminer,accountId:claudeId,model:'claude-sonnet-5-5',effort:'medium',role:'specialist'});
  await capacity.addProfile(principal,project,{id:pReviewer,accountId:claudeId,model:'claude-sonnet-5-5',effort:'medium',role:'specialist'});
  await capacity.addProfile(principal,project,{id:pGrok,accountId:grokId,model:'grok-4.6',effort:'medium',role:'specialist'});
  const rev=await capacity.publish(principal,project,0,{
   schemaVersion:1,maxProgrammersPerContext:1,maxEvaluatorsPerContext:2,
   roles:{specialist:{regular:[pExaminer],emergency:[pReviewer]}},
  });
  const context=await db.createContext(principal,project,randomUUID());
  await capacity.assignPolicy(principal,context,rev);
  const authority=await db.acquire(principal,context,randomUUID(),'seatleak',60);
  const command:Command={schemaVersion:1,intentId:randomUUID(),deliveryAttemptId:randomUUID(),contextId:context,policyRevision:rev,action:'plan.start',payload:{workflow:'baseline-synthetic-v1',messageRef:'seatleak'}};
  const intentId=(await db.accept(principal,command,authority,'api')).id;
  const released:string[]=[];
  const releaseGrant=async(grantId:string)=>{released.push(grantId);await capacity.transition(principal,grantId,authority,'released',{processId:'seatleak',state:'not_started'});};

  // 1) Sem janela pós-reserva: não dispara consulta separada em ledger.pool para ler provider/model após reserve.
  let separatePostReserveQueries=0;
  const spyLedger={
   pool:{
    query:async(sql:string,params?:unknown[])=>{
     if(sql.includes('FROM ac_capacity_grants g JOIN ac_profiles p'))separatePostReserveQueries+=1;
     return db.pool.query(sql,params);
    },
   },
  } as unknown as Ledger;
  const seat=await reserveSpecialistExamSeat({capacity,ledger:spyLedger,principal,authority,intentId,purpose:'reviewer',avoidProfileId:pExaminer,releaseGrant});
  assert.equal(seat.profileId,pReviewer);
  assert.equal(separatePostReserveQueries,0);
  await releaseGrant(seat.grantId);

  // 2) Falha transitória em releaseGrant (após falha de validação EXAM_PROVIDER_UNSUPPORTED) é tentada de forma limitada e idempotente.
  const revGrok=await capacity.publish(principal,project,rev,{
   schemaVersion:1,maxProgrammersPerContext:1,maxEvaluatorsPerContext:2,
   roles:{specialist:{regular:[pGrok],emergency:[]}},
  });
  await capacity.assignPolicy(principal,context,revGrok);
  let transientAttempts=0;
  await assert.rejects(
   ()=>reserveSpecialistExamSeat({
    capacity,ledger:db,principal,authority,intentId,purpose:'examiner',
    releaseGrant:async(grantId)=>{
     transientAttempts+=1;
     if(transientAttempts===1)throw new Error('ECONNRESET_TRANSIENT');
     await releaseGrant(grantId);
     if(transientAttempts===2)throw new Error('POST_COMMIT_TRANSIENT');
    },
   }),
   (error:unknown)=>error instanceof Refusal&&error.code==='EXAM_PROVIDER_UNSUPPORTED',
  );
  assert.equal(transientAttempts,3);

  // 3) Falha persistente em releaseGrant não é engolida e preserva as duas causas em AggregateError.
  let persistentAttempts=0;
  await assert.rejects(
   ()=>reserveSpecialistExamSeat({
    capacity,ledger:db,principal,authority,intentId,purpose:'examiner',
    releaseGrant:async()=>{
     persistentAttempts+=1;
     throw new Error('RELEASE_PERSISTENT_FAILURE');
    },
   }),
   (error:unknown)=>{
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length,2);
    assert.ok(error.errors[0] instanceof Refusal&&error.errors[0].code==='EXAM_PROVIDER_UNSUPPORTED');
    assert.ok(error.errors[1] instanceof Error&&error.errors[1].message==='RELEASE_PERSISTENT_FAILURE');
    return true;
   },
  );
  assert.equal(persistentAttempts,3);

  // 4) Falha determinística (Refusal) em releaseGrant falha rápido e preserva as duas causas.
  let permanentAttempts=0;
  await assert.rejects(
   ()=>reserveSpecialistExamSeat({
    capacity,ledger:db,principal,authority,intentId,purpose:'examiner',
    releaseGrant:async()=>{
     permanentAttempts+=1;
     throw new Refusal('STALE_MANAGER',409);
    },
   }),
   (error:unknown)=>{
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length,2);
    assert.ok(error.errors[0] instanceof Refusal&&error.errors[0].code==='EXAM_PROVIDER_UNSUPPORTED');
    assert.ok(error.errors[1] instanceof Refusal&&error.errors[1].code==='STALE_MANAGER');
    return true;
   },
  );
  assert.equal(permanentAttempts,1);

  const unreleased=(await db.pool.query("SELECT count(*)::int AS n FROM ac_capacity_grants WHERE intent_id=$1 AND state<>'released'",[intentId])).rows[0].n;
  assert.equal(unreleased,2); // os dois grants cujos releaseGrant falharam persistentemente não foram silenciosamente perdidos
 }finally{await db.close();await database.close();}
});

test('reserveSpecialistExamSeat aceita até 20 exclusões completas e recusa lista maior antes de reservar',{skip:databaseUrl?false:'AC_TEST_DATABASE_URL is unset'},async()=>{
 const database=await isolatedDatabase(databaseUrl!,'exclimit'),db=new Ledger(database.url);
 try{
  await db.migrate();
  const principal='exclimit-owner',project=randomUUID(),capacity=new Capacity(db);
  await db.pool.query('INSERT INTO ac_projects VALUES($1,$2)',[project,'Exclusion Limit']);
  await db.pool.query("INSERT INTO ac_memberships VALUES($1,$2,'owner')",[project,principal]);
  await db.pool.query('INSERT INTO ac_control_admins VALUES($1)',[principal]);
  await db.pool.query("UPDATE ac_installation_activation SET mode='personal' WHERE id=1");
  await capacity.configure(principal,{programmingLimit:10,evaluationLimit:4});
  await capacity.registerModel(principal,{provider:'claude',model:'claude-sonnet-5-5',efforts:['medium'],roles:['specialist'],source:'synthetic://exclimit'});
  const claudeId=randomUUID();
  await capacity.addAccount(principal,project,{id:claudeId,provider:'claude',label:'claude-a',resourceIdentity:`claude:${claudeId}`,mode:'synthetic',eligibility:'documented_supported',eligibilitySource:'synthetic://exclimit',maxConcurrent:4});
  await capacity.observeQuota(principal,claudeId,{status:'available',source:'synthetic://exclimit',ttlSeconds:3600});
  const regularProfiles=Array.from({length:20},()=>randomUUID());
  const reviewer21=randomUUID();
  for(const id of [...regularProfiles,reviewer21]){
   await capacity.addProfile(principal,project,{id,accountId:claudeId,model:'claude-sonnet-5-5',effort:'medium',role:'specialist'});
  }
  const rev=await capacity.publish(principal,project,0,{
   schemaVersion:1,maxProgrammersPerContext:1,maxEvaluatorsPerContext:2,
   roles:{specialist:{regular:regularProfiles,emergency:[reviewer21]}},
  });
  const context=await db.createContext(principal,project,randomUUID());
  await capacity.assignPolicy(principal,context,rev);
  const authority=await db.acquire(principal,context,randomUUID(),'exclimit',60);
  const command:Command={schemaVersion:1,intentId:randomUUID(),deliveryAttemptId:randomUUID(),contextId:context,policyRevision:rev,action:'plan.start',payload:{workflow:'baseline-synthetic-v1',messageRef:'exclimit'}};
  const intentId=(await db.accept(principal,command,authority,'api')).id;
  const release=async(id:string)=>capacity.transition(principal,id,authority,'released',{processId:'exclimit',state:'not_started'});

  // 20 exclusões cabem no limite suportado e escolhem o 21º perfil sem truncar.
  const seat=await reserveSpecialistExamSeat({
   capacity,ledger:db,principal,authority,intentId,purpose:'reviewer',
   avoidProfileIds:regularProfiles,releaseGrant:release,
  });
  assert.equal(seat.profileId,reviewer21);
  await release(seat.grantId);

  // 21 exclusões são recusadas explicitamente antes de chamar reserve (não corta após 20).
  await assert.rejects(
   ()=>reserveSpecialistExamSeat({
    capacity,ledger:db,principal,authority,intentId,purpose:'reviewer',
    avoidProfileIds:[...regularProfiles,reviewer21],releaseGrant:release,
   }),
   (error:unknown)=>error instanceof Refusal&&error.code==='EXAM_EXCLUSION_LIMIT'&&error.status===400,
  );
  // 9 contas em avoidReviewerAccountIds (> 8) também recusam explicitamente antes de reservar.
  await assert.rejects(
   ()=>reserveSpecialistExamSeat({
    capacity,ledger:db,principal,authority,intentId,purpose:'reviewer',
    avoidReviewerAccountIds:Array.from({length:9},()=>randomUUID()),releaseGrant:release,
   }),
   (error:unknown)=>error instanceof Refusal&&error.code==='EXAM_EXCLUSION_LIMIT'&&error.status===400,
  );
  const grantCount=(await db.pool.query('SELECT count(*)::int AS n FROM ac_capacity_grants WHERE intent_id=$1',[intentId])).rows[0].n;
  assert.equal(grantCount,1);
 }finally{await db.close();await database.close();}
});
