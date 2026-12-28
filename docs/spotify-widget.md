# Spotify – Gerade läuft (Musik-Titelanzeige)

Unter **Overlays → Musik-Titelanzeige** kann der Windows-Helfer als ZIP
heruntergeladen werden. In **OBS-Adressen** gibt es die kopierbare Adresse
`http://127.0.0.1:8766/` (600 × 140 Pixel).

## Einrichtung auf dem OBS-PC
1. Windows-ZIP vollständig entpacken.
2. Spotify Desktop öffnen und einen Titel abspielen.
3. `Start_Widget.cmd` starten und das Fenster offen lassen.
4. Die OBS-Adresse als eigene Browserquelle (600 × 140 Pixel) hinzufügen.
5. Titelwechsel testen. Das Overlay erscheint nur bei neuen Titeln, blendet
   nach 8 Sekunden aus und bleibt bei Pause unsichtbar.
   Mit `?seconds=12` wird die Dauer angepasst (3–30 Sekunden).

Die lokale Demo ist unter `http://127.0.0.1:8766/?demo=1` verfügbar.
Die Diagnose `http://127.0.0.1:8766/now-playing.json` zeigt ausschließlich
Titel, Interpret, Wiedergabe- und Verfügbarkeitsstatus.

## Architektur und Datenschutz
Die Stadtwache stellt lediglich Download, Einrichtung und die OBS-Adresse
bereit. Der Windows-Helfer nutzt Windows GlobalSystemMediaTransportControls,
filtert ausschließlich Spotify-Sitzungen und liefert auf Loopback
(127.0.0.1, Standardport 8766) ein lokales JSON an die Browserquelle.
Kein Spotify-API-Schlüssel, keine Accountdaten, keine Übermittlung an die
Stadtwache, keine Portweiterleitung, kein Audiosignal.

Die lokale Quelle ist bewusst keine URL mit Stadtwache-Host: Spotify läuft
auf dem Streaming-PC, nicht auf CasaOS. Die anderen OBS-Adressen verwenden
weiterhin wie zuvor den Stadtwache-Host.

Die Quellen des Helfers liegen unter `tools/spotify-widget/`. Bei Änderungen
das ZIP ausschließlich aus diesen sieben Dateien neu packen und in
`public/spotify-widget.zip` ersetzen. Die Jersey-15-Schrift ist mit ihrer
SIL Open Font License beigefügt.

## Teststatus
Browser-Test der Ein-/Ausblendung, Titelwechsel, Duplikatunterdrückung,
Pause und Text-Escaping sowie Admin-Tab, Kopieradresse und ZIP-Download
mit Testdaten durchgeführt. Die Windows-Spotify-Livesitzung muss einmal auf
dem tatsächlichen OBS-PC getestet werden. Spotify Desktop muss die lokale
Windows-Mediensitzung bereitstellen. Spotify-Webplayer wird absichtlich
nicht ausgelesen.

Die Anzeige enthält keine Musik und erteilt keine Rechte für öffentliche
Musikwiedergabe. Quelle und Rechte für den Stream separat prüfen.
