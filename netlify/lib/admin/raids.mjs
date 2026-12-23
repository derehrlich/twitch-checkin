// /api/admin/raids: Raid-Verlauf lesen und früher erhaltene Raids nachtragen (Twitch liefert keinen Verlauf).
import { db } from '../kern/store.mjs';
import { json, text } from '../kern/http.mjs';
import { csvCell } from '../belohnungen/tickets.mjs';
import { userByLogin } from '../kern/twitch.mjs';

export async function raids({ route, method, body }) {
  if (method === 'GET') {
    const keys = await db.list('raid/');
    const rows = await Promise.all(keys.map(async (k) => ({ id: k.slice(5), ...(await db.get(k)) })));
    rows.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    if (route[1] === 'export' && route.length === 2) {
      // Nachgetragene Raids haben keine Zuschauerzahl oder ein Datum. Leere Felder statt erfundener Nullwerte.
      const head = ['Kanal', 'Raids gesamt (inkl. Nachträge)', 'Zuschauer aus live erfassten Raids', 'Erster live erfasster Raid (UTC)', 'Letzter live erfasster Raid (UTC)', 'Live erfasst'];
      const cells = (r) => [csvCell(r.name), r.count ?? '', r.last ? r.viewers ?? '' : '', csvCell(r.first), csvCell(r.last), csvCell(r.last ? 'Ja' : 'Nein')];
      const csv = '\uFEFF' + [head.map(csvCell), ...rows.map(cells)].map((r) => r.join(';')).join('\r\n') + '\r\n';
      return text(csv, 200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="stadtwache-raids-gesamt.csv"', 'cache-control': 'no-store' });
    }
    if (route.length !== 1) return;
    return json(rows);
  }
  if (method === 'POST' && route.length === 1) {
    const login = String(body.login || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 25);
    const count = Math.round(Number(body.count));
    if (!login || !Number.isFinite(count) || count < 0 || count > 10_000) return json({ error: 'Kanalname und Anzahl (0 bis 10000) angeben' }, 400);
    const who = await userByLogin(login);
    if (!who) return json({ error: 'Kanal nicht gefunden' }, 404);
    const rec = (await db.get(`raid/${who.id}`)) ?? { viewers: 0, first: null, last: null };
    await db.set(`raid/${who.id}`, { ...rec, name: who.display_name, count });
    return json({ id: who.id, name: who.display_name, count });
  }
}
