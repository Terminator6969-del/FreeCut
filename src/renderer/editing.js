// Pure timeline operations. Timeline durations are in project seconds; source
// offsets are in media seconds, even when playback is retimed.
import { clamp } from './model.js';

export function sourceRate(clip, media) {
  return !media || media.hasImage ? 1 : clamp(Number(clip.speed) || 1, 0.25, 4);
}

export function splitClip(clip, media, time, rightId) {
  const leftDuration = time - clip.start;
  const right = {
    ...clip,
    id: rightId,
    start: time,
    duration: clip.duration - leftDuration,
    fadeIn: false,
    crossfade: false,
  };
  if (Array.isArray(clip.effects)) right.effects = [...clip.effects];
  if (typeof clip.offset === 'number') {
    right.offset = media?.hasImage ? 0 : clip.offset + leftDuration * sourceRate(clip, media);
  }
  clip.duration = leftDuration;
  clip.fadeOut = false;
  return right;
}

export function retimeClip(clip, media, value) {
  const rate = clamp(value, 0.5, 2);
  const sourceDuration = clip.duration * sourceRate(clip, media);
  const available = media?.duration > 0 ? media.duration - (clip.offset || 0) : Infinity;
  const segmentDuration = Math.min(sourceDuration, available);
  if (!(segmentDuration > 0)) return;
  clip.speed = rate;
  clip.duration = segmentDuration / rate;
}

export function rippleDelete(track, clip) {
  const index = track.clips.indexOf(clip);
  if (index < 0) return false;
  track.clips.splice(index, 1);
  for (const other of track.clips) {
    // Map time past the deleted range backwards; preserve any clip already
    // crossing its leading edge. Starts inside the deleted range land there.
    if (other.start >= clip.start) other.start = Math.max(clip.start, other.start - clip.duration);
    // A clip crossing the cut is deliberately left intact rather than trimmed.
  }
  return true;
}

export function gapBeforeClip(track, clip) {
  const previousEnd = track.clips.reduce((end, other) => (
    other !== clip && other.start <= clip.start ? Math.max(end, other.start + other.duration) : end
  ), 0);
  return Math.max(0, clip.start - previousEnd);
}

export function closeGapBefore(track, clip) {
  const gap = gapBeforeClip(track, clip);
  if (gap < 0.001) return false;
  const start = clip.start;
  for (const other of track.clips) if (other.start >= start) other.start -= gap;
  return true;
}

export function closeTrackGaps(track) {
  const sorted = [...track.clips].sort((a, b) => a.start - b.start);
  let originalEnd = 0;
  let removed = 0;
  for (const clip of sorted) {
    if (clip.start > originalEnd) removed += clip.start - originalEnd;
    originalEnd = Math.max(originalEnd, clip.start + clip.duration);
    clip.start = Math.max(0, clip.start - removed);
  }
  return removed > 0;
}

export function filmstripTimes(clip, media, count = 5) {
  const span = clip.duration * sourceRate(clip, media);
  const offset = clip.offset || 0;
  const end = media.duration > 0 ? Math.max(0, media.duration - 0.001) : offset + span;
  return Array.from({ length: count }, (_, i) => clamp(offset + span * (i + 0.5) / count, 0, end));
}
