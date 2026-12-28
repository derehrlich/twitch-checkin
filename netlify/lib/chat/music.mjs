// Spotify-Metadaten vom bewusst gekoppelten lokalen Helfer, plus moderierte Wünsche.
// Keine Spotify-API, keine externe URL-Abfrage, keine Wiedergabesteuerung.
// Pairing-Schlüssel und kurzlebige Trackdaten liegen außerhalb der Backup-Präfixe.
import crypto from 'node:crypto';
import { db } from '../kern/store.mjs';
import { safeEqual } from '../kern/http.mjs';

export const MAX_WISHES = 200;
export const MAX_OPEN_PER_USER = 3;
export const TRACK_TTL = 60_000;
const PAIR = 'music-private/pair';
const CURRENT = 'music-private/current';
const WISH_PREFIX = 'music/wish/';
const TRACK_ID = /^[A-Za-z0-9]{22}$/;
const TOKEN = /^[a-f0-9]{64}$/;
export const WISH_STATUS = ['offen', 'angenommen', 'gespielt', 'abgelehnt'];
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
const clean = (v, max) => Array.from(String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, max).join('');
let locked = Promise.resolve();
const serial = (fn) => { const next = locked.then(fn, fn); locked = next.catch(() => {}); return next; };

/** Genau ein HTTPS-Tracklink; nie Shortlinks, andere Hosts, Credentials oder Zusatztext. */
export function parseSpotifyTrack(input) {
  const raw = String(input ?? '').trim();
  if (raw.length > 500 || /\s/.test(raw) || !/^https:\/\/open\.spotify\.com\//i.test(raw)) return null;
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' || u.hostname !== 'open.spotify.com' || u.username || u.password || u.port) return null;
  if (u.hash || [...u.searchParams].some(([k,v])=>!(/^(?:si|dlsi|nd|utm_[a-z]{1,24})$/.test(k) && /^[A-Za-z0-9._~-]{0,100}$/.test(v)))) return null;
  const id = /^\/(?:intl-[a-z]{2}(?:-[a-z]{2})?\/)?track\/([A-Za-z0-9]{22})\/?$/i.exec(u.pathname)?.[1];
  if (!id) return null;
  return { id, url: 'https://open.spotify.com/track/' + id };
}
export function isWishMessage(text, settings) {
  if (!settings.musicWishEnabled || !settings.chatCommands || !settings.chatEnabled) return false;
  const match = /^(\S+)\s+([^\s]+)$/u.exec(String(text ?? '').trim());
  return Boolean(match && match[1].toLowerCase() === settings.musicWishCommand && parseSpotifyTrack(match[2]));
}

export async function makePair() {
  return serial(async () => {
    const token = crypto.randomBytes(32).toString('hex');
    await db.set(PAIR, { hash: sha(token) });
    await db.delete(CURRENT);
    return token;
  });
}
export async function revokePair() { return serial(async () => { await db.delete(PAIR); await db.delete(CURRENT); }); }
export const paired = async () => Boolean((await db.get(PAIR))?.hash);
export async function validPair(token) {
  const pair = await db.get(PAIR);
  return Boolean(pair?.hash && typeof token === 'string' && TOKEN.test(token) && safeEqual(pair.hash, sha(token)));
}

/** Nur der lokale Helfer mit dem widerrufbaren, dedizierten Schlüssel darf Titel senden. */
export async function publishTrack(token, input, now = Date.now()) {
  return serial(async () => {
    if (!(await validPair(token))) return { status: 401, error: 'Keine gültige Kopplung' };
    if (!input || typeof input.playing !== 'boolean' || typeof input.title !== 'string' || typeof input.artist !== 'string') return { status: 400, error: 'Ungültige Titeldaten' };
    const title = clean(input.title, 150), artist = clean(input.artist, 120);
    const playing = input.playing && Boolean(title);
    const state = { title: playing ? title : '', artist: playing ? artist : '', playing, at: now };
    await db.set(CURRENT, state);
    return { status: 200, ok: true };
  });
}
export async function currentTrack(now = Date.now()) {
  const state = await db.get(CURRENT);
  if (!state || !Number.isFinite(state.at) || now < state.at || now - state.at > TRACK_TTL) return { connected: false, playing: false, title: '', artist: '' };
  return { connected: true, playing: state.playing === true, title: clean(state.title, 150), artist: clean(state.artist, 120) };
}
export async function songReply() {
  const s = await currentTrack();
  return s.playing ? `🎵 Gerade läuft: ${s.title}${s.artist ? ' – ' + s.artist : ''}` : '🎵 Gerade läuft kein Titel oder die Musik-Anzeige ist nicht verbunden.';
}
export async function listWishes() {
  const keys = await db.list(WISH_PREFIX);
  return (await Promise.all(keys.map(k => db.get(k)))).filter(Boolean).sort((a,b) => a.at - b.at);
}
export async function wishReply(e, args, settings, now = Date.now()) {
  const song = parseSpotifyTrack(args);
  if (!song) return `🎵 Bitte einen direkten Spotify-Tracklink verwenden: ${settings.musicWishCommand} <Link>`;
  if (!/^\d{1,20}$/.test(String(e.chatter_user_id ?? ''))) return null;
  return serial(async () => {
    const who = String(e.chatter_user_id), name = clean(e.chatter_user_name, 40);
    const entries = await listWishes();
    if (entries.length >= MAX_WISHES) return '🎵 Die Wunschliste ist voll. Der Dorfrat schaut sie zuerst durch.';
    if (entries.some(x => x.id === song.id)) return '🎵 Dieser Titel steht schon auf der Wunschliste.';
    if (entries.filter(x => x.who === who && ['offen','angenommen'].includes(x.status)).length >= MAX_OPEN_PER_USER) return `🎵 Du hast schon ${MAX_OPEN_PER_USER} offene Musikwünsche.`;
    const entry = { ...song, who, name, at: now, status: 'offen' };
    if (!(await db.setIfNew(WISH_PREFIX + song.id, entry))) return '🎵 Dieser Titel steht schon auf der Wunschliste.';
    return `🎵 Musikwunsch von ${name || 'dir'} wurde aufgenommen. Marcel entscheidet, ob er gespielt wird.`;
  });
}
export async function setWishStatus(id, status, expected) {
  if (!TRACK_ID.test(String(id)) || !WISH_STATUS.includes(status)) return false;
  return serial(async () => {
    const entry = await db.get(WISH_PREFIX + id);
    if (!entry || (expected !== undefined && entry.status !== expected)) return false;
    await db.set(WISH_PREFIX + id, { ...entry, status });
    return true;
  });
}
export async function removeWish(id) {
  if (!TRACK_ID.test(String(id))) return false;
  return serial(async () => {
    if (!(await db.get(WISH_PREFIX + id))) return false;
    await db.delete(WISH_PREFIX + id);
    return true;
  });
}
