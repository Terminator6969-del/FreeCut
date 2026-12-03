# FreeCut

A free and open source desktop video editor — everything it ships, it ships free because it's built here, on open foundations (Electron + FFmpeg).

**Status: v0.1 (working prototype)**

## What works

- **Import** — file dialog or drag & drop from Explorer (video + audio), with thumbnails and duration/resolution probing
- **Multi-track timeline** — Video 1, Video 2 (overlay), Text, and Music tracks
- **Clip editing** — drag to move, drag edges to trim, snap to neighbors, split at playhead, delete, keyboard shortcuts
- **Preview** — real-time canvas compositor that mirrors the export pipeline exactly (letterboxing, fades, text placement)
- **Text** — multi-line titles, 9 position presets, font size + color
- **Fades** — 0.4 s fade in/out from black per video clip
- **Export** — frame-accurate MP4 (H.264 + AAC) via a generated FFmpeg filtergraph: black-canvas composition with per-clip trim/scale/pad/fade, enable-window overlays, drawtext titles, and delayed `amix` audio

## Requirements

- Node.js 22/24/26 (dev toolchain: `.nvmrc` style pin not required for this project)
- FFmpeg + ffprobe on PATH, or set `FRECUT_FFMPEG` / `FRECUT_FFPROBE`

## Commands

```bash
npm install        # installs Electron
npm start          # launch the editor
npm run test:export  # end-to-end export pipeline test (generates fixtures, pixel-checks output)
npm run test:smoke   # boots the app, asserts clean window load
```

## Keyboard

| Key | Action |
| --- | --- |
| Space | play / pause |
| S | split selected clip at playhead |
| Delete | delete selected clip |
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
  export.test.mjs         fixture generation -> export -> frame luma assertions
  smoke.mjs               Electron boot check
```

**Composition model** (identical in preview and export): a black canvas spans the
timeline; every video clip is trimmed from its source, scaled + letterboxed to
the project size, optionally faded, and overlaid at its timeline position;
text renders on top; audio-bearing clips are trimmed, delayed to their
position, and mixed (`amix`, normalize off), then padded to full duration.
Timeline gaps export as black/silence by construction.

## Roadmap (v0.2+)

- Transition previews between adjacent clips (crossfade via `xfade`)
- Per-clip volume, audio waveform display, detach audio
- Free-transform text (drag on canvas), stickers/images
- Speed curves, reverse, freeze frame
- Project save/load (JSON)
- Export presets (resolution/fps/CRF) and progress cancel

## License

MIT
