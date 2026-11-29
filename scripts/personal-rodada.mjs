// npm run personal:rodada -- <instalação.json> <projeto> [iniciar|status|parar|retomar] (see src/personal-round-cli.ts).
import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';
const root=resolve(import.meta.dirname,'..');
const result=spawnSync(process.execPath,['--import','tsx','src/personal-round-cli.ts',...process.argv.slice(2)],{cwd:root,stdio:'inherit'});
process.exit(result.status??1);
