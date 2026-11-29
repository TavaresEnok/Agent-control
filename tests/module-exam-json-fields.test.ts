import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {examineFunctionalModule, type ModuleExamInput, type ModuleExamSeat} from '../src/module-exam.ts';
import {decodeModuleJsonFields, readModuleReviewVerdict} from '../src/module-exam-proof.ts';

// Respostas sintéticas: o modelo manda listas e objetos codificados como string JSON.
const seat = (): ModuleExamSeat => ({provider: 'claude', model: 'claude-sonnet-5-5', accountId: randomUUID(), profileId: randomUUID(), grantId: randomUUID()});
const intentId = randomUUID();
const files = ['src/a.ts', 'src/b.ts'].map(file => ({file, code: `export const v = 1;\nexport function f() { return v; }\n`, reason: null}));
const map = {files, routes: []};
const encoded = (file: string, binding: string, findings: unknown[] = []) => ({kind: 'exame', binding,
  filesRead: JSON.stringify([file]), checklist: ` ${JSON.stringify(['qa'])} `, routesReviewed: '[]', findings: JSON.stringify(findings)});

function run(answer: (task: any) => unknown, batch = false) {
  const calls: any[] = [];
  const input: ModuleExamInput = {module: 'qa', intentId, map, findings: [], commit: 'a'.repeat(40),
    ...(batch ? {batch: {tokens: 40_000, files: 8}} : {}),
    reserve: async () => seat(), release: async () => {},
    worker: {run: async (call: any) => { const task = JSON.parse(call.task); calls.push(task); return JSON.stringify(answer(task)); }}};
  return {calls, input};
}

test('exame de arquivo único aceita filesRead, checklist, routesReviewed e findings como string JSON', async () => {
  const finding = {line: 1, snippet: 'export const v = 1;', title: 'Valor fixo', hypothesis: 'O valor deveria vir da configuração?', severity: 'baixa'};
  const h = run(task => encoded(task.file, task.binding, task.file === 'src/a.ts' ? [finding] : []));
  const result = await examineFunctionalModule(h.input);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(result.coverage.map(row => row.status), ['lido', 'lido']);
  assert.deepEqual(result.findings.map(f => [f.file, f.line, f.hypothesis]), [['src/a.ts', 1, finding.hypothesis]]);
});

test('lote aceita results como string JSON e os campos de cada item também', async () => {
  const h = run(task => ({kind: 'exame-lote', results: JSON.stringify(task.files.map((f: any) => encoded(f.file, f.binding)))}), true);
  const result = await examineFunctionalModule(h.input);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(result.coverage.map(row => row.status), ['lido', 'lido']);
});

test('string que não é JSON válido continua recusada', async () => {
  const broken = run(task => ({...encoded(task.file, task.binding), filesRead: `["${task.file}"`}));
  const single = await examineFunctionalModule(broken.input);
  assert.ok(single.coverage.every(row => row.status === 'nao_julgado'));
  const lote = run(task => task.files
    ? {kind: 'exame-lote', results: '[{"kind":"exame"'}
    : {...encoded(task.file, task.binding), findings: 'nenhum'}, true);
  const batched = await examineFunctionalModule(lote.input);
  assert.ok(batched.coverage.every(row => row.status === 'nao_julgado'));
});

test('a decodificação é de um nível, só no formato esperado e nunca em campo de texto', () => {
  const fields = {list: 'array', box: 'object'} as const;
  assert.deepEqual(decodeModuleJsonFields({list: ' [1,2] ', box: '{"a":1}', text: '[1]'}, fields), {list: [1, 2], box: {a: 1}, text: '[1]'});
  // Formato trocado, JSON quebrado e string dentro de string ficam como vieram.
  const kept = {list: '{"a":1}', box: '[1]'};
  assert.equal(decodeModuleJsonFields(kept, fields), kept);
  assert.deepEqual(decodeModuleJsonFields({list: '[1,'}, fields), {list: '[1,'});
  const twice = JSON.stringify(JSON.stringify([1]));
  assert.deepEqual(decodeModuleJsonFields({list: twice}, fields), {list: twice});
  assert.deepEqual(decodeModuleJsonFields({list: JSON.stringify(['["x"]'])}, fields), {list: ['["x"]']});
});

test('veredito da confirmação aceita observation e facts como string JSON', () => {
  const observation = {criterion: 'math-random-call', file: 'src/a.ts', line: 1, tool: 'semgrep', rule: 'regra', column: 3, expression: 'Math.random()'};
  const verdict = {kind: 'confirmacao', status: 'confirmado', reason: 'Chamada direta.', proof: 'Math.random()', binding: 'b'.repeat(64), decision: 'sustenta'};
  const plain = readModuleReviewVerdict({...verdict, observation});
  assert.ok(plain);
  assert.deepEqual(readModuleReviewVerdict({...verdict, observation: JSON.stringify(observation)}), plain);
  const withFacts = {...observation, facts: ['fato um']};
  assert.deepEqual(readModuleReviewVerdict({...verdict, observation: JSON.stringify({...withFacts, facts: JSON.stringify(['fato um'])})}),
    readModuleReviewVerdict({...verdict, observation: withFacts}));
  assert.equal(readModuleReviewVerdict({...verdict, observation: '{"criterion":'}), undefined);
  // proof é texto: uma string com cara de JSON segue como texto.
  assert.equal(readModuleReviewVerdict({...verdict, proof: '["x"]', observation})?.proof, '["x"]');
});
