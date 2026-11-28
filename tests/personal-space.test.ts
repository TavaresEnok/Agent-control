import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {link, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Refusal} from '../src/contracts.ts';
import {assertDiskSpaceForLaunch, assertSpaceBudgetForLaunch, launchDataDirectory, readSpaceVerdict, remeasureInChild, sweepSpaceTemporaries, SPACE_RECORD_FILE, SPACE_RECORD_MAX_AGE_MS, useDiskMeasureForTests, useSpaceRemeasureForTests} from '../src/personal-disk.ts';
import {assertBuildSpace} from '../src/personal-build-gate.ts';
import {moduleCliFailureText} from '../src/personal-module-cli.ts';
import {spaceNotice} from '../src/personal-health.ts';
import {alignLayers, carryDockerFigures, dedicatedBuilder, GB, layerUnion, measureDocker, measureSpace, runSpaceCommand, spaceState, writeSpaceRecord, type DockerRun, type SpaceReport} from '../src/personal-space.ts';

const L = (n: number) => 'sha256:' + String(n).padStart(64, '0');

type FakeContainer = {name: string; image: string; labels?: Record<string, string>};
/** Fake daemon: images by id with layers and history sizes, containers (name, image id) and `docker system df -v`. */
function fakeDocker(images: {id: string; tags?: string[]; labels?: Record<string, string>; layers: [string, number][]}[], df: object, containers: (FakeContainer & {volumes?: string[]})[] = []): DockerRun {
  return async args => {
    if (args[0] === 'container' && args[1] === 'ls') return {ok: true, stdout: containers.map((_, i) => 'c' + i).join('\n')};
    if (args[0] === 'container' && args[1] === 'inspect') return {ok: true, stdout: JSON.stringify(args.slice(2).map(id => {
      const c = containers[Number(id.slice(1))]!;
      return {Name: '/' + c.name, Image: c.image, Config: {Labels: c.labels ?? null}, Mounts: (c.volumes ?? []).map(name => ({Type: 'volume', Name: name}))};
    }))};
    if (args[0] === 'image' && args[1] === 'ls') return {ok: true, stdout: images.map(image => image.id).join('\n') + '\n'};
    if (args[0] === 'image' && args[1] === 'inspect') return {ok: true, stdout: JSON.stringify(args.slice(2).map(id => {
      const image = images.find(item => item.id === id)!;
      return {Id: image.id, RepoTags: image.tags ?? [], RepoDigests: [], Size: image.layers.reduce((sum, [, n]) => sum + n, 0),
        Config: {Labels: image.labels ?? null}, RootFS: {Layers: image.layers.map(([layer]) => layer)}};
    }))};
    if (args[0] === 'history') {
      const image = images.find(item => item.id === args.at(-1))!;
      return {ok: true, stdout: [...image.layers].reverse().map(([, n]) => JSON.stringify({Size: String(n), CreatedBy: 'COPY x /x # buildkit'})).join('\n')};
    }
    if (args[0] === 'system') return {ok: true, stdout: JSON.stringify(df)};
    return {ok: false, stdout: ''};
  };
}

test('camadas compartilhadas entre imagens do AC contam uma vez e a base do AC não volta no projeto', () => {
  const result = layerUnion([
    {id: 'a', owner: 'ac', layers: [{id: L(1), bytes: 100}, {id: L(2), bytes: 10}]},
    {id: 'b', owner: 'ac', layers: [{id: L(1), bytes: 100}, {id: L(3), bytes: 20}]},
    {id: 'c', owner: 'p1', layers: [{id: L(1), bytes: 100}, {id: L(4), bytes: 5}]},
    {id: 'd', owner: 'p1', layers: [{id: L(4), bytes: 5}, {id: L(5), bytes: 1}]},
  ]);
  assert.equal(result.ac, 130);
  assert.deepEqual([...result.projects], [['p1', 6]]);
});

test('o histórico do buildkit alinha com as camadas mesmo com RUN e WORKDIR de tamanho zero', () => {
  const empty = 'sha256:5f70bf18a086007016e948b04aed3b82103a36bea41755b6cddfaf10ace3c6ef';
  const history = [{size: 70, createdBy: '# debian.sh'}, {size: 0, createdBy: 'ENV A=1'}, {size: 0, createdBy: 'RUN /bin/sh -c mkdir -p /x # buildkit'},
    {size: 0, createdBy: 'WORKDIR /x'}, {size: 0, createdBy: 'ENTRYPOINT ["node"]'}];
  assert.deepEqual(alignLayers([L(1), L(2), empty], history), [{id: L(1), bytes: 70}, {id: L(2), bytes: 0}]);
  assert.deepEqual(alignLayers([L(1)], [{size: 70, createdBy: 'COPY a /a'}]), [{id: L(1), bytes: 70}]);
  assert.equal(alignLayers([L(1), L(2), L(3)], [{size: 70, createdBy: 'COPY a /a'}]), undefined);
});

test('Docker: imagens do AC pela união, projeto pelo rótulo, e volume anônimo sem rótulo do AC fica fora', async () => {
  const project = randomUUID();
  const playwright = 'sha256:' + 'f'.repeat(64), registry = 'sha256:' + '9'.repeat(64);
  const docker = fakeDocker([
    {id: 'sha256:' + 'a'.repeat(64), tags: ['ac-module-qa:x'], layers: [[L(1), 1000], [L(2), 100]]},
    {id: 'sha256:' + 'b'.repeat(64), tags: ['ac-native-execution:personal'], layers: [[L(1), 1000], [L(3), 200]]},
    // Sem nome do AC, mas fixada (nativeBootstrap ou digest.txt): é do AC.
    {id: 'sha256:' + 'c'.repeat(64), tags: [], layers: [[L(1), 1000], [L(6), 7]]},
    {id: 'sha256:' + 'd'.repeat(64), tags: ['nexo-ui:1'], labels: {'com.agent-control.project': project}, layers: [[L(1), 1000], [L(4), 50]]},
    {id: 'sha256:' + 'e'.repeat(64), tags: ['painel_provedores-api:latest'], layers: [[L(5), 9999]]},
    // Imagem de terceiros: conta só porque um contêiner ac-* a usa. A outra (registry:2) ninguém do AC usa: fica fora.
    {id: playwright, tags: ['mcr.microsoft.com/playwright:v1.65.1'], layers: [[L(7), 30]]},
    {id: registry, tags: ['registry:2'], layers: [[L(8), 400]]},
  ], {
    Containers: [{Names: 'ac-personal-pg', Labels: '', Size: '1kB', Mounts: 'pgvol'}, {Names: 'painel_redis', Labels: '', Size: '5MB', Mounts: 'redisvol'},
      {Names: 'ac-nexo-ui-api', Labels: 'com.agent-control.project=' + project, Size: '8MB', Mounts: 'apivol'}],
    Volumes: [{Name: 'pgvol', Labels: 'com.docker.volume.anonymous=', Size: '2MB'}, {Name: 'redisvol', Labels: 'com.docker.volume.anonymous=', Size: '3GB'},
      {Name: 'ac-test-db-journal', Labels: '', Size: '1MB'}, {Name: 'orfao', Labels: 'com.docker.volume.anonymous=', Size: '4GB'},
      {Name: 'nexo-dados', Labels: 'com.agent-control.project=' + project, Size: '6MB'},
      {Name: 'apivol', Labels: 'com.docker.volume.anonymous=', Size: '7MB'}],
  }, [{name: 'ac-design-exam-1', image: playwright}, {name: 'painel_registry', image: registry}]);
  const problems: string[] = [];
  const space = await measureDocker(docker, new Set(['sha256:' + 'c'.repeat(64)]), new Set([project]), problems);
  assert.equal(space.images, 1337);
  assert.equal(space.containers, 1000);
  // Só ac-test-db-journal: o anônimo pgvol, montado em ac-personal-pg, não tem rótulo do AC e não é atribuído.
  assert.equal(space.volumes, 1e6);
  assert.deepEqual(space.projects.get(project), {images: 50, containers: 8e6, volumes: 6e6});
  assert.equal(problems.length, 2, problems.join('; '));
  assert.ok(problems.some(problem => /registry:2 fora da conta/.test(problem)));
  assert.ok(problems.some(problem => /1 volume\(s\) sem nome nem rótulo do AC .*0,00 GB/.test(problem)));
  const down: DockerRun = async () => ({ok: false, stdout: ''});
  const noted: string[] = [];
  assert.equal((await measureDocker(down, new Set(), new Set(), noted)).images, 0);
  assert.match(noted[0]!, /Docker indisponível/);
});

test('o que é do projeto sai do total do AC e arquivo com hardlink conta uma vez', async () => {
  const root = await mkdtemp(join(tmpdir(), 'personal-space-'));
  try {
    const data = join(root, 'data'), repo = join(root, 'repo'), product = join(root, 'produto');
    const id = randomUUID(), job = randomUUID(), retired = randomUUID();
    await mkdir(join(product, '.git'), {recursive: true});
    await mkdir(repo, {recursive: true});
    for (const dir of [join(data, 'qa-cache', id), join(data, 'verificacoes', id), join(data, 'native', 'execution-host', job), join(data, 'native', 'execution-host', retired), join(data, 'verify-db')])
      await mkdir(dir, {recursive: true});
    const mb = Buffer.alloc(1024 * 1024, 1);
    await writeFile(join(data, 'qa-cache', id, 'cache.bin'), mb);
    await writeFile(join(data, 'native', 'execution-host', job, 'captura.png'), mb);
    // Pasta de job de projeto que não está mais na instalação: é resto do AC, conta no AC.
    await writeFile(join(data, 'native', 'execution-host', retired, 'captura.png'), mb);
    await writeFile(join(data, 'verify-db', 'grype.db'), mb);
    await link(join(data, 'verify-db', 'grype.db'), join(data, 'verify-db', 'mesmo.db'));
    const report = await measureSpace({dataDirectory: data, storage: {productRepo: product, budgetGB: 1},
      project: {id, label: 'Projeto', repo}}, {
      docker: async () => ({ok: false, stdout: ''}), jobProjects: async () => new Map([[job, id], [retired, randomUUID()]]),
      tmpRoot: join(root, 'tmp'), backupRoot: join(root, 'backups'), home: join(root, 'home'),
    });
    const dados = report.categories.find(item => item.key === 'dados')!;
    const project = report.projects[0]!;
    assert.deepEqual(project.parts.map(part => part.key).sort(), ['jobs', 'qa-cache', 'verificacoes']);
    assert.ok(project.bytes >= 2 * 1024 * 1024 && project.bytes < 3 * 1024 * 1024, String(project.bytes));
    // verify-db (1 MB com o hardlink) e o job do projeto retirado (1 MB); nada do projeto.
    assert.ok(dados.bytes >= 2 * 1024 * 1024 && dados.bytes < 2.5 * 1024 * 1024, String(dados.bytes));
    assert.equal(report.acBytes, report.categories.reduce((sum, item) => sum + item.bytes, 0));
    assert.equal(report.state, 'ok');
    assert.ok(report.problems.some(problem => /Docker indisponível/.test(problem)));
  } finally { await rm(root, {recursive: true, force: true}); }
});

async function captureWarnings(run: () => Promise<unknown>): Promise<string[]> {
  const original = console.warn, seen: string[] = [];
  console.warn = (...args: unknown[]) => { seen.push(args.map(String).join(' ')); };
  try { await run(); } finally { console.warn = original; }
  return seen;
}

function record(acBytes: number, measuredAt: Date, budgetGB = 20): SpaceReport {
  return {schemaVersion: 1, measuredAt: measuredAt.toISOString(), budgetGB, alertRatio: 0.9, acBytes, state: spaceState(acBytes, budgetGB, 0.9), categories: [], projects: [], problems: []};
}

test('acima do orçamento recusa novos exames e trabalhadores, e o limite de disco continua valendo', async () => {
  const data = await mkdtemp(join(tmpdir(), 'personal-space-gate-'));
  try {
    assert.equal(spaceState(17.9 * GB, 20, 0.9), 'ok');
    assert.equal(spaceState(18 * GB, 20, 0.9), 'alerta');
    assert.equal(spaceState(20 * GB, 20, 0.9), 'acima');
    await writeSpaceRecord(data, record(25 * GB, new Date()));
    await assert.rejects(assertDiskSpaceForLaunch([data, '/'], async () => 50, data), (error: {code?: string; detail?: string}) =>
      error.code === 'PERSONAL_SPACE_BUDGET_EXCEEDED' && /retencao-automatica/.test(error.detail ?? '') && /25,0 GB/.test(error.detail ?? ''));
    // O disco cheio fala primeiro, com o código de sempre.
    await assert.rejects(assertDiskSpaceForLaunch([data], async () => 95, data), {code: 'PERSONAL_DISK_FULL'});
    // A CLI dos módulos mostra o texto com a retenção, não o código cru.
    const refused = await assertDiskSpaceForLaunch([data], async () => 50, data).catch((error: unknown) => error);
    assert.match(moduleCliFailureText(refused), /retencao-automatica.*personal:espaco/);
    assert.match(moduleCliFailureText(new Refusal('PERSONAL_SPACE_BUDGET_EXCEEDED', 503)), /retencao-automatica.*personal:espaco/);
    const verdict = await readSpaceVerdict(data);
    assert.equal(verdict.state, 'acima');
    assert.match(spaceNotice(verdict)!.text, /bloqueados/);
    // Só a pasta de dados indicada é lida: um arquivo plantado no repositório de um projeto, nem como primeiro volume, bloqueia.
    const other = await mkdtemp(join(tmpdir(), 'personal-space-repo-'));
    try {
      await writeSpaceRecord(other, record(99 * GB, new Date()));
      await writeSpaceRecord(data, record(5 * GB, new Date()));
      await assertDiskSpaceForLaunch([other, data], async () => 50, data);
      // Sem pasta de dados conhecida (Ledger sem volumes), não lê o primeiro volume: avisa e libera.
      const warned = await captureWarnings(() => assertDiskSpaceForLaunch([other], async () => 50));
      assert.ok(warned.some(text => /não conferido/.test(text)), warned.join('|'));
    } finally { await rm(other, {recursive: true, force: true}); }
    assert.equal(launchDataDirectory({launchVolumes: [data, '/']}), data);
    assert.equal(launchDataDirectory({}), undefined);
    await writeSpaceRecord(data, record(19 * GB, new Date()));
    await assertDiskSpaceForLaunch([data], async () => 50, data);
    assert.match(spaceNotice(await readSpaceVerdict(data))!.text, /19,0 GB de 20,0 GB/);
  } finally { await rm(data, {recursive: true, force: true}); }
});

test('medição vencida, ausente, do futuro ou ilegível que a nova medição não corrige não bloqueia, só avisa, e o aviso volta a cada hora', async () => {
  const data = await mkdtemp(join(tmpdir(), 'personal-space-stale-'));
  try {
    const hour = 60 * 60 * 1000, start = Date.now();
    assert.equal((await readSpaceVerdict(data)).state, 'ausente');
    assert.match((await captureWarnings(() => assertSpaceBudgetForLaunch(data, start))).join('|'), /Medição de espaço ausente/);
    // Dentro da mesma hora não repete; depois da hora, repete (servidor de vida longa).
    assert.deepEqual(await captureWarnings(() => assertSpaceBudgetForLaunch(data, start + 1000)), []);
    assert.match((await captureWarnings(() => assertSpaceBudgetForLaunch(data, start + hour + 1000))).join('|'), /ausente/);
    assert.match(spaceNotice({state: 'ausente'})!.text, /personal:espaco/);
    await writeSpaceRecord(data, record(99 * GB, new Date(start - SPACE_RECORD_MAX_AGE_MS - 1000)));
    assert.equal((await readSpaceVerdict(data, start)).state, 'vencida');
    assert.match((await captureWarnings(() => assertSpaceBudgetForLaunch(data, start + 3 * hour))).join('|'), /Medição de espaço vencida/);
    await writeSpaceRecord(data, record(99 * GB, new Date(start + 60 * 60 * 1000)));
    assert.equal((await readSpaceVerdict(data, start)).state, 'vencida');
    await assertDiskSpaceForLaunch([data], async () => 50, data);
    await writeFile(join(data, SPACE_RECORD_FILE), '{quebrado');
    assert.equal((await readSpaceVerdict(data)).state, 'ilegivel');
    assert.match((await captureWarnings(() => assertSpaceBudgetForLaunch(data, start + 5 * hour))).join('|'), /Medição de espaço ilegível/);
    await assertDiskSpaceForLaunch([data], async () => 50, data);
    assert.equal(spaceNotice({state: 'ok', acBytes: 1, budgetGB: 20, measuredAt: new Date().toISOString()}), null);
  } finally { await rm(data, {recursive: true, force: true}); }
});

test('temporário de exame em andamento conta no projeto; órfão, de rodada encerrada ou sem banco conta no AC', async () => {
  const root = await mkdtemp(join(tmpdir(), 'personal-space-temps-'));
  try {
    const data = join(root, 'data'), tmp = join(root, 'tmp'), repo = join(root, 'repo'), product = join(root, 'produto');
    const id = randomUUID(), running = randomUUID(), done = randomUUID(), closed = randomUUID();
    await mkdir(join(product, '.git'), {recursive: true});
    await mkdir(repo, {recursive: true});
    await mkdir(join(data, 'artifact-retention'), {recursive: true});
    const mb = Buffer.alloc(1024 * 1024, 1);
    const dirs = {db: join(tmp, 'ac-verify-db-x1'), snap: join(tmp, 'ac-module-snapshot-x2'), done: join(tmp, 'ac-verify-snapshot-x3'),
      closed: join(tmp, 'ac-verify-db-x4'), loose: join(tmp, 'ac-verify-db-x5'), old: join(tmp, 'ac-verify-db-x6')};
    for (const dir of Object.values(dirs)) { await mkdir(dir, {recursive: true}); await writeFile(join(dir, 'f.bin'), mb); }
    const now = new Date();
    const entry = async (path: string, roundId: string, registeredAt = now.getTime() - 60_000) => {
      const info = await lstat(path);
      return {id: randomUUID(), projectId: id, roundId, path, dev: String(info.dev), ino: String(info.ino), nonceDigest: 'a'.repeat(64), registeredAt};
    };
    const registry = {schemaVersion: 1, worktrees: [], images: [], history: [],
      temps: [await entry(dirs.db, running), await entry(dirs.snap, running), await entry(dirs.done, done), await entry(dirs.closed, closed),
        await entry(dirs.old, running, now.getTime() - 25 * 60 * 60 * 1000)],
      rounds: [{projectId: id, roundId: closed, endedAt: now.getTime()}]};
    await writeFile(join(data, 'artifact-retention', 'registry.json'), JSON.stringify(registry), {mode: 0o600});
    const asked: string[] = [];
    const measure = (runningRounds: (rounds: {projectId: string; roundId: string}[]) => Promise<Set<string>>) => measureSpace({dataDirectory: data,
      storage: {productRepo: product, budgetGB: 1}, project: {id, label: 'Projeto', repo}}, {
      docker: async () => ({ok: false, stdout: ''}), jobProjects: async () => new Map(), runningRounds, now: () => now,
      tmpRoot: tmp, backupRoot: join(root, 'backups'), home: join(root, 'home'),
    });
    const report = await measure(async rounds => { asked.push(...rounds.map(round => round.roundId)); return new Set([`${id}:${running}`]); });
    // A rodada encerrada no registro e a registrada há mais de 24 h nem chegam a ser perguntadas ao banco.
    assert.deepEqual([...new Set(asked)].sort(), [running, done].sort());
    const temporarios = report.categories.find(item => item.key === 'temporarios')!;
    const part = report.projects[0]!.parts.find(item => item.key === 'temporarios');
    assert.ok(part && part.bytes >= 2 * 1024 * 1024 && part.bytes < 2.5 * 1024 * 1024, JSON.stringify(report.projects));
    // Ficam no AC: a rodada terminada, a encerrada, a sem registro e a antiga.
    assert.ok(temporarios.bytes >= 4 * 1024 * 1024 && temporarios.bytes < 4.5 * 1024 * 1024, String(temporarios.bytes));
    assert.deepEqual(temporarios.detail!.map(item => item.name).sort(), [dirs.done, dirs.closed, dirs.loose, dirs.old].sort());
    // Banco indisponível: nada é atribuído ao projeto, e o problema aparece.
    const down = await measure(async () => { throw Object.assign(new Error('x'), {code: 'ECONNREFUSED'}); });
    assert.equal(down.projects[0]!.parts.find(item => item.key === 'temporarios'), undefined);
    assert.ok(down.problems.some(problem => /temporários de exame sem reivindicação viva contam no AC/.test(problem)));
  } finally { await rm(root, {recursive: true, force: true}); }
});

test('Docker sem medição não grava total menor: herda os números anteriores ou fica incompleta', async () => {
  const data = await mkdtemp(join(tmpdir(), 'personal-space-docker-'));
  try {
    const at = new Date();
    const withDocker = (images: number, incomplete = false): SpaceReport => ({...record(1 * GB + images, at), categories: [
      {key: 'repositorio', label: 'r', bytes: 1 * GB}, {key: 'imagens', label: 'i', bytes: images}, {key: 'conteineres', label: 'c', bytes: 0}, {key: 'volumes', label: 'v', bytes: 0}],
      ...(incomplete ? {incomplete: true as const} : {})});
    // Sem leitura anterior: incompleta, e o portão não a toma por válida.
    await writeSpaceRecord(data, withDocker(0, true));
    assert.equal((await readSpaceVerdict(data)).state, 'incompleta');
    // Uma leitura completa acima do orçamento, depois o Docker some: o total segue acima.
    await writeSpaceRecord(data, withDocker(24 * GB));
    await writeSpaceRecord(data, withDocker(0, true));
    const saved = JSON.parse(await readFile(join(data, SPACE_RECORD_FILE), 'utf8')) as SpaceReport;
    assert.equal(saved.acBytes, 25 * GB);
    assert.equal(saved.dockerFrom, at.toISOString());
    assert.equal((await readSpaceVerdict(data)).state, 'acima');
    // Herdada de herdada mantém a origem.
    await writeSpaceRecord(data, withDocker(0, true));
    assert.equal((JSON.parse(await readFile(join(data, SPACE_RECORD_FILE), 'utf8')) as SpaceReport).dockerFrom, at.toISOString());
    assert.match((JSON.parse(await readFile(join(data, SPACE_RECORD_FILE), 'utf8')) as SpaceReport).problems.join('|'), /da medição de .* \(há 0 h\)/);
    // The age of the carried figure: a day later the watch notice says so, and the total still counts (fail-closed).
    const verdict = await readSpaceVerdict(data);
    assert.equal('dockerFrom' in verdict && verdict.dockerFrom, at.toISOString());
    assert.doesNotMatch(spaceNotice(verdict, 'i.json', at.getTime() + 60_000)!.text, /não é medido/);
    assert.match(spaceNotice(verdict, 'i.json', at.getTime() + 25 * 3600_000)!.text, /bloqueados.*O Docker não é medido há 25 h/);
    assert.deepEqual(spaceNotice({state: 'ok', acBytes: 1, budgetGB: 20, measuredAt: at.toISOString(), dockerFrom: at.toISOString()}, 'i.json', at.getTime() + 25 * 3600_000)?.key, 'space:docker');
    // measureDocker marca a leitura parcial.
    assert.equal((await measureDocker(async () => ({ok: false, stdout: ''}), new Set(), new Set(), [])).complete, false);
  } finally { await rm(data, {recursive: true, force: true}); }
});

test('sem medição válida o portão mede uma vez, com limite de tempo, antes de só avisar', async () => {
  const data = await mkdtemp(join(tmpdir(), 'personal-space-remeasure-'));
  let calls = 0;
  const restore = useSpaceRemeasureForTests(async dir => { calls++; await writeSpaceRecord(dir, record(30 * GB, new Date())); });
  try {
    // The capacity reservation (inside its transaction) never measures: it only warns, and the launch that follows measures.
    const warned = await captureWarnings(() => assertDiskSpaceForLaunch([data], async () => 50, data, {remeasure: false}));
    assert.equal(calls, 0);
    assert.match(warned.join('|'), /ausente/);
    await assert.rejects(assertDiskSpaceForLaunch([data], async () => 50, data), {code: 'PERSONAL_SPACE_BUDGET_EXCEEDED'});
    assert.equal(calls, 1);
    // A leitura agora é recente: não mede de novo.
    await assert.rejects(assertSpaceBudgetForLaunch(data), {code: 'PERSONAL_SPACE_BUDGET_EXCEEDED'});
    assert.equal(calls, 1);
  } finally { restore(); }
  const hang = useSpaceRemeasureForTests(() => new Promise(() => { /* nunca termina */ }));
  try {
    await writeFile(join(data, SPACE_RECORD_FILE), '{quebrado');
    const start = Date.now();
    const warned = await captureWarnings(() => assertSpaceBudgetForLaunch(data, Date.now() + 10 * 60 * 60 * 1000, 50));
    assert.ok(Date.now() - start < 5000);
    assert.match(warned.join('|'), /ilegível/);
  } finally { hang(); await rm(data, {recursive: true, force: true}); }
});

test('dependências Docker da instalação e o builder dedicado contam no AC, com seus volumes anônimos e o moby/buildkit', async () => {
  const builder = dedicatedBuilder('/home/x/.agent-control/ispagent');
  assert.deepEqual(builder, {container: 'buildx_buildkit_agent-control-ispagent0', volume: 'buildx_buildkit_agent-control-ispagent0_state'});
  const buildkit = 'sha256:' + '7'.repeat(64), postgres = 'sha256:' + '6'.repeat(64);
  const docker = fakeDocker([
    {id: buildkit, tags: ['moby/buildkit:buildx-stable-1'], layers: [[L(1), 300]]},
    {id: postgres, tags: ['postgres:16'], layers: [[L(2), 400]]},
  ], {
    Containers: [{Names: 'ac-personal-pg', Labels: '', Size: '1kB', Mounts: 'pgdata…'}, {Names: builder.container, Labels: '', Size: '2kB', Mounts: ''},
      {Names: 'ac-qualquer', Labels: '', Size: '0B', Mounts: 'solto'}, {Names: 'buildx_buildkit_outro0', Labels: '', Size: '9MB', Mounts: ''}],
    Volumes: [{Name: 'pgdata0123456789', Labels: 'com.docker.volume.anonymous=', Size: '5MB'}, {Name: builder.volume, Labels: '', Size: '7MB'},
      {Name: 'solto', Labels: 'com.docker.volume.anonymous=', Size: '1MB'}, {Name: 'buildx_buildkit_outro0_state', Labels: '', Size: '9MB'}],
  }, [{name: 'ac-personal-pg', image: postgres, volumes: ['pgdata0123456789']}, {name: builder.container, image: buildkit}, {name: 'ac-qualquer', image: postgres, volumes: ['solto']}]);
  const problems: string[] = [];
  const space = await measureDocker(docker, new Set(), new Set(), problems, {containers: new Set(['ac-personal-pg', builder.container]), volumes: new Set([builder.volume])});
  // moby/buildkit do builder e a imagem da dependência ac-personal-pg.
  assert.equal(space.images, 700, problems.join('; '));
  assert.equal(space.containers, 3000);
  assert.equal(space.volumes, 12e6);
  assert.ok(problems.some(problem => /1 volume\(s\) sem nome nem rótulo do AC/.test(problem)), problems.join('; '));
});

test('o build de imagem passa pelo mesmo portão dos exames: disco e orçamento', async () => {
  const root = await mkdtemp(join(tmpdir(), 'personal-space-build-'));
  const restoreDisk = useDiskMeasureForTests(async () => 50);
  try {
    const data = join(root, 'inst'), repo = join(root, 'repo');
    await mkdir(data, {recursive: true, mode: 0o700});
    await mkdir(repo, {recursive: true});
    const file = join(data, 'installation.json');
    await writeFile(file, JSON.stringify({schemaVersion: 1, mode: 'administration-only', activation: 'personal', databaseUrl: 'postgresql://ac:x@127.0.0.1:1/none',
      dataDirectory: data, project: {id: randomUUID(), label: 'P', repo, owner: 'o@example.com'}, projects: [],
      http: {listen: '127.0.0.1', port: 8765, publicOrigin: 'http://127.0.0.1:8765'}}) + '\n', {mode: 0o600});
    await writeSpaceRecord(data, record(5 * GB, new Date()));
    await assertBuildSpace(file);
    await writeSpaceRecord(data, record(25 * GB, new Date()));
    await assert.rejects(assertBuildSpace(file), {code: 'PERSONAL_SPACE_BUDGET_EXCEEDED'});
    restoreDisk();
    const full = useDiskMeasureForTests(async () => 96);
    try { await assert.rejects(assertBuildSpace(file), {code: 'PERSONAL_DISK_FULL'}); } finally { full(); }
  } finally { restoreDisk(); await rm(root, {recursive: true, force: true}); }
});

test('the gate re-measure never writes a reading into another data directory, and killed writers leave no temporary behind', async () => {
  const root = await mkdtemp(join(tmpdir(), 'personal-space-remeasure-'));
  try {
    const gated = join(root, 'gated'), other = join(root, 'other');
    await mkdir(gated, {mode: 0o700}); await mkdir(other, {mode: 0o700});
    // An installation.json under the gated directory that names another data directory: nothing is measured or written.
    const config = {schemaVersion: 1, mode: 'administration-only', activation: 'personal', databaseUrl: 'postgresql://postgres@127.0.0.1:1/none', dataDirectory: other,
      project: {id: randomUUID(), label: 'P', repo: join(root, 'repo'), owner: 'o'}, http: {listen: '127.0.0.1', port: 8765, publicOrigin: 'http://127.0.0.1:8765'}};
    await writeFile(join(gated, 'installation.json'), JSON.stringify(config), {mode: 0o600});
    assert.equal(await runSpaceCommand([join(gated, 'installation.json'), '--diretorio-de-dados', gated], {load: async () => config as never,
      docker: async () => { throw new Error('measured'); }} as never), 1);
    await remeasureInChild(gated, 60_000);
    assert.deepEqual(await readdir(other), []);
    assert.deepEqual(await readdir(gated), ['installation.json']);
    // A timeout kills the child at once and still returns.
    const started = Date.now();
    await remeasureInChild(gated, 1);
    assert.ok(Date.now() - started < 30_000);
    // A temporary whose writer is gone leaves; one of a live writer stays.
    await writeFile(join(gated, `${SPACE_RECORD_FILE}.99999999.tmp`), '{}');
    await writeFile(join(gated, `${SPACE_RECORD_FILE}.${process.pid}.tmp`), '{}');
    await sweepSpaceTemporaries(gated);
    assert.deepEqual((await readdir(gated)).sort(), ['installation.json', `${SPACE_RECORD_FILE}.${process.pid}.tmp`]);
  } finally { await rm(root, {recursive: true, force: true}); }
});

test('a carried Docker figure with an unreadable origin date says no "há NaN h"', () => {
  const at = new Date();
  const categories = [{key: 'imagens', label: 'i', bytes: 1}, {key: 'conteineres', label: 'c', bytes: 0}, {key: 'volumes', label: 'v', bytes: 0}];
  const carried = carryDockerFigures({...record(1, at), categories, incomplete: true}, {categories, measuredAt: 'ontem'});
  assert.equal(carried.dockerFrom, 'ontem');
  assert.ok(carried.problems.some(problem => problem.endsWith('da medição de ontem')));
  assert.doesNotMatch(carried.problems.join('|'), /NaN/);
});
