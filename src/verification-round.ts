import {randomUUID} from 'node:crypto';
import type pg from 'pg';
import {Refusal} from './contracts.ts';
import {resolveAccountAlias, type AccountSettings} from './account-roles.ts';
import {examTeamEntry, type ExamTeamModule} from './exam-team.ts';
import {logContainedFailure} from './failure-log.ts';

/**
 * Verification round (migration 126): the project's manager runs the ten modules in ordered phases.
 *  modulos              modules 1 to 9, at most two at once and never two on the same titular account;
 *  correcoes            confirmed and probable findings go to the manager as normal requests (plan, approval, team);
 *  reverificacao        only the modules the corrections touched (module 1 when security-sensitive paths changed, QA always
 *                       when something changed);
 *  design               module 10, the last one, only after everything above is settled (or forced by the owner);
 *  correcoes-design     the design findings, front-end on the delicate tier;
 *  reverificacao-final  QA always, module 1 only when the design corrections touched security-sensitive paths.
 * The gateway advances it (VerificationRoundDriver); `npm run personal:rodada` and the conversation start, read, stop and resume it.
 */
export const ROUND_PHASES = ['modulos', 'correcoes', 'reverificacao', 'design', 'correcoes-design', 'reverificacao-final'] as const;
export type RoundPhase = typeof ROUND_PHASES[number];
export type RoundStatus = 'active' | 'paused' | 'done' | 'stopped';
export type RoundModule = ExamTeamModule;
/** Phase (a): module 1 first, then ajust (@claude) and Codex modules alternate as the account rule lets them. */
export const ROUND_MODULE_ORDER: readonly RoundModule[] = ['seguranca', 'qa', 'banco', 'arquitetura', 'conformidade', 'dependencias',
  'prontidao', 'desempenho', 'documentacao'];
/** Never more than two module exams at once in the installation. */
export const MAX_PARALLEL_MODULES = 2;
/** A step that fails this many launches (quota and breaker stops do not count) is recorded as failed and the round goes on. */
export const MAX_STEP_ATTEMPTS = 2;
/** Quota exhausted on every seat: the round waits and tries again after this pause (AGENTS.md: every 15 minutes). */
export const QUOTA_RETRY_MS = 15 * 60 * 1000;
const TERMINAL = new Set(['done', 'failed', 'skipped', 'unavailable']);
const SETTLED = new Set(['concluida', 'descartada', 'falhou', 'respondida', 'ausente']);
const EXAM_PHASES = new Set<RoundPhase>(['modulos', 'reverificacao', 'design', 'reverificacao-final']);

export type RoundRow = {
  id: string; projectId: string; principal: string; status: RoundStatus; phase: RoundPhase | 'fim';
  pauseReason: string | null; resumeAfter: Date | null; forceDesign: boolean; designUrl: string | null;
  baseCommit: string | null; correctionBaseCommit: string | null; designBaseCommit: string | null;
  summary: Record<string, unknown>; startedAt: Date; finishedAt: Date | null;
};
export type StepStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped' | 'unavailable';
export type RoundStep = {
  roundId: string; phase: RoundPhase; module: RoundModule; kind: 'exame' | 'reverificacao' | 'correcao'; ordinal: number;
  status: StepStatus; seatAccount: string | null; attempts: number; pid: number | null; runId: string | null;
  outcome: string | null; detail: Record<string, unknown>; launchedAt: Date | null; finishedAt: Date | null;
};
export type FindingCounts = {confirmado: number; provavel: number; reaberto: number; descartado: number; fechado: number};
export type ExamOutcome =
  | {kind: 'done'; runId: string | null; skippedSeats?: string[]; recheck?: Record<string, number>}
  | {kind: 'quota' | 'breaker' | 'failed'; code: string; runId: string | null};
export type CorrectionState = 'fila' | 'planejando' | 'aguardando-aprovacao' | 'executando' | 'concluida' | 'descartada' | 'falhou'
  | 'respondida' | 'ausente';

const roundOf = (row: Record<string, unknown>): RoundRow => ({
  id: String(row.id), projectId: String(row.project_id), principal: String(row.principal_id), status: row.status as RoundStatus,
  phase: row.phase as RoundPhase, pauseReason: (row.pause_reason as string | null) ?? null,
  resumeAfter: row.resume_after ? new Date(row.resume_after as string) : null, forceDesign: Boolean(row.force_design),
  designUrl: (row.design_url as string | null) ?? null, baseCommit: (row.base_commit as string | null) ?? null,
  correctionBaseCommit: (row.correction_base_commit as string | null) ?? null, designBaseCommit: (row.design_base_commit as string | null) ?? null,
  summary: (row.summary as Record<string, unknown>) ?? {}, startedAt: new Date(row.started_at as string),
  finishedAt: row.finished_at ? new Date(row.finished_at as string) : null,
});
const stepOf = (row: Record<string, unknown>): RoundStep => ({
  roundId: String(row.round_id), phase: row.phase as RoundPhase, module: row.module as RoundModule, kind: row.kind as RoundStep['kind'],
  ordinal: Number(row.ordinal), status: row.status as StepStatus, seatAccount: (row.seat_account as string | null) ?? null,
  attempts: Number(row.attempts), pid: row.pid === null || row.pid === undefined ? null : Number(row.pid),
  runId: (row.run_id as string | null) ?? null, outcome: (row.outcome as string | null) ?? null,
  detail: (row.detail as Record<string, unknown>) ?? {}, launchedAt: row.launched_at ? new Date(row.launched_at as string) : null,
  finishedAt: row.finished_at ? new Date(row.finished_at as string) : null,
});
const stepKey = (step: Pick<RoundStep, 'roundId' | 'phase' | 'module'>) => `${step.roundId}:${step.phase}:${step.module}`;

// ---------------------------------------------------------------- rules (pure)

/** The account of the module's titular examiner seat. The scheduler compares this one, never the reserve a run fell to.
 * Without an exam team every module keeps the fixed Claude examiners, so they all share one account and run one at a time. */
export function titularAccount(module: RoundModule, settings: AccountSettings | undefined): string {
  const entry = examTeamEntry(module, settings);
  if (!entry) return 'claude';
  return resolveAccountAlias(entry.examiner.account, settings) ?? entry.examiner.account;
}

/** Pending steps (in order) that may start now: at most `max` running in all, each on a titular account no running step uses. */
export function pickLaunches<T extends {seatAccount: string | null}>(pending: readonly T[], running: readonly {seatAccount: string | null}[],
  max = MAX_PARALLEL_MODULES): T[] {
  const busy = new Set(running.map(step => step.seatAccount ?? ''));
  let slots = max - running.length;
  const picked: T[] = [];
  for (const step of pending) {
    if (slots <= 0) break;
    const account = step.seatAccount ?? '';
    if (busy.has(account)) continue;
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

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/u;
/** How a module child ended: its exit status, its output and its progress file (andamento/<runId>.json). */
export function classifyExamOutcome(input: {exitCode: number | null; stdout: string; stderr: string;
  progress?: {status?: string; lastFailureCode?: string; skippedSeats?: string[]} | null}): ExamOutcome {
  const runId = UUID.exec(input.stdout)?.[0] ?? null;
  const progress = input.progress ?? null;
  const recheck: Record<string, number> = {};
  for (const match of input.stdout.matchAll(/^ACH-\d{3} (fechado|reaberto|pendente|confirmado|descartado)\b/gmu)) {
    recheck[match[1]!] = (recheck[match[1]!] ?? 0) + 1;
  }
  if (input.exitCode === 0) {
    return {kind: 'done', runId, ...(progress?.skippedSeats?.length ? {skippedSeats: progress.skippedSeats} : {}),
      ...(Object.keys(recheck).length ? {recheck} : {})};
  }
  const code = progress?.lastFailureCode;
  if (code === 'PROVIDER_USAGE_LIMIT' || /PROVIDER_USAGE_LIMIT|NO_ELIGIBLE_CAPACITY/u.test(input.stderr)) {
    return {kind: 'quota', code: 'PROVIDER_USAGE_LIMIT', runId};
  }
  if (progress?.status === 'stopped') return {kind: 'breaker', code: code ?? 'EXAM_BREAKER', runId};
  const fromText = /\b([A-Z][A-Z0-9]*_[A-Z0-9_]{2,78})\b/u.exec(input.stderr)?.[1];
  return {kind: 'failed', code: code ?? fromText ?? `EXIT_${input.exitCode ?? 'SINAL'}`, runId};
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
  modules: readonly {module: RoundModule; detail?: Record<string, unknown>}[]) {
  for (const [ordinal, item] of modules.entries()) {
    await c.query(`INSERT INTO ac_verification_round_steps(round_id,phase,module,kind,ordinal,status,detail)
      VALUES($1,$2,$3,$4,$5,'pending',$6) ON CONFLICT (round_id,phase,module) DO NOTHING`,
    [roundId, phase, item.module, kind, ordinal, item.detail ?? {}]);
  }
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

/** Stops the open round. Running modules are stopped by the driver on its next tick. */
export async function stopRound(pool: pg.Pool, projectId: string): Promise<RoundRow> {
  return tx(pool, async c => {
    const round = await openRound(c, projectId, true);
    if (!round) throw new Refusal('ROUND_NOT_OPEN', 404);
    const row = (await c.query(`UPDATE ac_verification_rounds SET status='stopped',pause_reason=NULL,resume_after=NULL,
      finished_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1 RETURNING *`, [round.id])).rows[0];
    return roundOf(row);
  });
}

/** Resumes a paused round (breaker, missing design URL, quota). `forceDesign` lets module 10 start before (a)-(c) settle. */
export async function resumeRound(pool: pg.Pool, projectId: string, options: {designUrl?: string; forceDesign?: boolean} = {}): Promise<RoundRow> {
  if (options.designUrl !== undefined) assertDesignUrl(options.designUrl);
  return tx(pool, async c => {
    const round = await openRound(c, projectId, true);
    if (!round) throw new Refusal('ROUND_NOT_OPEN', 404);
    const row = (await c.query(`UPDATE ac_verification_rounds SET status='active',pause_reason=NULL,resume_after=NULL,
      design_url=COALESCE($2,design_url),force_design=force_design OR $3,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`,
    [round.id, options.designUrl ?? null, options.forceDesign === true])).rows[0];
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

/** Module name in the round for a CLI module (`verify` is module 1). */
export function roundModuleOf(module: string): RoundModule {
  return (module === 'verify' ? 'seguranca' : module) as RoundModule;
}

/**
 * The standalone CLIs (`personal:verify`, `personal:<módulo>`, `personal:design`) refuse a module that an open round owns.
 * The round's own child passes AC_VERIFICATION_ROUND with the round id, and is allowed only while its step is running.
 */
export async function assertRoundAllowsModule(db: pg.Pool | pg.PoolClient, projectId: string, module: string,
  roundId: string | undefined = process.env.AC_VERIFICATION_ROUND): Promise<void> {
  const round = await openRound(db, projectId);
  if (!round) {
    if (roundId) throw new Refusal('VERIFY_ROUND_STEP_NOT_RUNNING', 409);
    return;
  }
  if (roundId === round.id) {
    const running = await db.query(`SELECT 1 FROM ac_verification_round_steps WHERE round_id=$1 AND module=$2 AND status='running'`,
      [round.id, roundModuleOf(module)]);
    if (running.rowCount) return;
    throw new Refusal('VERIFY_ROUND_STEP_NOT_RUNNING', 409);
  }
  throw Object.assign(new Refusal('VERIFY_ROUND_OWNS_MODULE', 409), {roundId: round.id});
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
  COTA: 'cota esgotada em todas as cadeiras; tenta de novo sozinha',
  DISJUNTOR: 'o disjuntor de infraestrutura parou um exame; confira e retome',
  URL_DESIGN: 'falta a URL de homologação para o design; retome com --url-design <url>',
};
const counts = (value: unknown): FindingCounts => {
  const c = (value ?? {}) as Partial<FindingCounts>;
  return {confirmado: c.confirmado ?? 0, provavel: c.provavel ?? 0, reaberto: c.reaberto ?? 0, descartado: c.descartado ?? 0, fechado: c.fechado ?? 0};
};
function stepLine(step: RoundStep): string {
  const label = MODULE_LABEL[step.module];
  if (step.kind === 'correcao') {
    const messages = (step.detail.messages as string[] | undefined) ?? [];
    const states = (step.detail.states as Record<string, string> | undefined) ?? {};
    const done = Object.values(states).filter(state => state === 'concluida').length;
    if (step.status === 'pending') return `${label}: correções a enviar ao gerente`;
    if (step.status === 'running') return `${label}: ${messages.length} pedido(s) de correção com o gerente`;
    return `${label}: ${done} de ${messages.length} correção(ões) concluída(s)${step.outcome && step.outcome !== 'OK' ? ` (${step.outcome})` : ''}`;
  }
  if (step.status === 'pending') return `${label}: na fila`;
  if (step.status === 'running') return `${label}: em andamento (conta ${step.seatAccount ?? '?'})`;
  if (step.status === 'skipped') return `${label}: pulado (${step.outcome ?? 'sem motivo'})`;
  if (step.status === 'unavailable') return `${label}: indisponível (${step.outcome ?? 'sem cadeira'})`;
  if (step.status === 'failed') return `${label}: falhou (${step.outcome ?? 'sem código'})`;
  const recheck = step.detail.recheck as Record<string, number> | undefined;
  if (recheck) return `${label}: reverificado (${Object.entries(recheck).map(([key, value]) => `${value} ${key}`).join(', ')})`;
  const found = counts(step.detail.findings);
  const seats = (step.detail.skippedSeats as string[] | undefined)?.length;
  return `${label}: concluído (${found.confirmado + found.reaberto} confirmado(s), ${found.provavel} provável(is))${seats ? `, ${seats} cadeira(s) puladas` : ''}`;
}

export function roundStatusText(round: RoundRow | null, steps: readonly RoundStep[]): string {
  if (!round) return 'Nenhuma rodada de verificação neste projeto. Inicie com "verificar o projeto" na conversa ou npm run personal:rodada -- <instalação.json> <projeto> iniciar.';
  const status = round.status === 'paused' ? `pausada: ${PAUSE_LABEL[round.pauseReason ?? ''] ?? round.pauseReason}`
    : round.status === 'active' ? 'em andamento' : round.status === 'done' ? 'concluída' : 'parada';
  const lines = [`Rodada de verificação ${round.id.slice(0, 8)}: ${status}. Fase: ${PHASE_LABEL[round.phase]}.`];
  for (const phase of ROUND_PHASES) {
    const items = steps.filter(step => step.phase === phase);
    if (!items.length) continue;
    lines.push(`${PHASE_LABEL[phase]}:`, ...items.map(step => `- ${stepLine(step)}`));
  }
  return lines.join('\n');
}

/** Closing summary: findings per module, what was fixed and what stays probable or unreviewed. */
export function roundSummaryText(round: RoundRow, steps: readonly RoundStep[]): string {
  const exams = steps.filter(step => step.kind === 'exame' && (step.phase === 'modulos' || step.phase === 'design'));
  const corrections = steps.filter(step => step.kind === 'correcao');
  const lines = [`Rodada de verificação ${round.id.slice(0, 8)} concluída.`, 'Achados por módulo:'];
  let probable = 0;
  for (const step of exams) {
    if (step.status !== 'done') { lines.push(`- ${stepLine(step)}`); continue; }
    const found = counts(step.detail.findings);
    probable += found.provavel;
    lines.push(`- ${MODULE_LABEL[step.module]}: ${found.confirmado + found.reaberto} confirmado(s), ${found.provavel} provável(is), ${found.descartado} descartado(s)`);
  }
  const fixed = corrections.reduce((total, step) => total
    + Object.values((step.detail.states as Record<string, string> | undefined) ?? {}).filter(state => state === 'concluida').length, 0);
  const sent = corrections.reduce((total, step) => total + ((step.detail.messages as string[] | undefined)?.length ?? 0), 0);
  const refused = corrections.reduce((total, step) => total + ((step.detail.refused as unknown[] | undefined)?.length ?? 0), 0);
  lines.push(`Correções: ${fixed} de ${sent} pedido(s) concluído(s)${refused ? `; ${refused} achado(s) não puderam virar tarefa` : ''}.`);
  const rechecks = steps.filter(step => step.phase === 'reverificacao' || step.phase === 'reverificacao-final');
  if (rechecks.length) lines.push('Reverificação:', ...rechecks.map(step => `- ${stepLine(step)}`));
  const unreviewed = steps.filter(step => step.status === 'failed' || step.status === 'skipped' || step.status === 'unavailable');
  lines.push(`Restam ${probable} achado(s) provável(is) sem confirmação independente${unreviewed.length ? ` e ${unreviewed.length} etapa(s) sem resultado` : ''}.`);
  return lines.join('\n');
}

// ---------------------------------------------------------------- driver

export type LaunchedExam = {pid: number | null; outcome: Promise<ExamOutcome>};
export type CorrectionRequest = {messageLocalIds: string[]; findingIds: string[]; refused: {id: string; code: string}[]};
export type RoundDriverDeps = {
  pool: pg.Pool;
  settings?: AccountSettings;
  now?: () => Date;
  /** Starts the module child of a step (exam, re-check or design). */
  launch(round: RoundRow, step: RoundStep): Promise<LaunchedExam>;
  /** After a restart: is the recorded child still alive? */
  isAlive(pid: number): boolean;
  /** After a restart, for a dead child: its outcome from ac_verify_runs or its progress file; 'running' waits; null is lost. */
  recover(round: RoundRow, step: RoundStep): Promise<ExamOutcome | 'running' | null>;
  /** Stops a child of a stopped round. */
  kill(pid: number): void;
  findingCounts(round: RoundRow, module: RoundModule, runId: string): Promise<FindingCounts>;
  /** Turns the confirmed and probable findings of the step's source run into normal requests for the project's manager. */
  requestCorrections(round: RoundRow, step: RoundStep): Promise<CorrectionRequest>;
  correctionStates(round: RoundRow, localIds: readonly string[]): Promise<Record<string, CorrectionState>>;
  head(round: RoundRow): Promise<string | null>;
  changedFiles(round: RoundRow, base: string): Promise<string[] | null>;
  notify(round: RoundRow, localId: string, text: string): Promise<void>;
};

export class VerificationRoundDriver {
  private readonly handles = new Map<string, Promise<void>>();
  private busy = false;
  constructor(private readonly deps: RoundDriverDeps) {}
  private now() { return this.deps.now?.() ?? new Date(); }

  /** One pass over every open round. Single-flight: a tick that finds the previous one still busy returns. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.reapStopped();
      const ids = (await this.deps.pool.query(`SELECT id FROM ac_verification_rounds WHERE status IN ('active','paused') ORDER BY started_at, id`))
        .rows.map(row => String(row.id));
      for (const id of ids) {
        try { await this.advance(id); } catch (error) { logContainedFailure('VERIFICATION_ROUND_TICK_FAILED', error); }
      }
    } finally {
      this.busy = false;
    }
  }

  /** Tests: waits for the outcomes of the children launched so far. */
  async settle(): Promise<void> {
    while (this.handles.size) await Promise.all([...this.handles.values()]);
  }

  private async load(id: string): Promise<RoundRow> {
    return roundOf((await this.deps.pool.query('SELECT * FROM ac_verification_rounds WHERE id=$1', [id])).rows[0]);
  }

  private async reapStopped() {
    const rows = (await this.deps.pool.query(`SELECT s.* FROM ac_verification_round_steps s JOIN ac_verification_rounds r ON r.id=s.round_id
      WHERE s.status='running' AND r.status IN ('done','stopped')`)).rows.map(stepOf);
    for (const step of rows) {
      if (step.pid !== null && step.kind !== 'correcao' && this.deps.isAlive(step.pid)) this.deps.kill(step.pid);
      await this.deps.pool.query(`UPDATE ac_verification_round_steps SET status='failed',outcome='ROUND_STOPPED',finished_at=clock_timestamp()
        WHERE round_id=$1 AND phase=$2 AND module=$3 AND status='running'`, [step.roundId, step.phase, step.module]);
    }
  }

  private async advance(id: string) {
    let round = await this.load(id);
    await this.reconcile(round);
    round = await this.load(id);
    if (round.status === 'paused') {
      if (round.pauseReason !== 'COTA' || !round.resumeAfter || round.resumeAfter > this.now()) return;
      await this.deps.pool.query(`UPDATE ac_verification_rounds SET status='active',pause_reason=NULL,resume_after=NULL,updated_at=clock_timestamp()
        WHERE id=$1 AND status='paused' AND pause_reason='COTA'`, [id]);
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

  /** Running steps without a child in this process (a restart): alive children keep running; dead ones are settled from the ledger. */
  private async reconcile(round: RoundRow) {
    const steps = (await roundSteps(this.deps.pool, round.id)).filter(step => step.status === 'running' && step.kind !== 'correcao');
    for (const step of steps) {
      if (this.handles.has(stepKey(step))) continue;
      if (step.pid !== null && this.deps.isAlive(step.pid)) continue;
      const recovered = await this.deps.recover(round, step);
      if (recovered === 'running') continue;
      await this.record(round.id, step, recovered ?? {kind: 'failed', code: 'ROUND_STEP_LOST', runId: null});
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
      const pending = steps.filter(step => step.status === 'pending');
      if (steps.every(step => TERMINAL.has(step.status))) { await this.complete(round, phase, steps); return; }
      for (const step of pending) await this.tryLaunch(round, step);
      return;
    }
    await this.correct(round, steps);
    const after = (await roundSteps(this.deps.pool, round.id)).filter(step => step.phase === phase);
    if (after.every(step => TERMINAL.has(step.status))) await this.complete(round, phase, after);
  }

  private async tryLaunch(round: RoundRow, step: RoundStep) {
    const account = titularAccount(step.module, this.deps.settings);
    const claimed = await tx(this.deps.pool, async c => {
      // One launch decision at a time in the installation: the count of running modules is exact.
      await c.query("SELECT pg_advisory_xact_lock(hashtext('ac_verification_round_launch'))");
      const current = (await c.query("SELECT status FROM ac_verification_rounds WHERE id=$1 FOR UPDATE", [round.id])).rows[0];
      if (current?.status !== 'active') return false;
      const running = (await c.query(`SELECT seat_account FROM ac_verification_round_steps WHERE status='running' AND kind<>'correcao'`))
        .rows.map(row => ({seatAccount: (row.seat_account as string | null) ?? null}));
      if (!pickLaunches([{seatAccount: account}], running).length) return false;
      const updated = await c.query(`UPDATE ac_verification_round_steps SET status='running',attempts=attempts+1,seat_account=$4,pid=NULL,
        outcome=NULL,launched_at=clock_timestamp(),finished_at=NULL WHERE round_id=$1 AND phase=$2 AND module=$3 AND status='pending'`,
      [step.roundId, step.phase, step.module, account]);
      return updated.rowCount === 1;
    });
    if (!claimed) return;
    const launchedStep = {...step, status: 'running' as const, seatAccount: account, attempts: step.attempts + 1};
    const key = stepKey(step);
    let launched: LaunchedExam;
    try {
      launched = await this.deps.launch(round, launchedStep);
    } catch (error) {
      const code = error instanceof Refusal ? error.code : 'ROUND_LAUNCH_FAILED';
      await this.record(round.id, launchedStep, {kind: 'failed', code, runId: null});
      return;
    }
    if (launched.pid !== null) {
      await this.deps.pool.query('UPDATE ac_verification_round_steps SET pid=$4 WHERE round_id=$1 AND phase=$2 AND module=$3 AND status=\'running\'',
        [step.roundId, step.phase, step.module, launched.pid]);
    }
    const handle = launched.outcome
      .catch((): ExamOutcome => ({kind: 'failed', code: 'ROUND_CHILD_FAILED', runId: null}))
      .then(outcome => this.record(round.id, launchedStep, outcome))
      .catch(error => logContainedFailure('VERIFICATION_ROUND_OUTCOME_NOT_RECORDED', error))
      .finally(() => { this.handles.delete(key); });
    this.handles.set(key, handle);
  }

  /** Records a child's outcome once; the step must still be running (a stopped round already failed it). */
  async record(roundId: string, step: RoundStep, outcome: ExamOutcome) {
    const round = await this.load(roundId);
    const runId = outcome.runId ?? (step.kind === 'reverificacao' && step.detail.mode === 'recheck' ? String(step.detail.sourceRunId) : null);
    let findings: FindingCounts | undefined;
    if (outcome.kind === 'done' && outcome.runId && !(step.kind === 'reverificacao' && step.detail.mode === 'recheck')) {
      findings = await this.deps.findingCounts(round, step.module, outcome.runId).catch(() => undefined);
    }
    const notices: {localId: string; text: string}[] = [];
    await tx(this.deps.pool, async c => {
      const current = (await c.query(`SELECT r.status FROM ac_verification_rounds r WHERE r.id=$1 FOR UPDATE`, [roundId])).rows[0];
      const row = (await c.query(`SELECT * FROM ac_verification_round_steps WHERE round_id=$1 AND phase=$2 AND module=$3 FOR UPDATE`,
        [step.roundId, step.phase, step.module])).rows[0];
      if (!row || row.status !== 'running') return;
      const existing = stepOf(row);
      const where = [step.roundId, step.phase, step.module];
      if (outcome.kind === 'done') {
        const detail = {...existing.detail, ...(findings ? {findings} : {}), ...(outcome.skippedSeats ? {skippedSeats: outcome.skippedSeats} : {}),
          ...(outcome.recheck ? {recheck: outcome.recheck} : {})};
        await c.query(`UPDATE ac_verification_round_steps SET status='done',outcome='OK',run_id=$4,detail=$5,pid=NULL,finished_at=clock_timestamp()
          WHERE round_id=$1 AND phase=$2 AND module=$3`, [...where, runId, detail]);
        return;
      }
      const open = current?.status === 'active' || current?.status === 'paused';
      if (outcome.kind === 'quota' || outcome.kind === 'breaker') {
        // Not the module's fault: the launch does not count and the step waits in the queue.
        await c.query(`UPDATE ac_verification_round_steps SET status='pending',attempts=GREATEST(attempts-1,0),outcome=$4,pid=NULL,
          detail=detail || jsonb_build_object('lastRunId',$5::text) WHERE round_id=$1 AND phase=$2 AND module=$3`, [...where, outcome.code, outcome.runId]);
        if (!open) return;
        if (outcome.kind === 'quota') {
          const resumeAfter = new Date(this.now().getTime() + QUOTA_RETRY_MS);
          await c.query(`UPDATE ac_verification_rounds SET status='paused',pause_reason='COTA',resume_after=$2,updated_at=clock_timestamp() WHERE id=$1`,
            [roundId, resumeAfter]);
          notices.push({localId: `rodada-${roundId}-cota-${resumeAfter.toISOString()}`,
            text: `COTA: a rodada de verificação pausou porque a cota acabou em todas as cadeiras de ${MODULE_LABEL[step.module]}. Tento de novo depois de ${resumeAfter.toISOString().slice(11, 16)} UTC, sem comprar créditos.`});
        } else {
          await c.query(`UPDATE ac_verification_rounds SET status='paused',pause_reason='DISJUNTOR',resume_after=NULL,updated_at=clock_timestamp() WHERE id=$1`,
            [roundId]);
          notices.push({localId: `rodada-${roundId}-disjuntor-${step.phase}-${step.module}-${existing.attempts}`,
            text: `A rodada de verificação pausou: o disjuntor de infraestrutura parou ${MODULE_LABEL[step.module]} (${outcome.code}). Confira o Docker e os serviços e retome com "retomar rodada" ou npm run personal:rodada -- <instalação.json> <projeto> retomar.`});
        }
        return;
      }
      const final = existing.attempts >= MAX_STEP_ATTEMPTS;
      await c.query(`UPDATE ac_verification_round_steps SET status=$4,outcome=$5,run_id=COALESCE($6,run_id),pid=NULL,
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
          await this.deps.pool.query(`UPDATE ac_verification_round_steps SET status='failed',outcome=$4,finished_at=clock_timestamp()
            WHERE round_id=$1 AND phase=$2 AND module=$3 AND status='pending'`, [...where, error instanceof Refusal ? error.code : 'ROUND_CORRECTION_FAILED']);
          continue;
        }
        const detail = {...step.detail, messages: request.messageLocalIds, findingIds: request.findingIds, refused: request.refused};
        await this.deps.pool.query(`UPDATE ac_verification_round_steps SET status=$4,outcome=$6,detail=$5,launched_at=clock_timestamp(),
          finished_at=CASE WHEN $4='done' THEN clock_timestamp() ELSE NULL END WHERE round_id=$1 AND phase=$2 AND module=$3 AND status='pending'`,
        [...where, request.messageLocalIds.length ? 'running' : 'done', detail, request.messageLocalIds.length ? null : 'NADA_A_CORRIGIR']);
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

  private async setPhase(round: RoundRow, phase: RoundPhase, fields: Record<string, string | null> = {}) {
    const names = Object.keys(fields);
    await this.deps.pool.query(`UPDATE ac_verification_rounds SET phase=$2,updated_at=clock_timestamp()${names.map((name, index) => `,${name}=$${index + 3}`).join('')}
      WHERE id=$1`, [round.id, phase, ...names.map(name => fields[name])]);
    await this.say(round, `rodada-${round.id}-fase-${phase}`, `Rodada de verificação: começa a fase de ${PHASE_LABEL[phase]}.`);
  }

  private async complete(round: RoundRow, phase: RoundPhase, steps: readonly RoundStep[]) {
    const all = await roundSteps(this.deps.pool, round.id);
    if (phase === 'modulos') {
      const withFindings = steps.filter(step => step.status === 'done' && step.runId && open(step) > 0);
      if (!withFindings.length) { await this.enterDesign(round); return; }
      await tx(this.deps.pool, async c => insertSteps(c, round.id, 'correcoes', 'correcao',
        withFindings.map(step => ({module: step.module, detail: {sourceRunId: step.runId}}))));
      await this.setPhase(round, 'correcoes', {correction_base_commit: await this.deps.head(round).catch(() => null)});
      return;
    }
    if (phase === 'correcoes') {
      const changed = round.correctionBaseCommit ? await this.deps.changedFiles(round, round.correctionBaseCommit).catch(() => null) : null;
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
      await this.setPhase(round, 'correcoes-design', {design_base_commit: await this.deps.head(round).catch(() => null)});
      return;
    }
    if (phase === 'correcoes-design') {
      const correction = steps.find(step => step.module === 'design');
      if (!correction || concluded(correction) === 0) { await this.finish(round); return; }
      const changed = round.designBaseCommit ? await this.deps.changedFiles(round, round.designBaseCommit).catch(() => null) : null;
      await tx(this.deps.pool, async c => insertSteps(c, round.id, 'reverificacao-final', 'reverificacao',
        finalModules(changed).map(module => ({module, detail: {mode: 'exam', changedFiles: (changed ?? []).slice(0, 200)}}))));
      await this.setPhase(round, 'reverificacao-final');
      return;
    }
    await this.finish(round);
  }

  /** Module 10 waits for phases (a)-(c) and for every correction to settle; it needs the homologation URL. */
  private async enterDesign(round: RoundRow) {
    const current = await this.load(round.id);
    if (current.phase !== 'design') await this.setPhase(current, 'design');
    if (!current.designUrl) {
      await this.deps.pool.query(`UPDATE ac_verification_rounds SET status='paused',pause_reason='URL_DESIGN',updated_at=clock_timestamp() WHERE id=$1 AND status='active'`,
        [round.id]);
      await this.say(round, `rodada-${round.id}-url-design`, 'Rodada de verificação: os módulos 1 a 9 e as correções terminaram. Para o design (módulo 10), '
        + 'informe a URL de homologação: npm run personal:rodada -- <instalação.json> <projeto> retomar --url-design <url>.');
      return;
    }
    await tx(this.deps.pool, async c => insertSteps(c, round.id, 'design', 'exame', [{module: 'design'}]));
  }

  private async finish(round: RoundRow) {
    const steps = await roundSteps(this.deps.pool, round.id);
    const text = roundSummaryText(round, steps);
    const updated = await this.deps.pool.query(`UPDATE ac_verification_rounds SET status='done',phase='fim',finished_at=clock_timestamp(),
      updated_at=clock_timestamp(),summary=$2 WHERE id=$1 AND status='active'`, [round.id, {text}]);
    if (updated.rowCount) await this.say(round, `rodada-${round.id}-fim`, text);
  }
}

/** Confirmed, reopened and probable findings of a finished exam step: what phase (b) sends to the manager. */
function open(step: RoundStep): number {
  const found = counts(step.detail.findings);
  return found.confirmado + found.reaberto + found.provavel;
}
function concluded(step: RoundStep): number {
  return Object.values((step.detail.states as Record<string, string> | undefined) ?? {}).filter(state => state === 'concluida').length;
}

/** Owner words that command the round in the conversation. */
export function personalRoundRequest(text: string): 'iniciar' | 'status' | 'parar' | 'retomar' | null {
  const value = text.trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/gu, '').replace(/[.!?]+$/u, '');
  if (value.length > 80) return null;
  if (/^(verificar|verifique|verifica) (o )?projeto$/u.test(value) || /^(iniciar|inicie|comecar|comece|rodar|rode) (a )?rodada( de verificacao)?$/u.test(value)
    || value === 'rodada de verificacao') return 'iniciar';
  if (/^(status|andamento|estado) da rodada( de verificacao)?$/u.test(value) || value === 'rodada') return 'status';
  if (/^(parar|pare|cancelar|cancele) (a )?rodada( de verificacao)?$/u.test(value)) return 'parar';
  if (/^(retomar|retome|continuar|continue) (a )?rodada( de verificacao)?$/u.test(value)) return 'retomar';
  return null;
}

/** Conversation reply to a round command. The gateway driver does the work; this only opens, reads, stops or resumes. */
export async function roundConversationReply(pool: pg.Pool, input: {projectId: string; principal: string;
  action: NonNullable<ReturnType<typeof personalRoundRequest>>; head?: () => Promise<string | null>}): Promise<string> {
  try {
    if (input.action === 'iniciar') {
      const round = await startRound(pool, {projectId: input.projectId, principal: input.principal,
        baseCommit: await input.head?.().catch(() => null) ?? null});
      return `Rodada de verificação ${round.id.slice(0, 8)} iniciada. Eu examino os módulos 1 a 9, no máximo dois por vez e cada um numa conta diferente, `
        + 'mando as correções como pedidos normais (com plano e aprovação), reverifico só o que elas tocaram e deixo o design por último. '
        + 'Para o design, informe a URL de homologação com npm run personal:rodada -- <instalação.json> <projeto> retomar --url-design <url>. Digite "status da rodada" para acompanhar.';
    }
    if (input.action === 'parar') {
      const round = await stopRound(pool, input.projectId);
      return `Rodada de verificação ${round.id.slice(0, 8)} parada. Os exames em andamento serão interrompidos.`;
    }
    if (input.action === 'retomar') {
      const round = await resumeRound(pool, input.projectId);
      return `Rodada de verificação ${round.id.slice(0, 8)} retomada.`;
    }
    const round = await latestRound(pool, input.projectId);
    return roundStatusText(round, round ? await roundSteps(pool, round.id) : []);
  } catch (error) {
    const code = error instanceof Refusal ? error.code : '';
    if (code === 'ROUND_ALREADY_OPEN') return 'Já há uma rodada de verificação aberta neste projeto. Digite "status da rodada" para ver onde ela está.';
    if (code === 'ROUND_NOT_OPEN') return 'Não há rodada de verificação aberta neste projeto.';
    throw error;
  }
}
