import {lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {hasKnownSecret, isSecretClassBasename, jsonHasKnownSecret, maskSecretFields, redactJsonSecrets, redactUnknownSecrets, secretPreview} from '../src/verify-redact.ts';

const ghp = `ghp_${'a'.repeat(20)}`;
const glpat = `glpat-${'b'.repeat(20)}`;
const live = `sk_live_${'c'.repeat(24)}`;
const aiza = `AIza${'D'.repeat(35)}`;
const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
const url = 'https://usuario:segredo@example.com/recurso';
const pem = [
  '-----BEGIN PRIVATE KEY-----',
  'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7example',
  '-----END PRIVATE KEY-----',
].join('\n');
const assignments = [
  'password = "hunter2-ficticio"',
  "secret='valor-curto'",
  'token = "abc123xyz"',
  'password="sem-espaco"',
];

function mask(secret: string): string {
  const preview = secretPreview(secret);
  if (secret.length < 16) return preview.preview;
  return `${preview.preview} (sha256:${preview.sha256})`;
}

test('ghp de 20 caracteres some e a máscara não casa de novo', async () => {
  const once = redactUnknownSecrets(ghp);
  assert.equal(once.includes(ghp), false);
  assert.equal(once, mask(ghp));
  assert.equal(redactUnknownSecrets(once), once);
  const redact = await import('../src/verify-redact.ts');
  assert.equal(typeof redact.hasKnownSecret, 'function');
  assert.equal(redact.hasKnownSecret(once), false);
  assert.equal(redact.hasKnownSecret(ghp), true);
});

test('redige url, glpat, sk_live, AIza, jwt e atribuição sem pegar a palavra token', async () => {
  const sample = [
    `antes ${url} depois`,
    glpat,
    live,
    aiza,
    jwt,
    ...assignments,
    pem,
  ].join('\n');
  const once = redactUnknownSecrets(sample);
  for (const secret of [url, glpat, live, aiza, jwt, pem, 'segredo', 'hunter2-ficticio', 'valor-curto', 'abc123xyz', 'sem-espaco']) {
    assert.equal(once.includes(secret), false, secret.slice(0, 12));
  }
  assert.equal(once.includes('example.com/recurso'), true);
  assert.equal(redactUnknownSecrets('o token ficou no texto'), 'o token ficou no texto');
  assert.equal(redactUnknownSecrets('veja https://example.com/a'), 'veja https://example.com/a');
  assert.equal(redactUnknownSecrets(once), once);
  const redact = await import('../src/verify-redact.ts');
  assert.equal(typeof redact.hasKnownSecret, 'function');
  assert.equal(redact.hasKnownSecret(once), false);
  for (const secret of [glpat, live, aiza, jwt, url, pem, assignments[0]]) {
    assert.equal(redact.hasKnownSecret(secret), true, secret.slice(0, 12));
  }
  assert.equal(redact.hasKnownSecret('o token ficou no texto'), false);
});

test('classe segredo é o basename e o stub não leva o conteúdo', async () => {
  const redact = await import('../src/verify-redact.ts');
  assert.equal(typeof redact.isSecretClassBasename, 'function');
  assert.equal(typeof redact.secretFileStub, 'function');
  assert.equal(typeof redact.replaceSecretClassFiles, 'function');
  const isSecret = redact.isSecretClassBasename as (name: string) => boolean;
  const stub = redact.secretFileStub as (relativePath: string, line?: number | null) => string;
  assert.equal(isSecret('identity.ts'), false);
  assert.equal(isSecret('id_rsa'), true);
  assert.equal(isSecret('src/id_rsa'), true);
  assert.equal(isSecret('.env'), true);
  assert.equal(isSecret('.env.local'), true);
  assert.equal(isSecret('.environment'), true);
  assert.equal(isSecret('cert.pem'), true);
  assert.equal(isSecret('server.key'), true);
  assert.equal(isSecret('notes.txt'), false);
  assert.equal(isSecret('not.id_rsa'), false);
  assert.equal(stub('.env', 2), 'nome: .env\nlinha: 2\n');
  assert.equal(stub('keys/id_rsa', null), 'nome: keys/id_rsa\n');

  const root = await mkdtemp(join(tmpdir(), 'verify-redact-'));
  const outside = await mkdtemp(join(tmpdir(), 'verify-redact-out-'));
  try {
    await writeFile(join(root, 'identity.ts'), 'export const nome = "identidade-publica";\n');
    await writeFile(join(root, '.env'), 'SENHA_ENV=super-secreto-nao-enviar\n');
    await mkdir(join(root, 'keys'));
    await writeFile(join(root, 'keys', 'id_rsa'), 'conteudo-privado-id-rsa\n');
    await writeFile(join(root, 'keys', 'id_ed25519'), 'conteudo-somente-leitura\n', {mode: 0o444});
    await writeFile(join(root, 'real.txt'), 'MANTER-REAL\n');
    await symlink(join(root, 'real.txt'), join(root, '.env.symlink'));
    await symlink('real.txt', join(root, '.env-link'));
    await writeFile(join(outside, 'id_rsa'), 'fora-do-copia\n');
    await symlink(outside, join(root, 'fora'));
    await (redact.replaceSecretClassFiles as (dir: string) => Promise<void>)(root);
    assert.equal(await readFile(join(root, 'identity.ts'), 'utf8'), 'export const nome = "identidade-publica";\n');
    assert.equal(await readFile(join(root, '.env'), 'utf8'), 'nome: .env\n');
    assert.equal(await readFile(join(root, 'keys', 'id_rsa'), 'utf8'), 'nome: keys/id_rsa\n');
    assert.equal(await readFile(join(root, 'keys', 'id_ed25519'), 'utf8'), 'nome: keys/id_ed25519\n');
    assert.equal((await lstat(join(root, 'keys', 'id_ed25519'))).mode & 0o777, 0o600);
    assert.equal(await readFile(join(root, 'real.txt'), 'utf8'), 'MANTER-REAL\n');
    assert.equal((await lstat(join(root, '.env-link'))).isSymbolicLink(), true);
    assert.equal(await readFile(join(outside, 'id_rsa'), 'utf8'), 'fora-do-copia\n');
    assert.equal((await lstat(join(root, 'fora'))).isSymbolicLink(), true);
  } finally {
    await rm(root, {recursive: true, force: true});
    await rm(outside, {recursive: true, force: true});
  }
});

test('redige chave sem aspas em env, YAML e JSON e preserva a frase solta', () => {
  const bare = 'valor-client-sem-aspas';
  const upper = 'valor-client-maiusculo';
  const password = 'valor-password-sem-aspas';
  const yaml = 'valor-yaml-secreto';
  const json = 'valor-json-secreto';
  const phrase = 'o token ficou no texto';
  const sample = [
    phrase,
    `client_secret=${bare}`,
    `CLIENT_SECRET=${upper}`,
    `password=${password}`,
    `password: ${password}`,
    `client_secret: ${yaml}`,
    `{"client_secret": "${json}"}`,
    `{"client_secret":"${json}"}`,
  ].join('\n');
  const once = redactUnknownSecrets(sample);
  for (const secret of [bare, upper, password, yaml, json]) assert.equal(once.includes(secret), false, secret);
  assert.equal(once.includes(phrase), true);
  assert.equal(redactUnknownSecrets(phrase), phrase);
  assert.equal(hasKnownSecret(phrase), false);
  assert.equal(hasKnownSecret('client_secret=valor-client-sem-aspas'), true);
  assert.equal(hasKnownSecret('CLIENT_SECRET=valor-client-maiusculo'), true);
  assert.equal(hasKnownSecret('password=valor-password-sem-aspas'), true);
  assert.equal(hasKnownSecret('client_secret: valor-yaml-secreto'), true);
  assert.equal(hasKnownSecret('{"client_secret": "valor-json-secreto"}'), true);
  assert.equal(hasKnownSecret(once), false);
  assert.equal(redactUnknownSecrets(once), once);
});

test('literal JSON null, true e false depois da chave não é segredo', () => {
  const untouched = [
    '"secretPreview": null',
    '"secretPreview":null',
    '{"secretPreview": null}',
    '"password": true',
    '"token": false',
    'client_secret: null',
    'password=null',
    'password=false',
  ];
  for (const line of untouched) {
    assert.equal(redactUnknownSecrets(line), line, line);
    assert.equal(hasKnownSecret(line), false, line);
  }
  const quotedNull = '{"password": "null"}';
  assert.equal(hasKnownSecret(quotedNull), true);
  assert.equal(redactUnknownSecrets(quotedNull).includes('"null"'), false);
  const nullifier = 'password=nullifier-secreto-longo';
  assert.equal(hasKnownSecret(nullifier), true);
  assert.equal(redactUnknownSecrets(nullifier).includes('nullifier-secreto-longo'), false);
  assert.equal(hasKnownSecret('{"client_secret": "valor-json-secreto"}'), true);
  assert.equal(redactUnknownSecrets('password=valor-password-sem-aspas').includes('valor-password-sem-aspas'), false);
});

test('caminho de repositório em minúsculas não é chave AWS; chave com maiúsculas continua bloqueada, no caminho ou num segmento', async () => {
  const {assertModuleRepoRelativePath} = await import('../src/verification-modules-contracts.ts');
  for (const file of [
    'backend/internal/attendance/store/errors.go',
    'backend/internal/attendance/service/rows.go',
    'backend/internal/attendance/pipeline/doc.go',
    'backend/internal/presence/httpapi/routes.go',
    'backend/internal/attendance/jobs/telemetry.go',
    'backend/internal/platform/dbgen/users.sql.go',
  ]) {
    assert.equal(hasKnownSecret(file), false, file);
    assert.equal(redactUnknownSecrets(file), file, file);
    assert.equal(assertModuleRepoRelativePath(file), file, file);
  }
  const key = `${'wJalrXUtn'.padEnd(19, 'Q')}/${'b'.repeat(20)}`;
  const segmentKey = `${'K7mdeNG'.repeat(6).slice(0, 40)}`;
  assert.equal(hasKnownSecret(segmentKey), true);
  for (const blocked of [key, `${'n'.repeat(19)}+${'m'.repeat(20)}`]) assert.equal(hasKnownSecret(blocked), true, blocked);
  // Between slashes the key sits in a longer run; the path check reads each segment.
  for (const blocked of [key, `src/${segmentKey}/app.ts`, `src/${segmentKey}.ts`]) {
    assert.throws(() => assertModuleRepoRelativePath(blocked), blocked);
  }
});

test('redige bearer, ghs, gho, npm, ASIA, rk_live, SendGrid e chave AWS sem comer sha1', () => {
  const bearerToken = 'super-token-ficticio-123';
  const ghs = `ghs_${'a'.repeat(20)}`;
  const gho = `gho_${'b'.repeat(20)}`;
  const npm = `npm_${'c'.repeat(36)}`;
  const asia = `ASIA${'D'.repeat(16)}`;
  const rk = `rk_live_${'e'.repeat(24)}`;
  const sg = `SG.${'f'.repeat(22)}.${'g'.repeat(43)}`;
  const sha = '0123456789abcdef0123456789abcdef01234567';
  const shaUpper = '0123456789ABCDEF0123456789ABCDEF01234567';
  const mixed = `${'wJalrXUtn'.padEnd(19, 'Q')}/${'b'.repeat(20)}`;
  const plusKey = `${'n'.repeat(19)}+${'m'.repeat(20)}`;
  const letterKey = `${'A'.repeat(39)}G`;
  assert.equal(sha.length, 40);
  assert.equal(shaUpper.length, 40);
  assert.equal(mixed.length, 40);
  assert.equal(plusKey.length, 40);
  assert.equal(letterKey.length, 40);
  const assigned = `aws_secret_access_key = ${sha}`;
  const assignedEnv = `AWS_SECRET_ACCESS_KEY=${shaUpper}`;
  const assignedJson = `{"aws_secret_access_key": "${sha}"}`;
  const sample = [
    `Authorization: Bearer ${bearerToken}`,
    `authorization: bearer ${bearerToken}`,
    ghs,
    gho,
    npm,
    asia,
    rk,
    sg,
    `commit ${sha}`,
    `commit ${shaUpper}`,
    mixed,
    plusKey,
    letterKey,
    assigned,
    assignedEnv,
    assignedJson,
  ].join('\n');
  const once = redactUnknownSecrets(sample);
  for (const secret of [bearerToken, ghs, gho, npm, asia, rk, sg, mixed, plusKey, letterKey]) {
    assert.equal(once.includes(secret), false, secret.slice(0, 16));
  }
  for (const secret of [ghs, gho, npm, asia, rk, sg, mixed, plusKey, letterKey, `Authorization: Bearer ${bearerToken}`, assigned, assignedEnv, assignedJson]) {
    assert.equal(hasKnownSecret(secret), true, secret.slice(0, 24));
  }
  assert.equal(once.includes(assigned), false);
  assert.equal(once.includes(assignedEnv), false);
  assert.equal(once.includes(assignedJson), false);
  assert.equal(once.includes(`commit ${sha}`), true);
  assert.equal(once.includes(`commit ${shaUpper}`), true);
  assert.equal(redactUnknownSecrets(sha), sha);
  assert.equal(redactUnknownSecrets(shaUpper), shaUpper);
  assert.equal(hasKnownSecret(sha), false);
  assert.equal(hasKnownSecret(shaUpper), false);
  assert.equal(hasKnownSecret(once), false);
  assert.equal(redactUnknownSecrets(once), once);
});

test('sha256 fica de fora abaixo de 16 caracteres e entra em 16 ou mais', () => {
  const short = 'password=abcdeX';
  const long = 'password=abcdeXY';
  assert.equal(short.length, 15);
  assert.equal(long.length, 16);
  const shortOut = redactUnknownSecrets(short);
  const longOut = redactUnknownSecrets(long);
  assert.equal(shortOut, mask(short));
  assert.equal(shortOut.includes('sha256:'), false);
  assert.equal(shortOut.includes(short), false);
  assert.equal(shortOut.includes('abcdeX'), false);
  assert.equal(secretPreview(short).sha256, '');
  assert.equal(secretPreview('123456789012345').preview, `1234${'\u2026'}`);
  assert.equal(secretPreview('123456789012345').sha256, '');
  assert.equal(longOut, mask(long));
  assert.match(longOut, /^pass\u2026 \(sha256:[a-f0-9]{64}\)$/);
  assert.equal(longOut.includes('abcdeXY'), false);
  assert.equal(secretPreview(long).sha256.length, 64);
  assert.equal(secretPreview('1234567890123456').sha256.length, 64);
  assert.equal(hasKnownSecret(shortOut), false);
  assert.equal(hasKnownSecret(longOut), false);
  assert.equal(hasKnownSecret(short), true);
  assert.equal(redactUnknownSecrets(shortOut), shortOut);
  assert.equal(redactUnknownSecrets(longOut), longOut);
});

test('basename secreto cobre npmrc, certificados, terraform, credentials, service-account e kubeconfig', () => {
  for (const name of [
    '.npmrc', '.NPMRC', 'dir/.npmrc', '.netrc', '.pgpass',
    'cert.p12', 'cert.P12', 'a.pfx', 'a.PFX', 'store.jks', 'store.JKS',
    'terraform.tfstate', 'prod.tfvars', 'PROD.TFVARS',
    'credentials', 'credentials.json', 'CREDENTIALS.txt',
    'service-account.json', 'Service-Account-x.json', 'dir/service-account-prod.json',
    'kubeconfig', 'KUBECONFIG', '.kubeconfig', 'prod-kubeconfig.yaml', 'dir/kubeconfig',
    'id_rsa', '.env', '.env.local', 'cert.pem', 'server.key',
  ]) {
    assert.equal(isSecretClassBasename(name), true, name);
  }
  for (const name of ['identity.ts', 'notes.txt', 'not.id_rsa', 'service-account.yaml', 'my-credentials']) {
    assert.equal(isSecretClassBasename(name), false, name);
  }
});

test('valor entre aspas com espaço é redigido inteiro', () => {
  const double = 'password="segredo com espaco"';
  const single = "password='segredo com espaco'";
  const json = '{"password": "segredo com espaco"}';
  const tight = '{"password":"segredo com espaco"}';
  assert.equal(redactUnknownSecrets(double), mask(double));
  assert.equal(redactUnknownSecrets(single), mask(single));
  assert.equal(redactUnknownSecrets(json), `{"${mask('password": "segredo com espaco"')}}`);
  assert.equal(redactUnknownSecrets(tight), `{"${mask('password":"segredo com espaco"')}}`);
  assert.equal(redactUnknownSecrets(`antes ${double} depois`), `antes ${mask(double)} depois`);
  for (const line of [double, single, json, tight]) {
    const once = redactUnknownSecrets(line);
    assert.equal(once.includes('segredo'), false, line);
    assert.equal(once.includes('espaco'), false, line);
    assert.equal(hasKnownSecret(line), true, line);
    assert.equal(hasKnownSecret(once), false, line);
    assert.equal(redactUnknownSecrets(once), once, line);
  }
});

test('redige --password com espaço ou igual, inclusive valor curto', () => {
  const spaced = '--password x';
  const equals = '--password=secret';
  assert.equal(spaced.length < 16, true);
  const spacedOut = redactUnknownSecrets(spaced);
  assert.equal(spacedOut, mask(spaced));
  assert.equal(spacedOut.includes('sha256:'), false);
  assert.equal(spacedOut.includes('x'), false);
  assert.equal(hasKnownSecret(spaced), true);
  assert.equal(hasKnownSecret(spacedOut), false);
  assert.equal(redactUnknownSecrets(spacedOut), spacedOut);
  assert.equal(redactUnknownSecrets('run --password x --verbose'), `run ${mask(spaced)} --verbose`);
  const equalsOut = redactUnknownSecrets(equals);
  assert.equal(equalsOut, mask(equals));
  assert.equal(equalsOut.includes('secret'), false);
  assert.equal(hasKnownSecret(equals), true);
  assert.equal(hasKnownSecret(equalsOut), false);
  assert.equal(redactUnknownSecrets(equalsOut), equalsOut);
  assert.equal(redactUnknownSecrets(`cmd ${equals} --verbose`), `cmd ${mask(equals)} --verbose`);
});

test('redige Authorization Basic como Bearer, com ou sem aspas', () => {
  const basic = 'Authorization: Basic dXNlcjpwYXNzCg==';
  const lower = 'authorization: basic dXNlcjpwYXNzCg==';
  const quoted = 'Authorization: Basic "segredo com espaco"';
  const single = "Authorization: Basic 'segredo com espaco'";
  for (const line of [basic, lower, quoted, single]) {
    const once = redactUnknownSecrets(line);
    assert.equal(once, mask(line), line);
    assert.equal(once.includes('dXNlcjpwYXNzCg=='), false, line);
    assert.equal(once.includes('espaco'), false, line);
    assert.equal(hasKnownSecret(line), true, line);
    assert.equal(hasKnownSecret(once), false, line);
    assert.equal(redactUnknownSecrets(once), once, line);
  }
  const bearer = 'Authorization: Bearer super-token-ficticio-123';
  assert.equal(redactUnknownSecrets(bearer), mask(bearer));
});

test('key não casa monkey nem keyboard e ainda casa a chave real', () => {
  for (const line of ['monkey=segredo', 'keyboard=segredo']) {
    assert.equal(redactUnknownSecrets(line), line, line);
    assert.equal(hasKnownSecret(line), false, line);
  }
  assert.equal(redactUnknownSecrets('key=valor-secreto-longo'), mask('key=valor-secreto-longo'));
  assert.equal(redactUnknownSecrets('api_key=valor-secreto-longo'), `api_${mask('key=valor-secreto-longo')}`);
  assert.equal(redactUnknownSecrets('"key": "valor-secreto-longo"'), `"${mask('key": "valor-secreto-longo"')}`);
  assert.equal(redactUnknownSecrets('client_secret=valor-secreto-longo'), `client_${mask('secret=valor-secreto-longo')}`);
  for (const line of [
    'key=valor-secreto-longo',
    'api_key=valor-secreto-longo',
    '"key": "valor-secreto-longo"',
    'client_secret=valor-secreto-longo',
  ]) {
    const once = redactUnknownSecrets(line);
    assert.equal(hasKnownSecret(line), true, line);
    assert.equal(once.includes('valor-secreto-longo'), false, line);
    assert.equal(hasKnownSecret(once), false, line);
    assert.equal(redactUnknownSecrets(once), once, line);
  }
  assert.equal(redactUnknownSecrets('o token ficou no texto'), 'o token ficou no texto');
  assert.equal(hasKnownSecret('"secretPreview": null'), false);
  assert.equal(redactUnknownSecrets('"secretPreview": null'), '"secretPreview": null');
});

test('JSON conferido por valor e nome de campo: estrutura nossa passa, valor sob nome de segredo não', () => {
  const hash = 'f'.repeat(64);
  // The text pattern over serialized JSON matched our own structure; that is why JSON bodies are checked by value.
  for (const value of [{inputTokens: 5}, {outputTokens: 12}, {key: hash}, {keyFile: 'src/a.ts'}, {authRoute: '/login'}]) {
    assert.equal(hasKnownSecret(JSON.stringify(value)), true, JSON.stringify(value));
  }
  for (const value of [{inputTokens: 5}, {outputTokens: 12}, {digest: hash}, {secretPreview: null}, {tokens: true}, {key: 'abcd\u2026'}, {key: ''}]) {
    assert.equal(jsonHasKnownSecret(value), false, JSON.stringify(value));
  }
  for (const value of [{password: 'hunter2'}, {apiKey: 'abc123xyz'}, {client_secret: 'x1'}, {Authorization: 'segredo'},
    {nota: ghp}, [{chave: 'AKIAIOSFODNN7EXAMPLE'}], {[ghp]: 1}, {key: hash}]) {
    assert.equal(jsonHasKnownSecret(value), true, JSON.stringify(value));
  }
  const masked = maskSecretFields({password: 'hunter2', apiKey: 'abc123xyz', inputTokens: 5, list: [{key: hash}], keep: 'texto'}) as Record<string, unknown>;
  assert.equal(jsonHasKnownSecret(masked), false);
  assert.equal(JSON.stringify(masked).includes('hunter2'), false);
  assert.equal(JSON.stringify(masked).includes(hash), false);
  assert.equal(masked.inputTokens, 5);
  assert.equal(masked.keep, 'texto');
  const redacted = redactJsonSecrets({nota: ghp, password: 'hunter2', n: 3}) as Record<string, unknown>;
  assert.equal(jsonHasKnownSecret(redacted), false);
  assert.equal(redacted.n, 3);
});

test('depois de uma chave secreta toda string da subárvore é secreta, em objeto aninhado e em array de objetos', () => {
  const nested: unknown[] = [
    {password: {value: 'hunter2'}},
    {secrets: {stripe: 'abc123xyz'}},
    {credentials: {username: 'a', value: 'hunter2'}},
    {credentials: [{user: 'a', value: 'hunter2'}, {user: 'b', value: 'outro-segredo'}]},
    {apiKey: [['abc123xyz']]},
  ];
  for (const value of nested) {
    assert.equal(jsonHasKnownSecret(value), true, JSON.stringify(value));
    const masked = maskSecretFields(value);
    const redacted = redactJsonSecrets(value);
    for (const out of [masked, redacted]) {
      assert.equal(jsonHasKnownSecret(out), false, JSON.stringify(out));
      assert.equal(/hunter2|abc123xyz|outro-segredo/.test(JSON.stringify(out)), false, JSON.stringify(out));
    }
  }
  // Below a secret key, numbers and literals are still not secrets; outside it, plain fields stay.
  // The key names below a secret key become ordinals: a key name may be the secret itself.
  assert.deepEqual(maskSecretFields({credentials: {port: 5432, enabled: true, none: null}, nome: 'a'}),
    {credentials: {'\u20261': 5432, '\u20262': true, '\u20263': null}, nome: 'a'});
});

test('nome de campo secreto: palavras, compostos e a rede do par nome=valor', () => {
  // The safety net takes the old pattern's names too: in the raw file author and keywords are masked, never refused.
  for (const name of ['author', 'keywords', 'passed', 'passage']) {
    assert.equal(JSON.stringify(maskSecretFields({[name]: 'valor comum'})).includes('valor comum'), false, name);
    assert.equal(jsonHasKnownSecret(maskSecretFields({[name]: 'valor comum'})), false, name);
  }
  for (const name of ['nome', 'arquivo', 'rota', 'title']) {
    assert.deepEqual(maskSecretFields({[name]: 'valor comum'}), {[name]: 'valor comum'}, name);
    assert.equal(jsonHasKnownSecret({[name]: 'valor comum'}), false, name);
  }
  for (const name of ['apikey', 'dbpassword', 'Authorization', 'authtoken', 'privatekey', 'connectionstring', 'pwd', 'api_key', 'DB_PASSWORD']) {
    assert.equal(jsonHasKnownSecret({[name]: 'valor comum'}), true, name);
    assert.equal(JSON.stringify(maskSecretFields({[name]: 'valor comum'})).includes('valor comum'), false, name);
  }
});

test('A1: nome secreto em palavra única é mascarado; A2: o valor some também dos vizinhos; A3: nome de campo sob segredo some', () => {
  for (const name of ['adminpassword', 'ADMINPASSWORD', 'apisecret', 'jwtsecret', 'userpass', 'sessiontoken', 'refreshtoken', 'Passwort',
    'passwordhash', 'senha', 'sessionid']) {
    assert.equal(jsonHasKnownSecret({[name]: 'hunter2'}), true, name);
    for (const out of [maskSecretFields({[name]: 'hunter2'}), redactJsonSecrets({[name]: 'hunter2'})]) {
      assert.equal(JSON.stringify(out).includes('hunter2'), false, name);
      assert.equal(jsonHasKnownSecret(out), false, name);
    }
  }
  const gitleaks = {findings: [{RuleID: 'generic', Secret: 'Xy7hunter2Q', Match: "const x = 'Xy7hunter2Q'"}], nota: 'visto Xy7hunter2Q', ['Xy7hunter2Q']: 1};
  for (const out of [maskSecretFields(gitleaks), redactJsonSecrets(gitleaks)]) {
    assert.equal(JSON.stringify(out).includes('Xy7hunter2Q'), false);
    assert.equal(jsonHasKnownSecret(out), false);
  }
  const keyed = {tokens: {hunter2secretvalue: 'user1'}, outro: 'hunter2secretvalue aqui'};
  assert.equal(jsonHasKnownSecret(keyed), true);
  for (const out of [maskSecretFields(keyed), redactJsonSecrets(keyed)]) {
    assert.equal(JSON.stringify(out).includes('hunter2secretvalue'), false);
    assert.equal(jsonHasKnownSecret(out), false);
  }
  // Still in clear: numbers and our digest. author and keywords are masked by the safety net. Still refused: known shapes.
  const ours = maskSecretFields({inputTokens: 5, digest: 'e'.repeat(64), author: 'Fulano', keywords: ['a'], key: 'f'.repeat(64)}) as Record<string, unknown>;
  assert.deepEqual({inputTokens: ours.inputTokens, digest: ours.digest}, {inputTokens: 5, digest: 'e'.repeat(64)});
  assert.equal(JSON.stringify(ours).includes('Fulano'), false);
  assert.equal(jsonHasKnownSecret(ours), false);
  for (const value of [{a: ghp}, {password: ghp}, {x: 'AKIAIOSFODNN7EXAMPLE'}]) assert.equal(jsonHasKnownSecret(maskSecretFields(value)), true);
});

test('rede do par nome=valor: nomes fora das listas que a base recusava são mascarados no bruto e recusados na conferência', () => {
  const value = 'Zq8hunterXYZ';
  for (const name of ['authinfo', 'keystore', 'keyvalue', 'passcodes', 'apiKeys', 'credenciais', 'chave']) {
    const input = name === 'apiKeys' ? {[name]: [value]} : {[name]: value};
    assert.equal(jsonHasKnownSecret(input), true, name);
    for (const out of [maskSecretFields(input), redactJsonSecrets(input)]) {
      assert.equal(JSON.stringify(out).includes(value), false, name);
      assert.equal(jsonHasKnownSecret(out), false, name);
    }
  }
  // A header list pair reads its value under its name.
  const headers = {headers: [['Authorization', `Bearer ${value}`], ['Accept', 'text/html']]};
  assert.equal(jsonHasKnownSecret(headers), true);
  for (const masked of [maskSecretFields(headers), redactJsonSecrets(headers)]) {
    assert.equal(JSON.stringify(masked).includes(value), false);
    assert.equal(JSON.stringify(masked).includes('text/html'), true);
  }
  // The pair value is masked in its neighbours too (A2).
  const out = maskSecretFields({keystore: value, nota: `usou ${value}`});
  assert.equal(JSON.stringify(out).includes(value), false);
  // Numbers stay, known shapes are still refused.
  assert.deepEqual(maskSecretFields({inputTokens: 5, keystore: 7}), {inputTokens: 5, keystore: 7});
  assert.equal(jsonHasKnownSecret(maskSecretFields({keystore: ghp})), true);
});

test('nada que a base recusava sai em claro: nomes, formatos e vizinhos em massa', () => {
  const value = 'Zq8hunterXYZ';
  const parts = ['', 'a', 'my', 'db', 'api', 'user', 'x_', 'X-', 'old', 'Admin'];
  const words = ['pass', 'passwd', 'password', 'secret', 'token', 'key', 'auth', 'credential', 'Pass', 'KEY', 'Token', 'pwd', 'tokens', 'keys', 'auths'];
  const suffixes = ['', 's', 'info', 'data', 'value', 'Store', '_v2', 'Hash', '1', 'word'];
  let checked = 0;
  const leaks: string[] = [];
  for (const part of parts) for (const word of words) for (const suffix of suffixes) {
    const key = part + word + suffix;
    for (const shape of [{[key]: value}, {o: {[key]: value}}, {[key]: [value]}, {[key]: {v: value}}, {r: [{[key]: value, ev: `use ${value}`}]}]) {
      // Only the shapes the old text guard refused over the serialized document.
      if (!hasKnownSecret(JSON.stringify(shape, null, 2))) continue;
      checked++;
      assert.equal(jsonHasKnownSecret(shape), true, JSON.stringify(shape));
      const masked = maskSecretFields(shape);
      const written = jsonHasKnownSecret(masked) ? '' : JSON.stringify(masked);
      if (written.includes(value) || JSON.stringify(redactJsonSecrets(shape)).includes(value)) leaks.push(JSON.stringify(shape));
    }
  }
  assert.ok(checked > 5000, String(checked));
  assert.deepEqual(leaks, []);
  // A name the assignment pattern matches on its own opens a secret subtree; numbers below it stay.
  assert.deepEqual(maskSecretFields({keyinfo: {v: value, n: 3}}), {keyinfo: {'…1': 'Zq8h…', '…2': 3}});
});
