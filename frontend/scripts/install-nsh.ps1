# Installs NSH $env:NSH_VERSION on Windows from its GitHub release, after checking the archive
# against the SHA-256 that nsh.sha256 next to this script pins (see install-nsh.sh).
# The layout is the official installer's: the distribution in %LOCALAPPDATA%\nsh.
$ErrorActionPreference = 'Stop'
# The download's progress bar slows Invoke-WebRequest many times over.
$ProgressPreference = 'SilentlyContinue'

$version = $env:NSH_VERSION
if (-not $version) { throw 'nsh: set NSH_VERSION to a release tag, such as v0.8.1' }
$asset = switch ($env:PROCESSOR_ARCHITECTURE) {
    'AMD64' { 'nsh-windows-x86_64.zip' }
    'ARM64' { 'nsh-windows-arm64.zip' }
    default { throw "nsh: no prebuilt NSH for $env:PROCESSOR_ARCHITECTURE" }
}
$expected = $null
foreach ($line in Get-Content (Join-Path $PSScriptRoot 'nsh.sha256')) {
    $fields = $line.Trim() -split '\s+'
    if ($fields.Count -eq 3 -and $fields[0] -eq $version -and $fields[2] -eq $asset) {
        $expected = $fields[1]
    }
}
if (-not $expected) { throw "nsh: nsh.sha256 pins no $asset for $version" }

$work = Join-Path ([IO.Path]::GetTempPath()) ('nsh-' + [IO.Path]::GetRandomFileName())
New-Item -ItemType Directory -Path $work | Out-Null
try {
    $zip = Join-Path $work $asset
    Invoke-WebRequest -UseBasicParsing -OutFile $zip `
        -Uri "https://github.com/longbridge/nsh/releases/download/$version/$asset"
    $actual = (Get-FileHash -Algorithm SHA256 -Path $zip).Hash.ToLowerInvariant()
    if ($actual -ne $expected) { throw "nsh: $asset does not match its pinned SHA-256" }
    Expand-Archive -Path $zip -DestinationPath $work
    $extracted = Join-Path $work 'nsh'
    if (-not (Test-Path (Join-Path $extracted 'bin\nsh.exe'))) { throw "nsh: $asset holds no nsh\bin\nsh.exe" }
    $dir = Join-Path $env:LOCALAPPDATA 'nsh'
    if (Test-Path $dir) { Remove-Item -Recurse -Force $dir }
    Move-Item -Path $extracted -Destination $dir
    & (Join-Path $dir 'bin\nsh.exe') --version
}
finally {
    Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}
