// The host disk is not what this file proves: a fixed reading keeps a server disk near 95% from refusing these flows.
import {useFixedDisk} from './fixtures/fixed-disk.ts';
useFixedDisk();
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createPublicKey, generateKeyPairSync, randomUUID, sign, verify} from 'node:crypto';
import {chmod, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {Capacity, CapacityPolicy} from '../src/capacity.ts';
import {canonical, Refusal} from '../src/contracts.ts';
import {Ledger} from '../src/ledger.ts';
import {beginPersonalVerification, resolvePersonalVerification as resolveVerification} from '../src/verify-command.ts';
import {isolatedDatabase} from './fixtures/isolated-database.ts';
import {createModuleExamFixture} from './fixtures/module-exam-native.ts';
import {applyPersonalCombo} from '../src/personal-combos.ts';
import {loadExamTeam} from '../src/exam-team.ts';
import {createModuleExamReservations} from '../src/module-exam-native.ts';
import type {Command} from '../src/contracts.ts';

// The fixtures pin a made-up image ID: the exam's dependency check gets a Docker that has it, instead of the host's.
const fixtureDocker = async () => '';
const resolvePersonalVerification: typeof resolveVerification = (argv, deps) => resolveVerification(argv, {docker: fixtureDocker, ...deps});

const exec = promisify(execFile);
const databaseUrl = process.env.AC_TEST_DATABASE_URL;
const roles = ['manager', 'programmer', 'reviewer', 'qa', 'specialist', 'judge'] as const;

type LaunchRecord = {
  phase: 'map' | 'exam' | 'confirm';
  task: string;
  grantId: string;
  sessionId: string;
  accountId: string;
  profileId: string;
  model: string;
  effort: string;
  role: string;
};

async function initRepo(root: string): Promise<string> {
  const repo = join(root, 'repo');
  await mkdir(join(repo, 'src'), {recursive: true});
  await writeFile(join(repo, 'src', 'app.ts'), "export function route() { return '/admin'; }\n");
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'verify',
    GIT_AUTHOR_EMAIL: 'verify@example.com',
    GIT_COMMITTER_NAME: 'verify',
    GIT_COMMITTER_EMAIL: 'verify@example.com',
  };
  await exec('git', ['init'], {cwd: repo, env});
  await exec('git', ['add', '.'], {cwd: repo, env});
  await exec('git', ['-c', 'user.email=verify@example.com', '-c', 'user.name=verify', 'commit', '-m', 'init'], {cwd: repo, env});
  return repo;
}

async function setupEnvironment(label: string, settings: Record<string, unknown> = {}) {
  assert.ok(databaseUrl);
  const database = await isolatedDatabase(databaseUrl, label);
  const db = new Ledger(database.url);
  const root = await mkdtemp(join(tmpdir(), `ac-${label}-`));
  const dataDirectory = join(root, 'data');
  const databasesDirectory = join(dataDirectory, 'verify-db', '20261120-000000');
  await mkdir(databasesDirectory, {recursive: true, mode: 0o700});
    // A published stamp has its manifest; the exam confirms it after claiming the stamp.
    await writeFile(join(databasesDirectory, 'manifest.json'), '{}\n');
  await writeFile(join(dataDirectory, 'verify-image.json'), JSON.stringify({image: `sha256:${'ab'.repeat(32)}`}), {mode: 0o600});
  await writeFile(
    join(dataDirectory, 'verify-db', 'current.json'),
    JSON.stringify({directory: databasesDirectory, fetchedAt: new Date().toISOString(), manifestSha256: 'c'.repeat(64)}),
    {mode: 0o600},
  );
  await db.migrate();
  const principal = `${label}-owner`;
  const projectId = randomUUID();
  const capacity = new Capacity(db);
  await db.pool.query('INSERT INTO ac_projects VALUES($1,$2)', [projectId, `Project ${label}`]);
  await db.pool.query("INSERT INTO ac_memberships VALUES($1,$2,'owner')", [projectId, principal]);
  await db.pool.query('INSERT INTO ac_control_admins VALUES($1)', [principal]);
  await db.pool.query("UPDATE ac_installation_activation SET mode='personal' WHERE id=1");
  await capacity.configure(principal, {programmingLimit: 6, evaluationLimit: 6});
  const repo = await initRepo(root);
  const commit = (await exec('git', ['rev-parse', 'HEAD'], {cwd: repo})).stdout.trim();
  const installationPath = join(root, 'installation.json');
  await writeFile(
    installationPath,
    JSON.stringify({
      schemaVersion: 1,
      mode: 'administration-only',
      activation: 'personal', isolation:'strict',
      databaseUrl: database.url,
      dataDirectory,
      project: {id: projectId, label: `Project ${label}`, repo, owner: principal},
      http: {listen: '127.0.0.1', port: 18425, publicOrigin: 'http://127.0.0.1:18425'},
      ...settings,
    }),
    {mode: 0o600},
  );
  await chmod(installationPath, 0o600);
  return {
    db,
    capacity,
    principal,
    projectId,
    repo,
    commit,
    dataDirectory,
    databasesDirectory,
    installationPath,
    async close() {
      await db.close();
      await database.close();
      await rm(root, {recursive: true, force: true});
    },
  };
}

type FixtureRequest = {jobId: string; intentId: string; grantId: string; sessionId: string};

const RECEIPT_DOMAIN = 'agent-control:native-execution-receipt:v1\n';
const executorKeys = generateKeyPairSync('ed25519');
const executorPublicKey = createPublicKey(executorKeys.privateKey);
const strangerKeys = generateKeyPairSync('ed25519');

const signReceiptPayload = (payload: unknown, key = executorKeys.privateKey) =>
  sign(null, Buffer.from(RECEIPT_DOMAIN + canonical(payload)), key).toString('hex');

/** Same contract as NativeExecutionSupervisor.receiptSignedByThisExecutor, over the fixture key. */
function fixtureVouches(receipt: unknown): boolean {
  const saved = receipt as {payload?: unknown; signature?: unknown} | undefined;
  return Boolean(saved?.payload)
    && typeof saved?.signature === 'string'
    && /^[a-f0-9]{128}$/.test(saved.signature)
    && verify(null, Buffer.from(RECEIPT_DOMAIN + canonical(saved.payload)), executorPublicKey, Buffer.from(saved.signature, 'hex'));
}

/** Terminal receipt in the shape the signed native execution contract emits for a started, successful job. */
async function terminalReceipt(db: Ledger, authority: unknown, request: FixtureRequest, over: Record<string, unknown> = {}) {
  const row = (await db.pool.query<{account_id: string; profile_id: string}>(
    'SELECT account_id::text AS account_id, profile_id::text AS profile_id FROM ac_capacity_grants WHERE id=$1',
    [request.grantId],
  )).rows[0]!;
  const payload = {
      schemaVersion: 1,
      accountId: row.account_id,
      profileId: row.profile_id,
      jobId: request.jobId,
      intentId: request.intentId,
      contextId: (authority as {contextId: string}).contextId,
      grantId: request.grantId,
      sessionId: request.sessionId,
      exitCode: 0,
      workerExitCode: 0,
      ...over,
  };
  return {payload, signature: signReceiptPayload(payload)};
}

function createRecordingSupervisor(
  db: Ledger,
  accountIds: readonly string[],
  findings: Array<{title: string; severity: 'alta' | 'media' | 'baixa' | 'informativa'}>,
) {
  const jobs = new Map<string, {task: string; grantId: string; sessionId: string}>();
  const launches: LaunchRecord[] = [];
  const supervisor = {
    active: true,
    receiptSignedByThisExecutor: fixtureVouches,
    supportsAccount(accountId: string) {
      return accountIds.includes(accountId);
    },
    async start(_principal: string, _authority: unknown, request: {jobId: string; grantId: string; sessionId: string; task: string}) {
      jobs.set(request.jobId, {task: request.task, grantId: request.grantId, sessionId: request.sessionId});
      const row = (await db.pool.query<{account_id: string; profile_id: string; model: string; effort: string; role: string}>(
        `SELECT g.account_id::text AS account_id, g.profile_id::text AS profile_id, p.model, p.effort, g.role
         FROM ac_capacity_grants g JOIN ac_profiles p ON p.id=g.profile_id
         WHERE g.id=$1`,
        [request.grantId],
      )).rows[0]!;
      const phase: LaunchRecord['phase'] = request.task.startsWith('Pedido de mapa.')
        ? 'map'
        : request.task.startsWith('Pedido de confirmação.')
          ? 'confirm'
          : 'exam';
      launches.push({
        phase,
        task: request.task,
        grantId: request.grantId,
        sessionId: request.sessionId,
        accountId: row.account_id,
        profileId: row.profile_id,
        model: row.model,
        effort: row.effort,
        role: row.role,
      });
      return {state: 'running'};
    },
    async reconcile(_principal: string, authority: unknown, request: FixtureRequest) {
      const job = jobs.get(request.jobId);
      const task = job?.task ?? '';
      const receipt = await terminalReceipt(db, authority, request);
      if (task.startsWith('Pedido de mapa.')) {
        return {state: 'completed', receipt, output: JSON.stringify({kind: 'mapa', routes: [{method: 'GET', path: '/admin', file: 'src/app.ts', line: 1}], surfaces: ['http']})};
      }
      if (task.startsWith('Pedido de confirmação.')) {
        return {
          state: 'completed',
          receipt,
          output: JSON.stringify({kind: 'confirmacao', status: 'confirmado', reason: 'Confirmado.', proof: 'src/app.ts'}),
        };
      }
      const items = (task.match(/^Itens: (.*)$/m)?.[1] ?? '').split(',').map(item => item.trim()).filter(Boolean);
      return {
        state: 'completed',
        receipt,
        output: JSON.stringify({
          kind: 'exame',
          filesRead: ['src/app.ts'],
          checklist: items.length ? items : ['ASVS-5-V1'],
          findings: findings.map(item => ({
            title: item.title,
            severity: item.severity,
            file: 'src/app.ts',
            line: 1,
            scenario: `Cenário ${item.title}`,
            suggestion: 'Corrigir.',
            cwe: 'CWE-862',
            reference: 'ASVS-5.0-V4',
            snippet: "return '/admin'",
          })),
        }),
      };
    },
    async retireTerminal() {
      return {state: 'removed'};
    },
  };
  return {supervisor, launches};
}


test('módulo 1 com a equipe embutida: Sonnet medium no ajust examina, Codex sem runtime é pulado e relatado, a Max confirma; o que não está na equipe nunca roda', {skip: databaseUrl ? false : 'AC_TEST_DATABASE_URL is unset'}, async () => {
  const env = await setupEnvironment('examteam1', {accountRoles: {claude: 'ajust', codex: 'chatgpt', reserva: 'max'}});
  try {
    for (const [provider, model] of [['claude', 'claude-sonnet-5-5'], ['claude', 'claude-opus-5-5'], ['codex', 'gpt-6.2-sol']] as const) {
      await env.capacity.registerModel(env.principal, {provider, model, efforts: ['medium', 'high'], roles: [...roles], source: 'synthetic://examteam1'});
    }
    const ajust = randomUUID(), max = randomUUID(), codex = randomUUID();
    for (const [id, provider, label] of [[ajust, 'claude', 'ajust'], [max, 'claude', 'max'], [codex, 'codex', 'chatgpt']] as const) {
      await env.capacity.addAccount(env.principal, env.projectId, {
        id, provider, label, resourceIdentity: `${provider}:${id}`, mode: 'synthetic',
        eligibility: 'documented_supported', eligibilitySource: 'synthetic://examteam1', maxConcurrent: 4,
      });
      await env.capacity.observeQuota(env.principal, id, {status: 'available', source: 'fixture', ttlSeconds: 3600});
    }
    const profile = async (accountId: string, model: string, effort: 'medium' | 'high') => {
      const id = randomUUID();
      await env.capacity.addProfile(env.principal, env.projectId, {id, accountId, model, effort, role: 'specialist'});
      return id;
    };
    // Perfis fora da equipe vêm primeiro na cadeia: nunca são escolhidos.
    const pOpusHighMax = await profile(max, 'claude-opus-5-5', 'high');
    const pSonnetHighMax = await profile(max, 'claude-sonnet-5-5', 'high');
    const pSonnetMedAjust = await profile(ajust, 'claude-sonnet-5-5', 'medium');
    const pSonnetMedMax = await profile(max, 'claude-sonnet-5-5', 'medium');
    const pOpusMedMax = await profile(max, 'claude-opus-5-5', 'medium');
    const pSol = await profile(codex, 'gpt-6.2-sol', 'medium');
    const rev = await env.capacity.publish(env.principal, env.projectId, 0, CapacityPolicy.parse({
      schemaVersion: 1, maxProgrammersPerContext: 1, maxEvaluatorsPerContext: 2,
      roles: {specialist: {regular: [pOpusHighMax, pSonnetHighMax, pSonnetMedAjust, pSonnetMedMax], emergency: [pOpusMedMax, pSol]}},
    }));
    const mainContext = await env.db.createContext(env.principal, env.projectId, randomUUID());
    await env.capacity.assignPolicy(env.principal, mainContext, rev);
    const {supervisor, launches} = createRecordingSupervisor(env.db, [ajust, max], [
      {title: 'Achado critico do examinador', severity: 'alta'},
      {title: 'Achado medio do examinador', severity: 'media'},
    ]);
    const resolved = await resolvePersonalVerification([env.installationPath, env.projectId], {
      composeRuntime: async () => ({executions: [supervisor]}) as never,
    });
    try {
      assert.equal(resolved.input.examTeam?.module, 'seguranca');
      // Sem nativeBootstrap ativo não há trabalhador passivo: o Codex fica sem runtime e é pulado.
      assert.equal(resolved.input.passiveWorker, undefined);
      let pending = Promise.resolve();
      const begun = await beginPersonalVerification({...resolved.input, runTools: async () => {}, observe(job) { pending = job; }});
      await pending;
      const map = launches.find(l => l.phase === 'map'), exam = launches.find(l => l.phase === 'exam');
      const high = launches.find(l => l.phase === 'confirm' && l.task.includes('Achado critico do examinador'));
      const medium = launches.find(l => l.phase === 'confirm' && l.task.includes('Achado medio do examinador'));
      assert.ok(map && exam && high && medium);
      for (const launch of [map, exam]) assert.deepEqual([launch.accountId, launch.profileId, launch.effort], [ajust, pSonnetMedAjust, 'medium']);
      // Confirmação pela reserva da equipe, em outra conta e sessão nova.
      assert.deepEqual([medium.accountId, medium.profileId], [max, pOpusMedMax]);
      // Achado alto: Opus 5.5 medium na vaga Opus da equipe, sessão distinta do examinador.
      assert.deepEqual([high.accountId, high.profileId, high.effort], [max, pOpusMedMax, 'medium']);
      assert.notEqual(high.sessionId, exam.sessionId);
      assert.ok(launches.every(l => !([pOpusHighMax, pSonnetHighMax, pSonnetMedMax] as string[]).includes(l.profileId)), 'perfil fora da equipe rodou');
      const stored = (await env.db.pool.query<{payload: {title: string; verifier: {model: string}}}>(
        'SELECT payload FROM ac_verify_findings WHERE run_id=$1', [begun.id])).rows;
      assert.deepEqual(stored.map(row => row.payload.verifier?.model).sort(), ['claude-opus-5-5', 'claude-opus-5-5']);
      const progress = JSON.parse(await readFile(join(env.dataDirectory, 'verificacoes', env.projectId, 'andamento', `${begun.id}.json`), 'utf8'));
      assert.ok(progress.skippedSeats.some((seat: string) => seat.startsWith('gemini') && seat.endsWith('EXAM_TEAM_GEMINI_UNSUPPORTED')));
      assert.ok(progress.skippedSeats.includes('codex gpt-6.2-sol em chatgpt: EXAM_TEAM_RUNTIME_UNAVAILABLE'));
      const grants = (await env.db.pool.query<{state: string}>('SELECT state FROM ac_capacity_grants WHERE context_id=$1', [resolved.input.authority!.contextId])).rows;
      assert.ok(grants.every(row => row.state === 'released'));
    } finally {
      await resolved.close();
    }
  } finally {
    await env.close();
  }
});

test('módulo 1 com a equipe: ajust esgotado passa o exame ao Sonnet medium da Max, e a Max confirma por último recurso em sessão nova, com outro perfil', {skip: databaseUrl ? false : 'AC_TEST_DATABASE_URL is unset'}, async () => {
  const env = await setupEnvironment('examteam2', {accountRoles: {claude: 'ajust', codex: 'chatgpt', reserva: 'max'}});
  try {
    for (const model of ['claude-sonnet-5-5', 'claude-opus-5-5']) {
      await env.capacity.registerModel(env.principal, {provider: 'claude', model, efforts: ['medium', 'high'], roles: [...roles], source: 'synthetic://examteam2'});
    }
    const ajust = randomUUID(), max = randomUUID();
    for (const [id, label] of [[ajust, 'ajust'], [max, 'max']] as const) {
      await env.capacity.addAccount(env.principal, env.projectId, {
        id, provider: 'claude', label, resourceIdentity: `claude:${id}`, mode: 'synthetic',
        eligibility: 'documented_supported', eligibilitySource: 'synthetic://examteam2', maxConcurrent: 4,
      });
    }
    await env.capacity.observeQuota(env.principal, ajust, {status: 'exhausted', source: 'fixture', ttlSeconds: 3600});
    await env.capacity.observeQuota(env.principal, max, {status: 'available', source: 'fixture', ttlSeconds: 3600});
    const ids = {sonnetMedAjust: randomUUID(), sonnetMedMax: randomUUID(), opusMedMax: randomUUID()};
    await env.capacity.addProfile(env.principal, env.projectId, {id: ids.sonnetMedAjust, accountId: ajust, model: 'claude-sonnet-5-5', effort: 'medium', role: 'specialist'});
    await env.capacity.addProfile(env.principal, env.projectId, {id: ids.sonnetMedMax, accountId: max, model: 'claude-sonnet-5-5', effort: 'medium', role: 'specialist'});
    await env.capacity.addProfile(env.principal, env.projectId, {id: ids.opusMedMax, accountId: max, model: 'claude-opus-5-5', effort: 'medium', role: 'specialist'});
    const rev = await env.capacity.publish(env.principal, env.projectId, 0, CapacityPolicy.parse({
      schemaVersion: 1, maxProgrammersPerContext: 1, maxEvaluatorsPerContext: 2,
      roles: {specialist: {regular: [ids.sonnetMedAjust, ids.sonnetMedMax], emergency: [ids.opusMedMax]}},
    }));
    const mainContext = await env.db.createContext(env.principal, env.projectId, randomUUID());
    await env.capacity.assignPolicy(env.principal, mainContext, rev);
    const {supervisor, launches} = createRecordingSupervisor(env.db, [ajust, max], [{title: 'Achado medio', severity: 'media'}]);
    const resolved = await resolvePersonalVerification([env.installationPath, env.projectId], {
      composeRuntime: async () => ({executions: [supervisor]}) as never,
    });
    try {
      let pending = Promise.resolve();
      const begun = await beginPersonalVerification({...resolved.input, runTools: async () => {}, observe(job) { pending = job; }});
      await pending.catch(() => undefined /* the outcome is read from the launches and the progress file */);
      const exam = launches.find(l => l.phase === 'exam');
      assert.deepEqual([exam?.accountId, exam?.profileId], [max, ids.sonnetMedMax]);
      // Sem vaga em outra conta, o confirmador que sobra (Opus na Max) confirma em sessão nova, nunca com o perfil do examinador.
      const confirms = launches.filter(l => l.phase === 'confirm');
      assert.equal(confirms.length, 1);
      assert.deepEqual([confirms[0]!.accountId, confirms[0]!.profileId], [max, ids.opusMedMax]);
      assert.notEqual(confirms[0]!.profileId, ids.sonnetMedMax);
      assert.notEqual(confirms[0]!.grantId, exam!.grantId);
      assert.notEqual(confirms[0]!.sessionId, exam!.sessionId);
      const progress = JSON.parse(await readFile(join(env.dataDirectory, 'verificacoes', env.projectId, 'andamento', `${begun.id}.json`), 'utf8'));
      assert.ok(progress.skippedSeats.includes('claude claude-sonnet-5-5 em ajust: PROVIDER_USAGE_LIMIT'));
      // A vaga da conta do examinador ainda é pulada na primeira passada; só entra como último recurso.
      assert.ok(progress.skippedSeats.includes('claude claude-opus-5-5 em max: EXAM_TEAM_SAME_ACCOUNT'));
    } finally {
      await resolved.close();
    }
  } finally {
    await env.close();
  }
});

/** Module 1 team where the native exam job itself ends with PROVIDER_USAGE_LIMIT (the account had a stale "available" quota). */
async function quotaJobRun(label: string, limited: (account: 'ajust' | 'max', attempt: number) => boolean) {
  const env = await setupEnvironment(label, {accountRoles: {claude: 'ajust', codex: 'chatgpt', reserva: 'max'}});
  try {
    for (const model of ['claude-sonnet-5-5', 'claude-opus-5-5']) {
      await env.capacity.registerModel(env.principal, {provider: 'claude', model, efforts: ['medium', 'high'], roles: [...roles], source: `synthetic://${label}`});
    }
    const ajust = randomUUID(), max = randomUUID();
    for (const [id, name] of [[ajust, 'ajust'], [max, 'max']] as const) {
      await env.capacity.addAccount(env.principal, env.projectId, {
        id, provider: 'claude', label: name, resourceIdentity: `claude:${id}`, mode: 'synthetic',
        eligibility: 'documented_supported', eligibilitySource: `synthetic://${label}`, maxConcurrent: 4,
      });
      await env.capacity.observeQuota(env.principal, id, {status: 'available', source: 'fixture', ttlSeconds: 3600});
    }
    const ids = {sonnetMedAjust: randomUUID(), sonnetMedMax: randomUUID(), opusMedMax: randomUUID()};
    await env.capacity.addProfile(env.principal, env.projectId, {id: ids.sonnetMedAjust, accountId: ajust, model: 'claude-sonnet-5-5', effort: 'medium', role: 'specialist'});
    await env.capacity.addProfile(env.principal, env.projectId, {id: ids.sonnetMedMax, accountId: max, model: 'claude-sonnet-5-5', effort: 'medium', role: 'specialist'});
    await env.capacity.addProfile(env.principal, env.projectId, {id: ids.opusMedMax, accountId: max, model: 'claude-opus-5-5', effort: 'medium', role: 'specialist'});
    const rev = await env.capacity.publish(env.principal, env.projectId, 0, CapacityPolicy.parse({
      schemaVersion: 1, maxProgrammersPerContext: 1, maxEvaluatorsPerContext: 2,
      roles: {specialist: {regular: [ids.sonnetMedAjust, ids.sonnetMedMax], emergency: [ids.opusMedMax]}},
    }));
    const mainContext = await env.db.createContext(env.principal, env.projectId, randomUUID());
    await env.capacity.assignPolicy(env.principal, mainContext, rev);
    const {supervisor, launches} = createRecordingSupervisor(env.db, [ajust, max], []);
    const tries = {ajust: 0, max: 0};
    const reconcile = supervisor.reconcile.bind(supervisor);
    supervisor.reconcile = async (principal, authority, request) => {
      const launch = launches.find(l => l.grantId === request.grantId);
      if (launch && launch.phase !== 'confirm') {
        const account = launch.accountId === ajust ? 'ajust' : 'max';
        tries[account] += 1;
        if (limited(account, tries[account])) return {state: 'failed', output: '', failureCode: 'PROVIDER_USAGE_LIMIT'} as never;
      }
      return reconcile(principal, authority, request);
    };
    const resolved = await resolvePersonalVerification([env.installationPath, env.projectId], {
      composeRuntime: async () => ({executions: [supervisor]}) as never,
    });
    const waits: number[] = [];
    try {
      let pending = Promise.resolve();
      const begun = await beginPersonalVerification({...resolved.input, runTools: async () => {}, wait: async ms => { waits.push(ms); },
        observe(job) { pending = job; }});
      await pending.catch(() => undefined /* the outcome is read from the progress file */);
      const progress = JSON.parse(await readFile(join(env.dataDirectory, 'verificacoes', env.projectId, 'andamento', `${begun.id}.json`), 'utf8'));
      return {progress, tries, waits, launches: launches.map(l => ({...l, account: l.accountId === ajust ? 'ajust' : 'max'}))};
    } finally {
      await resolved.close();
    }
  } finally {
    await env.close();
  }
}

test('módulo 1 sem equipe: um job nativo que falha só invalida a fatia, e o exame segue', {skip: databaseUrl ? false : 'AC_TEST_DATABASE_URL is unset'}, async () => {
  const env = await setupEnvironment('noteamjob');
  try {
    await env.capacity.registerModel(env.principal, {provider: 'claude', model: 'claude-sonnet-5-5', efforts: ['medium', 'high'], roles: [...roles], source: 'synthetic://noteamjob'});
    const account = randomUUID(), profile = randomUUID();
    await env.capacity.addAccount(env.principal, env.projectId, {id: account, provider: 'claude', label: 'unica', resourceIdentity: `claude:${account}`,
      mode: 'synthetic', eligibility: 'documented_supported', eligibilitySource: 'synthetic://noteamjob', maxConcurrent: 4});
    await env.capacity.observeQuota(env.principal, account, {status: 'available', source: 'fixture', ttlSeconds: 3600});
    await env.capacity.addProfile(env.principal, env.projectId, {id: profile, accountId: account, model: 'claude-sonnet-5-5', effort: 'high', role: 'specialist'});
    const rev = await env.capacity.publish(env.principal, env.projectId, 0, CapacityPolicy.parse({
      schemaVersion: 1, maxProgrammersPerContext: 1, maxEvaluatorsPerContext: 2, roles: {specialist: {regular: [profile], emergency: []}}}));
    const mainContext = await env.db.createContext(env.principal, env.projectId, randomUUID());
    await env.capacity.assignPolicy(env.principal, mainContext, rev);
    const {supervisor, launches} = createRecordingSupervisor(env.db, [account], []);
    let failedOnce = false;
    const reconcile = supervisor.reconcile.bind(supervisor);
    supervisor.reconcile = async (principal, authority, request) => {
      const launch = launches.find(l => l.grantId === request.grantId);
      if (launch?.phase === 'exam' && !failedOnce) { failedOnce = true; return {state: 'failed', output: '', failureCode: 'EXECUTION_NATIVE_FAILED'} as never; }
      return reconcile(principal, authority, request);
    };
    const resolved = await resolvePersonalVerification([env.installationPath, env.projectId], {
      composeRuntime: async () => ({executions: [supervisor]}) as never,
    });
    try {
      assert.equal(resolved.input.examTeam ?? null, null);
      let pending = Promise.resolve();
      const begun = await beginPersonalVerification({...resolved.input, runTools: async () => {}, observe(job) { pending = job; }});
      await pending.catch(() => undefined /* the outcome is read from the progress file */);
      const progress = JSON.parse(await readFile(join(env.dataDirectory, 'verificacoes', env.projectId, 'andamento', `${begun.id}.json`), 'utf8'));
      assert.ok(failedOnce);
      assert.notEqual(progress.status, 'failed', JSON.stringify(progress));
      assert.equal(progress.lastFailureCode, undefined);
      // The report is saved: the file of the invalid slice is listed as pending, as before.
      assert.equal(launches.filter(l => l.phase === 'exam').length, 1);
      assert.equal(progress.status, 'incomplete', JSON.stringify(progress));
    } finally {
      await resolved.close();
    }
  } finally {
    await env.close();
  }
});

test('módulo 1 com a equipe: job do ajust que termina sem cota passa o exame à Max na hora, sem repetir a chamada no ajust', {skip: databaseUrl ? false : 'AC_TEST_DATABASE_URL is unset'}, async () => {
  const run = await quotaJobRun('examteamjob', account => account === 'ajust');
  assert.equal(run.tries.ajust, 1, 'o ajust sem cota só é tentado uma vez');
  assert.ok(run.launches.some(l => l.phase === 'exam' && l.account === 'max'));
  assert.notEqual(run.progress.status, 'failed');
  assert.ok(run.progress.skippedSeats.some((seat: string) => seat.startsWith('claude claude-sonnet-5-5 em ajust: PROVIDER_USAGE_LIMIT, volta a ser tentada')));
});

test('módulo 1 com a equipe: todas as vagas sem cota esperam a cota e o exame continua em vez de falhar', {skip: databaseUrl ? false : 'AC_TEST_DATABASE_URL is unset'}, async () => {
  const run = await quotaJobRun('examteamwait', (_account, attempt) => attempt === 1);
  // Mapa: ajust e Max sem cota, espera, o ajust volta e faz o mapa e o exame; a Max não é chamada de novo.
  assert.deepEqual(run.tries, {ajust: 3, max: 1});
  assert.ok(run.waits.some(ms => ms > 0 && ms <= 15 * 60 * 1000), 'esperou a cota, no máximo 15 minutos de cada vez');
  assert.notEqual(run.progress.status, 'failed');
  assert.ok(run.progress.skippedSeats.some((seat: string) => seat.startsWith('todas as vagas sem cota; o exame espera até')));
});

/** Module 1 with a Codex confirmer on the real module-exam supervisor (fake Docker): Claude examines on the recording
 * supervisor, the Codex confirmation runs through createPassiveExamWorkerFactory under the module 1 intent. */
async function codexConfirmerRun(label: string, codexAnswer: () => {output: string; failureCode: string | null}) {
  const env = await setupEnvironment(label, {
    accountRoles: {claude: 'claude', codex: 'codex', reserva: 'max'},
    examTeam: {seguranca: {
      examiner: {provider: 'claude', model: 'claude-sonnet-5-5', effort: 'high', account: '@claude'}, reserves: [],
      confirmer: {provider: 'codex', model: 'codex-module-fixture', effort: 'medium', account: '@codex'},
      confirmerReserves: [{provider: 'claude', model: 'claude-opus-5-5', effort: 'medium', account: '@reserva'}],
    }},
  });
  const root = await mkdtemp(join(tmpdir(), `ac-${label}-fixture-`));
  try {
    await env.db.pool.query('INSERT INTO ac_project_repositories(project_id,repo) VALUES($1,$2)', [env.projectId, env.repo]);
    const fixture = await createModuleExamFixture({root, repo: env.repo, ledger: env.db, owner: env.principal, project: env.projectId,
      answer: launch => launch.provider === 'codex' ? codexAnswer() : {failureCode: 'UNEXPECTED_PROVIDER', output: ''}});
    try {
      await env.capacity.registerModel(env.principal, {provider: 'claude', model: 'claude-opus-5-5', efforts: ['medium', 'high'], roles: [...roles], source: 'synthetic://' + label});
      const max = randomUUID();
      await env.capacity.addAccount(env.principal, env.projectId, {
        id: max, provider: 'claude', label: 'max', resourceIdentity: `claude:${max}`, mode: 'synthetic',
        eligibility: 'documented_supported', eligibilitySource: 'synthetic://' + label, maxConcurrent: 4,
      });
      await env.capacity.observeQuota(env.principal, max, {status: 'available', source: 'fixture', ttlSeconds: 3600});
      const opusMax = randomUUID();
      await env.capacity.addProfile(env.principal, env.projectId, {id: opusMax, accountId: max, model: 'claude-opus-5-5', effort: 'medium', role: 'specialist'});
      const [, codexProfile] = fixture.profiles;
      const rev = await env.capacity.publish(env.principal, env.projectId, 0, CapacityPolicy.parse({
        schemaVersion: 1, maxProgrammersPerContext: 1, maxEvaluatorsPerContext: 2,
        roles: {specialist: {regular: [fixture.highProfile, codexProfile!], emergency: [opusMax]}},
      }));
      const mainContext = await env.db.createContext(env.principal, env.projectId, randomUUID());
      await env.capacity.assignPolicy(env.principal, mainContext, rev);
      const claudeAccount = [...fixture.runtime.find(seat => seat.provider === 'claude')!.accountIds][0]!;
      const codexRuntime = fixture.runtime.filter(seat => seat.provider === 'codex');
      const codexAccount = [...codexRuntime[0]!.accountIds][0]!;
      const {supervisor, launches} = createRecordingSupervisor(env.db, [claudeAccount, max], [{title: 'Achado medio', severity: 'media'}]);
      const resolved = await resolvePersonalVerification([env.installationPath, env.projectId], {
        composeRuntime: async () => ({executions: [supervisor]}) as never, moduleExamRuntime: async () => codexRuntime,
      });
      try {
        assert.deepEqual([...await resolved.input.passiveWorker!.accounts()], [codexAccount]);
        let pending = Promise.resolve();
        const begun = await beginPersonalVerification({...resolved.input, runTools: async () => {}, observe(job) { pending = job; }});
        await pending;
        const stored = (await env.db.pool.query<{payload: {verifier: {provider: string; model: string} | null; status: string}}>(
          'SELECT payload FROM ac_verify_findings WHERE run_id=$1', [begun.id])).rows;
        const progress = JSON.parse(await readFile(join(env.dataDirectory, 'verificacoes', env.projectId, 'andamento', `${begun.id}.json`), 'utf8'));
        const grants = (await env.db.pool.query<{state: string; account_id: string}>('SELECT state, account_id::text AS account_id FROM ac_capacity_grants WHERE context_id=$1',
          [resolved.input.authority!.contextId])).rows;
        return {stored, progress, grants, launches, codexLaunches: fixture.docker.logs.filter(log => log.provider === 'codex'), claudeAccount, codexAccount, max, opusMax};
      } finally {
        await resolved.close();
      }
    } finally {
      await fixture.docker.close();
    }
  } finally {
    await rm(root, {recursive: true, force: true});
    await env.close();
  }
}

test('módulo 1: confirmador Codex pelo trabalhador passivo, com a intenção real do módulo 1, sem ferramentas e sem checkout', {skip: databaseUrl ? false : 'AC_TEST_DATABASE_URL is unset'}, async () => {
  const run = await codexConfirmerRun('examteam3', () => ({failureCode: null,
    output: JSON.stringify({kind: 'confirmacao', status: 'confirmado', reason: 'Confirmado pelo Codex.', proof: 'src/app.ts'})}));
  assert.equal(run.codexLaunches.length, 1);
  const [codex] = run.codexLaunches;
  assert.equal(codex!.moduleExam, true);
  assert.deepEqual(codex!.writePaths, []);
  assert.match(codex!.task, /^Pedido de confirmação\./);
  assert.equal(run.launches.filter(l => l.phase === 'confirm').length, 0);
  assert.deepEqual(run.stored.map(row => row.payload.verifier), [{provider: 'codex', model: 'codex-module-fixture'}]);
  assert.ok(run.grants.every(row => row.state === 'released'));
});

test('módulo 1: falha do provedor no confirmador Codex passa à reserva seguinte e é relatada, sem derrubar o exame', {skip: databaseUrl ? false : 'AC_TEST_DATABASE_URL is unset'}, async () => {
  const run = await codexConfirmerRun('examteam4', () => ({failureCode: 'MODULE_EXAM_PROVIDER_FAILED', output: ''}));
  assert.equal(run.codexLaunches.length, 1);
  const confirm = run.launches.find(l => l.phase === 'confirm');
  assert.deepEqual([confirm?.accountId, confirm?.profileId], [run.max, run.opusMax]);
  assert.deepEqual(run.stored.map(row => row.payload.verifier), [{provider: 'claude', model: 'claude-opus-5-5'}]);
  assert.ok(run.progress.skippedSeats.includes('codex codex-module-fixture em codex: MODULE_EXAM_PROVIDER_FAILED'));
  assert.ok(run.grants.every(row => row.state === 'released'));
});

test('módulo 1 com a equipe: o revisor escolhido pelo projeto (economy.securityReviewer) nunca confirma na conta do examinador', {skip: databaseUrl ? false : 'AC_TEST_DATABASE_URL is unset'}, async () => {
  const env = await setupEnvironment('examteam5', {accountRoles: {claude: 'ajust', codex: 'chatgpt', reserva: 'max'}});
  try {
    const installation = JSON.parse(await readFile(env.installationPath, 'utf8'));
    installation.project.economy = {securityReviewer: {model: 'claude-sonnet-5-5', effort: 'medium'}, securityConfirmations: 4};
    await writeFile(env.installationPath, JSON.stringify(installation), {mode: 0o600});
    await env.capacity.registerModel(env.principal, {provider: 'claude', model: 'claude-sonnet-5-5', efforts: ['medium', 'high'], roles: [...roles], source: 'synthetic://examteam5'});
    const ajust = randomUUID(), max = randomUUID();
    for (const [id, label] of [[ajust, 'ajust'], [max, 'max']] as const) {
      await env.capacity.addAccount(env.principal, env.projectId, {
        id, provider: 'claude', label, resourceIdentity: `claude:${id}`, mode: 'synthetic',
        eligibility: 'documented_supported', eligibilitySource: 'synthetic://examteam5', maxConcurrent: 4,
      });
      await env.capacity.observeQuota(env.principal, id, {status: 'available', source: 'fixture', ttlSeconds: 3600});
    }
    const ids = {high: randomUUID(), sameAccount: randomUUID(), other: randomUUID()};
    await env.capacity.addProfile(env.principal, env.projectId, {id: ids.high, accountId: ajust, model: 'claude-sonnet-5-5', effort: 'high', role: 'specialist'});
    await env.capacity.addProfile(env.principal, env.projectId, {id: ids.sameAccount, accountId: ajust, model: 'claude-sonnet-5-5', effort: 'medium', role: 'specialist'});
    await env.capacity.addProfile(env.principal, env.projectId, {id: ids.other, accountId: max, model: 'claude-sonnet-5-5', effort: 'medium', role: 'specialist'});
    const rev = await env.capacity.publish(env.principal, env.projectId, 0, CapacityPolicy.parse({
      schemaVersion: 1, maxProgrammersPerContext: 1, maxEvaluatorsPerContext: 2,
      roles: {specialist: {regular: [ids.high, ids.sameAccount, ids.other], emergency: []}},
    }));
    const mainContext = await env.db.createContext(env.principal, env.projectId, randomUUID());
    await env.capacity.assignPolicy(env.principal, mainContext, rev);
    const {supervisor, launches} = createRecordingSupervisor(env.db, [ajust, max], [{title: 'Achado medio', severity: 'media'}]);
    const resolved = await resolvePersonalVerification([env.installationPath, env.projectId], {
      composeRuntime: async () => ({executions: [supervisor]}) as never,
    });
    try {
      let pending = Promise.resolve();
      await beginPersonalVerification({...resolved.input, runTools: async () => {}, observe(job) { pending = job; }});
      await pending;
      const confirm = launches.find(l => l.phase === 'confirm');
      assert.deepEqual([confirm?.accountId, confirm?.profileId], [max, ids.other]);
      assert.ok(launches.filter(l => l.phase !== 'confirm').every(l => l.accountId === ajust));
    } finally {
      await resolved.close();
    }
  } finally {
    await env.close();
  }
});

/** A fresh project on equilibrado: every exam-team profile is created by the combo and marked team-only. */
async function comboBuiltTeam(label: string) {
  const env = await setupEnvironment(label, {accountRoles: {claude: 'ajust', codex: 'chatgpt', reserva: 'max'}});
  const ajust = randomUUID(), max = randomUUID(), codex = randomUUID();
  for (const [id, provider, label2] of [[ajust, 'claude', 'ajust'], [max, 'claude', 'max'], [codex, 'codex', 'chatgpt']] as const) {
    await env.capacity.addAccount(env.principal, env.projectId, {
      id, provider, label: label2, resourceIdentity: `${provider}:${id}`, mode: 'synthetic',
      eligibility: 'documented_supported', eligibilitySource: 'synthetic://' + label, maxConcurrent: 4,
    });
    await env.capacity.observeQuota(env.principal, id, {status: 'available', source: 'fixture', ttlSeconds: 3600});
  }
  const mainContext = await env.db.createContext(env.principal, env.projectId, randomUUID());
  const settings = {accountRoles: {claude: 'ajust', codex: 'chatgpt', reserva: 'max'}};
  const applied = await applyPersonalCombo(env.db, env.principal, env.projectId, 'equilibrado', env.dataDirectory, settings);
  const snapshot = CapacityPolicy.parse((await env.db.pool.query('SELECT snapshot FROM ac_policy_revisions WHERE project_id=$1 AND revision=$2',
    [env.projectId, applied.revision])).rows[0].snapshot);
  const profileOf = async (accountId: string, model: string, effort: string) => (await env.db.pool.query<{id: string}>(
    "SELECT id::text AS id FROM ac_profiles WHERE account_id=$1 AND model=$2 AND effort=$3 AND role='specialist'", [accountId, model, effort])).rows[0]!.id;
  return {env, ajust, max, codex, mainContext, settings, snapshot, opusMax: await profileOf(max, 'claude-opus-5-5', 'medium')};
}

test('política feita pelo combo: no módulo 1 o achado alto do examinador ganha a segunda opinião do Opus medium só da equipe', {skip: databaseUrl ? false : 'AC_TEST_DATABASE_URL is unset'}, async () => {
  const team = await comboBuiltTeam('examteam6');
  const {env} = team;
  try {
    assert.ok(team.snapshot.teamOnlyProfiles?.includes(team.opusMax));
    const {supervisor, launches} = createRecordingSupervisor(env.db, [team.ajust, team.max], [{title: 'Achado critico do examinador', severity: 'alta'}]);
    const resolved = await resolvePersonalVerification([env.installationPath, env.projectId], {
      composeRuntime: async () => ({executions: [supervisor]}) as never,
    });
    try {
      let pending = Promise.resolve();
      const begun = await beginPersonalVerification({...resolved.input, runTools: async () => {}, observe(job) { pending = job; }});
      await pending;
      const exam = launches.find(l => l.phase === 'exam'), high = launches.find(l => l.phase === 'confirm');
      assert.deepEqual([exam?.accountId, exam?.model, exam?.effort], [team.ajust, 'claude-sonnet-5-5', 'medium']);
      assert.deepEqual([high?.accountId, high?.profileId], [team.max, team.opusMax]);
      assert.notEqual(high?.sessionId, exam?.sessionId);
      const stored = (await env.db.pool.query<{payload: {verifier: {model: string} | null}}>('SELECT payload FROM ac_verify_findings WHERE run_id=$1', [begun.id])).rows;
      assert.deepEqual(stored.map(row => row.payload.verifier?.model), ['claude-opus-5-5']);
    } finally {
      await resolved.close();
    }
  } finally {
    await env.close();
  }
});

test('política feita pelo combo: nos módulos 2 a 9 o Codex examina e o achado alto vai ao Opus medium só da equipe', {skip: databaseUrl ? false : 'AC_TEST_DATABASE_URL is unset'}, async () => {
  const team = await comboBuiltTeam('examteam7');
  const {env} = team;
  try {
    const authority = await env.db.acquire(env.principal, team.mainContext, randomUUID(), 'examteam7', 60);
    const command: Command = {schemaVersion: 1, intentId: randomUUID(), deliveryAttemptId: randomUUID(), contextId: team.mainContext,
      policyRevision: Number((await env.db.pool.query('SELECT capacity_policy_revision FROM ac_contexts WHERE id=$1', [team.mainContext])).rows[0].capacity_policy_revision),
      action: 'plan.start', payload: {workflow: 'baseline-synthetic-v1', messageRef: 'encrypted:examteam7'}};
    const intentId = (await env.db.accept(env.principal, command, authority, 'api')).id;
    const resolvedTeam = await loadExamTeam(env.db.pool, env.principal, 'qa', team.settings);
    const reservations = createModuleExamReservations({ledger: env.db, principal: env.principal, authority, intentId, module: 'qa',
      team: resolvedTeam, supportedSeats: new Map([['claude', new Set([team.ajust, team.max])], ['codex', new Set([team.codex])]])});
    const examiner = await reservations.reserve('examiner');
    assert.deepEqual([examiner.provider, examiner.accountId, examiner.model], ['codex', team.codex, 'gpt-6.2-sol']);
    await reservations.release(examiner, 'not_started');
    const high = await reservations.reserveReviewer(examiner, {severity: 'alta', source: 'examinador', fromExaminer: true});
    assert.deepEqual([high.accountId, high.profileId, high.model], [team.max, team.opusMax, 'claude-opus-5-5']);
    await reservations.release(high, 'not_started');
    // The ordinary confirmation is the other account's Sonnet medium, the team's confirmer.
    const standard = await reservations.reserveReviewer(examiner, {severity: 'media', source: 'examinador', fromExaminer: true});
    assert.deepEqual([standard.accountId, standard.model], [team.ajust, 'claude-sonnet-5-5']);
    await reservations.release(standard, 'not_started');
  } finally {
    await env.close();
  }
});

test('módulos 2 a 9 com a equipe: sem vaga em outra conta, a conta do examinador confirma em sessão nova, nunca com o perfil dele', {skip: databaseUrl ? false : 'AC_TEST_DATABASE_URL is unset'}, async () => {
  const team = await comboBuiltTeam('examteam9');
  const {env} = team;
  try {
    const authority = await env.db.acquire(env.principal, team.mainContext, randomUUID(), 'examteam9', 60);
    const command: Command = {schemaVersion: 1, intentId: randomUUID(), deliveryAttemptId: randomUUID(), contextId: team.mainContext,
      policyRevision: Number((await env.db.pool.query('SELECT capacity_policy_revision FROM ac_contexts WHERE id=$1', [team.mainContext])).rows[0].capacity_policy_revision),
      action: 'plan.start', payload: {workflow: 'baseline-synthetic-v1', messageRef: 'encrypted:examteam9'}};
    const intentId = (await env.db.accept(env.principal, command, authority, 'api')).id;
    const resolvedTeam = await loadExamTeam(env.db.pool, env.principal, 'qa', team.settings);
    const confirmer = resolvedTeam!.confirmer[0]!;
    // Só a conta do primeiro confirmador tem runtime, e foi ela que examinou: nenhuma vaga de outra conta sobra.
    const reservations = createModuleExamReservations({ledger: env.db, principal: env.principal, authority, intentId, module: 'qa',
      team: resolvedTeam, supportedSeats: new Map([[confirmer.provider, new Set([confirmer.accountId])]])});
    const target = {severity: 'media', source: 'examinador', fromExaminer: true} as const;
    const examinerProfile = randomUUID();
    const seat = await reservations.reserveReviewer({provider: confirmer.provider, accountId: confirmer.accountId, profileId: examinerProfile}, target);
    assert.deepEqual([seat.accountId, seat.model], [confirmer.accountId, confirmer.model]);
    assert.notEqual(seat.profileId, examinerProfile);
    await reservations.release(seat, 'not_started');
    // O perfil do examinador continua proibido, mesmo como último recurso.
    await assert.rejects(reservations.reserveReviewer({provider: confirmer.provider, accountId: confirmer.accountId, profileId: seat.profileId}, target),
      (error: Refusal) => error.code === 'MODULE_EXAM_REVIEWER_UNAVAILABLE');
  } finally {
    await env.close();
  }
});

test('confirmador da equipe esgotado no módulo 1: o relatório é parcial e diz que nenhum confirmador estava disponível', {skip: databaseUrl ? false : 'AC_TEST_DATABASE_URL is unset'}, async () => {
  const env = await setupEnvironment('examteam8', {accountRoles: {claude: 'ajust', codex: 'chatgpt', reserva: 'max'}});
  try {
    await env.capacity.registerModel(env.principal, {provider: 'claude', model: 'claude-sonnet-5-5', efforts: ['medium', 'high'], roles: [...roles], source: 'synthetic://examteam8'});
    const ajust = randomUUID();
    await env.capacity.addAccount(env.principal, env.projectId, {id: ajust, provider: 'claude', label: 'ajust', resourceIdentity: `claude:${ajust}`,
      mode: 'synthetic', eligibility: 'documented_supported', eligibilitySource: 'synthetic://examteam8', maxConcurrent: 4});
    await env.capacity.observeQuota(env.principal, ajust, {status: 'available', source: 'fixture', ttlSeconds: 3600});
    const high = randomUUID();
    await env.capacity.addProfile(env.principal, env.projectId, {id: high, accountId: ajust, model: 'claude-sonnet-5-5', effort: 'medium', role: 'specialist'});
    const rev = await env.capacity.publish(env.principal, env.projectId, 0, CapacityPolicy.parse({
      schemaVersion: 1, maxProgrammersPerContext: 1, maxEvaluatorsPerContext: 2, roles: {specialist: {regular: [high], emergency: []}}}));
    const mainContext = await env.db.createContext(env.principal, env.projectId, randomUUID());
    await env.capacity.assignPolicy(env.principal, mainContext, rev);
    const {supervisor} = createRecordingSupervisor(env.db, [ajust], [{title: 'Achado medio', severity: 'media'}]);
    const resolved = await resolvePersonalVerification([env.installationPath, env.projectId], {composeRuntime: async () => ({executions: [supervisor]}) as never});
    try {
      let pending = Promise.resolve();
      let outcome: {status: string; partial: boolean; partialReason?: string} | undefined;
      const begun = await beginPersonalVerification({...resolved.input, runTools: async () => {}, observe(job) { pending = job; },
        onOutcome(value) { outcome = value; }});
      await pending;
      assert.deepEqual([outcome?.status, outcome?.partial, outcome?.partialReason], ['incomplete', true, 'EXAM_TEAM_CONFIRMER_UNAVAILABLE']);
      const run = (await env.db.pool.query<{report_dir: string}>('SELECT report_dir FROM ac_verify_runs WHERE id=$1', [begun.id])).rows[0]!;
      const readme = await readFile(join(run.report_dir, 'README.md'), 'utf8');
      assert.match(readme, /1 achados sem revisão independente: nenhum confirmador da equipe disponível/);
      assert.match(readme, /Nenhum confirmador da equipe de exame estava disponível/);
    } finally {
      await resolved.close();
    }
  } finally {
    await env.close();
  }
});
