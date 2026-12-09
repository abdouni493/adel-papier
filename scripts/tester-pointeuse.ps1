# Diagnostic de la passerelle pointeuse (lecture seule) - appele par tester-pointeuse.bat
$ErrorActionPreference = 'SilentlyContinue'
Write-Host ''
Write-Host '=== Diagnostic de la passerelle (http://localhost:8090) ===' -ForegroundColor Cyan
try {
  $s = Invoke-RestMethod -Uri 'http://localhost:8090/status.json' -TimeoutSec 10 -ErrorAction Stop
} catch {
  Write-Host '[!] Passerelle injoignable (arretee, ou ancienne version) : lancez lancer-pointeuse.bat' -ForegroundColor Red
  $s = $null
}
if ($s) {
  if ($s.supabase.ok -eq $true) { Write-Host 'Supabase  : OK' -ForegroundColor Green }
  elseif ($s.supabase.ok -eq $false) {
    Write-Host "Supabase  : ERREUR - $($s.supabase.error)" -ForegroundColor Red
    if ($s.supabase.hint) { Write-Host "            -> $($s.supabase.hint)" -ForegroundColor Yellow }
  }
  else { Write-Host 'Supabase  : pas encore contacte' }
  if ($s.token) { Write-Host 'Jeton     : configure' -ForegroundColor Green }
  else { Write-Host 'Jeton     : MANQUANT - collez-le sur http://localhost:8090' -ForegroundColor Red }
  Write-Host "IP du PC  : $($s.ips -join ', ')"
  if (-not $s.serverIpOk) {
    Write-Host "[!] L adresse $($s.serverIp) saisie sur la pointeuse n est pas sur ce PC : relancez connecter-pointeuse.bat" -ForegroundColor Red
  }
  if ($null -ne $s.lastDeviceRequestS) {
    $c = if ($s.lastDeviceRequestS -lt 180) { 'Green' } else { 'Yellow' }
    Write-Host "Pointeuse : derniere requete il y a $($s.lastDeviceRequestS) s" -ForegroundColor $c
  } else {
    Write-Host 'Pointeuse : aucune requete recue depuis le demarrage de la passerelle' -ForegroundColor Yellow
  }
  if ($s.deviceReachable -eq $false) {
    Write-Host "[!] La pointeuse $($s.deviceIp) ne repond pas sur le reseau : allumee ? cable ? IP (Menu > COMM. > Ethernet) ?" -ForegroundColor Red
  } elseif ($s.deviceReachable -eq $true) {
    Write-Host "[!] La pointeuse $($s.deviceIp) repond mais n appelle pas la passerelle : Menu > COMM. > Serveur Cloud (ADMS) = $($s.serverIp), port $($s.port), puis redemarrez-la" -ForegroundColor Yellow
  }
}

# Regles du pare-feu qui BLOQUENT Node.js (creees si on a clique "Annuler" a l'alerte de Windows,
# par exemple apres une mise a jour de Node.js) : elles passent avant les regles "autoriser".
$bloques = @(Get-NetFirewallApplicationFilter | Where-Object { $_.Program -like '*node.exe' } |
  Get-NetFirewallRule | Where-Object { $_.Action -eq 'Block' -and $_.Direction -eq 'Inbound' -and $_.Enabled -eq 'True' })
if ($bloques.Count -gt 0) {
  Write-Host "[!] $($bloques.Count) regle(s) du pare-feu bloquent Node.js : relancez connecter-pointeuse.bat (administrateur)" -ForegroundColor Red
}
