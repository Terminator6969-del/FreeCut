// Minimal brand.md parser. Extracts palette, fonts, tone and message copy
// from a markdown brand guide so the editor can theme text and captions.
// The full raw text is kept and handed to the AI model as context.

function firstMatch(text, re) {
  const m = re.exec(text);
  return m ? String(m[1]).trim() : '';
}

export function parseBrand(text, filePath = '') {
  const raw = String(text || '');
  const name =
    firstMatch(raw, /^#\s+(.+)$/m) ||
    firstMatch(raw, /(?:brand|project)\s+name\s*[:：]\s*(.+)$/im) ||
    'Brand';

  const palette = [];
  const hexRe = /#([0-9a-fA-F]{6})\b/g;
  let m;
  while ((m = hexRe.exec(raw))) {
    const hex = `#${m[1].toLowerCase()}`;
    if (!palette.includes(hex)) palette.push(hex);
  }

  const fonts = [];
  const fontRe = /(?:font(?:-family)?|typeface|typography)\s*[:：]\s*([^\n]+)$/gim;
  while ((m = fontRe.exec(raw))) {
    for (const part of String(m[1]).split(/[,;/]/)) {
      const name2 = part.replace(/["'`*_]/g, '').trim();
      if (name2 && !fonts.some((f) => f.toLowerCase() === name2.toLowerCase())) fonts.push(name2);
    }
  }

  const tone = firstMatch(raw, /(?:tone|voice|personality)\s*[:：]\s*([^\n]+)$/im);
  const tagline = firstMatch(raw, /(?:tagline|slogan)\s*[:：]\s*([^\n]+)$/im);
  const cta = firstMatch(raw, /(?:cta|call.to.action)\s*[:：]\s*([^\n]+)$/im);
  const legal = firstMatch(raw, /(?:legal|disclaimer)\s*[:：]\s*([^\n]+)$/im);

  return {
    name,
    path: filePath,
    palette: palette.slice(0, 12),
    fonts: fonts.slice(0, 8),
    tone,
    tagline,
    cta,
    legal,
    raw,
  };
}

// Default text style derived from the brand palette.
export function brandTextStyle(brand) {
  if (!brand || !brand.palette.length) return null;
  return { color: brand.palette[0] };
}

export function brandSummary(brand) {
  if (!brand) return 'No brand.md loaded.';
  const bits = [`Brand: ${brand.name}`];
  if (brand.palette.length) bits.push(`Palette: ${brand.palette.join(', ')}`);
  if (brand.fonts.length) bits.push(`Fonts: ${brand.fonts.join(', ')}`);
  if (brand.tone) bits.push(`Tone: ${brand.tone}`);
  return bits.join('\n');
}
