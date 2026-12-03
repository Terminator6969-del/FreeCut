import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseBrand, brandTextStyle } from '../src/renderer/brand.js';
import { sanitizeLoadedProject, localInterpret } from '../src/renderer/project.js';
import { splitClip, retimeClip, rippleDelete, closeGapBefore, closeTrackGaps, filmstripTimes } from '../src/renderer/editing.js';
import { crossfadeDuration } from '../src/renderer/player.js';

describe('brand.md parser', () => {
  it('extracts named tokens and voice without duplicating colors or fonts', () => {
    const raw = '# North Studio\nPrimary: #AA2929\nAlt: #aa2929 + #123ABC\nTypeface: `Inter`, Georgia\nFont-family: INTER\nVoice: Warm\nSlogan: Look closer\nCall to action: Join us\nDisclaimer: Example only';
    const brand = parseBrand(raw, 'C:/demo/brand.md');
    assert.deepEqual(brand, {
      name: 'North Studio', path: 'C:/demo/brand.md', palette: ['#aa2929', '#123abc'], fonts: ['Inter', 'Georgia'],
      tone: 'Warm', tagline: 'Look closer', cta: 'Join us', legal: 'Example only', raw,
    });
    assert.deepEqual(brandTextStyle(brand), { color: '#aa2929' });
    assert.equal(brandTextStyle(parseBrand('')), null);
  });
});

describe('project loader', () => {
  it('validates the media map and clips, bounds numeric properties, and retains brand assets and transforms', () => {
    const project = sanitizeLoadedProject({
      width: 99999, height: null, fps: -30,
      media: {
        logo: { path: 'cache.png', sourcePath: 'source.svg', hasImage: true, brandGraphic: true },
        bad: { path: 18 },
      },
      tracks: [
        { kind: 'unexpected' },
        { id: 'v1', kind: 'video', clips: [
          { id: 'bad', mediaId: 'bad' }, { id: 'ghost', mediaId: 'constructor' },
          { id: 'good', mediaId: 'logo', start: -4, duration: 3, px: 0.2, py: 0.6, scale: 30, crossfade: true, effects: ['bw', 'unknown'] },
        ] },
        { id: 't1', kind: 'text', clips: [{ id: 'title', text: 'Custom title', tx: 0.7, ty: 0.3, fontSize: 90, color: 'red' }] },
      ],
      brand: { palette: ['#abcdef', 'red'] }, brandMode: true,
    });
    assert.deepEqual([project.width, project.height, project.fps], [4096, 720, 10]);
    assert.deepEqual(project.tracks.map((track) => track.id), ['v1', 'v2', 't1', 'a1']);
    assert.deepEqual(Object.keys(project.media), ['logo']);
    assert.equal(project.media.logo.sourcePath, 'source.svg');
    assert.equal(project.media.logo.brandGraphic, true);
    assert.deepEqual(project.tracks[0].clips, [{
      id: 'good', mediaId: 'logo', start: 0, duration: 3, offset: 0, fadeIn: false, fadeOut: false,
      crossfade: true, px: 0.2, py: 0.6, scale: 3, effects: ['bw'],
    }]);
    assert.deepEqual(project.tracks[2].clips[0], {
      id: 'title', start: 0, duration: 1, text: 'Custom title', tx: 0.7, ty: 0.3, fontSize: 90, color: '#ffffff', preset: 'bottom-center',
    });
    assert.deepEqual(project.brand.palette, ['#abcdef']);
    assert.equal(project.brandMode, true);
    assert.equal(sanitizeLoadedProject({ tracks: 'invalid' }), null);
  });
});

describe('local edit commands', () => {
  it('keeps aspect commands separate from duration commands', () => {
    assert.deepEqual(localInterpret('Make it 9:16').ops, [{ op: 'setAspect', value: '9:16' }]);
    assert.deepEqual(localInterpret('Trim to 12.5 seconds').ops, [{ op: 'trimTo', seconds: 12.5 }]);
  });
  it('uses the current playhead, preserves case, and handles no-op inputs', () => {
    assert.deepEqual(localInterpret('Add a title that says “FreeCut in Motion”', 6.4).ops, [{ op: 'addText', text: 'FreeCut in Motion', start: 6.4, duration: 4 }]);
    assert.deepEqual(localInterpret('Split at playhead', 2).ops, [{ op: 'splitAt', time: 2 }]);
    assert.deepEqual(localInterpret('Apply black and white and fade out').ops, [
      { op: 'applyEffect', effect: 'bw', target: 'selected' }, { op: 'fade', mode: 'out', target: 'selected' },
    ]);
    assert.equal(localInterpret('Nothing to do'), null);
  });
});

describe('edit operations', () => {
  it('keeps source offsets and durations correct across retime and split', () => {
    const clip = { id: 'v', start: 3, offset: 4, duration: 1.5, speed: 2, fadeIn: true, fadeOut: true, crossfade: true };
    const media = { duration: 12 };
    retimeClip(clip, media, 0.5);
    assert.equal(clip.duration, 6);
    assert.equal(clip.offset, 4);
    const right = splitClip(clip, media, 5, 'next');
    assert.equal(clip.duration, 2);
    assert.equal(clip.fadeOut, false);
    assert.equal(right.start, 5);
    assert.equal(right.duration, 4);
    assert.equal(right.offset, 5);
    assert.equal(right.fadeIn, false);
    assert.equal(right.crossfade, false);
    assert.equal(right.fadeOut, true);
    assert.equal(splitClip({start: 0, duration: 4, offset: 0}, {hasImage: true}, 2, 'next').offset, 0);
  });
  it('ripples on one track and closes gaps without removing clip overlaps', () => {
    const track = { clips: [{ start: 2, duration: 2 }, { start: 3, duration: 2 }, { start: 7, duration: 2 }] };
    assert.equal(closeTrackGaps(track), true);
    assert.deepEqual(track.clips.map((clip) => clip.start), [0, 1, 3]);
    assert.equal(closeTrackGaps(track), false);
    assert.equal(rippleDelete(track, track.clips[1]), true);
    assert.deepEqual(track.clips.map((clip) => clip.start), [0, 1]);
  });
  it('closes just the selected gap without shifting preceding clips', () => {
    const track = { clips: [{ start: 2, duration: 2 }, { start: 7, duration: 2 }, { start: 11, duration: 2 }] };
    assert.equal(closeGapBefore(track, track.clips[1]), true);
    assert.deepEqual(track.clips.map((clip) => clip.start), [2, 4, 8]);
  });
  it('samples distinct times from the retimed source region and tests crossfade eligibility', () => {
    assert.deepEqual(filmstripTimes({offset: 5, duration: 2, speed: 2}, {duration: 12}, 4), [5.5, 6.5, 7.5, 8.5]);
    const a = { start: 1, duration: 2, mediaId: 'a' };
    const b = { start: 3, duration: 4, mediaId: 'b' };
    const media = { a: { hasVideo: true }, b: { hasImage: true } };
    assert.equal(crossfadeDuration(a, b, media), 0.5);
    assert.equal(crossfadeDuration(a, { ...b, start: 3.1 }, media), 0);
  });
});
