# Wärmepumpe über Modbus – Tab „Wärmepumpe“ (16.12.2026)

**Stand:** 16.12.2026 · Collector 0.19.0 · `supabase/migration-022-waermepumpe.sql` (in Supabase eingespielt am 16.12.2026)
**Auftrag Uli (16.12.2026):** „Da wir noch Probleme mit der WP haben, brauchen wir ein WP-Dashboard, mit dem wir auslesen und
einstellen können. Dann bauen wir die PV-Überschuss-Steuerung.“
**Quelle der Register:** Weishaupt „Datenpunktliste Modbus TCP (WWP)“ Nr. 83807301, Ausgabe 1/2025-11.
Venediger hat keine Wärmepumpe – nichts zu übernehmen.

## 1. Verbindung

| | |
|---|---|
| Gerät | Weishaupt Biblock WBB 12-B-RMD-AI, IP 192.168.188.141 (MAC 08-52-40-…, Hersteller EbV) |
| Am Bedienteil | Einstellungen → Modbus TCP: Zugriff **Ein**, Netzwerk **192.168.188.0**, Maske **255.255.255.0** |
| Collector `.env` | `WP_HOST` (Standard 192.168.188.141), `WP_PORT` (502), `WP_UNIT_ID` (1), `WP=off` schaltet alles ab |
| Lesen | Funktion 4 (Input 3xxxx) bzw. 3 (Holding 4xxxx), **höchstens 5 fortlaufend belegte Register je Abfrage** |
| Besonderheit | Fragt man über unbelegte Register, setzt die WBB das Fehlerbit (0x84), schickt aber alle Daten. Der Modbus-Client nimmt solche Antworten als Daten an. |
| Prüfen | `npm run test:wp` auf dem Mini-PC – zeigt alle Register mit Rohwert und Text |

Erste Abfrage 16.12.2026 20:30: außen −0,5 °C, Heizbetrieb, störungsfrei, Leistung 100 %, Vorlauf 28,5 / Rücklauf 24,0 °C,
nur **Heizkreis 1** belegt (Raumsoll 24,0 °C, Vorlaufsoll 33,0 °C), Warmwasser 46 / 48 °C, Energie heute 54 kWh, gestern 102 kWh.

## 2. Ablauf im Collector (jede Minute, `src/waermepumpe.js`)

1. **Befehle aus der App** (`muc_wp_commands`, Status `offen`): Register und Wert noch einmal prüfen, schreiben (Funktion 6),
   zurücklesen, Ergebnis `erledigt`/`fehler` mit Rücklesewert, Ereignis „Einstellung“. Älter als 15 min → `abgelaufen`.
2. **SollwertPV halten:** Eine Test-Vorgabe (40002) schreibt der Collector jede Minute neu und setzt sie nach Ablauf auf 0.
3. **Alle Register lesen** (41 Input + 9 Holding), dekodieren, `muc_wp_readings` (eine Zeile je Minute, 90 Tage) und
   `muc_wp_status` (alle Werte + Einstellungen) schreiben.
4. **Ereignisse** (`muc_wp_events`): verbunden/getrennt, Störung/Störung weg, Fehler- und Warncode, jeder Wechsel des Betriebsstatus.

Fehler bei der Wärmepumpe stören die Heizungssteuerung nicht.

## 3. Schreiben

Einziger Weg aus der App: `muc_wp_befehl(register, wert, minuten)`. Erlaubt:

| Register | Inhalt | Bereich (Rohwert) |
|---|---|---|
| 40001 | Systembetriebsart | 0 Automatik · 1 Heizen · 3 Sommer · 4 Standby |
| 40002 | SollwertPV (Test) | 0–5000 W, Dauer 5–240 min (Standard 60) |
| 41103 | Heizkreis 1 Betriebsart | 0 Automatik · 1 Komfort · 2 Normal · 3 Absenk · 4 Standby |
| 41105–41107 | Heizkreis 1 Raumsoll Komfort/Normal/Absenk | 100–280 (10–28 °C) |
| 42102 | Warmwasser Push | 0 oder 5–240 min |
| 42103 / 42104 | Warmwasser Normal / Absenk | 300–600 (30–60 °C) |

Alles außer 40002 geht ins EEPROM (≈ 100.000 Schreibzyklen) → höchstens **40 Befehle in 24 h**; ein neuer Befehl auf
dasselbe Register ersetzt einen noch offenen. Kühlen (2) und 2. Wärmeerzeuger (5) sind nicht freigegeben.

## 4. KI-Hinweise (`muc_ki_hints_wp`, alle 15 min über `muc_ki_tick`)

| Hinweis | Bedingung |
|---|---|
| Wärmepumpe meldet Störung | letzte Messung: Störmeldung 33102 = 0 oder Fehlercode 30003 |
| Wärmepumpe antwortet nicht | Collector läuft, aber seit 15 min keine Modbus-Werte (erst nach der ersten Verbindung) |
| Wärmepumpe ist gesperrt | 2 h lang EVU-Sperre, Gesperrt, Sperre Außentemperatur, Einsatzgrenze oder Heizkreis-Sperre |

Der bisherige Hinweis „Wärmepumpe liefert keine Wärme“ (aus dem Heizstrom) bleibt zusätzlich.

## 5. App – Tab „Wärmepumpe“ (`frontend/src/Waermepumpe.jsx`)

Zustand (Betrieb, Störung, Leistung, außen, PV-Vorgabe) · Kreislauf jetzt · Verlauf 24 h (rot = Störung/Sperre, gelb = PV-Vorgabe) ·
Energie laut Wärmepumpe mit geschätztem Heizstrom aus FENECON und Verhältnis · Ereignisse · **Einstellen** · **PV-Leistungsvorgabe (Test)** ·
alle Register. Ob 36101 ff. Wärme oder Strom ist, sagt die Doku nicht – das Verhältnis zum Heizstrom zeigt es (≈ 3–4 = Wärme).

## 6. Inbetriebnahme auf dem Mini-PC

```powershell
cd C:\Users\ulibe\heizung-muenchen
git pull
cd collector
npm run test:wp                 # alle Register lesen – Außentemperatur mit dem Bedienteil vergleichen
C:\nssm\nssm.exe restart HeizungMuenchen
```

Danach in der App den Tab „Wärmepumpe“ öffnen: Nach spätestens einer Minute stehen dort die Werte.

## 7. Nächste Schritte

1. Ein paar Tage lesen und den Verlauf ansehen (Ausfälle, Sperren, Takten).
2. Klären, ob 36101 ff. Wärme oder Strom ist (Verhältnis im Tab).
3. PV-Überschuss-Steuerung: SollwertPV aus der Auto-Steuerung bei Überschuss setzen (Vorlauf als Rückmeldung, Mindestlaufzeit
   gegen Takten, Raum-Sollwerte in Loxone passend anheben) – Konzept folgt.
