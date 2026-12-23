# Pausenbildschirm (große Pause-Szene)

Eine eigene OBS-Szene für die Pause: Dein Spielbild wird **verkleinert** in einen gelb gerahmtes Fenster links oben gesetzt, der **Chat** steht **groß** rechts daneben, unter dem Bild stehen der Pausentext, ein Countdown und ein Fortschrittsbalken.

## Einrichten (einmalig)
1. In OBS eine neue **Szene „Pause“** anlegen.
2. Dein Spielbild (dieselbe Quelle wie in der Hauptszene, z. B. „Bildschirmaufnahme“ oder „Spielaufnahme“) in die Szene holen und **verkleinern**: Größe **1152 × 648**, Position **links 60, oben 60** (Rechtsklick → Transformieren → Transformation bearbeiten). Auch Kamera oder anderes darf mit hinein.
3. **Darüber** eine **Browserquelle** anlegen: Adresse `https://wache.ehrlichverwirrt.de/pausenscreen`, Breite 1920, Höhe 1080. Sie füllt das ganze Bild; der Rahmen hat ein Fenster, durch das dein verkleinertes Spielbild zu sehen ist.
4. Mit `?guide` hinter der Adresse siehst du beim Einrichten einen grünen Kasten, wo das Spielbild hin soll (danach wieder entfernen).
5. Im Admin muss das **Chat-Overlay** eingeschaltet sein (sonst steht im Chat-Kasten ein Hinweis).

## Benutzen
- Zur Pause in OBS auf die Szene „Pause“ wechseln.
- Text und Zeit wie beim kleinen Pause-Overlay: im Chat `!pause 5 Essen holen` und `!weiter` (nur Mods), oder im Admin unter Overlays → Pause. Ohne Text steht „Kurze Pause“, ohne Zeit gibt es keinen Countdown.
- Ist die Zeit um, steht „Gleich geht es weiter“.
- Das kleine Pause-Overlay (`/pause`) bleibt unverändert, du kannst beides benutzen.

## Aufbau-Animation (ca. 11 Sekunden)
Beim Laden der Seite und immer, wenn eine neue Pause beginnt, baut sich der Bildschirm auf: Ein **Kran** hebt den Chat von unten herein, ein **Kipper** schüttet Kies ins Fenster fürs Spielbild und fährt wieder weg, der Kies sinkt ab und gibt dein Spielbild frei, zuletzt fährt die Pausenkarte herein. Danach bleibt alles ruhig stehen.
- Damit sie bei **jedem Wechsel auf die Szene „Pause“** läuft: in OBS die Browserquelle öffnen (Rechtsklick → Eigenschaften) und **„Browser aktualisieren, wenn Szene aktiv wird“** anhaken.
- Dein Spielbild ist in den ersten Sekunden unter dem Kies verdeckt, es erscheint erst am Ende der Animation.
- `?intro=0` hinter der Adresse schaltet die Animation ab.

## Hintergrund austauschen
- Standard ist der blaue **Bauplan** (wie beim Startbildschirm).
- `?bg=start`: nimmt den Hintergrund, den du im Admin beim **Startbildschirm** hochgeladen hast (Bild oder animierte HTML-Datei wie „Werkstattwand“ oder „Nachtlager“). So tauschst du ihn an einer Stelle für beide Bildschirme.
- `?bg=https://…`: ein eigenes Bild oder eine animierte HTML-Datei (Adresse endet auf `.html`) von einer Internetadresse. Bei beiden Wegen braucht der OBS-Rechner Internet, wenn die Datei Bilder von außen nachlädt. Das Fenster fürs Spielbild bleibt immer frei.

## Zusätze
- `?demo`: Beispiel mit Chat und Countdown. `?alpaka=0`: Chat ohne Alpakas.
- Die Seite passt sich jeder Größe an (Seitenverhältnis 16:9).
