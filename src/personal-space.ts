import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstatSync, readdirSync, readFileSync, realpathSync} from 'node:fs';
import {chmod, rename, rm, writeFile} from 'node:fs/promises';
import {homedir, tmpdir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import pg from 'pg';
import {loadInstallation} from './installation.ts';
import {personalBackupRoot} from './personal-backup-paths.ts';
import {SPACE_RECORD_FILE, spaceBudgetState} from './personal-disk.ts';
import {storageSettings} from './storage-config.ts';
import {processStartedAt} from './personal-status-cli.ts';
import {processAlive} from './verify-modules-status.ts';

/**
 * Medição do espaço do próprio Agent Control (`npm run personal:espaco`). O total do AC não conta os projetos:
 * o que pertence a um projeto configurado (qa-cache/<id>, verificacoes/<id>, pastas de job dele, worktrees
 * compartilhados do repositório dele, temporários /tmp/ac-* de um exame dele em andamento, imagens e volumes com o rótulo
 * com.agent-control.project) sai à parte.
 * Arquivo com o mesmo inode conta uma vez só, na primeira categoria que o encontra: projeto antes do AC,
 * worktrees antes do repositório e dos temporários. GB aqui é 10^9 bytes, como o Docker.
 */
export const GB = 1e9;
export type SpaceState = 'ok' | 'alerta' | 'acima';
export type SpaceCategory = {key: string; label: string; bytes: number; detail?: {name: string; bytes: number}[]};
export type SpaceProject = {id: string; label: string; bytes: number; parts: {key: string; bytes: number}[]};
export type SpaceReport = {
  schemaVersion: 1; measuredAt: string; budgetGB: number; alertRatio: number; acBytes: number; state: SpaceState;
  categories: SpaceCategory[]; projects: SpaceProject[]; problems: string[];
  /** Docker could not be measured (images, containers or volumes): the total is missing part of the AC. {@link writeSpaceRecord}
   * then carries the Docker figures of the previous reading, or records the reading as incomplete, never as a lower valid total. */
  incomplete?: true;
  /** When the Docker figures were carried, the time of the reading they came from. */
  dockerFrom?: string;
};

export const spaceState: (acBytes: number, budgetGB: number, alertRatio: number) => SpaceState = spaceBudgetState;

/** Soma de blocos alocados (como o du), sem seguir links e sem repetir inode já visto. Pasta ilegível vira problema. */
export function diskUsage(paths: readonly string[], seen: Set<string>, problems: string[]): number {
  let total = 0;
  const stack = [...paths];
  while (stack.length) {
    const path = stack.pop()!;
    let info;
    try { info = lstatSync(path, {bigint: false}); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') problems.push(`não li ${path} (${(error as NodeJS.ErrnoException).code ?? 'erro'})`);
      continue;
    }
    const key = info.dev + ':' + info.ino;
    if (seen.has(key)) continue;
    seen.add(key);
    total += info.blocks * 512;
    if (!info.isDirectory()) continue;
    try { for (const name of readdirSync(path)) stack.push(join(path, name)); }
    catch (error) { problems.push(`não li ${path} (${(error as NodeJS.ErrnoException).code ?? 'erro'})`); }
  }
  return total;
}

function children(path: string): string[] {
  try { return readdirSync(path).map(name => join(path, name)); } catch { return []; }
}

/** Mede cada filho à parte, para o detalhe da categoria. Os maiores primeiro. */
function measureChildren(paths: readonly string[], seen: Set<string>, problems: string[]) {
  const detail: {name: string; bytes: number}[] = [];
  let bytes = 0;
  for (const root of paths) {
    let info;
    try { info = lstatSync(root); } catch { continue; }
    const key = info.dev + ':' + info.ino;
    if (seen.has(key)) continue;
    if (!info.isDirectory()) { const n = diskUsage([root], seen, problems); bytes += n; detail.push({name: root, bytes: n}); continue; }
    seen.add(key);
    bytes += info.blocks * 512;
    for (const child of children(root)) {
      const n = diskUsage([child], seen, problems);
      bytes += n;
      if (n > 0) detail.push({name: child.slice(root.length + 1) || child, bytes: n});
    }
  }
  return {bytes, detail: detail.sort((a, b) => b.bytes - a.bytes).slice(0, 12)};
}

/** Each path as one line of the detail (a worktree, a temporary, a login folder). */
function measureEach(paths: readonly string[], seen: Set<string>, problems: string[], home?: string) {
  const detail = paths.map(path => ({name: home && path.startsWith(home + '/') ? '~' + path.slice(home.length) : path, bytes: diskUsage([path], seen, problems)}));
  return {bytes: detail.reduce((sum, item) => sum + item.bytes, 0), detail: detail.filter(item => item.bytes > 0).sort((a, b) => b.bytes - a.bytes).slice(0, 12)};
}

export type DockerRun = (args: string[]) => Promise<{ok: boolean; stdout: string}>;
const realDocker: DockerRun = args => new Promise(done => execFile('docker', args, {maxBuffer: 64 * 1024 * 1024, timeout: 120_000},
  (error, stdout) => done({ok: !error, stdout: String(stdout)})));

/** Imagens do AC pelo nome (as mesmas da retenção) ou por qualquer rótulo com.agent-control.*. */
const acImageName = /^(?:ac-|localhost:5000\/ac-|agent-control-)/;
/** Imagens de terceiros que o AC usa, mas que outro projeto do mesmo daemon também pode usar: só contam fixadas ou em uso por contêiner do AC. */
const sharedImageName = /^(?:mcr\.microsoft\.com\/playwright|moby\/buildkit|registry:2|hadolint)/;
const acLabel = (keys: Iterable<string>) => [...keys].some(key => key.startsWith('com.agent-control.'));
const EMPTY_LAYER = 'sha256:5f70bf18a086007016e948b04aed3b82103a36bea41755b6cddfaf10ace3c6ef';

/** Tamanho de "1.2GB", "185.7MB", "0B" do `docker system df`. */
export function parseDockerSize(text: string): number {
  const m = /^([\d.]+)\s*([kKMGT]?B)$/.exec(String(text).trim());
  if (!m) return 0;
  return Number(m[1]) * ({B: 1, kB: 1e3, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12} as Record<string, number>)[m[2]!]!;
}

export type ImageLayers = {id: string; owner: 'ac' | string; layers: {id: string; bytes: number}[]};
/** Bytes de cada dono pela união das camadas: camada compartilhada conta uma vez, no AC se o AC a usa. */
export function layerUnion(images: readonly ImageLayers[]): {ac: number; projects: Map<string, number>} {
  const size = new Map<string, number>();
  const acLayers = new Set<string>();
  for (const image of images) for (const layer of image.layers) {
    size.set(layer.id, Math.max(size.get(layer.id) ?? 0, layer.bytes));
    if (image.owner === 'ac') acLayers.add(layer.id);
  }
  const projects = new Map<string, number>();
  const counted = new Set<string>();
  for (const image of images) {
    if (image.owner === 'ac') continue;
    for (const layer of image.layers) {
      const key = image.owner + '\0' + layer.id;
      if (acLayers.has(layer.id) || counted.has(key)) continue;
      counted.add(key);
      projects.set(image.owner, (projects.get(image.owner) ?? 0) + (size.get(layer.id) ?? 0));
    }
  }
  return {ac: [...acLayers].reduce((sum, id) => sum + (size.get(id) ?? 0), 0), projects};
}

function sha256Strings(value: unknown, into = new Set<string>()): Set<string> {
  if (typeof value === 'string') for (const m of value.matchAll(/sha256:[0-9a-f]{64}/g)) into.add(m[0]);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) sha256Strings(item, into);
  return into;
}

/** Instructions that write a layer even with size 0 (a RUN that changes nothing leaves the empty layer). */
const layerInstruction = /^(?:RUN|COPY|ADD|WORKDIR)\b|^\/bin\/sh -c (?!#\(nop\))|#\(nop\)\s+(?:COPY|ADD)\b/;
/** Pairs RootFS layers with `docker history` sizes (oldest first). Undefined when they cannot be paired. */
export function alignLayers(rootLayers: readonly string[], history: readonly {size: number; createdBy: string}[]): {id: string; bytes: number}[] | undefined {
  const pair = (layers: readonly string[], sizes: readonly number[]) => layers.length === sizes.length
    ? layers.map((id, i) => ({id, bytes: sizes[i]!})).filter(layer => layer.id !== EMPTY_LAYER) : undefined;
  const valid = history.filter(entry => Number.isFinite(entry.size) && entry.size >= 0);
  return pair(rootLayers.filter(layer => layer !== EMPTY_LAYER), valid.filter(entry => entry.size > 0).map(entry => entry.size))
    ?? pair(rootLayers, valid.filter(entry => entry.size > 0 || layerInstruction.test(entry.createdBy)).map(entry => entry.size));
}

type DockerSpace = {images: number; containers: number; volumes: number; projects: Map<string, {images: number; containers: number; volumes: number}>;
  /** False when a Docker listing failed and the figures above are short. */
  complete: boolean};
const gbText = (bytes: number) => (bytes / GB).toFixed(2).replace('.', ',') + ' GB';

/** The installation's own containers besides the ac-* and labelled ones: its Docker dependencies (`dockerDependencies.containers`)
 * and the BuildKit container of its dedicated builder, plus that builder's state volume. Neither carries an AC label. */
export type OwnDocker = {containers?: ReadonlySet<string>; volumes?: ReadonlySet<string>};

/** BuildKit container and state volume of the dedicated builder (`agent-control-<pasta de dados>`, see personal-tools-image). */
export function dedicatedBuilder(dataDirectory: string): {container: string; volume: string} {
  const container = `buildx_buildkit_agent-control-${basename(resolve(dataDirectory)).replace(/[^A-Za-z0-9_-]/g, '-') || 'installation'}0`;
  return {container, volume: container + '_state'};
}

/** Imagens (união de camadas), contêineres e volumes do AC. Volume é do AC pelo nome ac-*, pelo rótulo com.agent-control.*, por
 * ser o estado do builder dedicado ou por estar montado num contêiner próprio da instalação (`own`: dependências e builder).
 * Um anônimo sem rótulo montado só num contêiner ac-* qualquer não é atribuído e só aparece nos problemas. */
export async function measureDocker(docker: DockerRun, pins: Set<string>, projectIds: Set<string>, problems: string[], own: OwnDocker = {}): Promise<DockerSpace> {
  const ownContainers = own.containers ?? new Set<string>();
  const ownVolumes = new Set(own.volumes ?? []);
  const result: DockerSpace = {images: 0, containers: 0, volumes: 0, projects: new Map(), complete: true};
  const project = (id: string) => { let entry = result.projects.get(id); if (!entry) result.projects.set(id, entry = {images: 0, containers: 0, volumes: 0}); return entry; };
  const ids = await docker(['image', 'ls', '-q', '--no-trunc']);
  if (!ids.ok) { problems.push('Docker indisponível: imagens, contêineres e volumes não foram medidos'); result.complete = false; return result; }
  // Imagens em uso por contêiner do AC (nome ac-*, rótulo com.agent-control.* ou próprio da instalação), para as imagens de terceiros;
  // a de um contêiner próprio (dependência ou builder dedicado) é do AC mesmo sem nome nem rótulo.
  const acInUse = new Set<string>(), ownInUse = new Set<string>();
  const containerIds = await docker(['container', 'ls', '-a', '-q', '--no-trunc']);
  const cids = containerIds.ok ? [...new Set(containerIds.stdout.split('\n').map(line => line.trim()).filter(Boolean))] : [];
  let containersRead = containerIds.ok;
  if (cids.length) {
    const inspected = await docker(['container', 'inspect', ...cids]);
    try {
      for (const info of inspected.ok ? JSON.parse(inspected.stdout) : []) {
        const name = String(info?.Name ?? '').replace(/^\//, '');
        if (ownContainers.has(name)) for (const mount of info?.Mounts ?? []) if (mount?.Type === 'volume' && typeof mount.Name === 'string') ownVolumes.add(mount.Name);
        if (ownContainers.has(name)) ownInUse.add(String(info.Image));
        if (name.startsWith('ac-') || ownContainers.has(name) || acLabel(Object.keys(info?.Config?.Labels ?? {}))) acInUse.add(String(info.Image));
      }
    } catch { containersRead = false; }
    containersRead &&= inspected.ok;
  }
  if (!containersRead) { problems.push('não li os contêineres do Docker (docker container inspect): imagens de terceiros sem pin ficaram fora da conta'); result.complete = false; }
  const unique = [...new Set(ids.stdout.split('\n').map(line => line.trim()).filter(Boolean))];
  const images: ImageLayers[] = [];
  const unaligned: {id: string; owner: string; layers: string[]; size: number}[] = [];
  if (unique.length) {
    const inspected = await docker(['image', 'inspect', ...unique]);
    let list: any[] = [];
    try { list = inspected.ok ? JSON.parse(inspected.stdout) : []; } catch { /* abaixo */ }
    if (!inspected.ok || !Array.isArray(list)) { problems.push('não li as imagens do Docker (docker image inspect)'); result.complete = false; }
    for (const info of list) {
      const labels: Record<string, string> = info?.Config?.Labels ?? {};
      const label = labels['com.agent-control.project'];
      const tags: string[] = info.RepoTags ?? [];
      const pinned = pins.has(info.Id) || (info.RepoDigests ?? []).some((digest: string) => pins.has(digest.slice(digest.indexOf('@') + 1)));
      const shared = tags.some(tag => sharedImageName.test(tag)) || (info.RepoDigests ?? []).some((digest: string) => sharedImageName.test(digest));
      const owner = label && projectIds.has(label) ? label
        : tags.some(tag => acImageName.test(tag)) || acLabel(Object.keys(labels)) || pinned || ownInUse.has(info.Id) || (shared && acInUse.has(info.Id)) ? 'ac' : undefined;
      if (!owner) {
        if (shared) problems.push(`imagem de terceiros ${tags[0] ?? info.Id.slice(7, 19)} fora da conta: sem pin e sem contêiner do AC usando`);
        continue;
      }
      const history = await docker(['history', '--no-trunc', '--human=false', '--format', '{{json .}}', info.Id]);
      const entries = history.ok ? history.stdout.split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }).reverse() : [];
      const layers = alignLayers(info.RootFS?.Layers ?? [], entries.map(entry => ({size: Number(entry.Size), createdBy: String(entry.CreatedBy ?? '')})));
      if (layers) images.push({id: info.Id, owner, layers});
      else unaligned.push({id: info.Id, owner, layers: (info.RootFS?.Layers ?? []).filter((layer: string) => layer !== EMPTY_LAYER), size: Number(info.Size) || 0});
    }
  }
  // Sem histórico alinhado: as camadas já medidas noutra imagem valem; o resto do tamanho vai para a última desconhecida.
  const known = new Map(images.flatMap(image => image.layers.map(layer => [layer.id, layer.bytes] as const)));
  for (const image of unaligned) {
    problems.push(`camadas de ${image.id.slice(7, 19)} sem histórico alinhado; estimei pelo tamanho total`);
    const ids = image.layers.length ? image.layers : [image.id];
    const unknown = ids.filter(id => !known.has(id));
    const rest = Math.max(0, image.size - ids.reduce((sum, id) => sum + (known.get(id) ?? 0), 0));
    images.push({id: image.id, owner: image.owner, layers: ids.map(id => ({id, bytes: known.get(id) ?? (id === unknown.at(-1) ? rest : 0)}))});
    for (const id of unknown) known.set(id, id === unknown.at(-1) ? rest : 0);
  }
  const union = layerUnion(images);
  result.images = union.ac;
  for (const [id, bytes] of union.projects) project(id).images = bytes;
  const df = await docker(['system', 'df', '-v', '--format', '{{json .}}']);
  let usage: {Containers?: any[]; Volumes?: any[]} = {};
  try { usage = df.ok ? JSON.parse(df.stdout) : {}; } catch { /* abaixo */ }
  if (!df.ok || !usage.Volumes) { problems.push('não li contêineres e volumes do Docker (docker system df -v)'); result.complete = false; return result; }
  const projectLabel = (labels: string) => /(?:^|,)com\.agent-control\.project=([^,]+)/.exec(labels)?.[1];
  const acMounts = new Set<string>();
  for (const container of usage.Containers ?? []) {
    const names = String(container.Names ?? ''), labels = String(container.Labels ?? '');
    const owner = projectLabel(labels);
    if (owner && projectIds.has(owner)) { project(owner).containers += parseDockerSize(container.Size); continue; }
    if (!names.split(',').some(name => name.startsWith('ac-') || ownContainers.has(name)) && !labels.includes('com.agent-control.')) continue;
    result.containers += parseDockerSize(container.Size);
    for (const mount of String(container.Mounts ?? '').split(',')) if (mount && !mount.startsWith('/')) acMounts.add(mount);
  }
  let anonymous = 0, anonymousBytes = 0;
  for (const volume of usage.Volumes) {
    const name = String(volume.Name ?? ''), labels = String(volume.Labels ?? '');
    const label = projectLabel(labels);
    const bytes = parseDockerSize(volume.Size);
    if (label && projectIds.has(label)) project(label).volumes += bytes;
    else if (name.startsWith('ac-') || labels.includes('com.agent-control.') || ownVolumes.has(name)) result.volumes += bytes;
    // Sem rótulo do AC não se atribui, nem montado num contêiner ac-*: pode ser de um projeto examinado.
    else if (acMounts.has(name)) { anonymous += 1; anonymousBytes += bytes; }
  }
  if (anonymous) problems.push(`${anonymous} volume(s) sem nome nem rótulo do AC montado(s) em contêiner ac-* (${gbText(anonymousBytes)}): fora da conta`);
  return result;
}

type SpaceSource = {
  dataDirectory: string; accountHomesDirectory?: string | undefined; storage?: unknown; databaseUrl?: string; dockerDependencies?: {containers: readonly string[]} | undefined;
  nativeBootstrap?: unknown; project: {id: string; label: string; repo: string}; projects?: readonly {id: string; label: string; repo: string}[];
};
export type SpaceDeps = {
  docker?: DockerRun;
  /** Pasta de job (id) → projeto, pelo banco. Ausente ou com erro: as pastas contam no AC e o problema é relatado. */
  jobProjects?: () => Promise<Map<string, string>>;
  /** Of these rounds (`projeto:rodada`), the ones whose run is still `running` in the database. Default: `ac_verify_runs`. */
  runningRounds?: (rounds: {projectId: string; roundId: string}[]) => Promise<Set<string>>;
  tmpRoot?: string; backupRoot?: string; home?: string; codeRoot?: string; now?: () => Date;
};

/** A round temporary counts in the project only this long after it was registered: longer than any exam (6 h). A stuck round
 * that the database still calls running goes back into the AC count, where the retention sees it. */
export const ROUND_TEMP_CLAIM_MS = 24 * 60 * 60 * 1000;

async function databaseRunningRounds(databaseUrl: string, rounds: {projectId: string; roundId: string}[]): Promise<Set<string>> {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const ids = [...new Set(rounds.map(round => round.roundId).filter(id => uuid.test(id)))];
  if (!ids.length) return new Set();
  const pool = new pg.Pool({connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 5000});
  try {
    const rows = (await pool.query(`SELECT id::text id, project_id::text project FROM ac_verify_runs WHERE id = ANY($1::uuid[]) AND status = 'running'`, [ids])).rows;
    return new Set(rows.map(row => `${row.project}:${row.id}`));
  } finally { await pool.end(); }
}

/** Temporaries `/tmp/ac-*` of an exam still running, by project. The proof is the artifact registry (`registerRoundTemp`: project,
 * round, same directory identity), a round not closed there, registered less than {@link ROUND_TEMP_CLAIM_MS} ago, and a run the
 * database calls `running`. Anything else (no entry, closed round, unreadable registry, database down) stays in the AC count. */
async function runningRoundTemps(data: string, tmp: string, paths: readonly string[], projectIds: Set<string>, now: number,
  running: (rounds: {projectId: string; roundId: string}[]) => Promise<Set<string>>, problems: string[]): Promise<Map<string, string>> {
  const claimed = new Map<string, string>();
  if (!paths.length) return claimed;
  let registry: {temps?: unknown; rounds?: unknown};
  try { registry = JSON.parse(readFileSync(join(data, 'artifact-retention', 'registry.json'), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') problems.push('não li o registro de artefatos: temporários de exame contam no AC'); return claimed; }
  let root: string;
  try { root = realpathSync(tmp); } catch { return claimed; }
  const closed = new Set((Array.isArray(registry.rounds) ? registry.rounds : []).map((round: {projectId?: unknown; roundId?: unknown}) => `${round?.projectId}:${round?.roundId}`));
  const byPath = new Map<string, {projectId: string; roundId: string}>();
  for (const entry of Array.isArray(registry.temps) ? registry.temps as Record<string, unknown>[] : []) {
    const {projectId, roundId, path, dev, ino, registeredAt} = entry ?? {};
    if (typeof projectId !== 'string' || typeof roundId !== 'string' || typeof path !== 'string' || typeof registeredAt !== 'number') continue;
    if (!projectIds.has(projectId) || closed.has(`${projectId}:${roundId}`) || !(now - registeredAt < ROUND_TEMP_CLAIM_MS)) continue;
    try {
      const info = lstatSync(path);
      if (!info.isDirectory() || String(info.dev) !== String(dev) || String(info.ino) !== String(ino)) continue;
    } catch { continue; }
    byPath.set(path, {projectId, roundId});
  }
  const candidates = paths.flatMap(path => { const owner = byPath.get(join(root, path.slice(path.lastIndexOf('/') + 1))); return owner ? [[path, owner] as const] : []; });
  if (!candidates.length) return claimed;
  // The module 1 tools phase has no run row yet (insertRun comes after the tools): its live claim on the vulnerability base is the proof.
  const claimedRounds = new Set(candidates.filter(([, owner]) => liveBaseClaim(data, owner.roundId)).map(([, owner]) => `${owner.projectId}:${owner.roundId}`));
  let live = new Set<string>();
  const unproved = candidates.filter(([, owner]) => !claimedRounds.has(`${owner.projectId}:${owner.roundId}`)).map(([, owner]) => owner);
  if (unproved.length) {
    try { live = await running(unproved); }
    catch (error) { problems.push(`banco indisponível (${(error as {code?: string}).code ?? 'erro'}): temporários de exame sem reivindicação viva contam no AC`); }
  }
  for (const [path, owner] of candidates) {
    const key = `${owner.projectId}:${owner.roundId}`;
    if (claimedRounds.has(key) || live.has(key)) claimed.set(path, owner.projectId);
  }
  return claimed;
}

/** A live PID that started this much after the claim belongs to another process (PID reused). Same slack as personal:status. */
const CLAIM_PID_REUSE_SLACK_MS = 10_000;
/** Whether `<dataDirectory>/verify-db/in-use/<roundId>.json` (written by claimExamDatabase before the snapshot and the expansion,
 * released after the tools) names a live process that started before the claim. */
function liveBaseClaim(data: string, roundId: string): boolean {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(roundId)) return false;
  try {
    const path = join(data, 'verify-db', 'in-use', roundId + '.json');
    const info = lstatSync(path);
    if (!info.isFile() || info.size > 8192) return false;
    const claim = JSON.parse(readFileSync(path, 'utf8')) as {pid?: unknown; claimedAt?: unknown};
    if (typeof claim.pid !== 'number' || !Number.isInteger(claim.pid) || claim.pid <= 0 || !processAlive(claim.pid)) return false;
    const started = processStartedAt(claim.pid), at = typeof claim.claimedAt === 'string' ? Date.parse(claim.claimedAt) : NaN;
    return !(started !== null && Number.isFinite(at) && started > at + CLAIM_PID_REUSE_SLACK_MS);
  } catch { return false; }
}

const codeRoot = resolve(import.meta.dirname, '..');

/** Raiz do repositório principal (a pasta acima do .git comum), também quando o código roda de um worktree. */
function mainRepository(start: string): string {
  try {
    const common = realpathSync(resolve(start, readGitDir(start)));
    return dirname(common.endsWith('/worktrees/' + common.split('/').pop()) ? dirname(dirname(common)) : common);
  } catch { return start; }
}
function readGitDir(start: string): string {
  const dotGit = join(start, '.git');
  const info = lstatSync(dotGit);
  if (info.isDirectory()) return dotGit;
  return readFileSync(dotGit, 'utf8').replace(/^gitdir:\s*/, '').trim();
}
/** Worktrees do repositório: as pastas listadas em .git/worktrees/<nome>/gitdir. */
function productWorktrees(repo: string): string[] {
  const root = join(repo, '.git', 'worktrees');
  return children(root).flatMap(entry => {
    try { return [dirname(readFileSync(join(entry, 'gitdir'), 'utf8').trim())]; } catch { return []; }
  }).filter(path => path !== repo);
}

async function databaseJobProjects(databaseUrl: string): Promise<Map<string, string>> {
  const pool = new pg.Pool({connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 5000});
  try {
    const rows = (await pool.query(`SELECT j.id::text id, c.project_id::text project FROM ac_native_execution_jobs j JOIN ac_contexts c ON c.id=j.context_id
      UNION ALL SELECT j.id::text, c.project_id::text FROM ac_native_planning_jobs j JOIN ac_contexts c ON c.id=j.context_id`)).rows;
    return new Map(rows.map(row => [String(row.id), String(row.project)]));
  } finally { await pool.end(); }
}

export async function measureSpace(config: SpaceSource, deps: SpaceDeps = {}): Promise<SpaceReport> {
  const storage = storageSettings(config as {storage?: unknown});
  const problems: string[] = [];
  const seen = new Set<string>();
  const data = resolve(config.dataDirectory);
  const boot = config.nativeBootstrap as {planning?: {hostRoot?: string; accountRoot?: string}; execution?: {hostRoot?: string; accountRoot?: string}} | undefined;
  const executionHost = boot?.execution?.hostRoot ?? join(data, 'native', 'execution-host');
  const planningHost = boot?.planning?.hostRoot ?? join(data, 'native', 'planning-host');
  const projects = [config.project, ...(config.projects ?? [])];
  const projectIds = new Set(projects.map(project => project.id));

  let jobs = new Map<string, string>();
  try { jobs = await (deps.jobProjects ?? (config.databaseUrl ? () => databaseJobProjects(config.databaseUrl!) : async () => new Map<string, string>()))(); }
  catch (error) { problems.push(`banco indisponível (${(error as {code?: string}).code ?? 'erro'}): as pastas de job contam no AC`); }

  // Projetos primeiro: o que eles reclamam não volta a contar nos dados do AC.
  const projectParts = new Map<string, {key: string; bytes: number}[]>(projects.map(project => [project.id, []]));
  const add = (id: string, key: string, bytes: number) => { if (bytes > 0) projectParts.get(id)!.push({key, bytes}); };
  const jobDirs = new Map<string, string[]>();
  for (const host of [executionHost, planningHost]) for (const path of children(host)) {
    const owner = jobs.get(path.slice(host.length + 1));
    if (owner && projectIds.has(owner)) jobDirs.set(owner, [...(jobDirs.get(owner) ?? []), path]);
  }
  const shared = join(data, 'native', 'shared-worktrees');
  const tmp = deps.tmpRoot ?? tmpdir();
  const temporaries = children(tmp).filter(path => path.slice(tmp.length + 1).startsWith('ac-'));
  const running = deps.runningRounds ?? (config.databaseUrl ? (rounds: {projectId: string; roundId: string}[]) => databaseRunningRounds(config.databaseUrl!, rounds) : async () => new Set<string>());
  const examTemps = await runningRoundTemps(data, tmp, temporaries, projectIds, (deps.now?.() ?? new Date()).getTime(), running, problems);
  for (const project of projects) {
    add(project.id, 'temporarios', diskUsage(temporaries.filter(path => examTemps.get(path) === project.id), seen, problems));
    add(project.id, 'qa-cache', diskUsage([join(data, 'qa-cache', project.id)], seen, problems));
    add(project.id, 'verificacoes', diskUsage([join(data, 'verificacoes', project.id)], seen, problems));
    add(project.id, 'jobs', diskUsage(jobDirs.get(project.id) ?? [], seen, problems));
    let repoKey: string;
    try { repoKey = createHash('sha256').update(realpathSync(project.repo)).digest('hex') + '-'; } catch { repoKey = ''; }
    if (repoKey) add(project.id, 'worktrees-compartilhados', diskUsage(children(shared).filter(path => path.slice(shared.length + 1).startsWith(repoKey)), seen, problems));
  }

  const categories: SpaceCategory[] = [];
  const category = (key: string, label: string, measured: {bytes: number; detail?: {name: string; bytes: number}[]}) =>
    categories.push({key, label, bytes: measured.bytes, ...(measured.detail?.length ? {detail: measured.detail} : {})});
  const repo = storage.productRepo ?? mainRepository(deps.codeRoot ?? codeRoot);
  const worktrees = productWorktrees(repo);
  category('worktrees', 'Worktrees do repositório do produto', measureEach(worktrees, seen, problems));
  category('repositorio', 'Repositório do produto', {bytes: diskUsage([repo], seen, problems)});
  const extra = [config.accountHomesDirectory, boot?.planning?.hostRoot, boot?.planning?.accountRoot, boot?.execution?.hostRoot, boot?.execution?.accountRoot]
    .filter((path): path is string => typeof path === 'string');
  category('dados', 'Dados da instalação (sem os projetos)', measureChildren([data, ...extra], seen, problems));
  // Temporaries of a running exam went to its project above; the orphans count here, so the retention still collects them.
  category('temporarios', 'Temporários /tmp/ac-*', measureEach(temporaries.filter(path => !examTemps.has(path)), seen, problems));
  category('backups', 'Backups', measureChildren([deps.backupRoot ?? personalBackupRoot], seen, problems));
  const home = deps.home ?? homedir();
  category('logins', 'Logins dos trabalhadores', measureEach([join(home, '.claude-trabalhadores'), ...children(home).filter(path => path.slice(home.length + 1).startsWith('.agy-'))], seen, problems, home));

  const pins = sha256Strings(config.nativeBootstrap);
  for (const file of [...children(join(repo, 'deploy', 'modules')).map(dir => join(dir, 'digest.txt')), join(repo, 'deploy', 'design-image-digest.txt')]) {
    try { sha256Strings(readFileSync(file, 'utf8'), pins); } catch { /* módulo sem pin */ }
  }
  const builder = dedicatedBuilder(data);
  const docker = await measureDocker(deps.docker ?? realDocker, pins, projectIds, problems, {
    containers: new Set([...(config.dockerDependencies?.containers ?? []), builder.container]), volumes: new Set([builder.volume])});
  category('imagens', 'Imagens Docker do AC (união das camadas)', {bytes: docker.images});
  category('conteineres', 'Contêineres do AC (camada gravável)', {bytes: docker.containers});
  category('volumes', 'Volumes Docker do AC', {bytes: docker.volumes});
  for (const [id, entry] of docker.projects) { add(id, 'imagens', entry.images); add(id, 'conteineres', entry.containers); add(id, 'volumes', entry.volumes); }

  const acBytes = categories.reduce((sum, item) => sum + item.bytes, 0);
  return {
    schemaVersion: 1, measuredAt: (deps.now?.() ?? new Date()).toISOString(), budgetGB: storage.budgetGB, alertRatio: storage.alertRatio,
    acBytes, state: spaceState(acBytes, storage.budgetGB, storage.alertRatio), categories,
    projects: projects.map(project => {
      const parts = projectParts.get(project.id)!;
      return {id: project.id, label: project.label, bytes: parts.reduce((sum, part) => sum + part.bytes, 0), parts};
    }),
    problems,
    ...(docker.complete ? {} : {incomplete: true as const}),
  };
}

const DOCKER_CATEGORIES = ['imagens', 'conteineres', 'volumes'];

/** A reading whose Docker part failed takes, category by category, the larger of its own figure and the previous reading's:
 * a Docker that did not answer never lowers the total. Without a previous complete Docker figure it stays incomplete. */
export function carryDockerFigures(report: SpaceReport, previous: unknown): SpaceReport {
  if (!report.incomplete) return report;
  const before = previous as {categories?: unknown; incomplete?: unknown; dockerFrom?: unknown; measuredAt?: unknown} | null;
  const old = new Map<string, number>();
  for (const item of Array.isArray(before?.categories) ? before.categories as {key?: unknown; bytes?: unknown}[] : [])
    if (typeof item?.key === 'string' && DOCKER_CATEGORIES.includes(item.key) && typeof item.bytes === 'number' && Number.isFinite(item.bytes) && item.bytes >= 0) old.set(item.key, item.bytes);
  // A previous reading counts only when its own Docker part was measured, or was itself carried from one that was.
  const from = !before || old.size !== DOCKER_CATEGORIES.length ? undefined
    : before.incomplete === true ? (typeof before.dockerFrom === 'string' ? before.dockerFrom : undefined)
    : typeof before.measuredAt === 'string' ? before.measuredAt : undefined;
  if (!from) return report;
  const age = Date.parse(report.measuredAt) - Date.parse(from);
  const since = Number.isFinite(age) ? ` (há ${Math.max(0, Math.floor(age / 3_600_000))} h)` : '';
  const categories = report.categories.map(item => DOCKER_CATEGORIES.includes(item.key) ? {...item, bytes: Math.max(item.bytes, old.get(item.key)!)} : item);
  const acBytes = categories.reduce((sum, item) => sum + item.bytes, 0);
  return {...report, categories, acBytes, state: spaceState(acBytes, report.budgetGB, report.alertRatio), dockerFrom: from,
    problems: [...report.problems, `Docker sem medição: mantidos os números de imagens, contêineres e volumes da medição de ${from}${since}`]};
}

/** Grava o último resultado em <dataDirectory>/space-last.json (0600, troca atômica), lido pelo portão de admissão.
 * Leitura com o Docker sem medição herda os números do Docker da anterior ({@link carryDockerFigures}); sem anterior, fica
 * gravada como incompleta e o portão não a trata como válida. */
export async function writeSpaceRecord(dataDirectory: string, report: SpaceReport): Promise<string> {
  const path = join(dataDirectory, SPACE_RECORD_FILE), temporary = path + '.' + process.pid + '.tmp';
  let previous: unknown = null;
  if (report.incomplete) try { previous = JSON.parse(readFileSync(path, 'utf8')); } catch { /* sem anterior: fica incompleta */ }
  const recorded = carryDockerFigures(report, previous);
  try {
    await writeFile(temporary, JSON.stringify(recorded, null, 1) + '\n', {mode: 0o600});
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  } catch (error) { await rm(temporary, {force: true}); throw error; }
  return path;
}

const gb = gbText;
const stateText: Record<SpaceState, string> = {ok: 'dentro do orçamento', alerta: 'em alerta', acima: 'ACIMA do orçamento'};

export function renderSpaceReport(report: SpaceReport, options: {byProject?: boolean; installationFile?: string} = {}): string[] {
  const file = options.installationFile ?? '<instalação.json>';
  const lines = [`Agent Control: ${gb(report.acBytes)} de ${gb(report.budgetGB * GB)} (${Math.round(100 * report.acBytes / (report.budgetGB * GB))}%), ${stateText[report.state]}. Projetos fora da conta.`];
  for (const item of report.categories) {
    lines.push(`  ${item.label}: ${gb(item.bytes)}`);
    for (const detail of item.detail?.slice(0, 5) ?? []) if (detail.bytes >= 0.05 * GB) lines.push(`      ${detail.name}: ${gb(detail.bytes)}`);
  }
  const projectTotal = report.projects.reduce((sum, project) => sum + project.bytes, 0);
  lines.push(`Projetos: ${gb(projectTotal)}${options.byProject ? '' : ' (detalhe com --por-projeto)'}`);
  if (options.byProject) for (const project of report.projects) {
    lines.push(`  ${project.label} (${project.id.slice(0, 8)}): ${gb(project.bytes)}`);
    for (const part of project.parts) lines.push(`      ${part.key}: ${gb(part.bytes)}`);
  }
  if (report.state === 'acima') lines.push(`Novos exames e trabalhadores ficam bloqueados (PERSONAL_SPACE_BUDGET_EXCEEDED). Rode a retenção: npm run personal:maintenance -- ${file} --retencao-automatica (prévia) e depois com --aplicar.`);
  else if (report.state === 'alerta') lines.push(`Perto do orçamento. Confira a retenção: npm run personal:maintenance -- ${file} --retencao-automatica.`);
  if (report.problems.length) lines.push(`Medição parcial (${report.problems.length} problema(s)):`, ...report.problems.slice(0, 20).map(problem => '  - ' + problem));
  return lines;
}

export async function runSpaceCommand(argv: readonly string[], deps: SpaceDeps & {load?: typeof loadInstallation; print?: (line: string) => void} = {}): Promise<number> {
  const args = [...argv], path = args.shift();
  // Internal: the launch gate's re-measure names the data directory it gates, so a reading never lands in another one.
  const at = args.indexOf('--diretorio-de-dados'), expected = at < 0 ? undefined : args.splice(at, 2)[1];
  const known = new Set(['--json', '--por-projeto']);
  if (!path || path.startsWith('--') || args.some(arg => !known.has(arg)) || (at >= 0 && !expected)) throw new Error('Uso: npm run personal:espaco -- <instalação.json> [--json] [--por-projeto]');
  const config = await (deps.load ?? loadInstallation)(resolve(path));
  if (expected !== undefined && resolve(config.dataDirectory) !== resolve(expected)) {
    console.error(`A instalação ${path} usa outro diretório de dados (${config.dataDirectory}); nada foi medido para ${expected}.`);
    return 1;
  }
  const report = await measureSpace(config, deps);
  await writeSpaceRecord(config.dataDirectory, report);
  const print = deps.print ?? ((line: string) => console.log(line));
  if (args.includes('--json')) print(JSON.stringify(report, null, 1));
  else for (const line of renderSpaceReport(report, {byProject: args.includes('--por-projeto'), installationFile: path})) print(line);
  return report.state === 'acima' ? 2 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runSpaceCommand(process.argv.slice(2)).then(code => { process.exitCode = code; },
    (error: unknown) => { console.error(error instanceof Error ? error.message : 'Falha ao medir o espaço'); process.exitCode = 1; });
}

