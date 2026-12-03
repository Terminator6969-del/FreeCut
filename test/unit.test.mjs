// Unit tests for exportBuilder filtergraph options & edge cases.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { buildExport } = require('../src/main/exportBuilder.js');

const baseProject = {
  width: 1080,
  height: 1920,
  fps: 60,
  media: {
    v1: { path: 'C:/tmp/vid.mp4', name: 'vid.mp4', duration: 5, width: 1920, height: 1080, hasVideo: true, hasAudio: true },
    a1: { path: 'C:/tmp/bgm.mp3', name: 'bgm.mp3', duration: 10, width: 0, height: 0, hasVideo: false, hasAudio: true },
  },
  tracks: [
    {
      id: 'v1', kind: 'video', name: 'Video 1', muted: false,
      clips: [{ id: 'c1', mediaId: 'v1', start: 0, offset: 0, duration: 3, flipH: true, opacity: 0.75, volume: 1.5, effects: ['bw'] }],
    },
    {
      id: 't1', kind: 'text', name: 'Text', hidden: false,
      clips: [{ id: 'c2', text: 'Hello', start: 0.5, duration: 2, preset: 'center', fontSize: 60, color: '#eef25c', bgBox: true }],
    },
    {
      id: 'a1', kind: 'audio', name: 'Music', muted: true,
      clips: [{ id: 'c3', mediaId: 'a1', start: 0, offset: 0, duration: 3, volume: 0.8 }],
    },
  ],
};

const built = buildExport(baseProject, 'C:/tmp/out.mp4', { crf: 16, preset: 'slow', fps: 60 });
assert.equal(built.passes.length, 2, 'should use two passes when unmuted audio exists');

const pass1 = built.passes[0].args.join(' ');
assert.match(pass1, /hflip/, 'flipH should emit hflip');
assert.match(pass1, /colorchannelmixer=aa=0\.75/, 'opacity < 1 should emit colorchannelmixer');
assert.match(pass1, /hue=s=0/, 'bw effect should emit hue=s=0');
assert.match(pass1, /box=1:boxcolor=0x000000@0\.65/, 'bgBox should emit drawtext box');
assert.match(pass1, /-crf 16/, 'custom CRF should be passed');
assert.match(pass1, /-preset slow/, 'custom preset should be passed');

const pass2 = built.passes[1].args.join(' ');
assert.match(pass2, /volume=1\.5/, 'clip volume should emit volume filter');
assert.ok(!pass2.includes('bgm.mp3'), 'muted track audio must not be included in audio pass');

// Test all audio muted -> single pass
const allMuted = structuredClone(baseProject);
allMuted.tracks[0].muted = true;
const builtMuted = buildExport(allMuted, 'C:/tmp/out2.mp4');
assert.equal(builtMuted.passes.length, 1, 'all muted audio should collapse to single video-only pass');
assert.ok(builtMuted.passes[0].args.includes('-an'), 'video-only pass should disable audio');

console.log('UNIT TESTS PASSED');
