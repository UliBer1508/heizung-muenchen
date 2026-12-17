// Fehler- und Warncodes der Weishaupt Biblock WBB (17.12.2026)
// Uli 17.12.2026: „Ich möchte auch alle Fehler und deren Bedeutung oder Lösung sehen.“
// Die Modbus-Register 30003 (Fehler) und 30004 (Warnung) liefern nur die Code-Nummer; die Codetabelle steht in der
// Montage- und Betriebsanleitung WBB 12–20 (Weishaupt Nr. 83315301), Kap. 10.2 „Fehlercode“, S. 129 ff.
// Hier: Gruppen in eigenen Worten – für den genauen Eintrag immer das Handbuch nachsehen.

export const HANDBUCH_URL = 'https://www.weishaupt.de/uploads/tx_weishaupt_documents/documents/83315301.pdf';

/** Code-Gruppen: von–bis, Bereich, wahrscheinliche Ursache, was tun */
export const FEHLER_GRUPPEN = [
  { von: 1, bis: 7, bereich: 'Fühler im Kältekreis (T1–T7)', ursache: 'Temperaturfühler oder seine Leitung defekt', abhilfe: 'Fühler und Leitung prüfen lassen, ggf. tauschen – Kundendienst' },
  { von: 8, bis: 8, bereich: 'Expansionsventil', ursache: 'Ventil oder Leitung defekt', abhilfe: 'Leitung prüfen, ggf. Ventil tauschen – Kundendienst' },
  { von: 9, bis: 11, bereich: 'Drucksensoren (P1–P3)', ursache: 'Sensor oder Leitung defekt', abhilfe: 'Sensor und Leitung prüfen lassen, ggf. tauschen – Kundendienst' },
  { von: 12, bis: 12, bereich: 'Expansionsventil', ursache: 'Ventil oder Leitung defekt', abhilfe: 'Leitung prüfen, ggf. Ventil tauschen – Kundendienst' },
  { von: 13, bis: 14, bereich: 'Interne Kommunikation', ursache: 'Verbindung zwischen Bauteilen der Wärmepumpe unterbrochen', abhilfe: 'Steckverbindungen und Steuerplatine prüfen lassen' },
  { von: 15, bis: 15, bereich: 'Hochdruckschalter', ursache: 'Druck im Kältekreis zu hoch – meist zu wenig Wärmeabnahme (Ventile zu, zu wenig Durchfluss)', abhilfe: 'Heizkreise offen? Volumenstrom, Filter/Schmutzfänger prüfen; bleibt es: Kundendienst' },
  { von: 16, bis: 17, bereich: 'Inverter / Speicher', ursache: 'wiederholte Fehler oder Konfigurationsproblem', abhilfe: 'Spannung mindestens 10 Minuten abschalten, dann neu starten; bleibt es: Kundendienst' },
  { von: 18, bis: 18, bereich: 'Interne Kommunikation', ursache: 'Verbindung unterbrochen', abhilfe: 'Leitungen und Steuerplatine prüfen lassen' },
  { von: 19, bis: 19, bereich: 'Kältekreis', ursache: 'siehe Handbuch', abhilfe: 'Handbuch Kap. 10.2 bzw. Kundendienst' },
  { von: 20, bis: 20, bereich: 'Verdichter-Konfiguration', ursache: 'Konfigurationsproblem', abhilfe: 'Spannung mindestens 10 Minuten abschalten; bleibt es: Kundendienst' },
  { von: 21, bis: 30, bereich: 'Überhitzung, Kondensations-/Verdampfungstemperatur', ursache: 'Betrieb außerhalb der Einsatzgrenzen, Vereisung, Kältemittelmangel', abhilfe: 'Außengerät eisfrei und frei angeströmt? Ventilator frei? Bleibt es: Kundendienst (Dichtheit, Kältemittel)' },
  { von: 40, bis: 44, bereich: 'Volumenstrom / Ventilator', ursache: 'zu wenig Wasserdurchfluss oder Ventilator blockiert', abhilfe: 'Heizkreise offen? Pumpe, Filter und Durchflusssensor (B10) prüfen; Verdampfer auf Eis prüfen' },
  { von: 50, bis: 95, bereich: 'Fühler Außen, Vorlauf, Rücklauf, Puffer, Analog', ursache: 'Fühler unterbrochen oder Kurzschluss', abhilfe: 'Fühler und Leitung prüfen lassen, ggf. tauschen (die App zeigt dann meist „Fühlerunterbrechung“ oder „Kurzschluss“)' },
  { von: 101, bis: 110, bereich: 'Warnungen Kältekreis: Einsatzgrenzen, Abtauzeit, Spannung, Stromaufnahme', ursache: 'Betrieb außerhalb der Grenzen oder Netzspannung', abhilfe: 'meist vorübergehend; Spannungsversorgung prüfen; wiederholt sich die Warnung: Kundendienst' },
  { von: 111, bis: 124, bereich: 'Hochdruck, Inverter-Überhitzung, Modbus, Druckgas', ursache: 'Wärmeabnahme zu gering, Überhitzung, Kommunikation', abhilfe: 'Wärmeabnahme sicherstellen (Kreise offen), Aufstellung/Belüftung und Verbindungen prüfen' },
  { von: 150, bis: 184, bereich: 'Stromsensoren, Temperatursensoren, Überspannung, Phasen, Verdichter', ursache: 'Sensor-, Phasen- oder Verdichterproblem', abhilfe: 'Netzanschluss und Phasen prüfen lassen; Verdichter/Inverter – Kundendienst' },
  { von: 213, bis: 213, bereich: 'Systemtemperatur zu gering für Abtauung', ursache: 'Heizkurve oder Konstanttemperatur zu niedrig, zu wenig warmes Wasser zum Abtauen', abhilfe: 'Heizkurve bzw. Raumsoll etwas erhöhen, genug Kreise offen lassen, Hydraulik prüfen' },
];

export const ALLGEMEIN = [
  'Warnung: Die Wärmepumpe läuft weiter oder pausiert kurz. Die Meldung verschwindet von selbst, wenn die Ursache weg ist. Häufen sich Warnungen, kann daraus ein Fehler werden.',
  'Fehler: Die Wärmepumpe verriegelt, wenn der sichere Betrieb nicht mehr gewährleistet ist (Lichtleiste rot).',
  'Entriegeln: am Bedienteil „Reset“ wählen und bestätigen. Höchstens zweimal hintereinander – sonst droht ein Schaden. Kommt der Fehler wieder: Kundendienst mit dem Fehlercode anrufen.',
  'Lichtleiste am Gerät: gelb = Warnung oder Fehler, rot = verriegelter Fehler (Anlage gesperrt).',
];

/** Betriebsstatus, bei denen die Wärmepumpe nicht heizt – mit Bedeutung und Abhilfe */
export const STATUS_HILFE = {
  2: { name: 'Notaus', text: 'Not-Aus ist aktiv.', abhilfe: 'Not-Aus-Schalter/Kontakt prüfen.' },
  10: { name: 'EVU-Sperre', text: 'Der Netzbetreiber (bzw. der Sperrkontakt) sperrt die Wärmepumpe zeitweise.', abhilfe: 'Normal bei Wärmepumpentarif, meist wenige Stunden am Tag. Dauert sie lange: Sperrkontakt/Verdrahtung prüfen.' },
  29: { name: 'Gesperrt', text: 'Betrieb gesperrt (z. B. über Eingang oder nach Fehler).', abhilfe: 'Fehler am Bedienteil ansehen, Eingänge prüfen.' },
  30: { name: 'Sperre Außentemperatur', text: 'Außentemperatur außerhalb des eingestellten Bereichs.', abhilfe: 'Einstellung der Außentemperatur-Grenzen am Bedienteil prüfen.' },
  33: { name: 'Einsatzgrenze', text: 'Betrieb außerhalb der Einsatzgrenzen (Außen- oder Wassertemperatur).', abhilfe: 'Vorübergehend normal; bei Dauer: Vorlauf/Heizkurve und Hydraulik prüfen.' },
  34: { name: 'Heizkreis-Sperre', text: 'Heizkreis gesperrt.', abhilfe: 'Heizkreis-Einstellungen am Bedienteil prüfen.' },
  15: { name: 'Standzeit', text: 'Pflicht-Pause des Verdichters zwischen zwei Starts (gegen Takten).', abhilfe: 'Normal, einige Minuten.' },
  8: { name: 'Abtauen', text: 'Das Außengerät taut Eis ab, dafür wird kurz Wärme aus dem Heizwasser genommen.', abhilfe: 'Normal bei Temperaturen um 0 °C, ca. 5–10 min alle 1–2 h.' },
  16: { name: 'Standby', text: 'Keine Anforderung – die Wärmepumpe wartet.', abhilfe: 'Normal, wenn kein Raum und kein Warmwasser Wärme braucht.' },
};

/** Code → Gruppe (oder null) */
export function fehlerInfo(code) {
  if (code == null || code === 65535) return null;
  const n = Number(code);
  return FEHLER_GRUPPEN.find((g) => n >= g.von && n <= g.bis) || { von: n, bis: n, bereich: 'nicht in der Übersicht', ursache: 'siehe Handbuch', abhilfe: `Handbuch Kap. 10.2 (Code ${n}) bzw. Weishaupt-Kundendienst` };
}
