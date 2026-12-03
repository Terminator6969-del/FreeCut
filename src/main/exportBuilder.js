'use strict';
// Pure builder: FreeCut project JSON -> ffmpeg argv list.
// Composition model (must match the renderer preview in src/renderer/player.js):
//   Black timeline canvas; place clips (or runs of dissolving clips) at their
//   actual timeline PTS. Later tracks composite above earlier ones; text draws last.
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
const CROSSFADE_SECONDS = 0.5;

function atempoFilters(speed) {
  let s = Math.max(0.25, Math.min(4, Number(speed) || 1));
  if (Math.abs(s - 1) < 0.01) return [];
  const out = [];
  while (s > 2.0) { out.push('atempo=2.0'); s /= 2.0; }
  while (s < 0.5) { out.push('atempo=0.5'); s /= 0.5; }
  out.push(`atempo=${fmt(s)}`);
  return out;
}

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
  if (process.platform === 'win32') return path.join(process.env.SystemRoot || 'C:\\Windows', 'Fonts', 'segoeui.ttf');
  for (const f of [
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/System/Library/Fonts/Supplemental/Arial.ttf',
  ]) { if (fs.existsSync(f)) return f; }
  return 'DejaVu Sans';
}

// Matches crossfadeDuration in the renderer. Keep all clip starts and audio
// unchanged: the dissolve starts at the incoming cut (adjacent within 1 ms),
// runs for min(0.5s, 45% of the incoming clip), and uses the outgoing source's
// post-cut handle at its own speed. If the source ends, hold its last frame.
function crossfadeDuration(outgoing, incoming, media) {
  if (!outgoing || !incoming || Math.abs(outgoing.start + outgoing.duration - incoming.start) > 0.001) return 0;
  const isVisual = (clip) => {
    const m = media[clip.mediaId];
    return m && !m._missing && (m.hasVideo || m.hasImage);
  };
  return isVisual(outgoing) && isVisual(incoming) ? Math.min(CROSSFADE_SECONDS, incoming.duration * 0.45) : 0;
}

function textPosition(clip, lineIndex, lineCount, fontSize, height) {
  const lineH = Math.round(fontSize * 1.2);
  if (typeof clip.tx === 'number' && typeof clip.ty === 'number') {
    const x = `${fmt(clip.tx)}*w-text_w/2`;
    const blockH = lineCount * lineH;
    const y = `${fmt(clip.ty)}*h-${Math.round(blockH / 2)}+${lineIndex * lineH}`;
    return { x, y };
  }
  const preset = clip.preset || 'bottom-center';
  const h = preset.endsWith('left') ? 'left' : preset.endsWith('right') ? 'right' : 'center';
  const v = preset.startsWith('top') ? 'top' : preset.startsWith('bottom') ? 'bottom' : 'center';
  const x = h === 'left' ? '40' : h === 'right' ? 'w-text_w-40' : '(w-text_w)/2';
  let y;
  if (v === 'top') y = `40+${lineIndex * lineH}`;
  else if (v === 'center') y = `(${height}-${lineCount * lineH})/2+${lineIndex * lineH}`;
  else y = `h-text_h-${60 - (lineIndex - (lineCount - 1)) * lineH}`;
  return { x, y };
}

function buildExport(project, outPath, opts = {}) {
  const W = project.width || 1280;
  const H = project.height || 720;
  const fps = Number(opts.fps) || project.fps || 30;
  const crf = Number.isFinite(Number(opts.crf)) ? Math.min(35, Math.max(10, Number(opts.crf))) : 18;
  const preset = ['ultrafast', 'fast', 'medium', 'slow'].includes(opts.preset) ? opts.preset : 'medium';
  const hwEncoder = typeof opts.hwEncoder === 'string' && /^h264_[a-z0-9_]+$/i.test(opts.hwEncoder) ? opts.hwEncoder : '';
  const tracks = project.tracks || [];
  const media = project.media || {};
  const total = projectDuration(project);

  // Separate input lists per pass: the video pass decodes only video/image sources,
  // the audio pass re-decodes only audio sources (plus the interim video file,
  // which becomes input 0 and shifts every audio input index by 1).
  const videoInputs = []; // { path, isImage, stillDuration }
  const videoIndex = new Map();
  const audioInputs = [];
  const audioIndex = new Map();
  for (const t of tracks) {
    if (t.kind === 'text') continue;
    const trackMuted = Boolean(t.muted);
    const trackHidden = Boolean(t.hidden);
    for (const c of t.clips || []) {
      const m = media[c.mediaId];
      if (!m) continue;
      if (t.kind === 'video' && !trackHidden && (m.hasVideo || m.hasImage) && !videoIndex.has(c.mediaId)) {
        videoIndex.set(c.mediaId, videoInputs.length);
        videoInputs.push({ path: m.path, isImage: Boolean(m.hasImage), stillDuration: 1 / fps });
      }
      if (!trackMuted && !c.muted && !m.hasImage && (c.volume === undefined || Number(c.volume) > 0) && m.hasAudio && !audioIndex.has(c.mediaId)) {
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

  const clock = `settb=expr=1/(${fps}),setpts=N`;
  const toFrame = (time) => Math.ceil(time * fps - 1e-7);
  const seconds = (frames) => (frames / fps).toFixed(6);
  let v = 0;

  function clipLayer(c, frames, hasTail, forDissolve) {
    const m = media[c.mediaId];
    const idx = videoIndex.get(c.mediaId);
    const label = `v${v++}`;
    const speed = m.hasImage ? 1 : Math.max(0.25, Math.min(4, Number(c.speed) || 1));
    const srcOffset = m.hasImage ? 0 : (c.offset || 0);
    // Read real source frames past the edit; pad only after reading as far as
    // the source actually allows. An extra frame supports CFR resampling.
    const sourceLength = hasTail ? Math.max(c.duration, (frames + 1) / fps) : c.duration;
    const srcEnd = srcOffset + sourceLength * speed;
    if (m.hasImage) videoInputs[idx].stillDuration = Math.max(videoInputs[idx].stillDuration, srcEnd + 1 / fps);
    const px = typeof c.px === 'number' ? c.px : 0.5;
    const py = typeof c.py === 'number' ? c.py : 0.5;
    const sc = typeof c.scale === 'number' ? Math.max(0.1, Math.min(3, c.scale)) : 1;
    const isTransformed = Math.abs(px - 0.5) > 0.002 || Math.abs(py - 0.5) > 0.002 || Math.abs(sc - 1) > 0.002 || Boolean(m.hasImage);
    const outW = isTransformed ? Math.max(2, Math.round((W * sc) / 2) * 2) : W;
    const outH = isTransformed ? Math.max(2, Math.round((H * sc) / 2) * 2) : H;
    const x = isTransformed ? `'${fmt(px)}*W-w/2'` : '0';
    const y = isTransformed ? `'${fmt(py)}*H-h/2'` : '0';
    const chain = [
      `[${idx}:v]trim=start=${srcOffset.toFixed(6)}:end=${srcEnd.toFixed(6)}`,
      speed !== 1 ? `setpts=(PTS-STARTPTS)/${speed}` : 'setpts=PTS-STARTPTS',
      `scale=${outW}:${outH}:force_original_aspect_ratio=decrease`,
    ];
    if (!isTransformed) chain.push(`pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black`);
    chain.push(`fps=${fps}:start_time=0`, 'setsar=1', m.hasImage ? 'format=rgba' : 'format=yuv420p');
    if (c.flipH) chain.push('hflip');
    chain.push(...effectChain(c.effects, c.duration, outW, outH, fps));
    if (c.fadeIn) chain.push(`fade=t=in:st=0:d=${FADE_SECONDS}`);
    if (c.fadeOut) chain.push(`fade=t=out:st=${fmt(Math.max(0, c.duration - FADE_SECONDS))}:d=${FADE_SECONDS}`);
    const opacity = c.opacity !== undefined ? Math.max(0, Math.min(1, Number(c.opacity))) : 1;
    if (opacity < 0.999) chain.push('format=rgba', `colorchannelmixer=aa=${fmt(opacity)}`);
    if (forDissolve) chain.push(`tpad=stop_mode=clone:stop=${frames}`);
    chain.push(`trim=end_frame=${frames}`, clock);
    videoFilters.push(`${chain.join(',')}[${label}]`);
    if (!forDissolve) return { label, x, y };

    // xfade needs identical dimensions, pixel format, and time base. Use a
    // transparent full-size layer for PiP/images, then premultiply to avoid
    // dark edges and to preserve the underlying tracks during the dissolve.
    let full = label;
    if (isTransformed) {
      full = `${label}full`;
      videoFilters.push(`color=black@0:s=${W}x${H}:r=${fps}:d=${seconds(frames + 1)},format=gbrap[${label}clear]`);
      videoFilters.push(`[${label}clear][${label}]overlay=x=${x}:y=${y}:format=auto:alpha=straight:shortest=1[${full}]`);
    }
    videoFilters.push(`[${full}]format=gbrap,premultiply=inplace=1:planes=7,${clock}[${label}pm]`);
    return { label: `${label}pm`, x: '0', y: '0' };
  }

  function placeLayer({ label, x, y }, start, end, dissolve) {
    const placed = `${label}time`;
    videoFilters.push(`[${label}]${clock}+${start}[${placed}]`);
    const output = `ov${v++}`;
    // Shift the secondary PTS as well as enabling the visibility window; the
    // window alone still consumes frames before a clip's timeline start.
    videoFilters.push(`[${videoLabel}][${placed}]overlay=x=${x}:y=${y}${dissolve ? ':alpha=straight' : ''}:` +
      `enable=between(t\\,${seconds(start - 0.5)}\\,${seconds(end - 0.5)})[${output}]`);
    videoLabel = output;
  }

  for (const t of tracks) {
    if (t.kind !== 'video' || t.hidden) continue;
    const clips = [...(t.clips || [])].sort((a, b) => a.start - b.start);
    const starts = clips.map((c) => toFrame(c.start));
    const ends = clips.map((c) => toFrame(c.start + c.duration));
    const fades = clips.map((c, i) => {
      const d = c.crossfade ? crossfadeDuration(clips[i - 1], c, media) : 0;
      if (!d || ends[i - 1] <= starts[i - 1] || !videoIndex.has(c.mediaId) || !videoIndex.has(clips[i - 1].mediaId)) return 0;
      const frames = Math.min(ends[i] - starts[i] - 1, toFrame(c.start + d) - starts[i]);
      // A one-frame fade has no sample between the outgoing and incoming
      // frames. Keep a clean cut at low FPS or on extremely short clips.
      return frames >= 2 ? frames : 0;
    });
    for (let i = 0; i < clips.length;) {
      let last = i;
      while (fades[last + 1]) last++;
      const start = starts[i];
      const end = ends[last];
      if (end <= start || !videoIndex.has(clips[i].mediaId)) { i = last + 1; continue; }
      if (i === last) {
        placeLayer(clipLayer(clips[i], end - start, false, false), start, end, false);
      } else {
        // Chain a contiguous run without changing its total timeline length.
        // Each following clip starts at its own frame zero on the cut.
        let current;
        for (let j = i; j <= last; j++) {
          const hasTail = j < last;
          const clipEnd = hasTail ? starts[j + 1] + fades[j + 1] : ends[j];
          const layer = clipLayer(clips[j], clipEnd - starts[j], hasTail, true);
          if (j === i) {
            current = layer.label;
          } else {
            const mixed = `xf${v++}`;
            videoFilters.push(`[${current}][${layer.label}]xfade=transition=fade:` +
              `duration=${seconds(fades[j])}:offset=${seconds(starts[j] - start)}[${mixed}]`);
            current = mixed;
          }
        }
        videoFilters.push(`[${current}]unpremultiply=inplace=1:planes=7[${current}straight]`);
        placeLayer({ label: `${current}straight`, x: '0', y: '0' }, start, end, true);
      }
      i = last + 1;
    }
  }

  // Text tracks on top.
  const font = defaultFont();
  let tx = 0;
  for (const t of tracks) {
    if (t.kind !== 'text' || t.hidden) continue;
    for (const c of t.clips || []) {
      const lines = String(c.text || '').split('\n');
      if (!String(c.text || '').trim()) continue;
      const fontSize = Number(c.fontSize) || 48;
      const colorHex = String(c.color || '#ffffff').replace('#', '').replace(/[^0-9a-fA-F]/g, '').padEnd(6, 'f').slice(0, 6);
      const boxOpt = c.bgBox ? ':box=1:boxcolor=0x000000@0.65:boxborderw=10' : '';
      const s = fmt(c.start);
      const e = fmt(c.start + c.duration);
      lines.forEach((line, i) => {
        if (!line) return;
        const tmp = path.join(os.tmpdir(), `freecut-text-${process.pid}-${tx}.txt`);
        fs.writeFileSync(tmp, line, 'utf8');
        tempFiles.push(tmp);
        const pos = textPosition(c, i, lines.length, fontSize, H);
        const tmpFwd = escFilterValue(tmp.replace(/\\/g, '/'));
        videoFilters.push(
          `[${videoLabel}]drawtext=fontfile='${escFilterValue(font.replace(/\\/g, '/'))}':textfile='${tmpFwd}':expansion=none:` +
          `fontsize=${fontSize}:fontcolor=0x${colorHex}:x=${pos.x}:y=${pos.y}:` +
          `borderw=2:bordercolor=0x000000@0.7${boxOpt}:` +
          `enable=between(t\\,${s}\\,${e})[tx${tx}]`,
        );
        videoLabel = `tx${tx}`;
        tx += 1;
      });
    }
  }

  // Audio pass: trim every audio-bearing clip, delay to its position, mix,
  // pad generously then trim back to the exact timeline length.
  const audioFilters = [];
  const audioInputsUsed = [];
  let a = 0;
  for (const t of tracks) {
    if (t.kind === 'text' || t.muted) continue;
    for (const c of t.clips || []) {
      const m = media[c.mediaId];
      const idx = audioIndex.get(c.mediaId);
      const vol = c.volume !== undefined ? Math.max(0, Math.min(2, Number(c.volume))) : 1;
      if (!m || !m.hasAudio || m.hasImage || idx === undefined || c.muted || vol <= 0) continue;
      const speed = Math.max(0.25, Math.min(4, Number(c.speed) || 1));
      const delayMs = Math.max(0, Math.round(c.start * 1000));
      const label = `a${a++}`;
      const tempo = atempoFilters(speed);
      const extra = [];
      if (tempo.length) extra.push(...tempo);
      if (Math.abs(vol - 1) > 0.01) extra.push(`volume=${fmt(vol)}`);
      const extraStr = extra.length ? `,${extra.join(',')}` : '';
      // Input 0 of the audio pass is the interim video file -> shift by 1.
      audioFilters.push(
        `[${idx + 1}:a]atrim=start=${fmt(c.offset)}:end=${fmt(c.offset + c.duration * speed)},` +
        `asetpts=PTS-STARTPTS${extraStr},adelay=${delayMs}:all=1[${label}]`,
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

  const videoCodecArgs = hwEncoder
    ? ['-c:v', hwEncoder,
      ...(hwEncoder === 'h264_mf' ? ['-hw_encoding', '1'] : hwEncoder === 'h264_videotoolbox' ? ['-allow_sw', '0'] : []),
      '-b:v', crf <= 16 ? '14M' : crf <= 19 ? '8M' : '4M', '-pix_fmt', 'yuv420p', '-r', String(fps)]
    : ['-c:v', 'libx264', '-preset', preset, '-crf', String(crf), '-pix_fmt', 'yuv420p', '-r', String(fps)];
  const progressArgs = ['-progress', 'pipe:1', '-nostats'];
  const passes = [];

  const pushVideoInputs = (args) => {
    for (const inp of videoInputs) {
      if (inp.isImage) args.push('-loop', '1', '-framerate', String(fps), '-t', inp.stillDuration.toFixed(6));
      args.push('-i', inp.path);
    }
  };

  if (!audioLabel) {
    // Video-only export: single pass straight to the destination.
    const args = [];
    pushVideoInputs(args);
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
    pushVideoInputs(vargs);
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

module.exports = { buildExport, projectDuration, FADE_SECONDS, CROSSFADE_SECONDS };
