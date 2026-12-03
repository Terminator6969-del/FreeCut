// Timeline: lanes, clips, playhead, ruler scrubbing, clip move/trim/snap.
import { projectDuration, formatShort, clamp, findSelection } from './model.js';

const PPS = 40; // pixels per second
const SNAP_PX = 6;

export class Timeline {
  constructor(deps) {
    this.deps = deps;
    this.scroll = deps.scroll;
    this.inner = deps.inner;
    this.ruler = deps.ruler;
    this.lanes = deps.lanes;
    this.playhead = deps.playhead;
    this.drag = null;
    this.scrubbing = false;
    this._bind();
  }

  _project() { return this.deps.getProject(); }

  setPlayhead(t, follow) {
    const x = t * PPS;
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
    const width = Math.max(dur * PPS + 240, this.scroll.clientWidth - 2, 800);
    this.inner.style.width = `${width}px`;

    // ruler
    const seconds = Math.ceil(width / PPS);
    let html = '';
    for (let i = 0; i <= seconds; i += 1) {
      const major = i % 5 === 0;
      html += `<div class="tick${major ? '' : ' minor'}" style="left:${i * PPS}px">${major ? formatShort(i) : ''}</div>`;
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
        clipsHtml += (
          `<div class="clip ${cls}${selected}" data-clip="${c.id}" data-track="${track.id}" ` +
          `style="left:${c.start * PPS}px;width:${Math.max(4, c.duration * PPS)}px" ` +
          `title="${label.replace(/"/g, '&quot;')}">` +
          `${thumb}<div class="handle l"></div><div class="handle r"></div>` +
          `<div class="clip-label">${escapeHtml(label)}</div>${fades}</div>`
        );
      }
      lanesHtml += (
        `<div class="lane" data-track="${track.id}">` +
        `<span class="lane-label">${track.name}</span>${clipsHtml}</div>`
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
    let bestD = SNAP_PX / PPS;
    for (const t of targets) {
      const d = Math.abs(t - v);
      if (d < bestD) { bestD = d; best = t; }
    }
    return best;
  }

  _seekFromEvent(e) {
    const rect = this.inner.getBoundingClientRect();
    const t = clamp((e.clientX - rect.left) / PPS, 0, projectDuration(this._project()));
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
      const delta = dx / PPS;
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

      d.el.style.left = `${clip.start * PPS}px`;
      d.el.style.width = `${Math.max(4, clip.duration * PPS)}px`;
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
