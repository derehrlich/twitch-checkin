param([int]$Port=8766,[switch]$Demo)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$utf8 = [System.Text.UTF8Encoding]::new($false)
$state = @{ title=''; artist=''; playing=$false; available=$false }
$lastUpdate = [DateTime]::MinValue
$manager = $null
$asTask = $null

# Optional, ausdrücklich konfigurierte Verbindung zur eigenen Stadtwache.
# Kein Spotify-API-Schlüssel; der Kopplungsschlüssel ist mit Windows DPAPI verschlüsselt.
$pushClient=$null
$pushUrl=$null
$pushToken=$null
$pushTask=$null
$pushRequest=$null
$lastPush=[DateTime]::MinValue
$lastFingerprint=''
$minPushInterval=[TimeSpan]::FromSeconds(2)
$heartbeat=[TimeSpan]::FromSeconds(20)
$lastPushWarning=''
if (-not $Demo) {
    $file=Join-Path $env:LOCALAPPDATA 'EhrlichVerwirrt\SpotifyWidget\chat.json'
    if (Test-Path -LiteralPath $file) {
        try {
            $config=Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
            $uri=$null
            if (-not [Uri]::TryCreate([string]$config.origin,[UriKind]::Absolute,[ref]$uri) -or $uri.Scheme -ne 'https' -or $uri.UserInfo -or $uri.Query -or $uri.Fragment -or $uri.AbsolutePath -ne '/') { throw 'Ungueltige Stadtwache-Adresse' }
            $secure=ConvertTo-SecureString ([string]$config.protectedToken)
            $ptr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
            try { $pushToken=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
            if ($pushToken -cnotmatch '^[a-f0-9]{64}$') { throw 'Ungueltiger Verbindungsschluessel' }
            Add-Type -AssemblyName System.Net.Http
            $handler=[System.Net.Http.HttpClientHandler]::new()
            $handler.AllowAutoRedirect=$false
            $candidate=[System.Net.Http.HttpClient]::new($handler)
            $candidate.Timeout=[TimeSpan]::FromSeconds(5)
            $pushUrl=$uri.GetLeftPart([UriPartial]::Authority)+'/api/music-state'
            $pushClient=$candidate
            Write-Host 'Chat-Kopplung geladen: nur die aktuellen Spotify-Metadaten werden an die Stadtwache gesendet.'
        } catch { $pushClient=$null; $pushToken=$null; Write-Warning 'Chat-Kopplung ungueltig. Lokales Overlay bleibt nutzbar.' }
    }
}

# Asynchron senden: eine stockende Internetverbindung blockiert nie die OBS-Browserquelle.
function Publish-Track {
    if ($null -eq $script:pushClient) { return }
    if ($null -ne $script:pushTask) {
        if (-not $script:pushTask.IsCompleted) { return }
        try {
            $response=$script:pushTask.GetAwaiter().GetResult()
            try {
                if (-not $response.IsSuccessStatusCode) {
                    $msg='Stadtwache: HTTP '+[int]$response.StatusCode+' (Freigabe/Kopplung pruefen)'
                    if ($script:lastPushWarning -ne $msg) { Write-Warning $msg; $script:lastPushWarning=$msg }
                } else { $script:lastPushWarning='' }
            } finally { $response.Dispose() }
        } catch {
            if ($script:lastPushWarning -ne 'nicht erreichbar') { Write-Warning 'Stadtwache nicht erreichbar. Lokales Overlay laeuft weiter.'; $script:lastPushWarning='nicht erreichbar' }
        } finally {
            $script:pushRequest.Dispose()
            $script:pushTask=$null
            $script:pushRequest=$null
        }
    }
    $now=[DateTime]::UtcNow
    if (($now-$script:lastPush) -lt $script:minPushInterval) { return }
    $playing=($script:state.playing -eq $true)
    $title=if($playing){[string]$script:state.title}else{''}
    $artist=if($playing){[string]$script:state.artist}else{''}
    if($title.Length -gt 150){$title=$title.Substring(0,150)}
    if($artist.Length -gt 120){$artist=$artist.Substring(0,120)}
    $payload=@{title=$title;artist=$artist;playing=$playing}|ConvertTo-Json -Compress
    if ($payload -eq $script:lastFingerprint -and ($now-$script:lastPush) -lt $script:heartbeat) { return }
    $script:lastFingerprint=$payload
    $script:lastPush=$now
    try {
        $script:pushRequest=[System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Post,$script:pushUrl)
        $script:pushRequest.Headers.Authorization=[System.Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer',$script:pushToken)
        $script:pushRequest.Content=[System.Net.Http.StringContent]::new($payload,[System.Text.Encoding]::UTF8,'application/json')
        $script:pushTask=$script:pushClient.SendAsync($script:pushRequest)
    } catch { if($null -ne $script:pushRequest){$script:pushRequest.Dispose()};$script:pushRequest=$null;$script:pushTask=$null }
}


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
        if ($null -ne $script:pushClient) { Update-Track; Publish-Track }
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
} finally { $listener.Stop(); if($null -ne $script:pushClient){$script:pushClient.Dispose()}; if($null -ne $script:pushRequest){$script:pushRequest.Dispose()} }
