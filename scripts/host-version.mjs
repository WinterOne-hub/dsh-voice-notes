import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

// Read the installed app's manifest using Electron's own ASAR support.
export function hostVersion(binary, resources) {
  const manifest = join(resources, 'app.asar', 'package.json');
  const version = execFileSync(binary, ['-p', 'require(process.argv[1]).version', manifest], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 15000, encoding: 'utf8',
  }).trim();
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) throw new Error('Invalid Harness version');
  console.log('Harness Desktop', version);
  return version;
}
