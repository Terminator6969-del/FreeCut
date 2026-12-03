// Pure project serialization/sanitization and local command interpretation.
// Shared between app.js and unit tests.
import * as M from './model.js';
import { effectById } from './effects.js';

const TRACK_KINDS = new Set(['video', 'text', 'audio']);

export function sanitizeLoadedProject(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.tracks)) return null;
  const num = (v, d, lo, hi) => {
    if (v === null || v === '' || (typeof v !== 'number' && typeof v !== 'string')) return d;
    const n = Number(v);
    return Number.isFinite(n) ? M.clamp(n, lo, hi) : d;
  };

  const media = Object.create(null);
  const rawMedia = data.media && typeof data.media === 'object' ? data.media : {};
  for (const [id, m] of Object.entries(rawMedia)) {
    if (!m || typeof m.path !== 'string' || !m.path) continue;
    media[id] = {
      path: m.path,
      name: String(m.name || m.path.split(/[\\/]/).pop() || 'media').slice(0, 300),
      duration: num(m.duration, 0, 0, 86400),
      width: Math.round(num(m.width, 0, 0, 16384)),
      height: Math.round(num(m.height, 0, 0, 16384)),
      hasVideo: Boolean(m.hasVideo),
      hasAudio: Boolean(m.hasAudio),
      hasImage: Boolean(m.hasImage),
      ...(m.hasImage && typeof m.sourcePath === 'string' && /\.svg$/i.test(m.sourcePath) ? { sourcePath: m.sourcePath } : {}),
      ...(m.hasImage && m.brandGraphic ? { brandGraphic: true } : {}),
    };
  }

  const tracks = [];
  for (const t of data.tracks) {
    if (!t || !TRACK_KINDS.has(t.kind)) continue;
    const clips = [];
    for (const c of Array.isArray(t.clips) ? t.clips : []) {
      if (!c || typeof c.id !== 'string') continue;
      const clip = {
        id: c.id.slice(0, 80),
        start: num(c.start, 0, 0, 86400),
        duration: num(c.duration, 1, 0.1, 86400),
      };
      if (t.kind === 'text') {
        clip.text = String(c.text || 'Text').slice(0, 2000);
        clip.preset = typeof c.preset === 'string' ? c.preset : 'bottom-center';
        clip.fontSize = Math.round(num(c.fontSize, 48, 12, 200));
        clip.color = /^#[0-9a-f]{6}$/i.test(String(c.color || '')) ? c.color : '#ffffff';
        if (c.bgBox) clip.bgBox = true;
        if (typeof c.tx === 'number' && typeof c.ty === 'number') {
          clip.tx = num(c.tx, 0.5, 0, 1);
          clip.ty = num(c.ty, 0.5, 0, 1);
        }
      } else {
        if (typeof c.mediaId !== 'string' || !media[c.mediaId]) continue;
        clip.mediaId = c.mediaId;
        clip.offset = num(c.offset, 0, 0, 86400);
        clip.fadeIn = Boolean(c.fadeIn);
        clip.fadeOut = Boolean(c.fadeOut);
        if (c.crossfade) clip.crossfade = true;
        if (c.flipH) clip.flipH = true;
        if (c.muted) clip.muted = true;
        if (c.volume !== undefined) clip.volume = num(c.volume, 1, 0, 2);
        if (c.opacity !== undefined) clip.opacity = num(c.opacity, 1, 0, 1);
        if (c.speed !== undefined) clip.speed = num(c.speed, 1, 0.25, 4);
        if (typeof c.px === 'number') clip.px = num(c.px, 0.5, -0.5, 1.5);
        if (typeof c.py === 'number') clip.py = num(c.py, 0.5, -0.5, 1.5);
        if (typeof c.scale === 'number') clip.scale = num(c.scale, 1, 0.1, 3);
        clip.effects = Array.isArray(c.effects)
          ? c.effects.filter((e) => typeof e === 'string' && effectById(e))
          : [];
      }
      clips.push(clip);
    }
    tracks.push({
      id: String(t.id || M.uid('tr')).slice(0, 40),
      kind: t.kind,
      name: String(t.name || t.kind).slice(0, 80),
      muted: Boolean(t.muted),
      hidden: Boolean(t.hidden),
      clips,
    });
  }
  if (!tracks.some((t) => t.kind === 'video')) tracks.unshift({ id: 'v1', kind: 'video', name: 'Video 1', muted: false, clips: [] });
  if (tracks.filter((t) => t.kind === 'video').length === 1) {
    const i = tracks.findIndex((t) => t.kind === 'video');
    const id = tracks.some((t) => t.id === 'v2') ? M.uid('tr') : 'v2';
    tracks.splice(i + 1, 0, { id, kind: 'video', name: 'Video 2', muted: false, clips: [] });
  }
  if (!tracks.some((t) => t.kind === 'text')) tracks.push({ id: 't1', kind: 'text', name: 'Text', hidden: false, clips: [] });
  if (!tracks.some((t) => t.kind === 'audio')) tracks.push({ id: 'a1', kind: 'audio', name: 'Music', muted: false, clips: [] });

  const b = data.brand;
  const brand = b && typeof b === 'object' && Array.isArray(b.palette)
    ? {
        name: String(b.name || 'Brand').slice(0, 120),
        path: String(b.path || ''),
        palette: b.palette.filter((h) => /^#[0-9a-f]{6}$/i.test(String(h))).slice(0, 12),
        fonts: Array.isArray(b.fonts) ? b.fonts.map(String).slice(0, 8) : [],
        tone: String(b.tone || ''),
        tagline: String(b.tagline || ''),
        cta: String(b.cta || ''),
        legal: String(b.legal || ''),
        raw: String(b.raw || '').slice(0, 200000),
      }
    : null;

  return {
    name: String(data.name || 'Untitled project').slice(0, 120),
    width: Math.round(num(data.width, 1280, 256, 4096)),
    height: Math.round(num(data.height, 720, 256, 4096)),
    fps: Math.round(num(data.fps, 30, 10, 120)),
    media,
    tracks,
    brand,
    brandMode: Boolean(data.brandMode),
  };
}

export function localInterpret(text, playheadTime = 0) {
  const t = String(text || '').toLowerCase();
  const ops = [];
  let message = '';
  let aspectApplied = false;

  if (/(9:16|vertical|reel|tiktok|shorts|portrait)/.test(t)) {
    ops.push({ op: 'setAspect', value: '9:16' });
    message = 'Switched the canvas to vertical 9:16.';
    aspectApplied = true;
  } else if (/(4:5)/.test(t)) {
    ops.push({ op: 'setAspect', value: '4:5' });
    message = 'Switched the canvas to portrait 4:5.';
    aspectApplied = true;
  } else if (/(1:1|square)/.test(t)) {
    ops.push({ op: 'setAspect', value: '1:1' });
    message = 'Switched the canvas to square 1:1.';
    aspectApplied = true;
  } else if (/(16:9|horizontal|youtube|landscape)/.test(t)) {
    ops.push({ op: 'setAspect', value: '16:9' });
    message = 'Switched the canvas to widescreen 16:9.';
    aspectApplied = true;
  }

  const trim = aspectApplied ? null : t.match(/(?:trim|cut|shorten|make (?:it|this))\D{0,12}(\d+(?:\.\d+)?)\s*(?:s|sec|seconds?)?/);
  if (trim && !/add|title|text/.test(t)) {
    ops.push({ op: 'trimTo', seconds: Number(trim[1]) });
    message = `Trimmed the timeline to ${trim[1]} seconds.`;
  }

  if (/(b&w|black\s*(and|&)\s*white|grayscale|monochrome)/.test(t)) {
    ops.push({ op: 'applyEffect', effect: 'bw', target: 'selected' });
    message = 'Applied Black & White to the selected clip.';
  } else if (/vintage|retro/.test(t)) {
    ops.push({ op: 'applyEffect', effect: 'retro', target: 'selected' });
    message = 'Applied Retro Film to the selected clip.';
  } else if (/vignette/.test(t)) {
    ops.push({ op: 'applyEffect', effect: 'vignette', target: 'selected' });
    message = 'Applied Vignette to the selected clip.';
  }

  if (/fade/.test(t)) {
    const mode = /fade\s*(?:in|both)/.test(t) && /fade\s*(?:out|both)/.test(t) ? 'both'
      : /fade\s*out/.test(t) ? 'out'
        : /fade\s*in/.test(t) ? 'in' : 'both';
    ops.push({ op: 'fade', mode, target: 'selected' });
    message = `Applied fade ${mode === 'both' ? 'in and out' : mode}.`;
  }

  const textMatch = String(text || '').match(/(?:add|insert|create)\s+(?:a\s+)?(?:title|text|caption)\s*(?:saying|that says|with|:)?\s*["“']?(.+?)["”']?$/i);
  if (textMatch && textMatch[1] && !/^(a|an|the)?\s*$/.test(textMatch[1])) {
    ops.push({ op: 'addText', text: textMatch[1].trim(), start: playheadTime, duration: 4 });
    message = 'Added your text at the playhead.';
  } else if (/(title|caption|lower third|text)/.test(t) && /add|insert|create|make/.test(t) && !trim) {
    ops.push({ op: 'addText', text: 'Your title here', start: playheadTime, duration: 4 });
    message = 'Added a text clip at the playhead — edit it in Inspector.';
  }

  if (/split/.test(t)) {
    ops.push({ op: 'splitAt', time: playheadTime });
    message = 'Split clips at the playhead.';
  }

  if (!ops.length) return null;
  return { message, ops };
}
