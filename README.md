# Leseplatz

Kleine Demo: Ein Sprachmodell läuft **im Browser**, und die Seite spricht als **MCP-Client** mit dem öffentlichen Microsoft-Learn-Server.

## Architektur

```text
Browser-Tab
  ├─ transformers.js          Modell (WebGPU, sonst WASM)
  │    └─ Cache API           Gewichte unter "transformers-cache"
  └─ @modelcontextprotocol/sdk
       Streamable HTTP, ohne Anmeldung
            └─ https://learn.microsoft.com/api/mcp
                 microsoft_docs_search
                 microsoft_docs_fetch
                 microsoft_code_sample_search
```

Ablauf einer Frage:

1. Ist ein Modell geladen, formuliert es einen Werkzeugaufruf als JSON. Die Werkzeugliste kommt live von `tools/list`, sie ist nicht fest verdrahtet.
2. Klappt das nicht, ruft die Seite das Suchwerkzeug direkt mit der Frage auf.
3. Titel, Links und Auszüge der MCP-Antwort werden roh angezeigt.
4. Ist ein Modell geladen, schreibt es daraus eine deutsche Antwort.

## Lokal starten

Node 20 oder neuer.

```bash
npm install
npm run dev
```

Die Seite liegt auf [http://localhost:5173](http://localhost:5173).

`npm run build` prüft die Typen und schreibt `dist/`. `npm run preview` liefert diesen Ordner aus.

## Deploy

Es gibt keinen eigenen Server. `dist/` ist eine statische Seite. Modellgewichte kommen vom Hugging-Face-Hub, die Dokumentation von Microsoft Learn. Beides ruft der Browser selbst auf. Der Host muss dafür nichts proxyen, solange der Learn-Server die CORS-Header wie unten schickt.

Die Basis der Asset-Pfade ist `VITE_BASE`. Ohne die Variable ist sie `./`, damit `npm run dev` unter `http://localhost:5173/` funktioniert. Für GitHub Pages:

```bash
VITE_BASE=/Leseplatz/ npm run build
VITE_BASE=/Leseplatz/ npm run preview
```

Die Vorschau liegt dann auf [http://localhost:4173/Leseplatz/](http://localhost:4173/Leseplatz/).

## GitHub Pages

Die Action `.github/workflows/deploy.yml` baut bei jedem Push auf `main` mit `VITE_BASE=/Leseplatz/` und veröffentlicht `dist`. Rohdateien aus dem Repository (unverändertes `index.html`, `/src/main.ts`) funktionieren auf Pages nicht.

1. Den Stand auf den Branch `main` des GitHub-Repositories pushen.
2. Unter Settings → Pages → Source **GitHub Actions** wählen.
3. Nach dem grünen Lauf liegt die Seite unter `https://<benutzer>.github.io/Leseplatz/`.

Heißt das Repository anders, in der Workflow-Datei `VITE_BASE` auf `/<repository>/` setzen.

## Transkription (Unterseite)

Unter `/Leseplatz/transkription/` liegt eine Spracherkennung, die komplett im Browser läuft (Whisper über transformers.js). Sie ist ein zweiter Einstiegspunkt im selben Vite-Build (`build.rollupOptions.input`), kein eigenes Repository.

- Code: `src/transkription/` (`main.ts`, `asr.worker.ts`, `llm.worker.ts`, `dictionary.ts`, `modes.ts`, `style.css` und Hilfsmodule). Seite: `transkription/index.html`.
- Daten: `public/transkription/woerterbuch-start.json` (65 Starteinträge) und `modes.json` (Schreibstile). Sie werden über `import.meta.env.BASE_URL` geladen.
- Spracherkennung: Whisper small (WebGPU) oder Whisper base q8 (WASM, ein Thread). Datei (wav, mp3, m4a, mp4) oder Mikrofon, 16 kHz Mono, Fenster von 30 Sekunden, Sprache Deutsch oder English.
- Lernendes Wörterbuch in IndexedDB: Wort anklicken, korrigieren, "Immer" oder "Nur hier". Export und Import als JSON.
- Export: TXT, SRT, VTT, JSON, Markdown.
- Schreibstile aus `modes.json` laufen nur mit WebGPU (Qwen2.5 1.5B). Ohne WebGPU gibt es nur "Original".
- Live-Modus: Sprechpausen schneiden Abschnitte. Bei Dauersprechen erscheint alle neun Sekunden ein graues Zwischenergebnis. Sehr leise Abschnitte und typische Stille-Sätze („Untertitel …“, „Thanks for watching“) werden verworfen.
- Aufnahme zeigt den Text sofort: grauer Zwischentext (WebGPU alle 3 s, CPU nach jedem fertigen Lauf), endgültige Abschnitte ersetzen ihn. Optional wird nach dem Stopp automatisch kopiert (Einstellungen auf der Seite).
- Das Sprachmodell für Schreibstile (Qwen2.5 0.5B oder 1.5B) wird erst nach Zustimmung auf der Seite geladen. Es gibt keine Browser-Dialoge mehr.
- Das Transkript bleibt nach einem Reload erhalten (IndexedDB, ohne Audio). „Transkript leeren“ löscht es.
- Start robust: Runtime-, Cache- und Datenbankprüfung haben Zeitlimits und laufen nach dem Aufbau der Seite. Hängt eine davon, bleibt die Seite benutzbar.
- Bauanleitung und Hintergrund: `docs/transkription/ANLEITUNG.md`.
- Tests: `npm test` (Wörterbuch und Schreibstile).

Safari/WebKit ließ sich hier nicht testen (Browser-Download gesperrt), getestet wurde mit Chromium und künstlich hängenden APIs. Nicht enthalten: automatische Spracherkennung, Whisper-Startprompt. Whisper und Qwen konnten in der Entwicklungsumgebung nicht geladen werden (Hugging Face war gesperrt). Seitenaufbau, Wörterbuch und Worker-Start sind getestet, die Erkennungsqualität und die WebGPU-Pfade nicht.

## CORS

Geprüft am 13. Dezember 2026 gegen `https://learn.microsoft.com/api/mcp`:

- `OPTIONS` mit `Origin: http://localhost:5173` antwortet `204`.
- `Access-Control-Allow-Origin: *`
- `Access-Control-Allow-Methods: POST`
- `Access-Control-Allow-Headers` spiegelt `content-type`, `accept`, `mcp-session-id`, `mcp-protocol-version`.
- `Access-Control-Expose-Headers` enthält `mcp-session-id`.

Damit darf die Seite `initialize`, `tools/list` und `tools/call` per POST direkt senden. Ein Proxy ist nicht nötig. Die Oberfläche zeigt „direkt aus dem Browser, ohne Proxy“, sobald die Werkzeuge da sind.

`Access-Control-Allow-Methods` ist nur `POST`. Der optionale GET-Ereignisstrom und ein DELETE zum Beenden der Sitzung lösen im Browser einen Preflight aus, der scheitert, obwohl GET am Server selbst `405` liefert. Der Client beantwortet GET und DELETE deshalb lokal mit `405`. Das ist genau der Fall, den das SDK als „nicht angeboten“ behandelt. Die JSON-RPC-Aufrufe gehen weiter direkt an Learn.

Fällt der direkte Aufruf in einem anderen Netz aus, reicht in `vite.config.ts` ein Proxy und in der Oberfläche die gleiche Pfadänderung:

```ts
server: {
  proxy: {
    "/api/mcp": {
      target: "https://learn.microsoft.com",
      changeOrigin: true,
    },
  },
},
```

## Modelle

| Modell | Wann | Download |
| --- | --- | --- |
| SmolLM2 135M | nur Schnelltest | etwa 170 MB, q4, WASM |
| SmolLM2 360M | klein, mit WebGPU brauchbar | etwa 260 MB, q4f16, GPU |
| Qwen2.5 0.5B | Voreinstellung ohne WebGPU, empfohlen | etwa 460 MB auf der GPU, etwa 750 MB auf der CPU |
| Qwen2.5 1.5B | Voreinstellung mit WebGPU | etwa 1,1 GB auf der GPU (geschätzt) |

Die Gewichte liegen in der Cache API (`transformers-cache`). „Cache leeren“ löscht nur das gewählte Modell. Ein Neuladen der Seite lädt ein bereits gespeichertes Modell nicht erneut herunter; der Ladebalken liest dann aus dem Cache.

WebGPU wird über `navigator.gpu.requestAdapter()` geprüft. Fehlt es, steht das in der Oberfläche, und die Inferenz geht auf WASM mit einem Thread. Mehrere WASM-Threads bräuchten Cross-Origin-Isolation, und die würde die Learn-Antworten blockieren.

## Grenzen

- Ohne Grafikkarte ist die Antwort langsam, und der Tab kann während der Berechnung kurz stocken. Die Laufzeit rechnet im Hauptthread.
- 135M und 360M sind kleine Modelle. Die Antwort kann danebenliegen, auf Englisch bleiben oder die Notizen nachsprechen. Die Trefferliste ist die Quelle. Qwen 0.5B und 1.5B folgen Anweisungen deutlich besser.
- Die Auszüge für das Modell sind gekürzt, damit der Kontext klein bleibt. In der Liste steht mehr Text.
- Der erste Aufruf braucht Netz zu Hugging Face (Modell, ONNX-Runtime) und zu Microsoft Learn.

## Lizenz

Privates Forschungs- und Schulungsprojekt. Für den eigenen Quellcode gilt die [MIT-Lizenz](LICENSE). Modelle und externe Dokumentation behalten ihre jeweiligen Lizenzen.

## Nutzung und Haftung

Mit der Veröffentlichung meiner Beiträge übernehme ich **keine Garantie** für Fehlerfreiheit, Sicherheit oder Eignung für einen bestimmten Zweck. Ich verpflichte mich damit auch nicht zu Support, Wartung oder Updates.

Bei **leichter Fahrlässigkeit** hafte ich nur für die Verletzung wesentlicher Vertragspflichten. Wesentlich sind Pflichten, die eine ordnungsgemäße Durchführung des Vertrags erst ermöglichen und auf deren Einhaltung die andere Vertragspartei regelmäßig vertrauen darf. Der Ersatz ist dann auf den bei Vertragsschluss vorhersehbaren, vertragstypischen Schaden begrenzt.

Diese Grenzen gelten **nicht** bei Vorsatz, grober Fahrlässigkeit, Schäden aus der Verletzung von Leben, Körper oder Gesundheit, arglistig verschwiegenen Mängeln oder im Umfang einer übernommenen Garantie. Dieselben Regeln gelten für das Verhalten meiner gesetzlichen Vertreter und Erfüllungsgehilfen.

Zwingende gesetzliche Ansprüche, insbesondere aus der Produkthaftung, bleiben unberührt. Diese Hinweise ändern keine Lizenz und erweitern meine Haftung nicht.

[Impressum](https://godmodeai2025.github.io/MarkZimmermann/#haftung)
