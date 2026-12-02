import {execFile, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {lstat, mkdir, readFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import type pg from 'pg';
import {digest, Refusal, type Authority} from './contracts.ts';
import {enqueuePersonalOwner, readPersonalOwnerText} from './conversation-transport.ts';
import {stableId} from './conversation.ts';
import {readDesignReport} from './design-report.ts';
import {logContainedFailure} from './failure-log.ts';
import type {Installation} from './installation.ts';
import type {Ledger} from './ledger.ts';
import {releasePersonalVerifyLease} from './personal-verify-cli.ts';
import {readVerificationProgress} from './verify-command.ts';
import {groupCorrectionFindings, MAX_FINDINGS_PER_CORRECTION_PLAN} from './verification-correction-requests.ts';
import {requestModuleCorrection} from './verification-modules-correction.ts';
import {
  DEFAULT_ROUND_CORRECTION_LIMIT,
  VerificationRoundDriver,
  classifyExamOutcome,
  gitHead,
  type CorrectionRequest,
  type CorrectionState,
  type ExamOutcome,
  type FindingCounts,
  type LaunchedStep,
  type RoundDriverDeps,
  type RoundModule,
  type RoundRow,
  type RoundStep,
} from './verification-round.ts';

const ROOT = resolve(import.meta.dirname, '..');
const OUTPUT_LIMIT = 64 * 1024;
const GIT_ENV = {PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0'};
const OPEN_STATUSES = ['confirmado', 'reaberto', 'provavel'];

function git(repo: string, args: readonly string[]): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile('/usr/bin/git', ['-C', repo, ...args], {encoding: 'utf8', timeout: 20_000, maxBuffer: 4 * 1024 * 1024, env: GIT_ENV},
      (error, stdout) => error ? reject(error) : resolvePromise(stdout));
  });
}

/** The CLI behind each module, as the owner would type it. The child carries the round id, so its ownership check lets it run. */
export function roundChildArgs(installationPath: string, projectId: string, round: Pick<RoundRow, 'designUrl'>, step: RoundStep): string[] {
  if (step.module === 'seguranca') return ['scripts/personal-verify.mjs', installationPath, projectId];
  if (step.module === 'design') {
    if (!round.designUrl) throw new Refusal('ROUND_DESIGN_URL_REQUIRED', 409);
    return ['--import', 'tsx', 'src/personal-design-cli.ts', installationPath, projectId, '--url', round.designUrl];
  }
  const base = ['--import', 'tsx', 'src/personal-module-cli.ts', step.module, installationPath, projectId];
  if (step.detail.mode === 'recheck') {
    return [...base, '--reverificar', String(step.detail.sourceRunId), ...((step.detail.achadoIds as string[] | undefined) ?? [])];
  }
  return base;
}

function readProgress(dataDirectory: string, projectId: string, runId: string | null) {
  if (!runId) return null;
  try {
    return JSON.parse(readFileSync(join(dataDirectory, 'verificacoes', projectId, 'andamento', `${runId}.json`), 'utf8')) as
      {status?: string; lastFailureCode?: string; skippedSeats?: string[]};
  } catch {
    return null;
  }
}

/** The project's conversation (its main context): where the manager reads requests and the owner reads notices. */
async function mainContext(pool: pg.Pool, projectId: string): Promise<string | null> {
  const row = (await pool.query(`SELECT x.id::text AS id FROM ac_contexts x WHERE x.project_id=$1 AND NOT x.archived
    AND NOT EXISTS (SELECT 1 FROM ac_exam_contexts e WHERE e.context_id=x.id) ORDER BY x.created_at, x.id LIMIT 1`, [projectId])).rows[0];
  return row ? String(row.id) : null;
}

/** A manager notice in the project's conversation, once per local id (the panel and the phone read it like the team feed). */
export async function publishRoundNotice(pool: pg.Pool, projectId: string, localId: string, text: string): Promise<void> {
  const contextId = await mainContext(pool, projectId);
  if (!contextId) return;
  await pool.query(`INSERT INTO ac_personal_messages(id,context_id,role,text,local_id,accepted) VALUES($1,$2,'manager',$3,$4,true)
    ON CONFLICT (context_id, local_id) DO NOTHING`, [`${contextId}|${localId}`, contextId, text, localId]);
}

const TERMINAL_INTENT = new Set(['done', 'review', 'failed', 'canceled', 'cancelled']);
/** Where a correction request stands in the normal flow: queued, planned, waiting for approval, running, done or closed. */
export async function correctionState(pool: pg.Pool, contextId: string, localId: string): Promise<CorrectionState> {
  const message = (await pool.query(`SELECT accepted FROM ac_personal_messages WHERE context_id=$1 AND local_id=$2 AND role='owner'`,
    [contextId, localId])).rows[0];
  if (!message) return 'ausente';
  if (!message.accepted) return 'fila';
  const intent = (await pool.query('SELECT state, command FROM ac_intents WHERE id=$1 AND context_id=$2', [stableId(`${contextId}\0${localId}`), contextId])).rows[0];
  if (!intent) return 'respondida';
  const state = String(intent.state);
  if (intent.command?.action !== 'plan.propose') {
    if (!TERMINAL_INTENT.has(state)) return 'executando';
    return state === 'failed' || state.startsWith('cancel') ? 'falhou' : 'concluida';
  }
  if (!TERMINAL_INTENT.has(state)) return 'planejando';
  if (state !== 'done') return 'falhou';
  const call = (await pool.query(`SELECT result FROM ac_semantic_planning_calls WHERE intent_id=$1 AND state='published' ORDER BY created_at DESC LIMIT 1`,
    [stableId(`${contextId}\0${localId}`)])).rows[0];
  const revision = Number(call?.result?.revision);
  if (!Number.isSafeInteger(revision)) return 'falhou';
  const decision = (await pool.query('SELECT decision, intent_id FROM ac_proposal_decisions WHERE context_id=$1 AND revision=$2', [contextId, revision])).rows[0];
  if (!decision) return 'aguardando-aprovacao';
  if (decision.decision === 'discarded') return 'descartada';
  const run = (await pool.query('SELECT state FROM ac_intents WHERE id=$1', [decision.intent_id])).rows[0];
  if (!run) {
    const refused = await pool.query(`SELECT 1 FROM ac_audit WHERE context_id=$1 AND kind='proposal.refused' AND detail->>'revision'=$2`, [contextId, String(revision)]);
    return refused.rowCount ? 'falhou' : 'executando';
  }
  const runState = String(run.state);
  if (!TERMINAL_INTENT.has(runState)) return 'executando';
  return runState === 'failed' || runState.startsWith('cancel') ? 'falhou' : 'concluida';
}

function designCorrectionText(projectId: string, runId: string, achados: Awaited<ReturnType<typeof readDesignReport>>['achados']): string {
  return [
    'Corrija os achados de design (módulo 10) da rodada de verificação.',
    `Projeto: ${projectId}`,
    `Exame de design: ${runId}`,
    'É correção de front-end: as tarefas vão para o programador delicado (Claude Opus).',
    '',
    'O que corrigir:',
    ...achados.map(item => [
      `- ${item.id} [${item.severity}${item.status === 'provavel' ? ', provável: confirme antes de corrigir' : ''}] ${item.title}`,
      `  Onde: ${item.where.file}${item.where.line ? `:${item.where.line}` : ''}`,
      `  Cenário: ${item.scenario}`,
      `  Sugestão: ${item.suggestion}`,
      `  Aceite: ${item.acceptance}`,
    ].join('\n')),
  ].join('\n');
}


/** Marker a promotion (personal:update --para) writes in the data directory: while it exists the driver launches nothing. */
export function roundPromotionMarker(dataDirectory: string): string {
  return join(dataDirectory, 'rodada-promocao.json');
}

/** Folder of one launch of one step: the child's stdout, stderr and result.json. */
export function roundStepDirectory(dataDirectory: string, round: Pick<RoundRow, 'id' | 'projectId'>, step: Pick<RoundStep, 'phase' | 'module' | 'detail'>): string {
  return join(dataDirectory, 'verificacoes', round.projectId, 'rodadas', round.id, `${step.phase}-${step.module}-${launchOf(step)}`);
}
const launchOf = (step: Pick<RoundStep, 'detail'>) => Number(step.detail.launches ?? 0);
/** Transient user unit of one launch: the gateway's cgroup is not the child's, so a gateway restart does not kill the exam. */
export function roundStepUnit(round: Pick<RoundRow, 'id'>, step: Pick<RoundStep, 'phase' | 'module' | 'detail'>): string {
  return `ac-rodada-${round.id.slice(0, 8)}-${step.phase}-${step.module}-${launchOf(step)}`.replace(/[^a-z0-9-]/gu, '-');
}

export type CommandRunner = (command: string, args: readonly string[]) => Promise<{code: number; stdout: string}>;
const defaultRunner: CommandRunner = (command, args) => new Promise(resolvePromise => {
  execFile(command, [...args], {encoding: 'utf8', timeout: 30_000}, (error, stdout) => {
    resolvePromise({code: error ? (typeof (error as {code?: unknown}).code === 'number' ? (error as {code: number}).code : 1) : 0, stdout: stdout ?? ''});
  });
});

/** Start time of a process (seconds since the epoch), from /proc; null when it is gone. */
function processStart(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
    const boot = Number(/^btime (\d+)$/mu.exec(readFileSync('/proc/stat', 'utf8'))?.[1]);
    return Number.isFinite(ticks) && Number.isFinite(boot) ? boot + ticks / 100 : null;
  } catch {
    return null;
  }
}

const tailOf = async (path: string) => (await readFile(path, 'utf8').catch(() => '')).slice(-OUTPUT_LIMIT);
const SEVERITY_RANK: Record<string, number> = {alta: 0, media: 1, baixa: 2, informativa: 3};
const bySeverity = <T extends {severity: string}>(items: readonly T[]) => [...items].sort((a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9));

/** Real dependencies of the round driver in the gateway: module children in their own units, the ledger, the repository and the
 * conversation. `run` and `systemd` are for tests (a fake systemd-run). */
export function roundDriverDeps(config: Installation, ledger: Ledger, installationPath: string,
  options: {signal?: AbortSignal; run?: CommandRunner; systemd?: boolean} = {}): RoundDriverDeps {
  const pool = ledger.pool;
  const run = options.run ?? defaultRunner;
  let systemd: Promise<boolean> | undefined = options.systemd === undefined ? undefined : Promise.resolve(options.systemd);
  const hasSystemd = () => systemd ??= run('systemd-run', ['--user', '--quiet', '--wait', '--collect', '--', '/bin/true']).then(result => result.code === 0);
  const projectOf = (projectId: string) => {
    const project = [config.project, ...config.projects].find(item => item.id === projectId);
    if (!project) throw new Refusal('NOT_FOUND', 404);
    return project;
  };
  const withExamAuthority = async <T>(round: RoundRow, module: RoundModule, body: (authority: Authority) => Promise<T>): Promise<T> => {
    const exam = await ledger.ensureExamContext(round.principal, round.projectId, module === 'seguranca' ? 'verify' : module as never);
    let authority: Authority;
    try {
      authority = await ledger.acquire(round.principal, exam.contextId, randomUUID(), 'personal-rodada', 60);
    } catch (error) {
      if (error instanceof Refusal && error.code === 'MANAGER_ACTIVE') throw new Refusal('VERIFY_ALREADY_RUNNING', 409);
      throw error;
    }
    try {
      return await body(authority);
    } finally {
      await releasePersonalVerifyLease({pool: {query: (sql, params) => pool.query(sql, (params ?? []) as never[])}}, authority)
        .catch(() => undefined /* an unreleased lease expires by itself */);
    }
  };
  /** The ledger's view of a launch whose child left no result file: its run, or lost (a requeue, never an attempt). */
  const recover = async (round: RoundRow, step: RoundStep): Promise<ExamOutcome | 'running'> => {
    const since = step.launchedAt ?? round.startedAt;
    const lost: ExamOutcome = {kind: 'requeue', code: 'ROUND_STEP_LOST', runId: null};
    if (step.module === 'design') {
      const row = (await readVerificationProgress(config.dataDirectory, round.projectId, {all: true}))
        .filter(item => item.module === 'design' && new Date(item.startedAt) >= since).at(-1);
      if (!row) return lost;
      if (row.status === 'running') return 'running';
      return row.status === 'done' ? {kind: 'done', runId: row.id} : row.status === 'stopped'
        ? {kind: 'breaker', code: row.lastFailureCode ?? 'EXAM_BREAKER', runId: row.id} : lost;
    }
    if (step.detail.mode === 'recheck') return lost;
    const found = (await pool.query(`SELECT id::text AS id, status FROM ac_verify_runs WHERE project_id=$1 AND module=$2 AND created_at >= $3
      AND report_dir <> 'discarded' AND report_dir NOT LIKE 'discarded:%' ORDER BY created_at DESC LIMIT 1`,
    [round.projectId, step.module === 'seguranca' ? 'verify' : step.module, since])).rows[0];
    if (!found) return lost;
    if (found.status === 'running') return 'running';
    return found.status === 'done' ? {kind: 'done', runId: String(found.id)} : lost;
  };
  const alive = async (step: RoundStep): Promise<boolean> => {
    if (step.unit) {
      const state = (await run('systemctl', ['--user', 'is-active', `${step.unit}.service`])).stdout.trim();
      return ['active', 'activating', 'deactivating', 'reloading'].includes(state);
    }
    if (step.pid === null) return false;
    const started = processStart(step.pid);
    // A reused PID belongs to another program: the round's child started inside the launch window, not before it.
    return started !== null && (!step.launchedAt || started >= step.launchedAt.getTime() / 1000 - 5);
  };
  return {
    pool,
    settings: {accountRoles: config.accountRoles, accountCaps: config.accountCaps, examTeam: config.examTeam},
    projectIds: () => [config.project, ...config.projects].map(item => item.id),
    async promotionPaused() {
      return lstat(roundPromotionMarker(config.dataDirectory)).then(() => true, () => false);
    },
    async correctionPolicy(round) {
      const project = [config.project, ...config.projects].find(item => item.id === round.projectId);
      const auto = (await pool.query('SELECT auto_approve_plans FROM ac_projects WHERE id=$1', [round.projectId]).catch(() => ({rows: [] as {auto_approve_plans?: boolean}[]}))).rows[0];
      return {limit: project?.economy?.roundCorrectionLimit ?? DEFAULT_ROUND_CORRECTION_LIMIT, autoApprove: Boolean(auto?.auto_approve_plans)};
    },
    async launch(round, step): Promise<LaunchedStep> {
      const args = roundChildArgs(installationPath, round.projectId, round, step);
      const directory = roundStepDirectory(config.dataDirectory, round, step);
      await mkdir(directory, {recursive: true, mode: 0o700});
      const wrapper = [join(ROOT, 'scripts', 'personal-rodada-etapa.mjs'), directory, ...args];
      if (await hasSystemd()) {
        const unit = roundStepUnit(round, step);
        // Recorded before the child can ask: its ownership check compares this unit with its own cgroup.
        await pool.query(`UPDATE ac_verification_round_steps SET unit=$4 WHERE round_id=$1 AND phase=$2 AND module=$3 AND status='running'`,
          [step.roundId, step.phase, step.module, unit]);
        const passed = ['HOME', 'AC_DOCKER_SOCKET', 'AC_PERSONAL_EGRESS'].filter(name => process.env[name]).map(name => `--setenv=${name}=${process.env[name]}`);
        const started = await run('systemd-run', ['--user', '--quiet', '--collect', '--unit', unit, '--property=Type=exec',
          '--property=KillMode=control-group', '--property=TimeoutStopSec=30', '--property=UMask=0077',
          '--property=StandardOutput=null', '--property=StandardError=null', `--setenv=PATH=${process.env.PATH ?? '/usr/bin:/bin'}`,
          `--setenv=AC_VERIFICATION_ROUND=${round.id}`, ...passed, `--working-directory=${ROOT}`, '--', process.execPath, ...wrapper]);
        if (started.code !== 0) throw new Refusal('ROUND_LAUNCH_FAILED', 503);
        return {unit, pid: null};
      }
      // Without a user systemd: a detached process group, outside the gateway's lifetime as far as the host allows.
      const child = spawn(process.execPath, wrapper, {cwd: ROOT, detached: true, stdio: 'ignore', env: {...process.env, AC_VERIFICATION_ROUND: round.id}});
      child.unref();
      if (!child.pid) throw new Refusal('ROUND_LAUNCH_FAILED', 503);
      await pool.query(`UPDATE ac_verification_round_steps SET pid=$4 WHERE round_id=$1 AND phase=$2 AND module=$3 AND status='running'`,
        [step.roundId, step.phase, step.module, child.pid]);
      return {unit: null, pid: child.pid};
    },
    async probe(round, step) {
      const directory = roundStepDirectory(config.dataDirectory, round, step);
      const result = await readFile(join(directory, 'result.json'), 'utf8').then(text => JSON.parse(text) as {exitCode: number | null}, () => null);
      if (result) {
        const [stdout, stderr] = await Promise.all([tailOf(join(directory, 'stdout.txt')), tailOf(join(directory, 'stderr.txt'))]);
        const runId = /^AC_EXAM_RUN=([0-9a-f-]{36})$/mu.exec(stderr)?.[1] ?? /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/u.exec(stdout)?.[0] ?? null;
        return classifyExamOutcome({exitCode: result.exitCode, stdout, stderr, progress: readProgress(config.dataDirectory, round.projectId, runId)});
      }
      if (await alive(step)) return 'running';
      return recover(round, step);
    },
    async kill(_round, step) {
      if (step.unit) { await run('systemctl', ['--user', 'stop', `${step.unit}.service`]); return; }
      if (step.pid !== null && await alive(step)) {
        try { process.kill(-step.pid, 'SIGTERM'); } catch { /* already gone */ }
      }
    },
    async findingCounts(round, module, runId): Promise<FindingCounts> {
      const found: FindingCounts = {confirmado: 0, provavel: 0, reaberto: 0, descartado: 0, fechado: 0};
      if (module === 'design') {
        for (const item of (await readDesignReport(config.dataDirectory, round.projectId, runId)).achados) {
          if (item.status in found) found[item.status as keyof FindingCounts] += 1;
        }
        return found;
      }
      for (const row of (await pool.query('SELECT status, count(*)::int AS n FROM ac_verify_findings WHERE run_id=$1 GROUP BY status', [runId])).rows) {
        if (row.status in found) found[row.status as keyof FindingCounts] = Number(row.n);
      }
      return found;
    },
    async requestCorrections(round, step): Promise<CorrectionRequest> {
      const runId = String(step.detail.sourceRunId);
      const project = projectOf(round.projectId);
      const budget = typeof step.detail.probableBudget === 'number' ? step.detail.probableBudget : Infinity;
      if (step.module === 'design') {
        const contextId = await mainContext(pool, round.projectId);
        if (!contextId) throw new Refusal('VERIFY_CONTEXT_REQUIRED', 409);
        const all = (await readDesignReport(config.dataDirectory, round.projectId, runId)).achados;
        const achados = [...all.filter(item => item.status === 'confirmado' || item.status === 'reaberto'),
          ...bySeverity(all.filter(item => item.status === 'provavel')).slice(0, budget)];
        const messageLocalIds: string[] = [];
        for (let index = 0; index < achados.length; index += 20) {
          const chunk = achados.slice(index, index + 20);
          const localId = `rodada-${round.id}-design-fix-${digest(chunk.map(item => item.id)).slice(0, 12)}`;
          const text = designCorrectionText(round.projectId, runId, chunk);
          await enqueuePersonalOwner(pool, contextId, localId, text);
          if (await readPersonalOwnerText(pool, contextId, localId) !== text) throw new Refusal('CHAT_MESSAGE_CONFLICT');
          messageLocalIds.push(localId);
        }
        return {messageLocalIds, findingIds: achados.map(item => item.id), refused: []};
      }
      const rows = (await pool.query(`SELECT achado_id, status, severity, file FROM ac_verify_findings WHERE run_id=$1 AND status = ANY($2::text[]) ORDER BY achado_id`,
        [runId, OPEN_STATUSES])).rows as {achado_id: string; status: string; severity: string; file: string}[];
      // Confirmed first; probable ones by severity, only as many as the round's ceiling leaves.
      const selected = [...rows.filter(row => row.status !== 'provavel'), ...bySeverity(rows.filter(row => row.status === 'provavel')).slice(0, budget)]
        .map(row => ({id: String(row.achado_id), file: String(row.file ?? '')}));
      const batches = groupCorrectionFindings(selected, step.module === 'dependencias', MAX_FINDINGS_PER_CORRECTION_PLAN)
        .map(group => group.items.map(item => item.id));
      return withExamAuthority(round, step.module, async authority => {
        const messageLocalIds = new Set<string>(), findingIds: string[] = [], refused: {id: string; code: string}[] = [];
        const send = (achadoIds: string[]) => requestModuleCorrection(ledger, round.principal, authority, {
          runId, achadoIds, dataDirectory: config.dataDirectory, projectId: round.projectId, repoPath: project.repo, includeProbable: true,
        });
        for (const batch of batches) {
          try {
            const receipt = await send(batch);
            for (const id of receipt.messageLocalIds ?? [receipt.messageLocalId]) messageLocalIds.add(id);
            findingIds.push(...batch);
          } catch {
            // One finding that cannot become a task (a removed file, a protected path) must not hold back the others in the batch.
            for (const id of batch) {
              try {
                const receipt = await send([id]);
                for (const localId of receipt.messageLocalIds ?? [receipt.messageLocalId]) messageLocalIds.add(localId);
                findingIds.push(id);
              } catch (error) {
                refused.push({id, code: error instanceof Refusal ? error.code : 'ROUND_CORRECTION_FAILED'});
              }
            }
          }
        }
        return {messageLocalIds: [...messageLocalIds], findingIds, refused};
      });
    },
    async correctionStates(round, localIds) {
      const contextId = await mainContext(pool, round.projectId);
      const states: Record<string, CorrectionState> = {};
      for (const localId of localIds) states[localId] = contextId ? await correctionState(pool, contextId, localId) : 'ausente';
      return states;
    },
    async head(round) {
      return gitHead(projectOf(round.projectId).repo);
    },
    async changedFiles(round, base) {
      if (!/^[a-f0-9]{40}$/u.test(base)) return null;
      const out = await git(projectOf(round.projectId).repo, ['diff', '--name-only', '-z', base, 'HEAD']);
      return out.split('\0').filter(Boolean).slice(0, 5000);
    },
    async notify(round, localId, text) {
      if (options.signal?.aborted) return;
      await publishRoundNotice(pool, round.projectId, localId, text);
    },
  };
}

/** Gateway: advances every open round every 30 s, like the other personal supervisors. Returns the stop function. */
export function watchVerificationRounds(config: Installation, ledger: Ledger, installationPath: string, signal: AbortSignal, everyMs = 30_000): () => void {
  const driver = new VerificationRoundDriver(roundDriverDeps(config, ledger, resolve(installationPath), {signal}));
  const tick = () => { if (!signal.aborted) void driver.tick().catch(error => logContainedFailure('VERIFICATION_ROUND_TICK_FAILED', error)); };
  tick();
  const timer = setInterval(tick, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
