// Statistik als Tabelle (CSV) zum Herunterladen, nur für den Admin. Rechnet alles aus den Daten von stats.mjs, speichert nichts.
// Strichpunkt als Trennzeichen, Komma bei Dezimalzahlen und BOM am Anfang: so öffnet ein deutsches Excel die Datei richtig.
import { csvCell } from '../belohnungen/tickets.mjs';
import { allSessions, chattersOf, dayOf, happenedIn, sessionInfo } from './stats.mjs';

// Zahlen ohne Anführungszeichen (auch negative bleiben Zahlen), Text geschützt gegen Formeln
const cell = (v) => (v == null ? '' : typeof v === 'number' ? String(v).replace('.', ',') : csvCell(v));
const table = (head, rows) => '\uFEFF' + [head, ...rows].map((r) => r.map(cell).join(';')).join('\r\n') + '\r\n';
const round1 = (n) => Math.round(n * 10) / 10;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function clock(settings) {
  const f = (o) => new Intl.DateTimeFormat('de-DE', { timeZone: settings.timezone, ...o });
  const d = f({ day: '2-digit', month: '2-digit', year: 'numeric' }), t = f({ hour: '2-digit', minute: '2-digit' });
  return { date: (iso) => d.format(new Date(iso)), time: (iso) => t.format(new Date(iso)) };
}

/** Eine Zeile je Person: alle Nachrichten der gewählten Streams zusammen. */
async function chatter(sessions, settings) {
  const { date } = clock(settings), people = new Map();
  for (const s of sessions) for (const u of (await chattersOf(s.id, settings)) ?? []) { // neueste Streams zuerst: der erste Name ist der aktuelle
    const p = people.get(u.userId) ?? { name: u.name, n: 0, streams: 0, last: s.startedAt };
    p.n += u.n; p.streams += 1; p.first = s.startedAt; people.set(u.userId, p);
  }
  const list = [...people.values()].sort((a, b) => b.n - a.n || String(a.name).localeCompare(String(b.name), 'de'));
  return table(['Platz', 'Name', 'Nachrichten', 'Streams mit Nachrichten', 'Ø Nachrichten je Stream', 'Zuerst geschrieben', 'Zuletzt geschrieben'],
    list.map((p, i) => [i + 1, p.name, p.n, p.streams, round1(p.n / p.streams), date(p.first), date(p.last)]));
}

/** Eine Zeile je Stream mit allen Zahlen. Leer = wurde nicht gemessen. */
async function streams(sessions, settings) {
  const { date, time } = clock(settings), rows = [];
  for (const s of sessions) {
    const i = sessionInfo(s), people = await chattersOf(s.id, settings), { events: e, checkins } = await happenedIn(s, settings);
    rows.push([date(s.startedAt), time(s.startedAt), s.title, s.game, i.minutes, i.avg, i.peak, i.followerPlus, s.followersEnd, s.subsEnd,
      people ? people.length : null, people ? people.reduce((a, u) => a + u.n, 0) : null, checkins, e.follows, e.subs, e.gifts, e.bits, e.raids.map((r) => `${r.name} (${r.viewers})`).join(', ')]);
  }
  return table(['Datum', 'Beginn', 'Titel', 'Spiel', 'Dauer (Minuten)', 'Ø Zuschauer', 'Höchstwert Zuschauer', 'Follower dazu', 'Follower am Ende', 'Abos am Ende',
    'Chatter', 'Nachrichten', 'Check-ins am Stream-Tag', 'Neue Follows', 'Abos', 'Verschenkte Abos', 'Bits', 'Raids'], rows);
}

/** Eine Zeile je Stream und Person. */
async function verlauf(sessions, settings) {
  const { date, time } = clock(settings), rows = [];
  for (const s of sessions) for (const u of (await chattersOf(s.id, settings)) ?? []) rows.push([date(s.startedAt), time(s.startedAt), s.title, s.game, u.name, u.n]);
  return table(['Datum', 'Beginn', 'Titel', 'Spiel', 'Name', 'Nachrichten'], rows);
}

const KINDS = { chatter, streams, verlauf };

/** Datei für den Admin. from/to sind Tage (JJJJ-MM-TT, einschließlich, leer = offen). Gibt { name, csv }, { error } oder null (unbekannte Tabelle) zurück. */
export async function exportStats(kind, { from, to } = {}, settings) {
  if (!Object.hasOwn(KINDS, kind)) return null;
  if ([from, to].some((d) => d && !DAY.test(d))) return { error: 'Ungültiges Datum' };
  if (from && to && from > to) [from, to] = [to, from]; // vertauscht eingetragen: einfach umdrehen
  const sessions = (await allSessions()).filter((s) => { const d = dayOf(settings, Date.parse(s.startedAt)); return (!from || d >= from) && (!to || d <= to); });
  const range = from || to ? `-${from || 'anfang'}-bis-${to || 'heute'}` : '';
  return { name: `stadtwache-${kind}${range}.csv`, csv: await KINDS[kind](sessions, settings) };
}
