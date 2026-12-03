// FreeCut renderer entry: shell (rail, library, dock), timeline state,
// undo/redo, effects, brand kit, local AI commands, export.
import { Player } from './player.js';
import { Timeline } from './timeline.js';
import * as M from './model.js';
import { EFFECTS, EFFECT_CATEGORIES, effectById } from './effects.js';
import { parseBrand, brandTextStyle, brandSummary } from './brand.js';

const $ = (id) => document.getElementById(id);

const project = {
  name: 'Untitled project',
  width: 1280,
  height: 720,
  fps: 30,
  media: {},
  brand: null,
  brandMode: false,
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
let fxCategory = 'all';
let fxQuery = '';
let dockTab = 'clip';
let aiBusy = false;
let aiSeeded = false;
let projectPath = null;
let lastAutosaveText = '';

// ---------- undo / redo ----------

let history = [];
let histIndex = -1;
let restoring = false;

function snapshot() {
  // Thumbnails are derived data; keep them out of undo state.
  const media = {};
  for (const [id, m] of Object.entries(project.media)) {
    const { _thumb, ...rest } = m;
    media[id] = rest;
  }
  return JSON.stringify({
    name: project.name,
    width: project.width,
    height: project.height,
    fps: project.fps,
    brand: project.brand,
    brandMode: project.brandMode,
    media,
    tracks: project.tracks,
  });
}

function pushHistory() {
  if (restoring) return;
  const snap = snapshot();
  if (history[histIndex] === snap) return;
  history = history.slice(0, histIndex + 1);
  history.push(snap);
  if (history.length > 80) history.shift();
  histIndex = history.length - 1;
  updateHistoryButtons();
}

function restoreSnapshot(snap) {
  restoring = true;
  try {
    const p = JSON.parse(snap);
    const thumbs = {};
    for (const [id, m] of Object.entries(project.media)) {
      if (m._thumb) thumbs[id] = m._thumb;
    }
    project.name = p.name;
    project.width = p.width;
    project.height = p.height;
    project.fps = p.fps;
    project.brand = p.brand;
    project.brandMode = p.brandMode;
    project.media = p.media;
    project.tracks = p.tracks;
    for (const [id, thumb] of Object.entries(thumbs)) {
      if (project.media[id] && !project.media[id]._thumb) project.media[id]._thumb = thumb;
    }
    if (selection && !M.findSelection(project, selection)) selection = null;
    $('projectName').textContent = project.name;
    player.dirty = true;
    timeline.render();
    renderBin();
    renderInspector();
    renderBrand();
    updateEmpty();
    updateTimecode(player.time);
  } finally {
    restoring = false;
  }
}

function undo() {
  if (histIndex <= 0) return;
  histIndex -= 1;
  restoreSnapshot(history[histIndex]);
  updateHistoryButtons();
  status('Undo');
}

function redo() {
  if (histIndex >= history.length - 1) return;
  histIndex += 1;
  restoreSnapshot(history[histIndex]);
  updateHistoryButtons();
  status('Redo');
}

function updateHistoryButtons() {
  $('btnUndo').disabled = histIndex <= 0;
  $('btnRedo').disabled = histIndex >= history.length - 1;
}

// ---------- player + timeline ----------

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
  onBeforeEdit: () => pushHistory(),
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
  $('timecode').innerHTML = `<b>${M.formatTime(t)}</b><em>/</em>${M.formatTime(M.projectDuration(project))}`;
  $('btnPlay').textContent = player.playing ? '❚❚' : '▶';
}

function updateEmpty() {
  const has = project.tracks.some((t) => t.clips.length > 0);
  $('previewEmpty').style.display = has ? 'none' : '';
}

function afterEdit() {
  timeline.render();
  renderInspector();
  updateEmpty();
  player.dirty = true;
  updateTimecode(player.time);
}

// ---------- project file ----------

function serializeProject() {
  const media = {};
  for (const [id, m] of Object.entries(project.media)) {
    media[id] = {
      path: m.path,
      name: m.name,
      duration: m.duration,
      width: m.width,
      height: m.height,
      hasVideo: m.hasVideo,
      hasAudio: m.hasAudio,
    };
  }
  return {
    format: 'freecut-project',
    version: 2,
    name: project.name,
    width: project.width,
    height: project.height,
    fps: project.fps,
    media,
    tracks: project.tracks,
    brand: project.brand,
    brandMode: project.brandMode,
  };
}

function projectJson() {
  return JSON.stringify(serializeProject(), null, 2);
}

const TRACK_KINDS = new Set(['video', 'text', 'audio']);

function sanitizeLoadedProject(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.tracks)) return null;
  const num = (v, d, lo, hi) => {
    const n = Number(v);
    return Number.isFinite(n) ? M.clamp(n, lo, hi) : d;
  };

  const media = {};
  const rawMedia = data.media && typeof data.media === 'object' ? data.media : {};
  for (const [id, m] of Object.entries(rawMedia)) {
    if (!m || typeof m.path !== 'string' || !m.path) continue;
    media[id] = {
      path: m.path,
      name: String(m.name || m.path.split(/[\\/]/).pop() || 'media').slice(0, 300),
      duration: num(m.duration, 0, 0, 86400),
      width: Math.round(num(m.width, 0, 0, 16384)),
      height: Math.round(num(m.height, 0, 0, 16384)),
      hasVideo: Boolean(m.hasVideo),
      hasAudio: Boolean(m.hasAudio),
    };
  }

  const tracks = [];
  for (const t of data.tracks) {
    if (!t || !TRACK_KINDS.has(t.kind)) continue;
    const clips = [];
    for (const c of Array.isArray(t.clips) ? t.clips : []) {
      if (!c || typeof c.id !== 'string') continue;
      const clip = {
        id: c.id.slice(0, 80),
        start: num(c.start, 0, 0, 86400),
        duration: num(c.duration, 1, 0.1, 86400),
      };
      if (t.kind === 'text') {
        clip.text = String(c.text || 'Text').slice(0, 2000);
        clip.preset = typeof c.preset === 'string' ? c.preset : 'bottom-center';
        clip.fontSize = Math.round(num(c.fontSize, 48, 12, 200));
        clip.color = /^#[0-9a-f]{6}$/i.test(String(c.color || '')) ? c.color : '#ffffff';
      } else {
        if (typeof c.mediaId !== 'string' || !media[c.mediaId]) continue;
        clip.mediaId = c.mediaId;
        clip.offset = num(c.offset, 0, 0, 86400);
        clip.fadeIn = Boolean(c.fadeIn);
        clip.fadeOut = Boolean(c.fadeOut);
        clip.effects = Array.isArray(c.effects)
          ? c.effects.filter((e) => typeof e === 'string' && effectById(e))
          : [];
      }
      clips.push(clip);
    }
    tracks.push({
      id: String(t.id || M.uid('tr')).slice(0, 40),
      kind: t.kind,
      name: String(t.name || t.kind).slice(0, 80),
      clips,
    });
  }
  if (!tracks.some((t) => t.kind === 'video')) tracks.unshift({ id: 'v1', kind: 'video', name: 'Video 1', clips: [] });
  if (!tracks.some((t) => t.kind === 'text')) tracks.push({ id: 't1', kind: 'text', name: 'Text', clips: [] });
  if (!tracks.some((t) => t.kind === 'audio')) tracks.push({ id: 'a1', kind: 'audio', name: 'Music', clips: [] });

  const b = data.brand;
  const brand = b && typeof b === 'object' && Array.isArray(b.palette)
    ? {
        name: String(b.name || 'Brand').slice(0, 120),
        path: String(b.path || ''),
        palette: b.palette.filter((h) => /^#[0-9a-f]{6}$/i.test(String(h))).slice(0, 12),
        fonts: Array.isArray(b.fonts) ? b.fonts.map(String).slice(0, 8) : [],
        tone: String(b.tone || ''),
        tagline: String(b.tagline || ''),
        cta: String(b.cta || ''),
        legal: String(b.legal || ''),
        raw: String(b.raw || '').slice(0, 200000),
      }
    : null;

  return {
    name: String(data.name || 'Untitled project').slice(0, 120),
    width: Math.round(num(data.width, 1280, 256, 4096)),
    height: Math.round(num(data.height, 720, 256, 4096)),
    fps: Math.round(num(data.fps, 30, 10, 120)),
    media,
    tracks,
    brand,
    brandMode: Boolean(data.brandMode),
  };
}

function applyLoadedProject(p, pathValue) {
  project.name = p.name;
  project.width = p.width;
  project.height = p.height;
  project.fps = p.fps;
  project.media = p.media;
  project.tracks = p.tracks;
  project.brand = p.brand;
  project.brandMode = p.brandMode;
  projectPath = pathValue || null;
  selection = null;
  history = [];
  histIndex = -1;

  player.reset();
  $('projectName').textContent = project.name;
  for (const id of Object.keys(project.media)) {
    if (project.media[id].hasVideo) makeThumb(id);
  }
  renderBin();
  renderBrand();
  timeline.render();
  renderInspector();
  updateEmpty();
  updateTimecode(0);
  pushHistory();
  updateHistoryButtons();
  lastAutosaveText = projectJson();
  status(pathValue ? `Opened ${pathValue}` : `Restored “${project.name}”`);
}

async function saveProject(saveAs = false) {
  if (!project.tracks.some((t) => t.clips.length) && !project.brand) {
    status('Nothing to save yet — add clips or a brand.md first', true);
    return;
  }
  const r = await window.freecut.saveProject(projectJson(), saveAs ? null : projectPath);
  if (!r) return;
  if (r.error) { status(`Save failed: ${r.error}`, true); return; }
  projectPath = r.path;
  status(`Saved ${projectPath}`);
}

async function openProjectDialog() {
  const r = await window.freecut.openProject();
  if (!r) return;
  if (r.error) { status(`Open failed: ${r.error}`, true); return; }
  let data;
  try {
    data = JSON.parse(r.text);
  } catch {
    status('That project file is not valid JSON', true);
    return;
  }
  const p = sanitizeLoadedProject(data);
  if (!p) { status('That file is not a FreeCut project', true); return; }
  applyLoadedProject(p, r.path);
}

function newProject() {
  const hasWork = project.tracks.some((t) => t.clips.length) || project.brand;
  if (hasWork && !confirm('Start a new project? Unsaved changes will be lost.')) return;
  const blank = sanitizeLoadedProject({
    name: 'Untitled project',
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
  });
  applyLoadedProject(blank, null);
  window.freecut.clearAutosave();
  lastAutosaveText = '';
  status('New project');
}

function renameProject() {
  const name = prompt('Project name', project.name);
  if (!name || !name.trim()) return;
  pushHistory();
  project.name = name.trim();
  $('projectName').textContent = project.name;
  status('Project renamed');
}

// Autosave to userData every 15s when the project changed. The file is
// restored silently on next launch; New project clears it.
setInterval(() => {
  if (!project.tracks.some((t) => t.clips.length) && !project.brand) return;
  const text = projectJson();
  if (text === lastAutosaveText) return;
  lastAutosaveText = text;
  window.freecut.writeAutosave(text).catch(() => { /* best effort */ });
}, 15000);

function setSelection(sel) {
  selection = sel;
  timeline.refreshSelectionClasses();
  if (sel) openDock('clip');
  else renderInspector();
}

function addToTimeline(mediaId) {
  const m = project.media[mediaId];
  if (!m) return;
  pushHistory();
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
    effects: [],
  };
  track.clips.push(clip);
  setSelection({ trackId: track.id, clipId: clip.id });
  afterEdit();
  status(`Added ${m.name} to ${track.name}`);
}

// ---------- media library ----------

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
    c.width = 192;
    c.height = 108;
    const ctx = c.getContext('2d');
    ctx.drawImage(el, 0, 0, 192, 108);
    m._thumb = c.toDataURL('image/jpeg', 0.72);
    renderBin();
  } catch { /* thumbnails are optional */ } finally {
    el.src = '';
  }
}

async function importPaths(paths) {
  const fresh = paths.filter((p) => !Object.values(project.media).some((m) => m.path === p));
  if (!fresh.length) { status('Those files are already imported'); return; }
  status(`Importing ${fresh.length} file(s)…`);
  const results = await window.freecut.probeMedia(fresh);
  pushHistory();
  let added = 0;
  for (const r of results) {
    if (!r.ok) { status(`Could not read ${r.path.split(/[\\/]/).pop()}: ${r.error}`, true); continue; }
    const id = M.uid('m');
    project.media[id] = r.facts;
    makeThumb(id);
    added += 1;
  }
  renderBin();
  if (added) status(`Imported ${added} file(s) — double-click a tile to add it`);
}

function mediaTile(id, m) {
  const item = document.createElement('div');
  item.className = 'bin-item';
  item.dataset.media = id;
  const dur = m.duration > 0.1 ? M.formatTime(m.duration) : '—';
  const sub = m.hasVideo ? `${dur} · ${m.width}x${m.height}` : `${dur} · audio`;
  item.innerHTML = (
    `<div class="bin-thumb">${m._thumb ? `<img src="${m._thumb}" alt="">` : (m.hasVideo ? '▶' : '♪')}</div>` +
    `<div class="bin-name"></div><div class="bin-sub">${sub}</div>`
  );
  item.querySelector('.bin-name').textContent = m.name;
  item.title = `${m.path}\nDouble-click to add to the timeline`;
  item.addEventListener('dblclick', () => addToTimeline(id));
  return item;
}

function renderBin() {
  const ids = Object.keys(project.media);
  $('binHint').style.display = ids.length ? 'none' : '';

  const bin = $('binList');
  bin.innerHTML = '';
  for (const id of ids) bin.appendChild(mediaTile(id, project.media[id]));

  const audioIds = ids.filter((id) => project.media[id].hasAudio && !project.media[id].hasVideo);
  $('audioHint').style.display = audioIds.length ? 'none' : '';
  const audio = $('audioList');
  audio.innerHTML = '';
  for (const id of audioIds) audio.appendChild(mediaTile(id, project.media[id]));
}

// ---------- docks (inspector + AI) ----------

function openDock(tab) {
  dockTab = tab || dockTab;
  $('dock').hidden = false;
  $('dockClipTab').classList.toggle('active', dockTab === 'clip');
  $('dockAiTab').classList.toggle('active', dockTab === 'ai');
  $('dockClip').hidden = dockTab !== 'clip';
  $('dockAi').hidden = dockTab !== 'ai';
  if (dockTab === 'clip') renderInspector();
  else renderAi();
}

function closeDock() {
  $('dock').hidden = true;
  $('railAi').classList.remove('active');
  const visible = [...document.querySelectorAll('.lib-tab')].find((s) => !s.hidden);
  if (visible) {
    const b = document.querySelector(`#railNav .rail-item[data-tab="${visible.dataset.lib}"]`);
    if (b) b.classList.add('active');
  }
}

// ---------- inspector ----------

function renderInspector() {
  const body = $('dockClip');
  body.innerHTML = '';
  const sel = selection ? M.findSelection(project, selection) : null;
  if (!sel) {
    const p = document.createElement('p');
    p.className = 'hint';
    p.textContent = 'Select a clip on the timeline to edit it here.';
    body.appendChild(p);
    return;
  }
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
      ta.addEventListener('change', () => pushHistory());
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
      sel2.addEventListener('change', () => { pushHistory(); clip.preset = sel2.value; player.dirty = true; });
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
        pushHistory();
        clip.fontSize = M.clamp(Number(size.value) || 48, 12, 200);
        size.value = clip.fontSize;
        player.dirty = true;
      });
      const color = document.createElement('input');
      color.type = 'color';
      color.value = clip.color || '#ffffff';
      color.title = 'Text color';
      color.addEventListener('change', () => { pushHistory(); clip.color = color.value; player.dirty = true; });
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
    timing.textContent = `timeline ${M.formatTime(clip.start)} → ${M.formatTime(clip.start + clip.duration)} · source offset ${(clip.offset || 0).toFixed(2)}s`;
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
          pushHistory();
          clip[key] = cb.checked;
          timeline.render();
          player.dirty = true;
        });
        lab.appendChild(cb);
        lab.appendChild(document.createTextNode(key === 'fadeIn' ? ' Fade in (from black)' : ' Fade out (to black)'));
        wrap.appendChild(lab);
      }
      body.appendChild(wrap);

      if (clip.effects && clip.effects.length) {
        const fx = document.createElement('div');
        fx.className = 'info-line';
        fx.textContent = `Effects: ${clip.effects.map((id) => (effectById(id) || {}).name || id).join(', ')}`;
        body.appendChild(fx);
      }
    }
  }

  const del = document.createElement('button');
  del.className = 'mini-btn danger';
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

// ---------- edits ----------

function addTextAt(t, text, opts = {}) {
  const track = project.tracks.find((t2) => t2.kind === 'text');
  if (!track) return null;
  const style = project.brandMode ? brandTextStyle(project.brand) : null;
  const clip = {
    id: M.uid(),
    text: text || 'Your text here',
    start: Math.max(0, t),
    duration: opts.duration || 4,
    preset: opts.preset || 'bottom-center',
    fontSize: opts.fontSize || 48,
    color: opts.color || (style ? style.color : '#ffffff'),
  };
  track.clips.push(clip);
  return clip;
}

function addText() {
  pushHistory();
  const clip = addTextAt(player.time, 'Your text here');
  if (!clip) return;
  setSelection({ trackId: 't1', clipId: clip.id });
  afterEdit();
  const ta = $('dockClip').querySelector('textarea');
  if (ta) { ta.focus(); ta.select(); }
}

function splitAtPlayhead() {
  splitAtTime(player.time);
}

function splitAtTime(ph) {
  const targets = selection
    ? [M.findSelection(project, selection)].filter(Boolean)
    : project.tracks.flatMap((track) => track.clips.map((clip) => ({ track, clip })));
  const hits = targets.filter(({ clip }) => ph > clip.start + 0.05 && ph < clip.start + clip.duration - 0.05);
  if (!hits.length) { status('Move the playhead inside a clip to split', true); return 0; }
  pushHistory();
  for (const { track, clip } of hits) {
    const cut = ph - clip.start;
    const right = { ...clip, id: M.uid(), start: ph, duration: clip.duration - cut };
    if (typeof clip.offset === 'number') right.offset = clip.offset + cut;
    clip.duration = cut;
    track.clips.splice(track.clips.indexOf(clip) + 1, 0, right);
    setSelection({ trackId: track.id, clipId: right.id });
  }
  afterEdit();
  status('Split at playhead');
  return hits.length;
}

function deleteClip() {
  const sel = selection ? M.findSelection(project, selection) : null;
  if (!sel) { status('Select a clip to delete', true); return; }
  pushHistory();
  sel.track.clips.splice(sel.track.clips.indexOf(sel.clip), 1);
  selection = null;
  afterEdit();
  status('Clip deleted');
}

function addTextFromPreset(preset) {
  pushHistory();
  const clip = addTextAt(player.time, preset.text, preset);
  if (!clip) return;
  setSelection({ trackId: 't1', clipId: clip.id });
  afterEdit();
}

// ---------- effects ----------

function applyEffectToClip(clip, effectId) {
  if (!clip || !clip.mediaId) return false;
  if (!Array.isArray(clip.effects)) clip.effects = [];
  const i = clip.effects.indexOf(effectId);
  if (i >= 0) clip.effects.splice(i, 1);
  else clip.effects.push(effectId);
  return i < 0;
}

function applyEffectToSelection(effectId) {
  const sel = selection ? M.findSelection(project, selection) : null;
  if (!sel) { status('Select a video clip first, then click an effect', true); return; }
  if (sel.track.kind === 'text') { status('Effects apply to video clips', true); return; }
  pushHistory();
  const added = applyEffectToClip(sel.clip, effectId);
  timeline.render();
  player.dirty = true;
  renderInspector();
  const fx = effectById(effectId);
  status(`${added ? 'Applied' : 'Removed'} ${fx ? fx.name : effectId}`);
}

function renderEffects() {
  const chips = $('fxChips');
  chips.innerHTML = '';
  for (const cat of EFFECT_CATEGORIES) {
    const b = document.createElement('button');
    b.className = `chip${cat === fxCategory ? ' active' : ''}`;
    b.textContent = cat;
    b.addEventListener('click', () => { fxCategory = cat; renderEffects(); });
    chips.appendChild(b);
  }

  const q = fxQuery.trim().toLowerCase();
  const list = EFFECTS.filter((e) =>
    (fxCategory === 'all' || e.cat === fxCategory) &&
    (!q || e.name.toLowerCase().includes(q) || e.cat.includes(q)));

  const t = $('fxTrending');
  const f = $('fxForYou');
  t.innerHTML = '';
  f.innerHTML = '';
  list.slice(0, 6).forEach((e) => t.appendChild(effectTile(e)));
  list.slice(6).forEach((e) => f.appendChild(effectTile(e)));
  f.closest('.lib-section').hidden = list.length <= 6;
  if (!list.length) {
    t.innerHTML = '<p class="hint">No effects match that search.</p>';
  }
}

function effectTile(e) {
  const b = document.createElement('button');
  b.className = 'fx-tile';
  b.title = `Apply ${e.name}`;
  b.innerHTML = `<div class="fx-art" style="background:${e.art}"><span class="fx-tag">${e.cat}</span></div><div class="fx-name"></div>`;
  b.querySelector('.fx-name').textContent = e.name;
  b.addEventListener('click', () => applyEffectToSelection(e.id));
  return b;
}

// ---------- text / transition presets ----------

const TEXT_PRESETS = [
  { name: 'Title', text: 'YOUR TITLE', preset: 'center', fontSize: 76 },
  { name: 'Subtitle', text: 'A short subtitle goes here', preset: 'bottom-center', fontSize: 42 },
  { name: 'Lower third', text: 'Name\nRole', preset: 'bottom-left', fontSize: 36 },
  { name: 'Caption', text: 'Caption text', preset: 'bottom-center', fontSize: 32 },
];

function renderTextPresets() {
  const grid = $('textPresets');
  grid.innerHTML = '';
  for (const p of TEXT_PRESETS) {
    const b = document.createElement('button');
    b.className = 'preset-card';
    b.innerHTML = `<div class="p-preview${p.name === 'Caption' ? ' small' : ''}">${p.name === 'Lower third' ? 'NAME<br>ROLE' : p.text}</div><div class="p-name">${p.name}</div>`;
    b.addEventListener('click', () => addTextFromPreset(p));
    grid.appendChild(b);
  }
}

const TRANSITIONS = [
  { name: 'Fade in', art: '◢', apply: (c) => { c.fadeIn = true; } },
  { name: 'Fade out', art: '◣', apply: (c) => { c.fadeOut = true; } },
  { name: 'Fade both', art: '◇', apply: (c) => { c.fadeIn = true; c.fadeOut = true; } },
  { name: 'None', art: '—', apply: (c) => { c.fadeIn = false; c.fadeOut = false; } },
];

function renderTransitions() {
  const grid = $('transitionPresets');
  grid.innerHTML = '';
  for (const t of TRANSITIONS) {
    const b = document.createElement('button');
    b.className = 'preset-card';
    b.innerHTML = `<div class="p-preview">${t.art}</div><div class="p-name">${t.name}</div>`;
    b.addEventListener('click', () => {
      const sel = selection ? M.findSelection(project, selection) : null;
      if (!sel || sel.track.kind !== 'video') { status('Select a video clip first', true); return; }
      pushHistory();
      t.apply(sel.clip);
      timeline.render();
      player.dirty = true;
      renderInspector();
      status(`${t.name} applied`);
    });
    grid.appendChild(b);
  }
}

// ---------- brand kit ----------

function renderBrand() {
  const brand = project.brand;
  $('brandEmpty').hidden = Boolean(brand);
  $('brandCard').hidden = !brand;
  $('textBrandHint').textContent = brand
    ? `New titles use ${brand.name}'s palette and tone.`
    : 'Load a brand.md in the Brand tab and new titles use your palette automatically.';
  $('captionBrandHint').textContent = brand
    ? `Captions use ${brand.name}'s palette.`
    : 'Captions inherit your brand palette when available.';

  if (!brand) {
    $('aiBrandChip').textContent = 'No brand.md loaded';
    $('aiBrandChip').classList.remove('on');
    return;
  }

  $('brandName').textContent = brand.name;
  const pal = $('brandPalette');
  pal.innerHTML = '';
  for (const hex of brand.palette) {
    const s = document.createElement('div');
    s.className = 'swatch';
    s.style.background = hex;
    s.title = `${hex} — click to copy`;
    s.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(hex);
        status(`Copied ${hex}`);
      } catch {
        status(hex);
      }
    });
    pal.appendChild(s);
  }
  $('brandFonts').innerHTML = brand.fonts.length ? `<b>Fonts:</b> ${escapeText(brand.fonts.join(', '))}` : '';
  $('brandFonts').hidden = !brand.fonts.length;
  const meta = [brand.tone ? `<b>Tone:</b> ${escapeText(brand.tone)}` : '', brand.tagline ? `<b>Tagline:</b> ${escapeText(brand.tagline)}` : '', brand.cta ? `<b>CTA:</b> ${escapeText(brand.cta)}` : ''].filter(Boolean);
  $('brandTone').innerHTML = meta.join('<br>');
  $('brandTone').hidden = !meta.length;
  $('brandMode').checked = Boolean(project.brandMode);

  $('aiBrandChip').textContent = `Brand: ${brand.name} · ${brand.palette.length} colors`;
  $('aiBrandChip').classList.add('on');
}

function setBrandFromData(data) {
  if (!data || !data.text) return;
  pushHistory();
  project.brand = parseBrand(data.text, data.path);
  project.brandMode = true;
  renderBrand();
  renderInspector();
  status(`Brand kit loaded: ${project.brand.name}`);
}

async function importBrandDialog() {
  const data = await window.freecut.importBrand();
  if (data) setBrandFromData(data);
}

// ---------- AI dock ----------

const AI_SYSTEM_HEADER = [
  'You are FreeCut, a video editing assistant. You can only act through JSON operations.',
  'Reply with ONE JSON object and nothing else: {"message": string, "ops": [ ... ]}.',
  'Allowed ops:',
  '{"op":"setAspect","value":"16:9"|"9:16"|"1:1"}',
  '{"op":"trimTo","seconds":number}',
  '{"op":"addText","text":string,"start":number,"duration":number,"preset":"top-left"|"top-center"|"top-right"|"center-left"|"center"|"center-right"|"bottom-left"|"bottom-center"|"bottom-right","color":"#rrggbb"}',
  '{"op":"applyEffect","effect":"punch"|"shake"|"bw"|"retro"|"cool"|"warm"|"blur"|"pop"|"vignette","target":"selected"|"all"}',
  '{"op":"fade","mode":"in"|"out"|"both","target":"selected"|"all"}',
  '{"op":"deleteSelected"}',
  '{"op":"splitAt","time":number}',
  '{"op":"rename","name":string}',
  'Use the brand guide for colors, tone and copy when one is provided. Keep messages short.',
].join('\n');

function projectSummary() {
  const trackBits = project.tracks.map((t) => `${t.name}(${t.kind}): ${t.clips.length} clips`);
  const sel = selection ? M.findSelection(project, selection) : null;
  const selBit = sel ? `Selected: ${sel.track.kind} clip at ${M.formatTime(sel.clip.start)} for ${sel.clip.duration.toFixed(1)}s` : 'Nothing selected.';
  return [
    `Project "${project.name}", ${project.width}x${project.height}, ${project.fps}fps, duration ${M.formatTime(M.projectDuration(project))}.`,
    `Tracks: ${trackBits.join('; ')}.`,
    selBit,
    brandSummary(project.brand),
  ].join('\n');
}

function aiSay(role, text) {
  const log = $('aiLog');
  const el = document.createElement('div');
  el.className = `msg ${role}`;
  el.textContent = text;
  log.appendChild(el);
  log.scrollTop = log.scrollHeight;
  return el;
}

function seedAi() {
  if (aiSeeded) return;
  aiSeeded = true;
  aiSay('ai', 'I can edit locally — try “make this 9:16”, “trim to 30 seconds”, “add a title”, “apply black and white” or “fade both”.');
  aiSay('sys', 'Local engine: no key required. Free-form chat uses your model from Settings.');
}

function renderAi() {
  seedAi();
  renderAiQuick();
  updateAiFoot();
}

function renderAiQuick() {
  const quick = $('aiQuick');
  if (quick.childElementCount) return;
  const actions = [
    'Make this 9:16',
    'Trim to 30 seconds',
    'Add a title',
    'Apply black and white',
    'Fade both',
  ];
  for (const text of actions) {
    const b = document.createElement('button');
    b.className = 'chip';
    b.textContent = text;
    b.addEventListener('click', () => sendAi(text));
    quick.appendChild(b);
  }
}

async function updateAiFoot() {
  try {
    const s = await window.freecut.getSettings();
    $('aiFoot').textContent = s.hasKey
      ? `Model: ${s.model || 'configured'} · local commands still run free`
      : 'Local engine · add a model key in Settings for free-form chat';
  } catch {
    $('aiFoot').textContent = 'Local engine · settings unavailable';
  }
}

function localInterpret(text) {
  const t = text.toLowerCase();
  const ops = [];
  let message = '';
  let aspectApplied = false;

  if (/(9:16|vertical|reel|tiktok|shorts|portrait)/.test(t)) {
    ops.push({ op: 'setAspect', value: '9:16' });
    message = 'Switched the canvas to vertical 9:16.';
    aspectApplied = true;
  } else if (/(1:1|square)/.test(t)) {
    ops.push({ op: 'setAspect', value: '1:1' });
    message = 'Switched the canvas to square 1:1.';
    aspectApplied = true;
  } else if (/(16:9|horizontal|youtube|landscape)/.test(t)) {
    ops.push({ op: 'setAspect', value: '16:9' });
    message = 'Switched the canvas to widescreen 16:9.';
    aspectApplied = true;
  }

  const trim = aspectApplied ? null : t.match(/(?:trim|cut|shorten|make (?:it|this))\D{0,12}(\d+(?:\.\d+)?)\s*(?:s|sec|seconds?)?/);
  if (trim && !/add|title|text/.test(t)) {
    ops.push({ op: 'trimTo', seconds: Number(trim[1]) });
    message = `Trimmed the timeline to ${trim[1]} seconds.`;
  }

  if (/(b&w|black\s*(and|&)\s*white|grayscale|monochrome)/.test(t)) {
    ops.push({ op: 'applyEffect', effect: 'bw', target: 'selected' });
    message = 'Applied Black & White to the selected clip.';
  } else if (/vintage|retro/.test(t)) {
    ops.push({ op: 'applyEffect', effect: 'retro', target: 'selected' });
    message = 'Applied Retro Film to the selected clip.';
  } else if (/vignette/.test(t)) {
    ops.push({ op: 'applyEffect', effect: 'vignette', target: 'selected' });
    message = 'Applied Vignette to the selected clip.';
  }

  if (/fade/.test(t)) {
    const mode = /fade\s*(?:in|both)/.test(t) && /fade\s*(?:out|both)/.test(t) ? 'both'
      : /fade\s*out/.test(t) ? 'out'
        : /fade\s*in/.test(t) ? 'in' : 'both';
    ops.push({ op: 'fade', mode, target: 'selected' });
    message = `Applied fade ${mode === 'both' ? 'in and out' : mode}.`;
  }

  const textMatch = text.match(/(?:add|insert|create)\s+(?:a\s+)?(?:title|text|caption)\s*(?:saying|that says|with|:)?\s*["“']?(.+?)["”']?$/i);
  if (textMatch && textMatch[1] && !/^(a|an|the)?\s*$/.test(textMatch[1])) {
    ops.push({ op: 'addText', text: textMatch[1].trim(), start: player.time, duration: 4 });
    message = 'Added your text at the playhead.';
  } else if (/(title|caption|lower third|text)/.test(t) && /add|insert|create|make/.test(t) && !trim) {
    ops.push({ op: 'addText', text: 'Your title here', start: player.time, duration: 4 });
    message = 'Added a text clip at the playhead — edit it in the Clip tab.';
  }

  if (/split/.test(t)) {
    ops.push({ op: 'splitAt', time: player.time });
    message = 'Split clips at the playhead.';
  }

  if (!ops.length) return null;
  return { message, ops };
}

function normalizeAspect(value) {
  const v = String(value || '').replace(/\s/g, '');
  if (v === '9:16' || v === 'vertical') return { width: 1080, height: 1920 };
  if (v === '1:1' || v === 'square') return { width: 1080, height: 1080 };
  return { width: 1280, height: 720 };
}

function applyOps(ops) {
  if (!Array.isArray(ops) || !ops.length) return 0;
  pushHistory();
  let applied = 0;
  for (const op of ops) {
    if (!op || typeof op !== 'object') continue;
    try {
      switch (op.op) {
        case 'setAspect': {
          const dims = normalizeAspect(op.value);
          project.width = dims.width;
          project.height = dims.height;
          player.dirty = true;
          applied += 1;
          break;
        }
        case 'trimTo': {
          const seconds = Math.max(0.2, Number(op.seconds) || 0);
          if (!seconds) break;
          for (const track of project.tracks) {
            track.clips = track.clips.filter((c) => c.start < seconds);
            for (const c of track.clips) {
              if (c.start + c.duration > seconds) c.duration = Math.max(0.1, seconds - c.start);
            }
          }
          if (projectDurationSafe() < player.time) player.seek(projectDurationSafe());
          applied += 1;
          break;
        }
        case 'addText': {
          const clip = addTextAt(Number(op.start) || player.time, String(op.text || 'Text'), {
            duration: Number(op.duration) || 4,
            preset: op.preset || 'bottom-center',
            color: op.color || undefined,
            fontSize: Number(op.fontSize) || undefined,
          });
          if (clip) { applied += 1; selection = { trackId: 't1', clipId: clip.id }; }
          break;
        }
        case 'applyEffect': {
          const id = String(op.effect || '');
          if (!effectById(id)) break;
          const targets = op.target === 'all'
            ? project.tracks.flatMap((tr) => tr.clips.filter((c) => tr.kind === 'video').map((c) => c))
            : (selection ? [M.findSelection(project, selection)?.clip].filter(Boolean) : []);
          if (!targets.length) break;
          for (const c of targets) {
            if (!Array.isArray(c.effects)) c.effects = [];
            if (!c.effects.includes(id)) c.effects.push(id);
            applied += 1;
          }
          break;
        }
        case 'fade': {
          const targets = op.target === 'all'
            ? project.tracks.flatMap((tr) => tr.clips.filter((c) => tr.kind === 'video'))
            : (selection ? [M.findSelection(project, selection)?.clip].filter(Boolean) : []);
          if (!targets.length) break;
          const mode = op.mode === 'in' ? 'in' : op.mode === 'out' ? 'out' : 'both';
          for (const c of targets) {
            if (mode !== 'out') c.fadeIn = true;
            if (mode !== 'in') c.fadeOut = true;
            applied += 1;
          }
          break;
        }
        case 'deleteSelected': {
          const sel = selection ? M.findSelection(project, selection) : null;
          if (!sel) break;
          sel.track.clips.splice(sel.track.clips.indexOf(sel.clip), 1);
          selection = null;
          applied += 1;
          break;
        }
        case 'splitAt': {
          const n = splitAtTime(Number(op.time) || player.time);
          applied += n ? 1 : 0;
          break;
        }
        case 'rename': {
          const name = String(op.name || '').trim();
          if (!name) break;
          project.name = name;
          $('projectName').textContent = name;
          applied += 1;
          break;
        }
        default:
          break;
      }
    } catch { /* skip invalid op */ }
  }
  if (applied) {
    timeline.render();
    renderInspector();
    updateEmpty();
    player.dirty = true;
    updateTimecode(player.time);
  }
  return applied;
}

function projectDurationSafe() { return M.projectDuration(project); }

function parsePlan(content) {
  try {
    let s = String(content || '').trim();
    s = s.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start >= 0 && end > start) s = s.slice(start, end + 1);
    const j = JSON.parse(s);
    return { message: typeof j.message === 'string' ? j.message : '', ops: Array.isArray(j.ops) ? j.ops : [] };
  } catch {
    return null;
  }
}

async function sendAi(text) {
  const t = String(text || '').trim();
  if (!t || aiBusy) return;
  $('aiInput').value = '';
  aiSay('user', t);

  const local = localInterpret(t);
  if (local) {
    const n = applyOps(local.ops);
    aiSay('ai', n ? local.message : 'I could not apply that — select a clip first.');
    return;
  }

  const settings = await window.freecut.getSettings();
  if (!settings.hasKey) {
    aiSay('ai', 'I can do local edits: “make this 9:16”, “trim to 30 seconds”, “add a title”, “apply black and white”, “fade both”. Connect a model in Settings for free-form requests.');
    return;
  }

  aiBusy = true;
  $('btnAiSend').disabled = true;
  const thinking = aiSay('sys', 'Thinking…');
  try {
    const brandGuide = project.brand && project.brand.raw
      ? `\n\nBRAND GUIDE (brand.md)\n${project.brand.raw.slice(0, 12000)}`
      : '';
    const messages = [
      { role: 'system', content: `${AI_SYSTEM_HEADER}\n\nPROJECT\n${projectSummary()}${brandGuide}` },
      ...buildAiContext(),
    ];
    const r = await window.freecut.aiChat({ messages });
    thinking.remove();
    if (!r.ok) {
      aiSay('ai', `Model error: ${r.error}`);
      return;
    }
    const plan = parsePlan(r.content);
    if (!plan) {
      aiSay('ai', String(r.content || '').slice(0, 2000));
      return;
    }
    if (plan.message) aiSay('ai', plan.message);
    if (plan.ops.length) {
      const n = applyOps(plan.ops);
      aiSay('sys', `Applied ${n} edit(s)`);
    }
  } catch (err) {
    thinking.remove();
    aiSay('ai', `Request failed: ${(err && err.message) || err}`);
  } finally {
    aiBusy = false;
    $('btnAiSend').disabled = false;
  }
}

function buildAiContext() {
  // aiMessages is not stored; rebuild from the log so the model sees history.
  const out = [];
  for (const el of $('aiLog').querySelectorAll('.msg.user, .msg.ai')) {
    out.push({ role: el.classList.contains('user') ? 'user' : 'assistant', content: el.textContent });
  }
  return out;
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

// ---------- settings ----------

async function openSettings() {
  $('settingsModal').hidden = false;
  try {
    const s = await window.freecut.getSettings();
    $('setEndpoint').value = s.endpoint || '';
    $('setModel').value = s.model || '';
    $('keyState').textContent = s.hasKey
      ? (s.encrypted ? 'A key is saved, encrypted by the OS.' : 'A key is saved without OS encryption (no keychain available).')
      : 'No key saved — local commands only.';
  } catch { /* ignore */ }
  try {
    const info = await window.freecut.ffmpegInfo();
    $('ffmpegPaths').textContent = info.ok ? `${info.ffmpeg}\n${info.ffprobe}` : info.error;
  } catch {
    $('ffmpegPaths').textContent = 'FFmpeg not found';
  }
}

async function saveSettings() {
  const payload = {
    endpoint: $('setEndpoint').value.trim(),
    model: $('setModel').value.trim(),
    key: $('setKey').value,
  };
  await window.freecut.saveSettings(payload);
  $('setKey').value = '';
  $('settingsModal').hidden = true;
  status('Settings saved');
  updateAiFoot();
}

// ---------- tabs / wiring ----------

const libTabs = document.querySelectorAll('.lib-tab');

function setTab(tab) {
  for (const b of document.querySelectorAll('#railNav .rail-item[data-tab]')) {
    b.classList.toggle('active', b.dataset.tab === tab);
  }
  for (const s of libTabs) s.hidden = s.dataset.lib !== tab;
  if (tab === 'effects') renderEffects();
  if (tab === 'brand') renderBrand();
}

for (const b of document.querySelectorAll('#railNav .rail-item[data-tab]')) {
  b.addEventListener('click', () => setTab(b.dataset.tab));
}

$('railAi').addEventListener('click', () => {
  document.querySelectorAll('#railNav .rail-item').forEach((el) => el.classList.remove('active'));
  $('railAi').classList.add('active');
  openDock('ai');
});
$('railSettings').addEventListener('click', openSettings);

$('dockClipTab').addEventListener('click', () => openDock('clip'));
$('dockAiTab').addEventListener('click', () => openDock('ai'));
$('dockClose').addEventListener('click', closeDock);

document.querySelectorAll('.rail-item').forEach((el) => {
  el.addEventListener('click', () => {
    if (el.dataset.tab) $('railAi').classList.remove('active');
  });
});

$('btnImport').addEventListener('click', importClick);
$('btnImportAudio').addEventListener('click', importClick);

async function importClick() {
  const paths = await window.freecut.importMedia();
  if (paths.length) importPaths(paths);
}

$('btnBrandImport').addEventListener('click', importBrandDialog);
$('btnBrandRemove').addEventListener('click', () => {
  pushHistory();
  project.brand = null;
  project.brandMode = false;
  renderBrand();
  status('Brand kit removed');
});
$('brandMode').addEventListener('change', (e) => {
  project.brandMode = e.target.checked;
  status(project.brandMode ? 'Brand mode on — new text uses the palette' : 'Brand mode off');
});
$('btnAddCaption').addEventListener('click', () => {
  pushHistory();
  const style = brandTextStyle(project.brand);
  const clip = addTextAt(player.time, 'Caption text', { preset: 'bottom-center', fontSize: 32, color: style ? style.color : '#ffffff' });
  if (!clip) return;
  setSelection({ trackId: 't1', clipId: clip.id });
  afterEdit();
  status('Caption added at playhead');
});

$('fxSearch').addEventListener('input', (e) => { fxQuery = e.target.value; renderEffects(); });

$('btnAddText').addEventListener('click', addText);
$('btnExport').addEventListener('click', startExport);
$('btnSplit').addEventListener('click', splitAtPlayhead);
$('btnDelete').addEventListener('click', deleteClip);
$('btnUndo').addEventListener('click', undo);
$('btnRedo').addEventListener('click', redo);

$('btnPlay').addEventListener('click', () => { player.toggle(); updateTimecode(player.time); });

$('btnMute').addEventListener('click', () => {
  const next = !player.muted;
  player.setMuted(next);
  $('btnMute').textContent = next ? '🔇' : '🔊';
});
$('volume').addEventListener('input', (e) => player.setVolume(Number(e.target.value)));

$('btnProject').addEventListener('click', (e) => {
  e.stopPropagation();
  $('projectMenu').hidden = !$('projectMenu').hidden;
});

document.addEventListener('click', (e) => {
  if (!$('projectMenu').hidden && !e.target.closest('.project-menu')) {
    $('projectMenu').hidden = true;
  }
});

$('projectMenu').addEventListener('click', (e) => {
  const cmd = e.target.closest('button')?.dataset.cmd;
  if (!cmd) return;
  $('projectMenu').hidden = true;
  if (cmd === 'new') newProject();
  else if (cmd === 'open') openProjectDialog();
  else if (cmd === 'save') saveProject(false);
  else if (cmd === 'saveas') saveProject(true);
  else if (cmd === 'rename') renameProject();
});

$('zoomSelect').addEventListener('change', (e) => {
  timeline.setZoom(Number(e.target.value));
});

$('btnAiSend').addEventListener('click', () => sendAi($('aiInput').value));
$('aiInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendAi($('aiInput').value);
  }
});

$('settingsClose').addEventListener('click', () => { $('settingsModal').hidden = true; });
$('settingsSave').addEventListener('click', saveSettings);

window.addEventListener('keydown', (e) => {
  const tag = e.target.tagName;
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable;
  if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
    if (typing) return;
    e.preventDefault();
    if (e.shiftKey) redo(); else undo();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y')) {
    if (typing) return;
    e.preventDefault();
    redo();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
    e.preventDefault();
    saveProject(e.shiftKey);
    return;
  }
  if ((e.ctrlKey || e.metaKey) && (e.key === 'o' || e.key === 'O')) {
    e.preventDefault();
    openProjectDialog();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && (e.key === 'n' || e.key === 'N')) {
    e.preventDefault();
    newProject();
    return;
  }
  if (typing) return;
  if (e.code === 'Space') {
    e.preventDefault();
    player.toggle();
    updateTimecode(player.time);
  } else if (e.key === 's' || e.key === 'S') {
    splitAtPlayhead();
  } else if (e.key === 't' || e.key === 'T') {
    addText();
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

// drag & drop: .md/.txt become a brand kit, everything else is media
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  const files = Array.from(e.dataTransfer?.files || []);
  if (!files.length) return;
  const paths = files.map((f) => window.freecut.getPathForFile(f)).filter(Boolean);
  const brandPath = paths.find((p) => /\.(md|markdown|txt)$/i.test(p));
  if (brandPath) {
    const data = await window.freecut.readBrandFile(brandPath);
    if (data) setBrandFromData(data);
    return;
  }
  if (paths.length) importPaths(paths);
});

function escapeText(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ---------- boot ----------

renderBin();
renderEffects();
renderTextPresets();
renderTransitions();
renderBrand();
setTab('media');
pushHistory();
updateHistoryButtons();
afterEdit();
status('Ready — import media, or drop files onto this window');

(async function restoreAutosave() {
  try {
    const text = await window.freecut.readAutosave();
    if (!text) return;
    const p = sanitizeLoadedProject(JSON.parse(text));
    if (!p) return;
    if (!p.tracks.some((t) => t.clips.length) && !p.brand) return;
    applyLoadedProject(p, null);
  } catch { /* ignore corrupt autosave */ }
})();
