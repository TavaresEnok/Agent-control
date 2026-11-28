import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {announceTeamJobs,dockerLogText,teamMessage,teamMessageId,teamStatus} from '../src/personal-team-feed.ts';
import {Refusal} from '../src/contracts.ts';
import {personalComboRequest,personalControlWord} from '../src/personal-conversation.ts';
import {builtinCombos,describeAppliedCombo} from '../src/personal-combos.ts';

const frame=(text:string)=>{const body=Buffer.from(text);const head=Buffer.alloc(8);head[0]=1;head.writeUInt32BE(body.length,4);return Buffer.concat([head,body]);};

test('docker multiplexed QA logs become plain text',()=>{
 assert.equal(dockerLogText(Buffer.concat([frame('a\n'),frame('b\n')])),'a\nb\n');
 assert.equal(dockerLogText(Buffer.from('plain')),'plain');
});

test('each role reports who ran it and what it produced',async()=>{
 const root=await mkdtemp(join(tmpdir(),'team-')),repo=root;
 const reviewer=randomUUID(),programmer=randomUUID(),qa=randomUUID();
 await mkdir(join(root,reviewer,'output'),{recursive:true});await mkdir(join(root,programmer,'output'),{recursive:true});await mkdir(join(root,qa),{recursive:true});
 await writeFile(join(root,reviewer,'output','execution-result.json'),JSON.stringify({output:JSON.stringify({verdict:'reject',findings:[{severity:'high',summary:'falta teste'}]})}));
 await writeFile(join(root,programmer,'output','execution-result.json'),JSON.stringify({output:'Adicionei a seção.'}));
 await writeFile(join(root,qa,'qa-logs.bin'),frame('QA files checked: 3, failures: 0\n'));
 const base={provider:'claude',model:'claude-sonnet-5-5',effort:'medium',base:null};
 const review=await teamMessage({...base,id:reviewer,kind:'reviewer',state:'completed',receipt:{}},{executionHost:root,repo});
 assert.match(review!.text,/^Revisor \(claude · claude-sonnet-5-5 · medium\) rejeitou:\n• \[high\] falta teste/);
 const prog=await teamMessage({...base,provider:'grok',model:'grok-4.6',id:programmer,kind:'programmer',state:'completed',receipt:{payload:{artifact:null}}},{executionHost:root,repo});
 assert.match(prog!.text,/Programador \(grok · grok-4.6 · medium\) terminou\.\n«Adicionei a seção\.»/);
 const check=await teamMessage({id:qa,kind:'qa',state:'completed',provider:null,model:null,effort:null,base:null,receipt:{status:'passed'}},{executionHost:root,repo});
 assert.equal(check!.text,'QA passou: QA files checked: 3, failures: 0.');
 const running=await teamMessage({...base,id:programmer,kind:'programmer',state:'running',receipt:null},{executionHost:root,repo});
 assert.equal(running!.id,'team-'+programmer+'-running');
 assert.equal(await teamMessage({...base,id:'../x',kind:'reviewer',state:'completed',receipt:{}},{executionHost:root,repo}).then(m=>m!.text),'Revisor (claude · claude-sonnet-5-5 · medium) não concluiu a revisão.');
});

test('the programmer report diffs only the intent repository',async()=>{
 const root=await mkdtemp(join(tmpdir(),'team-repo-')),repoA=join(root,'a'),repoB=join(root,'b');
 const prepare=async(repo:string,file:string)=>{
  await mkdir(repo);
  execFileSync('git',['init','-q','-b','main',repo],{stdio:'ignore'});
  execFileSync('git',['-C',repo,'-c','user.name=Fixture','-c','user.email=fixture@invalid','commit','--allow-empty','-m','base'],{stdio:'ignore'});
  const base=execFileSync('git',['-C',repo,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
  await writeFile(join(repo,file),file+'\n');
  execFileSync('git',['-C',repo,'add',file],{stdio:'ignore'});
  execFileSync('git',['-C',repo,'-c','user.name=Fixture','-c','user.email=fixture@invalid','commit','-m','change'],{stdio:'ignore'});
  return {base,commit:execFileSync('git',['-C',repo,'rev-parse','HEAD'],{encoding:'utf8'}).trim()};
 };
 try{
  const a=await prepare(repoA,'only-a.txt'),b=await prepare(repoB,'only-b.txt'),intent=randomUUID();
  const job={id:randomUUID(),kind:'programmer' as const,state:'completed',provider:'grok',model:'grok-4.6',effort:'medium',base:null,intentId:intent,receipt:{payload:{artifact:{base:b.base,commit:b.commit}}}};
  const pool=(repo?:string)=>({query:async()=>({rows:repo?[{repo}]:[]})}) as never;
  const shown=await teamMessage(job,{executionHost:root,repo:repoA,pool:pool(repoB)});
  assert.match(shown!.text,/only-b\.txt/);
  assert.doesNotMatch(shown!.text,/only-a\.txt/);
  const hidden=await teamMessage({...job,receipt:{payload:{artifact:{base:a.base,commit:a.commit}}}},{executionHost:root,repo:repoA,pool:pool()});
  assert.match(hidden!.text,/Commit /);
  assert.doesNotMatch(hidden!.text,/arquivos/);
  assert.doesNotMatch(hidden!.text,/only-a\.txt/);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('equipe and status ask for the team panel',()=>{
 assert.equal(personalControlWord(' Equipe '),'team');assert.equal(personalControlWord('status'),'team');assert.equal(personalControlWord('aprovar'),'approve');
 assert.equal(personalComboRequest('use o combo padrão'),'padrão');
 assert.equal(personalComboRequest('Use o combo  Megapoderoso'),'Megapoderoso');
 assert.equal(personalComboRequest('equipe'),null);
 const combo=builtinCombos.find(item=>item.name==='complexo')!;
 const text=describeAppliedCombo({name:combo.name,revision:3,maxProgrammersPerContext:4,qaModel:true,manager:[],reviewer:[],programmerStandard:[],programmerBasic:[],qa:[],skippedReserves:[],combo});
 assert.match(text,/Combo complexo em uso/);
 assert.match(text,/Gerente: 1 × claude · claude-opus-5-5 · high; reserva: claude · claude-sonnet-5-5 · high/);
 assert.match(text,/Programadores padrão: 3 × claude · claude-sonnet-5-5 · high; reserva: claude · claude-opus-5-5 · medium/);
 assert.match(text,/Programadores básicos: 1 × claude · claude-sonnet-5-5 · medium/);
 assert.match(text,/Programadores por contexto: 4/);
});

test('equipe names the reserve stored on the project policy',async()=>{
 const manager=randomUUID(),managerReserve=randomUUID(),programmer=randomUUID(),programmerReserve=randomUUID(),reviewer=randomUUID(),reviewerReserve=randomUUID();
 const qa=randomUUID(),qaReserve=randomUUID();
 const known:Record<string,{provider:string;model:string;effort:string}>={
  [manager]:{provider:'claude',model:'claude-sonnet-5-5',effort:'high'},
  [managerReserve]:{provider:'codex',model:'gpt-6.1-sol',effort:'medium'},
  [programmer]:{provider:'grok',model:'grok-4.6',effort:'medium'},
  [programmerReserve]:{provider:'codex',model:'gpt-6.1-sol',effort:'medium'},
  [reviewer]:{provider:'codex',model:'gpt-6.1-sol',effort:'high'},
  [reviewerReserve]:{provider:'claude',model:'claude-sonnet-5-5',effort:'high'},
  [qa]:{provider:'claude',model:'claude-sonnet-5-5',effort:'medium'},
  [qaReserve]:{provider:'grok',model:'grok-4.6',effort:'medium'},
 };
 const snapshot={schemaVersion:1,maxProgrammersPerContext:3,maxEvaluatorsPerContext:2,combo:'intermediário',qaModel:true,roles:{
  manager:{regular:[manager],emergency:[managerReserve]},
  programmer:{regular:[programmer],emergency:[programmerReserve]},
  reviewer:{regular:[reviewer],emergency:[reviewerReserve]},
  qa:{regular:[qa],emergency:[qaReserve]},
 }};
 const pool={query:async(sql:string,params?:unknown[])=>{
  if(sql.includes('ac_policy_revisions'))return {rows:[{snapshot}]};
  if(sql.includes('ANY($1::uuid[])'))return {rows:(params?.[0] as string[]).map(id=>({id,...known[id]}))};
  return {rows:[]};
 }} as never;
 const text=await teamStatus(pool,randomUUID(),{executionHost:'/tmp/none'});
 assert.match(text,/Combo atual: intermediário/);
 assert.match(text,/• Gerente: claude · claude-sonnet-5-5 · high\n {2}reserva: codex · gpt-6.1-sol · medium/);
 assert.match(text,/• Programador: grok · grok-4.6 · medium\n {2}reserva: codex · gpt-6.1-sol · medium/);
 assert.match(text,/• Revisor: codex · gpt-6.1-sol · high\n {2}reserva: claude · claude-sonnet-5-5 · high/);
 assert.match(text,/• QA: claude · claude-sonnet-5-5 · medium\n {2}reserva: grok · grok-4.6 · medium/);
 const fallback={query:async(sql:string)=>{
  if(sql.includes('ac_policy_revisions'))return {rows:[]};
  if(sql.includes('p.enabled'))return {rows:[{role:'manager',provider:'claude',model:'claude-sonnet-5-5',effort:'medium'}]};
  return {rows:[]};
 }} as never;
 const open=await teamStatus(fallback,randomUUID(),{executionHost:'/tmp/none'});
 assert.match(open,/Combo atual: nenhum/);
 assert.match(open,/• Gerente: claude · claude-sonnet-5-5 · medium/);
 assert.doesNotMatch(open,/reserva:/);
});

test('the app model picker lists the team, once',async()=>{
 const {teamModelsMetadata}=await import('../src/personal-team-feed.ts');
 const pool={query:async()=>({rows:[{role:'manager',model:'claude-sonnet-5-5',effort:'medium'},{role:'programmer',model:'grok-4.6',effort:'medium'}]})} as any;
 const next=await teamModelsMetadata(pool,{name:'ispagent',flavor:'claude'},1);
 assert.equal((next as Record<string,unknown>).name,'ispagent');
 assert.deepEqual(next!.sessionModelsV1,{v:1,provider:'claude',updatedAt:1,currentModelId:'agent-control-team',availableModels:[{id:'agent-control-team',name:'Equipe Agent Control',description:'Gerente claude-sonnet-5-5 medium · Programador grok-4.6 medium'}]});
 assert.equal(await teamModelsMetadata(pool,next!,2),null);
});

test('failure facts carry the failed QA tail and the rejecting review, and skip what passed or belongs to other intents', async () => {
 const {failureFacts} = await import('../src/personal-team-feed.ts');
 const root = await mkdtemp(join(tmpdir(), 'team-facts-'));
 try {
  const plan = randomUUID(), task = randomUUID(), other = randomUUID();
  const qaFail = randomUUID(), qaPass = randomUUID(), review = randomUUID(), approving = randomUUID(), foreign = randomUUID();
  for (const id of [qaFail, qaPass]) await mkdir(join(root, id), {recursive: true});
  for (const id of [review, approving, foreign]) await mkdir(join(root, id, 'output'), {recursive: true});
  await writeFile(join(root, qaFail, 'qa-logs.bin'), frame('not ok 1 - soma\n# fail 1\n'));
  await writeFile(join(root, qaPass, 'qa-logs.bin'), frame('# pass 3\n'));
  await writeFile(join(root, review, 'output', 'execution-result.json'), JSON.stringify({output: JSON.stringify({verdict: 'reject', findings: [{severity: 'high', summary: 'falta validar a entrada'}]})}));
  await writeFile(join(root, approving, 'output', 'execution-result.json'), JSON.stringify({output: JSON.stringify({verdict: 'pass', findings: []})}));
  await writeFile(join(root, foreign, 'output', 'execution-result.json'), JSON.stringify({output: JSON.stringify({verdict: 'reject', findings: [{severity: 'low', summary: 'outro pedido'}]})}));
  const row = (id: string, kind: string, state: string, intentId: string, receipt: unknown = {}) =>
   ({id, kind, state, provider: kind === 'qa' ? null : 'claude', model: kind === 'qa' ? null : 'claude-sonnet-5-5', effort: kind === 'qa' ? null : 'high', receipt, base: null, intentId});
  const rows = [row(qaPass, 'qa', 'completed', task, {status: 'passed'}), row(qaFail, 'qa', 'failed', task, {status: 'failed'}),
   row(approving, 'reviewer', 'completed', task), row(review, 'reviewer', 'completed', task), row(foreign, 'reviewer', 'completed', other)];
  const pool = {query: async () => ({rows: [...rows].reverse()})} as any;
  const facts = await failureFacts(pool, randomUUID(), [plan, task], {executionHost: root});
  assert.match(facts, /^QA reprovou: not ok 1 - soma\n# fail 1\.\n\nRevisor \(claude · claude-sonnet-5-5 · high\) rejeitou:\n• \[high\] falta validar a entrada\.$/);
  assert.doesNotMatch(facts, /outro pedido|QA passou|aprovou/);
  assert.equal(await failureFacts(pool, randomUUID(), [randomUUID()], {executionHost: root}), '');
 } finally {
  await rm(root, {recursive: true, force: true});
 }
});

test('a restart resumes the team feed from the stored messages, without repeating or conflicting',async()=>{
 const root=await mkdtemp(join(tmpdir(),'team-restart-')),context=randomUUID();
 const done=randomUUID(),running=randomUUID();
 const job=(id:string,state:string)=>({id,kind:'programmer',state,provider:'claude',model:'claude-sonnet-5-5',effort:'high',receipt:{payload:{artifact:null}},base:null,intentId:null,created_at:new Date()});
 let jobs=[job(done,'completed'),job(running,'running')];
 // The conversation table: the same id with other text is CHAT_MESSAGE_CONFLICT, as in src/conversation-transport.ts.
 const stored=new Map<string,string>();
 const conflicts:string[]=[],said:string[]=[];
 const pool={query:async(sql:string,params:unknown[])=>{
  if(sql.includes('ac_personal_messages')){assert.equal(params[0],context);return {rows:[...stored.keys()].filter(id=>id.startsWith('team-')).map(local_id=>({local_id}))};}
  if(sql.includes('ac_native_planning_jobs'))return {rows:[...jobs].reverse()};
  return {rows:[]};
 }} as never;
 const say=async(id:string,text:string)=>{
  const prior=stored.get(id);
  if(prior!==undefined&&prior!==text){conflicts.push(id);throw new Refusal('CHAT_MESSAGE_CONFLICT');}
  stored.set(id,text);said.push(id);
 };
 try{
  await mkdir(join(root,done,'output'),{recursive:true});
  await writeFile(join(root,done,'output','execution-result.json'),JSON.stringify({output:'Primeira versão.'}));
  await announceTeamJobs(pool,context,{announced:new Map()},{executionHost:root},say);
  assert.deepEqual(said,[teamMessageId(job(done,'completed')),'team-'+running+'-running']);
  // After the fact the result file changes (or work/ is retired), so the text would read differently now.
  await writeFile(join(root,done,'output','execution-result.json'),JSON.stringify({output:'Texto que mudou depois.'}));
  said.length=0;
  // A new process: empty memory. Nothing is said again and nothing conflicts.
  const restarted={announced:new Map<string,string>()};
  await announceTeamJobs(pool,context,restarted,{executionHost:root},say);
  assert.deepEqual(said,[]);
  assert.deepEqual(conflicts,[]);
  // A state that changed after the restart is still told, once.
  jobs=[job(done,'completed'),job(running,'completed')];
  await writeFile(join(root,running,'output','execution-result.json'),'{}').catch(async()=>{await mkdir(join(root,running,'output'),{recursive:true});await writeFile(join(root,running,'output','execution-result.json'),'{}');});
  await announceTeamJobs(pool,context,restarted,{executionHost:root},say);
  await announceTeamJobs(pool,context,restarted,{executionHost:root},say);
  assert.deepEqual(said,['team-'+running+'-completed']);
  assert.deepEqual(conflicts,[]);
  // If the stored ids cannot be read, the pass fails before saying anything; the next pass reads them again.
  const broken={query:async()=>{throw new Error('pool closed');}} as never;
  const fresh={announced:new Map<string,string>()} as {announced:Map<string,string>;published?:Set<string>};
  await assert.rejects(announceTeamJobs(broken,context,fresh,{executionHost:root},say),/pool closed/);
  assert.equal(fresh.published,undefined);
  assert.equal(said.length,1);
 }finally{await rm(root,{recursive:true,force:true});}
});
