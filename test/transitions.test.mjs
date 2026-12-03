// Frame-level regression for clip-to-clip dissolves using real FFmpeg.
// Run directly: node test/transitions.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildExport } = require('../src/main/exportBuilder.js');
const { resolveFfmpeg, probeMedia } = require('../src/main/ffmpeg.js');
const ffmpeg = resolveFfmpeg();
const root = fs.realpathSync(os.tmpdir());
const dir = fs.mkdtempSync(path.join(root, 'freecut-transitions-'));
const W = 128;
const H = 128;
const fps = 30;

function ff(...args) {
  return execFileSync(ffmpeg, ['-v', 'error', ...args], { maxBuffer: 16 * 1024 * 1024, windowsHide: true });
}

function video(name, segments) {
  const file = path.join(dir, `${name}.mp4`);
  const inputs = segments.flatMap(([color, duration]) => ['-f', 'lavfi', '-i', `color=${color}:s=${W}x${H}:r=${fps}:d=${duration}`]);
  const concat = segments.length > 1
    ? ['-filter_complex', `${segments.map((_, i) => `[${i}:v]`).join('')}concat=n=${segments.length}:v=1:a=0[v]`, '-map', '[v]']
    : [];
  ff(...inputs, ...concat, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', file);
  return probeMedia(file);
}

function clip(mediaId, start, duration, extra = {}) {
  return { id: `${mediaId}-${start}`, mediaId, start, duration, offset: 0, ...extra };
}

function exported(name, media, tracks, transitionCount) {
  const out = path.join(dir, `${name}.mp4`);
  const built = buildExport({ width: W, height: H, fps, media, tracks: tracks.map((clips) => ({ kind: 'video', clips })) }, out);
  assert.equal(built.passes.length, 1);
  const { args } = built.passes[0];
  assert.equal((args[args.indexOf('-filter_complex') + 1].match(/xfade=transition=fade:/g) || []).length, transitionCount);
  ff(...args);
  assert.ok(Math.abs(probeMedia(out).duration - built.duration) < 1 / fps, 'dissolves must not change timeline duration');
  const frames = ff('-i', out, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-');
  return (frame, x = W / 2, y = H / 2) => {
    const i = (frame * W * H + y * W + x) * 3;
    assert.ok(i + 2 < frames.length, `missing frame ${frame}`);
    return [...frames.subarray(i, i + 3)];
  };
}

function pixel(read, frame, expected, message, x, y) {
  const rgb = read(frame, x, y);
  assert.ok(rgb.every((value, i) => Math.abs(value - expected[i]) < 18), `${message} (frame ${frame}: RGB ${rgb}, expected ~${expected})`);
}

try {
  // Both clips have nonzero timeline starts. A uses speed=2 and a source
  // offset; its source turns green during the handle and then reaches EOF.
  // B starts blue at its own source offset, turns magenta mid-dissolve, and
  // is yellow well after the first cut. A third clip exercises chained xfade.
  const a = video('a', [['red', 1.5], ['lime', 0.2]]);
  const b = video('b', [['white', 0.5], ['blue', 0.2], ['magenta', 0.3], ['yellow', 2]]);
  const c = video('c', [['white', 1]]);
  const aClip = clip('a', 0.5, 0.5, { offset: 0.25, speed: 2 });
  const bClip = clip('b', 1, 2, { offset: 0.5, crossfade: true });
  const sequence = exported('sequence', { a, b, c }, [[aClip, bClip, clip('c', 3, 1, { crossfade: true })]], 2);
  pixel(sequence, 14, [0, 0, 0], 'leading gap stays black');
  pixel(sequence, 17, [255, 0, 0], 'outgoing clip starts at its own source offset');
  pixel(sequence, 30, [255, 0, 0], 'first transition frame is the outgoing clip');
  pixel(sequence, 32, [221, 0, 34], 'incoming clip starts at its trimmed source time, not wall-clock time');
  pixel(sequence, 37, [119, 136, 119], 'outgoing handle genuinely changes color, blended with the moving incoming clip');
  pixel(sequence, 43, [221, 34, 221], 'partial handle holds its final frame after source EOF');
  pixel(sequence, 46, [255, 255, 0], 'incoming clip continues normally after dissolve');
  pixel(sequence, 97, [255, 255, 128], 'next dissolve remains aligned within the same run');
  pixel(sequence, 109, [255, 255, 255], 'end of chained run remains white');

  // A gap is not permission to dissolve. This also tests exact timestamps on
  // ordinary overlays and that there is no accidental one-frame overlap.
  const gap = exported('gap', { a, b }, [[aClip, { ...bClip, start: 1.04 }]], 0);
  pixel(gap, 30, [0, 0, 0], 'gap does not show an outgoing/incoming frame');
  pixel(gap, 31, [0, 0, 0], 'gap lasts until first output frame at or after incoming start');
  pixel(gap, 32, [0, 0, 255], 'standalone clip also begins at its correct source offset');

  // The entire outgoing video is on the timeline: this time there is no
  // handle, so export must hold its last frame. Dissolving two differently
  // placed PiP layers must not paint the frame black outside their bounds.
  const lower = video('lower', [['lime', 3]]);
  const left = video('left', [['red', 1]]);
  const sticker = path.join(dir, 'sticker.png');
  ff('-f', 'lavfi', '-i', 'color=black@0:s=64x64,format=rgba,drawbox=x=0:y=0:w=32:h=64:color=blue@0.5:t=fill:replace=1', '-frames:v', '1', sticker);
  const image = probeMedia(sticker);
  const pip = exported('pip', { lower, left, image }, [
    [clip('lower', 0, 3)],
    [clip('left', 0, 1, { px: 0.25, scale: 0.5 }), clip('image', 1, 2, { px: 0.75, scale: 0.5, crossfade: true })],
  ], 1);
  pixel(pip, 37, [136, 119, 0], 'outgoing PiP fallback holds red and dissolves over the lower track', 32, 64);
  pixel(pip, 37, [0, 195, 60], 'semi-transparent incoming sticker blends without dark fringe', 80, 64);
  pixel(pip, 37, [0, 255, 0], 'clear sticker pixels preserve the lower track', 112, 64);
  pixel(pip, 37, [0, 255, 0], 'outside both PiP layers, underlying video is untouched', 64, 8);
  pixel(pip, 55, [0, 255, 0], 'outgoing PiP disappears when the dissolve is over', 32, 64);
  pixel(pip, 55, [0, 128, 128], 'sticker retains its original alpha after the dissolve', 80, 64);

  console.log('TRANSITION TESTS PASSED (timing, moving/partial/absent handles, chaining, gaps, transparent PiP)');
} finally {
  assert.equal(path.dirname(dir), root);
  assert.ok(path.basename(dir).startsWith('freecut-transitions-'));
  fs.rmSync(dir, { recursive: true, force: true });
}
