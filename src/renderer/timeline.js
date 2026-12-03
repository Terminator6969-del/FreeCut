// Timeline: lanes, clips, playhead, ruler scrubbing, clip move/trim/snap,
// zoom. Clip X coordinates are relative to their lane; the ruler and lanes
// are offset from #timelineInner by a fixed GUTTER (CSS margin-left) that
// hosts the lane icons.
import { projectDuration, formatShort, clamp, findSelection } from './model.js';

const GUTTER = 34; // px, must match .lane / #ruler margin-left in styles.css
const SNAP_PX = 6;

const ICONS = {
  video: '<svg viewBox="0 0 24 24"><rect x="3" y="5.5" width="18" height="13" rx="2"/><path d="M7.5 5.5v13M16.5 5.5v13M3 9h4.5M3 15h4.5M16.5 9H21M16.5 15H21"/></svg>',
  audio: '<svg viewBox="0 0 24 24"><path d="M11 5L6.5 9H3.5v6h3L11 19z"/><path d="M15 8.5a4.5 4.5 0 010 7M17.5 6a8 8 0 010 12"/></svg>',
  text: '<svg viewBox="0 0 24 24"><path d="M5 7V5h14v2M12 5v14M9 19h6"/></svg>',
};

export class Timeline {
  constructor(deps) {
    this.deps = deps;
    this.scroll = deps.scroll;
    this.inner = deps.inner;
    this.ruler = deps.ruler;
    this.lanes = deps.lanes;
    this.playhead = deps.playhead;
    this.pps = 40;
    this.drag = null;
    this.scrubbing = false;
    this.grabScrub = false;
    this._bind();
  }

  _project() { return this.deps.getProject(); }

  setZoom(pps) {
    this.pps = Math.max(6, Number(pps) || 40);
    this.render();
  }

  setPlayhead(t, follow) {
    const x = GUTTER + t * this.pps;
    this.playhead.style.left = `${x}px`;
    if (follow) {
      const left = this.scroll.scrollLeft;
      const w = this.scroll.clientWidth;
      if (x < left + 60 || x > left + w - 80) this.scroll.scrollLeft = Math.max(0, x - 100);
    }
  }

  refreshSelectionClasses() {
    const sel = this.deps.getSelection();
    for (const el of this.lanes.querySelectorAll('.clip.selected')) el.classList.remove('selected');
    if (sel) {
      const el = this.lanes.querySelector(`.clip[data-clip="${sel.clipId}"]`);
      if (el) el.classList.add('selected');
    }
  }

  render() {
    const project = this._project();
    const dur = projectDuration(project);
    const width = Math.max(GUTTER + dur * this.pps + 240, this.scroll.clientWidth - 2, 820);
    this.inner.style.width = `${width}px`;

    // ruler: a tick every second, labels spaced by zoom level.
    const labelSeconds = this.pps >= 80 ? 2 : this.pps >= 40 ? 5 : this.pps >= 20 ? 10 : 20;
    const seconds = Math.ceil((width - GUTTER) / this.pps);
    let html = '';
    for (let i = 0; i <= seconds; i += 1) {
      const major = i % labelSeconds === 0;
      html += `<div class="tick${major ? '' : ' minor'}" style="left:${i * this.pps}px">${major ? formatShort(i) : ''}</div>`;
    }
    this.ruler.innerHTML = html;

    // lanes
    const sel = this.deps.getSelection();
    let lanesHtml = '';
    project.tracks.forEach((track, trackIdx) => {
      let clipsHtml = '';
      for (const c of track.clips) {
        const selected = sel && sel.clipId === c.id ? ' selected' : '';
        let cls;
        let label;
        let thumb = '';
        if (track.kind === 'text') {
          cls = 'kind-text';
          label = String(c.text || 'Text').split('\n')[0] || 'Text';
        } else {
          const media = project.media[c.mediaId];
          cls = track.kind === 'audio' ? 'kind-audio' : (trackIdx === 0 ? 'kind-video' : 'kind-overlay');
          label = media ? media.name : 'clip';
          if (media && media._thumb) thumb = `<div class="thumb-bg" style="background-image:url(${media._thumb})"></div>`;
        }
        const fades = track.kind === 'video'
          ? `${c.fadeIn ? '<span class="fade-badge l">◢</span>' : ''}${c.fadeOut ? '<span class="fade-badge r">◣</span>' : ''}`
          : '';
        const fx = c.effects && c.effects.length ? `<span class="fx-badge">✦ ${c.effects.length}</span>` : '';
        clipsHtml += (
          `<div class="clip ${cls}${selected}" data-clip="${c.id}" data-track="${track.id}" ` +
          `style="left:${c.start * this.pps}px;width:${Math.max(4, c.duration * this.pps)}px" ` +
          `title="${label.replace(/"/g, '&quot;')}">` +
          `${thumb}<div class="handle l"></div><div class="handle r"></div>` +
          `<div class="clip-label">${escapeHtml(label)}</div>${fx}${fades}</div>`
        );
      }
      lanesHtml += (
        `<div class="lane" data-track="${track.id}">` +
        `<span class="lane-icon">${ICONS[track.kind] || ''}</span>${clipsHtml}</div>`
      );
    });
    this.lanes.innerHTML = lanesHtml;
    this.setPlayhead(this.deps.getTime(), false);
  }

  _snapTargets(track, clip) {
    const targets = [0];
    for (const other of track.clips) {
      if (other.id === clip.id) continue;
      targets.push(other.start, other.start + other.duration);
    }
    return targets;
  }

  _snap(v, targets) {
    let best = v;
    let bestD = SNAP_PX / this.pps;
    for (const t of targets) {
      const d = Math.abs(t - v);
      if (d < bestD) { bestD = d; best = t; }
    }
    return best;
  }

  _seekFromEvent(e) {
    const rect = this.inner.getBoundingClientRect();
    const t = clamp((e.clientX - rect.left - GUTTER) / this.pps, 0, projectDuration(this._project()));
    this.deps.onScrub(t);
  }

  _bind() {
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

    this.lanes.addEventListener('pointerdown', (e) => {
      const clipEl = e.target.closest('.clip');
      if (!clipEl) {
        this.deps.onDeselect();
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
        moved: false,
        clip: found.clip,
        track: found.track,
        orig: { start: found.clip.start, offset: found.clip.offset ?? 0, duration: found.clip.duration },
        el: clipEl,
        targets: this._snapTargets(found.track, found.clip),
      };
      e.preventDefault();
    });

    this.lanes.addEventListener('pointermove', (e) => {
      const d = this.drag;
      if (!d) return;
      const dx = e.clientX - d.startX;
      if (!d.moved && Math.abs(dx) < 2) return;
      d.moved = true;
      const delta = dx / this.pps;
      const { clip, orig, track } = d;
      const media = clip.mediaId ? this._project().media[clip.mediaId] : null;
      const mediaDur = media && media.duration > 0.1 ? media.duration : Infinity;

      if (d.mode === 'move') {
        let ns = Math.max(0, orig.start + delta);
        ns = this._snap(ns, d.targets);
        clip.start = ns;
      } else if (d.mode === 'trimL') {
        const minStart = orig.start - orig.offset;
        const maxStart = orig.start + orig.duration - 0.2;
        let ns = clamp(this._snap(orig.start + delta, d.targets), minStart, maxStart);
        const applied = ns - orig.start;
        clip.start = ns;
        clip.offset = orig.offset + applied;
        clip.duration = orig.duration - applied;
      } else {
        const maxDur = track.kind === 'text' ? 600 : Math.max(0.2, mediaDur - orig.offset);
        let ne = orig.start + orig.duration + delta;
        ne = clamp(this._snap(ne, d.targets), orig.start + 0.2, orig.start + maxDur);
        clip.duration = ne - orig.start;
      }

      d.el.style.left = `${clip.start * this.pps}px`;
      d.el.style.width = `${Math.max(4, clip.duration * this.pps)}px`;
      this.deps.markDirty();
    });

    const finishDrag = () => {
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
