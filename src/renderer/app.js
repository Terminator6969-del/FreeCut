// FreeCut renderer entry: shell (rail, library, non-overlapping dock),
// timeline state, undo/redo, waveforms, effects, brand kit, AI commands, export.
import { Player, crossfadeDuration } from './player.js';
import { Timeline } from './timeline.js';
import * as M from './model.js';
import { EFFECTS, EFFECT_CATEGORIES, effectById } from './effects.js';
import { parseBrand, brandTextStyle, brandSummary } from './brand.js';
import { sanitizeLoadedProject, localInterpret } from './project.js';
import { splitClip, retimeClip, rippleDelete, closeGapBefore, gapBeforeClip, closeTrackGaps as compactTrack } from './editing.js';
import { createFilmstrips, waitForMedia } from './filmstrip.js';

const $ = (id) => document.getElementById(id);

if (window.freecut?.platform === 'win32') {
  document.body.classList.add('platform-win32');
}

const ASPECTS = {
  '16:9': { width: 1280, height: 720 },
  '9:16': { width: 1080, height: 1920 },
  '1:1': { width: 1080, height: 1080 },
  '4:5': { width: 1080, height: 1350 },
};

const PLAY_SVG = '<path d="M8 5.5v13l11-6.5z" fill="currentColor" stroke="none"/>';
const PAUSE_SVG = '<rect x="6.5" y="5.5" width="4" height="13" rx="1" fill="currentColor" stroke="none"/><rect x="13.5" y="5.5" width="4" height="13" rx="1" fill="currentColor" stroke="none"/>';
const VOL_ON_SVG = '<path d="M11 5L6.5 9H3.5v6h3L11 19z"/><path d="M15.5 8.5a4.5 4.5 0 010 7M18 6a8 8 0 010 12"/>';
const VOL_OFF_SVG = '<path d="M11 5L6.5 9H3.5v6h3L11 19z"/><path d="M16 9l5 6M21 9l-5 6"/>';

const project = {
  name: 'Untitled project',
  width: 1280,
  height: 720,
  fps: 30,
  media: {},
  brand: null,
  brandMode: false,
  tracks: [
    { id: 'v1', kind: 'video', name: 'Video 1', muted: false, clips: [] },
    { id: 'v2', kind: 'video', name: 'Video 2', muted: false, clips: [] },
    { id: 't1', kind: 'text', name: 'Text', hidden: false, clips: [] },
    { id: 'a1', kind: 'audio', name: 'Music', muted: false, clips: [] },
  ],
};

let selection = null;
let exporting = false;
let toastTimer = 0;
let fxCategory = 'all';
let fxQuery = '';
let mediaQuery = '';
let dockTab = 'clip';
let aiBusy = false;
let aiSeeded = false;
let projectPath = null;
let lastAutosaveText = '';

// ---------- modal prompt / confirm (Electron has no window.prompt) ----------

function openPromptModal({ title, label = '', value = '', message = '', okText = 'Save', input = true }) {
  return new Promise((resolve) => {
    $('promptTitle').textContent = title;
    $('promptInputWrap').hidden = !input;
    $('promptMessage').hidden = !message;
    $('promptMessage').textContent = message;
    $('promptOk').textContent = okText;
    if (input) {
      $('promptLabel').textContent = label;
      $('promptInput').value = value;
    }
    $('promptModal').hidden = false;
    if (input) {
      $('promptInput').focus();
      $('promptInput').select();
    } else {
      $('promptOk').focus();
    }

    const finish = (res) => {
      $('promptModal').hidden = true;
      $('promptOk').removeEventListener('click', onOk);
      $('promptCancel').removeEventListener('click', onCancel);
      $('promptClose').removeEventListener('click', onCancel);
      $('promptInput').removeEventListener('keydown', onKey);
      resolve(res);
    };
    const onOk = () => finish(input ? $('promptInput').value : true);
    const onCancel = () => finish(input ? null : false);
    const onKey = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); onOk(); }
      if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
    };

    $('promptOk').addEventListener('click', onOk);
    $('promptCancel').addEventListener('click', onCancel);
    $('promptClose').addEventListener('click', onCancel);
    $('promptInput').addEventListener('keydown', onKey);
  });
}

// ---------- undo / redo ----------

let history = [];
let histIndex = -1;
let restoring = false;

function snapshot() {
  const media = {};
  for (const [id, m] of Object.entries(project.media)) {
    const { _thumb, _peaks, _missing, ...rest } = m;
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
  // Callers capture the pre-edit state. Refresh after the synchronous edit
  // so even a first edit can be undone and a pending edit can be redone.
  queueMicrotask(updateHistoryButtons);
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
    const cache = {};
    for (const [id, m] of Object.entries(project.media)) {
      cache[id] = { path: m.path, _thumb: m._thumb, _peaks: m._peaks, _missing: m._missing };
    }
    project.name = p.name;
    project.width = p.width;
    project.height = p.height;
    project.fps = p.fps;
    project.brand = p.brand;
    project.brandMode = p.brandMode;
    project.media = p.media;
    project.tracks = p.tracks;
    for (const [id, c] of Object.entries(cache)) {
      if (project.media[id]?.path === c.path) {
        if (c._thumb) project.media[id]._thumb = c._thumb;
        if (c._peaks) project.media[id]._peaks = c._peaks;
        if (c._missing) project.media[id]._missing = c._missing;
      }
    }
    if (selection && !M.findSelection(project, selection)) selection = null;
    $('projectName').textContent = project.name;
    syncAspectButtons();
    player.dirty = true;
    timeline.render();
    renderBin();
    renderInspector();
    renderEffects();
    renderTransitions();
    renderBrand();
    updateEmpty();
    if (player.time > player.duration) player.seek(player.duration);
    updateTimecode(player.time);
    refreshLoadedMedia();
  } finally {
    restoring = false;
  }
}

function undo() {
  if (history[histIndex] !== snapshot()) pushHistory();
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
  const changed = histIndex >= 0 && history[histIndex] !== snapshot();
  $('btnUndo').disabled = histIndex <= 0 && !changed;
  $('btnRedo').disabled = changed || histIndex >= history.length - 1;
}

// ---------- player + timeline ----------

const player = new Player($('preview'), () => project);
let thumbnailRender = 0;
function refreshThumbnails() {
  if (thumbnailRender) return;
  thumbnailRender = requestAnimationFrame(() => {
    thumbnailRender = 0;
    // Redrawing clips during a pointer drag would destroy pointer capture.
    if (!timeline.drag && !timeline.scrubbing && !timeline.grabScrub) timeline.render();
    else refreshThumbnails();
  });
}
const filmstrips = createFilmstrips(refreshThumbnails);

const timeline = new Timeline({
  headers: $('trackHeaders'),
  scroll: $('timelineScroll'),
  inner: $('timelineInner'),
  ruler: $('ruler'),
  lanes: $('lanes'),
  playhead: $('playhead'),
  snapLine: $('snapLine'),
  getProject: () => project,
  getSelection: () => selection,
  getTime: () => player.time,
  getFilmstrip: (clip, media) => filmstrips.get(clip, media),
  onRender: () => filmstrips.prune(project),
  onSelect: (sel) => setSelection(sel),
  onDeselect: () => setSelection(null),
  onMoveTrack: (sel) => { selection = sel; renderInspector(); },
  onBeforeEdit: () => pushHistory(),
  onChange: afterEdit,
  onScrub: (t) => { player.seek(t); },
  onZoomChange: (pps) => syncZoomControls(pps),
  onDropMedia: (mediaId, trackId, atTime) => addToTimeline(mediaId, trackId, atTime),
  onToggleTrackMute: (trackId) => toggleTrackMute(trackId),
  onContextMenu: (e, sel) => openClipMenu(e, sel),
  markDirty: () => { player.dirty = true; },
});

player.onTick = (t) => {
  updateTimecode(t);
  timeline.setPlayhead(t, player.playing);
};

// ---------- helpers ----------

function status(msg, isError = false) {
  const el = $('toast');
  if (!el) return;
  if (!msg) { el.hidden = true; return; }
  el.textContent = msg;
  el.classList.toggle('error', isError);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; el.classList.remove('error'); }, isError ? 6000 : 3800);
}

function updateTimecode(t) {
  $('timecode').innerHTML = `<b>${M.formatTime(t)}</b><em>|</em>${M.formatTime(M.projectDuration(project))}`;
  $('playIcon').innerHTML = player.playing ? PAUSE_SVG : PLAY_SVG;
}

function updateEmpty() {
  const has = project.tracks.some((t) => t.clips.length > 0);
  $('previewEmpty').style.display = has ? 'none' : '';
}

function syncZoomControls(pps) {
  $('zoomRange').value = String(pps);
  $('zoomLabel').textContent = `${Math.round((pps / 40) * 100)}%`;
}

function syncAspectButtons() {
  const key = Object.entries(ASPECTS).find(([, d]) => d.width === project.width && d.height === project.height)?.[0] || '';
  for (const b of document.querySelectorAll('#aspectGroup .aspect-btn')) {
    b.classList.toggle('active', b.dataset.aspect === key);
  }
}

function afterEdit() {
  if (player.time > player.duration) player.seek(player.duration);
  updateHistoryButtons();
  timeline.render();
  renderInspector();
  renderEffects();
  renderTransitions();
  updateEmpty();
  player.dirty = true;
  updateTimecode(player.time);
  const sel = selection ? M.findSelection(project, selection) : null;
  $('btnFlip').classList.toggle('active', Boolean(sel && sel.clip.flipH));
}

function toggleTrackMute(trackId) {
  const track = project.tracks.find((t) => t.id === trackId);
  if (!track) return;
  pushHistory();
  if (track.kind === 'text') {
    track.hidden = !track.hidden;
    status(track.hidden ? `${track.name} hidden` : `${track.name} visible`);
  } else {
    track.muted = !track.muted;
    status(track.muted ? `${track.name} muted` : `${track.name} unmuted`);
  }
  player.dirty = true;
  player._syncVideos();
  timeline.render();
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
      hasImage: Boolean(m.hasImage),
      ...(m.sourcePath ? { sourcePath: m.sourcePath } : {}),
      ...(m.brandGraphic ? { brandGraphic: true } : {}),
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

async function checkMissingMedia({ restore = false } = {}) {
  const library = project.media;
  const entries = Object.entries(library).map(([id, m]) => ({ id, m, path: m.path }));
  if (!entries.length) return [];
  const map = await window.freecut.checkPaths(entries.map(({ path }) => path));
  const missing = [];
  let changed = false;
  for (const { id, m, path } of entries) {
    if (project.media !== library) return [];
    if (library[id] !== m || m.path !== path) continue;
    let isMissing = map[path] === false;
    if (isMissing && restore && m.sourcePath) {
      const r = await window.freecut.restoreSvg(m.sourcePath);
      if (project.media !== library) return [];
      if (library[id] !== m || m.path !== path) continue;
      if (r.ok) {
        Object.assign(m, r.facts);
        isMissing = false;
        changed = true;
      }
    }
    if (Boolean(m._missing) !== isMissing) changed = true;
    m._missing = isMissing;
    if (isMissing) missing.push(id);
  }
  if (changed) {
    renderBin();
    renderBrandGraphics();
    afterEdit();
  }
  return missing;
}

async function refreshLoadedMedia() {
  const library = project.media;
  let missing = [];
  try { missing = await checkMissingMedia({ restore: true }); } catch { /* preview can still attempt to open available media */ }
  if (project.media !== library) return;
  for (const [id, m] of Object.entries(library)) {
    if (m.hasVideo || m.hasImage) makeThumb(id);
    if (m.hasAudio) loadWaveform(id);
  }
  if (missing.length) status(`${missing.length} media file(s) missing — use Relink file in the media bin`, true);
}

async function relinkMedia(id) {
  const m = project.media[id];
  if (!m) return false;
  const r = await window.freecut.relinkMedia();
  if (!r || project.media[id] !== m) return false;
  if (!r.ok) { status(`Could not read file: ${r.error}`, true); return false; }
  const next = r.facts;
  if (m.hasImage !== Boolean(next.hasImage) || (m.hasVideo && !next.hasVideo) || (m.hasAudio && !next.hasAudio)) {
    status('Choose a replacement with the same media type and streams', true);
    return false;
  }
  pushHistory();
  delete m.sourcePath;
  Object.assign(m, next, { _missing: false, _thumb: '', _peaks: null });
  if (m.hasVideo || m.hasImage) makeThumb(id);
  if (m.hasAudio) loadWaveform(id);
  afterEdit();
  renderBin();
  renderBrandGraphics();
  status(`Relinked ${m.name}`);
  return true;
}

async function refreshRecentProjects() {
  try {
    const list = await window.freecut.getRecentProjects();
    const menuEl = $('recentProjectsMenu');
    const emptyEl = $('recentEmptyRow');
    if (menuEl) {
      if (!list || !list.length) {
        menuEl.innerHTML = '';
      } else {
        menuEl.innerHTML = '<div class="menu-subhead">Recent</div>' +
          list.map((p) => `<button data-recent="${escapeAttr(p)}" title="${escapeAttr(p)}">${escapeText(p.split(/[\\/]/).pop() || p)}</button>`).join('');
      }
    }
    if (emptyEl) {
      if (!list || !list.length) {
        emptyEl.hidden = true;
        emptyEl.innerHTML = '';
      } else {
        emptyEl.hidden = false;
        emptyEl.innerHTML = '<span class="recent-empty-label">Recent projects</span>' +
          list.map((p) => `<button class="recent-chip" data-recent="${escapeAttr(p)}" title="${escapeAttr(p)}">${escapeText(p.split(/[\\/]/).pop() || p)}</button>`).join('');
      }
    }
  } catch { /* ignore */ }
}

async function openRecentPath(filePath) {
  const r = await window.freecut.openProjectPath(filePath);
  if (!r || r.error) { status(r?.error || 'Could not open project', true); return; }
  let data;
  try { data = JSON.parse(r.text); } catch { status('Project file is not valid JSON', true); return; }
  const p = sanitizeLoadedProject(data);
  if (!p) { status('That file is not a FreeCut project', true); return; }
  applyLoadedProject(p, r.path);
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
  syncAspectButtons();
  renderBin();
  renderBrand();
  timeline.render();
  renderInspector();
  renderEffects();
  renderTransitions();
  updateEmpty();
  updateTimecode(0);
  pushHistory();
  updateHistoryButtons();
  lastAutosaveText = projectJson();
  refreshLoadedMedia();
  refreshRecentProjects();
  status(pathValue ? `Opened ${pathValue.split(/[\\/]/).pop()}` : `Restored “${project.name}”`);
}

async function saveProject(saveAs = false) {
  if (!project.tracks.some((t) => t.clips.length) && !project.brand && !Object.keys(project.media).length) {
    status('Nothing to save yet — import media or add a title first', true);
    return;
  }
  const r = await window.freecut.saveProject(projectJson(), saveAs ? null : projectPath);
  if (!r) return;
  if (r.error) { status(`Save failed: ${r.error}`, true); return; }
  projectPath = r.path;
  refreshRecentProjects();
  status(`Saved ${projectPath.split(/[\\/]/).pop()}`);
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

async function newProject() {
  const hasWork = project.tracks.some((t) => t.clips.length) || project.brand || Object.keys(project.media).length;
  if (hasWork) {
    const ok = await openPromptModal({
      title: 'Start a new project?',
      message: 'Any unsaved changes to the current timeline will be cleared.',
      okText: 'New project',
      input: false,
    });
    if (!ok) return;
  }
  const blank = sanitizeLoadedProject({
    name: 'Untitled project',
    width: 1280,
    height: 720,
    fps: 30,
    media: {},
    tracks: [
      { id: 'v1', kind: 'video', name: 'Video 1', muted: false, clips: [] },
      { id: 'v2', kind: 'video', name: 'Video 2', muted: false, clips: [] },
      { id: 't1', kind: 'text', name: 'Text', hidden: false, clips: [] },
      { id: 'a1', kind: 'audio', name: 'Music', muted: false, clips: [] },
    ],
  });
  applyLoadedProject(blank, null);
  window.freecut.clearAutosave();
  lastAutosaveText = '';
  status('New project ready');
}

async function renameProject() {
  const name = await openPromptModal({
    title: 'Rename project',
    label: 'Project name',
    value: project.name,
    okText: 'Rename',
    input: true,
  });
  if (!name || !name.trim()) return;
  pushHistory();
  project.name = name.trim();
  $('projectName').textContent = project.name;
  status(`Renamed to “${project.name}”`);
}

// Autosave every 15s
setInterval(() => {
  if (!project.tracks.some((t) => t.clips.length) && !project.brand && !Object.keys(project.media).length) return;
  const text = projectJson();
  if (text === lastAutosaveText) return;
  lastAutosaveText = text;
  window.freecut.writeAutosave(text).catch(() => { /* best effort */ });
}, 15000);

function setSelection(sel) {
  selection = sel;
  player.dirty = true;
  timeline.refreshSelectionClasses();
  renderEffects();
  renderTransitions();
  const found = sel ? M.findSelection(project, sel) : null;
  $('btnFlip').classList.toggle('active', Boolean(found && found.clip.flipH));
  if (sel) openDock('clip');
  else renderInspector();
}

function addToTimeline(mediaId, targetTrackId = null, atTime = null) {
  const m = project.media[mediaId];
  if (!m) return null;
  if (m._missing) { relinkMedia(mediaId); return null; }
  pushHistory();
  const dur = m.hasImage ? 4 : (m.duration > 0.1 ? m.duration : (m.hasVideo ? 5 : 3));
  let track = targetTrackId ? project.tracks.find((t) => t.id === targetTrackId) : null;
  if (track && ((track.kind === 'video' && !m.hasVideo && !m.hasImage) || (track.kind === 'audio' && !m.hasAudio) || track.kind === 'text')) {
    track = null;
  }
  if (!track) {
    const videos = project.tracks.filter((t) => t.kind === 'video');
    if (m.hasImage) track = videos.find((t) => t.id === 'v2') || videos[1] || videos[0];
    else track = m.hasVideo ? videos[0] : project.tracks.find((t) => t.kind === 'audio');
  }
  if (!track) return null;
  const clip = {
    id: M.uid(),
    mediaId,
    start: atTime !== null ? Math.max(0, atTime) : M.trackEnd(track),
    offset: 0,
    duration: dur,
    fadeIn: false,
    fadeOut: false,
    volume: 1,
    opacity: 1,
    speed: 1,
    px: 0.5,
    py: 0.5,
    scale: m.hasImage && track !== project.tracks.find((t) => t.kind === 'video') ? 0.5 : 1,
    effects: [],
  };
  track.clips.push(clip);
  setSelection({ trackId: track.id, clipId: clip.id });
  afterEdit();
  status(`Added ${m.name} to ${track.name}`);
  return clip;
}

// ---------- media library ----------

async function makeThumb(mediaId) {
  const m = project.media[mediaId];
  if (!m || (!m.hasVideo && !m.hasImage) || m._thumb || m._missing) return;
  const path = m.path;
  const el = m.hasImage ? new Image() : document.createElement('video');
  if (!m.hasImage) el.preload = 'auto';
  try {
    await waitForMedia(el, m.hasImage ? 'load' : 'loadeddata', () => { el.src = M.pathToFileUrl(path); });
    if (project.media[mediaId] !== m || path !== m.path) return;
    const c = document.createElement('canvas');
    c.width = 192;
    c.height = 108;
    const width = m.hasImage ? el.naturalWidth : el.videoWidth;
    const height = m.hasImage ? el.naturalHeight : el.videoHeight;
    const scale = Math.min(192 / width, 108 / height);
    const w = width * scale;
    const h = height * scale;
    c.getContext('2d').drawImage(el, (192 - w) / 2, (108 - h) / 2, w, h);
    m._thumb = c.toDataURL(m.hasImage ? 'image/png' : 'image/jpeg', 0.72);
    renderBin();
    if (m.brandGraphic) renderBrandGraphics();
    refreshThumbnails();
  } catch { /* thumbnails are optional */ } finally {
    el.removeAttribute('src');
    if (!m.hasImage) el.load();
  }
}

async function loadWaveform(mediaId) {
  const m = project.media[mediaId];
  if (!m || !m.hasAudio || m._peaks) return;
  try {
    const peaks = await window.freecut.waveform(m.path);
    if (project.media[mediaId] === m && Array.isArray(peaks) && peaks.length) {
      m._peaks = peaks;
      refreshThumbnails();
    }
  } catch { /* optional */ }
}

async function importPaths(paths, { brand = false, target = null } = {}) {
  const library = project.media;
  const existing = new Map(Object.entries(library).map(([id, m]) => [m.sourcePath || m.path, id]));
  const unique = [...new Set(paths)];
  const fresh = unique.filter((p) => !existing.has(p));
  if (fresh.length) status(`Importing ${fresh.length} file(s)…`);
  const results = fresh.length ? await window.freecut.probeMedia(fresh) : [];
  if (project.media !== library) return [];
  pushHistory();
  const imported = [];
  let error = '';
  for (const [index, r] of results.entries()) {
    if (!r.ok || (brand && !r.facts.hasImage)) {
      const name = fresh[index].split(/[\\/]/).pop();
      error = `Could not import ${name}: ${r.error || 'choose a still image'}`;
      continue;
    }
    const id = M.uid('m');
    existing.set(fresh[index], id);
    library[id] = r.facts;
    if (r.facts.hasVideo || r.facts.hasImage) makeThumb(id);
    if (r.facts.hasAudio) loadWaveform(id);
  }
  for (const path of unique) {
    const id = existing.get(path);
    if (!id || (brand && !library[id]?.hasImage)) continue;
    if (brand) library[id].brandGraphic = true;
    imported.push(id);
  }
  renderBin();
  if (brand) renderBrandGraphics();
  if (target) {
    let at = target.time;
    for (const id of imported) {
      const clip = addToTimeline(id, target.trackId, at);
      if (clip) at += clip.duration;
    }
  }
  if (error) status(error, true);
  else if (brand && imported.length) status(`Added ${imported.length} graphic(s) to the Brand Kit`);
  else if (fresh.length && !target) status(`Imported ${imported.length} file(s) — drag to timeline or click +`);
  else if (!target) status('Those files are already in your bin');
  return imported;
}

function mediaTile(id, m, brand = false) {
  const item = document.createElement('div');
  item.className = `bin-item${m._missing ? ' missing' : ''}`;
  item.dataset.media = id;
  item.draggable = !m._missing;
  const dur = m.hasImage ? 'IMG' : (m.duration > 0.1 ? M.formatTime(m.duration) : '—');
  const sub = m._missing ? 'Missing file' : ((m.hasVideo || m.hasImage) ? `${m.width}×${m.height}` : 'Audio track');
  item.innerHTML = (
    `<div class="bin-thumb">` +
      `${m._thumb ? `<img src="${m._thumb}" alt="">` : (m.hasVideo ? '▶' : '♪')}` +
      `${m._missing ? '<span class="bin-missing">Missing</span>' : ''}` +
      `<span class="bin-dur">${dur}</span>` +
      `<button class="bin-add" title="Add to timeline">+</button>` +
    `</div>` +
    `<div class="bin-name"></div><div class="bin-sub">${sub}</div>`
  );
  item.querySelector('.bin-name').textContent = m.name;
  const action = m._missing ? 'Relink file' : brand ? 'Add to Video 2 at playhead' : 'Add to timeline';
  const activate = () => m._missing ? relinkMedia(id) : brand ? addToTimeline(id, 'v2', player.time) : addToTimeline(id);
  item.title = `${m.sourcePath || m.path}\n${m._missing ? 'Double-click to relink' : 'Drag to timeline or double-click to add'}`;
  item.addEventListener('dblclick', activate);
  const button = item.querySelector('.bin-add');
  button.title = action;
  button.setAttribute('aria-label', `${action}: ${m.name}`);
  if (m._missing) button.textContent = '↗';
  button.addEventListener('click', (e) => { e.stopPropagation(); activate(); });
  item.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData('application/x-freecut-media', id);
    e.dataTransfer.effectAllowed = 'copy';
  });
  return item;
}

function renderBin() {
  const allIds = Object.keys(project.media);
  $('mediaSearchWrap').hidden = allIds.length < 3;
  const q = mediaQuery.trim().toLowerCase();
  const filteredIds = q
    ? allIds.filter((id) => project.media[id].name.toLowerCase().includes(q))
    : allIds;

  $('binHint').hidden = allIds.length > 0;
  const bin = $('binList');
  bin.innerHTML = '';
  for (const id of filteredIds) bin.appendChild(mediaTile(id, project.media[id]));

  const audioIds = allIds.filter((id) => project.media[id].hasAudio && !project.media[id].hasVideo);
  $('audioHint').hidden = audioIds.length > 0;
  const audio = $('audioList');
  audio.innerHTML = '';
  for (const id of audioIds) audio.appendChild(mediaTile(id, project.media[id]));
}

// ---------- docks (inspector + AI) ----------

function openDock(tab) {
  dockTab = tab || dockTab;
  $('dock').hidden = false;
  $('workspace').classList.add('with-dock');
  $('btnDockToggle').classList.add('active');
  $('dockClipTab').classList.toggle('active', dockTab === 'clip');
  $('dockAiTab').classList.toggle('active', dockTab === 'ai');
  $('dockClip').hidden = dockTab !== 'clip';
  $('dockAi').hidden = dockTab !== 'ai';
  if (dockTab === 'clip') {
    $('railAi').classList.remove('active');
    renderInspector();
  } else {
    renderAi();
  }
}

function closeDock() {
  $('dock').hidden = true;
  $('workspace').classList.remove('with-dock');
  $('btnDockToggle').classList.remove('active');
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
    const card = document.createElement('div');
    card.className = 'empty-card';
    card.innerHTML = '<div class="empty-title">No clip selected</div><p class="hint">Click any clip on the timeline to inspect timing, audio, opacity, effects, or text styling.</p>';
    body.appendChild(card);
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
        const el = timeline.lanes.querySelector(`.clip[data-clip="${clip.id}"] .clip-label span`);
        if (el) el.textContent = ta.value.split('\n')[0] || 'Text';
      });
      ta.addEventListener('focus', () => pushHistory());
      ta.addEventListener('input', updateHistoryButtons);
      return ta;
    }));
    body.appendChild(field('Position', () => {
      const row = document.createElement('div');
      row.className = 'row';
      const sel2 = document.createElement('select');
      for (const p of ['top-left', 'top-center', 'top-right', 'center-left', 'center', 'center-right', 'bottom-left', 'bottom-center', 'bottom-right']) {
        const o = document.createElement('option');
        o.value = p;
        o.textContent = p.replace(/-/g, ' ');
        if (p === (clip.preset || 'bottom-center')) o.selected = true;
        sel2.appendChild(o);
      }
      sel2.addEventListener('change', () => {
        pushHistory();
        clip.preset = sel2.value;
        delete clip.tx;
        delete clip.ty;
        player.dirty = true;
        renderInspector();
      });
      row.appendChild(sel2);
      if (typeof clip.tx === 'number') {
        const rst = document.createElement('button');
        rst.className = 'mini-btn';
        rst.style.flex = '0 0 auto';
        rst.textContent = 'Reset';
        rst.title = 'Snap back to preset';
        rst.addEventListener('click', () => {
          pushHistory();
          delete clip.tx;
          delete clip.ty;
          player.dirty = true;
          renderInspector();
        });
        row.appendChild(rst);
      }
      return row;
    }));
    body.appendChild(field('Size & color', () => {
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

    if (project.brand && project.brand.palette.length) {
      const palWrap = document.createElement('div');
      palWrap.className = 'field';
      palWrap.innerHTML = '<label>Brand palette</label>';
      const swRow = document.createElement('div');
      swRow.className = 'swatch-row';
      for (const hex of project.brand.palette.slice(0, 8)) {
        const sw = document.createElement('div');
        sw.className = 'swatch';
        sw.style.background = hex;
        sw.title = `Apply ${hex}`;
        sw.addEventListener('click', () => {
          pushHistory();
          clip.color = hex;
          player.dirty = true;
          renderInspector();
        });
        swRow.appendChild(sw);
      }
      palWrap.appendChild(swRow);
      body.appendChild(palWrap);
    }

    const boxLab = document.createElement('label');
    boxLab.className = 'check';
    const boxCb = document.createElement('input');
    boxCb.type = 'checkbox';
    boxCb.checked = Boolean(clip.bgBox);
    boxCb.addEventListener('change', () => {
      pushHistory();
      clip.bgBox = boxCb.checked;
      player.dirty = true;
    });
    boxLab.appendChild(boxCb);
    boxLab.appendChild(document.createTextNode(' Dark backdrop pill behind text'));
    body.appendChild(boxLab);
  } else {
    const m = project.media[clip.mediaId];
    const info = document.createElement('div');
    info.className = 'info-line';
    info.innerHTML = m
      ? `<b></b><br>${m.width ? `${m.width}×${m.height} · ` : ''}${m.hasImage ? 'Still image' : `${M.formatTime(m.duration)} source`}`
      : '<b>Missing media</b>';
    if (m) info.querySelector('b').textContent = m.name;
    body.appendChild(info);

    if (m && m._missing) {
      const relink = document.createElement('button');
      relink.className = 'mini-btn danger';
      relink.style.marginTop = '0';
      relink.style.marginBottom = '10px';
      relink.textContent = 'Relink missing file…';
      relink.addEventListener('click', () => relinkMedia(clip.mediaId));
      body.appendChild(relink);
    }

    const timing = document.createElement('div');
    timing.className = 'info-line';
    timing.textContent = `${M.formatTime(clip.start)} → ${M.formatTime(clip.start + clip.duration)} · offset ${(clip.offset || 0).toFixed(2)}s`;
    body.appendChild(timing);

    if (m && m.hasAudio && !m.hasImage) {
      const volPct = Math.round((clip.volume !== undefined ? clip.volume : 1) * 100);
      body.appendChild(sliderField('Clip volume', `${volPct}%`, 0, 200, 5, volPct, '%', (val, commit) => {
        if (commit) pushHistory();
        clip.volume = val / 100;
        player._syncVideos();
      }));
    }

    if (m && !m.hasImage) {
      const spd = Math.round((Number(clip.speed) || 1) * 100) / 100;
      body.appendChild(sliderField('Speed', `${spd}×`, 50, 200, 5, Math.round(spd * 100), '×', (val, commit) => {
        if (commit) pushHistory();
        retimeClip(clip, m, val / 100);
        if (player.time > player.duration) player.seek(player.duration);
        timeline.render();
        timing.textContent = `${M.formatTime(clip.start)} → ${M.formatTime(clip.start + clip.duration)} · offset ${(clip.offset || 0).toFixed(2)}s`;
        updateTimecode(player.time);
        player._syncVideos();
        player.dirty = true;
      }, (v) => `${(v / 100).toFixed(2).replace(/\.?0+$/, '')}×`, afterEdit));
    }

    if (track.kind === 'video') {
      const opPct = Math.round((clip.opacity !== undefined ? clip.opacity : 1) * 100);
      body.appendChild(sliderField('Opacity', `${opPct}%`, 10, 100, 5, opPct, '%', (val, commit) => {
        if (commit) pushHistory();
        clip.opacity = val / 100;
        player.dirty = true;
      }));

      const scPct = Math.round((typeof clip.scale === 'number' ? clip.scale : 1) * 100);
      body.appendChild(sliderField('Scale', `${scPct}%`, 10, 300, 1, scPct, '%', (val, commit) => {
        if (commit) pushHistory();
        clip.scale = val / 100;
        player.dirty = true;
      }));

      if ((typeof clip.px === 'number' && clip.px !== 0.5) || (typeof clip.py === 'number' && clip.py !== 0.5) || (typeof clip.scale === 'number' && clip.scale !== 1)) {
        const rst = document.createElement('button');
        rst.className = 'mini-btn';
        rst.style.marginBottom = '10px';
        rst.textContent = 'Reset position & scale';
        rst.addEventListener('click', () => {
          pushHistory();
          clip.px = 0.5;
          clip.py = 0.5;
          clip.scale = 1;
          afterEdit();
        });
        body.appendChild(rst);
      }

      const wrap = document.createElement('div');
      wrap.className = 'field';
      wrap.innerHTML = '<label>Fades & transform</label>';
      const dissolve = availableCrossfade(track, clip);
      const checks = [
        ['crossfade', dissolve ? ` Crossfade from previous clip (${Number(dissolve.toFixed(2))}s)` : ' Crossfade (no touching clip)'],
        ['fadeIn', ' Fade in from black (0.4s)'],
        ['fadeOut', ' Fade out to black (0.4s)'],
        ['flipH', ' Mirror horizontal'],
      ];
      for (const [key, text] of checks) {
        const lab = document.createElement('label');
        lab.className = 'check';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = Boolean(clip[key]);
        cb.disabled = key === 'crossfade' && !clip.crossfade && !dissolve;
        cb.addEventListener('change', () => {
          if (key === 'crossfade') { toggleCrossfade(track, clip); return; }
          pushHistory();
          clip[key] = cb.checked;
          afterEdit();
        });
        lab.appendChild(cb);
        lab.appendChild(document.createTextNode(text));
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

  const actions = document.createElement('div');
  actions.className = 'insp-actions';
  const dup = document.createElement('button');
  dup.className = 'mini-btn';
  dup.textContent = 'Duplicate';
  dup.addEventListener('click', duplicateSelectedClip);
  const del = document.createElement('button');
  del.className = 'mini-btn danger';
  del.textContent = 'Delete';
  del.addEventListener('click', deleteClip);
  actions.appendChild(dup);
  actions.appendChild(del);
  body.appendChild(actions);
}

function sliderField(labelText, valueText, min, max, step, val, unit, onUpdate, formatVal, onCommit) {
  const wrap = document.createElement('div');
  wrap.className = 'field';
  const lab = document.createElement('label');
  const txt = document.createElement('span');
  txt.textContent = labelText;
  const valEl = document.createElement('b');
  valEl.textContent = valueText;
  lab.appendChild(txt);
  lab.appendChild(valEl);
  const inp = document.createElement('input');
  inp.type = 'range';
  inp.min = String(min);
  inp.max = String(max);
  inp.step = String(step);
  inp.value = String(val);
  let pushed = false;
  inp.addEventListener('input', () => {
    const n = Number(inp.value);
    valEl.textContent = formatVal ? formatVal(n) : `${n}${unit}`;
    onUpdate(n, !pushed);
    pushed = true;
  });
  inp.addEventListener('change', () => { pushed = false; updateHistoryButtons(); onCommit?.(); });
  wrap.appendChild(lab);
  wrap.appendChild(inp);
  return wrap;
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
    bgBox: Boolean(opts.bgBox),
  };
  track.clips.push(clip);
  return clip;
}

function addText() {
  pushHistory();
  const clip = addTextAt(player.time, 'Your text here');
  if (!clip) return;
  setSelection({ trackId: project.tracks.find((track) => track.kind === 'text').id, clipId: clip.id });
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
    const right = splitClip(clip, project.media[clip.mediaId], ph, M.uid());
    track.clips.splice(track.clips.indexOf(clip) + 1, 0, right);
    setSelection({ trackId: track.id, clipId: right.id });
  }
  afterEdit();
  status('Split at playhead');
  return hits.length;
}

function duplicateSelectedClip() {
  const sel = selection ? M.findSelection(project, selection) : null;
  if (!sel) { status('Select a clip to duplicate', true); return; }
  pushHistory();
  const copy = {
    ...sel.clip,
    id: M.uid(),
    start: sel.clip.start + sel.clip.duration,
    effects: Array.isArray(sel.clip.effects) ? [...sel.clip.effects] : [],
  };
  sel.track.clips.push(copy);
  setSelection({ trackId: sel.track.id, clipId: copy.id });
  afterEdit();
  status('Clip duplicated');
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

function rippleDeleteClip() {
  const sel = selection ? M.findSelection(project, selection) : null;
  if (!sel) { status('Select a clip to ripple delete', true); return; }
  pushHistory();
  rippleDelete(sel.track, sel.clip);
  selection = null;
  afterEdit();
  status('Ripple deleted clip');
}

function closeTrackGaps(track) {
  if (!track) return;
  pushHistory();
  if (!compactTrack(track)) { status(`No gaps on ${track.name}`); return; }
  afterEdit();
  status(`Closed gaps on ${track.name}`);
}

function addTextFromPreset(preset) {
  pushHistory();
  const clip = addTextAt(player.time, preset.text, preset);
  if (!clip) return;
  setSelection({ trackId: project.tracks.find((track) => track.kind === 'text').id, clipId: clip.id });
  afterEdit();
}

// ---------- context menu ----------

function availableCrossfade(track, clip) {
  if (track.kind !== 'video' || track.hidden) return 0;
  const ordered = [...track.clips].sort((a, b) => a.start - b.start);
  return crossfadeDuration(ordered[ordered.indexOf(clip) - 1], clip, project.media);
}

function toggleCrossfade(track, clip) {
  if (!clip.crossfade && !availableCrossfade(track, clip)) {
    status('Snap this clip to the end of another clip on the same video track', true);
    return;
  }
  pushHistory();
  clip.crossfade = !clip.crossfade;
  afterEdit();
  status(clip.crossfade ? 'Crossfade added' : 'Crossfade removed');
}

function openClipMenu(e, sel) {
  const menu = $('clipMenu');
  const found = M.findSelection(project, sel);
  if (!found) return;
  const isVideo = found.track.kind === 'video';
  const isText = found.track.kind === 'text';
  const xf = menu.querySelector('[data-act="crossfade"]');
  xf.hidden = !isVideo;
  xf.disabled = !found.clip.crossfade && !availableCrossfade(found.track, found.clip);
  xf.textContent = found.clip.crossfade ? 'Remove crossfade' : 'Crossfade from previous clip';
  menu.querySelector('[data-act="fadeIn"]').hidden = !isVideo;
  menu.querySelector('[data-act="fadeOut"]').hidden = !isVideo;
  menu.querySelector('[data-act="flipH"]').hidden = !isVideo;
  menu.querySelector('[data-act="muteClip"]').hidden = isText;
  menu.querySelector('[data-act="closeGap"]').disabled = gapBeforeClip(found.track, found.clip) < 0.001;
  menu.hidden = false;
  const x = Math.min(window.innerWidth - 230, e.clientX);
  const y = Math.min(window.innerHeight - 300, e.clientY);
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
}

$('clipMenu').addEventListener('click', (e) => {
  const act = e.target.closest('button')?.dataset.act;
  if (!act) return;
  $('clipMenu').hidden = true;
  const sel = selection ? M.findSelection(project, selection) : null;
  if (!sel) return;
  if (act === 'duplicate') duplicateSelectedClip();
  else if (act === 'split') splitAtPlayhead();
  else if (act === 'closeGap') {
    pushHistory();
    if (closeGapBefore(sel.track, sel.clip)) { afterEdit(); status('Closed gap before clip'); }
  }
  else if (act === 'closeGaps') closeTrackGaps(sel.track);
  else if (act === 'rippleDelete') rippleDeleteClip();
  else if (act === 'delete') deleteClip();
  else if (act === 'crossfade') toggleCrossfade(sel.track, sel.clip);
  else if (act === 'fadeIn') { pushHistory(); sel.clip.fadeIn = !sel.clip.fadeIn; afterEdit(); }
  else if (act === 'fadeOut') { pushHistory(); sel.clip.fadeOut = !sel.clip.fadeOut; afterEdit(); }
  else if (act === 'flipH') { pushHistory(); sel.clip.flipH = !sel.clip.flipH; afterEdit(); }
  else if (act === 'muteClip') { pushHistory(); sel.clip.muted = !sel.clip.muted; player._syncVideos(); afterEdit(); }
});

// ---------- effects ----------

const FX_ICONS = {
  zoom: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4-4M11 8v6M8 11h6"/>',
  motion: '<path d="M4 12h4l2-5 4 10 2-5h4"/>',
  contrast: '<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 000 16z" fill="#ffffffcc" stroke="none"/>',
  film: '<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M8 5v14M16 5v14"/>',
  drop: '<path d="M12 3.5l5.5 6.5a7 7 0 11-11 0z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2"/>',
  blur: '<circle cx="12" cy="12" r="7" stroke-dasharray="3 3"/>',
  spark: '<path d="M12 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2z"/>',
  frame: '<rect x="4" y="5" width="16" height="14" rx="4"/>',
};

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
  if (sel.track.kind !== 'video') { status('Effects apply to video clips', true); return; }
  pushHistory();
  const added = applyEffectToClip(sel.clip, effectId);
  afterEdit();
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

  const sel = selection ? M.findSelection(project, selection) : null;
  const activeFx = new Set((sel && sel.clip.effects) || []);

  const q = fxQuery.trim().toLowerCase();
  const list = EFFECTS.filter((e) =>
    (fxCategory === 'all' || e.cat === fxCategory) &&
    (!q || e.name.toLowerCase().includes(q) || e.cat.includes(q)));

  const t = $('fxTrending');
  const f = $('fxForYou');
  t.innerHTML = '';
  f.innerHTML = '';
  const trending = list.filter((e) => e.group === 'trending');
  const foryou = list.filter((e) => e.group !== 'trending');
  if (q || fxCategory !== 'all') {
    list.forEach((e) => t.appendChild(effectTile(e, activeFx.has(e.id))));
    f.closest('.lib-section').hidden = true;
  } else {
    trending.forEach((e) => t.appendChild(effectTile(e, activeFx.has(e.id))));
    foryou.forEach((e) => f.appendChild(effectTile(e, activeFx.has(e.id))));
    f.closest('.lib-section').hidden = foryou.length === 0;
  }
  if (!list.length) {
    t.innerHTML = '<p class="hint">No effects match that search.</p>';
  }
}

function effectTile(e, isApplied) {
  const b = document.createElement('button');
  b.className = `fx-tile${isApplied ? ' applied' : ''}`;
  b.title = isApplied ? `Remove ${e.name}` : `Apply ${e.name}`;
  const glyph = FX_ICONS[e.glyph] || FX_ICONS.spark;
  b.innerHTML = (
    `<div class="fx-art" style="background:${e.art}">` +
      `<svg viewBox="0 0 24 24">${glyph}</svg>` +
      `${isApplied ? '<span class="fx-check">✓</span>' : ''}` +
      `<span class="fx-tag">${e.cat}</span>` +
    `</div><div class="fx-name"></div>`
  );
  b.querySelector('.fx-name').textContent = e.name;
  b.addEventListener('click', () => applyEffectToSelection(e.id));
  return b;
}

// ---------- text / transition presets ----------

const TEXT_PRESETS = [
  { name: 'Title', text: 'YOUR TITLE', preset: 'center', fontSize: 76 },
  { name: 'Subtitle', text: 'A short subtitle', preset: 'bottom-center', fontSize: 42 },
  { name: 'Lower third', text: 'Name\nRole', preset: 'bottom-left', fontSize: 36 },
  { name: 'Caption pill', text: 'Caption text', preset: 'bottom-center', fontSize: 32, bgBox: true },
];

function renderTextPresets() {
  const grid = $('textPresets');
  grid.innerHTML = '';
  for (const p of TEXT_PRESETS) {
    const b = document.createElement('button');
    b.className = 'preset-card';
    b.innerHTML = `<div class="p-preview${p.bgBox ? ' small' : ''}">${p.name === 'Lower third' ? 'NAME<br>ROLE' : p.text}</div><div class="p-name">${p.name}</div>`;
    b.addEventListener('click', () => addTextFromPreset(p));
    grid.appendChild(b);
  }
}

const TRANSITIONS = [
  { id: 'crossfade', name: 'Crossfade', art: '◐', isActive: (c) => Boolean(c.crossfade) },
  { name: 'Fade in', art: '◢', isActive: (c) => Boolean(c.fadeIn && !c.fadeOut), apply: (c) => { c.fadeIn = !c.fadeIn; } },
  { name: 'Fade out', art: '◣', isActive: (c) => Boolean(c.fadeOut && !c.fadeIn), apply: (c) => { c.fadeOut = !c.fadeOut; } },
  { name: 'Fade both', art: '◇', isActive: (c) => Boolean(c.fadeIn && c.fadeOut), apply: (c) => { c.fadeIn = true; c.fadeOut = true; } },
  { name: 'Mirror flip', art: '⇄', isActive: (c) => Boolean(c.flipH), apply: (c) => { c.flipH = !c.flipH; } },
  { name: 'Clear fades', art: '—', isActive: () => false, apply: (c) => { c.fadeIn = false; c.fadeOut = false; c.crossfade = false; } },
];

function renderTransitions() {
  const grid = $('transitionPresets');
  grid.innerHTML = '';
  const sel = selection ? M.findSelection(project, selection) : null;
  const clip = sel && sel.track.kind === 'video' ? sel.clip : null;
  for (const t of TRANSITIONS) {
    const b = document.createElement('button');
    b.className = `preset-card${clip && t.isActive(clip) ? ' active' : ''}`;
    b.innerHTML = `<div class="p-preview">${t.art}</div><div class="p-name">${t.name}</div>`;
    b.addEventListener('click', () => {
      if (!clip) { status('Select a video clip first', true); return; }
      if (t.id === 'crossfade') { toggleCrossfade(sel.track, clip); return; }
      pushHistory();
      t.apply(clip);
      afterEdit();
      status(`${t.name} updated`);
    });
    grid.appendChild(b);
  }
}

// ---------- brand kit ----------

function renderBrandGraphics() {
  const list = $('brandGraphics');
  list.replaceChildren(...Object.entries(project.media)
    .filter(([, m]) => m.hasImage && m.brandGraphic)
    .map(([id, m]) => mediaTile(id, m, true)));
}

function renderBrand() {
  renderBrandGraphics();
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
  '{"op":"setAspect","value":"16:9"|"9:16"|"1:1"|"4:5"}',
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

function normalizeAspect(value) {
  const v = String(value || '').replace(/\s/g, '');
  if (v === '9:16' || v === 'vertical') return ASPECTS['9:16'];
  if (v === '1:1' || v === 'square') return ASPECTS['1:1'];
  if (v === '4:5') return ASPECTS['4:5'];
  return ASPECTS['16:9'];
}

function setAspect(ratio) {
  const dims = normalizeAspect(ratio);
  if (project.width === dims.width && project.height === dims.height) return;
  pushHistory();
  project.width = dims.width;
  project.height = dims.height;
  syncAspectButtons();
  player.dirty = true;
  status(`Canvas set to ${ratio} (${dims.width}×${dims.height})`);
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
          syncAspectButtons();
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
          if (M.projectDuration(project) < player.time) player.seek(M.projectDuration(project));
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
            ? project.tracks.flatMap((tr) => tr.clips.filter((c) => tr.kind === 'video'))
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
  if (applied) afterEdit();
  return applied;
}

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

  const local = localInterpret(t, player.time);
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
  const out = [];
  for (const el of $('aiLog').querySelectorAll('.msg.user, .msg.ai')) {
    out.push({ role: el.classList.contains('user') ? 'user' : 'assistant', content: el.textContent });
  }
  return out;
}

// ---------- export ----------

let detectedHwEncoder = '';

async function openExportModal() {
  if (exporting) return;
  const hasClips = project.tracks.some((t) => t.clips.length > 0);
  if (!hasClips) { status('Nothing to export yet — add clips first', true); return; }
  const library = project.media;
  const used = new Set(project.tracks.flatMap((t) => t.clips.map((c) => c.mediaId)));
  let missing;
  try { missing = (await checkMissingMedia({ restore: true })).filter((id) => used.has(id)); }
  catch { status('Could not check source files before export', true); return; }
  if (project.media !== library) return;
  for (const id of missing) {
    const m = library[id];
    const relink = await openPromptModal({
      title: 'Relink file before export',
      message: `FreeCut can’t find ${m.name}. Choose its new location to continue.`,
      okText: 'Relink file…', input: false,
    });
    if (!relink || project.media !== library || !await relinkMedia(id)) return;
  }
  const fitFps = [...$('expFps').options].some((opt) => Number(opt.value) === project.fps);
  $('expFps').value = String(fitFps ? project.fps : 30);
  updateExportSummary();
  detectedHwEncoder = '';
  $('expHwWrap').hidden = true;
  $('exportModal').hidden = false;
  try {
    const info = await window.freecut.ffmpegInfo();
    detectedHwEncoder = (info && info.ok && info.hwEncoder) ? info.hwEncoder : '';
    $('expHwWrap').hidden = !detectedHwEncoder;
    if (detectedHwEncoder) {
      $('expHwLabel').textContent = `Hardware encode (faster · ${detectedHwEncoder})`;
    }
  } catch {
    $('expHwWrap').hidden = true;
  }
}

function updateExportSummary() {
  const fps = $('expFps').value;
  $('exportSummary').textContent = `${project.width} × ${project.height} · ${fps} fps · ${M.formatTime(M.projectDuration(project))} · H.264 + AAC`;
}

async function runExportFlow() {
  $('exportModal').hidden = true;
  if (exporting) return;
  const [crfStr, preset] = $('expQuality').value.split('|');
  const fps = Number($('expFps').value) || 30;
  const hwEncoder = (detectedHwEncoder && $('expHw').checked) ? detectedHwEncoder : '';
  const outPath = await window.freecut.chooseExportPath(project.name || 'freecut-export');
  if (!outPath) return;

  exporting = true;
  $('btnExport').disabled = true;
  $('btnReveal').hidden = true;
  $('exportProgress').hidden = false;
  $('exportPct').hidden = false;
  $('btnCancelExport').hidden = false;
  $('exportBar').style.width = '0%';
  $('exportPct').textContent = '0%';
  status('Exporting MP4…');

  try {
    const r = await window.freecut.runExport(project, outPath, (p) => {
      const pct = Math.round(p * 100);
      $('exportBar').style.width = `${pct}%`;
      $('exportPct').textContent = `${pct}%`;
    }, { crf: Number(crfStr), preset, fps, hwEncoder });
    if (r.ok) {
      $('exportBar').style.width = '100%';
      $('exportPct').textContent = '100%';
      status(`Exported ${r.outPath.split(/[\\/]/).pop()}`);
      const reveal = $('btnReveal');
      reveal.hidden = false;
      reveal.onclick = () => window.freecut.reveal(r.outPath);
    } else if (r.cancelled) {
      status('Export cancelled');
      $('exportProgress').hidden = true;
      $('exportPct').hidden = true;
    } else {
      const lines = String(r.error || '').trim().split('\n').filter(Boolean);
      console.error('Export failed:\n', r.error);
      status(`Export failed: ${lines[lines.length - 1] || 'unknown error'}`, true);
      $('exportProgress').hidden = true;
      $('exportPct').hidden = true;
    }
  } finally {
    exporting = false;
    $('btnExport').disabled = false;
    $('btnCancelExport').hidden = true;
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
  $('railAi').classList.remove('active');
  for (const s of libTabs) s.hidden = s.dataset.lib !== tab;
  if (tab === 'effects') renderEffects();
  if (tab === 'transitions') renderTransitions();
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
$('btnDockToggle').addEventListener('click', () => {
  if ($('dock').hidden) openDock('clip');
  else closeDock();
});

$('btnImport').addEventListener('click', importClick);
$('btnImportAudio').addEventListener('click', importClick);
$('btnEmptyImport').addEventListener('click', importClick);
$('btnEmptyText').addEventListener('click', addText);
$('btnEmptyOpen').addEventListener('click', openProjectDialog);

async function importClick() {
  const paths = await window.freecut.importMedia();
  if (paths.length) importPaths(paths);
}

$('mediaSearch').addEventListener('input', (e) => { mediaQuery = e.target.value; renderBin(); });

$('btnBrandImport').addEventListener('click', importBrandDialog);
$('btnBrandImages').addEventListener('click', async () => {
  const paths = await window.freecut.importImageFiles();
  if (paths.length) importPaths(paths, { brand: true });
});
$('btnBrandRemove').addEventListener('click', () => {
  pushHistory();
  project.brand = null;
  project.brandMode = false;
  renderBrand();
  renderInspector();
  status('Brand kit removed');
});
$('brandMode').addEventListener('change', (e) => {
  project.brandMode = e.target.checked;
  status(project.brandMode ? 'Brand mode on — new text uses the palette' : 'Brand mode off');
});
$('btnAddCaption').addEventListener('click', () => {
  pushHistory();
  const style = brandTextStyle(project.brand);
  const clip = addTextAt(player.time, 'Caption text', {
    preset: 'bottom-center',
    fontSize: 32,
    color: style ? style.color : '#ffffff',
    bgBox: true,
  });
  if (!clip) return;
  setSelection({ trackId: project.tracks.find((track) => track.kind === 'text').id, clipId: clip.id });
  afterEdit();
  status('Caption added at playhead');
});

$('fxSearch').addEventListener('input', (e) => { fxQuery = e.target.value; renderEffects(); });

for (const b of document.querySelectorAll('#aspectGroup .aspect-btn')) {
  b.addEventListener('click', () => setAspect(b.dataset.aspect));
}

$('btnSnap').addEventListener('click', () => {
  const next = !timeline.snapEnabled;
  timeline.setSnap(next);
  $('btnSnap').classList.toggle('active', next);
  status(next ? 'Snap enabled' : 'Snap disabled');
});

$('btnFlip').addEventListener('click', () => {
  const sel = selection ? M.findSelection(project, selection) : null;
  if (!sel || sel.track.kind !== 'video') { status('Select a video clip to mirror', true); return; }
  pushHistory();
  sel.clip.flipH = !sel.clip.flipH;
  afterEdit();
  status(sel.clip.flipH ? 'Mirrored horizontally' : 'Mirror removed');
});

$('btnFullscreen').addEventListener('click', () => {
  const wrap = $('previewWrap');
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else wrap.requestFullscreen?.().catch(() => {});
});

$('btnAddText').addEventListener('click', addText);
$('btnExport').addEventListener('click', openExportModal);
$('exportModalClose').addEventListener('click', () => { $('exportModal').hidden = true; });
$('expFps').addEventListener('change', updateExportSummary);
$('exportConfirm').addEventListener('click', runExportFlow);
$('btnCancelExport').addEventListener('click', () => window.freecut.cancelExport());

$('btnSplit').addEventListener('click', splitAtPlayhead);
$('btnDelete').addEventListener('click', deleteClip);
$('btnUndo').addEventListener('click', undo);
$('btnRedo').addEventListener('click', redo);

$('btnStepBack').addEventListener('click', () => player.seek(player.time - 1 / project.fps));
$('btnStepFwd').addEventListener('click', () => player.seek(player.time + 1 / project.fps));
$('btnPlay').addEventListener('click', () => { player.toggle(); updateTimecode(player.time); });

$('btnMute').addEventListener('click', () => {
  const next = !player.muted;
  player.setMuted(next);
  $('muteIcon').innerHTML = next ? VOL_OFF_SVG : VOL_ON_SVG;
});
$('volume').addEventListener('input', (e) => player.setVolume(Number(e.target.value)));

$('zoomRange').addEventListener('input', (e) => {
  const pps = Number(e.target.value);
  timeline.setZoom(pps);
  syncZoomControls(pps);
});

$('btnFitZoom').addEventListener('click', () => {
  const dur = Math.max(2, M.projectDuration(project));
  const avail = Math.max(300, $('timelineScroll').clientWidth - 60);
  const pps = M.clamp(Math.round(avail / dur), 10, 120);
  timeline.setZoom(pps);
  syncZoomControls(pps);
});

$('btnProject').addEventListener('click', (e) => {
  e.stopPropagation();
  $('projectMenu').hidden = !$('projectMenu').hidden;
});

document.addEventListener('click', (e) => {
  if (!$('projectMenu').hidden && !e.target.closest('.project-menu')) {
    $('projectMenu').hidden = true;
  }
  if (!$('clipMenu').hidden && !e.target.closest('#clipMenu')) {
    $('clipMenu').hidden = true;
  }
});

$('projectMenu').addEventListener('click', (e) => {
  const recent = e.target.closest('button')?.dataset.recent;
  if (recent) {
    $('projectMenu').hidden = true;
    openRecentPath(recent);
    return;
  }
  const cmd = e.target.closest('button')?.dataset.cmd;
  if (!cmd) return;
  $('projectMenu').hidden = true;
  if (cmd === 'new') newProject();
  else if (cmd === 'open') openProjectDialog();
  else if (cmd === 'save') saveProject(false);
  else if (cmd === 'saveas') saveProject(true);
  else if (cmd === 'rename') renameProject();
});

$('recentEmptyRow').addEventListener('click', (e) => {
  const recent = e.target.closest('button')?.dataset.recent;
  if (recent) openRecentPath(recent);
});

// ---------- interactive preview canvas (PiP + text drag/resize) ----------

const overlayCanvas = $('previewOverlay');
const overlayCtx = overlayCanvas.getContext('2d');
let canvasDrag = null;

function syncOverlayRect() {
  const prev = $('preview');
  const wrap = $('previewWrap');
  const pr = prev.getBoundingClientRect();
  const wr = wrap.getBoundingClientRect();
  const width = Math.min(prev.clientWidth, prev.clientHeight * project.width / project.height);
  const height = width * project.height / project.width;
  overlayCanvas.style.left = `${pr.left - wr.left + (pr.width - width) / 2}px`;
  overlayCanvas.style.top = `${pr.top - wr.top + (pr.height - height) / 2}px`;
  overlayCanvas.style.width = `${width}px`;
  overlayCanvas.style.height = `${height}px`;
  if (overlayCanvas.width !== Math.round(width) || overlayCanvas.height !== Math.round(height)) {
    overlayCanvas.width = Math.max(1, Math.round(width));
    overlayCanvas.height = Math.max(1, Math.round(height));
  }
}

function activeSelectedOverlayBox() {
  const sel = selection ? M.findSelection(project, selection) : null;
  if (!sel || sel.track.kind === 'audio' || sel.track.hidden || project.media[sel.clip.mediaId]?._missing) return null;
  const { track, clip } = sel;
  if (player.time < clip.start || player.time >= clip.start + clip.duration) return null;
  const box = player.getClipCanvasBox(track, clip);
  if (!box) return null;
  const sx = overlayCanvas.width / project.width;
  const sy = overlayCanvas.height / project.height;
  return {
    track,
    clip,
    rx: box.x * sx,
    ry: box.y * sy,
    rw: box.w * sx,
    rh: box.h * sy,
    sx,
    sy,
  };
}

function drawPreviewOverlay() {
  const hasClips = project.tracks.some((t) => t.clips.length > 0);
  overlayCanvas.style.pointerEvents = hasClips ? 'auto' : 'none';
  syncOverlayRect();
  overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
  if (!hasClips) return;

  const info = activeSelectedOverlayBox();
  if (!info) return;
  const { rx, ry, rw, rh } = info;
  overlayCtx.save();
  overlayCtx.strokeStyle = '#eef25c';
  overlayCtx.lineWidth = 1.5;
  overlayCtx.strokeRect(rx, ry, rw, rh);
  for (const [hx, hy] of [[rx, ry], [rx + rw, ry], [rx, ry + rh], [rx + rw, ry + rh]]) {
    overlayCtx.fillStyle = '#ffffff';
    overlayCtx.fillRect(hx - 4, hy - 4, 8, 8);
    overlayCtx.strokeRect(hx - 4, hy - 4, 8, 8);
  }
  overlayCtx.restore();
}

player.onRender = drawPreviewOverlay;
new ResizeObserver(() => drawPreviewOverlay()).observe($('previewWrap'));

function hitTestCanvasAt(nx, ny) {
  // Check text clips first (top layer), then overlay/video clips
  const t = player.time;
  for (const kind of ['text', 'video']) {
    const list = project.tracks.filter((tr) => tr.kind === kind && !tr.hidden).reverse();
    for (const track of list) {
      const ordered = kind === 'video' ? [...track.clips].sort((a, b) => a.start - b.start) : track.clips;
      for (let i = ordered.length - 1; i >= 0; i--) {
        const clip = ordered[i];
        if (t < clip.start || t >= clip.start + clip.duration || project.media[clip.mediaId]?._missing) continue;
        const box = player.getClipCanvasBox(track, clip);
        if (!box) continue;
        if (nx >= box.x && nx <= box.x + box.w && ny >= box.y && ny <= box.y + box.h) {
          return { track, clip, box };
        }
      }
    }
  }
  return null;
}

overlayCanvas.addEventListener('pointerdown', (e) => {
  const rect = overlayCanvas.getBoundingClientRect();
  const px = e.clientX - rect.left;
  const py = e.clientY - rect.top;
  if (e.button !== 0 || canvasDrag || !rect.width || !rect.height) return;
  let info = activeSelectedOverlayBox();
  if (info) {
    const corners = [
      [info.rx, info.ry],
      [info.rx + info.rw, info.ry],
      [info.rx, info.ry + info.rh],
      [info.rx + info.rw, info.ry + info.rh],
    ];
    const hitCorner = corners.some(([hx, hy]) => Math.hypot(px - hx, py - hy) <= 10);
    if (hitCorner) {
      overlayCanvas.setPointerCapture(e.pointerId);
      pushHistory();
      e.preventDefault();
      canvasDrag = {
        pointerId: e.pointerId,
        mode: 'scale',
        track: info.track,
        clip: info.clip,
        startX: px,
        startY: py,
        cx: info.rx + info.rw / 2,
        cy: info.ry + info.rh / 2,
        startDist: Math.max(12, Math.hypot(px - (info.rx + info.rw / 2), py - (info.ry + info.rh / 2))),
        origScale: typeof info.clip.scale === 'number' ? info.clip.scale : 1,
        origFontSize: info.clip.fontSize || 48,
      };
      return;
    }
  }

  const hit = hitTestCanvasAt((px / rect.width) * project.width, (py / rect.height) * project.height);
  if (!hit) { setSelection(null); return; }
  if (info?.clip !== hit.clip) {
    setSelection({ trackId: hit.track.id, clipId: hit.clip.id });
    drawPreviewOverlay();
    info = activeSelectedOverlayBox();
  }
  if (!info) return;
  overlayCanvas.setPointerCapture(e.pointerId);
  e.preventDefault();
  pushHistory();
  const isText = info.track.kind === 'text';
  const { clip } = info;
  canvasDrag = {
    pointerId: e.pointerId,
    mode: 'move',
    track: info.track,
    clip,
    startX: px,
    startY: py,
    origX: isText ? clip.tx ?? (hit.box.x + hit.box.w / 2) / project.width : clip.px ?? 0.5,
    origY: isText ? clip.ty ?? (hit.box.y + hit.box.h / 2) / project.height : clip.py ?? 0.5,
    w: rect.width,
    h: rect.height,
  };
});

overlayCanvas.addEventListener('pointermove', (e) => {
  if (!canvasDrag || canvasDrag.pointerId !== e.pointerId) return;
  const rect = overlayCanvas.getBoundingClientRect();
  const px = e.clientX - rect.left;
  const py = e.clientY - rect.top;
  const { clip, track } = canvasDrag;
  if (!canvasDrag.moved && Math.hypot(px - canvasDrag.startX, py - canvasDrag.startY) < 2) return;
  canvasDrag.moved = true;

  if (canvasDrag.mode === 'scale') {
    const dist = Math.max(10, Math.hypot(px - canvasDrag.cx, py - canvasDrag.cy));
    const ratio = dist / canvasDrag.startDist;
    if (track.kind === 'text') {
      clip.fontSize = Math.round(M.clamp(canvasDrag.origFontSize * ratio, 12, 200));
    } else {
      clip.scale = Math.round(M.clamp(canvasDrag.origScale * ratio, 0.1, 3) * 100) / 100;
    }
  } else {
    let nx = canvasDrag.origX + (px - canvasDrag.startX) / canvasDrag.w;
    let ny = canvasDrag.origY + (py - canvasDrag.startY) / canvasDrag.h;
    if (Math.abs(nx - 0.5) < 0.02) nx = 0.5;
    if (Math.abs(ny - 0.5) < 0.02) ny = 0.5;
    nx = M.clamp(nx, 0.05, 0.95);
    ny = M.clamp(ny, 0.05, 0.95);
    if (track.kind === 'text') {
      clip.tx = Math.round(nx * 1000) / 1000;
      clip.ty = Math.round(ny * 1000) / 1000;
    } else {
      clip.px = Math.round(nx * 1000) / 1000;
      clip.py = Math.round(ny * 1000) / 1000;
    }
  }
  player.dirty = true;
});

function finishCanvasDrag(e) {
  if (canvasDrag?.pointerId !== e.pointerId) return;
  const { moved } = canvasDrag;
  canvasDrag = null;
  if (moved) afterEdit();
}
overlayCanvas.addEventListener('pointerup', finishCanvasDrag);
overlayCanvas.addEventListener('pointercancel', finishCanvasDrag);
overlayCanvas.addEventListener('lostpointercapture', finishCanvasDrag);

$('btnAiSend').addEventListener('click', () => sendAi($('aiInput').value));
$('aiInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendAi($('aiInput').value);
  }
});

$('btnShortcuts').addEventListener('click', () => { $('shortcutsModal').hidden = false; });
$('shortcutsClose').addEventListener('click', () => { $('shortcutsModal').hidden = true; });
$('settingsClose').addEventListener('click', () => { $('settingsModal').hidden = true; });
$('settingsSave').addEventListener('click', saveSettings);

for (const modal of [$('settingsModal'), $('shortcutsModal'), $('exportModal')]) {
  modal.addEventListener('click', (e) => {
    if (e.target === modal) modal.hidden = true;
  });
}

window.addEventListener('keydown', (e) => {
  const tag = e.target.tagName;
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable;
  if (e.key === 'Escape') {
    $('projectMenu').hidden = true;
    $('clipMenu').hidden = true;
    $('settingsModal').hidden = true;
    $('shortcutsModal').hidden = true;
    $('exportModal').hidden = true;
    return;
  }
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
  if ((e.ctrlKey || e.metaKey) && (e.key === 'd' || e.key === 'D')) {
    if (typing) return;
    e.preventDefault();
    duplicateSelectedClip();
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
  } else if (e.key === 'f' || e.key === 'F') {
    $('btnFullscreen').click();
  } else if (e.key === '?') {
    $('shortcutsModal').hidden = !$('shortcutsModal').hidden;
  } else if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault();
    if (e.shiftKey) rippleDeleteClip();
    else deleteClip();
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

// external file drag & drop overlay
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  dragDepth += 1;
  $('dropOverlay').hidden = false;
});
window.addEventListener('dragleave', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) $('dropOverlay').hidden = true;
});
window.addEventListener('dragover', (e) => {
  if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
});
window.addEventListener('drop', async (e) => {
  dragDepth = 0;
  $('dropOverlay').hidden = true;
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault();
  const files = Array.from(e.dataTransfer.files);
  const paths = files.map((f) => window.freecut.getPathForFile(f)).filter(Boolean);
  const brandPath = paths.find((p) => /\.(md|markdown|txt)$/i.test(p));
  const mediaPaths = paths.filter((p) => !/\.(md|markdown|txt)$/i.test(p));
  const lane = e.target.closest('.lane[data-kind="video"]');
  const overlayTrack = project.tracks.filter((tr) => tr.kind === 'video')[1];
  const target = lane && overlayTrack?.id === lane.dataset.track
    ? { trackId: overlayTrack.id, time: timeline.timeAtClientX(e.clientX) }
    : null;
  const library = project.media;
  if (brandPath) {
    const data = await window.freecut.readBrandFile(brandPath);
    if (project.media !== library) return;
    if (data) setBrandFromData(data);
  }
  if (!mediaPaths.length) return;
  const stills = mediaPaths.filter((p) => /\.(png|jpe?g|webp|bmp|svg)$/i.test(p));
  const brand = Boolean(e.target.closest('[data-lib="brand"]') || brandPath);
  if ((brand || target) && stills.length) await importPaths(stills, { brand, target });
  if (project.media !== library) return;
  const remainder = brand || target ? mediaPaths.filter((p) => !stills.includes(p)) : mediaPaths;
  if (remainder.length) await importPaths(remainder);
});

function escapeText(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(s) {
  return escapeText(s).replace(/"/g, '&quot;');
}

// ---------- boot ----------

renderBin();
renderEffects();
renderTextPresets();
renderTransitions();
renderBrand();
syncAspectButtons();
syncZoomControls(40);
setTab('media');
pushHistory();
updateHistoryButtons();
afterEdit();
refreshRecentProjects();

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
