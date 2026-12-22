# KI: Probleme lösen statt nur melden (22.12.2026)

**Auftrag Uli:** „Die Meldungen aufräumen – automatisch löschen, wenn nicht mehr relevant, und dann möchte ich, dass die KI
die angezeigten Probleme löst oder Lösungen vorschlägt.“

**Dateien:** `supabase/migration-026-ki-probleme.sql`, `frontend/src/Ki.jsx`, `doc/KI.md`. Collector unverändert.

## 1. Befund
- „Zur Info“ zeigte alles der letzten 7 Tage, auch Erledigtes. Viele Meldungen, wenige Ursachen, keine Lösung.
- 13 Räume standen seit 19./20.12. auf Automatik „Aus“, ohne dass die App das meldete.
- „Früh zu: schlechter“ verglich Nächte mit Ø 0,5 °C gegen Nächte mit Ø 6,1 °C; „früh zu“ griff nur in 7 von 28 Nächten.
- `muc_ki_suggestions_param_check` erlaubte `seq_off_delta` nicht – der Vorschlag „Spanne“ (migration-021) wäre abgebrochen. Behoben.

## 2. Was die KI jetzt prüft (`muc_ki_probleme`, alle 15 min)

| Problem | Bedingung | Lösung |
|---|---|---|
| Räume auf „Aus“ | seit > 6 h | **Knopf:** wieder einschalten (Nein = 30 Tage Ruhe) |
| Haus zu kalt | ≥ 3 Räume > 0,3 °C unter Min (bis höchstens 1 übrig ist) | **Knopf:** Nacht-Absenkung der Wärmepumpe aussetzen (`wp_hk_nacht` 3 → 2) |
| … Absenkung schon ausgesetzt | wie oben | 48 h abwarten, danach je nach Messung: Wärmepumpe am Anschlag → Räume senken / Kundendienst, sonst Heizkreis 1 „Normal“ + 1 °C |
| Haus wieder warm | 24 h alle Räume an der Untergrenze, frühestens 24 h nach dem Aussetzen | **Knopf:** Nacht-Absenkung wieder an |
| Einzelner Raum zu kalt | ≥ 6 h in 24 h unter Min | Anweisung nach Ursache: Ventil zu / wartet / Wärme kommt nicht an |
| Wärmepumpe war gestört | in den letzten 7 Tagen | beobachten bzw. Kundendienst mit Fehlercode |
| „Früh zu“ schadet | ≥ 10 % mehr Strom bei ähnlichem Wetter, je ≥ 5 Nächte | **Knopf:** ausschalten |

Grundsatz bleibt: Die KI schreibt erst nach „Ja“ (`muc_ki_decide`), jede Übernahme steht im Protokoll.
Bei zu kaltem Haus unterdrückt sie den Einzel-Hinweis „Raum wird nicht wärmer“.

## 3. Aufräumen (`muc_ki_aufraeumen`, alle 15 min)
Gelöscht werden: alte Info-Arten sofort, Planer-Infos vom Vortag, erledigte Infos nach 1 Tag, erledigte und ausgeblendete
Hinweise sowie veraltete Vorschläge nach 7 Tagen. Übernommene und abgelehnte Vorschläge bleiben.

## 4. Abgleich Venediger
Venediger hat Vorschläge mit Prüfung durch Haiku (`ki-tagesanalyse`), aber keine Ursachen-Bündelung und keine
Wärmepumpe. Übernommen sind der Grundsatz „nur bei ähnlichem Wetter urteilen“ und „eine Änderung zur Zeit“ (48 h warten).

## 5. Hinweis zu migration-025 (KI-Lernen, noch nicht eingespielt)
025 ändert dieselben Funktionen und Constraints. Vor dem Einspielen mit 026 zusammenführen, nicht einfach danach ausführen.

## 6. Test
Lokale Postgres-16-Datenbank mit den echten Werten vom 22.12.: Haus kalt → Ja → 48 h → warm → zurück, Räume aus → Ja,
Ausblenden, Tagesanalyse, alter Temperatur-Vorschlag. Migration zweimal ausgeführt.
