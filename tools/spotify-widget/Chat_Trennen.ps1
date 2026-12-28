$path = Join-Path $env:LOCALAPPDATA 'EhrlichVerwirrt\SpotifyWidget\chat.json'
if ((Read-Host 'Lokale Kopplung entfernen (J/N)?') -match '^[jJ]$') {
    if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }
    Write-Host 'Lokale Kopplung entfernt. Den Widget-Helfer neu starten; im Admin kannst du den Schluessel zusaetzlich widerrufen.'
}
