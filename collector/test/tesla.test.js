// Tesla-Daten aus evcc (0.18) – ohne evcc und ohne Supabase.
import test from 'node:test';
import assert from 'node:assert/strict';
import { evccSessionsToRows, evccStateToStatus, TeslaSync } from '../src/tesla.js';

// echte evcc-Antworten vom 15.12.2026 (gekürzt)
const MIT_SOC = {
  id: 106, created: '2026-10-23T09:19:16.4934067+02:00', finished: '2026-10-23T13:11:16.6164868+02:00',
  vehicle: 'Tesla Y', odometer: 37080.3, chargedEnergy: 5.7212, chargeDuration: 2040000000000,
  socStart: 74.07582, socEnd: 79.82755333333333, solarPercentage: 0.15058122177028033,
  price: 1.8287163873136185, pricePerKWh: 0.31963860506775127,
};
const OHNE_SOC = {
  id: 127, created: '2026-12-15T15:32:46.5983769+01:00', finished: '2026-12-15T16:45:34.9064142+01:00',
  vehicle: 'Tesla Y', odometer: null, chargedEnergy: 9.7653, chargeDuration: 3360000000000,
  socStart: null, socEnd: null, solarPercentage: 37.92713179889933, price: 2.236008431626101, pricePerKWh: 0.2289748836826417,
};

test('evcc-Ladung mit Ladestand und km', () => {
  const [r] = evccSessionsToRows([MIT_SOC]);
  assert.deepEqual(r, {
    ort: 'muenchen', quelle: 'evcc', quelle_id: '106',
    beginn: '2026-10-23T07:19:16.493Z', ende: '2026-10-23T11:11:16.616Z',
    kwh: 5.721, pv_anteil: 0.2, soc_start: 74.1, soc_ende: 79.8, km_stand: 37080.3,
    dauer_min: 34, preis_eur: 1.83, preis_kwh_eur: 0.3196,
  });
});

test('evcc-Ladung ohne Tesla-Verbindung: Ladestand und km leer, Rest da', () => {
  const [r] = evccSessionsToRows([OHNE_SOC]);
  assert.equal(r.soc_start, null);
  assert.equal(r.km_stand, null);
  assert.equal(r.kwh, 9.765);
  assert.equal(r.dauer_min, 56);
});

test('laufende Ladung (finished 0001-…) hat kein Ende; Antwort in result wird verstanden', () => {
  const rows = evccSessionsToRows({ result: [{ ...OHNE_SOC, finished: '0001-01-01T00:00:00Z' }, { id: 5 }] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ende, null);
});

test('Status: 0 bei Ladestand/km heißt „unbekannt“', () => {
  const st = evccStateToStatus({ loadpoints: [{ vehicleTitle: 'Tesla Y', vehicleSoc: 0, vehicleOdometer: 0, connected: true, charging: false, chargePower: 0 }] });
  assert.equal(st.soc, null);
  assert.equal(st.km_stand, null);
  assert.equal(st.angesteckt, true);
  assert.equal(st.laedt, false);
  assert.equal(evccStateToStatus({ loadpoints: [] }), null);
});

function fakeDb() {
  const calls = [];
  return { enabled: true, calls, upsert: async (table, rows, onConflict) => { calls.push({ table, rows, onConflict }); } };
}

test('Ladungen: beim Start alle, danach nur geänderte', async () => {
  const db = fakeDb();
  let sessions = [MIT_SOC, OHNE_SOC];
  const t = new TeslaSync({ db, evccUrl: 'http://evcc', fetchJson: async () => sessions });
  const t0 = new Date('2026-12-15T17:00:00Z');
  await t.tick({ now: t0 });
  assert.equal(db.calls.length, 1);
  assert.equal(db.calls[0].table, 'tesla_ladung');
  assert.equal(db.calls[0].onConflict, 'quelle,quelle_id');
  assert.equal(db.calls[0].rows.length, 2);

  await t.tick({ now: new Date(t0.getTime() + 5 * 60000) }); // vor 10 min: nicht lesen
  assert.equal(db.calls.length, 1);

  await t.tick({ now: new Date(t0.getTime() + 11 * 60000) }); // nichts geändert
  assert.equal(db.calls.length, 1);

  sessions = [MIT_SOC, { ...OHNE_SOC, chargedEnergy: 10.5 }];
  await t.tick({ now: new Date(t0.getTime() + 22 * 60000) });
  assert.equal(db.calls.length, 2);
  assert.equal(db.calls[1].rows.length, 1);
  assert.equal(db.calls[1].rows[0].quelle_id, '127');
});

test('Status: mit Werten schreiben, ohne Werte nur angesteckt/lädt', async () => {
  const db = fakeDb();
  const t = new TeslaSync({ db, evccUrl: 'http://evcc', fetchJson: async () => [] });
  const now = new Date('2026-12-16T10:00:00Z');
  const lp = { vehicleTitle: 'Tesla Y', vehicleSoc: 64, vehicleRange: 310, vehicleOdometer: 37500, vehicleLimitSoc: 80, connected: true, charging: true, chargePower: 4200 };
  await t.tick({ now, state: { loadpoints: [lp] } });
  const st = db.calls.find((c) => c.table === 'tesla_status');
  assert.equal(st.onConflict, 'fahrzeug');
  assert.equal(st.rows[0].soc, 64);
  assert.equal(st.rows[0].laedt, true);

  db.calls.length = 0;
  await t.tick({ now: new Date(now.getTime() + 60000), state: { loadpoints: [lp] } }); // unverändert → nichts
  assert.equal(db.calls.length, 0);

  await t.tick({ now: new Date(now.getTime() + 120000), state: { loadpoints: [{ ...lp, vehicleSoc: 0, vehicleOdometer: 0, connected: false, charging: false, chargePower: 0 }] } });
  const row = db.calls.find((c) => c.table === 'tesla_status').rows[0];
  assert.equal(row.angesteckt, false);
  assert.ok(!('soc' in row), 'Ladestand bleibt auf dem letzten bekannten Wert');
});

test('Warnung nach 60 min Laden ohne Ladestand, dann höchstens stündlich', async () => {
  const t = new TeslaSync({ db: fakeDb(), evccUrl: 'http://evcc', fetchJson: async () => [] });
  const state = { loadpoints: [{ vehicleSoc: 0, connected: true, charging: true, chargePower: 10800 }] };
  const t0 = new Date('2026-12-15T15:00:00Z').getTime();
  assert.equal(await t.tick({ now: new Date(t0), state }), null);
  assert.equal(await t.tick({ now: new Date(t0 + 59 * 60000), state }), null);
  assert.match(await t.tick({ now: new Date(t0 + 61 * 60000), state }), /ohne Ladestand/);
  assert.equal(await t.tick({ now: new Date(t0 + 90 * 60000), state }), null);
  // mit Ladestand: zurückgesetzt
  assert.equal(await t.tick({ now: new Date(t0 + 95 * 60000), state: { loadpoints: [{ vehicleSoc: 70, charging: true, chargePower: 10800 }] } }), null);
});

test('ohne evcc oder Supabase: nichts tun', async () => {
  assert.equal(await new TeslaSync({ db: { enabled: false }, evccUrl: 'http://evcc' }).tick({}), null);
  assert.equal(await new TeslaSync({ db: fakeDb(), evccUrl: null }).tick({}), null);
});
