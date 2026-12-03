'use strict';
// Real Electron workflow: timeline, preview interaction, Brand Kit, recents and relinking.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, dialog } = require('electron');
const { resolveFfmpeg } = require('../src/main/ffmpeg.js');

const temp = fs.realpathSync(os.tmpdir());
const scratch = fs.mkdtempSync(path.join(temp, 'freecut-editor-test-'));
app.setPath('userData', path.join(scratch, 'profile'));
let openFiles = [];
let savePath = '';
dialog.showOpenDialog = async () => ({ canceled: !openFiles.length, filePaths: openFiles.splice(0) });
dialog.showSaveDialog = async () => ({ canceled: !savePath, filePath: savePath });
require('../src/main/main.js');

const A = path.join(scratch, 'source.mp4');
const B = path.join(scratch, 'replacement.mp4');
const logo = path.join(scratch, 'mark.svg');
const mainProject = path.join(scratch, 'workflow.freecut');
const brandProject = path.join(scratch, 'brand.freecut');

function fixture() {
  execFileSync(resolveFfmpeg(), ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=6',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', A], { windowsHide: true });
  fs.copyFileSync(A, B);
  fs.writeFileSync(logo, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 32"><rect width="64" height="32" fill="lime"/></svg>');
}

async function test() {
  fixture();
  await app.whenReady();
  const [win] = BrowserWindow.getAllWindows();
  const wc = win.webContents;
  if (wc.isLoading()) await once(wc, 'did-finish-load');
  const js = (expr) => wc.executeJavaScript(expr);
  const pause = (ms = 100) => new Promise((resolve) => setTimeout(resolve, ms));
  const q = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
  const click = (selector) => js(`${q(selector)}.click()`);
  async function until(expr, description) {
    const deadline = Date.now() + 7000;
    while (Date.now() < deadline) {
      const result = await js(expr);
      if (result) return result;
      await pause();
    }
    throw new Error(`Timed out: ${description}`);
  }
  async function save(to) {
    savePath = to;
    const saveAs = '[data-cmd="saveas"]';
    await js(`${q('#toast')}.textContent = ''`);
    await click(saveAs);
    await until(`document.querySelector('#toast').textContent === ${JSON.stringify('Saved ' + path.basename(to))}`, 'project saved');
    return JSON.parse(fs.readFileSync(to, 'utf8'));
  }
  wc.debugger.attach('1.3');
  async function dragCanvas(rx, ry, dx, dy) {
    const box = await js(`(() => {const b = document.querySelector('#previewOverlay').getBoundingClientRect(); return {x:b.left, y:b.top, w:b.width, h:b.height};})()`);
    const x = Math.round(box.x + rx * box.w), y = Math.round(box.y + ry * box.h);
    const mouse = (event) => wc.debugger.sendCommand('Input.dispatchMouseEvent', event);
    await mouse({ type: 'mouseMoved', x, y });
    await mouse({ type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await mouse({ type: 'mouseMoved', x: x + dx, y: y + dy, buttons: 1 });
    await mouse({ type: 'mouseReleased', x: x + dx, y: y + dy, button: 'left', buttons: 0, clickCount: 1 });
    await pause(100);
  }
  const clickKey = (key, extra = {}) => js(`window.dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify({key, ...extra})}))`);
  const menu = (clip) => js(`${q(clip)}.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:100,clientY:100}))`);
  const seek = async (time) => {
    await js(`(() => { const el = document.querySelector('#ruler'); const x = el.getBoundingClientRect().left + 8 + 40 * ${time}; el.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,clientX:x,button:0,pointerId:1})); window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,clientX:x,pointerId:1})); })()`);
    await pause();
  };

  const blank = { width: 640, height: 360, fps: 30, media: {}, tracks: [] };
  for (let i = 0; i < 6; i++) {
    const file = path.join(scratch, `recent-${i}.freecut`);
    await js(`window.freecut.saveProject(${JSON.stringify(JSON.stringify(blank))}, ${JSON.stringify(file)})`);
  }
  await click('[data-cmd="new"]');
  await until(`document.querySelectorAll('#recentEmptyRow .recent-chip').length === 5`, 'the empty card shows all five recent projects');

  const [probe] = await js(`window.freecut.probeMedia(${JSON.stringify([A])})`);
  assert.equal(probe.ok, true);
  const project = {
    ...blank, name: 'Workflow', media: { video: probe.facts },
    tracks: [
      { id: 'v1', kind: 'video', clips: [
        { id: 'first', mediaId: 'video', start: 0, duration: 2, offset: 1 },
        { id: 'second', mediaId: 'video', start: 4, duration: 2, offset: 3 },
      ] },
      { id: 'v2', kind: 'video', clips: [] }, { id: 't1', kind: 'text', clips: [] }, { id: 'a1', kind: 'audio', clips: [] },
    ],
  };
  fs.writeFileSync(mainProject, JSON.stringify(project));
  openFiles = [mainProject];
  await click('[data-cmd="open"]');
  await until(`${q('.clip[data-clip="first"] .thumb-bg:not(.thumb-single)')}?.style.backgroundImage`, 'timeline decodes a five-frame filmstrip');
  const firstStrip = await js(`${q('.clip[data-clip="first"] .thumb-bg')}.style.backgroundImage`);
  const secondStrip = await until(`${q('.clip[data-clip="second"] .thumb-bg:not(.thumb-single)')}?.style.backgroundImage`, 'second clip source range is sampled');
  assert.notEqual(firstStrip, secondStrip);

  await menu('.clip[data-clip="second"]');
  await click('[data-act="closeGap"]');
  assert.equal(await js(`${q('.clip[data-clip="second"]')}.style.left`), '80px');
  await clickKey('Delete', { shiftKey: true });
  assert.equal(await js(`document.querySelectorAll('.lane[data-track="v1"] .clip').length`), 1);
  await click('#btnUndo');
  assert.equal(await js(`document.querySelectorAll('.lane[data-track="v1"] .clip').length`), 2);
  await menu('.clip[data-clip="first"]');
  const speed = `Array.from(document.querySelectorAll('#dockClip input[type=range]')).find(i => i.previousElementSibling.firstChild.textContent === 'Speed')`;
  await js(`(() => { const el = ${speed}; el.value='200'; el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); })()`);
  await seek(0.5);
  await click('#btnSplit');
  let saved = await save(mainProject);
  const [left, right] = saved.tracks[0].clips;
  assert.equal(left.duration, 0.5);
  assert.equal(right.offset, 2, 'retimed split advances source by timeline delta × speed');

  await click('[data-tab="brand"]');
  openFiles = [logo];
  await click('#btnBrandImages');
  await until(`${q('#brandGraphics .bin-name')}?.textContent === 'mark.svg'`, 'SVG is imported into the Brand Kit');
  await click('#brandGraphics .bin-add');
  await until(`${q('.lane[data-track="v2"] .clip')}?.textContent.includes('mark.svg')`, 'brand + puts the graphic on Video 2');
  await dragCanvas(0.5, 0.5, 30, 20);
  saved = await save(mainProject);
  let graphic = saved.tracks[1].clips[0];
  assert.ok(graphic.px > 0.5 && graphic.py > 0.5, `preview drag should change graphic position: ${JSON.stringify(graphic)}`);
  const oldScale = graphic.scale;
  await dragCanvas(graphic.px + oldScale / 2, graphic.py + oldScale / 2, 18, 18);
  saved = await save(mainProject);
  graphic = saved.tracks[1].clips[0];
  assert.ok(graphic.scale > oldScale, `corner handle changes overlay scale: ${oldScale} → ${graphic.scale}; ${JSON.stringify(graphic)}`);
  assert.equal(saved.media[graphic.mediaId].sourcePath, logo);
  assert.equal(saved.media[graphic.mediaId].brandGraphic, true);

  await click('#btnAddText');
  await js(`(() => {const i=document.querySelector('#dockClip textarea'); i.value='Editor Test'; i.dispatchEvent(new Event('input',{bubbles:true})); i.blur();})()`);
  await dragCanvas(0.5, 0.78, -25, -17);
  saved = await save(mainProject);
  const title = saved.tracks[2].clips[0];
  assert.ok(title.tx < 0.5 && title.ty < 0.8, `preview drag should change title position: ${JSON.stringify(title)}`);
  assert.equal(title.text, 'Editor Test');

  fs.renameSync(A, path.join(scratch, 'source-moved.mp4'));
  openFiles = [mainProject];
  await click('[data-cmd="open"]');
  await until(`${q('#binList .bin-item.missing .bin-add')}?.title === 'Relink file'`, 'moved media is flagged and can be relinked from the bin');
  await click('#btnExport');
  await until(`!document.querySelector('#promptModal').hidden && document.querySelector('#promptTitle').textContent === 'Relink file before export'`, 'broken export is stopped by a relink prompt');
  openFiles = [B];
  await click('#promptOk');
  await until(`!document.querySelector('#exportModal').hidden`, 'successful relink resumes export');
  await click('#exportModalClose');
  saved = await save(mainProject);
  assert.equal(saved.media.video.path, B);
  assert.equal(saved.tracks[0].clips.length, 3);
  assert.equal(await js(`${q('#brandGraphics .bin-name')}.textContent`), 'mark.svg');
  await save(brandProject);
  assert.ok(fs.existsSync(brandProject));
  console.log('EDITOR TEST PASSED (filmstrips, ripple and undo, retimed split, Brand Kit, PiP/title drag, recents, relink)');
}

const watchdog = setTimeout(() => { console.error('Editor test timed out'); app.exit(1); }, 65000);
function finish(code, err) {
  clearTimeout(watchdog);
  if (err) console.error(err);
  for (const win of BrowserWindow.getAllWindows()) win.destroy();
  // The Electron profile itself may still be locked at process exit on Windows.
  assert.equal(path.dirname(scratch), temp);
  assert.match(path.basename(scratch), /^freecut-editor-test-/);
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* OS still holds profile files */ }
  app.exit(code);
}
test().then(() => finish(0), (err) => finish(1, err));
