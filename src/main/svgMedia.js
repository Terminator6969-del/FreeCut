'use strict';
// Convert SVG stills to PNG once, so preview and FFmpeg use the same pixels.
// Some FFmpeg builds (including the Windows bundle) only have an SVG demuxer.
const { app, BrowserWindow, session } = require('electron');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const MAX_SVG_BYTES = 8 * 1024 * 1024;
const MAX_DIMENSION = 4096;
const RENDER_TIMEOUT_MS = 10000;
const CACHE_DIR = 'svg-stills-v1';
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_DATA_URL = 'data:image/png;base64,';
const documentUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(
  '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:">',
);
let rasterSession;
let rasterQueue = Promise.resolve();
const pending = new Map();

function isSvgPath(file) {
  return typeof file === 'string' && /\.svg$/i.test(file);
}

function getRasterSession() {
  if (!rasterSession) {
    rasterSession = session.fromPartition('freecut-svg-raster');
    rasterSession.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
    rasterSession.setPermissionCheckHandler(() => false);
    rasterSession.webRequest.onBeforeRequest(({ url }, reply) => reply({ cancel: !url.startsWith('data:') }));
  }
  return rasterSession;
}

// This fixed function executes in an isolated, sandboxed Chromium renderer.
// The SVG stays in <img> mode (no scripts, navigation, or external subresources),
// never becoming the window's document or being inserted into its DOM.
async function drawSvg(base64, maxDimension) {
  const bytes = Uint8Array.fromBase64(base64);
  let encoding = 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
  const svg = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  if (/<!ENTITY\s/i.test(svg)) throw new Error('SVG entity declarations are not supported.');
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
  const root = doc.documentElement;
  const invalid = doc.getElementsByTagNameNS('http://www.mozilla.org/newlayout/xml/parsererror.xml', 'parsererror').length > 0;
  if (root.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg' || invalid) {
    throw new Error('The file is not valid SVG.');
  }

  const href = (node) => node.getAttribute('href') ?? node.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
  // Chromium does not load external URLs in image mode, but can paint a broken
  // image indicator. Drop those elements so unavailable resources stay transparent.
  for (const node of root.querySelectorAll('image, feImage')) {
    const url = href(node)?.trim();
    if (url && !/^(?:data:|#)/i.test(url)) node.remove();
  }
  const normalized = new TextEncoder().encode(new XMLSerializer().serializeToString(root));
  const image = new Image();
  image.src = 'data:image/svg+xml;base64,' + normalized.toBase64();
  await image.decode();
  let { naturalWidth: width, naturalHeight: height } = image;
  const viewBox = root.viewBox.baseVal;
  // Chromium's fallback intrinsic size is only 300×150. For a viewBox-only
  // image, use its native viewBox scale so large logos stay sharp.
  const relative = (value) => !value || /%$|^auto$/i.test(value.trim());
  if (relative(root.getAttribute('width')) && relative(root.getAttribute('height')) && viewBox.width > 0 && viewBox.height > 0) {
    width = viewBox.width;
    height = viewBox.height;
  }
  if (!(width > 0) || !(height > 0)) throw new Error('SVG has no drawable dimensions.');
  const scale = Math.min(1, maxDimension / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/png');
}

async function rasterize(bytes) {
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      session: getRasterSession(),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      devTools: false,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('SVG rasterization timed out.')), RENDER_TIMEOUT_MS);
    });
    const loadAndDraw = async () => {
      await win.loadURL(documentUrl);
      return win.webContents.executeJavaScript(`(${drawSvg})(${JSON.stringify(bytes.toString('base64'))}, ${MAX_DIMENSION})`);
    };
    const result = await Promise.race([loadAndDraw(), deadline]);
    if (typeof result !== 'string' || !result.startsWith(PNG_DATA_URL)) throw new Error('SVG rasterization did not produce a PNG.');
    return Buffer.from(result.slice(PNG_DATA_URL.length), 'base64');
  } finally {
    clearTimeout(timer);
    if (!win.isDestroyed()) win.destroy();
  }
}

async function readSvg(sourcePath) {
  const stat = await fs.stat(sourcePath);
  if (!stat.isFile() || stat.size < 1) throw new Error('Select a non-empty SVG file.');
  if (stat.size > MAX_SVG_BYTES) throw new Error('SVG files must be 8 MiB or smaller.');
  const file = await fs.open(sourcePath, 'r');
  try {
    const bytes = Buffer.alloc(stat.size);
    let position = 0;
    while (position < bytes.length) {
      const { bytesRead } = await file.read(bytes, position, bytes.length - position, position);
      if (!bytesRead) throw new Error('The SVG changed while it was being opened.');
      position += bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}

function pngSize(bytes) {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE) || bytes.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  return width > 0 && height > 0 && width <= MAX_DIMENSION && height <= MAX_DIMENSION ? { width, height } : null;
}

async function cachedPngSize(filePath) {
  try {
    const file = await fs.open(filePath, 'r');
    try {
      const head = Buffer.alloc(24);
      const { bytesRead } = await file.read(head);
      return pngSize(head.subarray(0, bytesRead));
    } finally {
      await file.close();
    }
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function ensurePng(filePath, bytes) {
  const cachedSize = await cachedPngSize(filePath);
  if (cachedSize) return cachedSize;
  const render = rasterQueue.then(() => rasterize(bytes));
  rasterQueue = render.then(() => {}, () => {});
  const png = await render;
  const size = pngSize(png);
  if (!size) throw new Error('SVG rasterization produced an invalid PNG.');
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tempPath, png, { flag: 'wx' });
    await fs.rename(tempPath, filePath);
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => {});
  }
  return size;
}

async function probeSvg(file) {
  if (!isSvgPath(file)) throw new Error('A .svg path is required.');
  const sourcePath = path.resolve(file);
  const bytes = await readSvg(sourcePath);
  const hash = createHash('sha256').update(bytes).digest('hex');
  const target = path.join(app.getPath('userData'), CACHE_DIR, `${hash}.png`);
  let job = pending.get(target);
  if (!job) {
    job = ensurePng(target, bytes).finally(() => pending.delete(target));
    pending.set(target, job);
  }
  return {
    path: target,
    sourcePath,
    name: path.basename(sourcePath),
    duration: 0,
    ...await job,
    hasVideo: true,
    hasImage: true,
    hasAudio: false,
  };
}

module.exports = { isSvgPath, probeSvg };
