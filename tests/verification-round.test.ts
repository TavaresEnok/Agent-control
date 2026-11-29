import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {chmod, mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Refusal} from '../src/contracts.ts';
import {Ledger} from '../src/ledger.ts';
import {runPersonalModuleCli} from '../src/personal-module-cli.ts';
import {parseRoundArgs, runPersonalRoundCli} from '../src/personal-round-cli.ts';
import {correctionState, publishRoundNotice, roundChildArgs} from '../src/verification-round-driver.ts';
import {
  MAX_PARALLEL_MODULES, QUOTA_RETRY_MS, VerificationRoundDriver, affectedModules, assertRoundAllowsModule, classifyExamOutcome, finalModules,
  isSecuritySensitivePath, latestRound, personalRoundRequest, pickLaunches, resumeRound, roundConversationReply, roundSteps, startRound,
  stopRound, titularAccount, type CorrectionState, type ExamOutcome, type RoundDriverDeps, type RoundStep,
} from '../src/verification-round.ts';
import {isolatedDatabase} from './fixtures/isolated-database.ts';

const url = process.env.AC_TEST_DATABASE_URL;
const refused = (code: string) => (error: unknown) => error instanceof Refusal && error.code === code;
/** ajust (@claude) examines 1, 5 and 9; Codex (@codex) examines 2, 3, 4, 6, 7 and 8; the Max (@reserva) examines design. */
const settings = {accountRoles: {claude: 'ajust', codex: 'sol', reserva: 'max', gemini: 'gemini'}} as never;

test('titular seats come from the exam team; without a team every module shares the fixed Claude account', () => {
  assert.equal(titularAccount('seguranca', settings), 'ajust');
  assert.equal(titularAccount('banco', settings), 'ajust');
  assert.equal(titularAccount('conformidade', settings), 'ajust');
  for (const module of ['qa', 'arquitetura', 'dependencias', 'prontidao', 'desempenho', 'documentacao'] as const) assert.equal(titularAccount(module, settings), 'sol');
  assert.equal(titularAccount('design', settings), 'max');
  assert.equal(titularAccount('qa', undefined), 'claude');
  assert.equal(titularAccount('seguranca', undefined), 'claude');
});

test('the scheduler never starts a third module nor two on the same titular account; a reserve keeps its titular account', () => {
  const pending = ['ajust', 'ajust', 'sol', 'sol'].map((seatAccount, index) => ({seatAccount, index}));
  assert.deepEqual(pickLaunches(pending, []).map(item => item.index), [0, 2]);
  assert.equal(pickLaunches(pending, [{seatAccount: 'ajust'}, {seatAccount: 'sol'}]).length, 0);
  assert.equal(MAX_PARALLEL_MODULES, 2);
  // Module 1 fell to the Gemini reserve: its step still holds the titular account (ajust). A Codex module may join it,
  // another ajust module may not.
  assert.deepEqual(pickLaunches(pending, [{seatAccount: 'ajust'}]).map(item => item.index), [2]);
  assert.deepEqual(pickLaunches([{seatAccount: 'claude'}, {seatAccount: 'claude'}], []).length, 1);
});

test('re-check selection: corrected modules, module 1 on security-sensitive paths, QA whenever something changed', () => {
  assert.equal(isSecuritySensitivePath('src/auth/login.ts'), true);
  assert.equal(isSecuritySensitivePath('app/routes/user.tsx'), true);
  assert.equal(isSecuritySensitivePath('web/forms/signup-form.tsx'), true);
  assert.equal(isSecuritySensitivePath('docs/README.md'), false);
  assert.equal(isSecuritySensitivePath('src/utils/date.ts'), false);
  assert.deepEqual(affectedModules({corrected: ['banco'], changedFiles: ['db/schema.sql']}), ['qa', 'banco']);
  assert.deepEqual(affectedModules({corrected: ['qa'], changedFiles: ['src/session/cookie.ts']}), ['seguranca', 'qa']);
  assert.deepEqual(affectedModules({corrected: ['banco'], changedFiles: []}), []);
  assert.deepEqual(affectedModules({corrected: ['banco'], changedFiles: null}), ['seguranca', 'qa', 'banco']);
  assert.deepEqual(finalModules(['web/button.css']), ['qa']);
  assert.deepEqual(finalModules(['web/login/LoginForm.tsx']), ['seguranca', 'qa']);
});

test('child outcomes: done with run id, quota, breaker and failure codes', () => {
  const run = randomUUID();
  assert.deepEqual(classifyExamOutcome({exitCode: 0, stdout: `${run}\n/data/rel\n`, stderr: ''}), {kind: 'done', runId: run});
  assert.deepEqual(classifyExamOutcome({exitCode: 0, stdout: 'ACH-001 fechado\nACH-002 reaberto\nACH-003 fechado\n', stderr: ''}),
    {kind: 'done', runId: null, recheck: {fechado: 2, reaberto: 1}});
  assert.equal(classifyExamOutcome({exitCode: 1, stdout: '', stderr: 'PROVIDER_USAGE_LIMIT. A cota do provedor foi atingida.'}).kind, 'quota');
  assert.deepEqual(classifyExamOutcome({exitCode: 1, stdout: run, stderr: 'x', progress: {status: 'stopped', lastFailureCode: 'DOCKER_UNCERTAIN'}}),
    {kind: 'breaker', code: 'DOCKER_UNCERTAIN', runId: run});
  assert.deepEqual(classifyExamOutcome({exitCode: 1, stdout: '', stderr: 'VERIFY_TOOLS_FAILED'}), {kind: 'failed', code: 'VERIFY_TOOLS_FAILED', runId: null});
});

test('conversation words and CLI arguments of the round', () => {
  assert.equal(personalRoundRequest('verificar o projeto'), 'iniciar');
  assert.equal(personalRoundRequest('Rodada de verificação'), 'iniciar');
  assert.equal(personalRoundRequest('status da rodada'), 'status');
  assert.equal(personalRoundRequest('parar rodada'), 'parar');
  assert.equal(personalRoundRequest('Retomar a rodada.'), 'retomar');
  assert.equal(personalRoundRequest('verificar o projeto e depois corrigir o login'), null);
  assert.deepEqual(parseRoundArgs(['/i.json', 'p']), {installationPath: '/i.json', projectToken: 'p', action: 'status'});
  assert.deepEqual(parseRoundArgs(['/i.json', 'p', 'retomar', '--url-design', 'https://app.local/', '--forcar-design']),
    {installationPath: '/i.json', projectToken: 'p', action: 'retomar', designUrl: 'https://app.local/', forceDesign: true});
  assert.throws(() => parseRoundArgs(['/i.json', 'p', 'status', '--forcar-design']), refused('ROUND_USAGE'));
  assert.throws(() => parseRoundArgs(['/i.json']), refused('ROUND_USAGE'));
  const step = {module: 'qa', detail: {mode: 'recheck', sourceRunId: 'r', achadoIds: ['ACH-001']}} as unknown as RoundStep;
  assert.deepEqual(roundChildArgs('/i.json', 'p', {designUrl: null}, step).slice(3), ['qa', '/i.json', 'p', '--reverificar', 'r', 'ACH-001']);
  assert.deepEqual(roundChildArgs('/i.json', 'p', {designUrl: null}, {module: 'seguranca', detail: {}} as unknown as RoundStep),
    ['scripts/personal-verify.mjs', '/i.json', 'p']);
  assert.throws(() => roundChildArgs('/i.json', 'p', {designUrl: null}, {module: 'design', detail: {}} as unknown as RoundStep), refused('ROUND_DESIGN_URL_REQUIRED'));
});

type Live = {step: RoundStep; resolve: (outcome: ExamOutcome) => void; pid: number};
/** Fake module children: each launch waits until the test ends it, and the test sees every launch. */
function harness(pool: Ledger['pool'], overrides: Partial<RoundDriverDeps> = {}) {
  const live: Live[] = [], launches: RoundStep[] = [], notices: {localId: string; text: string}[] = [];
  let clock = Date.now(), pid = 1000;
  const states: Record<string, CorrectionState> = {};
  let changed: string[] | null = ['src/auth/login.ts'];
  const findings: Record<string, {confirmado?: number; provavel?: number}> = {seguranca: {confirmado: 1}, qa: {provavel: 2}, design: {provavel: 1}};
  const deps: RoundDriverDeps = {
    pool, settings, now: () => new Date(clock),
    async launch(_round, step) {
      launches.push(step);
      const running = live.map(item => item.step.seatAccount);
      assert.ok(running.length < 2, 'never a third module');
      assert.ok(!running.includes(step.seatAccount), 'never two on the same titular account');
      let resolve!: (outcome: ExamOutcome) => void;
      const outcome = new Promise<ExamOutcome>(done => { resolve = done; });
      const item = {step, resolve, pid: (pid += 1)};
      live.push(item);
      return {pid: item.pid, outcome};
    },
    isAlive: () => false,
    async recover() { return null; },
    kill() {},
    async findingCounts(_round, module) {
      return {confirmado: 0, provavel: 0, reaberto: 0, descartado: 0, fechado: 0, ...findings[module]};
    },
    async requestCorrections(_round, step) {
      const localId = `fix-${step.module}`;
      states[localId] ??= 'aguardando-aprovacao';
      return {messageLocalIds: [localId], findingIds: ['ACH-001'], refused: []};
    },
    async correctionStates(_round, ids) { return Object.fromEntries(ids.map(id => [id, states[id] ?? 'ausente'])); },
    async head() { return 'a'.repeat(40); },
    async changedFiles() { return changed; },
    async notify(_round, localId, text) { if (!notices.some(item => item.localId === localId)) notices.push({localId, text}); },
    ...overrides,
  };
  const driver = new VerificationRoundDriver(deps);
  /** Ends the oldest live child with `outcome` and waits until the driver recorded it. */
  const finish = async (module: string, outcome: ExamOutcome = {kind: 'done', runId: randomUUID()}) => {
    const index = live.findIndex(item => item.step.module === module);
    assert.ok(index >= 0, `${module} is running`);
    const [item] = live.splice(index, 1);
    item!.resolve(outcome);
    for (let wait = 0; wait < 200; wait += 1) {
      const row = (await pool.query('SELECT status FROM ac_verification_round_steps WHERE round_id=$1 AND phase=$2 AND module=$3',
        [item!.step.roundId, item!.step.phase, item!.step.module])).rows[0];
      if (row?.status !== 'running') return;
      await new Promise(done => setTimeout(done, 10));
    }
    assert.fail('outcome not recorded');
  };
  return {driver, deps, live, launches, notices, states, finish, findings,
    advance(ms: number) { clock += ms; }, setChanged(value: string[] | null) { changed = value; }};
}

async function database(label: string) {
  const isolated = await isolatedDatabase(url!, label);
  const ledger = new Ledger(isolated.url);
  await ledger.migrate();
  const project = randomUUID(), owner = 'owner@example.com';
  await ledger.pool.query('INSERT INTO ac_projects VALUES($1,$2)', [project, 'round']);
  await ledger.pool.query("INSERT INTO ac_memberships VALUES($1,$2,'owner')", [project, owner]);
  return {ledger, project, owner, url: isolated.url, async close() { await ledger.close(); await isolated.close(); }};
}
const phaseOf = async (ledger: Ledger, id: string) => (await ledger.pool.query('SELECT phase,status,pause_reason FROM ac_verification_rounds WHERE id=$1', [id])).rows[0];

test('a round goes through the phases in order: modules in pairs, corrections, affected re-check, design last, final QA', {skip: !url, timeout: 120000}, async () => {
  const db = await database('round');
  try {
    const round = await startRound(db.ledger.pool, {projectId: db.project, principal: db.owner, designUrl: 'https://app.local/'});
    await assert.rejects(startRound(db.ledger.pool, {projectId: db.project, principal: db.owner}), refused('ROUND_ALREADY_OPEN'));
    const h = harness(db.ledger.pool);
    await h.driver.tick();
    // Module 1 (ajust) first, paired with a Codex module.
    assert.deepEqual(h.live.map(item => item.step.module), ['seguranca', 'qa']);
    assert.ok(h.notices.some(item => item.localId.endsWith('-inicio')));
    await h.driver.tick();
    assert.equal(h.live.length, 2, 'ticks never add a third');
    await h.finish('qa');
    await h.driver.tick();
    // ajust is still busy with module 1: the next Codex module comes, not banco.
    assert.deepEqual(h.live.map(item => item.step.module), ['seguranca', 'arquitetura']);
    await h.finish('seguranca');
    await h.driver.tick();
    assert.deepEqual(h.live.map(item => item.step.module), ['arquitetura', 'banco']);
    while (h.live.length) {
      await h.finish(h.live[0]!.step.module);
      await h.driver.tick();
    }
    assert.equal(h.launches.filter(step => step.phase === 'modulos').length, 9);
    assert.equal(new Set(h.launches.map(step => step.module)).size, 9, 'each module once');
    // Phase (b): the two modules with findings went to the manager and wait for approval; design does not start.
    assert.equal((await phaseOf(db.ledger, round.id)).phase, 'correcoes');
    await h.driver.tick();
    assert.ok(h.notices.some(item => item.localId.includes('-aprovacao-fix-seguranca')));
    assert.equal((await phaseOf(db.ledger, round.id)).phase, 'correcoes');
    assert.equal(h.live.length, 0);
    h.states['fix-seguranca'] = 'concluida';
    h.states['fix-qa'] = 'executando';
    await h.driver.tick();
    assert.equal((await phaseOf(db.ledger, round.id)).phase, 'correcoes', 'one correction still runs');
    h.states['fix-qa'] = 'concluida';
    await h.driver.tick();
    // Phase (c): only module 1 (auth path changed, own findings) and QA (re-checks its own findings).
    assert.equal((await phaseOf(db.ledger, round.id)).phase, 'reverificacao');
    const recheck = (await roundSteps(db.ledger.pool, round.id)).filter(step => step.phase === 'reverificacao');
    assert.deepEqual(recheck.map(step => [step.module, step.detail.mode]), [['seguranca', 'exam'], ['qa', 'recheck']]);
    assert.deepEqual(h.live.map(item => item.step.module), ['seguranca', 'qa']);
    await h.finish('seguranca');
    await h.finish('qa', {kind: 'done', runId: null, recheck: {fechado: 1}});
    await h.driver.tick();
    // Phase (d): design runs alone, on the Max.
    assert.equal((await phaseOf(db.ledger, round.id)).phase, 'design');
    assert.deepEqual(h.live.map(item => [item.step.module, item.step.seatAccount]), [['design', 'max']]);
    await h.finish('design');
    await h.driver.tick();
    assert.equal((await phaseOf(db.ledger, round.id)).phase, 'correcoes-design');
    h.states['fix-design'] = 'concluida';
    h.setChanged(['web/button.css']);
    await h.driver.tick();
    // Phase (f): QA always; module 1 not, the design corrections touched no security-sensitive path.
    assert.equal((await phaseOf(db.ledger, round.id)).phase, 'reverificacao-final');
    assert.deepEqual(h.live.map(item => item.step.module), ['qa']);
    await h.finish('qa');
    await h.driver.tick();
    const closed = await phaseOf(db.ledger, round.id);
    assert.equal(closed.status, 'done');
    assert.equal(closed.phase, 'fim');
    const summary = h.notices.find(item => item.localId.endsWith('-fim'))!.text;
    assert.match(summary, /módulo 1 \(segurança\): 1 confirmado/);
    assert.match(summary, /Correções: 3 de 3 pedido\(s\) concluído\(s\)/);
    assert.match(summary, /provável/);
    // Order of the phase notices.
    assert.deepEqual(h.notices.filter(item => item.localId.includes('-fase-')).map(item => item.localId.split('-fase-')[1]),
      ['correcoes', 'reverificacao', 'design', 'correcoes-design', 'reverificacao-final']);
  } finally {
    await db.close();
  }
});

test('resume after a restart: a finished child is reconciled from the ledger, a live one is left alone, nothing runs twice', {skip: !url, timeout: 60000}, async () => {
  const db = await database('roundrs');
  try {
    const round = await startRound(db.ledger.pool, {projectId: db.project, principal: db.owner});
    const first = harness(db.ledger.pool);
    await first.driver.tick();
    const [security, qa] = first.live;
    assert.equal(security!.step.module, 'seguranca');
    // The gateway restarts: a new driver, no in-memory children. Module 1 is still alive; QA died after finishing its run.
    const qaRun = randomUUID();
    const second = harness(db.ledger.pool, {
      isAlive: pid => pid === security!.pid,
      async recover(_round, step) { return step.module === 'qa' ? {kind: 'done', runId: qaRun} : null; },
    });
    await second.driver.tick();
    const steps = await roundSteps(db.ledger.pool, round.id);
    assert.equal(steps.find(step => step.module === 'qa')!.status, 'done');
    assert.equal(steps.find(step => step.module === 'qa')!.runId, qaRun);
    assert.equal(steps.find(step => step.module === 'seguranca')!.status, 'running');
    assert.equal(steps.find(step => step.module === 'seguranca')!.attempts, 1);
    // Only one new launch, on the free Codex seat; module 1 and QA are not launched again.
    assert.deepEqual(second.launches.map(step => step.module), ['arquitetura']);
    void qa;
    // A dead child whose run the ledger still marks running is waited for, never launched again.
    const third = harness(db.ledger.pool, {isAlive: () => false, async recover() { return 'running'; }});
    await third.driver.tick();
    assert.equal(third.launches.length, 0, 'a run still marked running in the ledger is waited for');
  } finally {
    await db.close();
  }
});

test('quota exhausted on every seat pauses the round, which retries by itself after 15 minutes; a breaker stop waits for the owner',
  {skip: !url, timeout: 60000}, async () => {
    const db = await database('roundq');
    try {
      const round = await startRound(db.ledger.pool, {projectId: db.project, principal: db.owner});
      const h = harness(db.ledger.pool);
      await h.driver.tick();
      await h.finish('seguranca', {kind: 'quota', code: 'PROVIDER_USAGE_LIMIT', runId: null});
      let row = await phaseOf(db.ledger, round.id);
      assert.equal(row.status, 'paused');
      assert.equal(row.pause_reason, 'COTA');
      assert.ok(h.notices.some(item => item.text.startsWith('COTA')));
      const step = (await roundSteps(db.ledger.pool, round.id)).find(item => item.module === 'seguranca')!;
      assert.equal(step.status, 'pending');
      assert.equal(step.attempts, 0, 'a quota stop does not count as an attempt');
      await h.finish('qa');
      await h.driver.tick();
      assert.equal(h.live.length, 0, 'paused: nothing new starts');
      h.advance(QUOTA_RETRY_MS + 1000);
      await h.driver.tick();
      assert.equal((await phaseOf(db.ledger, round.id)).status, 'active');
      assert.ok(h.live.some(item => item.step.module === 'seguranca'), 'module 1 launched again after the pause');
      await h.finish('seguranca', {kind: 'breaker', code: 'DOCKER_UNCERTAIN', runId: null});
      row = await phaseOf(db.ledger, round.id);
      assert.equal(row.pause_reason, 'DISJUNTOR');
      h.advance(QUOTA_RETRY_MS * 4);
      while (h.live.length) await h.finish(h.live[0]!.step.module);
      await h.driver.tick();
      assert.equal((await phaseOf(db.ledger, round.id)).status, 'paused', 'the breaker waits for the owner');
      await resumeRound(db.ledger.pool, db.project);
      await h.driver.tick();
      assert.ok(h.live.some(item => item.step.module === 'seguranca'));
    } finally {
      await db.close();
    }
  });

test('design waits while corrections are pending, needs its URL, and the owner may force it', {skip: !url, timeout: 60000}, async () => {
  const db = await database('roundd');
  try {
    const round = await startRound(db.ledger.pool, {projectId: db.project, principal: db.owner});
    const h = harness(db.ledger.pool);
    await h.driver.tick();
    while (h.live.length) { await h.finish(h.live[0]!.step.module); await h.driver.tick(); }
    assert.equal((await phaseOf(db.ledger, round.id)).phase, 'correcoes');
    for (let tick = 0; tick < 3; tick += 1) await h.driver.tick();
    assert.equal(h.launches.filter(step => step.module === 'design').length, 0, 'no design while corrections wait for approval');
    await resumeRound(db.ledger.pool, db.project, {forceDesign: true});
    await h.driver.tick();
    let row = await phaseOf(db.ledger, round.id);
    assert.equal(row.phase, 'design');
    assert.equal(row.pause_reason, 'URL_DESIGN', 'design needs the homologation URL');
    assert.ok(h.notices.some(item => item.localId.endsWith('-url-design')));
    const skipped = (await roundSteps(db.ledger.pool, round.id)).filter(step => step.phase === 'correcoes');
    assert.ok(skipped.every(step => step.status === 'skipped' && step.outcome === 'DESIGN_FORCADO'));
    await resumeRound(db.ledger.pool, db.project, {designUrl: 'https://app.local/'});
    await h.driver.tick();
    await h.driver.tick();
    row = await phaseOf(db.ledger, round.id);
    assert.equal(row.status, 'active');
    assert.deepEqual(h.live.map(item => item.step.module), ['design']);
  } finally {
    await db.close();
  }
});

test('standalone CLIs refuse a module an open round owns; the round child passes; the round CLI and the conversation command it',
  {skip: !url, timeout: 60000}, async () => {
    const db = await database('roundcli');
    const area = await realpath(await mkdtemp(join(tmpdir(), 'ac-round-')));
    try {
      const data = join(area, 'data'), repo = join(area, 'repo'), file = join(area, 'installation.json');
      await mkdir(data, {mode: 0o700});
      await mkdir(repo, {mode: 0o700});
      await chmod(data, 0o700);
      await writeFile(file, JSON.stringify({schemaVersion: 1, mode: 'administration-only', activation: 'personal', databaseUrl: db.url,
        dataDirectory: data, project: {id: db.project, label: 'round', repo, owner: db.owner},
        http: {listen: '127.0.0.1', port: 8765, publicOrigin: 'http://127.0.0.1:8765'}}), {mode: 0o600});
      // The conversation command opens the round; the status reply follows it.
      assert.match(await roundConversationReply(db.ledger.pool, {projectId: db.project, principal: db.owner, action: 'iniciar'}), /iniciada/);
      assert.match(await roundConversationReply(db.ledger.pool, {projectId: db.project, principal: db.owner, action: 'iniciar'}), /Já há uma rodada/);
      assert.match(await roundConversationReply(db.ledger.pool, {projectId: db.project, principal: db.owner, action: 'status'}), /módulo 1 \(segurança\): na fila/);
      const round = (await latestRound(db.ledger.pool, db.project))!;
      await assert.rejects(runPersonalModuleCli('banco', [file, db.project], {}), refused('VERIFY_ROUND_OWNS_MODULE'));
      await assert.rejects(assertRoundAllowsModule(db.ledger.pool, db.project, 'verify', ''), refused('VERIFY_ROUND_OWNS_MODULE'));
      await assert.rejects(assertRoundAllowsModule(db.ledger.pool, db.project, 'design', ''), refused('VERIFY_ROUND_OWNS_MODULE'));
      await assert.rejects(assertRoundAllowsModule(db.ledger.pool, db.project, 'banco', round.id), refused('VERIFY_ROUND_STEP_NOT_RUNNING'));
      await db.ledger.pool.query("UPDATE ac_verification_round_steps SET status='running' WHERE round_id=$1 AND module='banco'", [round.id]);
      await assertRoundAllowsModule(db.ledger.pool, db.project, 'banco', round.id);
      assert.match((await runPersonalRoundCli([file, 'round', 'status'])).join('\n'), /módulo 5 \(banco\): em andamento/);
      assert.match((await runPersonalRoundCli([file, db.project, 'parar'])).join('\n'), /parada/);
      await assertRoundAllowsModule(db.ledger.pool, db.project, 'banco', '');
      await assert.rejects(assertRoundAllowsModule(db.ledger.pool, db.project, 'banco', round.id), refused('VERIFY_ROUND_STEP_NOT_RUNNING'));
      await assert.rejects(stopRound(db.ledger.pool, db.project), refused('ROUND_NOT_OPEN'));
      // A stopped round's running children are stopped and failed on the next tick.
      const killed: number[] = [];
      await db.ledger.pool.query("UPDATE ac_verification_round_steps SET pid=4242 WHERE round_id=$1 AND module='banco'", [round.id]);
      await harness(db.ledger.pool, {isAlive: () => true, kill: pid => { killed.push(pid); }}).driver.tick();
      assert.deepEqual(killed, [4242]);
      assert.equal((await roundSteps(db.ledger.pool, round.id)).find(step => step.module === 'banco')!.outcome, 'ROUND_STOPPED');
      assert.match((await runPersonalRoundCli([file, db.project, 'iniciar', '--url-design', 'https://app.local/'])).join('\n'), /iniciada/);
    } finally {
      await rm(area, {recursive: true, force: true});
      await db.close();
    }
  });

test('round notices land once in the project conversation; correction states follow the normal flow', {skip: !url, timeout: 60000}, async () => {
  const db = await database('roundn');
  try {
    const contextId = await db.ledger.createContext(db.owner, db.project, randomUUID());
    await publishRoundNotice(db.ledger.pool, db.project, 'rodada-x-inicio', 'Rodada iniciada.');
    await publishRoundNotice(db.ledger.pool, db.project, 'rodada-x-inicio', 'Rodada iniciada.');
    const rows = (await db.ledger.pool.query("SELECT role,text FROM ac_personal_messages WHERE context_id=$1", [contextId])).rows;
    assert.deepEqual(rows, [{role: 'manager', text: 'Rodada iniciada.'}]);
    assert.equal(await correctionState(db.ledger.pool, contextId, 'verify-fix-none'), 'ausente');
    await db.ledger.pool.query(`INSERT INTO ac_personal_messages(id,context_id,role,text,local_id,accepted) VALUES($1,$2,'owner','Corrija',$3,false)`,
      [`${contextId}|verify-fix-a`, contextId, 'verify-fix-a']);
    assert.equal(await correctionState(db.ledger.pool, contextId, 'verify-fix-a'), 'fila');
    await db.ledger.pool.query("UPDATE ac_personal_messages SET accepted=true WHERE local_id='verify-fix-a'");
    assert.equal(await correctionState(db.ledger.pool, contextId, 'verify-fix-a'), 'respondida');
  } finally {
    await db.close();
  }
});
