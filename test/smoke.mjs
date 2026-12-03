// Boots the Electron app with FRECUT_SMOKE=1; the main process exits 0 with
// "SMOKE OK" when the window loads with no renderer errors, 1 otherwise.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const electronBin = require('electron');
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

console.log(`launching: ${electronBin}`);
const env = { ...process.env, FRECUT_SMOKE: '1' };
delete env.ELECTRON_RUN_AS_NODE;
delete env.FRECUT_SHOT;
const child = spawn(electronBin, ['.'], { cwd: root, env });

let out = '';
child.stdout.on('data', (d) => { out += d; process.stdout.write(d); });
child.stderr.on('data', (d) => { out += d; process.stderr.write(d); });

const timer = setTimeout(() => {
  console.error('\nSMOKE TEST FAILED — timeout after 90s');
  child.kill();
  process.exit(1);
}, 90000);

child.on('error', (err) => {
  clearTimeout(timer);
  console.error(`SMOKE TEST FAILED — could not launch Electron: ${err}`);
  process.exit(1);
});

child.on('close', (code) => {
  clearTimeout(timer);
  if (code === 0 && out.includes('SMOKE OK')) {
    console.log('\nSMOKE TEST PASSED');
    process.exit(0);
  }
  console.error(`\nSMOKE TEST FAILED (exit ${code})`);
  process.exit(1);
});
