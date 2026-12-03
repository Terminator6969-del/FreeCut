// Shared renderer model. Keep FADE_SECONDS & CROSSFADE_SECONDS in sync with src/main/exportBuilder.js
export const FADE_SECONDS = 0.4;
export const CROSSFADE_SECONDS = 0.5;

export function uid(prefix = 'c') {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

export function projectDuration(project) {
  let end = 0;
  for (const t of project.tracks || []) {
    for (const c of t.clips || []) end = Math.max(end, c.start + c.duration);
  }
  return end > 0 ? end : 1;
}

export function formatTime(seconds) {
  const s = Math.max(0, seconds);
  const m = Math.floor(s / 60);
  const sec = s - m * 60;
  return `${String(m).padStart(2, '0')}:${sec < 10 ? '0' : ''}${sec.toFixed(1)}`;
}

export function formatShort(seconds) {
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds - m * 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

export function trackEnd(track) {
  let end = 0;
  for (const c of track.clips) end = Math.max(end, c.start + c.duration);
  return end;
}

export function findSelection(project, sel) {
  if (!sel) return null;
  const track = project.tracks.find((t) => t.id === sel.trackId);
  if (!track) return null;
  const clip = track.clips.find((c) => c.id === sel.clipId);
  if (!clip) return null;
  return { track, clip };
}

// Convert an absolute Windows/POSIX path to a file:// URL with proper encoding.
export function pathToFileUrl(p) {
  const norm = String(p).replace(/\\/g, '/');
  const parts = norm.split('/').map((seg, i) => (i === 0 ? seg : encodeURIComponent(seg)));
  return `file:///${parts.join('/')}`;
}
