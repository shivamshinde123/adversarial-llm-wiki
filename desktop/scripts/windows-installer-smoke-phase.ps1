<#
.SYNOPSIS
  One phase (install, launch, helper or uninstall) of the Windows installer
  smoke test. It runs as the temporary standard user that
  windows-installer-smoke.ps1 creates, and writes <WorkDir>\<Phase>.json for
  the outer script to check.

.DESCRIPTION
  install    Silent per-user install (/S); checks the per-user uninstall entry,
             install folder, Start Menu shortcut and asInvoker manifest.
  launch     Starts the installed app with the runtime security self-check
             (real window, renderer, IPC and a normal helper launch), waits
             for it to quit and checks the report.
  helper     Starts the installed app with the helper smoke test in fake mode
             (no model or network call) with no Python on PATH, waits for it
             to quit and checks the report, including the handshake.
  uninstall  Silent uninstall; checks that the program files, uninstall entry
             and shortcut are gone and that no app process is left.

  The two launch phases set ADVERSARIAL_WIKI_CI_TEST_HOOKS=1 for the app only;
  without it the installed app ignores the report switches.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)] [ValidateSet('install', 'launch', 'helper', 'uninstall')] [string] $Phase,
  [Parameter(Mandatory)] [string] $WorkDir,
  [string] $DisplayName = 'Adversarial Wiki',
  [int] $TimeoutSeconds = 420
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Start-Process -Credential passes the parent's environment, so folder paths
# would still point at the CI administrator's profile. Rebuild them from this
# account's profile path, which the registry records by SID.
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$profileDir = (Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$sid").ProfileImagePath
if (-not $profileDir -or -not (Test-Path -LiteralPath $profileDir)) { throw "Profile directory not found for $sid" }
$localAppData = Join-Path $profileDir 'AppData\Local'
$roamingAppData = Join-Path $profileDir 'AppData\Roaming'
$userTemp = Join-Path $localAppData 'Temp'
$env:USERPROFILE = $profileDir
$env:HOMEDRIVE = Split-Path -Qualifier $profileDir
$env:HOMEPATH = $profileDir.Substring($env:HOMEDRIVE.Length)
$env:LOCALAPPDATA = $localAppData
$env:APPDATA = $roamingAppData
$env:TEMP = $userTemp
$env:TMP = $userTemp
New-Item -ItemType Directory -Force -Path $userTemp, $roamingAppData | Out-Null

$shortcut = Join-Path $roamingAppData "Microsoft\Windows\Start Menu\Programs\$DisplayName.lnk"
$userDataDir = Join-Path $roamingAppData $DisplayName
$result = [ordered]@{ phase = $Phase; ok = $false }

function Wait-Until([scriptblock] $Condition, [string] $What) {
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while ((Get-Date) -lt $deadline) {
    if (& $Condition) { return }
    Start-Sleep -Milliseconds 500
  }
  throw "Timed out after $TimeoutSeconds s waiting for $What"
}

function Get-UserUninstallEntries {
  $root = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
  if (-not (Test-Path $root)) { return @() }
  return @(Get-ChildItem $root | ForEach-Object { Get-ItemProperty $_.PSPath } |
    Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -like "$DisplayName*" })
}

function Get-InstalledApp {
  $entries = @(Get-UserUninstallEntries)
  if ($entries.Count -ne 1) { throw "Expected one per-user uninstall entry, found $($entries.Count)" }
  $entry = $entries[0]
  if ($entry.UninstallString -notmatch '^"([^"]+\.exe)"') { throw "Unexpected UninstallString: $($entry.UninstallString)" }
  $uninstallExe = $Matches[1]
  $installDir = Split-Path -Parent $uninstallExe
  return [ordered]@{
    entry        = $entry
    uninstallExe = $uninstallExe
    installDir   = $installDir
    exe          = Join-Path $installDir "$DisplayName.exe"
  }
}

# Every process whose image lives in the install folder: the app and the bundled Python helper.
function Get-AppProcesses([string] $InstallDir) {
  return @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
    try { $_.Path -and $_.Path.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase) } catch { $false }
  })
}

# Launches the installed app with one CI report switch, waits for it and every
# process it started to exit, and returns the parsed report.
function Invoke-App([string] $Exe, [string] $InstallDir, [string] $Switch, [string] $Report) {
  if (@(Get-AppProcesses $InstallDir).Count -ne 0) { throw 'An app process is already running' }
  $env:ADVERSARIAL_WIKI_CI_TEST_HOOKS = '1'
  try {
    $process = Start-Process -FilePath $Exe -ArgumentList "$Switch$Report" -PassThru
  } finally {
    Remove-Item Env:ADVERSARIAL_WIKI_CI_TEST_HOOKS -ErrorAction SilentlyContinue
  }
  $null = $process.Handle  # keeps ExitCode available after exit
  if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
    $process.Kill($true)
    throw "The app did not quit within $TimeoutSeconds s"
  }
  $result.exitCode = $process.ExitCode
  Wait-Until { @(Get-AppProcesses $InstallDir).Count -eq 0 } 'app and helper processes to exit'
  $result.processesLeft = @(Get-AppProcesses $InstallDir).Count
  $result.reportWritten = Test-Path -LiteralPath $Report
  if (-not $result.reportWritten) { throw "No report written (exit code $($process.ExitCode))" }
  return Get-Content -Raw -LiteralPath $Report | ConvertFrom-Json
}

try {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $groups = (whoami /groups) -join "`n"
  $result.identity = [ordered]@{
    user              = $identity.Name
    isAdministrator   = ([Security.Principal.WindowsPrincipal] $identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    adminGroupEnabled = [bool]($groups -match 'S-1-5-32-544.*Enabled group')
    integrityLevel    = if ($groups -match 'S-1-16-12288') { 'high' }
                        elseif ($groups -match 'S-1-16-8192') { 'medium' }
                        elseif ($groups -match 'S-1-16-4096') { 'low' }
                        else { 'unknown' }
    localAppData      = $localAppData
  }

  switch ($Phase) {
    'install' {
      if (@(Get-UserUninstallEntries).Count -ne 0) { throw 'The app is already installed for this user' }
      $installer = @(Get-ChildItem -LiteralPath $WorkDir -Filter '*-setup.exe')
      if ($installer.Count -ne 1) { throw "Expected one installer in $WorkDir, found $($installer.Count)" }
      $process = Start-Process -FilePath $installer[0].FullName -ArgumentList '/S' -Wait -PassThru
      $result.exitCode = $process.ExitCode
      Wait-Until { @(Get-UserUninstallEntries).Count -eq 1 } 'the per-user uninstall entry'
      $app = Get-InstalledApp
      Wait-Until { Test-Path -LiteralPath $app.exe } 'the installed executable'
      $exeText = [Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes($app.exe))
      $python = Join-Path $app.installDir 'resources\python\python.exe'
      $result.install = [ordered]@{
        installDir          = $app.installDir
        perUserLocation     = $app.installDir.StartsWith((Join-Path $localAppData 'Programs'), [StringComparison]::OrdinalIgnoreCase)
        uninstallString     = $app.entry.UninstallString
        displayVersion      = $app.entry.DisplayVersion
        executable          = $app.exe
        executableSha256    = (Get-FileHash -Algorithm SHA256 -LiteralPath $app.exe).Hash.ToLowerInvariant()
        executableSignature = (Get-AuthenticodeSignature -LiteralPath $app.exe).Status.ToString()
        manifestAsInvoker   = [bool]($exeText -match 'requestedExecutionLevel\s+level="asInvoker"')
        bundledPython       = Test-Path -LiteralPath $python
        startMenuShortcut   = Test-Path -LiteralPath $shortcut
        desktopShortcut     = Test-Path -LiteralPath (Join-Path $profileDir "Desktop\$DisplayName.lnk")
      }
      $result.ok = $result.exitCode -eq 0 -and $result.install.perUserLocation -and $result.install.manifestAsInvoker -and
        $result.install.bundledPython -and $result.install.startMenuShortcut -and -not $result.install.desktopShortcut
    }
    'launch' {
      $app = Get-InstalledApp
      $report = Join-Path $WorkDir 'launch-self-check.json'
      $selfCheck = Invoke-App $app.exe $app.installDir '--self-check-output=' $report
      $result.launch = [ordered]@{
        pass         = [bool]$selfCheck.pass
        packaged     = [bool]$selfCheck.packaged
        electron     = $selfCheck.electron
        checks       = @($selfCheck.results).Count
        failedChecks = @($selfCheck.results | Where-Object { -not $_.pass } | ForEach-Object name)
        userDataDir  = Test-Path -LiteralPath $userDataDir
      }
      $result.ok = $result.exitCode -eq 0 -and $result.launch.pass -and $result.launch.packaged -and $result.processesLeft -eq 0
    }
    'helper' {
      # Hide every Python (and the Store alias) so only the bundled runtime can run.
      $env:PATH = (($env:PATH -split ';') | Where-Object {
        $_ -and ($_ -notmatch 'WindowsApps') -and -not (
          (Test-Path (Join-Path $_ 'python.exe')) -or (Test-Path (Join-Path $_ 'python3.exe')) -or (Test-Path (Join-Path $_ 'py.exe')))
      }) -join ';'
      Remove-Item Env:PYTHONHOME, Env:PYTHONPATH -ErrorAction SilentlyContinue
      $found = @(Get-Command python, python3, py -ErrorAction SilentlyContinue)
      if ($found.Count -ne 0) { throw "A Python is still on PATH: $($found.Source -join ', ')" }

      $app = Get-InstalledApp
      $report = Join-Path $WorkDir 'helper-smoke.json'
      $smoke = Invoke-App $app.exe $app.installDir '--helper-smoke-output=' $report
      $bundledPython = Join-Path $app.installDir 'resources\python\python.exe'
      $result.helper = [ordered]@{
        pass             = [bool]$smoke.pass
        packaged         = [bool]$smoke.packaged
        python           = $smoke.python
        usedBundle       = [bool]$smoke.python -and [IO.Path]::GetFullPath("$($smoke.python)").Equals(
                             [IO.Path]::GetFullPath($bundledPython), [StringComparison]::OrdinalIgnoreCase)
        handshake        = $null -ne $smoke.hello
        coldStartMs      = $smoke.coldStartMs
        defaultStartMs   = $smoke.defaultStartMs
        restartMs        = $smoke.restartMs
        steps            = @($smoke.steps | ForEach-Object { [ordered]@{ name = $_.name; pass = [bool]$_.pass; ms = $_.ms } })
        failedSteps      = @($smoke.steps | Where-Object { -not $_.pass } | ForEach-Object name)
      }
      $result.ok = $result.exitCode -eq 0 -and $result.helper.pass -and $result.helper.packaged -and
        $result.helper.usedBundle -and $result.helper.handshake -and $result.processesLeft -eq 0
    }
    'uninstall' {
      $app = Get-InstalledApp
      if (@(Get-AppProcesses $app.installDir).Count -ne 0) { throw 'An app process is still running before uninstall' }
      $process = Start-Process -FilePath $app.uninstallExe -ArgumentList '/currentuser', '/S' -Wait -PassThru
      $result.exitCode = $process.ExitCode
      # The NSIS uninstaller relaunches itself from a temp copy, so poll for removal.
      Wait-Until {
        @(Get-UserUninstallEntries).Count -eq 0 -and -not (Test-Path -LiteralPath $app.exe) -and
          -not (Test-Path -LiteralPath $app.uninstallExe)
      } 'uninstall to complete'
      Wait-Until { @(Get-AppProcesses $app.installDir).Count -eq 0 } 'uninstaller processes to exit'
      # @() outside the if: an if statement unrolls an empty array to $null, and
      # StrictMode then rejects $null.Count.
      $remaining = @(if (Test-Path -LiteralPath $app.installDir) {
        Get-ChildItem -LiteralPath $app.installDir -Recurse -File -Force | ForEach-Object FullName
      })
      $result.uninstall = [ordered]@{
        executableRemoved     = -not (Test-Path -LiteralPath $app.exe)
        uninstallEntryGone    = @(Get-UserUninstallEntries).Count -eq 0
        shortcutGone          = -not (Test-Path -LiteralPath $shortcut)
        installDirExists      = Test-Path -LiteralPath $app.installDir
        installFilesRemaining = $remaining
        processesLeft         = @(Get-AppProcesses $app.installDir).Count
        # Kept by design (nsis.deleteAppDataOnUninstall is false): settings and the encrypted key survive a reinstall.
        userDataKept          = Test-Path -LiteralPath $userDataDir
      }
      $result.ok = $result.exitCode -eq 0 -and $result.uninstall.executableRemoved -and $result.uninstall.uninstallEntryGone -and
        $result.uninstall.shortcutGone -and $remaining.Count -eq 0 -and $result.uninstall.processesLeft -eq 0
    }
  }
}
catch {
  $result.error = $_.Exception.Message
}
finally {
  $result | ConvertTo-Json -Depth 8 | Set-Content -Encoding utf8 -LiteralPath (Join-Path $WorkDir "$Phase.json")
}

if ($result.ok) { exit 0 } else { exit 1 }
