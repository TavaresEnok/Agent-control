import assert from 'node:assert/strict';
import {test} from 'node:test';
import {isPublicModuleRule} from '../src/module-exam-collector-proof.ts';
import {sanitizeText} from '../src/verification-modules-collector.ts';
import {Refusal} from '../src/contracts.ts';
import {guardReportMarkdown, moduleRawBody, renderModuleReadme} from '../src/verification-modules-report.ts';
import {hasKnownSecret} from '../src/verify-redact.ts';
import type {Achado} from '../src/verify-types.ts';

const base = {
  module: 'documentacao' as const, runId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', directoryName: 'dir',
  createdAt: new Date('2026-11-22T00:00:00Z'), commit: 'a'.repeat(40), note: 'Nota.', discarded: 0, toolCoverage: [],
};

// Mesma expressão de verification-modules-run.ts: a referência passa pelo filtro de entropia.
const ref = (tool: string, rule: string) =>
  isPublicModuleRule('documentacao', tool, rule) ? `${tool}:${rule}` : sanitizeText(`${tool}:${rule}`);

function achado(index: number, reference: string, severity: Achado['severity'], status: Achado['status']) {
  return {id: `ACH-${String(index).padStart(3, '0')}`, title: 't', severity, status, verifier: null, reference,
    where: {file: 'src/a.ts', line: 1}, scenario: 's', proof: 'p', suggestion: 'x', acceptance: 'y',
    sources: ['typedoc', 'R'], secretPreview: null} as unknown as Achado;
}

test('a contagem por gravidade mostra o total e os confirmados, e a tabela por regra mostra a inundação', () => {
  const achados = [
    achado(1, ref('typedoc', 'DOC-TYPEDOC-SIMBOLO-SEM-DOC'), 'media', 'provavel'),
    achado(2, ref('typedoc', 'DOC-TYPEDOC-SIMBOLO-SEM-DOC'), 'media', 'provavel'),
    achado(3, ref('typedoc', 'DOC-TYPEDOC-SIMBOLO-SEM-DOC'), 'media', 'provavel'),
    achado(4, ref('mermaid', 'DOC-MERMAID-SINTAXE-INVALIDA'), 'alta', 'confirmado'),
    achado(5, ref('mermaid', 'DOC-MERMAID-SINTAXE-INVALIDA'), 'alta', 'descartado'),
  ];
  const counts = {alta: 1, media: 0, baixa: 0, informativa: 0};
  const readme = renderModuleReadme({...base, total: achados.length, counts, achados});
  assert.ok(readme.includes('| Gravidade | Total sem descartados | Confirmados ou reabertos (nota de falha) |'));
  assert.ok(readme.includes('| média | 3 | 0 |'));
  assert.ok(readme.includes('| alta | 1 | 1 |'));
  assert.ok(readme.includes('| typedoc:DOC-TYPEDOC-SIMBOLO-SEM-DOC | 3 | média | provável 3 |'));
  assert.ok(readme.includes('| mermaid:DOC-MERMAID-SINTAXE-INVALIDA | 2 | alta | confirmado 1, descartado 1 |'));
  assert.match(readme, /Nota de falha: reprovado por achado confirmado ou reaberto de gravidade alta\./);

  const many = Array.from({length: 25}, (_, index) => achado(index + 1, `ferramenta:R-${index}`, 'baixa', 'provavel'));
  const limited = renderModuleReadme({...base, total: many.length, counts, achados: many});
  assert.ok(limited.includes('As 20 regras com mais achados, de 25.'));
  assert.equal(limited.split('\n').filter(line => line.startsWith('| ferramenta:R-')).length, 20);

  // Sem a lista de achados, a tabela continua a de antes.
  const legacy = renderModuleReadme({...base, total: 4, counts});
  assert.ok(legacy.includes('| Gravidade | Quantidade |'));
  assert.ok(legacy.includes('| alta | 1 |'));
  assert.ok(!legacy.includes('## Por regra'));
});

test('o bruto dos módulos 2 a 9 é conferido por valor: estrutura nossa passa, segredo real nunca chega ao arquivo', () => {
  const hash = 'f'.repeat(64);
  const ours = {coverage: [{tool: 'x', version: '1', status: 'ok', detail: 'd'}], findings: [], receipts: [{inputTokens: 5, key: hash, digest: 'e'.repeat(64)}]};
  const body = moduleRawBody(ours);
  const saved = JSON.parse(body) as typeof ours;
  assert.equal(saved.receipts[0]!.inputTokens, 5);
  assert.equal(saved.receipts[0]!.digest, 'e'.repeat(64));
  assert.deepEqual(saved.coverage, ours.coverage);
  assert.equal(moduleRawBody({password: {value: 'hunter2'}}).includes('hunter2'), false);
  const refused = (error: unknown) => error instanceof Refusal && error.code === 'VERIFY_SECRET_IN_REPORT';
  assert.throws(() => moduleRawBody({findings: [{evidence: `ghp_${'a'.repeat(20)}`}]}), refused);
  assert.throws(() => moduleRawBody({password: 'AKIAIOSFODNN7EXAMPLE'}), refused);
});

test('módulos: nome secreto em palavra única, segredo repetido no vizinho e nome de campo sob segredo nunca saem em claro', () => {
  const body = moduleRawBody({adminpassword: 'hunter2', findings: [{Secret: 'Xy7hunter2Q', Match: "const x = 'Xy7hunter2Q'"}],
    tokens: {hunter2secretvalue: 'user1'}, keystore: 'Zq8hunterXYZ', apiKeys: ['Zq8hunterABC'], inputTokens: 5});
  for (const secret of ['hunter2', 'Xy7hunter2Q', 'hunter2secretvalue', 'Zq8hunterXYZ', 'Zq8hunterABC']) assert.equal(body.includes(secret), false, secret);
  assert.equal((JSON.parse(body) as {inputTokens: number}).inputTokens, 5);
});

test('módulos: markdown com trecho citado é mascarado em vez de recusado, e a máscara não volta a casar', () => {
  const text = ['## ACH-001', '', '```yaml', 'password:', '  valorQualquer123', '```', '',
    "Trecho: `const url = 'postgres://u:senhaFicticia@host/base'`", ''].join('\n');
  assert.equal(hasKnownSecret(text), true);
  const body = guardReportMarkdown(text);
  for (const secret of ['valorQualquer123', 'senhaFicticia']) assert.equal(body.includes(secret), false, secret);
  assert.match(body, /pass… \(sha256:[0-9a-f]{64}\)/);
  assert.match(body, /post…/);
  assert.equal(body.includes('host/base'), true);
  assert.equal(hasKnownSecret(body), false);
  assert.equal(guardReportMarkdown(body), body);
});
