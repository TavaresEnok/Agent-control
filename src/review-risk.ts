import {frontEndPath, writePathReachesFrontEnd, type FrontEndScope} from './planning.ts';
import {writePathsIntersectProtectedGate} from './quality-gate-paths.ts';
import {isSecuritySensitivePath} from './verification-round.ts';

export type ReviewRisk = 'common' | 'high';

export const HIGH_RISK_SOURCE_PREFIXES = [
  'verify-fix-',
  'module-seguranca-fix-',
  'module-banco-fix-',
  'module-arquitetura-fix-',
  'module-conformidade-fix-',
  'module-design-fix-',
] as const;

const DESIGN_ROUND_FIX = /^rodada-[A-Za-z0-9-]+-design-fix-/;

const SQL_OR_DB_PATH = /\.sql$/i;
const DB_SCHEMA_SEGMENT = /(^|\/)(migrations?|schema|prisma|drizzle|knex|alembic)(\/|$|\.)/i;
const INFRA_SECURITY_PATH = /(^|[/._-])(sandbox|broker|egress|firewall|policy|policies|capacity|quality-gate|quality-policy|ledger|approvals?|authority|admission|operator|entitlement|billing|payment|payments|webhook|webhooks)([/._-]|$)/i;
const DEPLOY_OR_CI_PATH = /(^|\/)(deploy|\.github|docker|Dockerfile|docker-compose|\.gitlab-ci|systemd|nginx|haproxy|caddy|terraform|k8s|helm)(\/|$|\.)/i;
const SECRET_OR_ENV_PATH = /(^|\/)(\.env|secrets?|certs?|keys?)(\/|$|\.)/i;

export type ReviewRiskInput = {
  sourceLocalId?: string | null;
  taskLevel?: 'basic' | 'standard' | 'delicate' | null;
  writePaths?: readonly string[];
  changedFiles?: readonly string[] | null;
  diffIncomplete?: boolean;
  protectedGatePaths?: readonly string[];
  frontEndScope?: FrontEndScope;
};

function isHighRiskPath(path: string, frontEndScope?: FrontEndScope): boolean {
  const normalized = path.replaceAll('\\', '/').trim();
  if (!normalized) return true;
  if (frontEndPath(normalized, frontEndScope) || writePathReachesFrontEnd(normalized, frontEndScope)) return true;
  if (isSecuritySensitivePath(normalized)) return true;
  if (SQL_OR_DB_PATH.test(normalized) || DB_SCHEMA_SEGMENT.test(normalized)) return true;
  if (INFRA_SECURITY_PATH.test(normalized)) return true;
  if (DEPLOY_OR_CI_PATH.test(normalized) || SECRET_OR_ENV_PATH.test(normalized)) return true;
  return false;
}

/** Deterministic fixed-rule classifier for independent code review risk. Never consults a model and fails closed to 'high'. */
export function classifyReviewRisk(input: ReviewRiskInput): ReviewRisk {
  if (input.diffIncomplete === true) return 'high';
  if (input.taskLevel === 'delicate') return 'high';
  const source = typeof input.sourceLocalId === 'string' ? input.sourceLocalId.trim() : '';
  if (source && (HIGH_RISK_SOURCE_PREFIXES.some(prefix => source.startsWith(prefix)) || DESIGN_ROUND_FIX.test(source))) {
    return 'high';
  }
  const paths = [...new Set([...(input.writePaths ?? []), ...(input.changedFiles ?? [])].map(p => p.trim()).filter(Boolean))];
  if (paths.length === 0) return 'high';
  if (input.protectedGatePaths?.length && writePathsIntersectProtectedGate(paths, input.protectedGatePaths)) return 'high';
  if (paths.some(path => isHighRiskPath(path, input.frontEndScope))) return 'high';
  return 'common';
}
