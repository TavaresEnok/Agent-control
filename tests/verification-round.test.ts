import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Refusal} from '../src/contracts.ts';
import type {Installation} from '../src/installation.ts';
import {Ledger} from '../src/ledger.ts';
import {releasePersonalVerifyLease} from '../src/personal-verify-cli.ts';
import {acceptSecurityVerification} from '../src/verify-intent.ts';
import {runPersonalModuleCli} from '../src/personal-module-cli.ts';
import {parseRoundArgs, runPersonalRoundCli} from '../src/personal-round-cli.ts';
import {correctionState, publishRoundNotice, roundChildArgs, roundDriverDeps, roundPromotionMarker, roundStepDirectory} from '../src/verification-round-driver.ts';
import {
  MAX_PARALLEL_MODULES, MAX_STEP_ATTEMPTS, RETRY_MS, VerificationRoundDriver, affectedModules, assertRoundAllowsModule, classifyExamOutcome, finalModules,
  isSecuritySensitivePath, latestRound, outcomeForCode, pauseRoundsForPromotion, personalRoundRequest, pickLaunches, resumeRound,
  resumeRoundsAfterPromotion, roundConversationReply, roundSteps, runningRoundSteps, startRound, stopRound, titularAccount,
  type CorrectionState, type ExamOutcome, type RoundDriverDeps, type RoundStep,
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
});

test('the scheduler never starts a third module nor two on the same titular account; a reserve keeps its titular account', () => {
  const pending = ['ajust', 'ajust', 'sol', 'sol'].map((seatAccount, index) => ({seatAccount, index}));
  assert.deepEqual(pickLaunches(pending, []).map(item => item.index), [0, 2]);
  assert.equal(pickLaunches(pending, [{seatAccount: 'ajust'}, {seatAccount: 'sol'}]).length, 0);
  assert.equal(MAX_PARALLEL_MODULES, 2);
  // Module 1 fell to the Gemini reserve: its step still holds the titular account (ajust).
  assert.deepEqual(pickLaunches(pending, [{seatAccount: 'ajust'}]).map(item => item.index), [2]);
  assert.deepEqual(pickLaunches(pending, [], 2, new Set(['ajust'])).map(item => item.index), [2], 'an account out of quota waits alone');
});

test('re-check selection: corrected modules, module 1 on security-sensitive paths, QA whenever something changed', () => {
  assert.equal(isSecuritySensitivePath('src/auth/login.ts'), true);
  assert.equal(isSecuritySensitivePath('app/routes/user.tsx'), true);
  assert.equal(isSecuritySensitivePath('web/forms/signup-form.tsx'), true);
  assert.equal(isSecuritySensitivePath('docs/README.md'), false);
  assert.deepEqual(affectedModules({corrected: ['banco'], changedFiles: ['db/schema.sql']}), ['qa', 'banco']);
  assert.deepEqual(affectedModules({corrected: ['qa'], changedFiles: ['src/session/cookie.ts']}), ['seguranca', 'qa']);
  assert.deepEqual(affectedModules({corrected: ['banco'], changedFiles: []}), []);
  assert.deepEqual(affectedModules({corrected: ['banco'], changedFiles: null}), ['seguranca', 'qa', 'banco']);
  assert.deepEqual(finalModules(['web/button.css']), ['qa']);
  assert.deepEqual(finalModules(['web/login/LoginForm.tsx']), ['seguranca', 'qa']);
});

test('child outcomes are classified by code, never by the wording: waits, busy seats, signals and partial reports', () => {
  const run = randomUUID();
  const exit = (code: string, extra = '') => classifyExamOutcome({exitCode: 1, stdout: extra, stderr: `Mensagem humana qualquer.\nAC_EXAM_CODE=${code}\n`});
  assert.deepEqual(classifyExamOutcome({exitCode: 0, stdout: `${run}\n/data/rel\n`, stderr: ''}), {kind: 'done', runId: run});
  assert.deepEqual(classifyExamOutcome({exitCode: 0, stdout: 'ACH-001 fechado\nACH-002 reaberto\nACH-003 fechado\n', stderr: ''}),
    {kind: 'done', runId: null, recheck: {fechado: 2, reaberto: 1}});
  for (const code of ['PERSONAL_DISK_FULL', 'PERSONAL_DISK_UNAVAILABLE']) assert.deepEqual(exit(code), {kind: 'wait', reason: 'ESPACO', code, runId: null});
  assert.deepEqual(exit('MIGRATIONS_PENDING'), {kind: 'wait', reason: 'MIGRACAO', code: 'MIGRATIONS_PENDING', runId: null});
  for (const code of ['VERIFY_ALREADY_RUNNING', 'DESIGN_BUSY', 'CAPACITY_BUSY', 'CAPACITY_QUEUED', 'ROUND_STEP_LOST']) assert.equal(exit(code).kind, 'requeue', code);
  assert.deepEqual(classifyExamOutcome({exitCode: null, stdout: '', stderr: ''}), {kind: 'requeue', code: 'SINAL', runId: null});
  assert.equal(exit('PROVIDER_USAGE_LIMIT').kind, 'quota');
  // The message mentions a quota, but the code says something else: the code wins.
  assert.equal(classifyExamOutcome({exitCode: 1, stdout: '', stderr: 'PROVIDER_USAGE_LIMIT. texto\nAC_EXAM_CODE=VERIFY_TOOLS_FAILED\n'}).kind, 'failed');
  assert.deepEqual(exit('VERIFY_EXAM_INCOMPLETE', `Verificação ${run} incompleta.`), {kind: 'partial', code: 'VERIFY_EXAM_INCOMPLETE', runId: run});
  assert.deepEqual(classifyExamOutcome({exitCode: 1, stdout: '', stderr: `AC_EXAM_RUN=${run}\nAC_EXAM_CODE=MODULE_EXAM_INCOMPLETE\n`}),
    {kind: 'partial', code: 'MODULE_EXAM_INCOMPLETE', runId: run});
  assert.equal(exit('MODULE_EXAM_INCOMPLETE').kind, 'failed', 'a partial report needs its run id');
  assert.deepEqual(classifyExamOutcome({exitCode: 1, stdout: '', stderr: `AC_EXAM_RUN=${run}\n`, progress: {status: 'stopped', lastFailureCode: 'DOCKER_UNCERTAIN'}}),
    {kind: 'breaker', code: 'DOCKER_UNCERTAIN', runId: run});
  assert.deepEqual(outcomeForCode('VERIFY_LEASE_LOST', null), {kind: 'failed', code: 'VERIFY_LEASE_LOST', runId: null});
});

test('conversation words and CLI arguments of the round; a question never opens one', () => {
  assert.deepEqual(personalRoundRequest('verificar o projeto'), {action: 'iniciar'});
  assert.deepEqual(personalRoundRequest('Iniciar rodada de verificação'), {action: 'iniciar'});
  assert.equal(personalRoundRequest('rodada de verificação?'), null);
  assert.equal(personalRoundRequest('rodada de verificação'), null);
  assert.equal(personalRoundRequest('verificar o projeto?'), null);
  assert.deepEqual(personalRoundRequest('status da rodada'), {action: 'status'});
  assert.deepEqual(personalRoundRequest('parar rodada'), {action: 'parar'});
  assert.deepEqual(personalRoundRequest('Retomar a rodada.'), {action: 'retomar'});
  assert.deepEqual(personalRoundRequest('retomar rodada sem design'), {action: 'retomar', withoutDesign: true});
  assert.deepEqual(personalRoundRequest('retomar rodada com prováveis'), {action: 'retomar', withProbable: true});
  assert.deepEqual(personalRoundRequest('retomar rodada forçando design'), {action: 'retomar', forceDesign: true});
  assert.deepEqual(personalRoundRequest('retomar rodada com design em https://App.local/Inicio'), {action: 'retomar', designUrl: 'https://App.local/Inicio'});
  assert.equal(personalRoundRequest('retomar rodada e corrigir o login'), null);
  assert.deepEqual(parseRoundArgs(['/i.json', 'p']), {installationPath: '/i.json', projectToken: 'p', action: 'status'});
  assert.deepEqual(parseRoundArgs(['/i.json', 'p', 'retomar', '--url-design', 'https://app.local/', '--forcar-design']),
    {installationPath: '/i.json', projectToken: 'p', action: 'retomar', designUrl: 'https://app.local/', forceDesign: true});
  assert.deepEqual(parseRoundArgs(['/i.json', 'p', 'retomar', '--sem-design', '--com-provaveis']),
    {installationPath: '/i.json', projectToken: 'p', action: 'retomar', withoutDesign: true, withProbable: true});
  assert.throws(() => parseRoundArgs(['/i.json', 'p', 'retomar', '--sem-design', '--forcar-design']), refused('ROUND_USAGE'));
  assert.throws(() => parseRoundArgs(['/i.json', 'p', 'iniciar', '--sem-design']), refused('ROUND_USAGE'));
  assert.throws(() => parseRoundArgs(['/i.json']), refused('ROUND_USAGE'));
  const step = {module: 'qa', detail: {mode: 'recheck', sourceRunId: 'r', achadoIds: ['ACH-001']}} as unknown as RoundStep;
  assert.deepEqual(roundChildArgs('/i.json', 'p', {designUrl: null}, step).slice(3), ['qa', '/i.json', 'p', '--reverificar', 'r', 'ACH-001']);
  assert.deepEqual(roundChildArgs('/i.json', 'p', {designUrl: null}, {module: 'seguranca', detail: {}} as unknown as RoundStep),
    ['scripts/personal-verify.mjs', '/i.json', 'p']);
  assert.throws(() => roundChildArgs('/i.json', 'p', {designUrl: null}, {module: 'design', detail: {}} as unknown as RoundStep), refused('ROUND_DESIGN_URL_REQUIRED'));
});

const keyOf = (step: Pick<RoundStep, 'phase' | 'module'>) => `${step.phase}:${step.module}`;
/** Fake module children: each launch runs until the test gives it an outcome; the driver picks it up on its next tick, as it
 * does after a gateway restart. */
function harness(pool: Ledger['pool'], overrides: Partial<RoundDriverDeps> = {}) {
  const live: RoundStep[] = [], launches: RoundStep[] = [], notices: {localId: string; text: string}[] = [];
  const outcomes = new Map<string, ExamOutcome>(), requests: RoundStep[] = [];
  let clock = Date.now();
  const states: Record<string, CorrectionState> = {};
  let changed: string[] | null = ['src/auth/login.ts'];
  let policy = {limit: 20, autoApprove: false};
  const findings: Record<string, {confirmado?: number; provavel?: number}> = {seguranca: {confirmado: 1}, qa: {provavel: 2}, design: {provavel: 1}};
  const deps: RoundDriverDeps = {
    pool, settings, now: () => new Date(clock),
    async launch(_round, step) {
      launches.push(step);
      assert.ok(live.length < 2, 'never a third module');
      assert.ok(!live.some(item => item.seatAccount === step.seatAccount), 'never two on the same titular account');
      outcomes.delete(keyOf(step));
      live.push(step);
      return {unit: `ac-rodada-${step.module}-${String(step.detail.launches)}`, pid: null};
    },
    async probe(_round, step) { return outcomes.get(keyOf(step)) ?? 'running'; },
    async kill() {},
    async correctionPolicy() { return policy; },
    async findingCounts(_round, module) {
      return {confirmado: 0, provavel: 0, reaberto: 0, descartado: 0, fechado: 0, ...findings[module]};
    },
    async requestCorrections(_round, step) {
      requests.push(step);
      const localId = `fix-${step.module}${step.detail.probableHeld === 0 && requests.filter(item => item.module === step.module).length > 1 ? '-2' : ''}`;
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
  /** Ends the live child of `module` with `outcome`; the next tick records it (and launches what comes next). */
  const finish = async (module: string, outcome: ExamOutcome = {kind: 'done', runId: randomUUID()}) => {
    const index = live.findIndex(item => item.module === module);
    assert.ok(index >= 0, `${module} is running`);
    const [step] = live.splice(index, 1);
    outcomes.set(keyOf(step!), outcome);
    await driver.tick();
  };
  return {driver, deps, live, launches, notices, states, finish, findings, requests,
    advance(ms: number) { clock += ms; }, setChanged(value: string[] | null) { changed = value; },
    setPolicy(value: typeof policy) { policy = value; }};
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
const roundRow = async (ledger: Ledger, id: string) => (await ledger.pool.query('SELECT phase,status,pause_reason,resume_after,summary FROM ac_verification_rounds WHERE id=$1', [id])).rows[0];
const stepRow = async (ledger: Ledger, id: string, module: string, phase = 'modulos') =>
  (await roundSteps(ledger.pool, id)).find(step => step.module === module && step.phase === phase)!;

test('a round goes through the phases in order: modules in pairs, corrections, affected re-check, design last, final QA', {skip: !url, timeout: 120000}, async () => {
  const db = await database('round');
  try {
    const round = await startRound(db.ledger.pool, {projectId: db.project, principal: db.owner, designUrl: 'https://app.local/'});
    await assert.rejects(startRound(db.ledger.pool, {projectId: db.project, principal: db.owner}), refused('ROUND_ALREADY_OPEN'));
    const h = harness(db.ledger.pool);
    await h.driver.tick();
    assert.deepEqual(h.live.map(item => item.module), ['seguranca', 'qa']);
    assert.ok(h.notices.some(item => item.localId.endsWith('-inicio')));
    await h.driver.tick();
    assert.equal(h.live.length, 2, 'ticks never add a third');
    await h.finish('qa');
    // ajust is still busy with module 1: the next Codex module comes, not banco.
    assert.deepEqual(h.live.map(item => item.module), ['seguranca', 'arquitetura']);
    await h.finish('seguranca');
    assert.deepEqual(h.live.map(item => item.module), ['arquitetura', 'banco']);
    while (h.live.length) await h.finish(h.live[0]!.module);
    assert.equal(h.launches.filter(step => step.phase === 'modulos').length, 9);
    assert.equal(new Set(h.launches.map(step => step.module)).size, 9, 'each module once');
    assert.equal((await roundRow(db.ledger, round.id)).phase, 'correcoes');
    assert.match(h.notices.find(item => item.localId.endsWith('-correcoes-total'))!.text, /1 achado\(s\) confirmado\(s\) e 2 provável\(is\)/);
    await h.driver.tick();
    assert.ok(h.notices.some(item => item.localId.includes('-aprovacao-fix-seguranca')));
    assert.equal(h.live.length, 0);
    h.states['fix-seguranca'] = 'concluida';
    h.states['fix-qa'] = 'executando';
    await h.driver.tick();
    assert.equal((await roundRow(db.ledger, round.id)).phase, 'correcoes', 'one correction still runs');
    h.states['fix-qa'] = 'concluida';
    await h.driver.tick();
    assert.equal((await roundRow(db.ledger, round.id)).phase, 'reverificacao');
    const recheck = (await roundSteps(db.ledger.pool, round.id)).filter(step => step.phase === 'reverificacao');
    assert.deepEqual(recheck.map(step => [step.module, step.detail.mode]), [['seguranca', 'exam'], ['qa', 'recheck']]);
    assert.deepEqual(h.live.map(item => item.module), ['seguranca', 'qa']);
    await h.finish('seguranca');
    await h.finish('qa', {kind: 'done', runId: null, recheck: {fechado: 1}});
    assert.equal((await roundRow(db.ledger, round.id)).phase, 'design');
    assert.deepEqual(h.live.map(item => [item.module, item.seatAccount]), [['design', 'max']]);
    await h.finish('design');
    assert.equal((await roundRow(db.ledger, round.id)).phase, 'correcoes-design');
    h.states['fix-design'] = 'concluida';
    h.setChanged(['web/button.css']);
    await h.driver.tick();
    assert.equal((await roundRow(db.ledger, round.id)).phase, 'reverificacao-final');
    assert.deepEqual(h.live.map(item => item.module), ['qa']);
    await h.finish('qa');
    const closed = await roundRow(db.ledger, round.id);
    assert.equal(closed.status, 'done');
    assert.equal(closed.phase, 'fim');
    const summary = h.notices.find(item => item.localId.endsWith('-fim'))!.text;
    assert.match(summary, /concluída/);
    assert.match(summary, /módulo 1 \(segurança\): 1 confirmado/);
    assert.match(summary, /Correções: 3 de 3 pedido\(s\) concluído\(s\)/);
    assert.deepEqual(h.notices.filter(item => item.localId.includes('-fase-')).map(item => item.localId.split('-fase-')[1]),
      ['correcoes', 'reverificacao', 'design', 'correcoes-design', 'reverificacao-final']);
  } finally {
    await db.close();
  }
});

test('every outcome code maps to its handling; a round with a module never examined ends incomplete, never done', {skip: !url, timeout: 120000}, async () => {
  const db = await database('roundcode');
  try {
    const round = await startRound(db.ledger.pool, {projectId: db.project, principal: db.owner, designUrl: 'https://app.local/'});
    const h = harness(db.ledger.pool);
    h.findings.seguranca = {};
    h.findings.qa = {};
    h.findings.design = {};
    await h.driver.tick();
    // Space: the round pauses (ESPACO) with a timed retry; the launch does not count.
    await h.finish('seguranca', {kind: 'wait', reason: 'ESPACO', code: 'PERSONAL_DISK_FULL', runId: null});
    let row = await roundRow(db.ledger, round.id);
    assert.equal(row.status, 'paused');
    assert.equal(row.pause_reason, 'ESPACO');
    assert.equal((await stepRow(db.ledger, round.id, 'seguranca')).attempts, 0);
    await h.finish('qa', {kind: 'wait', reason: 'ESPACO', code: 'PERSONAL_DISK_FULL', runId: null});
    assert.equal(h.notices.filter(item => item.localId.includes('-espaco-')).length, 1, 'one notice per pause');
    await h.driver.tick();
    assert.equal(h.live.length, 0, 'paused: nothing starts');
    h.advance(RETRY_MS + 1000);
    await h.driver.tick();
    assert.equal((await roundRow(db.ledger, round.id)).status, 'active');
    assert.deepEqual(h.live.map(item => item.module), ['seguranca', 'qa']);
    // Pending migration: its own pause.
    await h.finish('qa', {kind: 'wait', reason: 'MIGRACAO', code: 'MIGRATIONS_PENDING', runId: null});
    assert.equal((await roundRow(db.ledger, round.id)).pause_reason, 'MIGRACAO');
    h.advance(RETRY_MS + 1000);
    await h.driver.tick();
    // Busy seat and a killed child: back to the queue, no attempt spent.
    await h.finish('qa', {kind: 'requeue', code: 'CAPACITY_BUSY', runId: null});
    await h.finish('qa', {kind: 'requeue', code: 'SINAL', runId: null});
    const qa = await stepRow(db.ledger, round.id, 'qa');
    assert.equal(qa.status, 'running');
    assert.equal(qa.attempts, 1, 'only the running launch counts');
    assert.equal(qa.detail.requeues, 2);
    // A partial report is examined: its findings go to the corrections.
    h.findings.qa = {confirmado: 2};
    const partialRun = randomUUID();
    await h.finish('qa', {kind: 'partial', code: 'MODULE_EXAM_INCOMPLETE', runId: partialRun});
    const partial = await stepRow(db.ledger, round.id, 'qa');
    assert.equal(partial.status, 'done');
    assert.equal(partial.outcome, 'PARCIAL');
    assert.equal(partial.runId, partialRun);
    // Two real failures of module 1 fail it.
    await h.finish('seguranca', {kind: 'failed', code: 'VERIFY_TOOLS_FAILED', runId: null});
    await h.finish('seguranca', {kind: 'failed', code: 'VERIFY_LEASE_LOST', runId: null});
    assert.equal((await stepRow(db.ledger, round.id, 'seguranca')).status, 'failed');
    while (h.live.length) await h.finish(h.live[0]!.module);
    assert.equal((await roundRow(db.ledger, round.id)).phase, 'correcoes');
    assert.deepEqual(h.requests.map(step => step.module), ['qa'], 'the partial report goes to the corrections');
    h.states['fix-qa'] = 'descartada';
    await h.driver.tick();
    // Discarded: nothing changed, nothing to re-check; then design and the end.
    assert.deepEqual(h.live.map(item => item.module), ['design']);
    await h.finish('design');
    row = await roundRow(db.ledger, round.id);
    assert.equal(row.status, 'incomplete');
    const summary = h.notices.find(item => item.localId.endsWith('-fim'))!.text;
    assert.match(summary, /incompleta/);
    assert.match(summary, /Sem exame completo:\n- módulo 1 \(segurança\) \(exame dos módulos 1 a 9\): VERIFY_LEASE_LOST/);
    assert.match(summary, /módulo 2 \(QA\) \(relatório parcial\)/);
  } finally {
    await db.close();
  }
});

test('resuming the round runs again the modules that failed in the current phase, with their attempts reset', {skip: !url, timeout: 60000}, async () => {
  const db = await database('roundretry');
  try {
    const round = await startRound(db.ledger.pool, {projectId: db.project, principal: db.owner});
    const h = harness(db.ledger.pool);
    await h.driver.tick();
    await h.finish('seguranca', {kind: 'failed', code: 'VERIFY_SECRET_IN_REPORT', runId: null});
    await h.finish('seguranca', {kind: 'failed', code: 'VERIFY_SECRET_IN_REPORT', runId: null});
    const failed = await stepRow(db.ledger, round.id, 'seguranca');
    assert.equal(failed.status, 'failed');
    assert.equal(failed.attempts, MAX_STEP_ATTEMPTS);
    const launchesBefore = Number(failed.detail.launches);
    // A failed step of another phase and a failed correction stay as they are: only the exams of the current phase run again.
    await db.ledger.pool.query(`INSERT INTO ac_verification_round_steps(round_id,phase,module,kind,ordinal,status,attempts,outcome)
      VALUES($1,'reverificacao','qa','reverificacao',0,'failed',2,'OUTRA_FASE'),($1,'modulos','design','correcao',99,'failed',2,'CORRECAO')`, [round.id]);
    await resumeRound(db.ledger.pool, db.project);
    for (const [phase, module, outcome] of [['reverificacao', 'qa', 'OUTRA_FASE'], ['modulos', 'design', 'CORRECAO']] as const) {
      const intact = await stepRow(db.ledger, round.id, module, phase);
      assert.equal(intact.status, 'failed', `${phase}:${module}`);
      assert.equal(intact.attempts, 2);
      assert.equal(intact.outcome, outcome);
    }
    await db.ledger.pool.query(`DELETE FROM ac_verification_round_steps WHERE round_id=$1 AND outcome IN ('OUTRA_FASE','CORRECAO')`, [round.id]);
    const reset = await stepRow(db.ledger, round.id, 'seguranca');
    assert.equal(reset.status, 'pending');
    assert.equal(reset.attempts, 0);
    assert.equal(reset.outcome, null);
    assert.equal(reset.finishedAt, null);
    assert.equal(Number(reset.detail.launches), launchesBefore, 'a new launch never reuses an old result folder');
    while (!h.live.some(item => item.module === 'seguranca')) {
      assert.ok(h.live.length > 0, 'module 1 runs again');
      await h.finish(h.live[0]!.module);
    }
    const again = await stepRow(db.ledger, round.id, 'seguranca');
    assert.equal(again.status, 'running');
    assert.equal(again.attempts, 1);
    assert.equal((await roundRow(db.ledger, round.id)).phase, 'modulos');
  } finally {
    await db.close();
  }
});

test('a resume that lands while the phase completes keeps the phase: the transition reads the steps again under the round lock',
  {skip: !url, timeout: 60000}, async () => {
    const db = await database('roundrace');
    try {
      const round = await startRound(db.ledger.pool, {projectId: db.project, principal: db.owner});
      let resumed = false;
      // planCorrections asks the policy after the tick read every step as terminal and before the phase changes.
      const h = harness(db.ledger.pool, {async correctionPolicy() {
        if (!resumed) { resumed = true; await resumeRound(db.ledger.pool, db.project); }
        return {limit: 20, autoApprove: false};
      }});
      await h.driver.tick();
      await h.finish('seguranca', {kind: 'failed', code: 'VERIFY_TOOLS_FAILED', runId: null});
      await h.finish('seguranca', {kind: 'failed', code: 'VERIFY_TOOLS_FAILED', runId: null});
      assert.equal((await stepRow(db.ledger, round.id, 'seguranca')).status, 'failed');
      while (h.live.length) await h.finish(h.live[0]!.module);
      assert.ok(resumed, 'the phase reached its completion');
      assert.equal((await roundRow(db.ledger, round.id)).phase, 'modulos', 'the phase did not advance past the resumed module');
      assert.equal((await roundSteps(db.ledger.pool, round.id)).filter(item => item.phase === 'correcoes').length, 0, 'the stale plan is dropped');
      const step = await stepRow(db.ledger, round.id, 'seguranca');
      assert.ok(step.status === 'pending' || step.status === 'running', step.status);
      assert.ok(!h.notices.some(item => item.localId.endsWith('-fase-correcoes')));
      await h.driver.tick();
      assert.ok(h.live.some(item => item.module === 'seguranca'), 'module 1 runs again in the same phase');
      await h.finish('seguranca');
      assert.equal((await roundRow(db.ledger, round.id)).phase, 'correcoes');
    } finally {
      await db.close();
    }
  });

test('quota out on one account holds only that account, retries every 15 minutes with one notice; a breaker waits for the owner',
  {skip: !url, timeout: 60000}, async () => {
    const db = await database('roundq');
    try {
      const round = await startRound(db.ledger.pool, {projectId: db.project, principal: db.owner});
      const h = harness(db.ledger.pool);
      await h.driver.tick();
      await h.finish('seguranca', {kind: 'quota', code: 'PROVIDER_USAGE_LIMIT', runId: null});
      assert.equal((await roundRow(db.ledger, round.id)).status, 'active', 'the round does not stop');
      const step = await stepRow(db.ledger, round.id, 'seguranca');
      assert.equal(step.status, 'pending');
      assert.equal(step.attempts, 0, 'a quota stop does not count as an attempt');
      assert.equal(h.notices.filter(item => item.text.startsWith('COTA')).length, 1);
      // ajust is out: banco and conformidade wait; Codex modules go on.
      await h.finish('qa');
      assert.deepEqual(h.live.map(item => item.module), ['arquitetura']);
      await h.finish('arquitetura');
      assert.deepEqual(h.live.map(item => item.module), ['dependencias']);
      assert.ok(!h.launches.some(item => item.module === 'banco' || item.module === 'conformidade'));
      h.advance(RETRY_MS + 1000);
      await h.driver.tick();
      assert.deepEqual(h.live.map(item => item.module).sort(), ['dependencias', 'seguranca']);
      await h.finish('seguranca', {kind: 'quota', code: 'PROVIDER_USAGE_LIMIT', runId: null});
      assert.equal(h.notices.filter(item => item.text.startsWith('COTA')).length, 1, 'the same pause: no new notice');
      h.advance(RETRY_MS + 1000);
      await h.driver.tick();
      await h.finish('seguranca', {kind: 'breaker', code: 'DOCKER_UNCERTAIN', runId: null});
      assert.equal((await roundRow(db.ledger, round.id)).pause_reason, 'DISJUNTOR');
      h.advance(RETRY_MS * 4);
      while (h.live.length) await h.finish(h.live[0]!.module);
      await h.driver.tick();
      assert.equal((await roundRow(db.ledger, round.id)).status, 'paused', 'the breaker waits for the owner');
      await resumeRound(db.ledger.pool, db.project);
      await h.driver.tick();
      assert.ok(h.live.some(item => item.module === 'seguranca'));
    } finally {
      await db.close();
    }
  });

test('the child survives a gateway restart in its own unit; the outcome comes from its result file, a lost one costs no attempt',
  {skip: !url, timeout: 60000}, async () => {
    const db = await database('roundunit');
    const area = await realpath(await mkdtemp(join(tmpdir(), 'ac-round-unit-')));
    try {
      const round = await startRound(db.ledger.pool, {projectId: db.project, principal: db.owner});
      const config = {dataDirectory: area, project: {id: db.project, label: 'round', repo: area, owner: db.owner}, projects: [],
        accountRoles: {claude: 'ajust', codex: 'sol', reserva: 'max', gemini: 'gemini'}} as unknown as Installation;
      const calls: string[][] = [];
      const active = new Set<string>();
      const fakeRun = async (command: string, args: readonly string[]) => {
        calls.push([command, ...args]);
        if (command === 'systemd-run') { active.add(String(args[args.indexOf('--unit') + 1])); return {code: 0, stdout: ''}; }
        if (args[1] === 'is-active') return {code: 0, stdout: active.has(String(args[2]).replace(/\.service$/u, '')) ? 'active\n' : 'inactive\n'};
        if (args[1] === 'stop') { active.delete(String(args[2]).replace(/\.service$/u, '')); return {code: 0, stdout: ''}; }
        return {code: 1, stdout: ''};
      };
      const gateway = () => new VerificationRoundDriver(roundDriverDeps(config, db.ledger, '/i.json', {run: fakeRun, systemd: true}));
      await gateway().tick();
      const launched = calls.filter(call => call[0] === 'systemd-run');
      assert.equal(launched.length, 2);
      assert.ok(launched[0]!.includes('--property=KillMode=control-group'));
      assert.ok(launched[0]!.some(arg => arg.endsWith('scripts/personal-rodada-etapa.mjs')));
      assert.ok(launched[0]!.includes(`--setenv=AC_VERIFICATION_ROUND=${round.id}`));
      const security = await stepRow(db.ledger, round.id, 'seguranca');
      assert.match(security.unit ?? '', /^ac-rodada-[0-9a-f]{8}-modulos-seguranca-1$/u);
      // The gateway restarts twice: the units are still active, nothing is launched again, no attempt is spent.
      await gateway().tick();
      await gateway().tick();
      assert.equal(calls.filter(call => call[0] === 'systemd-run').length, 2);
      assert.equal((await stepRow(db.ledger, round.id, 'seguranca')).attempts, 1);
      // Module 1 ended while no gateway watched: its result file tells the outcome.
      const runId = randomUUID();
      const directory = roundStepDirectory(area, round, security);
      await writeFile(join(directory, 'stdout.txt'), `Verificação ${runId} começou.\nVerificação ${runId} concluída.\n`);
      await writeFile(join(directory, 'stderr.txt'), '');
      await writeFile(join(directory, 'result.json'), JSON.stringify({exitCode: 0, signal: null}));
      active.delete(security.unit!);
      // QA's unit vanished without a result (host reboot): lost, back in the queue, no attempt spent, relaunched as a new unit.
      const qa = await stepRow(db.ledger, round.id, 'qa');
      active.delete(qa.unit!);
      await gateway().tick();
      const after = await stepRow(db.ledger, round.id, 'seguranca');
      assert.equal(after.status, 'done');
      assert.equal(after.runId, runId);
      const qaAgain = await stepRow(db.ledger, round.id, 'qa');
      assert.equal(qaAgain.status, 'running');
      assert.equal(qaAgain.attempts, 1);
      assert.equal(qaAgain.detail.requeues, 1);
      assert.notEqual(qaAgain.unit, qa.unit, 'a new launch never reuses a unit or its result file');
      // Stopping the round stops the real examiner: the whole unit.
      await stopRound(db.ledger.pool, db.project);
      await gateway().tick();
      assert.ok(calls.some(call => call[0] === 'systemctl' && call[2] === 'stop' && call[3] === `${qaAgain.unit}.service`));
      assert.equal((await stepRow(db.ledger, round.id, 'qa')).outcome, 'ROUND_STOPPED');
      // While a promotion marker exists the driver launches nothing.
      const second = await startRound(db.ledger.pool, {projectId: db.project, principal: db.owner});
      await writeFile(roundPromotionMarker(area), '{}');
      const before = calls.length;
      await gateway().tick();
      assert.equal(calls.filter((call, index) => index >= before && call[0] === 'systemd-run').length, 0);
      await rm(roundPromotionMarker(area));
      assert.deepEqual(await pauseRoundsForPromotion(db.ledger.pool), [second.id]);
      assert.equal((await roundRow(db.ledger, second.id)).pause_reason, 'PROMOCAO');
      assert.deepEqual(await runningRoundSteps(db.ledger.pool), []);
      // A subsequent promotion (after a prior failed one left PROMOCAO behind) recovers it when includeAllPromotionPaused is set,
      // unless the project's active context is paused by the owner.
      const ctx = await db.ledger.createContext(db.owner, db.project, randomUUID());
      await db.ledger.pool.query('UPDATE ac_contexts SET paused=true WHERE id=$1', [ctx]);
      const heldByPause = await resumeRoundsAfterPromotion(db.ledger.pool, [], {includeAllPromotionPaused: true});
      assert.deepEqual(heldByPause, {resumed: [], keptPaused: [second.id]});
      assert.equal((await roundRow(db.ledger, second.id)).status, 'paused');
      await db.ledger.pool.query('UPDATE ac_contexts SET paused=false WHERE id=$1', [ctx]);
      const recovered = await resumeRoundsAfterPromotion(db.ledger.pool, [], {includeAllPromotionPaused: true});
      assert.deepEqual(recovered, {resumed: [second.id], keptPaused: []});
      assert.equal((await roundRow(db.ledger, second.id)).status, 'active');
      assert.ok((await readdir(join(area, 'verificacoes', db.project, 'rodadas', round.id))).length >= 3);
    } finally {
      await rm(area, {recursive: true, force: true});
      await db.close();
    }
  });

test('design waits while corrections are pending, needs its URL, can be forced or skipped (the round then ends incomplete)', {skip: !url, timeout: 60000}, async () => {
  const db = await database('roundd');
  try {
    const round = await startRound(db.ledger.pool, {projectId: db.project, principal: db.owner});
    const h = harness(db.ledger.pool);
    await h.driver.tick();
    while (h.live.length) await h.finish(h.live[0]!.module);
    assert.equal((await roundRow(db.ledger, round.id)).phase, 'correcoes');
    for (let tick = 0; tick < 3; tick += 1) await h.driver.tick();
    assert.equal(h.launches.filter(step => step.module === 'design').length, 0, 'no design while corrections wait for approval');
    await resumeRound(db.ledger.pool, db.project, {forceDesign: true});
    await h.driver.tick();
    const row = await roundRow(db.ledger, round.id);
    assert.equal(row.phase, 'design');
    assert.equal(row.pause_reason, 'URL_DESIGN');
    assert.ok(h.notices.some(item => item.localId.endsWith('-url-design')));
    assert.ok((await roundSteps(db.ledger.pool, round.id)).filter(step => step.phase === 'correcoes').every(step => step.status === 'skipped' && step.outcome === 'DESIGN_FORCADO'));
    // The owner finishes without module 10 (the conversation command): a summary, and the round is incomplete.
    assert.match(await roundConversationReply(db.ledger.pool, {projectId: db.project, principal: db.owner, action: {action: 'retomar', withoutDesign: true}}), /sem o design/);
    await h.driver.tick();
    const closed = await roundRow(db.ledger, round.id);
    assert.equal(closed.status, 'incomplete');
    assert.equal((await stepRow(db.ledger, round.id, 'design', 'design')).outcome, 'SEM_DESIGN');
    assert.match(h.notices.find(item => item.localId.endsWith('-fim'))!.text, /módulo 10 \(design\).*SEM_DESIGN/u);
  } finally {
    await db.close();
  }
});

test('correction ceiling: confirmed first, probable only under the ceiling; with auto-approve the owner is asked before the rest',
  {skip: !url, timeout: 60000}, async () => {
    const db = await database('roundcap');
    try {
      const round = await startRound(db.ledger.pool, {projectId: db.project, principal: db.owner, designUrl: 'https://app.local/'});
      const h = harness(db.ledger.pool);
      h.setPolicy({limit: 2, autoApprove: true});
      h.findings.seguranca = {confirmado: 1, provavel: 1};
      h.findings.qa = {provavel: 3};
      h.findings.design = {};
      await h.driver.tick();
      while (h.live.length) await h.finish(h.live[0]!.module);
      const total = h.notices.find(item => item.localId.endsWith('-correcoes-total'))!.text;
      assert.match(total, /1 achado\(s\) confirmado\(s\) e 4 provável\(is\).*4 provável\(is\) ficaram fora do teto de 2.*retomar rodada com prováveis/su);
      assert.deepEqual(h.requests.map(step => [step.module, step.detail.probableBudget]), [['seguranca', 0]], 'only the confirmed one goes');
      assert.equal((await stepRow(db.ledger, round.id, 'qa', 'correcoes')).outcome, 'PROVAVEIS_RETIDOS');
      h.states['fix-seguranca'] = 'concluida';
      await h.driver.tick();
      const paused = await roundRow(db.ledger, round.id);
      assert.equal(paused.pause_reason, 'PROVAVEIS');
      assert.ok(h.notices.some(item => item.localId.endsWith('-provaveis')));
      await resumeRound(db.ledger.pool, db.project, {withProbable: true});
      await h.driver.tick();
      await h.driver.tick();
      assert.deepEqual(h.requests.slice(1).map(step => [step.module, step.detail.probableBudget]), [['seguranca', 1], ['qa', 3]]);
      // Without auto-approve, probable ones fill the ceiling and the rest stays out without a question.
      const other = await database('roundcap2');
      try {
        await startRound(other.ledger.pool, {projectId: other.project, principal: other.owner});
        const k = harness(other.ledger.pool);
        k.setPolicy({limit: 2, autoApprove: false});
        k.findings.seguranca = {confirmado: 1, provavel: 1};
        k.findings.qa = {provavel: 3};
        await k.driver.tick();
        while (k.live.length) await k.finish(k.live[0]!.module);
        assert.deepEqual(k.requests.map(step => [step.module, step.detail.probableBudget]), [['seguranca', 1]]);
        assert.doesNotMatch(k.notices.find(item => item.localId.endsWith('-correcoes-total'))!.text, /retomar rodada com prováveis/u);
      } finally {
        await other.close();
      }
    } finally {
      await db.close();
    }
  });

test('standalone CLIs refuse a module whose round step is open; the round child passes only from its unit; CLI and conversation',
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
      assert.match(await roundConversationReply(db.ledger.pool, {projectId: db.project, principal: db.owner, action: 'iniciar', head: async () => 'b'.repeat(40)}), /iniciada/);
      assert.match(await roundConversationReply(db.ledger.pool, {projectId: db.project, principal: db.owner, action: 'iniciar'}), /Já há uma rodada/);
      assert.match(await roundConversationReply(db.ledger.pool, {projectId: db.project, principal: db.owner, action: 'status'}), /módulo 1 \(segurança\): na fila/);
      const round = (await latestRound(db.ledger.pool, db.project))!;
      assert.equal(round.baseCommit, 'b'.repeat(40), 'the conversation start records the base commit');
      await assert.rejects(runPersonalModuleCli('banco', [file, db.project], {}), refused('VERIFY_ROUND_OWNS_MODULE'));
      await assert.rejects(assertRoundAllowsModule(db.ledger.pool, db.project, 'verify', ''), refused('VERIFY_ROUND_OWNS_MODULE'));
      // Module 10 has no step yet: the round does not own it.
      await assertRoundAllowsModule(db.ledger.pool, db.project, 'design', '');
      // A finished step frees its module.
      await db.ledger.pool.query("UPDATE ac_verification_round_steps SET status='done',finished_at=clock_timestamp() WHERE round_id=$1 AND module='arquitetura'", [round.id]);
      await assertRoundAllowsModule(db.ledger.pool, db.project, 'arquitetura', '');
      const outside = () => ({cgroup: '0::/user.slice/user-1000.slice/app.slice/terminal.service\n', ancestors: [4000, 1]});
      const inside = () => ({cgroup: `0::/user.slice/user-1000.slice/user@1000.service/app.slice/ac-rodada-x-banco.service\n`, ancestors: [5000]});
      await assert.rejects(assertRoundAllowsModule(db.ledger.pool, db.project, 'banco', round.id, outside), refused('VERIFY_ROUND_STEP_NOT_RUNNING'));
      await db.ledger.pool.query("UPDATE ac_verification_round_steps SET status='running',unit='ac-rodada-x-banco' WHERE round_id=$1 AND module='banco'", [round.id]);
      await assert.rejects(assertRoundAllowsModule(db.ledger.pool, db.project, 'banco', round.id, outside), refused('VERIFY_ROUND_STEP_NOT_RUNNING'),
        'copying AC_VERIFICATION_ROUND is not enough');
      await assertRoundAllowsModule(db.ledger.pool, db.project, 'banco', round.id, inside);
      await db.ledger.pool.query("UPDATE ac_verification_round_steps SET unit=NULL,pid=4000 WHERE round_id=$1 AND module='banco'", [round.id]);
      await assertRoundAllowsModule(db.ledger.pool, db.project, 'banco', round.id, outside);
      assert.match((await runPersonalRoundCli([file, 'round', 'status'])).join('\n'), /módulo 5 \(banco\): em andamento/);
      assert.match((await runPersonalRoundCli([file, db.project, 'parar'])).join('\n'), /parada/);
      await assertRoundAllowsModule(db.ledger.pool, db.project, 'banco', '');
      await assert.rejects(assertRoundAllowsModule(db.ledger.pool, db.project, 'banco', round.id, inside), refused('VERIFY_ROUND_STEP_NOT_RUNNING'));
      await assert.rejects(stopRound(db.ledger.pool, db.project), refused('ROUND_NOT_OPEN'));
      assert.match((await runPersonalRoundCli([file, db.project, 'iniciar', '--url-design', 'https://app.local/'])).join('\n'), /iniciada/);
      // A round of a project the installation no longer has, or an archived one, is skipped.
      const h = harness(db.ledger.pool, {projectIds: () => []});
      await h.driver.tick();
      assert.equal(h.launches.length, 0);
      await db.ledger.pool.query('UPDATE ac_projects SET archived_at=clock_timestamp() WHERE id=$1', [db.project]);
      const k = harness(db.ledger.pool);
      await k.driver.tick();
      assert.equal(k.launches.length, 0);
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
    const rows = (await db.ledger.pool.query('SELECT role,text FROM ac_personal_messages WHERE context_id=$1', [contextId])).rows;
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

test('when all enabled non-Gemini exam accounts are exhausted until a future reset, steps wait until MIN(exhausted_until) instead of relaunching every 15 minutes, and wake early if released',
  {skip: !url, timeout: 60000}, async () => {
    const db = await database('roundqwait');
    try {
      const round = await startRound(db.ledger.pool, {projectId: db.project, principal: db.owner});
      const baseNow = new Date('2026-12-01T12:00:00Z');
      const resetSoon = new Date('2026-12-01T16:00:00Z');
      const resetLater = new Date('2026-12-06T04:05:00Z');
      const acc1 = randomUUID(), acc2 = randomUUID(), accGemini = randomUUID();
      await db.ledger.pool.query(`INSERT INTO ac_accounts(id,owner_id,provider,label,resource_identity,mode,eligibility,eligibility_source,enabled,max_concurrent,exhausted_until)
        VALUES ($1,$4,'claude','Ajust','ajust-id','synthetic','documented_supported','test',true,1,$5),
               ($2,$4,'codex','Codex','codex-id','synthetic','documented_supported','test',true,1,$6),
               ($3,$4,'gemini','Gemini','gemini-id','synthetic','documented_supported','test',true,1,NULL)`,
        [acc1, acc2, accGemini, db.owner, resetSoon.toISOString(), resetLater.toISOString()]);
      await db.ledger.pool.query(`INSERT INTO ac_account_access(account_id,project_id) VALUES ($1,$4),($2,$4),($3,$4)`,
        [acc1, acc2, accGemini, db.project]);
      let clock = baseNow.getTime();
      const h = harness(db.ledger.pool, {now: () => new Date(clock)});
      // Even though Gemini is available (it is excluded from exams), both exam accounts are exhausted: zero launches.
      await h.driver.tick();
      assert.equal(h.launches.length, 0, 'must not spawn Docker/CLI when every enabled non-Gemini exam account is exhausted');
      const waited = await stepRow(db.ledger, round.id, 'seguranca');
      assert.equal(waited.status, 'pending');
      assert.equal(waited.notBefore?.toISOString(), resetSoon.toISOString());
      // Advancing 15 minutes (or 2 hours) still triggers zero launches before resetSoon.
      clock += 2 * 60 * 60_000;
      await h.driver.tick();
      assert.equal(h.launches.length, 0, 'no 15-minute retry storm while all exam accounts remain exhausted');
      // Releasing an exam account early wakes the round immediately on the next tick.
      await db.ledger.pool.query('UPDATE ac_accounts SET exhausted_until=NULL WHERE id=$1', [acc1]);
      await h.driver.tick();
      assert.ok(h.launches.length > 0, 'releasing an exam account wakes pending steps immediately');
    } finally {
      await db.close();
    }
  });

test('roundDriverDeps.requestCorrections groups same-file findings across >20 IDs capped at 5, isolates invalid files, and keeps dependencias separate',
  {skip: !url, timeout: 60000}, async () => {
    const db = await database('roundbatch');
    const area = await realpath(await mkdtemp(join(tmpdir(), 'ac-round-batch-')));
    try {
      const data = join(area, 'data'), repo = join(area, 'repo'), installPath = join(area, 'installation.json');
      await mkdir(data, {mode: 0o700});
      await mkdir(join(repo, 'src'), {recursive: true});
      await db.ledger.pool.query("UPDATE ac_installation_activation SET mode='personal' WHERE id=1");
      await db.ledger.pool.query('INSERT INTO ac_project_repositories(project_id,repo) VALUES($1,$2)', [db.project, repo]);
      const mainContext = await db.ledger.createContext(db.owner, db.project, randomUUID());
      const exam = await db.ledger.ensureExamContext(db.owner, db.project, 'qa');
      const qaAuth = await db.ledger.acquire(db.owner, exam.contextId, randomUUID(), 'round-batch-qa', 60);
      const intent = await acceptSecurityVerification(db.ledger, db.owner, qaAuth, {projectId: db.project, commit: 'c'.repeat(40), policyRevision: 1});
      await releasePersonalVerifyLease(db.ledger, qaAuth);
      const runId = randomUUID();
      const profileId = randomUUID();
      await db.ledger.pool.query(
        `INSERT INTO ac_verify_runs(id,project_id,context_id,intent_id,principal_id,commit_id,status,report_dir,module)
         VALUES($1,$2,$3,$4,$5,$6,'done','20261202-130000-qa','qa')`,
        [runId, db.project, exam.contextId, intent.id, db.owner, 'c'.repeat(40)],
      );
      // Create 24 findings:
      // - src/shared.ts: ACH-001, ACH-022, ACH-023 (spans across the old 20-ID slice!)
      // - src/heavy.ts: 7 findings ACH-002..ACH-008 -> must split [5, 2]
      // - src/other-01.ts..src/other-13.ts: 13 findings ACH-009..ACH-021
      // - src/removed.ts: ACH-024 (covered in DB, missing on disk -> refused without fracturing other files)
      const filesToCreate = [
        'src/shared.ts',
        'src/heavy.ts',
        ...Array.from({length: 13}, (_, index) => `src/other-${String(index + 1).padStart(2, '0')}.ts`),
      ];
      for (const rel of filesToCreate) await writeFile(join(repo, rel), `export const file = ${JSON.stringify(rel)};\n`);
      for (const rel of [...filesToCreate, 'src/removed.ts']) {
        await db.ledger.pool.query(
          `INSERT INTO ac_verify_coverage(run_id,file,examiner_provider,examiner_model,profile_id,checklist)
           VALUES($1,$2,'bancada','bancada',$3,'["QA-1"]'::jsonb)`,
          [runId, rel, profileId],
        );
      }
      const entries: [string, string][] = [
        ['ACH-001', 'src/shared.ts'],
        ...Array.from({length: 7}, (_, index) => [`ACH-${String(index + 2).padStart(3, '0')}`, 'src/heavy.ts'] as [string, string]),
        ...Array.from({length: 13}, (_, index) => [`ACH-${String(index + 9).padStart(3, '0')}`, `src/other-${String(index + 1).padStart(2, '0')}.ts`] as [string, string]),
        ['ACH-022', 'src/shared.ts'],
        ['ACH-023', 'src/shared.ts'],
        ['ACH-024', 'src/removed.ts'],
      ];
      for (const [index, [id, rel]] of entries.entries()) {
        await db.ledger.pool.query(
          `INSERT INTO ac_verify_findings(run_id,achado_id,status,severity,file,line,payload,examiner_profile_id)
           VALUES($1,$2,'confirmado','media',$3,$4,$5::jsonb,$6)`,
          [runId, id, rel, index + 1, JSON.stringify({title: `Achado ${id}`, snippet: 'x'}), profileId],
        );
      }
      const config: Installation = {
        schemaVersion: 1, mode: 'administration-only', activation: 'personal', databaseUrl: db.url,
        dataDirectory: data, project: {id: db.project, label: 'round', repo, owner: db.owner}, projects: [],
        http: {listen: '127.0.0.1', port: 8765, publicOrigin: 'http://127.0.0.1:8765'},
      } as unknown as Installation;
      const deps = roundDriverDeps(config, db.ledger, installPath);
      const round = await startRound(db.ledger.pool, {projectId: db.project, principal: db.owner});
      const result = await deps.requestCorrections(round, {
        module: 'qa',
        phase: 'correcoes',
        detail: {sourceRunId: runId},
      } as unknown as RoundStep);
      assert.deepEqual(result.refused, [{id: 'ACH-024', code: 'VERIFY_PATH_FORBIDDEN'}]);
      assert.equal(result.findingIds.length, 23);
      // 1 batch for src/shared.ts (3 findings) + 2 batches for src/heavy.ts (5 + 2) + 13 batches for src/other-* = 16 requests
      assert.equal(result.messageLocalIds.length, 16);
      const remediations = (await db.ledger.pool.query<{finding_ids: string[]; write_paths: string[]}>(
        'SELECT finding_ids, write_paths FROM ac_verify_remediations WHERE run_id=$1 ORDER BY finding_ids',
        [runId],
      )).rows;
      const sharedBatch = remediations.filter(row => row.write_paths.includes('src/shared.ts'));
      assert.deepEqual(sharedBatch.map(row => row.finding_ids), [['ACH-001', 'ACH-022', 'ACH-023']]);
      const heavyBatches = remediations.filter(row => row.write_paths.includes('src/heavy.ts'));
      assert.deepEqual(heavyBatches.map(row => row.finding_ids), [
        ['ACH-002', 'ACH-003', 'ACH-004', 'ACH-005', 'ACH-006'],
        ['ACH-007', 'ACH-008'],
      ]);
      const mainMessages = (await db.ledger.pool.query<{text: string}>(
        'SELECT text FROM ac_personal_messages WHERE context_id=$1 AND local_id = ANY($2::text[])',
        [mainContext, result.messageLocalIds],
      )).rows;
      assert.equal(mainMessages.length, 16);
      assert.ok(mainMessages.every(m => m.text.includes('Regra de plano: agrupe todos os achados listados para o mesmo arquivo em uma única tarefa')));

      // dependencias keeps separateByFinding = true (1 request per finding even on the same manifest file).
      const depExam = await db.ledger.ensureExamContext(db.owner, db.project, 'dependencias');
      const depAuth = await db.ledger.acquire(db.owner, depExam.contextId, randomUUID(), 'round-batch-dep', 60);
      const depIntent = await acceptSecurityVerification(db.ledger, db.owner, depAuth, {projectId: db.project, commit: 'c'.repeat(40), policyRevision: 1});
      await releasePersonalVerifyLease(db.ledger, depAuth);
      const depRunId = randomUUID();
      await writeFile(join(repo, 'package.json'), '{"name":"round-batch"}\n');
      await db.ledger.pool.query(
        `INSERT INTO ac_verify_runs(id,project_id,context_id,intent_id,principal_id,commit_id,status,report_dir,module)
         VALUES($1,$2,$3,$4,$5,$6,'done','20261202-130500-dependencias','dependencias')`,
        [depRunId, db.project, depExam.contextId, depIntent.id, db.owner, 'c'.repeat(40)],
      );
      await db.ledger.pool.query(
        `INSERT INTO ac_verify_coverage(run_id,file,examiner_provider,examiner_model,profile_id,checklist)
         VALUES($1,'package.json','bancada','bancada',$2,'["DEP-1"]'::jsonb)`,
        [depRunId, profileId],
      );
      for (const id of ['ACH-001', 'ACH-002', 'ACH-003']) {
        await db.ledger.pool.query(
          `INSERT INTO ac_verify_findings(run_id,achado_id,status,severity,file,line,payload,examiner_profile_id)
           VALUES($1,$2,'confirmado','alta','package.json',1,$3::jsonb,$4)`,
          [depRunId, id, JSON.stringify({title: `Dep ${id}`, snippet: 'pkg'}), profileId],
        );
      }
      const depResult = await deps.requestCorrections(round, {
        module: 'dependencias',
        phase: 'correcoes',
        detail: {sourceRunId: depRunId},
      } as unknown as RoundStep);
      assert.equal(depResult.refused.length, 0);
      assert.equal(depResult.messageLocalIds.length, 3);
      const depRemediations = (await db.ledger.pool.query<{finding_ids: string[]}>(
        'SELECT finding_ids FROM ac_verify_remediations WHERE run_id=$1 ORDER BY finding_ids',
        [depRunId],
      )).rows;
      assert.deepEqual(depRemediations.map(row => row.finding_ids), [['ACH-001'], ['ACH-002'], ['ACH-003']]);
    } finally {
      await rm(area, {recursive: true, force: true});
      await db.close();
    }
  });
