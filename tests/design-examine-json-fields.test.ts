import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {designBenchWorker} from '../src/design-bench.ts';
import {loadDesignChecklist} from '../src/design-checklist.ts';
import {batchItems, confirmationBatchVerdicts, examineDesignScreens, normalizeDesignExam, type DesignSeat} from '../src/design-examine.ts';
import {DesignExamResult, type DesignWorker} from '../src/design-types.ts';

// Respostas sintéticas com listas codificadas como string JSON.
const finding = {title: 'Contraste baixo no botão', severity: 'alta', file: 'src/Tela.tsx', line: 4, scenario: 'Texto cinza sobre fundo claro.',
  suggestion: 'Usar #1b1b1b.', reference: 'DESIGN-WCAG-143-CONTRASTE', snippet: 'color:#777'};
const fallback = {file: 'src/Tela.tsx', checklist: ['DESIGN-X']};

test('design: achado como string JSON é preservado; JSON inválido segue como antes', () => {
  const plain = DesignExamResult.parse(normalizeDesignExam({kind: 'exame', filesRead: ['src/Tela.tsx'], checklist: ['DESIGN-WCAG-143-CONTRASTE'], findings: [finding]}, fallback));
  const encoded = DesignExamResult.parse(normalizeDesignExam({kind: 'exame', filesRead: JSON.stringify(['src/Tela.tsx']),
    checklist: JSON.stringify(['DESIGN-WCAG-143-CONTRASTE']), findings: JSON.stringify([finding])}, fallback));
  assert.deepEqual(encoded, plain);
  assert.equal(encoded.findings.length, 1);
  // checklist como objeto codificado também vale, como já valia o objeto.
  assert.deepEqual(DesignExamResult.parse(normalizeDesignExam({kind: 'exame', filesRead: ['src/Tela.tsx'],
    checklist: JSON.stringify({'DESIGN-WCAG-143-CONTRASTE': 'ok'}), findings: []}, fallback)).checklist, ['DESIGN-WCAG-143-CONTRASTE']);
  const broken = DesignExamResult.parse(normalizeDesignExam({kind: 'exame', filesRead: '["src/Tela.tsx"', checklist: 'x', findings: '[{'}, fallback));
  assert.deepEqual(broken.findings, []);
  assert.deepEqual(broken.filesRead, ['src/Tela.tsx']);
  assert.deepEqual(broken.checklist, ['DESIGN-X']);
});

test('design: results do lote e da confirmação em lote como string JSON', () => {
  const item = {kind: 'exame', file: 'src/Tela.tsx', filesRead: ['src/Tela.tsx'], checklist: ['DESIGN-X'], findings: JSON.stringify([finding])};
  const items = batchItems({kind: 'exame-lote', results: JSON.stringify([item])});
  assert.equal(items.length, 1);
  assert.equal(DesignExamResult.parse(normalizeDesignExam(items[0], fallback)).findings.length, 1);
  assert.deepEqual(batchItems({kind: 'exame-lote', results: '[{'}), []);
  const verdicts = confirmationBatchVerdicts({kind: 'confirmacao-lote', results: JSON.stringify([{index: 1, status: 'confirmado', reason: 'r', proof: 'p'}])}, 1);
  assert.equal(verdicts.get(1)?.status, 'confirmado');
  assert.equal(confirmationBatchVerdicts({kind: 'confirmacao-lote', results: '[{"index":1'}, 1).size, 0);
});

test('design: lote com results em string julga as telas numa chamada só', async () => {
  const tasks: string[] = [];
  const worker: DesignWorker = {async run(call) {
    tasks.push(call.task);
    if (call.task.startsWith('Pedido de exame em lote.')) {
      const files = [...call.task.matchAll(/^- (src\/Tela\d+\.tsx)$/gm)].map(match => match[1]!);
      const ids = (call.task.match(/^Itens: (.*)$/m)?.[1] ?? '').split(',').map(id => id.trim()).filter(Boolean);
      return JSON.stringify({kind: 'exame-lote', results: JSON.stringify(files.map(file => ({file, kind: 'exame',
        filesRead: JSON.stringify([file]), checklist: JSON.stringify(ids), findings: '[]'})))});
    }
    return designBenchWorker().run(call);
  }};
  const seat = async (): Promise<DesignSeat> => ({provider: 'claude', model: 'modelo', accountId: randomUUID(), profileId: randomUUID(), grantId: randomUUID()});
  const screens = Array.from({length: 3}, (_, index) => ({file: `src/Tela${index}.tsx`, route: `/t${index}`,
    code: `export function Tela${index}() {\n  return <button type="button">Salvar</button>;\n}\n`, captureNote: 'sem captura'}));
  const result = await examineDesignScreens({repo: '/tmp/repo-design', checklist: loadDesignChecklist(), rawFindings: [], intentId: randomUUID(),
    screens, batch: {tokens: 40_000, files: 8}, worker, reserve: seat, release: async () => {}});
  assert.equal(tasks.filter(task => task.startsWith('Pedido de exame')).length, 1);
  assert.deepEqual(result.coverage.map(row => row.file), screens.map(screen => screen.file));
});
