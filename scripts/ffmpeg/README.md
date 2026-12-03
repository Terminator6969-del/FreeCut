# FreeCut FFmpeg build for Windows x64

This directory builds **FFmpeg and ffprobe 9.1** for native 64-bit Windows. It uses pinned source for FFmpeg, x264, FreeType, HarfBuzz, and zlib. The producer's exact portable MSYS2 UCRT64 compiler, assembler, build tools and all media source downloads are SHA-256 locked; no installed FFmpeg or MSYS2 is required. The original build also verified the [FFmpeg release signature](https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz.asc) against [FFmpeg’s published key](https://ffmpeg.org/ffmpeg-devel.asc), fingerprint `FCF9 86EA 15E6 E293 A564 4F10 B432 2F04 D676 58D8`. This is a from-source rebuild recipe, not a claim of byte-for-byte reproducibility across all Windows hosts and work paths.

## Rebuild and verify

Requirements: Windows 10/11 x64, PowerShell with script execution permitted, Windows `curl.exe` and `tar.exe` (including Zstandard support), Python 3 with `pip`, 4+ GiB free disk, and Git for Windows if creating the first source kit from a FreeCut checkout. Use a short, ASCII workspace path without spaces (to avoid MSYS2/GNU make path-quoting issues). The bootstrap does not need administrator access. Initial tool and source downloads are large; retrying keeps partial downloads and always checks their SHA-256 before use.

From the FreeCut repository root:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/ffmpeg/build.ps1
```

To rebuild from a shipped source kit, extract `ffmpeg-corresponding-source.tar.xz` with `tar.exe -xf` into a new directory, then run from that directory:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File ./build.ps1 `
  -WorkDir ./work -StageDir ./dist -SourceArchives ./archives
```

`-Jobs 4` is the default; reduce if low on memory. For a clean rebuild, pass a fresh `-WorkDir`. `-StageOnly` verifies and re-stages binaries already built in that work directory; it is not a substitute for compiling them. To bootstrap offline, pre-populate `<WorkDir>/downloads` with the exact packages and wheel files in `toolchain.lock` (or place those exact files alongside the media archives supplied to `-SourceArchives`). The MinGW sources and corresponding MSYS2 recipe are also in the source kit and are not required by `build.sh` when using the prebuilt GCC toolchain. Toolchain package versions are deliberately not auto-updated. If the pinned repositories eventually remove an old package, obtain the exact expected SHA-256 artifact and pre-populate the cache; do not substitute a rolling package.

Default staging: `out/ffmpeg-win-x64`, with the two executables, notice, licenses, configuration and validation evidence, and one corresponding source archive. Packaging should ship the whole stage directory without dropping the archive or notices. FreeCut can also use these binaries directly during development:

```powershell
$env:FRECUT_FFMPEG = (Resolve-Path out/ffmpeg-win-x64/ffmpeg.exe).Path
$env:FRECUT_FFPROBE = (Resolve-Path out/ffmpeg-win-x64/ffprobe.exe).Path
node test/export.test.mjs
node test/transitions.test.mjs
npm run test:svg
# Or run the full project suite:
npm test
```

## Build scope

- Static media libraries, native x64 Win32 threads/SIMD, Windows UCRT and system DLLs. No third-party DLLs or media assets are shipped. Hardware H.264 via optional NVIDIA NVENC driver (headers 13.1.15.0 require NVIDIA Windows driver 610.0 or newer) and Windows Media Foundation; no GPU driver is bundled, and hardware operation depends on the host. `libx264` always provides software export. QSV/AMF are not included.
- Local files/pipes only. Native media input includes MP4/MOV/M4A/M4V, MKV/WebM, AVI, MPEG-PS/TS, GIF, PNG, JPEG, BMP, WebP, AAC/MP3/WAV/FLAC/Ogg and their common codecs. WebP decoding is native (`webp`); this does not include a WebP encoder. Output includes H.264/AAC MP4 with `+faststart` and FreeCut's `f32le` audio waveform path.
- Includes `drawtext` with FreeType and HarfBuzz FreeType interop, `xfade`, premultiply/unpremultiply, and the local graph filters used by the editor. Uses the font file passed by FreeCut and does not discover fonts through Fontconfig. No FFplay or network protocols.
- Media inputs were compiled from unmodified upstream source; the checked-in scripts select build features. MinGW-w64 runtime source uses commit `7e515116e12194c0417cd80a51a52c1c60fcbb63`, matching MSYS2's `14.0.0.r770.g7e515116e-1` CRT/runtime and headers. The exact MSYS2 CRT source package is pinned separately in `sources.lock`; its recipe is bundled alongside a matching working-tree snapshot instead of unrelated repository history. GCC 16.2.0-7 runtime code is linked with the GCC Runtime Library Exception (no DLL redistributed); exact toolchain sources for reference are maintained by [MSYS2](https://repo.msys2.org/mingw/sources/mingw-w64-gcc-16.2.0-7.src.tar.zst). See `NOTICES.txt` and the distributed license texts.
