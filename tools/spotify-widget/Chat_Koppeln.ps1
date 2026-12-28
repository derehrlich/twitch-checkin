$ErrorActionPreference = 'Stop'
Write-Host 'Stadtwache | freiwillige Kopplung fuer !song'
Write-Host 'Der Helfer sendet nur Titel, Interpret und Wiedergabestatus an deine Stadtwache.'
$dir = Join-Path $env:LOCALAPPDATA 'EhrlichVerwirrt\SpotifyWidget'
$path = Join-Path $dir 'chat.json'
if ((Test-Path $path) -and ((Read-Host 'Bestehende Kopplung ersetzen (J/N)?') -notmatch '^[jJ]$')) { exit }
$url = (Read-Host 'HTTPS-Adresse der Stadtwache (ohne /admin)').Trim().TrimEnd('/')
$uri = $null
if (-not [Uri]::TryCreate($url,[UriKind]::Absolute,[ref]$uri) -or $uri.Scheme -ne 'https' -or $uri.UserInfo -or $uri.Query -or $uri.Fragment -or $uri.AbsolutePath -ne '/') { throw 'Bitte nur die HTTPS-Hauptadresse der Stadtwache eingeben.' }
$secret = Read-Host 'Verbindungsschluessel aus Stadtwache (geheim)' -AsSecureString
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
try { $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr); $valid=$token -cmatch '^[a-f0-9]{64}$' } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr); $token=$null }
if (-not $valid) { throw 'Der Schluessel muss genau 64 Kleinbuchstaben/Ziffern (Hex) enthalten.' }
New-Item -ItemType Directory -Force -Path $dir | Out-Null
# Windows DPAPI: Nur derselbe Windows-Nutzer kann diesen Schlüssel wieder entschlüsseln.
@{ origin=$uri.GetLeftPart([UriPartial]::Authority); protectedToken=(ConvertFrom-SecureString $secret) } | ConvertTo-Json -Compress | Set-Content -LiteralPath $path -Encoding UTF8
Write-Host 'Kopplung lokal gespeichert. Speichere/aktiviere !song in der Stadtwache und starte Start_Widget.cmd neu.'
