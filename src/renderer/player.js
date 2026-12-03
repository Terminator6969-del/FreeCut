// Canvas compositor + transport. The draw() algorithm mirrors the ffmpeg
// composition model in src/main/exportBuilder.js so preview matches export:
// black canvas -> per clip: letterboxed content (scale+pad), optional fades
// -> text overlays last.
import { FADE_SECONDS, pathToFileUrl, projectDuration, clamp } from './model.js';
import { canvasFilter, clipProgress } from './effects.js';

const TRACK_DRAW_ORDER = ['video', 'audio']; // audio tracks never draw video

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
    this.els = new Map();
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

  getMediaEl(mediaId) {
    let el = this.els.get(mediaId);
    if (el) return el;
    const media = this.getProject().media[mediaId];
    if (!media) return null;
    el = document.createElement('video');
    el.src = pathToFileUrl(media.path);
    el.preload = 'auto';
    el.playsInline = true;
    el.muted = this.muted;
    el.volume = this.volume;
    el.addEventListener('seeked', () => { this.dirty = true; });
    el.addEventListener('loadeddata', () => { this.dirty = true; });
    this.els.set(mediaId, el);
    return el;
  }

  setMuted(m) {
    this.muted = m;
    for (const el of this.els.values()) el.muted = m;
    this.dirty = true;
  }

  setVolume(v) {
    this.volume = clamp(Number(v) || 0, 0, 1);
    for (const el of this.els.values()) el.volume = this.volume;
    this.dirty = true;
  }

  // Drops cached media elements (used when a different project is loaded).
  reset() {
    this.playing = false;
    for (const el of this.els.values()) {
      try { el.pause(); } catch { /* ignore */ }
    }
    this.els.clear();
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
    for (const el of this.els.values()) { if (!el.paused) el.pause(); }
    this.dirty = true;
  }

  toggle() {
    if (this.playing) this.pause(); else this.play();
    return this.playing;
  }

  seek(t) {
    this.time = clamp(t, 0, this.duration);
    this.onTick?.(this.time);
    this.dirty = true;
  }

  // mediaId -> source time of its first active clip at t
  _activeSources(t) {
    const project = this.getProject();
    const active = new Map();
    for (const track of project.tracks) {
      if (!TRACK_DRAW_ORDER.includes(track.kind)) continue;
      for (const c of track.clips) {
        if (t >= c.start && t < c.start + c.duration && !active.has(c.mediaId)) {
          const media = project.media[c.mediaId];
          const src = c.offset + (t - c.start);
          active.set(c.mediaId, clamp(src, 0, Math.max(0, (media?.duration || 0) - 0.03)));
        }
      }
    }
    return active;
  }

  _syncVideos() {
    const active = this._activeSources(this.time);
    for (const [mediaId, el] of this.els) {
      const src = active.get(mediaId);
      if (src === undefined) {
        if (!el.paused) el.pause();
        continue;
      }
      // paused: still position the element so scrubbing shows the right frame
      el.muted = this.muted;
      if (Math.abs(el.currentTime - src) > 0.3) {
        try { el.currentTime = src; } catch { /* not ready yet */ }
      }
      if (this.playing && el.paused) {
        el.play().catch(() => { /* autoplay guard */ });
      }
      if (!this.playing && !el.paused) el.pause();
    }
  }

  _fadeFactor(clip, t) {
    let f = 1;
    if (clip.fadeIn) f *= clamp((t - clip.start) / FADE_SECONDS, 0, 1);
    if (clip.fadeOut) f *= clamp((clip.start + clip.duration - t) / FADE_SECONDS, 0, 1);
    return f;
  }

  _drawVideoClip(clip, media, t) {
    const el = this.getMediaEl(clip.mediaId);
    const ctx = this.ctx;
    const W = this.canvas.width;
    const H = this.canvas.height;
    if (!el || el.readyState < 2 || !el.videoWidth) return;

    const fx = clip.effects || [];
    const filter = canvasFilter(fx);

    // pad: the export pads every clip to the full frame, so replicate the
    // opaque padded frame (black bars included) before drawing content.
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, W, H);

    let scale = Math.min(W / el.videoWidth, H / el.videoHeight);
    if (fx.includes('punch')) scale *= 1 + 0.1 * clipProgress(clip, t);
    const dw = el.videoWidth * scale;
    const dh = el.videoHeight * scale;
    const ox = fx.includes('shake') ? Math.sin(t * 20) * 5 : 0;
    const oy = fx.includes('shake') ? Math.cos(t * 23) * 4 : 0;

    ctx.save();
    if (filter) ctx.filter = filter;
    ctx.drawImage(el, (W - dw) / 2 + ox, (H - dh) / 2 + oy, dw, dh);
    ctx.restore();

    if (fx.includes('vignette')) {
      const g = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.25, W / 2, H / 2, Math.max(W, H) * 0.62);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(1, 'rgba(0,0,0,0.65)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, W, H);
    }

    const f = this._fadeFactor(clip, t);
    if (f < 1) {
      ctx.fillStyle = `rgba(0,0,0,${(1 - f).toFixed(3)})`;
      ctx.fillRect(0, 0, W, H);
    }
  }

  _drawTextClip(clip, t) {
    const ctx = this.ctx;
    const W = this.canvas.width;
    const H = this.canvas.height;
    const lines = String(clip.text || '').split('\n');
    if (!lines.join('').trim()) return;
    const fontSize = Number(clip.fontSize) || 48;
    const lineH = Math.round(fontSize * 1.2);
    const preset = clip.preset || 'bottom-center';
    const align = preset.endsWith('left') ? 'left' : preset.endsWith('right') ? 'right' : 'center';
    const valign = preset.startsWith('top') ? 'top' : preset.startsWith('bottom') ? 'bottom' : 'center';

    const x = align === 'left' ? 40 : align === 'right' ? W - 40 : W / 2;
    let top0;
    if (valign === 'top') top0 = 40;
    else if (valign === 'center') top0 = (H - lines.length * lineH) / 2;
    else top0 = H - 60 - fontSize - (lines.length - 1) * lineH;

    ctx.font = `${fontSize}px "Segoe UI", sans-serif`;
    ctx.textAlign = align;
    ctx.textBaseline = 'alphabetic';
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(2, fontSize * 0.05);
    ctx.strokeStyle = 'rgba(0,0,0,0.7)';
    ctx.fillStyle = clip.color || '#ffffff';
    lines.forEach((line, i) => {
      const baseline = top0 + i * lineH + fontSize * 0.82;
      if (!line) return;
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
      if (track.kind !== 'video') continue;
      for (const c of track.clips) {
        if (t < c.start || t >= c.start + c.duration) continue;
        const media = project.media[c.mediaId];
        if (media) this._drawVideoClip(c, media, t);
      }
    }
    for (const track of project.tracks) {
      if (track.kind !== 'text') continue;
      for (const c of track.clips) {
        if (t < c.start || t >= c.start + c.duration) continue;
        this._drawTextClip(c, t);
      }
    }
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
        for (const el of this.els.values()) { if (!el.paused) el.pause(); }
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
