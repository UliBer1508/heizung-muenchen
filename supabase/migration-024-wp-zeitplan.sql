-- migration-024-wp-zeitplan.sql (17.12.2026)
-- Zeitplan Heizkreis 1 der Wärmepumpe: Abend und Nacht (evening_start … morning_end) Absenk, tagsüber Normal.
-- Uli 17.12.2026: „ich möchte die Absenkung zeitlich bestimmen“ → „ja so bauen und ich will alle Parameter in der App sehen“.
-- Doku: doc/WP-PV-STEUERUNG-2026-12-17.md §4 · Collector 0.21

alter table public.muc_settings
  add column if not exists wp_hk_modus text not null default 'probe',
  add column if not exists wp_hk_tag smallint not null default 2,
  add column if not exists wp_hk_nacht smallint not null default 3;

alter table public.muc_settings drop constraint if exists muc_settings_wp_hk_check;
alter table public.muc_settings add constraint muc_settings_wp_hk_check check (
  wp_hk_modus in ('aus','probe','scharf') and wp_hk_tag between 0 and 4 and wp_hk_nacht between 0 and 4);

alter table public.muc_wp_pv
  add column if not exists hk_modus text,
  add column if not exists hk_aktuell smallint,
  add column if not exists hk_soll smallint,
  add column if not exists hk_befehl boolean,
  add column if not exists hk_grund text;
