<#
.SYNOPSIS
  Installs, launches, checks the helper handshake of, and uninstalls the
  unsigned NSIS installer as a temporary standard (non-administrator) user,
  and records the evidence as JSON.

.DESCRIPTION
  Runs as the CI administrator only to create and remove a temporary local
  account in the Users group. Each phase runs windows-installer-smoke-phase.ps1
  as that account, so the installer and the app get a genuine standard-user,
  medium-integrity token:

    1. install    silent per-user install, no elevation
    2. launch     the installed app runs its runtime security self-check and quits
    3. helper     the installed app runs the bundled Python helper in fake mode
                  (handshake, compile, debate, lint, crash and restart) with no
                  Python on PATH, and quits
    4. uninstall  silent uninstall, then the program files, uninstall entry,
                  shortcut and processes are checked to be gone

  No model or network call is made: the self-check blocks every request and the
  helper runs in fake mode. No API key is used.

  The account and its random password exist only for this run. The password is
  never written to disk or logs. Use this script only on disposable CI machines.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)] [string] $InstallerPath,
  [Parameter(Mandatory)] [string] $ResultDir,
  [string] $DisplayName = 'Adversarial Wiki',
  [string] $UserName = 'awsmoke',
  [int] $PhaseTimeoutSeconds = 600
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$InstallerPath = (Resolve-Path -LiteralPath $InstallerPath).Path
New-Item -ItemType Directory -Force -Path $ResultDir | Out-Null
$ResultDir = (Resolve-Path -LiteralPath $ResultDir).Path
$phaseScript = Join-Path $PSScriptRoot 'windows-installer-smoke-phase.ps1'

$summary = [ordered]@{
  installer          = Split-Path -Leaf $InstallerPath
  installerSha256    = (Get-FileHash -Algorithm SHA256 -LiteralPath $InstallerPath).Hash.ToLowerInvariant()
  installerSignature = (Get-AuthenticodeSignature -LiteralPath $InstallerPath).Status.ToString()
  testUser           = $UserName
  steps              = [ordered]@{}
  ok                 = $false
}

function Get-MachineUninstallEntries {
  $roots = @(
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
    'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
  )
  return @(foreach ($root in $roots) {
    if (Test-Path $root) {
      Get-ChildItem $root | ForEach-Object { Get-ItemProperty $_.PSPath } |
        Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -like "$DisplayName*" }
    }
  })
}

function Get-MachineInstallFolders {
  return @(foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {
    if ($base) {
      $candidate = Join-Path $base $DisplayName
      if (Test-Path -LiteralPath $candidate) { $candidate }
    }
  })
}

function New-RandomPassword {
  $bytes = [byte[]]::new(24)
  [Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
  return [Convert]::ToBase64String($bytes) + 'aZ9!'
}

function Invoke-Phase([string] $Phase, [pscredential] $Credential, [string] $WorkDir) {
  $stdout = Join-Path $WorkDir "$Phase.stdout.txt"
  $stderr = Join-Path $WorkDir "$Phase.stderr.txt"
  $arguments = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', (Join-Path $WorkDir 'windows-installer-smoke-phase.ps1'),
    '-Phase', $Phase, '-WorkDir', $WorkDir, '-DisplayName', "`"$DisplayName`"")
  $started = Get-Date
  $process = Start-Process -FilePath (Get-Command pwsh).Source -ArgumentList $arguments `
    -Credential $Credential -LoadUserProfile -WorkingDirectory $WorkDir -PassThru `
    -RedirectStandardOutput $stdout -RedirectStandardError $stderr
  if (-not $process.WaitForExit($PhaseTimeoutSeconds * 1000)) {
    $process.Kill($true)
    throw "Phase $Phase timed out after $PhaseTimeoutSeconds s"
  }
  $resultFile = Join-Path $WorkDir "$Phase.json"
  if (-not (Test-Path -LiteralPath $resultFile)) {
    $errText = if (Test-Path $stderr) { Get-Content -Raw $stderr } else { '' }
    throw "Phase $Phase wrote no result (exit $($process.ExitCode)). $errText"
  }
  $result = Get-Content -Raw -LiteralPath $resultFile | ConvertFrom-Json
  $result | Add-Member -NotePropertyName seconds -NotePropertyValue ([math]::Round(((Get-Date) - $started).TotalSeconds, 1))
  $summary.steps[$Phase] = $result
  if ($result.identity.isAdministrator -or $result.identity.adminGroupEnabled) {
    throw "Phase $Phase ran with administrator rights"
  }
  if ($result.identity.integrityLevel -ne 'medium') {
    throw "Phase $Phase ran at $($result.identity.integrityLevel) integrity"
  }
  if (-not $result.ok) {
    $reason = if ($result.PSObject.Properties['error']) { $result.error } else { 'see result' }
    throw "Phase $Phase failed: $reason"
  }
  return $result
}

$workDir = Join-Path $env:SystemDrive ('aw-smoke-' + [guid]::NewGuid().ToString('N').Substring(0, 12))
$userCreated = $false
try {
  if (Get-LocalUser -Name $UserName -ErrorAction SilentlyContinue) {
    throw "Local user $UserName already exists; the smoke test needs a clean machine."
  }
  if (@(Get-MachineUninstallEntries).Count -gt 0 -or @(Get-MachineInstallFolders).Count -gt 0) {
    throw 'A machine-wide installation already exists.'
  }

  # Temporary standard user, member of Users only.
  $password = ConvertTo-SecureString (New-RandomPassword) -AsPlainText -Force
  New-LocalUser -Name $UserName -Password $password -AccountNeverExpires -PasswordNeverExpires `
    -Description 'Temporary Adversarial Wiki installer smoke-test user' | Out-Null
  $userCreated = $true
  Add-LocalGroupMember -Group 'Users' -Member $UserName
  # net.exe avoids Get-LocalGroupMember failures on unresolvable group members.
  $adminMembers = @(& net.exe localgroup Administrators | ForEach-Object { $_.Trim() })
  if ($adminMembers -contains $UserName) { throw "$UserName is unexpectedly an administrator" }
  $credential = [pscredential]::new("$env:COMPUTERNAME\$UserName", $password)

  # Start-Process -Credential relies on the Secondary Logon service.
  Set-Service -Name seclogon -StartupType Manual
  Start-Service -Name seclogon

  # A shared work folder the test user can modify.
  New-Item -ItemType Directory -Path $workDir | Out-Null
  & icacls.exe $workDir /grant "${UserName}:(OI)(CI)M" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls failed with $LASTEXITCODE" }
  Copy-Item -LiteralPath $InstallerPath -Destination $workDir
  Copy-Item -LiteralPath $phaseScript -Destination $workDir

  # 1. Silent per-user install, no elevation.
  $install = Invoke-Phase 'install' $credential $workDir
  $summary.steps.installCheck = [ordered]@{
    machineWideEntries = @(Get-MachineUninstallEntries).Count
    machineWideFolders = @(Get-MachineInstallFolders)
  }
  if ($summary.steps.installCheck.machineWideEntries -ne 0) { throw 'Installer wrote a machine-wide uninstall entry' }
  if ($summary.steps.installCheck.machineWideFolders.Count -ne 0) { throw 'Installer wrote to Program Files' }

  # 2. Launch: runtime security self-check in the installed app.
  Invoke-Phase 'launch' $credential $workDir | Out-Null

  # 3. Helper handshake in fake mode, bundled Python only.
  Invoke-Phase 'helper' $credential $workDir | Out-Null

  # 4. Silent uninstall and cleanup checks.
  Invoke-Phase 'uninstall' $credential $workDir | Out-Null
  $summary.steps.uninstallCheck = [ordered]@{
    machineWideEntries = @(Get-MachineUninstallEntries).Count
    installDirExists   = Test-Path -LiteralPath $install.install.installDir
  }
  if ($summary.steps.uninstallCheck.machineWideEntries -ne 0) { throw 'A machine-wide uninstall entry is left' }

  $summary.ok = $true
}
catch {
  $summary.error = $_.Exception.Message
  throw
}
finally {
  if (Test-Path -LiteralPath $workDir) {
    Get-ChildItem -LiteralPath $workDir -File -ErrorAction SilentlyContinue |
      Where-Object { $_.Extension -in '.json', '.txt' } |
      Copy-Item -Destination $ResultDir -Force -ErrorAction SilentlyContinue
  }
  if ($userCreated) {
    Remove-LocalUser -Name $UserName -ErrorAction SilentlyContinue
  }
  $summary | ConvertTo-Json -Depth 12 | Set-Content -Encoding utf8 -LiteralPath (Join-Path $ResultDir 'smoke-summary.json')
  $summary | ConvertTo-Json -Depth 12 | Write-Host

  # The job summary is a convenience; a gap in a failed phase's result must not hide the real error.
  if ($env:GITHUB_STEP_SUMMARY) { try {
    $mark = { param($ok) if ($ok) { 'pass' } else { 'FAIL' } }
    $lines = @('### Installer smoke test (standard user, no admin rights)', "- Result: $(& $mark $summary.ok)")
    foreach ($phase in 'install', 'launch', 'helper', 'uninstall') {
      if ($summary.steps.Contains($phase)) {
        $step = $summary.steps[$phase]
        $lines += "- $(& $mark $step.ok): $phase ($($step.seconds) s, $($step.identity.integrityLevel) integrity)"
      }
    }
    if ($summary.steps.Contains('helper') -and $summary.steps.helper.PSObject.Properties['helper']) {
      $h = $summary.steps.helper.helper
      $lines += "- Helper handshake: default launch $($h.defaultStartMs) ms; fake-mode cold start $($h.coldStartMs) ms; restart after crash $($h.restartMs) ms"
    }
    if ($summary.Contains('error')) { $lines += "- Error: $($summary.error)" }
    ($lines -join "`n") | Add-Content -Path $env:GITHUB_STEP_SUMMARY
  } catch { Write-Warning "Could not write the job summary: $($_.Exception.Message)" } }
}
