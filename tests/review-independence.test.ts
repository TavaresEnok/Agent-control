import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {assertFreshReviewLaunch} from '../src/native-execution-shared.ts';
import {nativeReviewRequest} from '../src/native-verification.ts';
import {assertFreshCliSession, simpleCliArgs, simpleCliEnv} from '../src/simple-execution-worker.ts';
import {ClaudeExecutionAdapter} from '../src/claude-execution-adapter.ts';
import {assertEvaluatorReadRules, evaluatorReadRules} from '../src/claude-hardening.ts';
import {personalFailureText} from '../src/personal-conversation.ts';
import type {AgentRunSpec} from '../upstream/cezar/packages/cezar/dist/core/agent-runner.js';
import {changedFilesSummary, reviewDiffDocument} from '../src/review-diff.ts';
import {classifyReviewRisk, HIGH_RISK_SOURCE_PREFIXES} from '../src/review-risk.ts';

const fresh = () => {
  const writer = {jobId: randomUUID(), grantId: randomUUID(), sessionIds: [randomUUID()]};
  const artifact = {id: randomUUID(), policy_revision: 1, commit_id: 'a'.repeat(40), tree_id: 'b'.repeat(40), base_id: 'c'.repeat(40),
    implementation_grant_id: writer.grantId, implementation_session_id: writer.sessionIds[0]} as any;
  const request = nativeReviewRequest({id: randomUUID(), session_id: randomUUID()}, randomUUID(), randomUUID(), artifact, 'review', 'faça X', undefined, true);
  return {writer, request};
};

test('the reviewer launch input carries none of the programmer session, conversation, grant or job identifiers', () => {
  const {writer, request} = fresh();
  const launched = JSON.stringify(request);
  for (const id of [writer.jobId, writer.grantId, ...writer.sessionIds]) assert.ok(!launched.includes(id));
  assert.deepEqual(request.writePaths, []);
  assertFreshReviewLaunch(request, writer);
  // Same provider and same account are fine: only a reused session is refused.
  assertFreshReviewLaunch({...request, role: 'judge'}, writer);
});

test('a reviewer request that reuses the programmer session, grant or job, or quotes them, is refused before launch', () => {
  const {writer, request} = fresh();
  const refused = {code: 'REVIEW_SESSION_NOT_FRESH'};
  assert.throws(() => assertFreshReviewLaunch({...request, sessionId: writer.sessionIds[0]!}, writer), refused);
  assert.throws(() => assertFreshReviewLaunch({...request, grantId: writer.grantId}, writer), refused);
  assert.throws(() => assertFreshReviewLaunch({...request, jobId: writer.jobId}, writer), refused);
  assert.throws(() => assertFreshReviewLaunch({...request, task: request.task + ' resume ' + writer.sessionIds[0]!.toUpperCase()}, writer), refused);
  // Fails closed when the writer session or grant is unknown.
  assert.throws(() => assertFreshReviewLaunch(request, {...writer, sessionIds: [null]}), refused);
  assert.throws(() => assertFreshReviewLaunch(request, {...writer, grantId: null}), refused);
});

test('every reviewer CLI run is a new unsaved conversation, never a resumed one', () => {
  const {request} = fresh();
  const job = (provider: 'claude' | 'codex' | 'grok') => ({input: request, repo: '/r', dataDirectory: '/d', home: '/h', provider, model: 'm', effort: 'high'});
  const claude = simpleCliArgs(job('claude'), '/w', 'task');
  assert.ok(claude.includes('--no-session-persistence'));
  const codex = simpleCliArgs(job('codex'), '/w', 'task');
  assert.deepEqual(codex.slice(0, 2), ['exec', '--ephemeral']);
  for (const args of [claude, codex, simpleCliArgs(job('grok'), '/w', 'task')])
    for (const flag of ['--resume', '--continue', '--session-id', 'resume']) assert.ok(!args.includes(flag));
  const refused = {code: 'REVIEW_SESSION_NOT_FRESH'};
  assert.throws(() => assertFreshCliSession('claude', [...claude, '--resume', 'x']), refused);
  assert.throws(() => assertFreshCliSession('claude', [...claude, '-c']), refused);
  assert.throws(() => assertFreshCliSession('claude', claude.filter(arg => arg !== '--no-session-persistence')), refused);
  assert.throws(() => assertFreshCliSession('codex', ['exec', 'resume', '--last']), refused);
  assert.throws(() => assertFreshCliSession('codex', codex.filter(arg => arg !== '--ephemeral')), refused);
  // The task text of a grok run is its last argument and is never read as a flag.
  assertFreshCliSession('grok', ['--model', 'm', '-p', '--resume']);
});

test('the native adapters start a new session and the launch gates call the fresh-session check', async () => {
  for (const file of ['claude-execution-adapter.ts', 'codex-execution-adapter.ts'])
    assert.match(await readFile(new URL('../src/' + file, import.meta.url), 'utf8'), /const spec:AgentRunSpec=\{sessionId:input\.sessionId,resume:false,/);
  assert.match(await readFile(new URL('../src/native-execution-core.ts', import.meta.url), 'utf8'), /assertFreshReviewLaunch\(input,\{jobId:artifact\.writer_job,grantId:artifact\.implementation_grant_id,sessionIds:\[artifact\.implementation_session_id,artifact\.writer_session\]\}\);/);
  assert.match(await readFile(new URL('../src/native-verification.ts', import.meta.url), 'utf8'), /assertFreshReviewLaunch\(request,[^\n]*\);\n  let status=await supervisor\.start\(principal,authority,request\);/);
});

test('every Claude role runs with auto-memory off, so no note of the programmer reaches a reviewer of the same account', async () => {
  const specs: AgentRunSpec[] = [];
  const runner = {backend: 'claude', run: async () => { throw Error('UNUSED'); }, interrupt: async () => {}, startSession(spec: AgentRunSpec, onEvent?: (event: any) => void) {
    specs.push(spec);
    const result = Promise.resolve().then(() => { onEvent?.({type: 'turn-end'}); return {text: '{"ok":true}', tokensUsed: 1, toolCalls: []}; });
    return {result, open: false, sendMessage: () => false, end: () => {}, interrupt: () => {}, hardStop: () => {}};
  }} as any;
  const base = {sessionId: randomUUID(), model: 'fixture-model', effort: 'medium' as const, task: 'synthetic', timeoutMs: 1000,
    environment: {id: 'job_tools', url: 'ws://127.0.0.1:8765', authBearerToken: 'a'.repeat(48), cwd: '/work' as const}};
  const adapter = new ClaudeExecutionAdapter(runner);
  await adapter.run({...base, role: 'programmer', writePaths: ['src/a.ts']}, async () => {});
  for (const role of ['reviewer', 'judge', 'qa', 'specialist'] as const)
    await adapter.run({...base, role, writePaths: [], artifactCommit: 'a'.repeat(40), outputSchema: {type: 'object'}}, async () => {});
  assert.equal(specs.length, 5);
  for (const spec of specs) { assert.equal(spec.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1'); assert.equal(spec.resume, false); }
  assert.equal(simpleCliEnv('/h', '/t').CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
  assert.match(await readFile(new URL('../src/claude-planning-adapter.ts', import.meta.url), 'utf8'), /const spec:AgentRunSpec=\{sessionId:input\.sessionId,env:\{\.\.\.CLAUDE_NO_AUTO_MEMORY_ENV\},/);
});

test('a native evaluator may read only below its working directory, never the account home with the transcripts', async () => {
  assert.deepEqual(evaluatorReadRules('/work'), ['Read(//work/**)']);
  const refused = /EVALUATOR_TOOLS_NOT_SCOPED/;
  for (const rules of [['Read'], ['Read', 'Grep', 'Glob'], ['Read(//account/**)'], ['Read(//**)'], ['Read(//work/**)', 'Grep'], []])
    assert.throws(() => assertEvaluatorReadRules(rules, '/work'), refused);
  for (const cwd of ['/', '/work/../account', 'work', '/work/./x'])
    assert.throws(() => evaluatorReadRules(cwd), refused);
  const source = await readFile(new URL('../src/claude-execution-adapter.ts', import.meta.url), 'utf8');
  assert.match(source, /\{allowedTools:evaluatorReadRules\('\/work'\)\}/);
  assert.doesNotMatch(source, /allowedTools:\['Read'/);
});

test('the owner reads why a review was refused for reusing the programmer session', () => {
  assert.match(personalFailureText('REVIEW_SESSION_NOT_FRESH')!, /citava o job, a sessão ou a vaga do programador/);
  assert.equal(personalFailureText('OTHER'), null);
});

test('a cut diff carries the whole file list, the size and the incomplete-review rule', () => {
  const doc = reviewDiffDocument({diff: 'diff --git a/a.ts b/a.ts', truncated: true, diffBytes: 54321,
    files: [{status: 'M', path: 'a.ts'}, {status: 'A', path: 'db/migrations/115.sql'}, {status: 'D', path: 'tests/old.test.ts'}], filesTotal: 3},
    {config: ['sub/CLAUDE.md'], configCount: 1, count: 1, paths: ['docs/link']});
  assert.match(doc, /^# Agent Control review package\nChanged files \(3\):\nM\ta\.ts\nA\tdb\/migrations\/115\.sql\nD\ttests\/old\.test\.ts\n/);
  assert.match(doc, /cut at 20000 of 54321 bytes/);
  assert.match(doc, /revisão incompleta/);
  assert.match(doc, /removed from this copy so it cannot instruct the evaluator: sub\/CLAUDE\.md\./);
  assert.match(doc, /Symbolic links were removed from this copy \(1\): docs\/link\./);
  assert.ok(doc.endsWith('--- diff ---\ndiff --git a/a.ts b/a.ts\n[diff truncated]\n'));
});

test('a whole diff has no warning, and a list that hit its limit says how many files are missing', () => {
  const whole = changedFilesSummary({diff: 'x', truncated: false, files: [{status: 'M', path: 'a.ts'}], filesTotal: 1});
  assert.deepEqual(whole, ['Changed files (1):', 'M\ta.ts']);
  const capped = changedFilesSummary({diff: 'x', truncated: false, files: [{status: 'M', path: 'a.ts'}], filesTotal: 40});
  assert.equal(capped.at(-1), '39 more changed files are not listed: the list reached its size limit.');
  assert.deepEqual(changedFilesSummary({diff: 'x', truncated: false}), ['Changed files: list unavailable.']);
});

test('the Git helper lists every changed file even when the diff is cut, including the file after the cut', async () => {
  const {execFileSync} = await import('node:child_process');
  const {mkdtemp, rm, writeFile} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const {GitArtifacts} = await import('../src/git.ts');
  const root = await mkdtemp(join(tmpdir(), 'ac-review-files-')), repo = join(root, 'repo');
  try {
    execFileSync('git', ['init', repo], {stdio: 'ignore'});
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim();
    git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@invalid');
    await writeFile(join(repo, 'old.txt'), 'old\n'); git('add', '.'); git('commit', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    await writeFile(join(repo, 'a-big.txt'), 'x'.repeat(30000) + '\n');
    await writeFile(join(repo, 'z-after-cut.sql'), 'DROP TABLE accounts;\n');
    git('rm', '-q', 'old.txt'); git('add', '.'); git('commit', '-m', 'change');
    const change = await new GitArtifacts(repo).diff(git('rev-parse', 'HEAD'), base);
    assert.equal(change.truncated, true);
    assert.ok(change.diffBytes > 30000);
    assert.ok(!change.diff.includes('DROP TABLE'));
    assert.deepEqual(change.files, [{status: 'A', path: 'a-big.txt'}, {status: 'D', path: 'old.txt'}, {status: 'A', path: 'z-after-cut.sql'}]);
    assert.equal(change.filesTotal, 3);
    assert.match(reviewDiffDocument(change), /A\tz-after-cut\.sql/);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('new review jobs get the triage wording; the replay check still accepts jobs launched with the old one', async () => {
  const {nativeReviewRequest, REVIEW_TRIAGE_TEXT} = await import('../src/native-verification.ts');
  const {digest} = await import('../src/contracts.ts');
  const {randomUUID} = await import('node:crypto');
  const artifact = {id: randomUUID(), policy_revision: 1, commit_id: 'a'.repeat(40), tree_id: 'b'.repeat(40), base_id: 'c'.repeat(40)} as any;
  const stage = {id: randomUUID(), session_id: randomUUID()};
  const old = nativeReviewRequest(stage, randomUUID(), randomUUID(), artifact, 'review', 'faça X');
  const fresh = nativeReviewRequest(stage, old.intentId, old.grantId, artifact, 'review', 'faça X', undefined, true);
  assert.ok(!old.task.includes(REVIEW_TRIAGE_TEXT.trim()));
  assert.ok(fresh.task.includes(REVIEW_TRIAGE_TEXT.trim()));
  assert.notEqual(digest(old), digest(fresh));
  const {readFile} = await import('node:fs/promises');
  const source = await readFile(new URL('../src/native-verification.ts', import.meta.url), 'utf8');
  assert.match(source, /replayed\(\),replayed\(asked\),replayed\(asked,scope\),replayed\(undefined,undefined,true\),replayed\(asked,undefined,true\),replayed\(asked,scope,true\)/);
  assert.match(source, /const request=previous\?await supervisor\.storedRequest\(/);
});

test('new programmer jobs get the habits and, in a correction, the recorded failure; existing jobs replay their stored request', async () => {
  const {PROGRAMMER_HABITS_TEXT} = await import('../src/native-implementation.ts');
  assert.match(PROGRAMMER_HABITS_TEXT, /fail before the fix and pass after it/);
  // The reuse ladder travels with the habits into every new programmer request.
  assert.match(PROGRAMMER_HABITS_TEXT, /does this repository already have it/);
  assert.match(PROGRAMMER_HABITS_TEXT, /a dependency already installed;/);
  assert.match(PROGRAMMER_HABITS_TEXT, /Add a new dependency only when none of these solves it, and say why/);
  assert.doesNotMatch(PROGRAMMER_HABITS_TEXT, /never a new one/);
  assert.match(PROGRAMMER_HABITS_TEXT, /Never remove input validation, error handling, security controls, accessibility, tests/);
  const {readFile} = await import('node:fs/promises');
  const source = await readFile(new URL('../src/native-implementation.ts', import.meta.url), 'utf8');
  assert.match(source, /const task=existing\?\(await supervisor\.storedRequest\(owner,authority,intent\.operation_id\)\)\.task:fresh;/);
  assert.match(source, /\.\.\.\(failure\?\{previousFailure:failure\}:\{\}\)/);
  assert.match(source, /if\(!existing&&correction\)/);
});

test('classifyReviewRisk deterministically classifies common vs high risk and fails closed', () => {
  // Fail closed on missing paths or incomplete diff
  assert.equal(classifyReviewRisk({}), 'high');
  assert.equal(classifyReviewRisk({writePaths: [], changedFiles: []}), 'high');
  assert.equal(classifyReviewRisk({writePaths: ['src/utils/format.ts'], diffIncomplete: true}), 'high');

  // Delicate tasks are always high risk
  assert.equal(classifyReviewRisk({writePaths: ['src/utils/format.ts'], taskLevel: 'delicate'}), 'high');

  // High-risk module fix prefixes and design round fixes are always high risk
  for (const prefix of HIGH_RISK_SOURCE_PREFIXES) {
    assert.equal(classifyReviewRisk({sourceLocalId: `${prefix}run1-abcd`, writePaths: ['src/utils/format.ts']}), 'high', prefix);
  }
  assert.equal(classifyReviewRisk({sourceLocalId: 'rodada-abc123-design-fix-0123456789ab', writePaths: ['src/utils/format.ts']}), 'high');
  assert.equal(classifyReviewRisk({sourceLocalId: 'rodada-550e8400-e29b-41d4-a716-446655440000-design-fix-0123456789ab', writePaths: ['src/utils/format.ts']}), 'high');

  // Non-high module fixes (QA, documentation) on ordinary files stay common
  assert.equal(classifyReviewRisk({sourceLocalId: 'module-qa-fix-run1-abcd', writePaths: ['src/utils/format.ts'], changedFiles: ['src/utils/format.ts', 'tests/qa/ach-001.test.ts']}), 'common');
  assert.equal(classifyReviewRisk({sourceLocalId: 'module-documentacao-fix-run1-abcd', writePaths: ['docs/guide.md']}), 'common');

  // Ordinary backend/test/docs files -> common
  assert.equal(classifyReviewRisk({writePaths: ['src/utils/date-format.ts', 'tests/date-format.test.ts']}), 'common');
  assert.equal(classifyReviewRisk({changedFiles: ['README.md']}), 'common');

  // Front-end paths (default and custom frontEndScope) -> high
  assert.equal(classifyReviewRisk({writePaths: ['web/src/App.tsx']}), 'high');
  assert.equal(classifyReviewRisk({writePaths: ['src/components/Card.tsx']}), 'high');
  assert.equal(classifyReviewRisk({writePaths: ['painel/index.ts'], frontEndScope: {frontEndRoots: ['painel']}}), 'high');

  // Protected gate paths -> high
  assert.equal(classifyReviewRisk({writePaths: ['src/utils/format.ts'], protectedGatePaths: ['src/utils/']}), 'high');
  assert.equal(classifyReviewRisk({writePaths: ['src/utils/format.ts'], protectedGatePaths: ['src/other/']}), 'common');

  // SQL, migrations, security/auth, infra/deploy, sandbox, capacity, secrets -> high
  for (const path of [
    'db/migrations/127.sql',
    'prisma/schema.prisma',
    'src/auth/login.ts',
    'src/security/csrf.ts',
    'src/crypto/hash.ts',
    'src/sandbox-broker.ts',
    'src/capacity.ts',
    'deploy/docker-compose.yml',
    '.github/workflows/ci.yml',
    'certs/server.pem',
    '.env.example',
  ]) {
    assert.equal(classifyReviewRisk({writePaths: ['src/utils/format.ts'], changedFiles: ['src/utils/format.ts', path]}), 'high', path);
  }
});
