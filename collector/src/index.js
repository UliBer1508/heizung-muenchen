// Heizung München – Collector & Steuerung
// Läuft als Windows-Dienst (NSSM) auf dem Mini-PC im Heimnetz.
// Jede Minute: FENECON lesen → Loxone lesen → entscheiden → ggf. Sollwert schreiben → Supabase.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFenecon } from './fenecon.js';
import { LoxoneClient, readRoom } from './loxone.js';
import { Db } from './db.js';
import { readOutdoorTemp, readEvccState, evccChargePowerFromState } from './extras.js';
import { TeslaSync } from './tesla.js';
import { WaermepumpeSync } from './waermepumpe.js';
import { wpPvPlan, wpHkPlan, WP_PV_DEFAULTS } from './wp-pv.js';
import { readFemsForecast } from './fems-rest.js';
import { Planer } from './planer.js';
import { planStandAus, planAnwenden, grenzeAus, pvFreiAus } from './plan.js';
import {
  DEFAULT_SETTINGS, averageEnergy, phaseAt, desiredPvLevel, holdPvLevel, houseModeOf, roomTarget, needsWrite, surplusW,
  shouldCaptureDayContext, allocateRooms, trackHeatRuns, dayModeOf, PV_FULL, localMinutes, haltezeitOf,
} from './logic.js';

const VERSION = '0.21.0';
const here = path.dirname(fileURLToPath(import.meta.url));
const stateDir = process.env.STATE_DIR || path.join(here, '..', 'state');
const cacheFile = path.join(stateDir, 'cache.json');

const env = process.env;
const cfg = {
  intervalMs: Number(env.INTERVAL_SECONDS || 60) * 1000,
  forceDryRun: env.FORCE_DRY_RUN === '1',
  retentionDays: Number(env.RETENTION_DAYS || 90),
  fenecon: {
    host: env.FENECON_HOST || '192.168.188.59',
    port: Number(env.FENECON_PORT || 502),
    unitId: Number(env.FENECON_UNIT_ID || 1),
    functionCode: Number(env.FENECON_FUNCTION_CODE || 3),
  },
  loxone: {
    host: env.LOXONE_HOST || '192.168.188.128',
    user: env.LOXONE_USER,
    password: env.LOXONE_PASSWORD,
  },
  supabase: { url: env.SUPABASE_URL, key: env.SUPABASE_SERVICE_ROLE_KEY },
  // Analyse (optional)
  // Wetter + Prognose vom FEMS (App "REST/JSON lesend"), Open-Meteo nur als Notlösung für die Außentemperatur
  femsRest: env.FEMS_REST === 'off' ? null : {
    host: env.FEMS_REST_HOST || env.FENECON_HOST || '192.168.188.59',
    port: Number(env.FEMS_REST_PORT || 80),
    password: env.FEMS_REST_PASSWORD || 'user',
    everyMin: 15,
  },
  weather: env.WEATHER === 'off' ? null : { lat: Number(env.WEATHER_LAT || 48.14), lon: Number(env.WEATHER_LON || 11.58) },
  evccUrl: env.EVCC_URL === '' ? null : (env.EVCC_URL || 'http://localhost:7070'),
  // Wärmepumpe Weishaupt WBB 12 über Modbus TCP (ab 0.19) – WP=off schaltet das ab
  wp: env.WP === 'off' ? null : {
    host: env.WP_HOST || '192.168.188.141',
    port: Number(env.WP_PORT || 502),
    unitId: Number(env.WP_UNIT_ID || 1),
  },
};

const log = (...a) => console.log(new Date().toISOString(), ...a);
const db = new Db(cfg.supabase);
const lox = new LoxoneClient(cfg.loxone);
// Planer der Auto-Steuerung (Schattenbetrieb, ab 0.12) – PLANER=off schaltet das Anstoßen ab
// Tesla-Daten aus evcc nach Supabase (ab 0.18) – TESLA=off schaltet das ab
const tesla = new TeslaSync({ db, evccUrl: env.TESLA === 'off' ? null : cfg.evccUrl, log });
const wp = new WaermepumpeSync({ db, ...(cfg.wp || { host: null }), log, version: VERSION });
const planer = new Planer({ url: env.PLANER === 'off' ? null : cfg.supabase.url, key: cfg.supabase.key, log });

// Laufzeitzustand
const buffer = []; // Messpuffer FENECON (letzte 30 min)
const lastWritten = new Map(); // roomId -> { target, at }
let house = null; // { mode, phase, level, levelSince, since, reason, pending }
let profileColsWarned = false;
let cache = loadCache();
let lastCleanupDay = null;
let outdoor = { temp: null, source: null, at: 0 }; // letzte Außentemperatur
let femsWarned = false;
let forecastTableWarned = false;
let evccWarned = false;
let missingColsWarned = false;
let lastDailyStore = null; // Datum (Berlin), an dem die Tageswerte zuletzt gespeichert wurden
let lastContextDay = null; // Datum (Berlin), an dem das Tagesprotokoll zuletzt erfasst wurde
let contextWarned = false;
let lastCarW = null;   // Auto-Ladeleistung vom letzten Lauf (für den geschätzten Heizstrom)
let heatRates = {};    // gelernte Aufheizrate je Raum (°C pro Stunde) aus muc_heat_rate
let ratesWarned = false;
let planGrund = null;  // letzter Stand „KI steuert“ (nur bei Wechsel ins Log)

function loadCache() {
  try {
    return JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  } catch {
    return { settings: null, rooms: [], house: null };
  }
}
function saveCache() {
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify({ ...cache, house }, null, 2));
  } catch (e) {
    log('Cache konnte nicht gespeichert werden:', e.message);
  }
}

async function loadConfig() {
  if (!db.enabled) return;
  try {
    const [settings] = await db.select('muc_settings', 'id=eq.1');
    const rooms = await db.select('muc_rooms', 'enabled=eq.true&order=sort.asc');
    cache.settings = settings || cache.settings;
    cache.rooms = rooms || cache.rooms;
    try {
      const rates = await db.select('muc_heat_rate', 'select=room_id,rate_c_per_h');
      heatRates = Object.fromEntries((rates || []).map((r) => [r.room_id, Number(r.rate_c_per_h)]));
    } catch (e) {
      if (!ratesWarned) log('Aufheizraten nicht ladbar (migration-009 fehlt?):', e.message);
      ratesWarned = true;
    }
  } catch (e) {
    log('Konfiguration aus Supabase nicht ladbar, nutze Cache:', e.message);
  }
}

async function safeDb(label, fn) {
  if (!db.enabled) return;
  try {
    await fn();
  } catch (e) {
    log(`DB (${label}):`, e.message);
  }
}

// PV-Automatik der Wärmepumpe: Stand zwischen den Läufen
let wpPvVorher = { soll: 0, seit: null, tiefSeit: null };
let wpPvTabelleWarnung = false;
let wpHkGemeldet = null;

async function wpSteuerung({ now, energy, carW, settings, phase, loxoneOk, roomRows }) {
  const s = { ...WP_PV_DEFAULTS, ...Object.fromEntries(Object.entries(settings).filter(([, v]) => v != null)) };
  const z = wp.zustand;
  const offeneKreise = roomRows.filter((r) => r.valve === 1).length;

  // 1) PV-Leistungsvorgabe
  const plan = wpPvPlan({ now, energy, carW, settings: s, wp: z, offeneKreise, loxoneOk, vorher: wpPvVorher });
  let geschrieben = false;
  if (s.wp_pv_modus === 'scharf' && !plan.manuell) {
    geschrieben = await wp.setAutoPv(plan.soll, plan.grund);
  } else if (wp.autoPv > 0 && !z.manuell) {
    // von scharf auf probe/aus umgestellt → eigene Vorgabe zurücknehmen
    geschrieben = await wp.setAutoPv(0, `Modus ${s.wp_pv_modus}`);
  }
  if (s.wp_pv_modus === 'probe' && (plan.start || plan.stop)) {
    await wp.event('pv', `Probebetrieb: würde ${plan.start ? `Vorgabe ${plan.soll} W setzen` : 'Vorgabe beenden'} (${plan.grund})`);
  }
  if (!plan.manuell) wpPvVorher = { soll: plan.soll, seit: plan.seit, tiefSeit: plan.tiefSeit };

  // 2) Zeitplan Heizkreis 1: Abend/Nacht → Nacht-Wert, Tag → Tag-Wert; höchstens 6 eigene Umschaltungen in 24 h
  const hk = wpHkPlan({ phase, settings: s, aktuell: z.hk1, wp: z });
  let hkBefehl = false;
  if (hk.aendern && db.enabled) {
    if (s.wp_hk_modus === 'scharf') {
      const seit = new Date(now.getTime() - 24 * 3600e3).toISOString();
      const [offen, eigene] = await Promise.all([
        db.select('muc_wp_commands', 'register=eq.41103&status=eq.offen&select=id'),
        db.select('muc_wp_commands', `register=eq.41103&bezeichnung=like.*Zeitplan*&created_at=gte.${seit}&select=id`),
      ]);
      if (!offen.length && eigene.length < 6) {
        await db.insert('muc_wp_commands', [{ register: 41103, wert: hk.soll, bezeichnung: 'Heizkreis 1 Betriebsart (Zeitplan)' }]);
        hkBefehl = true;
        log(`WP: ${hk.grund}`);
      } else if (eigene.length >= 6 && wpHkGemeldet !== 'limit') {
        wpHkGemeldet = 'limit';
        await wp.event('pv', 'Zeitplan: schon 6 Umschaltungen in 24 h – keine weitere (Speicher der Wärmepumpe schonen)');
      }
    } else if (s.wp_hk_modus === 'probe' && wpHkGemeldet !== `${hk.aktuell}>${hk.soll}`) {
      wpHkGemeldet = `${hk.aktuell}>${hk.soll}`;
      await wp.event('pv', `Probebetrieb: würde umschalten – ${hk.grund}`);
    }
  }
  if (!hk.aendern) wpHkGemeldet = null;

  // 3) Protokoll je Lauf (Anzeige im Tab Wärmepumpe)
  try {
    await db.insert('muc_wp_pv', [{
      ts: now.toISOString(), modus: s.wp_pv_modus, phase, ueberschuss_w: plan.ueberschuss, heiz_w: plan.heiz, budget_w: plan.budget,
      soll_w: plan.soll, offene_kreise: offeneKreise, geschrieben, grund: plan.grund,
      hk_modus: s.wp_hk_modus, hk_aktuell: hk.aktuell, hk_soll: hk.soll, hk_befehl: hkBefehl, hk_grund: hk.grund,
    }]);
    wpPvTabelleWarnung = false;
  } catch (e) {
    if (!wpPvTabelleWarnung) log(/muc_wp_pv|PGRST205|42P01/.test(e.message)
      ? 'Hinweis: Tabelle muc_wp_pv fehlt – supabase/migration-023-wp-pv-steuerung.sql ausführen' : `WP-Protokoll: ${e.message}`);
    wpPvTabelleWarnung = true;
  }
}

async function tick() {
  const now = new Date();
  const errors = [];
  await loadConfig();
  const settings = { ...DEFAULT_SETTINGS, ...(cache.settings || {}) };
  const dryRun = cfg.forceDryRun || settings.dry_run;
  if (!house && cache.house) {
    // Cache aus Version ≤ 0.4 (nur "mode") auf PV-Stufe umrechnen
    const h = cache.house;
    const level = h.level ?? (h.mode === 'BATTERIE_VOLL' ? 4 : h.mode === 'PV_LADEN' ? 1 : 0);
    house = { ...h, level, levelSince: h.levelSince ?? h.since };
  }

  // 1) FENECON
  let feneconOk = true;
  try {
    const r = await readFenecon(cfg.fenecon);
    buffer.push(r);
  } catch (e) {
    feneconOk = false;
    errors.push(`FENECON: ${e.message}`);
  }
  while (buffer.length && buffer[0].ts < now - 30 * 60000) buffer.shift();
  const energy = averageEnergy(buffer, now, settings.average_minutes);
  const latest = feneconOk ? buffer[buffer.length - 1] : null;

  // 2) Tagesphase, Tagesmodus (Konzept 09.11.2026) und Überschuss (Modell a)
  const phase = phaseAt(now, settings);
  const dm = dayModeOf({ phase, energy, forecast: cache.forecast, settings, now });
  const nPvRooms = cache.rooms.filter((r) => r.pv_prio == null || Number(r.pv_prio) > 0).length;
  // Stufen bis 0.10 (1–3, 4 = voll) sind keine Raumzahlen mehr → neu beginnen
  const prevLevel = house && (house.version === VERSION) ? house.level : 0;
  const desired = desiredPvLevel({ energy, phase, settings, currentLevel: prevLevel, nRooms: nPvRooms });
  const held = holdPvLevel({
    desired, current: house && house.version === VERSION ? { level: house.level, since: house.levelSince } : null, now, settings,
  });
  const mode = houseModeOf(phase, held.level, dm.mode);
  const houseReason = held.level > 0 ? held.reason : dm.reason;
  const modeChanged = !house || house.mode !== mode;
  if (modeChanged) {
    log(`Modus: ${house?.mode ?? '–'} → ${mode} (${houseReason})`);
    await safeDb('decision', () => db.insert('muc_decisions', [{
      kind: 'mode', mode, reason: houseReason, dry_run: dryRun,
    }]));
  }
  house = {
    version: VERSION,
    mode,
    phase,
    dayMode: dm.mode,
    level: held.level,
    levelSince: held.since,
    since: modeChanged ? now : house.since,
    reason: houseReason,
    pending: held.pending != null ? houseModeOf(phase, held.pending, dm.mode) : null,
  };
  if (!profileColsWarned && cache.rooms.length && cache.rooms[0].pv_prio === undefined) {
    log('Hinweis: Raumprofile fehlen – supabase/migration-005-raumprofile.sql ausführen (bis dahin heizen alle Räume wie bisher)');
    profileColsWarned = true;
  }

  // 3) Räume: erst alle lesen und Wunsch-Sollwert bestimmen …
  let loxoneOk = true;
  const roomRows = [];
  const items = [];
  // 0.19.1: antwortet der Miniserver beim ersten Raum gar nicht (nur Timeouts), die übrigen Räume in diesem Lauf
  // nicht mehr abfragen und nichts schreiben – sonst dauert ein Lauf bei 17 Räumen × 3 Werten × 5 s mehrere Minuten.
  let loxoneWeg = false;
  for (const room of cache.rooms) {
    const state = loxoneWeg
      ? { roomId: room.id, temp: null, setpoint: null, valve: null, errors: [] }
      : await readRoom(lox, room);
    if (!loxoneWeg && state.errors.length && state.temp == null && state.setpoint == null && state.valve == null
      && state.errors.every((m) => /timeout|aborted|ECONN|EHOST|fetch failed/i.test(m))) {
      loxoneWeg = true;
      loxoneOk = false;
      errors.push(`Loxone (${cfg.loxone.host}) antwortet nicht – Räume in diesem Lauf übersprungen (${state.errors[0]})`);
    } else if (state.errors.length) {
      loxoneOk = false;
      errors.push(...state.errors.map((m) => `${room.name}: ${m}`));
    }
    const t = roomTarget({ room, phase, dayMode: dm.mode, now });
    items.push({ room, state, temp: state.temp, t });
  }

  // … dann auf die Kreise verteilen: Untergrenze, Überschuss (a), Netzgrenze (b) …
  // Ab 0.13: Haltezeit (Stufe A) und „ohne Sonne nur Untergrenze“ (früh zu) – migration-016, doc/NACHT-UND-HALTEZEIT-2026-11-24.md
  const haltMin = haltezeitOf(settings);
  const ueberlauf = Object.fromEntries(cache.rooms
    .filter((r) => r.ueberlauf_c != null && Number(r.ueberlauf_n) >= 3)
    .map((r) => [r.id, Number(r.ueberlauf_c)]));
  const seq = allocateRooms({
    items, settings, now, dayMode: dm.mode, level: house.level,
    reached: new Set(cache.alloc?.reached || []),
    waitSince: cache.alloc?.waitSince || {},
    active: new Set(cache.alloc?.active || []),
    rates: heatRates,
    haltMin,
    grantedSince: cache.alloc?.grantedSince || {},
    valveSeen: cache.alloc?.valveSeen || {},
    frueh: cache.alloc?.frueh || {},
    ueberlauf,
  });
  for (const id of seq.fruehAus) {
    if (!cache.alloc?.frueh?.[id]) log(`[FRUEH-ZU] ${cache.rooms.find((r) => r.id === id)?.name || id}: ${seq.items.find((x) => x.room.id === id)?.t.reason}`);
  }

  // … „KI steuert“ (0.14, wie Venediger pv-automation): im Modus steuern ersetzt der Plan das Ergebnis der Regel-Steuerung je
  // Raum – innerhalb der festen Regeln, Netzgrenze gilt. Ohne frischen Plan bleibt die Regel-Steuerung (Rückfall).
  let planInfo = { steuert: false, grund: `Modus ${settings.planer_modus ?? 'schatten'}`, raeume: 0, heizen: 0 };
  if (settings.planer_modus === 'steuern' && db.enabled) {
    let row = null;
    try {
      [row] = await db.select('muc_heizplan', 'select=erstellt_at,plan&order=erstellt_at.desc&limit=1');
    } catch (e) {
      errors.push(`Plan nicht lesbar: ${e.message}`);
    }
    const stand = planStandAus(row, { modus: settings.planer_modus, now });
    const pa = planAnwenden({
      items: seq.items, stand, settings, grenze: grenzeAus(dm.mode),
      pvFreiW: Math.max(0, pvFreiAus(energy, settings) - (lastCarW || 0)), now,
    });
    seq.items = pa.items;
    if (stand.map) {
      const planIds = new Set(pa.planRaeume);
      seq.active = [...seq.active.filter((id) => !planIds.has(id)), ...pa.heizen];
    }
    planInfo = { steuert: Boolean(stand.map), grund: stand.grund, raeume: pa.planRaeume.length, heizen: pa.heizen.length };
  }
  const planText = planInfo.steuert ? `KI steuert (${planInfo.grund}): ${planInfo.raeume} Räume nach Plan, ${planInfo.heizen} heizen` : planInfo.grund;
  if (settings.planer_modus === 'steuern' && planGrund !== planText.replace(/\d+ heizen/, '')) {
    log(`[KI-STEUERT] ${planText}`);
    planGrund = planText.replace(/\d+ heizen/, '');
  }

  const reachedIds = new Set([...seq.reached].map((k) => String(k).split('@')[0]));

  // Aufheiz-Messung: wie schnell wird ein Raum warm, während er heizen darf?
  const heatW = energy?.consumptionW != null ? Math.max(0, energy.consumptionW - (lastCarW || 0) - 400) : null;
  const tracked = trackHeatRuns(cache.seq?.runs || {}, {
    now, items: seq.items, active: new Set(seq.active), reached: reachedIds, heatW, outdoorC: outdoor.temp,
  });
  if (tracked.finished.length) {
    for (const f of tracked.finished) {
      const name = cache.rooms.find((r) => r.id === f.room_id)?.name || f.room_id;
      log(`Aufheiz-Messung ${name}: ${f.temp_start} → ${f.temp_end} °C in ${f.minutes} min (${f.rooms_heating} Räume gleichzeitig)`);
    }
    await safeDb('heat_runs', () => db.insert('muc_heat_runs', tracked.finished));
  }
  const seqKey = `${dm.mode}|${house.level}|${[...seq.active].sort().join(',')}`;
  if (seq.reason && cache.alloc?.key !== seqKey) {
    log(seq.reason);
    await safeDb('decision', () => db.insert('muc_decisions', [{
      kind: 'sequence', mode: house.mode, reason: seq.reason, dry_run: dryRun,
    }]));
  }
  cache.alloc = {
    reached: [...seq.reached], waitSince: seq.waitSince, active: seq.active, key: seqKey, reason: seq.reason,
    grantedSince: seq.grantedSince, valveSeen: seq.valveSeen, frueh: seq.frueh, haltMin,
  };
  cache.seq = { runs: tracked.runs };

  // … und schreiben.
  for (const { room, state, t } of seq.items) {
    const lw = lastWritten.get(room.id);
    let written = false;

    if (!loxoneWeg && settings.automation_enabled && needsWrite({
      target: t.target, loxoneSetpoint: state.setpoint, lastWrittenAt: lw?.at, now,
    })) {
      const reason = t.reason || house.reason;
      if (dryRun) {
        if (lw?.target !== t.target) {
          log(`[TESTMODUS] ${room.name}: würde ${t.target} °C setzen (${t.mode}, ${reason})`);
          lastWritten.set(room.id, { target: t.target, at: now });
          await safeDb('decision', () => db.insert('muc_decisions', [{
            kind: 'write', room_id: room.id, mode: t.mode, target: t.target, reason, dry_run: true,
          }]));
        }
      } else {
        try {
          await lox.setNumber(room.loxone_setpoint_name, t.target);
          written = true;
          lastWritten.set(room.id, { target: t.target, at: now });
          log(`${room.name}: Soll ${state.setpoint ?? '?'} → ${t.target} °C (${t.mode}, ${reason})`);
          await safeDb('decision', () => db.insert('muc_decisions', [{
            kind: 'write', room_id: room.id, mode: t.mode, target: t.target, reason, dry_run: false,
          }]));
        } catch (e) {
          loxoneOk = false;
          errors.push(`${room.name} schreiben: ${e.message}`);
        }
      }
    }

    roomRows.push({
      room_id: room.id,
      temp: state.temp,
      setpoint: written ? t.target : state.setpoint,
      valve: state.valve,
      target: t.target,
      mode: t.mode,
    });
  }

  // 4) Zusatzdaten für die Analyse (Fehler hier stören die Steuerung nicht)
  if (Date.now() - outdoor.at >= 15 * 60000) {
    outdoor.at = Date.now(); // auch bei Fehler nicht jede Minute neu versuchen
    let got = false;
    if (cfg.femsRest) {
      try {
        const { row, raw } = await readFemsForecast(cfg.femsRest);
        if (row.outdoor_c != null) { outdoor.temp = row.outdoor_c; outdoor.source = 'fems'; got = true; }
        cache.forecast = { at: now.toISOString(), pv_1h: row.pv_1h, pv_3h: row.pv_3h, pv_6h: row.pv_6h, pv_12h: row.pv_12h };
        if (femsWarned) log('FEMS-Wetter wieder verfügbar');
        femsWarned = false;
        await safeDb('forecast', async () => {
          try {
            await db.insert('muc_forecast', [{ ts: now.toISOString(), source: 'fems', ...row, raw }]);
          } catch (e) {
            if (!/muc_forecast|PGRST205|42P01/.test(e.message)) throw e;
            if (!forecastTableWarned) log('Hinweis: Tabelle muc_forecast fehlt – supabase/migration-004-prognose.sql ausführen');
            forecastTableWarned = true;
          }
        });
      } catch (e) {
        if (!femsWarned) log('FEMS-Wetter/Prognose nicht verfügbar:', e.message);
        femsWarned = true;
      }
    }
    if (!got && cfg.weather) {
      try {
        outdoor.temp = await readOutdoorTemp(cfg.weather);
        outdoor.source = 'open-meteo';
      } catch (e) {
        log('Außentemperatur nicht verfügbar:', e.message);
      }
    }
  }
  let carW = null;
  let evccState = null;
  if (cfg.evccUrl) {
    try {
      evccState = await readEvccState({ url: cfg.evccUrl });
      carW = evccChargePowerFromState(evccState);
      lastCarW = carW;
      evccWarned = false;
    } catch (e) {
      if (!evccWarned) log('evcc nicht erreichbar (Auto-Ladeleistung fehlt in der Analyse):', e.message);
      evccWarned = true;
    }
  }

  // 4b) Tesla-Daten aus evcc (Ladungen + letzter Stand) – Warnung, wenn evcc das Auto nicht erreicht
  const teslaWarnung = await tesla.tick({ now, state: evccState });
  if (teslaWarnung) errors.push(teslaWarnung);

  // 4c) Wärmepumpe: PV-Überschuss als Leistungsvorgabe (0.20) und Zeitplan Heizkreis 1 (0.21, doc/WP-PV-STEUERUNG-2026-12-17.md)
  //     Stufen: aus · probe (nur rechnen und protokollieren) · scharf
  if (wp.enabled) {
    try {
      await wpSteuerung({ now, energy, carW, settings, phase, loxoneOk, roomRows });
    } catch (e) {
      log('WP-Steuerung:', e.message);
    }
  }

  // 5) Speichern
  if (latest) {
    const row = {
      pv_w: latest.pvW,
      grid_w: latest.gridW,
      battery_w: latest.batteryW,
      consumption_w: latest.consumptionW,
      soc: latest.soc,
      surplus_w: energy ? surplusW(energy, settings) : null,
      house_mode: house.mode,
      car_w: carW,
      outdoor_c: outdoor.temp,
      outdoor_source: outdoor.source,
    };
    await safeDb('energy', async () => {
      try {
        await db.insert('muc_energy_readings', [row]);
      } catch (e) {
        // Analyse-Spalten noch nicht angelegt (Migration fehlt) → ohne sie speichern
        if (!/car_w|outdoor_c|outdoor_source|PGRST204/.test(e.message)) throw e;
        const { outdoor_source, ...withoutSource } = row;
        try {
          await db.insert('muc_energy_readings', [withoutSource]); // nur migration-004 fehlt
          return;
        } catch (e2) {
          if (!/car_w|outdoor_c|PGRST204/.test(e2.message)) throw e2;
        }
        const { car_w, outdoor_c, ...basic } = withoutSource;
        await db.insert('muc_energy_readings', [basic]);
        if (!missingColsWarned) log('Hinweis: Spalten car_w/outdoor_c fehlen – supabase/migration-002-analyse.sql ausführen');
        missingColsWarned = true;
      }
    });
  }
  if (roomRows.length) await safeDb('rooms', () => db.insert('muc_room_readings', roomRows));

  for (const e of errors) log('Fehler:', e);
  await safeDb('status', () => db.update('muc_collector_status', 'id=eq.1', {
    last_seen: now.toISOString(),
    version: VERSION,
    house_mode: house.mode,
    mode_since: new Date(house.since).toISOString(),
    mode_reason: house.reason,
    pending_mode: house.pending,
    sequence_info: planInfo.steuert ? `${planText} · Regel-Steuerung (Rückfall): ${seq.reason}` : seq.reason,
    day_mode: dm.mode,
    dry_run: dryRun,
    fenecon_ok: feneconOk,
    loxone_ok: loxoneOk,
    last_error: errors.length ? errors.join(' | ').slice(0, 1000) : null,
  }));
  if (errors.length) {
    await safeDb('decision', () => db.insert('muc_decisions', [{
      kind: 'error', mode: house.mode, reason: errors.join(' | ').slice(0, 1000), dry_run: dryRun,
    }]));
  }

  // 6) Tageswerte abgeschlossener Tage dauerhaft speichern (beim Start und nach Mitternacht)
  const berlinDay = now.toLocaleDateString('en-CA', { timeZone: settings.timezone || 'Europe/Berlin' });

  // 6a) Tagesprotokoll: Prognose am Morgen + geltende Einstellungen (ab 0.6, migration-006)
  if (db.enabled && shouldCaptureDayContext({ phase, today: berlinDay, lastCapturedDay: lastContextDay })) {
    lastContextDay = berlinDay;
    try {
      const r = await db.rpc('muc_capture_day_context', { p_version: VERSION });
      if (r && r !== 'vorhanden') log(`Tagesprotokoll ${berlinDay}: ${r}`);
      contextWarned = false;
    } catch (e) {
      if (!contextWarned) {
        log(/muc_capture_day_context|PGRST202|42883/.test(e.message)
          ? 'Hinweis: Tagesprotokoll fehlt – supabase/migration-006-tagesprotokoll.sql ausführen'
          : `Tagesprotokoll nicht gespeichert: ${e.message}`);
      }
      contextWarned = true;
    }
  }
  if (db.enabled && lastDailyStore !== berlinDay) {
    lastDailyStore = berlinDay;
    try {
      const n = await db.rpc('muc_store_missing_days');
      if (n) log(`Tageswerte gespeichert: ${n} Tag(e)`);
    } catch (e) {
      log('Tageswerte nicht gespeichert (migration-003-zeitraeume.sql ausgeführt?):', e.message);
    }
  }

  // 6b) Planer der Auto-Steuerung anstoßen (alle 15 min planen, ab 03:00 lernen) – wartet nicht, steuert nichts
  planer.tick({ now, today: berlinDay, minutes: localMinutes(now, settings.timezone || 'Europe/Berlin'), rooms: cache.rooms || [] });

  // 7) Einmal täglich alte Messwerte löschen
  const day = now.toISOString().slice(0, 10);
  if (lastCleanupDay !== day) {
    lastCleanupDay = day;
    const before = new Date(now - cfg.retentionDays * 86400000).toISOString();
    await safeDb('cleanup', async () => {
      await db.delete('muc_energy_readings', `ts=lt.${before}`);
      await db.delete('muc_room_readings', `ts=lt.${before}`);
      if (wp.enabled) {
        await db.delete('muc_wp_readings', `ts=lt.${before}`).catch(() => {});
        await db.delete('muc_wp_pv', `ts=lt.${before}`).catch(() => {});
      }
    });
  }

  saveCache();
}

async function main() {
  log(`Heizung München Collector ${VERSION} startet`);
  if (!cfg.loxone.user || !cfg.loxone.password) log('Warnung: LOXONE_USER / LOXONE_PASSWORD fehlen in .env');
  if (!db.enabled) log('Warnung: Supabase nicht konfiguriert – läuft nur lokal mit Cache');
  if (cfg.forceDryRun) log('FORCE_DRY_RUN=1: es wird nichts nach Loxone geschrieben');

  const once = process.argv.includes('--once');
  const run = async () => {
    try {
      await tick();
    } catch (e) {
      log('Unerwarteter Fehler:', e.stack || e.message);
    }
  };
  // Wärmepumpe im eigenen Takt (0.19.1): unabhängig von Loxone und FENECON – hängt Loxone (Timeouts je Raum),
  // dauert ein Heizungs-Lauf Minuten, die Wärmepumpe wird trotzdem jede Minute gelesen und Befehle laufen sofort.
  let wpLaeuft = false;
  const runWp = async () => {
    if (wpLaeuft || !wp.enabled) return;
    wpLaeuft = true;
    try {
      await wp.tick({ now: new Date() });
    } catch (e) {
      log('Wärmepumpe:', e.message);
    } finally {
      wpLaeuft = false;
    }
  };
  // Heizungs-Lauf nie doppelt starten, wenn der vorige noch läuft (z. B. Loxone-Timeouts)
  let laeuft = false;
  const runOnce = async () => {
    if (laeuft) { log('Voriger Lauf noch nicht fertig – dieser Takt wird übersprungen'); return; }
    laeuft = true;
    try { await run(); } finally { laeuft = false; }
  };
  runWp();
  await runOnce();
  if (once) { await runWp(); return; }
  setInterval(runOnce, cfg.intervalMs);
  setInterval(runWp, cfg.intervalMs);
}

main();
