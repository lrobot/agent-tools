# Windows half of the `setup-providers-link` task; setup-providers-link.sh
# beside this file is the POSIX half. Creates the per-machine link that lets
# the cld binary and the yaml-providers pi extension find providers.yaml
# without any machine-specific absolute path in the code:
#
#   %USERPROFILE%\.local\bin\providers.yaml -> <this repo>\pi-exts\pi-yaml-providers\providers.yaml
#
# Uses a directory-style junction target equivalent for a single file: on
# Windows a file symlink is created (developer mode or admin allows this);
# when symlinks are unavailable, fall back to copying the file (stale-copy
# caveat: re-run this task after editing providers.yaml). Override with
# AGENT_PROVIDERS_CONFIG (generic) or AGENT_PROVIDERS_YAML (legacy).
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$configDir = Join-Path $repoRoot 'pi-exts\pi-yaml-providers'
$tomlSrc = Join-Path $configDir 'providers.toml'
$yamlSrc = Join-Path $configDir 'providers.yaml'
$destDir = Join-Path $HOME '.local\bin'
if ((Test-Path $tomlSrc) -and (Test-Path $yamlSrc)) {
    Write-Error "Both $tomlSrc and $yamlSrc exist; select one explicitly with AGENT_PROVIDERS_CONFIG."
}
if (Test-Path $tomlSrc) {
    $src = $tomlSrc
    $dest = Join-Path $destDir 'providers.toml'
    $otherDest = Join-Path $destDir 'providers.yaml'
} else {
    $src = $yamlSrc
    $dest = Join-Path $destDir 'providers.yaml'
    $otherDest = Join-Path $destDir 'providers.toml'
}
if (Test-Path $otherDest) {
    Write-Error "$otherDest would make YAML/TOML discovery ambiguous. Move it aside or set AGENT_PROVIDERS_CONFIG explicitly."
}

New-Item -ItemType Directory -Force $destDir | Out-Null

if (Test-Path $dest) {
    $item = Get-Item $dest -Force
    if ($item.LinkType -eq 'SymbolicLink' -and $item.Target -eq $src) {
        Write-Output "$dest already linked"
        exit 0
    }
    Write-Error "$dest exists and is not the expected symlink to $src. Remove it or set AGENT_PROVIDERS_CONFIG to override."
}

try {
    New-Item -ItemType SymbolicLink -Path $dest -Target $src | Out-Null
    Write-Output "linked $dest -> $src"
} catch {
    Copy-Item $src $dest
    Write-Warning "symlinks unavailable (enable Developer Mode for symlink privileges); copied instead. Re-run after editing providers.yaml."
}
