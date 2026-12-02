import assert from 'node:assert/strict';
import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {digest, Refusal} from '../src/contracts.ts';
import {Ledger, type Intent} from '../src/ledger.ts';
import {Capacity} from '../src/capacity.ts';
import {Quality} from '../src/quality.ts';
import {QualityPolicies} from '../src/quality-policy.ts';
import {GitArtifacts} from '../src/git.ts';
import {EngineeringStages} from '../src/engineering.ts';
import {isolatedDatabase} from './fixtures/isolated-database.ts';

function git(repo: string, ...args: string[]) {
  return execFileSync('git', ['-C', repo, ...args], {encoding: 'utf8'}).trim();
}

test('GitArtifacts.rebase replays non-conflicting commits onto moved targetRef, enforces writePaths, and detects conflicts and empty diffs', async () => {
  const area = await mkdtemp(join(tmpdir(), 'ac-git-rebase-unit-'));
  const repo = join(area, 'repo');
  try {
    await mkdir(repo);
    git(repo, 'init', '-q', '-b', 'lab');
    git(repo, 'config', 'user.email', 'fixture@example.invalid');
    git(repo, 'config', 'user.name', 'Fixture');
    await writeFile(join(repo, 'a.txt'), 'a-base\n');
    await writeFile(join(repo, 'b.txt'), 'b-base\n');
    await writeFile(join(repo, 'shared.txt'), 'line-1-base\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    const base = git(repo, 'rev-parse', 'HEAD');

    // Plan A advances refs/heads/lab.
    await writeFile(join(repo, 'a.txt'), 'a-from-A\n');
    await writeFile(join(repo, 'shared.txt'), 'line-1-from-A\n');
    git(repo, 'commit', '-qam', 'plan-A');
    const commitA = git(repo, 'rev-parse', 'HEAD');

    // Plan B branches from old base and modifies b.txt (disjoint).
    git(repo, 'checkout', '-q', '--detach', base);
    await writeFile(join(repo, 'b.txt'), 'b-from-B\n');
    git(repo, 'commit', '-qam', 'plan-B');
    const commitB = git(repo, 'rev-parse', 'HEAD');

    // Plan C branches from old base and conflicts on shared.txt.
    git(repo, 'checkout', '-q', '--detach', base);
    await writeFile(join(repo, 'shared.txt'), 'line-1-from-C\n');
    git(repo, 'commit', '-qam', 'plan-C');
    const commitC = git(repo, 'rev-parse', 'HEAD');

    // Plan Empty branches from old base and makes the exact same change to a.txt already in commitA.
    git(repo, 'checkout', '-q', '--detach', base);
    await writeFile(join(repo, 'a.txt'), 'a-from-A\n');
    git(repo, 'commit', '-qam', 'plan-empty');
    const commitEmpty = git(repo, 'rev-parse', 'HEAD');

    const gitArtifacts = new GitArtifacts(repo);

    // 1. Clean rebase onto commitA.
    const rebased = await gitArtifacts.rebase(commitB, base, 'refs/heads/lab', ['b.txt']);
    assert.equal(rebased.status, 'rebased');
    assert.equal(rebased.base, commitA);
    assert.equal(git(repo, 'rev-parse', `${rebased.commit}^`), commitA);
    assert.equal(git(repo, 'show', `${rebased.commit}:a.txt`), 'a-from-A');
    assert.equal(git(repo, 'show', `${rebased.commit}:b.txt`), 'b-from-B');
    assert.equal(git(repo, 'rev-parse', 'refs/heads/lab'), commitA, 'rebase must never mutate targetRef');

    // 2. Scope violation is rejected by writePaths check.
    await assert.rejects(() => gitArtifacts.rebase(commitB, base, 'refs/heads/lab', ['only-other.txt']));

    // 3. Conflicting change returns status: 'conflict'.
    const conflict = await gitArtifacts.rebase(commitC, base, 'refs/heads/lab', ['shared.txt']);
    assert.deepEqual(conflict, {status: 'conflict', base: commitA});

    // 4. Already-landed identical change returns status: 'empty'.
    const empty = await gitArtifacts.rebase(commitEmpty, base, 'refs/heads/lab', ['a.txt']);
    assert.deepEqual(empty, {status: 'empty', base: commitA});

    // 5. Unchanged base returns status: 'unchanged'.
    const unchanged = await gitArtifacts.rebase(commitA, commitA, 'refs/heads/lab', []);
    assert.equal(unchanged.status, 'unchanged');
  } finally {
    await rm(area, {recursive: true, force: true});
  }
});

test('EngineeringStages rebases on BASE_MOVED, re-runs QA and independent review, and integrates cleanly; conflicts refuse without moving HEAD', {skip: !process.env.AC_TEST_DATABASE_URL, timeout: 120000}, async () => {
  const fixture = await isolatedDatabase(process.env.AC_TEST_DATABASE_URL!, 'integrebase');
  const db = new Ledger(fixture.url);
  await db.migrate();
  const area = await mkdtemp(join(tmpdir(), 'ac-engineering-rebase-'));
  const repo = join(area, 'repo');
  const verifierKey = randomBytes(32);
  let engineering: EngineeringStages | undefined;
  try {
    await mkdir(repo);
    git(repo, 'init', '-q', '-b', 'lab');
    git(repo, 'config', 'user.email', 'fixture@example.invalid');
    git(repo, 'config', 'user.name', 'Fixture');
    await writeFile(join(repo, 'a.txt'), 'a-base\n');
    await writeFile(join(repo, 'b.txt'), 'b-base\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'base');
    const base = git(repo, 'rev-parse', 'HEAD');

    const verifierBytes = await readFile(new URL('../scripts/synthetic-verifier.mjs', import.meta.url));
    const verifierDigest = createHash('sha256').update(verifierBytes).digest('hex');

    const owner = 'rebase-owner-' + randomUUID();
    const projectId = randomUUID();
    await db.pool.query('INSERT INTO ac_projects VALUES($1,$2)', [projectId, owner]);
    await db.pool.query("INSERT INTO ac_memberships VALUES($1,$2,'owner')", [projectId, owner]);
    await db.pool.query('INSERT INTO ac_control_admins VALUES($1)', [owner]);
    const policyRevision = await new QualityPolicies(db).publish(owner, projectId, 0, {
      schemaVersion: 1, requiredReviews: 1, allowLowRiskQaWaiver: false, requireJudge: false, requireHumanIntegration: false, verifierDigest,
    });
    const capacity = new Capacity(db);
    await capacity.configure(owner, {programmingLimit: 8, evaluationLimit: 8});
    await capacity.registerModel(owner, {provider: 'synthetic-provider', model: 'fixture-model', efforts: ['medium'], roles: ['programmer', 'qa', 'reviewer'], source: 'synthetic://fixture'});
    const accountId = randomUUID();
    await capacity.addAccount(owner, projectId, {
      id: accountId, provider: 'synthetic-provider', label: 'Fixture', resourceIdentity: 'fixture-' + accountId,
      mode: 'synthetic', eligibility: 'documented_supported', eligibilitySource: 'synthetic://fixture', maxConcurrent: 8,
    });
    await capacity.observeQuota(owner, accountId, {status: 'available', source: 'synthetic://fixture', ttlSeconds: 3600});
    const profiles: Record<'programmer' | 'qa' | 'reviewer', string> = {programmer: randomUUID(), qa: randomUUID(), reviewer: randomUUID()};
    for (const role of ['programmer', 'qa', 'reviewer'] as const) {
      await capacity.addProfile(owner, projectId, {id: profiles[role], accountId, model: 'fixture-model', effort: 'medium', role});
    }
    const capRev = await capacity.publish(owner, projectId, 0, {
      schemaVersion: 1, maxProgrammersPerContext: 4, maxEvaluatorsPerContext: 4,
      roles: {
        programmer: {regular: [profiles.programmer], emergency: []},
        qa: {regular: [profiles.qa], emergency: []},
        reviewer: {regular: [profiles.reviewer], emergency: []},
      },
    });
    const contextId = await db.createContext(owner, projectId, randomUUID());
    const authority = await db.acquire(owner, contextId, randomUUID(), 'fixture-manager', 60);
    await capacity.assignPolicy(owner, contextId, capRev);

    const gitArtifacts = new GitArtifacts(repo);
    const quality = new Quality(db, verifierKey, gitArtifacts);
    engineering = new EngineeringStages(db, projectId, {quality, git: gitArtifacts, targetRef: 'refs/heads/lab', verifierKey});

    let planRevision = 0;
    const makeIntent = async (file: string, content: string): Promise<{intent: Intent; commit: string}> => {
      planRevision++;
      const intentId = randomUUID();
      const operationId = randomUUID();
      const runId = randomUUID();
      git(repo, 'checkout', '-q', '--detach', base);
      await writeFile(join(repo, file), content);
      await writeFile(join(repo, `synthetic-${operationId}.txt`), `Synthetic isolated effect ${operationId}\n`);
      git(repo, 'add', '.');
      git(repo, 'commit', '-qm', `plan-${planRevision}`);
      const commit = git(repo, 'rev-parse', 'HEAD');
      const tree = git(repo, 'rev-parse', 'HEAD^{tree}');
      git(repo, 'checkout', '-q', '--detach', base);

      const command = {schemaVersion: 1, contextId, intentId, deliveryAttemptId: randomUUID(), policyRevision: 1, action: 'plan.start', payload: {workflow: 'engineering-synthetic-v1', messageRef: `ref-${planRevision}`}};
      await db.pool.query(`INSERT INTO ac_intents(id,context_id,principal_id,digest,command,operation_id,run_id,manager_epoch,plan_revision,state)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'running')`, [intentId, contextId, owner, digest(command), command, operationId, runId, authority.epoch, planRevision]);
      const grantId = randomUUID();
      const implSessionId = randomUUID();
      await db.pool.query(`INSERT INTO ac_capacity_grants(id,attempt_id,intent_id,context_id,manager_epoch,account_id,profile_id,role,project_id,policy_revision,config_revision,request_digest,emergency,state,physical_receipt)
        VALUES($1,$2,$3,$4,$5,$6,$7,'programmer',$8,1,1,$9,false,'released',$10)`,
        [grantId, randomUUID(), intentId, contextId, authority.epoch, accountId, profiles.programmer, projectId, digest(grantId), {state: 'exited', exitCode: 0, source: 'fixed-synthetic-worker', operationId}]);
      await db.pool.query(`INSERT INTO ac_operations(id,intent_id,state,manager_epoch,grant_id,native_session_id,receipt)
        VALUES($1,$2,'completed',$3,$4,$5,$6)`,
        [operationId, intentId, authority.epoch, grantId, implSessionId, {operationId, commit, tree, base, exitCode: 0, synthetic: true}]);
      const contract = {qualityRevision: policyRevision, targetRef: 'refs/heads/lab'};
      await db.pool.query('INSERT INTO ac_execution_contracts VALUES($1,$2,$3,$4,$5)',
        [intentId, projectId, contract.qualityRevision, contract.targetRef, digest(contract)]);
      const row = (await db.pool.query<Intent>('SELECT * FROM ac_intents WHERE id=$1', [intentId])).rows[0]!;
      return {intent: row, commit};
    };

    const runStage = async (intent: Intent, node: 'qa' | 'review' | 'integrate', sessionId = randomUUID()) => {
      const session = engineering!.start(intent, authority, node, {cwd: repo, userPrompt: node, sessionId});
      return session.result;
    };

    // Plan A, Plan B (disjoint), Plan C (conflicts with Plan A) and Plan D all start from the same base.
    // Run QA and review for B, C and D while refs/heads/lab is still at `base` so they exercise post-verification BASE_MOVED rebase.
    const planA = await makeIntent('a.txt', 'a-from-A\n');
    const planB = await makeIntent('b.txt', 'b-from-B\n');
    const planC = await makeIntent('a.txt', 'a-from-C-conflict\n');
    const planD = await makeIntent('d.txt', 'd-from-D\n');

    await runStage(planB.intent, 'qa');
    await runStage(planB.intent, 'review');
    await runStage(planC.intent, 'qa');
    await runStage(planC.intent, 'review');
    await runStage(planD.intent, 'qa');
    await runStage(planD.intent, 'review');

    // Plan A passes QA, review, and integrates onto refs/heads/lab.
    await runStage(planA.intent, 'qa');
    await runStage(planA.intent, 'review');
    await runStage(planA.intent, 'integrate');
    assert.equal(git(repo, 'rev-parse', 'refs/heads/lab'), planA.commit);

    // Plan B already passed QA & review on the old base; integration hits BASE_MOVED, rebases onto Plan A, re-verifies, and integrates.
    const integrateSessionB = randomUUID();
    await runStage(planB.intent, 'integrate', integrateSessionB);

    const tipAfterB = git(repo, 'rev-parse', 'refs/heads/lab');
    assert.notEqual(tipAfterB, planA.commit);
    assert.equal(git(repo, 'rev-parse', `${tipAfterB}^`), planA.commit);
    assert.equal(git(repo, 'show', `${tipAfterB}:a.txt`), 'a-from-A');
    assert.equal(git(repo, 'show', `${tipAfterB}:b.txt`), 'b-from-B');

    const rebases = (await db.pool.query('SELECT * FROM ac_artifact_rebases WHERE intent_id=$1', [planB.intent.id])).rows;
    assert.equal(rebases.length, 1);
    assert.equal(rebases[0].attempt, 1);
    assert.equal(rebases[0].source_base_id, base);
    assert.equal(rebases[0].new_base_id, planA.commit);

    const rebasedArtifact = (await db.pool.query('SELECT * FROM ac_artifacts WHERE id=$1', [rebases[0].artifact_id])).rows[0];
    assert.equal(rebasedArtifact.risk, 'high');
    assert.equal(rebasedArtifact.commit_id, tipAfterB);

    const rebasedEvidence = (await db.pool.query('SELECT kind,status FROM ac_verification_evidence WHERE artifact_id=$1 ORDER BY kind', [rebasedArtifact.id])).rows;
    assert.deepEqual(rebasedEvidence, [{kind: 'qa', status: 'passed'}, {kind: 'review', status: 'passed'}]);

    assert.equal(await engineering.canReplayCompleted(planB.intent, authority, 'integrate', integrateSessionB), true);

    // Plan C conflicts on a.txt -> refuses with INTEGRATION_REBASE_CONFLICT without moving refs/heads/lab.
    await assert.rejects(() => runStage(planC.intent, 'integrate'), (e: unknown) => e instanceof Refusal && e.code === 'INTEGRATION_REBASE_CONFLICT');
    assert.equal(git(repo, 'rev-parse', 'refs/heads/lab'), tipAfterB);

    // Plan D: simulate a crash/restart (new manager epoch) right in the middle of a rebase after QA completed and before review ran.
    const integrateSessionD = randomUUID();
    const realRebase = gitArtifacts.rebase.bind(gitArtifacts);
    let failOnReview = true;
    const origStart = engineering.start.bind(engineering);
    const wrappedStart = ((intent: Intent, auth: typeof authority, nodeId: string, spec: {cwd: string; userPrompt: string; sessionId: string}, ...rest: unknown[]) => {
      if (failOnReview && intent.id === planD.intent.id && nodeId === 'review' && rest[4]) {
        failOnReview = false;
        // Register the review stage as unstarted on epoch 1 and simulate process crash before review runs.
        const result = (async () => {
          await db.pool.query(`INSERT INTO ac_stage_operations(id,intent_id,node_id,session_id,attempt_id,manager_epoch,state)
            VALUES($1,$2,'review',$3,$4,$5,'registered') ON CONFLICT(intent_id,node_id,session_id) DO NOTHING`,
            [randomUUID(), intent.id, spec.sessionId, randomUUID(), auth.epoch]);
          throw new Refusal('STAGE_CANCELED');
        })();
        return {result, open: false, sendMessage: () => false, end() {}, interrupt() {}, hardStop() {}};
      }
      return (origStart as (...args: unknown[]) => ReturnType<typeof origStart>)(intent, auth, nodeId, spec, ...rest);
    }) as typeof engineering.start;
    engineering.start = wrappedStart;
    await assert.rejects(() => runStage(planD.intent, 'integrate', integrateSessionD), (e: unknown) => e instanceof Refusal && e.code === 'STAGE_CANCELED');
    engineering.start = origStart;
    gitArtifacts.rebase = realRebase;

    // Confirm integrate stage is uncertain on epoch 1 and rebased artifact A1 exists with QA completed and no integration intent yet.
    const stuckStage = (await db.pool.query("SELECT state, manager_epoch FROM ac_stage_operations WHERE intent_id=$1 AND node_id='integrate'", [planD.intent.id])).rows[0];
    assert.equal(stuckStage.state, 'uncertain');
    const rebaseD = (await db.pool.query('SELECT artifact_id, attempt FROM ac_artifact_rebases WHERE intent_id=$1', [planD.intent.id])).rows[0];
    assert.equal(rebaseD.attempt, 1);

    // Expire epoch 1 lease and acquire new manager epoch (simulates gateway restart / promotion).
    await db.pool.query("UPDATE ac_managers SET lease_until = clock_timestamp() - interval '1 second' WHERE context_id=$1", [contextId]);
    const authority2 = await db.acquire(owner, contextId, randomUUID(), 'rebase-manager-2', 60);
    // 1. reconcileIntegrationResult MUST NOT prematurely close the integrate stage with A0's BASE_MOVED rejection.
    await engineering.reconcileIntegrationResult(planD.intent, authority2);
    assert.equal((await db.pool.query("SELECT state FROM ac_stage_operations WHERE intent_id=$1 AND node_id='integrate'", [planD.intent.id])).rows[0].state, 'uncertain');
    // 2. While a rebase child stage (including a verdict-retry stage) is still physically uncertain, prepareUnstartedNode fails closed.
    await db.pool.query("UPDATE ac_stage_operations SET state='uncertain' WHERE intent_id=$1 AND node_id='review' AND state='registered'", [planD.intent.id]);
    assert.equal(await engineering.prepareUnstartedNode(planD.intent, authority2, 'integrate', integrateSessionD), false);
    // Also test a verdict-retry child session on the rebase attempt.
    await db.pool.query("UPDATE ac_stage_operations SET state='registered' WHERE intent_id=$1 AND node_id='review' AND state='uncertain'", [planD.intent.id]);
    const reviewBaseSession = (await db.pool.query("SELECT session_id FROM ac_stage_operations WHERE intent_id=$1 AND node_id='review' AND state='registered'", [planD.intent.id])).rows[0].session_id as string;
    const retryHash = digest({domain: 'review-verdict-retry-v1', parent: reviewBaseSession, attempt: 1});
    const retrySessionId = `${retryHash.slice(0, 8)}-${retryHash.slice(8, 12)}-5${retryHash.slice(13, 16)}-a${retryHash.slice(17, 20)}-${retryHash.slice(20, 32)}`;
    await db.pool.query(`INSERT INTO ac_stage_operations(id,intent_id,node_id,session_id,attempt_id,manager_epoch,state)
      VALUES($1,$2,'review',$3,$4,$5,'uncertain')`, [randomUUID(), planD.intent.id, retrySessionId, randomUUID(), authority.epoch]);
    assert.equal(await engineering.prepareUnstartedNode(planD.intent, authority2, 'integrate', integrateSessionD), false, 'uncertain rebase verdict-retry stage must fail closed');
    await db.pool.query("UPDATE ac_stage_operations SET state='registered' WHERE intent_id=$1 AND session_id=$2", [planD.intent.id, retrySessionId]);
    // 3. Once all rebase child stages (including verdict-retry) are unstarted ('registered'), prepareUnstartedNode adopts them and integrate to epoch 2.
    assert.equal(await engineering.prepareUnstartedNode(planD.intent, authority2, 'integrate', integrateSessionD), true);
    assert.equal(Number((await db.pool.query('SELECT manager_epoch FROM ac_stage_operations WHERE intent_id=$1 AND session_id=$2', [planD.intent.id, retrySessionId])).rows[0].manager_epoch), authority2.epoch);
    await db.pool.query('DELETE FROM ac_stage_operations WHERE intent_id=$1 AND session_id=$2', [planD.intent.id, retrySessionId]);
    // 4. Resuming integrate on epoch 2 replays QA, completes review on A1, and integrates cleanly without redoing rebase.
    const resumedSession = engineering.start(planD.intent, authority2, 'integrate', {cwd: repo, userPrompt: 'integrate', sessionId: integrateSessionD});
    await resumedSession.result;
    const tipAfterD = git(repo, 'rev-parse', 'refs/heads/lab');
    assert.equal(tipAfterD, (await db.pool.query('SELECT commit_id FROM ac_artifacts WHERE id=$1', [rebaseD.artifact_id])).rows[0].commit_id);
    assert.equal(git(repo, 'show', `${tipAfterD}:d.txt`), 'd-from-D');
    assert.equal(await engineering.canReplayCompleted(planD.intent, authority2, 'integrate', integrateSessionD), true);

    // Non-rebase reconciliation: an unrelated old uncertain stage row on the same intent must NOT block reconciling a non-rebased integration.
    const runStage2 = async (intent: Intent, node: 'qa' | 'review' | 'integrate', sessionId = randomUUID()) =>
      engineering!.start(intent, authority2, node, {cwd: repo, userPrompt: node, sessionId}).result;
    const planF = await makeIntent('f.txt', 'f-from-F\n');
    await db.pool.query('UPDATE ac_intents SET manager_epoch=$2 WHERE id=$1', [planF.intent.id, authority2.epoch]);
    const fBase = git(repo, 'rev-parse', 'refs/heads/lab');
    git(repo, 'checkout', '-q', '--detach', fBase);
    await writeFile(join(repo, 'f.txt'), 'f-on-latest\n');
    await writeFile(join(repo, `synthetic-${planF.intent.operation_id}.txt`), `Synthetic isolated effect ${planF.intent.operation_id}\n`);
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'f on latest');
    const fCommit = git(repo, 'rev-parse', 'HEAD');
    const fTree = git(repo, 'rev-parse', 'HEAD^{tree}');
    await db.pool.query("UPDATE ac_operations SET receipt=$2 WHERE intent_id=$1", [planF.intent.id, {operationId: planF.intent.operation_id, commit: fCommit, tree: fTree, base: fBase, exitCode: 0}]);
    await runStage2(planF.intent, 'qa');
    await runStage2(planF.intent, 'review');
    const integrateSessionF = randomUUID();
    const realCas = gitArtifacts.cas.bind(gitArtifacts);
    gitArtifacts.cas = async (...args: Parameters<typeof realCas>) => { await realCas(...args); throw new Refusal('GIT_HELPER_TIMEOUT'); };
    await assert.rejects(() => runStage2(planF.intent, 'integrate', integrateSessionF), (e: unknown) => e instanceof Refusal && e.code === 'GIT_HELPER_TIMEOUT');
    gitArtifacts.cas = realCas;
    // Plant an unrelated uncertain review stage row on planF to verify it does not block non-rebased integration reconciliation.
    await db.pool.query(`INSERT INTO ac_stage_operations(id,intent_id,node_id,session_id,attempt_id,manager_epoch,state)
      VALUES($1,$2,'review',$3,$4,$5,'uncertain')`, [randomUUID(), planF.intent.id, randomUUID(), randomUUID(), authority2.epoch]);
    await engineering.reconcileIntegrationResult(planF.intent, authority2);
    assert.equal((await db.pool.query("SELECT state FROM ac_stage_operations WHERE intent_id=$1 AND node_id='integrate'", [planF.intent.id])).rows[0].state, 'completed');
    assert.equal(await engineering.canReplayCompleted(planF.intent, authority2, 'integrate', integrateSessionF), true);

    // Canceled intent interrupted mid-rebase (A1 registered in ac_artifact_rebases, no integration intent for A1 yet):
    // reconcileIntegrationResult settles integrate as completed so plan cancellation confirms instead of wedging.
    // Start Plan G on current tip so QA/review run without pre-rebase, then advance tip before integrate to force integration-time rebase.
    const tipBeforeG = git(repo, 'rev-parse', 'refs/heads/lab');
    const planG = await makeIntent('g.txt', 'g-from-G\n');
    await db.pool.query('UPDATE ac_intents SET manager_epoch=$2 WHERE id=$1', [planG.intent.id, authority2.epoch]);
    git(repo, 'checkout', '-q', '--detach', tipBeforeG);
    await writeFile(join(repo, 'g.txt'), 'g-from-G\n');
    await writeFile(join(repo, `synthetic-${planG.intent.operation_id}.txt`), `Synthetic isolated effect ${planG.intent.operation_id}\n`);
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'g on tipBeforeG');
    await db.pool.query('UPDATE ac_operations SET receipt=$2 WHERE intent_id=$1',
      [planG.intent.id, {operationId: planG.intent.operation_id, commit: git(repo, 'rev-parse', 'HEAD'), tree: git(repo, 'rev-parse', 'HEAD^{tree}'), base: tipBeforeG, exitCode: 0, synthetic: true}]);
    await runStage2(planG.intent, 'qa');
    await runStage2(planG.intent, 'review');
    // Advance refs/heads/lab before Plan G integrates so Plan G hits BASE_MOVED at integrate.
    git(repo, 'checkout', '-q', 'lab');
    await writeFile(join(repo, 'adv.txt'), 'advance-before-g\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'advance before G');
    git(repo, 'checkout', '-q', '--detach', base);
    const integrateSessionG = randomUUID();
    let abortOnG = true;
    engineering.start = ((intent: Intent, auth: typeof authority2, nodeId: string, spec: {cwd: string; userPrompt: string; sessionId: string}, ...rest: unknown[]) => {
      if (abortOnG && intent.id === planG.intent.id && nodeId === 'review' && rest[4]) {
        abortOnG = false;
        return {result: Promise.reject(new Refusal('STAGE_CANCELED')), open: false, sendMessage: () => false, end() {}, interrupt() {}, hardStop() {}};
      }
      return (origStart as (...args: unknown[]) => ReturnType<typeof origStart>)(intent, auth, nodeId, spec, ...rest);
    }) as typeof engineering.start;
    await assert.rejects(() => runStage2(planG.intent, 'integrate', integrateSessionG), (e: unknown) => e instanceof Refusal && e.code === 'STAGE_CANCELED');
    engineering.start = origStart;
    await db.pool.query('INSERT INTO ac_plan_cancellations(intent_id,context_id,requested_by,plan_revision) VALUES($1,$2,$3,$4)',
      [planG.intent.id, contextId, owner, planG.intent.plan_revision]);
    await engineering.reconcileIntegrationResult(planG.intent, authority2);
    const settledG = (await db.pool.query("SELECT state, receipt FROM ac_stage_operations WHERE intent_id=$1 AND node_id='integrate'", [planG.intent.id])).rows[0];
    assert.equal(settledG.state, 'completed');
    assert.equal(settledG.receipt.rebaseFailureCode, 'STAGE_CANCELED');

    // === Pre-verification rebase tests (Item 1) ===
    // 1. Disjoint plan on stale base rebases BEFORE first QA and review -> only 1 QA + 1 review, 0 BASE_MOVED rejections.
    const tipBeforePre = git(repo, 'rev-parse', 'refs/heads/lab');
    const planPre = await makeIntent('pre.txt', 'pre-from-stale-base\n');
    await db.pool.query('UPDATE ac_intents SET manager_epoch=$2 WHERE id=$1', [planPre.intent.id, authority2.epoch]);
    await runStage2(planPre.intent, 'qa');
    await runStage2(planPre.intent, 'review');
    await runStage2(planPre.intent, 'integrate');
    const tipAfterPre = git(repo, 'rev-parse', 'refs/heads/lab');
    assert.equal(git(repo, 'rev-parse', `${tipAfterPre}^`), tipBeforePre);
    assert.equal(git(repo, 'show', `${tipAfterPre}:pre.txt`), 'pre-from-stale-base');
    const preEv = (await db.pool.query(`SELECT e.kind, e.status FROM ac_verification_evidence e JOIN ac_artifacts a ON a.id=e.artifact_id WHERE a.intent_id=$1 ORDER BY e.kind`, [planPre.intent.id])).rows;
    assert.deepEqual(preEv, [{kind: 'qa', status: 'passed'}, {kind: 'review', status: 'passed'}], 'pre-rebase must run QA and review only once');
    const preRejected = (await db.pool.query(`SELECT 1 FROM ac_integration_intents t JOIN ac_artifacts a ON a.id=t.artifact_id WHERE a.intent_id=$1 AND t.state='rejected'`, [planPre.intent.id])).rowCount;
    assert.equal(preRejected, 0, 'pre-rebased artifact integrates on first CAS without BASE_MOVED');
    const preAudit = (await db.pool.query(`SELECT detail FROM ac_audit WHERE kind='integration.rebased' AND detail->>'intentId'=$1`, [planPre.intent.id])).rows[0];
    assert.equal(preAudit?.detail?.preVerification, true);

    // 2. Review-before-QA order (Schema v4 native): pre-rebase happens before review, QA reuses the same A1, integrate lands directly.
    const planRevFirst = await makeIntent('revfirst.txt', 'review-first\n');
    await db.pool.query('UPDATE ac_intents SET manager_epoch=$2 WHERE id=$1', [planRevFirst.intent.id, authority2.epoch]);
    await runStage2(planRevFirst.intent, 'review');
    await runStage2(planRevFirst.intent, 'qa');
    await runStage2(planRevFirst.intent, 'integrate');
    const revFirstEv = (await db.pool.query(`SELECT e.kind, e.status, e.artifact_id FROM ac_verification_evidence e JOIN ac_artifacts a ON a.id=e.artifact_id WHERE a.intent_id=$1 ORDER BY e.kind`, [planRevFirst.intent.id])).rows;
    assert.equal(revFirstEv.length, 2);
    assert.equal(revFirstEv[0].artifact_id, revFirstEv[1].artifact_id, 'review and qa must verify the same pre-rebased artifact');
    assert.equal((await db.pool.query('SELECT count(*)::int n FROM ac_artifact_rebases WHERE intent_id=$1', [planRevFirst.intent.id])).rows[0].n, 1);

    // 3. Conflicting plan on stale base fails BEFORE QA/review -> 0 QA/review grants created.
    const planPreConflict = await makeIntent('a.txt', 'conflicting-pre\n');
    await db.pool.query('UPDATE ac_intents SET manager_epoch=$2 WHERE id=$1', [planPreConflict.intent.id, authority2.epoch]);
    await assert.rejects(() => runStage2(planPreConflict.intent, 'qa'), (e: unknown) => e instanceof Refusal && e.code === 'INTEGRATION_REBASE_CONFLICT');
    assert.equal((await db.pool.query("SELECT count(*)::int n FROM ac_capacity_grants WHERE intent_id=$1 AND role IN ('qa','reviewer')", [planPreConflict.intent.id])).rows[0].n, 0);

    // 4. Already-landed identical change on stale base fails BEFORE QA/review with INTEGRATION_REBASE_EMPTY -> 0 QA/review grants.
    const planPreEmpty = await makeIntent('a.txt', 'a-from-A\n');
    // Remove the unique synthetic file from planPreEmpty so the diff against tip is truly empty.
    git(repo, 'checkout', '-q', '--detach', base);
    await writeFile(join(repo, 'a.txt'), 'a-from-A\n');
    git(repo, 'add', 'a.txt');
    git(repo, 'commit', '-qm', 'empty-pre');
    const emptyCommit = git(repo, 'rev-parse', 'HEAD');
    const emptyTree = git(repo, 'rev-parse', 'HEAD^{tree}');
    git(repo, 'checkout', '-q', '--detach', base);
    await db.pool.query('UPDATE ac_intents SET manager_epoch=$2 WHERE id=$1', [planPreEmpty.intent.id, authority2.epoch]);
    await db.pool.query('UPDATE ac_operations SET receipt=$2 WHERE intent_id=$1',
      [planPreEmpty.intent.id, {operationId: planPreEmpty.intent.operation_id, commit: emptyCommit, tree: emptyTree, base, exitCode: 0, synthetic: true}]);
    await assert.rejects(() => runStage2(planPreEmpty.intent, 'review'), (e: unknown) => e instanceof Refusal && e.code === 'INTEGRATION_REBASE_EMPTY');
    assert.equal((await db.pool.query("SELECT count(*)::int n FROM ac_capacity_grants WHERE intent_id=$1 AND role IN ('qa','reviewer')", [planPreEmpty.intent.id])).rows[0].n, 0);

    // 5. Pre-rebased plan whose targetRef moves AGAIN before integrate still falls back to integration-time BASE_MOVED rebase (attempt 2).
    const planPreMoved = await makeIntent('premoved.txt', 'pre-then-moved\n');
    await db.pool.query('UPDATE ac_intents SET manager_epoch=$2 WHERE id=$1', [planPreMoved.intent.id, authority2.epoch]);
    await runStage2(planPreMoved.intent, 'qa');
    await runStage2(planPreMoved.intent, 'review');
    // Another commit lands on refs/heads/lab before planPreMoved integrates.
    git(repo, 'checkout', '-q', 'lab');
    await writeFile(join(repo, 'interloper.txt'), 'interloper\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'interloper');
    const tipInterloper = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', '--detach', base);
    await runStage2(planPreMoved.intent, 'integrate');
    const tipAfterMoved = git(repo, 'rev-parse', 'refs/heads/lab');
    assert.equal(git(repo, 'rev-parse', `${tipAfterMoved}^`), tipInterloper);
    assert.equal(git(repo, 'show', `${tipAfterMoved}:premoved.txt`), 'pre-then-moved');
    assert.equal((await db.pool.query('SELECT count(*)::int n FROM ac_artifact_rebases WHERE intent_id=$1', [planPreMoved.intent.id])).rows[0].n, 2);

    // 6. Concurrent pre-verification registerRebased calls (e.g., requiredReviews > 1 race with a moving ref) return the same single artifact with 1 audit row and no 23505 error.
    const planRace = await makeIntent('race.txt', 'race-content\n');
    await db.pool.query('UPDATE ac_intents SET manager_epoch=$2 WHERE id=$1', [planRace.intent.id, authority2.epoch]);
    const raceBaseArtifact = await quality.register(owner, {
      id: randomUUID(), contextId, intentId: planRace.intent.id,
      implementationGrantId: (await db.pool.query('SELECT grant_id FROM ac_operations WHERE intent_id=$1', [planRace.intent.id])).rows[0].grant_id,
      implementationSessionId: (await db.pool.query('SELECT native_session_id FROM ac_operations WHERE intent_id=$1', [planRace.intent.id])).rows[0].native_session_id,
      policyRevision: 1, commit: planRace.commit, tree: git(repo, 'rev-parse', `${planRace.commit}^{tree}`), base, risk: 'high',
    }, authority2);
    const r1 = await gitArtifacts.rebase(planRace.commit, base, 'refs/heads/lab', ['race.txt', `synthetic-${planRace.intent.operation_id}.txt`]);
    assert.equal(r1.status, 'rebased');
    // Advance lab again and produce a second distinct rebased commit for the same sourceArtifactId + attempt=1.
    git(repo, 'checkout', '-q', 'lab');
    await writeFile(join(repo, 'race-interloper.txt'), 'interloper2\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'interloper2');
    git(repo, 'checkout', '-q', '--detach', base);
    const r2 = await gitArtifacts.rebase(planRace.commit, base, 'refs/heads/lab', ['race.txt', `synthetic-${planRace.intent.operation_id}.txt`]);
    assert.equal(r2.status, 'rebased');
    assert.notEqual(r1.commit, r2.commit);
    const [reg1, reg2] = await Promise.all([
      quality.registerRebased(owner, {id: randomUUID(), sourceArtifactId: raceBaseArtifact.id, targetRef: 'refs/heads/lab', attempt: 1, commit: r1.commit, tree: r1.tree, base: r1.base}, authority2),
      quality.registerRebased(owner, {id: randomUUID(), sourceArtifactId: raceBaseArtifact.id, targetRef: 'refs/heads/lab', attempt: 1, commit: r2.commit, tree: r2.tree, base: r2.base}, authority2),
    ]);
    assert.equal(reg1.id, reg2.id, 'concurrent pre-verification registerRebased calls must resolve to the same single artifact');
    assert.equal((await db.pool.query("SELECT count(*)::int n FROM ac_audit WHERE context_id=$1 AND kind='integration.rebased' AND detail->>'intentId'=$2", [contextId, planRace.intent.id])).rows[0].n, 1, 'must record exactly one integration.rebased audit entry');
  } finally {
    engineering?.close();
    await db.close();
    await fixture.close();
    await rm(area, {recursive: true, force: true});
  }
});
