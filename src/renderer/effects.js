// Effect catalog shared by the effects library, the canvas preview, and
// export. IDs MUST stay in sync with EFFECT_FILTERS in
// src/main/exportBuilder.js.
//
// v0.2 ships local (CPU/ffmpeg) effects only. AI-model effects (face swap,
// style transfer) will plug in later through the same clip.effects array.

export const EFFECT_CATEGORIES = ['all', 'zoom', 'retro', 'vibe', 'shade', 'motion'];

export const EFFECTS = [
  {
    id: 'punch', name: 'Punch Zoom', cat: 'zoom',
    art: 'radial-gradient(circle at 62% 38%, #ffe066 0%, #ff8a1e 42%, #5c1600 100%)',
  },
  {
    id: 'shake', name: 'Handheld', cat: 'motion',
    art: 'linear-gradient(135deg, #c9ff6b 0%, #2ca867 48%, #063c25 100%)',
  },
  {
    id: 'bw', name: 'Black & White', cat: 'shade',
    art: 'linear-gradient(135deg, #f5f5f5 0%, #9a9a9a 45%, #1c1c1c 100%)',
  },
  {
    id: 'retro', name: 'Retro Film', cat: 'retro',
    art: 'linear-gradient(160deg, #f6c28b 0%, #d96c4f 48%, #431b28 100%)',
  },
  {
    id: 'cool', name: 'Cool Tone', cat: 'shade',
    art: 'linear-gradient(150deg, #9fd8ff 0%, #3987d4 50%, #0a2540 100%)',
  },
  {
    id: 'warm', name: 'Golden Hour', cat: 'vibe',
    art: 'linear-gradient(150deg, #ffe29a 0%, #f0a04b 55%, #542512 100%)',
  },
  {
    id: 'blur', name: 'Soft Focus', cat: 'vibe',
    art: 'radial-gradient(circle at 40% 35%, #f7d9ff 0%, #a06bd6 50%, #251238 100%)',
  },
  {
    id: 'pop', name: 'Vivid Pop', cat: 'vibe',
    art: 'linear-gradient(135deg, #ff5f9e 0%, #7b5cff 52%, #00e0c6 100%)',
  },
  {
    id: 'vignette', name: 'Vignette', cat: 'shade',
    art: 'radial-gradient(circle at 50% 45%, #6c7480 0%, #2b3038 55%, #040506 100%)',
  },
];

export function effectById(id) {
  return EFFECTS.find((e) => e.id === id) || null;
}

// CSS filter string approximating a clip's effects on the canvas.
export function canvasFilter(effectIds) {
  const ids = effectIds || [];
  const parts = [];
  if (ids.includes('bw')) parts.push('grayscale(1)');
  if (ids.includes('retro')) parts.push('sepia(0.45) saturate(1.2) contrast(1.05)');
  if (ids.includes('cool')) parts.push('hue-rotate(-8deg) saturate(1.05) brightness(1.03)');
  if (ids.includes('warm')) parts.push('sepia(0.25) saturate(1.35)');
  if (ids.includes('blur')) parts.push('blur(3px)');
  if (ids.includes('pop')) parts.push('saturate(1.4) contrast(1.08)');
  return parts.join(' ');
}

export function clipProgress(clip, t) {
  if (!clip.duration) return 0;
  return Math.min(1, Math.max(0, (t - clip.start) / clip.duration));
}
