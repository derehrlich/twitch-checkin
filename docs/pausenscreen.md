# Pausenbildschirm (große Pause-Szene)

Eine eigene OBS-Szene für die Pause: Dein Spielbild wird **verkleinert** in einen Holzrahmen links oben gesetzt, der **Chat** steht **groß** rechts daneben, unter dem Bild stehen der Pausentext, ein Countdown und ein Fortschrittsbalken.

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

## Zusätze
- `?demo`: Beispiel mit Chat und Countdown. `?alpaka=0`: Chat ohne Alpakas.
- Die Seite passt sich jeder Größe an (Seitenverhältnis 16:9).
