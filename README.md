# FreeCut

A free and open source desktop video editor — everything it ships, it ships free because it's built here, on open foundations (Electron + FFmpeg).

**Status: v0.2 desktop editor**

## What works

- **Media and Brand Kit** — import video, audio, PNG, JPEG, WebP, BMP, or SVG. Import reusable graphics in the Brand tab, then click **+** to add one to Video 2 at the playhead, or drag it onto the timeline. Add a `brand.md` to supply colors and copy for titles.
- **Timeline editing** — trim, move, split, snap, or change speed (0.5×–2×). Filmstrips sample the visible source range. **Ripple delete** shifts downstream clips on the same track; **Close track gaps** removes empty space without flattening overlaps.
- **Preview transforms** — click and drag a video overlay, graphic, or title to move it; drag a corner handle to resize it. Titles also support font size, color, and position presets in the Inspector.
- **Transitions** — snap two clips together on one video track and apply **Crossfade** to the incoming clip. The image dissolves for up to 0.5 seconds, using the outgoing clip’s remaining source frames when available. Audio cuts at the original edit point.
- **Projects and export** — save and reopen projects, see your five recent projects, and relink moved sources. Export MP4 with H.264 video and AAC audio; the hardware toggle appears only when FFmpeg can use a supported hardware encoder.

## Windows installation

Run the **FreeCut Setup** installer on 64-bit Windows 10 or 11, then open FreeCut from the Start menu. The installer bundles Electron, FFmpeg, and ffprobe; no separate Node.js or FFmpeg installation is needed. It installs for the current Windows user, and uninstalling leaves your settings and projects alone.

To build the installer on Windows x64, run `npm ci`, then stage FFmpeg, ffprobe, and their corresponding source using the [FFmpeg build instructions](<scripts/ffmpeg/README.md>). Run `npm run build:win` to write the installer, its SHA-256 checksum, and the corresponding source archive to `out/windows/`. That archive is also included in the installer. On a Windows test user without an existing FreeCut installation, run `npm run test:installer` to verify installation, export, and uninstallation.

The default build is unsigned; Windows may identify it as an unrecognized publisher.

## Development requirements

- Node.js 22.12 or later
- FFmpeg + ffprobe on PATH, or set `FRECUT_FFMPEG` / `FRECUT_FFPROBE`

## Commands

```bash
npm install          # installs Electron
npm start            # launch the editor
npm test             # renderer unit tests, FFmpeg pixel checks, and Electron integration tests
```

## Keyboard

| Key | Action |
| --- | --- |
| Space | play / pause |
| S | split selected clip at playhead |
| Delete | delete selected clip |
| Shift+Delete | ripple delete on the selected clip's track |
| ← / → | step one frame (Shift: 1 s) |
| Home / End | jump to start / end |

## Architecture

```
src/main/                 Electron main process
  main.js                 window, dialogs, IPC
  preload.js              contextBridge API (freecut.*)
  ffmpeg.js               ffmpeg/ffprobe discovery, probing, export runner
  exportBuilder.js        project JSON -> ffmpeg argv (pure, tested)
src/renderer/             no build step — plain ES modules
  index.html / styles.css layout, dark editor theme
  model.js                shared types/helpers (duration, time format, file URLs)
  player.js               canvas compositor + transport (mirrors exportBuilder)
  timeline.js             lanes, ruler, playhead, move/trim/snap/split
  app.js                  state, media bin, inspector, keyboard, export UI
test/
  renderer.test.mjs       project, brand, command parsing, and edit logic
  export.test.mjs         generated export fixtures and frame checks
  transitions.test.mjs    frame-level crossfade regression tests
  svg.test.cjs            SVG import, PNG cache, transparency, and export
  editor.test.cjs         editor workflows through Electron
  smoke.mjs               Electron boot check
```

**Composition model:** a black canvas spans the timeline. Clips are placed at
their timeline times, titles render above the video tracks, and audio clips
mix into a track padded to the project length. SVGs are converted to transparent
PNGs on import so the preview and exporter can use the same pixels.

## License

MIT
