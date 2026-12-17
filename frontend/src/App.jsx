import { useCallback, useEffect, useState } from 'react';
import { supabase, configured } from './supabase.js';
import Overview from './Overview.jsx';
import Analyse from './Analyse.jsx';
import Settings from './Settings.jsx';
import Log from './Log.jsx';
import SystemStatusButton from './SystemStatus.jsx';
import Ki, { useKiOpen } from './Ki.jsx';
import AutoSteuerung from './auto/AutoSteuerung.jsx';
import AlexaVerknuepfen from './AlexaVerknuepfen.jsx';
import Waermepumpe from './Waermepumpe.jsx';

const ICONS = {
  auto: <path d="M4 4v15h16M7 15l4-5 3 3 5-6" />,
  overview: <path d="M3 11.5 12 4l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z" />,
  analyse: <path d="M4 19h16M6 16l4-5 3 3 5-7" />,
  wp: <><rect x="3" y="5" width="18" height="14" rx="2" /><circle cx="10" cy="12" r="3.5" /><path d="M16 9h2M16 12h2M16 15h2" /></>,
  ki: <path d="M12 3l1.8 4.6L18.5 9.5l-4.7 1.9L12 16l-1.8-4.6L5.5 9.5l4.7-1.9zM19 15l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z" />,
  log: <path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" />,
  settings: <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></>,
};

// Auto-Steuerung zuerst, wie in Heizung Venediger (12.11.2026)
const TABS = [
  { id: 'auto', label: 'Auto-Steuerung', kurz: 'Auto' },
  { id: 'overview', label: 'Übersicht' },
  // Wärmepumpe Weishaupt WBB 12 über Modbus (16.12.2026)
  { id: 'wp', label: 'Wärmepumpe', kurz: 'WP' },
  { id: 'analyse', label: 'Analyse' },
  { id: 'ki', label: 'KI' },
  { id: 'log', label: 'Protokoll' },
  { id: 'settings', label: 'Einstellungen' },
];

function TabIcon({ id }) {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {ICONS[id]}
    </svg>
  );
}

function Login() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) setError('Anmeldung fehlgeschlagen. E-Mail oder Passwort prüfen.');
    setBusy(false);
  };
  return (
    <div className="login">
      <form className="card login-card" onSubmit={submit}>
        <div className="brand">
          <img className="brand-mark" src="/icon-192.png" alt="" />
          <div>
            <div className="brand-title">Heizung München</div>
            <div className="muted small">PV-gesteuerte Fußbodenheizung</div>
          </div>
        </div>
        <label>E-Mail<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required /></label>
        <label>Passwort<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required /></label>
        {error && <div className="alert">{error}</div>}
        <button className="btn primary" disabled={busy}>{busy ? 'Anmelden …' : 'Anmelden'}</button>
      </form>
    </div>
  );
}

export function useLiveData(intervalMs = 30000) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const load = useCallback(async () => {
    const [settings, rooms, status, energy, roomReadings, decisions] = await Promise.all([
      supabase.from('muc_settings').select('*').eq('id', 1).single(),
      supabase.from('muc_rooms').select('*').order('sort'),
      supabase.from('muc_collector_status').select('*').eq('id', 1).single(),
      supabase.from('muc_energy_readings').select('*').order('ts', { ascending: false }).limit(1),
      supabase.from('muc_room_readings').select('*').order('ts', { ascending: false }).limit(50),
      supabase.from('muc_decisions').select('*').order('ts', { ascending: false }).limit(100),
    ]);
    // Prognose ist optional (migration-004) – ein Fehler hier blockiert die App nicht
    const forecast = await supabase.from('muc_forecast').select('*').order('ts', { ascending: false }).limit(1);
    const firstErr = [settings, rooms, status, energy, roomReadings, decisions].find((r) => r.error);
    if (firstErr) {
      setError(firstErr.error.message);
      return;
    }
    const latestByRoom = {};
    for (const r of roomReadings.data) if (!latestByRoom[r.room_id]) latestByRoom[r.room_id] = r;
    setError(null);
    setData({
      settings: settings.data,
      rooms: rooms.data,
      status: status.data,
      energy: energy.data[0] || null,
      latestByRoom,
      decisions: decisions.data,
      forecast: forecast.error ? null : forecast.data?.[0] || null,
      loadedAt: new Date(),
    });
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, intervalMs);
    // App am Handy wieder geöffnet → sofort aktualisieren
    const onVisible = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', onVisible); };
  }, [load, intervalMs]);
  return { data, error, reload: load };
}

function Shell({ session }) {
  // Start-Tab: ?tab=… (Kurzbefehle am App-Icon, manifest.webmanifest), sonst Auto-Steuerung
  const [tab, setTab] = useState(() => {
    try { const t = new URLSearchParams(window.location.search).get('tab'); return TABS.some((x) => x.id === t) ? t : 'auto'; } catch { return 'auto'; }
  });
  const gehZu = (t) => { setTab(t); window.scrollTo(0, 0); };
  const live = useLiveData();
  const ki = useKiOpen();
  const kiCount = ki.suggestions + ki.hints.length;
  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <img className="brand-mark" src="/icon-192.png" alt="" />
          <div className="brand-title">Heizung München</div>
        </div>
        <nav className="tabs" role="tablist">
          {TABS.map((t) => (
            <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? 'tab active' : 'tab'}
              onClick={() => { setTab(t.id); window.scrollTo(0, 0); }}>
              <TabIcon id={t.id} />
              <span>{t.kurz ? <><span className="tab-lang">{t.label}</span><span className="tab-kurz">{t.kurz}</span></> : t.label}{t.id === 'ki' && kiCount > 0 && <b className={ki.hints.length ? 'badge rose' : 'badge'}>{kiCount}</b>}</span>
            </button>
          ))}
        </nav>
        <div className="topbar-right">
          {/* Systemstatus: laufen alle Prozesse auf beiden PCs und in der Cloud? (05.11.2026) */}
          <SystemStatusButton />
          <button className="btn ghost small" onClick={() => supabase.auth.signOut()} title={session.user.email}>Abmelden</button>
        </div>
      </header>
      <main className="content">
        {live.error && <div className="alert">Daten konnten nicht geladen werden: {live.error}</div>}
        {!live.data && !live.error && <div className="muted">Lade …</div>}
        {tab !== 'ki' && ki.hints.length > 0 && (
          <button type="button" className="ki-banner" onClick={() => { setTab('ki'); window.scrollTo(0, 0); }}>
            <strong>KI-Hinweis:</strong> {ki.hints.map((h) => h.title).join(' · ')} <span className="ki-banner-go">ansehen ›</span>
          </button>
        )}
        {live.data && tab === 'auto' && <AutoSteuerung data={live.data} reload={live.reload} kiOffen={ki.suggestions} onNavigate={gehZu} />}
        {live.data && tab === 'overview' && <Overview data={live.data} reload={live.reload} />}
        {live.data && tab === 'wp' && <Waermepumpe settings={live.data.settings} reloadLive={live.reload} />}
        {live.data && tab === 'analyse' && <Analyse settings={live.data.settings} rooms={live.data.rooms} />}
        {live.data && tab === 'ki' && <Ki rooms={live.data.rooms} onChanged={() => { ki.reload(); live.reload(); }} />}
        {live.data && tab === 'log' && <Log data={live.data} />}
        {live.data && tab === 'settings' && <Settings data={live.data} reload={live.reload} />}
      </main>
    </div>
  );
}

export default function App() {
  const [session, setSession] = useState(undefined);
  useEffect(() => {
    if (!configured) return;
    supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data: sub } = supabase.auth.onAuthStateChange((_e, s) => setSession(s));
    return () => sub.subscription.unsubscribe();
  }, []);
  if (!configured) {
    return (
      <div className="login">
        <div className="card login-card">
          <div className="brand-title">Konfiguration fehlt</div>
          <p className="muted">VITE_SUPABASE_URL und VITE_SUPABASE_ANON_KEY sind nicht gesetzt (siehe frontend/.env.example).</p>
        </div>
      </div>
    );
  }
  if (session === undefined) return null;
  if (!session) return <Login />;
  // Alexa+-Kontoverknüpfung: …/oauth/authorize leitet mit ?alexa=<id> hierher (doc/ALEXA-PLUS.md)
  const alexa = new URLSearchParams(window.location.search).get('alexa');
  if (alexa) return <AlexaVerknuepfen session={session} id={alexa} />;
  return <Shell session={session} />;
}
