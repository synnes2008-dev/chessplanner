# Chess Planner iOS (Stage 4)

Eigenständige iPhone-App: Chess.com läuft **in der App** (WKWebView), der Zug-Planer ist als Overlay eingebettet,
Stockfish 19 Lite (WASM, single-threaded) rechnet lokal auf dem Gerät.

## Was in Stage 4 geändert wurde

| Bereich | Änderung | Warum |
|---|---|---|
| Engine | Stockfish läuft in einem **eigenen, App-internen WebView** (`Engine/host.html`) und spricht über eine native Brücke mit dem Planer | Der alte Weg (Blob-Worker in der chess.com-Seite, `importScripts` von `http://127.0.0.1`) hing an chess.com-CSP, Mixed-Content und Blob-Worker-Regeln – drei mögliche Ausfallstellen, die nur ein iPhone-Test klären konnte |
| Swift | `confirm()`/`alert()`-Dialoge, `target=_blank`, `window.open`-Popups (Google/Apple-Login), Content-Process-Neustart, Server-Neustart nach Hintergrund | Ohne `WKUIDelegate` liefert `confirm()` in WKWebView immer `false` – der Freunde-Modus ließ sich nie bestätigen |
| Navigation | Nur der Hauptframe wird eingeschränkt (chess.com + Login-Anbieter), Unterframes frei; fremde Links öffnen in Safari | Der alte Guard hätte Captchas und „Mit Google anmelden“ blockiert |
| Sicherheit | Der „Partie beendet“-Latch gilt nur noch für URLs mit Partie-ID; UCI-Befehle von der Seite werden gefiltert | Siehe unten |
| UI | Touch-Ziele ≥ 32 px, Panel scrollt, Startposition unter dem Brett, Pfeil folgt beim Scrollen/Drehen | iPhone-Bedienung |
| Build | `project.yml` (XcodeGen) + GitHub-Actions-Workflow erzeugt eine **unsignierte IPA** | Kein Mac nötig |

Unverändert: Planer-Logik, Genauigkeit, Premove, Fehlerliste, Spielmodus-Schutz (Bot, Analyse, beendete Partien;
laufende Partien gegen Menschen bleiben aus; Freunde-Modus nur mit Bestätigung).
Es gibt keine Tarnung des Datenverkehrs und keine Umgehung von Chess.com-Erkennung.

## IPA bauen (Windows, kostenlos, ohne Mac)

1. Auf github.com ein **öffentliches** Repository anlegen (kostenlose macOS-Runner sind für öffentliche Repos gedacht).
2. Den **Inhalt** dieses Ordners hochladen (so, dass `project.yml` und `.github/` direkt im Hauptverzeichnis liegen).
   Per Weboberfläche: *Add file → Upload files*, den ganzen Ordnerinhalt hineinziehen (versteckter Ordner `.github` muss in Explorer sichtbar sein).
3. Reiter **Actions → „Build unsigned IPA“ → Run workflow**. Dauer ca. 5–10 Minuten.
4. Nach Erfolg im Lauf unter **Artifacts** `ChessPlanner-unsigned-ipa` herunterladen und entpacken → `ChessPlanner-unsigned.ipa`.
5. Schlägt der Lauf fehl: Artifact `build-log` herunterladen bzw. die roten Zeilen im Lauf kopieren und mir schicken.

## Installieren (Sideloadly)

1. iPhone: *Einstellungen → Datenschutz & Sicherheit → Entwicklermodus* einschalten (Neustart).
2. Sideloadly (Windows) öffnen, iPhone per USB verbinden, `ChessPlanner-unsigned.ipa` hineinziehen, Apple-ID eingeben, *Start*.
3. iPhone: *Einstellungen → Allgemein → VPN & Geräteverwaltung* → deinem Entwicklerprofil vertrauen.

Kostenlose Apple-ID: Die App läuft **7 Tage**, dann in Sideloadly neu installieren (gleiche Bundle-ID → Daten/Login bleiben normalerweise erhalten);
maximal 3 selbst signierte Apps gleichzeitig. Bundle-ID bei Bedarf in Sideloadly (Advanced Options) ändern.

## Erster Test auf dem iPhone

1. App starten → Chess.com lädt, anmelden (E-Mail/Passwort; „Mit Google“ kann Google in WebViews ablehnen).
2. `chess.com/play/computer` öffnen → Panel „♞ Planer“ erscheint, Punkt wird grün, Zug + Pfeil.
3. Meldet das Panel „Engine-Fehler: …“, bitte den genauen Text schicken.

## Nicht auf Hardware geprüft

Der Swift-Code wurde nicht kompiliert und nichts lief auf einem iPhone. In Chromium getestet wurden: Brücke + `host.html` + echtes Stockfish,
Planer-Analyse, Zugbewertung, Pfeil, Spielmodus-Schutz, UCI-Filter. Offen bleibt: Kompilierung, WKWebView-Verhalten, chess.com-DOM auf dem Gerät.

## Lizenzen

Stockfish.js 19 (GPL-3.0, Lizenztext in `ChessPlannerIOS/Resources/Engine/STOCKFISH-LICENSE.txt`) und chess.js 0.10.3 (BSD).
Ein öffentliches Repository mit dem Quelltext erfüllt die GPL-Anforderung für die Weitergabe der Engine.
