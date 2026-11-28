import assert from 'node:assert/strict';
import {test} from 'node:test';

type CoverageRow = {tool: string; version: string; executed: string; findings: number; failure: string};

const {classifyPa11yRun, coverageRows, failureText} = await import(new URL('../deploy/design-tools/run-exam.mjs', import.meta.url).href) as {
  classifyPa11yRun: (status: number | undefined, stdout: string) => {ok: boolean; issues: unknown[]; detail: string};
  coverageRows: (parts: {
    versions: {axe: string; pa11y: string; lighthouse: string; stylelint: string; analyzer: string};
    executed: {axe: string; pa11y: string; lighthouse: string; stylelint: string; analyzer: string};
    findings: {axe: number; pa11y: number; lighthouse: number; stylelint: number};
    failures: {axe: readonly string[]; pa11y: readonly string[]; lighthouse: readonly string[]; stylelint: readonly string[]; analyzer: readonly string[]};
  }) => CoverageRow[];
  failureText: (items: readonly string[]) => string;
};

const tools = await import(new URL('../deploy/design-tools/run-exam.mjs', import.meta.url).href) as {
  redirectedTo: (requested: string, landed: string) => string | null;
  landedElsewhere: (requested: string, landed: string, designLogin: unknown) => string | null;
  sessionGapNote: (loginConfigured: boolean, authCaptured: boolean) => string | null;
  withLoginRoute: (routes: {route: string; themes: string[]; public?: boolean}[], designLogin: unknown, origin: string) =>
    {route: string; themes: string[]; states: {name: string}[]; public?: boolean}[];
  plainPath: (value: string) => string;
  contrastRatio: (a: {r: number; g: number; b: number}, b: {r: number; g: number; b: number}) => number;
  parseColor: (value: string) => {r: number; g: number; b: number; a: number} | null;
  inPage: (fn: (arg: unknown) => unknown, helpers: readonly ((...args: never[]) => unknown)[], arg: unknown) => string;
  bounded: <T>(promise: Promise<T>, ms?: number) => Promise<T>;
  slimLighthouse: (lhr: unknown) => {audits: Record<string, {score: number | null}>} | null;
  snippetOf: (value: unknown, max: number) => string;
  RESIDUE_PATTERNS: {kind: string; source: string; flags: string}[];
};

const versions = {axe: '4', pa11y: '10', lighthouse: '13', stylelint: '18', analyzer: '9'};
const executed = {
  axe: '2 células',
  pa11y: '1 células rota×viewport',
  lighthouse: '1 mobile, 1 desktop',
  stylelint: '0 arquivos do repositório, 1 blocos de página',
  analyzer: '1 folhas',
};
const findings = {axe: 1, pa11y: 2, lighthouse: 0, stylelint: 0};
const none = {axe: [] as string[], pa11y: [] as string[], lighthouse: [] as string[], stylelint: [] as string[], analyzer: [] as string[]};

test('pa11y com status 2 e lista termina; JSON ilegível ou outro status não conta', () => {
  const found = classifyPa11yRun(2, '[{"code":"H37"}]');
  assert.equal(found.ok, true);
  assert.equal(found.issues.length, 1);
  assert.equal(classifyPa11yRun(0, '[]').ok, true);
  const illegible = classifyPa11yRun(0, '<html>nao json</html>');
  assert.equal(illegible.ok, false);
  assert.match(illegible.detail, /json inválido/);
  assert.equal(classifyPa11yRun(1, '[]').ok, false);
  assert.equal(classifyPa11yRun(undefined, '[]').ok, false);
});

test('uma ferramenta quebrada de cada vez marca só a própria linha', () => {
  const cases = [
    ['axe-core', {...none, axe: ['DESIGN_AXE_FAILED / inicio']}],
    ['pa11y', {...none, pa11y: ['DESIGN_PA11Y_FAILED / 375 axe status 0 json inválido']}],
    ['lighthouse', {...none, lighthouse: ['DESIGN_LIGHTHOUSE_FAILED / mobile sem LHR']}],
  ] as const;
  for (const [tool, failures] of cases) {
    const table = coverageRows({versions, executed, findings, failures});
    assert.equal(table.length, 5);
    for (const row of table) {
      if (row.tool === tool) assert.match(row.failure, /^1 falha: /);
      else assert.equal(row.failure, 'nenhuma');
    }
    assert.equal(table.find(row => row.tool === 'css-analyzer')?.findings, 0);
  }
  const listed = failureText(Array.from({length: 10}, (_item, index) => `quebra ${index}`));
  assert.match(listed, /^10 falhas: /);
  assert.match(listed, /e mais 2$/);
});

test('redirecionamento é outro caminho no mesmo origin; barra do fim e query não contam', () => {
  assert.equal(tools.redirectedTo('http://lab.local/painel', 'http://lab.local/entrar?volta=1'), '/entrar');
  assert.equal(tools.redirectedTo('http://lab.local/painel', 'http://lab.local/painel/'), null);
  assert.equal(tools.redirectedTo('http://lab.local/estado/vazio', 'http://lab.local/estado/vazio?x=1'), null);
  assert.equal(tools.redirectedTo('http://lab.local/', 'http://lab.local/'), null);
  assert.equal(tools.redirectedTo('nada', 'http://lab.local/'), null);
  assert.equal(tools.plainPath('http://lab.local'), '/');
});

test('com login, a célula que abriu outro caminho fica indisponível; só a raiz que vai ao destino declarado vale', () => {
  const designLogin = {path: '/entrar', successRoutes: ['/painel']};
  assert.equal(tools.landedElsewhere('http://lab.local/relatorios', 'http://lab.local/sem-permissao', designLogin), '/sem-permissao');
  assert.equal(tools.landedElsewhere('http://lab.local/relatorios', 'http://lab.local/painel', designLogin), '/painel',
    'uma rota interna que cai no painel (403, escolha de conta) não é a rota pedida');
  assert.equal(tools.landedElsewhere('http://lab.local/', 'http://lab.local/painel', designLogin), null);
  assert.equal(tools.landedElsewhere('http://lab.local/', 'http://lab.local/boas-vindas', designLogin), '/boas-vindas');
  assert.equal(tools.landedElsewhere('http://lab.local/relatorios', 'http://lab.local/relatorios/?aba=1', designLogin), null);
  assert.equal(tools.landedElsewhere('http://lab.local/', 'http://lab.local/painel', {}), '/painel');
});

test('redirecionamentos normais depois do login continuam medidos; login e caminho sem relação não', () => {
  // Cenário A: login em /login, plano só com "/", e "/" logada vai para /dashboard sem successRoutes.
  const a = {path: '/login', shared: false, landing: '/dashboard'};
  assert.equal(tools.landedElsewhere('http://lab.local/', 'http://lab.local/dashboard', a), null);
  assert.equal(tools.landedElsewhere('http://lab.local/', 'http://lab.local/login?volta=%2F', a), '/login', 'a rota do login nunca vale');
  assert.equal(tools.landedElsewhere('http://lab.local/', 'http://lab.local/onboarding', a), '/onboarding');
  // Cenário B: middleware de idioma põe um segmento na frente.
  assert.equal(tools.landedElsewhere('http://lab.local/dashboard', 'http://lab.local/pt/dashboard', a), null);
  assert.equal(tools.landedElsewhere('http://lab.local/relatorios/mes', 'http://lab.local/pt-BR/relatorios/mes/', a), null);
  assert.equal(tools.landedElsewhere('http://lab.local/dashboard', 'http://lab.local/pt/br/dashboard', a), '/pt/br/dashboard', 'um segmento só');
  assert.equal(tools.landedElsewhere('http://lab.local/dashboard', 'http://lab.local/xdashboard', a), '/xdashboard');
  assert.equal(tools.landedElsewhere('http://lab.local/dashboard', 'http://lab.local/login/dashboard', {path: '/login/dashboard'}), '/login/dashboard');
  assert.equal(tools.landedElsewhere('http://lab.local/dashboard', 'http://lab.local/en_us/dashboard', a), null);
  // Só a forma de idioma vale: administração, escolha de conta, onboarding e o login ficam fora.
  for (const [requested, landed] of [['/users', '/admin/users'], ['/dashboard', '/select/dashboard'],
    ['/dashboard', '/onboarding/dashboard'], ['/users', '/login/users']]) {
    assert.equal(tools.landedElsewhere(`http://lab.local${requested}`, `http://lab.local${landed}`, a), landed, landed);
  }
  assert.equal(tools.landedElsewhere('http://lab.local/users', 'http://lab.local/en/users', {path: '/en/entrar'}), '/en/users',
    'prefixo igual ao primeiro segmento do login');
  // Na raiz: /<idioma> e /<idioma> + landing.
  assert.equal(tools.landedElsewhere('http://lab.local/', 'http://lab.local/pt', a), null);
  assert.equal(tools.landedElsewhere('http://lab.local/', 'http://lab.local/pt-BR/dashboard', a), null);
  assert.equal(tools.landedElsewhere('http://lab.local/', 'http://lab.local/pt/onboarding', a), '/pt/onboarding');
  assert.equal(tools.landedElsewhere('http://lab.local/', 'http://lab.local/admin', a), '/admin');
});

test('login configurado sem nenhuma célula com sessão deixa a lacuna registrada', () => {
  assert.match(String(tools.sessionGapNote(true, false)), /^logado não capturado:/);
  assert.equal(tools.sessionGapNote(true, true), null);
  assert.equal(tools.sessionGapNote(false, false), null);
});

test('a tela de login que abriu entra no plano como pública, sem repetir rota nem tomar a raiz compartilhada', () => {
  const origin = 'http://lab.local';
  const routes = [{route: '/', themes: ['claro', 'escuro']}, {route: '/painel', themes: ['claro', 'escuro']}];
  const added = tools.withLoginRoute(routes, {path: '/auth/entrar', shared: false}, origin);
  assert.equal(added.length, 3);
  assert.deepEqual({...added[2], states: added[2]!.states.map(state => state.name)},
    {route: '/auth/entrar', themes: ['claro', 'escuro'], states: ['padrao'], public: true});
  assert.equal(tools.withLoginRoute([...routes, {route: '/auth/entrar/', themes: ['claro']}], {path: '/auth/entrar'}, origin).length, 3,
    'a rota já planejada não se repete');
  assert.equal(tools.withLoginRoute(routes, {path: '/', shared: true}, origin), routes, 'raiz que é login e painel fica como estava');
  assert.equal(tools.withLoginRoute(routes, {}, origin), routes);
  const root = tools.withLoginRoute([{route: '/painel', themes: ['claro']}], {path: '/', shared: false}, origin);
  assert.deepEqual(root.map(route => [route.route, route.public]), [['/painel', undefined], ['/', true]]);
  // Login em "/" que leva a /inicio: "/" fica pública e aonde o login levou entra com sessão.
  const landing = tools.withLoginRoute([{route: '/', themes: ['claro']}], {path: '/', shared: false, landing: '/inicio'}, origin);
  assert.deepEqual(landing.map(route => [route.route, route.public]), [['/', undefined], ['/inicio', false]]);
  assert.equal(tools.withLoginRoute([{route: '/', themes: ['claro']}, {route: '/inicio', themes: ['claro']}],
    {path: '/', shared: false, landing: '/inicio'}, origin).length, 2, 'landing já planejada não se repete');
  assert.equal(tools.withLoginRoute([{route: '/', themes: ['claro']}], {path: '/login', shared: false, landing: '/inicio'}, origin).length, 2,
    'fora da raiz só o login entra');
});

test('contraste e cor seguem o WCAG', () => {
  const white = {r: 255, g: 255, b: 255};
  const black = {r: 0, g: 0, b: 0};
  assert.equal(Math.round(tools.contrastRatio(white, black) * 100) / 100, 21);
  assert.equal(tools.contrastRatio(white, white), 1);
  assert.equal(Math.round(tools.contrastRatio({r: 29, g: 78, b: 216}, white) * 100) / 100, 6.7);
  assert.deepEqual(tools.parseColor('rgb(1 2 3 / 50%)'), {r: 1, g: 2, b: 3, a: 0.5});
  assert.equal(tools.parseColor('color(srgb 1 0 0)'), null);
});

test('inPage leva as funções de apoio e o argumento em JSON; nada de fora', () => {
  function double(value: number): number {
    return value * 2;
  }
  const source = tools.inPage(function probe(arg: unknown) {
    const input = arg as {n: number; text: string};
    return {n: double(input.n), text: input.text};
  }, [double], {n: 21, text: '"</script>'});
  assert.deepEqual((0, eval)(source), {n: 42, text: '"</script>'});
  assert.doesNotMatch(source, /^export /m);
});

test('bounded corta leitura presa em 5s e não deixa rejeição solta', async () => {
  await assert.rejects(tools.bounded(new Promise(() => undefined), 20), /sem resposta em 20ms/);
  assert.equal(await tools.bounded(Promise.resolve(7), 20), 7);
  const late = new Promise((_resolve, reject) => setTimeout(() => reject(new Error('tarde')), 30));
  await assert.rejects(tools.bounded(late, 5), /sem resposta/);
  await new Promise(resolve => setTimeout(resolve, 40));
});

test('slimLighthouse guarda viewport e font-size', () => {
  const slim = tools.slimLighthouse({
    configSettings: {formFactor: 'mobile'},
    audits: {viewport: {score: 0, title: 'v'}, 'font-size': {score: null}, 'tap-targets': {score: 0}},
  });
  assert.equal(slim?.audits.viewport?.score, 0);
  assert.equal(slim?.audits['font-size']?.score, null);
  assert.equal(slim?.audits['tap-targets'], undefined);
});

test('padrões de sobra compilam e o trecho perde controle', () => {
  for (const pattern of tools.RESIDUE_PATTERNS) assert.doesNotThrow(() => new RegExp(pattern.source, pattern.flags), pattern.kind);
  assert.equal(tools.snippetOf('  a\n\u0007b  c ', 40), 'a b c');
  assert.equal(tools.snippetOf('x'.repeat(80), 40).length, 40);
});
