param(
  [string]$Version = "1.0.0"
)

$ErrorActionPreference = "Stop"

if ($env:OS -ne "Windows_NT") {
  throw "This installer build must run on Windows. Use the GitHub Actions workflow or run this script on a Windows PC."
}

$Root = Resolve-Path (Join-Path $PSScriptRoot "..")
$ReleaseDir = Join-Path $Root "release\MyVote"
$DistDir = Join-Path $Root "dist"
$BuildDir = Join-Path $Root "build"
$PyInstallerWorkDir = Join-Path $BuildDir "pyinstaller-work"
$PyInstallerDistDir = Join-Path $BuildDir "pyinstaller-dist"
$PyInstallerSpecDir = Join-Path $BuildDir "pyinstaller-spec"
$StartScript = Join-Path $Root "windows\start-myvote-windows.cmd"
$InstallerScript = Join-Path $Root "installer\MyVote.iss"

Write-Host "Preparing MyVote Windows installer build..."
Write-Host "Project: $Root"

Push-Location $Root
try {
  node --check server.js
  node --check public\app.js
  node --check public\service-worker.js
  python -m py_compile server.py

  if (Test-Path package-lock.json) {
    npm ci
  } else {
    npm install
  }

  Remove-Item $ReleaseDir -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $DistDir -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $BuildDir -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Path $ReleaseDir, $DistDir, $BuildDir, $PyInstallerWorkDir, $PyInstallerDistDir, $PyInstallerSpecDir -Force | Out-Null

  python -m PyInstaller `
    --noconfirm `
    --clean `
    --onefile `
    --name MyVoteServer `
    --distpath $PyInstallerDistDir `
    --workpath $PyInstallerWorkDir `
    --specpath $PyInstallerSpecDir `
    server.py

  Copy-Item (Join-Path $PyInstallerDistDir "MyVoteServer.exe") $ReleaseDir

  Copy-Item package.json $ReleaseDir
  Copy-Item README.md $ReleaseDir
  Copy-Item public $ReleaseDir -Recurse
  Copy-Item $StartScript (Join-Path $ReleaseDir "start-myvote-windows.cmd")

  $IsccCommand = Get-Command iscc.exe -ErrorAction SilentlyContinue
  if (-not $IsccCommand) {
    $Candidates = @(
      "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe",
      "$env:ProgramFiles\Inno Setup 6\ISCC.exe"
    )
    foreach ($Candidate in $Candidates) {
      if (Test-Path $Candidate) {
        $IsccCommand = [pscustomobject]@{ Source = $Candidate }
        break
      }
    }
  }

  if (-not $IsccCommand) {
    throw "Inno Setup 6 was not found. Install it from https://jrsoftware.org/isinfo.php, then run this command again."
  }

  $env:MYVOTE_VERSION = $Version
  $env:MYVOTE_STAGING_DIR = $ReleaseDir
  $env:MYVOTE_DIST_DIR = $DistDir
  & $IsccCommand.Source $InstallerScript

  Write-Host ""
  Write-Host "Windows installer created in: $DistDir"
  Get-ChildItem $DistDir -Filter "*.exe" | ForEach-Object {
    Write-Host "Installer: $($_.FullName)"
  }
}
finally {
  Pop-Location
}
