import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {Refusal} from './contracts.ts';
import {loadInstallation} from './installation.ts';
import {assertInstallationMigrations, migrationsPendingText} from './installation-readiness.ts';
import {Ledger} from './ledger.ts';
import {gitHead, latestRound, resumeRound, roundSteps, roundStatusText, startRound, stopRound} from './verification-round.ts';

const usage = 'Uso: npm run personal:rodada -- <instalação.json> <projeto> [iniciar|status|parar|retomar] [--url-design <url>] [--forcar-design] [--sem-design] [--com-provaveis]';
const messages: Record<string, string> = {
  ROUND_USAGE: usage,
  PERSONAL_ACTIVATION_REQUIRED: 'A rodada de verificação só roda numa instalação pessoal.',
  NOT_FOUND: 'Projeto não encontrado.',
  VERIFY_PROJECT_AMBIGUOUS: 'Há mais de um projeto com esse label.',
  ROUND_ALREADY_OPEN: 'Já há uma rodada de verificação aberta neste projeto. Veja com ... status, ou pare com ... parar.',
  ROUND_NOT_OPEN: 'Não há rodada de verificação aberta neste projeto.',
  ROUND_DESIGN_URL_INVALID: 'A URL de homologação do design tem que ser http:// ou https://, sem usuário nem senha.',
};

export type ParsedRoundArgs = {installationPath: string; projectToken: string; action: 'iniciar' | 'status' | 'parar' | 'retomar';
  designUrl?: string; forceDesign?: boolean; withoutDesign?: boolean; withProbable?: boolean};

export function parseRoundArgs(argv: readonly string[]): ParsedRoundArgs {
  const [installationPath, projectToken, ...rest] = argv;
  if (!installationPath || !projectToken || installationPath.startsWith('--') || projectToken.startsWith('--')) throw new Refusal('ROUND_USAGE', 400);
  let action: ParsedRoundArgs['action'] = 'status';
  let designUrl: string | undefined, forceDesign = false, withoutDesign = false, withProbable = false, actionSeen = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (['iniciar', 'status', 'parar', 'retomar'].includes(arg) && !actionSeen) { action = arg as ParsedRoundArgs['action']; actionSeen = true; continue; }
    if (arg === '--url-design' && designUrl === undefined && rest[index + 1] && !rest[index + 1]!.startsWith('--')) { designUrl = rest[++index]; continue; }
    if (arg === '--forcar-design' && !forceDesign) { forceDesign = true; continue; }
    if (arg === '--sem-design' && !withoutDesign) { withoutDesign = true; continue; }
    if (arg === '--com-provaveis' && !withProbable) { withProbable = true; continue; }
    throw new Refusal('ROUND_USAGE', 400);
  }
  if ((designUrl !== undefined || forceDesign) && action !== 'iniciar' && action !== 'retomar') throw new Refusal('ROUND_USAGE', 400);
  if ((withoutDesign || withProbable) && action !== 'retomar') throw new Refusal('ROUND_USAGE', 400);
  if (withoutDesign && (forceDesign || designUrl !== undefined)) throw new Refusal('ROUND_USAGE', 400);
  return {installationPath, projectToken, action, ...(designUrl !== undefined ? {designUrl} : {}), ...(forceDesign ? {forceDesign} : {}),
    ...(withoutDesign ? {withoutDesign} : {}), ...(withProbable ? {withProbable} : {})};
}

/** Opens, reads, stops or resumes the project's round. The gateway's driver advances it; this CLI runs no module itself. */
export async function runPersonalRoundCli(argv: readonly string[]): Promise<string[]> {
  const parsed = parseRoundArgs(argv);
  const config = await loadInstallation(resolve(parsed.installationPath));
  if (config.activation !== 'personal') throw new Refusal('PERSONAL_ACTIVATION_REQUIRED', 403);
  const hits = [config.project, ...config.projects].filter(item => item.id === parsed.projectToken || item.label === parsed.projectToken);
  if (!hits.length) throw new Refusal('NOT_FOUND', 404);
  if (hits.length > 1) throw new Refusal('VERIFY_PROJECT_AMBIGUOUS', 409);
  const project = hits[0]!;
  const ledger = new Ledger(config.databaseUrl, config.installationAuthority?.token);
  try {
    await assertInstallationMigrations(ledger);
    const pool = ledger.pool;
    const lines: string[] = [];
    if (parsed.action === 'iniciar') {
      const round = await startRound(pool, {projectId: project.id, principal: project.owner, baseCommit: await gitHead(project.repo),
        ...(parsed.designUrl !== undefined ? {designUrl: parsed.designUrl} : {}), ...(parsed.forceDesign ? {forceDesign: true} : {})});
      lines.push(`Rodada ${round.id} iniciada. O gateway conduz as fases; acompanhe com ... status.`);
    } else if (parsed.action === 'parar') {
      const round = await stopRound(pool, project.id);
      lines.push(`Rodada ${round.id} parada.`);
    } else if (parsed.action === 'retomar') {
      const round = await resumeRound(pool, project.id, {...(parsed.designUrl !== undefined ? {designUrl: parsed.designUrl} : {}),
        ...(parsed.forceDesign ? {forceDesign: true} : {}), ...(parsed.withoutDesign ? {withoutDesign: true} : {}),
        ...(parsed.withProbable ? {withProbable: true} : {})});
      lines.push(`Rodada ${round.id} retomada.`);
    }
    const round = await latestRound(pool, project.id);
    lines.push(roundStatusText(round, round ? await roundSteps(pool, round.id) : []));
    return lines;
  } finally {
    await ledger.close();
  }
}

export function roundCliFailureText(error: unknown): string {
  const code = error instanceof Refusal ? error.code : error instanceof Error ? error.message : '';
  if (code === 'MIGRATIONS_PENDING') return `${code}. ${migrationsPendingText}`;
  return messages[code] ?? (code || 'A rodada de verificação falhou.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runPersonalRoundCli(process.argv.slice(2)).then(lines => {
    for (const line of lines) console.log(line);
    process.exit(0);
  }, error => {
    console.error(roundCliFailureText(error));
    process.exit(1);
  });
}
