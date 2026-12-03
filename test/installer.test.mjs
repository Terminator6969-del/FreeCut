// Install the actual NSIS package to a fresh folder, export using only the
// bundled FFmpeg, then uninstall. Run in a Windows test user account that
// doesn't already have FreeCut installed (this test touches per-user registry).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

assert.equal(process.platform, 'win32');
const root = fileURLToPath(new URL('../', import.meta.url));
const { version } = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
const setup = path.resolve(process.argv[2] || path.join(root, 'out', 'windows', `FreeCut-Setup-${version}-win-x64.exe`));
assert.ok(existsSync(setup), `Installer not found: ${setup}`);
const env = { ...process.env };
for (const key of ['ELECTRON_RUN_AS_NODE', 'FRECUT_FFMPEG', 'FRECUT_FFPROBE', 'FRECUT_SMOKE', 'FRECUT_SHOT', 'NODE_OPTIONS']) delete env[key];
const windows = env.SystemRoot || 'C:\\Windows';
for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key];
env.PATH = [path.join(windows, 'System32'), windows].join(';');

function run(program, args, timeout = 120_000) {
  const r = spawnSync(program, args, { env, windowsHide: true, encoding: 'utf8', timeout });
  if (r.error) throw r.error;
  assert.equal(r.status, 0, `${path.basename(program)} ${args.join(' ')} failed: ${r.stderr}\n${r.stdout}`);
  return r.stdout;
}

const reg = path.join(windows, 'system32', 'reg.exe');
for (const hive of ['HKCU', 'HKLM']) {
  const search = spawnSync(reg, ['query', `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall`, '/s', '/f', 'FreeCut', '/d', '/e'], { env, encoding: 'utf8', windowsHide: true });
  assert.ok(!/REG_SZ\s+FreeCut\b/i.test(search.stdout || ''), 'Refusing to replace an existing FreeCut installation. Run in a clean Windows test user.');
}

async function until(check, label, timeout = 30_000) {
  const end = Date.now() + timeout;
  let error;
  do {
    try { const result = await check(); if (result) return result; } catch (err) { error = err; }
    await sleep(200);
  } while (Date.now() < end);
  throw new Error(`Timed out: ${label}`, { cause: error });
}

async function connect(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let seq = 0;
  socket.addEventListener('message', ({ data }) => {
    const response = JSON.parse(data);
    const request = pending.get(response.id);
    if (!request) return;
    pending.delete(response.id);
    if (response.error) request.reject(new Error(response.error.message));
    else request.resolve(response.result);
  });
  await Promise.race([
    new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error('Could not open local Chromium debug socket')), { once: true });
    }),
    sleep(10000, undefined, { ref: false }).then(() => { throw new Error('Timed out opening local Chromium debug socket'); }),
  ]);
  return {
    async evaluate(expression) {
      const id = ++seq;
      const timer = AbortSignal.timeout(35_000);
      const msg = await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        timer.addEventListener('abort', () => {
          if (pending.delete(id)) reject(new Error('Timed out running a packaged app check'));
        }, { once: true });
        socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
      });
      if (msg.exceptionDetails) throw new Error(msg.exceptionDetails.exception?.description || msg.exceptionDetails.text);
      return msg.result.value;
    },
    close() { socket.close(); },
  };
}

const tempRoot = await fs.realpath(os.tmpdir());
const temp = await fs.mkdtemp(path.join(tempRoot, 'freecut-installer-'));
const installed = path.join(temp, 'Installed FreeCut');
const profile = path.join(temp, 'test-profile');
const executable = path.join(installed, 'FreeCut.exe');
let child;
let client;
try {
  // NSIS requires /D= last and unquoted, including when the path has spaces.
  const installer = spawn(setup, ['/S', `/D=${installed}`], { env, windowsVerbatimArguments: true, stdio: 'ignore' });
  const installTimeout = setTimeout(() => installer.kill(), 120_000);
  const [code] = await once(installer, 'exit').finally(() => clearTimeout(installTimeout));
  assert.equal(code, 0, 'installer exit status');
  await until(() => existsSync(executable), 'FreeCut.exe installation');
  const bundled = path.join(installed, 'resources', 'ffmpeg');
  assert.ok(existsSync(path.join(bundled, 'ffmpeg.exe')));
  assert.ok(existsSync(path.join(bundled, 'ffprobe.exe')));
  assert.ok((await fs.readdir(bundled)).some((name) => /^ffmpeg-corresponding-source\./.test(name)));
  assert.ok(existsSync(path.join(bundled, 'NOTICES.txt')), 'FFmpeg license notices must be installed');
  const shortcut = path.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'FreeCut.lnk');
  assert.ok(existsSync(shortcut), 'installer creates a Start menu shortcut');
  console.log('Installer copied app, media tools, source, notices, and Start menu shortcut.');
  await fs.mkdir(profile);
  child = spawn(executable, [`--user-data-dir=${profile}`, '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1'], { env, cwd: installed, stdio: 'ignore' });
  const port = await until(async () => (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0], 'installed app launch');
  const target = await until(async () => {
    const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
    return pages.find((x) => x.type === 'page' && x.url.endsWith('/renderer/index.html'));
  }, 'packaged editor window');
  client = await connect(target.webSocketDebuggerUrl);
  await until(() => client.evaluate('document.readyState === "complete" && /FreeCut/.test(document.title) && !!window.freecut?.ffmpegInfo'), 'desktop renderer initialization');
  const info = await client.evaluate('window.freecut.ffmpegInfo()');
  assert.equal(info.ok, true, info.error);
  assert.equal(info.ffmpeg, path.join(bundled, 'ffmpeg.exe'));
  assert.equal(info.ffprobe, path.join(bundled, 'ffprobe.exe'));
  console.log('Installed editor launched and selected FFmpeg and ffprobe from its own resources.');

  const fixture = path.join(temp, 'Media with audio.mp4');
  run(info.ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=2', '-f', 'lavfi', '-i', 'sine=duration=2', '-c:v', 'libx264', '-c:a', 'aac', '-shortest', fixture]);
  const [probe] = await client.evaluate(`window.freecut.probeMedia(${JSON.stringify([fixture])})`);
  assert.equal(probe.ok, true, probe.error);
  assert.equal(probe.facts.hasVideo, true);
  assert.equal(probe.facts.hasAudio, true);
  const svg = path.join(temp, 'Installed logo.svg');
  await fs.writeFile(svg, '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="20" height="20" fill="lime"/></svg>');
  const [logo] = await client.evaluate(`window.freecut.probeMedia(${JSON.stringify([svg])})`);
  assert.equal(logo.ok, true, logo.error);
  assert.equal(logo.facts.hasImage, true);
  const output = path.join(temp, 'Installed export.mp4');
  const project = {
    width: 320, height: 180, fps: 30, media: { fixture: probe.facts, logo: logo.facts },
    tracks: [
      { id: 'video', kind: 'video', clips: [
        { id: 'first', mediaId: 'fixture', start: 0, offset: 0, duration: 1 },
        { id: 'second', mediaId: 'fixture', start: 1, offset: 0, duration: 1, crossfade: true },
      ] },
      { id: 'overlay', kind: 'video', clips: [{ id: 'logo', mediaId: 'logo', start: 0.2, offset: 0, duration: 1.2, px: 0.8, py: 0.25, scale: 0.25 }] },
      { id: 'text', kind: 'text', clips: [{ id: 'caption', text: 'FreeCut', start: 0.1, duration: 1.5, fontSize: 28 }] },
    ],
  };
  const result = await client.evaluate(`window.freecut.runExport(${JSON.stringify(project)}, ${JSON.stringify(output)}, () => {}, {})`);
  assert.equal(result.ok, true, result.error);
  const streams = JSON.parse(run(info.ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'json', output])).streams;
  assert.deepEqual(streams.map((x) => x.codec_name), ['h264', 'aac']);
  console.log('Installed FreeCut opened and exported H.264/AAC using bundled tools with PATH cleared.');
} finally {
  client?.close();
  if (child?.exitCode === null && child.signalCode === null) {
    // Terminate only the process started by this test, not other Electron apps.
    const done = once(child, 'exit');
    child.kill();
    await Promise.race([done, sleep(5000)]);
  }
  if (existsSync(executable)) {
    const uninstaller = (await fs.readdir(installed)).find((f) => /^uninstall.*\.exe$/i.test(f));
    assert.ok(uninstaller, 'missing uninstaller');
    run(path.join(installed, uninstaller), ['/S']);
    const shortcut = path.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'FreeCut.lnk');
    // The NSIS launcher unpacks a temporary uninstaller process. Shortcut
    // cleanup can happen after the executable itself has been removed.
    await until(() => !existsSync(executable) && !existsSync(shortcut), 'silent uninstall and shortcut cleanup', 60_000);
  }
  assert.equal(path.dirname(temp), tempRoot);
  assert.match(path.basename(temp), /^freecut-installer-/);
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 3 }).catch((err) => console.warn(`Test profile cleanup: ${err.message}`));
}
console.log('WINDOWS INSTALLER TEST PASSED (install, launch, probe, export, uninstall)');
