// Tests Wärmepumpe (Collector 0.19): Dekodieren, Blöcke, Lesen über einen nachgebauten Modbus-Server, Befehle, SollwertPV
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { readRegisters, writeRegister } from '../src/modbus.js';
import {
  INPUT, HOLDING, decode, bloecke, readWaermepumpe, readingRow, ereignisse, WaermepumpeSync,
} from '../src/waermepumpe.js';

// Werte wie am 16.12.2026 um 20:30 gelesen
const WERTE = {
  30001: 65531, 30002: 65531, 30003: 65535, 30004: 65535, 30005: 1, 30006: 19,
  31101: 240, 31102: 32768, 31103: 65535, 31104: 330, 31105: 32768,
  32101: 480, 32102: 460,
  33101: 19, 33102: 1, 33103: 100, 33104: 285, 33105: 240, 33108: 32768, 33109: 32768, 33110: 0, 33111: 32768,
  34101: 0, 34102: 0, 34104: 0, 34105: 0, 34106: 3, 34107: 0, 35101: 0,
  36101: 54, 36102: 102, 36103: 900, 36104: 900, 36201: 37, 36202: 70, 36203: 600, 36204: 600,
  36301: 17, 36302: 32, 36303: 300, 36304: 300,
  40001: 1, 40002: 0, 41103: 0, 41105: 230, 41106: 220, 41107: 210, 42102: 0, 42103: 480, 42104: 450,
};

/** Nachgebaute WBB: liefert WERTE, Fehler 2 für unbekannte Register, Fehlerbit+Daten bei mehr als 5 (wie die echte) */
function fakeWbb(werte) {
  const reg = { ...werte };
  const log = [];
  const server = net.createServer((sock) => {
    sock.on('data', (req) => {
      const tid = req.readUInt16BE(0); const fc = req.readUInt8(7); const addr = req.readUInt16BE(8); const n = req.readUInt16BE(10);
      log.push({ fc, addr, n });
      const head = (len) => { const b = Buffer.alloc(7); b.writeUInt16BE(tid, 0); b.writeUInt16BE(0, 2); b.writeUInt16BE(len, 4); b.writeUInt8(1, 6); return b; };
      if (fc === 6) { reg[addr] = n; return sock.write(Buffer.concat([head(6), Buffer.from([6]), req.subarray(8, 12)])); }
      const known = [...Array(n)].every((_, i) => reg[addr + i] !== undefined);
      if (!known && n <= 5) return sock.write(Buffer.concat([head(3), Buffer.from([fc | 0x80, 2])]));
      const data = Buffer.alloc(n * 2);
      for (let i = 0; i < n; i++) data.writeUInt16BE(reg[addr + i] ?? 0xffff, i * 2);
      const fcOut = known ? fc : fc | 0x80;
      sock.write(Buffer.concat([head(3 + n * 2), Buffer.from([fcOut, n * 2]), data]));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, reg, log })));
}

test('decode: Sensor, Sonderwerte, Sollwert, Status, Fehler', () => {
  const s = { typ: 'sensor' };
  assert.equal(decode(s, 65531).wert, -0.5);
  assert.equal(decode(s, 285).text, '28,5 °C');
  assert.equal(decode(s, 32768).text, 'kein Fühler');
  assert.equal(decode(s, 32769).text, 'Fühlerunterbrechung');
  assert.equal(decode({ typ: 'soll' }, 1).wert, null);
  assert.equal(decode({ typ: 'status' }, 19).text, 'Heizbetrieb');
  assert.equal(decode({ typ: 'fehler' }, 65535).text, 'keiner');
  assert.equal(decode({ typ: 'ok' }, 0).text, 'Fehler aktiv');
});

test('bloecke: höchstens 5, nur fortlaufend', () => {
  const b = bloecke(INPUT);
  assert.ok(b.every((x) => x.length <= 5));
  for (const x of b) for (let i = 1; i < x.length; i++) assert.equal(x[i].reg, x[i - 1].reg + 1);
  assert.deepEqual(bloecke(HOLDING).map((x) => x.map((d) => d.reg)), [[40001, 40002], [41103], [41105, 41106, 41107], [42102, 42103, 42104]]);
});

test('Modbus-Client: Fehlerbit mit vollständigen Daten wird als Daten gelesen (Weishaupt)', async () => {
  const { server, port } = await fakeWbb(WERTE);
  try {
    const buf = await readRegisters({ host: '127.0.0.1', port, address: 30001, count: 20, functionCode: 4 });
    assert.equal(buf.length, 40);
    assert.equal(buf.readUInt16BE(10), 19);
    await assert.rejects(readRegisters({ host: '127.0.0.1', port, address: 30100, count: 1, functionCode: 4 }), /Modbus-Fehler 2/);
    assert.equal(await writeRegister({ host: '127.0.0.1', port, address: 40002, value: 1500 }), 1500);
  } finally { server.close(); }
});

test('readWaermepumpe liest alle Register in 5er-Blöcken und dekodiert', async () => {
  const { server, port, log } = await fakeWbb(WERTE);
  try {
    const read = (address, count, functionCode) => readRegisters({ host: '127.0.0.1', port, address, count, functionCode });
    const r = await readWaermepumpe(read);
    assert.equal(r.werte.length, INPUT.length + HOLDING.length);
    assert.ok(log.every((x) => x.n <= 5));
    assert.equal(r.by.aussen.wert, -0.5);
    assert.equal(r.by.status_wp.text, 'Heizbetrieb');
    const row = readingRow(r.by, new Date('2026-12-16T19:30:00Z'));
    assert.equal(row.stoerung, false);
    assert.equal(row.fehler, null);
    assert.equal(row.vorlauf_c, 28.5);
    assert.equal(row.vorlauf_soll_c, 33);
    assert.equal(row.sollwert_pv_w, 0);
    assert.equal(row.energie_heute, 54);
  } finally { server.close(); }
});

test('readWaermepumpe: unbekanntes Register wird übersprungen, Rest gelesen', async () => {
  const w = { ...WERTE }; delete w[36304];
  const { server, port } = await fakeWbb(w);
  try {
    const r = await readWaermepumpe((address, count, functionCode) => readRegisters({ host: '127.0.0.1', port, address, count, functionCode }));
    assert.deepEqual(r.nichtLesbar, [36304]);
    assert.equal(r.by.ww_monat.wert, 300);
  } finally { server.close(); }
});

test('ereignisse: Störung, Fehlercode, Statuswechsel', () => {
  const a = { stoerung: false, fehler: null, warnung: null, status_wp: 19 };
  assert.deepEqual(ereignisse(null, a), []);
  const ev = ereignisse(a, { stoerung: true, fehler: 123, warnung: null, status_wp: 29 });
  assert.deepEqual(ev.map((e) => e.art), ['stoerung', 'stoerung', 'status']);
  assert.match(ev[2].text, /Heizbetrieb → Gesperrt/);
});

/** Supabase-Ersatz im Speicher */
function memDb(commands = []) {
  const t = { muc_wp_commands: commands, muc_wp_events: [], muc_wp_readings: [], status: {} };
  return {
    t,
    enabled: true,
    async select(table) {
      if (table === 'muc_wp_commands') return t.muc_wp_commands.filter((c) => c.status === 'offen');
      if (table === 'muc_wp_status') return [t.status];
      return [];
    },
    async insert(table, rows) { t[table].push(...rows); },
    async update(table, filter, patch) {
      if (table === 'muc_wp_status') Object.assign(t.status, patch);
      if (table === 'muc_wp_commands') {
        const id = Number(/id=eq\.(\d+)/.exec(filter)[1]);
        Object.assign(t.muc_wp_commands.find((c) => c.id === id), patch);
      }
    },
  };
}

test('WaermepumpeSync: Befehl schreiben, zurücklesen, Status und Ereignis', async () => {
  const { server, port, reg } = await fakeWbb(WERTE);
  const now = new Date();
  const db = memDb([
    { id: 1, register: 42103, wert: 500, bezeichnung: 'Warmwasser Normal', status: 'offen', created_at: now.toISOString() },
    { id: 2, register: 30001, wert: 1, bezeichnung: 'verboten', status: 'offen', created_at: now.toISOString() },
    { id: 3, register: 40001, wert: 4, bezeichnung: 'alt', status: 'offen', created_at: new Date(now - 20 * 60000).toISOString() },
  ]);
  try {
    const wp = new WaermepumpeSync({ db, host: '127.0.0.1', port, version: 'test' });
    const r = await wp.tick({ now });
    assert.ok(r);
    assert.equal(reg[42103], 500);
    assert.equal(reg[40001], 1, 'abgelaufener Befehl wird nicht geschrieben');
    const c = Object.fromEntries(db.t.muc_wp_commands.map((x) => [x.id, x]));
    assert.equal(c[1].status, 'erledigt');
    assert.equal(c[1].gelesen, 500);
    assert.equal(c[2].status, 'fehler');
    assert.equal(c[3].status, 'abgelaufen');
    assert.equal(db.t.status.verbunden, true);
    assert.equal(db.t.status.einst.ww_normal.wert, 50);
    assert.equal(db.t.muc_wp_readings.length, 1);
    assert.deepEqual(db.t.muc_wp_events.map((e) => e.art), ['einstellung', 'verbunden']);
  } finally { server.close(); }
});

test('WaermepumpeSync: SollwertPV wird gehalten und nach Ablauf auf 0 gesetzt', async () => {
  const { server, port, reg } = await fakeWbb(WERTE);
  const t0 = new Date('2026-12-16T12:00:00Z');
  const db = memDb([{ id: 9, register: 40002, wert: 2000, minuten: 30, bezeichnung: 'SollwertPV (Test)', status: 'offen', created_at: t0.toISOString() }]);
  try {
    const wp = new WaermepumpeSync({ db, host: '127.0.0.1', port });
    await wp.tick({ now: t0 });
    assert.equal(reg[40002], 2000);
    assert.equal(db.t.status.pv_soll_w, 2000);
    reg[40002] = 0; // Wärmepumpe hat die Vorgabe vergessen → Collector schreibt sie wieder
    await wp.tick({ now: new Date(t0.getTime() + 10 * 60000) });
    assert.equal(reg[40002], 2000);
    await wp.tick({ now: new Date(t0.getTime() + 31 * 60000) });
    assert.equal(reg[40002], 0);
    assert.equal(db.t.status.pv_soll_w, 0);
  } finally { server.close(); }
});

test('WaermepumpeSync: keine Verbindung → Status getrennt, ein Ereignis', async () => {
  const db = memDb();
  const wp = new WaermepumpeSync({ db, host: '127.0.0.1', port: 1, io: { read: async () => { throw new Error('connect ECONNREFUSED'); }, write: async () => {} } });
  assert.equal(await wp.tick(), null);
  assert.equal(await wp.tick(), null);
  assert.equal(db.t.status.verbunden, false);
  assert.equal(db.t.muc_wp_events.filter((e) => e.art === 'getrennt').length, 1);
});
