# PV-Überschuss in die Wärmepumpe (17.12.2026)

**Stand:** 17.12.2026 · Collector 0.21.0 (`src/wp-pv.js`) · `supabase/migration-023-wp-pv-steuerung.sql`, `migration-024-wp-zeitplan.sql` (eingespielt 17.12.2026)
**Vorgänger:** `doc/WAERMEPUMPE-2026-12-16.md` (Lesen und Einstellen über Modbus), Konzept `doc/KONZEPT-TAGESMODI-2026-11-09.md` (Modell a)

**Uli, 17.12.2026:** „Jetzt haben wir die WP drin, wir haben FENECON und wissen, wann PV-Überschuss da ist – was machen wir
jetzt damit?“ → „Bis wir das gefixt haben (WP-Fehler, Loxone nicht im LAN), können wir aber die Logik einbauen.“
Entscheidungen: Probebetrieb zuerst (ja), Obergrenze 3 kW (ja), Nacht-Absenkung: „Die App soll dies einstellen, aber nicht jeden
Tag, sondern die Einstellungen werden über die App in die WP geschrieben.“

## 1. Warum

Bis 16.12. konnte die Auto-Steuerung nur die Ventile öffnen. Ob die Wärmepumpe dann lief, entschied sie selbst
(Auswertung 09.11.: in 172 von 279 Stunden lief sie nicht, obwohl im Schnitt 9 Ventile offen waren). Über **SollwertPV (40002)**
geben wir ihr jetzt eine elektrische Leistung vor: Sie läuft dann mit genau dieser Leistung und hebt Heizkreis und
Warmwasser um die SG-Ready-Anhebung an (Weishaupt 83807301, Kap. 4.3). Das Register geht nicht ins EEPROM.

## 2. Regel (jeder Collector-Lauf, `wpPvPlan`)

| Schritt | Regel |
|---|---|
| Überschuss | wie Modell a (Einspeisung + Akkuladung ab `pv_min_soc`), **minus** Netzbezug und Akku-Entladung |
| Budget | Überschuss + was die Heizung gerade zieht (Heizstrom geschätzt, bzw. die laufende Vorgabe) |
| Vorgabe | Budget − Reserve (200 W), auf 100 W gerundet, höchstens 3000 W |
| Start | Vorgabe ≥ Mindestleistung (1000 W) **und** Überschuss ≥ min(Einschaltwert, Mindestleistung + Reserve) |
| Nachregeln | jede Minute, geschrieben erst bei einer Änderung ≥ 200 W |
| Ende | Vorgabe < Mindestleistung länger als die Haltezeit (30 min) **und** Mindestlaufzeit (30 min) vorbei; bis dahin Mindestleistung |
| Keine Vorgabe | Modus aus · Wärmepumpe nicht verbunden · Störung · Sperre (EVU, Einsatzgrenze …) · Vorlauf ≥ 40 °C · Loxone nicht erreichbar · weniger als 3 Heizkreise offen |
| Hand-Vorgabe | Die Test-Vorgabe im Tab hat Vorrang; die Automatik wartet |
| Neustart | Steht nach einem Collector-Neustart noch eine Vorgabe in der Wärmepumpe, wird sie auf 0 gesetzt (die Wärmepumpe würde sie sonst behalten) |

Die Ventile öffnen weiter nach Priorität wie bisher (Modell a); die Mindestzahl offener Kreise hält den Vorlauf niedrig.

## 3. Stufen

`muc_settings.wp_pv_modus`: **aus** · **probe** (Standard: rechnen, protokollieren, Ereignis „würde Vorgabe … setzen“) · **scharf**.
Beim Wechsel von scharf auf probe/aus nimmt der Collector seine Vorgabe sofort zurück.
Alle Grenzen sind in der App einstellbar (Tab Wärmepumpe › PV-Automatik › Grenzen).

## 4. Zeitplan Heizkreis 1 (Collector 0.21)

Uli 17.12.2026: „Ich möchte die Absenkung zeitlich bestimmen – wo geht das in der App?“ → „Ja so bauen und ich will alle
Parameter in der App sehen.“ Das Zeitprogramm der Wärmepumpe ist nicht über Modbus erreichbar, deshalb schaltet die App die
Betriebsart von Heizkreis 1 (41103) selbst – zu denselben Zeiten wie die Raumsteuerung:

| Zeit | Betriebsart (Standard) | Ziel |
|---|---|---|
| **Abend ab** (17:00) bis **Morgen ab** (09:00) | `wp_hk_nacht` = 3 Absenk | Raumsoll Absenk der Wärmepumpe (41107) |
| übrige Zeit | `wp_hk_tag` = 2 Normal | Raumsoll Normal der Wärmepumpe (41106) |

- 2 Schreibvorgänge am Tag (≈ 730 im Jahr bei ≈ 100.000 EEPROM-Zyklen), höchstens 6 eigene Umschaltungen in 24 h.
- Stufen `wp_hk_modus` aus · probe (Standard; Ereignis „würde umschalten …“) · scharf.
- Die Befehle laufen über `muc_wp_commands` (Bezeichnung „… (Zeitplan)“) wie Einstellungen von Hand: schreiben, zurücklesen, Ereignis.
- Warum es zur Ventilsteuerung passt: Die Wärmepumpe bestimmt, ob und wie heiß sie heizt (Heizkurve aus Außentemperatur und
  Raumsoll, kein Raumfühler); die Ventile bestimmen, wohin. Abends/nachts soll die App nur Räume unter der Untergrenze heizen –
  die Wärmepumpe läuft dann mit Absenk und niedrigem Vorlauf statt durchgehend auf Komfort (Nacht 16./17.12.: Ø 94 % Leistung).
  Empfehlung: Raumsoll Absenk ≈ höchste Untergrenze der Räume, Raumsoll Normal ≈ höchster Normal-Wert.
- App: Tab Wärmepumpe › **Zeitplan Heizkreis 1** (Zeiten, Betriebsart Tag/Nacht mit der jeweiligen Ziel-Temperatur der
  Wärmepumpe, Stufe). Die Zeiten sind dieselben Felder wie „Abend ab“/„Morgen ab“ der Raumsteuerung.

## 5. Daten

| Tabelle/Spalte | Inhalt |
|---|---|
| `muc_settings.wp_pv_*` | Modus und Grenzen (max, min, reserve, schritt, min_lauf_min, vorlauf_max_c, min_kreise) |
| `muc_settings.wp_hk_*` | Zeitplan: Stufe, Betriebsart Tag und Nacht |
| `muc_wp_pv` | je Lauf: Modus, Phase, Überschuss, Heizstrom, Budget, Vorgabe, offene Kreise, geschrieben, Grund, Zeitplan (Soll/Ist/Befehl/Grund) (90 Tage) |
| `muc_wp_events` (art `pv`) | Start/Ende der Automatik, im Probebetrieb „würde …“ |

## 6. Inbetriebnahme

1. Mini-PC: `git pull` → `C:\nssm\nssm.exe restart HeizungMuenchen` (Collector 0.21.0). PV-Automatik und Zeitplan starten im **Probebetrieb**.
2. Loxone wieder in Betrieb nehmen (ohne Loxone keine Vorgabe).
3. Ein paar Sonnentage das Protokoll im Tab ansehen: Startet und endet die Vorgabe zur richtigen Zeit? Stimmen die Werte?
4. Dann im Tab auf **Scharf** stellen.

## 7. Offen

- Lernen: Wärme der Wärmepumpe gegen Heizstrom je Leistung und Außentemperatur → günstigste Leistung (Konzept §8.2).
- Wirkungsbericht: Netzstrom vorher/nachher.
