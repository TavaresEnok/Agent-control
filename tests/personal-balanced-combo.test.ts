// The host disk is not what this file proves: a fixed reading keeps a server disk near 95% from refusing these flows.
import {useFixedDisk} from './fixtures/fixed-disk.ts';
useFixedDisk();
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {promisify} from 'node:util';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {AccountCaps,AccountRoles,assertAccountCap,ComboAccountRefusal,type AccountSettings} from '../src/account-roles.ts';
import {coerceClaudePlan} from '../src/claude-planning-adapter.ts';
import {Capacity,CapacityPolicy,programmerChain} from '../src/capacity.ts';
import {Refusal,type Command} from '../src/contracts.ts';
import {InstallationObject} from '../src/installation.ts';
import {Ledger} from '../src/ledger.ts';
import {compileManagerPlan,frontEndChangeRefusal,frontEndPath,frontEndPlanNotes,frontEndPlanRefusal,parseManagerPlan,writePathReachesFrontEnd} from '../src/planning.ts';
import {formatListedCombo} from '../src/personal-combo-cli.ts';
import {applyPersonalCombo,assertPanelComboSave,builtinCombos,describeAppliedCombo,GEMINI_MODEL,panelComboView,PersonalCombo,writeOwnerCombo} from '../src/personal-combos.ts';
import {projectCapacitySelection} from '../src/control.ts';
import {reserveAssumptionNotices} from '../src/personal-team-feed.ts';
import {personalComboRefusal,personalFailureText} from '../src/personal-conversation.ts';
import {PersonalManagerChat} from '../src/personal-manager-chat.ts';
import {personalFirstCombo,publishFirstPersonalPolicies} from '../src/personal-policies.ts';
import {isolatedDatabase} from './fixtures/isolated-database.ts';
import {frontEndChangeInRepository} from '../src/native-execution-core.ts';
import {decideProposal,unstartedProposals} from '../src/proposal-decision.ts';
const execFileAsync=promisify(execFile);

const roles:AccountSettings['accountRoles']={claude:'Claude',reserva:'Enok Max',codex:'codex-titular'};
const refused=(code:string)=>(error:unknown)=>error instanceof Refusal&&error.code===code;

test('a slot names its account and an ordered reserve list; aliases and options are validated',async()=>{
 const legacy=PersonalCombo.parse({name:'antigo',roles:{manager:{provider:'claude',model:'m',effort:'high',reserve:{provider:'codex',model:'x',effort:'high'}},
  reviewer:{provider:'claude',model:'m',effort:'high'},programmer:{standard:[{provider:'claude',model:'m',effort:'medium'}]}}});
 assert.deepEqual(legacy.roles.manager.reserves,[{provider:'codex',model:'x',effort:'high'}]);
 assert.deepEqual(legacy.roles.reviewer.reserves,[]);
 const base={provider:'claude',model:'m',effort:'high'};
 const slot=(extra:Record<string,unknown>)=>PersonalCombo.safeParse({name:'n',roles:{manager:{...base,...extra},reviewer:base,programmer:{standard:[base]}}}).success;
 assert.equal(slot({account:'@claude',reserves:[{...base,account:'Enok Max'},{...base,provider:'gemini',account:'@gemini'}]}),true);
 assert.equal(slot({account:'@outro'}),false);
 assert.equal(slot({account:' Claude'}),false);
 assert.equal(slot({reserve:base,reserves:[base]}),false);
 assert.equal(slot({reserves:[base,base,base,base,base]}),false);
 const optional={name:'n',roles:{manager:{...base,optional:true},reviewer:base,programmer:{standard:[base]}}};
 await assert.rejects(writeOwnerCombo('/nao-usado',optional),refused('COMBO_SLOT_OPTIONAL_INVALID'));
});

test('accountRoles and accountCaps are validated in installation.json and a cap refuses a model or effort above it',()=>{
 assert.equal(InstallationObject.shape.accountRoles!==undefined&&InstallationObject.shape.accountCaps!==undefined,true);
 assert.deepEqual(AccountRoles.parse(roles),roles);
 assert.equal(AccountRoles.safeParse({outro:'x'}).success,false);
 assert.equal(AccountRoles.safeParse({claude:'@reserva'}).success,false);
 assert.equal(AccountCaps.safeParse({'@claude':{}}).success,false);
 assert.equal(AccountCaps.safeParse({'@nada':{maxEffort:'high'}}).success,false);
 assert.equal(AccountCaps.safeParse({'@claude':{maxEffort:'max'}}).success,false);
 const settings:AccountSettings={accountRoles:roles,accountCaps:AccountCaps.parse({'@claude':{models:['claude-sonnet-5-5'],maxEffort:'high'},'Enok Max':{maxEffort:'medium'}})};
 const ajust={id:randomUUID(),label:'Claude'},max={id:randomUUID(),label:'Enok Max'};
 assertAccountCap(settings,ajust,'claude-sonnet-5-5','high');
 assert.throws(()=>assertAccountCap(settings,ajust,'claude-opus-5-5','medium'),(error:unknown)=>error instanceof ComboAccountRefusal&&error.code==='COMBO_ACCOUNT_CAP_EXCEEDED'&&error.account==='Claude');
 assert.throws(()=>assertAccountCap(settings,ajust,'claude-sonnet-5-5','xhigh'),refused('COMBO_ACCOUNT_CAP_EXCEEDED'));
 assertAccountCap(settings,max,'claude-opus-5-5','medium');
 assert.throws(()=>assertAccountCap(settings,max,'claude-opus-5-5','high'),refused('COMBO_ACCOUNT_CAP_EXCEEDED'));
 assert.match(personalComboRefusal('COMBO_ACCOUNT_ROLE_UNMAPPED',{account:'@codex'}),/"accountRoles": \{"codex": /);
 assert.match(personalComboRefusal('COMBO_ACCOUNT_UNAVAILABLE',{account:'codex-titular',detail:'login'}),/codex-titular está sem login/);
});

test('equilibrado puts each role on its account, Gemini before the big account, and is the first combo only with accountRoles',()=>{
 const combo=builtinCombos.find(item=>item.name==='equilibrado')!;
 const brief=(item:{provider:string;model:string;effort:string;account?:string})=>`${item.model} ${item.effort} ${item.account}`;
 assert.equal(brief(combo.roles.manager),'claude-opus-5-5 medium @reserva');
 assert.deepEqual(combo.roles.manager.reserves,[]);
 assert.deepEqual(combo.roles.reviewer.reserves.map(brief),['claude-sonnet-5-5 high @claude','gpt-6.2-sol medium @codex',`${GEMINI_MODEL} high @gemini`]);
 assert.deepEqual(combo.roles.programmer.standard.map(item=>[brief(item),item.count,item.optional??false,item.reserves.map(brief)]),[
  ['claude-sonnet-5-5 high @claude',1,false,[`${GEMINI_MODEL} high @gemini`,'claude-sonnet-5-5 medium @reserva']],
  ['gpt-6.2-sol medium @codex',1,false,[`${GEMINI_MODEL} high @gemini`,'claude-sonnet-5-5 medium @reserva']],
  ['claude-sonnet-5-5 medium @reserva',1,false,['claude-sonnet-5-5 high @claude']],
  [`${GEMINI_MODEL} high @gemini`,1,true,[]],
 ]);
 assert.deepEqual(combo.roles.programmer.delicate?.map(item=>[brief(item),item.reserves.length]),[['claude-opus-5-5 medium @reserva',0]]);
 assert.deepEqual([brief(combo.roles.qa!),...combo.roles.qa!.reserves.map(brief)],['claude-sonnet-5-5 high @claude',`${GEMINI_MODEL} high @gemini`,'claude-sonnet-5-5 medium @reserva']);
 assert.equal(personalFirstCombo(),'intermediário');
 assert.equal(personalFirstCombo({accountRoles:{claude:'Claude'}}),'intermediário');
 // Every alias a non-optional titular names must be mapped: @codex too. @gemini is only optional slots and reserves.
 assert.equal(personalFirstCombo({accountRoles:{claude:'Claude',reserva:'Enok Max'}}),'intermediário');
 assert.equal(personalFirstCombo({accountRoles:roles}),'equilibrado');
 // The panel's Equipe screen has no Gemini yet: its view drops those entries and keeps a first `reserve` for display.
 const view=panelComboView(combo)!;
 assert.equal(view.roles.programmer.standard.length,3);
 assert.deepEqual(view.roles.reviewer.reserve,{provider:'claude',model:'claude-sonnet-5-5',effort:'high',account:'@claude'});
 assert.doesNotMatch(JSON.stringify(view),/gemini/);
});

test('personal:combo list shows the accounts and the whole reserve chain',()=>{
 const combo=builtinCombos.find(item=>item.name==='equilibrado')!;
 const text=formatListedCombo(combo,true,roles);
 assert.match(text,/^equilibrado \(em uso\)\n/);
 assert.match(text,/Gerente: 1 × claude · claude-opus-5-5 · medium · conta @reserva \(Enok Max\)\n/);
 assert.match(text,/Revisor: 1 × claude · claude-opus-5-5 · medium · conta @reserva \(Enok Max\); reservas: claude · claude-sonnet-5-5 · high · conta @claude \(Claude\) → codex · gpt-6\.2-sol · medium · conta @codex \(codex-titular\) → gemini · gemini-4-neon · high · conta @gemini \(sem conta mapeada\)/);
 assert.match(text,/codex · gpt-6\.2-sol · medium · conta @codex \(codex-titular\)/);
 assert.match(text,/gemini · gemini-4-neon · high · conta @gemini \(sem conta mapeada\) \(opcional\)/);
 assert.match(text,/Programadores delicados \(difíceis e front-end\): 1 × claude · claude-opus-5-5 · medium · conta @reserva \(Enok Max\)/);
});

const plan=(writePaths:string[],level?:string)=>({schemaVersion:1,contextId:randomUUID(),objectiveRef:'message:o',sourceMessageRef:'message:o',constraintRefs:[],
 tasks:[{id:'tela',objectiveRef:'message:o',acceptanceRefs:['message:o'],inputRefs:[],outputRefs:['output:tela'],dependsOn:[],writePaths,qualityRevision:1,
  targetRef:'refs/heads/main',maxCorrections:0,...(level?{level}:{})}]});
const policies=[{qualityRevision:1,policy:{schemaVersion:1 as const,requiredReviews:1,allowLowRiskQaWaiver:false,requireHumanIntegration:false}}];

test('a task that writes front-end must be bound to the delicate tier',()=>{
 for(const path of ['web/src/app.ts','upstream/cezar/packages/web','src/tela.tsx','a/b.vue','estilo.css','templates/mail.txt','public/index.html'])assert.equal(frontEndPath(path),true,path);
 for(const path of ['src/templates.ts','docs/web.md','src/webhook.ts'])assert.equal(frontEndPath(path),false,path);
 assert.throws(()=>compileManagerPlan(plan(['src/tela.tsx']),policies),refused('PLAN_FRONTEND_REQUIRES_DELICATE'));
 assert.throws(()=>compileManagerPlan(plan(['web/x.ts'],'basic'),policies),refused('PLAN_FRONTEND_REQUIRES_DELICATE'));
 compileManagerPlan(plan(['web/x.ts'],'delicate'),policies);
 compileManagerPlan(plan(['src/a.ts'],'delicate'),policies);
 compileManagerPlan(plan(['src/a.ts']),policies);
 // The Claude adapter sets the only valid level itself.
 const coerced=coerceClaudePlan({tasks:[{id:'tela',level:'basic',writePaths:['web/a.tsx']}]},'message:o',{contextId:randomUUID(),qualityRevision:1,targetRef:'refs/heads/main',knownReferences:[]}) as {tasks:{level?:string}[]};
 assert.equal(coerced.tasks[0]?.level,'delicate');
 const standard=randomUUID(),delicate=randomUUID(),reserve=randomUUID();
 const chain={regular:[standard,delicate],emergency:[reserve]};
 const policy=CapacityPolicy.parse({schemaVersion:1,maxProgrammersPerContext:2,maxEvaluatorsPerContext:1,roles:{programmer:chain},programmerTiers:{standard:[standard],basic:[],delicate:[delicate],delicateReserve:[reserve]}});
 assert.deepEqual(programmerChain(policy,'programmer',chain,'delicate'),{regular:[delicate],emergency:[reserve]});
 assert.deepEqual(programmerChain(policy,'programmer',chain,'standard'),{regular:[standard],emergency:[]});
 const without=CapacityPolicy.parse({schemaVersion:1,maxProgrammersPerContext:2,maxEvaluatorsPerContext:1,roles:{programmer:{regular:[standard],emergency:[]}},programmerTiers:{standard:[standard],basic:[]}});
 assert.deepEqual(programmerChain(without,'programmer',{regular:[standard],emergency:[]},'delicate').regular,[standard]);
});

const databaseUrl=process.env.AC_TEST_DATABASE_URL;
const skip=databaseUrl?false:'AC_TEST_DATABASE_URL is unset';
async function fixture(label:string){
 const database=await isolatedDatabase(databaseUrl!,label),db=new Ledger(database.url),dir=await mkdtemp(join(tmpdir(),'ac-balanced-'));
 await db.migrate();
 await db.pool.query("UPDATE ac_installation_activation SET mode='personal' WHERE id=1");
 const principal='balanced-owner',project=randomUUID(),capacity=new Capacity(db);
 await db.pool.query('INSERT INTO ac_projects VALUES($1,$2)',[project,'Balanced']);
 await db.pool.query("INSERT INTO ac_memberships VALUES($1,$2,'owner')",[project,principal]);
 await db.pool.query('INSERT INTO ac_control_admins VALUES($1)',[principal]);
 await capacity.configure(principal,{programmingLimit:10,evaluationLimit:4});
 const add=async(provider:'claude'|'codex'|'gemini',label:string,maxConcurrent=4)=>{
  const id=randomUUID();
  await capacity.addAccount(principal,project,{id,provider,label,resourceIdentity:provider+':'+id,mode:'synthetic',eligibility:'documented_supported',eligibilitySource:'synthetic://balanced',maxConcurrent});
  await capacity.observeQuota(principal,id,{status:'available',source:'synthetic://balanced',ttlSeconds:3600});
  return id;
 };
 const close=async()=>{await db.close();await database.close();await rm(dir,{recursive:true,force:true});};
 return {db,dir,principal,project,capacity,add,close};
}

test('equilibrado with two Claude accounts on @claude and @reserva creates each profile on its account and skips Gemini with a notice',{skip},async()=>{
 const f=await fixture('balanced');
 try{
  const ajust=await f.add('claude','Claude'),max=await f.add('claude','Enok Max'),codex=await f.add('codex','codex-titular');
  await assert.rejects(applyPersonalCombo(f.db,f.principal,f.project,'equilibrado',f.dir,{accountRoles:{claude:'Claude',reserva:'Enok Max'}}),
   (error:unknown)=>error instanceof ComboAccountRefusal&&error.code==='COMBO_ACCOUNT_ROLE_UNMAPPED'&&error.account==='@codex');
  await assert.rejects(applyPersonalCombo(f.db,f.principal,f.project,'equilibrado',f.dir,{accountRoles:{...roles,codex:'outra'}}),
   (error:unknown)=>error instanceof ComboAccountRefusal&&error.code==='COMBO_ACCOUNT_UNAVAILABLE'&&error.detail==='missing');
  await assert.rejects(applyPersonalCombo(f.db,f.principal,f.project,'equilibrado',f.dir,{accountRoles:{...roles,codex:'Claude'}}),
   (error:unknown)=>error instanceof ComboAccountRefusal&&error.detail==='provider');
  await assert.rejects(applyPersonalCombo(f.db,f.principal,f.project,'equilibrado',f.dir,{accountRoles:roles,accountCaps:{'@claude':{models:['claude-sonnet-5-5'],maxEffort:'medium'}}}),
   refused('COMBO_ACCOUNT_CAP_EXCEEDED'));
  assert.equal((await f.db.pool.query('SELECT count(*)::int n FROM ac_policy_revisions')).rows[0].n,0);
  const caps={'@claude':{models:['claude-sonnet-5-5'],maxEffort:'high' as const},'@codex':{models:['gpt-6.2-sol'],maxEffort:'medium' as const},'Enok Max':{models:['claude-opus-5-5','claude-sonnet-5-5'],maxEffort:'medium' as const}};
  const applied=await applyPersonalCombo(f.db,f.principal,f.project,'equilibrado',f.dir,{accountRoles:roles,accountCaps:caps});
  const where=async(id:string)=>{const row=(await f.db.pool.query('SELECT account_id,model,effort FROM ac_profiles WHERE id=$1',[id])).rows[0];return `${row.account_id===ajust?'Claude':row.account_id===max?'Max':row.account_id===codex?'Codex':'?'} ${row.model} ${row.effort}`;};
  const all=async(ids:string[])=>Promise.all(ids.map(where));
  const snapshot=CapacityPolicy.parse((await f.db.pool.query('SELECT snapshot FROM ac_policy_revisions WHERE project_id=$1 AND revision=$2',[f.project,applied.revision])).rows[0].snapshot);
  assert.equal(snapshot.combo,'equilibrado');
  assert.deepEqual(await all(snapshot.roles.manager!.regular),['Max claude-opus-5-5 medium']);
  assert.deepEqual(snapshot.roles.manager!.emergency,[]);
  assert.deepEqual(await all(snapshot.roles.reviewer!.regular),['Max claude-opus-5-5 medium']);
  assert.deepEqual(await all(snapshot.roles.reviewer!.emergency),['Claude claude-sonnet-5-5 high','Codex gpt-6.2-sol medium']);
  assert.deepEqual(await all(snapshot.programmerTiers!.standard),['Claude claude-sonnet-5-5 high','Codex gpt-6.2-sol medium','Max claude-sonnet-5-5 medium']);
  // Every programmer reserve is already a titular of the standard tier, which the chain walks first.
  assert.equal(snapshot.programmerTiers!.standardReserve,undefined);
  assert.deepEqual(await all(snapshot.programmerTiers!.delicate!),['Max claude-opus-5-5 medium']);
  assert.deepEqual(await all(snapshot.roles.qa!.regular),['Claude claude-sonnet-5-5 high']);
  assert.deepEqual(await all(snapshot.roles.qa!.emergency),['Max claude-sonnet-5-5 medium']);
  assert.equal(snapshot.maxProgrammersPerContext,4);
  // The built-in exam team (src/exam-team.ts) gets its specialist profiles, one worker per module by default.
  assert.deepEqual((await all([...snapshot.roles.specialist!.regular,...snapshot.roles.specialist!.emergency])).sort(),[
   'Claude claude-sonnet-5-5 medium','Codex gpt-6.2-sol medium','Max claude-opus-5-5 medium','Max claude-sonnet-5-5 medium']);
  assert.equal(snapshot.maxEvaluatorsPerContext,1);
  // They are team-only: a generic specialist request never gets one, the team's request by profile id does.
  assert.equal(snapshot.teamOnlyProfiles?.length,4);
  assert.equal((await f.db.pool.query("SELECT count(*)::int n FROM ac_model_catalog WHERE provider='gemini'")).rows[0].n,0);
  assert.deepEqual(applied.skippedSlots,[{role:'programmer',provider:'gemini',account:'@gemini',reason:'unmapped'}]);
  assert.deepEqual(applied.skippedReserves.map(item=>item.role).sort(),['programmer','qa','reviewer']);
  assert.ok(applied.skippedReserves.every(item=>item.provider==='gemini'&&item.account==='@gemini'));
  const text=describeAppliedCombo(applied);
  assert.match(text,/Combo equilibrado em uso\./);
  assert.match(text,/Revisor: .*conta @reserva \(Enok Max\); reservas: .*conta @claude \(Claude\) → codex · gpt-6\.2-sol · medium · conta @codex \(codex-titular\) → gemini/);
  assert.match(text,/Reserva do revisor \(Gemini, @gemini\) sem conta mapeada, pulada\./);
  assert.match(text,/Vaga opcional de programador \(Gemini, @gemini\) sem conta mapeada, pulada\./);
  // A front-end task reserves the delicate tier: Opus on the Max account.
  const context=await f.db.createContext(f.principal,f.project,randomUUID());
  await f.capacity.assignPolicy(f.principal,context,applied.revision);
  const authority=await f.db.acquire(f.principal,context,randomUUID(),'balanced',60);
  const command:Command={schemaVersion:1,intentId:randomUUID(),deliveryAttemptId:randomUUID(),contextId:context,policyRevision:applied.revision,action:'plan.start',payload:{workflow:'baseline-synthetic-v1',messageRef:'encrypted:balanced'}};
  const intent=(await f.db.accept(f.principal,command,authority,'api')).id;
  const grant=await f.capacity.reserve(f.principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'programmer',taskLevel:'delicate'},authority);
  assert.equal(await where(grant.profile_id),'Max claude-opus-5-5 medium');
  const ordinary=await f.capacity.reserve(f.principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'programmer'},authority);
  assert.equal(await where(ordinary.profile_id),'Claude claude-sonnet-5-5 high');
  await assert.rejects(f.capacity.reserve(f.principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'specialist'},authority));
  const team=await f.capacity.reserve(f.principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'specialist',requiredProfileId:snapshot.teamOnlyProfiles![0]!},authority);
  assert.equal(team.profile_id,snapshot.teamOnlyProfiles![0]);
  // A disabled account named by a reserve is skipped and reported; a disabled titular account refuses.
  const revision=Number((await f.db.pool.query('SELECT revision FROM ac_accounts WHERE id=$1',[codex])).rows[0].revision);
  await f.capacity.setEnabled(f.principal,f.project,'account',{id:codex,enabled:false,expectedRevision:revision});
  await assert.rejects(applyPersonalCombo(f.db,f.principal,f.project,'equilibrado',f.dir,{accountRoles:roles}),(error:unknown)=>error instanceof ComboAccountRefusal&&error.account==='@codex'&&error.detail==='disabled');
  await writeOwnerCombo(f.dir,{name:'reserva-codex',roles:{manager:{provider:'claude',model:'claude-opus-5-5',effort:'medium',account:'@reserva',reserves:[{provider:'codex',model:'gpt-6.2-sol',effort:'medium',account:'codex-titular'}]},
   reviewer:{provider:'claude',model:'claude-opus-5-5',effort:'medium'},programmer:{standard:[{provider:'claude',model:'claude-sonnet-5-5',effort:'medium',account:'Claude'}]}}});
  const partial=await applyPersonalCombo(f.db,f.principal,f.project,'reserva-codex',f.dir,{accountRoles:roles});
  assert.deepEqual(partial.skippedReserves,[{role:'manager',provider:'codex',account:'codex-titular',reason:'disabled'}]);
  assert.match(describeAppliedCombo(partial),/Reserva do gerente \(Codex, codex-titular\) conta desativada, pulada\./);
 }finally{await f.close();}
});

test('the capacity chain walks every reserve in order as accounts run out, and a busy titular waits instead of spilling',{skip},async()=>{
 const f=await fixture('chain');
 try{
  const a=await f.add('claude','A',1),b=await f.add('claude','B'),c=await f.add('claude','C'),d=await f.add('claude','D');
  const sonnet=(account:string)=>({provider:'claude',model:'claude-sonnet-5-5',effort:'medium',account});
  await writeOwnerCombo(f.dir,{name:'cadeia',roles:{
   manager:{...sonnet('A'),reserves:[sonnet('B'),sonnet('C'),sonnet('D')]},
   reviewer:{provider:'claude',model:'claude-opus-5-5',effort:'medium',account:'A',reserves:[{provider:'claude',model:'claude-opus-5-5',effort:'medium',account:'B'}]},
   programmer:{standard:[sonnet('B')]},
  }});
  const applied=await applyPersonalCombo(f.db,f.principal,f.project,'cadeia',f.dir);
  const context=await f.db.createContext(f.principal,f.project,randomUUID());
  await f.capacity.assignPolicy(f.principal,context,applied.revision);
  const authority=await f.db.acquire(f.principal,context,randomUUID(),'chain',60);
  const command:Command={schemaVersion:1,intentId:randomUUID(),deliveryAttemptId:randomUUID(),contextId:context,policyRevision:applied.revision,action:'plan.start',payload:{workflow:'baseline-synthetic-v1',messageRef:'encrypted:chain'}};
  const intent=(await f.db.accept(f.principal,command,authority,'api')).id;
  const reserve=(role:'manager'|'reviewer')=>f.capacity.reserve(f.principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role},authority);
  const release=(id:string)=>f.capacity.transition(f.principal,id,authority,'released',{processId:'synthetic-chain',state:'not_started'});
  const seen:string[]=[];
  for(const exhausted of [null,a,b,c]){
   if(exhausted)await f.capacity.observeQuota(f.principal,exhausted,{status:'exhausted',source:'synthetic://chain',ttlSeconds:3600});
   const grant=await reserve('manager');
   seen.push(`${grant.account_id===a?'A':grant.account_id===b?'B':grant.account_id===c?'C':grant.account_id===d?'D':'?'}${grant.emergency?'*':''}`);
   await release(grant.id);
  }
  assert.deepEqual(seen,['A','B*','C*','D*']);
  // Account A comes back and holds its single seat with the manager: the reviewer titular on A waits, it does not take B.
  for(const id of [a,b,c])await f.capacity.observeQuota(f.principal,id,{status:'available',source:'synthetic://chain',ttlSeconds:3600});
  const manager=await reserve('manager');
  assert.equal(manager.account_id,a);
  await assert.rejects(reserve('reviewer'),refused('CAPACITY_BUSY'));
 }finally{await f.close();}
});

test('a new project is born on equilibrado with accountRoles and on intermediário without',{skip},async()=>{
 const f=await fixture('first');
 try{
  await f.add('claude','Claude');await f.add('claude','Enok Max');await f.add('codex','codex-titular');
  const comboOf=async(project:string)=>(await f.db.pool.query('SELECT snapshot->>\'combo\' combo FROM ac_policy_revisions WHERE project_id=$1 ORDER BY revision DESC LIMIT 1',[project])).rows[0]?.combo;
  await publishFirstPersonalPolicies(f.db,f.principal,f.project,f.project,undefined,f.dir,{accountRoles:roles});
  assert.equal(await comboOf(f.project),'equilibrado');
  const other=randomUUID();
  await f.db.pool.query('INSERT INTO ac_projects VALUES($1,$2)',[other,'Other']);
  await f.db.pool.query("INSERT INTO ac_memberships VALUES($1,$2,'owner')",[other,f.principal]);
  for(const row of (await f.db.pool.query('SELECT id FROM ac_accounts')).rows)await f.capacity.shareAccount(f.principal,String(row.id),other);
  await publishFirstPersonalPolicies(f.db,f.principal,other,f.project,undefined,f.dir);
  assert.equal(await comboOf(other),'intermediário');
  // An installation that maps an account it does not have leaves the revision unpublished, as a missing account does.
  const third=randomUUID();
  await f.db.pool.query('INSERT INTO ac_projects VALUES($1,$2)',[third,'Third']);
  await f.db.pool.query("INSERT INTO ac_memberships VALUES($1,$2,'owner')",[third,f.principal]);
  await publishFirstPersonalPolicies(f.db,f.principal,third,f.project,undefined,f.dir,{accountRoles:roles});
  assert.equal(await comboOf(third),undefined);
 }finally{await f.close();}
});

test('the panel never receives a Gemini titular it cannot parse and cannot overwrite a combo dropping its accounts',async()=>{
 const base={provider:'claude' as const,model:'claude-sonnet-5-5',effort:'medium' as const};
 const geminiManager=PersonalCombo.parse({name:'g',roles:{manager:{provider:'gemini',model:GEMINI_MODEL,effort:'high'},reviewer:base,programmer:{standard:[base]}}});
 assert.equal(panelComboView(geminiManager),null);
 const onlyGemini=PersonalCombo.parse({name:'g2',roles:{manager:base,reviewer:base,programmer:{standard:[{provider:'gemini',model:GEMINI_MODEL,effort:'high'}]}}});
 assert.equal(panelComboView(onlyGemini),null);
 const dir=await mkdtemp(join(tmpdir(),'ac-panel-combo-'));
 try{
  // equilibrado as the Equipe editor would save it: no account, no chain, no delicate tier.
  const stripped=PersonalCombo.parse({name:'equilibrado',roles:{manager:base,reviewer:base,programmer:{standard:[base]}}});
  await assert.rejects(assertPanelComboSave(dir,stripped),refused('COMBO_PANEL_EDIT_UNSUPPORTED'));
  assert.match(personalComboRefusal('COMBO_PANEL_EDIT_UNSUPPORTED'),/combos\.json/);
  await assertPanelComboSave(dir,PersonalCombo.parse({...stripped,name:'novo'}));
  // The built-ins now carry the delicate tier, so a stripped save over them is refused too.
  await assert.rejects(assertPanelComboSave(dir,PersonalCombo.parse({...stripped,name:'intermediário'})),refused('COMBO_PANEL_EDIT_UNSUPPORTED'));
  await assertPanelComboSave(dir,builtinCombos.find(item=>item.name==='equilibrado')!);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('front-end is found by file, case-insensitive directory and project roots; broad paths are caught after the work',()=>{
 for(const path of ['src/a.styl','pages/x.astro','site/a.mdx','v/a.hbs','v/a.ejs','v/a.pug','v/a.erb','t/a.jinja','t/a.j2','resources/views/a.blade.php','assets/logo.svg','Web/app.ts','src/Templates/a.txt'])
  assert.equal(frontEndPath(path),true,path);
 for(const path of ['src/a.php','src','app','tests/fixtures/page.html','test/logo.svg','src/__tests__/a.tsx','fixtures/web/a.ts','docs/guia.mdx'])assert.equal(frontEndPath(path),false,path);
 // A broad backend root turns the rule off inside it; a declared front-end root wins over tests/docs.
 assert.equal(frontEndPath('src/tela.tsx',{backendRoots:['src']}),false);
 assert.equal(frontEndPath('docs/site/a.html',{frontEndRoots:['docs/site']}),true);
 const go={backendRoots:['internal/web','mail/templates']};
 assert.equal(frontEndPath('internal/web/handler.go',go),false);
 assert.equal(frontEndPath('mail/templates/welcome.txt',go),false);
 assert.equal(frontEndPath('web/app.ts',go),false);
 assert.equal(frontEndPath('ui/app.tsx',go),true);
 const declared={frontEndRoots:['client']};
 assert.equal(frontEndPath('client/state.ts',declared),true);
 assert.equal(frontEndPath('web/app.ts',declared),false);
 assert.equal(writePathReachesFrontEnd('client',declared),true);
 // A prefix that contains a declared front-end root reaches it.
 assert.equal(writePathReachesFrontEnd('apps',{frontEndRoots:['apps/site']}),true);
 // `src` passes the plan, and the changed files decide after the work.
 compileManagerPlan(plan(['src']),policies);
 assert.equal(frontEndChangeRefusal(['src/a.ts','src/tela.tsx'],undefined),'FRONTEND_CHANGE_REQUIRES_DELICATE');
 assert.equal(frontEndChangeRefusal(['src/a.ts','src/tela.tsx'],'basic'),'FRONTEND_CHANGE_REQUIRES_DELICATE');
 assert.equal(frontEndChangeRefusal(['src/tela.tsx'],'delicate'),null);
 assert.equal(frontEndChangeRefusal(['internal/web/a.go'],undefined,go),null);
 assert.match(personalFailureText('FRONTEND_CHANGE_REQUIRES_DELICATE')!,/replanejar/);
 // A combo without the delicate tier refuses the front-end plan with a message that names the fix.
 const parsed=parseManagerPlan(plan(['web/x.ts'],'delicate'));
 const standard=randomUUID();
 assert.equal(frontEndPlanRefusal(parsed,()=>({}),{programmerTiers:{}}),'PLAN_DELICATE_TIER_REQUIRED');
 assert.equal(frontEndPlanRefusal(parsed,()=>({}),{programmerTiers:{delicate:[standard]}}),null);
 assert.equal(frontEndPlanRefusal(parsed,()=>({}),null),null);
 assert.equal(frontEndPlanRefusal(parseManagerPlan(plan(['web/x.ts'])),()=>({}),null),'PLAN_FRONTEND_REQUIRES_DELICATE');
 assert.match(personalFailureText('PLAN_DELICATE_TIER_REQUIRED')!,/use o combo equilibrado/);
 assert.deepEqual(frontEndPlanNotes(parsed),['Tarefa tela no nível delicado por tocar front-end.']);
});

test('combo programmers alternate between the own accounts and reach the big account only when those have no seat',{skip},async()=>{
 const f=await fixture('spread');
 try{
  const ajust=await f.add('claude','Claude',1),max=await f.add('claude','Enok Max'),codex=await f.add('codex','codex-titular',1);
  const applied=await applyPersonalCombo(f.db,f.principal,f.project,'equilibrado',f.dir,{accountRoles:roles});
  const context=await f.db.createContext(f.principal,f.project,randomUUID());
  await f.capacity.assignPolicy(f.principal,context,applied.revision);
  const authority=await f.db.acquire(f.principal,context,randomUUID(),'spread',60);
  const command:Command={schemaVersion:1,intentId:randomUUID(),deliveryAttemptId:randomUUID(),contextId:context,policyRevision:applied.revision,action:'plan.start',payload:{workflow:'baseline-synthetic-v1',messageRef:'encrypted:spread'}};
  const intent=(await f.db.accept(f.principal,command,authority,'api')).id;
  const name=(id:string)=>id===ajust?'Claude':id===max?'Max':id===codex?'Codex':'?';
  const reserve=()=>f.capacity.reserve(f.principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'programmer'},authority);
  const release=(id:string)=>f.capacity.transition(f.principal,id,authority,'released',{processId:'synthetic-spread',state:'not_started'});
  const snapshot=CapacityPolicy.parse((await f.db.pool.query('SELECT snapshot FROM ac_policy_revisions WHERE project_id=$1 AND revision=$2',[f.project,applied.revision])).rows[0].snapshot);
  // The Max titulars (standard Sonnet medium and the delicate Opus) are the last resort of their tier.
  assert.equal(snapshot.programmerTiers!.lastResort!.length,2);
  // Serial tasks alternate between the own accounts and never reach Max (Gemini has no account).
  const serial:string[]=[];
  for(let index=0;index<6;index++){const grant=await reserve();serial.push(name(grant.account_id));await release(grant.id);}
  assert.deepEqual(serial,['Claude','Codex','Claude','Codex','Claude','Codex']);
  // With both own accounts at their seat limit, the next task goes to Max instead of waiting.
  const held:Awaited<ReturnType<typeof reserve>>[]=[];
  for(let index=0;index<3;index++)held.push(await reserve());
  assert.deepEqual(held.map(grant=>name(grant.account_id)).sort(),['Claude','Codex','Max']);
  assert.equal(name(held[2]!.account_id),'Max');
  for(const grant of held)await release(grant.id);
 }finally{await f.close();}
});

test('accountCaps: an unbound titular takes an account whose cap allows it, a reserve over the cap is skipped, a shared label names the enabled account',{skip},async()=>{
 const f=await fixture('caps');
 try{
  const ajust=await f.add('claude','Claude'),max=await f.add('claude','Enok Max');await f.add('codex','codex-titular');
  const caps=AccountCaps.parse({'@claude':{models:['claude-sonnet-5-5'],maxEffort:'high'},'@codex':{models:['gpt-6.2-sol'],maxEffort:'medium'}});
  const applied=await applyPersonalCombo(f.db,f.principal,f.project,'intermediário',f.dir,{accountRoles:roles,accountCaps:caps});
  const accountOf=async(id:string)=>String((await f.db.pool.query('SELECT account_id FROM ac_profiles WHERE id=$1',[id])).rows[0].account_id);
  // The Opus high reviewer never lands on the capped Claude account.
  assert.deepEqual(await Promise.all(applied.reviewer.map(accountOf)),[max]);
  assert.deepEqual(applied.skippedReserves.filter(item=>item.provider==='codex'),[{role:'reviewer',provider:'codex',reason:'cap'}]);
  assert.match(describeAppliedCombo(applied),/Reserva do revisor \(Codex\) acima do teto da conta, pulada\./);
  // The built-in delicate tier (Opus medium, unbound) lands on the Claude account whose cap allows Opus.
  assert.deepEqual(await Promise.all((applied.programmerDelicate??[]).map(accountOf)),[max]);
  // A titular bound over its cap still refuses, with the account named.
  await writeOwnerCombo(f.dir,{name:'acima',roles:{manager:{provider:'claude',model:'claude-opus-5-5',effort:'high',account:'@claude'},
   reviewer:{provider:'claude',model:'claude-opus-5-5',effort:'medium'},programmer:{standard:[{provider:'claude',model:'claude-sonnet-5-5',effort:'medium'}]}}});
  await assert.rejects(applyPersonalCombo(f.db,f.principal,f.project,'acima',f.dir,{accountRoles:roles,accountCaps:caps}),
   (error:unknown)=>error instanceof ComboAccountRefusal&&error.code==='COMBO_ACCOUNT_CAP_EXCEEDED'&&error.account==='Claude'&&error.detail==='claude-opus-5-5 high');
  // A disabled account with the same label does not make the label ambiguous.
  const old=await f.add('claude','Claude');
  const revision=Number((await f.db.pool.query('SELECT revision FROM ac_accounts WHERE id=$1',[old])).rows[0].revision);
  await f.capacity.setEnabled(f.principal,f.project,'account',{id:old,enabled:false,expectedRevision:revision});
  await writeOwnerCombo(f.dir,{name:'rotulo',roles:{manager:{provider:'claude',model:'claude-sonnet-5-5',effort:'medium',account:'Claude'},
   reviewer:{provider:'claude',model:'claude-opus-5-5',effort:'medium',account:'Enok Max'},programmer:{standard:[{provider:'claude',model:'claude-sonnet-5-5',effort:'medium',account:'Claude'}]}}});
  const labelled=await applyPersonalCombo(f.db,f.principal,f.project,'rotulo',f.dir,{accountRoles:roles});
  assert.deepEqual(await Promise.all(labelled.manager.map(accountOf)),[ajust]);
 }finally{await f.close();}
});

test('a project falls back to intermediário, and says so, when an account equilibrado needs is not usable',{skip},async()=>{
 const f=await fixture('fallback');
 try{
  await f.add('claude','Claude');await f.add('claude','Enok Max');
  const errors:string[]=[];const original=console.error;console.error=(line:unknown)=>{errors.push(String(line));};
  let result;
  try{result=await publishFirstPersonalPolicies(f.db,f.principal,f.project,f.project,undefined,f.dir,{accountRoles:roles});}
  finally{console.error=original;}
  assert.equal(result.combo,'intermediário');
  assert.deepEqual(result.fallback,{from:'equilibrado',to:'intermediário',code:'COMBO_ACCOUNT_UNAVAILABLE',account:'@codex'});
  assert.ok(errors.some(line=>line.startsWith('PERSONAL_FIRST_COMBO_FALLBACK ')&&line.includes('@codex')));
  assert.equal((await f.db.pool.query("SELECT snapshot->>'combo' combo FROM ac_policy_revisions WHERE project_id=$1",[f.project])).rows[0].combo,'intermediário');
 }finally{await f.close();}
});

test('the Docker backstop reads the commit in the job clone and fails closed when the commit is not there',async()=>{
 const base=await mkdtemp(join(tmpdir(),'ac-frontend-clone-'));
 try{
  const git=(cwd:string,...args:string[])=>execFileAsync('/usr/bin/git',['-c','user.name=t','-c','user.email=t@localhost','-C',cwd,...args]).then(out=>out.stdout.trim());
  const project=join(base,'project'),work=join(base,'work');
  await execFileAsync('/usr/bin/git',['init','-q',project]);
  await writeFile(join(project,'a.ts'),'x\n');await git(project,'add','.');await git(project,'commit','-qm','base');
  const start=await git(project,'rev-parse','HEAD');
  await execFileAsync('/usr/bin/git',['clone','-q','--no-local',project,work]);
  await writeFile(join(work,'tela.tsx'),'x\n');await git(work,'add','.');await git(work,'commit','-qm','tela');
  const commit=await git(work,'rev-parse','HEAD');
  assert.equal(await frontEndChangeInRepository(work,{base:start,commit},undefined,{}),'FRONTEND_CHANGE_REQUIRES_DELICATE');
  assert.equal(await frontEndChangeInRepository(work,{base:start,commit},'delicate',{}),null);
  // The project checkout does not hold the commit yet: a terminal code, not a throw that would keep the grant.
  assert.equal(await frontEndChangeInRepository(project,{base:start,commit},undefined,{}),'FRONTEND_CHECK_FAILED');
 }finally{await rm(base,{recursive:true,force:true});}
});

test('a proposal the product refused to start is closed and not retried',{skip},async()=>{
 const f=await fixture('refused');
 try{
  const context=await f.db.createContext(f.principal,f.project,randomUUID());
  await f.db.tx(c=>decideProposal(c,{contextId:context,revision:1,digest:'a'.repeat(64),decision:'approved',source:'auto'}));
  assert.deepEqual((await unstartedProposals(f.db.pool,context)).map(item=>item.revision),[1]);
  await f.db.pool.query("INSERT INTO ac_audit(context_id,kind,detail) VALUES($1,'proposal.refused',$2)",[context,{revision:1,code:'PLAN_DELICATE_TIER_REQUIRED'}]);
  assert.deepEqual(await unstartedProposals(f.db.pool,context),[]);
 }finally{await f.close();}
});

test('manager reserve on @claude (Opus 5.5 medium) is published to emergency and takes over when @reserva is exhausted',{skip},async()=>{
 const f=await fixture('mgrreserve');
 try{
  const ajust=await f.add('claude','Claude'),max=await f.add('claude','Enok Max'),codex=await f.add('codex','codex-titular');
  await writeOwnerCombo(f.dir,{name:'equilibrado',roles:{
   manager:{provider:'claude',model:'claude-opus-5-5',effort:'medium',count:1,account:'@reserva',reserves:[{provider:'claude',model:'claude-opus-5-5',effort:'medium',account:'@claude'}]},
   reviewer:{provider:'claude',model:'claude-sonnet-5-5',effort:'medium',count:1,account:'@claude',reserves:[{provider:'codex',model:'gpt-6.2-sol',effort:'medium',account:'@codex'}]},
   programmer:{standard:[{provider:'claude',model:'claude-sonnet-5-5',effort:'medium',count:1,account:'@claude'}]},
  }});
  const caps={'@claude':{models:['claude-sonnet-5-5','claude-opus-5-5'],maxEffort:'high' as const},'@codex':{models:['gpt-6.2-sol'],maxEffort:'medium' as const},'@reserva':{models:['claude-opus-5-5'],maxEffort:'medium' as const}};
  const applied=await applyPersonalCombo(f.db,f.principal,f.project,'equilibrado',f.dir,{accountRoles:roles,accountCaps:caps});
  const where=async(id:string)=>{const row=(await f.db.pool.query('SELECT account_id,model,effort FROM ac_profiles WHERE id=$1',[id])).rows[0];return `${row.account_id===ajust?'Claude':row.account_id===max?'Max':row.account_id===codex?'Codex':'?'} ${row.model} ${row.effort}`;};
  const snapshot=CapacityPolicy.parse((await f.db.pool.query('SELECT snapshot FROM ac_policy_revisions WHERE project_id=$1 AND revision=$2',[f.project,applied.revision])).rows[0].snapshot);
  assert.deepEqual(await Promise.all(snapshot.roles.manager!.regular.map(where)),['Max claude-opus-5-5 medium']);
  assert.deepEqual(await Promise.all(snapshot.roles.manager!.emergency.map(where)),['Claude claude-opus-5-5 medium']);
  const context=await f.db.createContext(f.principal,f.project,randomUUID());
  await f.capacity.assignPolicy(f.principal,context,applied.revision);
  const authority=await f.db.acquire(f.principal,context,randomUUID(),'mgr-reserve',60);
  const command:Command={schemaVersion:1,intentId:randomUUID(),deliveryAttemptId:randomUUID(),contextId:context,policyRevision:applied.revision,action:'plan.start',payload:{workflow:'baseline-synthetic-v1',messageRef:'encrypted:mgr-reserve'}};
  const intent=(await f.db.accept(f.principal,command,authority,'api')).id;
  const first=await f.capacity.reserve(f.principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'manager'},authority);
  assert.equal(await where(first.profile_id),'Max claude-opus-5-5 medium');
  assert.equal(first.emergency,false);
  await f.capacity.transition(f.principal,first.id,authority,'released',{processId:'m1',state:'not_started'});
  await f.capacity.observeQuota(f.principal,max,{status:'exhausted',source:'synthetic://mgr',ttlSeconds:3600});
  const fallback=await f.capacity.reserve(f.principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'manager'},authority);
  assert.equal(await where(fallback.profile_id),'Claude claude-opus-5-5 medium');
  assert.equal(fallback.emergency,true);
  await f.capacity.transition(f.principal,fallback.id,authority,'released',{processId:'m2',state:'not_started'});

  // PersonalManagerChat.profiles() orders regular manager profiles ahead of emergency reserves regardless of account UUID order.
  const regularAccountId='ffffffff-ffff-4fff-8fff-ffffffffffff';
  const reserveAccountId='00000000-0000-4000-8000-000000000001';
  await f.capacity.addAccount(f.principal,f.project,{id:regularAccountId,provider:'claude',label:'Max Chat',resourceIdentity:'claude:max-chat',mode:'subscription_cli',eligibility:'documented_supported',eligibilitySource:'synthetic://chat',maxConcurrent:2});
  await f.capacity.addAccount(f.principal,f.project,{id:reserveAccountId,provider:'claude',label:'Ajust Chat',resourceIdentity:'claude:ajust-chat',mode:'subscription_cli',eligibility:'documented_supported',eligibilitySource:'synthetic://chat',maxConcurrent:2});
  await f.capacity.observeQuota(f.principal,regularAccountId,{status:'available',source:'synthetic://chat',ttlSeconds:3600});
  await f.capacity.observeQuota(f.principal,reserveAccountId,{status:'available',source:'synthetic://chat',ttlSeconds:3600});
  const chatApplied=await applyPersonalCombo(f.db,f.principal,f.project,'equilibrado',f.dir,{
   accountRoles:{claude:'Ajust Chat',reserva:'Max Chat',codex:'codex-titular'},accountCaps:caps,
  });
  assert.ok(chatApplied.revision>applied.revision);
  const chat=new PersonalManagerChat(f.db,{imageId:'unused',accountRoot:f.dir});
  const ordered=await (chat as unknown as {profiles:()=>Promise<{accountId:string;model:string}[]>}).profiles();
  assert.deepEqual(ordered.map(p=>p.accountId),[regularAccountId,reserveAccountId],'regular manager must precede emergency reserve even when reserve UUID sorts first');
  await f.db.pool.query("UPDATE ac_accounts SET exhausted_until=clock_timestamp()+interval '1 hour' WHERE id=$1",[regularAccountId]);
  const afterExhaustion=await (chat as unknown as {profiles:()=>Promise<{accountId:string;model:string}[]>}).profiles();
  assert.deepEqual(afterExhaustion.map(p=>p.accountId),[reserveAccountId]);
 }finally{await f.close();}
});

test('risk-based reviewer routing picks cross-family non-Opus on common risk, keeps Opus on high risk, avoids sticky leaks and false reserve notices',{skip},async()=>{
 const f=await fixture('reviewrisk');
 try{
  const ajust=await f.add('claude','Claude'),max=await f.add('claude','Enok Max'),codex=await f.add('codex','codex-titular');
  const applied=await applyPersonalCombo(f.db,f.principal,f.project,'equilibrado',f.dir,{accountRoles:roles});
  const where=async(id:string)=>{const row=(await f.db.pool.query('SELECT account_id,model,effort FROM ac_profiles WHERE id=$1',[id])).rows[0];return `${row.account_id===ajust?'Claude':row.account_id===max?'Max':row.account_id===codex?'Codex':'?'} ${row.model} ${row.effort}`;};
  const context=await f.db.createContext(f.principal,f.project,randomUUID());
  await f.capacity.assignPolicy(f.principal,context,applied.revision);
  const authority=await f.db.acquire(f.principal,context,randomUUID(),'review-risk',60);
  const command:Command={schemaVersion:1,intentId:randomUUID(),deliveryAttemptId:randomUUID(),contextId:context,policyRevision:applied.revision,action:'plan.start',payload:{workflow:'baseline-synthetic-v1',messageRef:'encrypted:review-risk'}};
  const intent=(await f.db.accept(f.principal,command,authority,'api')).id;
  const release=(grantId:string)=>f.capacity.transition(f.principal,grantId,authority,'released',{processId:'p',state:'not_started'});

  // Non-reviewer role with reviewRisk or avoidAuthorProvider is rejected.
  await assert.rejects(()=>f.capacity.reserve(f.principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'programmer',reviewRisk:'common'},authority));
  await assert.rejects(()=>f.capacity.reserve(f.principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'qa',avoidAuthorProvider:'claude'},authority));

  // Common risk + Claude author -> Codex (cross-family non-Opus), no skippedCandidates, no false reserve notice, valid projection, no sticky write.
  const commonFromClaude=await f.capacity.reserve(f.principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'reviewer',reviewRisk:'common',avoidAuthorProvider:'claude'},authority);
  assert.equal(await where(commonFromClaude.profile_id),'Codex gpt-6.2-sol medium');
  const grantRow=(await f.db.pool.query('SELECT selection,resource_kind,account_id,profile_id,policy_revision,config_revision,emergency FROM ac_capacity_grants WHERE id=$1',[commonFromClaude.id])).rows[0];
  assert.equal(grantRow.selection.reviewRisk,'common');
  assert.equal(grantRow.selection.authorProvider,'claude');
  assert.equal(grantRow.selection.skippedCandidates,undefined);
  assert.ok(projectCapacitySelection(grantRow));
  assert.deepEqual(await reserveAssumptionNotices(f.db.pool,context),[]);
  assert.equal((await f.db.pool.query("SELECT 1 FROM ac_regular_selections WHERE context_id=$1 AND role='reviewer'",[context])).rowCount,0);
  await release(commonFromClaude.id);

  // Common risk + Codex author -> Sonnet @claude (cross-family non-Opus).
  const commonFromCodex=await f.capacity.reserve(f.principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'reviewer',reviewRisk:'common',avoidAuthorProvider:'codex'},authority);
  assert.equal(await where(commonFromCodex.profile_id),'Claude claude-sonnet-5-5 high');
  await release(commonFromCodex.id);

  // Common risk + Claude author when Codex is exhausted -> Sonnet @claude (still avoids Opus).
  await f.capacity.observeQuota(f.principal,codex,{status:'exhausted',source:'synthetic://test',ttlSeconds:3600});
  const commonNoCodex=await f.capacity.reserve(f.principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'reviewer',reviewRisk:'common',avoidAuthorProvider:'claude'},authority);
  assert.equal(await where(commonNoCodex.profile_id),'Claude claude-sonnet-5-5 high');
  await release(commonNoCodex.id);

  // Common risk + Claude author when BOTH Codex and Sonnet are exhausted -> graceful fallback to Opus.
  await f.capacity.observeQuota(f.principal,ajust,{status:'exhausted',source:'synthetic://test',ttlSeconds:3600});
  const commonFallbackOpus=await f.capacity.reserve(f.principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'reviewer',reviewRisk:'common',avoidAuthorProvider:'claude'},authority);
  assert.equal(await where(commonFallbackOpus.profile_id),'Max claude-opus-5-5 medium');
  await release(commonFallbackOpus.id);

  // Restore all quotas.
  await f.capacity.observeQuota(f.principal,codex,{status:'available',source:'synthetic://test',ttlSeconds:3600});
  await f.capacity.observeQuota(f.principal,ajust,{status:'available',source:'synthetic://test',ttlSeconds:3600});

  // High risk + Claude author -> Opus stays primary (never downgraded on high risk).
  const highFromClaude=await f.capacity.reserve(f.principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'reviewer',reviewRisk:'high',avoidAuthorProvider:'claude'},authority);
  assert.equal(await where(highFromClaude.profile_id),'Max claude-opus-5-5 medium');
  assert.equal((await f.db.pool.query("SELECT 1 FROM ac_regular_selections WHERE context_id=$1 AND role='reviewer'",[context])).rowCount,0);
  await release(highFromClaude.id);

  // High risk + Claude author when Opus (@reserva) is exhausted -> cross-family fallback to Codex ahead of Sonnet.
  await f.capacity.observeQuota(f.principal,max,{status:'exhausted',source:'synthetic://test',ttlSeconds:3600});
  const highNoOpus=await f.capacity.reserve(f.principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'reviewer',reviewRisk:'high',avoidAuthorProvider:'claude'},authority);
  assert.equal(await where(highNoOpus.profile_id),'Codex gpt-6.2-sol medium');
  await release(highNoOpus.id);

  // With Gemini mapped and available: on common risk with Claude author and Codex exhausted, Sonnet (@claude) wins ahead of Gemini;
  // Gemini is used only when both Codex and Sonnet are exhausted, and Opus only when Gemini is also exhausted.
  const gem=await f.add('gemini','Gemini');
  await f.capacity.observeQuota(f.principal,max,{status:'available',source:'synthetic://test',ttlSeconds:3600});
  const appliedWithGem=await applyPersonalCombo(f.db,f.principal,f.project,'equilibrado',f.dir,{accountRoles:{...roles,gemini:'Gemini'}});
  await f.capacity.assignPolicy(f.principal,context,appliedWithGem.revision);
  const whereGem=async(id:string)=>{const row=(await f.db.pool.query('SELECT account_id,model,effort FROM ac_profiles WHERE id=$1',[id])).rows[0];return `${row.account_id===ajust?'Claude':row.account_id===max?'Max':row.account_id===codex?'Codex':row.account_id===gem?'Gemini':'?'} ${row.model} ${row.effort}`;};
  await f.capacity.observeQuota(f.principal,codex,{status:'exhausted',source:'synthetic://test',ttlSeconds:3600});
  const commonPreferSonnetOverGemini=await f.capacity.reserve(f.principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'reviewer',reviewRisk:'common',avoidAuthorProvider:'claude'},authority);
  assert.equal(await whereGem(commonPreferSonnetOverGemini.profile_id),'Claude claude-sonnet-5-5 high');
  await release(commonPreferSonnetOverGemini.id);
  await f.capacity.observeQuota(f.principal,ajust,{status:'exhausted',source:'synthetic://test',ttlSeconds:3600});
  const commonFallbackGemini=await f.capacity.reserve(f.principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'reviewer',reviewRisk:'common',avoidAuthorProvider:'claude'},authority);
  assert.equal(await whereGem(commonFallbackGemini.profile_id),`Gemini ${GEMINI_MODEL} high`);
  await release(commonFallbackGemini.id);
  await f.capacity.observeQuota(f.principal,gem,{status:'exhausted',source:'synthetic://test',ttlSeconds:3600});
  const commonFallbackOpusAfterGemini=await f.capacity.reserve(f.principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'reviewer',reviewRisk:'common',avoidAuthorProvider:'claude'},authority);
  assert.equal(await whereGem(commonFallbackOpusAfterGemini.profile_id),'Max claude-opus-5-5 medium');
  await release(commonFallbackOpusAfterGemini.id);

  // Two Gemini accounts + Opus on @claude reserve:
  // 1) When @gemini (Neon) authored and non-Gemini non-Opus are exhausted, reviewer prefers @geminiplus (Hydrogen) over the author's Gemini account.
  // 2) On high risk when @reserva (Max) Opus is exhausted and Opus @claude is in reserves, Opus @claude runs high-risk review ahead of non-Opus.
  const gemPlus=await f.add('gemini','Gemini Plus');
  await f.capacity.observeQuota(f.principal,codex,{status:'available',source:'synthetic://test',ttlSeconds:3600});
  await f.capacity.observeQuota(f.principal,ajust,{status:'available',source:'synthetic://test',ttlSeconds:3600});
  await f.capacity.observeQuota(f.principal,gem,{status:'available',source:'synthetic://test',ttlSeconds:3600});
  await writeOwnerCombo(f.dir,{name:'equilibrado',roles:{
   manager:{provider:'claude',model:'claude-opus-5-5',effort:'medium',count:1,account:'@reserva',reserves:[{provider:'claude',model:'claude-opus-5-5',effort:'medium',account:'@claude'}]},
   reviewer:{provider:'claude',model:'claude-opus-5-5',effort:'medium',count:1,account:'@reserva',reserves:[
    {provider:'claude',model:'claude-opus-5-5',effort:'medium',account:'@claude'},
    {provider:'codex',model:'gpt-6.2-sol',effort:'medium',account:'@codex'},
    {provider:'gemini',model:GEMINI_MODEL,effort:'high',account:'@gemini'},
    {provider:'gemini',model:'gemini-4-hydrogen',effort:'high',account:'@geminiplus'},
   ]},
   programmer:{standard:[{provider:'claude',model:'claude-sonnet-5-5',effort:'medium',count:1,account:'@claude'}]},
  }});
  const caps2={'@claude':{models:['claude-sonnet-5-5','claude-opus-5-5'],maxEffort:'high' as const},'@codex':{models:['gpt-6.2-sol'],maxEffort:'medium' as const},
   '@reserva':{models:['claude-opus-5-5'],maxEffort:'medium' as const},'@gemini':{models:[GEMINI_MODEL],maxEffort:'high' as const},'@geminiplus':{models:['gemini-4-hydrogen'],maxEffort:'high' as const}};
  const applied2=await applyPersonalCombo(f.db,f.principal,f.project,'equilibrado',f.dir,{accountRoles:{...roles,gemini:'Gemini',geminiplus:'Gemini Plus'},accountCaps:caps2});
  await f.capacity.assignPolicy(f.principal,context,applied2.revision);
  const where2=async(id:string)=>{const row=(await f.db.pool.query('SELECT account_id,model,effort FROM ac_profiles WHERE id=$1',[id])).rows[0];return `${row.account_id===ajust?'Claude':row.account_id===max?'Max':row.account_id===codex?'Codex':row.account_id===gem?'Gemini':row.account_id===gemPlus?'GeminiPlus':'?'} ${row.model} ${row.effort}`;};
  await f.capacity.observeQuota(f.principal,max,{status:'exhausted',source:'synthetic://test',ttlSeconds:3600});
  const highOpusFallback=await f.capacity.reserve(f.principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'reviewer',reviewRisk:'high',avoidAuthorProvider:'codex',avoidAuthorAccount:codex},authority);
  assert.equal(await where2(highOpusFallback.profile_id),'Claude claude-opus-5-5 medium');
  await release(highOpusFallback.id);
  await f.capacity.observeQuota(f.principal,ajust,{status:'exhausted',source:'synthetic://test',ttlSeconds:3600});
  await f.capacity.observeQuota(f.principal,codex,{status:'exhausted',source:'synthetic://test',ttlSeconds:3600});
  const commonOtherGem=await f.capacity.reserve(f.principal,{attemptId:randomUUID(),intentId:intent,contextId:context,role:'reviewer',reviewRisk:'common',avoidAuthorProvider:'gemini',avoidAuthorAccount:gem},authority);
  assert.equal(await where2(commonOtherGem.profile_id),'GeminiPlus gemini-4-hydrogen high');
  await release(commonOtherGem.id);
 }finally{await f.close();}
});
