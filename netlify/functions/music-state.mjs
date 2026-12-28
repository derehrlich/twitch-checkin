// Lokaler Spotify-Helfer: ausschließlich authentifizierte POSTs mit minimalen Metadaten.
import { json } from '../lib/kern/http.mjs';
import { publishTrack, validPair } from '../lib/chat/music.mjs';
import { getSettings } from '../lib/kern/settings.mjs';
export const config = { path: '/api/music-state' };
export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'Nur POST' }, 405);
  if (!req.headers.get('content-type')?.includes('application/json')) return json({ error: 'JSON erforderlich' }, 415);
  const auth = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.get('authorization') ?? '')?.[1];
  if (!auth || !(await validPair(auth))) return json({ error: 'Kopplung erforderlich' }, 401);
  const settings = await getSettings();
  if (!settings.musicSongEnabled) return json({ error: 'Titelbefehl deaktiviert' }, 403);
  const raw = await req.text();
  if (Buffer.byteLength(raw, 'utf8') > 2048) return json({ error: 'Zu groß' }, 413);
  let body; try { body = JSON.parse(raw); } catch { return json({ error: 'Ungültiges JSON' }, 400); }
  const { status, ...payload } = await publishTrack(auth, body);
  return json(payload, status);
};
