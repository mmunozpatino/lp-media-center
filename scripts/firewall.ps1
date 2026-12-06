# Reglas de firewall de LP Media Center. Requiere administrador. Solo red de casa y Tailscale, en perfil
# Privado; nunca internet. Es seguro volver a correrlo: reemplaza las reglas con estos mismos nombres.
#
# Si el cartel de Windows se cancela la primera vez que la app abre el puerto, Windows crea reglas de
# bloqueo para el .exe, y un bloqueo gana sobre cualquier permiso. Por eso se borran, y la regla del
# backend va atada al programa: así Windows no vuelve a preguntar.
$program = Join-Path $env:LOCALAPPDATA 'Programs\LP Media Center\LP Media Center.exe'

Get-NetFirewallApplicationFilter | Where-Object { $_.Program -eq $program } | Get-NetFirewallRule |
  Where-Object { $_.Action -eq 'Block' -or $_.DisplayName -eq 'lp media center.exe' } | ForEach-Object {
    "Borrada: $($_.DisplayName), accion $($_.Action)"
    $_ | Remove-NetFirewallRule
  }

$remote = @('192.168.1.0/24', '100.64.0.0/10', 'fd7a:115c:a1e0::/48')
$name = 'LP Media Center (LAN y Tailscale)'
Remove-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue
New-NetFirewallRule -DisplayName $name -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8787 -RemoteAddress $remote -Program $program -Profile Private | Out-Null

# Seerr's port: `ports.seerr` in the bot's config (%USERPROFILE%\.cine-vault\config.json, or the old .pelis-bot one),
# if it is an integer between 1024 and 65535; otherwise the usual 5055. Same rule as backend/ports.cjs.
$seerrPort = 5055
foreach ($folder in @('.cine-vault', '.pelis-bot')) {
  $configFile = Join-Path $env:USERPROFILE "$folder\config.json"
  if (-not (Test-Path -LiteralPath $configFile)) { continue }
  try {
    $chosen = (Get-Content -LiteralPath $configFile -Raw -Encoding UTF8 | ConvertFrom-Json).ports.seerr
    if ($chosen -is [int] -or $chosen -is [long]) { if ($chosen -ge 1024 -and $chosen -le 65535) { $seerrPort = [int]$chosen } }
  } catch {}
  break
}

$seerr = 'Seerr (Tailscale)'
Remove-NetFirewallRule -DisplayName $seerr -ErrorAction SilentlyContinue
New-NetFirewallRule -DisplayName $seerr -Direction Inbound -Action Allow -Protocol TCP -LocalPort $seerrPort -RemoteAddress @('100.64.0.0/10', 'fd7a:115c:a1e0::/48') -Profile Private | Out-Null

"Reglas creadas (Seerr en el puerto $seerrPort)"
