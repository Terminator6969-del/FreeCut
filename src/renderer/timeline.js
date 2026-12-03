// Timeline: track headers, lanes, clips, playhead, snap guide, ruler scrubbing,
// cross-track clip move, trim, zoom, media drop, and clip context menu.
import { projectDuration, formatShort, clamp, findSelection } from './model.js';
import { crossfadeDuration } from './player.js';
import { sourceRate } from './editing.js';

const LANE_LEFT = 8; // px, must match .lane margin-left in styles.css
const SNAP_PX = 8;

const TRACK_ICONS = {
  video: '<svg viewBox="0 0 24 24"><rect x="3" y="5.5" width="18" height="13" rx="2"/><path d="M7.5 5.5v13M16.5 5.5v13M3 9h4.5M3 15h4.5M16.5 9H21M16.5 15H21"/></svg>',
  audio: '<svg viewBox="0 0 24 24"><path d="M9.5 17.5V6.2l9-1.7v10.6"/><circle cx="7.2" cy="17.5" r="2.3"/><circle cx="16.2" cy="15.6" r="2.3"/></svg>',
  text: '<svg viewBox="0 0 24 24"><path d="M5 7V5h14v2M12 5v14M9 19h6"/></svg>',
};

const MUTE_ON_SVG = '<svg viewBox="0 0 24 24"><path d="M11 5L6.5 9H3.5v6h3L11 19z"/><path d="M15.5 8.5a4.5 4.5 0 010 7"/></svg>';
const MUTE_OFF_SVG = '<svg viewBox="0 0 24 24"><path d="M11 5L6.5 9H3.5v6h3L11 19z"/><path d="M16 9l5 6M21 9l-5 6"/></svg>';
const EYE_ON_SVG = '<svg viewBox="0 0 24 24"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z"/><circle cx="12" cy="12" r="2.5"/></svg>';
const EYE_OFF_SVG = '<svg viewBox="0 0 24 24"><path d="M3 3l18 18M10.6 6.2A9.8 9.8 0 0122 12s-1.7 3-4.7 4.7M6.5 6.5C3.7 8.3 2 12 2 12s3.5 6 10 6a9.6 9.6 0 003.4-.6"/></svg>';

const CLIP_ICONS = {
  video: '<svg class="clip-ico" viewBox="0 0 24 24"><circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><path d="M8.2 7.8L20 18M8.2 16.2L20 6"/></svg>',
  audio: '<svg class="clip-ico" viewBox="0 0 24 24"><path d="M9.5 17.5V6.2l9-1.7v10.6"/><circle cx="7.2" cy="17.5" r="2.3"/><circle cx="16.2" cy="15.6" r="2.3"/></svg>',
  text: '<svg class="clip-ico" viewBox="0 0 24 24"><path d="M5 7V5h14v2M12 5v14M9 19h6"/></svg>',
};

export class Timeline {
  constructor(deps) {
    this.deps = deps;
    this.headers = deps.headers;
    this.scroll = deps.scroll;
    this.inner = deps.inner;
    this.ruler = deps.ruler;
    this.lanes = deps.lanes;
    this.playhead = deps.playhead;
    this.snapLine = deps.snapLine;
    this.pps = 40;
    this.snapEnabled = true;
    this.drag = null;
    this.scrubbing = false;
    this.grabScrub = false;
    this._bind();
  }

  _project() { return this.deps.getProject(); }

  setZoom(pps) {
    this.pps = clamp(Number(pps) || 40, 8, 160);
    this.render();
  }

  setSnap(enabled) {
    this.snapEnabled = Boolean(enabled);
  }

  setPlayhead(t, follow) {
    const x = LANE_LEFT + t * this.pps;
    this.playhead.style.left = `${x}px`;
    if (follow) {
      const left = this.scroll.scrollLeft;
      const w = this.scroll.clientWidth;
      if (x < left + 60 || x > left + w - 80) this.scroll.scrollLeft = Math.max(0, x - 120);
    }
  }

  refreshSelectionClasses() {
    const sel = this.deps.getSelection();
    for (const el of this.lanes.querySelectorAll('.clip.selected')) el.classList.remove('selected');
    if (sel) {
      const el = this.lanes.querySelector(`.clip[data-clip="${CSS.escape(sel.clipId)}"][data-track="${CSS.escape(sel.trackId)}"]`);
      if (el) el.classList.add('selected');
    }
  }

  render() {
    const project = this._project();
    this.deps.onRender?.();
    const dur = projectDuration(project);
    const width = Math.max(LANE_LEFT + dur * this.pps + 260, this.scroll.clientWidth - 2, 820);
    this.inner.style.width = `${width}px`;

    // ruler: adaptive intervals by zoom
    const labelSeconds = this.pps >= 80 ? 2 : this.pps >= 40 ? 5 : this.pps >= 20 ? 10 : 20;
    const minorStep = this.pps >= 40 ? 1 : this.pps >= 20 ? 2 : 5;
    const seconds = Math.ceil((width - LANE_LEFT) / this.pps);
    let html = '';
    for (let i = 0; i <= seconds; i += minorStep) {
      const major = i % labelSeconds === 0;
      html += `<div class="tick${major ? '' : ' minor'}" style="left:${LANE_LEFT + i * this.pps}px">${major ? formatShort(i) : ''}</div>`;
    }
    this.ruler.innerHTML = html;

    // track headers
    if (this.headers) {
      this.headers.innerHTML = project.tracks.map((track) => {
        const isText = track.kind === 'text';
        const toggled = isText ? Boolean(track.hidden) : Boolean(track.muted);
        const btnIco = isText ? (toggled ? EYE_OFF_SVG : EYE_ON_SVG) : (toggled ? MUTE_OFF_SVG : MUTE_ON_SVG);
        const btnTitle = isText ? (toggled ? 'Show text track' : 'Hide text track') : (toggled ? 'Unmute track' : 'Mute track');
        return (
          `<div class="track-head" data-track="${escapeHtml(track.id)}">` +
          `<div class="track-head-left" title="${escapeHtml(track.name)}">` +
          `${TRACK_ICONS[track.kind] || ''}` +
          `<span class="track-head-name">${escapeHtml(track.name)}</span>` +
          `</div>` +
          `<button class="track-mute${toggled ? ' is-muted' : ''}" data-track="${escapeHtml(track.id)}" title="${btnTitle}">${btnIco}</button>` +
          `</div>`
        );
      }).join('');
    }

    // lanes
    const sel = this.deps.getSelection();
    let lanesHtml = '';
    project.tracks.forEach((track, trackIdx) => {
      let clipsHtml = '';
      const ordered = track.kind === 'video' ? [...track.clips].sort((a, b) => a.start - b.start) : track.clips;
      for (const [index, c] of ordered.entries()) {
        const selected = sel && sel.trackId === track.id && sel.clipId === c.id ? ' selected' : '';
        let cls;
        let label;
        let thumb = '';
        let wave = '';
        let iconHtml = CLIP_ICONS.video;
        if (track.kind === 'text') {
          cls = 'kind-text';
          iconHtml = CLIP_ICONS.text;
          label = String(c.text || 'Text').split('\n')[0] || 'Text';
        } else {
          const media = project.media[c.mediaId];
          cls = track.kind === 'audio' ? 'kind-audio' : (trackIdx === 0 ? 'kind-video' : 'kind-overlay');
          iconHtml = track.kind === 'audio' ? CLIP_ICONS.audio : CLIP_ICONS.video;
          label = media ? media.name : 'clip';
          const bgThumb = track.kind === 'video' ? this.deps.getFilmstrip?.(c, media) : '';
          if (bgThumb) {
            const kind = bgThumb === media._thumb ? ' thumb-single' : '';
            thumb = `<div class="thumb-bg${kind}" style="background-image:url(${bgThumb})"></div>`;
          }
          if (media && Array.isArray(media._peaks) && media._peaks.length && track.kind === 'audio') {
            const bars = media._peaks.map((p) => `<i style="height:${Math.max(14, Math.round(p * 100))}%"></i>`).join('');
            wave = `<div class="clip-wave">${bars}</div>`;
          }
        }
        const fades = track.kind === 'video'
          ? `${c.fadeIn ? '<span class="fade-badge l">◢</span>' : ''}${c.fadeOut ? '<span class="fade-badge r">◣</span>' : ''}`
          : '';
        const fxCount = (c.effects ? c.effects.length : 0) + (c.flipH ? 1 : 0);
        const speedTag = c.speed && Math.abs(c.speed - 1) > 0.01 ? `${c.speed}×` : '';
        const fxBits = [speedTag, fxCount ? `✦ ${fxCount}` : ''].filter(Boolean).join(' ');
        const fx = fxBits ? `<span class="fx-badge">${fxBits}</span>` : '';
        const xfTime = c.crossfade && track.kind === 'video' && crossfadeDuration(ordered[index - 1], c, project.media);
        const xf = xfTime ? `<span class="xf-badge" title="${Number(xfTime.toFixed(2))}s crossfade">⇄</span>` : '';
        const mutedBadge = c.muted ? '<span class="fx-badge" style="right:auto;left:6px">M</span>' : '';
        clipsHtml += (
          `<div class="clip ${cls}${selected}" data-clip="${escapeHtml(c.id)}" data-track="${escapeHtml(track.id)}" ` +
          `style="left:${c.start * this.pps}px;width:${Math.max(6, c.duration * this.pps)}px" ` +
          `title="${escapeHtml(label)}">` +
          `<div class="clip-body">${thumb}${wave}<div class="clip-label">${iconHtml}<span>${escapeHtml(label)}</span></div>${xf}${fx}${mutedBadge}${fades}</div>` +
          `<div class="handle l"></div><div class="handle r"></div>` +
          `</div>`
        );
      }
      const laneMuted = (track.kind === 'text' ? track.hidden : track.muted) ? ' is-muted' : '';
      lanesHtml += `<div class="lane${laneMuted}" data-track="${escapeHtml(track.id)}" data-kind="${track.kind}">${clipsHtml}</div>`;
    });
    this.lanes.innerHTML = lanesHtml;
    this.setPlayhead(this.deps.getTime(), false);
  }

  _snapTargets(clip) {
    const targets = [0, this.deps.getTime()];
    for (const tr of this._project().tracks) {
      for (const other of tr.clips) {
        if (other.id === clip.id) continue;
        targets.push(other.start, other.start + other.duration);
      }
    }
    return targets;
  }

  _snap(v, targets) {
    if (!this.snapEnabled) return { value: v, snapped: null };
    let best = v;
    let bestD = SNAP_PX / this.pps;
    let snapped = null;
    for (const t of targets) {
      const d = Math.abs(t - v);
      if (d < bestD) { bestD = d; best = t; snapped = t; }
    }
    return { value: best, snapped };
  }

  _showSnap(timeSec) {
    if (!this.snapLine) return;
    if (timeSec === null || timeSec === undefined) {
      this.snapLine.hidden = true;
      return;
    }
    this.snapLine.hidden = false;
    this.snapLine.style.left = `${LANE_LEFT + timeSec * this.pps}px`;
  }

  timeAtClientX(clientX) {
    const rect = this.inner.getBoundingClientRect();
    return Math.max(0, (clientX - rect.left - LANE_LEFT) / this.pps);
  }

  _seekFromEvent(e) {
    this.deps.onScrub(Math.min(this.timeAtClientX(e.clientX), projectDuration(this._project())));
  }

  _bind() {
    // Sync track headers vertical scroll with timeline scroll
    this.scroll.addEventListener('scroll', () => {
      if (this.headers) this.headers.scrollTop = this.scroll.scrollTop;
    });

    // Track mute/hide button
    if (this.headers) {
      this.headers.addEventListener('click', (e) => {
        const btn = e.target.closest('.track-mute');
        if (!btn) return;
        const trackId = btn.dataset.track;
        this.deps.onToggleTrackMute?.(trackId);
      });
    }

    // Ctrl+Wheel zoom on timeline
    this.scroll.addEventListener('wheel', (e) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.15 : 0.87;
        const next = clamp(Math.round(this.pps * factor), 10, 120);
        if (next !== this.pps) {
          this.setZoom(next);
          this.deps.onZoomChange?.(next);
        }
      }
    }, { passive: false });

    this.ruler.addEventListener('pointerdown', (e) => {
      this.scrubbing = true;
      this.ruler.setPointerCapture(e.pointerId);
      this._seekFromEvent(e);
      e.preventDefault();
    });
    this.ruler.addEventListener('pointermove', (e) => {
      if (this.scrubbing) this._seekFromEvent(e);
    });
    this.ruler.addEventListener('pointerup', () => { this.scrubbing = false; });
    this.ruler.addEventListener('pointercancel', () => { this.scrubbing = false; });

    const grab = this.playhead.querySelector('#playheadGrab');
    if (grab) {
      grab.addEventListener('pointerdown', (e) => {
        this.grabScrub = true;
        grab.setPointerCapture(e.pointerId);
        this._seekFromEvent(e);
        e.preventDefault();
      });
      grab.addEventListener('pointermove', (e) => {
        if (this.grabScrub) this._seekFromEvent(e);
      });
      grab.addEventListener('pointerup', () => { this.grabScrub = false; });
      grab.addEventListener('pointercancel', () => { this.grabScrub = false; });
    }

    // Drag media from library directly onto timeline lanes
    this.lanes.addEventListener('dragover', (e) => {
      if (!e.dataTransfer?.types.includes('application/x-freecut-media')) return;
      const lane = e.target.closest('.lane');
      for (const l of this.lanes.querySelectorAll('.lane.drop-hover')) {
        if (l !== lane) l.classList.remove('drop-hover');
      }
      if (lane) {
        e.preventDefault();
        lane.classList.add('drop-hover');
      }
    });
    this.lanes.addEventListener('dragleave', (e) => {
      const lane = e.target.closest('.lane');
      if (lane) lane.classList.remove('drop-hover');
    });
    this.lanes.addEventListener('drop', (e) => {
      for (const l of this.lanes.querySelectorAll('.lane.drop-hover')) l.classList.remove('drop-hover');
      const mediaId = e.dataTransfer?.getData('application/x-freecut-media');
      if (!mediaId) return;
      e.preventDefault();
      e.stopPropagation();
      const lane = e.target.closest('.lane');
      const rect = this.inner.getBoundingClientRect();
      const atTime = Math.max(0, (e.clientX - rect.left - LANE_LEFT) / this.pps);
      this.deps.onDropMedia?.(mediaId, lane ? lane.dataset.track : null, atTime);
    });

    // Context menu on clips
    this.lanes.addEventListener('contextmenu', (e) => {
      const clipEl = e.target.closest('.clip');
      if (!clipEl) return;
      e.preventDefault();
      const trackId = clipEl.dataset.track;
      const clipId = clipEl.dataset.clip;
      this.deps.onSelect({ trackId, clipId });
      this.deps.onContextMenu?.(e, { trackId, clipId });
    });

    this.lanes.addEventListener('pointerdown', (e) => {
      if (e.button === 2) return;
      const clipEl = e.target.closest('.clip');
      if (!clipEl) {
        this.deps.onDeselect();
        this._seekFromEvent(e);
        return;
      }
      const trackId = clipEl.dataset.track;
      const clipId = clipEl.dataset.clip;
      const found = findSelection(this._project(), { trackId, clipId });
      if (!found) return;

      clipEl.setPointerCapture(e.pointerId);
      this.deps.onSelect({ trackId, clipId });

      const mode = e.target.classList.contains('handle')
        ? (e.target.classList.contains('l') ? 'trimL' : 'trimR')
        : 'move';
      this.deps.onBeforeEdit?.();
      this.drag = {
        mode,
        startX: e.clientX,
        startY: e.clientY,
        moved: false,
        clip: found.clip,
        track: found.track,
        orig: { start: found.clip.start, offset: found.clip.offset ?? 0, duration: found.clip.duration },
        el: clipEl,
        targets: this._snapTargets(found.clip),
      };
      e.preventDefault();
    });

    this.lanes.addEventListener('pointermove', (e) => {
      const d = this.drag;
      if (!d) return;
      const dx = e.clientX - d.startX;
      const dy = e.clientY - d.startY;
      if (!d.moved && Math.abs(dx) < 2 && Math.abs(dy) < 4) return;
      d.moved = true;
      const delta = dx / this.pps;
      const { clip, orig, track } = d;
      const media = clip.mediaId ? this._project().media[clip.mediaId] : null;
      const mediaDur = media && media.duration > 0.1 ? media.duration : Infinity;
      let snapAt = null;

      if (d.mode === 'move') {
        const rawStart = Math.max(0, orig.start + delta);
        const s1 = this._snap(rawStart, d.targets);
        const s2 = this._snap(rawStart + clip.duration, d.targets);
        if (s1.snapped !== null) {
          clip.start = s1.value;
          snapAt = s1.snapped;
        } else if (s2.snapped !== null) {
          clip.start = Math.max(0, s2.value - clip.duration);
          snapAt = s2.snapped;
        } else {
          clip.start = rawStart;
        }

        // Cross-track move if pointer is over another compatible lane
        const under = document.elementsFromPoint(e.clientX, e.clientY).find((n) => n.classList?.contains('lane'));
        if (under && under.dataset.track !== d.track.id && under.dataset.kind === d.track.kind) {
          const targetTrack = this._project().tracks.find((tr) => tr.id === under.dataset.track);
          if (targetTrack) {
            const idx = d.track.clips.indexOf(clip);
            if (idx >= 0) {
              d.track.clips.splice(idx, 1);
              targetTrack.clips.push(clip);
              d.track = targetTrack;
              d.el.dataset.track = targetTrack.id;
              under.appendChild(d.el);
              this.deps.onMoveTrack?.({ trackId: targetTrack.id, clipId: clip.id });
            }
          }
        }
      } else if (d.mode === 'trimL') {
        const speed = sourceRate(clip, media);
        const minStart = (track.kind === 'text' || media?.hasImage) ? 0 : (orig.start - orig.offset / speed);
        const maxStart = orig.start + orig.duration - 0.2;
        const sn = this._snap(orig.start + delta, d.targets);
        const ns = clamp(sn.value, minStart, maxStart);
        if (sn.snapped !== null && ns === sn.value) snapAt = sn.snapped;
        const applied = ns - orig.start;
        clip.start = ns;
        clip.offset = (track.kind === 'text' || media?.hasImage) ? 0 : Math.max(0, orig.offset + applied * speed);
        clip.duration = orig.duration - applied;
      } else {
        const speed = sourceRate(clip, media);
        const maxDur = (track.kind === 'text' || media?.hasImage) ? 600 : Math.max(0.2, (mediaDur - orig.offset) / speed);
        const sn = this._snap(orig.start + orig.duration + delta, d.targets);
        const ne = clamp(sn.value, orig.start + 0.2, orig.start + maxDur);
        if (sn.snapped !== null && ne === sn.value) snapAt = sn.snapped;
        clip.duration = ne - orig.start;
      }

      this._showSnap(snapAt);
      d.el.style.left = `${clip.start * this.pps}px`;
      d.el.style.width = `${Math.max(6, clip.duration * this.pps)}px`;
      this.deps.markDirty();
    });

    const finishDrag = () => {
      this._showSnap(null);
      if (this.drag && this.drag.moved) this.deps.onChange();
      this.drag = null;
    };
    this.lanes.addEventListener('pointerup', finishDrag);
    this.lanes.addEventListener('pointercancel', finishDrag);

    window.addEventListener('resize', () => this.render());
  }
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
