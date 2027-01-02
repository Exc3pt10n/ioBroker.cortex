# ioBroker.cortex – Konzept

> **Cortex beobachtet wiederkehrende manuelle Aktionen und schlägt die Automatisierungen vor,
> die dem Benutzer die meisten Handgriffe sparen.**

Stand: 2026-12-19 · Phase: Testbetrieb beim Benutzer, Beta 0.1.0 in Vorbereitung · ✅ entschieden · ❓ offen · 🔬 im Prototyp zu prüfen

## Was Cortex ist

Cortex beobachtet, wie die Bewohner ihr Smart Home **von Hand** bedienen, und schlägt daraus höchstens
**5 Automatisierungen** vor, die sich lohnen würden. Cortex handelt nie eigenmächtig – die Entscheidung trifft der
Benutzer. Ab Version 0.2 kann er einen Vorschlag mit einem Klick umsetzen; Cortex führt die Automation dann selbst
aus und prüft, ob sie passt (siehe „Umsetzen mit einem Klick“).

Cortex nutzt keine Cloud-KI. Alle Entscheidungen werden lokal aus den Beobachtungen des Smart Homes abgeleitet.
Dadurch bleiben die Daten im Haus und jede Empfehlung ist nachvollziehbar („an 14 von 17 Werktagen …“).

Leitfragen des Benutzers:

- Was hat mein Smart Home gelernt?
- Welche Automatisierung sollte ich erstellen?

## Wie Cortex lernt

1. **Beobachten** – Aktionen (Licht, Schalter, Dimmer, Rollladen) und Auslöser (Bewegung, Tür, Fenster)
2. **Unterscheiden** – hat ein **Mensch** oder ein **Skript** geschaltet? Nur menschliche Handgriffe zählen.
3. **Muster finden** (nachts, einmal am Tag)
   - Zeitmuster: „Wohnzimmerlicht werktags ca. 20 Min. nach Sonnenuntergang“
   - Auslöser → Aktion: „Bewegung im Flur → Flurlicht an, wenn es dunkel ist“
4. **Vorschlagen** – sortiert nach eingesparten Handgriffen pro Woche

## Oberflächen

| | Rolle |
|---|---|
| ioBroker-Admin | Konfiguration. Die erste Version wird **vollständig** im Admin bedient – auch Vorschläge annehmen, bearbeiten, ablehnen. |
| SmartVis | Langfristig die **bevorzugte Benutzeroberfläche** für Cortex. Anbindung über ein Cortex-Profil in SmartVis. |
| States | Alle Ergebnisse stehen als ioBroker-States bereit – für andere VIS und Skripte. |

## Rahmenentscheidungen ✅

| Thema | Entscheidung |
|---|---|
| Unabhängigkeit | Cortex läuft eigenständig auf jedem ioBroker-System; setzt weder SmartVis noch einen History-Adapter voraus |
| Generisch | Keine Sonderlogik für einzelne Adapter oder Installationen. Probleme wie Szenen/Gruppen oder Automationen außerhalb von ioBroker werden allgemein gelöst (Standard-Rollen, `ack`/`from`, Zeitverhalten, Einstellungen) |
| Erkennung | Eigene Erkennung in Cortex über Standard-Rollen (`common.role`) und `enum.rooms`; kein gemeinsames Paket mit SmartVis. `@iobroker/type-detector` nur, falls Rollen in der Praxis nicht reichen |
| Hardware | Raspberry Pi bis Intel NUC; keine hardwareabhängigen Modi (die Last ist klein, siehe Datenhaltung) |
| Altdaten | Kein Import aus history/influxdb/sql; Cortex sammelt selbst |
| Lizenz | **CC BY-NC-SA 4.0** (seit 1.12.2026, vorher MIT): privat frei, kommerzielle Nutzung nur mit Erlaubnis. Damit „Source Available“ statt Open Source im engeren Sinn – bewusste Entscheidung zum Schutz der Arbeit; in ioBroker zulässig und verbreitet |
| Technik | TypeScript, Node ≥ 22; Werkzeuge, Workflows und Konventionen wie ioBroker.smartvis (zentraler Workflow, Verteilung über npm) |
| Analyse | Statistische Auswertung (Zählen, Zeitfenster, Verhältnisse) – keine neuronalen Netze, keine Blackbox |
| Qualität | Lieber kein Vorschlag als ein schlechter: konservative Standard-Schwellwerte |

## Kernproblem: Mensch oder Skript?

Nur **manuelle** Aktionen sind Kandidaten für Vorschläge – sonst schlägt Cortex bestehende Automationen erneut vor.
Version 0.0.1 dient ausschließlich dazu, zu beweisen, dass diese Unterscheidung zuverlässig funktioniert.
Gelingt das nicht, ist jede spätere Mustererkennung wertlos.

Einstufung jedes Ereignisses beim Eingang:

| Signal | Einstufung |
|---|---|
| `ack=false`, `from=system.adapter.javascript.*` / Szenen- und Logik-Adapter | `script` (automatisch) |
| `ack=false`, `from=system.adapter.{web,admin,smartvis,alexa2,…}.*` oder `from=system.user.*` | `ui` (manuell) |
| `ack=true` vom Geräte-Adapter **ohne** vorangegangenen Befehl | `device` – physischer Schalter oder Hersteller-App (manuell) |
| wie `device`, aber höchstens 3 s nach einem Sensor **derselben Instanz** | `external` – Automation der Bridge/Zentrale (Hue-Bewegungsmelder, CCU-Programm); automatisch. Solche Systeme steuern nur eigene Geräte, und ein Mensch braucht länger vom Bewegungsmelder bis zum Schalter |
| `ack=true` vom Geräte-Adapter **nach** einem Befehl | Bestätigung – kein eigenes Ereignis, erbt die Einstufung des Befehls |
| Sensor-Rollen (`sensor.motion`, `sensor.door`, `sensor.window`, …) | `sensor` |
| Befehl eines Adapters, der in keiner Liste steht | `other` – wird in `stats.unknownSenders` angezeigt, damit der Benutzer ihn zuordnen kann |

Mehrere Änderungen eines Adapters innerhalb kurzer Zeit (Standard 2 s) zählen als **eine** Aktion – so werden
Szenen und Gruppen allgemein behandelt, ohne Adapter-Sonderlogik.

Folgen eines Befehls übernehmen dessen Herkunft:

- Meldungen **desselben Geräts** (Status-Kanal, Zwischenstände eines fahrenden Rollladens), solange sie weiterkommen
  (Fenster 10 s, verlängert sich mit jeder Meldung)
- Meldungen **anderer Geräte derselben Instanz** nur unmittelbar danach (2 s): Lampen einer Gruppe oder Szene.
  Länger wäre falsch – eine ganze CCU ist eine Instanz, und ein Wandtaster-Druck kurz nach einem fremden Befehl
  wurde im ersten Test sonst dem Befehl zugeschlagen.

Bekanntes Restrisiko: Mehrere Ausgänge eines Aktors sind *ein* Gerät (z. B. 4 Rollläden an einem HmIPW-DRBL4).
Ein Tastendruck, während ein anderer Rollladen desselben Aktors noch fährt, wird dessen Befehl zugeordnet.

Erkenntnisse aus dem ersten echten System (Homematic IP, Philips Hue, eufy, Alexa, KEBA, Toshiba):

- Die Rolle `switch` wird auch für Einstellungen genutzt (eufy: 78 Kamera-Optionen). Bei `switch` und `state`
  zählen daher nur typische Ausgangs-Schlüssel (`STATE`, `on`, `POWER`, `Switch` …).
- Schreibgeschützte Ist-Zustände (`value.blind`, Status-Kanal mit `STATE`) müssen beobachtet werden: Ein Druck auf
  einen direkt verknüpften Wandtaster ist nur dort sichtbar.
- Die eigenen States von Oberflächen und Sprachassistenten (z. B. Bluetooth-Verbindungen eines Echo) sind keine Geräte.
- Homematic IP legt je Ausgang mehrere virtuelle Kanäle an; ohne Namensabgleich mit der CCU haben Kanäle nur
  Seriennummern als Namen. ❓ Vor 0.1 klären, wie Vorschläge diese Ausgänge benennen.

🔬 Offene Risiken, die der Rekorder klären soll:

- Nicht jeder Adapter setzt `from` zuverlässig (z. B. Polling-Adapter).
- Automationen außerhalb von ioBroker, die nicht auf einen Sensor reagieren (Zeitpläne der Bridge, Licht aus nach
  Ablauf einer Nachlaufzeit), bleiben `device`. Idee für 0.0.x: Zeitpläne sind präzise (täglich 07:00:00 ± wenige
  Sekunden), Menschen streuen.

Die Zuordnung „Adapter → Einstufung“ ist im Admin überschreibbar. Ein **anonymer Export** (ohne Namen, Räume
und Objekt-IDs) erlaubt, die Einstufung auch mit Daten anderer Installationen zu prüfen.

## Erkenntnisse aus dem ersten Tag (Export vom 28.11.2026, 26 h, ein Haushalt)

Der Rekorder zählte 514 „Handgriffe“ in 14 Stunden – tatsächlich waren es geschätzt 40–70 pro Tag. Der Rest sind
Automationen, die zur Aufnahmezeit nicht erkennbar sind, sich aber **nachträglich aus den Rohdaten** eindeutig zeigen.
Entscheidung: Der Rekorder zeichnet roh auf; die folgenden Regeln gehören in die **Auswertung (Bereinigung, erster
Schritt von 0.1)**. Alle Regeln sind generisch, lernen ihre Parameter je Installation und lassen sich in einem Satz
erklären.

| Muster (gefunden) | Regel | Anteil am Tag |
|---|---|---|
| Hue-Bewegungsmelder: 140 s nach Bewegungsende dimmen, 170 s nach Bewegungsende aus (beide Bridges) | **Konstanter Abstand zum Sensor-Ende:** Häuft sich ein Abstand (± 2 s) zwischen dem Ende einer Sensor-Meldung und einer Änderung, ist das eine eingestellte Nachlaufzeit. Gelernt wird nur eine ausgeprägte Häufung (≥ 5 Treffer und ≥ 25 % der Fälle dieses Sensors), sonst passt bei vielen Sensoren immer irgendein Abstand. | ~370 Aktionen |
| Vorwarnung: dimmen, exakt 30 s später aus | **Konstanter Abstand zwischen zwei Änderungen desselben Geräts** (stärkste Häufung) | in der Zeile oben enthalten |
| Fußbodenheizungsaktoren (HmIPW-FAL230): Ventile takten im 15-Minuten-Raster (:06:51, :21:51 …), bis 190×/Tag | **Regelkreis:** sehr häufig (≥ 24/Tag), nie per Befehl, Starts auf festem Zeitraster. Zusätzlich: Ausgänge in einer Funktion „Heizung“ (`enum.functions`, CCU-Abgleich) sind Stellglieder eines Reglers, keine Handgriffe | ~240 Aktionen |
| Smart Scene „Natürliches Licht“: um 20:00 und 22:00 dimmt eine Lampe in vielen kleinen Schritten | **Übergang:** ≥ 5 kleine Änderungen desselben Geräts innerhalb weniger Minuten ohne Befehl | ~20 Aktionen |
| Hue-Gruppen, „Any light on“, „All lights“ ändern sich mit den Lampen | **Mitläufer:** Änderungen einer Instanz innerhalb von 2 s sind eine Aktion | Faktor 3–6 bei Ereignissen |

| Alexa-Routine „Gute Nacht“: Rollladen über ioBroker (`iot`), Hue und Klimaanlage über die Hersteller-Clouds | **Routine:** Änderungen anderer Adapter bis 5 s nach einem Befehl gehören zu diesem Befehl – **ein** Handgriff, nicht drei; verhindert Vorschläge wie „Klimaanlage aus, wenn der Rollladen runterfährt“ | 1 statt 3 |
| Alexa-Routine 6:00 Uhr: Klimaanlage an (über die Toshiba-Cloud, kommt als `device` an) | **Zeitplan:** gleicher State, gleicher Wert, gleiche Uhrzeit (± 90 s um eine tatsächlich vorgekommene Zeit) an mindestens 4 Tagen; gemeldet mit der Mitte der Zeiten, ein Eintrag je State, Wert und Tageszeit. Ein Mensch, der zwischen 21:40 und 21:46 schaltet, fällt nicht darunter (drei Minuten Abstand sind keine Uhrzeit) | braucht mehrere Tage |

Präzisierungen nach den Tests:

- Regelkreis nur für **An/Aus-Ausgänge** (Ventil, Pumpe, Lüfter): Hue-Lampen, die von der Bridge oft gedimmt
  werden, sind keine Regler und müssen von Nachlauf, Vorwarnung und Übergang erfasst werden.
- Einzelne Befehle verbergen keinen Regler (bis 2 % der Änderungen; ein Skript schrieb einmal auf ein Ventil, das
  200-mal am Tag schaltet).
- Ausgänge der Funktion „Heizung“ sind nur Stellglieder, **solange sie takten** (mindestens eine Änderung am Tag):
  ein Heizungs-State, der ein paarmal im Monat wechselt, wurde von Hand geschaltet (Export 28.12.: 10 solche States
  bei 13 „Reglern“). Ein Befehl aus einer Oberfläche auf einen Heizungsausgang bleibt ein Handgriff.
- Ergebnis mit dem ersten Export (26 h): **149 Handgriffe** statt über 3.500 „device“-Ereignissen. Gelernt:
  Nachlauf 142/172 s bzw. 139/169 s (zwei Bridges), Vorwarnung 29 s. Rest: schwächer genutzte Heizkanäle (ab dem
  nächsten Export über die Heizungsfunktion erkannt) und Hue-Aktionen ohne eindeutiges Muster.

Zweiter Export (27.11.–1.12., knapp 4 Tage, ~30.000 Ereignisse):

- Heizungsfunktion greift: 23 Ausgänge markiert, 1.445 Schaltvorgänge als Regler erkannt
- **Zeitplan-Regel bestätigt:** Alexa-Routine Klimaanlage 6:01 gefunden; außerdem Rollläden täglich 17:04/17:06 zu
- Neue Regel **Ziel erreicht:** Meldet ein Gerät genau den Wert, den ein Befehl auf demselben Gerät bis zu 3 Minuten
  vorher gesetzt hat, gehört die Meldung zum Befehl. Anlass: shuttercontrol fährt die Rollläden um ~17:04 (abhängig
  vom Sonnenuntergang); die Endposition kommt nach ~28 s Fahrt ohne Zwischenmeldung – nach Ablauf des 10-s-Fensters.
  Die Zeitplan-Regel hatte das als „täglich 17:04“ erkannt (Automation richtig, Begründung falsch); jetzt bleibt als
  Zeitplan nur die Alexa-Routine 6:01
- Bestätigt (Benutzer): Lichter in Abstellraum/Technikraum/HWR schalten CCU-Programme auf Tastendruck
  (HM-PB-2-WM55-2) – Einstufung „Handgriff“ ist richtig, obwohl ein Programm schaltet
- Neue Regel **Gerät:** Änderungen desselben Geräts innerhalb von 5 s sind eine Aktion (Homematic-Status-Kanal
  meldet 3–4 s nach dem Schaltkanal; jede Schaltung zählte doppelt)
- Ergebnis: ~120 Handgriffe pro Tag. Offen sind vor allem ~80 Hue-Aktionen/Tag 10–40 s nach Bewegungsende – zeitlich
  nicht von einem Menschen am Schalter zu unterscheiden
- ✅ **Taster als Beweis** (umgesetzt): Der Rekorder zeichnet jeden Tastendruck auf (Rollen `button*`, Schlüssel
  `button1…n`/`buttonevent` wie bei Hue-Schaltern). Eine Änderung bis 3 s nach einem Tastendruck ist ein Handgriff –
  **instanzübergreifend**, weil ein CCU-Programm Taster und Aktor verschiedener Schnittstellen verbindet; der Tastendruck
  schlägt auch die 3-s-Sensor-Regel (`external`). Erkenntnisse dabei:
  - Homematic markiert `PRESS_SHORT` als nur schreibbar, ebenso Hue-Szenen und „alert“ – Metadaten unterscheiden sie
    nicht. Unterschieden wird am **Verhalten**: Ein Druck kommt vom Gerät ohne vorherigen Befehl; eine Szene wird per
    Befehl gesetzt und dann bestätigt (zählt nicht).
  - **Virtuelle Tasten der Zentrale** (CCU: 50 Kanäle je Gerät) drücken Programme – sie werden nicht beobachtet
    (Geräte mit mehr als 40 Tasten).
  - Taster, die ioBroker nicht kennt (beim Benutzer: klassische HM-PB-2-WM55-2 ohne eigene Instanz), liefern keinen
    Beweis; ihre Aktionen bleiben „am Gerät“ (dort richtig: Handgriff)

Prüfung am 1.12. mit Rückmeldung des Benutzers (Wandtaster Küche, Alexa, Hue-Bewegungsmelder) – zwei neue Regeln:

- **Rollladenfahrt:** Meldungen desselben Rollladens bis 60 s nach der vorigen gehören zur selben Fahrt. Eine Fahrt am
  Taster meldet ihre Endposition erst nach 20–30 s und zählte sonst als zweiter Handgriff (bei Befehlen löst das „Ziel
  erreicht“, bei Tastern fehlt der Zielwert)
- **Unsichtbare Änderung:** Helligkeit einer ausgeschalteten Lampe ist keine Aktion (die Hue-Bridge setzt sie nach dem
  Ausschalten für das nächste Einschalten)
- Beobachtung: Nicht jeder HmIP-Wandtaster meldet Drücke an die CCU (Schlafzimmer ja, Küche nein) – die Einstufung
  „Handgriff am Gerät“ bleibt dort trotzdem richtig
- **Vorwarnung und Übergang pro Gerät statt pro State:** nachts dimmt die Bridge auf 2 % (Helligkeit) und schaltet
  30 s später aus (Schalter) – zwei States derselben Lampe
- **Späte Sensormeldung:** Die Bridge regelt schneller hoch, als ioBroker die Bewegung erfährt (Meldung 3,6 s nach
  der Lampe). Wird ein Sensor derselben Instanz bis 5 s **nach** einer Änderung aktiv, war es die Bridge
- **Bewegung schaltet ein, nie aus:** Beide Sensor-Regeln gelten nur für Einschalten/Heller; ein „Aus“ kurz nach einer
  Bewegung ist ein Mensch, der den Raum verlässt (korrigiert auch die 3-s-Regel des Rekorders). Richtung nach dem
  Schalter, nicht nach Gruppenwerten („All lights“ meldet beim Ausschalten oft einen Mittelwert > 0)
- Ergebnis über 4,5 Tage: 362 statt 431 Handgriffe (Bestätigt vom Benutzer: Dimmen 06:19 per Hue-Schalter = Handgriff;
  07:43 erneut durchs Treppenhaus = Bridge)
- ✅ Hue-Schalter liefern Tastendrücke (geklärt; im Export vom 19.12. über 1.000 Handgriffe mit Grund `button`)

**Im Adapter (seit 1.12.2026):** Die Bereinigung läuft nachts um 3 Uhr, nach dem Start und per Button über die
letzten 14 Tage (einstellbar 7–60) und schreibt nach `cortex.0.analysis`: Handgriffe pro Tag, Anteil, Tageswerte mit
Begründungen, Gelerntes, letzte Handgriffe. `cortex.0.stats` bleibt als Rohstatistik des laufenden Tages.
Laufzeit nach Umstellung auf sortierte Listen und Schiebefenster: 24 Tage (~180.000 Ereignisse) in 0,25 s statt 4 s.

Umsetzung: `src/lib/cleanup.ts` (reine Funktion, Tests mit künstlichen Daten nach denselben Mustern);
`scripts/analyze-export.ts` wendet sie auf einen anonymen Export an. Echte Exporte kommen nicht ins Repository.

Folgerungen:

- Die Statistik des Rekorders („Anteil Handgriffe“) ist ohne Bereinigung irreführend; ab 0.1 zeigt sie bereinigte Werte.
- `external` (3-s-Regel) bleibt nützlich, deckt aber nur das Einschalten durch Bewegung ab, nicht Nachlauf und Zeitpläne.
- Die Bereinigung muss pro Installation lernen (Nachlaufzeiten sind individuell) und braucht dafür einige Tage Daten.

## Vorschläge – erster Stand (2.12.2026)

Umgesetzt: **Zeitmuster** (`src/lib/suggestions.ts`), Sonnenstand (`src/lib/sun.ts`), Rückmeldung, Anzeige im Admin.

- Grundlage: nur Handgriffe nach der Bereinigung; je Gerät und Richtung (an/aus, öffnen/schließen; Teilpositionen
  von Rollläden zählen nicht)
- Bewertung über **Tage**: mindestens 4 Tage und 60 % der beobachteten Tage der Art (Werktage, Wochenende,
  täglich); Zeitfenster ±30 min; vollständige Tage ohne Aufnahmebeginn und heute
- Täglich direkt über alle Tage prüfen; getrennt nur, wenn Werktage und Wochenende klar abweichen
- Sonne statt Uhr nur, wenn die Aktion ≤ 2 h vom Sonnenereignis liegt **und** sich die Sonne in den Tagen um
  ≥ 10 min verschoben hat (sonst gewinnt sie zufällig: „611 Min. vor Sonnenuntergang“ in der ersten Vorschau)
- Kein Vorschlag, wenn Automationen dasselbe im Fenster schon tun, oder bei An und Aus desselben Geräts im selben
  Fenster („Durchgang durch einen Raum“) – auch wenn das eine über die Sonne und das andere über die Uhr referenziert
  ist (Export 28.12.: Badlicht „an 83 Min. vor Sonnenaufgang“ und „aus 07:11“, beides zusammen verworfen)
- Rückmeldung wie geplant (Annehmen, Ablehnen mit Rückkehr-Regel, Später 7 Tage); „Bearbeiten“ folgt mit dem
  Umsetzen per Klick (0.2), da es erst dort etwas zu bearbeiten gibt
- Admin: Reiter „Vorschläge“ mit jsonConfig `state` (Text und Buttons) – die offene Frage, ob jsonConfig reicht, ist
  damit beantwortet
- Erste Vorschau beim Benutzer (4 vollständige Tage): ein Vorschlag, „Licht täglich gegen 21:48 ausschalten
  (4 von 4 Tagen)“

**Erster echter Vorschlag beim Benutzer: abgelehnt – und warum das lehrreich ist.** „Leuchte Badezimmer täglich um
21:48 ausschalten“ (4 von 4 Tagen) war statistisch richtig, als Automation aber falsch:

1. **Die Uhrzeit ist nur ein Stellvertreter.** Das Badlicht geht beim Zubettgehen aus – in 6 von 9 Abenden innerhalb
   von 9 min nach der „Gute Nacht“-Routine, in 9 von 9 Fällen 0–1 min nach der letzten Bewegung im Bad.
   Uhrzeit-Vorschläge sind der schwächste Typ; sie sollen zurücktreten, wenn ein Ereignis dieselben Handgriffe erklärt
   (✅ umgesetzt: eine Folgeaktion ersetzt den Uhrzeit-Vorschlag derselben Handlung).
2. **Was ein Bewegungsmelder einschaltet, schaltet er selbst wieder aus.** Das Badlicht wurde 63-mal vom Melder und
   1-mal von Hand eingeschaltet; das Ausschalten von Hand kommt der Bridge nur zuvor. ✅ Umgesetzt: Geräte, die
   überwiegend ein Sensor einschaltet (≥ 5-mal und ≥ 50 % aller Einschaltungen), bekommen keine Vorschläge. Die Trennung
   ist in den Daten scharf (über 90 % bei Melder-Lampen, unter 30 % bei Lampen am Schalter).
**Folgeaktionen (umgesetzt, `src/lib/followups.ts`):** „Y schalten, wenn X geschaltet wird“ (X auch Tür/Fenster).
Gezählt nur die Fälle, in denen die Folge **möglich** war (Y noch an bzw. noch aus) – ohne diese Bedingung erreichte
in den echten Daten kein Paar 50 %. Schwellen: ≥ 4 Fälle an ≥ 3 Tagen, ≥ 60 % der möglichen Fälle, ≥ 25 % aller
Handgriffe an Y folgen auf X (bis 8.12.: 40 %, siehe unten), mindestens 3-mal häufiger als zufällig; je Folge nur der beste Auslöser. Eine Folgeaktion
ersetzt den Uhrzeit-Vorschlag derselben Handlung. Beim Benutzer mit 4 vollständigen Tagen noch kein Paar über den
Schwellen (Kandidaten mit 2–3 Fällen).

**Schwerpunkt Ereignisketten (Entscheidung des Benutzers, 4.12.):** Uhrzeiten sind zu individuell („Ich snooze den
Wecker mal mehr, mal weniger – wenn das Licht dann schon angeht, passt das nicht“). Mit 6 Tagen fanden sich 10
Uhrzeit-Muster, aber mit breiten Spannen (z. B. 06:25–07:11). Folgen:

- Uhrzeit-Vorschläge sind eine **Option, standardmäßig aus** (für Haushalte mit festen Routinen)
- Folgeaktionen: **Bewegungsmelder als Auslöser**; viele Meldungen kurz hintereinander sind **eine Episode**, jede
  Handlung zählt höchstens einmal (vorher Zählfehler „54 von 117 Fällen“)
- **Bedingung „bei Dunkelheit“** aus dem Sonnenstand: Einschalten nach einem Auslöser, das nur zwischen Sonnenunter-
  und -aufgang vorkommt (tagsüber ≤ 30 %), wird mit Bedingung vorgeschlagen
- Erster echter Folgevorschlag beim Benutzer (6 Tage): „Licht einschalten, wenn Schalter X eingeschaltet wird und es
  dunkel ist“ (4 von 4 Fällen) – **vom Benutzer als sinnvoll bestätigt**, aber abgelehnt: Die Tochter schaltet das
  Licht gern selbst ein. Erkenntnis: „richtig erkannt, aber nicht gewollt“ ist etwas anderes als „falsch erkannt“.
  ✅ Ablehnung mit Grund (falsch erkannt / stimmt, aber nicht gewollt / dieses Gerät nie vorschlagen) – trennt
  Qualitätsmessung der Erkennung von persönlichen Vorlieben

3. Die Idee „Ausschalten bei Ruhe“ (Vergessensschutz) ist damit für Melder-Lampen überflüssig; für Lampen ohne Melder
   bleibt sie denkbar, braucht aber einen Sensor im Raum – zurückgestellt.

## Bausteine v0.1

### 1. Relevanz-Filter

Regelbasiert:

- **Auslöser**: diskrete Sensoren (Bewegung, Tür, Fenster, Taster)
- **Aktionen**: Licht, Schalter, Dimmer, Rollladen – **einschließlich Stellwerten** (Helligkeit, Position),
  damit Vorschläge wie „Licht auf 30 %“ möglich sind
- **Ausgeschlossen**: Messwerte (Temperatur, Leistung, Feuchte …)
- Raum und lesbarer Name aus `enum.rooms` und den Objektnamen von Gerät/Kanal
- Im Admin: Ein-/Ausschlussliste und Übersicht „was wird beobachtet“

### 2. Zeitmuster

- Bewertung über **Tage** („an 14 von 17 Werktagen“), nicht über Ereignisanzahl
- Gruppen: Werktag / Wochenende
- **Uhrzeit vs. Sonnenstand**: die Bezugsgröße mit der kleineren Streuung gewinnt
  („20 Min. nach Sonnenuntergang“); Koordinaten aus `system.config`

### 3. Auslöser → Aktion und Aktion ↔ Aktion

- Paare: Auslöser → manuelle Aktion innerhalb Δt (Standard 2 Min.); keine längeren Ketten in v0.1
- **Auch zwei Handgriffe bilden ein Paar, Reihenfolge egal**: „Licht Terrasse und Rollladen Terrassentür schaltest du
  abends fast immer zusammen“ – mal zuerst das Licht, mal zuerst den Rollladen. Gleiches Verfahren, nur ungeordnet.
  Vorschlag z. B.: „Licht automatisch mitschalten, wenn du den Rollladen nach Sonnenuntergang hochfährst – und beim
  Runterfahren wieder aus?“
- Kennzahlen: Konfidenz P(Aktion | Auslöser) und **Lift** gegenüber der Grundrate der Aktion
- Bedingung **„nur bei Dunkelheit“** (Sonnenstand) wird automatisch geprüft
- Seltene Paare (z. B. nur an Sommerabenden) brauchen genug Wiederholungen (Richtwert 8–10 in einigen Wochen);
  darunter erscheinen sie als Erkenntnis, nicht als Vorschlag
- ✅ **Beobachtungen** (10.12.2026): Folgeaktionen unter den Schwellen eines Vorschlags (≥ 40 % statt 60 % der
  möglichen Fälle, ≥ 15 % statt 25 % aller Handgriffe; Mindestfälle, Tage und Lift wie beim Vorschlag) erscheinen im
  Admin unter den Vorschlägen – mit Klarnamen, ohne Buttons, mit dem, was noch fehlt („jetzt 55 %, nötig 60 %“).
  Grund: Der Benutzer konnte Kandidaten nur über anonyme Kürzel aus dem Export bewerten. Abgelehnte oder für das
  Gerät ausgeschlossene erscheinen nicht.
- ✅ **Automation erweitern** (10.12.2026): Schaltet meist (≥ 50 % der Fälle) eine Automation den Auslöser, lautet der
  Vorschlag „Automation erweitern: …“ mit dem sendenden Adapter (bei Skripten, z. B. javascript). Anlass: die erste
  bestätigte Kette („Kinderzimmer an nach Küchenregal an“) – das Küchenregal schaltet das Skript des Benutzers, die
  Folgeaktion gehört in dieses Skript.
- ✅ **Rückmeldung zu Folgeaktionen gilt für die Handlung, nicht für den Auslöser** (19.12.2026): Lampen, die
  zusammen geschaltet werden, wechseln sich als bester Auslöser ab (Export 19.12.: „e5223d aus“ mal nach 5edaba, mal
  nach 7cd22b) – jeder Auslöser ergab eine neue ID, ein abgelehnter Vorschlag wäre am nächsten Tag mit anderem
  Auslöser zurückgekommen. „Nicht gewollt“ heißt „ich schalte das selbst“. Abgleich über Gerät und Richtung
  (`direction` in `feedback.json`; ältere Einträge ohne Richtung gelten nur für ihre ID).

### 3a. Bedingung → Aktion (nach 0.2)

Dritte Musterart für Handgriffe, die weder an eine Uhrzeit noch an ein Ereignis gebunden sind, sondern an einen
**Zustand** – Beispiel Hitzeschutz: „Du fährst den Rollladen Wohnzimmer Süd an 18 von 21 Tagen herunter, wenn es
draußen über 26 °C hat und die Sonne auf der Südseite steht – an kühleren Tagen nie.“

- Vergleich der Umgebungswerte zum Zeitpunkt der Handgriffe mit den Werten, wenn nicht gehandelt wurde → Schwellwert
- ✅ **Die Aufzeichnung läuft bereits im Rekorder** (alle 15 Minuten, eigenes Log). Grund: Ohne Altdaten-Import
  kann Cortex nur aus selbst gesammelten Daten lernen – wer erst später aufzeichnet, verliert einen Sommer.

**Umgebungswerte – drei Gruppen:**

| Gruppe | Beispiele | Wie |
|---|---|---|
| Abgeleitet | Jahreszeit, Tageslänge, Sonnenauf-/-untergang, Sonnenstand, Wochentag | **nicht aufgezeichnet** – jederzeit aus Zeitstempel und Standort berechenbar, auch rückwirkend. Feiertage/Schulferien später (brauchen das Bundesland) |
| Außen | Temperatur, Helligkeit (auch je Fassade), Wind, Regen | **Liste im Admin**, Benutzer wählt einmal aus – welcher Sensor „außen“ ist, lässt sich nicht zuverlässig erkennen |
| Raum | Raumtemperatur, Luftfeuchte | **automatisch**: Rollen `value.temperature`/`value.humidity` mit Raum in `enum.rooms` (abschaltbar). Außenwerte aus der Liste haben Vorrang – Außensensoren stehen oft in „Räumen“ wie Garten |
| Anwesenheit und Modi | zu Hause/abwesend, Urlaub, Gäste, Alarmanlage scharf | **Liste im Admin** (State + Art), aufgezeichnet **bei jeder Änderung** (der Zeitpunkt zählt, Werte sind Zustände statt Zahlen). Bleiben lokal, **nie im anonymen Export** – Anwesenheit ist das sensibelste Datum im Haus |

Warum Anwesenheit und Modi: Sie erklären Verhalten oft besser als jede Uhrzeit. „Rollladen 7:00 hoch“ gilt nur, wenn
jemand zu Hause ist; im Urlaub fallen Handgriffe weg (sonst deutet Cortex das als „Muster gilt nicht mehr“); Gäste
erzeugen Ausreißer. Cortex nutzt sie als **Filter** für alle Musterarten (Tage ohne Anwesenheit oder im Urlaub zählen
nicht gegen ein Muster), nicht als eigenen Vorschlagstyp.

**Anwesenheit aus dem Netzwerk:** Die verbreitetste und generischste Quelle ist „Handy im WLAN“ – über den
Adapter des Routers (`unifi`, `tr-064` für die Fritz!Box), `ping` oder eine App mit Geofencing. Cortex ist das egal: Der
Benutzer trägt die States der Handys der Bewohner als „Anwesenheit“ ein (nicht alle Netzwerkgeräte).

- **Gespeichert wird jedes Handy einzeln** (Aufzeichnung unverändert, bei jeder Änderung)
- **Ausgewertet wird nur zusammengefasst:** „jemand zu Hause“ / „niemand zu Hause“. Einzelne Personen werden nicht
  unterschieden (Grundsatz unten); nie im Export
- Kurze Abwesenheiten (Handy im Ruhezustand ohne WLAN) werden ignoriert; die Router-Adapter melden „weg“ ohnehin erst
  nach einer Wartezeit
- Hinweis für Benutzer: im Handy die private (wechselnde) WLAN-Adresse für das Heimnetz abschalten

Bewusst nicht erfasst: Medien (eher spätere Geräteklasse), Energie/PV-Überschuss (eigenes Thema; über „Sonstiges“
bei den Außenwerten möglich), Unterscheidung einzelner Personen (unzuverlässig und datenschutzrechtlich heikel).

**Breit sammeln, eng auswerten:** Viele Variablen erzeugen Zufallstreffer („Flurlicht an, wenn die Luftfeuchte im
Bad über 60 % liegt“ – statistisch wahr, als Automation Unsinn). Ausgewertet werden daher nur plausible
Kombinationen je Gerätetyp:

| Aktion | geprüft gegen |
|---|---|
| Licht | Dunkelheit, Helligkeit |
| Rollladen | Sonnenstand, Helligkeit (Fassade), Außentemperatur |
| Klima, Heizung, Lüfter | Raumtemperatur, Luftfeuchte, Außentemperatur |
| Schalter allgemein | nur Zeit und Ereignisse |
- Hinweis: Übernimmt bereits shuttercontrol o. Ä. den Hitzeschutz, gibt es keine Handgriffe und keinen Vorschlag

### 4. Vorschläge

- Höchstens **5** gleichzeitig, sortiert nach **eingesparten Handgriffen pro Woche**
- Zeitmuster und Auslöser zur selben Aktion werden zu einem Vorschlag zusammengeführt
- Jeder Vorschlag hat eine Begründung in Klartext

Reaktionen des Benutzers:

| Reaktion | Bedeutung |
|---|---|
| **Annehmen** | 0.1: Der Benutzer setzt die Automation selbst um. Ab 0.2: „Umsetzen“ – Cortex führt sie als eigene Regel aus. |
| **Bearbeiten** | „Gute Idee, aber anders“: Zielwert (z. B. 30 %), Zeitfenster oder Bedingung (z. B. nur nachts) anpassen; danach gilt der Vorschlag als angenommen. Die Änderung fließt als Wissen zurück. |
| **Ablehnen** | Dauerhaft unterdrückt, solange sich die zugrunde liegenden Daten nicht wesentlich ändern (siehe unten). |
| **Später** | Ausgeblendet für einen Zeitraum (Standard 7 Tage). |

**Wann ein abgelehnter Vorschlag zurückkommen darf** – alle Bedingungen müssen erfüllt sein:

- seit der Ablehnung mindestens **doppelt so viele** Beobachtungen wie zum Zeitpunkt der Ablehnung,
- die Sicherheit liegt **deutlich höher** als damals (Standard +15 Prozentpunkte),
- mindestens **90 Tage** seit der Ablehnung.

Cortex sagt dann offen: „Du hast das früher abgelehnt, inzwischen habe ich deutlich mehr Daten.“
Eine **zweite** Ablehnung ist endgültig.

🔬 Bearbeiten im Admin: Umfang auf die Parameter beschränken, die Cortex selbst versteht (Zielwert, Zeitfenster,
Dunkelheit). Freie Regeln sind nicht vorgesehen.

### 5. State-API

Stand 0.1 (umgesetzt):

| Zweck | States |
|---|---|
| SmartVis, Skripte | `suggestions.json` (alle angezeigten Vorschläge); `suggestions.feedback` (beschreibbar: `{"id": "…", "action": "accept\|reject\|snooze", "reason": "wrong\|unwanted\|never"}` oder `{"device": "…", "action": "allow"}`) |
| Admin, vis-2, Jarvis … | feste Slots `suggestions.1` … `suggestions.5` mit `title`, `reason`, `savingsPerWeek`, `id` und Buttons (accept, reject, wrong, never, snooze) |
| Status | `suggestions.status` (Text: lernt seit N Tagen / N Vorschläge / kein neuer Vorschlag), `suggestions.count`, `suggestions.accepted` |
| Beobachtungen | `suggestions.observations` (Text), `suggestions.observationsJson`, `suggestions.observationsHtml` (Admin) – Folgeaktionen unter der Vorschlagsschwelle |
| Nie vorgeschlagen | `suggestions.excluded.1` … `5` (`name`, Button `allow`), `suggestions.excludedJson` |
| Analyse | `analysis.*` (Handgriffe pro Tag, Anteil, Tageswerte, Gelerntes, letzte Handgriffe); `stats.*` Rohstatistik des Tages |

„Bearbeiten“ (`edit`) kommt mit 0.2 (siehe Sprint). Die feste Obergrenze von 5 Vorschlägen erlaubt die Darstellung im
Admin (jsonConfig) ohne eigene Oberfläche – bisher reicht jsonConfig.

### 6. Datenhaltung und Analyse

- Eigenes Ereignis-Log: tägliche JSONL-Dateien im Instanz-Datenverzeichnis, rollierend (Standard 60 Tage)
- Umgebungswerte: eigenes Log je Tag (`<datum>.context.jsonl`), Stichprobe alle 15 Minuten
- **Langzeitdaten** (✅ entschieden, ✅ umgesetzt 19.12.2026): Rohdaten bleiben 60 Tage;
  zusätzlich verdichtete Daten für mindestens 2 Jahre – je Tag und Aktion: Zeitpunkte, Anzahl, Werte und die
  Umgebungswerte im Moment der Aktion (wenige KB pro Tag). Nötig, weil Jahreszeiten nur über ein Jahr vergleichbar
  sind. Die Verdichtung kann nachträglich aus den Rohdaten erzeugt werden, solange diese noch nicht gelöscht sind –
  daher die Frist.
  Umsetzung: je Tag eine Zeile `<datum>.summary.jsonl` (`src/lib/summary.ts`), geschrieben beim nächtlichen
  Analyselauf aus den bereinigten Aktionen: manuelle Aktionen (Zeit, State, Gerät, Kategorie, Wert, Grund, Anzahl
  States), automatische je Grund gezählt, Außenwerte stündlich (letzter Wert der Stunde), Modi mit Wert um Mitternacht
  und Änderungen, Spanne (min/max/Mittel) jedes Kontextwerts. Die Werte im Moment einer Aktion ergeben sich aus den
  Stundenwerten und Modusänderungen – erst je Aktion gespeichert waren es 25 KB/Tag, so 14 KB (mit echten IDs etwas
  mehr). Aufbewahrung ca. 3 Jahre (Vergleich mit den beiden Vorjahren), ≈ 15–20 MB. Raumwerte nur als Tagesspanne.
- **Bekannte States** (`states.json`, ✅ 10.12.2026): Rolle, Art, Kategorie, Instanz und Gerät jedes je beobachteten
  States (ohne Namen und Räume), solange das Log seine Ereignisse enthalten kann (Aufbewahrungsdauer). Grund: IDs
  ändern sich (Adapter bilden sie aus Gerätenamen, Neuinstallation, Umbenennen). Ohne dieses Wissen wurden alte
  Tastendrücke als Handgriffe gezählt und alte Bewegungsmelder nicht mehr als Sensor erkannt. Die Analyse nutzt nur
  Ereignisse bekannter States; Vorschläge nur für States, die es jetzt gibt. Ein umbenanntes Gerät beginnt beim
  Lernen von vorn (keine Zuordnung alt → neu: nicht sicher erklärbar). Im Export als `gone` markiert.
  Die Datei wird atomar geschrieben (Temp-Datei + Rename) und als `states.json.bak` gesichert; bei
  unlesbarer Datei wird das Backup geladen statt mit leerer Historie zu starten.
- Keine nativen Abhängigkeiten (kein SQLite) – problemlose Installation auf ARM
- Analyse einmal nachts; Vorschläge bleiben tagsüber stabil
- Größenordnung: einige tausend Ereignisse/Tag, < 1 Mio. in 60 Tagen → Analyse im Sekundenbereich, auch auf einem Pi

### 7. Kaltstart

Zeitmuster brauchen 2–3 Wochen Daten. Cortex sagt das offen:
„Ich lerne seit 5 Tagen. Erste Vorschläge ca. ab Tag 14.“

## Umsetzen mit einem Klick (ab 0.2) ✅

Entschieden: **Cortex führt angenommene Vorschläge als eigene Regeln aus** (Weg B), statt Skripte für den
javascript-Adapter zu erzeugen (Weg A).

| | Begründung |
|---|---|
| Läuft überall | Keine Voraussetzung wie der javascript-Adapter |
| Klein | Nur die Regeltypen, die Cortex auch erkennt: **Zeit/Sonne → Aktion** und **Auslöser → Aktion** (optional „nur bei Dunkelheit“). Keine allgemeine Regel-Engine. |
| Transparent | Jede Regel ist im Admin (und in SmartVis) sichtbar, mit Begründung, ein-/ausschaltbar und löschbar |
| Lernend | Cortex beobachtet seine eigenen Regeln: Schaltet der Benutzer nach einer Cortex-Aktion regelmäßig zurück oder um, schlägt Cortex eine Anpassung vor („Soll ich das Licht auf 30 % statt 100 % schalten?“) oder die Abschaltung der Regel |

Weitere Festlegungen:

- Cortex schaltet **nur** über angenommene Regeln, nie eigenmächtig
- Eigene Schaltbefehle sind `script`-Ereignisse mit Absender `cortex` – sie zählen nie als Handgriff
- Hauptschalter „Alle Cortex-Regeln pausieren“ (z. B. Urlaub, Gäste)
- Optional für Bastler: Regel „als Skript exportieren“ (Blockly/JavaScript), danach verwaltet der Benutzer sie selbst
- Sicherheitsrelevante Geräte (Schloss, Alarmanlage, Garagentor): Cortex **erkennt und schlägt vor** wie bei allen
  anderen Geräten – die Grenze liegt bei der Umsetzung:

  | | Licht, Schalter, Dimmer, Rollladen | Schloss, Alarm, Garagentor |
  |---|---|---|
  | Erkennen und vorschlagen | ✅ | ✅ |
  | Als Cortex-Regel umsetzen | ✅ | nur **sichernde** Richtung (abschließen, scharf schalten, Tor zu), mit ausdrücklicher zweiter Bestätigung und deutlicher Kennzeichnung |
  | Öffnende Richtung (aufschließen, unscharf, Tor auf) | ✅ | **nur als Skript-Export** – nie als Cortex-Regel |

  Begründung: Fällt Cortex aus oder liegt ein Muster falsch, bleibt die Tür eher zu als offen.
  Sicherheitsrelevante Geräte werden erst in einer späteren Version beobachtet (der Rekorder erfasst sie noch nicht).

Erwartung an das Produkt: Ein Haushalt bekommt in den ersten Monaten etwa 5–15 gute Vorschläge, danach weniger –
jede umgesetzte Automation entfernt die Handgriffe, aus denen Cortex lernt. Das ist das Ziel, kein Mangel. Cortex
zeigt den Nutzen offen an („Seit Cortex sparst du ~40 Handgriffe pro Woche“).

## Bewusst nicht in v0.1

Messwerte als Auslöser · Bedingung → Aktion (→ nach 0.2; Aufzeichnung läuft schon) · Ketten mit mehr als zwei
Gliedern · einzelne Personen · Umsetzen mit einem Klick (→ 0.2) · Import von Altdaten

## Fahrplan

| Version | Inhalt | Ziel |
|---|---|---|
| **0.0.1 Rekorder** | Gerüst, Relevanz-Filter, Einstufung Mensch/Skript/Sensor, Ereignis-Log, Statistik-States, Admin-Konfiguration | **Beweisen, dass „Mensch oder Skript“ zuverlässig erkannt wird** – wichtigster Meilenstein des Projekts |
| 0.0.x | Einstufungsregeln an realen Daten nachschärfen | Datenqualität |
| 0.1.0 | Zeitmuster, Auslöser → Aktion, Vorschläge mit Feedback, State-API, Admin-Ansicht | MVP: Sind die Vorschläge gut? |
| 0.2.0 | Umsetzen mit einem Klick: Cortex-Regeln, Hauptschalter, Beobachtung der eigenen Regeln | Nutzen ohne Skript-Kenntnisse |
| 0.3.0 | Bedingung → Aktion (Hitzeschutz u. Ä.) aus Umgebungswerten | Muster, die vom Wetter abhängen |
| danach | Cortex in SmartVis | bevorzugte Oberfläche |

## Nächste Schritte (Stand 19.12.2026)

1. ✅ **Ablehnen mit Grund** (umgesetzt 7.12.2026) – statt eines „Ablehnen“-Buttons drei:
   - **Nicht gewollt** (stimmt, aber nicht gewollt; Beispiel: die Tochter schaltet das Licht gern selbst ein) – bisherige
     Rückkehr-Regel (90 Tage, doppelte Belege, +15 Prozentpunkte; zweite Ablehnung endgültig). Standard ohne Grund.
   - **Falsch erkannt** – Fehler der Erkennung; kommt **nie** wieder (mehr Daten machen ein falsch gedeutetes Muster
     nicht richtig). Zählt für die Qualitätsmessung.
   - **Gerät nie vorschlagen** – keine Vorschläge mehr für dieses Gerät (alle Arten und Richtungen).
   Gespeichert in `feedback.json` (mit Art und Gerät); über `suggestions.feedback` mit `reason`
   (`wrong|unwanted|never`) setzbar. Der Export enthält nur die Zählung je Art und Grund (Qualitätsmessung über viele
   Installationen), keine Titel oder Geräte.
   ✅ Rücknahme (19.12.2026): ausgeschlossene Geräte stehen im Admin unter den Vorschlägen (bis 5, neueste zuerst)
   mit „Wieder vorschlagen“; für Skripte `{"device": "…", "action": "allow"}` und die Liste `suggestions.excludedJson`.
2. Folgeaktionen mit weiteren Daten prüfen. Stand Export 7.12. (11 Tage): die bestätigte Kette ist stabil (6 von 8
   Fällen an 6 Tagen); keine neue über den Schwellen. Knapp darunter: „Licht aus, wenn anderes Licht aus“ (6 von 13
   Fällen an 5 Tagen, ca. 7 Min.) – Schwellen nicht senken, weiter beobachten.
   Export 8.12. (12 Tage): die bestätigte Kette fiel heraus – nicht wegen schwächerer Belege (weiter 6 von 8), sondern
   weil dieselbe Lampe auch morgens von Hand eingeschaltet wird (19 Handgriffe, die Kette erklärt die 6 am Abend =
   32 % < 40 %). Erkenntnis: eine Lampe kann mehrere Gewohnheiten haben; die Kette muss **eine** davon erklären, nicht
   alle. ✅ Mindestanteil an allen Handgriffen von 40 % auf **25 %** gesenkt; gegen Zufall schützen weiter ≥ 60 % der
   möglichen Fälle und der 3-fache Lift. Neu über der Schwelle: „Licht ece888 ausschalten, wenn Licht d830d5
   ausgeschaltet wird“ (5 von 8 Fällen an 5 Tagen, gleich danach) – Bewertung durch den Benutzer offen.
   Export 19.12.: Beobachtung „Schlafzimmer einschalten, wenn das Ankleidezimmer eingeschaltet wird und es dunkel ist“
   (11 von 17 möglichen Fällen an 8 Tagen, aber nur 16 % aller Handgriffe am Schlafzimmerlicht) vom Benutzer als
   **Zufall** eingestuft – der Mindestanteil von 25 % hat hier richtig gegriffen und bleibt (Beobachtung 15 %).
   Export 10.12. (13 Tage): beim Benutzer haben 97 Hue-States (79 Taster, 16 Lampen/Dimmer, 2 Melder) über Nacht
   neue IDs bekommen (Ursache: philips-hue entfernt für das ioBroker-Repository Umlaute aus den IDs – einmalig). Folge: 19.586 alte Ereignisse ohne Bedeutung, Handgriffe scheinbar verdreifacht (3.006 statt
   1.477). ✅ Bekannte States (siehe Datenhaltung) und Analyse nur bekannter States. Die bestätigte Kette bleibt
   (6 von 8); „ece888 aus nach d830d5 aus“ liegt mit 6 von 11 (55 %) wieder knapp unter der Schwelle.
   Zuordnung durch den Benutzer: b79bd4 = Leuchte Kinderzimmer, d830d5 = Leuchte Schlafzimmer, ece888 = Leuchte
   Ankleidezimmer, 8d2b52 = Licht Küchenregal (geschaltet vom Skript `Licht_Ambiente`). Daraus: Beobachtungen und
   „Automation erweitern“ (siehe Baustein 3).
   Export 19.12. (22 Tage): ein Vorschlag im Analysefenster („e5223d aus nach 5edaba bzw. 7cd22b aus“, 9 von 12–13),
   vom Benutzer vermutlich abgelehnt. Fehler gefunden: der erste Tag **jedes** Analysefensters galt als unvollständig
   (nur der erste Tag der Aufzeichnung ist es), und der Status „Ich lerne seit N Tagen“ zählte nur das Fenster – er
   blieb dadurch für immer bei 12 Tagen und „erst ab Tag 14“. ✅ Behoben.
3. ✅ Langzeitdaten (19.12.2026, siehe Datenhaltung): Fehlende Tage werden beim nächsten Analyselauf aus den Rohdaten
   nachgeholt – beim Benutzer alle seit 27.11. (Rohdaten bis 26.1. vorhanden).
4. Danach: Umsetzen per Klick (0.2), Beta-Tester.

### Sprint „Beta 0.1.0“ (19.12.2026 – ca. 9.1.2027, vom Benutzer übernommen)

Ziel: Version 0.1.0 für erste Tester.

| # | Punkt | Stand |
|---|---|---|
| 1 | Hue-Gruppen: Gruppe und Einzellampe dürfen keine Kette ergeben | ✅ 19.12. – siehe unten |
| 2 | Standardliste der Automations-Adapter anhand der Absender in echten Daten prüfen | ✅ 19.12. – siehe unten |
| 3 | Admin-Ansicht abnehmen (Screenshot des Benutzers: Beobachtungen, „Nie vorgeschlagen“, leere Slots) | ✅ abgenommen (Screenshot 19.12.): leere Plätze und Abschnitte ausgeblendet (`dependsOnStates`, ältere Admin-Versionen zeigen alles), Beobachtungen als HTML, Status „Analyse startet in Kürze“ bis zur ersten Analyse |
| 4 | Konzept aufräumen (Kopf, State-API, erledigte Fragen) | ✅ 19.12. |
| 5 | Release 0.1.0 vorbereiten: Version, `common.news` (11 Sprachen), Changelog, Repochecker, README für Tester | offen |
| 6 | Merge auf `main` (Pull Request nur auf Wunsch des Benutzers; Tag/Release/npm macht der Workflow) | offen |

Bewusst nicht im Sprint: **Bearbeiten** (kommt mit 0.2 – erst wenn Cortex Regeln ausführt, ändert Bearbeiten etwas),
Umsetzen per Klick (0.2, nächster Sprint mit Tester-Feedback), Bedingung → Aktion (0.3), SmartVis.
Abnahme: Export des Benutzers Anfang Januar – sind die Vorschläge nach Punkt 1 plausibel?

### Sprint „0.2.0 Umsetzen mit einem Klick“ (nach dem Release 0.1.0, ca. Mitte Januar – Anfang Februar 2027, vom Benutzer übernommen)

Ziel: Cortex setzt angenommene Folgeaktionen selbst um (Weg B, siehe „Umsetzen mit einem Klick“).

| # | Punkt | Stand |
|---|---|---|
| 1 | Regeln anlegen: Buttons **„Umsetzen“** (Cortex-Regel) und **„Selbst anlegen“** (bisheriges Akzeptieren); `rules.json` mit Auslöser, Ziel, Richtung, „nur bei Dunkelheit“, Verzögerung | offen |
| 2 | Regeln ausführen: auf den Auslöser reagieren, prüfen ob die Folge möglich ist (Ziel noch an/aus) und ob es dunkel ist; Verzögerung wie beobachtet („gleich danach“ = sofort); ein Handgriff in der Wartezeit bricht ab | offen |
| 3 | Eigene Befehle sind Automation mit Absender `cortex`, nie Handgriff | offen |
| 4 | Hauptschalter „Alle Cortex-Regeln pausieren“ (Admin und State) | offen |
| 5 | Regeln im Admin: Begründung, letzte Ausführung, Ein/Aus, Löschen; `rules.json` als State für SmartVis | offen |
| 6 | Eigene Regeln beobachten: wird nach einer Cortex-Aktion regelmäßig zurückgeschaltet (z. B. 3 von 5 Fällen in 10 Min.), Abschalten vorschlagen | offen |
| 7 | Nutzen anzeigen („Cortex-Regeln haben diese Woche 12 Handgriffe übernommen“) | offen |
| 8 | Tests (Unit, Integration: Umsetzen → Auslöser → Ziel schaltet), Probebetrieb beim Benutzer, Release 0.2.0 | offen |

Kann: Regel bearbeiten (Verzögerung, Dunkelheit) · Uhrzeit-Regeln (Zeit/Sonne → Aktion; Uhrzeit-Vorschläge sind
standardmäßig aus). Bewusst nicht: „Als Skript exportieren“, Sicherheitsgeräte (werden noch nicht aufgezeichnet),
Bedingung → Aktion (0.3), SmartVis. Entschieden: Verzögerung wie beobachtet statt immer sofort.

**Ergebnis Punkt 1 (Export 19.12.):** Gruppen selbst sind kein Problem – Raumgruppen und die Gruppe „alle Lichter“
melden im selben Burst wie die Lampe und bilden mit ihr **eine** Aktion. Der Vorschlag „e5223d aus nach 5edaba aus“
sind zwei getrennte Tastendrücke in verschiedenen Räumen (z. B. 21:03:10 und 21:04:45) – ein Mensch. Gefunden
stattdessen: **verspätete Helligkeitsschritte**. Eine Lampe, die überblendet (Szene, Zeitplan der Bridge), meldet
Zwischenwerte; der abgefragte Adapter liefert sie 10–60 s später – 407 davon zählten als Handgriff (≈ 18 pro Tag).
✅ Bereinigung Schritt 9 „Übergang“: Eine reine Helligkeitsmeldung einer eingeschalteten Lampe bis 60 s nach einer
Aktion mit genau diesen Lampen setzt diese fort – nach einer Automation als `fade`, nach einem Handgriff als Teil
davon (kein zweiter). Ergebnis: 2.064 statt 2.399 Handgriffe in 22 Tagen; Vorschläge unverändert (sie beruhen auf
Ein/Aus). Preis: wer per App einschaltet und binnen einer Minute nachdimmt, zählt als ein Handgriff – vertretbar.

**Ergebnis Punkt 2:** Beim Benutzer keine Ereignisse mit unbekanntem Absender (`other`); alle Absender sind Geräte-
Adapter (philips-hue, hm-rpc, toshiba-ac, eufy-next), Automationen (shuttercontrol, javascript) oder Oberflächen (iot,
smartvis). Die Standardlisten bleiben; ungeprüfte Adapternamen werden nicht auf Verdacht ergänzt. `analyze-export`
zeigt jetzt „Unknown senders“ – die Exporte der Beta-Tester zeigen, was fehlt.

## Offene Fragen

- ✅ Gruppen (Hue-Raum „Alle Lichter“ vs. Einzellampen): zählen als eine Aktion (siehe Sprint „Beta 0.1.0“, Punkt 1)
- ✅ Welche Adapter standardmäßig als Automation gelten: Die Standardlisten bleiben (siehe Sprint „Beta 0.1.0“, Punkt 2)
- 🔬 Reicht jsonConfig für Bearbeiten im Admin? (Vorschläge, Beobachtungen und Rücknahme: ja) – Frage für 0.2
