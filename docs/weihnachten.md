# Weihnachts-Overlay

Zwei Browserquellen mit durchsichtigem Hintergrund und sanfter Bewegung (blinkende Lichter, fallender Schnee, funkelnder Stern). Beide brauchen keine Einstellungen und nichts im Admin; die Adressen stehen im Admin unter Overlays → OBS-Adressen.

| Adresse | Was | Größe der Browserquelle |
|---|---|---|
| `https://wache.ehrlichverwirrt.de/weihnachten-girlande` | Tannengirlande oben mit Kugeln, Schleifen, Lichterkette | Breite 1920, Höhe 144 |
| `https://wache.ehrlichverwirrt.de/weihnachten-schnee` | Schneelandschaft unten auf dem Alpaka-Brett: Weihnachtsbaum mit Stern und Geschenken, Lichterkette, Büsche, Schneeflocken | Breite 1920, Höhe 104 |

## So geht's (OBS oder Meld Studio)
1. Neue Quelle → **Browser** → bei **URL** die Girlanden-Adresse eintragen. Breite 1920, Höhe 144.
2. Ganz oben an den Rand schieben (bei deinem Holzrahmen etwa 8 Pixel nach unten).
3. Noch eine Browserquelle mit der Schnee-Adresse: Breite 1920, Höhe 104. Ganz unten an den Rand schieben.
4. **Reihenfolge der Ebenen:** Schnee **über** dein Overlay, aber **unter** die Alpakas und die Kamera. Dann laufen die Alpakas durch den Schnee und der Baum verschwindet nicht hinter der Kamera.

Wenn etwas nicht genau passt: Quelle anklicken und mit der Maus verschieben oder an den Ecken ziehen.

Nach Weihnachten die beiden Quellen in OBS einfach ausblenden (Auge-Symbol) – nächstes Jahr wieder einblenden.

Technik: `public/weihnachten-girlande.html` und `public/weihnachten-schnee.html`, reine SVG-Bilder mit CSS-Bewegung, kein JavaScript, keine Daten vom Server.
