// FreeCut renderer entry: state, media bin, inspector, keyboard, export, DnD.
import { Player } from './player.js';
import { Timeline } from './timeline.js';
import * as M from './model.js';

const $ = (id) => document.getElementById(id);

const project = {
  width: 1280,
  height: 720,
  fps: 30,
  media: {},
  tracks: [
    { id: 'v1', kind: 'video', name: 'Video 1', clips: [] },
    { id: 'v2', kind: 'video', name: 'Video 2', clips: [] },
    { id: 't1', kind: 'text', name: 'Text', clips: [] },
    { id: 'a1', kind: 'audio', name: 'Music', clips: [] },
  ],
};

let selection = null;
let exporting = false;
let statusTimer = 0;

const player = new Player($('preview'), () => project);

const timeline = new Timeline({
  scroll: $('timelineScroll'),
  inner: $('timelineInner'),
  ruler: $('ruler'),
  lanes: $('lanes'),
  playhead: $('playhead'),
  getProject: () => project,
  getSelection: () => selection,
  getTime: () => player.time,
  onSelect: (sel) => setSelection(sel),
  onDeselect: () => setSelection(null),
  onChange: () => { timeline.render(); renderInspector(); updateEmpty(); },
  onScrub: (t) => { player.seek(t); },
  markDirty: () => { player.dirty = true; },
});

player.onTick = (t) => {
  updateTimecode(t);
  timeline.setPlayhead(t, player.playing);
};

// ---------- helpers ----------

function status(msg, isError = false) {
  const el = $('statusMsg');
  el.textContent = msg;
  el.classList.toggle('error', isError);
  clearTimeout(statusTimer);
  if (!isError && msg) {
    statusTimer = setTimeout(() => { el.textContent = ''; el.classList.remove('error'); }, 7000);
  }
}

function updateTimecode(t) {
  $('timecode').textContent = `${M.formatTime(t)} / ${M.formatTime(M.projectDuration(project))}`;
  $('btnPlay').textContent = player.playing ? '⏸' : '▶';
}

function updateEmpty() {
  const has = project.tracks.some((t) => t.clips.length > 0);
  $('previewEmpty').style.display = has ? 'none' : '';
}

function setSelection(sel) {
  selection = sel;
  timeline.refreshSelectionClasses();
  renderInspector();
}

function afterEdit() {
  timeline.render();
  renderInspector();
  updateEmpty();
  player.dirty = true;
  updateTimecode(player.time);
}

// ---------- media bin ----------

function renderBin() {
  const list = $('binList');
  const ids = Object.keys(project.media);
  $('binHint').style.display = ids.length ? 'none' : '';
  list.innerHTML = '';
  for (const id of ids) {
    const m = project.media[id];
    const item = document.createElement('div');
    item.className = 'bin-item';
    item.dataset.media = id;
    const dur = m.duration > 0.1 ? M.formatTime(m.duration) : '—';
    const sub = m.hasVideo ? `${dur} · ${m.width}x${m.height}` : `${dur} · audio`;
    item.innerHTML = (
      `<div class="bin-thumb">${m._thumb ? `<img src="${m._thumb}" alt="">` : (m.hasVideo ? '▶' : '♪')}</div>` +
      `<div class="bin-meta"><div class="bin-name"></div><div class="bin-sub">${sub}</div></div>`
    );
    item.querySelector('.bin-name').textContent = m.name;
    item.title = `${m.path}\nDouble-click to add to the timeline`;
    item.addEventListener('dblclick', () => addToTimeline(id));
    list.appendChild(item);
  }
}

async function makeThumb(mediaId) {
  const m = project.media[mediaId];
  if (!m || !m.hasVideo || m._thumb) return;
  const el = document.createElement('video');
  el.src = M.pathToFileUrl(m.path);
  el.preload = 'auto';
  try {
    await new Promise((res, rej) => {
      el.addEventListener('loadeddata', res, { once: true });
      el.addEventListener('error', rej, { once: true });
      setTimeout(rej, 8000);
    });
    el.currentTime = Math.min(0.5, Math.max(0, (m.duration || 1) / 3));
    await new Promise((res) => el.addEventListener('seeked', res, { once: true }));
    const c = document.createElement('canvas');
    c.width = 128;
    c.height = 72;
    const ctx = c.getContext('2d');
    ctx.drawImage(el, 0, 0, 128, 72);
    m._thumb = c.toDataURL('image/jpeg', 0.7);
  } catch { /* thumbnails are optional */ } finally {
    el.src = '';
  }
  renderBin();
}

async function importPaths(paths) {
  const fresh = paths.filter((p) => !Object.values(project.media).some((m) => m.path === p));
  if (!fresh.length) { status('Those files are already imported'); return; }
  status(`Importing ${fresh.length} file(s)…`);
  const results = await window.freecut.probeMedia(fresh);
  let added = 0;
  for (const r of results) {
    if (!r.ok) { status(`Could not read ${r.path.split(/[\\/]/).pop()}: ${r.error}`, true); continue; }
    const id = M.uid('m');
    project.media[id] = r.facts;
    makeThumb(id);
    added += 1;
  }
  renderBin();
  if (added) status(`Imported ${added} file(s) — double-click to add to the timeline`);
}

function addToTimeline(mediaId) {
  const m = project.media[mediaId];
  if (!m) return;
  const dur = m.duration > 0.1 ? m.duration : (m.hasVideo ? 5 : 3);
  const track = m.hasVideo ? project.tracks.find((t) => t.id === 'v1') : project.tracks.find((t) => t.id === 'a1');
  const clip = {
    id: M.uid(),
    mediaId,
    start: M.trackEnd(track),
    offset: 0,
    duration: dur,
    fadeIn: false,
    fadeOut: false,
  };
  track.clips.push(clip);
  setSelection({ trackId: track.id, clipId: clip.id });
  afterEdit();
  status(`Added ${m.name} to ${track.name}`);
}

function addText() {
  const track = project.tracks.find((t) => t.id === 't1');
  const clip = {
    id: M.uid(),
    text: 'Your text here',
    start: player.time,
    duration: 4,
    preset: 'bottom-center',
    fontSize: 48,
    color: '#ffffff',
  };
  track.clips.push(clip);
  setSelection({ trackId: track.id, clipId: clip.id });
  afterEdit();
  const ta = $('inspectorBody').querySelector('textarea');
  if (ta) { ta.focus(); ta.select(); }
}

// ---------- edit actions ----------

function splitAtPlayhead() {
  const sel = selection ? M.findSelection(project, selection) : null;
  if (!sel) { status('Select a clip to split', true); return; }
  const { track, clip } = sel;
  const ph = player.time;
  if (ph <= clip.start + 0.05 || ph >= clip.start + clip.duration - 0.05) {
    status('Move the playhead inside the selected clip, then split', true);
    return;
  }
  const cut = ph - clip.start;
  const right = { ...clip, id: M.uid(), start: ph, duration: clip.duration - cut };
  if (typeof clip.offset === 'number') right.offset = clip.offset + cut;
  clip.duration = cut;
  track.clips.splice(track.clips.indexOf(clip) + 1, 0, right);
  setSelection({ trackId: track.id, clipId: right.id });
  afterEdit();
  status('Split at playhead');
}

function deleteClip() {
  const sel = selection ? M.findSelection(project, selection) : null;
  if (!sel) { status('Select a clip to delete', true); return; }
  sel.track.clips.splice(sel.track.clips.indexOf(sel.clip), 1);
  setSelection(null);
  afterEdit();
  status('Clip deleted');
}

// ---------- inspector ----------

function renderInspector() {
  const panel = $('inspectorPanel');
  const body = $('inspectorBody');
  const sel = selection ? M.findSelection(project, selection) : null;
  panel.hidden = !sel;
  $('workspace').classList.toggle('has-selection', Boolean(sel));
  body.innerHTML = '';
  if (!sel) return;
  const { track, clip } = sel;

  if (track.kind === 'text') {
    body.appendChild(field('Text', () => {
      const ta = document.createElement('textarea');
      ta.value = clip.text;
      ta.addEventListener('input', () => {
        clip.text = ta.value;
        player.dirty = true;
        const el = timeline.lanes.querySelector(`.clip[data-clip="${clip.id}"] .clip-label`);
        if (el) el.textContent = ta.value.split('\n')[0] || 'Text';
      });
      return ta;
    }));
    body.appendChild(field('Position', () => {
      const sel2 = document.createElement('select');
      for (const p of ['top-left', 'top-center', 'top-right', 'center-left', 'center', 'center-right', 'bottom-left', 'bottom-center', 'bottom-right']) {
        const o = document.createElement('option');
        o.value = p;
        o.textContent = p.replace(/-/g, ' ');
        if (p === (clip.preset || 'bottom-center')) o.selected = true;
        sel2.appendChild(o);
      }
      sel2.addEventListener('change', () => { clip.preset = sel2.value; player.dirty = true; });
      return sel2;
    }));
    body.appendChild(field('Style', () => {
      const row = document.createElement('div');
      row.className = 'row';
      const size = document.createElement('input');
      size.type = 'number';
      size.min = '12';
      size.max = '200';
      size.value = clip.fontSize || 48;
      size.title = 'Font size';
      size.addEventListener('change', () => {
        clip.fontSize = M.clamp(Number(size.value) || 48, 12, 200);
        size.value = clip.fontSize;
        player.dirty = true;
      });
      const color = document.createElement('input');
      color.type = 'color';
      color.value = clip.color || '#ffffff';
      color.title = 'Text color';
      color.addEventListener('input', () => { clip.color = color.value; player.dirty = true; });
      row.appendChild(size);
      row.appendChild(color);
      return row;
    }));
  } else {
    const m = project.media[clip.mediaId];
    const info = document.createElement('div');
    info.className = 'info-line';
    info.innerHTML = m
      ? `<b></b><br>${m.width ? `${m.width}×${m.height} · ` : ''}${M.formatTime(m.duration)} source`
      : '<b>Missing media</b>';
    if (m) info.querySelector('b').textContent = m.name;
    body.appendChild(info);

    const timing = document.createElement('div');
    timing.className = 'info-line';
    timing.textContent = `timeline ${M.formatTime(clip.start)} → ${M.formatTime(clip.start + clip.duration)} · source offset ${clip.offset.toFixed(2)}s`;
    body.appendChild(timing);

    if (track.kind === 'video') {
      const wrap = document.createElement('div');
      wrap.className = 'field';
      wrap.innerHTML = '<label>Fades (0.4s)</label>';
      for (const key of ['fadeIn', 'fadeOut']) {
        const lab = document.createElement('label');
        lab.className = 'check';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = Boolean(clip[key]);
        cb.addEventListener('change', () => {
          clip[key] = cb.checked;
          timeline.render();
          player.dirty = true;
        });
        lab.appendChild(cb);
        lab.appendChild(document.createTextNode(key === 'fadeIn' ? ' Fade in (from black)' : ' Fade out (to black)'));
        wrap.appendChild(lab);
      }
      body.appendChild(wrap);
    }
  }

  const del = document.createElement('button');
  del.className = 'btn small';
  del.textContent = 'Delete clip';
  del.addEventListener('click', deleteClip);
  body.appendChild(del);
}

function field(labelText, makeInput) {
  const wrap = document.createElement('div');
  wrap.className = 'field';
  const lab = document.createElement('label');
  lab.textContent = labelText;
  wrap.appendChild(lab);
  wrap.appendChild(makeInput());
  return wrap;
}

// ---------- export ----------

async function startExport() {
  if (exporting) return;
  const hasClips = project.tracks.some((t) => t.clips.length > 0);
  if (!hasClips) { status('Nothing to export yet — add clips first', true); return; }
  const outPath = await window.freecut.chooseExportPath();
  if (!outPath) return;

  exporting = true;
  $('btnExport').disabled = true;
  $('btnReveal').hidden = true;
  $('exportProgress').hidden = false;
  $('exportBar').style.width = '0%';
  status('Exporting…');

  try {
    const r = await window.freecut.runExport(project, outPath, (p) => {
      $('exportBar').style.width = `${Math.round(p * 100)}%`;
    });
    if (r.ok) {
      $('exportBar').style.width = '100%';
      status(`Exported: ${r.outPath}`);
      const reveal = $('btnReveal');
      reveal.hidden = false;
      reveal.onclick = () => window.freecut.reveal(r.outPath);
    } else {
      const lines = String(r.error || '').trim().split('\n').filter(Boolean);
      console.error('Export failed:\n', r.error);
      status(`Export failed: ${lines[lines.length - 1] || 'unknown error'}`, true);
      $('exportProgress').hidden = true;
    }
  } finally {
    exporting = false;
    $('btnExport').disabled = false;
  }
}

// ---------- wiring ----------

$('btnImport').addEventListener('click', async () => {
  const paths = await window.freecut.importMedia();
  if (paths.length) importPaths(paths);
});

$('btnAddText').addEventListener('click', addText);
$('btnExport').addEventListener('click', startExport);
$('btnSplit').addEventListener('click', splitAtPlayhead);
$('btnDelete').addEventListener('click', deleteClip);

$('btnPlay').addEventListener('click', () => { player.toggle(); updateTimecode(player.time); });

$('muteToggle').addEventListener('change', (e) => player.setMuted(e.target.checked));

window.addEventListener('keydown', (e) => {
  const tag = e.target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable) return;
  if (e.code === 'Space') {
    e.preventDefault();
    player.toggle();
    updateTimecode(player.time);
  } else if (e.key === 's' || e.key === 'S') {
    splitAtPlayhead();
  } else if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault();
    deleteClip();
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    player.seek(player.time - (e.shiftKey ? 1 : 1 / project.fps));
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    player.seek(player.time + (e.shiftKey ? 1 : 1 / project.fps));
  } else if (e.key === 'Home') {
    player.seek(0);
  } else if (e.key === 'End') {
    player.seek(M.projectDuration(project));
  }
});

// drag & drop files from Explorer
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  const files = Array.from(e.dataTransfer?.files || []);
  const paths = files.map((f) => window.freecut.getPathForFile(f)).filter(Boolean);
  if (paths.length) importPaths(paths);
});

// initial render
renderBin();
afterEdit();
status('Ready — import media or drop files onto this window');
