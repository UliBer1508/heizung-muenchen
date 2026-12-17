-- migration-023-wp-pv-steuerung.sql (17.12.2026)
-- PV-Überschuss als Leistungsvorgabe (SollwertPV) für die Wärmepumpe.
-- Nacht-Absenkung: keine tägliche Umschaltung durch die App (Uli 17.12.2026) – Heizkreis 1 auf Automatik, Zeitprogramm am Bedienteil.
-- Doku: doc/WP-PV-STEUERUNG-2026-12-17.md · Collector 0.20 (src/wp-pv.js)
-- Uli 17.12.2026: „Bis wir das gefixt haben, können wir aber die Logik einbauen.“ → Start im Probebetrieb.

alter table public.muc_settings
  add column if not exists wp_pv_modus text not null default 'probe',
  add column if not exists wp_pv_max_w int not null default 3000,
  add column if not exists wp_pv_min_w int not null default 1000,
  add column if not exists wp_pv_reserve_w int not null default 200,
  add column if not exists wp_pv_schritt_w int not null default 200,
  add column if not exists wp_pv_min_lauf_min int not null default 30,
  add column if not exists wp_pv_vorlauf_max_c numeric(4,1) not null default 40,
  add column if not exists wp_pv_min_kreise int not null default 3;

do $$ begin
  alter table public.muc_settings add constraint muc_settings_wp_pv_check check (
    wp_pv_modus in ('aus','probe','scharf')
    and wp_pv_max_w between 500 and 5000 and wp_pv_min_w between 300 and wp_pv_max_w
    and wp_pv_reserve_w between 0 and 2000 and wp_pv_schritt_w between 50 and 2000
    and wp_pv_min_lauf_min between 0 and 240 and wp_pv_vorlauf_max_c between 25 and 55
    and wp_pv_min_kreise between 0 and 20);
exception when duplicate_object then null; end $$;

-- Protokoll je Collector-Lauf (90 Tage, Löschen im Collector)
create table if not exists public.muc_wp_pv (
  ts             timestamptz not null default now(),
  modus          text,
  phase          text,
  ueberschuss_w  int,
  heiz_w         int,
  budget_w       int,
  soll_w         int,
  offene_kreise  int,
  geschrieben    boolean,
  grund          text
);
create index if not exists muc_wp_pv_ts on public.muc_wp_pv (ts desc);
alter table public.muc_wp_pv enable row level security;
drop policy if exists "muc auth read" on public.muc_wp_pv;
create policy "muc auth read" on public.muc_wp_pv for select to authenticated using (true);
revoke all on public.muc_wp_pv from anon;
grant select on public.muc_wp_pv to authenticated;
grant all on public.muc_wp_pv to service_role;
