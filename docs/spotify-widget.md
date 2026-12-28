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
Kein Spotify-API-Schlüssel, keine Accountdaten, keine Portweiterleitung und kein Audiosignal. Optional kann der Nutzer eine eigene Stadtwache für den Chat-Befehl koppeln (siehe unten). Ohne Kopplung wird nichts an die Stadtwache übertragen.

Die lokale Quelle ist bewusst keine URL mit Stadtwache-Host: Spotify läuft
auf dem Streaming-PC, nicht auf CasaOS. Die anderen OBS-Adressen verwenden
weiterhin wie zuvor den Stadtwache-Host.

Die Quellen des Helfers liegen unter `tools/spotify-widget/`. Bei Änderungen
das ZIP ausschließlich aus den mitgelieferten Programm-, Start-, Schrift- und Anleitungsdateien neu packen und in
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

## Chat-Befehl und Musikwunschliste (Version 2)
- Unter **Musik-Titelanzeige → Einstellungen** den Titelbefehl und/oder
  die Musikwünsche einschalten und speichern. Die globalen Schalter
  Chat-Befehle und Chatnachrichten müssen ebenfalls an sein.
- Standardbefehle: `!song` (aktuell spielender Titel und Interpret) und
  `!songwunsch https://open.spotify.com/track/…` (Wunsch einreichen).
  Die Befehlswörter lassen sich ändern; nicht mit vorhandenen Befehlen
  doppelt belegen.
- Für `!song` einen neuen dedizierten Verbindungsschlüssel im Admin erzeugen,
  einmal kopieren, im **neuen** ZIP `Chat_Koppeln.cmd` starten und die
  HTTPS-Hauptadresse der eigenen Stadtwache samt Schlüssel eingeben.
  Den Schlüssel nicht im Chat veröffentlichen. Er wird lokal per Windows
  DPAPI verschlüsselt, der Server speichert nur einen Hash. Keine Spotify-
  oder Admin-Zugangsdaten erforderlich. Danach Helfer neu starten.
- Der Helfer sendet bei Titelwechsel und spätestens alle 20 Sekunden den
  aktuellen Titel, Interpret und Wiedergabestatus. Ohne Signal zeigt
  `!song` nach 60 Sekunden keine veralteten Titel mehr. Es gibt keinen
  Hörverlauf; Schlüssel und aktuelle Metadaten sind nicht im Backup.
- Kopplung im Admin widerrufen oder am PC `Chat_Trennen.cmd` ausführen und
  den Helfer neu starten. Ohne Kopplung ist das lokale Widget unabhängig
  weiterhin nutzbar.
- Die Wunschliste benötigt keine Kopplung. Sie nimmt ausschließlich direkte
  HTTPS-Spotify-Tracklinks auf `open.spotify.com/track/…` an. Intelligente
  Link-Weiterleitungen und fremde URLs werden nicht geöffnet oder abgefragt.
  Der Link wird normalisiert; maximal drei offene Wünsche pro Person und
  200 Einträge insgesamt. Duplikate werden verhindert. Die normale
  Link-Moderation macht ausschließlich für den aktivierten, gültigen
  Wunschbefehl eine Ausnahme; andere Moderationsregeln bleiben aktiv.
- Im Admin kannst du einen Track manuell öffnen, annehmen, als gespielt
  markieren, ablehnen oder nach Bestätigung entfernen. Keine automatische
  Musikwiedergabe. Ohne optionale Playlist-Verbindung keine Änderungen an deinem Spotify-Konto.
- Einträge der Wunschliste sind Bestandteil des Admin-Backups.

## Optionale Wunschplaylist

Die bisherige Windows-Kopplung bleibt unabhängig. Erstelle mit Spotify Premium im [Developer Dashboard](https://developer.spotify.com/dashboard) eine persönliche App und trage in deren Redirect URI die in Stadtwache unter **Overlays → Musik-Titelanzeige → Spotify-Wunschplaylist** angezeigte HTTPS-Adresse ein. Dort Client-ID (kein Client Secret) und den Link oder die ID deiner eigenen privaten Playlist speichern. Dann „Mit Spotify verbinden“ klicken und nur die Playlist-Rechte bestätigen. Die Verbindung ist optional; die lokale Wunschliste funktioniert auch ohne sie.

Bei Annahme eines Links (auch in der **Live-Regie**) prüft der Bot zuerst, ob die gespeicherte Playlist weiterhin deine eigene private Playlist ist, prüft den aktuellen Inhalt, fügt ausschließlich diesen Titel bei Bedarf hinzu und liest die Playlist zur Bestätigung zurück. Er startet keine Wiedergabe. Bei Fehler bleibt der Wunsch angenommen; der getrennt ausgewiesene Spotify-Abgleich kann erneut geprüft werden. Schon vorhandene Titel werden nicht dupliziert. Ein unklarer Netzwerkausgang wird nicht blind wiederholt; ein erneuter manueller Versuch prüft zuerst den Playlist-Inhalt. Bereits angenommene Wünsche aus der Zeit vor der Kopplung kannst du gezielt über „Spotify erneut prüfen“ übernehmen. Ablehnen, Spielen markieren oder Trennen entfernt keine Tracks. Der Spotify-Token bleibt verschlüsselt in einem separaten, nicht exportierten Speicherbereich; bei Änderung des Admin-/Session-Schlüssels muss neu gekoppelt werden. Ein zufälliger, langer SESSION_SECRET wird empfohlen. Widerruf in Spotify unter „Apps“ möglich. Nur eigene private Playlists sind zugelassen.
