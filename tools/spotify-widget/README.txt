EHRLICHVERWIRRT | SPOTIFY-TITELANZEIGE
====================================
Voraussetzung: Windows 10 (ab 1809) oder Windows 11 und Spotify Desktop.
Das Widget liest ausschliesslich Titel/Interpret/Wiedergabestatus der
lokalen Spotify-Mediensitzung. Es greift weder auf Audio noch auf den
Spotify-Account zu, benoetigt keinen API-Key und sendet nichts ins Internet.

1. ZIP vollstaendig entpacken (nicht aus dem ZIP starten).
2. Spotify Desktop auf dem Streaming-PC oeffnen und einen Titel abspielen.
3. Start_Widget.cmd doppelklicken. Das Fenster offen lassen.
4. OBS > Quellen > + > Browser > "Spotify - Gerade laeuft".
   URL: http://127.0.0.1:8766/
   Breite 600, Hoehe 140, transparenter Standardhintergrund.
   Als eigene Quelle oberhalb des Gameplays an gewuenschter Stelle platzieren.
   "Quelle herunterfahren wenn nicht sichtbar" und
   "Browser aktualisieren wenn Szene aktiv wird" deaktivieren,
   wenn die Einblendung beim Szenenwechsel nicht erneut starten soll.
5. Titelwechsel testen. Das Schild erscheint 8 Sek. und verschwindet.
   Flaeche bleibt sonst komplett durchsichtig. Bei Pause versteckt es sich.
   Andere Dauer: http://127.0.0.1:8766/?seconds=12 (3 bis 30 Sekunden).
   Test ohne echte Musik: http://127.0.0.1:8766/?demo=1

Falls nichts angezeigt wird:
- Spotify Desktop (nicht Webplayer) mit Wiedergabe auf diesem PC nutzen.
- Die Windows-Mediensitzung muss Spotify erkennen: bei Lautstaerke/
  Medientasten sollte Windows Titel und Interpret anzeigen.
- Im Start-Fenster erscheint ein Titelwechsel als "Spotify: ...".
- http://127.0.0.1:8766/now-playing.json im lokalen Browser aufrufen.
  Wenn available=false, stellt Spotify/Windows gerade keine Daten bereit.
- Kein Administrator, kein Portforwarding und kein Firewall-Freischalten
  noetig. Die Anwendung lauscht ausschliesslich auf 127.0.0.1.
- Beenden: Fenster schliessen. Keine Autostart- oder Systemaenderungen.
- PowerShell ExecutionPolicy Bypass wird nur fuer diesen gestarteten
  Prozess genutzt, nicht als globale Einstellung.

Browserverhalten mit Testdaten geprueft: Titelwechsel, Ausblenden, Pause,
lange Texte, keine Wiederholung gleicher Titel und sichere Textanzeige.
Die echte Windows/Spotify-Sitzung ist am Streaming-PC noch zu testen.

Hinweis: Nur Titelanzeige, keine Musiklizenz. Spotify selbst ist fuer die
private Nutzung vorgesehen; fuer oeffentlich ausgestrahlte Musik muessen
die Rechte und die erlaubte Wiedergabequelle separat geklaert sein.
Jersey 15 Schrift unter SIL Open Font License (beiliegend).
