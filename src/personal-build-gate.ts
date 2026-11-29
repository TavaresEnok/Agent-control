import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {Refusal} from './contracts.ts';
import {loadInstallation} from './installation.ts';
import {assertDiskSpaceForLaunch, installationVolumes} from './personal-disk.ts';

/**
 * The launch check of new exams and workers, before an image build (`personal:images`, `personal:tools-image` and the watch's
 * automatic rebuild, which runs `personal:images`): only the whole disk at 95% refuses the build; the AC's size is a target, never a gate.
 * Usage: node --import tsx src/personal-build-gate.ts <instalação.json>. Exit 0 lets the build go; 2 refuses it, with the reason.
 */
export async function assertBuildSpace(installationFile: string): Promise<void> {
  const config = await loadInstallation(resolve(installationFile));
  await assertDiskSpaceForLaunch(installationVolumes(config));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const file = process.argv[2];
  if (!file) { console.error('Uso: node --import tsx src/personal-build-gate.ts <instalação.json>'); process.exitCode = 1; }
  else assertBuildSpace(file).then(() => undefined, (error: unknown) => {
    console.error(error instanceof Refusal ? `Build recusado: ${error.code}.` : `Build recusado: espaço não conferido (${error instanceof Error ? error.message : 'erro'}).`);
    process.exitCode = 2;
  });
}
