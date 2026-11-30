import {z} from 'zod';
import {Refusal, type Authority} from './contracts.ts';
import type {Capacity, ReservedSeatGrant} from './capacity.ts';
import {AccountRef, accountCapAllows, GEMINI_MODEL, resolveAccountAlias, type AccountSettings} from './account-roles.ts';
import {loadSpecialistExamPlan, reserveWithCapacityQueue, type ExamCapacityWaitOptions} from './exam-provider.ts';
import type {Ledger, VerificationModule} from './ledger.ts';

/**
 * Who examines and who confirms each verification module (installation.json `examTeam`).
 * `seguranca` is module 1 (personal:verify), the eight functional modules keep their names and `design` is module 10.
 * Without `examTeam`, the built-in team below applies only when `accountRoles` maps @claude, @codex and @reserva;
 * otherwise every module keeps the fixed Claude examiners of src/exam-provider.ts.
 */
export const EXAM_TEAM_MODULES = ['seguranca', 'qa', 'arquitetura', 'dependencias', 'banco', 'prontidao', 'desempenho',
  'documentacao', 'conformidade', 'design'] as const;
export type ExamTeamModule = typeof EXAM_TEAM_MODULES[number];

const SeatProvider = z.enum(['claude', 'codex', 'gemini']);
export const ExamTeamSeat = z.object({
  provider: SeatProvider, model: z.string().min(1).max(100), effort: z.enum(['low', 'medium', 'high']), account: AccountRef,
}).strict();
export type ExamTeamSeat = z.infer<typeof ExamTeamSeat>;
const Chain = z.array(ExamTeamSeat).max(4);
export const ExamTeamEntry = z.object({
  examiner: ExamTeamSeat, reserves: Chain.default([]),
  /** Second opinion (design: the visual reviewer). */
  confirmer: ExamTeamSeat.optional(), confirmerReserves: Chain.default([]),
  /** Examiner and confirmation calls of this module at once. Absent is one (one worker per module). */
  concurrency: z.number().int().min(1).max(4).optional(),
}).strict();
export type ExamTeamEntry = z.infer<typeof ExamTeamEntry>;

const family = (seat: ExamTeamSeat) => seat.provider;

/** installation.json `examTeam`, one optional entry per module. */
export const ExamTeam = z.object(Object.fromEntries(EXAM_TEAM_MODULES.map(name => [name, ExamTeamEntry.optional()])) as
  Record<ExamTeamModule, z.ZodOptional<typeof ExamTeamEntry>>).strict().superRefine((team, ctx) => {
  for (const name of EXAM_TEAM_MODULES) {
    const entry = team[name];
    if (!entry) continue;
    const examiners = [entry.examiner, ...entry.reserves];
    const confirmers = [...(entry.confirmer ? [entry.confirmer] : []), ...entry.confirmerReserves];
    // Module 1 examiner reads the artifact with read-only tools: only the isolated Claude exam does that, with Sonnet 5.5
    // (medium or above on the ajust account, @claude; low is refused by EXAM_TEAM_EFFORT_TOO_LOW below).
    if (name === 'seguranca' && examiners.some(seat => seat.provider === 'codex')) {
      ctx.addIssue({code: 'custom', path: [name, 'examiner'], message: 'EXAM_TEAM_PROVIDER_UNSUPPORTED'});
    } else if (name === 'seguranca' && examiners.some(seat => seat.provider === 'claude'
      && seat.model !== 'claude-sonnet-5-5')) {
      ctx.addIssue({code: 'custom', path: [name, 'examiner'], message: 'EXAM_TEAM_SECURITY_EXAMINER_UNSUPPORTED'});
    }
    // Security, database and compliance never run below medium, examiner or confirmer.
    if ((name === 'seguranca' || name === 'banco' || name === 'conformidade') && [...examiners, ...confirmers].some(seat => seat.effort === 'low')) {
      ctx.addIssue({code: 'custom', path: [name], message: 'EXAM_TEAM_EFFORT_TOO_LOW'});
    }
    // Design creates, critiques and reviews with Claude Opus only (src/design-model-reservation.ts).
    if (name === 'design' && [...examiners, ...(entry.confirmer ? [entry.confirmer] : []), ...entry.confirmerReserves]
      .some(seat => seat.provider !== 'gemini' && (seat.provider !== 'claude' || seat.model !== 'claude-opus-5-5' || seat.effort === 'low'))) {
      ctx.addIssue({code: 'custom', path: [name], message: 'EXAM_TEAM_DESIGN_MODEL_UNSUPPORTED'});
    }
    if (name === 'design' && entry.concurrency !== undefined) {
      ctx.addIssue({code: 'custom', path: [name, 'concurrency'], message: 'EXAM_TEAM_DESIGN_CONCURRENCY_UNSUPPORTED'});
    }
    // The second opinion comes from another account and another model family. Without `confirmer`, the first reserve is the
    // primary one. A later reserve may share the examiner's account: at runtime it waits until no other account's seat could be
    // reserved, then confirms in a fresh session on another profile than the examiner's.
    const primary = confirmers[0];
    if (name !== 'design' && primary
      && (primary.account === entry.examiner.account || family(primary) === family(entry.examiner))) {
      ctx.addIssue({code: 'custom', path: [name, 'confirmer'], message: 'EXAM_TEAM_CONFIRMER_NOT_DISTINCT'});
    }
    // A confirmer reserve that is the examiner itself (same account and model) is never a second opinion.
    if (name !== 'design' && entry.confirmerReserves.some(seat => seat.account === entry.examiner.account && seat.model === entry.examiner.model)) {
      ctx.addIssue({code: 'custom', path: [name, 'confirmerReserves'], message: 'EXAM_TEAM_CONFIRMER_NOT_DISTINCT'});
    }
  }
});
export type ExamTeam = z.infer<typeof ExamTeam>;
export type ExamTeamSettings = AccountSettings;

const seat = (provider: ExamTeamSeat['provider'], model: string, effort: ExamTeamSeat['effort'], account: string): ExamTeamSeat =>
  ({provider, model, effort, account});
const gemini = seat('gemini', GEMINI_MODEL, 'high', '@gemini');
const sonnetReserva = seat('claude', 'claude-sonnet-5-5', 'medium', '@reserva');
const opusReserva = seat('claude', 'claude-opus-5-5', 'medium', '@reserva');
const sol = seat('codex', 'gpt-6.2-sol', 'medium', '@codex');
const claudeEntry = (effort: ExamTeamSeat['effort']): ExamTeamEntry => ({
  examiner: seat('claude', 'claude-sonnet-5-5', effort, '@claude'), reserves: [gemini, sonnetReserva],
  confirmer: sol, confirmerReserves: [gemini, opusReserva],
});
const codexEntry = (): ExamTeamEntry => ({
  examiner: sol, reserves: [gemini, sonnetReserva],
  confirmer: seat('claude', 'claude-sonnet-5-5', 'medium', '@claude'), confirmerReserves: [gemini, opusReserva],
});

/** The owner's team: ajust (@claude) and Codex share the work, Gemini comes next and the Max (@reserva) is the last reserve.
 * Design is examined and created on the Max by the owner's choice. */
export const BUILT_IN_EXAM_TEAM: ExamTeam = ExamTeam.parse({
  seguranca: claudeEntry('medium'),
  banco: claudeEntry('medium'),
  conformidade: claudeEntry('medium'),
  qa: codexEntry(), arquitetura: codexEntry(), dependencias: codexEntry(), prontidao: codexEntry(),
  desempenho: codexEntry(), documentacao: codexEntry(),
  design: {examiner: opusReserva, reserves: [], confirmer: opusReserva, confirmerReserves: []},
});

/** The built-in team needs these three roles mapped. */
export function builtInExamTeamActive(settings: ExamTeamSettings | undefined): boolean {
  const roles = settings?.accountRoles;
  return Boolean(roles?.claude && roles.codex && roles.reserva);
}

/** The entry that governs `module`: the explicit one, else the built-in one when its roles are mapped, else none (today's behaviour). */
export function examTeamEntry(module: ExamTeamModule, settings: ExamTeamSettings | undefined): ExamTeamEntry | null {
  const explicit = settings?.examTeam?.[module];
  if (explicit) return explicit;
  return builtInExamTeamActive(settings) ? BUILT_IN_EXAM_TEAM[module]! : null;
}

export function examTeamModule(module: VerificationModule | 'verify' | 'design'): ExamTeamModule {
  return module === 'verify' ? 'seguranca' : module;
}

/** Calls in flight for a module: the entry's explicit concurrency, else one. */
export function examTeamConcurrency(entry: ExamTeamEntry | null): number {
  return entry?.concurrency ?? 1;
}

export type ExamTeamAccount = {id: string; label: string; provider: string; enabled: boolean};
export type ResolvedExamSeat = {provider: 'claude' | 'codex'; model: string; effort: ExamTeamSeat['effort']; accountId: string;
  label: string; ref: string};
export type SkippedExamSeat = {provider: string; model: string; account: string; reason: string};
export type ResolvedExamTeam = {module: ExamTeamModule; examiner: ResolvedExamSeat[]; confirmer: ResolvedExamSeat[];
  skipped: SkippedExamSeat[]; concurrency: number};

/** Resolves one chain to accounts. A Gemini seat is always skipped (EXAM_TEAM_GEMINI_UNSUPPORTED): agy has no tool-less mode,
 * defaults to auto-approval in headless runs and must write its state and refresh its token in HOME, so it cannot run with the
 * read-only, never-copied login the module exams require (docs/MODULOS-DE-VERIFICACAO.md). An unmapped role, a missing, disabled or
 * ambiguous account, an account of another provider and a seat above the account cap are skipped with their reason. */
export function resolveExamChain(chain: readonly ExamTeamSeat[], settings: ExamTeamSettings | undefined,
  accounts: readonly ExamTeamAccount[]): {seats: ResolvedExamSeat[]; skipped: SkippedExamSeat[]} {
  const seats: ResolvedExamSeat[] = [], skipped: SkippedExamSeat[] = [];
  for (const entry of chain) {
    const skip = (reason: string) => skipped.push({provider: entry.provider, model: entry.model, account: entry.account, reason});
    if (entry.provider === 'gemini') { skip('EXAM_TEAM_GEMINI_UNSUPPORTED'); continue; }
    const name = resolveAccountAlias(entry.account, settings);
    if (name === null) { skip('EXAM_TEAM_ACCOUNT_ROLE_UNMAPPED'); continue; }
    const byId = accounts.filter(row => row.id === name);
    const hits = byId.length ? byId : accounts.filter(row => row.label === name && row.enabled);
    if (hits.length !== 1) { skip(hits.length ? 'EXAM_TEAM_ACCOUNT_AMBIGUOUS' : 'EXAM_TEAM_ACCOUNT_UNAVAILABLE'); continue; }
    const row = hits[0]!;
    if (!row.enabled) { skip('EXAM_TEAM_ACCOUNT_UNAVAILABLE'); continue; }
    if (row.provider !== entry.provider) { skip('EXAM_TEAM_ACCOUNT_PROVIDER_MISMATCH'); continue; }
    if (!accountCapAllows(settings, {id: row.id, label: row.label}, entry.model, entry.effort)) { skip('EXAM_TEAM_ACCOUNT_CAP_EXCEEDED'); continue; }
    if (seats.some(found => found.accountId === row.id && found.model === entry.model && found.effort === entry.effort)) continue;
    seats.push({provider: entry.provider, model: entry.model, effort: entry.effort, accountId: row.id, label: row.label, ref: entry.account});
  }
  return {seats, skipped};
}

export function resolveExamTeam(module: ExamTeamModule, settings: ExamTeamSettings | undefined,
  accounts: readonly ExamTeamAccount[]): ResolvedExamTeam | null {
  const entry = examTeamEntry(module, settings);
  if (!entry) return null;
  const examiner = resolveExamChain([entry.examiner, ...entry.reserves], settings, accounts);
  const confirmer = resolveExamChain([...(entry.confirmer ? [entry.confirmer] : []), ...entry.confirmerReserves], settings, accounts);
  if (module === 'seguranca') {
    // A label or id naming the ajust account (@claude) must not bypass the rule: module 1 examines there with Sonnet 5.5 only,
    // at medium or above.
    const ajustName = resolveAccountAlias('@claude', settings);
    const ajust = ajustName === null ? undefined : accounts.find(row => row.id === ajustName) ?? accounts.find(row => row.label === ajustName && row.enabled);
    if (ajust && examiner.seats.some(item => item.accountId === ajust.id && (item.model !== 'claude-sonnet-5-5' || item.effort === 'low'))) {
      throw new Refusal('EXAM_TEAM_SECURITY_EXAMINER_UNSUPPORTED', 409);
    }
  }
  if (module !== 'design') {
    // The aliases may name the same account: the comparison is on the resolved accounts. The primary confirmer on the
    // primary examiner's account, or a confirmer reserve that is the examiner itself, refuses the team.
    const [primaryExaminer] = resolveExamChain([entry.examiner], settings, accounts).seats;
    const primaryConfirmerEntry = entry.confirmer ?? entry.confirmerReserves[0];
    const [primaryConfirmer] = primaryConfirmerEntry ? resolveExamChain([primaryConfirmerEntry], settings, accounts).seats : [];
    if (primaryExaminer && primaryConfirmer && primaryExaminer.accountId === primaryConfirmer.accountId) {
      throw new Refusal('EXAM_TEAM_CONFIRMER_NOT_DISTINCT', 409);
    }
    if (primaryExaminer && confirmer.seats.some(item => item.accountId === primaryExaminer.accountId && item.model === primaryExaminer.model)) {
      throw new Refusal('EXAM_TEAM_CONFIRMER_NOT_DISTINCT', 409);
    }
  }
  return {module, examiner: examiner.seats, confirmer: confirmer.seats, skipped: [...examiner.skipped, ...confirmer.skipped],
    concurrency: examTeamConcurrency(entry)};
}

type Queryable = {query: (text: string, values?: unknown[]) => Promise<{rows: unknown[]}>};

/** The owner's accounts, for resolveExamTeam. */
export async function loadExamTeamAccounts(db: Queryable, owner: string): Promise<ExamTeamAccount[]> {
  const rows = (await db.query('SELECT id::text AS id, label, provider, enabled FROM ac_accounts WHERE owner_id=$1 ORDER BY id', [owner])).rows as
    {id: string; label: string; provider: string; enabled: boolean}[];
  return rows.map(row => ({id: row.id, label: row.label, provider: row.provider, enabled: row.enabled === true}));
}

export async function loadExamTeam(db: Queryable, owner: string, module: ExamTeamModule,
  settings: ExamTeamSettings | undefined): Promise<ResolvedExamTeam | null> {
  if (!examTeamEntry(module, settings)) return null;
  return resolveExamTeam(module, settings, await loadExamTeamAccounts(db, owner));
}

/** Every resolved seat of every module, for preparing the specialist profiles. */
export function examTeamSeats(settings: ExamTeamSettings | undefined, accounts: readonly ExamTeamAccount[]): ResolvedExamSeat[] {
  const out: ResolvedExamSeat[] = [];
  for (const module of EXAM_TEAM_MODULES) {
    let team: ResolvedExamTeam | null;
    try { team = resolveExamTeam(module, settings, accounts); }
    catch (error) {
      // A module whose team refuses gets no profiles; its exam refuses with the same code when it runs.
      if (error instanceof Refusal && (error.code === 'EXAM_TEAM_CONFIRMER_NOT_DISTINCT' || error.code === 'EXAM_TEAM_SECURITY_EXAMINER_UNSUPPORTED')) continue;
      throw error;
    }
    for (const item of [...(team?.examiner ?? []), ...(team?.confirmer ?? [])]) {
      if (!out.some(seen => seen.accountId === item.accountId && seen.model === item.model && seen.effort === item.effort)) out.push(item);
    }
  }
  return out;
}

export const examSeatKey = (item: {accountId: string; model: string}) => item.accountId + '\0' + item.model;

/** Codes after which a seat is taken out of this exam and the next reserve takes over: the account is out of quota,
 * its login is stale or refused, or its call ran out of time and exited. A busy seat is not one of them: it waits. */
export const EXAM_SEAT_WIDE_FAILURES: ReadonlySet<string> = new Set(['PROVIDER_USAGE_LIMIT', 'EXAM_LOGIN_STALE', 'PROVIDER_AUTH_FAILED', 'MODULE_EXAM_TIMEOUT']);

/** A seat taken out by PROVIDER_USAGE_LIMIT with no known reset, or by MODULE_EXAM_TIMEOUT, is tried again after this
 * (the owner's 15-minute rule). */
export const EXAM_SEAT_LIMIT_RETRY_MS = 15 * 60 * 1000;

/**
 * Seats this exam took out. A quota limit is timed: the seat comes back at the known reset, or 15 minutes later without one,
 * and the next call tries it first again (the chain order). A call that ran out of time comes back 15 minutes later too.
 * A stale or refused login stays out until the end of the exam.
 */
export function examSeatSkips(now: () => number = Date.now) {
  const until = new Map<string, number>();
  return {
    /** Takes the seat out and returns when it comes back (Infinity: until the end of the exam). */
    take(key: string, code: string, resetAt?: number | null): number {
      const at = now();
      const back = code === 'MODULE_EXAM_TIMEOUT' ? at + EXAM_SEAT_LIMIT_RETRY_MS : code !== 'PROVIDER_USAGE_LIMIT' ? Infinity
        : resetAt !== null && resetAt !== undefined && resetAt > at ? resetAt : at + EXAM_SEAT_LIMIT_RETRY_MS;
      until.set(key, Math.max(until.get(key) ?? 0, back));
      return back;
    },
    has: (key: string) => (until.get(key) ?? 0) > now(),
    /** When the seat comes back: 0 when it is not out, Infinity when it is out until the end of the exam. */
    back: (key: string) => { const at = until.get(key) ?? 0; return at > now() ? at : 0; },
    /** After a quota wait the timed seats come back; a stale or refused login stays out. */
    clearLimits() { for (const [key, back] of until) if (back !== Infinity) until.delete(key); },
  };
}

/** The account's recorded quota reset (`exhausted_until`, from the provider's resetsAt/usageWindows), or null. */
export async function examAccountResetAt(ledger: Pick<Ledger, 'pool'>, accountId: string): Promise<number | null> {
  const row = (await ledger.pool.query<{until: Date | string | null}>('SELECT exhausted_until AS until FROM ac_accounts WHERE id=$1', [accountId])).rows[0];
  const at = row?.until ? new Date(row.until).getTime() : NaN;
  return Number.isFinite(at) ? at : null;
}

/** The note part that says when a seat taken out comes back. */
export function examSeatBackText(back: number): string {
  return back === Infinity ? 'fora até o fim do exame' : `volta a ser tentada às ${new Date(back).toISOString().slice(0, 16)}Z`;
}

export function skippedSeatText(item: SkippedExamSeat): string {
  return `${item.provider} ${item.model} em ${item.account}: ${item.reason}`;
}

/**
 * Reserves the first seat of `chain` that the runtime supports and Capacity can fund, in order. A seat is passed over when its
 * provider or account has no runtime, the project does not allow its account, `skip` names it, `avoidAccountIds` names its
 * account, its specialist profile is not in the policy, or Capacity has no eligible capacity on it (account-wide exhaustion).
 * With `sameAccountLastResort`, the seats passed over for `avoidAccountIds` are tried after the whole chain. A busy seat waits in the capacity queue as every exam reservation does. `onSkip` hears every seat passed over.
 */
export async function reserveExamTeamSeat(input: {
  capacity: Capacity; ledger: Ledger; principal: string; authority: Authority; intentId: string;
  chain: readonly ResolvedExamSeat[];
  supported: (provider: string, accountId: string) => boolean;
  allowedAccountIds?: readonly string[];
  /** Seats this exam took out (stale login, refused login, exhausted quota). */
  skip?: (item: ResolvedExamSeat) => boolean;
  avoidAccountIds?: readonly string[];
  avoidProfileIds?: readonly string[];
  /** Confirmation only: when no seat of another account was reserved, the seats passed over for `avoidAccountIds` are tried
   * last, in chain order, under every other rule (`avoidProfileIds` included). */
  sameAccountLastResort?: boolean;
  capacityWait?: ExamCapacityWaitOptions;
  lane?: string;
  unavailableCode: string;
  releaseGrant: (grantId: string) => Promise<void>;
  onSkip?: (item: ResolvedExamSeat, reason: string) => void;
}): Promise<{provider: string; model: string; accountId: string; profileId: string; grantId: string; effort: string}> {
  const plan = await loadSpecialistExamPlan(input.ledger.pool, input.authority.contextId);
  let skippedByExam = false;
  type Reserved = {provider: string; model: string; accountId: string; profileId: string; grantId: string; effort: string};
  const sameAccount: ResolvedExamSeat[] = [];
  const attempt = async (item: ResolvedExamSeat, lastResort: boolean): Promise<Reserved | null> => {
    const pass = (reason: string) => { input.onSkip?.(item, reason); };
    if (input.skip?.(item)) { skippedByExam = true; pass('EXAM_TEAM_SEAT_SKIPPED'); return null; }
    if (!lastResort && input.avoidAccountIds?.includes(item.accountId)) { sameAccount.push(item); pass('EXAM_TEAM_SAME_ACCOUNT'); return null; }
    if (input.allowedAccountIds && !input.allowedAccountIds.includes(item.accountId)) { pass('PROJECT_ACCOUNTS_UNAVAILABLE'); return null; }
    if (!input.supported(item.provider, item.accountId)) { pass('EXAM_TEAM_RUNTIME_UNAVAILABLE'); return null; }
    const profile = plan.profiles.find(row => row.provider === item.provider && row.accountId === item.accountId
      && row.model === item.model && row.effort === item.effort && !input.avoidProfileIds?.includes(row.id));
    if (!profile) { pass('EXAM_TEAM_PROFILE_MISSING'); return null; }
    let reserved: ReservedSeatGrant;
    try {
      reserved = await reserveWithCapacityQueue({
        capacity: input.capacity, ledger: input.ledger, principal: input.principal, authority: input.authority,
        ...(input.capacityWait ? {capacityWait: input.capacityWait} : {}),
        ...(input.lane ? {lane: input.lane} : {}),
        request: {intentId: input.intentId, contextId: input.authority.contextId, role: 'specialist', provider: item.provider,
          allowedAccounts: [item.accountId], requiredProfileId: profile.id},
      });
    } catch (error) {
      // No eligible profile on the account, or Capacity surfacing its exhausted quota: the account is out, the next seat goes.
      if (error instanceof Refusal && ['NO_ELIGIBLE_CAPACITY', 'ROLE_NOT_CONFIGURED', 'PROVIDER_USAGE_LIMIT'].includes(error.code)) {
        pass(error.code);
        return null;
      }
      throw error;
    }
    if (reserved.provider !== item.provider || reserved.model !== item.model || reserved.grant.account_id !== item.accountId
      || reserved.grant.profile_id !== profile.id) {
      await input.releaseGrant(reserved.grant.id);
      pass('EXAM_TEAM_SEAT_MISMATCH');
      return null;
    }
    return {provider: item.provider, model: item.model, accountId: item.accountId, profileId: profile.id,
      grantId: reserved.grant.id, effort: item.effort};
  };
  for (const item of input.chain) {
    const seat = await attempt(item, false);
    if (seat) return seat;
  }
  // No other account could confirm: the examiner's account confirms in a fresh session, never on the examiner's profile.
  if (input.sameAccountLastResort) {
    for (const item of sameAccount) {
      const seat = await attempt(item, true);
      if (seat) return seat;
    }
  }
  throw new Refusal(skippedByExam ? 'EXAM_TEAM_SEATS_SKIPPED' : input.unavailableCode, 409);
}
