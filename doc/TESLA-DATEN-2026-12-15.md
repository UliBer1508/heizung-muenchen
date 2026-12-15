# Tesla-Daten aus evcc nach Supabase (Collector 0.18, 15.12.2026)

**Uli, 15.12.2026:** Die Autodaten, die wir schon haben, nutzen. evcc läuft nur in München – die Daten sollen auch in
Neukirchen verfügbar sein und umgekehrt. Keine zusätzlichen Tesla-Abfragen.

## Anlass

Seit 09.11.2026 hatte keine evcc-Ladung mehr Ladestand oder km-Stand. Ursache (evcc-Log 15.12.2026):
`creating vehicle tesla failed: … token expired`. Ohne Fahrzeug konnte evcc den Tesla weder drosseln noch stoppen –
PV-Überschussladen ging nicht, das Auto lud mit 11 kW aus Hausbatterie und Netz. Am 15.12.2026 neue Tokens über das
MyTeslaMate-Skript erzeugt und in `C:\Users\ulibe\evcc.yaml` eingetragen. Damit so etwas nicht wieder einen Monat
unbemerkt bleibt, warnt der Collector jetzt.

## Was der Collector macht (`collector/src/tesla.js`)

| Was | Quelle | Ziel | Takt |
|---|---|---|---|
| Ladungen (Beginn, Ende, kWh, PV-Anteil, Ladestand Anfang/Ende, km-Stand, Kosten) | evcc `/api/sessions` (`evcc.db`) | `tesla_ladung` (`quelle = evcc`, `ort = muenchen`) | beim Start alle, danach alle 10 min nur geänderte |
| Letzter Stand (Ladestand, Reichweite, km, Ladelimit, angesteckt, lädt) | evcc `/api/state` – dieselbe Abfrage wie die Ladeleistung | `tesla_status` (eine Zeile) | bei Änderung, spätestens alle 15 min |
| Warnung „lädt ohne Ladestand“ | evcc `/api/state` | `muc_collector_status.last_error`, `muc_decisions` (kind `error`) | nach 60 min, dann höchstens stündlich |

- evcc meldet „unbekannt“ als 0 → gespeichert wird `null`.
- Ohne Werte vom Auto (schläft, abgesteckt, Verbindung kaputt) bleiben Ladestand und km in `tesla_status` auf dem
  letzten bekannten Stand, nur angesteckt/lädt wird nachgeführt.
- Die Tabellen liegen im gemeinsamen Supabase-Projekt (München und Venediger in einer Datenbank) und werden im
  Venediger-Repo angelegt: `supabase/SQL/67_tesla_ladungen.sql`. Neukirchen (Wallbox-Backend, P30X) schreibt in
  dieselbe Tabelle mit `quelle = wallbox-backend`, `ort = neukirchen`.
- `TESLA=off` in der `.env` schaltet das ab. Fällt evcc oder Supabase aus, läuft die Heizung unverändert weiter.

## Einspielen

1. Supabase: SQL 67 ist ausgeführt (15.12.2026).
2. Mini-PC München:
   ```powershell
   cd C:\Users\ulibe\heizung-muenchen
   git pull
   C:\nssm\nssm.exe restart HeizungMuenchen
   ```
3. Im Collector-Log erscheint einmal `Tesla: 110 Ladung(en) nach Supabase übertragen`.

## Geprüft

- `npm test`: 73 grün, davon 8 neu (`test/tesla.test.js`, mit echten evcc-Antworten vom 15.12.2026).
