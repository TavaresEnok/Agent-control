import {readFileSync} from 'node:fs';
import {stat} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {Refusal} from './contracts.ts';
import pg from 'pg';
import {loadInstallation} from './installation.ts';
import {codexExamTokenNotices, personalAccountRoot} from './personal-health.ts';
import {pollSchedule} from './manager-discipline.ts';
import {readVerificationProgress, type VerificationProgress} from './verify-command.ts';
import {processAlive} from './verify-modules-status.ts';

const USAGE = 'Uso: npm run personal:status -- <instalação.json> [<projeto|runId>] [--esperar [--ate <minutos>]] [--json]';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** Espera sem pgrep: começa em 5 s e cresce até 60 s. */
const WAIT_BASE_MS = 5_000;
const WAIT_MAX_MS = 60_000;
const DEFAULT_WAIT_MINUTES = 24 * 60;
/** With no progress row in the scope after this long, the exam was refused before it began: `--esperar` gives up. */
export const APPEAR_WAIT_MS = 10 * 60_000;
/** A `running` row without a PID whose file has not changed for this long is abandoned. */
export const STALE_WITHOUT_PID_MS = 6 * 60 * 60_000;

export type StatusArgs = {installationPath: string; target?: string; wait: boolean; untilMinutes: number; json: boolean};

export function parseStatusArgs(argv: readonly string[]): StatusArgs {
  const positional: string[] = [];
  let wait = false;
  let json = false;
  let until: number | undefined;
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at]!;
    if (arg === '--esperar') wait = true;
    else if (arg === '--json') json = true;
    else if (arg === '--ate') {
      const value = Number(argv[++at]);
      if (!Number.isFinite(value) || value <= 0 || value > 7 * 24 * 60) throw new Refusal('STATUS_USAGE', 400);
      until = value;
    } else if (arg.startsWith('--')) throw new Refusal('STATUS_USAGE', 400);
    else positional.push(arg);
  }
  if (positional.length < 1 || positional.length > 2 || (until !== undefined && !wait)) throw new Refusal('STATUS_USAGE', 400);
  return {installationPath: positional[0]!, ...(positional[1] ? {target: positional[1]} : {}), wait, untilMinutes: until ?? DEFAULT_WAIT_MINUTES, json};
}

/** `abandonado`: o arquivo diz running, mas o processo que o grava morreu sem resultado. */
export type ExamState = 'em-andamento' | 'abandonado' | 'concluido' | 'parado' | 'falhou' | 'incompleto';
export type ExamStatusRow = {
  projectId: string; projectLabel: string; runId: string; module: string; state: ExamState; status: string; phase: string;
  startedAt: string; elapsedMs: number; judged: number | null; total: number | null; modelCalls: number | null;
  lastFailureCode: string | null; failureStreak: number | null; pid: number | null;
  /** Média por item julgado e previsão de fim, só com o exame em andamento e algum item julgado. */
  msPerJob: number | null; etaAt: string | null; note: string | null;
};

/** A live PID that started this much after the exam did belongs to another process (PID reused, say after a reboot). */
const PID_REUSE_SLACK_MS = 10_000;

/** Start time of a process from /proc (Linux, USER_HZ 100), or null when it cannot be read. */
export function processStartedAt(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // Fields after the command name, which may hold spaces; field 22 (starttime) is the 20th of them.
    const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
    const btime = Number(/^btime (\d+)$/mu.exec(readFileSync('/proc/stat', 'utf8'))?.[1]);
    return Number.isFinite(ticks) && Number.isFinite(btime) ? (btime + ticks / 100) * 1000 : null;
  } catch { return null; }
}

function stateOf(row: VerificationProgress, alive: (pid: number) => boolean, startOf: (pid: number) => number | null,
  now: number, updatedAt: number | null): ExamState {
  if (row.status === 'running') {
    if (row.pid === undefined) return updatedAt !== null && now - updatedAt > STALE_WITHOUT_PID_MS ? 'abandonado' : 'em-andamento';
    if (!alive(row.pid)) return 'abandonado';
    const processStart = startOf(row.pid);
    const examStart = Date.parse(row.startedAt);
    return processStart !== null && Number.isFinite(examStart) && processStart > examStart + PID_REUSE_SLACK_MS ? 'abandonado' : 'em-andamento';
  }
  if (row.status === 'done') return 'concluido';
  if (row.status === 'stopped') return 'parado';
  if (row.status === 'incomplete') return 'incompleto';
  return 'falhou';
}

export function examStatusRow(project: {id: string; label: string}, row: VerificationProgress, now: number,
  alive: (pid: number) => boolean = processAlive, startOf: (pid: number) => number | null = processStartedAt,
  /** Last change of the progress file (ms), read only for a running row without a PID. */
  updatedAt: number | null = null): ExamStatusRow {
  const state = stateOf(row, alive, startOf, now, updatedAt);
  const started = Date.parse(row.startedAt);
  const elapsedMs = row.durationMs ?? (Number.isFinite(started) ? Math.max(0, now - started) : 0);
  const judged = row.judged ?? null;
  const total = row.total ?? null;
  const msPerJob = judged && judged > 0 ? Math.round(elapsedMs / judged) : null;
  const etaAt = state === 'em-andamento' && msPerJob !== null && total !== null && total >= (judged ?? 0)
    ? new Date(now + msPerJob * (total - (judged ?? 0))).toISOString() : null;
  return {projectId: project.id, projectLabel: project.label, runId: row.id, module: row.module ?? 'seguranca', state,
    status: row.status, phase: row.phase, startedAt: row.startedAt, elapsedMs, judged, total, modelCalls: row.modelCalls ?? null,
    lastFailureCode: row.lastFailureCode ?? null, failureStreak: row.failureStreak ?? null, pid: row.pid ?? null,
    msPerJob, etaAt, note: row.note ?? null};
}

const minutes = (ms: number) => ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`;

export function formatStatusRow(row: ExamStatusRow): string {
  const parts = [`${row.projectLabel} ${row.module} ${row.runId}: ${row.state}`, `fase ${row.phase}`];
  if (row.judged !== null && row.total !== null) parts.push(`julgados ${row.judged}/${row.total}`);
  if (row.modelCalls !== null) parts.push(`chamadas ${row.modelCalls}`);
  if (row.lastFailureCode) parts.push(`último código ${row.lastFailureCode}${row.failureStreak ? ` (${row.failureStreak}x seguidas)` : ''}`);
  parts.push(`tempo ${minutes(row.elapsedMs)}`);
  if (row.msPerJob !== null) parts.push(`média ${minutes(row.msPerJob)} por item`);
  if (row.etaAt) parts.push(`previsão de fim ${row.etaAt}`);
  if (row.pid !== null) parts.push(`pid ${row.pid}`);
  if (row.state === 'abandonado') parts.push(row.pid === null ? 'o andamento não muda há mais de 6 h; rode o exame de novo'
    : 'o processo morreu sem resultado; rode o exame de novo');
  return parts.join(', ') + '.';
}

type Project = {id: string; label: string};
export type StatusDeps = {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  alive?: (pid: number) => boolean;
  /** Start time of a live PID, to tell the exam's process from another one that took its PID. */
  startedAt?: (pid: number) => number | null;
  load?: (path: string) => Promise<{dataDirectory: string; projects: Project[]}>;
  /** Login warnings shown with the exams (a Codex access token expiring within 24 h). */
  warnings?: (path: string, now: Date) => Promise<string[]>;
};

/** Codex logins the exams cannot use for long: the token is read for its `exp` claim only. */
async function loginWarnings(path: string, now: Date): Promise<string[]> {
  const config = await loadInstallation(resolve(path));
  const pool = new pg.Pool({connectionString: config.databaseUrl, max: 1, connectionTimeoutMillis: 5000});
  try {
    const rows = (await pool.query("SELECT id::text AS id, provider FROM ac_accounts WHERE enabled AND provider='codex' AND mode='subscription_cli'")).rows as {id: string; provider: string}[];
    return (await codexExamTokenNotices(personalAccountRoot(config), rows, now, resolve(path))).map(notice => `Aviso: ${notice.text}`);
  } finally { await pool.end(); }
}

async function loadProjects(path: string): Promise<{dataDirectory: string; projects: Project[]}> {
  const config = await loadInstallation(resolve(path));
  return {dataDirectory: config.dataDirectory, projects: [config.project, ...config.projects].map(item => ({id: item.id, label: item.label}))};
}

type Row = (project: Project, row: VerificationProgress, updatedAt: number | null) => ExamStatusRow;

/** Modification time of a running row's file when it has no PID to check; null otherwise or when unreadable. */
async function updatedAtWithoutPid(dataDirectory: string, projectId: string, row: VerificationProgress): Promise<number | null> {
  if (row.status !== 'running' || row.pid !== undefined || !/^[A-Za-z0-9_-]{1,80}$/u.test(row.id)) return null;
  try { return (await stat(join(dataDirectory, 'verificacoes', projectId, 'andamento', `${row.id}.json`))).mtimeMs; } catch { return null; }
}

/** Every row of the scope: the run named, the project named, or all projects. */
async function scoped(dataDirectory: string, projects: readonly Project[], target: string | undefined, toRow: Row): Promise<ExamStatusRow[]> {
  const project = target ? projects.find(item => item.id === target || item.label === target) : undefined;
  if (target && !project && !UUID.test(target)) throw new Refusal('NOT_FOUND', 404);
  const rows: ExamStatusRow[] = [];
  for (const item of project ? [project] : projects) {
    const progress = await readVerificationProgress(dataDirectory, item.id, {all: true}).catch(() => [] as VerificationProgress[]);
    for (const row of progress) rows.push(toRow(item, row, await updatedAtWithoutPid(dataDirectory, item.id, row)));
  }
  return target && !project ? rows.filter(row => row.runId === target) : rows;
}

/** Rows of the exams in progress (or abandoned), or every row of the run or project named. */
async function collect(dataDirectory: string, projects: readonly Project[], target: string | undefined, toRow: Row): Promise<ExamStatusRow[]> {
  const project = target ? projects.find(item => item.id === target || item.label === target) : undefined;
  const rows = await scoped(dataDirectory, projects, target, toRow);
  if (target && !project) return rows;
  if (project) {
    // The project named: what runs now, else the newest run of each module.
    const live = rows.filter(row => row.state === 'em-andamento' || row.state === 'abandonado');
    if (live.length) return live;
    const newest = new Map<string, ExamStatusRow>();
    for (const row of rows) if (!newest.has(row.module) || newest.get(row.module)!.startedAt < row.startedAt) newest.set(row.module, row);
    return [...newest.values()];
  }
  return rows.filter(row => row.state === 'em-andamento' || row.state === 'abandonado');
}

export type StatusOutcome = {code: 0 | 2 | 3; rows: ExamStatusRow[]; lines: string[]; json?: string};

const keyOf = (row: ExamStatusRow) => `${row.projectId}/${row.runId}`;

/**
 * `personal:status`. Without `--esperar` it shows and leaves (0). With `--esperar` it blocks in this process, with a growing
 * wait and no pgrep, until every exam it follows ends: 0 when at least one was followed and all finished, 2 when one stopped,
 * failed, came out incomplete or was abandoned, 3 when `--ate` ran out first. With nothing running yet (an exam just launched
 * in the background, whose progress file comes after the lease) it waits for one to appear in the scope, never exiting 0;
 * when none appears within 10 minutes (it may have been refused, or still be starting) it exits 3.
 */
export async function runPersonalStatus(argv: readonly string[], deps: StatusDeps = {}): Promise<StatusOutcome> {
  const args = parseStatusArgs(argv);
  const now = deps.now ?? Date.now;
  const alive = deps.alive ?? processAlive;
  const startOf = deps.startedAt ?? processStartedAt;
  const sleep = deps.sleep ?? (ms => new Promise<void>(done => setTimeout(done, ms)));
  const {dataDirectory, projects} = await (deps.load ?? loadProjects)(args.installationPath);
  let warnings: string[] = [];
  try { warnings = await (deps.warnings ?? loginWarnings)(args.installationPath, new Date(now())); }
  catch { warnings = []; /* the warning is a convenience: an unreachable database never hides the exams */ }
  const toRow: Row = (project, row, updatedAt) => examStatusRow(project, row, now(), alive, startOf, updatedAt);
  const runTarget = Boolean(args.target && UUID.test(args.target) && !projects.some(item => item.id === args.target));
  if (!args.wait) {
    const rows = await collect(dataDirectory, projects, args.target, toRow);
    if (runTarget && rows.length === 0) throw new Refusal('NOT_FOUND', 404);
    const lines = [...(rows.length ? rows.map(formatStatusRow) : ['Nenhum exame em andamento.']), ...warnings];
    return {code: 0, rows, lines, ...(args.json ? {json: JSON.stringify({code: 0, exames: rows, ...(warnings.length ? {avisos: warnings} : {})})} : {})};
  }
  const schedule = pollSchedule({backoff: true, baseMs: WAIT_BASE_MS, maxMs: WAIT_MAX_MS, deadlineMs: args.untilMinutes * 60_000});
  const deadline = now() + args.untilMinutes * 60_000;
  let attempt = 0;
  const pause = () => sleep(Math.min(schedule.waitMs(attempt++), Math.max(0, deadline - now())));
  // The runs followed: the one named whatever its state, else those running now. Runs listed now and not running are past
  // ones; a run that appears later in the scope (running or already ended) is the one launched meanwhile.
  const initial = await scoped(dataDirectory, projects, args.target, toRow);
  const known = new Set(initial.map(keyOf));
  const followed = new Set((runTarget ? initial : initial.filter(row => row.state === 'em-andamento')).map(keyOf));
  // An exam refused before its progress file existed never appears: give up after APPEAR_WAIT_MS, not after `--ate`.
  const appearDeadline = Math.min(deadline, now() + APPEAR_WAIT_MS);
  while (followed.size === 0 && now() < appearDeadline) {
    await sleep(Math.min(schedule.waitMs(attempt++), Math.max(0, appearDeadline - now())));
    for (const row of await scoped(dataDirectory, projects, args.target, toRow)) if (runTarget || !known.has(keyOf(row))) followed.add(keyOf(row));
  }
  let watched = initial.filter(row => followed.has(keyOf(row)));
  const refresh = async () => {
    const fresh = new Map((await scoped(dataDirectory, projects, args.target, toRow)).map(row => [keyOf(row), row]));
    // A file removed while waited for leaves no outcome: it counts as failed, never as finished.
    watched = [...followed].map(key => fresh.get(key) ?? watched.find(row => keyOf(row) === key)).filter((row): row is ExamStatusRow => row !== undefined)
      .map(row => fresh.has(keyOf(row)) || row.state !== 'em-andamento' ? row : {...row, state: 'falhou' as const, note: 'O arquivo de andamento sumiu antes do fim.'});
  };
  await refresh();
  while (watched.some(row => row.state === 'em-andamento') && now() < deadline) {
    await pause();
    await refresh();
  }
  const code: StatusOutcome['code'] = watched.length === 0 || watched.some(row => row.state === 'em-andamento') ? 3
    : watched.some(row => row.state !== 'concluido') ? 2 : 0;
  const appearMinutes = Math.min(args.untilMinutes, APPEAR_WAIT_MS / 60_000);
  const lines = watched.length ? watched.map(formatStatusRow) : [`Nenhum exame apareceu para esperar em ${appearMinutes} min.`
    + (args.untilMinutes > appearMinutes ? ' Ele pode ainda estar começando ou ter sido recusado: confira a saída do comando que o lançou.' : '')];
  if (code === 3 && watched.length) lines.push(`Tempo de espera esgotado (${args.untilMinutes} min); o exame segue rodando.`);
  lines.push(...warnings);
  return {code, rows: watched, lines, ...(args.json ? {json: JSON.stringify({code, exames: watched, ...(warnings.length ? {avisos: warnings} : {})})} : {})};
}

async function main(): Promise<void> {
  try {
    const outcome = await runPersonalStatus(process.argv.slice(2));
    if (outcome.json) console.log(outcome.json);
    else for (const line of outcome.lines) console.log(line);
    process.exit(outcome.code);
  } catch (error) {
    const code = error instanceof Refusal ? error.code : '';
    console.error(code === 'STATUS_USAGE' ? USAGE : code === 'NOT_FOUND' ? 'Projeto ou execução não encontrado.' : `O estado não pôde ser lido${code ? ` (código ${code})` : ''}.`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void main();
}
