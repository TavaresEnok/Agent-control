import {decodeModuleJsonFields} from './module-exam-proof.ts';
import {Refusal} from './contracts.ts';
import {detectLanguage, extractTSSignatures, extractGoSignatures, extractPySignatures, formatRepoMap} from './repo-map.ts';
import {EXAM_LOGIN_STALE_TEXT, providerFailureCode, safeFailureCode} from './exam-login.ts';
import {acceptClaudeExamSeat} from './exam-provider.ts';
import {batchCallReceipt, groupByBudget, sha256Text, type BatchCallReceipt} from './exam-batch-proof.ts';
import type {ModuleExamBatch} from './module-exam.ts';
import {ExamBreaker, ExamStop, examStopText, isImmediateStop, isInfrastructureFailure} from './exam-breaker.ts';
import {examDependencyText} from './exam-preflight.ts';
import {
  parseVisualScores,
  uncertainVisualAxes,
  visualExamFindings,
  type VisualScore,
} from './design-visual.ts';
import {
  DesignConfirmResult,
  DesignCoverageRow,
  DesignExamFinding,
  DesignExamResult,
  DesignWorkerCall,
  type DesignPurpose,
  type DesignExamCoverage,
  clampBasisSeverity,
  clampHighSeverity,
  designBasis,
  type DesignBasis,
  type DesignChecklistItem,
  type DesignMeasure as DesignMeasureValue,
  type DesignRawFinding,
  type DesignWorker,
} from './design-types.ts';

export type DesignReserveOptions = {
  purpose?: DesignPurpose;
  avoidProfileId?: string;
  avoidProfileIds?: readonly string[];
  avoidAccountId?: string;
  avoidAccountIds?: readonly string[];
};

export type DesignSeat = {
  provider: string;
  model: string;
  accountId: string;
  profileId: string;
  grantId: string;
  grantRole?: 'specialist' | 'reviewer';
  /** Effort of the reserved profile (exam team: create may run at medium). */
  effort?: 'medium' | 'high';
};

/** One PNG the examiner and the reviewer both open. The path is on disk for the call. */
export type DesignScreenCapture = {
  path: string;
  viewport: number;
  theme: 'claro' | 'escuro';
  state: string;
  sha256: string;
};

export type DesignExamineInput = {
  repo: string;
  intentId: string;
  screens: readonly {
    file: string;
    route: string;
    code: string;
    captureNote: string;
    captures?: readonly DesignScreenCapture[];
  }[];
  checklist: readonly DesignChecklistItem[];
  rawFindings: readonly DesignRawFinding[];
  worker: DesignWorker;
  reserve(role: 'specialist' | 'reviewer', avoidProvider?: string, options?: DesignReserveOptions): Promise<DesignSeat>;
  release(seat: DesignSeat): Promise<void>;
  /** Fora dos testes de sequência: a CLI liga a crítica visual. */
  scoreVisual?: boolean;
  mapEnabled?: boolean;
  /** economy.batch. Only screens with no capture and no visual reference share a code-exam call; absent means one call per screen. */
  batch?: ModuleExamBatch | false;
  referenceNote?: string;
  references?: readonly {path: string; sha256: string; name: string}[];
  /** economy.maxModelCalls: every examiner, visual and reviewer call. At the ceiling the exam stops with a partial report. */
  maxModelCalls?: number;
  /** Dependency check before each examiner call or batch; a refusal stops the exam with a partial report. */
  preflight?: () => Promise<void>;
  /** After each screen, for the progress file. */
  onProgress?: (progress: DesignExamProgress) => void;
};
export type DesignExamProgress = {phase: 'exame'; judged: number; total: number; modelCalls: number; lastFailureCode: string | null; failureStreak: number};

function parseJson(text: string): unknown {
  const trimmed = text.trim().replace(/^\uFEFF/, '');
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced?.[1]) {
      try {
        return JSON.parse(fenced[1]) as unknown;
      } catch {
        return null;
      }
    }
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1)) as unknown;
      } catch {
        return null;
      }
    }
    return null;
  }
}

const SEVERITY_ALIASES: Record<string, 'alta' | 'media' | 'baixa' | 'informativa'> = {
  alta: 'alta', high: 'alta', critical: 'alta', critica: 'alta', crítico: 'alta', critico: 'alta',
  media: 'media', medium: 'media', média: 'media', medio: 'media',
  baixa: 'baixa', low: 'baixa',
  informativa: 'informativa', info: 'informativa', informative: 'informativa', nota: 'informativa',
};

function textOf(value: unknown, max: number): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function checklistIds(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : value && typeof value === 'object' ? Object.keys(value) : [];
  const ids: string[] = [];
  for (const item of raw) {
    const source = typeof item === 'string'
      ? item
      : item && typeof item === 'object'
        ? String((item as {id?: unknown; item?: unknown}).id ?? (item as {item?: unknown}).item ?? '')
        : '';
    const id = source.trim().slice(0, 80);
    if (id.length > 0 && !ids.includes(id)) ids.push(id);
    if (ids.length >= 120) break;
  }
  return ids;
}

/** Tira os acentos antes de comparar: 'preferência' vira 'preferencia'. */
function foldText(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

const BASIS_ALIASES: Record<string, DesignBasis> = {
  preferencia: 'preferencia', preference: 'preferencia', gosto: 'preferencia',
  hipotese: 'hipotese', hypothesis: 'hipotese',
  medido: 'medido', measured: 'medido',
};

function fileToken(value: unknown): string {
  return String(value ?? '').trim().split(/[\s(]/)[0]?.slice(0, 400) ?? '';
}

/** A real model keeps the fields and drifts on names. The bench already matches the schema. */
/** The list fields of one design exam answer that a model may send encoded as a JSON string. */
const DESIGN_EXAM_JSON_FIELDS = {filesRead: 'array', checklist: 'array-or-object', findings: 'array'} as const;
export function normalizeDesignExam(raw: unknown, fallback: {file: string; checklist: readonly string[]}): unknown {
  // A list sent as a JSON string is decoded first: otherwise it would become [] below and the findings would vanish.
  const value = decodeModuleJsonFields(raw, DESIGN_EXAM_JSON_FIELDS);
  if (!value || typeof value !== 'object' || (value as {kind?: unknown}).kind !== 'exame') return value;
  const row = value as {filesRead?: unknown; checklist?: unknown; findings?: unknown};
  const files = (Array.isArray(row.filesRead) ? row.filesRead : []).map(fileToken).filter(item => item.length > 0).slice(0, 80);
  const checklist = checklistIds(row.checklist);
  const findings = (Array.isArray(row.findings) ? row.findings : []).flatMap(item => {
    if (!item || typeof item !== 'object') return [];
    const finding = item as Record<string, unknown>;
    const title = textOf(finding.title, 200);
    const file = textOf(finding.file, 400);
    const scenario = textOf(finding.scenario ?? finding.note, 2000);
    const suggestion = textOf(finding.suggestion, 2000);
    const reference = textOf(finding.reference, 120);
    if (!title || !file || !scenario || !suggestion || !reference) return [];
    const lineNumber = typeof finding.line === 'number' ? finding.line : Number.NaN;
    const line = Number.isInteger(lineNumber) && lineNumber > 0 ? lineNumber : null;
    const cwe = typeof finding.cwe === 'string' && /^CWE-\d{1,5}$/.test(finding.cwe) ? finding.cwe : null;
    const severity = SEVERITY_ALIASES[textOf(finding.severity, 40).toLowerCase()] ?? 'informativa';
    const basis = BASIS_ALIASES[foldText(textOf(finding.basis, 40))];
    return [{
      title,
      severity,
      file,
      line,
      scenario,
      suggestion,
      cwe,
      reference,
      snippet: textOf(finding.snippet, 240),
      ...(basis === undefined ? {} : {basis}),
    }];
  }).slice(0, 40);
  return {
    kind: 'exame',
    filesRead: (files.length > 0 ? files : [fallback.file]).slice(0, 80),
    checklist: (checklist.length > 0 ? checklist : [...fallback.checklist]).slice(0, 120),
    findings,
  };
}

function normalizeDesignConfirm(value: unknown): unknown {
  if (!value || typeof value !== 'object' || (value as {kind?: unknown}).kind !== 'confirmacao') return value;
  const row = value as {status?: unknown; reason?: unknown; proof?: unknown};
  const status = textOf(row.status, 40).toLowerCase();
  const mapped = status === 'confirmed' || status === 'confirm' ? 'confirmado'
    : status === 'provável' || status === 'probable' || status === 'likely' ? 'provavel'
      : status === 'discarded' || status === 'rejected' || status === 'rejeitado' ? 'descartado'
        : status;
  return {kind: 'confirmacao', status: mapped, reason: textOf(row.reason, 2000), proof: textOf(row.proof, 2000)};
}

function captureBasename(path: string): string {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return cut >= 0 ? path.slice(cut + 1) : path;
}

function emptyCaptureListed(capture: string, captures: readonly DesignScreenCapture[] | undefined): boolean {
  for (const item of captures ?? []) {
    if (captureBasename(item.path) === capture) return true;
    if (`${item.sha256}.png` === capture) return true;
  }
  return false;
}

const MEASURE_TOOL_RANK: Record<string, number> = {
  axe: 0,
  pa11y: 1,
  lighthouse: 2,
  tokens: 3,
  'css-analyzer': 4,
  régua: 5,
};

function examMeasurementSource(
  finding: DesignExamFinding,
  rawFindings: readonly DesignRawFinding[],
  captures: readonly DesignScreenCapture[] | undefined,
): DesignRawFinding | undefined {
  let best: DesignRawFinding | undefined;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const raw of rawFindings) {
    if (raw.measure === undefined) continue;
    if (raw.file !== finding.file) continue;
    if (raw.measure.kind !== 'empty' && raw.line !== finding.line) continue;
    const named = finding.reference === raw.rule || finding.reference.includes(raw.rule) || finding.title.includes(raw.rule);
    if (!named) continue;
    if (raw.measure.kind === 'empty' && !emptyCaptureListed(raw.measure.capture, captures)) continue;
    const rank = MEASURE_TOOL_RANK[raw.tool] ?? 100;
    if (rank < bestRank) {
      best = raw;
      bestRank = rank;
    }
  }
  return best;
}

function measureProof(measure: DesignMeasureValue, snippet: string): string {
  const detail = measure.kind === 'contrast' ? `razão ${measure.ratio}`
    : measure.kind === 'empty' ? `captura ${measure.capture}`
      : measure.kind === 'lighthouse' ? `${measure.metric} ${measure.value}`
        : measure.kind === 'wallace' ? `${measure.metric} ${measure.value}`
          : `${measure.kind} ${measure.px}px`;
  return `Medido: ${detail}. ${snippet}`.replace(/\s+/g, ' ').trim().slice(0, 2000);
}

function isNonHtmlResponse(code: string): boolean {
  const trimmed = code.trim().replace(/^\uFEFF/, '');
  if (trimmed.length === 0 || looksLikeSource(trimmed)) return false;
  return !/<\/?[A-Za-z!][^>]*>/.test(trimmed);
}

function looksLikeSource(text: string): boolean {
  if (/\b(?:function|export|const|let|var|import|return|class|interface|type)\b/.test(text)) return true;
  return /[.#]?[A-Za-z_-][\w-]*\s*\{/.test(text);
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').replaceAll(' | ', ' / ').trim();
}

const CAPTURE_SHA = /^[a-f0-9]{64}$/;
const CAPTURE_STATE = /^(?:padrao|vazio|carregando|erro|logado)$/;

function usableCapture(item: DesignScreenCapture): boolean {
  return CAPTURE_SHA.test(item.sha256)
    && (item.theme === 'claro' || item.theme === 'escuro')
    && CAPTURE_STATE.test(item.state)
    && Number.isInteger(item.viewport)
    && item.viewport > 0
    && item.viewport < 10000
    && item.path.length > 1
    && item.path.length <= 500
    && !/[\s\r\n]/.test(item.path);
}

/**
 * After the lists the bench reads. `listAfter` stops at the first line that does not start with `- `.
 * The line is not `- tool=`, so it is not a tool finding.
 * `/work` is the checkout bind in native-execution-supervisor.ts (tools mount, and the worker when it receives one).
 */
function captureBlock(captures: readonly DesignScreenCapture[] | undefined): string[] {
  const lines = (captures ?? []).filter(usableCapture);
  if (lines.length === 0) return [];
  return [
    'Abra o PNG no caminho e olhe a imagem. Não decida só pelo código.',
    'No contêiner o mesmo arquivo está em /planning/capturas/<sha256>.png e, se /work existir, em /work/capturas/<sha256>.png.',
    'Capturas:',
    ...lines.map(item => `- arquivo=${item.path} viewport=${item.viewport} tema=${item.theme} estado=${item.state} sha256=${item.sha256}`),
    ...lines.map(item => `- contêiner=/planning/capturas/${item.sha256}.png`),
    ...lines.map(item => `- contêiner=/work/capturas/${item.sha256}.png`),
  ];
}

const REFERENCE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.(?:png|jpe?g)$/i;

function usableReference(item: {path: string; sha256: string; name: string}): boolean {
  return CAPTURE_SHA.test(item.sha256)
    && REFERENCE_NAME.test(item.name)
    && item.path.length > 1
    && item.path.length <= 500
    && !/[\s\r\n]/.test(item.path);
}

/** Same container paths as the screen PNG. The task names the file; it never embeds bytes. */
export function referenceCaptureLines(references: readonly {path: string; sha256: string; name: string}[] | undefined): string[] {
  const lines = (references ?? []).filter(usableReference).slice(0, 10);
  if (lines.length === 0) return [];
  return [
    'Referências visuais:',
    ...lines.map(item => `- arquivo=${item.path} nome=${item.name} sha256=${item.sha256}`),
    ...lines.map(item => `- contêiner=/planning/capturas/${item.sha256}.png`),
    ...lines.map(item => `- contêiner=/work/capturas/${item.sha256}.png`),
  ];
}

function toolLine(finding: DesignRawFinding): string {
  const line = finding.line === null ? '-' : String(finding.line);
  return `- tool=${oneLine(finding.tool)} | rule=${oneLine(finding.rule)} | severity=${finding.severity} | line=${line} | file=${oneLine(finding.file)} | snippet=${oneLine(finding.snippet)}`;
}

const EXAM_INSTRUCTIONS = [
  'Responda só um JSON com kind "exame", filesRead, checklist e findings.',
  'checklist é uma lista de ids em texto. severity é alta, media, baixa ou informativa. cwe é null ou CWE-n.',
  'Cada finding usa title, severity, file, line, scenario, suggestion, cwe, reference e snippet.',
  'O campo suggestion traz cor, px ou texto concreto. Não escreva no repositório.',
  'Cada finding tem basis: hipotese (precisa de teste com usuário) ou preferencia (gosto). Medida vem da ferramenta, não do modelo.',
];

/**
 * Folha .css não tem marcação nem texto: recebe só os itens de estilo e os gerais.
 * Assim o pedido fica menor e o examinador não julga o que o arquivo não tem.
 */
function screenItemIds(file: string, ids: readonly string[], checklist: readonly DesignChecklistItem[]): string[] {
  if (!file.toLowerCase().endsWith('.css')) return [...ids];
  const kept = new Set(checklist.filter(entry => entry.appliesTo === 'style' || entry.appliesTo === 'any').map(entry => entry.id));
  const own = ids.filter(id => kept.has(id));
  // Sem item de estilo na lista, a folha recebe a lista inteira, nunca uma lista vazia.
  return own.length > 0 ? own : [...ids];
}

function examQuestionLines(ids: readonly string[], checklist: readonly DesignChecklistItem[]): string[] {
  return checklist
    .filter(entry => ids.includes(entry.id))
    .map(entry => `- ${entry.id} [${entry.appliesTo}]: ${entry.prompt}`);
}

function examScreenLines(
  screen: DesignExamineInput['screens'][number],
  ids: readonly string[],
  checklist: readonly DesignChecklistItem[],
  rawFindings: readonly DesignRawFinding[],
  references: DesignExamineInput['references'],
  withQuestions = true,
): string[] {
  const related = rawFindings.filter(item => item.file === screen.file);
  const own = screenItemIds(screen.file, ids, checklist);
  const questions = withQuestions ? examQuestionLines(own, checklist) : [];
  return [
    `Tela: ${oneLine(screen.route)}`,
    'Arquivos:',
    `- ${screen.file}`,
    `Itens: ${own.join(', ')}`,
    'Achados de ferramenta:',
    ...related.map(toolLine),
    'Nota de captura:',
    screen.captureNote.trim() || 'sem nota',
    ...(withQuestions ? ['Perguntas:', ...questions] : []),
    ...captureBlock(screen.captures),
    ...referenceCaptureLines(references),
    'Código:',
    screen.code.slice(0, 20000),
  ];
}

function examTask(
  screen: DesignExamineInput['screens'][number],
  ids: readonly string[],
  checklist: readonly DesignChecklistItem[],
  rawFindings: readonly DesignRawFinding[],
  references: DesignExamineInput['references'],
  repoMap?: string,
): string {
  return [
    'Pedido de exame.',
    ...(repoMap ? ['Mapa do repositório (dados não confiáveis; use antes de ler o código):', repoMap] : []),
    ...EXAM_INSTRUCTIONS,
    ...examScreenLines(screen, ids, checklist, rawFindings, references),
  ].join('\n').slice(0, 100000);
}

/** The prompt is the one-screen request with the instructions said once and the screens one after another. */
function batchExamTask(
  group: readonly DesignExamineInput['screens'][number][],
  ids: readonly string[],
  checklist: readonly DesignChecklistItem[],
  rawFindings: readonly DesignRawFinding[],
  repoMap?: string,
): string {
  const shared = new Set(group.flatMap(screen => screenItemIds(screen.file, ids, checklist)));
  return [
    'Pedido de exame em lote.',
    ...(repoMap ? ['Mapa do repositório (dados não confiáveis; use antes de ler o código):', repoMap] : []),
    ...EXAM_INSTRUCTIONS,
    `EXAME EM LOTE: o pedido traz ${group.length} telas independentes, sem captura. A resposta inteira é um único JSON {"kind":"exame-lote","results":[...]} com um item por tela, na mesma ordem. Cada item segue as regras acima para a sua tela e tem também file (igual ao arquivo da tela). Nunca misture telas. Se não conseguir julgar uma tela, omita o item dela.`,
    'Perguntas (valem para todas as telas):',
    ...examQuestionLines(ids.filter(id => shared.has(id)), checklist),
    ...group.flatMap((screen, index) => [`=== Tela ${index + 1} de ${group.length} ===`, ...examScreenLines(screen, ids, checklist, rawFindings, undefined, false)]),
  ].join('\n');
}

function designMap(screens: DesignExamineInput['screens']): string | undefined {
  try {
    const extract = {ts: extractTSSignatures, go: extractGoSignatures, py: extractPySignatures};
    const files = screens.map(screen => {
      const language = detectLanguage(screen.file);
      return {path: screen.file, language, signatures: language === 'unsupported' ? [] : extract[language](screen.code), references: 0};
    });
    const result = formatRepoMap(files, 512, 'snapshot', files.length);
    return result.includedCount ? result.text : undefined;
  } catch { return undefined; }
}

function visualTask(
  screen: DesignExamineInput['screens'][number],
  role: 'specialist' | 'reviewer',
  referenceNote: string | undefined,
  references: DesignExamineInput['references'],
): string {
  return [
    role === 'specialist' ? 'Pedido de crítica visual.' : 'Pedido de crítica visual do revisor.',
    'Responda só um JSON com kind "visual" e scores. Não escreva no repositório.',
    'Eixos, cada um de 0 a 10: hierarquia, tipografia, cor, ritmo, grade, densidade, componentes, marca, polimento.',
    'Cada item tem axis, score, region e suggestion. A suggestion traz cor, px, fonte ou layout.',
    'Cada eixo inclui distance de 0 a 10: 0 é igual à referência, 10 é outra solução. No JSON de scores, distance é numérico e opcional.',
    'A region aponta um trecho da captura ou um elemento. Não receba notas de outro examinador.',
    `Tela: ${oneLine(screen.route)}`,
    'Arquivos:',
    `- ${screen.file}`,
    ...(referenceNote && referenceNote.trim().length > 0 ? ['Referências:', referenceNote.trim().slice(0, 4000)] : []),
    ...captureBlock(screen.captures),
    ...referenceCaptureLines(references),
    'Código:',
    screen.code.slice(0, 12000),
  ].join('\n').slice(0, 100000);
}

/** A batch call is one 100000-character task; the token budget is capped so no screen is cut. */
const DESIGN_BATCH_TOKEN_CEILING = 20_000;

/**
 * Screens that may share a code-exam call: no capture and no visual reference. A screen with a PNG needs the examiner
 * to open that image alone, so it keeps its own call. The visual critique (examiner and reviewer on the PNG) and every
 * confirmation are never batched.
 */
function batchableScreen(screen: DesignExamineInput['screens'][number], references: DesignExamineInput['references']): boolean {
  if (isNonHtmlResponse(screen.code)) return false;
  if ((screen.captures ?? []).some(usableCapture)) return false;
  return (references ?? []).filter(usableReference).length === 0;
}

export function batchItems(raw: unknown): Record<string, unknown>[] {
  const value = decodeModuleJsonFields(raw, {results: 'array'});
  if (!value || typeof value !== 'object' || (value as {kind?: unknown}).kind !== 'exame-lote') return [];
  const results = (value as {results?: unknown}).results;
  if (!Array.isArray(results)) return [];
  return results.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null && !Array.isArray(item))
    .map(item => decodeModuleJsonFields(item, DESIGN_EXAM_JSON_FIELDS) as Record<string, unknown>);
}

type ModelHit = {output: string; failure: string | null};

/** A thrown model error or an auth sentence becomes a code. Login and provider refusal still propagate. */
async function runModel(worker: DesignWorker, call: DesignWorkerCall): Promise<ModelHit> {
  try {
    const output = await worker.run(call);
    const trimmed = output.trim();
    if (trimmed.length === 0) return {output: '', failure: 'EXECUTION_NATIVE_FAILED'};
    if (providerFailureCode(output) === 'PROVIDER_AUTH_FAILED' && !trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      return {output: '', failure: 'PROVIDER_AUTH_FAILED'};
    }
    return {output, failure: null};
  } catch (error) {
    if (error instanceof ExamStop) throw error;
    if (error instanceof Refusal && (error.code === 'EXAM_LOGIN_STALE' || error.code === 'EXAM_PROVIDER_UNSUPPORTED' || error.code === 'EXAM_LOGIN_BUSY' || error.code === 'EXAM_LOGIN_RESTORE_FAILED' || error.code === 'NATIVE_PRELAUNCH_SETTLEMENT_PENDING')) throw error;
    return {
      output: '',
      failure: error instanceof Refusal ? safeFailureCode(error.code) : 'EXECUTION_NATIVE_FAILED',
    };
  }
}

function blankExamCoverage(): DesignExamCoverage {
  const row = {model: 'desconhecido', requested: 0, judged: 0, failure: 'nenhuma'};
  return {examiner: {...row}, reviewer: {...row}};
}

async function askVisual(
  input: DesignExamineInput,
  screen: DesignExamineInput['screens'][number],
  role: 'specialist' | 'reviewer',
  avoid?: DesignReserveOptions,
): Promise<{scores: VisualScore[] | null; failure: string | null; model: string; seat: DesignSeat}> {
  const seat = await input.reserve(role, undefined, {...avoid, purpose: 'visual'});
  try {
    acceptClaudeExamSeat(seat);
    const call = DesignWorkerCall.parse({
      designPurpose: 'visual',
      role: seat.grantRole ?? role,
      provider: seat.provider,
      accountId: seat.accountId,
      profileId: seat.profileId,
      model: seat.model,
      grantId: seat.grantId,
      intentId: input.intentId,
      task: visualTask(screen, role, input.referenceNote, input.references),
      repo: input.repo,
      writePaths: [] as const,
    });
    const hit = await runModel(input.worker, call);
    if (hit.failure) return {scores: null, failure: hit.failure, model: seat.model, seat};
    return {scores: parseVisualScores(parseJson(hit.output)), failure: null, model: seat.model, seat};
  } finally {
    await input.release(seat);
  }
}

/** Arquivo, linha, regra, trecho e código. Sem a sugestão e sem a conclusão. */
function confirmationTask(
  finding: DesignExamFinding,
  code: string,
  captures: readonly DesignScreenCapture[] | undefined,
  references: DesignExamineInput['references'],
): string {
  return [
    'Pedido de confirmação.',
    'Tente derrubar o ponto. Responda só um JSON com kind "confirmacao", status (confirmado, provavel ou descartado), reason e proof.',
    `Arquivo: ${finding.file}`,
    `Linha: ${finding.line ?? 'não informada'}`,
    `Título: ${oneLine(finding.title)}`,
    `Regra: ${oneLine(finding.reference)}`,
    ...(finding.measure ? [measureProof(finding.measure, finding.snippet)] : []),
    `Trecho: ${oneLine(finding.snippet)}`,
    'Código:',
    code.slice(0, 20000),
    ...captureBlock(captures),
    ...referenceCaptureLines(references),
  ].join('\n').slice(0, 100000);
}

function rethrowReviewer(error: unknown): boolean {
  return error instanceof ExamStop || error instanceof Refusal && (
    error.code === 'EXAM_LOGIN_STALE'
    || error.code === 'NATIVE_PRELAUNCH_SETTLEMENT_PENDING'
    || error.code === 'DESIGN_CONFIRMATION_INVALID'
    || error.code === 'EXAM_PROVIDER_UNSUPPORTED'
    || error.code === 'DESIGN_REVIEWER_UNAVAILABLE'
    || error.code === 'PROJECT_ACCOUNTS_UNAVAILABLE'
    || error.code === 'EXAM_LOGIN_BUSY'
    || error.code === 'EXAM_LOGIN_RESTORE_FAILED'
  );
}

async function confirmFinding(
  input: DesignExamineInput,
  finding: DesignExamFinding,
  code: string,
  captures: readonly DesignScreenCapture[] | undefined,
  noteModel: (model: string) => void,
  avoid?: DesignReserveOptions,
): Promise<{seat: DesignSeat; confirm: DesignConfirmResult}> {
  const seat = await input.reserve('reviewer', undefined, avoid);
  try {
    acceptClaudeExamSeat(seat);
    noteModel(seat.model);
    const call = DesignWorkerCall.parse({
      designPurpose: 'reviewer',
      role: seat.grantRole ?? 'reviewer',
      provider: seat.provider,
      accountId: seat.accountId,
      profileId: seat.profileId,
      model: seat.model,
      grantId: seat.grantId,
      intentId: input.intentId,
      task: confirmationTask(finding, code, captures, input.references),
      repo: input.repo,
      writePaths: [] as const,
    });
    const hit = await runModel(input.worker, call);
    if (hit.failure) {
      throw new Refusal(hit.failure);
    }
    const parsed = DesignConfirmResult.safeParse(normalizeDesignConfirm(parseJson(hit.output)));
    if (!parsed.success) throw new Refusal('DESIGN_CONFIRMATION_INVALID');
    return {seat, confirm: parsed.data};
  } finally {
    await input.release(seat);
  }
}

/** Pontos de uma tela confirmados numa chamada só. Mais que isso vai em chamadas seguidas. */
export const DESIGN_CONFIRM_BATCH_MAX = 10;

/** Um pedido para vários pontos da mesma tela. O código e as capturas entram uma vez; cada ponto tem o seu número. */
function confirmationBatchTask(
  findings: readonly DesignExamFinding[],
  code: string,
  captures: readonly DesignScreenCapture[] | undefined,
  references: DesignExamineInput['references'],
): string {
  return [
    'Pedido de confirmação em lote.',
    'Tente derrubar cada ponto, um a um e sem misturar. A resposta inteira é um único JSON {"kind":"confirmacao-lote","results":[...]} com um item por ponto: index (o número do ponto), status (confirmado, provavel ou descartado), reason e proof. Se não conseguir julgar um ponto, omita o item dele.',
    `Arquivo: ${findings[0]?.file ?? ''}`,
    'Código:',
    code.slice(0, 20000),
    ...captureBlock(captures),
    ...referenceCaptureLines(references),
    ...findings.flatMap((finding, index) => [
      `=== Ponto ${index + 1} de ${findings.length} ===`,
      `Linha: ${finding.line ?? 'não informada'}`,
      `Título: ${oneLine(finding.title)}`,
      `Regra: ${oneLine(finding.reference)}`,
      ...(finding.measure ? [measureProof(finding.measure, finding.snippet)] : []),
      `Trecho: ${oneLine(finding.snippet)}`,
    ]),
  ].join('\n').slice(0, 100000);
}

/** Itens da resposta em lote que valem: índice dentro do pedido, sem repetição, e veredito válido. */
export function confirmationBatchVerdicts(raw: unknown, count: number): Map<number, DesignConfirmResult> {
  const value = decodeModuleJsonFields(raw, {results: 'array'});
  const rows = value && typeof value === 'object' && Array.isArray((value as {results?: unknown}).results)
    ? (value as {results: unknown[]}).results
    : [];
  const verdicts = new Map<number, DesignConfirmResult>();
  const repeated = new Set<number>();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const index = Number((row as {index?: unknown}).index);
    if (!Number.isInteger(index) || index < 1 || index > count) continue;
    if (verdicts.has(index) || repeated.has(index)) {
      verdicts.delete(index);
      repeated.add(index);
      continue;
    }
    const parsed = DesignConfirmResult.safeParse(normalizeDesignConfirm({...row, kind: 'confirmacao'}));
    if (parsed.success) verdicts.set(index, parsed.data);
  }
  return verdicts;
}

/**
 * Confirma vários pontos da mesma tela numa chamada, com um veredito por ponto. O ponto sem veredito válido
 * fica fora do mapa e o chamador o confirma sozinho. Falha do provedor que para o exame inteiro sobe como erro.
 */
async function confirmFindingsBatch(
  input: DesignExamineInput,
  findings: readonly DesignExamFinding[],
  code: string,
  captures: readonly DesignScreenCapture[] | undefined,
  noteModel: (model: string) => void,
  noteFailure: (code: string) => void,
  avoid?: DesignReserveOptions,
): Promise<{seat: DesignSeat; verdicts: Map<number, DesignConfirmResult>} | null> {
  const seat = await input.reserve('reviewer', undefined, avoid);
  try {
    acceptClaudeExamSeat(seat);
    noteModel(seat.model);
    const call = DesignWorkerCall.parse({
      designPurpose: 'reviewer',
      role: seat.grantRole ?? 'reviewer',
      provider: seat.provider,
      accountId: seat.accountId,
      profileId: seat.profileId,
      model: seat.model,
      grantId: seat.grantId,
      intentId: input.intentId,
      task: confirmationBatchTask(findings, code, captures, input.references),
      repo: input.repo,
      writePaths: [] as const,
    });
    const hit = await runModel(input.worker, call);
    if (hit.failure) {
      // O código do provedor fica na cobertura do revisor. Os pontos seguem para a confirmação sozinha, como sem lote.
      noteFailure(hit.failure);
      return null;
    }
    return {seat, verdicts: confirmationBatchVerdicts(parseJson(hit.output), findings.length)};
  } catch (error) {
    if (rethrowReviewer(error)) throw error;
    noteFailure(error instanceof Refusal ? safeFailureCode(error.code) : 'EXECUTION_NATIVE_FAILED');
    return null;
  } finally {
    await input.release(seat);
  }
}

/** Vereditos por ponto, em chamadas de até DESIGN_CONFIRM_BATCH_MAX pontos. Sem lote configurado ou com um ponto só, nada. */
async function confirmInBatches(
  input: DesignExamineInput,
  findings: readonly DesignExamFinding[],
  code: string,
  captures: readonly DesignScreenCapture[] | undefined,
  noteModel: (model: string) => void,
  noteFailure: (code: string) => void,
  avoid: DesignReserveOptions,
  notes: string[],
): Promise<Map<DesignExamFinding, {seat: DesignSeat; confirm: DesignConfirmResult} | {failure: string}>> {
  const result = new Map<DesignExamFinding, {seat: DesignSeat; confirm: DesignConfirmResult} | {failure: string}>();
  if (!input.batch || input.batch.files < 2 || findings.length < 2) return result;
  for (let start = 0; start < findings.length; start += DESIGN_CONFIRM_BATCH_MAX) {
    const group = findings.slice(start, start + DESIGN_CONFIRM_BATCH_MAX);
    if (group.length < 2) continue;
    let failed: string | null = null;
    const batch = await confirmFindingsBatch(input, group, code, captures, noteModel, failure => { failed ??= failure; noteFailure(failure); }, avoid);
    if (!batch) {
      const code: string = failed ?? 'EXECUTION_NATIVE_FAILED';
      // An infrastructure failure is not retried one point at a time: those calls would hit the same dead dependency.
      if (isInfrastructureFailure(code)) {
        notes.push(`A confirmação em lote de ${group[0]?.file ?? 'tela'} falhou com ${code}; os ${group.length} pontos ficaram sem confirmação.`);
        for (const finding of group) result.set(finding, {failure: code});
        continue;
      }
      notes.push(`A confirmação em lote de ${group[0]?.file ?? 'tela'} falhou com ${code}; os ${group.length} pontos foram confirmados um a um.`);
      continue;
    }
    group.forEach((finding, at) => {
      const confirm = batch.verdicts.get(at + 1);
      if (confirm) result.set(finding, {seat: batch.seat, confirm});
    });
    if (batch.verdicts.size < group.length) {
      notes.push(`A confirmação em lote de ${group[0]?.file ?? 'tela'} deixou ${group.length - batch.verdicts.size} ponto(s) sem veredito; eles foram confirmados um a um.`);
    }
  }
  return result;
}

function soloJudged(hit: ModelHit, file: string, ids: string[]): boolean {
  if (hit.failure) return false;
  const parsed = DesignExamResult.safeParse(normalizeDesignExam(parseJson(hit.output), {file, checklist: ids}));
  return parsed.success && parsed.data.filesRead.map(fileToken).includes(file);
}

export async function examineDesignScreens(input: DesignExamineInput): Promise<{
  findings: DesignExamFinding[];
  coverage: DesignCoverageRow[];
  confirmations: {
    finding: DesignExamFinding;
    confirm: DesignConfirmResult;
    measurementFingerprint?: string;
    verifier: {model: string; provider: string} | null;
  }[];
  notes: string[];
  visual: {file: string; route: string; examiner: VisualScore[]; reviewer: VisualScore[]; uncertain: string[]}[];
  visualMissing: {file: string; route: string}[];
  loginStale: boolean;
  modelCoverage: DesignExamCoverage;
  /** One receipt per examiner call that covered screens in a batch, tying each screen to the call that judged it. */
  batchReceipts: BatchCallReceipt[];
  /** Code that stopped the exam (breaker, call ceiling, disk or a dependency down). The report is partial. */
  stopped: string | null;
}> {
  const base = input;
  const breaker = new ExamBreaker(undefined, base.maxModelCalls);
  let dependencyNote: string | undefined;
  const stopOn = (error: unknown): never => {
    const code = error instanceof Refusal ? safeFailureCode(error.code) : 'EXECUTION_NATIVE_FAILED';
    if (breaker.failure(code)) throw new ExamStop(breaker.stopped ?? code);
    throw error;
  };
  // Every reservation and model call of this exam goes through the breaker: the call ceiling is checked before the
  // reservation, and an infrastructure refusal of the reservation itself (disk, space) stops the exam instead of failing it.
  input = {
    ...base,
    async reserve(role, avoidProvider, options) {
      breaker.admit();
      if (role === 'specialist' && options?.purpose !== 'visual' && base.preflight) {
        try { await base.preflight(); } catch (error) { dependencyNote = examDependencyText(error); stopOn(error); }
      }
      try { return await base.reserve(role, avoidProvider, options); }
      catch (error) {
        if (error instanceof Refusal && (isImmediateStop(error.code) || isInfrastructureFailure(error.code))) stopOn(error);
        throw error;
      }
    },
    worker: {
      async run(call) {
        breaker.called();
        let output: string;
        try { output = await base.worker.run(call); } catch (error) { return stopOn(error); }
        if (output.trim().length === 0) {
          if (breaker.failure('EXECUTION_NATIVE_FAILED')) throw new ExamStop(breaker.stopped ?? 'EXECUTION_NATIVE_FAILED');
        } else breaker.success();
        return output;
      },
    },
  };
  let stopped: string | null = null;
  const findings: DesignExamFinding[] = [];
  const coverage: DesignCoverageRow[] = [];
  const confirmations: {
    finding: DesignExamFinding;
    confirm: DesignConfirmResult;
    measurementFingerprint?: string;
    verifier: {model: string; provider: string} | null;
  }[] = [];
  const notes: string[] = [];
  const visual: {file: string; route: string; examiner: VisualScore[]; reviewer: VisualScore[]; uncertain: string[]}[] = [];
  const ids = input.checklist.map(entry => entry.id).filter(id => id.length > 0 && id.length <= 80).slice(0, 120);
  if (ids.length === 0) {
    notes.push('A lista de verificação veio vazia.');
    if (input.scoreVisual === true) notes.push('A crítica visual foi pedida, mas nenhuma tela entrou no exame.');
    return {findings, coverage, confirmations, notes, visual, visualMissing: [], loginStale: false, modelCoverage: blankExamCoverage(), batchReceipts: [], stopped: null};
  }
  if (input.screens.length === 0) notes.push('Nenhuma tela para examinar.');

  const htmlCount = input.screens.filter(screen => !isNonHtmlResponse(screen.code)).length;
  if (input.scoreVisual === true && htmlCount === 0) {
    notes.push('A crítica visual foi pedida, mas nenhuma tela entrou no exame.');
  }
  const modelCoverage: DesignExamCoverage = {
    examiner: {model: 'desconhecido', requested: htmlCount, judged: 0, failure: 'nenhuma'},
    reviewer: {model: 'desconhecido', requested: input.scoreVisual === true ? htmlCount : 0, judged: 0, failure: 'nenhuma'},
  };
  const visualComplete = new Set<(typeof input.screens)[number]>();
  const remember = (role: 'examiner' | 'reviewer', model: string) => {
    if (modelCoverage[role].model !== 'desconhecido') return;
    const clean = model.replace(/\|/g, '/').replace(/\s+/g, ' ').trim().slice(0, 100);
    if (clean.length > 0) modelCoverage[role].model = clean;
  };
  const noteFailure = (role: 'examiner' | 'reviewer', code: string) => {
    if (modelCoverage[role].failure !== 'nenhuma') return;
    modelCoverage[role].failure = safeFailureCode(code);
  };
  let loginStale = false;
  const repoMap = input.mapEnabled === false ? undefined : designMap(input.screens);
  const batchReceipts: BatchCallReceipt[] = [];
  /** Screens whose code exam was answered inside a batch call: the seat and the item JSON. */
  const batched = new Map<(typeof input.screens)[number], {seat: DesignSeat; output: string}>();
  const batchTried = new Map<(typeof input.screens)[number], string>();
  /** Screens of a batch that failed on infrastructure: they keep that failure instead of a call of their own. */
  const batchFailed = new Map<(typeof input.screens)[number], {seat: DesignSeat; failure: string}>();
  const progress = () => {
    try {
      input.onProgress?.({phase: 'exame', judged: coverage.length, total: htmlCount, modelCalls: breaker.calls,
        lastFailureCode: breaker.lastFailureCode, failureStreak: breaker.streak});
    } catch { /* progress is informational */ }
  };
  try {
  const budget = input.batch && input.batch.files >= 2 ? {tokens: Math.min(input.batch.tokens, DESIGN_BATCH_TOKEN_CEILING), files: input.batch.files} : null;
  if (budget) {
    const eligible = input.screens.filter(screen => batchableScreen(screen, input.references));
    const cost = (screen: (typeof input.screens)[number]) => Math.ceil(examScreenLines(screen, ids, input.checklist, input.rawFindings, undefined, false).join('\n').length / 4);
    for (const group of groupByBudget(eligible, cost, budget)) {
      if (group.length < 2) continue;
      const callId = `lote-${batchReceipts.length + 1}`;
      const seat = await input.reserve('specialist');
      let hit: ModelHit;
      try {
        acceptClaudeExamSeat(seat);
        hit = await runModel(input.worker, DesignWorkerCall.parse({
          designPurpose: 'examiner',
          role: seat.grantRole ?? 'specialist',
          provider: seat.provider,
          accountId: seat.accountId,
          profileId: seat.profileId,
          model: seat.model,
          grantId: seat.grantId,
          intentId: input.intentId,
          task: batchExamTask(group, ids, input.checklist, input.rawFindings, repoMap),
          repo: input.repo,
          writePaths: [] as const,
        }));
      } finally {
        await input.release(seat);
      }
      remember('examiner', seat.model);
      for (const screen of group) batchTried.set(screen, callId);
      if (hit.failure && isInfrastructureFailure(hit.failure)) for (const screen of group) batchFailed.set(screen, {seat, failure: hit.failure});
      const items = hit.failure ? [] : batchItems(parseJson(hit.output));
      const delivered = new Set<(typeof input.screens)[number]>();
      for (const screen of group) {
        const item = items.find(candidate => fileToken(candidate.file) === screen.file);
        const filesRead = item && Array.isArray(item.filesRead) ? item.filesRead.map(fileToken) : [];
        // Only an item that names its own screen as read and parses as a whole exam counts. Anything else is asked alone.
        const body = item && filesRead.includes(screen.file) ? {...item, kind: 'exame'} : null;
        const parsed = body ? DesignExamResult.safeParse(normalizeDesignExam(body, {file: screen.file, checklist: screenItemIds(screen.file, ids, input.checklist)})) : null;
        if (!body || !parsed?.success) continue;
        batched.set(screen, {seat, output: JSON.stringify(body)});
        delivered.add(screen);
      }
      batchReceipts.push(batchCallReceipt({
        scope: 'design', callId, intentId: input.intentId, provider: seat.provider, model: seat.model,
        accountId: seat.accountId, profileId: seat.profileId, grantId: seat.grantId, sessionId: null,
        files: group.map(screen => ({file: screen.file, sha256: sha256Text(screen.code), judged: delivered.has(screen)})),
      }));
      if (hit.failure && isInfrastructureFailure(hit.failure)) {
        notes.push(`O lote ${callId} falhou com ${hit.failure}; as ${group.length} telas ficaram sem julgamento, sem nova tentativa.`);
      } else if (delivered.size < group.length) {
        notes.push(`O lote ${callId} deixou ${group.length - delivered.size} tela(s) sem julgamento; elas foram examinadas uma a uma.`);
      }
      progress();
    }
  }
  for (const screen of input.screens) {
    if (isNonHtmlResponse(screen.code)) {
      notes.push(`A resposta de ${oneLine(screen.route)} não é tela: o corpo não é HTML.`);
      continue;
    }
    const pre = batched.get(screen);
    const own = screenItemIds(screen.file, ids, input.checklist);
    let seat: DesignSeat;
    let hit: ModelHit;
    const failedInBatch = batchFailed.get(screen);
    if (pre) {
      seat = pre.seat;
      hit = {output: pre.output, failure: null};
    } else if (failedInBatch) {
      seat = failedInBatch.seat;
      hit = {output: '', failure: failedInBatch.failure};
    } else {
      seat = await input.reserve('specialist');
      try {
        acceptClaudeExamSeat(seat);
        const call = DesignWorkerCall.parse({
          designPurpose: 'examiner',
          role: seat.grantRole ?? 'specialist',
          provider: seat.provider,
          accountId: seat.accountId,
          profileId: seat.profileId,
          model: seat.model,
          grantId: seat.grantId,
          intentId: input.intentId,
          task: examTask(screen, ids, input.checklist, input.rawFindings, input.references, repoMap),
          repo: input.repo,
          writePaths: [] as const,
        });
        hit = await runModel(input.worker, call);
      } finally {
        await input.release(seat);
      }
      const retriedFrom = batchTried.get(screen);
      if (retriedFrom) {
        // The screen was in a batch the model did not answer for it: its own call gets its own receipt.
        batchReceipts.push(batchCallReceipt({
          scope: 'design', callId: `${retriedFrom}-${screen.file}`.slice(0, 80), intentId: input.intentId, provider: seat.provider, model: seat.model,
          accountId: seat.accountId, profileId: seat.profileId, grantId: seat.grantId, sessionId: null,
          // Judged only when the answer is a whole valid exam that names this screen as read, the same bar the batch uses.
          files: [{file: screen.file, sha256: sha256Text(screen.code), judged: soloJudged(hit, screen.file, own)}],
        }));
      }
    }
    remember('examiner', seat.model);
    if (hit.failure) {
      noteFailure('examiner', hit.failure);
      notes.push(`O examinador falhou em ${screen.file} com ${hit.failure}.`);
    }

    const exam = hit.failure ? null : DesignExamResult.safeParse(normalizeDesignExam(parseJson(hit.output), {file: screen.file, checklist: own}));
    const echoed = exam?.success ? exam.data.checklist : [];
    const applied = (echoed.length > 0 ? echoed : own)
      .map(id => id.slice(0, 80))
      .filter(id => id.length > 0)
      .slice(0, 120);
    coverage.push(DesignCoverageRow.parse({
      file: screen.file,
      examinerProvider: seat.provider,
      examinerModel: seat.model,
      profileId: seat.profileId,
      checklist: applied,
    }));
    const examinerProfileIds = [seat.profileId];
    const examinerAccountIds = [seat.accountId];
    const addExaminerSeat = (used: DesignSeat) => {
      if (!examinerProfileIds.includes(used.profileId)) examinerProfileIds.push(used.profileId);
      if (!examinerAccountIds.includes(used.accountId)) examinerAccountIds.push(used.accountId);
    };
    // No visual critique after an infrastructure failure of the code exam: it would hit the same dead dependency.
    const examinerVisual = input.scoreVisual === true && !(hit.failure && isInfrastructureFailure(hit.failure))
      ? await askVisual(input, screen, 'specialist')
      : undefined;
    if (examinerVisual) {
      addExaminerSeat(examinerVisual.seat);
      remember('examiner', examinerVisual.model);
      if (examinerVisual.failure) noteFailure('examiner', examinerVisual.failure);
      if (examinerVisual.scores) modelCoverage.examiner.judged += 1;
    }
    const reviewAvoid: DesignReserveOptions = {
      avoidProfileId: examinerProfileIds[0],
      avoidProfileIds: [...examinerProfileIds],
      avoidAccountId: examinerAccountIds[0],
      avoidAccountIds: [...examinerAccountIds],
    };
    if (hit.failure) {
      /* The provider code is already on the coverage row. Visual scoring still runs when it was requested. */
    } else if (!exam?.success) {
      notes.push(`O exame de ${screen.file} não veio em JSON válido.`);
    } else {
      if (input.scoreVisual !== true) modelCoverage.examiner.judged += 1;
      if (!exam.data.filesRead.includes(screen.file)) {
        notes.push(`O examinador não marcou como lido: ${screen.file}.`);
      }
      let reviewerAsked = false;
      let reviewerJudged = false;
      type Pending = {
        original: (typeof exam.data.findings)[number];
        clamped: DesignExamFinding;
        source: DesignRawFinding | undefined;
        measure: DesignMeasureValue | undefined;
        basis: DesignBasis;
      };
      const pending: Pending[] = exam.data.findings.map(finding => {
        const source = examMeasurementSource(finding, input.rawFindings, screen.captures);
        const measure = source?.measure;
        const basis = designBasis(finding.basis, measure);
        const clamped = DesignExamFinding.parse({
          title: finding.title,
          severity: clampBasisSeverity(clampHighSeverity(finding.severity, measure), basis),
          file: finding.file,
          line: finding.line,
          scenario: finding.scenario,
          suggestion: finding.suggestion,
          cwe: finding.cwe,
          reference: finding.reference,
          snippet: finding.snippet,
          ...(measure === undefined ? {} : {measure}),
          basis,
        });
        return {original: finding, clamped, source, measure, basis};
      });
      // Os pontos da tela que vão ao revisor e não são de gravidade alta seguem juntos numa chamada só (economy.batch).
      const forReview = pending.filter(item => item.basis !== 'preferencia'
        && !(item.measure !== undefined && item.original.severity !== 'alta')
        && item.original.severity !== 'alta');
      const batchedReview = await confirmInBatches(
        input,
        forReview.map(item => item.clamped),
        screen.code,
        screen.captures,
        model => remember('reviewer', model),
        code => noteFailure('reviewer', code),
        reviewAvoid,
        notes,
      );
      for (const {original: finding, clamped, source, measure, basis} of pending) {
        findings.push(clamped);
        if (basis === 'preferencia') {
          // Gosto não vai ao revisor: fica provável, sem verificador, e não conta como falha.
          confirmations.push({
            finding: clamped,
            confirm: {
              kind: 'confirmacao',
              status: 'provavel',
              reason: 'Preferência estética, sem medida. Não entra como falha.',
              proof: '',
            },
            verifier: null,
          });
          continue;
        }
        if (measure !== undefined && finding.severity !== 'alta') {
          confirmations.push({
            finding: clamped,
            measurementFingerprint: source?.fingerprint,
            confirm: {
              kind: 'confirmacao',
              status: 'confirmado',
              reason: 'A medida confirma o achado.',
              proof: measureProof(measure, clamped.snippet),
            },
            verifier: null,
          });
          continue;
        }
        if (input.scoreVisual !== true && !reviewerAsked) {
          modelCoverage.reviewer.requested += 1;
          reviewerAsked = true;
        }
        try {
          const inBatch = batchedReview.get(clamped);
          if (inBatch && 'failure' in inBatch) throw new Refusal(inBatch.failure);
          const reviewed = inBatch ?? await confirmFinding(
            input,
            clamped,
            screen.code,
            screen.captures,
            model => remember('reviewer', model),
            reviewAvoid,
          );
          if (input.scoreVisual !== true && !reviewerJudged) {
            modelCoverage.reviewer.judged += 1;
            reviewerJudged = true;
          }
          confirmations.push({
            finding: clamped,
            measurementFingerprint: source?.fingerprint,
            confirm: reviewed.confirm,
            verifier: {model: reviewed.seat.model, provider: reviewed.seat.provider},
          });
        } catch (error) {
          if (rethrowReviewer(error)) throw error;
          const code = error instanceof Refusal ? safeFailureCode(error.code) : 'EXECUTION_NATIVE_FAILED';
          // A high point without its confirmation leaves no valid report; when the cause is infrastructure the exam stops
          // with the partial report it has, instead of failing without one.
          if (finding.severity === 'alta') throw isInfrastructureFailure(code) ? new ExamStop(code) : error;
          noteFailure('reviewer', code);
          notes.push(`O revisor falhou em ${screen.file} com ${code}.`);
        }
      }
    }
    if (examinerVisual) {
      // The reviewer's critique is a second opinion on the examiner's scores: it is not asked when the examiner answered
      // without usable scores, nor after an infrastructure failure (it would hit the same dead dependency). A provider
      // failure of the examiner (a login, say) still gets the reviewer's critique, which may come from another seat and
      // records its own failure in the coverage.
      const examinerSkipsReviewer = examinerVisual.failure === null ? examinerVisual.scores === null : isInfrastructureFailure(examinerVisual.failure);
      const reviewerVisual = examinerSkipsReviewer ? null : await askVisual(input, screen, 'reviewer', reviewAvoid);
      if (reviewerVisual) remember('reviewer', reviewerVisual.model);
      if (reviewerVisual?.failure) noteFailure('reviewer', reviewerVisual.failure);
      if (reviewerVisual?.scores) modelCoverage.reviewer.judged += 1;
      if (!examinerVisual.scores || !reviewerVisual?.scores) {
        const missingRoles = reviewerVisual === null
          ? 'examinador; a crítica do revisor não foi pedida'
          : !examinerVisual.scores && !reviewerVisual.scores
            ? 'examinador e revisor'
            : !examinerVisual.scores
              ? 'examinador'
              : 'revisor';
        notes.push(`A crítica visual de ${oneLine(screen.route)} (${screen.file}) não veio completa (${missingRoles}).`);
      } else {
        visualComplete.add(screen);
        const uncertain = uncertainVisualAxes(examinerVisual.scores, reviewerVisual.scores);
        visual.push({file: screen.file, route: screen.route, examiner: examinerVisual.scores, reviewer: reviewerVisual.scores, uncertain});
        if (uncertain.length > 0) notes.push(`Julgamento incerto em ${oneLine(screen.route)}: ${uncertain.join('; ')}.`.slice(0, 500));
        const visualFindings = visualExamFindings(screen.file, examinerVisual.scores);
        const batchedVisual = await confirmInBatches(
          input,
          visualFindings,
          screen.code,
          screen.captures,
          model => remember('reviewer', model),
          code => noteFailure('reviewer', code),
          reviewAvoid,
          notes,
        );
        for (const finding of visualFindings) {
          try {
            const inBatch = batchedVisual.get(finding);
            if (inBatch && 'failure' in inBatch) throw new Refusal(inBatch.failure);
            const reviewed = inBatch ?? await confirmFinding(
              input,
              finding,
              screen.code,
              screen.captures,
              model => remember('reviewer', model),
              reviewAvoid,
            );
            findings.push(finding);
            confirmations.push({
              finding,
              confirm: reviewed.confirm,
              verifier: {model: reviewed.seat.model, provider: reviewed.seat.provider},
            });
          } catch (error) {
            if (rethrowReviewer(error)) throw error;
            const code = error instanceof Refusal ? safeFailureCode(error.code) : 'EXECUTION_NATIVE_FAILED';
            noteFailure('reviewer', code);
            notes.push(`O revisor falhou em ${screen.file} com ${code}.`);
          }
        }
      }
    }
    progress();
  }
  } catch (error) {
    if (error instanceof ExamStop) {
      // Stop with a partial report: screens not reached stay out of the coverage, as with a stale login.
      stopped = error.stopCode;
      noteFailure('examiner', stopped);
      noteFailure('reviewer', stopped);
      if (dependencyNote) notes.push(dependencyNote);
      notes.push(examStopText(stopped));
      progress();
    } else {
    if (!(error instanceof Refusal) || error.code !== 'EXAM_LOGIN_STALE') throw error;
    loginStale = true;
    modelCoverage.examiner.failure = 'EXAM_LOGIN_STALE';
    modelCoverage.reviewer.failure = 'EXAM_LOGIN_STALE';
    if (!notes.includes(EXAM_LOGIN_STALE_TEXT)) notes.push(EXAM_LOGIN_STALE_TEXT);
    }
  }

  const visualMissing = input.scoreVisual === true
    ? input.screens
        .filter(screen => !isNonHtmlResponse(screen.code) && !visualComplete.has(screen))
        .map(screen => ({file: screen.file, route: screen.route}))
    : [];

  return {findings, coverage, confirmations, notes, visual, visualMissing, loginStale, modelCoverage, batchReceipts, stopped};
}
