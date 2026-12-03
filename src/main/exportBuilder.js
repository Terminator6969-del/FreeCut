'use strict';
// Pure builder: FreeCut project JSON -> ffmpeg argv list.
// Composition model (must match the renderer preview in src/renderer/player.js):
//   black canvas of total duration; every video clip is trimmed from its source,
//   scaled+letterboxed to the project size, optionally faded, then overlaid at
//   its timeline position with an enable window; text clips become drawtext
//   filters on top.
// Export runs as two ffmpeg passes when audio is present:
//   pass 1 encodes the video-only filtergraph to an interim file;
//   pass 2 re-decodes the audio sources, mixes them (amix, padded+trimmed to
//   the exact timeline length) and muxes with the interim video stream-copied.
// The split exists because an apad/atrim audio chain sharing one filter_complex
// with a video sink is racy in ffmpeg 9.1 (audio output length nondeterministic).
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

// Keep in sync with src/renderer/model.js
const FADE_SECONDS = 0.4;

// Keep in sync with src/renderer/effects.js. Applied after scale+pad so the
// punch-zoom and handheld crops frame the whole letterboxed frame, matching
// the preview (which zooms/shifts the padded composition).
function effectChain(ids, duration, W, H, fps) {
  const out = [];
  const d = Math.max(0.1, Number(duration) || 1);
  const frames = Math.max(2, Math.round((Number(fps) || 30) * d));
  for (const id of ids || []) {
    switch (id) {
      case 'bw': out.push('hue=s=0'); break;
      case 'retro': out.push('eq=saturation=1.15:contrast=1.06:gamma=1.02', 'colorbalance=rs=0.18:gs=0.05:bs=-0.12'); break;
      case 'cool': out.push('colorbalance=rs=-0.05:gs=0.03:bs=0.18', 'eq=saturation=1.05:brightness=0.02'); break;
      case 'warm': out.push('colorbalance=rs=0.20:gs=0.06:bs=-0.12', 'eq=saturation=1.25'); break;
      case 'blur': out.push('gblur=sigma=3'); break;
      case 'pop': out.push('eq=saturation=1.4:contrast=1.08'); break;
      case 'vignette': out.push('vignette=angle=PI/4'); break;
      case 'punch':
        // crop cannot animate w/h (t is init-only there); zoompan can.
        out.push(
          `zoompan=z='min(1+0.1*on/${frames},1.1)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${W}x${H}:fps=${Number(fps) || 30}`,
        );
        break;
      case 'shake':
        out.push(`crop=w='iw-16':h='ih-16':x='8+8*sin(20*t)':y='8+8*cos(23*t)'`, `scale=${W}:${H}`);
        break;
      default: break;
    }
  }
  return out;
}

function fmt(n) {
  const r = Math.round(n * 1000) / 1000;
  return String(r);
}

// Escape a value embedded in a filter option (ffmpeg splits options on ':'
// before processing quotes, so Windows drive-letter colons must be escaped).
function escFilterValue(v) {
  return String(v)
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/,/g, '\\,')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

function projectDuration(project) {
  let end = 0;
  for (const t of project.tracks || []) {
    for (const c of t.clips || []) {
      end = Math.max(end, c.start + c.duration);
    }
  }
  return end > 0 ? end : 1;
}

function defaultFont() {
  if (process.platform === 'win32') return 'C:/Windows/Fonts/segoeui.ttf';
  for (const f of [
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/System/Library/Fonts/Supplemental/Arial.ttf',
  ]) { if (fs.existsSync(f)) return f; }
  return 'DejaVu Sans';
}

function textPosition(preset, lineIndex, lineCount, fontSize, height) {
  const lineH = Math.round(fontSize * 1.2);
  const h = preset.endsWith('left') ? 'left' : preset.endsWith('right') ? 'right' : 'center';
  const v = preset.startsWith('top') ? 'top' : preset.startsWith('bottom') ? 'bottom' : 'center';
  const x = h === 'left' ? '40' : h === 'right' ? 'w-text_w-40' : '(w-text_w)/2';
  let y;
  if (v === 'top') y = `40+${lineIndex * lineH}`;
  else if (v === 'center') y = `(${height}-${lineCount * lineH})/2+${lineIndex * lineH}`;
  else y = `h-text_h-${60 - (lineIndex - (lineCount - 1)) * lineH}`;
  return { x, y };
}

function buildExport(project, outPath) {
  const W = project.width || 1280;
  const H = project.height || 720;
  const fps = project.fps || 30;
  const tracks = project.tracks || [];
  const media = project.media || {};
  const total = projectDuration(project);

  // Separate input lists per pass: the video pass decodes only video sources,
  // the audio pass re-decodes only audio sources (plus the interim video file,
  // which becomes input 0 and shifts every audio input index by 1).
  const videoInputs = [];
  const videoIndex = new Map();
  const audioInputs = [];
  const audioIndex = new Map();
  for (const t of tracks) {
    if (t.kind === 'text') continue;
    for (const c of t.clips || []) {
      const m = media[c.mediaId];
      if (!m) continue;
      if (t.kind === 'video' && m.hasVideo && !videoIndex.has(c.mediaId)) {
        videoIndex.set(c.mediaId, videoInputs.length);
        videoInputs.push(m.path);
      }
      if (m.hasAudio && !audioIndex.has(c.mediaId)) {
        audioIndex.set(c.mediaId, audioInputs.length);
        audioInputs.push(m.path);
      }
    }
  }

  const videoFilters = [];
  const tempFiles = [];

  // Black base canvas for the whole timeline.
  videoFilters.push(`color=c=black:s=${W}x${H}:r=${fps}:d=${fmt(total)},format=yuv420p[base0]`);
  let videoLabel = 'base0';

  // Video tracks, in track order (later tracks composite above earlier ones).
  let v = 0;
  for (const t of tracks) {
    if (t.kind !== 'video') continue;
    for (const c of t.clips || []) {
      const idx = videoIndex.get(c.mediaId);
      if (idx === undefined) continue;
      const label = `v${v++}`;
      const chain = [
        `[${idx}:v]trim=start=${fmt(c.offset)}:end=${fmt(c.offset + c.duration)}`,
        'setpts=PTS-STARTPTS',
        `scale=${W}:${H}:force_original_aspect_ratio=decrease`,
        `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black`,
        `fps=${fps}`,
        'setsar=1',
        'format=yuv420p',
      ];
      chain.push(...effectChain(c.effects, c.duration, W, H, fps));
      if (c.fadeIn) chain.push(`fade=t=in:st=0:d=${FADE_SECONDS}`);
      if (c.fadeOut) chain.push(`fade=t=out:st=${fmt(Math.max(0, c.duration - FADE_SECONDS))}:d=${FADE_SECONDS}`);
      videoFilters.push(`${chain.join(',')}[${label}]`);
      const s = fmt(c.start);
      const e = fmt(c.start + c.duration);
      videoFilters.push(`[${videoLabel}][${label}]overlay=x=0:y=0:enable=between(t\\,${s}\\,${e})[ov${v}]`);
      videoLabel = `ov${v}`;
    }
  }

  // Text tracks on top.
  const font = defaultFont();
  let tx = 0;
  for (const t of tracks) {
    if (t.kind !== 'text') continue;
    for (const c of t.clips || []) {
      const lines = String(c.text || '').split('\n').slice(0, 8);
      const filled = lines.map((l) => l).filter((_, i) => lines[i] !== undefined);
      if (!String(c.text || '').trim()) continue;
      const fontSize = Number(c.fontSize) || 48;
      const colorHex = String(c.color || '#ffffff').replace('#', '').replace(/[^0-9a-fA-F]/g, '').padEnd(6, 'f').slice(0, 6);
      const preset = c.preset || 'bottom-center';
      const s = fmt(c.start);
      const e = fmt(c.start + c.duration);
      lines.forEach((line, i) => {
        if (line === undefined) return;
        const tmp = path.join(os.tmpdir(), `freecut-text-${process.pid}-${tx}.txt`);
        fs.writeFileSync(tmp, line, 'utf8');
        tempFiles.push(tmp);
        const pos = textPosition(preset, i, filled.length, fontSize, H);
        const tmpFwd = escFilterValue(tmp.replace(/\\/g, '/'));
        videoFilters.push(
          `[${videoLabel}]drawtext=fontfile='${escFilterValue(font.replace(/\\/g, '/'))}':textfile='${tmpFwd}':expansion=none:` +
          `fontsize=${fontSize}:fontcolor=0x${colorHex}:x=${pos.x}:y=${pos.y}:` +
          `borderw=2:bordercolor=0x000000@0.7:` +
          `enable=between(t\\,${s}\\,${e})[tx${tx}]`,
        );
        videoLabel = `tx${tx}`;
        tx += 1;
      });
    }
  }

  // Audio pass: trim every audio-bearing clip, delay to its position, mix,
  // pad generously then trim back to the exact timeline length. (In the audio
  // pass this graph has no video sink, where it is deterministic.)
  const audioFilters = [];
  const audioInputsUsed = [];
  let a = 0;
  for (const t of tracks) {
    if (t.kind === 'text') continue;
    for (const c of t.clips || []) {
      const m = media[c.mediaId];
      const idx = audioIndex.get(c.mediaId);
      if (!m || !m.hasAudio || idx === undefined) continue;
      const delayMs = Math.max(0, Math.round(c.start * 1000));
      const label = `a${a++}`;
      // Input 0 of the audio pass is the interim video file -> shift by 1.
      audioFilters.push(
        `[${idx + 1}:a]atrim=start=${fmt(c.offset)}:end=${fmt(c.offset + c.duration)},` +
        `asetpts=PTS-STARTPTS,adelay=${delayMs}:all=1[${label}]`,
      );
      audioInputsUsed.push(`[${label}]`);
    }
  }
  let audioLabel = null;
  const tail = `apad=pad_dur=3600,atrim=duration=${fmt(total)},asetpts=PTS-STARTPTS`;
  if (audioInputsUsed.length === 1) {
    audioFilters.push(`${audioInputsUsed[0]}${tail}[aout]`);
    audioLabel = 'aout';
  } else if (audioInputsUsed.length > 1) {
    audioFilters.push(
      `${audioInputsUsed.join('')}amix=inputs=${audioInputsUsed.length}:normalize=0:duration=longest,${tail}[aout]`,
    );
    audioLabel = 'aout';
  }

  const videoCodecArgs = [
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '18',
    '-pix_fmt', 'yuv420p', '-r', String(fps),
  ];
  const progressArgs = ['-progress', 'pipe:1', '-nostats'];
  const passes = [];

  if (!audioLabel) {
    // Video-only export: single pass straight to the destination.
    const args = [];
    for (const p of videoInputs) args.push('-i', p);
    args.push('-filter_complex', videoFilters.join(';'));
    args.push('-map', `[${videoLabel}]`);
    args.push(...videoCodecArgs, '-an');
    args.push('-t', fmt(total), '-movflags', '+faststart', ...progressArgs, '-y', outPath);
    passes.push({ args });
  } else {
    const tmpVideo = path.join(
      os.tmpdir(),
      `freecut-video-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}.mp4`,
    );
    tempFiles.push(tmpVideo);

    // Pass 1: video only -> interim file (no audio streams at all).
    const vargs = [];
    for (const p of videoInputs) vargs.push('-i', p);
    vargs.push('-filter_complex', videoFilters.join(';'));
    vargs.push('-map', `[${videoLabel}]`);
    vargs.push(...videoCodecArgs, '-an');
    vargs.push('-t', fmt(total), '-y', tmpVideo);
    passes.push({ args: vargs });

    // Pass 2: interim video (input 0, stream copy) + audio graph -> final file.
    const aargs = ['-i', tmpVideo];
    for (const p of audioInputs) aargs.push('-i', p);
    if (audioFilters.length) aargs.push('-filter_complex', audioFilters.join(';'));
    aargs.push('-map', '0:v', '-c:v', 'copy');
    aargs.push('-map', `[${audioLabel}]`, '-c:a', 'aac', '-b:a', '192k');
    aargs.push('-t', fmt(total), '-movflags', '+faststart', ...progressArgs, '-y', outPath);
    passes.push({ args: aargs });
  }

  return { passes, tempFiles, duration: total };
}

module.exports = { buildExport, projectDuration, FADE_SECONDS };
