'use strict';
// FFmpeg discovery, media probing, and export execution for FreeCut.
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const KNOWN_DIRS = [
  ...(process.resourcesPath ? [path.join(process.resourcesPath, 'ffmpeg')] : []),
  ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'rea-video-ffmpeg', 'bin')] : []),
];

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function exeName(name) {
  return process.platform === 'win32' ? `${name}.exe` : name;
}

function searchOnPath(name) {
  const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
  try {
    const r = spawnSync(cmd, [name], { encoding: 'utf8' });
    if (r.status === 0) {
      const line = (r.stdout || '').split(/\r?\n/).find((l) => l.trim());
      if (line) return line.trim();
    }
  } catch { /* fall through */ }
  return null;
}

function resolveTool(name, envVar) {
  const fromEnv = process.env[envVar];
  if (fromEnv && isFile(fromEnv)) return fromEnv;
  for (const dir of KNOWN_DIRS) {
    const p = path.join(dir, exeName(name));
    if (isFile(p)) return p;
  }
  const onPath = searchOnPath(name);
  if (onPath && isFile(onPath)) return onPath;
  throw new Error(`${name} was not found. Install FFmpeg, or set ${envVar} to the full path of the ${name} executable.`);
}

function resolveFfmpeg() { return resolveTool('ffmpeg', 'FRECUT_FFMPEG'); }
function resolveFfprobe() { return resolveTool('ffprobe', 'FRECUT_FFPROBE'); }

function probeMedia(file) {
  const ffprobe = resolveFfprobe();
  const isImg = /\.(png|jpe?g|webp|bmp)$/i.test(file);
  const r = spawnSync(ffprobe, [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    file,
  ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) {
    throw new Error(`ffprobe failed for ${file}: ${(r.stderr || 'unknown error').slice(0, 300)}`);
  }
  const j = JSON.parse(r.stdout);
  const streams = j.streams || [];
  const v = streams.find((s) => s.codec_type === 'video');
  const a = streams.find((s) => s.codec_type === 'audio');
  let duration = isImg ? 0 : Number.parseFloat(j.format && j.format.duration);
  if (!isImg && !Number.isFinite(duration)) duration = Number.parseFloat(v && v.duration);
  if (!isImg && !Number.isFinite(duration)) duration = Number.parseFloat(a && a.duration);
  if (!Number.isFinite(duration)) duration = 0;
  return {
    path: file,
    name: path.basename(file),
    duration,
    width: (v && v.width) || 0,
    height: (v && v.height) || 0,
    hasVideo: Boolean(v),
    hasAudio: isImg ? false : Boolean(a),
    hasImage: isImg && Boolean(v),
  };
}

// Runs ffmpeg with `-progress pipe:1`; reports progress as 0..1.
// `progressRange` maps this run's 0..1 into a slice of the overall export
// progress (multi-pass exports run sequentially and split the range).
function runExport({ args, totalDuration, onProgress, progressRange, onSpawn, isCancelled }) {
  const [r0, r1] = progressRange || [0, 1];
  const report = (p) => { if (onProgress) onProgress(r0 + p * (r1 - r0)); };
  return new Promise((resolve) => {
    if (isCancelled && isCancelled()) { resolve({ ok: false, cancelled: true, error: 'Export cancelled' }); return; }
    let ff;
    try { ff = resolveFfmpeg(); } catch (err) { resolve({ ok: false, error: String(err.message || err) }); return; }
    const child = spawn(ff, args, { windowsHide: true });
    if (onSpawn) onSpawn(child);
    let stderr = '';
    let stdout = '';
    child.stdout.on('data', (d) => {
      stdout += d;
      if (stdout.length > 65536) stdout = stdout.slice(-32768);
      for (const line of stdout.split(/\r?\n/)) {
        let seconds = null;
        let m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
        if (m) seconds = Number(m[1]) / 1e6; // ffmpeg reports microseconds for both keys
        if (seconds === null) {
          m = /^out_time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(line);
          if (m) seconds = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
        }
        if (seconds !== null && totalDuration > 0) {
          try { report(Math.min(0.999, Math.max(0, seconds / totalDuration))); } catch { /* ignore */ }
        }
      }
    });
    child.stderr.on('data', (d) => {
      stderr += d;
      if (stderr.length > 200000) stderr = stderr.slice(-100000);
    });
    child.on('error', (err) => resolve({ ok: false, error: String(err && err.message || err) }));
    child.on('close', (code) => {
      if (isCancelled && isCancelled()) {
        resolve({ ok: false, cancelled: true, error: 'Export cancelled' });
      } else if (code === 0) {
        try { report(1); } catch { /* ignore */ }
        resolve({ ok: true });
      } else {
        resolve({ ok: false, error: stderr.slice(-3000) || `ffmpeg exited with code ${code}` });
      }
    });
  });
}

// Runs a list of export passes sequentially, splitting overall progress
// evenly across passes. Stops at the first failure.
async function runExportPasses({ passes, totalDuration, onProgress, onSpawn, isCancelled }) {
  const n = Math.max(1, passes.length);
  for (let i = 0; i < n; i++) {
    if (isCancelled && isCancelled()) return { ok: false, cancelled: true, error: 'Export cancelled' };
    const range = [i / n, (i + 1) / n];
    const r = await runExport({
      args: passes[i].args,
      totalDuration,
      onProgress,
      progressRange: range,
      onSpawn,
      isCancelled,
    });
    if (!r.ok) return r;
  }
  return { ok: true };
}

// Extracts normalized amplitude peaks (0..1) for waveform rendering.
function extractWaveform(file, bars = 72) {
  return new Promise((resolve) => {
    let ff;
    try { ff = resolveFfmpeg(); } catch { resolve([]); return; }
    const child = spawn(ff, [
      '-v', 'error',
      '-i', file,
      '-vn',
      '-ac', '1',
      '-ar', '100',
      '-f', 'f32le',
      '-',
    ], { windowsHide: true });
    const chunks = [];
    let totalBytes = 0;
    const MAX_BYTES = 4 * 1024 * 1024;
    child.stdout.on('data', (d) => {
      if (totalBytes < MAX_BYTES) {
        chunks.push(d);
        totalBytes += d.length;
      }
    });
    child.on('error', () => resolve([]));
    child.on('close', (code) => {
      if (code !== 0 || totalBytes < 4) { resolve([]); return; }
      const buf = Buffer.concat(chunks);
      const count = Math.floor(buf.length / 4);
      if (!count) { resolve([]); return; }
      const nBars = Math.max(12, Math.min(160, bars));
      const step = Math.max(1, Math.floor(count / nBars));
      const raw = [];
      let peakMax = 0.001;
      for (let b = 0; b < nBars; b++) {
        const start = b * step;
        const end = b === nBars - 1 ? count : Math.min(count, start + step);
        let maxAbs = 0;
        for (let i = start; i < end; i++) {
          const val = Math.abs(buf.readFloatLE(i * 4));
          if (Number.isFinite(val) && val > maxAbs) maxAbs = val;
        }
        raw.push(maxAbs);
        if (maxAbs > peakMax) peakMax = maxAbs;
      }
      resolve(raw.map((v) => Math.round((v / peakMax) * 100) / 100));
    });
  });
}

let cachedHwEncoder;

// Probes hardware H.264 encoders once and returns the first that succeeds on this host.
function detectHwEncoder() {
  if (cachedHwEncoder !== undefined) return cachedHwEncoder;
  let ff;
  try { ff = resolveFfmpeg(); } catch { cachedHwEncoder = null; return null; }
  const encRes = spawnSync(ff, ['-hide_banner', '-encoders'], { encoding: 'utf8', windowsHide: true });
  const encList = encRes.stdout || '';
  const candidates = process.platform === 'darwin'
    ? ['h264_videotoolbox']
    : ['h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_mf'];
  for (const enc of candidates) {
    if (!new RegExp(`\\s${enc}\\s`).test(encList)) continue;
    const test = spawnSync(ff, [
      '-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=black:s=128x128:d=0.04:r=25',
      '-frames:v', '1', '-c:v', enc,
      ...(enc === 'h264_mf' ? ['-hw_encoding', '1'] : enc === 'h264_videotoolbox' ? ['-allow_sw', '0'] : []),
      '-pix_fmt', 'yuv420p', '-f', 'null', '-',
    ], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    if (test.status === 0) {
      cachedHwEncoder = enc;
      return enc;
    }
  }
  cachedHwEncoder = null;
  return null;
}

module.exports = { resolveFfmpeg, resolveFfprobe, probeMedia, runExport, runExportPasses, extractWaveform, detectHwEncoder };
