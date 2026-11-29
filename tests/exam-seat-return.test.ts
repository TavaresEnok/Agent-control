import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Refusal} from '../src/contracts.ts';
import {examineFunctionalModule, examJobExited, type ModuleExamSeat} from '../src/module-exam.ts';
import {createModuleExamReservations} from '../src/module-exam-native.ts';
import {EXAM_SEAT_LIMIT_RETRY_MS, examAccountResetAt, examSeatKey, examSeatSkips, type ResolvedExamSeat, type ResolvedExamTeam} from '../src/exam-team.ts';
import {qaStaticFinding, reviewFixtureVerdict} from './fixtures/module-exam-review.ts';

const MIN = 60 * 1000;
const fakeNow = (start = Date.UTC(2026, 10, 29, 12)) => {
  let at = start;
  return {now: () => at, advance: (ms: number) => { at += ms; }};
};
const body = 'export const v = 1;\nexport function f() { return v; }\n';
const seatOf = (provider: string, model: string, accountId = randomUUID()): ModuleExamSeat =>
  ({provider, model, accountId, profileId: randomUUID(), grantId: randomUUID()});

test('vaga fora por limite: volta depois de 15 minutos sem horário; login falho fica fora até o fim', () => {
  const clock = fakeNow();
  const skips = examSeatSkips(clock.now);
  assert.equal(skips.take('titular', 'PROVIDER_USAGE_LIMIT', null), clock.now() + EXAM_SEAT_LIMIT_RETRY_MS);
  assert.equal(skips.has('titular'), true);
  clock.advance(14 * MIN);
  assert.equal(skips.has('titular'), true);
  clock.advance(1 * MIN);
  assert.equal(skips.has('titular'), false, 'volta depois do intervalo');
  // Limite de novo: sai por mais um intervalo.
  skips.take('titular', 'PROVIDER_USAGE_LIMIT', null);
  assert.equal(skips.has('titular'), true);
  clock.advance(15 * MIN);
  assert.equal(skips.has('titular'), false);
  // Horário passado não vale: 15 minutos.
  skips.take('titular', 'PROVIDER_USAGE_LIMIT', clock.now() - MIN);
  clock.advance(15 * MIN);
  assert.equal(skips.has('titular'), false);
  // Falha de login: fora até o fim, mesmo depois de uma espera de cota.
  for (const code of ['EXAM_LOGIN_STALE', 'PROVIDER_AUTH_FAILED']) {
    assert.equal(skips.take(code, code), Infinity);
    clock.advance(24 * 60 * MIN);
    skips.clearLimits();
    assert.equal(skips.has(code), true, code);
  }
  skips.take('quota', 'PROVIDER_USAGE_LIMIT');
  skips.clearLimits();
  assert.equal(skips.has('quota'), false, 'a espera de cota devolve só as vagas tiradas por limite');
});

test('horário de liberação conhecido é respeitado, antes e depois dos 15 minutos', () => {
  const clock = fakeNow();
  const skips = examSeatSkips(clock.now);
  const reset = clock.now() + 2 * 60 * MIN;
  assert.equal(skips.take('titular', 'PROVIDER_USAGE_LIMIT', reset), reset);
  clock.advance(30 * MIN);
  assert.equal(skips.has('titular'), true, 'não volta antes da liberação');
  clock.advance(90 * MIN);
  assert.equal(skips.has('titular'), false, 'volta na liberação');
  const early = clock.now() + 5 * MIN;
  skips.take('outra', 'PROVIDER_USAGE_LIMIT', early);
  clock.advance(5 * MIN);
  assert.equal(skips.has('outra'), false, 'liberação antes de 15 minutos também vale');
});

test('examinador da equipe (nativo): limite tira a vaga até a liberação gravada, login fica fora, e a nota diz quando volta', async () => {
  const clock = fakeNow();
  const titularAccount = randomUUID(), maxAccount = randomUUID();
  let exhaustedUntil: Date | null = new Date(clock.now() + 40 * MIN);
  const pool = {query: async (text: string, values?: unknown[]) => {
    assert.match(text, /exhausted_until/);
    assert.deepEqual(values, [titularAccount]);
    return {rows: [{until: exhaustedUntil}], rowCount: 1};
  }};
  const seat = (accountId: string, label: string, provider: 'claude' | 'codex', model: string): ResolvedExamSeat =>
    ({provider, model, effort: 'medium', accountId, label, ref: label});
  const team: ResolvedExamTeam = {module: 'qa', concurrency: 1, skipped: [], confirmer: [],
    examiner: [seat(titularAccount, 'chatgpt', 'codex', 'gpt-6.2-sol'), seat(maxAccount, 'max', 'claude', 'claude-sonnet-5-5')]};
  const texts: string[] = [];
  const reservations = createModuleExamReservations({ledger: {pool} as never, principal: 'o', authority: {contextId: randomUUID(), epoch: 1} as never,
    intentId: randomUUID(), module: 'qa', supportedSeats: new Map(), team, onSeatSkip: text => texts.push(text),
    capacityWait: {enabled: true, deadlineAt: clock.now() + 6 * 60 * MIN, now: clock.now}});
  const titular = {...seatOf('codex', 'gpt-6.2-sol', titularAccount)};
  assert.equal(await reservations.examinerFallback!(titular, 'PROVIDER_USAGE_LIMIT'), true, 'a Max segue');
  assert.equal(texts.at(-1), `codex gpt-6.2-sol em chatgpt: PROVIDER_USAGE_LIMIT, volta a ser tentada às ${new Date(clock.now() + 40 * MIN).toISOString().slice(0, 16)}Z`);
  // Sem horário gravado: 15 minutos.
  exhaustedUntil = null;
  clock.advance(41 * MIN);
  await reservations.examinerFallback!(titular, 'PROVIDER_USAGE_LIMIT');
  assert.ok(texts.at(-1)!.endsWith(`às ${new Date(clock.now() + 15 * MIN).toISOString().slice(0, 16)}Z`));
  // A espera de cota da equipe vai até a primeira vaga que volta por cota; login vencido não conta.
  assert.equal(reservations.examinerQuotaBack!(), clock.now() + 15 * MIN);
  // A Max também sem cota: nenhuma vaga livre agora; depois da espera de cota as duas voltam.
  assert.equal(await reservations.examinerFallback!(seatOf('claude', 'claude-sonnet-5-5', maxAccount), 'EXAM_LOGIN_STALE'), false);
  assert.equal(reservations.examinerQuotaBack!(), clock.now() + 15 * MIN);
  reservations.resetExaminerSkips!();
  assert.equal(reservations.examinerQuotaBack!(), null);
  // A Max com login vencido fica fora; o titular volta.
  assert.equal(await reservations.examinerFallback!(seatOf('claude', 'claude-sonnet-5-5', maxAccount), 'EXAM_LOGIN_STALE'), true);
  assert.equal(texts.at(-1), 'claude claude-sonnet-5-5 em max: EXAM_LOGIN_STALE');
});

test('limite → reserva → titular volta depois do intervalo → limite de novo → reserva de novo, sem perder arquivo', async () => {
  const clock = fakeNow();
  const titular = seatOf('codex', 'gpt-6.2-sol'), reserve = seatOf('claude', 'claude-sonnet-5-5');
  const skips = examSeatSkips(clock.now);
  const used: string[] = [];
  let titularCalls = 0;
  const result = await examineFunctionalModule({module: 'qa', intentId: randomUUID(), findings: [], commit: 'a'.repeat(40), scope: false,
    map: {files: [0, 1, 2, 3].map(n => ({file: `src/m${n}.ts`, code: body, reason: null})), routes: []},
    now: clock.now,
    // A ordem da cadeia: o titular primeiro, sempre que a vaga dele estiver livre.
    reserve: async () => ({...(skips.has(examSeatKey(titular)) ? reserve : titular), grantId: randomUUID()}),
    release: async () => {},
    examinerFallback: async (seat, code) => {
      skips.take(examSeatKey(seat), code, null);
      return !skips.has(examSeatKey(reserve));
    },
    resetExaminerSkips: () => skips.clearLimits(),
    worker: {run: async call => {
      const task = JSON.parse(call.task);
      used.push(`${call.provider}:${task.file}`);
      // Cada exame leva 20 minutos no relógio falso: a vaga tirada (15 minutos) volta antes do arquivo seguinte.
      clock.advance(20 * MIN);
      if (call.provider === 'codex' && ++titularCalls % 2 === 1) throw examJobExited(new Refusal('PROVIDER_USAGE_LIMIT'));
      return JSON.stringify({kind: 'exame', binding: task.binding, filesRead: [task.file], checklist: ['qa'], routesReviewed: [], findings: []});
    }},
  });
  assert.equal(result.stopped, null);
  assert.deepEqual(used, ['codex:src/m0.ts', 'claude:src/m0.ts', 'codex:src/m1.ts', 'codex:src/m2.ts', 'claude:src/m2.ts', 'codex:src/m3.ts']);
  assert.ok(result.coverage.every(row => row.status === 'lido'), 'nenhum arquivo perdido');
  assert.ok(result.notes.some(note => note.includes('fora por um intervalo: PROVIDER_USAGE_LIMIT') && note.includes('A reserva seguinte examina')));
  assert.ok(result.notes.some(note => note.includes('voltou ao exame depois do limite de cota')));
});

test('falha de login do examinador: a vaga fica fora até o fim, e a nota diz isso', async () => {
  const clock = fakeNow();
  const titular = seatOf('codex', 'gpt-6.2-sol'), reserve = seatOf('claude', 'claude-sonnet-5-5');
  const skips = examSeatSkips(clock.now);
  const used: string[] = [];
  const result = await examineFunctionalModule({module: 'qa', intentId: randomUUID(), findings: [], commit: 'a'.repeat(40), scope: false,
    map: {files: [0, 1, 2].map(n => ({file: `src/m${n}.ts`, code: body, reason: null})), routes: []},
    now: clock.now,
    reserve: async () => ({...(skips.has(examSeatKey(titular)) ? reserve : titular), grantId: randomUUID()}),
    release: async () => {},
    examinerFallback: async (seat, code) => { skips.take(examSeatKey(seat), code); return true; },
    worker: {run: async call => {
      const task = JSON.parse(call.task);
      used.push(call.provider);
      clock.advance(60 * MIN);
      if (call.provider === 'codex') throw examJobExited(new Refusal('EXAM_LOGIN_STALE'));
      return JSON.stringify({kind: 'exame', binding: task.binding, filesRead: [task.file], checklist: ['qa'], routesReviewed: [], findings: []});
    }},
  });
  assert.deepEqual(used, ['codex', 'claude', 'claude', 'claude']);
  assert.ok(result.notes.some(note => note.includes('fora deste exame até o fim: EXAM_LOGIN_STALE')));
  assert.ok(!result.notes.some(note => note.includes('voltou ao exame')));
});

test('confirmador da equipe sem cota: fica fora até a liberação conhecida e volta a ser tentado primeiro depois dela', async () => {
  const clock = fakeNow();
  const skipped = 'test.skip("valida pedidos", () => {})';
  const code = "import express from 'express'; const app = express(); app.get(\"/x\", h);\n" + skipped + ';';
  const files = [0, 1, 2].map(n => `src/routes${n}.ts`);
  const examiner = seatOf('claude', 'claude-sonnet-5-5');
  const sol = seatOf('codex', 'gpt-6.2-sol'), opus = seatOf('claude', 'claude-opus-5-5');
  const reset = clock.now() + 2 * 60 * MIN;
  const reviewers: string[] = [];
  let solCalls = 0;
  const result = await examineFunctionalModule({module: 'qa', intentId: randomUUID(), commit: 'a'.repeat(40), reviewTriage: false,
    findings: files.map(file => qaStaticFinding(file, 2, skipped + ';')),
    map: {files: files.map(file => ({file, code, reason: null})), routes: []}, sameProviderConfirmer: true,
    now: clock.now, seatResetAt: async accountId => { assert.equal(accountId, sol.accountId); return reset; },
    reserve: async (purpose, _avoid, target) => {
      if (purpose === 'examiner') return {...examiner, grantId: randomUUID()};
      return target?.skip?.some(item => item.accountId === sol.accountId) ? {...opus, grantId: randomUUID()} : {...sol, grantId: randomUUID()};
    },
    release: async () => {},
    worker: {run: async call => {
      const task = JSON.parse(call.task);
      if (task.checklist) return JSON.stringify({kind: 'exame', binding: task.binding, filesRead: [task.file], checklist: ['qa'], routesReviewed: [], findings: []});
      reviewers.push(call.provider);
      // Cada confirmação leva uma hora no relógio falso.
      clock.advance(60 * MIN);
      if (call.provider === 'codex' && ++solCalls === 1) throw examJobExited(new Refusal('PROVIDER_USAGE_LIMIT'));
      return JSON.stringify(reviewFixtureVerdict(task, skipped));
    }},
  });
  // Sol esgota (t=1h, liberação às 2h): Opus confirma (t=2h); na liberação o Sol volta a ser tentado primeiro.
  assert.deepEqual(reviewers, ['codex', 'claude', 'codex', 'codex']);
  assert.ok(result.findings.every(finding => finding.status === 'confirmado'));
  assert.ok(result.notes.some(note => note.includes('Confirmador Codex (gpt-6.2-sol) fora por um intervalo: PROVIDER_USAGE_LIMIT')));
});

test('liberação da conta: lida de exhausted_until, nula quando não há', async () => {
  const at = new Date(Date.UTC(2026, 10, 29, 15));
  const ledger = (until: unknown) => ({pool: {query: async () => ({rows: until === undefined ? [] : [{until}]})}}) as never;
  assert.equal(await examAccountResetAt(ledger(at), 'a'), at.getTime());
  assert.equal(await examAccountResetAt(ledger(null), 'a'), null);
  assert.equal(await examAccountResetAt(ledger(undefined), 'a'), null);
});
