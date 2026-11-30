import {simpleIsolation} from './installation.ts';
import {PersonalExecutionSupervisor} from './personal-execution-supervisor.ts';
import timers, {setTimeout as delay} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import {Capacity} from './capacity.ts';
import {Refusal, type Authority} from './contracts.ts';
import {
  clearExamContextCapacityWaits,
  DEFAULT_EXAM_CAPACITY_WAIT_DEADLINE_MS,
  loadSpecialistExamPlan,
  moduleExaminerRequirement,
  reserveSpecialistExamSeat,
  reserveWithCapacityQueue,
  type ExamCapacityWaitOptions,
} from './exam-provider.ts';
import type {Ledger, VerificationModule} from './ledger.ts';
import {safeFailureCode} from './exam-login.ts';
import {isInfrastructureFailure, preLaunchFailureCode} from './exam-breaker.ts';
import {readPrivateFile, type Installation} from './installation.ts';
import {type ModuleExamProvider, moduleExamProviders} from './module-exam-egress.ts';
import type {ModuleExamCollectorContext} from './module-exam-collector-proof.ts';
import {
  examineFunctionalModule,
  examJobExited,
  CLAUDE_QUOTA_RETRY_INTERVAL_MS,
  type ModuleExamInput,
  DEFAULT_MODULE_EXAM_BATCH,
  type ModuleExamBatch,
  type ModuleExamResult,
  type ModuleExamReviewTarget,
  type ModuleExamSeat,
  type ModuleExamWorker,
} from './module-exam.ts';
import {mapModuleSnapshot} from './module-exam-map.ts';
import {attestDistinctExamSessions, examSessionFor, examSubjectDigest} from './module-exam-sessions.ts';
import {NativeExecutionRequest, NativeExecutionSupervisor} from './native-execution-supervisor.ts';
import {renewPersonalQuota} from './personal-runtime.ts';
import type {ModuleRecheckReview, VerificationModuleRunInput} from './verification-modules.ts';
import {containFailure} from './failure-log.ts';
import {appendModuleJournal, loadModuleJournal, moduleJournaledJudgment} from './security-exam-journal.ts';
import {examAccountResetAt, examSeatBackText, examSeatKey, examSeatSkips, reserveExamTeamSeat, skippedSeatText, type ResolvedExamSeat, type ResolvedExamTeam} from './exam-team.ts';

/** Uses the dedicated exam context and Capacity's project, profile and quota policy.
 * A reviewer is never silently downgraded to the examiner's provider. */
type ReservationInput = {
  ledger: Ledger; principal: string; authority: Authority; intentId: string;
  module?: VerificationModule;
  supportedSeats: ReadonlyMap<ModuleExamProvider, ReadonlySet<string>>;
  allowedAccountIds?: readonly string[];
  capacityWait?: ExamCapacityWaitOptions;
  /** The installation's exam team for this module (src/exam-team.ts). Absent keeps the fixed Claude examiner. */
  team?: ResolvedExamTeam | null;
  /** Hears every team seat passed over, once per seat and reason. */
  onSeatSkip?: (text: string) => void;
};

export type ModuleExamClock = {
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
};

const defaultExamClock: ModuleExamClock = {
  now: () => Date.now(),
  async sleep(ms, signal) {
    try {
      await delay(ms, undefined, {signal});
    } catch (error) {
      if (signal?.aborted) throw new Refusal('EXAM_INTERRUPTED');
      throw error;
    }
  },
};

export function createModuleExamReservations(input: ReservationInput): Pick<Required<ModuleExamInput>, 'reserve'|'release'> & {
  reserveReviewer: (
    avoid: {provider: string; profileId: string | null; accountId: string | null} | null,
    target?: ModuleExamReviewTarget,
  ) => Promise<ModuleExamSeat>;
  lastAttemptProvider: () => string | undefined;
  /** Team mode: takes the examiner seat out (a quota limit until its reset, or 15 minutes; a login failure until the end).
   * True when another examiner seat of the chain is free to try now. */
  examinerFallback?: (seat: ModuleExamSeat, code: string) => Promise<boolean>;
  /** Team mode: the examiner seats taken out by a quota limit come back, after a quota wait. */
  resetExaminerSkips?: () => void;
  /** Team mode: when the first examiner seat out on a quota limit comes back (epoch ms), or null when none is. */
  examinerQuotaBack?: () => number | null;
} {
  const capacity = new Capacity(input.ledger);
  let lastProvider: string | undefined;
  const team = input.team ?? null;
  const reported = new Set<string>();
  const onSkip = (item: ResolvedExamSeat, reason: string) => {
    const text = skippedSeatText({provider: item.provider, model: item.model, account: item.label, reason});
    if (reported.has(text)) return;
    reported.add(text);
    input.onSeatSkip?.(text);
  };
  const examinerSkips = examSeatSkips(input.capacityWait?.now ?? Date.now);
  const supported = (provider: string, accountId: string) =>
    Boolean(input.supportedSeats.get(provider as ModuleExamProvider)?.has(accountId));
  const allowedSet = input.allowedAccountIds ? new Set(input.allowedAccountIds) : undefined;
  const intersectAccounts = (accounts: ReadonlySet<string> | undefined): Set<string> => {
    if (!accounts) return new Set();
    if (!allowedSet) return new Set(accounts);
    return new Set([...accounts].filter(id => allowedSet.has(id)));
  };
  const release = async (seat: ModuleExamSeat, state: 'not_started'|'exited') => {
    await capacity.transition(input.principal, seat.grantId, input.authority, 'released', {processId: seat.grantId, state});
  };
  const releaseNotStarted = async (grantId: string) => {
    await capacity.transition(input.principal, grantId, input.authority, 'released', {processId: grantId, state: 'not_started'});
  };
  const reserveReviewer = async (
    avoid: {provider: string; profileId: string | null; accountId: string | null} | null,
    target?: ModuleExamReviewTarget,
  ) => {
    if (target?.fromExaminer && target.severity === 'alta') {
      lastProvider = 'claude';
      const runtimeAccounts = input.supportedSeats.get('claude');
      if (!runtimeAccounts?.size) {
        if (allowedSet) throw new Refusal('PROJECT_ACCOUNTS_UNAVAILABLE', 409);
        throw new Refusal('MODULE_EXAM_HIGH_REVIEWER_UNAVAILABLE');
      }
      const accounts = intersectAccounts(runtimeAccounts);
      if (!accounts.size) throw new Refusal('PROJECT_ACCOUNTS_UNAVAILABLE', 409);
      // Team mode: the high-finding second opinion stays Opus 5.5 medium in its own session, on the team's Opus seat
      // (the Max by default) instead of the first Claude account of the policy.
      const teamOpus = team ? new Set(team.confirmer.filter(item => item.provider === 'claude' && item.model === 'claude-opus-5-5'
        && item.effort === 'medium' && accounts.has(item.accountId)).map(item => item.accountId)) : null;
      if (teamOpus && !teamOpus.size) throw new Refusal('MODULE_EXAM_HIGH_REVIEWER_UNAVAILABLE');
      if (teamOpus) for (const id of [...accounts]) if (!teamOpus.has(id)) accounts.delete(id);
      const seat = await reserveSpecialistExamSeat({
        capacity,
        ledger: input.ledger,
        principal: input.principal,
        authority: input.authority,
        intentId: input.intentId,
        purpose: 'reviewer',
        runtimeAccounts: [...runtimeAccounts],
        ...(input.allowedAccountIds ? {projectAllowedAccounts: [...input.allowedAccountIds]} : {}),
        allowedAccounts: [...accounts],
        ...(avoid?.profileId ? {avoidProfileId: avoid.profileId} : {}),
        requiredModel: 'claude-opus-5-5',
        requiredEffort: 'medium',
        ...(teamOpus ? {admitTeamOnly: true} : {firstAccountOnly: true}),
        allowSameAccount: true,
        preferEmergencyFirst: true,
        unavailableCode: 'MODULE_EXAM_HIGH_REVIEWER_UNAVAILABLE',
        ...(input.capacityWait ? {capacityWait: input.capacityWait} : {}),
        releaseGrant: releaseNotStarted,
      });
      if (!accounts.has(seat.accountId) || seat.provider !== 'claude' || seat.model !== 'claude-opus-5-5'
        || (avoid?.profileId && seat.profileId === avoid.profileId)) {
        await release(seat, 'not_started');
        throw new Refusal('MODULE_EXAM_HIGH_REVIEWER_UNAVAILABLE');
      }
      return seat;
    }
    if (team) {
      lastProvider = team.confirmer[0]?.provider;
      // The exam's own exclusions: a provider-wide skip takes out every seat of that provider, an account skip that account.
      const skipped = (item: ResolvedExamSeat) => Boolean(target?.skip?.some(entry => entry.provider === item.provider
        && (!entry.accountId || entry.accountId === item.accountId)));
      try {
        const seat = await reserveExamTeamSeat({
          capacity, ledger: input.ledger, principal: input.principal, authority: input.authority, intentId: input.intentId,
          chain: team.confirmer, supported, skip: skipped,
          ...(input.allowedAccountIds ? {allowedAccountIds: input.allowedAccountIds} : {}),
          // A fresh session on another account; when none has a seat, the examiner's account in a fresh session as a last
          // resort. Never the profile of any examiner behind these findings.
          sameAccountLastResort: true,
          avoidAccountIds: [...new Set([avoid?.accountId, ...(target?.examiners ?? []).map(item => item.accountId)].filter((id): id is string => Boolean(id)))],
          avoidProfileIds: [...new Set([avoid?.profileId, ...(target?.examiners ?? []).map(item => item.profileId)].filter((id): id is string => Boolean(id)))],
          ...(input.capacityWait ? {capacityWait: input.capacityWait} : {}),
          unavailableCode: 'MODULE_EXAM_REVIEWER_UNAVAILABLE', releaseGrant: releaseNotStarted, onSkip,
        });
        lastProvider = seat.provider;
        return {provider: seat.provider, model: seat.model, accountId: seat.accountId, profileId: seat.profileId, grantId: seat.grantId};
      } catch (error) {
        if (error instanceof Refusal && error.code === 'EXAM_TEAM_SEATS_SKIPPED') throw new Refusal('MODULE_EXAM_REVIEWER_SEATS_SKIPPED');
        throw error;
      }
    }
    let hadRuntimeProvider = false;
    let hadAllowedIntersection = false;
    let onlyExaminerProvider = false;
    // Distinct providers with allowed accounts that this reservation tried, and that the exam had taken out entirely.
    let triedProvider = false;
    let skippedProvider = false;
    for (const [provider, rawAccounts] of input.supportedSeats) {
      if (provider === avoid?.provider && rawAccounts.size && intersectAccounts(rawAccounts).size) onlyExaminerProvider = true;
      if (provider === avoid?.provider || !rawAccounts.size) continue;
      hadRuntimeProvider = true;
      const accounts = intersectAccounts(rawAccounts);
      if (!accounts.size) continue;
      hadAllowedIntersection = true;
      // Seats the exam stopped using: the whole provider, or the accounts named.
      const skipped = target?.skip?.filter(seat => seat.provider === provider) ?? [];
      if (skipped.some(seat => !seat.accountId)) { skippedProvider = true; continue; }
      for (const seat of skipped) accounts.delete(seat.accountId!);
      if (!accounts.size) { skippedProvider = true; continue; }
      triedProvider = true;
      lastProvider = provider;
      try {
        const seat = await reserveWithCapacityQueue({
          capacity,
          ledger: input.ledger,
          principal: input.principal,
          authority: input.authority,
          ...(input.capacityWait ? {capacityWait: input.capacityWait} : {}),
          request: {
            intentId: input.intentId,
            contextId: input.authority.contextId,
            role: 'specialist',
            provider,
            allowedAccounts: [...accounts],
            ...(avoid?.profileId ? {avoidProfiles: [avoid.profileId]} : {}),
            ...(avoid?.accountId ? {avoidAccounts: [avoid.accountId]} : {}),
          },
        });
        const result = {provider: seat.provider, model: seat.model, accountId: seat.grant.account_id, profileId: seat.grant.profile_id, grantId: seat.grant.id};
        if (result.provider === avoid?.provider || result.profileId === avoid?.profileId || result.accountId === avoid?.accountId) {
          await release(result, 'not_started');
          throw new Refusal('MODULE_EXAM_PROVIDER_NOT_DISTINCT');
        }
        if (!accounts.has(result.accountId)) {
          await release(result, 'not_started');
          continue;
        }
        return result;
      } catch (error) {
        if (error instanceof Refusal && (error.code === 'NO_ELIGIBLE_CAPACITY' || error.code === 'ROLE_NOT_CONFIGURED')) continue;
        throw error;
      }
    }
    // The project allows only the examiner's provider (one Claude account, say): there is no distinct provider to review.
    // That is a reviewer gap, not a missing account. The finding stays probable with the reason and the exam goes on;
    // PROJECT_ACCOUNTS_UNAVAILABLE here stopped the whole module at its first reviewed finding.
    // Only the exam's own exclusions left nothing: the caller keeps the reason it took those seats out.
    if (skippedProvider && !triedProvider) throw new Refusal('MODULE_EXAM_REVIEWER_SEATS_SKIPPED');
    if (allowedSet && !hadAllowedIntersection && onlyExaminerProvider) throw new Refusal('MODULE_EXAM_REVIEWER_UNAVAILABLE');
    if (allowedSet && (!hadAllowedIntersection || !hadRuntimeProvider)) {
      throw new Refusal('PROJECT_ACCOUNTS_UNAVAILABLE', 409);
    }
    throw new Refusal('MODULE_EXAM_REVIEWER_UNAVAILABLE');
  };
  const examinerFallback = team ? async (seat: ModuleExamSeat, code: string) => {
    const item = team.examiner.find(entry => entry.accountId === seat.accountId && entry.model === seat.model);
    if (item) {
      const resetAt = code === 'PROVIDER_USAGE_LIMIT' ? await examAccountResetAt(input.ledger, seat.accountId) : null;
      const back = examinerSkips.take(examSeatKey(item), code, resetAt);
      onSkip(item, back === Infinity ? code : `${code}, ${examSeatBackText(back)}`);
    }
    return team.examiner.some(entry => !examinerSkips.has(examSeatKey(entry)));
  } : undefined;
  return {
    release,
    reserveReviewer,
    ...(examinerFallback && team ? {examinerFallback, resetExaminerSkips: () => examinerSkips.clearLimits(),
      examinerQuotaBack: () => {
        const backs = team.examiner.map(item => examinerSkips.back(examSeatKey(item))).filter(back => back > 0 && back !== Infinity);
        return backs.length ? Math.min(...backs) : null;
      }} : {}),
    lastAttemptProvider: () => lastProvider,
    async reserve(purpose, avoid, target) {
      if (purpose === 'reviewer') {
        if (!avoid) throw new Refusal('MODULE_EXAM_EXAMINER_REQUIRED');
        return reserveReviewer(avoid, target);
      }
      if (!input.module) throw new Refusal('MODULE_EXAM_EXAMINER_UNAVAILABLE');
      if (team) {
        lastProvider = team.examiner[0]?.provider;
        const seat = await reserveExamTeamSeat({
          capacity, ledger: input.ledger, principal: input.principal, authority: input.authority, intentId: input.intentId,
          chain: team.examiner, supported, skip: item => examinerSkips.has(examSeatKey(item)),
          ...(input.allowedAccountIds ? {allowedAccountIds: input.allowedAccountIds} : {}),
          ...(input.capacityWait ? {capacityWait: input.capacityWait} : {}),
          unavailableCode: 'MODULE_EXAM_EXAMINER_UNAVAILABLE', releaseGrant: releaseNotStarted, onSkip,
        });
        lastProvider = seat.provider;
        return {provider: seat.provider, model: seat.model, accountId: seat.accountId, profileId: seat.profileId, grantId: seat.grantId};
      }
      lastProvider = 'claude';
      const runtimeAccounts = input.supportedSeats.get('claude');
      if (!runtimeAccounts?.size) {
        if (allowedSet) throw new Refusal('PROJECT_ACCOUNTS_UNAVAILABLE', 409);
        throw new Refusal('MODULE_EXAM_EXAMINER_UNAVAILABLE');
      }
      const accounts = intersectAccounts(runtimeAccounts);
      if (!accounts.size) throw new Refusal('PROJECT_ACCOUNTS_UNAVAILABLE', 409);
      const requirement = moduleExaminerRequirement(input.module);
      const seat = await reserveSpecialistExamSeat({
        capacity,
        ledger: input.ledger,
        principal: input.principal,
        authority: input.authority,
        intentId: input.intentId,
        purpose: 'examiner',
        runtimeAccounts: [...runtimeAccounts],
        ...(input.allowedAccountIds ? {projectAllowedAccounts: [...input.allowedAccountIds]} : {}),
        allowedAccounts: [...accounts],
        requiredModel: requirement.model,
        requiredEffort: requirement.effort,
        firstAccountOnly: true,
        unavailableCode: 'MODULE_EXAM_EXAMINER_UNAVAILABLE',
        ...(input.capacityWait ? {capacityWait: input.capacityWait} : {}),
        releaseGrant: releaseNotStarted,
      });
      if (!accounts.has(seat.accountId) || seat.provider !== 'claude' || seat.model !== requirement.model) {
        await release(seat, 'not_started');
        throw new Refusal('MODULE_EXAM_EXAMINER_UNAVAILABLE');
      }
      return seat;
    },
  };
}

export function createPersonalModuleRecheck(input: Pick<WorkerInput, 'ledger' | 'principal' | 'authority'> & {
  loadRuntime: () => Promise<ModuleExamRuntime>;
  allowedAccountIds?: readonly string[];
  pollBackoff?: boolean;
  clock?: ModuleExamClock;
  capacityWaitDeadlineMs?: number;
  /** The module's exam team: the recheck reviewer walks its confirmer chain. */
  team?: ResolvedExamTeam | null;
}): ModuleRecheckReview {
  let runtimePromise: Promise<ModuleExamRuntime> | undefined;
  let blocked: string | undefined;
  const clock = input.clock ?? defaultExamClock;
  const deadlineAt = clock.now() + (input.capacityWaitDeadlineMs ?? DEFAULT_EXAM_CAPACITY_WAIT_DEADLINE_MS);
  return async ({intentId, commit, task, examiner, severity, fromExaminer, subject, signal}) => {
    try {
      signal?.throwIfAborted();
      if (blocked) return {reason: blocked};
      runtimePromise ??= input.loadRuntime();
      const runtime = await runtimePromise.catch(error => {
        if (error instanceof Refusal && error.code === 'PROJECT_ACCOUNTS_UNAVAILABLE') throw error;
        return containFailure('MODULE_EXAM_RUNTIME_LOAD_FAILED', null)(error);
      });
      signal?.throwIfAborted();
      if (!runtime) return {reason: 'MODULE_EXAM_RUNTIME_UNAVAILABLE'};
      const reservations = createModuleExamReservations({...input, intentId, team: input.team ?? null,
        supportedSeats: new Map(runtime.map(seat => [seat.provider, seat.accountIds])),
        ...(input.allowedAccountIds ? {allowedAccountIds: input.allowedAccountIds} : {}),
        capacityWait: {
          enabled: true,
          pollBackoff: input.pollBackoff !== false,
          deadlineAt,
          now: () => clock.now(),
          sleep: (ms, waitSignal) => clock.sleep(ms, waitSignal ?? signal),
          ...(signal ? {signal} : {}),
        }});
      const highExaminer = Boolean(fromExaminer && severity === 'alta');
      let reviewer: ModuleExamSeat;
      try {
        reviewer = await reservations.reserveReviewer(
          examiner,
          severity ? {severity, source: fromExaminer ? 'examinador' : 'coletor', fromExaminer: Boolean(fromExaminer)} : undefined,
        );
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof Refusal && [
          'MODULE_EXAM_REVIEWER_UNAVAILABLE', 'MODULE_EXAM_HIGH_REVIEWER_UNAVAILABLE',
          'CAPACITY_NOT_CONFIGURED', 'CAPACITY_POLICY_REQUIRED', 'CAPACITY_BUSY', 'CAPACITY_QUEUED',
        ].includes(error.code)) {
          return {
            reason: (error.code === 'CAPACITY_BUSY' || error.code === 'CAPACITY_QUEUED')
              ? error.code
              : (highExaminer ? 'MODULE_EXAM_HIGH_REVIEWER_UNAVAILABLE' : 'MODULE_EXAM_REVIEWER_UNAVAILABLE'),
          };
        }
        if (error instanceof Refusal && error.code === 'PROVIDER_USAGE_LIMIT') {
          blocked = error.code;
          return {reason: blocked};
        }
        throw error;
      }
      try {
        const worker = createModuleExamNativeWorker({...input, intentId, commit, signal, runtime});
        const call = {...reviewer, role: 'specialist' as const, task, intentId, writePaths: [] as [],
          ...(subject ? {examSubject: subject} : {})};
        const output = await worker.run(call);
        const sessionId = (call as {examSessionId?: string}).examSessionId;
        return {output, reviewer: {...reviewer, ...(highExaminer && sessionId ? {sessionId} : {})}};
      } catch (error) {
        signal?.throwIfAborted();
        const grant = await input.ledger.pool.query('SELECT state FROM ac_capacity_grants WHERE id=$1', [reviewer.grantId]);
        if (grant.rows[0]?.state !== 'released') {
          blocked = 'MODULE_RECHECK_RESULT_UNCERTAIN';
          return {reason: blocked, reviewer};
        }
        const code = error instanceof Refusal ? error.code : '';
        if (code === 'PROVIDER_USAGE_LIMIT') blocked = code;
        // Infraestrutura passa com o próprio código, para o disjuntor contar a falha certa.
        const reason = code === 'PROVIDER_USAGE_LIMIT' || code === 'EXAM_LOGIN_STALE' || code === 'MODULE_EXAM_PROVIDER_UNAVAILABLE'
          || isInfrastructureFailure(code) ? code : 'MODULE_EXAM_PROVIDER_FAILED';
        return {reason, reviewer};
      }
    } finally {
      await clearExamContextCapacityWaits(input.ledger.pool, input.authority.contextId, intentId, input.authority.epoch);
    }
  };
}

type NativeRequest = ReturnType<typeof NativeExecutionRequest.parse>;
export type ModuleExamSupervisor = Pick<NativeExecutionSupervisor,
  'start' | 'stop' | 'retireTerminal' | 'closeModuleExamEgress'> & {
    reconcile(...args: Parameters<NativeExecutionSupervisor['reconcile']>): Promise<
      {state: 'running' | 'uncertain'} | {state: 'completed' | 'failed'; output: string; failureCode: string | null}>;
  };
type RuntimeSeat = {provider: ModuleExamProvider; accountIds: ReadonlySet<string>; supervisor: ModuleExamSupervisor};
export type ModuleExamRuntime = readonly RuntimeSeat[];

export async function composePersonalModuleExamRuntime(
  config: Installation,
  ledger: Ledger,
  allowedAccountIds?: readonly string[],
): Promise<ModuleExamRuntime> {
  const boot = config.nativeBootstrap;
  if (boot?.state !== 'active') return [];
  const allowedSet = allowedAccountIds ? new Set(allowedAccountIds) : undefined;
  if (allowedSet && allowedSet.size === 0) throw new Refusal('PROJECT_ACCOUNTS_UNAVAILABLE', 409);
  const candidateAccounts = allowedSet
    ? boot.accounts.filter(account => allowedSet.has(account.accountId))
    : boot.accounts;
  if (allowedSet && candidateAccounts.length === 0) throw new Refusal('PROJECT_ACCOUNTS_UNAVAILABLE', 409);
  const accounts = (await ledger.pool.query<{id: string; provider: string}>(`SELECT id,provider FROM ac_accounts
    WHERE id=ANY($1::uuid[]) AND enabled AND mode='subscription_cli'`, [candidateAccounts.map(account => account.accountId)])).rows;
  if (!accounts.some(account => moduleExamProviders.some(provider => provider === account.provider))) {
    if (allowedSet) throw new Refusal('PROJECT_ACCOUNTS_UNAVAILABLE', 409);
    return [];
  }
  const signingKeyPem = (await readPrivateFile(boot.execution.signingKeyFile)).toString('utf8');
  await renewPersonalQuota(ledger);
  return moduleExamProviders.flatMap(provider => {
    const accountSubjects = candidateAccounts.filter(account => accounts.some(row => row.id === account.accountId && row.provider === provider));
    if (!accountSubjects.length) return [];
    const supervisor = new PersonalExecutionSupervisor(ledger, {
      simple:simpleIsolation(config),dataDirectory:config.dataDirectory,
      id: boot.execution.id + '-' + provider, workerImage: boot.execution.workerImage, toolsImage: boot.execution.toolsImage,
      hostRoot: boot.execution.hostRoot, accountRoot: boot.execution.accountRoot, providerNetworkId: boot.execution.providerNetworkId,
      protectedRepositories: [config.project, ...config.projects].map(project => project.repo),
      provider, signingKeyPem, accountSubjects, workerEnv: [], toolsEnv: [],
    });
    return [{provider, supervisor, accountIds: new Set(accountSubjects.map(account => account.accountId))}];
  });
}

const timeoutMs = 600_000;
// Read from the module object on each call, so a test clock (mock.timers) reaches the confirmation waits.
const confirmationDelay: typeof timers.setTimeout = (...args) => timers.setTimeout(...args);
const confirmationWait = 2000;

type WorkerInput = {
  ledger: Ledger; principal: string; authority: Authority; commit: string; runtime: ModuleExamRuntime;
  intentId: string; signal?: AbortSignal;
};

/** The supervisor is solely responsible for a started grant; stop never implies exit. */
function createModuleExamNativeWorker(input: WorkerInput): ModuleExamWorker {
  const {ledger, principal, authority, signal} = input;
  /** True only when the supervisor reconciled the stopped job as terminal. */
  async function stopAndReconcile(supervisor: ModuleExamSupervisor, request: NativeRequest): Promise<boolean> {
    let terminal = false;
    try {
      await supervisor.stop(principal, authority, request);
      for (let attempt = 0; attempt < 4; attempt++) {
        const status = await supervisor.reconcile(principal, authority, request);
        if (status.state === 'completed' || status.state === 'failed') {
          terminal = true;
          await supervisor.retireTerminal(principal, authority, request.jobId);
          return true;
        }
        if (attempt < 3) await confirmationDelay(confirmationWait);
      }
    } catch { /* The journal retains uncertain jobs and grants; retirement resumes from it. */ }
    return terminal;
  }
  return {
    async run(call) {
      if (call.intentId !== input.intentId) throw new Refusal('MODULE_EXAM_SCOPE_MISMATCH');
      const seat = input.runtime.find(candidate => candidate.provider === call.provider && candidate.accountIds.has(call.accountId));
      const jobId = randomUUID();
      const supervisor = seat?.supervisor;
      const closeEgress = () => supervisor?.closeModuleExamEgress(jobId);
      signal?.addEventListener('abort', closeEgress, {once: true});
      try {
        if (signal?.aborted) throw new Refusal('EXAM_INTERRUPTED');
        if (!supervisor) throw new Refusal('MODULE_EXAM_PROVIDER_UNAVAILABLE');
        // A host subject digest binds the session, and so the journal row, to the examined file.
        const subject = (call as {examSubject?: string}).examSubject;
        const sessionId = subject ? examSessionFor(jobId, subject) : randomUUID();
        const request = NativeExecutionRequest.parse({
          jobId, intentId: call.intentId, grantId: call.grantId, sessionId, base: input.commit,
          role: 'specialist', task: call.task, writePaths: [], artifactId: randomUUID(), outputSchema: {type: 'object'},
          moduleExam: {accountId: call.accountId, profileId: call.profileId, model: call.model}, timeoutMs,
        });
        (call as {examSessionId?: string}).examSessionId = sessionId;
        let outcome;
        try {
          await supervisor.start(principal, authority, request, signal);
          for (let attempt = 0; attempt < (timeoutMs + 30_000) / confirmationWait; attempt++) {
            if (signal?.aborted) throw new Refusal('EXAM_INTERRUPTED');
            const observed = await supervisor.reconcile(principal, authority, request);
            if (observed.state === 'completed' || observed.state === 'failed') { outcome = observed; break; }
            await confirmationDelay(confirmationWait, undefined, {signal});
          }
          // The supervisor never closed the job: a stall of the infrastructure, for the breaker, not a seat timeout.
          if (!outcome) throw new Refusal('MODULE_EXAM_STALLED');
        } catch (error) {
          closeEgress();
          const terminal = await stopAndReconcile(supervisor, request);
          if (signal?.aborted) throw new Refusal('EXAM_INTERRUPTED');
          // A job reconciled as terminal frees the caller to retry its files; an unproven one stops the exam.
          throw terminal ? examJobExited(error) : error;
        }
        // A signed terminal outcome already sealed the physical receipt and released the grant.
        // Retirement can be resumed from the journal if housekeeping fails.
        await supervisor.retireTerminal(principal, authority, jobId).catch(() => undefined /* resumed from the journal by the retirement sweep */);
        if (outcome.state === 'failed') {
          // The pre-launch receipt carries its reason in lower case: a login reason must stop the exam and an
          // infrastructure reason (docker_*, native_*) must reach the breaker, not turn into a provider failure.
          // A CLI killed by its own timeout exited: the seat is taken out and the next reserve examines, outside the breaker.
          const reported = outcome.failureCode === 'EXECUTION_TIMEOUT' ? 'MODULE_EXAM_TIMEOUT' : preLaunchFailureCode(outcome.failureCode);
          throw examJobExited(new Refusal(safeFailureCode(reported, 'MODULE_EXAM_PROVIDER_FAILED')));
        }
        return outcome.output;
      } catch (error) {
        // Before there is an execution journal the broker cannot have created a worker. A release
        // still requires the grant to be reserved. Never use the design fallback to claim exit.
        const journal = await ledger.pool.query('SELECT 1 FROM ac_native_execution_jobs WHERE grant_id=$1', [call.grantId]);
        if (!journal.rowCount) {
          await new Capacity(ledger).transition(principal, call.grantId, authority, 'released',
            {processId: call.grantId, state: 'not_started'}).catch(containFailure('MODULE_EXAM_GRANT_NOT_RELEASED', undefined));
        }
        if (signal?.aborted) throw new Refusal('EXAM_INTERRUPTED');
        throw error;
      } finally {
        signal?.removeEventListener('abort', closeEgress);
        closeEgress();
      }
    },
  };
}

/**
 * A worker for one intent that runs a call the way a module exam does: the request alone in the module-exam container,
 * no tools, no checkout, egress to the provider only, the login mounted read-only. Module 1 uses it for a Codex confirmer.
 */
export function createPassiveExamWorkerFactory(input: Pick<WorkerInput, 'ledger' | 'principal' | 'authority' | 'commit'> & {
  loadRuntime: () => Promise<ModuleExamRuntime>;
}): {
  /** Codex accounts the module-exam runtime really has: nativeBootstrap accounts, enabled, within the project restriction. */
  accounts(): Promise<ReadonlySet<string>>;
  /** `signal` is the exam's: aborting it stops the job and closes its egress. */
  workerFor(intentId: string, signal?: AbortSignal): {run(call: {provider: string; accountId: string; profileId: string; model: string;
    grantId: string; intentId: string; task: string; role: 'specialist' | 'reviewer'}): Promise<string>};
} {
  let runtime: Promise<ModuleExamRuntime> | undefined;
  const load = () => runtime ??= input.loadRuntime();
  return {
    async accounts() {
      return new Set((await load()).filter(seat => seat.provider === 'codex').flatMap(seat => [...seat.accountIds]));
    },
    workerFor: (intentId, signal) => ({
      async run(call) {
        if (call.provider !== 'codex') throw new Refusal('MODULE_EXAM_PROVIDER_UNAVAILABLE');
        const worker = createModuleExamNativeWorker({...input, intentId, runtime: await load(), ...(signal ? {signal} : {})});
        return worker.run({role: 'specialist', provider: call.provider, accountId: call.accountId, profileId: call.profileId,
          model: call.model, grantId: call.grantId, intentId: call.intentId, task: call.task, writePaths: []});
      },
    }),
  };
}

export type ModuleExamCallback = (request: Parameters<NonNullable<VerificationModuleRunInput['examinar']>>[0]
  & {collector?: ModuleExamCollectorContext}) => Promise<ModuleExamResult>;

const RECOVERABLE_QUOTA_STATUSES = new Set(['exhausted', 'rate_limited']);

/** Refreshes expired personal/quota-limit observations only for the target Claude account and model,
 * preserving active provider exhaustion deadlines, model-scoped isolation, and all other accounts/providers. */
async function refreshClaudeExamQuotaForRetry(
  ledger: Ledger,
  principal: string,
  accountId: string,
  model: string,
): Promise<void> {
  await ledger.tx(async c => {
    // Capacity writers take this lock before recording account and model observations.
    // Read the observations in a new statement after any concurrent writer has committed.
    const account = await c.query('SELECT id FROM ac_accounts WHERE id=$1 AND owner_id=$2 FOR UPDATE', [accountId, principal]);
    if (!account.rowCount) return;
    const row = (await c.query<{
      id: string;
      provider: string;
      mode: string;
      enabled: boolean;
      quota_scope_mode: 'account' | 'model';
      account_exhausted: boolean;
      account_quota_status: string | null;
      account_quota_fresh: boolean | null;
      account_quota_plenty: boolean | null;
      model_quota_status: string | null;
      model_quota_fresh: boolean | null;
      model_quota_plenty: boolean | null;
    }>(
      `SELECT a.id, a.provider, a.mode, a.enabled, a.quota_scope_mode,
              (a.exhausted_until IS NOT NULL AND a.exhausted_until > clock_timestamp()) AS account_exhausted,
              q.status AS account_quota_status,
              (q.expires_at IS NOT NULL AND q.expires_at > clock_timestamp()) AS account_quota_fresh,
              (q.expires_at IS NOT NULL AND q.expires_at > clock_timestamp() + interval '15 minutes') AS account_quota_plenty,
              mq.status AS model_quota_status,
              (mq.expires_at IS NOT NULL AND mq.expires_at > clock_timestamp()) AS model_quota_fresh,
              (mq.expires_at IS NOT NULL AND mq.expires_at > clock_timestamp() + interval '15 minutes') AS model_quota_plenty
       FROM ac_accounts a
       LEFT JOIN ac_quota_observations q ON q.account_id = a.id
       LEFT JOIN ac_model_quota_observations mq ON mq.account_id = a.id AND mq.model = $2
       WHERE a.id = $1`,
      [accountId, model],
    )).rows[0];

    if (!row || !row.enabled || row.provider !== 'claude' || row.mode !== 'subscription_cli') return;
    if (row.account_exhausted) return;

    const accountQuotaActiveNonAvailable =
      row.account_quota_status !== null && row.account_quota_status !== 'available' && row.account_quota_fresh === true;
    if (accountQuotaActiveNonAvailable) return;

    const accountQuotaCanRefresh =
      row.account_quota_status === null
      || row.account_quota_status === 'available'
      || (RECOVERABLE_QUOTA_STATUSES.has(row.account_quota_status) && row.account_quota_fresh !== true);
    if (!accountQuotaCanRefresh) return;

    const capacity = new Capacity(ledger, c);
    if (row.quota_scope_mode === 'account') {
      if (row.account_quota_status !== 'available' || row.account_quota_plenty !== true) {
        await capacity.observeQuota(principal, accountId, {
          status: 'available',
          source: 'personal://refresh',
          ttlSeconds: 3600,
        });
      }
      return;
    }

    // In model scope, never call observeQuota (which invalidates all other model observations).
    if (row.account_quota_status !== 'available' || row.account_quota_plenty !== true) {
      await c.query(
        `INSERT INTO ac_quota_observations(account_id, status, source, observed_at, expires_at)
         VALUES ($1, 'available', 'personal://refresh', clock_timestamp(), clock_timestamp() + interval '1 hour')
         ON CONFLICT(account_id) DO UPDATE
           SET status = excluded.status,
               source = excluded.source,
               observed_at = excluded.observed_at,
               expires_at = excluded.expires_at`,
        [accountId],
      );
    }

    if (row.model_quota_status === null) return;
    const modelQuotaNeedsRefresh =
      (row.model_quota_status === 'available' && row.model_quota_plenty !== true)
      || (RECOVERABLE_QUOTA_STATUSES.has(row.model_quota_status) && row.model_quota_fresh !== true);
    if (modelQuotaNeedsRefresh) {
      await capacity.observeModelQuota(principal, accountId, model, {
        status: 'available',
        source: 'personal://refresh',
        ttlSeconds: 3600,
      });
    }
  });
}

/** Evaluation seats this exam context may hold at once: the global limit and the context policy. */
async function moduleExamSlots(ledger: Ledger, contextId: string): Promise<number> {
  const row = (await ledger.pool.query<{slots: number | null}>(
    `SELECT LEAST(c.evaluation_limit, (r.snapshot->>'maxEvaluatorsPerContext')::integer) AS slots
     FROM ac_capacity_config c JOIN ac_contexts x ON x.id=$1
     LEFT JOIN ac_policy_revisions r ON r.project_id=x.project_id AND r.revision=x.capacity_policy_revision
     WHERE c.id=1`, [contextId])).rows[0];
  return Math.max(1, Number(row?.slots) || 1);
}

export function createPersonalModuleExam(input: Omit<WorkerInput, 'intentId' | 'runtime' | 'signal'> & {
  mapEnabled?: boolean;
  /** The installation has no native model execution configured. Only then does an empty runtime mean tools only;
   * otherwise (every account disabled, for instance) it is an unavailable examiner and the exam counts as stopped. */
  toolsOnly?: boolean;
  /** Per-file routing by module; `false` sends every file to every module. */
  scope?: boolean;
  /** Batch limits; `false` disables batching. Defaults to the product limits. */
  batch?: ModuleExamBatch | false;
  pollBackoff?: boolean;
  capacityWaitDeadlineMs?: number;
  loadRuntime: () => Promise<ModuleExamRuntime>;
  allowedAccountIds?: readonly string[];
  waitForClaudeQuota?: boolean;
  clock?: ModuleExamClock;
  onQuotaWait?: (info: {purpose: 'examiner' | 'reviewer'; file: string; delayMs: number}) => void;
  /** economy.maxModelCalls, the dependency check before each batch and the progress callback (src/module-exam.ts). */
  maxModelCalls?: number;
  preflight?: () => Promise<void>;
  onProgress?: ModuleExamInput['onProgress'];
  /** The module's exam team (src/exam-team.ts). Absent keeps the fixed Claude examiner and the policy's evaluator slots. */
  team?: ResolvedExamTeam | null;
  /** Every team seat passed over so far, for the progress file. */
  onSeatSkip?: (seats: readonly string[]) => void;
  /** This module's journal at this commit (moduleJournalPath): judged files are kept and reused by the next run. */
  journalPath?: string;
  /** A journal entry refused (schema or write), for the progress file. */
  onJournalRefused?: (text: string) => void;
}): ModuleExamCallback {
  return async ({intentId, snapshot, module, findings, collector, signal}): Promise<ModuleExamResult> => {
    const clock = input.clock ?? defaultExamClock;
    const deadlineAt = clock.now() + (input.capacityWaitDeadlineMs ?? DEFAULT_EXAM_CAPACITY_WAIT_DEADLINE_MS);
    const map = await mapModuleSnapshot(snapshot, signal, {aggregateOmissions: module === 'arquitetura'});
    let runtime: ModuleExamRuntime;
    try { runtime = await input.loadRuntime(); }
    catch (error) {
      if (error instanceof Refusal && error.code === 'PROJECT_ACCOUNTS_UNAVAILABLE') throw error;
      return examineFunctionalModule({intentId, module, map, findings, signal, unavailable: 'MODULE_EXAM_RUNTIME_UNAVAILABLE'});
    }
    const allowedSet = input.allowedAccountIds ? new Set(input.allowedAccountIds) : undefined;
    const team = input.team ?? null;
    const seatSkips: string[] = team ? team.skipped.map(item => skippedSeatText(item)) : [];
    if (seatSkips.length) input.onSeatSkip?.([...seatSkips]);
    if (team) {
      // The examiner is the first seat of the team's chain that has a runtime (and that the project allows).
      const hasRuntime = (item: ResolvedExamSeat) => runtime.some(seat => seat.provider === item.provider && seat.accountIds.has(item.accountId));
      if (allowedSet && !team.examiner.some(item => allowedSet.has(item.accountId) && hasRuntime(item))) {
        throw new Refusal('PROJECT_ACCOUNTS_UNAVAILABLE', 409);
      }
      if (!team.examiner.some(hasRuntime)) {
        return examineFunctionalModule({intentId, module, map, findings, signal, unavailable: 'MODULE_EXAM_EXAMINER_UNAVAILABLE',
          ...(runtime.length === 0 && input.toolsOnly ? {toolsOnly: true} : {}), seatSkips: () => seatSkips});
      }
    } else if (allowedSet) {
      const claudeSeat = runtime.find(seat => seat.provider === 'claude');
      const allowedClaudeCount = claudeSeat ? [...claudeSeat.accountIds].filter(id => allowedSet.has(id)).length : 0;
      if (allowedClaudeCount === 0) throw new Refusal('PROJECT_ACCOUNTS_UNAVAILABLE', 409);
    }
    if (!team && !runtime.some(seat => seat.provider === 'claude')) {
      return examineFunctionalModule({intentId, module, map, findings, signal, unavailable: 'MODULE_EXAM_EXAMINER_UNAVAILABLE',
        ...(runtime.length === 0 && input.toolsOnly ? {toolsOnly: true} : {})});
    }
    const supportedSeats = new Map(runtime.map(seat => [seat.provider, seat.accountIds]));
    const allowedClaudeAccounts = allowedSet
      ? new Set([...(supportedSeats.get('claude') ?? [])].filter(id => allowedSet.has(id)))
      : supportedSeats.get('claude');
    const reservations = createModuleExamReservations({
      ...input,
      intentId,
      module,
      supportedSeats,
      team,
      onSeatSkip: text => { seatSkips.push(text); input.onSeatSkip?.([...seatSkips]); },
      ...(input.allowedAccountIds ? {allowedAccountIds: input.allowedAccountIds} : {}),
      capacityWait: {
        enabled: true,
        pollBackoff: input.pollBackoff !== false,
        deadlineAt,
        now: () => clock.now(),
        sleep: (ms, waitSignal) => clock.sleep(ms, waitSignal ?? signal),
        ...(signal ? {signal} : {}),
      },
    });
    // Team mode: every examiner seat is out and one comes back at its quota reset. The exam waits for it (at most 15 minutes
    // at a time, never past the deadline) and goes on with what it already judged, with or without --esperar-cota.
    const teamQuotaWait = team && reservations.examinerQuotaBack
      ? async ({purpose, file, signal: waitSignal}: Parameters<NonNullable<ModuleExamInput['waitForClaudeQuota']>>[0]) => {
          const back = purpose === 'examiner' ? reservations.examinerQuotaBack!() : null;
          if (back === null || back > deadlineAt) return false;
          const pause = Math.min(Math.max(back - clock.now(), 1000), CLAUDE_QUOTA_RETRY_INTERVAL_MS);
          input.onQuotaWait?.({purpose, file, delayMs: pause});
          await clock.sleep(pause, waitSignal ?? signal);
          if ((waitSignal ?? signal)?.aborted) throw new Refusal('EXAM_INTERRUPTED');
          return true;
        }
      : undefined;
    const claudeQuotaWait = input.waitForClaudeQuota
      ? async ({purpose, provider, accountId, file, signal: waitSignal}: Parameters<NonNullable<ModuleExamInput['waitForClaudeQuota']>>[0]) => {
          const activeSignal = waitSignal ?? signal;
          if (activeSignal?.aborted) throw new Refusal('EXAM_INTERRUPTED');
          // With a team the wait is only for the account the failure named, never a guessed provider or account.
          if (team && (provider !== 'claude' || !accountId)) return false;
          const effectiveProvider = provider !== 'unknown' ? provider : (reservations.lastAttemptProvider() ?? 'unknown');
          if (effectiveProvider !== 'claude') return false;
          const claudeAccounts = allowedClaudeAccounts;
          if (!claudeAccounts?.size) return false;
          let targetAccountId = accountId;
          if (!targetAccountId) {
            const plan = await loadSpecialistExamPlan(
              input.ledger.pool,
              input.authority.contextId,
              input.allowedAccountIds ? [...claudeAccounts] : undefined,
            );
            targetAccountId = plan.primaryClaudeAccountId;
          }
          if (!targetAccountId || !claudeAccounts.has(targetAccountId)) return false;
          const teamSeat = team && purpose === 'examiner'
            ? team.examiner.find(item => item.provider === 'claude' && item.accountId === targetAccountId) : undefined;
          const targetModel = purpose === 'examiner'
            ? teamSeat?.model ?? moduleExaminerRequirement(module).model
            : 'claude-opus-5-5';
          input.onQuotaWait?.({purpose, file, delayMs: CLAUDE_QUOTA_RETRY_INTERVAL_MS});
          try {
            await clock.sleep(CLAUDE_QUOTA_RETRY_INTERVAL_MS, activeSignal);
          } catch (error) {
            if (activeSignal?.aborted) throw new Refusal('EXAM_INTERRUPTED');
            throw error;
          }
          if (activeSignal?.aborted) throw new Refusal('EXAM_INTERRUPTED');
          await refreshClaudeExamQuotaForRetry(input.ledger, input.principal, targetAccountId, targetModel);
          if (activeSignal?.aborted) throw new Refusal('EXAM_INTERRUPTED');
          return true;
        }
      : undefined;
    const waitForClaudeQuota = claudeQuotaWait && teamQuotaWait
      ? async (context: Parameters<NonNullable<ModuleExamInput['waitForClaudeQuota']>>[0]) =>
        await claudeQuotaWait(context) || await teamQuotaWait(context)
      : claudeQuotaWait ?? teamQuotaWait;
    const journal = input.journalPath && input.commit ? await loadModuleJournal(input.journalPath, module, input.commit) : null;
    const seatOf = (seat: ModuleExamSeat) => ({provider: seat.provider, model: seat.model, accountId: seat.accountId, profileId: seat.profileId, grantId: seat.grantId});
    const journalAdapter: ModuleExamInput['journal'] = journal ? {
      lookup(file, sha256, promptDigest) {
        const entry = moduleJournaledJudgment(journal, file, sha256, promptDigest, [module]);
        return entry ? {response: entry.response, seat: seatOf(entry.seat), sessionId: entry.sessionId} : undefined;
      },
      async record(entry) {
        let refused: string | undefined;
        await appendModuleJournal(journal, {kind: 'exame-modulo', schemaVersion: 1, commit: journal.commit, module, file: entry.file,
          sha256: entry.sha256, promptDigest: entry.promptDigest, complete: entry.complete, checklist: [module], response: entry.response as Record<string, unknown>,
          seat: seatOf(entry.seat), sessionId: entry.sessionId}, text => { refused = text; input.onJournalRefused?.(text); });
        return refused;
      },
    } : undefined;
    try {
      return await examineFunctionalModule({intentId, module, map, findings, commit: input.commit, signal, mapEnabled: input.mapEnabled,
        ...(journalAdapter ? {journal: journalAdapter} : {}),
        ...(input.batch === false ? {} : {batch: input.batch ?? DEFAULT_MODULE_EXAM_BATCH}),
        ...(input.scope === false ? {scope: false} : {}),
        // One worker per module with a team (the owner's rule); its explicit concurrency is the only override.
        concurrency: team ? team.concurrency : await moduleExamSlots(input.ledger, input.authority.contextId),
        ...(team ? {sameProviderConfirmer: true, seatSkips: () => seatSkips} : {}),
        ...(reservations.examinerFallback ? {examinerFallback: reservations.examinerFallback} : {}),
        ...(reservations.resetExaminerSkips ? {resetExaminerSkips: reservations.resetExaminerSkips} : {}),
        ...(reservations.examinerQuotaBack ? {examinerQuotaBack: reservations.examinerQuotaBack} : {}),
        now: () => clock.now(), seatResetAt: accountId => examAccountResetAt(input.ledger, accountId),
        ...(input.maxModelCalls !== undefined ? {maxModelCalls: input.maxModelCalls} : {}),
        ...(input.preflight ? {preflight: input.preflight} : {}),
        ...(input.onProgress ? {onProgress: input.onProgress} : {}),
        ...(collector ? {collectorReview: {collector, intentId, snapshot}} : {}),
        worker: createModuleExamNativeWorker({...input, intentId, runtime, signal}),
        reserve: reservations.reserve,
        release: reservations.release,
        ...(waitForClaudeQuota ? {waitForClaudeQuota} : {}),
        attestSessions: ({examiner, reviewer, file, line, finding}) => attestDistinctExamSessions(input.ledger.pool, {
          contextId: input.authority.contextId, examiner, examinerIntentId: intentId, reviewer, reviewerIntentId: intentId,
          examinerSubject: examSubjectDigest({purpose: 'examiner', module, intentId, commit: input.commit, file}),
          reviewerSubject: examSubjectDigest({purpose: 'reviewer', module, intentId, commit: input.commit, file, line, finding}),
        }),
      });
    } finally {
      await clearExamContextCapacityWaits(input.ledger.pool, input.authority.contextId, intentId, input.authority.epoch);
    }
  };
}
