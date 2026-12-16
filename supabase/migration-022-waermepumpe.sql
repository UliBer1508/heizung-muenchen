-- migration-022-waermepumpe.sql (16.12.2026)
-- Wärmepumpe Weishaupt Biblock WBB 12 über Modbus TCP (Uli 16.12.2026: „WP-Dashboard zum Auslesen und Einstellen,
-- danach PV-Überschuss-Steuerung“). Doku: doc/WAERMEPUMPE-2026-12-16.md, Registerliste: Weishaupt 83807301.
--
-- Neu:
--   muc_wp_status      eine Zeile: letzte Abfrage, verbunden, alle Register (werte), Einstellungen (einst)
--   muc_wp_readings    jede Minute die wichtigsten Werte (Verlauf, Auswertung), 90 Tage
--   muc_wp_events      Ereignisse: verbunden/getrennt, Störung, Statuswechsel, Einstellung geschrieben
--   muc_wp_commands    Schreibbefehle der App; der Collector schreibt per Modbus, liest zurück und meldet das Ergebnis
--   muc_wp_befehl()    einziger Schreibweg aus der App: prüft Register, Wertebereich und das Tageslimit
--   muc_ki_hints_wp()  Sofort-Hinweise: Störung, keine Verbindung, Sperre seit 2 h – wird von muc_ki_tick aufgerufen
--
-- Schreiben: Alle Register außer SollwertPV (40002) landen im EEPROM der Wärmepumpe (≈ 100.000 Schreibzyklen).
-- Deshalb höchstens 40 solche Befehle in 24 h, ein neuer Befehl auf dasselbe Register ersetzt einen noch offenen.

-- ---------------------------------------------------------------------------
-- 1) Tabellen
-- ---------------------------------------------------------------------------
create table if not exists public.muc_wp_status (
  id              int primary key default 1 check (id = 1),
  letzte_abfrage  timestamptz,          -- letzte gelungene Abfrage
  versuch_at      timestamptz,          -- letzter Versuch (auch fehlgeschlagen)
  verbunden       boolean,
  fehler_text     text,
  werte           jsonb,                -- [{reg, name, bereich, roh, wert, text}]
  einst           jsonb,                -- lesbare Einstellungen {system_betriebsart, hk1_betriebsart, …}
  pv_soll_w       int,                  -- Test-Vorgabe SollwertPV, die der Collector hält
  pv_bis          timestamptz,          -- danach schreibt der Collector 0 (Vorgabe aus)
  version         text
);
insert into public.muc_wp_status (id) values (1) on conflict (id) do nothing;

create table if not exists public.muc_wp_readings (
  ts              timestamptz not null default now(),
  aussen_c        numeric(5,1),
  status_wp       smallint,
  stoerung        boolean,              -- true = Fehler aktiv (33102 = 0)
  fehler          int,                  -- Fehlercode 30003, null = keiner
  warnung         int,                  -- Warncode 30004, null = keine
  leistung_pct    smallint,
  vorlauf_c       numeric(5,1),
  ruecklauf_c     numeric(5,1),
  vorlauf_soll_c  numeric(5,1),         -- Heizkreis 1
  ww_ist_c        numeric(5,1),
  ww_soll_c       numeric(5,1),
  sollwert_pv_w   int,
  e_heizung       boolean,
  energie_heute   int,                  -- kWh laut Wärmepumpe (36101)
  heizen_heute    int,
  ww_heute        int
);
create index if not exists muc_wp_readings_ts on public.muc_wp_readings (ts desc);

create table if not exists public.muc_wp_events (
  id      bigserial primary key,
  ts      timestamptz not null default now(),
  art     text not null,                -- verbunden · getrennt · stoerung · stoerung_weg · status · einstellung · fehler
  text    text not null,
  details jsonb
);
create index if not exists muc_wp_events_ts on public.muc_wp_events (ts desc);

create table if not exists public.muc_wp_commands (
  id           bigserial primary key,
  created_at   timestamptz not null default now(),
  created_by   uuid default auth.uid(),
  register     int not null,
  wert         int not null,
  bezeichnung  text not null,
  minuten      int,                     -- nur SollwertPV: so lange gilt die Test-Vorgabe
  status       text not null default 'offen' check (status in ('offen','erledigt','fehler','ersetzt','abgelaufen')),
  erledigt_at  timestamptz,
  gelesen      int,                     -- Rücklesewert nach dem Schreiben
  ergebnis     text
);
create index if not exists muc_wp_commands_offen on public.muc_wp_commands (status, id);

do $$
declare t text;
begin
  foreach t in array array['muc_wp_status','muc_wp_readings','muc_wp_events','muc_wp_commands'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "muc auth read" on public.%I', t);
    execute format('create policy "muc auth read" on public.%I for select to authenticated using (true)', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('grant select on public.%I to authenticated', t);
    execute format('grant all on public.%I to service_role', t);
  end loop;
end $$;
grant usage, select on sequence public.muc_wp_events_id_seq, public.muc_wp_commands_id_seq to service_role;

-- ---------------------------------------------------------------------------
-- 2) Texte für den Betriebsstatus (Weishaupt 83807301, Kap. 3.2 / 3.5)
-- ---------------------------------------------------------------------------
create or replace function public.muc_wp_status_text(p int)
returns text language sql immutable set search_path = public as $$
  select coalesce((array['Relaistest','Notaus','Diagnose','Handbetrieb','Handbetrieb Heizen','Handbetrieb Kühlen',
    'Manueller Abtaubetrieb','Abtauen','2. Wärmeerzeuger','EVU-Sperre','SG-Tarif','SG maximal','Tarifladung',
    'Erhöhter Betrieb','Standzeit','Standby','Spülbetrieb','Frostschutz','Heizbetrieb','Warmwasser',
    'Legionellenschutz','Umschaltung Heizen/Kühlen','Kühlbetrieb','Passive Kühlung','Sommerbetrieb','Schwimmbad',
    'Urlaub','Estrich','Gesperrt','Sperre Außentemperatur','Sperre Sommer','Sperre Winter','Einsatzgrenze',
    'Heizkreis-Sperre','Bereitschaft','Regenerativ','SG-Ready 3 Heizen','SG-Ready 3 Kühlen','SG-Ready 3 Warmwasser',
    'SG-Ready 4 Heizen','SG-Ready 4 Kühlen','SG-Ready 4 Warmwasser','Ölrückführung'])[p],
    case when p = 0 then 'Undefiniert' else 'Status ' || coalesce(p::text, '–') end)
$$;

-- ---------------------------------------------------------------------------
-- 3) Schreibweg aus der App
-- ---------------------------------------------------------------------------
create or replace function public.muc_wp_befehl(p_register int, p_wert int, p_minuten int default null)
returns bigint
language plpgsql security definer set search_path = public as $$
declare
  v_name text; v_ok boolean; v_n int; v_id bigint;
begin
  if auth.uid() is null then raise exception 'Nur angemeldet'; end if;

  -- erlaubte Register und Wertebereiche (Rohwerte, Temperaturen in 0,1 °C)
  case p_register
    when 40001 then v_name := 'Systembetriebsart'; v_ok := p_wert in (0, 1, 3, 4);
    when 40002 then v_name := 'SollwertPV (Test)'; v_ok := p_wert between 0 and 5000;
    when 41103 then v_name := 'Heizkreis 1 Betriebsart'; v_ok := p_wert between 0 and 4;
    when 41105 then v_name := 'Heizkreis 1 Raumsoll Komfort'; v_ok := p_wert between 100 and 280;
    when 41106 then v_name := 'Heizkreis 1 Raumsoll Normal'; v_ok := p_wert between 100 and 280;
    when 41107 then v_name := 'Heizkreis 1 Raumsoll Absenk'; v_ok := p_wert between 100 and 280;
    when 42102 then v_name := 'Warmwasser Push'; v_ok := p_wert = 0 or p_wert between 5 and 240;
    when 42103 then v_name := 'Warmwasser Normal'; v_ok := p_wert between 300 and 600;
    when 42104 then v_name := 'Warmwasser Absenk'; v_ok := p_wert between 300 and 600;
    else raise exception 'Register % darf die App nicht schreiben', p_register;
  end case;
  if not v_ok then raise exception 'Wert % für % ausserhalb des erlaubten Bereichs', p_wert, v_name; end if;

  if p_register <> 40002 then
    select count(*) into v_n from muc_wp_commands
     where register <> 40002 and status in ('offen','erledigt') and created_at > now() - interval '24 hours';
    if v_n >= 40 then
      raise exception 'Schon 40 Einstellungen in 24 Stunden – zum Schutz des Speichers der Wärmepumpe bitte morgen weiter';
    end if;
  end if;

  update muc_wp_commands set status = 'ersetzt', erledigt_at = now(), ergebnis = 'durch neueren Befehl ersetzt'
   where register = p_register and status = 'offen';

  insert into muc_wp_commands (register, wert, bezeichnung, minuten)
  values (p_register, p_wert, v_name,
          case when p_register = 40002 and p_wert > 0 then least(greatest(coalesce(p_minuten, 60), 5), 240) end)
  returning id into v_id;
  return v_id;
end $$;
revoke all on function public.muc_wp_befehl(int, int, int) from public, anon;
grant execute on function public.muc_wp_befehl(int, int, int) to authenticated;

-- ---------------------------------------------------------------------------
-- 4) KI-Sofort-Hinweise zur Wärmepumpe
-- ---------------------------------------------------------------------------
create or replace function public.muc_ki_hints_wp()
returns void
language plpgsql security definer set search_path = public as $$
declare
  st muc_wp_status%rowtype;
  r muc_wp_readings%rowtype;
  v_last_e timestamptz; v_n int; v_sperre int;
begin
  select * into st from muc_wp_status where id = 1;
  select max(ts) into v_last_e from muc_energy_readings where ts > now() - interval '1 day';
  select * into r from muc_wp_readings where ts > now() - interval '10 minutes' order by ts desc limit 1;

  -- keine Verbindung: Collector läuft, Wärmepumpe antwortet seit 15 min nicht (erst, wenn sie schon einmal verbunden war)
  perform muc_ki_hint('wp_keine_verbindung', 'Wärmepumpe antwortet nicht',
    format('Seit %s liefert die Wärmepumpe keine Werte über Modbus. Letzter Fehler: %s.',
           coalesce(to_char(st.letzte_abfrage at time zone 'Europe/Berlin', 'DD.MM. HH24:MI'), 'längerem'),
           coalesce(st.fehler_text, '–')),
    'Wärmepumpe an? Netzwerk (192.168.188.141) und am Bedienteil Modbus TCP „Ein“ prüfen.',
    st.letzte_abfrage is not null and st.letzte_abfrage < now() - interval '15 minutes'
      and v_last_e > now() - interval '10 minutes',
    'Wärmepumpe antwortet wieder');

  -- Störung: Störmeldung oder Fehlercode
  perform muc_ki_hint('wp_stoerung', 'Wärmepumpe meldet Störung',
    format('Die Wärmepumpe meldet %s. Betriebsstatus: %s. Außen %s °C.',
           case when r.fehler is not null then 'Fehlercode ' || r.fehler else 'eine Störung (Störmeldung aktiv)' end,
           muc_wp_status_text(r.status_wp), muc_ki_num(r.aussen_c)),
    'Fehler am Bedienteil ablesen, ggf. quittieren. Bleibt er, Weishaupt-Kundendienst mit dem Fehlercode anrufen.',
    r.ts is not null and (coalesce(r.stoerung, false) or r.fehler is not null),
    'Störung ist weg');

  -- Sperre seit 2 h (EVU-Sperre, Gesperrt, Außentemperatur-Sperre, Einsatzgrenze, Heizkreis-Sperre)
  select count(*), count(*) filter (where status_wp in (10, 29, 30, 33, 34))
    into v_n, v_sperre
    from muc_wp_readings where ts > now() - interval '2 hours';
  perform muc_ki_hint('wp_sperre', 'Wärmepumpe ist gesperrt',
    format('Die Wärmepumpe steht seit mindestens 2 Stunden auf „%s“ und heizt nicht. Außen %s °C.',
           muc_wp_status_text(r.status_wp), muc_ki_num(r.aussen_c)),
    'EVU-Sperre: Zeiten beim Netzbetreiber/Einstellung prüfen. Sonst Einsatzgrenze oder Sperre am Bedienteil prüfen.',
    v_n >= 90 and v_sperre >= v_n - 2 and r.status_wp in (10, 29, 30, 33, 34),
    'Sperre ist aufgehoben');
end $$;

-- muc_ki_tick: Stand migration-021 plus Wärmepumpen-Hinweise
create or replace function public.muc_ki_tick()
returns text language plpgsql security definer set search_path to 'public' as $$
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
  return format('Hinweise offen: %s · Vorhersagen: %s%s%s', v_hints, v_pred,
                coalesce(' · Analyse: ' || v_res, ''), coalesce(' · ' || v_sch, ''));
end $$;

revoke all on function public.muc_ki_hints_wp() from public, anon, authenticated;
revoke all on function public.muc_wp_status_text(int) from anon;
