<#
.SYNOPSIS
  Installe ou met à jour le pont TPE (services/tpe-bridge) comme service Windows sur le PC comptoir.

.DESCRIPTION
  1. Installe Node.js LTS via winget s'il est absent (ou si la version est < 20).
  2. Copie le dossier autonome vers $InstallDir.nouveau et vérifie qu'il démarre. Le pont en place
     continue de tourner : un paquet défectueux est refusé sans coupure.
  3. Arrête le pont, range l'ancienne version dans $InstallDir\precedent, installe la nouvelle.
     bridge.config.json, tls\ et logs\ ne sont jamais touchés.
  4. Crée bridge.config.json s'il n'existe pas (copie de l'exemple, jeton aléatoire).
  5. Enregistre un service Windows :
       - via NSSM (https://nssm.cc) si nssm.exe est disponible dans le PATH ou $NssmPath  (recommandé :
         redémarrage automatique, rotation du journal, arrêt propre par Ctrl+C → SIGINT) ;
       - sinon via une Tâche planifiée « au démarrage » exécutant node (fallback sans dépendance) ;
       - `-UseSc` force `sc.exe create`, qui NE fonctionne PAS directement avec node.exe (node n'est pas
         un exécutable de service Windows) : ce mode n'est fourni que pour un wrapper type WinSW.
  6. Contrôle que /health renvoie la version installée.

  Prérequis : dossier autonome produit avec `--config.node-linker=hoisted` (voir deploy/README.md §1).
  Sans cette option, node_modules contient des liens que la copie casse.

.PARAMETER Source
  Dossier contenant dist/, package.json et node_modules/ (défaut : le parent de ce script).
.PARAMETER InstallDir
  Dossier cible (défaut : C:\ProgramData\MaPapeterie\tpe-bridge).
.PARAMETER ServiceName
  Nom du service (défaut : MaPapeterieTpeBridge).
.PARAMETER NssmPath
  Chemin de nssm.exe si non présent dans le PATH.
.PARAMETER UseTask
  Force la Tâche planifiée même si NSSM est disponible.
.PARAMETER UseSc
  Force sc.exe (voir remarque ci-dessus).
.PARAMETER Rollback
  Remet en place la version rangée dans $InstallDir\precedent, puis redémarre le pont.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\deploy\windows-install.ps1 -Source C:\tmp\tpe-bridge-deploy
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\deploy\windows-install.ps1 -Rollback
#>
[CmdletBinding()]
param(
  [string]$Source = (Split-Path -Parent $PSScriptRoot),
  [string]$InstallDir = 'C:\ProgramData\MaPapeterie\tpe-bridge',
  [string]$ServiceName = 'MaPapeterieTpeBridge',
  [string]$NssmPath = '',
  [switch]$UseTask,
  [switch]$UseSc,
  [switch]$Rollback
)

$ErrorActionPreference = 'Stop'
# À côté et non dans $InstallDir : Node chercherait les modules manquants dans l'ancien node_modules
# et un paquet incomplet passerait le contrôle.
$StagingDir = "$InstallDir.nouveau"
$PreviousDir = Join-Path $InstallDir 'precedent'
$ConfigPath = Join-Path $InstallDir 'bridge.config.json'

function Assert-Admin {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Ce script doit être lancé dans une console PowerShell « Exécuter en tant qu''administrateur ».'
  }
}

function Get-NodeMajor {
  $node = Get-Command node -ErrorAction SilentlyContinue
  if (-not $node) { return 0 }
  $version = (& $node.Source --version) -replace '^v', ''
  return [int]($version.Split('.')[0])
}

function Install-NodeIfNeeded {
  if ((Get-NodeMajor) -ge 20) {
    Write-Host "Node.js $(node --version) déjà présent."
    return
  }
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    throw 'Node.js >= 20 est requis et winget est indisponible : installez Node.js LTS depuis https://nodejs.org puis relancez.'
  }
  Write-Host 'Installation de Node.js LTS via winget…'
  winget install --id OpenJS.NodeJS.LTS --exact --accept-package-agreements --accept-source-agreements --silent
  # Recharge le PATH machine pour cette session.
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
  if ((Get-NodeMajor) -lt 20) { throw 'Node.js n''est pas détecté après installation : ouvrez une nouvelle console et relancez.' }
}

function Copy-ToStaging {
  foreach ($required in @('dist\index.js', 'package.json', 'node_modules')) {
    if (-not (Test-Path (Join-Path $Source $required))) {
      throw "Élément manquant dans $Source : $required. Produisez le dossier autonome (deploy/README.md §1)."
    }
  }
  if ((Resolve-Path $Source).Path.TrimEnd('\', '/') -eq $InstallDir.TrimEnd('\', '/')) {
    throw "La source et la cible sont le même dossier ($InstallDir). Indiquez le nouveau paquet avec -Source."
  }
  if (Test-Path $StagingDir) { Remove-Item $StagingDir -Recurse -Force }
  New-Item -ItemType Directory -Force -Path $StagingDir | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $InstallDir 'logs') | Out-Null
  Write-Host "Copie de $Source vers $StagingDir…"
  # Exclusions en chemins complets : un nom seul (src, test) viderait aussi des paquets de node_modules.
  $excluded = @('.git', 'src', 'test', 'simulator', 'logs', 'tls') | ForEach-Object { Join-Path $Source $_ }
  robocopy $Source $StagingDir /E /XD $excluded /XF bridge.config.json *.map /NFL /NDL /NJH /NJS | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy a échoué (code $LASTEXITCODE)" }
}

function Test-Staging {
  # Sans configuration, le pont charge toutes ses dépendances puis sort avec le code 2.
  # Tout autre code signale un paquet incomplet.
  $previousConfig = $env:BRIDGE_CONFIG
  $previousPretty = $env:LOG_PRETTY
  $env:BRIDGE_CONFIG = Join-Path $StagingDir 'aucune-config.json'
  $env:LOG_PRETTY = '0'
  try {
    & (Get-Command node).Source (Join-Path $StagingDir 'dist\index.js') | Out-Null
    $code = $LASTEXITCODE
  } finally {
    $env:BRIDGE_CONFIG = $previousConfig
    $env:LOG_PRETTY = $previousPretty
  }
  if ($code -ne 2) {
    throw "Le nouveau paquet ne démarre pas (code $code). Le pont en place n'a pas été modifié. Reproduisez le paquet avec --config.node-linker=hoisted (deploy/README.md §1)."
  }
  Write-Host 'Nouveau paquet vérifié : il démarre.'
}

function Get-BridgeTask {
  return Get-ScheduledTask -TaskName $ServiceName -ErrorAction SilentlyContinue
}

function Get-BridgeService {
  return Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
}

function Get-HealthUrl {
  $port = 8787
  $scheme = 'http'
  if (Test-Path $ConfigPath) {
    $config = Get-Content $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($config.http.port) { $port = $config.http.port }
    if ($config.tls) { $scheme = 'https' }
  }
  return "${scheme}://127.0.0.1:$port/health"
}

function Assert-NotBusy {
  try { $health = Invoke-RestMethod -Uri (Get-HealthUrl) -TimeoutSec 10 } catch { return }
  if ($health.busy) { throw 'Un paiement CB est en cours : attendez sa fin, puis relancez.' }
}

function Stop-Bridge {
  if (Get-BridgeService) { Stop-Service -Name $ServiceName -Force }
  if (Get-BridgeTask) { Stop-ScheduledTask -TaskName $ServiceName }
  Start-Sleep -Seconds 3
}

function Start-Bridge {
  if (Get-BridgeService) { Start-Service -Name $ServiceName }
  elseif (Get-BridgeTask) { Start-ScheduledTask -TaskName $ServiceName }
}

function Restore-Previous {
  foreach ($item in @(Get-ChildItem $PreviousDir -Force)) {
    $target = Join-Path $InstallDir $item.Name
    if (Test-Path $target) { Remove-Item $target -Recurse -Force }
    Move-Item $item.FullName $target
  }
}

function Switch-Version {
  if (Test-Path $PreviousDir) { Remove-Item $PreviousDir -Recurse -Force }
  New-Item -ItemType Directory -Force -Path $PreviousDir | Out-Null
  try {
    foreach ($item in @(Get-ChildItem $StagingDir -Force)) {
      $target = Join-Path $InstallDir $item.Name
      if (Test-Path $target) { Move-Item $target (Join-Path $PreviousDir $item.Name) }
      Move-Item $item.FullName $target
    }
  } catch {
    Write-Warning 'Remplacement interrompu : retour à la version précédente.'
    Restore-Previous
    Start-Bridge
    throw
  }
  Remove-Item $StagingDir -Recurse -Force
}

function Ensure-Config {
  if (Test-Path $ConfigPath) {
    Write-Host "Configuration existante conservée : $ConfigPath"
    return
  }
  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $token = [Convert]::ToBase64String($bytes) -replace '[^A-Za-z0-9]', ''
  $json = Get-Content (Join-Path $InstallDir 'bridge.config.example.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $json.token = $token
  # Sans BOM : `Set-Content -Encoding UTF8` (Windows PowerShell 5.1) en ajoute un, que le pont refuse.
  [IO.File]::WriteAllText($ConfigPath, ($json | ConvertTo-Json -Depth 6), (New-Object Text.UTF8Encoding($false)))
  Write-Warning "bridge.config.json créé avec un jeton aléatoire : renseignez tpe.host, printer.host et allowedOrigins, puis reportez le jeton dans la PWA."
  # Lecture réservée à SYSTEM (S-1-5-18) et aux administrateurs (S-1-5-32-544).
  # SID et non noms : « Administrators » n'existe pas sur un Windows français.
  icacls $ConfigPath /inheritance:r /grant:r '*S-1-5-18:F' /grant:r '*S-1-5-32-544:F' | Out-Null
  if ($LASTEXITCODE -ne 0) { Write-Warning "Droits de $ConfigPath non restreints (icacls, code $LASTEXITCODE) : ce fichier contient le jeton." }
}

function Find-Nssm {
  if ($NssmPath -and (Test-Path $NssmPath)) { return $NssmPath }
  $cmd = Get-Command nssm.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

function Install-WithNssm([string]$nssm) {
  $node = (Get-Command node).Source
  # Une ancienne installation en tâche planifiée occuperait le même port au démarrage.
  if (Get-BridgeTask) { Unregister-ScheduledTask -TaskName $ServiceName -Confirm:$false }
  if (-not (Get-BridgeService)) {
    & $nssm install $ServiceName $node (Join-Path $InstallDir 'dist\index.js') | Out-Null
  }
  & $nssm set $ServiceName AppDirectory $InstallDir | Out-Null
  & $nssm set $ServiceName DisplayName 'Ma Papeterie POS - pont TPE' | Out-Null
  & $nssm set $ServiceName Description 'Pont HTTP local vers le TPE Caisse-AP et l''imprimante ESC/POS' | Out-Null
  & $nssm set $ServiceName Start SERVICE_AUTO_START | Out-Null
  & $nssm set $ServiceName AppEnvironmentExtra "NODE_ENV=production" "BRIDGE_CONFIG=$InstallDir\bridge.config.json" "LOG_PRETTY=0" | Out-Null
  & $nssm set $ServiceName AppStdout (Join-Path $InstallDir 'logs\bridge.log') | Out-Null
  & $nssm set $ServiceName AppStderr (Join-Path $InstallDir 'logs\bridge.log') | Out-Null
  & $nssm set $ServiceName AppRotateFiles 1 | Out-Null
  & $nssm set $ServiceName AppRotateBytes 10485760 | Out-Null
  & $nssm set $ServiceName AppStopMethodConsole 5000 | Out-Null   # Ctrl+C → arrêt propre (SIGINT)
  & $nssm set $ServiceName AppExit Default Restart | Out-Null
  & $nssm set $ServiceName AppRestartDelay 3000 | Out-Null
  & $nssm start $ServiceName | Out-Null
  Write-Host "Service $ServiceName installé et démarré via NSSM. Journal : $InstallDir\logs\bridge.log"
}

function Install-WithTask {
  $node = (Get-Command node).Source
  $taskName = $ServiceName
  $action = New-ScheduledTaskAction -Execute $node -Argument '"dist\index.js"' -WorkingDirectory $InstallDir
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
    -Description 'Ma Papeterie POS - pont TPE (démarrage automatique)' | Out-Null
  [Environment]::SetEnvironmentVariable('BRIDGE_CONFIG', "$InstallDir\bridge.config.json", 'Machine')
  [Environment]::SetEnvironmentVariable('LOG_PRETTY', '0', 'Machine')
  Start-ScheduledTask -TaskName $taskName
  Write-Host "Tâche planifiée $taskName créée (au démarrage, compte SYSTEM) et lancée."
  Write-Host 'Remarque : sans NSSM, la sortie n''est pas journalisée dans un fichier ; utilisez l''Observateur d''événements ou installez NSSM.'
}

function Install-WithSc {
  # sc.exe exige un exécutable implémentant l'API des services Windows : node.exe ne l'est pas.
  # Ce mode suppose un wrapper (ex. WinSW renommé tpe-bridge.exe + tpe-bridge.xml) déjà placé dans $InstallDir.
  $wrapper = Join-Path $InstallDir 'tpe-bridge.exe'
  if (-not (Test-Path $wrapper)) {
    throw "sc.exe : wrapper $wrapper introuvable. Installez NSSM (recommandé) ou WinSW, ou utilisez -UseTask."
  }
  sc.exe create $ServiceName binPath= "`"$wrapper`"" start= auto DisplayName= 'Ma Papeterie POS - pont TPE' | Out-Null
  sc.exe description $ServiceName 'Pont HTTP local vers le TPE Caisse-AP et l''imprimante ESC/POS' | Out-Null
  sc.exe failure $ServiceName reset= 86400 actions= restart/3000/restart/3000/restart/3000 | Out-Null
  sc.exe start $ServiceName | Out-Null
  Write-Host "Service $ServiceName créé via sc.exe (wrapper $wrapper)."
}

function Test-Bridge {
  $url = Get-HealthUrl
  $expected = (Get-Content (Join-Path $InstallDir 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
  if ($url.StartsWith('https')) {
    Write-Warning "HTTPS actif : ouvrez /health avec le nom du certificat et vérifiez que la version est $expected."
    return
  }
  Write-Host "Vérification : $url (version attendue : $expected)"
  $health = $null
  for ($try = 0; $try -lt 10 -and -not $health; $try++) {
    Start-Sleep -Seconds 2
    try { $health = Invoke-RestMethod -Uri $url -TimeoutSec 10 } catch { $lastError = $_.Exception.Message }
  }
  if ($health) { $health | ConvertTo-Json -Depth 4 | Write-Host }
  if ($health -and $health.version -eq $expected) {
    Write-Host "Pont TPE $expected en service."
    return
  }
  if ($health) { Write-Warning "Version $($health.version) en service au lieu de $expected." }
  else { Write-Warning "Le pont ne répond pas : $lastError. Consultez $InstallDir\logs\bridge.log." }
  if (Test-Path (Join-Path $PreviousDir 'dist')) { Write-Warning 'Retour arrière : relancez ce script avec -Rollback.' }
  exit 1
}

Assert-Admin

if ($Rollback) {
  if (-not (Test-Path (Join-Path $PreviousDir 'dist'))) { throw "Aucune version précédente dans $PreviousDir." }
  Assert-NotBusy
  Stop-Bridge
  Restore-Previous
  Start-Bridge
  Test-Bridge
  exit 0
}

if ($UseTask -and (Get-BridgeService)) {
  throw "Le service $ServiceName existe déjà : une tâche en plus lancerait deux ponts sur le même port. Relancez sans -UseTask."
}

Install-NodeIfNeeded
Copy-ToStaging
Test-Staging
Assert-NotBusy
Stop-Bridge
Switch-Version
Ensure-Config

if ($UseSc) {
  Install-WithSc
} elseif (-not $UseTask -and (Find-Nssm)) {
  Install-WithNssm (Find-Nssm)
} elseif (-not $UseTask -and (Get-BridgeService)) {
  # Service déjà installé mais nssm.exe hors du PATH : ne pas créer de tâche en double.
  Start-Bridge
} else {
  if (-not $UseTask) { Write-Warning 'nssm.exe introuvable : repli sur une Tâche planifiée. Installez NSSM (winget install NSSM.NSSM) pour un vrai service.' }
  Install-WithTask
}

Test-Bridge
