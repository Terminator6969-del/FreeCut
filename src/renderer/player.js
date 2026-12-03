// Canvas compositor + transport. The draw() algorithm mirrors the ffmpeg
// composition model in src/main/exportBuilder.js so preview matches export:
// black canvas -> per clip: letterboxed or PiP content, optional fades/crossfade,
// opacity, flipH -> text overlays last.
import { FADE_SECONDS, CROSSFADE_SECONDS, pathToFileUrl, projectDuration, clamp } from './model.js';
import { canvasFilter, clipProgress } from './effects.js';

// Matches the FFmpeg export: dissolve in place after a same-track cut, without
// shifting either clip or crossfading audio. The caller checks the toggle on the
// incoming clip; this helper can also check eligibility before it is enabled.
export function crossfadeDuration(outgoing, incoming, media) {
  if (!outgoing || !incoming || Math.abs(outgoing.start + outgoing.duration - incoming.start) > 0.001) return 0;
  const isVisual = (clip) => {
    const m = media[clip.mediaId];
    return m && !m._missing && (m.hasVideo || m.hasImage);
  };
  return isVisual(outgoing) && isVisual(incoming) ? Math.min(CROSSFADE_SECONDS, incoming.duration * 0.45) : 0;
}

function transitionEdges(clips, media) {
  return clips.flatMap((incoming, i) => {
    const outgoing = clips[i - 1];
    const duration = incoming.crossfade ? crossfadeDuration(outgoing, incoming, media) : 0;
    return duration > 0 ? [{ outgoing, incoming, start: incoming.start, duration }] : [];
  });
}

export class Player {
  constructor(canvas, getProject) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.getProject = getProject;
    this.time = 0;
    this.playing = false;
    this.muted = false;
    this.volume = 1;
    this.dirty = true;
    this.onTick = null;
    this.onRender = null;
    this.els = new Map(); // clipId -> HTMLMediaElement | HTMLImageElement
    this._lastActive = new Map();
    this._layers = [];
    this._seekPending = false;
    this._lastTick = 0;

    const p = getProject();
    canvas.width = p.width;
    canvas.height = p.height;
    canvas.style.aspectRatio = `${p.width} / ${p.height}`;

    this._tick = this._tick.bind(this);
    this._raf = requestAnimationFrame(this._tick);
  }

  get duration() {
    return projectDuration(this.getProject());
  }

  getClipEl(clip, media) {
    if (!clip || !media) return null;
    const key = clip.id;
    let el = this.els.get(key);
    const wantSrc = pathToFileUrl(media.path);
    if (el && el.dataset.src === wantSrc) return el;
    if (el) {
      try { if (el.pause) el.pause(); el.src = ''; } catch { /* ignore */ }
    }
    if (media.hasImage) {
      el = new Image();
      el.dataset.src = wantSrc;
      el.dataset.isImage = '1';
      el.addEventListener('load', () => { this.dirty = true; });
      el.src = wantSrc;
    } else {
      el = document.createElement(media.hasVideo ? 'video' : 'audio');
      el.dataset.src = wantSrc;
      el.src = wantSrc;
      el.preload = 'auto';
      if (media.hasVideo) el.playsInline = true;
      el.muted = this.muted;
      el.volume = this.volume;
      for (const event of ['seeked', 'loadeddata', 'loadedmetadata']) {
        el.addEventListener(event, () => { this.dirty = true; });
      }
    }
    this.els.set(key, el);
    return el;
  }

  setMuted(m) {
    this.muted = Boolean(m);
    this.dirty = true;
    this._syncVideos();
  }

  setVolume(v) {
    this.volume = clamp(Number(v) || 0, 0, 1);
    this.dirty = true;
    this._syncVideos();
  }

  reset() {
    this.playing = false;
    for (const el of this.els.values()) {
      try { if (el.pause) el.pause(); el.src = ''; } catch { /* ignore */ }
    }
    this.els.clear();
    this._lastActive.clear();
    this._seekPending = false;
    this.time = 0;
    this.onTick?.(0);
    this.dirty = true;
  }

  play() {
    if (this.time >= this.duration) this.time = 0;
    this.playing = true;
    this._lastTick = performance.now();
    this.onTick?.(this.time);
    this.dirty = true;
  }

  pause() {
    this.playing = false;
    for (const el of this.els.values()) { if (el.pause && !el.paused) el.pause(); }
    this.dirty = true;
  }

  toggle() {
    if (this.playing) this.pause(); else this.play();
    return this.playing;
  }

  seek(t) {
    this.time = clamp(t, 0, this.duration);
    this._seekPending = true;
    this.onTick?.(this.time);
    this.dirty = true;
  }

  _activeClips(t) {
    const project = this.getProject();
    const active = new Map();
    const liveIds = new Set();
    const activate = (clip, track, mode) => {
      const media = project.media[clip.mediaId];
      if (!media || media._missing) return;
      const speed = media.hasImage ? 1 : clamp(Number(clip.speed) || 1, 0.25, 4);
      active.set(clip.id, {
        clip, track, media, mode, speed,
        srcTime: (clip.offset || 0) + Math.max(0, t - clip.start) * speed,
      });
    };
    for (const track of project.tracks) {
      if (track.kind === 'text') continue;
      for (const clip of track.clips) {
        liveIds.add(clip.id);
        if (t >= clip.start && t < clip.start + clip.duration) activate(clip, track, 'normal');
      }
      if (track.kind !== 'video' || track.hidden) continue;
      const sorted = [...track.clips].sort((a, b) => a.start - b.start);
      for (const edge of transitionEdges(sorted, project.media)) {
        // Warm incoming decoder before the cut. During the dissolve, the
        // outgoing decoder keeps running (silently) until its source is used up.
        if (t < edge.start && t >= edge.start - CROSSFADE_SECONDS) activate(edge.incoming, track, 'preload');
        else if (t >= edge.start && t < edge.start + edge.duration) activate(edge.outgoing, track, 'tail');
      }
    }
    for (const [id, el] of this.els) {
      if (!liveIds.has(id)) {
        try { if (el.pause) el.pause(); el.src = ''; } catch { /* ignore */ }
        this.els.delete(id);
      }
    }
    return active;
  }

  _syncVideos() {
    const active = this._activeClips(this.time);
    for (const { clip, media } of active.values()) this.getClipEl(clip, media);
    for (const [clipId, el] of this.els) {
      if (el.dataset.isImage) continue;
      const item = active.get(clipId);
      if (!item) {
        if (!el.paused) el.pause();
        continue;
      }
      const { clip, track, media, mode, speed, srcTime } = item;
      const clipVol = clip.volume !== undefined ? clamp(Number(clip.volume), 0, 2) : 1;
      el.muted = mode !== 'normal' || this.muted || Boolean(track.muted) || Boolean(clip.muted) || clipVol <= 0;
      el.volume = clamp(this.volume * Math.min(1, clipVol), 0, 1);
      if (Math.abs((el.playbackRate || 1) - speed) > 0.001) {
        try { el.playbackRate = speed; } catch { /* ignore */ }
      }
      const sourceDuration = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : media.duration;
      const lastFrameTime = sourceDuration > 0 ? Math.max(0, sourceDuration - 0.001) : Infinity;
      const target = Math.min(srcTime, lastFrameTime);
      const running = this.playing && mode !== 'preload' && srcTime < lastFrameTime;
      const previous = this._lastActive.get(clipId);
      const exact = this._seekPending || !running || !previous?.metadataReady || previous.mode === 'preload' || el.ended;
      item.metadataReady = el.readyState >= 1;
      if (!running && !el.paused) el.pause();
      if (item.metadataReady && Math.abs(el.currentTime - target) > (exact ? 0.001 : 0.2)) {
        try { el.currentTime = target; } catch { /* not ready yet */ }
      }
      if (running && item.metadataReady && el.paused) el.play().catch(() => { /* autoplay guard */ });
    }
    this._lastActive = active;
    this._seekPending = false;
  }

  _fadeFactor(clip, t) {
    let f = 1;
    if (clip.fadeIn) f *= clamp((t - clip.start) / FADE_SECONDS, 0, 1);
    if (clip.fadeOut) f *= clamp((clip.start + clip.duration - t) / FADE_SECONDS, 0, 1);
    return f;
  }

  // Returns { x, y, w, h } in canvas pixel coordinates for a clip at current time.
  getClipCanvasBox(track, clip) {
    const W = this.canvas.width;
    const H = this.canvas.height;
    if (track.kind === 'text') {
      const lines = String(clip.text || '').split('\n');
      const fontSize = Number(clip.fontSize) || 48;
      const lineH = Math.round(fontSize * 1.2);
      const ctx = this.ctx;
      ctx.save();
      ctx.font = `${fontSize}px "Segoe UI", sans-serif`;
      let maxW = 60;
      for (const line of lines) maxW = Math.max(maxW, ctx.measureText(line).width);
      ctx.restore();
      const totalH = Math.max(lineH, lines.length * lineH);
      if (typeof clip.tx === 'number' && typeof clip.ty === 'number') {
        const cx = clip.tx * W;
        const cy = clip.ty * H;
        return { x: cx - maxW / 2 - 12, y: cy - totalH / 2 - 8, w: maxW + 24, h: totalH + 16 };
      }
      const preset = clip.preset || 'bottom-center';
      const align = preset.endsWith('left') ? 'left' : preset.endsWith('right') ? 'right' : 'center';
      const valign = preset.startsWith('top') ? 'top' : preset.startsWith('bottom') ? 'bottom' : 'center';
      const x0 = align === 'left' ? 40 : align === 'right' ? W - 40 - maxW : (W - maxW) / 2;
      const y0 = valign === 'top' ? 40 : valign === 'center' ? (H - totalH) / 2 : H - 60 - fontSize - (lines.length - 1) * lineH;
      return { x: x0 - 12, y: y0 - 8, w: maxW + 24, h: totalH + 16 };
    }
    const media = this.getProject().media[clip.mediaId];
    if (!media) return null;
    const el = this.getClipEl(clip, media);
    const iw = (media.hasImage ? el?.naturalWidth : el?.videoWidth) || media.width || W;
    const ih = (media.hasImage ? el?.naturalHeight : el?.videoHeight) || media.height || H;
    const px = typeof clip.px === 'number' ? clip.px : 0.5;
    const py = typeof clip.py === 'number' ? clip.py : 0.5;
    const sc = typeof clip.scale === 'number' ? clamp(clip.scale, 0.1, 3) : 1;
    const baseScale = Math.min(W / iw, H / ih) * sc;
    const dw = iw * baseScale;
    const dh = ih * baseScale;
    return { x: px * W - dw / 2, y: py * H - dh / 2, w: dw, h: dh };
  }

  _drawVisualClip(clip, media, t, ctx) {
    const el = this.getClipEl(clip, media);
    const W = this.canvas.width;
    const H = this.canvas.height;
    const iw = media.hasImage ? el?.naturalWidth : el?.videoWidth;
    const ih = media.hasImage ? el?.naturalHeight : el?.videoHeight;
    if (!el || (!media.hasImage && (el.readyState < 2 || el.seeking)) || (media.hasImage && !el.complete) || !iw || !ih) return false;

    const fx = clip.effects || [];
    const filter = canvasFilter(fx);

    const px = typeof clip.px === 'number' ? clip.px : 0.5;
    const py = typeof clip.py === 'number' ? clip.py : 0.5;
    const sc = typeof clip.scale === 'number' ? clamp(clip.scale, 0.1, 3) : 1;
    const isTransformed = Math.abs(px - 0.5) > 0.002 || Math.abs(py - 0.5) > 0.002 || Math.abs(sc - 1) > 0.002 || Boolean(media.hasImage);

    ctx.save();

    if (!isTransformed) {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, W, H);
    }

    let scale = Math.min(W / iw, H / ih) * sc;
    if (fx.includes('punch')) scale *= 1 + 0.1 * clipProgress(clip, t);
    const dw = iw * scale;
    const dh = ih * scale;
    const ox = fx.includes('shake') ? Math.sin(t * 20) * 5 : 0;
    const oy = fx.includes('shake') ? Math.cos(t * 23) * 4 : 0;
    const dx = px * W - dw / 2 + ox;
    const dy = py * H - dh / 2 + oy;

    ctx.save();
    if (filter) ctx.filter = filter;
    if (clip.flipH) {
      ctx.translate(px * W * 2, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(el, dx, dy, dw, dh);
    ctx.restore();

    if (fx.includes('vignette')) {
      const g = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.25, W / 2, H / 2, Math.max(W, H) * 0.62);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(1, 'rgba(0,0,0,0.65)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, W, H);
    }

    const f = this._fadeFactor(clip, t);
    if (f < 1 && !isTransformed) {
      ctx.fillStyle = `rgba(0,0,0,${(1 - f).toFixed(3)})`;
      ctx.fillRect(0, 0, W, H);
    }

    ctx.restore();
    return true;
  }

  _clearLayer(index) {
    let ctx = this._layers[index];
    if (!ctx) {
      ctx = document.createElement('canvas').getContext('2d');
      this._layers[index] = ctx;
    }
    const { width, height } = this.canvas;
    if (ctx.canvas.width !== width || ctx.canvas.height !== height) {
      ctx.canvas.width = width;
      ctx.canvas.height = height;
    }
    ctx.clearRect(0, 0, width, height);
    return ctx;
  }

  _clipOpacity(clip) {
    return clip.opacity === undefined ? 1 : clamp(Number(clip.opacity), 0, 1);
  }

  _drawOpacityClip(clip, media, t) {
    const opacity = this._clipOpacity(clip);
    if (opacity >= 1) this._drawVisualClip(clip, media, t, this.ctx);
    else if (opacity > 0) {
      const layer = this._clearLayer(0);
      if (!this._drawVisualClip(clip, media, t, layer)) return;
      this.ctx.save();
      this.ctx.globalAlpha = opacity;
      this.ctx.drawImage(layer.canvas, 0, 0);
      this.ctx.restore();
    }
  }

  _drawDissolve({ outgoing, incoming, start, duration }, media, t) {
    const a = this._clearLayer(0);
    const b = this._clearLayer(1);
    const aReady = this._drawVisualClip(outgoing, media[outgoing.mediaId], t, a);
    const bReady = this._drawVisualClip(incoming, media[incoming.mediaId], t, b);
    const p = clamp((t - start) / duration, 0, 1);
    // Add weighted premultiplied colors on a separate transparent layer. Two
    // source-over draws directly on the preview would leak the lower tracks
    // through even where both clips are opaque, and skew partially clear pixels.
    // While a browser seek is in progress, draw whichever side is ready.
    a.save();
    if (aReady) {
      a.globalCompositeOperation = 'destination-in';
      a.globalAlpha = this._clipOpacity(outgoing) * (bReady ? 1 - p : 1);
      a.fillStyle = '#fff';
      a.fillRect(0, 0, a.canvas.width, a.canvas.height);
    }
    if (bReady) {
      a.globalCompositeOperation = 'lighter';
      a.globalAlpha = this._clipOpacity(incoming) * (aReady ? p : 1);
      a.drawImage(b.canvas, 0, 0);
    }
    a.restore();
    this.ctx.drawImage(a.canvas, 0, 0);
  }

  _drawTextClip(clip) {
    const ctx = this.ctx;
    const W = this.canvas.width;
    const H = this.canvas.height;
    const lines = String(clip.text || '').split('\n');
    if (!lines.join('').trim()) return;
    const fontSize = Number(clip.fontSize) || 48;
    const lineH = Math.round(fontSize * 1.2);
    const useCustom = typeof clip.tx === 'number' && typeof clip.ty === 'number';
    const preset = clip.preset || 'bottom-center';
    const align = useCustom ? 'center' : (preset.endsWith('left') ? 'left' : preset.endsWith('right') ? 'right' : 'center');
    const valign = preset.startsWith('top') ? 'top' : preset.startsWith('bottom') ? 'bottom' : 'center';

    const x = useCustom ? clip.tx * W : (align === 'left' ? 40 : align === 'right' ? W - 40 : W / 2);
    let top0;
    if (useCustom) top0 = clip.ty * H - (lines.length * lineH) / 2;
    else if (valign === 'top') top0 = 40;
    else if (valign === 'center') top0 = (H - lines.length * lineH) / 2;
    else top0 = H - 60 - fontSize - (lines.length - 1) * lineH;

    ctx.font = `${fontSize}px "Segoe UI", sans-serif`;
    ctx.textAlign = align;
    ctx.textBaseline = 'alphabetic';
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(2, fontSize * 0.05);
    ctx.strokeStyle = 'rgba(0,0,0,0.7)';

    lines.forEach((line, i) => {
      const baseline = top0 + i * lineH + fontSize * 0.82;
      if (!line) return;
      if (clip.bgBox) {
        const w = ctx.measureText(line).width;
        const pad = 10;
        const bx = align === 'left' ? x - pad : align === 'right' ? x - w - pad : x - w / 2 - pad;
        ctx.fillStyle = 'rgba(0,0,0,0.65)';
        ctx.fillRect(bx, top0 + i * lineH - pad * 0.3, w + pad * 2, lineH + pad * 0.3);
      }
      ctx.fillStyle = clip.color || '#ffffff';
      ctx.strokeText(line, x, baseline);
      ctx.fillText(line, x, baseline);
    });
  }

  _draw() {
    const project = this.getProject();
    const ctx = this.ctx;
    if (this.canvas.width !== project.width || this.canvas.height !== project.height) {
      this.canvas.width = project.width;
      this.canvas.height = project.height;
      this.canvas.style.aspectRatio = `${project.width} / ${project.height}`;
    }
    const W = this.canvas.width;
    const H = this.canvas.height;
    const t = this.time;

    ctx.globalAlpha = 1;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, W, H);

    for (const track of project.tracks) {
      if (track.kind !== 'video' || track.hidden) continue;
      const sorted = [...track.clips].sort((a, b) => a.start - b.start);
      const activeEdges = transitionEdges(sorted, project.media).filter((edge) => t >= edge.start && t < edge.start + edge.duration);
      const incoming = new Map(activeEdges.map((edge) => [edge.incoming, edge]));
      const outgoing = new Set(activeEdges.map((edge) => edge.outgoing));
      for (const c of sorted) {
        if (outgoing.has(c)) continue;
        const edge = incoming.get(c);
        if (edge) {
          this._drawDissolve(edge, project.media, t);
          continue;
        }
        if (t < c.start || t >= c.start + c.duration) continue;
        const media = project.media[c.mediaId];
        if (!media || media._missing || (!media.hasVideo && !media.hasImage)) continue;
        this._drawOpacityClip(c, media, t);
      }
    }
    for (const track of project.tracks) {
      if (track.kind !== 'text' || track.hidden) continue;
      for (const c of track.clips) {
        if (t < c.start || t >= c.start + c.duration) continue;
        this._drawTextClip(c);
      }
    }
    this.onRender?.();
  }

  _tick(now) {
    this._raf = requestAnimationFrame(this._tick);
    if (this.playing) {
      const dt = Math.min(0.25, (now - this._lastTick) / 1000);
      this._lastTick = now;
      this.time += dt;
      const dur = this.duration;
      if (this.time >= dur) {
        this.time = dur;
        this.playing = false;
        for (const el of this.els.values()) { if (el.pause && !el.paused) el.pause(); }
      }
      this.onTick?.(this.time);
      this._syncVideos();
      this._draw();
      this.dirty = false;
    } else if (this.dirty) {
      this.dirty = false;
      this._syncVideos();
      this._draw();
    }
  }
}
