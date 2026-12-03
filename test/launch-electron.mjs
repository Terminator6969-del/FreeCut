import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.FRECUT_SMOKE;
delete env.FRECUT_SHOT;
const testFile = process.argv[2];
if (!testFile) throw new Error('Pass an Electron integration test path.');
const child = spawn(require('electron'), [testFile], { env, stdio: 'inherit' });
child.on('exit', (code) => { process.exitCode = code ?? 1; });
child.on('error', (err) => { console.error(err); process.exitCode = 1; });
