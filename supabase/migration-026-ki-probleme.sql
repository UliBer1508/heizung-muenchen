-- migration-026-ki-probleme.sql (22.12.2026)
-- Uli 22.12.2026: „die Meldungen aufräumen – automatisch löschen, wenn nicht mehr relevant, und dann möchte ich,
-- dass die KI die angezeigten Probleme löst oder Lösungen vorschlägt.“
-- Doku: doc/KI-PROBLEME-2026-12-22.md · mehrfach ausführbar · braucht migration-016, 021, 022, 024
-- (025 = ki-lernen, noch nicht eingespielt; ändert dieselben Funktionen – vorher mit 026 zusammenführen.)

alter table public.muc_ki_suggestions drop constraint if exists muc_ki_suggestions_param_check;
alter table public.muc_ki_suggestions add constraint muc_ki_suggestions_param_check check (
  param is null or param in ('temp_night', 'temp_pv', 'seq_off_delta', 'raeume_an', 'wp_hk_nacht', 'nacht_frueh_aus'));

-- Ein Eintrag je Ursache: anlegen, aktuell halten, von selbst schließen
create or replace function public.muc_ki_problem(
  p_rule text, p_room text, p_active boolean, p_kind text, p_title text, p_why text, p_effect text,
  p_what text default null, p_param text default null, p_old numeric default null, p_new numeric default null,
  p_evidence jsonb default null, p_block_days int default 7)
returns void language plpgsql security definer set search_path = public as $$
begin
  if coalesce(p_active, false) then
    update muc_ki_suggestions set title = p_title, why = p_why, effect = p_effect, what = p_what, evidence = p_evidence,
           old_value = p_old, new_value = p_new
     where rule = p_rule and room_id is not distinct from p_room and status = 'offen';
    if found then return; end if;
    if exists (select 1 from muc_ki_suggestions where rule = p_rule and room_id is not distinct from p_room
                and status = 'abgelehnt' and decided_at > now() - make_interval(days => p_block_days)) then return; end if;
    insert into muc_ki_suggestions (day, kind, rule, room_id, param, old_value, new_value, title, what, why, effect, evidence, status)
    values (muc_ki_today(), p_kind, p_rule, p_room, p_param, p_old, p_new, p_title, p_what, p_why, p_effect, p_evidence, 'offen');
  else
    update muc_ki_suggestions set status = 'erledigt', decided_at = now(), note = 'Hat sich erledigt'
     where rule = p_rule and room_id is not distinct from p_room and status = 'offen';
  end if;
end $$;

-- Ist das ganze Haus zu kalt? Ab 3 geregelten Räumen > 0,3 °C unter Min (letzte Stunde); einmal gemeldet, bis höchstens 1 Raum bleibt.
create or replace function public.muc_ki_haus_kalt()
returns table (kalt boolean, n int, liste text) language sql stable security definer set search_path = public as $$
  with t as (
    select ro.name, ro.temp_night, avg(rr.temp) temp
      from muc_rooms ro join muc_room_readings rr on rr.room_id = ro.id
     where ro.enabled and rr.ts > now() - interval '60 minutes' and rr.temp is not null
       and (ro.override_until is null or ro.override_until < now())
     group by ro.id, ro.name, ro.temp_night having count(*) >= 20 and avg(rr.temp) < ro.temp_night - 0.3)
  select count(*) >= case when exists (select 1 from muc_ki_suggestions where status = 'offen' and rule in ('haus_kalt', 'haus_kalt_nacht')) then 2 else 3 end,
         count(*)::int,
         string_agg(format('%s %s °C (Min %s)', name, muc_ki_num(temp), muc_ki_num(temp_night)), ', ' order by temp - temp_night)
    from t
$$;

-- „Früh zu“: nur Nächte vergleichen, in denen es griff, gegen Nächte mit ähnlicher Außentemperatur
create or replace function public.muc_ki_frueh_zu(p_run date)
returns text language plpgsql security definer set search_path = public as $$
declare a record; b record; v_an boolean; v_txt text; v_schlecht boolean;
begin
  select nacht_frueh_aus into v_an from muc_settings where id = 1;
  select count(*) n, avg(kwh_je_hgt) k, avg(outdoor_avg) o, min(outdoor_avg) lo, max(outdoor_avg) hi into a
    from muc_nacht_haus where frueh_aus_an and frueh_zu > 0 and rooms_heated > 0 and heat_kwh >= 3 and night < p_run;
  select count(*) n, avg(kwh_je_hgt) k, avg(outdoor_avg) o into b
    from muc_nacht_haus where not frueh_aus_an and rooms_heated > 0 and heat_kwh >= 3 and outdoor_avg between a.lo - 1 and a.hi + 1;
  if a.n < 5 or b.n < 5 or abs(a.o - b.o) > 2 then
    v_schlecht := false;
    v_txt := format('„Früh zu“: noch kein Urteil – es griff in %s Nächten, vergleichbar kalte Nächte davor gibt es %s (nötig je 5).', a.n, b.n);
  else
    v_schlecht := a.k > b.k * 1.10;
    v_txt := format('„Früh zu“ %s: Heizstrom nachts %s kWh je Heizgradtag (vorher %s) bei ähnlichem Wetter, %s gegen %s Nächte.',
                    case when v_schlecht then 'schlechter' when a.k < b.k * 0.95 then 'wirkt' else 'ohne klare Wirkung' end,
                    muc_ki_num(a.k), muc_ki_num(b.k), a.n, b.n);
  end if;
  perform muc_ki_problem('frueh_zu_aus', null, v_an and v_schlecht, 'vorschlag', '„Früh zu“ ausschalten?', v_txt,
    'Die Ventile bleiben nachts wieder offen, bis Loxone selbst schließt.', '„Ohne Sonne früh zu“ An → Aus', 'nacht_frueh_aus', 1, 0, null, 30);
  return v_txt;
end $$;

-- Ursachen suchen, Lösung zum Anklicken anbieten – sonst genau sagen, was zu tun ist (alle 15 min)
create or replace function public.muc_ki_probleme()
returns void language plpgsql security definer set search_path = public as $$
declare
  s muc_settings%rowtype; h record; r record; w record; f record;
  v_ids jsonb; v_list text; v_n int; v_since timestamptz; v_kalt boolean; v_stoer boolean; v_nacht boolean;
  v_seit timestamptz; v_urs text; v_loes text; v_grenze boolean;
begin
  select * into s from muc_settings where id = 1;
  -- Ohne frische Messwerte keine Aussage (dafür gibt es die Sofort-Hinweise)
  if not exists (select 1 from muc_room_readings where ts > now() - interval '15 minutes') then return; end if;

  -- 1. Räume, die die App nicht mehr regelt
  select jsonb_agg(q.id), string_agg(q.name, ', ' order by q.sort), count(*), min(q.letzter) into v_ids, v_list, v_n, v_since
    from (select ro.id, ro.name, ro.sort, (select max(ts) from muc_room_readings rr where rr.room_id = ro.id) letzter
            from muc_rooms ro where not ro.enabled) q
   where q.letzter is null or q.letzter < now() - interval '6 hours';
  perform muc_ki_problem('raeume_aus', null, v_n > 0, 'vorschlag',
    format('%s wieder einschalten?', case when v_n = 1 then '1 Raum' else v_n || ' Räume' end),
    format('Die Automatik ist aus: %s%s. Die App misst und regelt dort nicht. Loxone behält den letzten Sollwert – der Raum heizt also womöglich ungeregelt weiter, auch nachts.',
           v_list, coalesce(' (seit ' || to_char(v_since at time zone 'Europe/Berlin', 'DD.MM. HH24:MI') || ')', '')),
    'Die App regelt die Räume wieder nach Min, Normal und PV-Max. Soll ein Raum kühler bleiben: einschalten und Min/Normal tiefer stellen.',
    format('Automatik An für: %s', v_list), 'raeume_an', 0, v_n, jsonb_build_object('rooms', v_ids), 30);

  -- 2. Das ganze Haus ist zu kalt: eine Meldung statt einer je Raum
  select * into h from muc_ki_haus_kalt();
  v_kalt := h.kalt;
  select coalesce(bool_or(stoerung), false) into v_stoer from muc_wp_readings where ts > now() - interval '10 minutes';
  select count(*) filter (where stoerung) stoer_min,
         avg(vorlauf_c) filter (where status_wp = 19 and leistung_pct > 0) vl,
         avg(vorlauf_soll_c) filter (where status_wp = 19 and leistung_pct > 0) vs,
         count(*) filter (where status_wp = 19 and leistung_pct > 0) lauf,
         count(*) filter (where status_wp = 19 and leistung_pct >= 95 and vorlauf_c < vorlauf_soll_c - 2) grenze
    into w from muc_wp_readings where ts > now() - interval '24 hours';
  v_grenze := w.lauf >= 120 and w.grenze >= w.lauf * 0.3;
  select max(decided_at) into v_seit from muc_ki_suggestions where rule = 'haus_kalt_nacht' and status = 'genehmigt';
  v_nacht := s.wp_hk_modus = 'scharf' and s.wp_hk_nacht = 3;
  v_urs := format('%s Räume liegen unter ihrer Untergrenze: %s.', h.n, h.liste)
        || case when w.stoer_min >= 30 then format(' Die Wärmepumpe stand in den letzten 24 h %s h mit Störung.', muc_ki_num(w.stoer_min / 60.0)) else '' end
        || case when w.lauf >= 60 then format(' Vorlauf in den letzten 24 h im Schnitt %s °C (Soll %s °C).', muc_ki_num(w.vl), muc_ki_num(w.vs)) else '' end
        || case when v_grenze then format(' In %s h lief sie mit voller Leistung und kam trotzdem nicht auf den Vorlauf-Sollwert.', muc_ki_num(w.grenze / 60.0)) else '' end;
  perform muc_ki_problem('haus_kalt_nacht', null, v_kalt and not v_stoer and v_nacht, 'vorschlag',
    'Haus zu kalt: Nacht-Absenkung der Wärmepumpe aussetzen?',
    v_urs || format(' Der Zeitplan senkt den Heizkreis von %s bis %s Uhr ab – in dieser Zeit holen kalte Räume kaum auf.', s.evening_start, s.morning_end),
    'Die Räume holen auch nachts auf. Das kostet nachts mehr Netzstrom. Sind alle Räume wieder warm, schlägt die KI vor, die Absenkung wieder einzuschalten.',
    'Heizkreis 1 nachts: Absenk → Normal', 'wp_hk_nacht', 3, 2, null, 3);
  v_loes := case
    when v_seit > now() - interval '48 hours' and not v_nacht then
      format('Läuft: Die Nacht-Absenkung ist seit %s ausgesetzt. Estrich braucht 1–2 Tage – vorher nichts weiter ändern.', to_char(v_seit at time zone 'Europe/Berlin', 'DD.MM. HH24:MI'))
    when v_grenze then
      'Die Wärmepumpe ist am Anschlag, ein höherer Sollwert hilft dann nicht. 1. In wenig genutzten Räumen Normal und Min senken. 2. Bleibt es so: Weishaupt-Kundendienst Leistung, Durchfluss und Filter prüfen lassen.'
    else
      'Die Wärmepumpe hat noch Reserve, der Vorlauf ist zu niedrig: Tab Wärmepumpe › Einstellen › Heizkreis 1 „Normal“ um 1 °C höher stellen und 2 Tage abwarten.' end;
  perform muc_ki_problem('haus_kalt', null,
    v_kalt and not v_stoer and not exists (select 1 from muc_ki_suggestions where rule = 'haus_kalt_nacht' and status = 'offen'),
    'info', 'Das Haus wird nicht warm genug', v_urs, v_loes);

  -- 3. Alle Räume wieder warm: Nacht-Absenkung zurück (nur wenn die KI sie ausgesetzt hat)
  perform muc_ki_problem('haus_warm_nacht', null,
    v_seit is not null and s.wp_hk_modus = 'scharf' and s.wp_hk_nacht = 2 and v_seit < now() - interval '24 hours' and not v_kalt
      and not exists (select 1 from muc_room_readings rr join muc_rooms ro on ro.id = rr.room_id
                       where ro.enabled and rr.ts > now() - interval '24 hours' group by ro.id, ro.temp_night
                      having count(*) filter (where rr.temp < ro.temp_night - 0.2) > 120)
      and exists (select 1 from muc_rooms where enabled),
    'vorschlag', 'Haus ist wieder warm: Nacht-Absenkung wieder einschalten?',
    'Alle geregelten Räume lagen in den letzten 24 h an oder über ihrer Untergrenze.',
    'Nachts weniger Netzstrom, der warme Estrich trägt durch die Nacht.',
    'Heizkreis 1 nachts: Normal → Absenk', 'wp_hk_nacht', 2, 3, null, 3);

  -- 4. Einzelne Räume zu kalt (nur wenn nicht das ganze Haus kalt ist): Ursache aus Ventil und Modus
  for r in
    select ro.id, ro.name, ro.temp_night, ro.priority, q.kalt_min, q.wartet, q.zu, q.jetzt
      from muc_rooms ro
      left join lateral (
        select count(*) filter (where rr.temp < ro.temp_night - 0.3) kalt_min,
               count(*) filter (where rr.temp < ro.temp_night - 0.3 and rr.mode = 'WARTET') wartet,
               count(*) filter (where rr.temp < ro.temp_night - 0.3 and rr.mode <> 'WARTET' and rr.valve = 0) zu,
               (array_agg(rr.temp order by rr.ts desc))[1] jetzt
          from muc_room_readings rr
         where rr.room_id = ro.id and rr.ts > now() - interval '24 hours' and rr.temp is not null and rr.mode <> 'OVERRIDE') q on true
  loop
    perform muc_ki_problem('raum_kalt', r.id,
      not v_kalt and not v_stoer and coalesce(r.kalt_min, 0) >= 360 and r.jetzt < r.temp_night - 0.2
        and exists (select 1 from muc_rooms where id = r.id and enabled),
      'info', format('%s ist zu kalt', r.name),
      format('Der Raum hat %s °C und lag in den letzten 24 h %s h unter seiner Untergrenze (%s °C). %s',
             muc_ki_num(r.jetzt), muc_ki_num(r.kalt_min / 60.0), muc_ki_num(r.temp_night),
             case when r.zu >= r.kalt_min * 0.4 then 'Das Ventil war dabei meist zu, obwohl die App heizen wollte.'
                  when r.wartet >= r.kalt_min * 0.4 then 'Der Raum musste meist warten, weil andere Räume zuerst dran waren.'
                  else 'Das Ventil war dabei meist offen, die Wärme kommt aber nicht an.' end),
      case when r.zu >= r.kalt_min * 0.4 then 'In der Raumkarte „Ventil auf (Test)“ drücken. Bleibt es zu: Raumregler in Loxone und Stellantrieb am Heizkreisverteiler prüfen.'
           when r.wartet >= r.kalt_min * 0.4 then format('Priorität höher stellen (jetzt %s) oder unter Einstellungen einen Kreis mehr erlauben (jetzt %s).', r.priority, s.max_grid_circuits)
           else 'Durchfluss am Heizkreisverteiler und Stellantrieb prüfen, Fenster oder Tür offen?' end);
  end loop;

  -- 5. Störung der Wärmepumpe in den letzten 7 Tagen (vorbei, aber nicht geklärt)
  select min(ts) von, max(ts) bis, count(*) n, max(fehler) code, count(distinct (ts at time zone 'Europe/Berlin')::date) tage
    into f from muc_wp_readings where stoerung and ts > now() - interval '7 days';
  perform muc_ki_problem('wp_fehler_offen', null, f.n >= 10 and not v_stoer, 'info',
    'Wärmepumpe war gestört – Ursache offen',
    format('%s%s stand die Wärmepumpe %s h.', case when f.tage = 1 then 'Am ' || to_char(f.von at time zone 'Europe/Berlin', 'DD.MM. HH24:MI') || '–' || to_char(f.bis at time zone 'Europe/Berlin', 'HH24:MI')
                                               else format('An %s der letzten 7 Tage', f.tage) end,
           coalesce(' (Fehlercode ' || f.code || ')', ''), muc_ki_num(f.n / 60.0)),
    case when f.tage > 1 then 'Die Störung kommt wieder: Weishaupt-Kundendienst mit Fehlercode und Uhrzeit anrufen.'
         else 'Beobachten. Kommt sie noch einmal, den Weishaupt-Kundendienst mit Fehlercode und Uhrzeit anrufen. Bedeutung: Tab Wärmepumpe › Fehler & Hilfe.' end);
end $$;

-- Automatisch löschen, was nicht mehr gilt. Übernommene Änderungen bleiben für immer im Verlauf.
create or replace function public.muc_ki_aufraeumen()
returns int language plpgsql security definer set search_path = public as $$
declare v_n int; v_m int;
begin
  delete from muc_ki_suggestions where kind = 'info' and (
       rule in ('zu_kalt', 'nacht_nachgeheizt_info', 'nacht_frueh_aus_wirkung')          -- alte Meldungen je Raum
    or (rule = 'planer_pruefung' and coalesce(day, created_at::date) < muc_ki_today())    -- Planer meldet täglich neu
    or (rule = 'spanne_durch_min' and created_at < now() - interval '2 days')
    or (status in ('erledigt', 'veraltet') and coalesce(decided_at, created_at) < now() - interval '1 day')
    or (status = 'abgelehnt' and decided_at < now() - interval '30 days'));
  get diagnostics v_n = row_count;
  delete from muc_ki_suggestions s where (
       (s.kind = 'hinweis' and s.status in ('erledigt', 'abgelehnt') and s.decided_at < now() - interval '7 days')
    or (s.kind in ('vorschlag', 'ruecknahme') and s.status in ('erledigt', 'veraltet') and s.decided_at < now() - interval '7 days'))
    and not exists (select 1 from muc_ki_suggestions c where c.parent_id = s.id);
  get diagnostics v_m = row_count;
  return v_n + v_m;
end $$;

revoke all on function public.muc_ki_problem(text, text, boolean, text, text, text, text, text, text, numeric, numeric, jsonb, int) from public, anon, authenticated;
revoke all on function public.muc_ki_haus_kalt() from public, anon, authenticated;
revoke all on function public.muc_ki_frueh_zu(date) from public, anon, authenticated;
revoke all on function public.muc_ki_probleme() from public, anon, authenticated;
revoke all on function public.muc_ki_aufraeumen() from public, anon, authenticated;

-- Geänderte Funktionen (Grundlage: Stand der Datenbank vom 22.12.2026)
CREATE OR REPLACE FUNCTION public.muc_ki_hints_regelung()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  s muc_settings%rowtype;
  v_list text; v_n int; v_hw numeric; v_total int := 0;
begin
  select * into s from muc_settings where id = 1;

  select string_agg(format('%s (Ist %s °C, Soll %s °C)', ro.name, muc_ki_num(q.t), muc_ki_num(q.sp)), ', ' order by ro.sort), count(*)
    into v_list, v_n
    from (select rr.room_id, avg(rr.temp) t, avg(rr.setpoint) sp
            from muc_room_readings rr
           where rr.ts > now() - interval '45 minutes' and rr.temp is not null and rr.setpoint is not null
           group by rr.room_id
          having count(*) >= 35 and max(rr.valve) = 0 and min(rr.setpoint - rr.temp) >= 1) q
    join muc_rooms ro on ro.id = q.room_id
   where ro.enabled;
  perform muc_ki_hint('ventil_oeffnet_nicht', 'Ventil öffnet nicht',
    format('Seit mindestens 45 Minuten liegt der Sollwert mindestens 1 °C über dem Ist, das Ventil bleibt aber zu: %s. '
           'Der Sollwert kommt in Loxone an, der Raumregler macht trotzdem nicht auf – der Raum belegt einen Kreis, heizt aber nicht.', v_list),
    'In der Raumkarte „Ventil auf (Test)“ drücken. Bleibt es zu: in Loxone Config Raumregler (Betriebsart, Heizen erlaubt), '
    'Ventilausgang und Stellantrieb am Heizkreisverteiler prüfen.',
    coalesce(v_n, 0) > 0, 'Ventile öffnen wieder');
  v_total := v_total + coalesce(v_n, 0);

  select avg(greatest(e.consumption_w - coalesce(e.car_w, 0) - coalesce(s.baseload_w, 350), 0))
    into v_hw from muc_energy_readings e where e.ts > now() - interval '6 hours';
  select string_agg(format('%s (%s → %s °C, Ziel %s °C)', ro.name, muc_ki_num(q.t0), muc_ki_num(q.t1), muc_ki_num(q.sp)), ', ' order by ro.sort), count(*)
    into v_list, v_n
    from (select rr.room_id,
                 (array_agg(rr.temp order by rr.ts))[1] t0,
                 (array_agg(rr.temp order by rr.ts desc))[1] t1,
                 avg(rr.setpoint) sp
            from muc_room_readings rr
           where rr.ts > now() - interval '6 hours' and rr.temp is not null
           group by rr.room_id
          having count(*) >= 300 and avg((rr.valve > 0)::int) >= 0.8) q
    join muc_rooms ro on ro.id = q.room_id
   where ro.enabled and q.t1 - q.t0 <= 0 and q.t1 < q.sp - 0.3;
  -- Ist das ganze Haus zu kalt, steht die gemeinsame Ursache unter „Probleme und Lösungen“ (migration-026)
  perform muc_ki_hint('raum_nicht_warm', 'Raum wird nicht wärmer, obwohl geheizt wird',
    format('Seit 6 Stunden ist das Ventil fast immer offen und die Wärmepumpe läuft (Heizstrom im Schnitt %s W), '
           'die Temperatur ist aber nicht gestiegen: %s. Die Wärme kommt in diesem Kreis nicht an.', muc_ki_num(v_hw, 0), v_list),
    'Stellantrieb und Durchfluss am Heizkreisverteiler prüfen (Ventil wirklich offen? Durchflussanzeige?), '
    'Vorlauftemperatur der Wärmepumpe prüfen, Fenster/Tür offen?',
    coalesce(v_hw, 0) >= 800 and coalesce(v_n, 0) > 0
      and not (select kalt from muc_ki_haus_kalt()), 'Räume werden wieder wärmer');
  v_total := v_total + coalesce(v_n, 0);

  select string_agg(format('%s %s× auf%s', q.name, q.auf, case when q.soll < q.auf then ' (Loxone schaltet selbst)' else '' end), ', ' order by q.auf desc), count(*)
    into v_list, v_n
    from (select ro.name, ro.sort,
                 count(*) filter (where x.valve = 1 and x.pv = 0) auf,
                 count(*) filter (where x.setpoint is distinct from x.psp and x.psp is not null) soll
            from (select rr.room_id, rr.valve, rr.setpoint,
                         lag(rr.valve) over w pv, lag(rr.setpoint) over w psp
                    from muc_room_readings rr where rr.ts > now() - interval '6 hours'
                  window w as (partition by rr.room_id order by rr.ts)) x
            join muc_rooms ro on ro.id = x.room_id
           where ro.enabled
           group by ro.name, ro.sort) q
   where q.auf >= 4;
  perform muc_ki_hint('ventil_schaltet_oft', 'Ventile schalten zu oft',
    format('In den letzten 6 Stunden: %s. Bei Fußbodenheizung kommt die Wärme erst nach Stunden im Estrich an – '
           'so oft auf und zu heißt: die Wärme kommt kaum an, die Wärmepumpe taktet. Ursache ist die Steuerung, nicht der Raum.', v_list),
    format('Einstellungen › Ohne PV-Überschuss › „Spanne“ (jetzt %s °C) erhöhen; die KI schlägt das nach dem Tag vor. '
           'Steht „Loxone schaltet selbst“ dabei: Raumregler in Loxone prüfen.', muc_ki_num(s.seq_off_delta)),
    coalesce(v_n, 0) > 0, 'Ventile schalten wieder ruhig');
  v_total := v_total + coalesce(v_n, 0);
  return v_total;
end $function$;

CREATE OR REPLACE FUNCTION public.muc_ki_analyse(p_day date DEFAULT NULL::date)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_day   date := coalesce(p_day, muc_ki_today() - 1);
  v_run   date := v_day + 1;
  v_from  date := v_day - 6;
  r record; x record;
  v_cnt int := 0; v_cfg int := 0; v_info int := 0; v_hint int; v_new numeric; v_cap numeric;
  v_sum text; v_stats jsonb; v_feed numeric; v_heat numeric; v_ds record; v_nights text; v_cold text; v_missing int; v_n_rooms int;
  v_nh record; v_since timestamptz; v_night_h numeric; v_wirk text;
begin
  perform muc_room_nights_rebuild(v_day - 7, v_day);
  update muc_ki_suggestions s set status = 'veraltet', decided_at = now(),
         note = 'Wert wurde inzwischen anders eingestellt'
    from muc_rooms ro
   where s.status = 'offen' and s.kind in ('vorschlag', 'ruecknahme') and ro.id = s.room_id
     and s.old_value is distinct from (case s.param when 'temp_night' then ro.temp_night else ro.temp_pv end);
  create temp table if not exists _muc_days (day date, room_id text, n int, cold_min int, warm_min int, pv_min int,
                                             pv_reached boolean, t_morning numeric, t_max numeric, valve_min int, feed numeric, heat numeric) on commit drop;
  truncate _muc_days;
  for x in select generate_series(v_from, v_day, interval '1 day')::date d loop
    select coalesce(ds.feed_kwh, sm.feed_kwh), coalesce(ds.heat_kwh, sm.heat_kwh) into v_feed, v_heat
      from (select 1) one
      left join muc_daily_stats ds on ds.day = x.d
      left join lateral (select * from muc_day_summary(x.d) limit 1) sm on ds.day is null;
    insert into _muc_days select x.d, t.*, v_feed, v_heat from muc_ki_room_day(x.d) t;
  end loop;
  for r in
    select s.*, ro.name, ro.temp_night cur_night, ro.temp_pv cur_pv
      from muc_ki_suggestions s join muc_rooms ro on ro.id = s.room_id
     where s.status in ('genehmigt', 'geaendert') and s.kind = 'vorschlag'
       and s.check_after is not null and s.check_after <= v_run and s.effect_at is null
  loop
    declare
      d0 date := (r.decided_at at time zone 'Europe/Berlin')::date;
      hb numeric; ha numeric; cb numeric; ca numeric; verdict text; worse boolean;
    begin
      select avg(heat_min) filter (where night between d0 - 3 and d0 - 1),
             avg(heat_min) filter (where night between d0 and d0 + 2)
        into hb, ha from muc_room_nights where room_id = r.room_id and n > 0;
      select avg(t.cold_min) into cb from generate_series(d0 - 3, d0 - 1, interval '1 day') g(d), muc_ki_room_day(g.d::date) t where t.room_id = r.room_id;
      select avg(t.cold_min) into ca from generate_series(d0 + 1, d0 + 3, interval '1 day') g(d), muc_ki_room_day(g.d::date) t where t.room_id = r.room_id;
      worse := coalesce(ca, 0) - coalesce(cb, 0) > 60;
      verdict := case
        when worse then 'schlechter: der Raum lag danach deutlich länger unter Soll'
        when ha is not null and hb is not null and ha < hb - 15 then 'wie erwartet: nachts weniger nachgeheizt'
        else 'keine klare Wirkung erkennbar (Wetter und Sonne waren anders)' end;
      update muc_ki_suggestions set effect_at = now(),
             effect_text = format('%s: %s. Nachts nachgeheizt vorher Ø %s min, nachher Ø %s min. Unter Soll tagsüber vorher Ø %s min, nachher Ø %s min.',
                                  r.name, verdict, muc_ki_num(hb, 0), muc_ki_num(ha, 0), muc_ki_num(cb, 0), muc_ki_num(ca, 0))
       where id = r.id;
      if worse and muc_ki_allowed('ruecknahme', r.room_id, 7)
         and (case r.param when 'temp_night' then r.cur_night else r.cur_pv end) = r.decided_value then
        insert into muc_ki_suggestions (day, kind, rule, room_id, param, old_value, new_value, title, what, why, effect, days, parent_id, evidence)
        values (v_run, 'ruecknahme', 'ruecknahme', r.room_id, r.param, r.decided_value, r.old_value,
                format('%s: Änderung zurücknehmen?', r.name),
                format('%s %s → %s °C (wie vorher)', case r.param when 'temp_night' then 'Absenk' else 'PV-Laden' end,
                       muc_ki_num(r.decided_value), muc_ki_num(r.old_value)),
                format('Seit der Änderung lag der Raum tagsüber im Schnitt %s min unter Soll, vorher %s min.', muc_ki_num(ca, 0), muc_ki_num(cb, 0)),
                'Der alte Wert war wärmer – zurück auf den bewährten Stand.', 3, r.id,
                jsonb_build_object('heat_before', hb, 'heat_after', ha, 'cold_before', cb, 'cold_after', ca));
        v_cnt := v_cnt + 1;
      end if;
    end;
  end loop;
  select nacht_frueh_aus_seit, extract(epoch from muc_ki_at(v_day + 1, morning_start) - muc_ki_at(v_day, night_start)) / 3600.0
    into v_since, v_night_h from muc_settings where id = 1;
  v_night_h := greatest(coalesce(v_night_h, 8), 1);
  for r in
    select ro.*, m.nights, m.drop_med, m.k_p75, m.heated7, m.heat_min7, m.nights7,
           (select count(*) from _muc_days d where d.room_id = ro.id and d.cold_min > 120 and d.heat >= 3) cold_days,
           (select round(avg(d.cold_min) filter (where d.cold_min > 120) / 60.0, 1) from _muc_days d where d.room_id = ro.id and d.heat >= 3) cold_h,
           (select count(*) from _muc_days d where d.room_id = ro.id and d.feed >= 2 and d.heat >= 3 and d.pv_reached) pv_full_days,
           (select string_agg(muc_ki_day(d.day), ', ' order by d.day) from _muc_days d where d.room_id = ro.id and d.feed >= 2 and d.heat >= 3 and d.pv_reached) pv_full_list,
           (select count(distinct d.day) from _muc_days d where d.feed >= 2 and d.heat >= 3) sunny_days,
           (select count(*) from muc_room_nights n where n.room_id = ro.id and n.night between v_from - 1 and v_day and n.heat_min > 30) night_heat_n,
           (select round(avg(n.heat_min) filter (where n.heat_min > 30)) from muc_room_nights n where n.room_id = ro.id and n.night between v_from - 1 and v_day) night_heat_avg,
           (select count(*) from muc_room_nights n where n.room_id = ro.id and n.night between v_from - 1 and v_day and n.n > 0) nights_seen,
           (select count(*) from muc_room_nights n where n.room_id = ro.id and n.night between v_from - 1 and v_day
               and n.heat_min > 30 and n.t_end is not null and n.t_end <= ro.temp_night + 0.3) night_floor_n,
           (select round(avg(n.heat_min)) from muc_room_nights n where n.room_id = ro.id and n.night between v_from - 1 and v_day
               and n.heat_min > 30 and n.t_end is not null and n.t_end <= ro.temp_night + 0.3) night_floor_min,
           (select round(avg(n.peak_over_floor), 1) from muc_room_nights n where n.room_id = ro.id and n.night between v_from - 1 and v_day
               and n.heat_min > 30) night_peak
      from muc_rooms ro left join muc_room_model() m on m.room_id = ro.id
     where ro.enabled
     order by ro.sort
  loop
    if r.temp_night >= r.temp_normal and muc_ki_allowed('absenk_fehlt', r.id, 30) then
      v_new := greatest(r.temp_normal - 1, r.min_temp);
      insert into muc_ki_suggestions (day, kind, rule, room_id, param, old_value, new_value, title, what, why, effect, days, evidence)
      values (v_run, 'vorschlag', 'absenk_fehlt', r.id, 'temp_night', r.temp_night, v_new,
              case when r.temp_night > r.temp_normal then format('%s: Absenk liegt über Normal – vertauscht?', r.name)
                   else format('%s: nachts 1 °C absenken?', r.name) end,
              format('Absenk %s → %s °C (Normal bleibt %s °C)', muc_ki_num(r.temp_night), muc_ki_num(v_new), muc_ki_num(r.temp_normal)),
              case when r.temp_night > r.temp_normal then
                     format('Absenk (%s °C) ist höher als Normal (%s °C). Nachts wird der Raum damit wärmer gehalten als tagsüber. Ist eigentlich Normal zu niedrig, stell Normal selbst höher.',
                            muc_ki_num(r.temp_night), muc_ki_num(r.temp_normal))
                   when r.night_heat_n > 0 then
                     format('Absenk und Normal sind gleich (%s °C). Der Raum wird deshalb nachts schon nachgeheizt, wenn er wenige Zehntelgrad abkühlt – gemessen in %s von %s der letzten Nächte, im Schnitt %s min.',
                            muc_ki_num(r.temp_normal), r.night_heat_n, r.nights_seen, r.night_heat_avg)
                   else format('Absenk und Normal sind gleich (%s °C). Damit heizt die Wärmepumpe nachts nach, sobald der Raum wenige Zehntelgrad abkühlt. In den letzten Nächten kam das noch nicht vor – der Vorschlag folgt deiner Regel „Absenk = Normal − 1 °C“.',
                            muc_ki_num(r.temp_normal))
              end,
              case when r.nights >= 3 then
                     format('Gemessen kühlt der Raum ohne Heizen pro Nacht etwa %s °C ab. 1 °C Puffer reicht, damit die Wärmepumpe nachts meist aus bleibt und der Estrich die Nacht überbrückt. Morgens ist der Raum dafür bis zu 1 °C kühler, bis die Heizzeit beginnt.',
                            muc_ki_num(r.drop_med))
                   else 'Mit 1 °C Puffer überbrückt der Estrich die Nacht, die Wärmepumpe bleibt nachts meist aus. Morgens ist der Raum dafür bis zu 1 °C kühler, bis die Heizzeit beginnt.'
              end,
              r.nights_seen, jsonb_build_object('nights_heated', r.night_heat_n, 'nights_seen', r.nights_seen, 'heat_min_avg', r.night_heat_avg, 'drop_med', r.drop_med));
      v_cfg := v_cfg + 1;
      continue;
    end if;
    if r.temp_night < r.temp_normal and r.night_floor_n >= 3 and v_cnt < 3
       and r.temp_night - 0.5 >= greatest(r.temp_normal - 2, r.min_temp, 5)
       and muc_ki_allowed('nacht_untergrenze', r.id, 7) then
      insert into muc_ki_suggestions (day, kind, rule, room_id, param, old_value, new_value, title, what, why, effect, days, evidence)
      values (v_run, 'vorschlag', 'nacht_untergrenze', r.id, 'temp_night', r.temp_night, r.temp_night - 0.5,
              format('%s: Untergrenze 0,5 °C tiefer?', r.name),
              format('Untergrenze %s → %s °C (Normal bleibt %s °C)', muc_ki_num(r.temp_night), muc_ki_num(r.temp_night - 0.5), muc_ki_num(r.temp_normal)),
              format('In %s der letzten %s Nächte hat die Wärmepumpe den Raum nachts geheizt (im Schnitt %s min), nur um die Untergrenze zu halten – morgens lag er trotzdem wieder auf der Untergrenze.%s',
                     r.night_floor_n, r.nights_seen, r.night_floor_min,
                     coalesce(format(' Spitze über der Untergrenze im Schnitt %s °C.', muc_ki_num(r.night_peak)), '')),
              case when r.nights >= 3 and r.drop_med > 0.05 then
                     format('Ohne Heizen kühlt der Raum gemessen etwa %s °C pro Nacht ab – 0,5 °C tiefer heißt grob %s h länger ohne Nachheizen. Morgens ist er dafür bis zu 0,5 °C kühler, bis die Heizzeit beginnt. Grundsatz: nachts nur die Untergrenze halten, den Estrich laden wir mit Sonne.',
                            muc_ki_num(r.drop_med), muc_ki_num(least(v_night_h, 0.5 * v_night_h / r.drop_med), 0))
                   else 'Nachts weniger Netzstrom für die Wärmepumpe. Morgens ist der Raum dafür bis zu 0,5 °C kühler, bis die Heizzeit beginnt. Grundsatz: nachts nur die Untergrenze halten, den Estrich laden wir mit Sonne.'
              end,
              r.night_floor_n, jsonb_build_object('nights_floor', r.night_floor_n, 'nights_seen', r.nights_seen,
                                                  'heat_min_avg', r.night_floor_min, 'peak', r.night_peak, 'drop_med', r.drop_med));
      v_cnt := v_cnt + 1;
      continue;
    end if;
    if r.pv_prio > 0 and r.pv_full_days >= 3 and v_cnt < 3 then
      v_cap := least(r.temp_normal + 2, r.max_temp, 26);
      if r.temp_pv + 0.5 <= v_cap and muc_ki_allowed('estrich_mehr', r.id, 7) then
        insert into muc_ki_suggestions (day, kind, rule, room_id, param, old_value, new_value, title, what, why, effect, days, evidence)
        values (v_run, 'vorschlag', 'estrich_mehr', r.id, 'temp_pv', r.temp_pv, r.temp_pv + 0.5,
                format('%s: mit Sonne etwas mehr laden?', r.name),
                format('PV-Laden %s → %s °C', muc_ki_num(r.temp_pv), muc_ki_num(r.temp_pv + 0.5)),
                format('An %s Sonnentagen (%s) hat der Raum seinen PV-Wert erreicht, und trotzdem gingen jeweils mindestens 2 kWh ins Netz.', r.pv_full_days, r.pv_full_list),
                'Mehr Sonnenwärme im Estrich, die abends und nachts nachwirkt – weniger Netzstrom für die Heizung. Der Raum wird an Sonnentagen bis zu 0,5 °C wärmer.',
                r.pv_full_days, jsonb_build_object('days', r.pv_full_list));
        v_cnt := v_cnt + 1;
        continue;
      end if;
    end if;
    if r.temp_night < r.temp_normal and r.night_heat_n >= 3 then
      if r.pv_prio > 0 and r.sunny_days >= 2 and v_cnt < 3 and r.temp_pv + 0.5 <= least(r.temp_normal + 2, r.max_temp, 26)
         and muc_ki_allowed('nacht_nachgeheizt', r.id, 7) and muc_ki_allowed('estrich_mehr', r.id, 7) then
        insert into muc_ki_suggestions (day, kind, rule, room_id, param, old_value, new_value, title, what, why, effect, days, evidence)
        values (v_run, 'vorschlag', 'nacht_nachgeheizt', r.id, 'temp_pv', r.temp_pv, r.temp_pv + 0.5,
                format('%s: tagsüber mehr Wärme speichern?', r.name),
                format('PV-Laden %s → %s °C', muc_ki_num(r.temp_pv), muc_ki_num(r.temp_pv + 0.5)),
                format('In %s der letzten %s Nächte wurde der Raum nachgeheizt (im Schnitt %s min). Der Estrich reicht nicht über die Nacht.',
                       r.night_heat_n, r.nights_seen, r.night_heat_avg),
                'An Sonnentagen mehr Wärme in den Estrich – nachts weniger Netzstrom. An trüben Tagen ändert sich nichts.',
                r.night_heat_n, jsonb_build_object('nights_heated', r.night_heat_n, 'heat_min_avg', r.night_heat_avg));
        v_cnt := v_cnt + 1;
      end if;
    end if;
  end loop;
  select * into v_ds from muc_daily_stats where day = v_day;
  if not found then select * into v_ds from muc_day_summary(v_day) limit 1; end if;
  select string_agg(format('%s %s min', ro.name, n.heat_min), ', ' order by n.heat_min desc)
    into v_nights
    from (select * from muc_room_nights where night = v_day and heat_min > 30 order by heat_min desc limit 3) n
    join muc_rooms ro on ro.id = n.room_id;
  select string_agg(format('%s %s h', ro.name, muc_ki_num(d.cold_min / 60.0)), ', ' order by d.cold_min desc)
    into v_cold
    from (select * from _muc_days where day = v_day and cold_min > 60 order by cold_min desc limit 3) d
    join muc_rooms ro on ro.id = d.room_id;
  select count(*) into v_hint from muc_ki_suggestions where kind = 'hinweis' and status = 'offen';
  select count(*) into v_n_rooms from muc_rooms where enabled;
  select v_n_rooms - count(*) into v_missing from _muc_days where day = v_day and n >= 576;
  v_sum := format('%s: außen Ø %s °C, Sonne %s kWh, davon %s kWh ins Netz. Wärmepumpe ca. %s kWh, davon %s kWh aus dem Netz.',
                  muc_ki_day(v_day), muc_ki_num(v_ds.outdoor_avg), muc_ki_num(v_ds.pv_kwh), muc_ki_num(v_ds.feed_kwh),
                  muc_ki_num(v_ds.heat_kwh), muc_ki_num(v_ds.heat_grid_kwh))
        || case when v_cold is not null then ' Unter Soll: ' || v_cold || '.' else ' Alle Räume lagen in ihrer Heizzeit im Rahmen.' end
        || case when v_nights is not null then ' Letzte Nacht nachgeheizt: ' || v_nights || '.' else ' Letzte Nacht wurde kein Raum nachgeheizt.' end
        || case when coalesce(v_ds.heat_kwh, 0) < 3 and coalesce(v_ds.outdoor_avg, 0) < 15 then ' Die Wärmepumpe hat praktisch nicht geheizt.' else '' end
        || case when v_missing > 0 then format(' Für %s von %s Räumen fehlen Messwerte – die Aussagen dazu sind unvollständig.', v_missing, v_n_rooms) else '' end;
  select * into v_nh from muc_nacht_haus where night = v_day;
  if found and v_nh.heat_kwh is not null then
    v_sum := v_sum || format(' Nacht: Wärmepumpe ca. %s kWh (%s kWh aus dem Netz)%s%s.',
                             muc_ki_num(v_nh.heat_kwh), muc_ki_num(v_nh.heat_grid_kwh),
                             case when coalesce(v_nh.rooms_heated, 0) > 0
                                  then format(', %s Räume nachgeheizt, Spitze über der Untergrenze Ø %s °C', v_nh.rooms_heated, muc_ki_num(v_nh.peak_avg))
                                  else ', kein Raum nachgeheizt' end,
                             case when coalesce(v_nh.frueh_zu, 0) > 0 then format(', %s× früh zu', v_nh.frueh_zu) else '' end);
  end if;
  if v_since is not null then
    v_wirk := muc_ki_frueh_zu(v_run);
    if v_wirk is not null then v_sum := v_sum || ' ' || v_wirk; end if;
  end if;
  v_stats := jsonb_build_object('outdoor_avg', v_ds.outdoor_avg, 'pv_kwh', v_ds.pv_kwh, 'feed_kwh', v_ds.feed_kwh,
                                'heat_kwh', v_ds.heat_kwh, 'heat_grid_kwh', v_ds.heat_grid_kwh,
                                'suggestions', v_cnt + v_cfg, 'infos', v_info, 'hints_open', v_hint, 'rooms_missing', v_missing,
                                'night_heat_kwh', v_nh.heat_kwh, 'night_heat_grid_kwh', v_nh.heat_grid_kwh, 'night_peak', v_nh.peak_avg,
                                'night_frueh_zu', v_nh.frueh_zu, 'frueh_aus_wirkung', v_wirk);
  insert into muc_ki_runs (day, summary, stats, result, created_at)
  values (v_run, v_sum, v_stats, format('%s Vorschläge, %s Infos', v_cnt + v_cfg, v_info), now())
  on conflict (day) do update set summary = excluded.summary, stats = excluded.stats, result = excluded.result, created_at = now();
  return v_sum;
end $function$;

CREATE OR REPLACE FUNCTION public.muc_ki_decide(p_id bigint, p_action text, p_value numeric DEFAULT NULL::numeric, p_note text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  s muc_ki_suggestions%rowtype; ro muc_rooms%rowtype; v numeric; cur numeric; lo numeric; hi numeric; lbl text;
begin
  select * into s from muc_ki_suggestions where id = p_id for update;
  if not found then return jsonb_build_object('ok', false, 'msg', 'Eintrag nicht gefunden'); end if;
  if s.status <> 'offen' then return jsonb_build_object('ok', false, 'msg', 'Wurde bereits entschieden'); end if;
  if p_action = 'nein' then
    update muc_ki_suggestions set status = 'abgelehnt', decided_at = now(), note = nullif(p_note, '') where id = p_id;
    return jsonb_build_object('ok', true, 'msg', case when s.kind = 'hinweis' then 'Ausgeblendet' when s.kind = 'info' then 'Ausgeblendet – kommt frühestens in 7 Tagen wieder' else 'Abgelehnt – kommt frühestens in 7 Tagen wieder' end);
  end if;
  if s.kind not in ('vorschlag', 'ruecknahme') or s.param is null then
    return jsonb_build_object('ok', false, 'msg', 'Hier gibt es nichts zu übernehmen');
  end if;
  if p_action not in ('ja', 'wert') then return jsonb_build_object('ok', false, 'msg', 'Unbekannte Aktion'); end if;
  -- Lösungen ohne Temperaturwert (migration-026): nur Ja/Nein, der Stand wird vor dem Schreiben geprüft
  if s.param in ('raeume_an', 'wp_hk_nacht', 'nacht_frueh_aus') then
    if p_action <> 'ja' then return jsonb_build_object('ok', false, 'msg', 'Hier gibt es nur Ja oder Nein'); end if;
    if s.param = 'raeume_an' then
      with u as (update muc_rooms set enabled = true
                  where not enabled and id in (select jsonb_array_elements_text(s.evidence -> 'rooms')) returning name)
      select string_agg(name, ', '), count(*) into lbl, v from u;
      if coalesce(v, 0) = 0 then
        update muc_ki_suggestions set status = 'veraltet', decided_at = now(), note = 'Räume waren schon an' where id = p_id;
        return jsonb_build_object('ok', false, 'msg', 'Die Räume sind inzwischen schon an.');
      end if;
      lbl := format('Automatik wieder an: %s', lbl);
    elsif s.param = 'wp_hk_nacht' then
      update muc_settings set wp_hk_nacht = s.new_value::smallint, updated_at = now()
       where id = 1 and wp_hk_nacht = s.old_value::smallint and wp_hk_modus = 'scharf';
      if not found then
        update muc_ki_suggestions set status = 'veraltet', decided_at = now(), note = 'Zeitplan war inzwischen anders eingestellt' where id = p_id;
        return jsonb_build_object('ok', false, 'msg', 'Der Zeitplan der Wärmepumpe wurde inzwischen geändert – Vorschlag verworfen.');
      end if;
      lbl := case when s.new_value = 2 then 'Wärmepumpe: Nacht-Absenkung ausgesetzt (Heizkreis 1 nachts Normal)'
                  else 'Wärmepumpe: Nacht-Absenkung wieder an (Heizkreis 1 nachts Absenk)' end;
    else
      update muc_settings set nacht_frueh_aus = false, updated_at = now() where id = 1 and nacht_frueh_aus;
      if not found then
        update muc_ki_suggestions set status = 'veraltet', decided_at = now(), note = '„Früh zu“ war schon aus' where id = p_id;
        return jsonb_build_object('ok', false, 'msg', '„Früh zu“ ist inzwischen schon aus.');
      end if;
      lbl := '„Ohne Sonne früh zu“ ausgeschaltet';
    end if;
    insert into muc_decisions (kind, room_id, mode, target, reason, dry_run)
    values ('ki', null, null, null, 'KI-Lösung übernommen: ' || lbl || '. ' || coalesce(s.why, ''), false);
    update muc_ki_suggestions set status = 'genehmigt', decided_at = now(), decided_value = s.new_value, note = nullif(p_note, '') where id = p_id;
    return jsonb_build_object('ok', true, 'msg', lbl || '. Der Collector setzt es innerhalb weniger Minuten um.');
  end if;
  v := round(case when p_action = 'ja' then s.new_value else p_value end, 1);
  if v is null then return jsonb_build_object('ok', false, 'msg', 'Kein Wert angegeben'); end if;

  if s.param = 'seq_off_delta' then
    select seq_off_delta into cur from muc_settings where id = 1 for update;
    if cur is distinct from s.old_value then
      update muc_ki_suggestions set status = 'veraltet', decided_at = now(), note = 'Wert war inzwischen anders eingestellt' where id = p_id;
      return jsonb_build_object('ok', false, 'msg', format('Die Spanne steht inzwischen auf %s °C – Vorschlag verworfen.', muc_ki_num(cur)));
    end if;
    if v < 0.5 or v > 3 then return jsonb_build_object('ok', false, 'msg', 'Die Spanne muss zwischen 0,5 und 3 °C liegen.'); end if;
    update muc_settings set seq_off_delta = v, updated_at = now() where id = 1;
    insert into muc_decisions (kind, room_id, mode, target, reason, dry_run)
    values ('ki', null, null, v, format('KI-Vorschlag übernommen: Spanne %s → %s °C. %s', muc_ki_num(cur), muc_ki_num(v), coalesce(s.why, '')), false);
    update muc_ki_suggestions
       set status = case when v = s.new_value then 'genehmigt' else 'geaendert' end,
           decided_at = now(), decided_value = v, note = nullif(p_note, ''), check_after = muc_ki_today() + 4
     where id = p_id;
    return jsonb_build_object('ok', true, 'msg', format('Spanne %s → %s °C übernommen. Der Collector nutzt sie ab dem nächsten Lauf.', muc_ki_num(cur), muc_ki_num(v)));
  end if;

  select * into ro from muc_rooms where id = s.room_id for update;
  if s.param = 'temp_night' then
    cur := ro.temp_night; lo := greatest(ro.min_temp, 5); hi := ro.temp_normal; lbl := 'Absenk';
  else
    cur := ro.temp_pv; lo := ro.temp_normal; hi := least(ro.max_temp, 26); lbl := 'PV-Laden';
  end if;
  if cur is distinct from s.old_value then
    update muc_ki_suggestions set status = 'veraltet', decided_at = now(), note = 'Wert war inzwischen anders eingestellt' where id = p_id;
    return jsonb_build_object('ok', false, 'msg', format('%s steht inzwischen auf %s °C – Vorschlag verworfen.', lbl, muc_ki_num(cur)));
  end if;
  if v < lo or v > hi then
    return jsonb_build_object('ok', false, 'msg', format('%s muss zwischen %s und %s °C liegen.', lbl, muc_ki_num(lo), muc_ki_num(hi)));
  end if;
  if s.param = 'temp_night' then
    update muc_rooms set temp_night = v where id = ro.id;
  else
    update muc_rooms set temp_pv = v where id = ro.id;
  end if;
  insert into muc_decisions (kind, room_id, mode, target, reason, dry_run)
  values ('ki', ro.id, null, v, format('KI-%s übernommen: %s %s → %s °C. %s',
          case s.kind when 'ruecknahme' then 'Rücknahme' else 'Vorschlag' end, lbl, muc_ki_num(cur), muc_ki_num(v), coalesce(s.why, '')), false);
  update muc_ki_suggestions
     set status = case when v = s.new_value then 'genehmigt' else 'geaendert' end,
         decided_at = now(), decided_value = v, note = nullif(p_note, ''),
         check_after = case when s.kind = 'vorschlag' then muc_ki_today() + 4 end
   where id = p_id;
  return jsonb_build_object('ok', true, 'msg', format('%s: %s %s → %s °C übernommen. Der Collector setzt es innerhalb einer Minute um.',
                                                     ro.name, lbl, muc_ki_num(cur), muc_ki_num(v)));
end $function$;

CREATE OR REPLACE FUNCTION public.muc_ki_tick()
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_hints int; v_pred int; v_res text := null; v_sch text := null; v_today date := muc_ki_today(); v_me timestamptz;
begin
  perform muc_ki_hints_ventil();
  perform muc_ki_hints_regelung();
  perform muc_ki_hints_wp();
  v_hints := muc_ki_hints_check();
  v_pred := muc_ki_store_predictions();
  select muc_ki_at(v_today, morning_end) into v_me from muc_settings where id = 1;
  if now() >= v_me and not exists (select 1 from muc_ki_runs where day = v_today) then
    perform muc_nacht_pruefen();
    v_res := muc_ki_analyse(v_today - 1);
    v_sch := muc_ki_schalten(v_today - 1);
  end if;
  perform muc_ki_probleme();
  perform muc_ki_aufraeumen();
  return format('Hinweise offen: %s · Vorhersagen: %s%s%s', v_hints, v_pred,
                coalesce(' · Analyse: ' || v_res, ''), coalesce(' · ' || v_sch, ''));
end $function$;

CREATE OR REPLACE FUNCTION public.muc_ki_run_now()
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v text;
begin
  perform muc_ki_hints_check();
  v := muc_ki_analyse(muc_ki_today() - 1);
  perform muc_ki_probleme();
  perform muc_ki_aufraeumen();
  return v;
end $function$;
