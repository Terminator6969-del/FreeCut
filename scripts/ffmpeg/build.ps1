[CmdletBinding()]
param(
    [string] $WorkDir,
    [string] $StageDir,
    [string] $SourceArchives,
    [ValidateRange(1, 64)] [int] $Jobs = 4,
    [switch] $StageOnly
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (!$WorkDir) { $WorkDir = Join-Path $PSScriptRoot '../../out/ffmpeg-work' }
if (!$StageDir) { $StageDir = Join-Path $PSScriptRoot '../../out/ffmpeg-win-x64' }
if (!$SourceArchives) { $SourceArchives = Join-Path $PSScriptRoot 'archives' }
$WorkDir = [IO.Path]::GetFullPath($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($WorkDir))
$StageDir = [IO.Path]::GetFullPath($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($StageDir))
$SourceArchives = [IO.Path]::GetFullPath($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($SourceArchives))
$sourceKit = Join-Path $WorkDir 'source-kit'
$downloadDir = Join-Path $WorkDir 'downloads'
$msys = Join-Path $WorkDir 'msys64'
$sourceDir = Join-Path $WorkDir 'src'
$pythonTools = Join-Path $WorkDir 'python-tools'
$logs = Join-Path $WorkDir 'logs'
$tar = (Get-Command tar.exe -CommandType Application).Source
$curl = (Get-Command curl.exe -CommandType Application).Source
$crtRevision = '7e515116e12194c0417cd80a51a52c1c60fcbb63'
$crtArchive = "mingw-w64-$crtRevision.tar.gz"
$crtRecipe = Join-Path $SourceArchives 'mingw-w64-msys2-recipe'

function Invoke-Checked([string] $Exe, [string[]] $Arguments) {
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Exe exited with code $LASTEXITCODE ($Arguments)." }
}
function Make-Directory([string] $Path) {
    New-Item -ItemType Directory -Force -Path $Path | Out-Null
}
function Read-Lock([string] $Name) {
    foreach ($line in Get-Content -LiteralPath (Join-Path $PSScriptRoot $Name)) {
        if (!$line.Trim() -or $line.StartsWith('#')) { continue }
        $sha, $file, $url, $mode = $line -split '\s+'
        if ($sha -notmatch '^[\da-f]{64}$' -or $file -notmatch '^[\w.+~-]+$') { throw "Invalid lock entry: $line" }
        [pscustomobject]@{ Hash = $sha; File = $file; Url = $url; Mode = $mode }
    }
}
function Test-Hash([string] $Path, [string] $Hash) {
    return (Test-Path -LiteralPath $Path -PathType Leaf) -and ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -eq $Hash)
}
function Get-LockedFile($Entry) {
    $dest = Join-Path $downloadDir $Entry.File
    $provided = Join-Path $SourceArchives $Entry.File
    if (Test-Path -LiteralPath $provided -PathType Leaf) {
        if (!(Test-Hash $provided $Entry.Hash)) { throw "Provided source checksum mismatch: $provided" }
        return (Resolve-Path -LiteralPath $provided).Path
    }
    if (Test-Hash $dest $Entry.Hash) { return (Resolve-Path -LiteralPath $dest).Path }
    Write-Host "Downloading $($Entry.File)"
    $part = "$dest.part"
    # Keep incomplete downloads between attempts. curl's transport success is
    # not sufficient: only the lockfile checksum admits data into the build.
    $urls = @($Entry.Url)
    if ($Entry.Url.StartsWith('https://repo.msys2.org/')) {
        $urls += $Entry.Url.Replace('https://repo.msys2.org/', 'https://mirrors.ustc.edu.cn/msys2/')
    }
    for ($attempt = 0; $attempt -lt 8; $attempt++) {
        $url = $urls[$attempt % $urls.Count]
        & $curl --fail --silent --show-error --location --connect-timeout 15 --max-time 600 --continue-at - --output $part $url
        if (Test-Hash $part $Entry.Hash) {
            Copy-Item -LiteralPath $part -Destination $dest -Force
            return (Resolve-Path -LiteralPath $dest).Path
        }
        if ($LASTEXITCODE -in 0, 33) { # completed with the wrong hash, or ranges unsupported
            & $curl --fail --silent --show-error --location --connect-timeout 15 --max-time 600 --output $part $url
            if (Test-Hash $part $Entry.Hash) {
                Copy-Item -LiteralPath $part -Destination $dest -Force
                return (Resolve-Path -LiteralPath $dest).Path
            }
        }
    }
    throw "Could not download checksum-verified $($Entry.File). Put the pinned file in $downloadDir or use -SourceArchives."
}

Make-Directory $downloadDir
Make-Directory $sourceDir
Make-Directory $logs
$sources = @(Read-Lock 'sources.lock')
$mediaSources = @($sources | Where-Object { $_.File -notlike 'mingw-w64-crt-*' })
$crtSource = $sources | Where-Object { $_.File -like 'mingw-w64-crt-*' }
$mediaArchives = @{}
foreach ($entry in $mediaSources) { $mediaArchives[$entry.File] = Get-LockedFile $entry }

if (!$StageOnly) {
    $python = (Get-Command python.exe -CommandType Application).Source
    $stamp = Join-Path $msys '.freecut-toolchain-lock'
    $toolHash = (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot 'toolchain.lock')).Hash
    if ((Test-Path -LiteralPath $stamp) -and ((Get-Content -LiteralPath $stamp -Raw).Trim() -ne $toolHash)) {
        throw 'Toolchain lock changed; choose a clean -WorkDir instead of mixing compiler versions.'
    }
    if (!(Test-Path -LiteralPath $stamp)) {
        $wheels = @()
        foreach ($entry in Read-Lock 'toolchain.lock') {
            $archive = Get-LockedFile $entry
            switch ($entry.Mode) {
                'base' { Invoke-Checked $tar @('-xf', $archive, '-C', $WorkDir) }
                'wheel' { $wheels += $archive }
                default { Invoke-Checked $tar @('-xf', $archive, '-C', $msys, $entry.Mode) }
            }
        }
        Invoke-Checked $python (@('-m','pip','install','--disable-pip-version-check','--no-index','--no-deps','--upgrade','--target',$pythonTools) + $wheels)
        Set-Content -LiteralPath $stamp -Encoding Ascii -Value $toolHash
    }

    # Do not overwrite previous extraction contents, as generated files can
    # affect configuration. Use the source lock stamp, or a fresh work path.
    $srcStamp = Join-Path $sourceDir '.freecut-source-lock'
    $srcHash = (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot 'sources.lock')).Hash
    if (Test-Path -LiteralPath $srcStamp) {
        if ((Get-Content -LiteralPath $srcStamp -Raw).Trim() -ne $srcHash) { throw 'Source lock changed; choose a clean -WorkDir.' }
    } else {
        if (@(Get-ChildItem -LiteralPath $sourceDir -Force).Count) { throw 'Unverified source directory is not empty; choose a clean -WorkDir.' }
        foreach ($entry in $mediaSources) { Invoke-Checked $tar @('-xf', $mediaArchives[$entry.File], '-C', $sourceDir) }
        Set-Content -LiteralPath $srcStamp -Encoding Ascii -Value $srcHash
    }
    $oldPath, $oldSystem, $oldPrefix, $oldJobs, $oldPhase = $env:PATH, $env:MSYSTEM, $env:MSYSTEM_PREFIX, $env:BUILD_JOBS, $env:BUILD_PHASE
    $env:MSYSTEM = 'UCRT64'; $env:MSYSTEM_PREFIX = '/ucrt64'; $env:BUILD_JOBS = "$Jobs"; $env:BUILD_PHASE = 'all'
    $env:PATH = "$msys/ucrt64/bin;$msys/usr/bin;$env:SystemRoot/System32;$env:SystemRoot"
    try {
        $bash = Join-Path $msys 'usr/bin/bash.exe'
        $cmake = Join-Path $pythonTools 'cmake/data/bin/cmake.exe'
        $ninja = Join-Path $pythonTools 'bin/ninja.exe'
        $winArgs = @((Join-Path $PSScriptRoot 'build.sh'), $WorkDir, $cmake, $ninja, $python) | ForEach-Object { ([IO.Path]::GetFullPath($_)).Replace('\','/') }
        Invoke-Checked $bash $winArgs
    } finally {
        $env:PATH, $env:MSYSTEM, $env:MSYSTEM_PREFIX, $env:BUILD_JOBS, $env:BUILD_PHASE = $oldPath, $oldSystem, $oldPrefix, $oldJobs, $oldPhase
    }
}

$bin = Join-Path $WorkDir 'build/ffmpeg'
$ffmpeg = Join-Path $bin 'ffmpeg.exe'
$ffprobe = Join-Path $bin 'ffprobe.exe'
& (Join-Path $PSScriptRoot 'verify.ps1') -BinDir $bin -EvidenceDir $logs -Objdump (Join-Path $msys 'ucrt64/bin/objdump.exe')

# MinGW's source distribution contains the complete bare repository. Use the
# exact working tree snapshot plus its MSYS2 package recipe in our smaller kit.
$kitArchives = Join-Path $sourceKit 'archives'
$kitRecipe = Join-Path $kitArchives 'mingw-w64-msys2-recipe'
Make-Directory $kitRecipe
$compactCrt = Join-Path $kitArchives $crtArchive
if ((Test-Path -LiteralPath (Join-Path $SourceArchives $crtArchive)) -and (Test-Path -LiteralPath $crtRecipe)) {
    $expected, $unused = (Get-Content -LiteralPath (Join-Path $crtRecipe 'SNAPSHOT.sha256') -Raw).Trim() -split '\s+'
    $provided = Join-Path $SourceArchives $crtArchive
    if (!(Test-Hash $provided $expected)) { throw 'MinGW source snapshot checksum mismatch.' }
    Copy-Item -LiteralPath $provided -Destination $compactCrt -Force
    Copy-Item -Path (Join-Path $crtRecipe '*') -Destination $kitRecipe -Force
} else {
    $git = (Get-Command git.exe -CommandType Application).Source
    $upstreamCrt = Get-LockedFile $crtSource
    Invoke-Checked $tar @('-xf', $upstreamCrt, '-C', $WorkDir)
    $crtRoot = Join-Path $WorkDir 'mingw-w64-crt'
    Invoke-Checked $git @("--git-dir=$(Join-Path $crtRoot 'mingw-w64')", 'archive', '--format=tar.gz', "--prefix=mingw-w64-$crtRevision/", "--output=$([IO.Path]::GetFullPath($compactCrt))", $crtRevision)
    Get-ChildItem -LiteralPath $crtRoot -File -Force | Copy-Item -Destination $kitRecipe -Force
    $crtHash = (Get-FileHash -LiteralPath $compactCrt).Hash.ToLowerInvariant()
    Set-Content -LiteralPath (Join-Path $kitRecipe 'SNAPSHOT.sha256') -Encoding Ascii -Value "$crtHash  $crtArchive"
}
foreach ($entry in $mediaSources) { Copy-Item -LiteralPath $mediaArchives[$entry.File] -Destination $kitArchives -Force }
foreach ($file in @('build.ps1','build.sh','verify.ps1','README.md','sources.lock','toolchain.lock','NOTICES.txt')) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $sourceKit -Force
}

$notices = Join-Path $StageDir 'licenses'
$stageEvidence = Join-Path $StageDir 'source'
if ((Test-Path -LiteralPath $StageDir) -and @(Get-ChildItem -LiteralPath $StageDir -Filter '*.dll' -File).Count) {
    throw 'Unexpected DLL already in staging directory; choose a clean -StageDir.'
}
Make-Directory $notices
Make-Directory $stageEvidence
$licenseSources = @{
    'FFmpeg-COPYING.GPLv3.txt' = 'ffmpeg-9.1/COPYING.GPLv3';
    'FFmpeg-LICENSE.md' = 'ffmpeg-9.1/LICENSE.md';
    'x264-COPYING.txt' = 'x264-31e19f92f00c7003fa115047ce50978bc98c3a0d/COPYING';
    'FreeType-FTL.txt' = 'freetype-VER-2-14-3/docs/FTL.TXT';
    'HarfBuzz-COPYING.txt' = 'harfbuzz-15.2.0/COPYING';
    'HarfBuzz-ms-use-COPYING.txt' = 'harfbuzz-15.2.0/src/ms-use/COPYING';
    'zlib-LICENSE.txt' = 'zlib-1.3.2/LICENSE';
}
foreach ($file in $licenseSources.Keys) {
    Copy-Item -LiteralPath (Join-Path $sourceDir $licenseSources[$file]) -Destination (Join-Path $notices $file) -Force
}
Get-ChildItem -LiteralPath (Join-Path $sourceDir 'nv-codec-headers-n13.1.15.0/include/ffnvcodec') -Filter '*.h' | ForEach-Object {
    $text = Get-Content -LiteralPath $_.FullName -Raw
    $copyright = [regex]::Match($text, '(?s)/\*.*?\*/').Value
    if ($copyright -notmatch 'Copyright') { throw "NVIDIA header license was not found: $($_.Name)" }
    Set-Content -LiteralPath (Join-Path $notices "nvcodec-$($_.Name).txt") -Encoding Ascii -Value $copyright
}
$crtNotice = "mingw-w64-$crtRevision/COPYING.MinGW-w64-runtime/COPYING.MinGW-w64-runtime.txt"
Invoke-Checked $tar @('-xf', $compactCrt, '-C', $WorkDir, $crtNotice)
Copy-Item -LiteralPath (Join-Path $WorkDir $crtNotice) -Destination (Join-Path $notices 'MinGW-w64-runtime.txt') -Force
Copy-Item -LiteralPath (Join-Path $msys 'ucrt64/share/licenses/winpthreads/COPYING') -Destination (Join-Path $notices 'MinGW-w64-winpthreads.txt') -Force
foreach ($file in @('COPYING.RUNTIME', 'COPYING3')) {
    Copy-Item -LiteralPath (Join-Path $msys "ucrt64/share/licenses/libgcc/$file") -Destination (Join-Path $notices "GCC-$file.txt") -Force
}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'NOTICES.txt') -Destination $StageDir -Force
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'README.md') -Destination $stageEvidence -Force
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'sources.lock'), (Join-Path $PSScriptRoot 'toolchain.lock') -Destination $stageEvidence -Force
# Evidence files are snapshots, not inputs. Remove build-host absolute paths
# from snapshots while preserving the generated configuration and all flags.
$nativePath = $WorkDir.Replace('\','/')
$unixPath = '/' + $nativePath.Substring(0,1).ToLowerInvariant() + $nativePath.Substring(2)
$evidenceFiles = @(Get-ChildItem -LiteralPath $logs -Filter '*.txt' -File)
$evidenceFiles += Get-Item -LiteralPath (Join-Path $bin 'config.h'), (Join-Path $bin 'ffbuild/config.mak'), (Join-Path $bin 'config_components.h')
foreach ($file in $evidenceFiles) {
    $text = [IO.File]::ReadAllText($file.FullName)
    foreach ($path in @($WorkDir, $nativePath, $unixPath)) { $text = $text.Replace($path, '@WORKDIR@') }
    [IO.File]::WriteAllText((Join-Path $stageEvidence $file.Name), $text)
}
Copy-Item -LiteralPath $ffmpeg, $ffprobe -Destination $StageDir -Force
foreach ($file in @('config.h','config_components.h','config.mak')) {
    Copy-Item -LiteralPath (Join-Path $stageEvidence $file) -Destination $sourceKit -Force
}
$archivePath = Join-Path $StageDir 'ffmpeg-corresponding-source.tar.xz'
Invoke-Checked $tar @('-cJf', $archivePath, '-C', $sourceKit, '.')
$names = @('ffmpeg.exe', 'ffprobe.exe', 'ffmpeg-corresponding-source.tar.xz')
$checksums = foreach ($name in $names) {
    $hash = (Get-FileHash -LiteralPath (Join-Path $StageDir $name)).Hash.ToLowerInvariant()
    "$hash  $name"
}
Set-Content -LiteralPath (Join-Path $StageDir 'SHA256SUMS.txt') -Value $checksums -Encoding Ascii
Write-Host "Staged FFmpeg, ffprobe and corresponding source in $([IO.Path]::GetFullPath($StageDir))"
