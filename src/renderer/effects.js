// Effect catalog shared by the effects library, the canvas preview, and
// export. IDs MUST stay in sync with EFFECT_FILTERS in
// src/main/exportBuilder.js.

export const EFFECT_CATEGORIES = ['all', 'zoom', 'retro', 'vibe', 'shade', 'motion'];

export const EFFECTS = [
  {
    id: 'punch',
    name: 'Punch Zoom',
    cat: 'zoom',
    group: 'trending',
    art: 'radial-gradient(circle at 58% 40%, #ffe675 0%, #ff8b2e 42%, #4a1208 100%)',
    glyph: 'zoom',
  },
  {
    id: 'shake',
    name: 'Handheld',
    cat: 'motion',
    group: 'trending',
    art: 'linear-gradient(135deg, #c9ff6b 0%, #2ca867 48%, #073320 100%)',
    glyph: 'motion',
  },
  {
    id: 'bw',
    name: 'Black & White',
    cat: 'shade',
    group: 'trending',
    art: 'linear-gradient(145deg, #f4f4f6 0%, #86868f 46%, #18181c 100%)',
    glyph: 'contrast',
  },
  {
    id: 'retro',
    name: 'Retro Film',
    cat: 'retro',
    group: 'trending',
    art: 'linear-gradient(160deg, #f8c68e 0%, #d46548 48%, #3c1824 100%)',
    glyph: 'film',
  },
  {
    id: 'cool',
    name: 'Cool Tone',
    cat: 'shade',
    group: 'trending',
    art: 'linear-gradient(150deg, #a7dcff 0%, #3a85d6 50%, #091f38 100%)',
    glyph: 'drop',
  },
  {
    id: 'warm',
    name: 'Golden Hour',
    cat: 'vibe',
    group: 'trending',
    art: 'linear-gradient(150deg, #ffe49c 0%, #ee9842 54%, #4f200e 100%)',
    glyph: 'sun',
  },
  {
    id: 'blur',
    name: 'Soft Focus',
    cat: 'vibe',
    group: 'foryou',
    art: 'radial-gradient(circle at 42% 36%, #f8dcff 0%, #9b66d4 52%, #200f33 100%)',
    glyph: 'blur',
  },
  {
    id: 'pop',
    name: 'Vivid Pop',
    cat: 'vibe',
    group: 'foryou',
    art: 'linear-gradient(135deg, #ff5d9e 0%, #7a5cff 52%, #00dfc4 100%)',
    glyph: 'spark',
  },
  {
    id: 'vignette',
    name: 'Vignette',
    cat: 'shade',
    group: 'foryou',
    art: 'radial-gradient(circle at 50% 48%, #777f8c 0%, #2a2f37 54%, #050608 100%)',
    glyph: 'frame',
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
