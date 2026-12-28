// Admin-Session erforderlich (zentraler Admin-Router).
import { json } from '../kern/http.mjs';
import { paired, currentTrack, listWishes, makePair, revokePair, setWishStatus, removeWish } from '../chat/music.mjs';

export async function music({ method, route, body }) {
  const view = async () => json({ paired: await paired(), current: await currentTrack(), wishes: await listWishes() });
  if (route.length === 1 && method === 'GET') return view();
  if (route[1] === 'pair' && route.length === 2) {
    if (method === 'POST') return json({ token: await makePair() }); // Klartext ausschließlich in dieser einmaligen Antwort
    if (method === 'DELETE') { await revokePair(); return view(); }
  }
  if (route[1] === 'wish' && route[2] && route.length === 3) {
    if (method === 'PUT') return (await setWishStatus(route[2], body.status, body.expected)) ? view() : body.expected !== undefined ? json({ error: 'Wunsch wurde inzwischen geändert. Bitte erneut prüfen.' }, 409) : json({ error: 'Unbekannter Wunsch oder Status' }, 400);
    if (method === 'DELETE') return (await removeWish(route[2])) ? view() : json({ error: 'Wunsch nicht gefunden' }, 404);
  }
}
