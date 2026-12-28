param([int]$Port=8766,[switch]$Demo)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$utf8 = [System.Text.UTF8Encoding]::new($false)
$state = @{ title=''; artist=''; playing=$false; available=$false }
$lastUpdate = [DateTime]::MinValue
$manager = $null
$asTask = $null

function Wait-WinRt($Operation,[Type]$ResultType) {
    $method = $script:asTask.MakeGenericMethod($ResultType)
    $task = $method.Invoke($null,@($Operation))
    if (-not $task.Wait(2000)) { throw 'Windows media operation timed out' }
    return $task.Result
}

function Initialize-MediaSession {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    [void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime]
    [void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties,Windows.Media.Control,ContentType=WindowsRuntime]
    $script:asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and
        $_.GetGenericArguments().Count -eq 1 -and $_.GetParameters().Count -eq 1 -and
        $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    } | Select-Object -First 1
    if ($null -eq $script:asTask) { throw 'Windows Runtime AsTask not available' }
    $script:manager = Wait-WinRt ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
}
function Update-Track {
    if (([DateTime]::UtcNow - $script:lastUpdate).TotalMilliseconds -lt 700) {return}
    $script:lastUpdate = [DateTime]::UtcNow
    if ($Demo) {
        $script:state = @{ title='Laternen am Dorfplatz';artist='Dorfmusik - Demo';playing=$true;available=$true }
        return
    }
    try {
        if ($null -eq $script:manager) { Initialize-MediaSession }
        $sessions = @($script:manager.GetSessions() | Where-Object { $_.SourceAppUserModelId -match '(?i)spotify' })
        if ($sessions.Count -eq 0) {
            $script:state = @{title='';artist='';playing=$false;available=$false};return
        }
        $session = $sessions | Where-Object { $_.GetPlaybackInfo().PlaybackStatus.ToString() -eq 'Playing' } | Select-Object -First 1
        if ($null -eq $session) { $session = $sessions[0] }
        $playing = $session.GetPlaybackInfo().PlaybackStatus.ToString() -eq 'Playing'
        $metadata = Wait-WinRt ($session.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
        $newTitle = [string]$metadata.Title
        $newArtist = [string]$metadata.Artist
        if ($script:state.title -ne $newTitle -or $script:state.artist -ne $newArtist) {
            Write-Host ('Spotify: ' + $newTitle + ' / ' + $newArtist)
        }
        $script:state = @{title=$newTitle;artist=$newArtist;playing=$playing;available=$true}
    } catch {
        $script:state = @{title='';artist='';playing=$false;available=$false}
        $script:manager = $null
        if ($script:lastError -ne $_.Exception.Message) {
            $script:lastError=$_.Exception.Message
            Write-Warning ('Windows-Mediendaten nicht verfuegbar. ' + $script:lastError)
        }
    }
}

# Bind strictly to local loopback; read-only routes, no credentials or remote access.
$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback,$Port)
function Send-Response($Stream,[string]$Status,[string]$ContentType,[byte[]]$Body) {
    $header=$utf8.GetBytes("HTTP/1.1 $Status`r`nContent-Type: $ContentType`r`nContent-Length: $($Body.Length)`r`nCache-Control: no-store`r`nX-Content-Type-Options: nosniff`r`nConnection: close`r`n`r`n")
    $Stream.Write($header,0,$header.Length)
    if ($Body.Length -gt 0) { $Stream.Write($Body,0,$Body.Length) }
    $Stream.Flush()
}
try {
    $listener.Start()
    Write-Host 'EhrlichVerwirrt | Jetzt laeuft'
    Write-Host "OBS Browserquelle: http://127.0.0.1:$Port/"
    Write-Host "Vorschau: http://127.0.0.1:$Port/?demo=1"
    Write-Host 'Spotify Desktop oeffnen und Musik starten. Dieses Fenster offen lassen.'
    while ($true) {
        if (-not $listener.Pending()) { Start-Sleep -Milliseconds 50;continue }
        $client=$listener.AcceptTcpClient()
        try {
            $client.ReceiveTimeout=1800;$client.SendTimeout=1800
            $stream=$client.GetStream();$stream.ReadTimeout=1800;$stream.WriteTimeout=1800
            $reader=[System.IO.StreamReader]::new($stream,[System.Text.Encoding]::ASCII,$false,1024,$true)
            $request=$reader.ReadLine()
            if ([string]::IsNullOrWhiteSpace($request)) {continue}
            for($i=0;$i -lt 80;$i++){ $line=$reader.ReadLine(); if ([string]::IsNullOrEmpty($line)){break} }
            $parts=$request.Split(' ')
            if($parts.Length -lt 3 -or $parts[0] -ne 'GET'){
                Send-Response $stream '405 Method Not Allowed' 'text/plain' ($utf8.GetBytes('GET only')); continue
            }
            $path=($parts[1] -split '\?',2)[0]
            switch -Exact ($path) {
                '/' { Send-Response $stream '200 OK' 'text/html; charset=utf-8' ([IO.File]::ReadAllBytes((Join-Path $root 'index.html'))) }
                '/index.html' { Send-Response $stream '200 OK' 'text/html; charset=utf-8' ([IO.File]::ReadAllBytes((Join-Path $root 'index.html'))) }
                '/Jersey15-Regular.ttf' { Send-Response $stream '200 OK' 'font/ttf' ([IO.File]::ReadAllBytes((Join-Path $root 'Jersey15-Regular.ttf'))) }
                '/now-playing.json' {
                    Update-Track
                    $json = ConvertTo-Json -InputObject $script:state -Compress
                    Send-Response $stream '200 OK' 'application/json; charset=utf-8' ($utf8.GetBytes($json))
                }
                default { Send-Response $stream '404 Not Found' 'text/plain' ($utf8.GetBytes('Not found')) }
            }
        } catch { } finally { $client.Close() }
    }
} finally { $listener.Stop() }
