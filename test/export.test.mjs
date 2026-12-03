// End-to-end export test: generates fixture media, builds the ffmpeg command
// from a multi-track project (fades, gap, overlay, text, music), runs the real
// export, then verifies duration/streams and pixel-checks sampled frames.
import { spawnSync, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { buildExport } = require('../src/main/exportBuilder.js');
const { resolveFfmpeg, resolveFfprobe, probeMedia, runExportPasses, detectHwEncoder } = require('../src/main/ffmpeg.js');

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outDir = path.join(root, 'test', 'out');
fs.mkdirSync(outDir, { recursive: true });

const ff = resolveFfmpeg();
const fp = resolveFfprobe();

let failures = 0;
function check(name, cond, detail = '') {
  if (cond) {
    console.log(`  PASS  ${name}`);
  } else {
    failures += 1;
    console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function run(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: 'pipe', encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`${path.basename(cmd)} failed (status ${r.status}):\n${(r.stderr || '').slice(-2000)}`);
  }
  return r;
}

// --- 1. capability gate -----------------------------------------------------
console.log('1. ffmpeg capability gate');
const filtersOut = run(ff, ['-hide_banner', '-filters']).stdout;
const encOut = run(ff, ['-hide_banner', '-encoders']).stdout;
for (const f of ['drawtext', 'overlay', 'fade', 'adelay', 'amix', 'atrim', 'apad', 'color', 'fps']) {
  check(`filter ${f}`, new RegExp(`\\s${f}\\s`).test(filtersOut));
}
check('encoder libx264', /\slibx264\s/.test(encOut));
check('encoder aac', /\saac\s/.test(encOut));

// --- 2. fixtures ------------------------------------------------------------
console.log('2. generating fixtures');
const A = path.join(outDir, 'A.mp4');
const B = path.join(outDir, 'B.mp4');
const M = path.join(outDir, 'M.m4a');
run(ff, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=duration=4:size=640x360:rate=30',
  '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', A]);
run(ff, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=3:size=640x360:rate=30',
  '-f', 'lavfi', '-i', 'sine=frequency=880:duration=3',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', B]);
run(ff, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=6', '-c:a', 'aac', M]);
check('fixtures created', fs.existsSync(A) && fs.existsSync(B) && fs.existsSync(M));

// --- 3. project + export ----------------------------------------------------
console.log('3. building and running export');
const project = {
  width: 640,
  height: 360,
  fps: 30,
  media: {
    A: { path: A, name: 'A.mp4', duration: 4, width: 640, height: 360, hasVideo: true, hasAudio: true },
    B: { path: B, name: 'B.mp4', duration: 3, width: 640, height: 360, hasVideo: true, hasAudio: true },
    M: { path: M, name: 'M.m4a', duration: 6, width: 0, height: 0, hasVideo: false, hasAudio: true },
  },
  tracks: [
    { id: 'v1', kind: 'video', name: 'Video 1', clips: [
      { id: 'c1', mediaId: 'A', start: 0, offset: 0, duration: 4, fadeIn: true, fadeOut: false },
      { id: 'c2', mediaId: 'B', start: 4, offset: 0, duration: 3, fadeIn: false, fadeOut: true },
      // deliberate gap [7, 9): must export as black
    ] },
    { id: 'v2', kind: 'video', name: 'Video 2', clips: [
      // overlay isolated over the black gap -> proves enable-window compositing
      { id: 'c3', mediaId: 'B', start: 7.2, offset: 0.5, duration: 0.6 },
    ] },
    { id: 't1', kind: 'text', name: 'Text', clips: [
      { id: 'c4', text: 'FreeCut\nis free', start: 8, duration: 1, preset: 'bottom-center', fontSize: 40, color: '#ffffff' },
    ] },
    { id: 'a1', kind: 'audio', name: 'Music', clips: [
      { id: 'c5', mediaId: 'M', start: 0, offset: 0, duration: 6 },
    ] },
  ],
};

const outFile = path.join(outDir, 'result.mp4');
try { fs.unlinkSync(outFile); } catch { /* fresh */ }

const built = buildExport(project, outFile);
console.log(`  duration target: ${built.duration}s`);
for (const [i, p] of built.passes.entries()) {
  console.log(`  pass ${i + 1}: ffmpeg ${p.args.map((a) => (/[\s;]/.test(a) ? JSON.stringify(a) : a)).join(' ')}`);
}

let result;
try {
  result = await runExportPasses({ passes: built.passes, totalDuration: built.duration });
} finally {
  for (const f of built.tempFiles) { try { fs.unlinkSync(f); } catch { /* best effort */ } }
}
check('ffmpeg exit 0', result.ok, result.error ? result.error.slice(-4000) : '');
if (!result.ok) {
  console.error('\nExport failed — aborting remaining checks.');
  process.exit(1);
}
check('output file exists', fs.existsSync(outFile));

// --- 4. container verification ---------------------------------------------
console.log('4. verifying output');
const facts = probeMedia(outFile);
check('duration ≈ 9s', Math.abs(facts.duration - 9) < 0.5, `got ${facts.duration}`);
check('video stream 640x360', facts.hasVideo && facts.width === 640 && facts.height === 360);
check('audio stream present', facts.hasAudio);

const audioDur = (() => {
  const r = spawnSync(fp, ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=duration',
    '-of', 'default=nw=1:nk=1', outFile], { encoding: 'utf8' });
  return Number.parseFloat(r.stdout);
})();
check('audio padded to full length (≥8.5s)', Number.isFinite(audioDur) && audioDur >= 8.5, `got ${audioDur}`);

function frameStats(t) {
  const buf = execFileSync(ff, ['-v', 'error', '-i', outFile, '-ss', String(t),
    '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 64 * 1024 * 1024 });
  let sum = 0;
  let max = 0;
  for (const b of buf) { sum += b; if (b > max) max = b; }
  return { avg: sum / buf.length, max };
}

// frame timing at 30fps: output-seek lands on the first frame at/after t.
// t=0.01 -> frame at 0.0333s, fade factor 0.083 -> very dark (<=40).
const f005 = frameStats(0.01);   // inside clip 1 fade-in
const f050 = frameStats(0.5);    // clip 1 fully visible
const f500 = frameStats(5.0);    // clip 2 playing
const f695 = frameStats(6.95);   // inside clip 2 fade-out (factor 0.125 -> very dark)
const f750 = frameStats(7.5);    // overlay over black gap -> NOT black
const f790 = frameStats(7.9);    // gap after overlay -> black
const f850 = frameStats(8.5);    // white text on black

check('fade-in darkens start frame', f005.max <= 40, `max ${f005.max}`);
check('clip visible after fade-in', f050.max > 100, `max ${f050.max}`);
check('clip 2 playing at t=5', f500.avg > 10, `avg ${f500.avg}`);
check('fade-out darkens end frame', f695.max <= 40, `max ${f695.max}`);
check('overlay composites over gap', f750.avg > 10, `avg ${f750.avg}`);
check('gap renders black after overlay', f790.avg < 5, `avg ${f790.avg}`);
check('text renders white on black', f850.max > 200, `max ${f850.max}`);
check('text frame otherwise dark', f850.avg < 80, `avg ${f850.avg}`);

console.log('5. verifying retimed video and audio');
const hwEncoder = detectHwEncoder();
const rates = [[0.5, ''], [2, ''], ...(hwEncoder ? [[2, hwEncoder]] : [])];
if (!hwEncoder) console.log('  SKIP  hardware encode (no usable accelerator on this host)');
for (const [speed, encoder] of rates) {
  const name = `${speed}x-${encoder || 'software'}`;
  const file = path.join(outDir, `${name}.mp4`);
  const duration = 2 / speed;
  const p = {
    width: 640, height: 360, fps: 30, media: { A: probeMedia(A) },
    tracks: [{ kind: 'video', clips: [{ mediaId: 'A', start: 0, offset: 0.5, speed, duration }] }],
  };
  const plan = buildExport(p, file, { hwEncoder: encoder });
  try {
    const res = await runExportPasses({ passes: plan.passes, totalDuration: duration });
    check(`${name} export`, res.ok, res.error);
    if (!res.ok) continue;
    const streams = JSON.parse(run(fp, ['-v', 'error', '-show_entries', 'stream=codec_type,duration', '-of', 'json', file]).stdout).streams;
    for (const kind of ['video', 'audio']) {
      const length = Number(streams.find((stream) => stream.codec_type === kind)?.duration);
      check(`${name} ${kind} duration`, Math.abs(length - duration) < 0.05, `got ${length}; expected ${duration}`);
    }
  } finally {
    for (const f of plan.tempFiles) { try { fs.unlinkSync(f); } catch { /* best effort */ } }
  }
}

console.log(failures === 0 ? '\nEXPORT TEST PASSED' : `\nEXPORT TEST FAILED (${failures} failure(s))`);
process.exit(failures === 0 ? 0 : 1);
