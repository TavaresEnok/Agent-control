import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import type pg from 'pg';
import {Refusal} from './contracts.ts';
import {resolveAccountAlias, type AccountSettings} from './account-roles.ts';
import {examTeamEntry, type ExamTeamModule} from './exam-team.ts';
import {logContainedFailure} from './failure-log.ts';

/**
 * Verification round (migration 126): the project's manager runs the ten modules in ordered phases.
 *  modulos              modules 1 to 9, at most two at once and never two on the same titular account;
 *  correcoes            confirmed (and, under the ceiling, probable) findings go to the manager as normal requests;
 *  reverificacao        only the modules the corrections touched (module 1 when security-sensitive paths changed, QA always
 *                       when something changed);
 *  design               module 10, the last one, only after everything above is settled (or forced by the owner);
 *  correcoes-design     the design findings, front-end on the delicate tier;
 *  reverificacao-final  QA always, module 1 only when the design corrections touched security-sensitive paths.
 * The gateway advances it (VerificationRoundDriver); `npm run personal:rodada` and the conversation start, read, stop and resume it.
 * Each module child runs in its own transient user unit, so a gateway restart neither kills it nor costs an attempt.
 */
export const ROUND_PHASES = ['modulos', 'correcoes', 'reverificacao', 'design', 'correcoes-design', 'reverificacao-final'] as const;
export type RoundPhase = typeof ROUND_PHASES[number];
export type RoundStatus = 'active' | 'paused' | 'done' | 'incomplete' | 'stopped';
export type RoundModule = ExamTeamModule;
/** Phase (a): module 1 first, then ajust (@claude) and Codex modules alternate as the account rule lets them. */
export const ROUND_MODULE_ORDER: readonly RoundModule[] = ['seguranca', 'qa', 'banco', 'arquitetura', 'conformidade', 'dependencias',
  'prontidao', 'desempenho', 'documentacao'];
/** Never more than two module exams at once in the installation. */
export const MAX_PARALLEL_MODULES = 2;
/** A step that fails this many launches is recorded as failed. Waits, busy seats, quota, breaker stops and restarts do not count. */
export const MAX_STEP_ATTEMPTS = 2;
/** A step put back in the queue (busy, lost, killed by a signal) more often than this is failed, so it cannot loop forever. */
export const MAX_STEP_REQUEUES = 6;
/** Quota, space and pending migrations: the waiting part of the round tries again after this pause (AGENTS.md: every 15 minutes). */
export const RETRY_MS = 15 * 60 * 1000;
/** Findings sent to the manager in one round (`economy.roundCorrectionLimit`). */
export const DEFAULT_ROUND_CORRECTION_LIMIT = 20;
const TERMINAL = new Set(['done', 'failed', 'skipped', 'unavailable']);
const SETTLED = new Set(['concluida', 'descartada', 'falhou', 'respondida', 'ausente']);
const EXAM_PHASES = new Set<RoundPhase>(['modulos', 'reverificacao', 'design', 'reverificacao-final']);
/** Pauses the round lifts by itself at `resume_after`. */
const TIMED_PAUSES = new Set(['ESPACO', 'MIGRACAO']);

export type RoundRow = {
  id: string; projectId: string; principal: string; status: RoundStatus; phase: RoundPhase | 'fim';
  pauseReason: string | null; resumeAfter: Date | null; forceDesign: boolean; skipDesign: boolean; designUrl: string | null;
  baseCommit: string | null; correctionBaseCommit: string | null; designBaseCommit: string | null;
  summary: Record<string, unknown>; startedAt: Date; finishedAt: Date | null;
};
export type StepStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped' | 'unavailable';
export type RoundStep = {
  roundId: string; phase: RoundPhase; module: RoundModule; kind: 'exame' | 'reverificacao' | 'correcao'; ordinal: number;
  status: StepStatus; seatAccount: string | null; attempts: number; unit: string | null; pid: number | null; runId: string | null;
  outcome: string | null; notBefore: Date | null; detail: Record<string, unknown>; launchedAt: Date | null; finishedAt: Date | null;
};
export type FindingCounts = {confirmado: number; provavel: number; reaberto: number; descartado: number; fechado: number};
export type ExamOutcome =
  | {kind: 'done' | 'partial'; runId: string | null; code?: string; skippedSeats?: string[]; recheck?: Record<string, number>}
  | {kind: 'quota' | 'breaker' | 'failed' | 'requeue'; code: string; runId: string | null}
  | {kind: 'wait'; reason: 'ESPACO' | 'MIGRACAO'; code: string; runId: string | null};
export type CorrectionState = 'fila' | 'planejando' | 'aguardando-aprovacao' | 'executando' | 'concluida' | 'descartada' | 'falhou'
  | 'respondida' | 'ausente';

const roundOf = (row: Record<string, unknown>): RoundRow => ({
  id: String(row.id), projectId: String(row.project_id), principal: String(row.principal_id), status: row.status as RoundStatus,
  phase: row.phase as RoundPhase, pauseReason: (row.pause_reason as string | null) ?? null,
  resumeAfter: row.resume_after ? new Date(row.resume_after as string) : null, forceDesign: Boolean(row.force_design),
  skipDesign: Boolean(row.skip_design), designUrl: (row.design_url as string | null) ?? null, baseCommit: (row.base_commit as string | null) ?? null,
  correctionBaseCommit: (row.correction_base_commit as string | null) ?? null, designBaseCommit: (row.design_base_commit as string | null) ?? null,
  summary: (row.summary as Record<string, unknown>) ?? {}, startedAt: new Date(row.started_at as string),
  finishedAt: row.finished_at ? new Date(row.finished_at as string) : null,
});
const stepOf = (row: Record<string, unknown>): RoundStep => ({
  roundId: String(row.round_id), phase: row.phase as RoundPhase, module: row.module as RoundModule, kind: row.kind as RoundStep['kind'],
  ordinal: Number(row.ordinal), status: row.status as StepStatus, seatAccount: (row.seat_account as string | null) ?? null,
  attempts: Number(row.attempts), unit: (row.unit as string | null) ?? null, pid: row.pid === null || row.pid === undefined ? null : Number(row.pid),
  runId: (row.run_id as string | null) ?? null, outcome: (row.outcome as string | null) ?? null,
  notBefore: row.not_before ? new Date(row.not_before as string) : null,
  detail: (row.detail as Record<string, unknown>) ?? {}, launchedAt: row.launched_at ? new Date(row.launched_at as string) : null,
  finishedAt: row.finished_at ? new Date(row.finished_at as string) : null,
});

// ---------------------------------------------------------------- rules (pure)

/** The account of the module's titular examiner seat. The scheduler compares this one, never the reserve a run fell to.
 * Without an exam team every module keeps the fixed Claude examiners, so they all share one account and run one at a time. */
export function titularAccount(module: RoundModule, settings: AccountSettings | undefined): string {
  const entry = examTeamEntry(module, settings);
  if (!entry) return 'claude';
  return resolveAccountAlias(entry.examiner.account, settings) ?? entry.examiner.account;
}

/** Pending steps (in order) that may start now: at most `max` running in all, each on a titular account no running step uses
 * and no account waiting for quota. */
export function pickLaunches<T extends {seatAccount: string | null}>(pending: readonly T[], running: readonly {seatAccount: string | null}[],
  max = MAX_PARALLEL_MODULES, blocked: ReadonlySet<string> = new Set()): T[] {
  const busy = new Set(running.map(step => step.seatAccount ?? ''));
  let slots = max - running.length;
  const picked: T[] = [];
  for (const step of pending) {
    if (slots <= 0) break;
    const account = step.seatAccount ?? '';
    if (busy.has(account) || blocked.has(account)) continue;
    busy.add(account);
    picked.push(step);
    slots -= 1;
  }
  return picked;
}

const SENSITIVE = /(^|[/._-])(auth|authn|authz|login|logout|signin|signup|sign-in|sign-up|session|sessions|senha|password|passwd|token|tokens|oauth|jwt|cookie|cookies|csrf|cors|secur|seguranca|security|permiss|permission|permissions|acl|roles?|rbac|forms?|formulario|routes?|router|routing|rotas?|middleware|middlewares|guard|guards|crypto|secret|secrets|credential|credentials|api|controllers?|handlers?|endpoints?|upload|uploads)([/._-]|$)/i;
/** Changed paths that make module 1 run again: authentication, login, forms, routes and other security-sensitive places. */
export function isSecuritySensitivePath(path: string): boolean {
  return SENSITIVE.test(path) || /\.(env|pem|key)$/i.test(path);
}

/** Modules to re-check after the corrections of phase (b): the modules whose findings were corrected, module 1 when a changed
 * path is security-sensitive and QA whenever something changed. `changedFiles` null (unknown) is treated as sensitive. */
export function affectedModules(input: {corrected: readonly RoundModule[]; changedFiles: readonly string[] | null}): RoundModule[] {
  const {changedFiles} = input;
  if (changedFiles !== null && changedFiles.length === 0) return [];
  const chosen = new Set<RoundModule>(input.corrected.filter(module => module !== 'design'));
  chosen.add('qa');
  if (changedFiles === null || changedFiles.some(isSecuritySensitivePath)) chosen.add('seguranca');
  return ROUND_MODULE_ORDER.filter(module => chosen.has(module));
}

/** Phase (f): QA always, module 1 only when the design corrections touched security-sensitive paths (or the change is unknown). */
export function finalModules(changedFiles: readonly string[] | null): RoundModule[] {
  return changedFiles === null || changedFiles.some(isSecuritySensitivePath) ? ['seguranca', 'qa'] : ['qa'];
}

const SPACE_CODES = new Set(['PERSONAL_DISK_FULL', 'PERSONAL_DISK_UNAVAILABLE']);
const MIGRATION_CODES = new Set(['MIGRATIONS_PENDING', 'MIGRATION_CHANGED', 'MIGRATIONS_AHEAD']);
const BUSY_CODES = new Set(['VERIFY_ALREADY_RUNNING', 'DESIGN_BUSY', 'CAPACITY_BUSY', 'CAPACITY_QUEUED', 'ROUND_STEP_LOST', 'SINAL', 'EXAM_INTERRUPTED']);
const QUOTA_CODES = new Set(['PROVIDER_USAGE_LIMIT', 'NO_ELIGIBLE_CAPACITY']);
/** The report was saved, but partial: its findings still go to the corrections. */
const PARTIAL_CODES = new Set(['VERIFY_EXAM_INCOMPLETE', 'MODULE_EXAM_INCOMPLETE', 'VERIFY_TOOLS_FAILED']);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/u;

/** The machine lines every module CLI writes on stderr: its run id as soon as it has one and its refusal code before it exits. */
export function examMachineLine(kind: 'run' | 'code', value: string): string {
  return kind === 'run' ? `AC_EXAM_RUN=${value}` : `AC_EXAM_CODE=${value}`;
}

/** Writes the refusal code of a failed module CLI as its machine line on stderr, for the round to classify (never the text). */
export function printExamCode(error: unknown): void {
  const raw = error instanceof Refusal ? error.code : error instanceof Error ? error.message : '';
  const code = /^[A-Z][A-Z0-9_]{1,79}$/u.test(raw) ? raw : (error as {code?: unknown} | null)?.code;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,79}$/u.test(code)) console.error(examMachineLine('code', code));
}

/** Outcome of a refusal or stop code. Waits and busy seats never spend an attempt. */
export function outcomeForCode(code: string, runId: string | null, progressStatus?: string): ExamOutcome {
  if (QUOTA_CODES.has(code)) return {kind: 'quota', code: 'PROVIDER_USAGE_LIMIT', runId};
  if (SPACE_CODES.has(code)) return {kind: 'wait', reason: 'ESPACO', code, runId};
  if (MIGRATION_CODES.has(code)) return {kind: 'wait', reason: 'MIGRACAO', code, runId};
  if (BUSY_CODES.has(code)) return {kind: 'requeue', code, runId};
  if (progressStatus === 'stopped') return {kind: 'breaker', code, runId};
  if (PARTIAL_CODES.has(code) && runId) return {kind: 'partial', code, runId};
  return {kind: 'failed', code, runId};
}

/** How a module child ended: its exit status (null: killed by a signal), its output and its progress file (andamento/<runId>.json).
 * Classified by code: the AC_EXAM_CODE line, else the progress file's lastFailureCode; never by the wording of a message. */
export function classifyExamOutcome(input: {exitCode: number | null; stdout: string; stderr: string;
  progress?: {status?: string; lastFailureCode?: string; skippedSeats?: string[]} | null}): ExamOutcome {
  const runId = /^AC_EXAM_RUN=([0-9a-f-]{36})$/mu.exec(input.stderr)?.[1] ?? UUID.exec(input.stdout)?.[0] ?? null;
  const progress = input.progress ?? null;
  const recheck: Record<string, number> = {};
  for (const match of input.stdout.matchAll(/^ACH-\d{3,4} (fechado|reaberto|pendente|confirmado|descartado)\b/gmu)) {
    recheck[match[1]!] = (recheck[match[1]!] ?? 0) + 1;
  }
  if (input.exitCode === 0) {
    return {kind: 'done', runId, ...(progress?.skippedSeats?.length ? {skippedSeats: progress.skippedSeats} : {}),
      ...(Object.keys(recheck).length ? {recheck} : {})};
  }
  if (input.exitCode === null) return {kind: 'requeue', code: 'SINAL', runId};
  const machine = [...input.stderr.matchAll(/^AC_EXAM_CODE=([A-Z][A-Z0-9_]{1,79})$/gmu)].at(-1)?.[1];
  const code = machine ?? progress?.lastFailureCode ?? (progress?.status === 'stopped' ? 'EXAM_BREAKER' : `EXIT_${input.exitCode}`);
  return outcomeForCode(code, runId, progress?.status);
}

// ---------------------------------------------------------------- store

async function openRound(db: pg.Pool | pg.PoolClient, projectId: string, lock = false): Promise<RoundRow | null> {
  const row = (await db.query(`SELECT * FROM ac_verification_rounds WHERE project_id=$1 AND status IN ('active','paused')${lock ? ' FOR UPDATE' : ''}`,
    [projectId])).rows[0];
  return row ? roundOf(row) : null;
}
export async function latestRound(pool: pg.Pool, projectId: string): Promise<RoundRow | null> {
  const row = (await pool.query('SELECT * FROM ac_verification_rounds WHERE project_id=$1 ORDER BY started_at DESC, id LIMIT 1', [projectId])).rows[0];
  return row ? roundOf(row) : null;
}
export async function roundSteps(db: pg.Pool | pg.PoolClient, roundId: string): Promise<RoundStep[]> {
  const order = ROUND_PHASES.map((phase, index) => `WHEN '${phase}' THEN ${index}`).join(' ');
  return (await db.query(`SELECT * FROM ac_verification_round_steps WHERE round_id=$1 ORDER BY CASE phase ${order} END, ordinal`,
    [roundId])).rows.map(stepOf);
}
async function tx<T>(pool: pg.Pool, run: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const result = await run(c);
    await c.query('COMMIT');
    return result;
  } catch (error) {
    await c.query('ROLLBACK').catch(() => undefined /* the original error is what the caller sees */);
    throw error;
  } finally {
    c.release();
  }
}
async function insertSteps(c: pg.PoolClient, roundId: string, phase: RoundPhase, kind: RoundStep['kind'],
  modules: readonly {module: RoundModule; detail?: Record<string, unknown>; status?: StepStatus; outcome?: string}[]) {
  for (const [ordinal, item] of modules.entries()) {
    await c.query(`INSERT INTO ac_verification_round_steps(round_id,phase,module,kind,ordinal,status,detail,outcome,finished_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $6='pending' THEN NULL ELSE clock_timestamp() END) ON CONFLICT (round_id,phase,module) DO NOTHING`,
    [roundId, phase, item.module, kind, ordinal, item.status ?? 'pending', item.detail ?? {}, item.outcome ?? null]);
  }
}

/** HEAD of a repository, or null. */
export function gitHead(repo: string): Promise<string | null> {
  return new Promise(resolvePromise => {
    execFile('/usr/bin/git', ['-C', repo, 'rev-parse', 'HEAD'], {encoding: 'utf8', timeout: 10_000,
      env: {PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0'}},
    (error, stdout) => {
      const commit = (stdout ?? '').trim();
      resolvePromise(error || !/^[a-f0-9]{40}$/u.test(commit) ? null : commit);
    });
  });
}

/** Opens the project's round with the nine modules of phase (a) pending. A project has one open round at a time. */
export async function startRound(pool: pg.Pool, input: {projectId: string; principal: string; designUrl?: string; forceDesign?: boolean;
  baseCommit?: string | null}): Promise<RoundRow> {
  if (input.designUrl !== undefined) assertDesignUrl(input.designUrl);
  return tx(pool, async c => {
    await c.query('SELECT id FROM ac_projects WHERE id=$1 FOR UPDATE', [input.projectId]);
    if (await openRound(c, input.projectId)) throw new Refusal('ROUND_ALREADY_OPEN', 409);
    const id = randomUUID();
    const row = (await c.query(`INSERT INTO ac_verification_rounds(id,project_id,principal_id,status,phase,force_design,design_url,base_commit)
      VALUES($1,$2,$3,'active','modulos',$4,$5,$6) RETURNING *`,
    [id, input.projectId, input.principal, input.forceDesign === true, input.designUrl ?? null, input.baseCommit ?? null])).rows[0];
    await insertSteps(c, id, 'modulos', 'exame', ROUND_MODULE_ORDER.map(module => ({module})));
    return roundOf(row);
  });
}

/** Stops the open round. Running modules are stopped by the driver on its next tick. `c`: inside another transaction. */
export async function stopRound(pool: pg.Pool | pg.PoolClient, projectId: string): Promise<RoundRow> {
  const run = async (c: pg.PoolClient | pg.Pool) => {
    const round = await openRound(c, projectId, true);
    if (!round) throw new Refusal('ROUND_NOT_OPEN', 404);
    const row = (await c.query(`UPDATE ac_verification_rounds SET status='stopped',pause_reason=NULL,resume_after=NULL,
      finished_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1 RETURNING *`, [round.id])).rows[0];
    return roundOf(row);
  };
  return 'connect' in pool && typeof (pool as pg.Pool).totalCount === 'number' ? tx(pool as pg.Pool, run) : run(pool);
}

export type ResumeOptions = {designUrl?: string; forceDesign?: boolean; withoutDesign?: boolean; withProbable?: boolean};
/** Resumes a paused round (breaker, missing design URL, held probable findings, promotion) and runs again the failed modules
 * of the current phase, with their attempts reset. `forceDesign` lets module 10 start
 * before (a)-(c) settle; `withoutDesign` finishes the round without module 10; `withProbable` sends the probable findings held
 * back by the ceiling. */
export async function resumeRound(pool: pg.Pool, projectId: string, options: ResumeOptions = {}): Promise<RoundRow> {
  if (options.designUrl !== undefined) assertDesignUrl(options.designUrl);
  return tx(pool, async c => {
    const round = await openRound(c, projectId, true);
    if (!round) throw new Refusal('ROUND_NOT_OPEN', 404);
    const decision = round.pauseReason === 'PROVAVEIS' ? {probableDecision: options.withProbable ? 'send' : 'skip'}
      : options.withProbable ? {probableDecision: 'send'} : {};
    const row = (await c.query(`UPDATE ac_verification_rounds SET status='active',pause_reason=NULL,resume_after=NULL,
      design_url=COALESCE($2,design_url),force_design=force_design OR $3,skip_design=skip_design OR $4,summary=summary || $5::jsonb,
      updated_at=clock_timestamp() WHERE id=$1 RETURNING *`,
    [round.id, options.designUrl ?? null, options.forceDesign === true, options.withoutDesign === true, JSON.stringify(decision)])).rows[0];
    // The owner fixed the cause: a module of the current phase that spent its attempts runs again. `launches` stays, so a new
    // launch never reuses an old result folder.
    await c.query(`UPDATE ac_verification_round_steps SET status='pending',attempts=0,outcome=NULL,run_id=NULL,unit=NULL,pid=NULL,
      seat_account=NULL,not_before=NULL,launched_at=NULL,finished_at=NULL,detail=detail - 'requeues' - 'lastCode'
      WHERE round_id=$1 AND phase=$2 AND status='failed' AND kind<>'correcao'`, [round.id, row.phase]);
    return roundOf(row);
  });
}

function assertDesignUrl(url: string) {
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new Refusal('ROUND_DESIGN_URL_INVALID', 400); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || url.length > 2048) {
    throw new Refusal('ROUND_DESIGN_URL_INVALID', 400);
  }
}

/** Pauses the open rounds of the installation for a promotion; returns the ids it paused. */
export async function pauseRoundsForPromotion(pool: pg.Pool): Promise<string[]> {
  return (await pool.query(`UPDATE ac_verification_rounds SET status='paused',pause_reason='PROMOCAO',resume_after=NULL,updated_at=clock_timestamp()
    WHERE status='active' RETURNING id`)).rows.map(row => String(row.id));
}
/** Module children of rounds still running, as `module em projeto`. */
export async function runningRoundSteps(pool: pg.Pool): Promise<string[]> {
  return (await pool.query(`SELECT s.module, r.project_id FROM ac_verification_round_steps s JOIN ac_verification_rounds r ON r.id=s.round_id
    WHERE s.status='running' AND s.kind<>'correcao' ORDER BY s.launched_at`)).rows.map(row => `${row.module} em ${row.project_id}`);
}
/** Resumes rounds paused for a promotion, skipping projects whose active context is paused by the owner.
 * With `includeAllPromotionPaused`, also recovers rounds left in `PROMOCAO` by an earlier failed promotion. */
export async function resumeRoundsAfterPromotion(pool: pg.Pool, ids: readonly string[], options: {includeAllPromotionPaused?: boolean} = {}): Promise<{resumed: string[]; keptPaused: string[]}> {
  if (!options.includeAllPromotionPaused && !ids.length) return {resumed: [], keptPaused: []};
  const where = options.includeAllPromotionPaused
    ? `r.status='paused' AND r.pause_reason='PROMOCAO'`
    : `r.id = ANY($1::uuid[]) AND r.status='paused' AND r.pause_reason='PROMOCAO'`;
  const params = options.includeAllPromotionPaused ? [] : [ids];
  const resumed = (await pool.query(`UPDATE ac_verification_rounds r SET status='active',pause_reason=NULL,updated_at=clock_timestamp()
    WHERE ${where}
      AND NOT EXISTS (SELECT 1 FROM ac_contexts c WHERE c.project_id=r.project_id AND NOT c.archived AND c.paused)
    RETURNING r.id`, params)).rows.map(row => String(row.id));
  const keptPaused = (await pool.query(`SELECT r.id FROM ac_verification_rounds r
    WHERE ${where}
      AND EXISTS (SELECT 1 FROM ac_contexts c WHERE c.project_id=r.project_id AND NOT c.archived AND c.paused)`, params)).rows.map(row => String(row.id));
  return {resumed, keptPaused};
}

/** Module name in the round for a CLI module (`verify` is module 1). */
export function roundModuleOf(module: string): RoundModule {
  return (module === 'verify' ? 'seguranca' : module) as RoundModule;
}

export type ProcessIdentity = {cgroup: string; ancestors: number[]};
/** This process's cgroup (the transient unit it runs in) and its ancestors' PIDs, from /proc. */
export function processIdentity(): ProcessIdentity {
  let cgroup = '';
  try { cgroup = readFileSync('/proc/self/cgroup', 'utf8'); } catch { /* not Linux: only the PID chain is compared */ }
  const ancestors: number[] = [];
  let pid = process.ppid;
  for (let depth = 0; depth < 6 && pid > 1; depth += 1) {
    ancestors.push(pid);
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      pid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    } catch {
      break;
    }
  }
  return {cgroup, ancestors};
}

/**
 * The standalone CLIs (`personal:verify`, `personal:<módulo>`, `personal:design`) refuse a module whose step in an open round
 * is not finished. The round's own child passes AC_VERIFICATION_ROUND with the round id, and is allowed only while its step
 * is running and only from inside that step's unit (or under its recorded PID): copying the variable is not enough.
 */
export async function assertRoundAllowsModule(db: pg.Pool | pg.PoolClient, projectId: string, module: string,
  roundId: string | undefined = process.env.AC_VERIFICATION_ROUND, identity: () => ProcessIdentity = processIdentity): Promise<void> {
  const round = await openRound(db, projectId);
  const name = roundModuleOf(module);
  if (roundId) {
    const step = round && roundId === round.id ? (await db.query(`SELECT unit, pid FROM ac_verification_round_steps
      WHERE round_id=$1 AND module=$2 AND status='running' AND kind<>'correcao'`, [round.id, name])).rows[0] : undefined;
    if (!step) throw new Refusal('VERIFY_ROUND_STEP_NOT_RUNNING', 409);
    const me = identity();
    const inUnit = typeof step.unit === 'string' && me.cgroup.includes(`/${step.unit}.service`);
    const underPid = typeof step.pid === 'number' && me.ancestors.includes(step.pid);
    if (!inUnit && !underPid) throw new Refusal('VERIFY_ROUND_STEP_NOT_RUNNING', 409);
    return;
  }
  if (!round) return;
  const owned = await db.query(`SELECT 1 FROM ac_verification_round_steps WHERE round_id=$1 AND module=$2 AND kind<>'correcao'
    AND status IN ('pending','running') LIMIT 1`, [round.id, name]);
  if (owned.rowCount) throw Object.assign(new Refusal('VERIFY_ROUND_OWNS_MODULE', 409), {roundId: round.id});
}

export const ROUND_OWNS_MODULE_TEXT = 'Este módulo pertence à rodada de verificação em andamento neste projeto, que o gerente conduz. '
  + 'Veja com npm run personal:rodada -- <instalação.json> <projeto> status, ou pare a rodada com ... parar.';

// ---------------------------------------------------------------- texts

const MODULE_LABEL: Record<RoundModule, string> = {
  seguranca: 'módulo 1 (segurança)', qa: 'módulo 2 (QA)', arquitetura: 'módulo 3 (arquitetura)', dependencias: 'módulo 4 (dependências)',
  banco: 'módulo 5 (banco)', prontidao: 'módulo 6 (prontidão)', desempenho: 'módulo 7 (desempenho)', documentacao: 'módulo 8 (documentação)',
  conformidade: 'módulo 9 (conformidade)', design: 'módulo 10 (design)',
};
const PHASE_LABEL: Record<RoundPhase | 'fim', string> = {
  modulos: 'exame dos módulos 1 a 9', correcoes: 'correção dos achados', reverificacao: 'reverificação do que as correções tocaram',
  design: 'exame de design (módulo 10)', 'correcoes-design': 'correção dos achados de design', 'reverificacao-final': 'reverificação final',
  fim: 'encerrada',
};
const PAUSE_LABEL: Record<string, string> = {
  ESPACO: 'falta espaço em disco; tenta de novo sozinha',
  MIGRACAO: 'há migração pendente; tenta de novo sozinha',
  DISJUNTOR: 'o disjuntor de infraestrutura parou um exame; confira e retome',
  URL_DESIGN: 'falta a URL de homologação para o design; retome com --url-design <url> ou --sem-design',
  PROMOCAO: 'promoção do Agent Control em andamento; volta sozinha quando o gateway novo estiver estável',
  PROVAVEIS: 'os achados prováveis passaram do teto; retome com --com-provaveis para enviá-los ou sem a opção para seguir',
};
const counts = (value: unknown): FindingCounts => {
  const c = (value ?? {}) as Partial<FindingCounts>;
  return {confirmado: c.confirmado ?? 0, provavel: c.provavel ?? 0, reaberto: c.reaberto ?? 0, descartado: c.descartado ?? 0, fechado: c.fechado ?? 0};
};
function stepLine(step: RoundStep, now = new Date()): string {
  const label = MODULE_LABEL[step.module];
  if (step.kind === 'correcao') {
    const messages = (step.detail.messages as string[] | undefined) ?? [];
    const states = (step.detail.states as Record<string, string> | undefined) ?? {};
    const done = Object.values(states).filter(state => state === 'concluida').length;
    if (step.status === 'pending') return `${label}: correções a enviar ao gerente`;
    if (step.status === 'running') return `${label}: ${messages.length} pedido(s) de correção com o gerente`;
    return `${label}: ${done} de ${messages.length} correção(ões) concluída(s)${step.outcome && step.outcome !== 'OK' ? ` (${step.outcome})` : ''}`;
  }
  if (step.status === 'pending') {
    if (step.notBefore && step.notBefore > now) return `${label}: aguardando cota da conta ${step.seatAccount ?? '?'} até ${step.notBefore.toISOString().slice(11, 16)} UTC`;
    return `${label}: na fila`;
  }
  if (step.status === 'running') return `${label}: em andamento (conta ${step.seatAccount ?? '?'})`;
  if (step.status === 'skipped') return `${label}: pulado (${step.outcome ?? 'sem motivo'})`;
  if (step.status === 'unavailable') return `${label}: indisponível (${step.outcome ?? 'sem cadeira'})`;
  if (step.status === 'failed') return `${label}: falhou (${step.outcome ?? 'sem código'})`;
  const recheck = step.detail.recheck as Record<string, number> | undefined;
  if (recheck) return `${label}: reverificado (${Object.entries(recheck).map(([key, value]) => `${value} ${key}`).join(', ')})`;
  const found = counts(step.detail.findings);
  const seats = (step.detail.skippedSeats as string[] | undefined)?.length;
  return `${label}: ${step.outcome === 'PARCIAL' ? 'parcial' : 'concluído'} (${found.confirmado + found.reaberto} confirmado(s), ${found.provavel} provável(is))${seats ? `, ${seats} cadeira(s) puladas` : ''}`;
}

const STATUS_LABEL: Record<RoundStatus, string> = {active: 'em andamento', paused: 'pausada', done: 'concluída', incomplete: 'incompleta', stopped: 'parada'};
export function roundStatusText(round: RoundRow | null, steps: readonly RoundStep[], now = new Date()): string {
  if (!round) return 'Nenhuma rodada de verificação neste projeto. Inicie com "verificar o projeto" na conversa ou npm run personal:rodada -- <instalação.json> <projeto> iniciar.';
  const status = round.status === 'paused' ? `pausada: ${PAUSE_LABEL[round.pauseReason ?? ''] ?? round.pauseReason}` : STATUS_LABEL[round.status];
  const lines = [`Rodada de verificação ${round.id.slice(0, 8)}: ${status}. Fase: ${PHASE_LABEL[round.phase]}.`];
  for (const phase of ROUND_PHASES) {
    const items = steps.filter(step => step.phase === phase);
    if (!items.length) continue;
    lines.push(`${PHASE_LABEL[phase]}:`, ...items.map(step => `- ${stepLine(step, now)}`));
  }
  return lines.join('\n');
}

/** Exam steps that ended without a usable result: the round is `incomplete` while any exists. */
function unexamined(steps: readonly RoundStep[]): RoundStep[] {
  return steps.filter(step => step.kind !== 'correcao' && step.status !== 'done');
}

/** Closing summary: findings per module, what was fixed, what stays probable or unreviewed and what was never examined. */
export function roundSummaryText(round: RoundRow, steps: readonly RoundStep[]): string {
  const exams = steps.filter(step => step.kind === 'exame' && (step.phase === 'modulos' || step.phase === 'design'));
  const corrections = steps.filter(step => step.kind === 'correcao');
  const missing = unexamined(steps);
  const lines = [`Rodada de verificação ${round.id.slice(0, 8)} ${missing.length ? 'incompleta' : 'concluída'}.`, 'Achados por módulo:'];
  let probable = 0;
  for (const step of exams) {
    if (step.status !== 'done') { lines.push(`- ${stepLine(step)}`); continue; }
    const found = counts(step.detail.findings);
    probable += found.provavel;
    lines.push(`- ${MODULE_LABEL[step.module]}${step.outcome === 'PARCIAL' ? ' (relatório parcial)' : ''}: ${found.confirmado + found.reaberto} confirmado(s), ${found.provavel} provável(is), ${found.descartado} descartado(s)`);
  }
  const fixed = corrections.reduce((total, step) => total
    + Object.values((step.detail.states as Record<string, string> | undefined) ?? {}).filter(state => state === 'concluida').length, 0);
  const sent = corrections.reduce((total, step) => total + ((step.detail.messages as string[] | undefined)?.length ?? 0), 0);
  const refused = corrections.reduce((total, step) => total + ((step.detail.refused as unknown[] | undefined)?.length ?? 0), 0);
  const held = Number(round.summary.probableHeld ?? 0);
  lines.push(`Correções: ${fixed} de ${sent} pedido(s) concluído(s)${refused ? `; ${refused} achado(s) não puderam virar tarefa` : ''}${held ? `; ${held} provável(is) ficaram fora pelo teto` : ''}.`);
  const rechecks = steps.filter(step => step.phase === 'reverificacao' || step.phase === 'reverificacao-final');
  if (rechecks.length) lines.push('Reverificação:', ...rechecks.map(step => `- ${stepLine(step)}`));
  lines.push(`Restam ${probable} achado(s) provável(is) sem confirmação independente.`);
  if (missing.length) lines.push('Sem exame completo:', ...missing.map(step => `- ${MODULE_LABEL[step.module]} (${PHASE_LABEL[step.phase]}): ${step.outcome ?? step.status}`));
  return lines.join('\n');
}

// ---------------------------------------------------------------- driver

export type LaunchedStep = {unit: string | null; pid: number | null};
export type CorrectionRequest = {messageLocalIds: string[]; findingIds: string[]; refused: {id: string; code: string}[]};
export type RoundDriverDeps = {
  pool: pg.Pool;
  settings?: AccountSettings;
  now?: () => Date;
  /** Starts the module child of a step (exam, re-check or design) in its own unit; it outlives the gateway. */
  launch(round: RoundRow, step: RoundStep): Promise<LaunchedStep>;
  /** Where a launched child stands: still running, or its outcome (from its result file, else the ledger; lost is a requeue). */
  probe(round: RoundRow, step: RoundStep): Promise<ExamOutcome | 'running'>;
  /** Stops a child of a stopped round (its whole unit). */
  kill(round: RoundRow, step: RoundStep): Promise<void>;
  /** A promotion of the Agent Control is in progress: nothing new starts. */
  promotionPaused?(): Promise<boolean>;
  /** Projects of the installation; a round of any other (removed) project is skipped. */
  projectIds?(): readonly string[];
  /** The per-round ceiling of findings sent to the manager and whether plans are approved automatically. */
  correctionPolicy?(round: RoundRow): Promise<{limit: number; autoApprove: boolean}>;
  findingCounts(round: RoundRow, module: RoundModule, runId: string): Promise<FindingCounts>;
  /** Turns the source run's confirmed findings, and `detail.probableBudget` probable ones (all when absent), into normal requests. */
  requestCorrections(round: RoundRow, step: RoundStep): Promise<CorrectionRequest>;
  correctionStates(round: RoundRow, localIds: readonly string[]): Promise<Record<string, CorrectionState>>;
  head(round: RoundRow): Promise<string | null>;
  changedFiles(round: RoundRow, base: string): Promise<string[] | null>;
  notify(round: RoundRow, localId: string, text: string): Promise<void>;
};

export class VerificationRoundDriver {
  private busy = false;
  constructor(private readonly deps: RoundDriverDeps) {}
  private now() { return this.deps.now?.() ?? new Date(); }

  /** One pass over every open round. Single-flight: a tick that finds the previous one still busy returns. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      if (await this.deps.promotionPaused?.()) return;
      await this.reapStopped();
      const ids = (await this.deps.pool.query(`SELECT r.id, r.project_id FROM ac_verification_rounds r JOIN ac_projects p ON p.id=r.project_id
        WHERE r.status IN ('active','paused') AND p.archived_at IS NULL ORDER BY r.started_at, r.id`)).rows;
      const known = this.deps.projectIds?.();
      for (const row of ids) {
        if (known && !known.includes(String(row.project_id))) continue;
        try { await this.advance(String(row.id)); } catch (error) { logContainedFailure('VERIFICATION_ROUND_TICK_FAILED', error); }
      }
    } finally {
      this.busy = false;
    }
  }

  private async load(id: string): Promise<RoundRow> {
    return roundOf((await this.deps.pool.query('SELECT * FROM ac_verification_rounds WHERE id=$1', [id])).rows[0]);
  }

  /** Earliest future quota reset when EVERY enabled non-Gemini exam account of the project is currently exhausted;
   * null when at least one account is available or no exam accounts are registered in the DB. */
  private async projectAllExamAccountsExhaustedUntil(projectId: string, now: Date, db: pg.Pool | pg.PoolClient = this.deps.pool): Promise<Date | null> {
    const row = (await db.query<{total: number; available: number; earliest: Date | string | null}>(`
      SELECT count(*)::int AS total,
        count(*) FILTER (WHERE a.exhausted_until IS NULL OR a.exhausted_until <= $2)::int AS available,
        min(a.exhausted_until) AS earliest
      FROM ac_accounts a
      JOIN ac_account_access x ON x.account_id = a.id
      WHERE x.project_id = $1 AND a.enabled AND a.provider <> 'gemini'
    `, [projectId, now.toISOString()])).rows[0];
    if (!row || row.total === 0 || row.available > 0 || !row.earliest) return null;
    const until = new Date(row.earliest);
    return Number.isFinite(until.getTime()) && until > now ? until : null;
  }

  private async reapStopped() {
    const rows = (await this.deps.pool.query(`SELECT s.*, r.project_id FROM ac_verification_round_steps s JOIN ac_verification_rounds r ON r.id=s.round_id
      WHERE s.status='running' AND r.status IN ('done','incomplete','stopped')`)).rows;
    for (const row of rows) {
      const step = stepOf(row);
      if (step.kind !== 'correcao') await this.deps.kill(await this.load(step.roundId), step).catch(error => logContainedFailure('VERIFICATION_ROUND_KILL_FAILED', error));
      await this.deps.pool.query(`UPDATE ac_verification_round_steps SET status='failed',outcome='ROUND_STOPPED',finished_at=clock_timestamp()
        WHERE round_id=$1 AND phase=$2 AND module=$3 AND status='running'`, [step.roundId, step.phase, step.module]);
    }
  }

  private async advance(id: string) {
    let round = await this.load(id);
    await this.reconcile(round);
    round = await this.load(id);
    if (round.status === 'paused') {
      if (!TIMED_PAUSES.has(round.pauseReason ?? '') || !round.resumeAfter || round.resumeAfter > this.now()) return;
      await this.deps.pool.query(`UPDATE ac_verification_rounds SET status='active',pause_reason=NULL,resume_after=NULL,updated_at=clock_timestamp()
        WHERE id=$1 AND status='paused' AND pause_reason=$2`, [id, round.pauseReason]);
      round = await this.load(id);
    }
    if (round.status === 'active' && round.phase === 'modulos'
      && (await roundSteps(this.deps.pool, id)).every(step => step.status === 'pending' && step.attempts === 0)) {
      await this.say(round, `rodada-${id}-inicio`, 'Rodada de verificação iniciada: examino os módulos 1 a 9, no máximo dois por vez e cada um numa conta diferente; '
        + 'depois mando as correções, reverifico o que elas tocaram e deixo o design por último.');
    }
    for (let pass = 0; pass < ROUND_PHASES.length + 1 && round.status === 'active'; pass += 1) {
      const before = `${round.phase}:${round.status}`;
      await this.step(round);
      round = await this.load(id);
      if (`${round.phase}:${round.status}` === before) break;
    }
  }

  /** Every running child is probed each tick: a restart loses nothing, because the outcome lives in its result file and the ledger. */
  private async reconcile(round: RoundRow) {
    const steps = (await roundSteps(this.deps.pool, round.id)).filter(step => step.status === 'running' && step.kind !== 'correcao');
    for (const step of steps) {
      const outcome = await this.deps.probe(round, step).catch((): ExamOutcome | 'running' => 'running');
      if (outcome !== 'running') await this.record(round.id, step, outcome);
    }
  }

  private async step(round: RoundRow) {
    const phase = round.phase as RoundPhase;
    const steps = (await roundSteps(this.deps.pool, round.id)).filter(step => step.phase === phase);
    if (round.forceDesign && (phase === 'modulos' || phase === 'correcoes' || phase === 'reverificacao')) {
      if (steps.some(step => step.status === 'running' && step.kind !== 'correcao')) return;
      await this.deps.pool.query(`UPDATE ac_verification_round_steps SET status='skipped',outcome='DESIGN_FORCADO',finished_at=clock_timestamp()
        WHERE round_id=$1 AND phase IN ('modulos','correcoes','reverificacao') AND status IN ('pending','running')`, [round.id]);
      await this.enterDesign(round);
      return;
    }
    if (phase === 'design' && !steps.length) { await this.enterDesign(round); return; }
    if (EXAM_PHASES.has(phase)) {
      if (steps.every(step => TERMINAL.has(step.status))) { await this.complete(round, phase, steps); return; }
      const now = this.now();
      const allAccountsExhaustedUntil = await this.projectAllExamAccountsExhaustedUntil(round.projectId, now);
      // An account out of quota holds only its own modules; the other account goes on.
      const blocked = new Set(steps.filter(step => step.status === 'pending' && step.notBefore && step.notBefore > now
        && step.outcome === 'PROVIDER_USAGE_LIMIT' && !(step.detail.quotaWaitAllExhausted === true && !allAccountsExhaustedUntil))
        .map(step => step.seatAccount ?? titularAccount(step.module, this.deps.settings)));
      for (const step of steps.filter(item => item.status === 'pending'
        && (!item.notBefore || item.notBefore <= now || (item.detail.quotaWaitAllExhausted === true && !allAccountsExhaustedUntil)))) {
        const account = titularAccount(step.module, this.deps.settings);
        if (blocked.has(account)) continue;
        if (allAccountsExhaustedUntil && allAccountsExhaustedUntil > now) {
          await this.deps.pool.query(`UPDATE ac_verification_round_steps SET outcome=COALESCE(outcome,'PROVIDER_USAGE_LIMIT'),
            not_before=$4,detail=detail || '{"quotaWaitAllExhausted":true}'::jsonb WHERE round_id=$1 AND phase=$2 AND module=$3 AND status='pending'`,
            [step.roundId, step.phase, step.module, allAccountsExhaustedUntil]);
          blocked.add(account);
          continue;
        }
        await this.tryLaunch(round, step, account);
      }
      return;
    }
    await this.correct(round, steps);
    const after = (await roundSteps(this.deps.pool, round.id)).filter(step => step.phase === phase);
    if (after.every(step => TERMINAL.has(step.status))) await this.complete(round, phase, after);
  }

  private async tryLaunch(round: RoundRow, step: RoundStep, account: string) {
    const claimed = await tx(this.deps.pool, async c => {
      // One launch decision at a time in the installation: the count of running modules is exact.
      await c.query("SELECT pg_advisory_xact_lock(hashtext('ac_verification_round_launch'))");
      const current = (await c.query('SELECT status FROM ac_verification_rounds WHERE id=$1 FOR UPDATE', [round.id])).rows[0];
      if (current?.status !== 'active') return false;
      const running = (await c.query(`SELECT seat_account FROM ac_verification_round_steps WHERE status='running' AND kind<>'correcao'`))
        .rows.map(row => ({seatAccount: (row.seat_account as string | null) ?? null}));
      if (!pickLaunches([{seatAccount: account}], running).length) return false;
      // `launches` names the launch's folder and unit: never reused, so an old result file is never read for a new launch.
      const updated = await c.query(`UPDATE ac_verification_round_steps SET status='running',attempts=attempts+1,seat_account=$4,unit=NULL,pid=NULL,
        outcome=NULL,not_before=NULL,launched_at=clock_timestamp(),finished_at=NULL,
        detail=(detail - 'quotaWaitAllExhausted') || jsonb_build_object('launches',COALESCE((detail->>'launches')::int,0)+1) WHERE round_id=$1 AND phase=$2 AND module=$3 AND status='pending'`,
      [step.roundId, step.phase, step.module, account]);
      return updated.rowCount === 1;
    });
    if (!claimed) return;
    const launchedStep = (await roundSteps(this.deps.pool, round.id)).find(item => item.phase === step.phase && item.module === step.module)!;
    try {
      const launched = await this.deps.launch(round, launchedStep);
      await this.deps.pool.query(`UPDATE ac_verification_round_steps SET unit=$4,pid=$5 WHERE round_id=$1 AND phase=$2 AND module=$3 AND status='running'`,
        [step.roundId, step.phase, step.module, launched.unit, launched.pid]);
    } catch (error) {
      const code = error instanceof Refusal ? error.code : 'ROUND_LAUNCH_FAILED';
      await this.record(round.id, launchedStep, {kind: 'failed', code, runId: null});
    }
  }

  /** Records a child's outcome once; the step must still be running (a stopped round already failed it). */
  async record(roundId: string, step: RoundStep, outcome: ExamOutcome) {
    const round = await this.load(roundId);
    const recheck = step.kind === 'reverificacao' && step.detail.mode === 'recheck';
    const runId = outcome.runId ?? (recheck ? String(step.detail.sourceRunId) : null);
    let findings: FindingCounts | undefined;
    if ((outcome.kind === 'done' || outcome.kind === 'partial') && outcome.runId && !recheck) {
      findings = await this.deps.findingCounts(round, step.module, outcome.runId).catch(() => undefined /* sem contagem o resumo só omite os números; o resultado do exame já está gravado */);
    }
    const notices: {localId: string; text: string}[] = [];
    const account = step.seatAccount ?? titularAccount(step.module, this.deps.settings);
    const now = this.now();
    await tx(this.deps.pool, async c => {
      const current = (await c.query('SELECT status, summary FROM ac_verification_rounds WHERE id=$1 FOR UPDATE', [roundId])).rows[0];
      const row = (await c.query('SELECT * FROM ac_verification_round_steps WHERE round_id=$1 AND phase=$2 AND module=$3 FOR UPDATE',
        [step.roundId, step.phase, step.module])).rows[0];
      if (!row || row.status !== 'running') return;
      const existing = stepOf(row);
      const where = [step.roundId, step.phase, step.module];
      const open = current?.status === 'active' || current?.status === 'paused';
      const notified = ((current?.summary as Record<string, unknown> | undefined)?.notified ?? {}) as Record<string, string>;
      if (outcome.kind === 'done' || outcome.kind === 'partial') {
        const detail = {...existing.detail, ...(findings ? {findings} : {}), ...(outcome.skippedSeats ? {skippedSeats: outcome.skippedSeats} : {}),
          ...(outcome.recheck ? {recheck: outcome.recheck} : {}), ...(outcome.kind === 'partial' ? {partialCode: outcome.code} : {})};
        await c.query(`UPDATE ac_verification_round_steps SET status='done',outcome=$6,run_id=$4,detail=$5,finished_at=clock_timestamp()
          WHERE round_id=$1 AND phase=$2 AND module=$3`, [...where, runId, detail, outcome.kind === 'partial' ? 'PARCIAL' : 'OK']);
        // The account answered: a later quota stop of it is a new pause, with a new notice.
        if (notified[`cota-${account}`]) await c.query(`UPDATE ac_verification_rounds SET summary=jsonb_set(summary,'{notified}',(summary->'notified')-$2) WHERE id=$1`,
          [roundId, `cota-${account}`]);
        return;
      }
      const back = `UPDATE ac_verification_round_steps SET status='pending',attempts=GREATEST(attempts-1,0),outcome=$4,
        not_before=$5,detail=detail || $6::jsonb WHERE round_id=$1 AND phase=$2 AND module=$3`;
      const lastRun = {lastRunId: outcome.runId};
      if (outcome.kind === 'quota') {
        // Not the module's fault: the launch does not count and only this account's modules wait.
        // When every usable exam account already has a known future reset, wait until the earliest reset instead of
        // spawning Docker/CLI every 15 minutes; if an owner releases an account early, step() wakes immediately.
        const exhaustedUntil = await this.projectAllExamAccountsExhaustedUntil(round.projectId, now, c);
        const minRetry = new Date(now.getTime() + RETRY_MS);
        const waitAll = Boolean(exhaustedUntil && exhaustedUntil > minRetry);
        const until = waitAll ? exhaustedUntil! : minRetry;
        await c.query(back, [...where, outcome.code, until, JSON.stringify({...lastRun, quotaWaitAllExhausted: waitAll})]);
        if (open && !notified[`cota-${account}`]) {
          await c.query(`UPDATE ac_verification_rounds SET summary=jsonb_set(summary,'{notified}',COALESCE(summary->'notified','{}'::jsonb) || jsonb_build_object($2::text,$3::text)) WHERE id=$1`,
            [roundId, `cota-${account}`, until.toISOString()]);
          notices.push({localId: `rodada-${roundId}-cota-${account}-${until.toISOString()}`,
            text: `COTA: a cota da conta ${account} acabou em todas as cadeiras de ${MODULE_LABEL[step.module]}. Os módulos dessa conta esperam e tento de novo a cada 15 minutos, sem comprar créditos; os da outra conta seguem.`});
        }
        return;
      }
      if (outcome.kind === 'wait' || outcome.kind === 'breaker') {
        await c.query(back, [...where, outcome.code, null, JSON.stringify(lastRun)]);
        if (!open) return;
        const reason = outcome.kind === 'wait' ? outcome.reason : 'DISJUNTOR';
        const resumeAfter = outcome.kind === 'wait' ? new Date(now.getTime() + RETRY_MS) : null;
        await c.query(`UPDATE ac_verification_rounds SET status='paused',pause_reason=$2,resume_after=$3,updated_at=clock_timestamp() WHERE id=$1`,
          [roundId, reason, resumeAfter]);
        if (!notified[reason]) {
          await c.query(`UPDATE ac_verification_rounds SET summary=jsonb_set(summary,'{notified}',COALESCE(summary->'notified','{}'::jsonb) || jsonb_build_object($2::text,$3::text)) WHERE id=$1`,
            [roundId, reason, now.toISOString()]);
          notices.push({localId: `rodada-${roundId}-${reason.toLowerCase()}-${now.toISOString()}`,
            text: reason === 'DISJUNTOR'
              ? `A rodada de verificação pausou: o disjuntor de infraestrutura parou ${MODULE_LABEL[step.module]} (${outcome.code}). Confira o Docker e os serviços e retome com "retomar rodada" ou npm run personal:rodada -- <instalação.json> <projeto> retomar.`
              : `A rodada de verificação pausou (${outcome.code}): ${PAUSE_LABEL[reason]}. ${reason === 'ESPACO' ? 'Libere espaço com a retenção (personal:maintenance) e confira com personal:espaco.' : 'Rode npm run personal:update -- <instalação.json>.'}`});
        }
        return;
      }
      if (outcome.kind === 'requeue') {
        const requeues = Number(existing.detail.requeues ?? 0) + 1;
        if (requeues > MAX_STEP_REQUEUES) {
          await c.query(`UPDATE ac_verification_round_steps SET status='failed',outcome='ROUND_STEP_REQUEUE_LIMIT',finished_at=clock_timestamp(),
            detail=detail || $4::jsonb WHERE round_id=$1 AND phase=$2 AND module=$3`, [...where, JSON.stringify({requeues, lastCode: outcome.code})]);
          return;
        }
        await c.query(back, [...where, outcome.code, null, JSON.stringify({...lastRun, requeues})]);
        return;
      }
      const final = existing.attempts >= MAX_STEP_ATTEMPTS;
      await c.query(`UPDATE ac_verification_round_steps SET status=$4,outcome=$5,run_id=COALESCE($6,run_id),
        finished_at=CASE WHEN $4='failed' THEN clock_timestamp() ELSE NULL END WHERE round_id=$1 AND phase=$2 AND module=$3`,
      [...where, final ? 'failed' : 'pending', outcome.code, outcome.runId]);
    });
    for (const notice of notices) await this.say(round, notice.localId, notice.text);
  }

  private async say(round: RoundRow, localId: string, text: string) {
    await this.deps.notify(round, localId, text).catch(error => logContainedFailure('VERIFICATION_ROUND_NOTICE_FAILED', error));
  }

  private async correct(round: RoundRow, steps: readonly RoundStep[]) {
    for (const step of steps) {
      const where = [step.roundId, step.phase, step.module];
      if (step.status === 'pending') {
        let request: CorrectionRequest;
        try {
          request = await this.deps.requestCorrections(round, step);
        } catch (error) {
          const code = error instanceof Refusal ? error.code : 'ROUND_CORRECTION_FAILED';
          // The module's exam context is busy (a lease): try again on the next tick.
          if (code === 'VERIFY_ALREADY_RUNNING') continue;
          await this.deps.pool.query(`UPDATE ac_verification_round_steps SET status='failed',outcome=$4,finished_at=clock_timestamp()
            WHERE round_id=$1 AND phase=$2 AND module=$3 AND status='pending'`, [...where, code]);
          continue;
        }
        const previous = (step.detail.messages as string[] | undefined) ?? [];
        const messages = [...new Set([...previous, ...request.messageLocalIds])];
        const detail = {...step.detail, messages, findingIds: [...new Set([...((step.detail.findingIds as string[] | undefined) ?? []), ...request.findingIds])],
          refused: request.refused};
        await this.deps.pool.query(`UPDATE ac_verification_round_steps SET status=$4,outcome=$6,detail=$5,launched_at=clock_timestamp(),
          finished_at=CASE WHEN $4='done' THEN clock_timestamp() ELSE NULL END WHERE round_id=$1 AND phase=$2 AND module=$3 AND status='pending'`,
        [...where, messages.length ? 'running' : 'done', detail, messages.length ? null : 'NADA_A_CORRIGIR']);
        continue;
      }
      if (step.status !== 'running') continue;
      const messages = (step.detail.messages as string[] | undefined) ?? [];
      const states = await this.deps.correctionStates(round, messages);
      for (const localId of messages.filter(id => states[id] === 'aguardando-aprovacao')) {
        await this.say(round, `rodada-${round.id}-aprovacao-${localId}`,
          `Rodada de verificação: a correção de ${MODULE_LABEL[step.module]} (${localId}) aguarda a sua aprovação do plano. A rodada espera por ela.`);
      }
      const settled = messages.every(id => SETTLED.has(states[id] ?? ''));
      await this.deps.pool.query(`UPDATE ac_verification_round_steps SET detail=detail || jsonb_build_object('states',$4::jsonb),
        status=CASE WHEN $5 THEN 'done' ELSE status END, outcome=CASE WHEN $5 THEN 'OK' ELSE outcome END,
        finished_at=CASE WHEN $5 THEN clock_timestamp() ELSE finished_at END WHERE round_id=$1 AND phase=$2 AND module=$3 AND status='running'`,
      [...where, JSON.stringify(states), settled]);
    }
  }

  /** Leaves the phase only while every step of it is terminal, read again with the round row locked: resumeRound, which locks
   * it too, may have sent a failed module back to pending after this tick read the steps. False when the phase stays. */
  private async leavePhase(roundId: string, update: (c: pg.PoolClient) => Promise<unknown>): Promise<boolean> {
    return tx(this.deps.pool, async c => {
      const row = (await c.query('SELECT phase FROM ac_verification_rounds WHERE id=$1 FOR UPDATE', [roundId])).rows[0];
      if (!row) return false;
      const busy = await c.query(`SELECT 1 FROM ac_verification_round_steps WHERE round_id=$1 AND phase=$2 AND status IN ('pending','running') LIMIT 1`,
        [roundId, row.phase]);
      if (busy.rowCount) return false;
      await update(c);
      return true;
    });
  }

  private async setPhase(round: RoundRow, phase: RoundPhase, fields: Record<string, string | null> = {}): Promise<boolean> {
    const names = Object.keys(fields);
    const moved = await this.leavePhase(round.id, c => c.query(`UPDATE ac_verification_rounds SET phase=$2,updated_at=clock_timestamp()${names.map((name, index) => `,${name}=$${index + 3}`).join('')}
      WHERE id=$1`, [round.id, phase, ...names.map(name => fields[name])]));
    if (moved) await this.say(round, `rodada-${round.id}-fase-${phase}`, `Rodada de verificação: começa a fase de ${PHASE_LABEL[phase]}.`);
    return moved;
  }

  /** Phase (b) plan under the ceiling: every confirmed finding; probable ones while the total stays under the limit, none when
   * the plans are approved automatically and the total is over it (the owner decides on those). */
  private async planCorrections(round: RoundRow, withFindings: readonly RoundStep[]) {
    const policy = await this.deps.correctionPolicy?.(round) ?? {limit: DEFAULT_ROUND_CORRECTION_LIMIT, autoApprove: false};
    const confirmed = withFindings.reduce((sum, step) => sum + counts(step.detail.findings).confirmado + counts(step.detail.findings).reaberto, 0);
    const probable = withFindings.reduce((sum, step) => sum + counts(step.detail.findings).provavel, 0);
    const over = confirmed + probable > policy.limit;
    let budget = !over ? Infinity : policy.autoApprove ? 0 : Math.max(0, policy.limit - confirmed);
    let held = 0;
    const plan = withFindings.map(step => {
      const found = counts(step.detail.findings);
      const take = Math.min(found.provavel, budget);
      budget -= take;
      held += found.provavel - take;
      return {step, confirmed: found.confirmado + found.reaberto, probableBudget: take, probableHeld: found.provavel - take};
    }).filter(item => item.confirmed > 0 || item.probableBudget > 0 || item.probableHeld > 0);
    const sent = confirmed + (probable - held);
    await this.say(round, `rodada-${round.id}-correcoes-total`, `Rodada de verificação: ${confirmed} achado(s) confirmado(s) e ${probable} provável(is) nos módulos 1 a 9. `
      + `Mando ao gerente ${sent} achado(s) (todos os confirmados primeiro${probable - held ? ` e ${probable - held} provável(is)` : ''}), em pedidos normais com plano e aprovação.`
      + (held ? ` ${held} provável(is) ficaram fora do teto de ${policy.limit} (economy.roundCorrectionLimit)${policy.autoApprove
        ? '; como a aprovação automática está ligada, pergunto antes de mandá-los: depois das correções confirmadas, responda "retomar rodada com prováveis" para enviá-los ou "retomar rodada" para seguir sem eles.'
        : '.'}` : ''));
    await this.deps.pool.query(`UPDATE ac_verification_rounds SET summary=summary || $2::jsonb WHERE id=$1`,
      [round.id, JSON.stringify({probableHeld: held, probableAsk: held > 0 && policy.autoApprove})]);
    return plan;
  }

  private async complete(round: RoundRow, phase: RoundPhase, steps: readonly RoundStep[]) {
    const all = await roundSteps(this.deps.pool, round.id);
    if (phase === 'modulos') {
      const withFindings = steps.filter(step => step.status === 'done' && step.runId && open(step) > 0);
      const plan = withFindings.length ? await this.planCorrections(round, withFindings) : [];
      const sendable = plan.filter(item => item.confirmed > 0 || item.probableBudget > 0);
      if (!plan.length) { await this.enterDesign(round); return; }
      await tx(this.deps.pool, async c => insertSteps(c, round.id, 'correcoes', 'correcao', plan.map(item => ({module: item.step.module,
        detail: {sourceRunId: item.step.runId, probableBudget: item.probableBudget, probableHeld: item.probableHeld},
        ...(sendable.includes(item) ? {} : {status: 'done' as const, outcome: 'PROVAVEIS_RETIDOS'})}))));
      const moved = await this.setPhase(round, 'correcoes', {correction_base_commit: await this.deps.head(round).catch(() => null /* sem o commit base a reverificação trata os arquivos como desconhecidos e reexamina a segurança */)});
      // The phase stayed (a module was resumed): the plan is made again when it completes, with the new findings.
      if (!moved) await this.deps.pool.query(`DELETE FROM ac_verification_round_steps WHERE round_id=$1 AND phase='correcoes'`, [round.id]);
      return;
    }
    if (phase === 'correcoes') {
      const current = await this.load(round.id);
      if (current.summary.probableAsk && !current.summary.probableDecision) {
        await this.deps.pool.query(`UPDATE ac_verification_rounds SET status='paused',pause_reason='PROVAVEIS',updated_at=clock_timestamp() WHERE id=$1 AND status='active'`, [round.id]);
        await this.say(round, `rodada-${round.id}-provaveis`, `Rodada de verificação: as correções confirmadas terminaram. ${current.summary.probableHeld} achado(s) provável(is) ficaram fora do teto. `
          + 'Responda "retomar rodada com prováveis" para mandá-los ao gerente, ou "retomar rodada" para seguir sem eles.');
        return;
      }
      if (current.summary.probableDecision === 'send' && current.summary.probableAsk) {
        await this.deps.pool.query(`UPDATE ac_verification_round_steps SET status='pending',outcome=NULL,finished_at=NULL,
          detail=detail || jsonb_build_object('probableBudget',(detail->>'probableBudget')::int + (detail->>'probableHeld')::int,'probableHeld',0)
          WHERE round_id=$1 AND phase='correcoes' AND COALESCE((detail->>'probableHeld')::int,0) > 0`, [round.id]);
        await this.deps.pool.query(`UPDATE ac_verification_rounds SET summary=summary || '{"probableAsk":false,"probableHeld":0}'::jsonb WHERE id=$1`, [round.id]);
        return;
      }
      const changed = round.correctionBaseCommit ? await this.deps.changedFiles(round, round.correctionBaseCommit).catch(() => null /* lista nula = desconhecida: affectedModules reexamina QA e segurança, o lado seguro */) : null;
      const corrected = steps.filter(step => concluded(step) > 0);
      const modules = corrected.length ? affectedModules({corrected: corrected.map(step => step.module), changedFiles: changed}) : [];
      if (!modules.length) { await this.enterDesign(round); return; }
      const exams = all.filter(step => step.phase === 'modulos');
      await tx(this.deps.pool, async c => insertSteps(c, round.id, 'reverificacao', 'reverificacao', modules.map(module => {
        const correction = corrected.find(step => step.module === module);
        const source = exams.find(step => step.module === module)?.runId ?? null;
        const ids = (correction?.detail.findingIds as string[] | undefined) ?? [];
        // A module whose own findings were corrected re-checks just those findings (cheap); module 1 and the modules added by
        // the changed paths take a new exam, which keeps each module's own scope.
        const recheck = module !== 'seguranca' && source && ids.length > 0 && ids.length <= 20;
        return {module, detail: recheck ? {mode: 'recheck', sourceRunId: source, achadoIds: ids, changedFiles: (changed ?? []).slice(0, 200)}
          : {mode: 'exam', changedFiles: (changed ?? []).slice(0, 200)}};
      })));
      await this.setPhase(round, 'reverificacao');
      return;
    }
    if (phase === 'reverificacao') { await this.enterDesign(round); return; }
    if (phase === 'design') {
      const design = steps.find(step => step.module === 'design');
      if (!design || design.status !== 'done' || !design.runId || open(design) === 0) { await this.finish(round); return; }
      await tx(this.deps.pool, async c => insertSteps(c, round.id, 'correcoes-design', 'correcao', [{module: 'design', detail: {sourceRunId: design.runId}}]));
      await this.setPhase(round, 'correcoes-design', {design_base_commit: await this.deps.head(round).catch(() => null /* sem o commit base a reverificação final trata os arquivos como desconhecidos e reexamina a segurança */)});
      return;
    }
    if (phase === 'correcoes-design') {
      const correction = steps.find(step => step.module === 'design');
      if (!correction || concluded(correction) === 0) { await this.finish(round); return; }
      const changed = round.designBaseCommit ? await this.deps.changedFiles(round, round.designBaseCommit).catch(() => null /* lista nula = desconhecida: finalModules reexamina QA e segurança, o lado seguro */) : null;
      await tx(this.deps.pool, async c => insertSteps(c, round.id, 'reverificacao-final', 'reverificacao',
        finalModules(changed).map(module => ({module, detail: {mode: 'exam', changedFiles: (changed ?? []).slice(0, 200)}}))));
      await this.setPhase(round, 'reverificacao-final');
      return;
    }
    await this.finish(round);
  }

  /** Module 10 waits for phases (a)-(c) and for every correction to settle; it needs the homologation URL, or the owner's
   * decision to finish without it. */
  private async enterDesign(round: RoundRow) {
    const current = await this.load(round.id);
    if (current.phase !== 'design' && !await this.setPhase(current, 'design')) return;
    if (current.skipDesign) {
      await tx(this.deps.pool, async c => insertSteps(c, round.id, 'design', 'exame', [{module: 'design', status: 'skipped', outcome: 'SEM_DESIGN'}]));
      await this.finish(current);
      return;
    }
    if (!current.designUrl) {
      await this.deps.pool.query(`UPDATE ac_verification_rounds SET status='paused',pause_reason='URL_DESIGN',updated_at=clock_timestamp() WHERE id=$1 AND status='active'`,
        [round.id]);
      await this.say(round, `rodada-${round.id}-url-design`, 'Rodada de verificação: os módulos 1 a 9 e as correções terminaram. Para o design (módulo 10), '
        + 'informe a URL de homologação ("retomar rodada com design em <url>" ou npm run personal:rodada -- <instalação.json> <projeto> retomar --url-design <url>), '
        + 'ou termine sem ele ("retomar rodada sem design" ou ... retomar --sem-design).');
      return;
    }
    await tx(this.deps.pool, async c => insertSteps(c, round.id, 'design', 'exame', [{module: 'design'}]));
  }

  /** `done` only when every exam has a result; any module never examined (failed, skipped, without design) makes it `incomplete`. */
  private async finish(round: RoundRow) {
    const current = await this.load(round.id);
    const steps = await roundSteps(this.deps.pool, round.id);
    const text = roundSummaryText(current, steps);
    const status = unexamined(steps).length ? 'incomplete' : 'done';
    let finished = false;
    await this.leavePhase(round.id, async c => {
      const updated = await c.query(`UPDATE ac_verification_rounds SET status=$3,phase='fim',finished_at=clock_timestamp(),
        updated_at=clock_timestamp(),summary=summary || jsonb_build_object('text',$2::text) WHERE id=$1 AND status='active'`, [round.id, text, status]);
      finished = updated.rowCount === 1;
    });
    if (finished) await this.say(round, `rodada-${round.id}-fim`, text);
  }
}

/** Confirmed, reopened and probable findings of a finished exam step: what phase (b) considers. */
function open(step: RoundStep): number {
  const found = counts(step.detail.findings);
  return found.confirmado + found.reaberto + found.provavel;
}
function concluded(step: RoundStep): number {
  return Object.values((step.detail.states as Record<string, string> | undefined) ?? {}).filter(state => state === 'concluida').length;
}

export type RoundCommand = {action: 'iniciar' | 'status' | 'parar' | 'retomar'} & ResumeOptions;
/** Owner words that command the round in the conversation. Imperatives only: a question ("rodada de verificação?") goes to the
 * manager, who answers it, and never opens a round. */
export function personalRoundRequest(text: string): RoundCommand | null {
  const raw = text.trim();
  if (raw.length > 2100 || raw.includes('?')) return null;
  const value = raw.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/gu, '').replace(/[.!]+$/u, '').replace(/\s+/gu, ' ');
  if (/^(verificar|verifique|verifica) (o )?projeto$/u.test(value)
    || /^(iniciar|inicie|comecar|comece|rodar|rode|abrir|abra) (a |uma )?rodada( de verificacao)?$/u.test(value)) return {action: 'iniciar'};
  if (/^(status|andamento|estado) da rodada( de verificacao)?$/u.test(value)) return {action: 'status'};
  if (/^(parar|pare|cancelar|cancele) (a )?rodada( de verificacao)?$/u.test(value)) return {action: 'parar'};
  const resume = /^(retomar|retome|continuar|continue) (a )?rodada( de verificacao)?( .*)?$/u.exec(value);
  if (!resume) return null;
  const rest = (resume[4] ?? '').trim();
  if (!rest) return {action: 'retomar'};
  if (rest === 'sem design' || rest === 'sem o design') return {action: 'retomar', withoutDesign: true};
  if (rest === 'com provaveis' || rest === 'com os provaveis') return {action: 'retomar', withProbable: true};
  if (/^(forcando|forcar) (o )?design$/u.test(rest)) return {action: 'retomar', forceDesign: true};
  const url = /^com (o )?design em (https?:\/\/\S+)$/u.test(rest) ? /(https?:\/\/\S+)$/u.exec(raw)?.[1] : undefined;
  return url ? {action: 'retomar', designUrl: url} : null;
}

/** Conversation reply to a round command. The gateway driver does the work; this only opens, reads, stops or resumes. */
export async function roundConversationReply(pool: pg.Pool, input: {projectId: string; principal: string;
  action: RoundCommand['action'] | RoundCommand; head?: () => Promise<string | null>}): Promise<string> {
  const command: RoundCommand = typeof input.action === 'string' ? {action: input.action} : input.action;
  try {
    if (command.action === 'iniciar') {
      const round = await startRound(pool, {projectId: input.projectId, principal: input.principal,
        baseCommit: await input.head?.().catch(() => null /* sem o commit base a rodada começa igual; só a reverificação fica mais ampla */) ?? null});
      return `Rodada de verificação ${round.id.slice(0, 8)} iniciada. Eu examino os módulos 1 a 9, no máximo dois por vez e cada um numa conta diferente, `
        + 'mando as correções como pedidos normais (com plano e aprovação), reverifico só o que elas tocaram e deixo o design por último. '
        + 'Para o design, informe a URL de homologação com "retomar rodada com design em <url>" quando eu pedir. Digite "status da rodada" para acompanhar.';
    }
    if (command.action === 'parar') {
      const round = await stopRound(pool, input.projectId);
      return `Rodada de verificação ${round.id.slice(0, 8)} parada. Os exames em andamento serão interrompidos.`;
    }
    if (command.action === 'retomar') {
      const {action: _action, ...options} = command;
      const round = await resumeRound(pool, input.projectId, options);
      return `Rodada de verificação ${round.id.slice(0, 8)} retomada${options.withoutDesign ? ', para terminar sem o design' : options.designUrl ? ' com a URL do design' : options.forceDesign ? ', com o design forçado' : options.withProbable ? ', mandando os prováveis' : ''}.`;
    }
    const round = await latestRound(pool, input.projectId);
    return roundStatusText(round, round ? await roundSteps(pool, round.id) : []);
  } catch (error) {
    const code = error instanceof Refusal ? error.code : '';
    if (code === 'ROUND_ALREADY_OPEN') return 'Já há uma rodada de verificação aberta neste projeto. Digite "status da rodada" para ver onde ela está.';
    if (code === 'ROUND_NOT_OPEN') return 'Não há rodada de verificação aberta neste projeto.';
    if (code === 'ROUND_DESIGN_URL_INVALID') return 'A URL de homologação do design tem que ser http:// ou https://, sem usuário nem senha.';
    throw error;
  }
}
