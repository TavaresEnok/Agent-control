import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {Refusal} from '../src/contracts.ts';
import {InstallationObject} from '../src/installation.ts';
import {codexAccessExpiresAt, codexExamLoginStale} from '../src/exam-login.ts';
import {moduleExamCodexBody} from '../src/module-exam-codex.ts';
import {codexExamTokenNotices} from '../src/personal-health.ts';
import {loadSpecialistExamPlan} from '../src/exam-provider.ts';
import {examineFunctionalModule, examJobExited, type ModuleExamSeat} from '../src/module-exam.ts';
import {
  BUILT_IN_EXAM_TEAM, EXAM_SEAT_LIMIT_RETRY_MS, examSeatSkips, EXAM_TEAM_MODULES, ExamTeam, builtInExamTeamActive, examTeamEntry, examTeamSeats, reserveExamTeamSeat,
  resolveExamTeam, type ExamTeamAccount, type ResolvedExamSeat,
} from '../src/exam-team.ts';
import {qaStaticFinding, reviewFixtureVerdict, skipQuestion} from './fixtures/module-exam-review.ts';

const ajust = randomUUID(), codex = randomUUID(), max = randomUUID();
const accounts: ExamTeamAccount[] = [
  {id: ajust, label: 'ajust', provider: 'claude', enabled: true},
  {id: codex, label: 'chatgpt', provider: 'codex', enabled: true},
  {id: max, label: 'max', provider: 'claude', enabled: true},
];
const roles = {accountRoles: {claude: 'ajust', codex: 'chatgpt', reserva: 'max'}};
const caps = {accountCaps: {
  '@claude': {models: ['claude-sonnet-5-5'], maxEffort: 'high' as const},
  '@codex': {models: ['gpt-6.2-sol'], maxEffort: 'medium' as const},
  '@reserva': {models: ['claude-opus-5-5', 'claude-sonnet-5-5'], maxEffort: 'medium' as const},
}};
const live = {...roles, ...caps};
const short = (seats: readonly ResolvedExamSeat[]) => seats.map(item => `${item.model} ${item.effort} ${item.label}`);

test('sem accountRoles completos e sem examTeam: nenhum módulo muda (comportamento de hoje)', () => {
  for (const settings of [undefined, {}, {accountRoles: {claude: 'ajust', codex: 'chatgpt'}}, {accountRoles: {claude: 'ajust', reserva: 'max'}}]) {
    assert.equal(builtInExamTeamActive(settings), false);
    for (const module of EXAM_TEAM_MODULES) assert.equal(examTeamEntry(module, settings), null, module);
  }
  assert.equal(builtInExamTeamActive(roles), true);
  for (const module of EXAM_TEAM_MODULES) assert.deepEqual(examTeamEntry(module, roles), BUILT_IN_EXAM_TEAM[module]);
});

test('equipe embutida: examinador, reservas, confirmador e reservas de cada módulo, nos tetos das contas', () => {
  const team = (module: typeof EXAM_TEAM_MODULES[number]) => resolveExamTeam(module, live, accounts)!;
  const seg = team('seguranca');
  assert.deepEqual(short(seg.examiner), ['claude-sonnet-5-5 medium ajust', 'claude-sonnet-5-5 medium max']);
  assert.deepEqual(short(seg.confirmer), ['gpt-6.2-sol medium chatgpt', 'claude-opus-5-5 medium max']);
  for (const module of ['banco', 'conformidade'] as const) {
    assert.deepEqual(short(team(module).examiner), ['claude-sonnet-5-5 medium ajust', 'claude-sonnet-5-5 medium max'], module);
    assert.deepEqual(short(team(module).confirmer), ['gpt-6.2-sol medium chatgpt', 'claude-opus-5-5 medium max'], module);
  }
  for (const module of ['qa', 'arquitetura', 'dependencias', 'prontidao', 'desempenho', 'documentacao'] as const) {
    assert.deepEqual(short(team(module).examiner), ['gpt-6.2-sol medium chatgpt', 'claude-sonnet-5-5 medium max'], module);
    assert.deepEqual(short(team(module).confirmer), ['claude-sonnet-5-5 medium ajust', 'claude-opus-5-5 medium max'], module);
  }
  const design = team('design');
  assert.deepEqual(short(design.examiner), ['claude-opus-5-5 medium max']);
  assert.deepEqual(short(design.confirmer), ['claude-opus-5-5 medium max']);
  // Gemini fica inerte, pulado e relatado; um trabalhador por módulo.
  for (const module of EXAM_TEAM_MODULES) {
    const resolved = team(module);
    assert.equal(resolved.concurrency, 1, module);
    if (module !== 'design') assert.ok(resolved.skipped.some(item => item.provider === 'gemini' && item.reason === 'EXAM_TEAM_GEMINI_UNSUPPORTED'), module);
    const [examiner] = resolved.examiner, [confirmer] = resolved.confirmer;
    // A segunda opinião é de outra conta e de outra família quando o par titular está disponível.
    if (module !== 'design') assert.ok(examiner!.accountId !== confirmer!.accountId && examiner!.provider !== confirmer!.provider, module);
  }
});

test('tetos das contas valem: assento acima do teto é pulado com o motivo, nunca rodado', () => {
  const tight = {...roles, accountCaps: {'@claude': {models: ['claude-opus-5-5']}, '@reserva': {models: ['claude-sonnet-5-5'], maxEffort: 'medium' as const}}};
  const seg = resolveExamTeam('seguranca', tight, accounts)!;
  assert.deepEqual(short(seg.examiner), ['claude-sonnet-5-5 medium max']);
  assert.ok(seg.skipped.some(item => item.model === 'claude-sonnet-5-5' && item.account === '@claude' && item.reason === 'EXAM_TEAM_ACCOUNT_CAP_EXCEEDED'));
  assert.ok(seg.skipped.some(item => item.model === 'claude-opus-5-5' && item.reason === 'EXAM_TEAM_ACCOUNT_CAP_EXCEEDED'));
  assert.deepEqual(short(seg.confirmer), ['gpt-6.2-sol medium chatgpt']);
  // Conta desligada, de outro provedor ou papel sem mapa também são pulados.
  const disabled = accounts.map(row => row.id === codex ? {...row, enabled: false} : row);
  assert.ok(resolveExamTeam('qa', live, disabled)!.skipped.some(item => item.provider === 'codex' && item.reason === 'EXAM_TEAM_ACCOUNT_UNAVAILABLE'));
  const wrong = resolveExamTeam('qa', {...live, examTeam: {qa: {examiner: {provider: 'codex', model: 'gpt-6.2-sol', effort: 'medium', account: '@claude'},
    reserves: [], confirmerReserves: []}}}, accounts)!;
  assert.deepEqual(wrong.examiner, []);
  assert.equal(wrong.skipped[0]!.reason, 'EXAM_TEAM_ACCOUNT_PROVIDER_MISMATCH');
});

test('examTeam explícito: esquema estrito, confirmador distinto, módulo 1 só Claude, design só Opus', () => {
  const sonnet = {provider: 'claude', model: 'claude-sonnet-5-5', effort: 'high', account: '@claude'} as const;
  const sol = {provider: 'codex', model: 'gpt-6.2-sol', effort: 'medium', account: '@codex'} as const;
  assert.ok(ExamTeam.safeParse({banco: {examiner: sonnet, confirmer: sol}}).success);
  const issue = (value: unknown) => ExamTeam.safeParse(value).error?.issues.map(item => item.message);
  assert.deepEqual(issue({banco: {examiner: sonnet, confirmer: {...sonnet, model: 'claude-opus-5-5', account: '@reserva'}}}), ['EXAM_TEAM_CONFIRMER_NOT_DISTINCT']);
  assert.deepEqual(issue({banco: {examiner: sonnet, confirmer: {...sol, account: '@claude'}}}), ['EXAM_TEAM_CONFIRMER_NOT_DISTINCT']);
  assert.deepEqual(issue({seguranca: {examiner: sol, confirmer: sonnet}}), ['EXAM_TEAM_PROVIDER_UNSUPPORTED']);
  assert.deepEqual(issue({design: {examiner: sonnet}}), ['EXAM_TEAM_DESIGN_MODEL_UNSUPPORTED']);
  assert.ok(issue({modulo11: {examiner: sonnet}}));
  assert.ok(issue({qa: {examiner: {...sol, effort: 'xhigh'}}}));
  assert.ok(issue({qa: {examiner: sol, concurrency: 9}}));
  // A instalação aceita a chave e recusa o que o esquema recusa.
  const field = InstallationObject.shape.examTeam;
  assert.ok(field.safeParse(undefined).success);
  assert.ok(field.safeParse({qa: {examiner: sol, confirmer: sonnet, concurrency: 2}}).success);
  assert.equal(field.safeParse({qa: {examiner: sol, confirmer: {...sol, account: '@reserva'}}}).success, false);
  // A entrada explícita vale só para o seu módulo; os outros seguem a equipe embutida.
  const settings = {...live, examTeam: {qa: {examiner: sol, reserves: [], confirmer: sonnet, confirmerReserves: [], concurrency: 2}}};
  assert.equal(resolveExamTeam('qa', settings, accounts)!.concurrency, 2);
  assert.equal(resolveExamTeam('arquitetura', settings, accounts)!.concurrency, 1);
});

test('perfis a preparar: cada assento resolvido uma vez, sem Gemini', () => {
  const seats = examTeamSeats(live, accounts);
  assert.deepEqual(seats.map(item => `${item.model} ${item.effort} ${item.label}`).sort(), [
    'claude-opus-5-5 medium max', 'claude-sonnet-5-5 medium ajust', 'claude-sonnet-5-5 medium max',
    'gpt-6.2-sol medium chatgpt',
  ]);
  assert.deepEqual(examTeamSeats(undefined, accounts), []);
});

function fakeReservation(options: {profiles: {id: string; provider: string; model: string; effort: string; account_id: string}[];
  exhausted?: Set<string>; busy?: Set<string>}) {
  const requests: Record<string, unknown>[] = [], released: string[] = [];
  const pool = {query: async (text: string) => {
    if (text.includes('ac_policy_revisions')) return {rows: [{snapshot: {roles: {specialist: {regular: options.profiles.map(row => row.id), emergency: []}}}}]};
    if (text.includes('FROM ac_profiles')) return {rows: options.profiles};
    return {rows: [], rowCount: 0};
  }};
  const capacity = {reserveWithSeat: async (_principal: string, request: Record<string, unknown>) => {
    requests.push(request);
    const profile = options.profiles.find(row => row.id === request.requiredProfileId)!;
    if (options.exhausted?.has(profile.account_id)) throw new Refusal('NO_ELIGIBLE_CAPACITY', 409);
    return {provider: profile.provider, model: profile.model, grant: {id: randomUUID(), account_id: profile.account_id, profile_id: profile.id}};
  }};
  return {pool, capacity, requests, released};
}

const resolved = (provider: 'claude' | 'codex', model: string, effort: 'medium' | 'high', accountId: string, label: string): ResolvedExamSeat =>
  ({provider, model, effort, accountId, label, ref: label});

test('reserva da equipe: anda na ordem quando a conta titular está esgotada, pula o que o exame tirou e a conta do examinador', async () => {
  const profiles = [
    {id: randomUUID(), provider: 'codex', model: 'gpt-6.2-sol', effort: 'medium', account_id: codex},
    {id: randomUUID(), provider: 'claude', model: 'claude-sonnet-5-5', effort: 'medium', account_id: max},
    {id: randomUUID(), provider: 'claude', model: 'claude-sonnet-5-5', effort: 'high', account_id: ajust},
  ];
  const chain = [resolved('codex', 'gpt-6.2-sol', 'medium', codex, 'chatgpt'), resolved('claude', 'claude-sonnet-5-5', 'medium', max, 'max')];
  const run = async (fake: ReturnType<typeof fakeReservation>, extra: Partial<Parameters<typeof reserveExamTeamSeat>[0]> = {}) => {
    const skips: string[] = [];
    const seat = await reserveExamTeamSeat({capacity: fake.capacity as never, ledger: {pool: fake.pool} as never, principal: 'o',
      authority: {contextId: randomUUID(), epoch: 1} as never, intentId: randomUUID(), chain, supported: () => true,
      unavailableCode: 'MODULE_EXAM_EXAMINER_UNAVAILABLE', releaseGrant: async id => { fake.released.push(id); },
      onSkip: (item, reason) => skips.push(`${item.label}:${reason}`), ...extra});
    return {seat, skips};
  };
  const first = await run(fakeReservation({profiles}));
  assert.equal(first.seat.accountId, codex);
  assert.deepEqual(first.skips, []);
  const exhausted = fakeReservation({profiles, exhausted: new Set([codex])});
  const second = await run(exhausted);
  assert.equal(second.seat.accountId, max);
  assert.deepEqual(second.skips, ['chatgpt:NO_ELIGIBLE_CAPACITY']);
  // Cada pedido exige o perfil exato, a conta e o provedor do assento.
  assert.deepEqual(exhausted.requests.map(request => [request.provider, request.allowedAccounts, request.requiredProfileId]),
    [['codex', [codex], profiles[0]!.id], ['claude', [max], profiles[1]!.id]]);
  const avoided = await run(fakeReservation({profiles}), {avoidAccountIds: [codex]});
  assert.equal(avoided.seat.accountId, max);
  assert.deepEqual(avoided.skips, ['chatgpt:EXAM_TEAM_SAME_ACCOUNT']);
  await assert.rejects(run(fakeReservation({profiles}), {skip: () => true}), (error: Refusal) => error.code === 'EXAM_TEAM_SEATS_SKIPPED');
  await assert.rejects(run(fakeReservation({profiles: []})), (error: Refusal) => error.code === 'MODULE_EXAM_EXAMINER_UNAVAILABLE');
  const noRuntime = await run(fakeReservation({profiles}), {supported: provider => provider === 'claude'});
  assert.deepEqual(noRuntime.skips, ['chatgpt:EXAM_TEAM_RUNTIME_UNAVAILABLE']);
  const notAllowed = await run(fakeReservation({profiles}), {allowedAccountIds: [max]});
  assert.deepEqual(notAllowed.skips, ['chatgpt:PROJECT_ACCOUNTS_UNAVAILABLE']);
});

test('confirmação sem vaga em outra conta: a conta do examinador confirma em sessão nova, com outro perfil, só como último recurso', async () => {
  const examinerProfile = randomUUID();
  const profiles = [
    {id: randomUUID(), provider: 'codex', model: 'gpt-6.2-sol', effort: 'medium', account_id: codex},
    {id: randomUUID(), provider: 'claude', model: 'claude-opus-5-5', effort: 'medium', account_id: max},
    {id: examinerProfile, provider: 'claude', model: 'claude-sonnet-5-5', effort: 'medium', account_id: max},
  ];
  const run = async (fake: ReturnType<typeof fakeReservation>, chain: ResolvedExamSeat[], extra: Partial<Parameters<typeof reserveExamTeamSeat>[0]> = {}) => {
    const skips: string[] = [];
    const seat = await reserveExamTeamSeat({capacity: fake.capacity as never, ledger: {pool: fake.pool} as never, principal: 'o',
      authority: {contextId: randomUUID(), epoch: 1} as never, intentId: randomUUID(), chain, supported: () => true,
      unavailableCode: 'MODULE_EXAM_REVIEWER_UNAVAILABLE', releaseGrant: async id => { fake.released.push(id); },
      onSkip: (item, reason) => skips.push(`${item.label}:${reason}`), avoidAccountIds: [max], avoidProfileIds: [examinerProfile], ...extra});
    return {seat, skips};
  };
  const opusMax = resolved('claude', 'claude-opus-5-5', 'medium', max, 'max-opus');
  const sonnetMax = resolved('claude', 'claude-sonnet-5-5', 'medium', max, 'max-sonnet');
  const sol = resolved('codex', 'gpt-6.2-sol', 'medium', codex, 'chatgpt');
  // (a) Outra conta esgotada: a Max, que examinou, confirma com outro perfil.
  const a = await run(fakeReservation({profiles, exhausted: new Set([codex])}), [sol, opusMax], {sameAccountLastResort: true});
  assert.equal(a.seat.accountId, max);
  assert.equal(a.seat.profileId, profiles[1]!.id);
  assert.deepEqual(a.skips, ['chatgpt:NO_ELIGIBLE_CAPACITY', 'max-opus:EXAM_TEAM_SAME_ACCOUNT']);
  // (b) O perfil do examinador continua proibido, mesmo como último recurso.
  await assert.rejects(run(fakeReservation({profiles, exhausted: new Set([codex])}), [sol, sonnetMax], {sameAccountLastResort: true}),
    (error: Refusal) => error.code === 'MODULE_EXAM_REVIEWER_UNAVAILABLE');
  // (c) Sem a opção, recusa como antes.
  await assert.rejects(run(fakeReservation({profiles, exhausted: new Set([codex])}), [sol, opusMax]),
    (error: Refusal) => error.code === 'MODULE_EXAM_REVIEWER_UNAVAILABLE');
  // (d) Outra conta com cota vem antes da mesma conta, mesmo depois dela na cadeia.
  const d = await run(fakeReservation({profiles}), [opusMax, sol], {sameAccountLastResort: true});
  assert.equal(d.seat.accountId, codex);
  assert.deepEqual(d.skips, ['max-opus:EXAM_TEAM_SAME_ACCOUNT']);
});

const body = 'export const v = 1;\nexport function f() { return v; }\n';
const seatOf = (provider: string, model: string, accountId = randomUUID()): ModuleExamSeat =>
  ({provider, model, accountId, profileId: randomUUID(), grantId: randomUUID()});

test('examinador sem cota ou com login vencido: a reserva seguinte examina os mesmos arquivos, e o exame relata', async () => {
  for (const code of ['PROVIDER_USAGE_LIMIT', 'EXAM_LOGIN_STALE', 'PROVIDER_AUTH_FAILED', 'MODULE_EXAM_TIMEOUT']) {
    const titular = seatOf('codex', 'gpt-6.2-sol'), reserve = seatOf('claude', 'claude-sonnet-5-5');
    const taken = new Set<string>();
    const used: string[] = [];
    let concurrent = 0, peak = 0;
    const result = await examineFunctionalModule({module: 'qa', intentId: randomUUID(), findings: [], commit: 'a'.repeat(40), scope: false,
      map: {files: [0, 1, 2].map(n => ({file: `src/m${n}.ts`, code: body, reason: null})), routes: []},
      reserve: async () => {
        if (!taken.has(titular.accountId)) return {...titular, grantId: randomUUID()};
        return {...reserve, grantId: randomUUID()};
      },
      release: async () => {},
      examinerFallback: (seat, failure) => { assert.equal(failure, code); taken.add(seat.accountId); return true; },
      seatSkips: () => [`codex gpt-6.2-sol em chatgpt: ${code}`],
      worker: {run: async call => {
        concurrent++; peak = Math.max(peak, concurrent);
        await new Promise(done => setTimeout(done, 2));
        concurrent--;
        used.push(call.provider);
        if (call.provider === 'codex') throw examJobExited(new Refusal(code));
        const task = JSON.parse(call.task);
        return JSON.stringify({kind: 'exame', binding: task.binding, filesRead: [task.file], checklist: ['qa'], routesReviewed: [], findings: []});
      }},
    });
    assert.equal(result.stopped, null, code);
    assert.ok(result.coverage.every(row => row.status === 'lido' && row.examiner?.provider === 'claude'), code);
    assert.deepEqual(used, ['codex', 'claude', 'claude', 'claude'], code);
    assert.equal(peak, 1, 'um trabalhador por módulo');
    assert.ok(result.notes.some(note => note.includes('A reserva seguinte examina') && note.includes(code)), code);
    assert.ok(result.notes.some(note => note.startsWith('Vaga da equipe de exame passada: codex gpt-6.2-sol')), code);
  }
});

test('sem reserva sobrando, a falha do examinador fica com o próprio código', async () => {
  const titular = seatOf('codex', 'gpt-6.2-sol');
  const result = await examineFunctionalModule({module: 'qa', intentId: randomUUID(), findings: [], commit: 'a'.repeat(40), scope: false,
    map: {files: [{file: 'src/m.ts', code: body, reason: null}], routes: []},
    reserve: async () => ({...titular, grantId: randomUUID()}), release: async () => {},
    examinerFallback: () => false,
    worker: {run: async () => { throw examJobExited(new Refusal('PROVIDER_USAGE_LIMIT')); }},
  });
  assert.equal(result.stopped, 'PROVIDER_USAGE_LIMIT');
});

test('confirmador da equipe: outra conta do mesmo provedor vale (reserva), sem cota passa à seguinte, mesmo perfil nunca', async () => {
  const skipped = 'test.skip("valida pedidos", () => {})';
  const code = "import express from 'express'; const app = express(); app.get(\"/x\", h);\n" + skipped + ';';
  const finding = qaStaticFinding('src/routes.ts', 2, skipped + ';');
  const examiner = seatOf('claude', 'claude-sonnet-5-5');
  const sol = seatOf('codex', 'gpt-6.2-sol'), opus = seatOf('claude', 'claude-opus-5-5');
  const reviewers: string[] = [];
  const result = await examineFunctionalModule({module: 'qa', intentId: randomUUID(), findings: [finding], commit: 'a'.repeat(40),
    map: {files: [{file: 'src/routes.ts', code, reason: null}], routes: []}, sameProviderConfirmer: true,
    reserve: async (purpose, _avoid, target) => {
      if (purpose === 'examiner') return {...examiner, grantId: randomUUID()};
      return target?.skip?.some(item => item.accountId === sol.accountId) ? {...opus, grantId: randomUUID()} : {...sol, grantId: randomUUID()};
    },
    release: async () => {},
    worker: {run: async call => {
      const task = JSON.parse(call.task);
      if (task.checklist) return JSON.stringify({kind: 'exame', binding: task.binding, filesRead: [task.file], checklist: ['qa'], routesReviewed: [], findings: []});
      reviewers.push(call.provider);
      if (call.provider === 'codex') throw examJobExited(new Refusal('PROVIDER_USAGE_LIMIT'));
      return JSON.stringify(reviewFixtureVerdict(task, skipped));
    }},
  });
  assert.deepEqual(reviewers, ['codex', 'claude']);
  assert.equal(result.findings[0]!.status, 'confirmado');
  assert.equal(result.findings[0]!.verifier?.profileId, opus.profileId);
  assert.ok(result.notes.some(note => note.includes('A reserva seguinte confirma')));
  // Mesmo perfil do examinador: nunca confirma, mesmo em modo equipe.
  const same = await examineFunctionalModule({module: 'qa', intentId: randomUUID(), findings: [finding], commit: 'a'.repeat(40),
    map: {files: [{file: 'src/routes.ts', code, reason: null}], routes: []}, sameProviderConfirmer: true,
    reserve: async () => ({...examiner, grantId: randomUUID()}),
    release: async () => {},
    worker: {run: async call => {
      const task = JSON.parse(call.task);
      return JSON.stringify({kind: 'exame', binding: task.binding, filesRead: [task.file], checklist: ['qa'], routesReviewed: [], findings: []});
    }},
  });
  assert.equal(same.findings[0]!.failure, 'MODULE_EXAM_PROVIDER_NOT_DISTINCT');
  // Último recurso em modo equipe: a conta do examinador confirma em sessão nova, com outro perfil.
  const lastResort = await examineFunctionalModule({module: 'qa', intentId: randomUUID(), findings: [finding], commit: 'a'.repeat(40),
    map: {files: [{file: 'src/routes.ts', code, reason: null}], routes: []}, sameProviderConfirmer: true,
    reserve: async purpose => purpose === 'examiner' ? {...examiner, grantId: randomUUID()}
      : {...opus, accountId: examiner.accountId, grantId: randomUUID()},
    release: async () => {},
    worker: {run: async call => {
      const task = JSON.parse(call.task);
      if (task.checklist) return JSON.stringify({kind: 'exame', binding: task.binding, filesRead: [task.file], checklist: ['qa'], routesReviewed: [], findings: []});
      return JSON.stringify(reviewFixtureVerdict(task, skipped));
    }},
  });
  assert.equal(lastResort.findings[0]!.status, 'confirmado');
  assert.equal(lastResort.findings[0]!.verifier?.accountId, examiner.accountId);
  // Sem modo equipe, o mesmo provedor continua recusado, como antes.
  const legacy = await examineFunctionalModule({module: 'qa', intentId: randomUUID(), findings: [finding], commit: 'a'.repeat(40),
    map: {files: [{file: 'src/routes.ts', code, reason: null}], routes: []},
    reserve: async purpose => purpose === 'examiner' ? {...examiner, grantId: randomUUID()} : {...opus, grantId: randomUUID()},
    release: async () => {},
    worker: {run: async call => {
      const task = JSON.parse(call.task);
      return JSON.stringify({kind: 'exame', binding: task.binding, filesRead: [task.file], checklist: ['qa'], routesReviewed: [], findings: []});
    }},
  });
  assert.equal(legacy.findings[0]!.failure, 'MODULE_EXAM_PROVIDER_NOT_DISTINCT');
  void skipQuestion;
});

test('resposta do Codex no exame: análise estrita, sem cerca dupla, sem chave repetida, sem texto fora do JSON', async () => {
  const titular = seatOf('codex', 'gpt-6.2-sol');
  for (const answer of [
    (task: {binding: string; file: string}) => `Aqui está: ${JSON.stringify({kind: 'exame', binding: task.binding, filesRead: [task.file], checklist: ['qa'], findings: []})}`,
    (task: {binding: string; file: string}) => `{"kind":"exame","kind":"exame","binding":"${task.binding}","filesRead":["${task.file}"],"checklist":["qa"],"findings":[]}`,
    (task: {binding: string; file: string}) => JSON.stringify({kind: 'exame', binding: task.binding, filesRead: [task.file], checklist: ['qa'], findings: [], extra: 1}),
  ]) {
    const result = await examineFunctionalModule({module: 'qa', intentId: randomUUID(), findings: [], commit: 'a'.repeat(40), scope: false,
      map: {files: [{file: 'src/m.ts', code: body, reason: null}], routes: []},
      reserve: async () => ({...titular, grantId: randomUUID()}), release: async () => {},
      worker: {run: async call => answer(JSON.parse(call.task))},
    });
    assert.equal(result.coverage[0]!.status, 'nao_julgado');
  }
});

test('Codex no exame: login só leitura e nunca renovado, sem ferramentas, sem guardar a conversa', async () => {
  const jwt = (exp: number) => ['e30', Buffer.from(JSON.stringify({exp})).toString('base64url'), 'sig'].join('.');
  const now = Date.now();
  assert.equal(codexAccessExpiresAt(jwt(1_900_000_000)), 1_900_000_000_000);
  assert.equal(codexExamLoginStale(jwt(Math.floor(now / 1000) + 60), now, 120_000), true);
  assert.equal(codexExamLoginStale(jwt(Math.floor(now / 1000) + 3600), now, 120_000), false);
  // Sem `exp` legível a chamada decide (401 vira PROVIDER_AUTH_FAILED e a reserva assume).
  assert.equal(codexExamLoginStale('tok', now, 120_000), false);
  const request = moduleExamCodexBody('gpt-6.2-sol', 'medium', 'pedido');
  assert.deepEqual([request.tools, request.tool_choice, request.parallel_tool_calls, request.store], [[], 'none', false, false]);
  const supervisor = await readFile(new URL('../src/native-execution-supervisor.ts', import.meta.url), 'utf8');
  // Só o auth.json, montado só leitura, entra no contêiner do exame; o diretório da conta e o checkout ficam fora.
  assert.match(supervisor, /if\(provider==='codex'\)workerMounts\.push\(\{source:join\(accountRoot,'\.codex','auth\.json'\),destination:'\/account\/\.codex\/auth\.json',writable:false\}\);/);
  assert.match(supervisor, /workerMounts=workerMounts\.filter\(m=>m\.destination!=='\/account'&&m\.destination!=='\/work'/);
  assert.match(supervisor, /codexExamLoginStale\(codexLogin\.accessToken,Date\.now\(\),input\.timeoutMs\)\)throw new Refusal\('EXAM_LOGIN_STALE'\)/);
  const worker = await readFile(new URL('../src/module-exam-worker.ts', import.meta.url), 'utf8');
  const codexBranch = worker.slice(worker.indexOf("if (input.provider === 'codex')"), worker.indexOf("} else if (input.provider === 'grok')"));
  assert.match(codexBranch, /codexExamLoginStale/);
  // Nenhuma cópia nem escrita do login no ramo Codex: o token é lido do mount e usado em memória.
  assert.doesNotMatch(codexBranch, /writeFile|copyFile|mkdtemp|refresh/);
});

test('regras do esquema: segurança, banco e LGPD nunca abaixo de medium; módulo 1 só Sonnet 5.5, medium ou acima no ajust; contas resolvidas distintas', () => {
  const issue = (value: unknown) => ExamTeam.safeParse(value).error?.issues.map(item => item.message);
  const sonnet = (effort: 'low' | 'medium' | 'high', account = '@claude') => ({provider: 'claude', model: 'claude-sonnet-5-5', effort, account}) as const;
  const sol = {provider: 'codex', model: 'gpt-6.2-sol', effort: 'medium', account: '@codex'} as const;
  for (const module of ['banco', 'conformidade']) {
    assert.deepEqual(issue({[module]: {examiner: sonnet('low'), confirmer: sol}}), ['EXAM_TEAM_EFFORT_TOO_LOW'], module);
    assert.deepEqual(issue({[module]: {examiner: sonnet('medium'), confirmer: {...sol, effort: 'low'}}}), ['EXAM_TEAM_EFFORT_TOO_LOW'], module);
  }
  assert.equal(ExamTeam.safeParse({qa: {examiner: {...sol, effort: 'low'}, confirmer: sonnet('high')}}).success, true);
  assert.ok(ExamTeam.safeParse({seguranca: {examiner: sonnet('medium'), confirmer: sol}}).success);
  assert.deepEqual(issue({seguranca: {examiner: sonnet('low'), confirmer: sol}}), ['EXAM_TEAM_EFFORT_TOO_LOW']);
  assert.deepEqual(issue({seguranca: {examiner: {...sonnet('high'), model: 'claude-opus-5-5'}, confirmer: sol}}), ['EXAM_TEAM_SECURITY_EXAMINER_UNSUPPORTED']);
  assert.ok(ExamTeam.safeParse({seguranca: {examiner: sonnet('high'), reserves: [sonnet('medium', '@reserva')], confirmer: sol}}).success);
  // Sem `confirmer`, a primeira reserva é a titular e precisa ser distinta.
  assert.deepEqual(issue({banco: {examiner: sonnet('medium'), confirmerReserves: [{...sonnet('high'), model: 'claude-opus-5-5', account: '@reserva'}]}}), ['EXAM_TEAM_CONFIRMER_NOT_DISTINCT']);
  // Uma reserva do confirmador que é o próprio examinador nunca é segunda opinião.
  assert.deepEqual(issue({banco: {examiner: sonnet('medium'), confirmer: sol, confirmerReserves: [sonnet('medium')]}}), ['EXAM_TEAM_CONFIRMER_NOT_DISTINCT']);
  // Apelido e label diferentes que nomeiam a mesma conta: a comparação é na conta resolvida.
  const team = {banco: {examiner: sonnet('medium'), reserves: [], confirmer: sol, confirmerReserves: [sonnet('medium', 'ajust')]}};
  assert.ok(ExamTeam.safeParse(team).success);
  assert.throws(() => resolveExamTeam('banco', {...live, examTeam: team}, accounts), (error: Refusal) => error.code === 'EXAM_TEAM_CONFIRMER_NOT_DISTINCT');
  // O módulo recusado não ganha perfis; os outros seguem.
  assert.ok(examTeamSeats({...live, examTeam: team}, accounts).length > 0);
});

test('aviso de login do Codex: só o exp do token é lido, avisa a menos de 24 h e nunca mostra o token', async () => {
  const jwt = (exp: number) => ['e30', Buffer.from(JSON.stringify({exp, segredo: 'nao-mostrar'})).toString('base64url'), 'assinatura-secreta'].join('.');
  const now = new Date('2026-11-29T12:00:00Z');
  const soon = randomUUID(), later = randomUUID(), broken = randomUUID(), claude = randomUUID();
  const files: Record<string, string> = {
    [soon]: JSON.stringify({tokens: {access_token: jwt(now.getTime() / 1000 + 5 * 3600)}}),
    [later]: JSON.stringify({tokens: {access_token: jwt(now.getTime() / 1000 + 48 * 3600)}}),
    [broken]: 'não é json',
  };
  const notices = await codexExamTokenNotices('/contas', [{id: soon, provider: 'codex'}, {id: later, provider: 'codex'},
    {id: broken, provider: 'codex'}, {id: claude, provider: 'claude'}], now, '/inst.json',
  async path => { const id = path.split('/')[2]!; if (!files[id]) throw new Error('ENOENT'); return files[id]!; });
  assert.deepEqual(notices.map(notice => notice.key), ['codex-exam-token:' + soon]);
  assert.match(notices[0]!.text, /vence em 5 h.*renove o login do Codex.*account-add \/inst\.json codex/);
  assert.doesNotMatch(JSON.stringify(notices), /assinatura-secreta|nao-mostrar|e30/);
});

test('perfis só da equipe ficam fora das escolhas genéricas do especialista', async () => {
  const [regular, teamOnly] = [randomUUID(), randomUUID()];
  const pool = {query: async (text: string) => text.includes('ac_policy_revisions')
    ? {rows: [{snapshot: {roles: {specialist: {regular: [regular], emergency: [teamOnly]}}, teamOnlyProfiles: [teamOnly]}}]}
    : {rows: [{id: regular, model: 'claude-sonnet-5-5', effort: 'high', provider: 'claude', account_id: ajust},
      {id: teamOnly, model: 'claude-opus-5-5', effort: 'medium', provider: 'claude', account_id: max}]}};
  const plan = await loadSpecialistExamPlan(pool, randomUUID());
  assert.deepEqual(plan.reviewerProfileIds, []);
  assert.equal(plan.examinerProfileId, regular);
  assert.deepEqual(plan.profiles.map(item => [item.id, item.teamOnly ?? false]), [[regular, false], [teamOnly, true]]);
});

test('amostra de achados de examinadores diferentes: o confirmador evita a conta e o perfil de todos', async () => {
  const skipped = 'test.skip("valida pedidos", () => {})';
  const files = ['src/a.test.ts', 'src/b.test.ts'];
  const examiners = files.map(() => seatOf('claude', 'claude-sonnet-5-5'));
  let examined = 0;
  const targets: unknown[] = [];
  const result = await examineFunctionalModule({module: 'qa', intentId: randomUUID(), commit: 'a'.repeat(40), sameProviderConfirmer: true,
    findings: files.map(file => qaStaticFinding(file, 1, skipped + ';')),
    map: {files: files.map(file => ({file, code: skipped + ';\n', reason: null})), routes: []},
    reserve: async (purpose, _avoid, target) => {
      if (purpose === 'examiner') return {...examiners[examined++ % 2]!, grantId: randomUUID()};
      targets.push(target);
      throw new Refusal('MODULE_EXAM_REVIEWER_UNAVAILABLE');
    },
    release: async () => {},
    worker: {run: async call => {
      const task = JSON.parse(call.task);
      return JSON.stringify({kind: 'exame', binding: task.binding, filesRead: [task.file], checklist: ['qa'], routesReviewed: [], findings: []});
    }},
  });
  assert.equal(result.coverage.filter(row => row.status === 'lido').length, 2);
  const sample = targets.find(target => ((target as {examiners?: unknown[]}).examiners?.length ?? 0) > 1) as {examiners: {accountId: string; profileId: string}[]};
  assert.ok(sample, 'nenhuma chamada de amostra');
  assert.deepEqual(sample.examiners.map(item => item.accountId).sort(), examiners.map(item => item.accountId).sort());
  assert.deepEqual(sample.examiners.map(item => item.profileId).sort(), examiners.map(item => item.profileId).sort());
});

test('titular sem cota com volta marcada e reserva com login recusado: o exame espera a volta do titular e continua', async () => {
  const titular = seatOf('codex', 'gpt-6.2-sol'), reserve = seatOf('claude', 'claude-sonnet-5-5');
  const out = new Map<string, number>(); // account -> back (Infinity: out until the end)
  const waits: {provider: string; accountId?: string}[] = [];
  let titularFailures = 1;
  const result = await examineFunctionalModule({module: 'qa', intentId: randomUUID(), findings: [], commit: 'a'.repeat(40), scope: false,
    map: {files: [{file: 'src/m.ts', code: body, reason: null}], routes: []},
    reserve: async () => {
      for (const seat of [titular, reserve]) if (!out.has(seat.accountId)) return {...seat, grantId: randomUUID()};
      throw new Refusal('EXAM_TEAM_SEATS_SKIPPED');
    },
    release: async () => {},
    examinerFallback: (seat, code) => {
      out.set(seat.accountId, code === 'PROVIDER_USAGE_LIMIT' ? 1_000 : Infinity);
      return [titular, reserve].some(item => !out.has(item.accountId));
    },
    examinerQuotaBack: () => { const backs = [...out.values()].filter(back => back !== Infinity); return backs.length ? Math.min(...backs) : null; },
    resetExaminerSkips: () => { for (const [id, back] of out) if (back !== Infinity) out.delete(id); },
    waitForClaudeQuota: async context => { waits.push(context); return true; },
    worker: {run: async call => {
      if (call.provider === 'codex' && titularFailures-- > 0) throw examJobExited(new Refusal('PROVIDER_USAGE_LIMIT'));
      if (call.provider === 'claude') throw examJobExited(new Refusal('PROVIDER_AUTH_FAILED'));
      const task = JSON.parse(call.task);
      return JSON.stringify({kind: 'exame', binding: task.binding, filesRead: [task.file], checklist: ['qa'], routesReviewed: [], findings: []});
    }},
  });
  // A última queda foi de login, mas o titular volta por cota: a espera não nomeia a conta do login recusado.
  assert.deepEqual(waits.map(item => [item.provider, item.accountId]), [['unknown', undefined]]);
  assert.equal(result.stopped, null);
  assert.ok(result.coverage.every(row => row.status === 'lido' && row.examiner?.provider === 'codex'));
});

test('espera de cota da equipe: só pela conta do provedor que esgotou, nunca um Claude por padrão', async () => {
  const titular = seatOf('codex', 'gpt-6.2-sol');
  let gone = false;
  const waits: {provider: string; accountId?: string}[] = [];
  const result = await examineFunctionalModule({module: 'qa', intentId: randomUUID(), findings: [], commit: 'a'.repeat(40), scope: false,
    map: {files: [{file: 'src/m.ts', code: body, reason: null}], routes: []},
    reserve: async () => { if (gone) throw new Refusal('EXAM_TEAM_SEATS_SKIPPED'); return {...titular, grantId: randomUUID()}; },
    release: async () => {},
    examinerFallback: () => { gone = true; return true; },
    waitForClaudeQuota: async context => { waits.push(context); return false; },
    worker: {run: async () => { throw examJobExited(new Refusal('PROVIDER_USAGE_LIMIT')); }},
  });
  // A equipe espera pela vaga que esgotou, de qualquer provedor: a espera nomeia a conta Codex, nunca um Claude padrão.
  assert.deepEqual(waits.map(item => [item.provider, item.accountId]), [['codex', titular.accountId]]);
  assert.equal(result.stopped, 'PROVIDER_USAGE_LIMIT');
  waits.length = 0;
  // Quando quem esgotou é Claude, a espera nomeia essa conta.
  const claudeSeat = seatOf('claude', 'claude-sonnet-5-5');
  gone = false;
  await examineFunctionalModule({module: 'qa', intentId: randomUUID(), findings: [], commit: 'a'.repeat(40), scope: false,
    map: {files: [{file: 'src/m.ts', code: body, reason: null}], routes: []},
    reserve: async () => { if (gone) throw new Refusal('EXAM_TEAM_SEATS_SKIPPED'); return {...claudeSeat, grantId: randomUUID()}; },
    release: async () => {},
    examinerFallback: () => { gone = true; return true; },
    waitForClaudeQuota: async context => { waits.push(context); return false; },
    worker: {run: async () => { throw examJobExited(new Refusal('PROVIDER_USAGE_LIMIT')); }},
  });
  assert.deepEqual(waits.map(item => [item.provider, item.accountId]), [['claude', claudeSeat.accountId]]);
});

test('módulo 1 no ajust por label ou id também só roda Sonnet 5.5, medium ou acima: a regra vale na conta resolvida', () => {
  const sol = {provider: 'codex', model: 'gpt-6.2-sol', effort: 'medium', account: '@codex'} as const;
  const issue = (value: unknown) => ExamTeam.safeParse(value).error?.issues.map(item => item.message);
  for (const account of ['ajust', ajust]) {
    const examiner = {provider: 'claude', model: 'claude-sonnet-5-5', effort: 'medium', account} as const;
    const examTeam = {seguranca: {examiner, reserves: [], confirmer: sol, confirmerReserves: []}};
    assert.equal(resolveExamTeam('seguranca', {...live, examTeam}, accounts)!.examiner[0]!.effort, 'medium');
    assert.deepEqual(issue({seguranca: {...examTeam.seguranca, examiner: {...examiner, model: 'claude-opus-5-5'}}}), ['EXAM_TEAM_SECURITY_EXAMINER_UNSUPPORTED']);
    assert.deepEqual(issue({seguranca: {...examTeam.seguranca, examiner: {...examiner, effort: 'low'}}}), ['EXAM_TEAM_EFFORT_TOO_LOW']);
  }
  // A equipe embutida: Sonnet 5.5 medium no ajust examina o módulo 1 e confirma os módulos do Codex.
  assert.equal(resolveExamTeam('seguranca', live, accounts)!.examiner[0]!.effort, 'medium');
  assert.equal(resolveExamTeam('qa', live, accounts)!.confirmer[0]!.effort, 'medium');
});

test('tempo esgotado tira a vaga por 15 minutos; login vencido ou recusado fica fora até o fim', () => {
  let now = 1_000_000;
  const skips = examSeatSkips(() => now);
  assert.equal(skips.take('tempo', 'MODULE_EXAM_TIMEOUT'), now + EXAM_SEAT_LIMIT_RETRY_MS);
  assert.equal(skips.take('login', 'EXAM_LOGIN_STALE'), Infinity);
  assert.equal(skips.take('auth', 'PROVIDER_AUTH_FAILED'), Infinity);
  now += EXAM_SEAT_LIMIT_RETRY_MS + 1;
  assert.equal(skips.has('tempo'), false);
  assert.equal(skips.has('login'), true);
  assert.equal(skips.has('auth'), true);
});
