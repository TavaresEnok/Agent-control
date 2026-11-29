import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {chmod, lstat, open, readdir} from 'node:fs/promises';
import {basename, join, relative, sep} from 'node:path';

const ELLIPSIS = '\u2026';
const SHA256_MIN_LENGTH = 16;
// A masked value already contains the ellipsis; do not treat that token as a new secret.
const NOT_A_MASK = String.raw`(?![^\s\u2026]*\u2026)`;
// A quoted value keeps internal spaces. An unquoted value stops at whitespace.
const SECRET_VALUE = String.raw`(?:"[^"\r\n]*"|'[^'\r\n]*'|\S+)`;
// `key` is not a letter suffix (monkey) and not the prefix of keyboard.
// No lookbehind on secret: `_` before it is what hid client_secret.
const ASSIGN_NAME = String.raw`pass|passwd|password|secret|token|(?<![A-Za-z])key(?!board)|auth|credential`;

const UNKNOWN_PATTERNS = [
  /-----BEGIN(?: [A-Za-z0-9][A-Za-z0-9 -]{0,80})?-----[\s\S]*?-----END(?: [A-Za-z0-9][A-Za-z0-9 -]{0,80})?-----/g,
  /(?<![A-Z0-9])AKIA[0-9A-Z]{16}(?![A-Z0-9])/g,
  /(?<![A-Z0-9])ASIA[0-9A-Z]{16}(?![A-Z0-9])/g,
  /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{20,400}(?![A-Za-z0-9_])/g,
  /(?<![A-Za-z0-9_])ghp_[A-Za-z0-9]{20,255}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9_])ghs_[A-Za-z0-9]{20,255}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9_])gho_[A-Za-z0-9]{20,255}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9_])npm_[A-Za-z0-9]{20,255}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9_])sk-[A-Za-z0-9_-]{20,400}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9])xox[a-z]-[A-Za-z0-9-]{10,400}(?![A-Za-z0-9-])/g,
  /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^\s/:@\u2026]{1,200}:[^\s/@\u2026]{1,200}@/g,
  /(?<![A-Za-z0-9_])glpat-[A-Za-z0-9_-]{20,255}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_])sk_live_[A-Za-z0-9]{20,255}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9_])rk_live_[A-Za-z0-9]{20,255}(?![A-Za-z0-9])/g,
  /(?<![A-Za-z0-9_])AIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g,
  new RegExp(String.raw`(?<![A-Za-z0-9_])authorization[ \t]*:[ \t]*(?:bearer|basic)[ \t]+${NOT_A_MASK}${SECRET_VALUE}`, 'gi'),
  // 40-char AWS secret access key. Pure hex is a git SHA-1 and must stay.
  /(?<![A-Za-z0-9+/])(?=[A-Za-z0-9+/]{0,39}[G-Zg-z+/])[A-Za-z0-9+/]{40}(?![A-Za-z0-9+/])/g,
  /(?<![A-Za-z0-9])SG\.[A-Za-z0-9_-]{16,128}\.[A-Za-z0-9_-]{16,128}(?![A-Za-z0-9_-])/g,
  // `--password x` and `--password=secret`. A space separates only after `--`.
  new RegExp(String.raw`(?<![A-Za-z0-9_])--(?:${ASSIGN_NAME})\w*(?:["']?\s*[:=]\s*|[ \t]+)${NOT_A_MASK}(?!(?:null|true|false)\b)${SECRET_VALUE}`, 'gi'),
  // Optional quote covers JSON keys. A bare JSON literal is not a secret: "secretPreview": null must stay.
  new RegExp(String.raw`(?:${ASSIGN_NAME})\w*["']?\s*[:=]\s*${NOT_A_MASK}(?!(?:null|true|false)\b)${SECRET_VALUE}`, 'gi'),
];

// The 40-char AWS rule above also matches a lowercase repository path of 40 characters, such as
// backend/internal/attendance/store/errors.go. A random key has no uppercase in about 1 of 10^9, so a lowercase run with a
// slash is a path and stays. Kept outside the list: the collector of module 8 copies the list verbatim.
const AWS_SECRET_KEY = UNKNOWN_PATTERNS.find(pattern => pattern.source.endsWith('[A-Za-z0-9+/]{40}(?![A-Za-z0-9+/])'))!;
const LOWERCASE_PATH = /^[a-z0-9]*\/[a-z0-9/]*$/;
const isLive = (pattern: RegExp, match: string) => pattern !== AWS_SECRET_KEY || !LOWERCASE_PATH.test(match);

function fresh(pattern: RegExp, global: boolean): RegExp {
  const flags = new Set(pattern.flags);
  if (global) flags.add('g');
  else flags.delete('g');
  return new RegExp(pattern.source, [...flags].join(''));
}

export function secretPreview(secret: string): {preview: string; sha256: string} {
  const preview = `${secret.slice(0, 4)}${ELLIPSIS}`;
  if (secret.length < SHA256_MIN_LENGTH) return {preview, sha256: ''};
  return {
    preview,
    sha256: createHash('sha256').update(secret, 'utf8').digest('hex'),
  };
}

function masked(secret: string): string {
  const preview = secretPreview(secret);
  if (secret.length < SHA256_MIN_LENGTH) return preview.preview;
  return `${preview.preview} (sha256:${preview.sha256})`;
}

export function redactText(text: string, secrets: readonly string[]): string {
  const unique = [...new Set(secrets.filter(secret => secret.length >= 4))];
  unique.sort((left, right) => right.length - left.length || (left < right ? -1 : 1));
  const ranges: {start: number; end: number; secret: string}[] = [];
  for (const secret of unique) {
    let from = 0;
    while (from < text.length) {
      const start = text.indexOf(secret, from);
      if (start < 0) break;
      const end = start + secret.length;
      if (!ranges.some(range => start < range.end && end > range.start)) ranges.push({start, end, secret});
      from = end;
    }
  }
  ranges.sort((left, right) => left.start - right.start);
  let out = '';
  let cursor = 0;
  for (const range of ranges) {
    if (range.start < cursor) continue;
    out += text.slice(cursor, range.start) + masked(range.secret);
    cursor = range.end;
  }
  return out + text.slice(cursor);
}

export function redactUnknownSecrets(text: string, mask: (secret: string) => string = masked): string {
  let out = text;
  for (const pattern of UNKNOWN_PATTERNS) out = out.replace(fresh(pattern, true), match => (isLive(pattern, match) ? mask(match) : match));
  return out;
}

// A JSON key names a secret when one of its words does: `Secret`, `apiKey`, `client_secret`, `AppSecret`.
// `Author`, `keywords` and `evaluated_keys` are not secrets, and the old unanchored text pattern masked them.
const SECRET_WORDS = new Set(['pass', 'passwd', 'password', 'passwords', 'passphrase', 'secret', 'secrets', 'token', 'tokens', 'key', 'auth', 'credential', 'credentials']);
const MASK_SHAPE = /^.{0,4}\u2026(?: \(sha256:[0-9a-f]{64}\))?$/u;
// Shorter values are masked under their own key but not hunted for in other fields: a 4-character word would eat prose.
const PROPAGATE_MIN_LENGTH = 8;

function isSecretKey(key: string): boolean {
  const words = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/);
  return words.some(word => SECRET_WORDS.has(word));
}

function secretText(value: unknown): string | null {
  const text = typeof value === 'string' ? value : typeof value === 'number' ? String(value) : null;
  if (text === null || text.length === 0 || /^(?:null|true|false)$/.test(text) || MASK_SHAPE.test(text)) return null;
  return text;
}

/** Values the tool filed under a secret-looking key. The same value shows up in `Match`, in code blocks and in messages. */
function collectJsonSecrets(value: unknown, key: string | null, found: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectJsonSecrets(item, key, found);
  } else if (value !== null && typeof value === 'object') {
    for (const [name, item] of Object.entries(value)) collectJsonSecrets(item, name, found);
  } else if (key !== null && isSecretKey(key)) {
    const text = secretText(value);
    if (text !== null && text.length >= PROPAGATE_MIN_LENGTH) found.add(text);
  }
}

function redactJsonValue(value: unknown, key: string | null, secrets: readonly string[]): unknown {
  if (Array.isArray(value)) return value.map(item => redactJsonValue(item, key, secrets));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [name, item] of Object.entries(value)) {
      // defineProperty: a plain assignment to "__proto__" would swap the prototype and drop the field.
      Object.defineProperty(out, redactUnknownSecrets(name), {value: redactJsonValue(item, name, secrets), enumerable: true, writable: true, configurable: true});
    }
    return out;
  }
  if (key !== null && isSecretKey(key)) {
    const text = secretText(value);
    if (text !== null) return masked(text);
  }
  return typeof value === 'string' ? redactUnknownSecrets(redactText(value, secrets)) : value;
}

/**
 * Redacts a JSON document value by value, so the result is still valid JSON. Running the text patterns over the raw
 * document eats quotes and commas around a match (`"Secret": "x",` becomes `"Secr… (sha256:…),`) and breaks the file.
 * A value under a secret-looking key is masked whole, and that same value is masked wherever else it appears (`Match`).
 * Every other string goes through redactUnknownSecrets. Written compact, so the file does not outgrow the read limit.
 * Returns null when the text is not JSON, so the caller can fall back to the text patterns.
 */
export function redactJsonDocument(text: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  const found = new Set<string>();
  collectJsonSecrets(parsed, null, found);
  const compact = JSON.stringify(parsed);
  const redacted = JSON.stringify(redactJsonValue(parsed, null, [...found]));
  return redacted === compact ? text : `${redacted}\n`;
}

// Compound names written as one lowercase word, where isSecretKey sees no separate word. Compared without separators.
const SECRET_COMPOUNDS = new Set(['authorization', 'authtoken', 'authcode', 'accesstoken', 'apikey', 'accesskey', 'secretkey',
  'privatekey', 'clientsecret', 'dbpassword', 'connectionstring', 'passcode', 'passkey', 'pwd', 'sessionid', 'sessionkey', 'cookie', 'bearer']);
// Strong words name a secret anywhere in the key: adminpassword, ADMINPASSWORD, jwtsecret, refreshtoken, Passwort, passwordhash.
// `senha`, `credenc` (credenciais) and `chave` are the Portuguese words: the projects examined here are written in it.
const STRONG_SECRET_PARTS = ['passw', 'passphrase', 'secret', 'token', 'credential', 'credenc', 'pwd', 'authorization', 'senha'];
// Weak words name a secret as a whole word (isSecretKey) or at the end of the key (userpass, oauth, dbkey). As the prefix of a
// longer word they do not: author, keywords, passed and passage stay in clear.
const WEAK_SECRET_END = /(?:key|auth|pass|chave)(?![a-z])/;
const KEY_MASK = /^…\d+$/u;

/**
 * The key names a secret. Every name the old assignment pattern matched is covered, except a weak word used as the prefix of a
 * longer word (author, keywords), which is what made that pattern refuse our own reports.
 */
function isSecretName(key: string): boolean {
  const lower = key.toLowerCase();
  const joined = lower.replace(/[^a-z0-9]/g, '');
  // isSecretKey knows `key` and `token` but not every plural (`apiKeys`): the singular of each word is checked too.
  return isSecretKey(key) || isSecretKey(key.replace(/s(?![a-z])/g, '')) || SECRET_COMPOUNDS.has(joined)
    || STRONG_SECRET_PARTS.some(part => joined.includes(part)) || WEAK_SECRET_END.test(lower);
}

/**
 * Safety net, the pair check of the old text guard with the real value: a string the name rules missed (`authinfo`, `keystore`,
 * `keyvalue`) is a secret when `name=value` matches the text patterns. The writers mask it; the checks refuse it. A value that is
 * already a mask does not match (NOT_A_MASK). It also takes `author` and `keywords`: the raw file is a debugging copy, and a
 * masked word there costs less than a secret on disk.
 */
function isSecretPair(key: string | null, value: unknown): value is string {
  return key !== null && typeof value === 'string' && secretText(value) !== null && hasKnownSecret(`${key}=${value}`);
}

/**
 * A string under a key that names a secret is a secret, even when it has no known shape: `{"password":"hunter2"}`. So is every
 * string below that key, however deep: `{"password":{"value":"hunter2"}}`, `{"secrets":{"stripe":"x"}}`.
 * Numbers, booleans, null, the empty string and an existing mask are never secrets.
 */
function isSecretString(value: unknown, underSecret: boolean): value is string {
  return underSecret && typeof value === 'string' && secretText(value) !== null;
}

/**
 * The values maskJson will mask, to be masked again wherever else they appear: a gitleaks `Match` repeats its `Secret`.
 * The same rule and the same minimum length (PROPAGATE_MIN_LENGTH) as redactJsonDocument: a shorter value is a common word or
 * path (`admin`, `/login`) and masking it in every other string would eat the report. A short value is still masked under its
 * own key, and the text patterns still catch `password = "x"` in a neighbour.
 */
function collectMasked(value: unknown, key: string | null, underSecret: boolean, keepKnown: boolean, found: Set<string>): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      const context = itemContext(value, index, key, underSecret);
      collectMasked(item, context.key, context.underSecret, keepKnown, found);
    });
  } else if (value !== null && typeof value === 'object') {
    for (const [name, item] of Object.entries(value)) {
      if (underSecret && name.length >= PROPAGATE_MIN_LENGTH) found.add(name);
      collectMasked(item, name, opensSecret(underSecret, name, item), keepKnown, found);
    }
  } else if (masksAs(value, key, underSecret, keepKnown) && value.length >= PROPAGATE_MIN_LENGTH) {
    found.add(value);
  }
}

/**
 * Whether the subtree under `name` is secret: a secret name, or an object or array under a name that the assignment pattern
 * matches on its own (`keyinfo`, `authdata`, `passvalue`), as the old text guard matched `"keyinfo": {`.
 */
function opensSecret(underSecret: boolean, name: string, item: unknown): boolean {
  return underSecret || isSecretName(name) || (item !== null && typeof item === 'object' && isSecretPair(name, 'x'));
}

/**
 * A two-item array that starts with a string is a name and value pair, like a header list (`[["Authorization", "Bearer x"]]`):
 * its second item is read under that name. Returns the key and context for item `index`.
 */
function itemContext(list: readonly unknown[], index: number, key: string | null, underSecret: boolean): {key: string | null; underSecret: boolean} {
  const name = list.length === 2 && typeof list[0] === 'string' ? list[0] : null;
  if (index !== 1 || name === null) return {key, underSecret};
  return {key: name, underSecret: opensSecret(underSecret, name, list[1])};
}

/** Masked: a string under a secret name, or one the pair check catches. A known shape stays when the check must refuse it. */
function masksAs(value: unknown, key: string | null, underSecret: boolean, keepKnown: boolean): value is string {
  return (isSecretString(value, underSecret) || isSecretPair(key, value)) && !(keepKnown && hasKnownSecret(value));
}

function maskJson(value: unknown, key: string | null, underSecret: boolean, text: (value: string) => string, keepKnown: boolean,
  found: readonly string[]): unknown {
  if (Array.isArray(value)) {
    return value.map((item, index) => {
      const context = itemContext(value, index, key, underSecret);
      return maskJson(item, context.key, context.underSecret, text, keepKnown, found);
    });
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    let ordinal = 0;
    for (const [name, item] of Object.entries(value)) {
      // Below a secret key a key name may be the secret itself ({"tokens":{"<secret>":"user1"}}): it becomes an ordinal.
      const outName = underSecret ? `…${++ordinal}` : text(redactText(name, found));
      // defineProperty: a plain assignment to "__proto__" would swap the prototype and drop the field.
      Object.defineProperty(out, outName, {value: maskJson(item, name, opensSecret(underSecret, name, item), text, keepKnown, found),
        enumerable: true, writable: true, configurable: true});
    }
    return out;
  }
  if (masksAs(value, key, underSecret, keepKnown)) return masked(value);
  return typeof value === 'string' ? text(redactText(value, found)) : value;
}

function maskDocument(value: unknown, text: (value: string) => string, keepKnown: boolean): unknown {
  const found = new Set<string>();
  collectMasked(value, null, false, keepKnown, found);
  return maskJson(value, null, false, text, keepKnown, [...found]);
}

/**
 * Masks every string under a secret-looking key, and that same value wherever else it appears, and leaves the rest as it is.
 * A known shape stays, so the check that follows refuses the whole file. Input must be plain JSON data.
 */
export function maskSecretFields(value: unknown): unknown {
  return maskDocument(value, text => text, true);
}

/** maskSecretFields plus the text patterns over every other string and key. Input must be plain JSON data. */
export function redactJsonSecrets(value: unknown): unknown {
  return maskDocument(value, text => redactUnknownSecrets(text), false);
}

/**
 * True when a JSON value holds a live secret: a known shape in any string or key, a string under a secret-looking key, or a key
 * name below one that was not masked. Checked value by value, never over the serialized text: there the assignment pattern
 * matches our own structure, such as `"inputTokens": 5` or `"key": "<sha256>"`, and refused a whole report.
 */
export function jsonHasKnownSecret(value: unknown): boolean {
  const pending: {key: string | null; underSecret: boolean; value: unknown}[] = [{key: null, underSecret: false, value}];
  // One set per context: an object shared by a plain and a secret path is checked under both.
  const seen = {plain: new Set<object>(), secret: new Set<object>()};
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (typeof current.value === 'string') {
      if (hasKnownSecret(current.value) || isSecretString(current.value, current.underSecret) || isSecretPair(current.key, current.value)) return true;
      continue;
    }
    const visited = current.underSecret ? seen.secret : seen.plain;
    if (current.value === null || typeof current.value !== 'object' || visited.has(current.value)) continue;
    visited.add(current.value);
    if (Array.isArray(current.value)) {
      const list = current.value;
      list.forEach((item, index) => pending.push({...itemContext(list, index, current.key, current.underSecret), value: item}));
      continue;
    }
    for (const [name, item] of Object.entries(current.value)) {
      if (hasKnownSecret(name) || (current.underSecret && !KEY_MASK.test(name))) return true;
      pending.push({key: name, underSecret: opensSecret(current.underSecret, name, item), value: item});
    }
  }
  return false;
}

/** True when text still contains a live known secret. A mask from secretPreview does not count. */
export function hasKnownSecret(text: string): boolean {
  return UNKNOWN_PATTERNS.some(pattern => pattern === AWS_SECRET_KEY
    ? [...text.matchAll(fresh(pattern, true))].some(match => isLive(pattern, match[0]))
    : fresh(pattern, false).test(text));
}

/** Basename only, compared in lowercase. `identity.ts` is not secret-class; `id_rsa` is. */
export function isSecretClassBasename(file: string): boolean {
  const base = basename(file).toLowerCase();
  if (base === '.env' || base.startsWith('.env') || base.endsWith('.pem') || base.endsWith('.key') || base.startsWith('id_')) return true;
  if (base === '.npmrc' || base === '.netrc' || base === '.pgpass') return true;
  if (base.endsWith('.p12') || base.endsWith('.pfx') || base.endsWith('.jks')) return true;
  if (base.endsWith('.tfstate') || base.endsWith('.tfvars')) return true;
  if (base.startsWith('credentials')) return true;
  if (base.startsWith('service-account') && base.endsWith('.json')) return true;
  return base.includes('kubeconfig');
}

export function secretFileStub(relativePath: string, line?: number | null): string {
  const name = relativePath.split(sep).join('/');
  if (typeof line === 'number' && Number.isInteger(line) && line > 0) return `nome: ${name}\nlinha: ${line}\n`;
  return `nome: ${name}\n`;
}

/** Replace secret-class regular files with a name stub. Symlinks are left untouched. */
export async function replaceSecretClassFiles(root: string): Promise<void> {
  await stubTree(root, root);
}

async function stubTree(root: string, dir: string): Promise<void> {
  for (const name of await readdir(dir)) {
    const path = join(dir, name);
    const info = await lstat(path);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      await stubTree(root, path);
      continue;
    }
    if (!info.isFile() || !isSecretClassBasename(name)) continue;
    const rel = relative(root, path).split(sep).join('/');
    await chmod(path, 0o600);
    const handle = await open(path, constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW);
    try {
      await handle.writeFile(secretFileStub(rel), 'utf8');
    } finally {
      await handle.close();
    }
  }
}
