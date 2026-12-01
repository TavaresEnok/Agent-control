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

    // Plan A, Plan B (disjoint) and Plan C (conflicts with Plan A) all start from the same base.
    const planA = await makeIntent('a.txt', 'a-from-A\n');
    const planB = await makeIntent('b.txt', 'b-from-B\n');
    const planC = await makeIntent('a.txt', 'a-from-C-conflict\n');

    // Plan A passes QA, review, and integrates onto refs/heads/lab.
    await runStage(planA.intent, 'qa');
    await runStage(planA.intent, 'review');
    await runStage(planA.intent, 'integrate');
    assert.equal(git(repo, 'rev-parse', 'refs/heads/lab'), planA.commit);

    // Plan B already passed QA & review on the old base; integration hits BASE_MOVED, rebases onto Plan A, re-verifies, and integrates.
    await runStage(planB.intent, 'qa');
    await runStage(planB.intent, 'review');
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
    await runStage(planC.intent, 'qa');
    await runStage(planC.intent, 'review');
    await assert.rejects(() => runStage(planC.intent, 'integrate'), (e: unknown) => e instanceof Refusal && e.code === 'INTEGRATION_REBASE_CONFLICT');
    assert.equal(git(repo, 'rev-parse', 'refs/heads/lab'), tipAfterB);
  } finally {
    engineering?.close();
    await db.close();
    await fixture.close();
    await rm(area, {recursive: true, force: true});
  }
});
