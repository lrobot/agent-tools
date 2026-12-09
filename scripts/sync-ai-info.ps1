# Windows half of the `sync-ai-info` task; sync-ai-info.sh beside this file is
# the POSIX half.
#
# Provider type definitions are shared reference data, not this repo's source,
# so they live in their own repo (lrobot/ai-info) and are fetched into the user
# cache rather than vendored. The extension reads them from
# %XDG_CACHE_HOME%\ai-info\provider-types.toml (default
# %USERPROFILE%\.cache\ai-info) and falls back to the bundled types.toml when
# absent, so a failed sync never blocks Pi.
#
# Offline by design: if the network is down the existing checkout is left
# untouched and the command exits 0 with a note.
$ErrorActionPreference = 'Stop'

$repoUrl = if ($env:AI_INFO_REPO) { $env:AI_INFO_REPO } else { 'https://github.com/lrobot/ai-info.git' }
$cacheRoot = if ($env:XDG_CACHE_HOME) { $env:XDG_CACHE_HOME } else { Join-Path $env:USERPROFILE '.cache' }
$dest = Join-Path $cacheRoot 'ai-info'
$file = Join-Path $dest 'provider-types.toml'

if ($env:AGENT_PROVIDER_TYPES) {
    Write-Output "AGENT_PROVIDER_TYPES is set ($($env:AGENT_PROVIDER_TYPES)); skipping ai-info sync"
    exit 0
}

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    Write-Warning 'git not found; the bundled types.toml will be used'
    exit 0
}

New-Item -ItemType Directory -Force $cacheRoot | Out-Null

if (Test-Path (Join-Path $dest '.git')) {
    $previous = Get-Location
    try {
        Set-Location $dest
        & git pull --ff-only --quiet 2>$null | Out-Null
        if ($LASTEXITCODE -eq 0) {
            Write-Output "updated $dest"
        } else {
            Write-Warning "could not update $dest (offline or diverged); keeping existing copy"
        }
    } finally {
        Set-Location $previous
    }
} elseif (Test-Path $dest) {
    Write-Warning "$dest exists but is not a git checkout; leaving it untouched"
    exit 0
} else {
    & git clone --quiet --depth 1 $repoUrl $dest 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) {
        Write-Output "cloned $repoUrl -> $dest"
    } else {
        Write-Warning "could not clone $repoUrl; the bundled types.toml will be used"
        exit 0
    }
}

if (Test-Path $file) {
    Write-Output "provider types: $file"
} else {
    Write-Warning "$file missing after sync; bundled copy will be used"
}
