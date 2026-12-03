import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const staged = path.join(root, 'out', 'ffmpeg-win-x64');
const builder = require.resolve('electron-builder/cli.js');

if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('Build the FreeCut x64 installer from a Windows x64 Node environment.');
}
const files = existsSync(staged) ? readdirSync(staged) : [];
const source = files.find((name) => /^ffmpeg-corresponding-source\.(tar\.(xz|gz|zst)|zip)$/i.test(name));
if (!['ffmpeg.exe', 'ffprobe.exe', 'NOTICES.txt', 'SHA256SUMS.txt', 'licenses'].every((name) => files.includes(name)) || !source) {
  throw new Error('Stage Windows x64 FFmpeg, ffprobe, notices and matching source in out/ffmpeg-win-x64 first. See scripts/ffmpeg/README.md.');
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
const sums = new Map(readFileSync(path.join(staged, 'SHA256SUMS.txt'), 'utf8').split(/\r?\n/)
  .map((line) => line.trim().split(/\s+/, 2)).filter(([hash, file]) => /^[0-9a-f]{64}$/i.test(hash) && file)
  .map(([hash, file]) => [file, hash.toLowerCase()]));
for (const file of ['ffmpeg.exe', 'ffprobe.exe', source]) {
  if (await sha256(path.join(staged, file)) !== sums.get(file)) throw new Error(`FFmpeg staging checksum mismatch: ${file}`);
}
const tool = (name, flag) => {
  const child = spawnSync(path.join(staged, `${name}.exe`), ['-hide_banner', flag], { encoding: 'utf8', windowsHide: true });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`${name} failed its preflight: ${child.stderr}`);
  return child.stdout;
};
const filters = tool('ffmpeg', '-filters');
const encoders = tool('ffmpeg', '-encoders');
for (const filter of ['drawtext', 'xfade', 'premultiply', 'unpremultiply', 'overlay', 'atempo']) {
  if (!new RegExp(`\\s${filter}\\s`).test(filters)) throw new Error(`FFmpeg is missing the ${filter} filter.`);
}
for (const encoder of ['libx264', 'aac']) {
  if (!new RegExp(`\\s${encoder}\\s`).test(encoders)) throw new Error(`FFmpeg is missing the ${encoder} encoder.`);
}
tool('ffprobe', '-version');

// No implicit certificate discovery; a release builder may explicitly pass
// electron-builder's certificate environment variables when signing is desired.
const env = { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' };
delete env.ELECTRON_RUN_AS_NODE;
const args = [builder, '--win', '--x64', '--publish', 'never'];
const result = spawnSync(process.execPath, args, { cwd: root, env, stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const dir = path.join(root, 'out', 'windows');
const filename = `FreeCut-Setup-${version}-win-x64.exe`;
const hash = await sha256(path.join(dir, filename));
copyFileSync(path.join(staged, source), path.join(dir, source));
writeFileSync(path.join(dir, `${filename}.sha256`), `${hash}  ${filename}\n`);
