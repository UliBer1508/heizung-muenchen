// Prüft die Wärmepumpen-Anbindung: liest alle Register der Weishaupt WBB 12 und zeigt sie an (nur Lesen).
// Aufruf: npm run test:wp   (WP_HOST in .env, Standard 192.168.188.141)
// Vergleiche Außentemperatur und Betrieb mit dem Bedienteil.
import { readRegisters } from '../src/modbus.js';
import { readWaermepumpe } from '../src/waermepumpe.js';

const env = process.env;
const base = { host: env.WP_HOST || '192.168.188.141', port: Number(env.WP_PORT || 502), unitId: Number(env.WP_UNIT_ID || 1) };
try {
  const { werte, nichtLesbar } = await readWaermepumpe((address, count, functionCode) => readRegisters({ ...base, address, count, functionCode }));
  console.log(`\nWärmepumpe ${base.host}:${base.port} – ${werte.length} Register gelesen\n`);
  let bereich = null;
  for (const w of werte) {
    if (w.bereich !== bereich) { bereich = w.bereich; console.log(`  ${bereich}`); }
    console.log(`    ${String(w.reg).padEnd(6)} ${w.name.padEnd(36)} ${String(w.roh).padStart(6)}   ${w.text}`);
  }
  if (nichtLesbar.length) console.log(`\n  Nicht lesbar (ältere Reglersoftware?): ${nichtLesbar.join(', ')}`);
} catch (e) {
  console.log(`\nFehler: ${e.message}`);
  console.log('Prüfen: Wärmepumpe an, IP richtig, am Bedienteil Modbus TCP „Ein“, Netzwerk 192.168.188.0 / 255.255.255.0');
  process.exitCode = 1;
}
