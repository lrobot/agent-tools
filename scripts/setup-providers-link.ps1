# Windows half of the `setup-providers-link` task; setup-providers-link.sh
# beside this file is the POSIX half.
#
# There is nothing to link any more. Provider config (providers.toml,
# model_limits.toml) is package data: the extension reads it from the package
# directory Pi actually loaded, and cld reads it from the directory baked into
# its binary at build time. Instance config stays a home-dir dotfile:
# %USERPROFILE%\.agent_instances.toml.
#
# This task used to create %USERPROFILE%\.local\bin\providers.toml ->
# <repo>\providers.toml. That extra hop could point at a different checkout
# than the loaded extension, so it was removed. Re-running this task now cleans
# up a leftover link from an older install instead of creating one.
$ErrorActionPreference = 'Stop'

$profileHome = $HOME
$candidates = @(
    (Join-Path $profileHome '.local\bin\providers.toml'),
    (Join-Path $profileHome '.local\bin\providers.yaml')
)

$removedAny = $false
foreach ($legacy in $candidates) {
    if (-not (Test-Path $legacy)) { continue }
    $item = Get-Item $legacy -Force
    if ($item.LinkType -eq 'SymbolicLink' -and $item.Target -match 'pi-yaml-providers[\\/]providers\.') {
        Remove-Item $legacy -Force
        Write-Output "removed obsolete link $legacy -> $($item.Target)"
        $removedAny = $true
    } else {
        Write-Warning "$legacy is not an obsolete provider-package link; left untouched"
    }
}

if (-not $removedAny) {
    Write-Output 'no provider-config link needed: config is read from the extension package'
}

$instancesToml = Join-Path $profileHome '.agent_instances.toml'
$instancesYaml = Join-Path $profileHome '.agent_instances.yaml'
if (-not (Test-Path $instancesToml) -and -not (Test-Path $instancesYaml)) {
    Write-Warning 'no ~/.agent_instances.toml yet; copy pi-exts/pi-yaml-providers/instances.example.toml and edit it'
}
