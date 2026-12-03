[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $BinDir,
    [Parameter(Mandatory)] [string] $EvidenceDir,
    [Parameter(Mandatory)] [string] $Objdump
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$BinDir = (Resolve-Path -LiteralPath $BinDir).Path
New-Item -ItemType Directory -Force -Path $EvidenceDir | Out-Null
$EvidenceDir = (Resolve-Path -LiteralPath $EvidenceDir).Path
$ffmpeg = Join-Path $BinDir 'ffmpeg.exe'
$ffprobe = Join-Path $BinDir 'ffprobe.exe'
$oldPath = $env:PATH
$env:PATH = "$env:SystemRoot/System32;$env:SystemRoot"

function Run([string] $Tool, [string[]] $Arguments) {
    $text = & $Tool @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Tool exited with code $LASTEXITCODE ($Arguments)" }
    return $text
}
function Expect-Word([string] $Text, [string] $Name) {
    if ($Text -notmatch "(?m)\b$([regex]::Escape($Name))\b") { throw "Required capability not found: $Name" }
}

try {
    foreach ($tool in @($ffmpeg, $ffprobe)) {
        $name = [IO.Path]::GetFileNameWithoutExtension($tool)
        $version = Run $tool @('-version') | Out-String
        Expect-Word $version '9.1'
        Set-Content -LiteralPath (Join-Path $EvidenceDir "$name-version.txt") -Encoding Ascii -Value $version.TrimEnd()
    }
    $version = Get-Content -LiteralPath (Join-Path $EvidenceDir 'ffmpeg-version.txt') -Raw
    foreach ($flag in @('--enable-libx264','--enable-libfreetype','--enable-libharfbuzz','--enable-gpl','--enable-version3')) {
        if (!$version.Contains($flag)) { throw "Required build flag missing: $flag" }
    }
    foreach ($entry in @(
        @{ Kind='filters'; Required=@('drawtext','xfade','premultiply','unpremultiply','overlay','scale','amix','adelay','atempo','testsrc2','sine') },
        @{ Kind='encoders'; Required=@('libx264','aac','pcm_f32le','h264_nvenc','h264_mf') },
        @{ Kind='decoders'; Required=@('h264','hevc','aac','flac','mp3','opus','png','bmp','mjpeg','webp','vp8','vp9','av1','wrapped_avframe') },
        @{ Kind='demuxers'; Required=@('mov','matroska','webm','avi','mp3','wav','aac','flac','ogg','image2','webp_pipe') }
    )) {
        $text = Run $ffmpeg @('-hide_banner', "-$($entry.Kind)") | Out-String
        foreach ($name in $entry.Required) { Expect-Word $text $name }
        Set-Content -LiteralPath (Join-Path $EvidenceDir "ffmpeg-$($entry.Kind).txt") -Encoding Ascii -Value $text.TrimEnd()
    }

    # Toolchain objdump needs its own DLLs; FFmpeg was checked above and below
    # without that PATH, so an accidentally dynamic GCC dependency cannot pass.
    $imports = foreach ($tool in @($ffmpeg,$ffprobe)) {
        $identity = Run $Objdump @('-f',$tool) | Out-String
        if ($identity -notmatch 'pei-x86-64') { throw "Not a Windows x64 PE: $tool" }
        [IO.Path]::GetFileName($tool)
        foreach ($m in [regex]::Matches((Run $Objdump @('-p',$tool) | Out-String), '(?mi)^\s*DLL Name:\s*(\S+)')) {
            $dll = $m.Groups[1].Value
            if ($dll -notmatch '^api-ms-win-' -and $dll -notin @('bcrypt.dll','crypt32.dll','d3d11.dll','dxgi.dll','gdi32.dll','kernel32.dll','msvcrt.dll','ntdll.dll','ole32.dll','oleaut32.dll','psapi.dll','secur32.dll','shell32.dll','shlwapi.dll','ucrtbase.dll','user32.dll','version.dll','winmm.dll','ws2_32.dll','advapi32.dll')) {
                throw "Unexpected non-system dependency: $dll"
            }
            "  $dll"
        }
    }
    Set-Content -LiteralPath (Join-Path $EvidenceDir 'windows-pe-imports.txt') -Encoding Ascii -Value $imports

    $fixture = Join-Path $EvidenceDir 'ffmpeg-smoke'
    New-Item -ItemType Directory -Force -Path $fixture | Out-Null
    Push-Location -LiteralPath $fixture
    try {
        # 2x2 lossless RGBA WebP; verify native PNG encoding and decoding too.
        [IO.File]::WriteAllBytes((Join-Path $fixture 'sample.webp'), [Convert]::FromBase64String('UklGRh4AAABXRUJQVlA4TBEAAAAvAUAAEAdQqOL1v4CBiOh/AAA='))
        Run $ffmpeg @('-v','error','-y','-i','sample.webp','-frames:v','1','decoded.png') | Out-Null
        Run $ffmpeg @('-v','error','-loop','1','-framerate','30','-i','sample.webp','-frames:v','3','-f','null','-') | Out-Null
        Run $ffmpeg @('-v','error','-i','decoded.png','-frames:v','1','-f','null','-') | Out-Null
        $font = (Join-Path $env:WINDIR 'Fonts/segoeui.ttf').Replace('\','/').Replace(':','\:')
        $filter = "[0:v][1:v]xfade=transition=fade:duration=0.3:offset=0.6,drawtext=fontfile='$($font)':text='FreeCut':fontsize=24:fontcolor=white[v]"
        Run $ffmpeg @('-v','error','-y','-f','lavfi','-i','color=red:s=160x96:r=30:d=1','-f','lavfi','-i','color=blue:s=160x96:r=30:d=1','-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration=2','-filter_complex',$filter,'-map','[v]','-map','2:a','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac','-t','1.6','-movflags','+faststart','export.mp4') | Out-Null
        $probe = Run $ffprobe @('-v','error','-show_format','-show_streams','-of','json','export.mp4') | Out-String
        $facts = $probe | ConvertFrom-Json
        $video = $facts.streams | Where-Object codec_type -eq video
        $audio = $facts.streams | Where-Object codec_type -eq audio
        if ($video.codec_name -ne 'h264' -or $video.width -ne 160 -or $video.height -ne 96 -or $audio.codec_name -ne 'aac') { throw 'Unexpected smoke export composition.' }
        if ([math]::Abs([double] $facts.format.duration - 1.6) -gt 0.08) { throw "Unexpected smoke export duration: $($facts.format.duration)" }
        Run $ffmpeg @('-v','error','-y','-i','export.mp4','-vn','-ac','1','-ar','100','-f','f32le','wave.f32') | Out-Null
        if ((Get-Item -LiteralPath 'wave.f32').Length -lt 600) { throw 'Waveform extraction failed.' }
        Set-Content -LiteralPath (Join-Path $EvidenceDir 'ffprobe-smoke-export.txt') -Encoding Ascii -Value $probe.TrimEnd()
        Set-Content -LiteralPath (Join-Path $EvidenceDir 'capability-smoke.txt') -Encoding Ascii -Value 'PASS Windows x64 PE imports; native WebP/PNG decode; PNG encode; xfade + drawtext + libx264 + AAC MP4 export; ffprobe JSON; f32le waveform. Hardware encoder execution requires an appropriate Windows feature/driver and is not assumed by this check.'
    } finally { Pop-Location }
} finally {
    $env:PATH = $oldPath
}
Write-Host 'FFmpeg native capability smoke test passed.'
