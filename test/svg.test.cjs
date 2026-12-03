'use strict';
// Run with Electron (not Node): node_modules/.bin/electron test/svg.test.cjs
// Covers real media IPC, preview decoding, cache restoration, and FFmpeg pixels.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow } = require('electron');
const { buildExport } = require('../src/main/exportBuilder.js');
const { resolveFfmpeg } = require('../src/main/ffmpeg.js');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'freecut-svg-test-'));
const userData = path.join(scratch, 'user-data');
app.setPath('userData', userData);
require('../src/main/main.js');

function ffmpeg(...args) {
  const result = spawnSync(resolveFfmpeg(), ['-hide_banner', '-loglevel', 'error', ...args], { windowsHide: true });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

async function test() {
  await app.whenReady();
  const [win] = BrowserWindow.getAllWindows();
  if (win.webContents.isLoading()) await once(win.webContents, 'did-finish-load');
  const invoke = (method, arg) => win.webContents.executeJavaScript(`window.freecut.${method}(${JSON.stringify(arg)})`);

  let requested = 0;
  const server = http.createServer((_req, res) => {
    requested++;
    res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
    res.end('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="white"/></svg>');
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const svgPath = path.join(scratch, 'Transparent Logo.SVG');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 32" onload="document.querySelector('rect').setAttribute('fill', 'red')">
      <rect width="32" height="32" fill="#00ff00"/>
      <image x="48" y="0" width="16" height="32" href="http://127.0.0.1:${server.address().port}/external.svg"/>
    </svg>`;
    fs.writeFileSync(svgPath, svg);
    const [probe] = await invoke('probeMedia', [svgPath]);
    assert.equal(probe.ok, true, probe.error);
    const { facts } = probe;
    assert.deepEqual(facts, {
      path: facts.path,
      sourcePath: svgPath,
      name: 'Transparent Logo.SVG',
      duration: 0,
      width: 64,
      height: 32,
      hasVideo: true,
      hasAudio: false,
      hasImage: true,
    });
    assert.ok(path.relative(userData, facts.path).startsWith('svg-stills-v1' + path.sep));
    assert.match(facts.path, /\.png$/);
    const [reprobe] = await invoke('probeMedia', [svgPath]);
    assert.deepEqual(reprobe, probe);

    const pixels = await win.webContents.executeJavaScript(`(${async (url) => {
      const im = new Image();
      im.src = url;
      await im.decode();
      const canvas = document.createElement('canvas');
      canvas.width = im.width;
      canvas.height = im.height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(im, 0, 0);
      return [Array.from(ctx.getImageData(12, 12, 1, 1).data), Array.from(ctx.getImageData(56, 12, 1, 1).data)];
    }})(${JSON.stringify(pathToFileURL(facts.path).href)})`);
    assert.deepEqual(pixels, [[0, 255, 0, 255], [0, 0, 0, 0]], 'preview PNG preserves alpha, ignores script and external image');
    assert.equal(requested, 0, 'external resources must not load');

    // The saved project references the same persistent PNG even if the source moves.
    fs.renameSync(svgPath, path.join(scratch, 'old-logo.svg'));
    let paths = await invoke('checkPaths', [facts.path, svgPath]);
    assert.equal(paths[facts.path], true);
    assert.equal(paths[svgPath], false);
    assert.equal((await invoke('restoreSvg', svgPath)).ok, false);
    fs.renameSync(path.join(scratch, 'old-logo.svg'), svgPath);
    fs.unlinkSync(facts.path);
    assert.deepEqual(await invoke('restoreSvg', svgPath), probe, 'cache can be regenerated from project sourcePath');
    paths = await invoke('checkPaths', [facts.path]);
    assert.equal(paths[facts.path], true);
    fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><broken></svg>');
    const [bad] = await invoke('probeMedia', [svgPath]);
    assert.equal(bad.ok, false, 'malformed SVG must not import');
    assert.ok(fs.existsSync(facts.path), 'a failed re-import cannot clobber a cached project asset');

    const base = path.join(scratch, 'base.mp4');
    const exported = path.join(scratch, 'exported.mp4');
    ffmpeg('-f', 'lavfi', '-i', 'color=c=red:s=128x128:r=30:d=1', '-c:v', 'libx264', base);
    const project = {
      width: 128, height: 128, fps: 30,
      media: { logo: facts, base: { path: base, hasVideo: true, hasAudio: false } },
      tracks: [
        { kind: 'video', clips: [{ mediaId: 'base', start: 0, offset: 0, duration: 1 }] },
        { kind: 'video', clips: [{ mediaId: 'logo', start: 0.2, offset: 0, duration: 0.6, scale: 1 }] },
      ],
    };
    const exportPlan = buildExport(project, exported);
    for (const { args } of exportPlan.passes) ffmpeg(...args);
    const rgb = (stamp, x) => [...ffmpeg('-ss', String(stamp), '-i', exported, '-vf', `crop=2:2:${x}:64`, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-').subarray(0, 3)];
    const green = rgb(0.4, 24);
    const behind = rgb(0.4, 112);
    const outside = rgb(0.9, 24);
    assert.ok(green[1] > 200 && green[0] < 35, `expected green SVG pixels, got ${green}`);
    assert.ok(behind[0] > 200 && behind[1] < 35, `expected red base under transparent SVG, got ${behind}`);
    assert.ok(outside[0] > 200 && outside[1] < 35, `expected red outside SVG clip time, got ${outside}`);
    console.log('SVG MEDIA TEST PASSED (media IPC, preview alpha, isolated rasterization, cache restore, FFmpeg export)');
  } finally {
    server.close();
  }
}

const watchdog = setTimeout(() => { console.error('SVG media test timed out'); app.exit(1); }, 30000);
test().then(() => { clearTimeout(watchdog); app.exit(0); }, (err) => {
  clearTimeout(watchdog);
  console.error(err);
  app.exit(1);
});
