import {assertRoundAllowsModule} from './verification-round.ts';
import {loadExamTeam, type ResolvedExamTeam} from './exam-team.ts';
import {composePersonalModuleExamRuntime, createPassiveExamWorkerFactory} from './module-exam-native.ts';
import type {PassiveExamWorker} from './verify-runtime.ts';
import {containFailure} from './failure-log.ts';
import {findHostCollector,hostCollectorArgs} from './simple-host-tools.ts';
import {simpleIsolation} from './installation.ts';
import {sharedSimpleWorktree} from './simple-worktree.ts';
import {availableSimpleToolsImage} from './simple-tools-image.ts';
import {extractGitArchive,stripScannerSuppressions,suppressionNote} from './git-archive-snapshot.ts';
import {assertDiskSpaceForLaunch,installationVolumes,launchVolumesOf} from './personal-disk.ts';
import {execFile, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {isAbsolute, join, relative, resolve, sep} from 'node:path';
import {Capacity} from './capacity.ts';
import {Id, Refusal, type Authority} from './contracts.ts';
import {examLoginBusyNote, examLoginStaleNote} from './exam-login.ts';
import {isImmediateStop, isInfrastructureFailure} from './exam-breaker.ts';
import {installationExamPreflight} from './exam-preflight.ts';
import {loadInstallation, readPrivateFile, type Installation} from './installation.ts';
import {assertInstallationMigrations} from './installation-readiness.ts';
import {Ledger} from './ledger.ts';
import {endRound, trackRoundTemp, type RoundScope} from './personal-artifact-hooks.ts';
import {personalAccountRoot} from './personal-health.ts';
import {recoverPersonalOrphanedExams} from './personal-orphaned-exams.ts';
import {clearTerminalVerifyProgress,failAbandonedVerifyContext} from './verify-abandon.ts';
import {collectToolFindings} from './verify-collect.ts';
import {type ExpandedDatabases, claimVerifyDatabaseStamp, expandVerifyDatabaseStamp, readCurrentVerifyDatabase, releaseVerifyDatabaseStamp, verifyDatabaseStampPresent} from './verify-db.ts';
import {attachInternalTarget, dynamicScanPlan} from './verify-dynamic.ts';
import {VERIFY_RUNTIME_BIN, verifyExamArguments} from './verify-image.ts';
import {installationName, ownerLabelArgs, projectLabel} from '../scripts/ac-labels.mjs';
import {inheritNativeWorkerCapacityPoll, isCapacityNativeWorker, type SecurityExamSupervisor} from './verify-native-launch.ts';
import {
  runResolvedPersonalSecurityVerification,
  runSecurityVerification,
  type SecurityVerificationInput,
} from './verify-runtime.ts';
import type {VerifyWorker} from './verify-types.ts';
import type {SecurityBatch} from './verify-slices.ts';
import {securityJournalPath, type ImportedExamJob} from './security-exam-journal.ts';
import {securityExamJobsFromStore} from './security-exam-journal-jobs.ts';

export const HOMOLOGATION_NOTE = 'Homologação declarada e não varrida: a imagem não tem ZAP, Nuclei nem Schemathesis.';

const EXAM_MEMORY_BYTES = 2_147_483_648;
const EXAM_NANO_CPUS = 1_000_000_000;
const EXAM_PIDS = 256;
/** Six hours. A full exam finished in about three, so this is the ceiling. */
export const EXAM_TIME_LIMIT_MS = 21_600_000;
/** Docker network create, inspect, connect, disconnect and rm. */
export const NETWORK_COMMAND_TIMEOUT_MS = 30_000;
const ARCHIVE_TIMEOUT_MS = 60_000;

/** Economy options of a project that shape one exam. The panel and the CLI both build them here, so the same project and inventory give the same map, tasks and slices. */
export type ExamRunOptions = {mapEnabled: boolean; batch: SecurityBatch; pollBackoff: boolean; productionOnly: boolean};
/** Module 1 confirmations: how many at once and which reviewer confirms the findings that are not high. */
export function securityConfirmOptions(economy: {securityConfirmations?: number; securityReviewer?: {model: string; effort: string}} | undefined):
  {confirmConcurrency: number; reviewer?: {model: string; effort: string}} {
  return {
    confirmConcurrency: economy?.securityConfirmations ?? 1,
    ...(economy?.securityReviewer ? {reviewer: {...economy.securityReviewer}} : {}),
  };
}
export function examRunOptions(economy: {map?: boolean; batch?: boolean; batchTokens?: number; batchFiles?: number; managerDiscipline?: boolean;
  securityProductionOnly?: boolean} | undefined): ExamRunOptions {
  return {
    mapEnabled: economy?.map !== false,
    batch: economy?.batch === false ? false : {tokens: economy?.batchTokens ?? 40_000, files: economy?.batchFiles ?? 8},
    pollBackoff: economy?.managerDiscipline !== false,
    // Module 1 sends only production code to the model; `securityProductionOnly: false` turns it off for the project.
    productionOnly: economy?.securityProductionOnly !== false,
  };
}

/** `snapshot` is the exam's single admitted snapshot (the private parent folder, as prepareExamSnapshot returns it). The caller owns and removes it. */
export type ToolRun = (spec: {image: string; repository: string; databases: string; output: string; staticPersonalExam?: true; commonTools?:boolean; retention?: RoundScope; snapshot?: string}) => Promise<void>;
type NetworkRunner = (args: readonly string[]) => Promise<{code: number; stdout: string}>;
const STAMP_DIRECTORY = /^\d{8}-\d{6}(?:-\d+)?$/;

export type PersonalVerificationInput = {
  installationPath?: string;
  simple?:boolean;
  projectId: string;
  url?: string;
  dataDirectory: string;
  repoPath: string;
  commit?: string;
  ledger?: Ledger;
  principal?: string;
  authority?: Authority;
  policyRevision?: number;
  worker?: VerifyWorker;
  runTools?: ToolRun;
  observe?: (job: Promise<void>) => void;
  /** Called with how the job ended, before the observed job resolves. Absent when the job failed. */
  onOutcome?: (outcome: VerifyJobOutcome) => void;
  databasesDirectory?: string;
  image?: string;
  modelCalls?: {count: number};
  modelCallBudget?: number;
  /** Exam dependencies (egress proxy, database, pinned image) checked before the job starts; EXAM_DEPENDENCY_DOWN. */
  preflight?: () => Promise<void>;
  mapEnabled?: boolean;
  batch?: SecurityBatch;
  pollBackoff?: boolean;
  productionOnly?: boolean;
  confirmConcurrency?: number;
  reviewer?: {model: string; effort: string};
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  accountRoot?: string;
  allowedAccountIds?: readonly string[];
  timeLimitMs?: number;
  networkRunner?: NetworkRunner;
  /** Completed examiner jobs of earlier runs at this commit (the static exam only). Their judgments enter the journal. */
  importExamJobs?: () => Promise<readonly ImportedExamJob[]>;
  /** Module 1 exam team (src/exam-team.ts), static exam only. */
  examTeam?: ResolvedExamTeam | null;
  /** Passive module-exam worker for a confirmer that is not Claude. */
  passiveWorker?: PassiveExamWorker;
};

/**
 * Static CLI policy capability for module 1. It is issued only by `resolvePersonalVerification` without `--url`,
 * to the native capacity worker built there, and the only wrapper created for it is the deadline guard in `runJob`.
 * The runtime can ask whether a worker holds it, never issue it.
 */
type StaticCliPolicyGrant = Readonly<{nativeWorker: VerifyWorker; projectId: string; contextId: string; commit: string}>;
const staticPolicyWorkers = new WeakMap<VerifyWorker, StaticCliPolicyGrant>();

function issueStaticCliPolicy(input: {url?: string} & StaticCliPolicyGrant): void {
  if (input.url !== undefined) throw new Refusal('VERIFY_STATIC_POLICY_UNAUTHORIZED', 403);
  if (!isCapacityNativeWorker(input.nativeWorker)) throw new Refusal('VERIFY_WORKER_UNAVAILABLE', 503);
  staticPolicyWorkers.set(input.nativeWorker, Object.freeze({
    nativeWorker: input.nativeWorker,
    projectId: input.projectId,
    contextId: input.contextId,
    commit: input.commit,
  }));
}

/** Grant held by this worker for exactly this project, context and commit, or null. */
function heldStaticCliPolicy(input: {
  worker: VerifyWorker;
  projectId: string;
  commit: string;
  authority: {contextId: string};
}): StaticCliPolicyGrant | null {
  const grant = staticPolicyWorkers.get(input.worker);
  if (
    !grant
    || grant.projectId !== input.projectId
    || grant.contextId !== input.authority.contextId
    || grant.commit !== input.commit
    || !isCapacityNativeWorker(grant.nativeWorker)
  ) {
    return null;
  }
  return grant;
}

/** The only thing the runtime imports about the capability: the native worker and context a worker is authorized for. */
export function authorizedStaticCliPolicy(input: {
  worker: VerifyWorker;
  projectId: string;
  commit: string;
  authority: {contextId: string};
}): {nativeWorker: VerifyWorker; contextId: string} | null {
  const grant = heldStaticCliPolicy(input);
  return grant ? {nativeWorker: grant.nativeWorker, contextId: grant.contextId} : null;
}

export type VerificationProgress = {
  id: string;
  status: string;
  phase: string;
  startedAt: string;
  note?: string;
  modelCalls?: number;
  durationMs?: number;
  /** Arquivos já julgados pelo examinador e total a julgar, durante a fase de exame. */
  judged?: number;
  total?: number;
  /** Status `incomplete`: arquivos que terminaram sem julgamento do examinador. */
  pending?: number;
  /** Módulo do arquivo. Ausente: segurança (módulo 1), o formato antigo. */
  module?: string;
  /** Processo node que roda o exame e o argv dele: `personal:status` confere o PID sem pgrep. */
  pid?: number;
  argv?: string[];
  /** Último código de falha do exame e quantas vezes seguidas ele veio (disjuntor). */
  lastFailureCode?: string;
  failureStreak?: number;
};

/** How a job that saved its report ended: `incomplete` when files stayed without the examiner's judgment or the report is partial. */
export type VerifyJobOutcome = {status: 'done' | 'incomplete'; pending: number; total: number; partial: boolean;
  /** Why the report is partial: the call budget, or no exam-team confirmer left. */
  partialReason?: 'VERIFY_MODEL_BUDGET' | 'EXAM_TEAM_CONFIRMER_UNAVAILABLE'};

type ReadyVerification = {
  simple?:boolean;
  projectId: string;
  url?: string;
  dataDirectory: string;
  repoPath: string;
  commit: string;
  ledger: Ledger;
  principal: string;
  authority: Authority;
  policyRevision: number;
  worker: VerifyWorker;
  runTools?: ToolRun;
  databasesDirectory: string;
  image: string;
  modelCalls?: {count: number};
  modelCallBudget?: number;
  mapEnabled?: boolean;
  batch?: SecurityBatch;
  pollBackoff?: boolean;
  productionOnly?: boolean;
  confirmConcurrency?: number;
  reviewer?: {model: string; effort: string};
  importExamJobs?: () => Promise<readonly ImportedExamJob[]>;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  accountRoot?: string;
  allowedAccountIds?: readonly string[];
  timeLimitMs: number;
  staticPolicy?: StaticCliPolicyGrant;
  examTeam?: ResolvedExamTeam | null;
  passiveWorker?: PassiveExamWorker;
};

type ProgressState = {
  id: string;
  /** `incomplete`: the report exists, but files stayed without the examiner's judgment or the report is partial.
   * `stopped`: the breaker or the call ceiling stopped the exam; the report is partial. */
  status: 'running' | 'done' | 'incomplete' | 'failed' | 'stopped';
  phase: string;
  startedAt: string;
  note?: string;
  modelCalls?: number;
  durationMs?: number;
  judged?: number;
  total?: number;
  pending?: number;
  module?: string;
  pid?: number;
  argv?: string[];
  lastFailureCode?: string;
  failureStreak?: number;
  /** Exam team seats passed over (Gemini not supported yet, exhausted account, stale login, missing profile). */
  skippedSeats?: string[];
};
export type ExamProgressState = ProgressState;

/** This node process and its arguments, bounded: the progress file names the real PID, not npm's. */
export function examProcessIdentity(): {pid: number; argv: string[]} {
  return {pid: process.pid, argv: process.argv.slice(0, 16).map(arg => arg.replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, 300))};
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === code;
}

function assertSafeSegment(value: string): void {
  if (value.length === 0 || value.length > 240 || value === '.' || value === '..' || value.includes('..') || value.includes('/') || value.includes('\\') || value.includes('\0')) {
    throw new Refusal('VERIFY_PATH_FORBIDDEN', 403);
  }
}

function requireReady(input: PersonalVerificationInput): ReadyVerification {
  if (!input.ledger || !input.principal || !input.authority || !input.worker) throw new Refusal('VERIFY_INPUT_INCOMPLETE', 400);
  if (typeof input.commit !== 'string' || !/^[a-f0-9]{40}$/.test(input.commit)) throw new Refusal('VERIFY_COMMIT_INVALID', 400);
  if (typeof input.policyRevision !== 'number' || !Number.isInteger(input.policyRevision) || input.policyRevision < 1) throw new Refusal('VERIFY_INPUT_INCOMPLETE', 400);
  if (typeof input.image !== 'string' || input.image.length < 1) throw new Refusal('VERIFY_IMAGE_UNPINNED');
  if (typeof input.databasesDirectory !== 'string' || input.databasesDirectory.length < 1) throw new Refusal('VERIFY_DB_REQUIRED', 409);
  if (typeof input.dataDirectory !== 'string' || typeof input.repoPath !== 'string') throw new Refusal('VERIFY_INPUT_INCOMPLETE', 400);
  assertSafeSegment(input.projectId);
  return {
    projectId: input.projectId,
    simple: input.simple,
    url: input.url,
    dataDirectory: input.dataDirectory,
    repoPath: input.repoPath,
    commit: input.commit,
    ledger: input.ledger,
    principal: input.principal,
    authority: input.authority,
    policyRevision: input.policyRevision,
    worker: input.worker,
    runTools: input.runTools,
    databasesDirectory: input.databasesDirectory,
    image: input.image,
    modelCalls: input.modelCalls,
    mapEnabled: input.mapEnabled,
    batch: input.batch,
    pollBackoff: input.pollBackoff,
    productionOnly: input.productionOnly,
    ...(input.confirmConcurrency !== undefined ? {confirmConcurrency: input.confirmConcurrency} : {}),
    ...(input.reviewer ? {reviewer: {...input.reviewer}} : {}),
    ...(input.importExamJobs ? {importExamJobs: input.importExamJobs} : {}),
    ...(input.wait ? {wait: input.wait} : {}),
    modelCallBudget: typeof input.modelCallBudget === 'number' ? input.modelCallBudget : undefined,
    accountRoot: typeof input.accountRoot === 'string' && input.accountRoot.length > 0 ? input.accountRoot : undefined,
    ...(input.allowedAccountIds !== undefined ? {allowedAccountIds: [...input.allowedAccountIds]} : {}),
    timeLimitMs: chosenTimeLimit(input.timeLimitMs),
    ...(input.examTeam ? {examTeam: input.examTeam} : {}),
    ...(input.passiveWorker ? {passiveWorker: input.passiveWorker} : {}),
    staticPolicy: input.url === undefined
      ? heldStaticCliPolicy({worker: input.worker, projectId: input.projectId, commit: input.commit, authority: input.authority}) ?? undefined
      : undefined,
  };
}

function chosenTimeLimit(value: number | undefined): number {
  if (value === undefined) return EXAM_TIME_LIMIT_MS;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Refusal('VERIFY_LIMITS_INVALID');
  return value;
}

function assertExamDeadline(startedMs: number, limitMs: number): void {
  if (Date.now() >= startedMs + limitMs) throw new Error('VERIFY_EXAM_TIMEOUT');
}

/** Deadline guard. When the worker holds the static policy, the guard it returns inherits it, and no other wrapper does. */
function workerWithDeadline(worker: VerifyWorker, startedMs: number, limitMs: number): VerifyWorker {
  const guard: VerifyWorker = {
    ...(worker.stop ? {stop: () => worker.stop!()} : {}),
    async run(call) {
      assertExamDeadline(startedMs, limitMs);
      return worker.run(call);
    },
  };
  const grant = staticPolicyWorkers.get(worker);
  if (grant) staticPolicyWorkers.set(guard, grant);
  inheritNativeWorkerCapacityPoll(worker, guard);
  return guard;
}

async function ensureTree(root: string, segments: readonly string[]): Promise<string> {
  let current = resolve(root);
  for (const segment of segments) {
    assertSafeSegment(segment);
    current = join(current, segment);
    try {
      await mkdir(current, {mode: 0o700});
    } catch (error) {
      if (!isErrno(error, 'EEXIST')) throw error;
    }
    await chmod(current, 0o700);
  }
  return current;
}

/** Grava num temporário e renomeia: quem lê nunca vê o arquivo pela metade. */
async function writePrivateFile(path: string, body: string): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, body, {encoding: 'utf8', mode: 0o600, flag: 'wx'});
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, {force: true}).catch(() => undefined /* the original write error is what the caller sees */);
    throw error;
  }
}

function renderProgress(state: ProgressState): string {
  const body: Record<string, unknown> = {
    id: state.id,
    status: state.status,
    phase: state.phase,
    startedAt: state.startedAt,
  };
  if (state.note) body.note = state.note;
  if (state.modelCalls !== undefined) body.modelCalls = state.modelCalls;
  if (state.durationMs !== undefined) body.durationMs = state.durationMs;
  if (state.judged !== undefined && state.total !== undefined) {
    body.judged = state.judged;
    body.total = state.total;
  }
  if (state.pending !== undefined) body.pending = state.pending;
  if (state.module !== undefined) body.module = state.module;
  if (state.skippedSeats?.length) body.skippedSeats = state.skippedSeats.slice(0, 40);
  if (state.pid !== undefined) body.pid = state.pid;
  if (state.argv !== undefined) body.argv = state.argv;
  if (state.lastFailureCode !== undefined) body.lastFailureCode = state.lastFailureCode;
  if (state.failureStreak !== undefined) body.failureStreak = state.failureStreak;
  return `${JSON.stringify(body)}\n`;
}

/**
 * Progress file of one exam of another module (2 a 10), in the format of module 1, with this process's PID.
 * Writes go one after the other and never fail the exam: progress is informational.
 */
export function trackExamProgress(dataDirectory: string, projectId: string, id: string, module: string,
  startedAt = new Date()): {update(change: Partial<ProgressState>): Promise<void>; finish(status: 'done' | 'failed' | 'stopped', change?: Partial<ProgressState>): Promise<void>} {
  const state: ProgressState = {id, status: 'running', phase: 'ferramentas', startedAt: startedAt.toISOString(), module, ...examProcessIdentity()};
  let writes: Promise<void> = Promise.resolve();
  const write = (change: Partial<ProgressState>) => {
    writes = writes.then(async () => {
      if (state.status !== 'running') return;
      Object.assign(state, change);
      await writeExamProgress(dataDirectory, projectId, state);
    }).catch(() => undefined /* progress is informational */);
    return writes;
  };
  void write({});
  return {
    update: change => write(change),
    finish: (status, change = {}) => write({...change, status, phase: status, durationMs: Date.now() - startedAt.getTime()}),
  };
}

/** Writes `<dataDirectory>/verificacoes/<projectId>/andamento/<id>.json` in the format of module 1, for another module. */
export async function writeExamProgress(dataDirectory: string, projectId: string, state: ProgressState): Promise<string> {
  assertSafeSegment(state.id);
  const directory = await ensureTree(dataDirectory, ['verificacoes', projectId, 'andamento']);
  const path = join(directory, `${state.id}.json`);
  await writePrivateFile(path, renderProgress(state));
  return path;
}

export function runBoundedCommand(args: readonly string[], timeoutMs: number): Promise<{code: number; stdout: string}> {
  return new Promise(resolvePromise => {
    let settled = false;
    let stdout = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolvePromise({code, stdout});
    };
    const child = spawn(args[0] ?? '', [...args.slice(1)], {stdio: ['ignore', 'pipe', 'ignore']});
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(124);
    }, timeoutMs);
    child.stdout?.on('data', chunk => { stdout += String(chunk); });
    child.once('error', () => finish(1));
    child.once('close', code => finish(code === 0 ? 0 : (code ?? 1)));
  });
}

function runArguments(args: readonly string[], timeoutMs: number): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Refusal) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) reject(error);
      else resolvePromise();
    };
    const child = spawn(args[0] ?? '', [...args.slice(1)], {stdio: 'inherit'});
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Refusal('VERIFY_TOOLS_FAILED'));
    }, timeoutMs);
    child.once('error', () => finish(new Refusal('VERIFY_TOOLS_FAILED')));
    child.once('close', code => finish(code === 0 ? undefined : new Refusal('VERIFY_TOOLS_FAILED')));
  });
}

function defaultNetworkRunner(args: readonly string[]): Promise<{code: number; stdout: string}> {
  return runBoundedCommand(args, NETWORK_COMMAND_TIMEOUT_MS);
}


/** Suppression files removed from each live snapshot, for the report note. Cleared when the note is taken. */
const snapshotSuppressions = new Map<string, string[]>();

/** The note for a snapshot made by prepareExamSnapshot, once. */
export function takeSuppressionNote(snapshot: string): string | undefined {
  const removed = snapshotSuppressions.get(snapshot);
  snapshotSuppressions.delete(snapshot);
  return removed ? suppressionNote(removed) : undefined;
}

/** Git archive of the examined commit. The directory is mode 0700 and is not the live tree.
 * With `retention` the private parent folder is recorded for the round, so a crash that skips the cleanup does not leave it
 * forever. Only the personal exam (`staticPersonalExam`) is recorded: there the mounted checkout is a child of the folder, so
 * the owner marker never enters the examined tree. Recording never fails the snapshot. */
export async function prepareExamSnapshot(repoPath: string, commit: string, staticPersonalExam = false, retention?: RoundScope): Promise<string> {
  if (typeof repoPath !== 'string' || typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit)) {
    throw new Refusal('VERIFY_COMMIT_INVALID', 400);
  }
  const repo = resolve(repoPath);
  const snapshot = await mkdtemp(join(tmpdir(), 'ac-verify-snapshot-'));
  await chmod(snapshot, 0o700);
  const rel = relative(repo, snapshot);
  const outside = rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  if (!outside) {
    await rm(snapshot, {recursive: true, force: true});
    throw new Refusal('VERIFY_PATH_FORBIDDEN', 403);
  }
  if (retention && staticPersonalExam) await trackRoundTemp(retention, snapshot);
  try {
    // Docker mounts the inner checkout by path. The host keeps its enclosing directory private.
    const checkout = staticPersonalExam ? join(snapshot, 'repository') : snapshot;
    if (staticPersonalExam) await mkdir(checkout, {mode: 0o700});
    await extractGitArchive(repo, commit, checkout, {keepPermissions: staticPersonalExam, timeoutMs: ARCHIVE_TIMEOUT_MS});
    snapshotSuppressions.set(snapshot, await stripScannerSuppressions(checkout));
    if (staticPersonalExam) await chmod(checkout, 0o755);
    await chmod(snapshot, 0o700);
    return snapshot;
  } catch (error) {
    await rm(snapshot, {recursive: true, force: true});
    throw error;
  }
}

/** The exam user is not the directory owner, so the mount is widened only while the process runs. */
export async function defaultRunTools(
  spec: {image: string; repository: string; databases: string; output: string; commit: string; staticPersonalExam?: true; commonTools?:boolean; retention?: RoundScope; snapshot?: string},
  timeLimitMs: number = EXAM_TIME_LIMIT_MS,
  execute?: (args: readonly string[]) => Promise<void>,
): Promise<void> {
  // With a snapshot from the caller the tools read the very tree the runtime examines. Without one (direct use) this call makes and removes its own.
  const own = spec.snapshot === undefined;
  const snapshot = spec.snapshot ?? await prepareExamSnapshot(spec.repository, spec.commit, spec.staticPersonalExam, spec.retention);
  try {
    const host=spec.commonTools&&spec.image.startsWith('host-verify@')?await findHostCollector('verify'):undefined;
    if(spec.image.startsWith('host-verify@')&&host?.identity!==spec.image)throw new Refusal('VERIFY_TOOLS_FAILED');
    const args = host ? hostCollectorArgs(host,snapshot,{databases:spec.databases,output:spec.output}) : verifyExamArguments({
      image: spec.image,
      repository: spec.staticPersonalExam && !spec.commonTools ? join(snapshot, 'repository') : snapshot,
      commonTools:spec.commonTools,
      ...(spec.retention?{labels:ownerLabelArgs({installation:installationName(spec.retention.dataDirectory),project:projectLabel(spec.retention.projectId),kind:'exam-verify'})}:{}),
      databases: spec.databases,
      output: spec.output,
      memoryBytes: EXAM_MEMORY_BYTES,
      nanoCpus: EXAM_NANO_CPUS,
      pidsLimit: EXAM_PIDS,
    });
    await chmod(spec.output, 0o777);
    try {
      await (execute ?? (command => runArguments(command, timeLimitMs)))(args);
    } finally {
      await chmod(spec.output, 0o700);
    }
  } finally {
    if (own) { snapshotSuppressions.delete(snapshot); await rm(snapshot, {recursive: true, force: true}); }
  }
}

/** The checkout inside a snapshot: the parent itself, or its `repository` child for the personal static exam. */
export function examSnapshotRoot(snapshot: string, staticPersonalExam: boolean): string {
  return staticPersonalExam ? join(snapshot, 'repository') : snapshot;
}

function claimableDatabaseStamp(dataDirectory: string, databasesDirectory: string): string | undefined {
  if (!isAbsolute(dataDirectory) || !isAbsolute(databasesDirectory) || dataDirectory.includes('\0') || databasesDirectory.includes('\0')) return undefined;
  const parent = join(resolve(dataDirectory), 'verify-db');
  const stamp = resolve(databasesDirectory);
  if (stamp === parent || !stamp.startsWith(parent + sep)) return undefined;
  const name = stamp.slice(parent.length + 1);
  if (!STAMP_DIRECTORY.test(name)) return undefined;
  return stamp;
}

async function claimExamDatabase(dataDirectory: string, databasesDirectory: string, runId: string): Promise<string | undefined> {
  const stamp = claimableDatabaseStamp(dataDirectory, databasesDirectory);
  if (!stamp) return undefined;
  await claimVerifyDatabaseStamp(dataDirectory, stamp, runId);
  // A prune between reading current.json and this claim may have taken the stamp: never run on a missing base.
  if (!await verifyDatabaseStampPresent(stamp)) {
    await releaseVerifyDatabaseStamp(dataDirectory, stamp, runId);
    throw new Refusal('VERIFY_DB_REPLACED', 409);
  }
  return stamp;
}

async function releaseExamDatabase(dataDirectory: string, stamp: string | undefined, runId: string): Promise<void> {
  if (!stamp) return;
  await releaseVerifyDatabaseStamp(dataDirectory, stamp, runId);
}

async function homologationContainers(installationPath: string | undefined): Promise<readonly string[]> {
  if (!installationPath) return [];
  const config = await loadInstallation(installationPath);
  return config.verifyHomologationContainers ?? [];
}

/** Module 1 runs as many slices at once as the installation has evaluation slots. The capacity queue still gates every call. */
export async function evaluationSlots(ledger: Ledger): Promise<number> {
  const pool = ledger.pool as {query?: (sql: string, params: readonly unknown[]) => Promise<{rows?: unknown}>} | undefined;
  if (typeof pool?.query !== 'function') return 1;
  const found = await pool.query('SELECT evaluation_limit FROM ac_capacity_config WHERE id=1', [])
    .catch(() => undefined /* parallel slices are only a speed-up: without the configuration the slices run one at a time */);
  const limit = Array.isArray(found?.rows) ? (found.rows[0] as {evaluation_limit?: unknown} | undefined)?.evaluation_limit : undefined;
  return Number.isSafeInteger(limit) && (limit as number) >= 1 ? limit as number : 1;
}

/**
 * A security run whose owner died by a signal (SIGTERM, SIGKILL) leaves its progress `running`, its `.running` lock and, past
 * the tools, its ledger row. The owner counts as dead only as personal:status decides it: the progress names a PID that no
 * longer exists, or one a later process took. Then the row fails, the progress turns terminal and the lock goes. A row without
 * a PID, or with a live PID, stays as it is and keeps refusing.
 */
async function retireDeadVerifyOwners(ready: ReadyVerification): Promise<void> {
  const running = (await readVerificationProgress(ready.dataDirectory, ready.projectId))
    .filter(row => row.status === 'running' && row.pid !== undefined && Id.safeParse(row.id).success);
  if (!running.length) return;
  const {examStatusRow, processStartedAt} = await import('./personal-status-cli.ts');
  const {processAlive} = await import('./verify-modules-status.ts');
  const now = Date.now();
  const dead = running.filter(row => examStatusRow({id: ready.projectId, label: ''}, row, now, processAlive, processStartedAt).state === 'abandonado');
  if (!dead.length) return;
  const pool = ready.ledger.pool as {query?: (sql: string, params: readonly unknown[]) => Promise<unknown>} | undefined;
  const progressDir = join(resolve(ready.dataDirectory), 'verificacoes', ready.projectId, 'andamento');
  for (const row of dead) {
    const progressPath = join(progressDir, `${row.id}.json`);
    try {
      if (!(await lstat(progressPath)).isFile()) continue;
    } catch (error) {
      if (isErrno(error, 'ENOENT')) continue;
      throw error;
    }
    if (typeof pool?.query === 'function') {
      await pool.query("UPDATE ac_verify_runs SET status='failed', finished_at=clock_timestamp() WHERE project_id = $1 AND id = $2 AND module = 'verify' AND status = 'running'",
        [ready.projectId, row.id]);
    }
    await writePrivateFile(progressPath, renderProgress({...row, status: 'failed', phase: 'failed', lastFailureCode: 'EXAM_INTERRUPTED'} as ProgressState));
    await releaseRunningLock(join(progressDir, '.running'), row.id);
    await endRound({dataDirectory: ready.dataDirectory, projectId: ready.projectId, roundId: row.id});
  }
}

async function assertVerificationAvailable(ready: ReadyVerification): Promise<void> {
  await retireDeadVerifyOwners(ready);
  const pool = ready.ledger.pool as {query?: (sql: string, params: readonly unknown[]) => Promise<{rows?: unknown; rowCount?: unknown}>} | undefined;
  if (typeof pool?.query === 'function') {
    const found = await pool.query(
      // Only a security run (module 'verify') blocks another one: the modules 2 to 10 keep their own lock per module and
      // run side by side with module 1.
      "SELECT 1 AS present FROM ac_verify_runs WHERE project_id = $1 AND module = 'verify' AND status = 'running' LIMIT 1",
      [ready.projectId],
    );
    const rows = found?.rows;
    const rowCount = found?.rowCount;
    if ((Array.isArray(rows) && rows.length > 0) || (typeof rowCount === 'number' && rowCount > 0)) {
      throw new Refusal('VERIFY_ALREADY_RUNNING', 409);
    }
    const progress = await readVerificationProgress(ready.dataDirectory, ready.projectId);
    await clearTerminalVerifyProgress(ready.ledger,ready.dataDirectory,ready.projectId,progress.filter(row=>row.status==='running').map(row=>row.id));
  }
  const progress = await readVerificationProgress(ready.dataDirectory, ready.projectId);
  if (progress.some(row => row.status === 'running')) throw new Refusal('VERIFY_ALREADY_RUNNING', 409);
}

async function releaseRunningLock(path: string, id: string): Promise<void> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile()) return;
    const body = await readFile(path, 'utf8');
    if (body !== id) return;
    await rm(path);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return;
    throw error;
  }
}

async function removeHomologationNetwork(network: string, container: string, run: NetworkRunner): Promise<void> {
  try {
    await run([VERIFY_RUNTIME_BIN, 'network', 'disconnect', network, container]);
  } catch { /* disconnect is best-effort */ }
  try {
    await run([VERIFY_RUNTIME_BIN, 'network', 'rm', network]);
  } catch { /* removal must not hide the exam result */ }
}

async function attachHomologation(network: string, container: string, run: NetworkRunner, labels: readonly string[]): Promise<void> {
  let attached = false;
  try {
    await attachInternalTarget({network, container, run, labels});
    attached = true;
  } finally {
    if (!attached) await removeHomologationNetwork(network, container, run);
  }
}

async function removeExamOutput(dataDirectory: string, projectId: string, output: string): Promise<void> {
  const project = resolve(dataDirectory, 'verificacoes', projectId);
  const target = resolve(output);
  const rel = relative(project, target);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return;
  let info;
  try {
    info = await lstat(target);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return;
  const real = await realpath(target);
  if (real !== target) return;
  const relReal = relative(project, real);
  if (relReal === '' || relReal === '..' || relReal.startsWith(`..${sep}`) || isAbsolute(relReal)) return;
  await rm(real, {recursive: true});
}

async function runJob(input: {
  ready: ReadyVerification;
  id: string;
  output: string;
  progressPath: string;
  state: ProgressState;
  modelCalls: {count: number};
  startedMs: number;
  lockPath: string;
  databaseStamp?: string;
  network?: string;
  container?: string;
  networkRunner: NetworkRunner;
  /** The exam's single snapshot (parent folder). runJob removes it when the job ends. */
  snapshot: string;
  shared?:Awaited<ReturnType<typeof sharedSimpleWorktree>>;
}): Promise<VerifyJobOutcome> {
  const {ready, id, output, progressPath, state, modelCalls, startedMs, snapshot} = input;
  let progressWrites: Promise<void> = Promise.resolve();
  let databases: ExpandedDatabases | undefined;
  const onPhase = async (phase: 'mapa' | 'exame' | 'confirmacao' | 'relatorio') => {
    state.phase = phase;
    await writePrivateFile(progressPath, renderProgress(state));
  };
  try {
    try {
      const runTools: ToolRun = ready.runTools ?? (spec => defaultRunTools({...spec, commit: ready.commit}, ready.timeLimitMs));
      assertExamDeadline(startedMs, ready.timeLimitMs);
      const retention = {dataDirectory: ready.dataDirectory, projectId: ready.projectId, roundId: id};
      // The tools, the file list, the map, the hashes, the excerpts and the reviewer all read the one snapshot made when the
      // exam began. The checkout the owner keeps editing is only asked for history bound to the commit.
      const examRoot = input.shared?.path ?? examSnapshotRoot(snapshot, Boolean(ready.staticPolicy));
      // A stamp kept compressed at rest is expanded for this run only, into a temporary of its round. It runs inside the job,
      // after the progress file exists: `personal:status` shows the exam in its tools phase meanwhile, and the request that
      // started it is already answered. The claim taken at the start keeps the compaction from touching the stamp it reads.
      databases = await expandVerifyDatabaseStamp(ready.databasesDirectory, {track: path => trackRoundTemp(retention, path)});
      try {
        await runTools({image: ready.image, repository: ready.repoPath, databases: databases.directory, output,
          ...(ready.staticPolicy ? {staticPersonalExam: true} : {}),
          retention,
          commonTools:ready.simple,
          snapshot,
        });
      } finally {
        // The base (expanded copy and claim) is needed only by the tools: the model phases may take hours, and a held claim
        // would keep the compaction from removing the originals of a stamp that already has its pack.
        await databases.release().catch(containFailure('VERIFY_DB_EXPANDED_CLEANUP_FAILED',undefined));
        try { await releaseExamDatabase(ready.dataDirectory, input.databaseStamp, id); }
        catch { /* released again at the end of the job */ }
      }
      const collected = await collectToolFindings(output);
      assertExamDeadline(startedMs, ready.timeLimitMs);
      const verification: SecurityVerificationInput & {modelCallBudget?: number} = {
        ledger: ready.ledger,
        principal: ready.principal,
        authority: ready.authority,
        projectId: ready.projectId,
        repoPath: ready.repoPath,
        examRoot,
        dataDirectory: ready.dataDirectory,
        commit: ready.commit,
        policyRevision: ready.policyRevision,
        worker: workerWithDeadline(ready.worker, startedMs, ready.timeLimitMs),
        rawFindings: collected.findings,
        toolResults: collected.tools,
        runId: id,
        onPhase,
        onProgress: progress => {
          // Em fila: a gravação final espera esta, e uma contagem atrasada nunca volta o arquivo para running.
          progressWrites = progressWrites.then(async () => {
            if (state.status !== 'running') return;
            state.judged = progress.judged;
            state.total = progress.total;
            state.modelCalls = progress.modelCalls;
            await writePrivateFile(progressPath, renderProgress(state));
          }).catch(() => undefined /* progress is informational */);
          return progressWrites;
        },
        modelCalls,
        mapEnabled: ready.mapEnabled,
        batch: ready.batch,
        pollBackoff: ready.pollBackoff,
        productionOnly: ready.productionOnly,
        ...(ready.confirmConcurrency !== undefined ? {confirmConcurrency: ready.confirmConcurrency} : {}),
        ...(ready.reviewer ? {reviewer: ready.reviewer} : {}),
        // Every examiner call and confirmation is kept as it returns: a run that stops resumes where it stopped.
        ...(ready.staticPolicy ? {journalPath: securityJournalPath(ready.dataDirectory, ready.projectId, ready.commit)} : {}),
        ...(ready.staticPolicy && ready.importExamJobs ? {importExamJobs: ready.importExamJobs} : {}),
        // One slice at a time: concurrent reservations of the same intent share one attempt in reserveWithCapacityQueue
        // (pendingWaitsByScope), and the native worker tracks a single active job. The modules run side by side, each in
        // its own slot, so the wall time still fits; the pool (orderedPool) stays ready for when the queue keys by lane.
        concurrency: 1,
        startedMs,
        timeLimitMs: ready.timeLimitMs,
        ...(ready.wait ? {wait: ready.wait} : {}),
        notes: (() => { const notes = [state.note, input.shared?suppressionNote(input.shared.suppressed):takeSuppressionNote(snapshot)].filter((note): note is string => Boolean(note)); return notes.length ? notes : undefined; })(),
      };
      if (ready.staticPolicy && ready.examTeam) {
        verification.examTeam = ready.examTeam;
        if (ready.passiveWorker) verification.passiveWorker = ready.passiveWorker;
        verification.onSeatSkip = seats => {
          state.skippedSeats = [...seats];
          progressWrites = progressWrites.then(() => writePrivateFile(progressPath, renderProgress(state))).catch(() => undefined /* progress is informational */);
        };
      }
      verification.onJournalRefused = text => {
        state.note = state.note?.includes(text) ? state.note : `${state.note ? `${state.note} ` : ''}${text}`;
        progressWrites = progressWrites.then(() => writePrivateFile(progressPath, renderProgress(state))).catch(() => undefined /* progress is informational */);
      };
      if (ready.modelCallBudget !== undefined) verification.modelCallBudget = ready.modelCallBudget;
      if (ready.accountRoot) verification.accountRoot = ready.accountRoot;
      if (ready.allowedAccountIds !== undefined) verification.allowedAccountIds = ready.allowedAccountIds;
      const result = ready.staticPolicy
        ? await runResolvedPersonalSecurityVerification(verification)
        : await runSecurityVerification(verification);
      if (result.partial) state.note = (result.partial.reason === 'EXAM_TEAM_CONFIRMER_UNAVAILABLE'
        ? `Relatório parcial: ${result.partial.unreviewed.length} achados sem revisão independente, nenhum confirmador da equipe disponível.`
        : `Relatório parcial: parou ${result.partial.point} por falta de orçamento de chamadas do modelo.`) + (state.note ? ` ${state.note}` : '');
      const pending = result.pendingFiles.length;
      if (pending) state.note = `Exame incompleto: ${pending} de ${result.examFiles} arquivos sem julgamento do examinador.${state.note ? ` ${state.note}` : ''}`;
      const unavailable = collected.tools.filter(tool => tool.state === 'indisponivel' || tool.state === 'truncada');
      if (unavailable.length) state.note = `${state.note ? `${state.note} ` : ''}Ferramentas sem resultado completo: ${unavailable.map(tool => tool.name).join(', ')}.`;
      await progressWrites;
      // A partial report or a file without judgment is not a finished exam, even though the report is saved.
      state.status = result.partial || pending ? 'incomplete' : 'done';
      if (state.status === 'incomplete') { state.pending = pending; state.total = result.examFiles; state.judged = result.examFiles - pending; }
      state.phase = 'done';
      state.modelCalls = modelCalls.count;
      state.durationMs = Date.now() - startedMs;
      await writePrivateFile(progressPath, renderProgress(state));
      return {status: state.status, pending, total: result.examFiles, partial: Boolean(result.partial),
        ...(result.partial ? {partialReason: result.partial.reason} : {})};
    } catch (error) {
      try {
        await progressWrites;
        state.status = 'failed';
        state.phase = 'failed';
        state.modelCalls = modelCalls.count;
        state.durationMs = Date.now() - startedMs;
        const stale = examLoginStaleNote(error) ?? examLoginBusyNote(error);
        if (stale) state.note = stale;
        // Module 1 already stops at its first infrastructure failure (no new slice starts, no file is retried alone):
        // the code goes to the progress file, so `personal:status` says why.
        const code = error instanceof Refusal ? error.code : null;
        if (code && /^[A-Z][A-Z0-9_]{0,79}$/u.test(code)) {
          state.lastFailureCode = code;
          state.failureStreak = 1;
          if (!stale && (isInfrastructureFailure(code) || isImmediateStop(code))) state.note = `Exame parado na primeira falha de infraestrutura (${code}), sem novas chamadas. Confira o runtime, o proxy de saída e o disco antes de rodar de novo.`;
        }
        await writePrivateFile(progressPath, renderProgress(state));
        await removeExamOutput(ready.dataDirectory, ready.projectId, output);
      } catch { /* the original failure stays visible */ }
      throw error;
    }
  } finally {
    // The one snapshot lives for the whole exam and goes away here, done or failed.
    if(input.shared)await input.shared.release();
    else { snapshotSuppressions.delete(snapshot); await rm(snapshot, {recursive: true, force: true}).catch(containFailure('VERIFY_SNAPSHOT_CLEANUP_FAILED',undefined)); }
    await databases?.release().catch(containFailure('VERIFY_DB_EXPANDED_CLEANUP_FAILED',undefined));
    // The job reached its end (done or failed): leftovers may now age out.
    await endRound({dataDirectory: ready.dataDirectory, projectId: ready.projectId, roundId: id});
    try { await releaseExamDatabase(ready.dataDirectory, input.databaseStamp, id); }
    catch { /* the exam result stays visible */ }
    try { await releaseRunningLock(input.lockPath, id); }
    catch { /* the exam result stays visible */ }
    if (input.network && input.container) {
      try { await removeHomologationNetwork(input.network, input.container, input.networkRunner); }
      catch { /* the exam result stays visible */ }
    }
  }
}

export async function beginPersonalVerification(input: PersonalVerificationInput): Promise<{id: string; status: 'running'; phase: string}> {
  const startedMs = Date.now();
  const plan = input.url !== undefined ? dynamicScanPlan(input.url) : undefined;
  const ready = requireReady(input);
  await assertDiskSpaceForLaunch(launchVolumesOf(ready.ledger, ready.dataDirectory));
  await input.preflight?.();
  await assertVerificationAvailable(ready);
  const id = randomUUID();
  const networkRunner = input.networkRunner ?? defaultNetworkRunner;
  const needsNetwork = plan !== undefined && plan.allowedHost !== '127.0.0.1' && plan.allowedHost !== 'localhost';
  let network: string | undefined;
  let container: string | undefined;
  if (needsNetwork && plan) {
    const allowed = await homologationContainers(input.installationPath);
    if (!allowed.includes(plan.allowedHost)) throw new Refusal('VERIFY_TARGET_FORBIDDEN', 403);
    const hex = id.replaceAll('-', '').slice(0, 8);
    if (!/^[a-f0-9]{8}$/.test(hex)) throw new Refusal('VERIFY_NETWORK_FORBIDDEN');
    network = `verify-homologation-${hex}`;
    container = plan.allowedHost;
  }
  const state: ProgressState = {
    id,
    status: 'running',
    phase: 'ferramentas',
    startedAt: new Date(startedMs).toISOString(),
    note: ready.url ? HOMOLOGATION_NOTE : undefined,
    ...examProcessIdentity(),
  };
  const modelCalls = ready.modelCalls ?? {count: 0};
  const progressDir = await ensureTree(ready.dataDirectory, ['verificacoes', ready.projectId, 'andamento']);
  const lockPath = join(progressDir, '.running');
  try {
    await writeFile(lockPath, id, {encoding: 'utf8', mode: 0o600, flag: 'wx'});
  } catch (error) {
    if (isErrno(error, 'EEXIST')) throw new Refusal('VERIFY_ALREADY_RUNNING', 409);
    throw error;
  }
  let started = false;
  let databaseStamp: string | undefined;
  let shared:Awaited<ReturnType<typeof sharedSimpleWorktree>>|undefined;
  let snapshot: string | undefined;
  let progressPath: string | undefined;
  try {
    if (network && container) await attachHomologation(network, container, networkRunner,
      ownerLabelArgs({installation: installationName(ready.dataDirectory), project: projectLabel(ready.projectId), kind: 'verify-dynamic-network'}));
    databaseStamp = await claimExamDatabase(ready.dataDirectory, ready.databasesDirectory, id);
    const output = await ensureTree(ready.dataDirectory, ['verificacoes', ready.projectId, 'ferramentas', id]);
    progressPath = join(progressDir, `${id}.json`);
    // ONE snapshot of the admitted commit per exam, made before any tool or model call and kept until the job ends.
    // It comes before the progress file: a snapshot failure must not leave a 'running' file that blocks every later exam.
    if(ready.simple)shared=await sharedSimpleWorktree(ready.dataDirectory,ready.repoPath,ready.commit,true);
    snapshot = shared?.path ?? await prepareExamSnapshot(ready.repoPath, ready.commit, Boolean(ready.staticPolicy),
      ready.staticPolicy ? {dataDirectory: ready.dataDirectory, projectId: ready.projectId, roundId: id} : undefined);
    await writePrivateFile(progressPath, renderProgress(state));
    const job = runJob({ready, id, output, progressPath, state, modelCalls, startedMs, lockPath, databaseStamp, network, container, networkRunner, snapshot, shared})
      .then(outcome => { input.onOutcome?.(outcome); });
    started = true;
    input.observe?.(job);
    void job.catch(() => undefined /* marks the rejection handled; the owner awaits it and reports */);
    return {id, status: 'running', phase: 'ferramentas'};
  } catch (error) {
    if (!started) {
      if(shared)await shared.release();
      else if (snapshot) { snapshotSuppressions.delete(snapshot); await rm(snapshot, {recursive: true, force: true}).catch(() => undefined /* best-effort cleanup; the original error is what the caller sees */); }
      // Never leave a 'running' progress file behind when the job did not start (it would block every later exam).
      if (progressPath) await rm(progressPath, {force: true}).catch(() => undefined);
      try { await releaseExamDatabase(ready.dataDirectory, databaseStamp, id); } catch { /* keep the original error */ }
      try { await releaseRunningLock(lockPath, id); } catch { /* keep the original error */ }
      if (network && container) {
        try { await removeHomologationNetwork(network, container, networkRunner); } catch { /* keep the original error */ }
      }
    }
    throw error;
  }
}

/** Progress files of module 1. With `all`, also the files other modules write (the design), each with its `module`. */
export async function readVerificationProgress(dataDirectory: string, projectId: string, options: {all?: boolean} = {}): Promise<VerificationProgress[]> {
  assertSafeSegment(projectId);
  const directory = join(resolve(dataDirectory), 'verificacoes', projectId, 'andamento');
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR')) return [];
    throw error;
  }
  const rows: VerificationProgress[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(join(directory, name), 'utf8'));
    } catch (error) {
      if (isErrno(error, 'ENOENT')) continue;
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    const row = parsed as Record<string, unknown>;
    if (typeof row.id !== 'string' || typeof row.status !== 'string' || typeof row.phase !== 'string' || typeof row.startedAt !== 'string') continue;
    const item: VerificationProgress = {id: row.id, status: row.status, phase: row.phase, startedAt: row.startedAt};
    if (typeof row.note === 'string') item.note = row.note;
    if (typeof row.modelCalls === 'number' && Number.isFinite(row.modelCalls)) item.modelCalls = row.modelCalls;
    if (typeof row.durationMs === 'number' && Number.isFinite(row.durationMs)) item.durationMs = row.durationMs;
    if (Number.isSafeInteger(row.judged) && Number.isSafeInteger(row.total) && (row.judged as number) >= 0 && (row.judged as number) <= (row.total as number)) {
      item.judged = row.judged as number;
      item.total = row.total as number;
    }
    if (Number.isSafeInteger(row.pending) && (row.pending as number) >= 0) item.pending = row.pending as number;
    if (typeof row.module === 'string' && /^[a-z0-9-]{1,40}$/u.test(row.module)) item.module = row.module;
    // Another module's file never counts as a security run (it would block module 1 or show up as its progress).
    else if (row.module !== undefined) continue;
    if (!options.all && item.module !== undefined && item.module !== 'seguranca') continue;
    if (Number.isSafeInteger(row.pid) && (row.pid as number) > 0) item.pid = row.pid as number;
    if (Array.isArray(row.argv) && row.argv.every(arg => typeof arg === 'string')) item.argv = (row.argv as string[]).slice(0, 16);
    if (typeof row.lastFailureCode === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/u.test(row.lastFailureCode)) item.lastFailureCode = row.lastFailureCode;
    if (Number.isSafeInteger(row.failureStreak) && (row.failureStreak as number) >= 0) item.failureStreak = row.failureStreak as number;
    rows.push(item);
  }
  rows.sort((left, right) => left.startedAt.localeCompare(right.startedAt) || left.id.localeCompare(right.id));
  return rows;
}

function parseVerifyArgs(argv: readonly string[]): {installationPath: string; projectId: string; url?: string} {
  const positional: string[] = [];
  let url: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--url') {
      const value = argv[index + 1];
      if (url !== undefined || value === undefined || value.startsWith('--')) throw new Refusal('VERIFY_USAGE');
      url = value;
      index += 1;
      continue;
    }
    if (arg.startsWith('--')) throw new Refusal('VERIFY_USAGE');
    positional.push(arg);
  }
  const installationPath = positional[0];
  const projectId = positional[1];
  if (!installationPath || !projectId || positional.length !== 2) throw new Refusal('VERIFY_USAGE');
  if (!Id.safeParse(projectId).success) throw new Refusal('NOT_FOUND', 404);
  return {installationPath, projectId, url};
}

function readHead(repoPath: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile('/usr/bin/git', ['-C', repoPath, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        PATH: '/usr/bin:/bin',
        HOME: '/nonexistent',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
      },
    }, (error, stdout) => {
      const commit = (stdout ?? '').trim();
      if (error || !/^[a-f0-9]{40}$/.test(commit)) reject(new Refusal('VERIFY_COMMIT_INVALID', 400));
      else resolvePromise(commit);
    });
  });
}

export async function securityExamTools(config:Pick<Installation,'activation'|'isolation'|'dataDirectory'>){
 if(simpleIsolation(config)){
  const image=(await findHostCollector('verify'))?.identity??await availableSimpleToolsImage(config.dataDirectory);
  if(image)return {simple:true,image};
 }
 return {simple:false,image:await readPinnedImage(config.dataDirectory)};
}

export async function readPinnedImage(dataDirectory: string): Promise<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse((await readPrivateFile(join(dataDirectory, 'verify-image.json'))).toString('utf8'));
  } catch (error) {
    if (error instanceof Refusal) throw error;
    const code = error && typeof error === 'object' && 'code' in error ? (error as {code?: unknown}).code : undefined;
    if (code === 'ENOENT' || error instanceof SyntaxError) throw new Refusal('VERIFY_IMAGE_UNPINNED');
    throw error;
  }
  if (!parsed || typeof parsed !== 'object' || typeof (parsed as {image?: unknown}).image !== 'string' || (parsed as {image: string}).image.length < 1) {
    throw new Refusal('VERIFY_IMAGE_UNPINNED');
  }
  return (parsed as {image: string}).image;
}

async function releaseCapacityGrant(ledger: Ledger, principal: string, authority: Authority, grantId: string, how: 'not_started' | 'exited'): Promise<void> {
  const capacity = new Capacity(ledger);
  const first = how === 'not_started' ? 'not_started' : 'exited';
  const second = first === 'not_started' ? 'exited' : 'not_started';
  try {
    await capacity.transition(principal, grantId, authority, 'released', {processId: grantId, state: first});
  } catch (error) {
    if (!(error instanceof Refusal) || error.code !== 'PROCESS_MUST_EXIT') throw error;
    await capacity.transition(principal, grantId, authority, 'released', {processId: grantId, state: second});
  }
}

async function acquirePersonalVerify(ledger: Ledger, principal: string, contextId: string): Promise<Authority> {
  const instanceId = randomUUID();
  try {
    try {
      return await ledger.acquire(principal, contextId, instanceId, 'personal-verify', 3600);
    } catch (error) {
      if (!(error instanceof Refusal) || error.code !== 'INVALID_LEASE') throw error;
      return await ledger.acquire(principal, contextId, instanceId, 'personal-verify', 60);
    }
  } catch (error) {
    if (error instanceof Refusal && error.code === 'MANAGER_ACTIVE') {
      throw new Refusal('VERIFY_ALREADY_RUNNING', 409);
    }
    throw error;
  }
}

function projectOf(config: Installation, projectId: string) {
  return [config.project, ...config.projects].find(item => item.id === projectId);
}

export async function resolvePersonalVerification(
  argv: readonly string[],
  deps?: {composeRuntime?: typeof import('./personal-runtime.ts').composePersonalRuntime; docker?: Parameters<typeof installationExamPreflight>[3];
    /** Tests: the module-exam runtime of the passive Codex confirmer, instead of the one nativeBootstrap composes. */
    moduleExamRuntime?: () => Promise<import('./module-exam-native.ts').ModuleExamRuntime>},
): Promise<{input: PersonalVerificationInput; close: () => Promise<void>}> {
  const parsed = parseVerifyArgs(argv);
  if (parsed.url !== undefined) dynamicScanPlan(parsed.url);
  const config = await loadInstallation(resolve(parsed.installationPath));
  if (config.activation !== 'personal') throw new Refusal('PERSONAL_ACTIVATION_REQUIRED', 403);
  const project = projectOf(config, parsed.projectId);
  if (!project) throw new Refusal('NOT_FOUND', 404);
  const ledger = new Ledger(config.databaseUrl, config.installationAuthority?.token, undefined, installationVolumes(config));
  let authority: Authority | undefined;
  try {
    await assertInstallationMigrations(ledger);
    // An open verification round owns module 1: only its own child (AC_VERIFICATION_ROUND) runs it meanwhile.
    await assertRoundAllowsModule(ledger.pool, project.id, 'verify');
    const commit = await readHead(project.repo);
    const principal = project.owner;
    const exam = await ledger.ensureExamContext(principal, project.id, 'verify');
    const policyRevision = exam.policyRevision;
    if (!Number.isInteger(policyRevision) || policyRevision < 1) throw new Refusal('VERIFY_CONTEXT_REQUIRED', 409);
    await recoverPersonalOrphanedExams(config,ledger,{contextId:exam.contextId},true);
    await failAbandonedVerifyContext(ledger,config.dataDirectory,principal,exam.contextId);
    authority = await acquirePersonalVerify(ledger, principal, exam.contextId);
    if (exam.mainCapacityPolicyRevision !== null && exam.capacityPolicyRevision !== exam.mainCapacityPolicyRevision) {
      await new Capacity(ledger).assignPolicy(principal, exam.contextId, exam.mainCapacityPolicyRevision);
    }
    const composeRuntime = deps?.composeRuntime ?? (await import('./personal-runtime.ts')).composePersonalRuntime;
    const runtime = await composeRuntime(config, ledger);
    if (!runtime) throw new Refusal('VERIFY_WORKER_UNAVAILABLE', 503);
    const rawSupervisors = runtime.executions as unknown as readonly SecurityExamSupervisor[];
    let allowedAccountIds: string[] | undefined;
    let supervisors = rawSupervisors;
    if (project.allowedAccountIds !== undefined) {
      allowedAccountIds = project.allowedAccountIds.filter(id => rawSupervisors.some(s => s.active && s.supportsAccount(id)));
      if (allowedAccountIds.length === 0) throw new Refusal('PROJECT_ACCOUNTS_UNAVAILABLE', 409);
      const allowedSet = new Set(allowedAccountIds);
      supervisors = rawSupervisors.map(s => ({
        get active() { return s.active; },
        supportsAccount(accountId: string) {
          return allowedSet.has(accountId) && s.supportsAccount(accountId);
        },
        start: s.start.bind(s),
        reconcile: s.reconcile.bind(s),
        retireTerminal: s.retireTerminal.bind(s),
        ...(s.stop ? {stop: s.stop.bind(s)} : {}),
      }));
    }
    const {createCapacityNativeWorker} = await import('./verify-native-launch.ts');
    const worker = createCapacityNativeWorker({
      supervisors,
      ledger,
      principal,
      authority,
      base: commit,
      releaseGrant: (grantId, how) => releaseCapacityGrant(ledger, principal, authority!, grantId, how),
      pollBackoff: examRunOptions(project.economy).pollBackoff,
    });
    const {simple,image}=await securityExamTools(config);
    const databases = await readCurrentVerifyDatabase(config.dataDirectory);
    if (!databases) throw new Refusal('VERIFY_DB_REQUIRED', 409);
    if (parsed.url === undefined) {
      issueStaticCliPolicy({nativeWorker: worker, projectId: project.id, contextId: exam.contextId, commit});
    }
    // Who examines and confirms module 1 (installation.json examTeam, or the built-in team when the roles are mapped).
    const examTeam = parsed.url === undefined ? await loadExamTeam(ledger.pool, principal, 'seguranca', config) : null;
    const boot = config.nativeBootstrap;
    const moduleExamRuntime = deps?.moduleExamRuntime
      ?? (boot?.state === 'active' ? () => composePersonalModuleExamRuntime(config, ledger, project.allowedAccountIds) : undefined);
    const passiveWorker: PassiveExamWorker | undefined = examTeam && moduleExamRuntime && examTeam.confirmer.some(item => item.provider !== 'claude')
      ? createPassiveExamWorkerFactory({ledger, principal, authority, commit, loadRuntime: moduleExamRuntime}) as PassiveExamWorker
      : undefined;
    const importExamJobs = parsed.url === undefined && boot?.state === 'active'
      ? async () => securityExamJobsFromStore({
        pool: ledger.pool,
        hostRoot: boot.execution.hostRoot,
        signingKeyPem: (await readPrivateFile(boot.execution.signingKeyFile)).toString('utf8'),
        projectId: project.id,
        commit,
      })
      : undefined;
    return {
      input: {
        installationPath: resolve(parsed.installationPath),
        simple,
        projectId: project.id,
        mapEnabled: examRunOptions(project.economy).mapEnabled,
        batch: examRunOptions(project.economy).batch,
        pollBackoff: examRunOptions(project.economy).pollBackoff,
        productionOnly: examRunOptions(project.economy).productionOnly,
        ...securityConfirmOptions(project.economy),
        url: parsed.url,
        dataDirectory: config.dataDirectory,
        accountRoot: personalAccountRoot(config),
        ...(allowedAccountIds !== undefined ? {allowedAccountIds} : {}),
        repoPath: project.repo,
        commit,
        ledger,
        principal,
        authority,
        policyRevision,
        worker,
        databasesDirectory: databases.directory,
        image,
        modelCalls: {count: 0},
        // economy.maxModelCalls: the security exam already stops with a partial report at its call budget.
        ...(project.economy?.maxModelCalls !== undefined ? {modelCallBudget: project.economy.maxModelCalls} : {}),
        // The host collector of the simple mode is not a Docker image: only the pinned image is checked.
        preflight: installationExamPreflight(config, ledger, simple ? [] : [image], deps?.docker),
        ...(importExamJobs ? {importExamJobs} : {}),
        ...(examTeam ? {examTeam} : {}),
        ...(passiveWorker ? {passiveWorker} : {}),
      },
      close: async () => {
        await ledger.releaseLease(authority!).catch(() => undefined /* an unreleased lease expires by itself */);
        await ledger.close();
      },
    };
  } catch (error) {
    if (authority) await ledger.releaseLease(authority).catch(() => undefined /* an unreleased lease expires by itself */);
    await ledger.close();
    throw error;
  }
}
