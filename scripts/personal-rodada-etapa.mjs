// One module child of a verification round (src/verification-round-driver.ts), run inside its own transient user unit:
//   node scripts/personal-rodada-etapa.mjs <pasta-da-etapa> <argumentos do node...>
// Writes the child's stdout and stderr to the step folder and, when it ends, result.json with its exit status. The gateway
// reads them on its next tick, also after its own restart: the outcome never depends on the gateway that launched it.
import {spawn} from 'node:child_process';
import {closeSync, openSync, renameSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
const [directory, ...args] = process.argv.slice(2);
if (!directory || !args.length) {
  console.error('Uso: node scripts/personal-rodada-etapa.mjs <pasta> <argumentos...>');
  process.exit(2);
}
const root = resolve(import.meta.dirname, '..');
const out = openSync(join(directory, 'stdout.txt'), 'a', 0o600);
const err = openSync(join(directory, 'stderr.txt'), 'a', 0o600);
const child = spawn(process.execPath, args, {cwd: root, stdio: ['ignore', out, err], env: process.env});
const forward = signal => { try { child.kill(signal); } catch { /* already gone */ } };
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => forward(signal));
child.on('close', (exitCode, signal) => {
  closeSync(out);
  closeSync(err);
  const pending = join(directory, 'result.json.tmp');
  writeFileSync(pending, `${JSON.stringify({exitCode, signal, endedAt: new Date().toISOString()})}\n`, {mode: 0o600});
  renameSync(pending, join(directory, 'result.json'));
  process.exit(0);
});
