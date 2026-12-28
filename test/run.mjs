// Ende-zu-Ende-Test der Functions mit simulierter Twitch-API und Dateispeicher.  npm test
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Feste Uhr: Die Geburtstags-Ziehung hat feste Standardzeiten (Punkte ab 23.11., Tickets ab 30.11., Mitternachts-Los 29.11.).
// Ohne feste Uhr wäre der Test nur vor dem 30.11. grün. Die Uhr startet am 25.11.2026 und läuft danach normal weiter.
{
  const RealDate = Date, shift = RealDate.parse('2026-11-25T12:00:00Z') - RealDate.now();
  globalThis.Date = class extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(RealDate.now() + shift); }
    static now() { return RealDate.now() + shift; }
  };
}

process.env.LOCAL_STORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'checkin-test-'));
Object.assign(process.env, {
  TWITCH_CLIENT_ID: 'cid', TWITCH_CLIENT_SECRET: 'csecret', EVENTSUB_SECRET: 'hooksecret1234',
  ADMIN_PASSWORD: 'geheim', SITE_URL: 'https://beispiel.netlify.app',
});

// ---- Twitch simulieren
const calls = [];
const rewards = []; // vom Mock angelegte Rewards
let shoutoutFails = false;
let discordFails = false; // simulierter Discord-Webhook antwortet mit einem Fehler
let modFails = false; // simulierter Twitch lehnt das Löschen ab (Berechtigung fehlt)
let deletedRewards = 0; // damit neue Reward-IDs nie mit gelöschten kollidieren
let clipsFail = false, channelsFail = false;
let whisperFails = false; // simuliertes Twitch lehnt Flüsternachrichten ab
let clips = [
  { id: 'LangClip', title: 'zu lang', duration: 55, creator_name: 'x' },
  { id: 'GutClip', title: 'Krasser Moment', duration: 14.2, creator_name: 'Fan' },
];
let clipDb = []; // Clips, die der simulierte Twitch einzeln (per id) herausgibt
let subs = []; // aktive Webhook-Subscriptions
const failSubTypes = new Set(); // Typen, deren Abo der simulierte Twitch mit 403 ablehnt
let wtMode = 'ok'; // so verhält sich der simulierte Watchtower: ok, slow (antwortet nicht) oder down
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url);
  const entry = { headers: init.headers, method: init.method || 'GET', path: u.pathname, query: Object.fromEntries(u.searchParams), body: init.body && !String(init.body).includes('=') ? JSON.parse(init.body) : init.body };
  calls.push(entry);
  const ok = (data, status = 200) => new Response(JSON.stringify(data), { status });
  if (u.hostname === 'watchtower.test') {
    if (wtMode === 'slow') return new Promise(() => {});
    if (wtMode === 'down') throw new TypeError('fetch failed');
    if (entry.headers?.authorization !== 'Bearer wt-geheim') return ok({ error: 'nein' }, 401);
    return wtMode === 'empty' ? ok({ summary: { scanned: 0, updated: 0, failed: 0 } }) : ok({});
  }
  if (u.hostname === 'discord.com') return discordFails ? ok({ message: 'kaputt' }, 500) : new Response(null, { status: 204 });
  if (u.host === 'id.twitch.tv') {
    if (u.pathname.endsWith('/validate')) return ok({ user_id: '999', login: 'streamerin' });
    return ok({ access_token: 'tok', refresh_token: 'ref', expires_in: 3600 });
  }
  if (u.pathname.endsWith('/whispers')) return whisperFails ? ok({ error: 'Forbidden', message: 'not allowed' }, 403) : new Response(null, { status: 204 });
  if (u.pathname.endsWith('/moderation/chat')) return modFails ? ok({ error: 'Forbidden' }, 403) : new Response(null, { status: 204 });
  if (u.pathname.endsWith('/moderation/bans')) return ok({ data: [{}] });
  if (u.pathname.endsWith('/chat/shoutouts')) return shoutoutFails ? ok({ error: 'cooldown' }, 429) : new Response(null, { status: 204 });
  if (u.pathname.endsWith('/helix/users')) return ok({ data: [{ id: entry.query.id ?? '777', login: entry.query.login ?? 'raiderin', display_name: 'RaiderIn', profile_image_url: 'https://img/a.png' }] });
  if (u.pathname.endsWith('/helix/channels') && channelsFail) return ok({ error: 'boom' }, 500);
  if (u.pathname.endsWith('/helix/streams')) return ok({ data: [{ started_at: new Date(Date.now() - 134 * 60_000).toISOString(), viewer_count: 12, game_name: 'Hades', title: 'Testtitel' }] });
  if (u.pathname.endsWith('/helix/clips') && entry.query.id) return ok({ data: clipDb.filter((c) => c.id === entry.query.id) });
  if (u.pathname.endsWith('/helix/clips') && clipsFail) return ok({ error: 'boom' }, 500);
  if (u.pathname.endsWith('/helix/channels')) return ok({ data: [{ broadcaster_name: 'RaiderIn', broadcaster_login: 'raiderin', game_name: 'Hades' }] });
  if (u.pathname.endsWith('/helix/clips')) return ok({ data: clips });
  if (u.pathname.endsWith('/chat/messages')) return ok({ data: [{ is_sent: true }] });
  if (u.pathname.endsWith('/custom_rewards') && entry.method === 'GET') return ok({ data: rewards });
  const cooldown = (r, b) => { if ('is_global_cooldown_enabled' in b) r.global_cooldown_setting = { is_enabled: b.is_global_cooldown_enabled, global_cooldown_seconds: b.global_cooldown_seconds ?? 0 }; return r; };
  if (u.pathname.endsWith('/custom_rewards') && entry.method === 'POST') {
    const r = cooldown({ id: 'reward' + (rewards.length + 1 + deletedRewards), title: entry.body.title, cost: entry.body.cost, is_enabled: entry.body.is_enabled ?? true }, entry.body);
    rewards.push(r);
    return ok({ data: [r] });
  }
  if (u.pathname.endsWith('/custom_rewards') && entry.method === 'PATCH') {
    const r = rewards.find((x) => x.id === entry.query.id); Object.assign(r, entry.body); cooldown(r, entry.body); return ok({ data: [r] });
  }
  if (u.pathname.endsWith('/custom_rewards') && entry.method === 'DELETE') {
    const i = rewards.findIndex((x) => x.id === entry.query.id); if (i >= 0) { rewards.splice(i, 1); deletedRewards++; } return new Response(null, { status: 204 });
  }
  if (u.pathname.endsWith('/redemptions')) return ok({ data: [{}] });
  if (u.pathname.endsWith('/eventsub/subscriptions')) {
    if (entry.method === 'GET') return ok({ data: entry.query.type ? subs.filter((x) => x.type === entry.query.type) : subs });
    if (entry.method === 'DELETE') { subs = subs.filter((x) => x.id !== entry.query.id); return ok({}); }
    if (failSubTypes.has(entry.body.type)) return ok({ error: 'Forbidden', status: 403, message: 'subscription missing proper authorization' }, 403);
    const same = (a, b) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
    if (subs.some((x) => x.type === entry.body.type && x.version === entry.body.version && same(x.condition, entry.body.condition))) return ok({ error: 'Conflict', status: 409, message: 'subscription already exists' }, 409);
    const sub = { id: 's' + (subs.length + 1) + calls.length, type: entry.body.type, version: entry.body.version, status: 'webhook_callback_verification_pending', condition: entry.body.condition, transport: entry.body.transport };
    subs.push(sub);
    return ok({ data: [sub] });
  }
  return ok({}, 404);
};

const { db } = await import('../netlify/lib/kern/store.mjs');
const webhook = (await import('../netlify/functions/twitch-webhook.mjs')).default;
const overlay = (await import('../netlify/functions/overlay.mjs')).default;
const admin = (await import('../netlify/functions/admin.mjs')).default;
const auth = (await import('../netlify/functions/auth.mjs')).default;
const sound = (await import('../netlify/functions/sound.mjs')).default;
const image = (await import('../netlify/functions/image.mjs')).default;
const board = (await import('../netlify/functions/soundboard.mjs')).default;
const { streamDay, handleCheckout, fmtDuration } = await import('../netlify/lib/zuschauer/checkin.mjs');
const { getSettings } = await import('../netlify/lib/kern/settings.mjs');
const { computeStreak, findRescue, parseLevels } = await import('../netlify/lib/zuschauer/streak.mjs');

const BASE = 'https://beispiel.netlify.app';
let n = 0;
const test = async (name, fn) => { await fn(); console.log('✓', name); n++; };

function signed(type, payload, { secret = process.env.EVENTSUB_SECRET, id = crypto.randomUUID() } = {}) {
  const raw = JSON.stringify(payload);
  const ts = new Date().toISOString();
  const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(id + ts + raw).digest('hex');
  return new Request(BASE + '/api/twitch-webhook', {
    method: 'POST', body: raw,
    headers: { 'twitch-eventsub-message-id': id, 'twitch-eventsub-message-timestamp': ts, 'twitch-eventsub-message-signature': sig, 'twitch-eventsub-message-type': type },
  });
}
const redemption = (id, userId, name, reward = 'reward1') => ({ event: { id, user_id: userId, user_name: name, reward: { id: reward, title: 'Check-in' } } });
const adminReq = (method, p, body, cookie) => new Request(BASE + '/api/admin/' + p, {
  method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined,
});
const chats = () => calls.filter((c) => c.path.endsWith('/chat/messages')).map((c) => c.body.message);

// ---- Admin-Zugang
let cookie;
await test('Admin: ohne Login 401, falsches Passwort 401, richtiges Passwort liefert Session', async () => {
  assert.equal((await admin(adminReq('GET', 'state'))).status, 401);
  assert.equal((await admin(adminReq('POST', 'login', { password: 'falsch' }))).status, 401);
  const res = await admin(adminReq('POST', 'login', { password: 'geheim' }));
  assert.equal(res.status, 200);
  cookie = res.headers.get('set-cookie').split(';')[0];
  assert.equal((await admin(adminReq('GET', 'state', null, cookie))).status, 200);
  assert.equal((await admin(adminReq('GET', 'state', null, cookie.slice(0, -3) + 'xxx'))).status, 401, 'manipulierte Session muss abgelehnt werden');
});

// Abspann und Chat-Befehle haben eigene Tests weiter unten; die älteren Tests rechnen ohne ihre zusätzlichen Webhooks
await admin(adminReq('PUT', 'settings', { creditsEnabled: false, chatCommands: false, chatStats: false }, cookie));

await test('Twitch verbinden: Login-Redirect und Callback speichern Tokens', async () => {
  assert.equal((await auth(new Request(BASE + '/api/auth/login'))).status, 401, 'ohne Admin-Session gesperrt');
  const login = await auth(new Request(BASE + '/api/auth/login', { headers: { cookie } }));
  assert.equal(login.status, 302);
  const location = new URL(login.headers.get('location'));
  assert.equal(location.searchParams.get('redirect_uri'), BASE + '/api/auth/callback');
  assert.match(location.searchParams.get('scope'), /user:write:chat/);
  assert.match(location.searchParams.get('scope'), /moderator:manage:shoutouts/);
  const stateCookie = login.headers.get('set-cookie').split(';')[0];
  const state = location.searchParams.get('state');

  const bad = await auth(new Request(`${BASE}/api/auth/callback?code=c&state=falsch`, { headers: { cookie: `${cookie}; ${stateCookie}` } }));
  assert.equal(bad.status, 400);
  const good = await auth(new Request(`${BASE}/api/auth/callback?code=c&state=${state}`, { headers: { cookie: `${cookie}; ${stateCookie}` } }));
  assert.equal(good.status, 302);
  assert.equal((await db.get('config/tokens')).login, 'streamerin');
});

await test('Setup legt beide Rewards an und abonniert je einen Webhook mit reward_id', async () => {
  const res = await admin(adminReq('POST', 'setup', {}, cookie));
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(await res.json(), { ok: true, reward: 'Check-in', checkout: 'Check-out', streak: 'Streak-Retter', soundboard: 0 });
  const created = calls.filter((c) => c.method === 'POST' && c.path.endsWith('/eventsub/subscriptions'));
  assert.deepEqual(created.map((c) => c.body.condition.reward_id).filter(Boolean).sort(), ['reward1', 'reward2', 'reward3']);
  const raidSub = created.find((c) => c.body.type === 'channel.raid');
  assert.deepEqual(raidSub.body.condition, { to_broadcaster_user_id: '999' }, 'Raid-Subscription für den eigenen Kanal');
  assert.ok(created.every((c) => c.body.transport.method === 'webhook' && c.body.transport.callback === BASE + '/api/twitch-webhook'));
  const state = await db.get('config/state');
  assert.equal(state.rewardId, 'reward1');
  assert.equal(state.checkoutRewardId, 'reward2');
  assert.equal(state.streakRewardId, 'reward3');
  // Zweites Einrichten legt nichts doppelt an und ersetzt die Subscriptions
  await admin(adminReq('POST', 'setup', {}, cookie));
  assert.equal(rewards.length, 3);
  assert.equal(subs.length, 4);
});

await test('Admin-Status warnt bei fehlender Shoutout-Berechtigung', async () => {
  assert.ok((await (await admin(adminReq('GET', 'state', null, cookie))).json()).missingScopes.includes('moderator:manage:shoutouts'), 'Tokens ohne scopes');
  await db.set('config/tokens', { ...(await db.get('config/tokens')), scopes: ['channel:read:redemptions', 'channel:manage:redemptions', 'user:write:chat', 'moderator:manage:shoutouts', 'moderator:read:followers', 'channel:read:subscriptions', 'bits:read', 'user:read:chat', 'user:bot', 'channel:bot', 'moderator:manage:chat_messages', 'moderator:manage:banned_users', 'user:manage:whispers'] });
  assert.deepEqual((await (await admin(adminReq('GET', 'state', null, cookie))).json()).missingScopes, []);
});

await test('Setup lehnt gleiche Namen für die Rewards ab', async () => {
  await admin(adminReq('PUT', 'settings', { checkoutRewardTitle: 'Check-in' }, cookie));
  assert.equal((await admin(adminReq('POST', 'setup', {}, cookie))).status, 400);
  await admin(adminReq('PUT', 'settings', { checkoutRewardTitle: 'Check-out', streakRewardTitle: 'Check-out' }, cookie));
  assert.equal((await admin(adminReq('POST', 'setup', {}, cookie))).status, 400);
  await admin(adminReq('PUT', 'settings', { streakRewardTitle: 'Streak-Retter' }, cookie));
});

// ---- Webhook
await test('Webhook: Verifizierung gibt Challenge zurück, falsche Signatur wird abgelehnt', async () => {
  const res = await webhook(signed('webhook_callback_verification', { challenge: 'abc123' }));
  assert.equal(await res.text(), 'abc123');
  assert.equal((await webhook(signed('notification', redemption('r0', '1', 'Max'), { secret: 'falsch' }))).status, 403);
  assert.equal((await db.get('user/1')), null);
});

await test('Check-in: zählt, schickt Chat, Overlay-Ereignis, schließt Einlösung ab', async () => {
  const before = calls.length;
  const res = await webhook(signed('notification', redemption('r1', '1', 'Max')));
  assert.equal(res.status, 204);
  const user = await db.get('user/1');
  assert.equal(user.count, 1);
  assert.deepEqual(chats(), ['✅ Max ist eingecheckt – du warst jetzt schon 1x dabei! 🎉']);
  const patch = calls.slice(before).find((c) => c.method === 'PATCH');
  assert.equal(patch.body.status, 'FULFILLED');
  assert.equal(patch.query.id, 'r1');
});

await test('Doppelte Zustellung derselben Einlösung wird ignoriert', async () => {
  const n0 = chats().length;
  await webhook(signed('notification', redemption('r1', '1', 'Max')));
  assert.equal(chats().length, n0);
  assert.equal((await db.get('user/1')).count, 1);
});

await test('Zweite Einlösung am selben Tag: Duplikat-Hinweis und Erstattung', async () => {
  const before = calls.length;
  await webhook(signed('notification', redemption('r2', '1', 'Max')));
  assert.equal((await db.get('user/1')).count, 1);
  assert.match(chats().at(-1), /schon eingecheckt/);
  assert.equal(calls.slice(before).find((c) => c.method === 'PATCH').body.status, 'CANCELED');
});

await test('Anderer Reward wird nicht gezählt', async () => {
  await webhook(signed('notification', redemption('r3', '2', 'Anna', 'anderer')));
  assert.equal(await db.get('user/2'), null);
});

await test('Gleichzeitige Einlösungen desselben Users zählen nur einmal', async () => {
  await Promise.all([1, 2, 3].map((i) => webhook(signed('notification', redemption('p' + i, '3', 'Zoe')))));
  assert.equal((await db.get('user/3')).count, 1);
});

await test('Besuch an späterem Tag erhöht den Zähler (Admin-Nachtrag + neuer Tag)', async () => {
  let res = await admin(adminReq('POST', 'users/1/days', { day: '2020-01-01' }, cookie));
  assert.equal((await res.json()).count, 2);
  res = await admin(adminReq('POST', 'users/1/days', { day: '2020-01-01' }, cookie));
  assert.equal((await res.json()).count, 2, 'derselbe Tag zählt nicht doppelt');
  assert.equal((await admin(adminReq('POST', 'users/1/days', { day: 'kaputt' }, cookie))).status, 400);
  // Simuliert "nächster Stream": Sperre für heute löschen, Tag verschieben
  const settings = await getSettings();
  await db.delete(`checked/${streamDay(settings)}/1`);
  const u = await db.get('user/1'); u.days = u.days.filter((d) => d !== streamDay(settings)); u.count = u.days.length; await db.set('user/1', u);
  await webhook(signed('notification', redemption('r4', '1', 'Max')));
  assert.equal((await db.get('user/1')).count, 2);
  assert.match(chats().at(-1), /2x dabei/);
});

const checkoutNotification = (id, userId, name) => signed('notification', redemption(id, userId, name, 'reward2'));
await test('Check-out: berechnet Dauer, speichert sie, Chat, Overlay, schließt Einlösung ab', async () => {
  // Max (Nutzer 1) ist heute eingecheckt; Check-in auf vor 134 Minuten zurückdatieren
  const u = await db.get('user/1');
  const day = Object.keys(u.sessions).sort().at(-1);
  assert.equal(u.sessions[day].out, null, 'Check-in legt eine offene Sitzung an');
  u.sessions[day].in = new Date(Date.now() - 134 * 60_000).toISOString();
  await db.set('user/1', u);

  const before = calls.length;
  assert.equal((await webhook(checkoutNotification('o1', '1', 'Max'))).status, 204);
  const after = await db.get('user/1');
  assert.equal(after.sessions[day].minutes, 134);
  assert.ok(after.sessions[day].out);
  assert.equal(chats().at(-1), '👋 Max geht – 2 Std 14 Min dabei gewesen. Bis zum nächsten Mal!');
  assert.equal(calls.slice(before).find((c) => c.method === 'PATCH').body.status, 'FULFILLED');
  assert.equal(after.count, u.count, 'Check-out verändert den Besuchszähler nicht');

  const ev = await (await overlay(new Request(BASE + '/api/overlay?since=event/000000000000000'))).json();
  assert.deepEqual(ev.events.at(-1), { type: 'checkout', user: 'Max', minutes: 134, count: after.count });
});

await test('Zweiter Check-out am selben Tag: Hinweis und Erstattung, Dauer bleibt', async () => {
  const before = calls.length;
  await webhook(checkoutNotification('o2', '1', 'Max'));
  assert.match(chats().at(-1), /schon ausgecheckt/);
  assert.equal(calls.slice(before).find((c) => c.method === 'PATCH').body.status, 'CANCELED');
  const day = Object.keys((await db.get('user/1')).sessions).sort().at(-1);
  assert.equal((await db.get('user/1')).sessions[day].minutes, 134);
});

await test('Check-out ohne Check-in: Hinweis und Erstattung, kein Nutzer wird angelegt', async () => {
  const before = calls.length;
  await webhook(checkoutNotification('o3', '77', 'Neuling'));
  assert.match(chats().at(-1), /nicht eingecheckt/);
  assert.equal(calls.slice(before).find((c) => c.method === 'PATCH').body.status, 'CANCELED');
  assert.equal(await db.get('user/77'), null);
});

await test('Gleichzeitige Check-outs zählen nur einmal', async () => {
  await webhook(signed('notification', redemption('c1', '5', 'Eva')));
  const u = await db.get('user/5'); const day = Object.keys(u.sessions)[0];
  u.sessions[day].in = new Date(Date.now() - 30 * 60_000).toISOString(); await db.set('user/5', u);
  const n0 = chats().filter((c) => c.includes('Eva geht')).length;
  await Promise.all([1, 2, 3].map((i) => webhook(checkoutNotification('co' + i, '5', 'Eva'))));
  assert.equal(chats().filter((c) => c.includes('Eva geht')).length - n0, 1);
  assert.equal((await db.get('user/5')).sessions[day].minutes, 30);
});

await test('Check-out nach Tageswechsel findet die offene Sitzung der letzten 24 Stunden', async () => {
  await webhook(signed('notification', redemption('d1', '6', 'Nacht')));
  const u = await db.get('user/6'); const day = Object.keys(u.sessions)[0];
  u.sessions[day].in = new Date(Date.now() - 7 * 3_600_000).toISOString(); await db.set('user/6', u); // 7 Std her
  const r = await handleCheckout({ id: 'x', user_id: '6', user_name: 'Nacht', reward: { id: 'reward2' } }, await getSettings());
  assert.equal(r.minutes, 420);
  assert.equal(fmtDuration(420), '7 Std');
  assert.equal(fmtDuration(0), '0 Min');
  assert.equal(fmtDuration(61), '1 Std 1 Min');
  // Sitzungen, die älter als 24 Stunden sind, zählen nicht mehr
  await webhook(signed('notification', redemption('d2', '8', 'Alt')));
  const old = await db.get('user/8'); const oday = Object.keys(old.sessions)[0];
  old.sessions[oday].in = new Date(Date.now() - 30 * 3_600_000).toISOString(); await db.set('user/8', old);
  assert.equal((await handleCheckout({ id: 'y', user_id: '8', user_name: 'Alt', reward: { id: 'reward2' } }, await getSettings())).ok, false);
});

await test('Check-out für einen Check-in von vor dem Update (ohne Sitzung): Zeit kommt aus "zuletzt"', async () => {
  const settings = await getSettings();
  const day = streamDay(settings);
  // Alter Datensatz: Besuchstag und "zuletzt" vorhanden, aber keine sessions
  const ninety = new Date(Date.now() - 90 * 60_000).toISOString();
  await db.set('user/90', { name: 'Altbestand', count: 1, first: ninety, last: ninety, days: [day] });
  await db.set(`checked/${day}/90`, 1);
  const before = calls.length;
  await webhook(checkoutNotification('l1', '90', 'Altbestand'));
  const u = await db.get('user/90');
  assert.equal(u.sessions[day].minutes, 90);
  assert.equal(chats().at(-1), '👋 Altbestand geht – 1 Std 30 Min dabei gewesen. Bis zum nächsten Mal!');
  assert.equal(calls.slice(before).find((c) => c.method === 'PATCH').body.status, 'FULFILLED');
  // Zweiter Check-out: schon ausgecheckt
  await webhook(checkoutNotification('l2', '90', 'Altbestand'));
  assert.match(chats().at(-1), /schon ausgecheckt/);

  // Letzter Check-in länger als 24 Stunden her: gilt nicht als eingecheckt
  const old = new Date(Date.now() - 30 * 3_600_000).toISOString();
  await db.set('user/91', { name: 'Gestern', count: 1, first: old, last: old, days: [streamDay(settings, new Date(old))] });
  await webhook(checkoutNotification('l3', '91', 'Gestern'));
  assert.match(chats().at(-1), /nicht eingecheckt/);
  assert.equal((await db.get('user/91')).sessions, undefined);
});

await test('Overlay: erster Abruf ohne Altlasten, danach nur neue Ereignisse', async () => {
  const first = await (await overlay(new Request(BASE + '/api/overlay'))).json();
  assert.deepEqual(first.events, []);
  await admin(adminReq('POST', 'test', { user: 'Tester', count: 5 }, cookie));
  const next = await (await overlay(new Request(BASE + '/api/overlay?since=' + encodeURIComponent(first.cursor)))).json();
  assert.deepEqual(next.events, [{ type: 'checkin', user: 'Tester', count: 5 }]);
  const again = await (await overlay(new Request(BASE + '/api/overlay?since=' + encodeURIComponent(next.cursor)))).json();
  assert.deepEqual(again.events, []);
  assert.equal((await db.get('user/Tester')), null, 'Test verändert keine Zähler');
});

await test('Einstellungen werden bereinigt und gespeichert', async () => {
  const res = await admin(adminReq('PUT', 'settings', { chatTemplate: 'Hi {user} #{count}', volume: 7, duration: 1, timezone: 'Quatsch/Zone', evil: 'x' }, cookie));
  const s = await res.json();
  assert.equal(s.chatTemplate, 'Hi {user} #{count}');
  assert.equal(s.volume, 1);
  assert.equal(s.duration, 2000);
  assert.equal(s.timezone, 'Europe/Berlin');
  assert.equal(s.evil, undefined);
  assert.equal(s.checkoutRewardCost, 1);
  const co = await (await admin(adminReq('PUT', 'settings', { checkoutEnabled: false, checkoutRewardCost: 5, checkoutTemplate: 'Tschüss {user}, {duration}!' }, cookie))).json();
  assert.deepEqual([co.checkoutEnabled, co.checkoutRewardCost, co.checkoutTemplate], [false, 5, 'Tschüss {user}, {duration}!']);
  await admin(adminReq('PUT', 'settings', { checkoutEnabled: true, checkoutRewardCost: 1 }, cookie));
});

await test('Eigener Ton: Upload, Auslieferung ans Overlay, Zurücksetzen, Schutz vor falschen Dateien', async () => {
  const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(2000, 7)]);
  const upload = (cookieHeader, data, name = 'ding.mp3') => admin(adminReq('POST', 'sound', { name, data: data.toString('base64') }, cookieHeader));

  assert.equal((await upload(undefined, mp3)).status, 401, 'ohne Login gesperrt');
  assert.equal((await upload(cookie, Buffer.from('<html>kein Audio</html>'))).status, 400, 'Nicht-Audio abgelehnt');
  assert.equal((await upload(cookie, Buffer.alloc(0))).status, 400, 'leere Datei abgelehnt');
  assert.equal((await upload(cookie, Buffer.concat([Buffer.from('ID3'), Buffer.alloc(1_600_000)]))).status, 413, 'zu große Datei abgelehnt');
  assert.equal((await db.get('sound/data')), null, 'abgelehnte Dateien werden nicht gespeichert');

  const ok = await upload(cookie, mp3, '<b>ding</b>.mp3');
  assert.equal(ok.status, 200);
  const settings = await ok.json();
  assert.equal(settings.soundName, 'bding/b.mp3', 'spitze Klammern im Namen entfernt');
  assert.ok(settings.soundVersion);

  const poll = await (await overlay(new Request(BASE + '/api/overlay'))).json();
  assert.equal(poll.sound, `/api/sound?v=${settings.soundVersion}`);
  const served = await sound(new Request(BASE + poll.sound));
  assert.equal(served.headers.get('content-type'), 'audio/mpeg');
  assert.match(served.headers.get('cache-control'), /immutable/);
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), mp3);

  const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(100)]);
  assert.equal((await (await upload(cookie, wav, 'x.wav')).json()).soundName, 'x.wav', 'zweiter Upload ersetzt den ersten');
  assert.equal((await sound(new Request(BASE + '/api/sound'))).headers.get('content-type'), 'audio/wav');

  const afterSave = await (await admin(adminReq('PUT', 'settings', { volume: 0.3 }, cookie))).json();
  assert.equal(afterSave.soundName, 'x.wav', 'Einstellungen speichern lässt den Ton unberührt');

  const reset = await (await admin(adminReq('DELETE', 'sound', null, cookie))).json();
  assert.equal(reset.soundName, null);
  assert.equal((await (await overlay(new Request(BASE + '/api/overlay'))).json()).sound, null);
  assert.equal((await sound(new Request(BASE + '/api/sound'))).status, 404);
});

await test('Rangliste, Entfernen eines Besuchs, CSV-Export, Löschen', async () => {
  const users = await (await admin(adminReq('GET', 'users', null, cookie))).json();
  assert.equal(users[0].name, 'Max');
  const csv = await (await admin(adminReq('GET', 'export.csv', null, cookie))).text();
  assert.match(csv, /^datum,user,besuch_nr,checkin,checkout,minuten\n/);
  assert.match(csv, /2020-01-01,"Max",1,,,/);
  assert.match(csv, /"Max",2,[^,]+,[^,]+,134/);
  let res = await admin(adminReq('DELETE', 'users/1/days/2020-01-01', null, cookie));
  assert.equal((await res.json()).count, 1);
  res = await admin(adminReq('DELETE', 'users/3', null, cookie));
  assert.equal((await res.json()).ok, true);
  assert.equal(await db.get('user/3'), null);
});

await test('Schreibende Admin-Aufrufe ohne JSON werden abgelehnt', async () => {
  const res = await admin(new Request(BASE + '/api/admin/settings', { method: 'PUT', headers: { cookie }, body: 'volume=0' }));
  assert.equal(res.status, 415);
});

// ---- Töne pro Alert
await test('Töne pro Alert: Upload je Platz, Auslieferung, Overlay-Liste, Zurücksetzen, ungültiger Platz', async () => {
  const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.from([36, 0, 0, 0]), Buffer.from('WAVE'), Buffer.alloc(40)]);
  const up = (slot, name) => admin(adminReq('POST', 'sound', { slot, name, data: wav.toString('base64') }, cookie));
  assert.equal((await up('quatsch', 'x.wav')).status, 400);
  const r = await (await up('follow', 'follow.wav')).json();
  assert.equal(r.sounds.follow.name, 'follow.wav');
  assert.equal(r.soundName, null, 'der Check-in-Ton bleibt unberührt');
  await up('raid', 'horn.wav');
  const poll = await (await overlay(new Request(BASE + '/api/overlay'))).json();
  assert.deepEqual(Object.keys(poll.sounds).sort(), ['follow', 'raid']);
  assert.match(poll.sounds.follow, /^\/api\/sound\?slot=follow&v=\d+$/);
  assert.equal(poll.sound, null);
  const served = await sound(new Request(BASE + poll.sounds.raid));
  assert.equal(served.headers.get('content-type'), 'audio/wav');
  assert.equal((await sound(new Request(BASE + '/api/sound?slot=cheer'))).status, 404, 'nichts hinterlegt');
  assert.equal((await sound(new Request(BASE + '/api/sound?slot=quatsch'))).status, 404);
  assert.equal((await admin(adminReq('PUT', 'settings', { volume: 0.5 }, cookie)).then((x) => x.json())).sounds.follow.name, 'follow.wav', 'Einstellungen speichern lässt die Töne unberührt');
  const del = await (await admin(adminReq('DELETE', 'sound', { slot: 'follow' }, cookie))).json();
  assert.equal(del.sounds.follow, undefined);
  assert.equal(del.sounds.raid.name, 'horn.wav');
  assert.equal((await sound(new Request(BASE + '/api/sound?slot=follow'))).status, 404);
  await admin(adminReq('DELETE', 'sound', { slot: 'raid' }, cookie));
  assert.deepEqual((await (await overlay(new Request(BASE + '/api/overlay'))).json()).sounds, {});
});

// ---- Raids
const eventsSince = async (cur) => (await (await overlay(new Request(BASE + '/api/overlay?since=' + encodeURIComponent(cur)))).json()).events;
const cursor = async () => (await (await overlay(new Request(BASE + '/api/overlay'))).json()).cursor;
const raidEvent = (viewers = 42) => ({ subscription: { type: 'channel.raid' }, event: { from_broadcaster_user_id: '777', from_broadcaster_user_name: 'raiderin', to_broadcaster_user_id: '999', viewers } });
await test('Raid: Chat, Shoutout und Overlay-Karte mit passendem Clip', async () => {
  const cur = (await (await overlay(new Request(BASE + '/api/overlay'))).json()).cursor;
  const before = calls.length;
  const res = await webhook(signed('notification', raidEvent(42), { id: 'raid-msg-1' }));
  assert.equal(res.status, 204);
  const mine = calls.slice(before);
  assert.ok(mine.some((c) => c.path.endsWith('/chat/shoutouts') && c.query.to_broadcaster_id === '777' && c.query.from_broadcaster_id === '999' && c.query.moderator_id === '999'), 'Shoutout');
  assert.ok(chats().at(-1).includes('RaiderIn') && chats().at(-1).includes('42') && chats().at(-1).includes('Hades') && chats().at(-1).includes('twitch.tv/raiderin'), chats().at(-1));
  const { events } = await (await overlay(new Request(BASE + '/api/overlay?since=' + encodeURIComponent(cur)))).json();
  const raid = events.find((e) => e.type === 'raid');
  assert.equal(raid.raider, 'RaiderIn');
  assert.equal(raid.viewers, 42);
  assert.equal(raid.game, 'Hades');
  assert.equal(raid.clip.id, 'GutClip', 'zu langer Clip wird ausgelassen');
  assert.equal(raid.clip.duration, 15);
});

await test('Raid ohne Clip: leere Liste, nur zu lange Clips, Fehler bei Clips oder Kanal-Abfrage – Karte, Chat und Shoutout kommen trotzdem', async () => {
  const saveClips = clips;
  const cases = [
    ['keine Clips', () => { clips = []; }],
    ['nur zu lange Clips', () => { clips = [{ id: 'a', title: 'x', duration: 59, creator_name: 'y' }]; }],
    ['Clip-Abfrage schlägt fehl', () => { clips = saveClips; clipsFail = true; }],
    ['Kanal-Abfrage schlägt fehl', () => { clips = []; clipsFail = false; channelsFail = true; }],
  ];
  let i = 0;
  for (const [label, setup] of cases) {
    clipsFail = false; channelsFail = false; setup();
    const cur = await cursor(); const n = chats().length; const before = calls.length;
    assert.equal((await webhook(signed('notification', raidEvent(30), { id: 'noclip-' + i++ }))).status, 204, label);
    const raid = (await eventsSince(cur)).find((e) => e.type === 'raid');
    assert.ok(raid, label + ': Overlay-Karte fehlt');
    assert.equal(raid.clip, null, label);
    assert.equal(raid.viewers, 30, label);
    assert.equal(chats().length, n + 1, label + ': Chatnachricht fehlt');
    assert.ok(calls.slice(before).some((c) => c.path.endsWith('/chat/shoutouts')), label + ': Shoutout fehlt');
  }
  clipsFail = false; channelsFail = false; clips = saveClips;
});

await test('Raid: Wiederholte Zustellung wird nur einmal verarbeitet', async () => {
  const n = chats().length;
  await webhook(signed('notification', raidEvent(42), { id: 'raid-msg-1' }));
  assert.equal(chats().length, n);
});

await test('Raid: Shoutout-Fehler (Cooldown) stoppt den Rest nicht', async () => {
  shoutoutFails = true;
  const n = chats().length;
  assert.equal((await webhook(signed('notification', raidEvent(5), { id: 'raid-msg-2' }))).status, 204);
  assert.equal(chats().length, n + 1);
  shoutoutFails = false;
});

await test('Raid: unter Mindestzahl, ausgeschaltet oder ohne Clip', async () => {
  await admin(adminReq('PUT', 'settings', { raidMinViewers: 10 }, cookie));
  const n = chats().length;
  await webhook(signed('notification', raidEvent(3), { id: 'raid-msg-3' }));
  assert.equal(chats().length, n, 'zu klein');
  await admin(adminReq('PUT', 'settings', { raidMinViewers: 1, raidEnabled: false }, cookie));
  await webhook(signed('notification', raidEvent(50), { id: 'raid-msg-4' }));
  assert.equal(chats().length, n, 'ausgeschaltet');
  await admin(adminReq('PUT', 'settings', { raidEnabled: true, raidClip: false, raidShoutout: false }, cookie));
  const cur = (await (await overlay(new Request(BASE + '/api/overlay'))).json()).cursor;
  const before = calls.length;
  await webhook(signed('notification', raidEvent(50), { id: 'raid-msg-5' }));
  assert.ok(!calls.slice(before).some((c) => c.path.endsWith('/clips') || c.path.endsWith('/chat/shoutouts')));
  const { events } = await (await overlay(new Request(BASE + '/api/overlay?since=' + encodeURIComponent(cur)))).json();
  assert.equal(events.find((e) => e.type === 'raid').clip, null);
  await admin(adminReq('PUT', 'settings', { raidClip: true, raidShoutout: true }, cookie));
});

await test('Raid-Test im Admin nutzt echte Kanaldaten, löst aber keinen Shoutout aus', async () => {
  const before = calls.length;
  const res = await admin(adminReq('POST', 'test', { target: 'raid', raider: 'RaiderIn', count: 9 }, cookie));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).clip, 'Krasser Moment');
  assert.ok(!calls.slice(before).some((c) => c.path.endsWith('/chat/shoutouts')));
  assert.equal((await admin(adminReq('POST', 'test', { target: 'raid-chat', raider: 'RaiderIn' }, cookie))).status, 200);
});

await test('Raid: zählt, wie oft der Kanal schon geraidet hat, im Chat und im Overlay', async () => {
  assert.equal((await db.get('raid/777')).count, 9, 'alle neun eingegangenen Raids zählen, auch zu kleine und bei ausgeschalteter Reaktion');
  const cur = await cursor();
  await webhook(signed('notification', raidEvent(20), { id: 'raid-count-1' }));
  assert.equal((await db.get('raid/777')).count, 10);
  assert.match(chats().at(-1), /schon zum 10\. Mal bei uns/);
  assert.equal((await eventsSince(cur)).find((e) => e.type === 'raid').raids, 10);
});

await test('Raid: Erster Raid heißt „zum ersten Mal“, Nachtragen im Admin und Test ändern keine Zähler', async () => {
  const { visitText } = await import('../netlify/lib/ereignisse/raid.mjs');
  assert.equal(visitText(1), 'zum ersten Mal bei uns');
  assert.equal((await admin(adminReq('POST', 'raids', { login: 'RaiderIn', count: 10 }, cookie))).status, 200);
  assert.equal((await db.get('raid/777')).count, 10);
  assert.equal((await admin(adminReq('POST', 'raids', { login: 'x', count: -1 }, cookie))).status, 400);
  const cur = await cursor();
  await admin(adminReq('POST', 'test', { target: 'raid', raider: 'RaiderIn' }, cookie));
  assert.equal((await db.get('raid/777')).count, 10);
  assert.equal((await eventsSince(cur)).find((e) => e.type === 'raid').raids, 11, 'Test zeigt den nächsten Stand');
  const list = await (await admin(adminReq('GET', 'raids', null, cookie))).json();
  assert.equal(list[0].count, 10);
});

await test('Raid-Gesamtstatistik: CSV inkl. Nachträgen, nur mit Login, keine Änderung der Zähler', async () => {
  await db.set('raid/export-only-test', { name: '=Nachtrag', count: 3, viewers: 0, first: null, last: null });
  try {
    const before = await db.get('raid/777');
    const res = await admin(adminReq('GET', 'raids/export', null, cookie));
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/csv/);
    assert.match(res.headers.get('content-disposition'), /stadtwache-raids-gesamt\.csv/);
    const csv = new TextDecoder('utf-8', { ignoreBOM: true }).decode(await res.arrayBuffer());
    assert.ok(csv.startsWith('\uFEFF"Kanal";'));
    assert.ok(csv.includes(`"${before.name}";${before.count};${before.viewers};`));
    assert.ok(csv.includes(`"'=Nachtrag";3;;"";"";"Nein"`));
    assert.deepEqual(await db.get('raid/777'), before);
    assert.equal((await admin(adminReq('GET', 'raids/export', null, ''))).status, 401);
  } finally { await db.delete('raid/export-only-test'); }
});

// ---- Schild-Texte, Bilder, Anzeigedauern
await test('Schild-Texte und Dauern: anpassbar, Nachricht darf leer sein, Raid-Karte bringt Texte mit', async () => {
  const saved = await (await admin(adminReq('PUT', 'settings', { followMessage: 'Schön, dass du da bist', subTitle: 'Neuer Held!', raidMessage: '', alertDuration: 99_999, raidDuration: 12000 }, cookie))).json();
  assert.equal(saved.followMessage, 'Schön, dass du da bist');
  assert.equal(saved.raidMessage, '', 'leere Nachricht wird gespeichert');
  assert.equal(saved.alertDuration, 30_000, 'Dauer wird begrenzt');
  const poll = await (await overlay(new Request(BASE + '/api/overlay'))).json();
  assert.equal(poll.alertDuration, 30_000); assert.equal(poll.raidDuration, 12_000);
  const cur = await cursor();
  await admin(adminReq('POST', 'test', { target: 'raid', raider: 'RaiderIn', count: 9 }, cookie));
  const raid = (await eventsSince(cur)).find((e) => e.type === 'raid');
  assert.deepEqual([raid.title, raid.message], ['Raid-Alarm!', '']);
  assert.match(raid.extra, /^zuletzt: Hades · \d+\. Mal bei uns$/);
  await admin(adminReq('PUT', 'settings', { followMessage: '', subTitle: 'Neues Abo!', raidMessage: 'Bringt {viewers} Leute mit!', alertDuration: 8000, raidDuration: 11000 }, cookie));
});

await test('Alert-Bilder: Upload je Platz mit Typprüfung, Auslieferung, Overlay-Liste, Zurücksetzen', async () => {
  const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(30)]);
  const up = (slot, buf, name = 'lama.gif') => admin(adminReq('POST', 'image', { slot, name, data: buf.toString('base64') }, cookie));
  assert.equal((await up('quatsch', gif)).status, 400);
  assert.equal((await up('follow', Buffer.from('<svg onload=alert(1)>'))).status, 400, 'nur echte Bilder');
  assert.equal((await up('follow', Buffer.alloc(3_100_000, 1))).status, 413);
  const r = await (await up('follow', gif, 'f<o>llow.gif')).json();
  assert.equal(r.images.follow.name, 'follow.gif');
  await up('raid', Buffer.concat([Buffer.from([0x89]), Buffer.from('PNG'), Buffer.alloc(20)]), 'raid.png');
  const poll = await (await overlay(new Request(BASE + '/api/overlay'))).json();
  assert.deepEqual(Object.keys(poll.images).sort(), ['follow', 'raid']);
  const served = await image(new Request(BASE + poll.images.follow));
  assert.equal(served.headers.get('content-type'), 'image/gif');
  assert.equal((await image(new Request(BASE + '/api/image?slot=cheer'))).status, 404);
  assert.equal((await admin(adminReq('PUT', 'settings', { volume: 0.5 }, cookie)).then((x) => x.json())).images.follow.name, 'follow.gif', 'Einstellungen speichern lässt Bilder unberührt');
  assert.equal((await (await admin(adminReq('DELETE', 'image', { slot: 'follow' }, cookie))).json()).images.follow, undefined);
  await admin(adminReq('DELETE', 'image', { slot: 'raid' }, cookie));
  assert.deepEqual((await (await overlay(new Request(BASE + '/api/overlay'))).json()).images, {});
});

// ---- Streak, Meilensteine, Streak-Retter
const D = (n) => `2030-01-${String(n).padStart(2, '0')}`; // Stream-Tag n im Januar 2030
const allDays = Array.from({ length: 12 }, (_, i) => D(i + 1));

await test('Streak: Schonfrist verzeiht einen verpassten Stream, zwei reißen sie, Rekord bleibt, heute zählt erst nach Ende', async () => {
  const run = (days, saved, today = D(12), grace = 1) => computeStreak({ days, saved }, allDays, today, grace);
  assert.deepEqual(run(allDays.slice(0, 5), [], D(5)), { current: 5, record: 5 });
  assert.deepEqual(run([D(1), D(2), D(3), D(5), D(6)], [], D(6)), { current: 5, record: 5 }, 'ein verpasster Stream wird verziehen, zählt aber nicht mit');
  assert.deepEqual(run([D(1), D(2), D(3), D(6), D(7)], [], D(7)), { current: 2, record: 3 }, 'zwei verpasste reißen, Rekord 3 bleibt');
  assert.deepEqual(run([D(1), D(2), D(3)], [], D(5)), { current: 3, record: 3 }, 'zwei verpasste seit D3 aber noch nicht gerissen: nur D4 ist vorbei');
  assert.deepEqual(run([D(1), D(2), D(3)], [], D(6)), { current: 0, record: 3 }, 'D4 und D5 verpasst');
  assert.deepEqual(run([D(1), D(2), D(3)], [], D(4)), { current: 3, record: 3 }, 'heute noch nicht eingecheckt ist kein Fehltag');
  assert.deepEqual(run([D(1), D(2), D(3), D(6), D(7)], [D(4), D(5)], D(7)), { current: 5, record: 5 }, 'gerettete Tage überbrücken');
  assert.deepEqual(run([D(1), D(3)], [], D(3), 0), { current: 1, record: 1 }, 'ohne Schonfrist reißt jeder verpasste Stream');
});

await test('Streak übernehmen: gilt bis zum Stand, danach zählen Besuche weiter und Fehltage reißen sie', async () => {
  const run = (days, streakImport, today, grace = 1) => computeStreak({ days, saved: [], streakImport }, allDays, today, grace);
  assert.deepEqual(run([D(6), D(7)], { count: 10, asOf: D(5) }, D(7)), { current: 12, record: 12 }, 'Import bis D5, dann zwei Besuche');
  assert.deepEqual(run([], { count: 10, asOf: D(7) }, D(7)), { current: 10, record: 10 }, 'Stand heute ohne weitere Besuche');
  assert.deepEqual(run([D(6)], { count: 10, asOf: D(5) }, D(9)), { current: 0, record: 11 }, 'zwei Fehltage reißen sie, Rekord bleibt');
  assert.deepEqual(run([D(1), D(2)], { count: 5, asOf: D(3) }, D(4)), { current: 5, record: 5 }, 'ersetzt die alte Zählung bis zum Stand');
  assert.deepEqual(run([D(1), D(2)], { count: 5, asOf: D(8) }, D(7)), { current: 0, record: 2 }, 'Stand in der Zukunft wird ignoriert');
  assert.deepEqual(run([D(6)], { count: 0, asOf: D(5) }, D(6)), { current: 1, record: 1 }, 'Streak 0 ändert nichts');
});

await test('Streak-Retter: findet nur die jüngste, rettbare Lücke', async () => {
  const f = (days, saved, today, max = 3) => findRescue({ days, saved }, allDays, today, 1, max);
  assert.deepEqual(f([D(1), D(2), D(3), D(6), D(7)], [], D(8)), { status: 'ok', days: [D(4), D(5)] });
  assert.equal(f([D(1), D(2), D(3), D(4)], [], D(5)).status, 'none', 'nichts verpasst');
  assert.equal(f([D(1), D(2), D(4)], [], D(5)).status, 'none', 'ein Stream ist verziehen, kein Retter nötig');
  assert.equal(f([D(1), D(7)], [], D(8)).status, 'toolong', 'fünf verpasste sind mehr als drei');
  assert.equal(f([D(1), D(2), D(3), D(6), D(7)], [D(4), D(5)], D(8)).status, 'none', 'schon gerettet');
  assert.deepEqual(parseLevels('10, 25;50 abc -3 25'), [10, 25, 50]);
});

await test('Meilenstein: bei der eingestellten Zahl eigene Karte und eigener Chattext, sonst normal', async () => {
  await admin(adminReq('PUT', 'settings', { milestoneLevels: '3,10' }, cookie));
  await db.set('user/40', { name: 'Treu', count: 2, first: '2030-01-01T10:00:00Z', last: '2030-01-02T10:00:00Z', days: ['2030-01-01', '2030-01-02'] });
  const cur = await cursor();
  await webhook(signed('notification', redemption('m1', '40', 'Treu')));
  const ev = (await eventsSince(cur)).find((e) => e.type === 'checkin');
  assert.equal(ev.milestone, true);
  assert.equal(ev.count, 3);
  assert.match(chats().at(-1), /🏆 Treu ist zum 3\. Mal dabei/);
  const cur2 = await cursor();
  await webhook(signed('notification', redemption('m2', '41', 'Neu')));
  assert.equal((await eventsSince(cur2)).find((e) => e.type === 'checkin').milestone, false);
  assert.match(chats().at(-1), /Hi Neu #1/);
  await admin(adminReq('PUT', 'settings', { milestoneEnabled: false }, cookie));
  await db.set('user/42', { name: 'Aus', count: 2, first: 'x', last: 'x', days: ['2030-01-01', '2030-01-02'] });
  const cur3 = await cursor();
  await webhook(signed('notification', redemption('m3', '42', 'Aus')));
  assert.equal((await eventsSince(cur3)).find((e) => e.type === 'checkin').milestone, false, 'ausgeschaltet');
  await admin(adminReq('PUT', 'settings', { milestoneEnabled: true }, cookie));
});

await test('Streak-Retter-Einlösung: rettet die Lücke einmalig, sonst Hinweis und Punkte zurück', async () => {
  // Stream-Tage 2031-03-01 bis -08, Person war an 1, 2, 3 und 8 da (4 bis 7 fehlen): zu lang für 3
  const sd = (n) => `2031-03-0${n}`;
  for (let n = 1; n <= 8; n++) await db.setIfNew(`streamday/${sd(n)}`, 1);
  await db.set('user/50', { name: 'Retter', count: 4, first: 'x', last: 'x', days: [sd(1), sd(2), sd(3), sd(8)] });
  const status = () => calls.filter((c) => c.path.endsWith('/redemptions')).at(-1).body.status;
  const day = (n) => new Date(`2031-03-0${n}T12:00:00+01:00`);
  const { handleRescue } = await import('../netlify/lib/zuschauer/checkin.mjs');
  const rd = (id) => ({ id, user_id: '50', user_name: 'Retter', reward: { id: 'reward3' } });

  let r = await handleRescue(rd('s1'), await getSettings(), day(9));
  assert.equal(r.ok, false);
  assert.equal(status(), 'CANCELED');
  assert.match(chats().at(-1), /zu lang oder zu lange her/);

  await db.set('user/50', { name: 'Retter', count: 4, first: 'x', last: 'x', days: [sd(1), sd(2), sd(3), sd(6), sd(7), sd(8)] }); // nur 4 und 5 fehlen
  const cur = await cursor();
  r = await handleRescue(rd('s2'), await getSettings(), day(9));
  assert.deepEqual([r.ok, r.saved], [true, 2]);
  assert.equal(status(), 'FULFILLED');
  assert.deepEqual((await db.get('user/50')).saved, [sd(4), sd(5)]);
  assert.match(chats().at(-1), /Retter rettet die Streak! 2 verpasste/);
  assert.equal((await eventsSince(cur)).find((e) => e.type === 'alert').kind, 'rescue');

  r = await handleRescue(rd('s3'), await getSettings(), day(9));
  assert.equal(r.ok, false, 'dieselbe Lücke nicht zweimal');
  assert.match(chats().at(-1), /nicht in Gefahr/);
  assert.equal(status(), 'CANCELED');
});

await test('Streak-Retter über den Webhook: nutzt die Reward-ID aus dem Setup', async () => {
  const before = calls.length;
  await db.set('user/51', { name: 'Neuling', count: 1, first: 'x', last: 'x', days: [D(1)] });
  assert.equal((await webhook(signed('notification', redemption('hook-s1', '51', 'Neuling', 'reward3')))).status, 204);
  assert.ok(calls.slice(before).some((c) => c.path.endsWith('/redemptions') && c.body.status === 'CANCELED'), 'nicht nötig: Punkte zurück');
  assert.equal(await db.get('seen/hook-s1') !== null, true);
});

await test('Admin: Streaks übernehmen für bekannte und neue Zuschauer, Prüfungen, wieder entfernen', async () => {
  const before = await (await admin(adminReq('GET', 'users', null, cookie))).json();
  const known = before[0];
  const post = (body) => admin(adminReq('POST', 'users/streaks', body, cookie));
  assert.equal((await post({ rows: [{ name: 'x', count: 1 }], asOf: '2999-01-01' })).status, 400, 'Stand in der Zukunft');
  assert.equal((await post({ rows: [] })).status, 400);
  const res = await (await post({ rows: [{ name: `@${known.name}`, count: 42 }, { name: 'neu_zuschauer', count: 7 }, { name: 'ungültig!', count: 3 }, { name: 'abc', count: -1 }, { name: 'abc', count: 1.5 }] })).json();
  assert.deepEqual(res.results.map((r) => r.ok), [true, true, false, false, false]);
  assert.equal(res.results[1].created, true, 'neuer Zuschauer wird angelegt');
  const after = await (await admin(adminReq('GET', 'users', null, cookie))).json();
  const a = after.find((u) => u.id === known.id);
  assert.equal(a.streak, 42); assert.ok(a.record >= 42); assert.equal(a.count, known.count, 'Besuche bleiben');
  assert.equal(after.find((u) => u.id === '777').streak, 7);
  assert.equal(after.length, before.length + 1);
  // wieder entfernen
  const off = await (await post({ rows: [{ name: known.name, count: 0 }, { name: 'neu_zuschauer', count: 0 }] })).json();
  assert.equal(off.results[0].ok, true);
  assert.equal(off.results[1].ok, true, 'wird auch gefunden, wenn der gespeicherte Anzeigename vom getippten Namen abweicht (über die Twitch-ID)');
  await db.delete('user/777');
  const clean = await (await admin(adminReq('GET', 'users', null, cookie))).json();
  assert.equal(clean.length, before.length);
  assert.equal(clean.find((u) => u.id === known.id).streak, before[0].streak, 'Streak wie vorher');
});

await test('Admin: Nutzerliste zeigt Streak und Rekord, Einstellungen bereinigen Meilenstein-Stufen', async () => {
  const users = await (await admin(adminReq('GET', 'users', null, cookie))).json();
  assert.ok(users.every((u) => Number.isInteger(u.streak) && Number.isInteger(u.record)));
  const saved = await (await admin(adminReq('PUT', 'settings', { milestoneLevels: '100, 5 ,abc, 5, 0, 50', streakGrace: 99 }, cookie))).json();
  assert.equal(saved.milestoneLevels, '5,50,100');
  assert.equal(saved.streakGrace, 5);
  await admin(adminReq('PUT', 'settings', { milestoneLevels: '10,25,50,100,250,500,1000', streakGrace: 1 }, cookie));
  const cur = await cursor();
  assert.equal((await admin(adminReq('POST', 'test', { target: 'milestone', user: 'T', count: 100 }, cookie))).status, 200);
  assert.equal((await eventsSince(cur)).find((e) => e.type === 'checkin').milestone, true);
});

// ---- Alerts
const alertEvent = (type, event) => ({ subscription: { type }, event: { user_name: 'Fan', ...event } });
let alertN = 0;
const sendAlert = async (type, event) => {
  const cur = await cursor();
  assert.equal((await webhook(signed('notification', alertEvent(type, event), { id: 'alert-' + alertN++ }))).status, 204);
  return (await eventsSince(cur)).filter((e) => e.type === 'alert');
};

await test('Alerts: standardmäßig aus, nichts im Overlay', async () => {
  assert.equal((await getSettings()).alertsEnabled, false);
  assert.deepEqual(await sendAlert('channel.follow', {}), []);
});

await test('Setup abonniert Alert-Events mit richtiger Version und Bedingung', async () => {
  await admin(adminReq('PUT', 'settings', { alertsEnabled: true }, cookie));
  assert.equal((await admin(adminReq('POST', 'setup', {}, cookie))).status, 200);
  const created = calls.filter((c) => c.method === 'POST' && c.path.endsWith('/eventsub/subscriptions')).slice(-6);
  const follow = created.find((c) => c.body.type === 'channel.follow');
  assert.equal(follow.body.version, '2');
  assert.deepEqual(follow.body.condition, { broadcaster_user_id: '999', moderator_user_id: '999' });
  for (const t of ['channel.subscribe', 'channel.subscription.message', 'channel.subscription.gift', 'channel.cheer']) {
    assert.deepEqual(created.find((c) => c.body.type === t).body.condition, { broadcaster_user_id: '999' }, t);
  }
  assert.equal(subs.length, 9);
});

await test('Alerts: Follow, Sub, Resub, Gift und Bits erzeugen die richtigen Karten', async () => {
  assert.deepEqual(await sendAlert('channel.follow', {}), [{ type: 'alert', kind: 'follow', user: 'Fan', title: 'Neuer Follower!', message: '' }]);
  const [sub] = await sendAlert('channel.subscribe', { tier: '1000', is_gift: false });
  assert.equal(sub.kind, 'sub'); assert.equal(sub.tier, 'Stufe 1');
  assert.deepEqual([sub.title, sub.message], ['Neues Abo!', 'Tier 1 (1 Monate)'], 'Schild-Texte wie im alten Meld-Alert');
  const [resub] = await sendAlert('channel.subscription.message', { tier: '2000', cumulative_months: 9, message: { text: 'Weiter so!' } });
  assert.deepEqual([resub.kind, resub.months, resub.tier, resub.extra, resub.message], ['resub', 9, 'Stufe 2', 'Weiter so!', 'Tier 2 (9 Monate)']);
  const [gift] = await sendAlert('channel.subscription.gift', { tier: '1000', total: 5, is_anonymous: true, user_name: null });
  assert.deepEqual([gift.kind, gift.total, gift.user, gift.message], ['gift', 5, 'Anonym', 'verschenkt 5 Sub(s)!']);
  const [cheer] = await sendAlert('channel.cheer', { bits: 250, message: 'Cheer250 hi' });
  assert.deepEqual([cheer.kind, cheer.bits, cheer.extra, cheer.message, cheer.title], ['cheer', 250, 'Cheer250 hi', '250 Bits', 'Neuer Cheer!']);
});

await test('Alerts: geschenkter Sub zählt nicht doppelt, Schalter und Mindest-Bits wirken, Wiederholung nur einmal', async () => {
  assert.deepEqual(await sendAlert('channel.subscribe', { tier: '1000', is_gift: true }), []);
  await admin(adminReq('PUT', 'settings', { alertCheerMin: 100, alertGift: false }, cookie));
  assert.deepEqual(await sendAlert('channel.cheer', { bits: 50 }), [], 'unter Mindestwert');
  assert.deepEqual(await sendAlert('channel.subscription.gift', { total: 2 }), [], 'Gift ausgeschaltet');
  const cur = await cursor();
  const dup = signed('notification', alertEvent('channel.follow', {}), { id: 'dup-1' });
  const dup2 = signed('notification', alertEvent('channel.follow', {}), { id: 'dup-1' });
  await webhook(dup); await webhook(dup2);
  assert.equal((await eventsSince(cur)).filter((e) => e.type === 'alert').length, 1);
  await admin(adminReq('PUT', 'settings', { alertCheerMin: 1, alertGift: true }, cookie));
});

await test('Alerts: Chat-Dank nur wenn eingeschaltet; Admin-Test erzeugt Karten', async () => {
  const n = chats().length;
  await sendAlert('channel.follow', {});
  assert.equal(chats().length, n);
  await admin(adminReq('PUT', 'settings', { alertChat: true }, cookie));
  await sendAlert('channel.subscription.gift', { total: 3, user_name: 'Gönner' });
  assert.match(chats().at(-1), /Gönner verschenkt 3 Sub/);
  await admin(adminReq('PUT', 'settings', { alertChat: false, alertsEnabled: false }, cookie));
  const cur = await cursor();
  assert.equal((await admin(adminReq('POST', 'test', { target: 'alert-cheer', user: 'Tester', count: 7 }, cookie))).status, 200);
  assert.equal((await admin(adminReq('POST', 'test', { target: 'alert-quatsch' }, cookie))).status, 400);
  const [card] = (await eventsSince(cur)).filter((e) => e.type === 'alert');
  assert.deepEqual([card.kind, card.user, card.bits], ['cheer', 'Tester', 70]);
});

// ---- Blobs-Token
await test('Speicher: Blobs-Client entsteht bei jedem Zugriff neu, ein abgelaufenes Token einer alten Umgebung schadet nicht', async () => {
  const { createBlobStore } = await import('../netlify/lib/kern/store.mjs');
  // Simuliert die Plattform: jeder neu angelegte Client bekommt das gerade gültige Token, ein früher angelegter läuft ab
  let currentToken = 'token-1'; let opened = 0; const data = new Map();
  const fakeOpen = () => {
    opened++; const token = currentToken;
    const check = () => { if (token !== currentToken) { const e = new Error('Netlify Blobs has generated an internal error (Failed to decode token: Token expired)'); e.status = 401; throw e; } };
    return {
      async get(k) { check(); return data.get(k) ?? null; },
      async setJSON(k, v, o = {}) { check(); if (o.onlyIfNew && data.has(k)) return { modified: false }; data.set(k, v); return { modified: true }; },
      async delete(k) { check(); data.delete(k); },
      list() { check(); const blobs = [...data.keys()].map((key) => ({ key })); return (async function* () { yield { blobs }; })(); },
    };
  };
  const store = createBlobStore('x', fakeOpen);
  await store.set('a/1', { n: 1 });
  currentToken = 'token-2'; // das Token der Umgebung läuft ab und wird erneuert
  assert.deepEqual(await store.get('a/1'), { n: 1 }, 'lesen mit neuem Token');
  assert.equal(await store.setIfNew('a/2', 1), true);
  currentToken = 'token-3';
  assert.deepEqual(await store.list('a/'), ['a/1', 'a/2']);
  await store.delete('a/1');
  assert.equal(await store.get('a/1'), null);
  assert.ok(opened >= 6, 'je Zugriff ein neuer Client: ' + opened);
});

// ---- Kanalpunkte-Soundboard
await test('Soundboard: Einträge anlegen, bereinigen und begrenzen, Namen müssen eindeutig sein', async () => {
  const add = (b) => admin(adminReq('POST', 'soundboard', b, cookie));
  assert.equal((await add({ cost: 100 })).status, 400, 'ohne Namen');
  const airhorn = await (await add({ title: '  Airhorn  ', cost: 99_999_999, cooldown: -5, volume: 7 })).json();
  assert.deepEqual([airhorn.title, airhorn.cost, airhorn.cooldown, airhorn.volume, airhorn.enabled, airhorn.soundVersion], ['Airhorn', 1_000_000, 0, 1, true, null]);
  assert.equal((await add({ title: 'Airhorn' })).status, 400, 'doppelter Name');
  const boo = await (await add({ title: 'Buh!', cost: 150, cooldown: 60, volume: 0.5 })).json();
  assert.deepEqual([boo.cost, boo.cooldown, boo.volume], [150, 60, 0.5]);
  assert.equal((await admin(adminReq('PUT', `soundboard/${boo.id}`, { title: 'Airhorn' }, cookie))).status, 400, 'Umbenennen auf vergebenen Namen');
  const ok = await (await admin(adminReq('PUT', `soundboard/${boo.id}`, { cost: 250, volume: 0.01 }, cookie))).json();
  assert.deepEqual([ok.cost, ok.volume], [250, 0.1], 'Lautstärke wird auf 0,1 angehoben');
  assert.equal((await admin(adminReq('PUT', 'soundboard/zzzzzzzz', { cost: 1 }, cookie))).status, 404);
  for (let i = 0; i < 18; i++) assert.equal((await add({ title: 'Füller ' + i })).status, 200);
  assert.equal((await add({ title: 'Einer zu viel' })).status, 400, 'Obergrenze 20');
  for (const e of (await (await admin(adminReq('GET', 'soundboard', null, cookie))).json()).filter((x) => x.title.startsWith('Füller'))) await admin(adminReq('DELETE', `soundboard/${e.id}`, {}, cookie));
  assert.equal((await (await admin(adminReq('GET', 'soundboard', null, cookie))).json()).length, 2);
});

await test('Soundboard: Upload mit Typprüfung, Auslieferung und Liste nur für aktive Töne', async () => {
  const list = await (await admin(adminReq('GET', 'soundboard', null, cookie))).json();
  const [air, boo] = [list.find((e) => e.title === 'Airhorn'), list.find((e) => e.title === 'Buh!')];
  const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.from([36, 0, 0, 0]), Buffer.from('WAVE'), Buffer.alloc(40)]);
  const up = (id, buf, name = 'horn.wav') => admin(adminReq('POST', `soundboard/${id}/sound`, { name, data: buf.toString('base64') }, cookie));
  assert.equal((await up(air.id, Buffer.from('<html>böse</html>'))).status, 400, 'nur Audio');
  assert.equal((await up(air.id, Buffer.alloc(1_600_000, 1))).status, 413);
  const r = await (await up(air.id, wav, 'h<o>rn.wav')).json();
  assert.equal(r.soundName, 'horn.wav');
  assert.ok(r.soundVersion);
  assert.deepEqual(await (await board(new Request(BASE + '/api/soundboard'))).json(), { [air.id]: `/api/soundboard?id=${air.id}&v=${r.soundVersion}` }, 'Buh! hat noch keinen Ton');
  const served = await board(new Request(BASE + `/api/soundboard?id=${air.id}&v=1`));
  assert.equal(served.headers.get('content-type'), 'audio/wav');
  assert.equal((await board(new Request(BASE + `/api/soundboard?id=${boo.id}`))).status, 404);
  assert.equal((await board(new Request(BASE + '/api/soundboard?id=../../x'))).status, 404);
});

await test('Soundboard: Einrichten legt Rewards mit Abklingzeit an und abonniert nur Einträge mit Ton', async () => {
  const list = await (await admin(adminReq('GET', 'soundboard', null, cookie))).json();
  const air = list.find((e) => e.title === 'Airhorn');
  await admin(adminReq('PUT', `soundboard/${air.id}`, { cost: 300, cooldown: 120 }, cookie));
  const res = await admin(adminReq('POST', 'setup', {}, cookie));
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal((await res.json()).soundboard, 1);
  const reward = rewards.find((r) => r.title === 'Airhorn');
  assert.deepEqual([reward.cost, reward.is_enabled, reward.global_cooldown_setting], [300, true, { is_enabled: true, global_cooldown_seconds: 120 }]);
  assert.equal(rewards.find((r) => r.title === 'Buh!'), undefined, 'ohne Ton wird nichts angelegt');
  const saved = (await (await admin(adminReq('GET', 'soundboard', null, cookie))).json()).find((e) => e.id === air.id);
  assert.equal(saved.rewardId, reward.id);
  assert.ok(subs.some((x) => x.condition.reward_id === reward.id), 'Webhook für den Reward');
  assert.equal(subs.filter((x) => x.condition.reward_id).length, 4, 'Check-in, Check-out, Streak-Retter und Airhorn');
  const state = await (await admin(adminReq('GET', 'state', null, cookie))).json();
  assert.ok(state.subscription !== 'unvollständig – bitte neu einrichten', 'Status zählt den Soundboard-Webhook mit');
  const sameTitle = await (await admin(adminReq('POST', 'soundboard', { title: 'Check-in' }, cookie))).json();
  assert.equal((await admin(adminReq('POST', 'setup', {}, cookie))).status, 400, 'Name wie ein anderer Reward');
  await admin(adminReq('DELETE', `soundboard/${sameTitle.id}`, {}, cookie));
});

await test('Soundboard: Einlösung spielt den Sound im Overlay, schließt ab und schreibt nur auf Wunsch in den Chat', async () => {
  const air = (await (await admin(adminReq('GET', 'soundboard', null, cookie))).json()).find((e) => e.title === 'Airhorn');
  const status = () => calls.filter((c) => c.path.endsWith('/redemptions')).at(-1).body.status;
  const cur = await cursor(); const n = chats().length;
  assert.equal((await webhook(signed('notification', redemption('sb1', '7', 'Hörer', air.rewardId)))).status, 204);
  const ev = (await eventsSince(cur)).find((e) => e.type === 'sound');
  assert.deepEqual([ev.id, ev.user, ev.title, ev.volume], [air.id, 'Hörer', 'Airhorn', 1]);
  assert.match(ev.src, new RegExp(`^/api/soundboard\\?id=${air.id}&v=\\d+$`));
  assert.equal(status(), 'FULFILLED');
  assert.equal(chats().length, n, 'Chat ist aus');
  await admin(adminReq('PUT', 'settings', { soundboardChat: true, soundboardTemplate: '🔊 {user} spielt „{title}“' }, cookie));
  await webhook(signed('notification', redemption('sb2', '7', 'Hörer', air.rewardId)));
  assert.equal(chats().at(-1), '🔊 Hörer spielt „Airhorn“');
  await admin(adminReq('PUT', 'settings', { soundboardChat: false }, cookie));
  assert.equal(await db.get('user/7'), null, 'ein Soundboard-Reward zählt nicht als Check-in');
  await webhook(signed('notification', redemption('sb3', '7', 'Hörer', 'rewardFremd')));
  assert.equal((await eventsSince(cur)).filter((e) => e.type === 'sound').length, 2, 'fremder Reward wird ignoriert');
});

await test('Soundboard: ausgeschalteter Eintrag wird in Twitch deaktiviert, Einlösung bekommt Punkte zurück; Test im Admin; Löschen räumt auf', async () => {
  const air = (await (await admin(adminReq('GET', 'soundboard', null, cookie))).json()).find((e) => e.title === 'Airhorn');
  const cur = await cursor();
  assert.equal((await admin(adminReq('POST', 'test', { target: 'soundboard', id: air.id, user: 'Tester' }, cookie))).status, 200);
  assert.equal((await eventsSince(cur)).find((e) => e.type === 'sound').user, 'Tester');
  await admin(adminReq('PUT', `soundboard/${air.id}`, { enabled: false }, cookie));
  await admin(adminReq('POST', 'setup', {}, cookie));
  assert.equal(rewards.find((r) => r.id === air.rewardId).is_enabled, false, 'in Twitch ausgeschaltet');
  assert.deepEqual(await (await board(new Request(BASE + '/api/soundboard'))).json(), {}, 'nicht mehr in der Overlay-Liste');
  const n = (await eventsSince(cur)).filter((e) => e.type === 'sound').length;
  await webhook(signed('notification', redemption('sb4', '7', 'Hörer', air.rewardId)));
  assert.equal(calls.filter((c) => c.path.endsWith('/redemptions')).at(-1).body.status, 'CANCELED');
  assert.equal((await eventsSince(cur)).filter((e) => e.type === 'sound').length, n, 'kein Sound');
  const before = calls.length;
  assert.equal((await (await admin(adminReq('DELETE', `soundboard/${air.id}`, {}, cookie))).json()).ok, true);
  assert.ok(calls.slice(before).some((c) => c.method === 'DELETE' && c.path.endsWith('/custom_rewards') && c.query.id === air.rewardId), 'Reward in Twitch gelöscht');
  assert.equal(await db.get(`soundboard/${air.id}`), null);
  assert.equal((await board(new Request(BASE + `/api/soundboard?id=${air.id}`))).status, 404);
});

// ---- Chat-Befehle, Abspann, Rangliste
const credits = (await import('../netlify/functions/credits.mjs')).default;
const leaderboard = (await import('../netlify/functions/leaderboard.mjs')).default;
const day0 = streamDay(await getSettings());
let chatN = 0;
const chatMsg = async (text, id = 'c1', name = 'Chatty') => {
  const before = chats().length;
  const ev = { subscription: { type: 'channel.chat.message' }, event: { broadcaster_user_id: '999', chatter_user_id: id, chatter_user_name: name, message_id: 'msg-' + chatN, message: { text } } };
  assert.equal((await webhook(signed('notification', ev, { id: 'chat-' + chatN++ }))).status, 204);
  return chats().slice(before);
};

await test('Setup abonniert Chat, Follows, Subs, Bits und Raids auch bei ausgeschalteten Alerts, sobald Abspann oder Befehle laufen', async () => {
  await admin(adminReq('PUT', 'settings', { creditsEnabled: true, chatCommands: true, alertsEnabled: false, raidEnabled: false }, cookie));
  assert.equal((await admin(adminReq('POST', 'setup', {}, cookie))).status, 200);
  const created = calls.filter((c) => c.method === 'POST' && c.path.endsWith('/eventsub/subscriptions')).slice(-10);
  assert.deepEqual(created.find((c) => c.body.type === 'channel.chat.message').body.condition, { broadcaster_user_id: '999', user_id: '999' });
  for (const t of ['channel.follow', 'channel.subscribe', 'channel.subscription.gift', 'channel.cheer', 'channel.raid']) assert.ok(created.some((c) => c.body.type === t), t);
  assert.equal(subs.length, 10);
  await admin(adminReq('PUT', 'settings', { raidEnabled: true }, cookie));
});

await test('Setup: fehlt eine Berechtigung oder lehnt Twitch ein Zusatz-Abo ab, laufen die übrigen Webhooks trotzdem und die Meldung nennt den Grund', async () => {
  const tokens = await db.get('config/tokens');
  // 1) Token ohne Chat-Berechtigung (Verbindung stammt aus der Zeit vor dem Update)
  await db.set('config/tokens', { ...tokens, scopes: tokens.scopes.filter((sc) => sc !== 'user:read:chat') });
  let r = await (await admin(adminReq('POST', 'setup', {}, cookie))).json();
  assert.equal(r.ok, true);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /Chat.*Berechtigung user:read:chat fehlt.*Mit Twitch verbinden/);
  // Auch user:bot und channel:bot sind für den Chat-Webhook nötig (Twitch verlangt sie bei App-Token)
  await db.set('config/tokens', { ...tokens, scopes: tokens.scopes.filter((sc) => !['user:bot', 'channel:bot'].includes(sc)) });
  const bot = await (await admin(adminReq('POST', 'setup', {}, cookie))).json();
  assert.match(bot.warnings[0], /user:bot, channel:bot fehlt/);
  await db.set('config/tokens', { ...tokens, scopes: tokens.scopes.filter((sc) => sc !== 'user:read:chat') });
  const created = () => calls.filter((c) => c.method === 'POST' && c.path.endsWith('/eventsub/subscriptions'));
  assert.ok(!created().slice(-9).some((c) => c.body.type === 'channel.chat.message'), 'kein Chat-Abo ohne Berechtigung');
  assert.ok(created().slice(-9).some((c) => c.body.type === 'channel.cheer'), 'Alerts-Abos wurden trotzdem angelegt');
  // 2) Twitch lehnt ein einzelnes Abo mit 403 ab
  await db.set('config/tokens', tokens);
  failSubTypes.add('channel.follow');
  r = await (await admin(adminReq('POST', 'setup', {}, cookie))).json();
  failSubTypes.clear();
  assert.equal(r.ok, true);
  assert.match(r.warnings.join(' '), /Follows: Twitch hat das Abo abgelehnt \(403\) – vermutlich fehlt moderator:read:followers/);
  assert.ok(created().slice(-10).some((c) => c.body.type === 'channel.chat.message'), 'Chat-Abo trotzdem angelegt');
  // 3) alles in Ordnung: keine Meldungen
  r = await (await admin(adminReq('POST', 'setup', {}, cookie))).json();
  assert.equal(r.warnings, undefined);
  assert.equal(subs.length, 10);
});

await test('Chat: Chatter werden einmal pro Tag gemerkt, normale Nachrichten bleiben unbeantwortet', async () => {
  assert.deepEqual(await chatMsg('Hallo zusammen'), []);
  await chatMsg('noch eine');
  await chatMsg('hi', 'c2', 'Zweiter');
  assert.deepEqual((await db.list(`chatter/${day0}/`)).sort(), [`chatter/${day0}/c1`, `chatter/${day0}/c2`]);
});

await test('Chat: !streak antwortet mit Besuchen, Streak, Zeit und Platz; unbekannte Nutzer bekommen einen Hinweis', async () => {
  await admin(adminReq('PUT', 'settings', { commandCooldown: 0 }, cookie));
  assert.match((await chatMsg('!streak'))[0], /Chatty, ich habe noch keinen Check-in von dir|Chatty: /);
  await db.set('user/c1', { name: 'Chatty', count: 3, first: 'x', last: 'x', days: [day0], sessions: { [day0]: { in: 'a', out: 'b', minutes: 134 } } });
  const [reply] = await chatMsg('!STREAK');
  assert.match(reply, /^📊 Chatty: 3 Besuche · 🔥 Streak \d+ \(Rekord \d+\) · 2 Std 14 Min im Stream · Platz \d+ von \d+$/);
  assert.deepEqual(await chatMsg('!unbekannt'), []);
});

await test('Chat: !top listet die meisten Besuche, Abklingzeit und Doppelzustellung verhindern Spam', async () => {
  await db.set('user/c9', { name: 'Spitze', count: 999, first: 'x', last: 'x', days: [] });
  const [top] = await chatMsg('!top');
  assert.match(top, /^🏆 Top 5 Stammgäste: 1\. Spitze \(999\) · 2\./);
  await admin(adminReq('PUT', 'settings', { commandCooldown: 60 }, cookie));
  await db.delete('cooldown/!top');
  assert.equal((await chatMsg('!top')).length, 1);
  assert.equal((await chatMsg('!top')).length, 0, 'innerhalb der Abklingzeit keine zweite Antwort');
  const dup = { subscription: { type: 'channel.chat.message' }, event: { chatter_user_id: 'c1', chatter_user_name: 'Chatty', message_id: 'doppelt', message: { text: '!streak' } } };
  await webhook(signed('notification', dup, { id: 'dup-1' }));
  const before = chats().length;
  await webhook(signed('notification', dup, { id: 'dup-2' }));
  assert.equal(chats().length, before, 'dieselbe Nachricht wird nur einmal beantwortet');
  await admin(adminReq('PUT', 'settings', { commandCooldown: 0, chatEnabled: false }, cookie));
  assert.deepEqual(await chatMsg('!top'), [], 'bei ausgeschaltetem Chat schweigt der Bot');
  await admin(adminReq('PUT', 'settings', { chatEnabled: true, commandCooldown: 10 }, cookie));
});

await test('Abspann: sammelt Follows, Subs, Gifts, Bits und Raids auch ohne Alerts, ignoriert Bots und Anonyme', async () => {
  const cur = await cursor();
  const send = async (type, event) => assert.equal((await webhook(signed('notification', alertEvent(type, event), { id: 'cr-' + chatN++ }))).status, 204);
  await send('channel.follow', { user_name: 'Anna' });
  await send('channel.follow', { user_name: 'Bernd' });
  await send('channel.subscribe', { user_name: 'Cora', tier: '1000', is_gift: false });
  await send('channel.subscription.message', { user_name: 'Dirk', tier: '1000', cumulative_months: 12 });
  await send('channel.subscription.gift', { user_name: 'Emil', total: 5, tier: '1000' });
  await send('channel.subscription.gift', { user_name: null, is_anonymous: true, total: 10, tier: '1000' });
  await send('channel.cheer', { user_name: 'Fritz', bits: 100 });
  await send('channel.cheer', { user_name: 'Fritz', bits: 250 });
  await webhook(signed('notification', { subscription: { type: 'channel.raid' }, event: { from_broadcaster_user_id: '55', from_broadcaster_user_name: 'Gerda', viewers: 42 } }, { id: 'cr-raid' }));
  await chatMsg('moin', 'bot1', 'Nightbot');
  assert.deepEqual((await eventsSince(cur)).filter((e) => e.type === 'alert'), [], 'Alerts sind aus, es erscheint nichts im Overlay');

  const res = await credits(new Request(BASE + '/api/credits'));
  const data = await res.json();
  const sec = Object.fromEntries(data.sections.map((x) => [x.key, x.lines]));
  assert.equal(data.day, day0);
  assert.deepEqual(sec.chatters, ['Chatty', 'Zweiter'], 'Nightbot steht nicht im Abspann');
  assert.deepEqual(sec.follows, ['Anna', 'Bernd']);
  assert.deepEqual(sec.subs, ['Cora', 'Dirk (12 Monate)']);
  assert.deepEqual(sec.gifts, ['Emil (5)'], 'anonyme Geschenke werden nicht genannt');
  assert.deepEqual(sec.bits, ['Fritz (350)']);
  assert.deepEqual(sec.raids, ['Gerda (42)']);

  await admin(adminReq('PUT', 'settings', { creditsBits: false, creditsRaids: false }, cookie));
  const slim = Object.fromEntries((await (await credits(new Request(BASE + '/api/credits'))).json()).sections.map((x) => [x.key, 1]));
  assert.ok(!slim.bits && !slim.raids && slim.follows, 'abgeschaltete Abschnitte fehlen');
  assert.deepEqual((await (await credits(new Request(BASE + '/api/credits?day=2001-01-01'))).json()).sections, [], 'anderer Tag ist leer');
  await admin(adminReq('PUT', 'settings', { creditsBits: true, creditsRaids: true }, cookie));
});

await test('Abspann: ohne Einschalten wird nichts gesammelt', async () => {
  await admin(adminReq('PUT', 'settings', { creditsEnabled: false }, cookie)); // chatStats ist hier noch aus
  const before = (await db.list(`log/${day0}/`)).length;
  await webhook(signed('notification', alertEvent('channel.follow', { user_name: 'Heimlich' }), { id: 'cr-off' }));
  await chatMsg('hallo', 'c3', 'Nochjemand');
  assert.equal((await db.list(`log/${day0}/`)).length, before);
  assert.equal(await db.get(`chatter/${day0}/c3`), null);
  await admin(adminReq('PUT', 'settings', { creditsEnabled: true }, cookie));
});

await test('Chat-Zähler: Nachrichten und Chat-Tage je Person, ohne Bots und Kanalinhaber, nur wenn eingeschaltet', async () => {
  await chatMsg('vorher', 'c7', 'Vorher');
  assert.equal(await db.get('chatuser/c7'), null, 'ausgeschaltet zählt nichts');
  await admin(adminReq('PUT', 'settings', { chatStats: true }, cookie));
  await chatMsg('eins', 'c7', 'Vielschreiber'); await chatMsg('zwei', 'c7', 'Vielschreiber'); await chatMsg('drei', 'c7', 'Vielschreiber');
  await chatMsg('hi', 'c8', 'Wenigschreiber');
  await chatMsg('bot', 'bot1', 'Nightbot');
  await chatMsg('ich selbst', '999', 'Streamerin');
  assert.deepEqual(await db.get('chatuser/c7'), { name: 'Vielschreiber', messages: 3, days: 1, lastDay: day0 }, 'drei Nachrichten, aber nur ein Chat-Tag');
  assert.deepEqual(await db.get('chatuser/c8'), { name: 'Wenigschreiber', messages: 1, days: 1, lastDay: day0 });
  assert.equal(await db.get('chatuser/bot1'), null, 'Bots zählen nicht');
  assert.equal(await db.get('chatuser/999'), null, 'der Kanalinhaber zählt nicht');
  // Chat-Webhook wird auch dann abonniert, wenn nur die Zählung läuft
  await admin(adminReq('PUT', 'settings', { creditsEnabled: false, chatCommands: false }, cookie));
  await admin(adminReq('POST', 'setup', {}, cookie));
  assert.ok(subs.some((x) => x.condition.user_id === '999' && x.condition.broadcaster_user_id === '999'), 'channel.chat.message abonniert');
  await admin(adminReq('PUT', 'settings', { creditsEnabled: true, chatCommands: true }, cookie));
});

await test('Rangliste: öffentlich nur mit Namen und Zahlen, abschaltbar', async () => {
  const res = await leaderboard(new Request(BASE + '/api/leaderboard'));
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.visits[0].name, 'Spitze'); assert.equal(data.visits[0].value, 999);
  assert.ok(data.visits.length <= 10 && data.streaks.every((x) => x.value > 0));
  assert.deepEqual(Object.keys(data.visits[0]).sort(), ['name', 'value'], 'keine IDs oder Tage nach außen');
  assert.deepEqual(data.chatters, [{ name: 'Vielschreiber', value: 3 }, { name: 'Wenigschreiber', value: 1 }], 'Chatter nach Nachrichten');
  assert.equal(res.headers.get('access-control-allow-origin'), '*', 'die Panel-Extension darf die Zahlen laden');
  await admin(adminReq('PUT', 'settings', { leaderboardPublic: false }, cookie));
  assert.equal((await leaderboard(new Request(BASE + '/api/leaderboard'))).status, 404);
  await admin(adminReq('PUT', 'settings', { leaderboardPublic: true }, cookie));
  await db.delete('user/c9'); await db.delete('user/c1');
});

await test('Panel-Extension: Zip enthält Seite, Skript mit eingesetzter Adresse und die Schrift', async () => {
  const { buildExtension } = await import('../scripts/build-extension.mjs');
  const zip = buildExtension('https://meine-seite.de/');
  assert.equal(zip.readUInt32LE(0), 0x04034b50, 'beginnt mit einem Zip-Header');
  for (const name of ['panel.html', 'panel.css', 'panel.js', 'fonts/Silkscreen-Bold.ttf']) assert.ok(zip.includes(Buffer.from(name)), name);
  assert.throws(() => buildExtension('http://unsicher.de'), /https/);
  assert.throws(() => buildExtension('https://seite.de/pfad'), /https/);
  const js = fs.readFileSync(new URL('../extension/panel.js', import.meta.url), 'utf8');
  assert.ok(js.includes("'__SITE_URL__/api/leaderboard'"), 'Platzhalter im Quelltext');
});

await test('Backup: Download ohne Tokens, Restore stellt Stand wieder her und lehnt Fremddateien ab', async () => {
  const res = await admin(adminReq('GET', 'backup', null, cookie));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /stadtwache-backup-\d{4}-\d{2}-\d{2}\.json/);
  const file = await res.json();
  const keys = Object.keys(file.entries);
  assert.ok(keys.some((k) => k.startsWith('user/')) && keys.includes('config/settings'), 'Besucher und Einstellungen enthalten');
  assert.ok(!keys.includes('config/tokens') && !keys.some((k) => k.startsWith('event/') || k.startsWith('seen/')), 'keine Tokens und kein Kurzlebiges');
  assert.ok(!keys.some((k) => k.startsWith('sound/') || k.startsWith('image/') || k.startsWith('soundboard/')), 'ohne ?media=1 keine Medien');

  const userKey = keys.find((k) => k.startsWith('user/'));
  const before = await db.get(userKey);
  await db.delete(userKey);
  await db.set('user/fremd', { name: 'Neu', count: 1, days: ['2020-01-01'] });
  const tokens = await db.get('config/tokens');

  assert.equal((await admin(adminReq('POST', 'backup', { backup: { format: 'anderes' }, confirm: true }, cookie))).status, 400, 'Fremddatei');
  assert.equal((await admin(adminReq('POST', 'backup', { backup: file }, cookie))).status, 400, 'ohne Bestätigung');
  const r = await (await admin(adminReq('POST', 'backup', { backup: file, confirm: true }, cookie))).json();
  assert.equal(r.ok, true);
  assert.deepEqual(await db.get(userKey), before, 'gelöschter Nutzer ist zurück');
  assert.equal(await db.get('user/fremd'), null, 'Neueres wird durch den gesicherten Stand ersetzt');
  assert.deepEqual(await db.get('config/tokens'), tokens, 'Twitch-Verbindung bleibt unberührt');

  await db.set('sound/raid', { type: 'audio/wav', data: 'UklGRg==' });
  const withMedia = await (await admin(adminReq('GET', 'backup?media=1', null, cookie))).json();
  assert.equal(withMedia.media, true);
  assert.ok(withMedia.entries['sound/raid'], 'Medien enthalten');
  // Verweise auf fehlende Dateien werden beim Einspielen entfernt (hier: Ton-Hinweis ohne Datei)
  await db.set('config/settings', { ...(await db.get('config/settings')), sounds: { follow: { name: 'weg.wav', version: 1 } } });
  const plain = await (await admin(adminReq('GET', 'backup', null, cookie))).json();
  await admin(adminReq('POST', 'backup', { backup: plain, confirm: true }, cookie));
  assert.equal((await db.get('config/settings')).sounds?.follow, undefined, 'Verweis ohne Datei bereinigt');
});


// ---- Einlaufsound (Kauf, Upload, Freigabe, Verlängern, Ablauf)
{
  const entryFn = (await import('../netlify/functions/einlaufsound.mjs')).default;
  const { makeViewerSession } = await import('../netlify/lib/kern/http.mjs');
  const es = await import('../netlify/lib/belohnungen/entrysound.mjs');
  const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(200)]);
  const viewer = (id, name) => `viewer=${encodeURIComponent(makeViewerSession({ id, name }))}`;
  const viewerReq = (method, p, body, ck) => new Request(BASE + '/api/einlaufsound/' + p, { method, headers: { 'content-type': 'application/json', ...(ck ? { cookie: ck } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const statusOf = (rid) => calls.filter((c) => c.path.endsWith('/redemptions') && c.query.id === rid).at(-1)?.body.status;
  let rid = 0;
  const redeem = async (which, userId, name) => {
    const state = await db.get('config/state');
    const id = `es-${++rid}`;
    await webhook(signed('notification', { subscription: { type: 'channel.channel_points_custom_reward_redemption.add' }, ...redemption(id, userId, name, which === 'buy' ? state.entryBuyRewardId : state.entryExtendRewardId) }));
    return id;
  };
  const MONTH = 30.4375 * 86_400_000;
  const monthsFromNow = (iso) => (Date.parse(iso) - Date.now()) / MONTH;

  await test('Einlaufsound: Rewards mit genauer Monatszahl in Titel und Beschreibung, Verlängern anteilig aus den Preisen', async () => {
    assert.equal((await admin(adminReq('PUT', 'settings', { entrySoundEnabled: true }, cookie))).status, 200);
    const res = await admin(adminReq('POST', 'setup', {}, cookie));
    const out = await res.json();
    assert.deepEqual(out.entrySound, ['Eigener Einlaufsound (6 Monate)', 'Einlaufsound verlängern (+2 Monate)']);
    const state = await db.get('config/state');
    const extend = rewards.find((r) => r.id === state.entryExtendRewardId);
    assert.equal(extend.cost, 25_000);
    assert.equal(rewards.find((r) => r.id === state.entryBuyRewardId).cost, 75_000);
    const s = await getSettings();
    assert.equal(es.extendMonths(s), 2);
    assert.equal(es.fmtMonths(1.5), '1,5 Monate'); assert.equal(es.fmtMonths(1), '1 Monat');
    assert.equal(es.rewardTitles({ ...s, entrySoundBuyCost: 100_000 }).extend, 'Einlaufsound verlängern (+1,5 Monate)');
    assert.ok(es.rewardPrompts(s).extend.includes('2 Monate'));
  });

  await test('Einlaufsound: Verlängern ohne gekauften Sound gibt Hinweis und Punkte zurück', async () => {
    const id = await redeem('extend', '5001', 'Anna');
    assert.equal(statusOf(id), 'CANCELED');
    assert.match(chats().at(-1), /noch keinen Einlaufsound gekauft/);
  });

  await test('Einlaufsound: Kauf bleibt offen, zweiter Kauf wird erstattet', async () => {
    const id = await redeem('buy', '5001', 'Anna');
    assert.equal(statusOf(id), undefined, 'Einlösung bleibt bis zur Freigabe offen');
    assert.match(chats().at(-1), /beispiel\.netlify\.app\/einlaufsound/);
    assert.equal((await db.get('entrysound/5001')).uploadsLeft, 1);
    const again = await redeem('buy', '5001', 'Anna');
    assert.equal(statusOf(again), 'CANCELED');
    assert.match(chats().at(-1), /wartet noch/);
  });

  await test('Zuschauer-Anmeldung: eigener Zweig, Tokens des Broadcasters bleiben unberührt', async () => {
    const login = await auth(new Request(BASE + '/api/auth/viewer'));
    assert.equal(login.status, 302);
    const loc = new URL(login.headers.get('location'));
    assert.equal(loc.searchParams.get('scope'), '');
    const state = loc.searchParams.get('state');
    assert.ok(state.startsWith('v:'));
    const stateCookie = login.headers.get('set-cookie').split(';')[0];
    await db.set('config/tokens', { ...(await db.get('config/tokens')), access_token: 'BLEIBT' });
    assert.equal((await auth(new Request(`${BASE}/api/auth/callback?code=c&state=${state}`, { headers: { cookie: 'oauth_state=falsch' } }))).status, 400);
    const back = await auth(new Request(`${BASE}/api/auth/callback?code=c&state=${state}`, { headers: { cookie: stateCookie } }));
    assert.equal(back.status, 302); assert.equal(back.headers.get('location'), '/einlaufsound');
    assert.match(back.headers.getSetCookie().join(';'), /viewer=/);
    assert.equal((await db.get('config/tokens')).access_token, 'BLEIBT');
  });

  await test('Einlaufsound-Seite: ohne Anmeldung kein Upload, Dateityp und Größe werden geprüft, nur eine Datei zur Zeit', async () => {
    const ck = viewer('5001', 'Anna');
    const anon = await (await entryFn(viewerReq('GET', 'me'))).json();
    assert.equal(anon.loggedIn, false);
    assert.equal((await entryFn(viewerReq('POST', 'upload', { name: 'a.wav', data: wav.toString('base64') }))).status, 401);
    const me = await (await entryFn(viewerReq('GET', 'me', null, ck))).json();
    assert.equal(me.status, 'awaiting'); assert.equal(me.uploadsLeft, 1); assert.equal(me.id, '5001');
    assert.equal((await entryFn(viewerReq('POST', 'upload', { name: 'a.txt', data: Buffer.from('kein Ton').toString('base64') }, ck))).status, 400);
    assert.equal((await entryFn(viewerReq('POST', 'upload', { name: 'gross.wav', data: Buffer.concat([wav, Buffer.alloc(700_000)]).toString('base64') }, ck))).status, 413);
    assert.equal((await entryFn(viewerReq('POST', 'upload', { name: 'ohne.wav', data: wav.toString('base64') }, viewer('6000', 'Fremd')))).status, 403, 'ohne Kauf kein Upload');
    assert.equal((await entryFn(viewerReq('POST', 'upload', { name: 'anna.wav', data: wav.toString('base64') }, ck))).status, 200);
    assert.equal((await entryFn(viewerReq('POST', 'upload', { name: 'zwei.wav', data: wav.toString('base64') }, ck))).status, 409);
    assert.equal((await entryFn(viewerReq('GET', 'audio?id=5001'))).status, 404, 'noch nicht freigegebene Dateien werden nicht ausgeliefert');
  });

  await test('Einlaufsound: Freigabe schließt den Kauf ab, Laufzeit 6 Monate, Check-in spielt den Sound', async () => {
    const list = await (await admin(adminReq('GET', 'entrysound', null, cookie))).json();
    assert.equal(list.entries[0].status, 'pending');
    assert.match(list.info.titles.extend, /\+2 Monate/);
    const file = await (await admin(adminReq('GET', 'entrysound/5001/pending', null, cookie))).json();
    assert.equal(file.type, 'audio/wav');
    assert.equal((await admin(adminReq('POST', 'entrysound/5001/approve', {}, cookie))).status, 200);
    const rec = await db.get('entrysound/5001');
    assert.ok(Math.abs(monthsFromNow(rec.validUntil) - 6) < 0.1, 'etwa 6 Monate');
    assert.equal(rec.purchase, null); assert.equal(rec.uploadsLeft, 0);
    assert.equal(statusOf('es-2'), 'FULFILLED');
    assert.match(chats().at(-1), /freigegeben/);
    assert.equal((await entryFn(viewerReq('GET', `audio?id=5001&v=${rec.soundVersion}`))).status, 200);
    await webhook(signed('notification', { subscription: { type: 'channel.channel_points_custom_reward_redemption.add' }, ...redemption('es-checkin-1', '5001', 'Anna', (await db.get('config/state')).rewardId) }));
    const ev = await db.get((await db.list('event/')).at(-1));
    assert.equal(ev.type, 'checkin');
    assert.equal(ev.entrySound.url, `/api/einlaufsound/audio?id=5001&v=${rec.soundVersion}`);
    assert.equal(ev.entrySound.max, 5);
  });

  await test('Einlaufsound: Kauf bei gültigem Sound wird erstattet', async () => {
    const id = await redeem('buy', '5001', 'Anna');
    assert.equal(statusOf(id), 'CANCELED');
    assert.match(chats().at(-1), /schon einen Einlaufsound/);
  });

  await test('Einlaufsound: Verlängern bringt 2 Monate und Upload-Recht, Obergrenze 12 Monate', async () => {
    const before = (await db.get('entrysound/5001')).validUntil;
    const id = await redeem('extend', '5001', 'Anna');
    assert.equal(statusOf(id), 'FULFILLED');
    const rec = await db.get('entrysound/5001');
    assert.ok(Math.abs((Date.parse(rec.validUntil) - Date.parse(before)) / MONTH - 2) < 0.1);
    assert.equal(rec.uploadsLeft, 1);
    assert.match(chats().at(-1), /um 2 Monate/);
    assert.equal(statusOf(await redeem('extend', '5001', 'Anna')), 'FULFILLED'); // 10 Monate
    assert.equal(statusOf(await redeem('extend', '5001', 'Anna')), 'FULFILLED'); // 12 Monate
    const over = await redeem('extend', '5001', 'Anna');
    assert.equal(statusOf(over), 'CANCELED', 'mehr als 12 Monate geht nicht');
    assert.match(chats().at(-1), /mehr als 12 Monate Restlaufzeit geht nicht/);
    assert.ok(monthsFromNow((await db.get('entrysound/5001')).validUntil) <= 12.05);
  });

  await test('Einlaufsound: neuer Sound nach Verlängern, Ablehnung lässt neuen Upload zu, Laufzeit bleibt', async () => {
    const ck = viewer('5001', 'Anna');
    const until = (await db.get('entrysound/5001')).validUntil;
    assert.equal((await entryFn(viewerReq('POST', 'upload', { name: 'neu.wav', data: wav.toString('base64') }, ck))).status, 200);
    assert.equal((await admin(adminReq('POST', 'entrysound/5001/reject', { reason: 'zu laut' }, cookie))).status, 200);
    assert.match(chats().at(-1), /abgelehnt \(zu laut\)/);
    const rec = await db.get('entrysound/5001');
    assert.equal(rec.uploadsLeft, 1); assert.equal(rec.rejected.reason, 'zu laut'); assert.equal(rec.validUntil, until);
    const oldVersion = rec.soundVersion;
    assert.equal((await entryFn(viewerReq('POST', 'upload', { name: 'neu2.wav', data: wav.toString('base64') }, ck))).status, 200);
    await new Promise((r) => setTimeout(r, 5));
    assert.equal((await admin(adminReq('POST', 'entrysound/5001/approve', {}, cookie))).status, 200);
    const next = await db.get('entrysound/5001');
    assert.ok(next.soundVersion > oldVersion); assert.equal(next.validUntil, until); assert.equal(next.uploadsLeft, 0);
  });

  await test('Einlaufsound: Ablehnen und erstatten gibt beim Kauf die Punkte zurück und räumt auf', async () => {
    const id = await redeem('buy', '5002', 'Ben');
    await entryFn(viewerReq('POST', 'upload', { name: 'b.wav', data: wav.toString('base64') }, viewer('5002', 'Ben')));
    assert.equal((await admin(adminReq('POST', 'entrysound/5002/reject', { reason: 'Musik', refund: true }, cookie))).status, 200);
    assert.equal(statusOf(id), 'CANCELED');
    assert.match(chats().at(-1), /Deine Punkte bekommst du zurück/);
    assert.equal(await db.get('entrysound/5002'), null);
    assert.equal(await db.get('entrysound-pending/5002'), null);
  });

  await test('Einlaufsound: ohne Upload innerhalb der Frist gibt es die Punkte automatisch zurück', async () => {
    const id = await redeem('buy', '5003', 'Cleo');
    const rec = await db.get('entrysound/5003');
    await db.set('entrysound/5003', { ...rec, purchase: { ...rec.purchase, at: new Date(Date.now() - 20 * 86_400_000).toISOString() } });
    await admin(adminReq('GET', 'entrysound', null, cookie)); // Aufräumen beim Öffnen
    assert.equal(statusOf(id), 'CANCELED');
    assert.match(chats().at(-1), /nicht rechtzeitig/);
    assert.equal(await db.get('entrysound/5003'), null);
  });

  await test('Einlaufsound: Abgelaufen spielt der normale Ton, in der Aufbewahrungszeit verlängerbar ab heute, danach gelöscht', async () => {
    const s = await getSettings();
    const rec = await db.get('entrysound/5001');
    const past = new Date(Date.now() - 20 * 86_400_000).toISOString();
    await db.set('entrysound/5001', { ...rec, validUntil: past });
    assert.equal(await es.activeSoundFor('5001', s), null);
    const id = await redeem('extend', '5001', 'Anna');
    assert.equal(statusOf(id), 'FULFILLED');
    assert.ok(Math.abs(monthsFromNow((await db.get('entrysound/5001')).validUntil) - 2) < 0.1, 'zählt ab heute');
    assert.ok(await es.activeSoundFor('5001', s));
    // länger als 3 Monate abgelaufen: weg
    await db.set('entrysound/5001', { ...(await db.get('entrysound/5001')), validUntil: new Date(Date.now() - 120 * 86_400_000).toISOString(), uploadsLeft: 0 });
    await admin(adminReq('GET', 'entrysound', null, cookie));
    assert.equal(await db.get('entrysound/5001'), null);
    assert.equal(await db.get('entrysound-file/5001'), null);
    assert.equal(statusOf(await redeem('extend', '5001', 'Anna')), 'CANCELED');
  });

  await test('Einlaufsound: ausgeschaltet spielt kein persönlicher Sound', async () => {
    await db.set('entrysound/5004', { id: '5004', name: 'Dirk', soundVersion: 1, validUntil: new Date(Date.now() + 86_400_000).toISOString(), uploadsLeft: 0 });
    assert.ok(await es.activeSoundFor('5004', await getSettings()));
    await admin(adminReq('PUT', 'settings', { entrySoundEnabled: false }, cookie));
    assert.equal(await es.activeSoundFor('5004', await getSettings()), null);
  });
}


// ---- Community-Rangliste und Konto-Verknüpfung
{
  const verknuepfen = (await import('../netlify/functions/verknuepfen.mjs')).default;
  const community = (await import('../netlify/functions/community.mjs')).default;
  const leaderboard = (await import('../netlify/functions/leaderboard.mjs')).default;
  const com = await import('../netlify/lib/belohnungen/community.mjs');
  const { makeViewerSession } = await import('../netlify/lib/kern/http.mjs');
  const viewer = (id, name) => `viewer=${encodeURIComponent(makeViewerSession({ id, name }))}`;
  const vReq = (method, p, body, ck) => new Request(BASE + '/api/verknuepfen/' + p, { method, headers: { 'content-type': 'application/json', ...(ck ? { cookie: ck } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const bot = (method, p, body, secret = 'geheimwort-12345') => community(new Request(BASE + '/api/community/' + p, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` }, body: body ? JSON.stringify(body) : undefined }));
  const token = (discordId, name = 'AnnaDC', exp = Date.now() + 600_000, secret = 'geheimwort-12345') => com.signLinkToken({ discordId, discordName: name, exp }, secret);
  const chatMsg = (id, name, text = 'hallo') => webhook(signed('notification', { subscription: { type: 'channel.chat.message' }, event: { broadcaster_user_id: '999', chatter_user_id: id, chatter_user_name: name, message_id: crypto.randomUUID(), message: { text } } }));

  await test('Community: ohne LINK_SECRET alles aus, Bot-Schnittstelle nur mit Geheimwort', async () => {
    assert.equal((await bot('GET', 'board')).status, 503);
    process.env.LINK_SECRET = 'geheimwort-12345';
    assert.equal((await bot('GET', 'board', null, 'falsch')).status, 401);
    assert.equal((await community(new Request(BASE + '/api/community/board'))).status, 401, 'ohne Anmeldung');
    await admin(adminReq('PUT', 'settings', { communityEnabled: true, chatEnabled: true, chatCommands: true }, cookie));
    assert.equal((await bot('GET', 'board')).status, 200);
  });

  await test('Verknüpfen: Link-Token wird geprüft, ohne Zustimmung und Anmeldung passiert nichts', async () => {
    assert.ok(com.verifyLinkToken(token('111111111')));
    assert.equal(com.verifyLinkToken(token('111111111', 'x', Date.now() - 1000)), null, 'abgelaufen');
    assert.equal(com.verifyLinkToken(token('111111111', 'x', Date.now() + 1000, 'anderes-geheimwort')), null, 'falsch signiert');
    const invite = token('111111111', 'AnnaDC');
    const anon = await (await verknuepfen(vReq('GET', `me?t=${encodeURIComponent(invite)}`))).json();
    assert.equal(anon.loggedIn, false); assert.equal(anon.invite.discordName, 'AnnaDC');
    assert.equal((await verknuepfen(vReq('POST', 'confirm', { consent: true, t: invite }))).status, 401, 'ohne Twitch-Anmeldung');
    const ck = viewer('5001', 'Anna');
    assert.equal((await verknuepfen(vReq('POST', 'confirm', { t: invite }, ck))).status, 400, 'ohne Zustimmung');
    assert.equal((await verknuepfen(vReq('POST', 'confirm', { consent: true, t: 'kaputt' }, ck))).status, 400, 'ungültiger Link');
    assert.equal(await com.linkByTwitch('5001'), null);
    assert.equal((await verknuepfen(vReq('POST', 'confirm', { consent: true, t: invite }, ck))).status, 200);
    const link = await com.linkByTwitch('5001');
    assert.equal(link.discordId, '111111111'); assert.equal(link.twitchName, 'Anna');
    assert.equal((await com.linkByDiscord('111111111')).twitchId, '5001');
  });

  await test('Verknüpfen: Anmeldung gibt den Link-Token weiter, nur eigene Seiten als Ziel', async () => {
    const login = await auth(new Request(BASE + '/api/auth/viewer?next=/verknuepfen&t=abc'));
    const cookies = login.headers.getSetCookie().join(';');
    assert.match(cookies, /viewer_next=%2Fverknuepfen/); assert.match(cookies, /link_token=abc/);
    const evil = await auth(new Request(BASE + '/api/auth/viewer?next=https://boese.example'));
    assert.match(evil.headers.getSetCookie().join(';'), /viewer_next=%2Feinlaufsound/, 'fremde Ziele werden ignoriert');
  });

  await test('Zählen: Mindestabstand und Tageslimit, Kanalinhaber zählt nicht', async () => {
    const s = await getSettings();
    const t0 = new Date('2030-05-10T12:00:00Z');
    assert.equal(await com.countCommunityChat('5001', 'Anna', s, t0), true);
    assert.equal(await com.countCommunityChat('5001', 'Anna', s, new Date(t0.getTime() + 30_000)), false, 'unter 60 Sekunden');
    assert.equal(await com.countCommunityChat('5001', 'Anna', s, new Date(t0.getTime() + 61_000)), true);
    for (let i = 2; i < 40; i++) await com.countCommunityChat('5001', 'Anna', s, new Date(t0.getTime() + i * 61_000));
    const rec = await db.get('cmonth/2030-05/5001');
    assert.equal(rec.msgs, 30, 'höchstens 30 pro Tag'); assert.equal(rec.days, 1);
    assert.equal(await com.countCommunityChat('5001', 'Anna', s, new Date('2030-05-11T12:00:00Z')), true, 'neuer Tag zählt wieder'); assert.equal((await db.get('cmonth/2030-05/5001')).days, 2);
    await chatMsg('999', 'Kanal'); // Kanalinhaber
    assert.equal(await db.get(`cmonth/${com.monthOf(s)}/999`), null);
    await chatMsg('5001', 'Anna');
    assert.equal((await db.get(`cmonth/${com.monthOf(s)}/5001`)).msgs, 1);
  });

  await test('Discord-Zahlen vom Bot: gültiger Monat, Werte begrenzt, Rangliste mit Gewichten und nur verknüpfte Konten', async () => {
    const s = await getSettings(); const month = com.monthOf(s);
    assert.equal((await bot('POST', 'sync', { month: '1999-01', rows: [] })).status, 400, 'alter Monat');
    const res = await bot('POST', 'sync', { month, rows: [{ discordId: '111111111', msgs: 10, days: 3 }, { discordId: '222222222', msgs: 99999, days: 99 }, { discordId: 'kaputt', msgs: 1, days: 1 }] });
    assert.deepEqual(await res.json(), { ok: true, saved: 1 }, 'Unverknüpfte und ungültige IDs werden nicht gespeichert');
    assert.equal(await db.get(`dmonth/${month}/222222222`), null, 'ohne Verknüpfung keine Daten');
    await com.saveLink({ discordId: '222222222', discordName: 'Gast', twitchId: '5009', twitchName: 'Gast' });
    await bot('POST', 'sync', { month, rows: [{ discordId: '222222222', msgs: 99999, days: 99 }] });
    assert.deepEqual(await db.get(`dmonth/${month}/222222222`), { msgs: 930, days: 31 }, 'Werte begrenzt (30 × 31 Nachrichten, 31 Tage)');
    await com.removeLink({ discordId: '222222222' });
    await db.set('user/5001', { name: 'Anna', count: 1, days: [`${month}-01`, `${month}-02`], sessions: {} });
    const board = await com.monthBoard(s);
    assert.equal(board.rows.length, 1, 'nur das verknüpfte Konto');
    const r = board.rows[0];
    assert.equal(r.points, (1 + 10) * 1 + (1 + 3) * 10 + 2 * 20, 'Twitch 1 + Discord 10 Nachrichten, 4 aktive Tage, 2 Check-ins');
    const who = await (await bot('GET', 'link?discordId=111111111')).json();
    assert.deepEqual(who, { linked: true, twitchName: 'Anna' });
    assert.deepEqual(await (await bot('GET', 'link?discordId=999999999')).json(), { linked: false, twitchName: null });
    const api = await (await bot('GET', 'board')).json();
    assert.deepEqual(api.linked, ['111111111']);
    assert.equal(api.rules.msgCap, 30); assert.equal(api.rows[0].discordId, '111111111'); assert.equal(api.rows[0].points, r.points);
  });

  await test('Öffentliche Rangliste zeigt die Monatswertung mit Hinweis, nur Namen und Punkte', async () => {
    const data = await (await leaderboard(new Request(BASE + '/api/leaderboard'))).json();
    assert.equal(data.month.rows.length, 1);
    assert.deepEqual(Object.keys(data.month.rows[0]).sort(), ['name', 'value']);
    assert.match(data.month.hint, /verknüpft/);
    assert.deepEqual(data.month.rules, { msg: 1, day: 10, checkin: 20, msgCap: 30, msgGap: 60, bonusNote: (await getSettings()).communityBonusNote }, 'Legende nennt die echten Werte');
    assert.match(data.month.rules.bonusNote, /Clip der Woche/);
    assert.ok(!JSON.stringify(data.month).includes('111111111'), 'keine Discord-ID öffentlich');
  });

  await test('Chat: !rangliste zeigt die Top-Plätze des Monats und den eigenen Platz, ohne Punkte eine Aufforderung', async () => {
    await admin(adminReq('PUT', 'settings', { commandCooldown: 0, communityRankSize: 1 }, cookie));
    const month = com.monthOf(await getSettings());
    await com.saveLink({ discordId: '444444444', discordName: 'DoraDC', twitchId: '5010', twitchName: 'Dora' });
    await db.set(`dmonth/${month}/444444444`, { msgs: 1, days: 1 });
    await chatMsg('5001', 'Anna', '!rangliste');
    assert.match(chats().at(-1), /Dorf-Rangliste .*: 1\. Anna \(\d+\)/);
    assert.ok(!/Du: Platz/.test(chats().at(-1)), 'wer oben steht, braucht keine Extrazeile');
    assert.match(chats().at(-1), /beispiel\.netlify\.app\/rangliste/);
    await chatMsg('5010', 'Dora', '!rangliste');
    assert.match(chats().at(-1), /1\. Anna .* · Du: Platz 2 \(\d+\)/);
    await chatMsg('5555', 'Fremd', '!rangliste');
    assert.ok(!/Du: Platz/.test(chats().at(-1)), 'Unverknüpfte bekommen keine Platzangabe');
    await com.removeLink({ discordId: '444444444' });
    const zero = { communityWeightMsg: 0, communityWeightDay: 0, communityWeightCheckin: 0 };
    await admin(adminReq('PUT', 'settings', { communityRankSize: 5, ...zero }, cookie)); // ohne Gewichte hat niemand Punkte
    await chatMsg('5555', 'Fremd', '!rangliste');
    assert.match(chats().at(-1), /noch keine Punkte/, 'leere Rangliste');
    await admin(adminReq('PUT', 'settings', { communityWeightMsg: 1, communityWeightDay: 10, communityWeightCheckin: 20 }, cookie));
  });

  await test('Chat: !verknuepfen erklärt es, Check-in-Tipp nur einmal im Monat und nur für Unverknüpfte', async () => {
    await chatMsg('5002', 'Ben', '!verknuepfen');
    assert.match(chats().at(-1), /verknüpfe dein Twitch- und Discord-Konto/);
    const s = await getSettings();
    assert.match(await com.linkTip('5002', 'Ben', s), /noch nicht in der Monatsrangliste/);
    assert.equal(await com.linkTip('5002', 'Ben', s), null, 'nur einmal im Monat');
    assert.equal(await com.linkTip('5001', 'Anna', s), null, 'Verknüpfte bekommen keinen Tipp');
  });

  await test('Verknüpfung löschen: durch die Person, durch den Bot und im Admin, danach nicht mehr in der Rangliste', async () => {
    const ck = viewer('5001', 'Anna');
    const place = await (await verknuepfen(vReq('GET', 'place', null, ck))).json();
    assert.equal(place.rank, 1);
    assert.equal((await verknuepfen(vReq('POST', 'unlink', {}, ck))).status, 200);
    assert.equal(await com.linkByTwitch('5001'), null); assert.equal(await com.linkByDiscord('111111111'), null);
    assert.equal((await com.monthBoard(await getSettings())).rows.length, 0);
    await com.saveLink({ discordId: '111111111', discordName: 'AnnaDC', twitchId: '5001', twitchName: 'Anna' });
    assert.deepEqual(await (await bot('POST', 'unlink', { discordId: '111111111' })).json(), { ok: true });
    await com.saveLink({ discordId: '333333333', discordName: 'BenDC', twitchId: '5002', twitchName: 'Ben' });
    const list = await (await admin(adminReq('GET', 'community', null, cookie))).json();
    assert.equal(list.links.length, 1); assert.equal(list.secretSet, true);
    assert.deepEqual(await (await admin(adminReq('DELETE', 'community/5002', null, cookie))).json(), { ok: true });
    // neue Verknüpfung desselben Discord-Kontos mit anderem Twitch-Konto ersetzt die alte
    await com.saveLink({ discordId: '333333333', discordName: 'BenDC', twitchId: '5002', twitchName: 'Ben' });
    await com.saveLink({ discordId: '333333333', discordName: 'BenDC', twitchId: '5003', twitchName: 'Cleo' });
    assert.equal(await com.linkByTwitch('5002'), null); assert.equal((await com.linkByDiscord('333333333')).twitchId, '5003');
  });

  await test('Bot-Schnittstelle: Discord-Konto zu einem Twitch-Namen nachschlagen', async () => {
    await com.saveLink({ discordId: '444444444', discordName: 'FanDC', twitchId: '7002', twitchName: 'FanLinks' });
    assert.deepEqual(await (await bot('GET', 'link?twitch=fanlinks')).json(), { linked: true, discordId: '444444444', twitchName: 'FanLinks' }, 'Groß-/Kleinschreibung egal');
    assert.deepEqual(await (await bot('GET', 'link?twitch=%40FANLINKS')).json(), { linked: true, discordId: '444444444', twitchName: 'FanLinks' }, 'mit @');
    assert.deepEqual(await (await bot('GET', 'link?twitch=Unbekannt')).json(), { linked: false, discordId: null, twitchName: null });
    assert.equal((await bot('GET', 'link?twitch=FanLinks', null, 'falsch')).status, 401);
  });

  await test('Bot-Schnittstelle: Bonuspunkte zählen einmal pro Schlüssel und erscheinen in der Rangliste', async () => {
    const s = await getSettings(); const m = com.monthOf(s);
    const before = (await com.monthBoard(s)).rows.find((r) => r.twitchId === '7002')?.points ?? 0;
    const unlinked = await (await bot('POST', 'bonus', { key: 'clip-x', twitch: 'NiemandVerknuepft', points: 100 })).json();
    assert.deepEqual(unlinked, { ok: false, linked: false });
    assert.equal(await db.get('bonuskey/clip-x'), null, 'ohne Verknüpfung wird nichts gebucht');
    const ok1 = await (await bot('POST', 'bonus', { key: 'clipwoche-1', discordId: '444444444', points: 100, reason: 'Clip der Woche' })).json();
    assert.equal(ok1.ok, true); assert.equal(ok1.points, 100); assert.equal(ok1.total, 100); assert.equal(ok1.month, m);
    const dup = await (await bot('POST', 'bonus', { key: 'clipwoche-1', discordId: '444444444', points: 100 })).json();
    assert.deepEqual(dup, { ok: true, duplicate: true });
    const ok2 = await (await bot('POST', 'bonus', { key: 'clipwoche-2', twitch: 'fanlinks', points: 50 })).json();
    assert.equal(ok2.total, 150, 'zweiter Schlüssel zählt dazu, Suche über den Twitch-Namen');
    const row = (await com.monthBoard(s)).rows.find((r) => r.twitchId === '7002');
    assert.equal(row.points, before + 150); assert.equal(row.bonus, 150);
    const api = await (await bot('GET', 'board')).json();
    assert.equal(api.rows.find((r) => r.discordId === '444444444').points, before + 150, 'der Bot sieht die Bonuspunkte in der Rangliste');
    for (const bad of [{ key: '', points: 10, twitch: 'fanlinks' }, { key: 'k', points: 0, twitch: 'fanlinks' }, { key: 'k', points: 5000, twitch: 'fanlinks' }, { key: 'k', points: 'viel', twitch: 'fanlinks' }])
      assert.equal((await bot('POST', 'bonus', bad)).status, 400, JSON.stringify(bad));
    assert.equal((await bot('POST', 'bonus', { key: 'k9', twitch: 'fanlinks', points: 5 }, 'falsch')).status, 401);
  });

  await test('Chat: unter einem geteilten Clip steht der Hinweis, nur einmal pro Clip und nur wenn der Ersteller nicht verknüpft ist', async () => {
    await admin(adminReq('PUT', 'settings', { communityEnabled: true, chatEnabled: true, clipHintEnabled: true }, cookie));
    clipDb = [
      { id: 'GrossartigerClip-abc', title: 'Krass', creator_id: '7001', creator_name: 'FanOhne', broadcaster_id: '999' },
      { id: 'VerknuepfterClip-def', title: 'Auch krass', creator_id: '7002', creator_name: 'FanLinks', broadcaster_id: '999' },
      { id: 'FremderKanalClip-ghi', title: 'Woanders', creator_id: '7003', creator_name: 'Fremd', broadcaster_id: '12345' },
    ];
    const frei = () => db.delete('cooldown/cliphint');
    const n0 = chats().length;
    await frei(); await chatMsg('5050', 'Max', 'schaut mal https://clips.twitch.tv/GrossartigerClip-abc');
    assert.equal(chats().length, n0 + 1);
    const hint = chats().at(-1);
    assert.match(hint, /FanOhne/); assert.match(hint, /https:\/\/discord\.gg\/qxPqqhYwtJ/); assert.match(hint, /!verknuepfen/); assert.match(hint, /ClipMaster/);
    await frei(); await chatMsg('5051', 'Eva', 'https://clips.twitch.tv/GrossartigerClip-abc');
    assert.equal(chats().length, n0 + 1, 'derselbe Clip noch einmal: kein zweiter Hinweis');
    await frei(); await chatMsg('5050', 'Max', 'https://www.twitch.tv/streamerin/clip/VerknuepfterClip-def');
    assert.equal(chats().length, n0 + 1, 'Ersteller ist verknüpft: kein Hinweis');
    await frei(); await chatMsg('5050', 'Max', 'https://clips.twitch.tv/FremderKanalClip-ghi');
    assert.equal(chats().length, n0 + 1, 'Clip eines anderen Kanals: kein Hinweis');
    await frei(); await chatMsg('5050', 'Max', 'https://clips.twitch.tv/GibtEsNichtClip-xyz');
    assert.equal(chats().length, n0 + 1, 'unbekannter Clip: kein Hinweis');
    clipDb.push({ id: 'ZweiterFreierClip-jkl', title: 'Noch einer', creator_id: '7004', creator_name: 'NochEiner', broadcaster_id: '999' });
    await chatMsg('5050', 'Max', 'https://www.twitch.tv/streamerin/clip/ZweiterFreierClip-jkl');
    assert.equal(chats().length, n0 + 1, 'Abklingzeit: zwei Clips direkt hintereinander füllen nicht den Chat');
    await frei();
    await admin(adminReq('PUT', 'settings', { clipHintEnabled: false }, cookie));
    await chatMsg('5050', 'Max', 'https://www.twitch.tv/streamerin/clip/ZweiterFreierClip-jkl');
    assert.equal(chats().length, n0 + 1, 'ausgeschaltet');
    await admin(adminReq('PUT', 'settings', { clipHintEnabled: true }, cookie));
    const msg = (await (await admin(adminReq('GET', 'settings', null, cookie))).json());
    assert.ok(JSON.stringify(msg).includes('discord.gg/qxPqqhYwtJ'), 'Einladungslink steht in den Einstellungen');
    await com.removeLink({ discordId: '444444444' });
    await db.delete(`bonus/${com.monthOf(await getSettings())}/7002`);
  });

  await test('Backup enthält Einlaufsounds, Verknüpfungen und Monatszahlen', async () => {
    const b = await (await admin(adminReq('GET', 'backup', null, cookie))).json();
    assert.ok(Object.keys(b.entries).some((k) => k.startsWith('link/')));
    assert.ok(Object.keys(b.entries).some((k) => k.startsWith('cmonth/')));
    assert.ok(Object.keys(b.entries).some((k) => k.startsWith('dmonth/')));
  });
  delete process.env.LINK_SECRET;
}


// ---- Top des Monats: Katalog, Monatsabschluss, Auswahl
{
  const aw = await import('../netlify/lib/belohnungen/award.mjs');
  const es = await import('../netlify/lib/belohnungen/entrysound.mjs');
  const com = await import('../netlify/lib/belohnungen/community.mjs');
  const entryFn = (await import('../netlify/functions/einlaufsound.mjs')).default;
  const { makeViewerSession } = await import('../netlify/lib/kern/http.mjs');
  process.env.LINK_SECRET = 'geheimwort-12345';
  const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(200)]).toString('base64');
  const viewer = (id, name) => `viewer=${encodeURIComponent(makeViewerSession({ id, name }))}`;
  const vReq = (method, p, body, ck) => new Request(BASE + '/api/einlaufsound/' + p, { method, headers: { 'content-type': 'application/json', ...(ck ? { cookie: ck } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const api = (method, p, body) => admin(adminReq(method, p, body, cookie));
  const JUNE = new Date(Date.UTC(2030, 5, 3, 12)); // 3. Juni 2030: Vormonat ist 2030-05
  let fanfare, gong;

  await test('Top des Monats: Gewinner mit Gleichstand auf dem letzten Platz, alle mit derselben Punktzahl', async () => {
    const row = (name, points) => ({ twitchId: name, name, points });
    assert.deepEqual(aw.winnersOf([row('a', 100), row('b', 80), row('c', 60), row('d', 60), row('e', 10)], 3).map((w) => [w.name, w.place]), [['a', 1], ['b', 2], ['c', 3], ['d', 3]]);
    assert.deepEqual(aw.winnersOf([row('a', 100), row('b', 50), row('c', 50), row('d', 50), row('e', 1)], 3).map((w) => [w.name, w.place]), [['a', 1], ['b', 2], ['c', 2], ['d', 2]]);
    assert.equal(aw.winnersOf([row('a', 5), row('b', 5), row('c', 5), row('d', 5)], 3).length, 4, 'alle gleich');
    assert.equal(aw.winnersOf([row('a', 5), row('b', 4)], 3).length, 2, 'weniger Leute als Plätze');
    assert.deepEqual(aw.winnersOf([], 3), []);
    assert.equal(aw.prevMonthKey('2030-01'), '2029-12'); assert.equal(aw.prevMonthKey('2030-06'), '2030-05');
  });

  await test('Katalog: höchstens 15 Plätze, Namen eindeutig, Sound hochladen, nur Sounds mit Datei werden ausgeliefert', async () => {
    fanfare = await (await api('POST', 'catalog', { name: 'Fanfare' })).json();
    gong = await (await api('POST', 'catalog', { name: 'Gong' })).json();
    assert.equal((await api('POST', 'catalog', { name: 'Fanfare' })).status, 400, 'doppelter Name');
    assert.equal((await api('POST', 'catalog', { name: '  ' })).status, 400);
    assert.equal((await api('PUT', `catalog/${gong.id}`, { name: 'Fanfare' })).status, 400, 'Umbenennen auf vergebenen Namen');
    for (let i = 0; i < 13; i++) assert.equal((await api('POST', 'catalog', { name: 'Platz ' + i })).status, 200);
    assert.equal((await api('POST', 'catalog', { name: 'zu viel' })).status, 400, 'höchstens 15');
    const list = await (await api('GET', 'catalog')).json();
    assert.equal(list.entries.length, 15); assert.equal(list.max, 15);
    for (const e of list.entries.filter((x) => x.name.startsWith('Platz'))) await api('DELETE', `catalog/${e.id}`);
    assert.equal((await api('POST', `catalog/${fanfare.id}/sound`, { name: 'fanfare.wav', data: Buffer.from('kein Ton').toString('base64') })).status, 400, 'nur Audio');
    const up = await (await api('POST', `catalog/${fanfare.id}/sound`, { name: 'fanfare.wav', data: wav })).json();
    fanfare = up; assert.ok(up.soundVersion);
    assert.equal((await entryFn(vReq('GET', `catalog-audio?id=${fanfare.id}&v=1`))).status, 200);
    assert.equal((await entryFn(vReq('GET', `catalog-audio?id=${gong.id}&v=1`))).status, 404, 'ohne Datei nichts zum Ausliefern');
    assert.equal((await entryFn(vReq('GET', 'catalog-audio?id=../../x'))).status, 404);
  });

  await test('Monatsabschluss: erst ab dem 2., einmalig, Top 3 mit Gleichstand, Ankündigung im Chat', async () => {
    await api('PUT', 'settings', { awardEnabled: true, communityEnabled: true, chatEnabled: true, awardSize: 3 });
    const s = await getSettings();
    // vier Verknüpfte im Mai 2030: Uli 100, Vera 80, Wim und Xaver je 60 Punkte (nur Twitch-Nachrichten, Gewichte × 1)
    const people = [['6001', 'Uli', 100], ['6002', 'Vera', 80], ['6003', 'Wim', 60], ['6004', 'Xaver', 60], ['6005', 'Yara', 10]];
    for (const [id, name, pts] of people) {
      await com.saveLink({ discordId: `70000000${id}`, discordName: name + 'DC', twitchId: id, twitchName: name });
      await db.set(`cmonth/2030-05/${id}`, { name, msgs: pts, days: 0, lastDay: null, dayMsgs: 0, lastAt: 0 });
    }
    assert.equal(await aw.ensureAward(s, new Date(Date.UTC(2030, 5, 1, 12))), null, 'am 1. noch nicht (Discord-Zahlen sind noch nicht abgeschlossen)');
    assert.equal(await db.get('award/2030-05'), null);
    const rec = await aw.ensureAward(s, JUNE);
    assert.equal(rec.month, '2030-05'); assert.deepEqual(rec.winners.map((w) => [w.name, w.place]), [['Uli', 1], ['Vera', 2], ['Wim', 3], ['Xaver', 3]]);
    assert.ok(Math.abs((Date.parse(rec.deadline) - JUNE) / 86_400_000 - 7) < 0.01, '7 Tage Zeit');
    assert.match(chats().at(-1), /Top 4 im .*2030: 1\. Uli · 2\. Vera · 3\. Wim · 3\. Xaver.*07\.06\.2030|Top 4 im .*2030: 1\. Uli · 2\. Vera · 3\. Wim · 3\. Xaver/);
    const before = chats().length;
    assert.equal(await aw.ensureAward(s, JUNE), null, 'nur einmal'); assert.equal(chats().length, before);
  });

  await test('Auswahl: nur Gewinner, nur Sounds mit Datei, Laufzeit 1 Monat ab der ersten Wahl, Ändern behält die Laufzeit', async () => {
    const s = await getSettings();
    const me = await (await entryFn(vReq('GET', 'me', null, viewer('6001', 'Uli')))).json();
    assert.equal(me.awardEnabled, true); assert.equal(me.award.open.place, 1);
    assert.deepEqual(me.award.catalog.map((c) => c.name), ['Fanfare'], 'Sounds ohne Datei erscheinen nicht');
    const stranger = await (await entryFn(vReq('GET', 'me', null, viewer('6999', 'Fremd')))).json();
    assert.equal(stranger.award.open, null);
    assert.equal((await entryFn(vReq('POST', 'choose', { catalogId: fanfare.id }, viewer('6999', 'Fremd')))).status, 403, 'kein Gewinner');
    assert.equal((await entryFn(vReq('POST', 'choose', { catalogId: fanfare.id }))).status, 401, 'nicht angemeldet');
    assert.equal((await entryFn(vReq('POST', 'choose', { catalogId: gong.id }, viewer('6001', 'Uli')))).status, 400, 'Sound ohne Datei');
    assert.equal((await entryFn(vReq('POST', 'choose', { catalogId: 'unbekannt' }, viewer('6001', 'Uli')))).status, 400);
    const ok = await (await entryFn(vReq('POST', 'choose', { catalogId: fanfare.id }, viewer('6001', 'Uli')))).json();
    assert.equal(ok.ok, true); assert.match(chats().at(-1), /Uli hat sich den Einlaufsound „Fanfare“ ausgesucht/);
    const won = await db.get('awardsound/6001');
    assert.ok(Math.abs((Date.parse(won.validUntil) - Date.now()) / (30.4375 * 86_400_000) - 1) < 0.1, '1 Monat ab jetzt');
    // zweiten Sound hochladen, ändern: Laufzeit bleibt, keine zweite Chat-Nachricht
    gong = await (await api('POST', `catalog/${gong.id}/sound`, { name: 'gong.wav', data: wav })).json();
    const count = chats().length;
    assert.equal((await entryFn(vReq('POST', 'choose', { catalogId: gong.id }, viewer('6001', 'Uli')))).status, 200);
    const changed = await db.get('awardsound/6001');
    assert.equal(changed.catalogId, gong.id); assert.equal(changed.validUntil, won.validUntil); assert.equal(chats().length, count);
    assert.equal((await aw.awardView('6001', s)).current.name, 'Gong');
  });

  await test('Check-in: Katalog-Sound der Gewinner, gekaufter Sound hat Vorrang, abgelaufen und nicht gewählt gilt der normale Ton', async () => {
    const s = await getSettings();
    const a = await es.activeSoundFor('6001', s);
    assert.match(a.url, new RegExp(`^/api/einlaufsound/catalog-audio\\?id=${gong.id}&v=\\d+$`)); assert.equal(a.max, 5);
    assert.equal(await es.activeSoundFor('6003', s), null, 'Wim hat nicht gewählt: normaler Ton');
    assert.equal(await es.activeSoundFor('6001', s, new Date(Date.now() + 40 * 86_400_000)), null, 'nach einem Monat vorbei');
    await db.set('entrysound/6001', { id: '6001', name: 'Uli', soundVersion: 9, validUntil: new Date(Date.now() + 86_400_000).toISOString(), uploadsLeft: 0 });
    await api('PUT', 'settings', { entrySoundEnabled: true });
    assert.match((await es.activeSoundFor('6001', await getSettings())).url, /^\/api\/einlaufsound\/audio\?id=6001/, 'gekaufter Sound zuerst');
    await api('PUT', 'settings', { entrySoundEnabled: false }); await db.delete('entrysound/6001');
    await api('PUT', 'settings', { awardEnabled: false });
    assert.equal(await es.activeSoundFor('6001', await getSettings()), null, 'ausgeschaltet');
    await api('PUT', 'settings', { awardEnabled: true });
  });

  await test('Frist: nach 7 Tagen keine Wahl mehr, Erinnerung beim Check-in nur für Gewinner ohne Wahl', async () => {
    const s = await getSettings();
    assert.equal((await aw.choose('6003', 'Wim', fanfare.id, s, new Date(Date.UTC(2030, 5, 11)))).status, 403, 'Frist vorbei');
    assert.match(await aw.awardTip('6003', 'Wim', s, new Date(Date.UTC(2030, 5, 4))), /Wim, du warst im .* unter den Top 4.*noch bis 10\.06\.2030/);
    assert.equal(await aw.awardTip('6001', 'Uli', s, new Date(Date.UTC(2030, 5, 4))), null, 'hat schon gewählt');
    assert.equal(await aw.awardTip('6999', 'Fremd', s, new Date(Date.UTC(2030, 5, 4))), null, 'kein Gewinner');
    assert.equal(await aw.awardTip('6003', 'Wim', s, new Date(Date.UTC(2030, 5, 11))), null, 'Frist vorbei');
    // beim echten Check-in (die Frist läuft laut Datenstand bis 2030) erscheint die Erinnerung im Chat
    const state = await db.get('config/state');
    await webhook(signed('notification', { subscription: { type: 'channel.channel_points_custom_reward_redemption.add' }, ...redemption('aw-ci-1', '6003', 'Wim', state.rewardId) }));
    assert.match(chats().at(-1), /Wim, du warst im .* unter den Top 4/);
  });

  await test('Bot-Schnittstelle /api/community/award: Gewinner mit Discord-ID und Stand der Wahl, nur mit Geheimwort', async () => {
    const community = (await import('../netlify/functions/community.mjs')).default;
    const get = (secret) => community(new Request(BASE + '/api/community/award', { headers: secret ? { authorization: `Bearer ${secret}` } : {} }));
    assert.equal((await get()).status, 401); assert.equal((await get('falsch')).status, 401);
    const res = await (await get('geheimwort-12345')).json();
    assert.equal(res.enabled, true); assert.equal(res.award.month, '2030-05'); assert.equal(res.award.open, true);
    assert.match(res.award.url, /\/einlaufsound$/);
    assert.deepEqual(res.award.winners.map((w) => [w.name, w.discordId, w.chosen, w.sound]), [
      ['Uli', '700000006001', true, 'Gong'], ['Vera', '700000006002', false, null], ['Wim', '700000006003', false, null], ['Xaver', '700000006004', false, null]]);
    await com.removeLink({ twitchId: '6002' });
    assert.equal((await (await get('geheimwort-12345')).json()).award.winners[1].discordId, null, 'ohne Verknüpfung keine Discord-ID');
    await api('PUT', 'settings', { awardEnabled: false });
    assert.deepEqual(await (await get('geheimwort-12345')).json(), { enabled: false, award: null });
    await api('PUT', 'settings', { awardEnabled: true });
  });

  await test('Broadcaster gewinnt nie; Neu ziehen: zufällig aus den nächstbesten, ohne Broadcaster und ohne bisherige Gewinner', async () => {
    const s = await getSettings();
    // April 2030: der Broadcaster (999) hat die meisten Punkte, danach Ada, Bo, Cy, Di, Ed, Flo, Gus, Hal
    const apr = [['999', 'Streamerin', 500], ['6101', 'Ada', 90], ['6102', 'Bo', 80], ['6103', 'Cy', 70], ['6104', 'Di', 60], ['6105', 'Ed', 50], ['6106', 'Flo', 40], ['6107', 'Gus', 30], ['6108', 'Hal', 20]];
    for (const [id, name, pts] of apr) {
      await com.saveLink({ discordId: `70000000${id}`, discordName: name + 'DC', twitchId: id, twitchName: name });
      await db.set(`cmonth/2030-04/${id}`, { name, msgs: pts, days: 0, lastDay: null, dayMsgs: 0, lastAt: 0 });
    }
    const rec = await aw.ensureAward(s, new Date(Date.UTC(2030, 4, 5, 12)));
    assert.equal(rec.month, '2030-04');
    assert.deepEqual(rec.winners.map((w) => w.name), ['Ada', 'Bo', 'Cy'], 'der Broadcaster ist ausgeschlossen, die Nächsten rücken auf');
    assert.equal((await api('POST', 'catalog/award/2030-04/9999/reroll', {})).status, 404, 'kein Gewinner');
    assert.equal((await api('POST', 'catalog/award/kaputt/6101/reroll', {})).status, 400);
    const before = chats().length;
    const r = await (await api('POST', 'catalog/award/2030-04/6102/reroll', {})).json();
    assert.equal(r.ok, true);
    assert.ok(['Di', 'Ed', 'Flo', 'Gus', 'Hal'].includes(r.winner.name), 'aus den nächsten fünf');
    assert.notEqual(r.winner.name, 'Streamerin');
    const after = await db.get('award/2030-04');
    assert.deepEqual(after.winners.map((w) => w.place), [1, 2, 3], 'Platz bleibt');
    assert.equal(after.winners[1].name, r.winner.name); assert.deepEqual(after.replaced, ['6102']);
    assert.match(chats().at(-1), new RegExp(`Neu gezogen: @${r.winner.name} rückt für Bo`)); assert.equal(chats().length, before + 1);
    assert.ok((await aw.openAwardFor(after.winners[1].twitchId))?.winner.rerolled, 'Ersatz kann wählen (eigene Frist ab jetzt)');
    assert.equal(await aw.openAwardFor('6102'), null, 'der Ersetzte nicht mehr');
    // der Pool ist endlich: nach genug Ziehungen ist niemand mehr übrig, ersetzte Personen kommen nicht zurück
    let last;
    for (let i = 0; i < 8; i++) last = await api('POST', `catalog/award/2030-04/${(await db.get('award/2030-04')).winners[1].twitchId}/reroll`, {});
    assert.equal(last.status, 409, 'niemand mehr da');
  });

  await test('Einlaufsound von Hand vergeben: ewig, mit Laufzeit, nur Laufzeit ändern, Kauf-Verlängerung bei ewig abgelehnt', async () => {
    await api('PUT', 'settings', { entrySoundEnabled: true });
    const s = await getSettings();
    assert.equal((await api('POST', 'entrysound/grant', { login: '7001', permanent: true })).status, 400, 'ohne Datei und ohne bisherigen Sound');
    assert.equal((await api('POST', 'entrysound/grant', { login: '7001', data: wav, months: 0 })).status, 400, 'ohne Laufzeit');
    assert.equal((await api('POST', 'entrysound/grant', { login: '7001', data: Buffer.from('kein Ton').toString('base64'), permanent: true })).status, 400, 'nur Audio');
    const ok = await (await api('POST', 'entrysound/grant', { login: '7001', name: 'Frau', data: wav, fileName: 'frau.wav', permanent: true })).json();
    assert.equal(ok.ok, true); assert.equal(ok.permanent, true);
    const a = await es.activeSoundFor('7001', s, new Date(Date.UTC(2090, 0, 1)));
    assert.match(a.url, /^\/api\/einlaufsound\/audio\?id=7001/, 'gilt noch in 60 Jahren');
    const row = (await (await api('GET', 'entrysound')).json()).entries.find((e) => e.id === '7001');
    assert.equal(row.status, 'active'); assert.equal(row.permanent, true);
    assert.equal(es.fmtDate(ok.validUntil, s), 'unbegrenzt');
    // nur die Laufzeit ändern, Datei bleibt
    const v = (await db.get('entrysound/7001')).soundVersion;
    const t = await (await api('POST', 'entrysound/grant', { login: '7001', months: 3 })).json();
    assert.equal(t.permanent, false); assert.equal((await db.get('entrysound/7001')).soundVersion, v, 'Datei unverändert');
    assert.ok(Math.abs((Date.parse(t.validUntil) - Date.now()) / (30.4375 * 86_400_000) - 3) < 0.1);
    // offener Kauf blockiert die manuelle Vergabe
    await db.set('entrysound/7002', { id: '7002', name: 'Kauf', uploadsLeft: 1, purchase: { redemptionId: 'r', rewardId: 'w', at: new Date().toISOString() } });
    assert.equal((await api('POST', 'entrysound/grant', { login: '7002', data: wav, permanent: true })).status, 409);
    await api('DELETE', 'entrysound/7001'); await db.delete('entrysound/7002');
    await api('PUT', 'settings', { entrySoundEnabled: false });
  });

  await test('Bot: Ankündigung der Top des Monats noch einmal in den Chat, Gewinner mit @, nur solange eine Frist läuft', async () => {
    const community = (await import('../netlify/functions/community.mjs')).default;
    const post = (secret) => community(new Request(BASE + '/api/community/award/announce', { method: 'POST', headers: secret ? { authorization: `Bearer ${secret}`, 'content-type': 'application/json' } : {}, body: '{}' }));
    assert.equal((await post()).status, 401);
    await api('PUT', 'settings', { awardEnabled: true, chatEnabled: true });
    const before = chats().length;
    const res = await post('geheimwort-12345');
    if (res.status === 200) { // eine Auswahl läuft (frisch gezogener Ersatz)
      assert.equal(chats().length, before + 1); assert.match(chats().at(-1), /@\w+/);
    } else assert.equal(res.status, 409, 'ohne laufende Frist keine Ankündigung');
    // mit laufender Frist
    const key = (await db.list('award/')).slice(-1)[0];
    const a = await db.get(key); const keep = a.deadline;
    a.deadline = new Date(Date.now() + 3 * 86_400_000).toISOString(); a.winners.forEach((w) => delete w.deadline); await db.set(key, a);
    const ok = await (await post('geheimwort-12345')).json();
    assert.equal(ok.ok, true); assert.match(chats().at(-1), /1\. @\w+/, 'Gewinner mit @');
    a.deadline = new Date(Date.now() - 86_400_000).toISOString(); await db.set(key, a);
    assert.equal((await post('geheimwort-12345')).status, 409, 'Frist vorbei');
    a.deadline = keep; await db.set(key, a);
  });

  await test('Admin: Ankündigung erneut in den Chat nur mit laufender Frist', async () => {
    await api('PUT', 'settings', { awardEnabled: true, chatEnabled: true });
    const key = (await db.list('award/')).slice(-1)[0]; const a = await db.get(key); const keep = JSON.stringify(a);
    a.deadline = new Date(Date.now() + 3 * 86_400_000).toISOString(); a.winners.forEach((w) => delete w.deadline); await db.set(key, a);
    const before = chats().length;
    const ok = await (await api('POST', 'catalog/announce', {})).json();
    assert.equal(ok.ok, true); assert.equal(chats().length, before + 1); assert.match(chats().at(-1), /1\. @\w+/);
    a.deadline = new Date(Date.now() - 86_400_000).toISOString(); await db.set(key, a);
    assert.equal((await api('POST', 'catalog/announce', {})).status, 409, 'Frist vorbei');
    await db.set(key, JSON.parse(keep));
  });

  await test('Admin: Gewinner mit Wahl in der Übersicht, Vormonat ist schon abgeschlossen, Backup enthält Katalog und Gewinner', async () => {
    const list = await (await api('GET', 'catalog')).json();
    const may = list.awards.find((x) => x.month === '2030-05');
    assert.deepEqual(may.winners.map((w) => [w.name, w.choice]), [['Uli', 'Gong'], ['Vera', null], ['Wim', null], ['Xaver', null]]);
    const closed = await (await api('POST', 'catalog/close', {})).json();
    assert.equal(closed.ok, true);
    await api('DELETE', `catalog/${gong.id}`);
    assert.equal(await es.activeSoundFor('6001', await getSettings()), null, 'gelöschter Katalog-Sound: normaler Ton');
    const b = await (await admin(adminReq('GET', 'backup?media=1', null, cookie))).json();
    for (const prefix of ['award/', 'awardsound/', 'catalog/', 'config/catalog']) assert.ok(Object.keys(b.entries).some((k) => k.startsWith(prefix)), prefix);
    await api('PUT', 'settings', { awardEnabled: false });
    assert.equal((await api('POST', 'catalog/close', {})).status, 400, 'ausgeschaltet');
  });
  delete process.env.LINK_SECRET;
}

await test('Abspiel-Reihenfolge: nacheinander in der Reihenfolge des Eintreffens, Freigabe, abgelaufene Wartende', async () => {
  const { claim, release } = await import('../netlify/lib/belohnungen/playlock.mjs');
  await db.delete('config/playlock');
  const T = 1_000_000;
  assert.deepEqual(await claim({ id: 'alert', at: T, ms: 5000 }, T), { wait: 0 });
  // Soundboard meldet sich als Zweites, Einlaufsound als Drittes: beide müssen warten
  assert.ok((await claim({ id: 'sound', at: T + 10, ms: 3000 }, T + 100)).wait > 0);
  assert.ok((await claim({ id: 'entry', at: T + 20, ms: 3000 }, T + 150)).wait > 0);
  // Alert ist früh fertig: der Einlaufsound darf nicht vor dem Soundboard dran sein
  await release({ id: 'alert' }, T + 1000);
  assert.ok((await claim({ id: 'entry', at: T + 20, ms: 3000 }, T + 1100)).wait > 0, 'Soundboard war zuerst');
  assert.deepEqual(await claim({ id: 'sound', at: T + 10, ms: 3000 }, T + 1200), { wait: 0 });
  assert.ok((await claim({ id: 'entry', at: T + 20, ms: 3000 }, T + 1300)).wait > 0);
  // Ohne Freigabe endet die Sperre nach der angegebenen Länge
  assert.deepEqual(await claim({ id: 'entry', at: T + 20, ms: 3000 }, T + 1200 + 3001), { wait: 0 });
  // Ein Wartender, der verschwindet (Seite neu geladen), blockiert nicht ewig
  await release({ id: 'entry' }, T + 5000);
  assert.ok((await claim({ id: 'weg', at: T + 6000, ms: 1000 }, T + 6000)).wait === 0);
  assert.ok((await claim({ id: 'gone', at: T + 6001, ms: 1000 }, T + 6100)).wait > 0);
  assert.deepEqual(await claim({ id: 'spaet', at: T + 20000, ms: 1000 }, T + 20000), { wait: 0 }, 'Wartender nach Ablauf entfernt');
  await db.delete('config/playlock');
  const fn = (await import('../netlify/functions/playlock.mjs')).default;
  assert.equal((await fn(new Request(BASE + '/api/playlock', { method: 'GET' }))).status, 405);
  assert.equal((await fn(new Request(BASE + '/api/playlock', { method: 'POST', body: '{}' }))).status, 400);
  assert.deepEqual(await (await fn(new Request(BASE + '/api/playlock', { method: 'POST', body: JSON.stringify({ id: 'x', ms: 100 }) }))).json(), { wait: 0 });
});

await test('Commands: anlegen, Befehl mit Rolle und Abklingzeit, Stichwort, mehrere Aktionen nacheinander', async () => {
  await db.delete('config/commands');
  await admin(adminReq('PUT', 'settings', { chatEnabled: true, chatCommands: true, commandCooldown: 0 }, cookie));
  const api = (m, p, b) => admin(adminReq(m, p, b, cookie));
  const cmdMsg = async (text, { id = 'c7', name = 'Chatty', badges = [], mid } = {}) => {
    const before = chats().length;
    const ev = { subscription: { type: 'channel.chat.message' }, event: { broadcaster_user_id: '999', chatter_user_id: id, chatter_user_name: name, badges, message_id: mid ?? 'cm-' + chatN, message: { text } } };
    assert.equal((await webhook(signed('notification', ev, { id: 'cm-' + chatN++ }))).status, 204);
    return chats().slice(before);
  };
  assert.equal((await api('POST', 'commands', { trigger: { type: 'command', word: '' }, actions: [{ type: 'chat', text: 'x' }] })).status, 400, 'Befehl fehlt');
  assert.equal((await api('POST', 'commands', { trigger: { type: 'command', word: 'ant' }, actions: [{ type: 'chat', text: '' }] })).status, 400, 'Aktion ohne Inhalt');
  const made = await (await api('POST', 'commands', {
    name: 'Ant', trigger: { type: 'command', word: 'Ant' }, role: 'all', cooldown: 30,
    actions: [{ type: 'chat', text: 'Hallo {user}, du sagst: {args}' }, { type: 'alert', title: 'Ant!', message: '{user} fragt {args}' }],
  })).json();
  assert.equal(made.trigger.word, '!ant', 'Ausrufezeichen und Kleinschreibung ergänzt');
  assert.equal((await api('POST', 'commands', { trigger: { type: 'command', word: '!ANT' }, actions: [{ type: 'chat', text: 'y' }] })).status, 400, 'Befehl doppelt');

  const cur = await cursor();
  assert.deepEqual(await cmdMsg('!ant ob das klappt'), ['Hallo Chatty, du sagst: ob das klappt']);
  const ev = await eventsSince(cur);
  assert.deepEqual(ev, [{ type: 'alert', kind: 'command', user: 'Chatty', title: 'Ant!', message: 'Chatty fragt ob das klappt' }]);
  assert.deepEqual(await cmdMsg('!ant nochmal', { id: 'c8', name: 'Zweiter' }), [], 'Abklingzeit gilt für alle');
  await db.delete(`cooldown/cmd-${made.id}`);

  // Rolle: nur Mods (Abzeichen), der Kanalinhaber zählt immer
  await api('PUT', `commands/${made.id}`, { role: 'mod', cooldown: 0 });
  assert.deepEqual(await cmdMsg('!ant x'), [], 'ohne Abzeichen');
  assert.equal((await cmdMsg('!ant x', { badges: [{ set_id: 'moderator', id: '1' }] })).length, 1);
  assert.equal((await cmdMsg('!ant x', { id: '999', name: 'Boss' })).length, 1, 'Kanalinhaber');
  assert.deepEqual(await cmdMsg('!ant x', { id: 'c9', name: 'Sub', badges: [{ set_id: 'subscriber', id: '0' }] }), [], 'Sub ist kein Mod');

  // Stichwort: ganzes Wort, nie auf den Kanalinhaber (der Bot schreibt als Kanalinhaber)
  await api('PUT', `commands/${made.id}`, { enabled: false });
  const kw = await (await api('POST', 'commands', { trigger: { type: 'keyword', word: 'Lurk' }, cooldown: 0, actions: [{ type: 'chat', text: 'Viel Spaß, {user}!' }] })).json();
  assert.deepEqual(await cmdMsg('ich lurke nur'), [], 'nur ganze Wörter');
  assert.deepEqual(await cmdMsg('Ich gehe lurk, bis später!'), ['Viel Spaß, Chatty!']);
  assert.deepEqual(await cmdMsg('lurk', { id: '999', name: 'Boss' }), [], 'Kanalinhaber löst kein Stichwort aus');
  await admin(adminReq('PUT', 'settings', { creditsIgnore: 'chatty' }, cookie));
  assert.deepEqual(await cmdMsg('lurk'), [], 'ignorierte Namen (Bots) lösen nichts aus');
  await admin(adminReq('PUT', 'settings', { creditsIgnore: 'nightbot' }, cookie));
  const dupMsg = await cmdMsg('lurk', { mid: 'gleich' }); const again = await cmdMsg('lurk', { mid: 'gleich' });
  assert.equal(dupMsg.length, 1); assert.deepEqual(again, [], 'doppelt zugestellt, nur einmal');

  // Chat-Befehle aus: alles schweigt; Chat aus: nur der Alert
  await api('PUT', `commands/${kw.id}`, { cooldown: 0 });
  await admin(adminReq('PUT', 'settings', { chatCommands: false }, cookie));
  assert.deepEqual(await cmdMsg('lurk'), []);
  await admin(adminReq('PUT', 'settings', { chatCommands: true }, cookie));

  // Test-Knopf, Liste, Löschen
  const cur2 = await cursor();
  await api('PUT', `commands/${made.id}`, { enabled: true });
  assert.equal((await api('POST', `commands/${made.id}/test`, { user: 'Probe' })).status, 200);
  assert.equal((await eventsSince(cur2))[0].message, 'Probe fragt Beispiel');
  const all = await (await api('GET', 'commands')).json();
  assert.equal(all.commands.length, 2);
  assert.equal((await api('DELETE', `commands/${kw.id}`)).status, 200);
  assert.equal((await api('PUT', 'commands/zzzzzzzz', {})).status, 404);
  assert.equal((await admin(adminReq('GET', 'commands'))).status, 401, 'ohne Login');
});

await test('Commands: Timer läuft nur bei Chat-Aktivität, nie doppelt ohne neue Nachrichten, Sound-Aktion nur mit Ton', async () => {
  const { tickTimers, recordPulse } = await import('../netlify/lib/chat/commands.mjs');
  await db.delete('config/commands'); await db.delete('state/chatpulse');
  const settings = await getSettings();
  const api = (m, p, b) => admin(adminReq(m, p, b, cookie));
  const timer = await (await api('POST', 'commands', { trigger: { type: 'timer', minutes: 10, minMessages: 2 }, actions: [{ type: 'alert', title: 'Ping', message: 'Schön, dass ihr da seid' }] })).json();
  assert.deepEqual(timer.trigger, { type: 'timer', minutes: 10, minMessages: 2 });
  const T = Date.now();
  const alerts = async (cur) => (await eventsSince(cur)).filter((e) => e.kind === 'command');
  let cur = await cursor();
  assert.equal(await tickTimers(settings, T), 0, 'ohne Chat nichts');
  await recordPulse(T - 1000);
  assert.equal(await tickTimers(settings, T), 0, 'eine Nachricht reicht nicht');
  await recordPulse(T - 500);
  assert.equal(await tickTimers(settings, T), 1);
  assert.equal((await alerts(cur)).length, 1);
  cur = await cursor();
  assert.equal(await tickTimers(settings, T + 11 * 60_000), 0, 'Zeit vorbei, aber seit dem letzten Mal niemand geschrieben');
  await recordPulse(T + 11 * 60_000 - 200); await recordPulse(T + 11 * 60_000 - 100);
  assert.equal(await tickTimers(settings, T + 5 * 60_000), 0, 'Intervall noch nicht vorbei');
  assert.equal(await tickTimers(settings, T + 11 * 60_000), 1);
  assert.equal((await alerts(cur)).length, 1);
  await api('PUT', `commands/${timer.id}`, { enabled: false });
  await recordPulse(T + 30 * 60_000); await recordPulse(T + 30 * 60_000);
  assert.equal(await tickTimers(settings, T + 31 * 60_000), 0, 'ausgeschaltet');

  // Sound-Aktion: nur Einträge mit Ton
  const snd = await (await api('POST', 'commands', { trigger: { type: 'command', word: '!horn' }, actions: [{ type: 'sound', soundId: 'deadbeef' }] })).json();
  const cur3 = await cursor();
  await api('POST', `commands/${snd.id}/test`, {});
  assert.deepEqual(await eventsSince(cur3), [], 'unbekannter oder tonloser Sound wird übersprungen');
  await db.delete('config/commands'); await db.delete('state/chatpulse');
});

// ---- Sport-Scoreboard
const sportPub = (await import('../netlify/functions/sport.mjs')).default;
await test('Sport: Einheiten eintragen, Zeiträume, Summen und Scoreboard-Daten', async () => {
  const sp = async (method, p, body) => { const r = await admin(adminReq(method, 'sport' + p, body, cookie)); return { status: r.status, ...(await r.json()) }; };
  const pub = async () => (await sportPub(new Request(BASE + '/api/sport'))).json();
  assert.equal((await admin(adminReq('GET', 'sport'))).status, 401, 'ohne Login gesperrt');
  assert.equal((await pub()).show, false, 'standardmäßig unsichtbar');
  assert.deepEqual((await pub()).totals, { count: 0, seconds: 0, distanceKm: 0, calories: 0, heartRate: 0 });
  assert.equal((await sp('POST', '/log', { heartRate: 120 })).status, 400, 'ohne Zeit nicht möglich');

  const today = streamDay(await getSettings());
  await sp('POST', '/log', { day: today, title: 'Laufband', minutes: '30', heartRate: '142', distanceKm: '6,35', calories: 412.4 });
  await sp('POST', '/log', { day: '2020-01-01', minutes: 30, heartRate: 100, distanceKm: 10, calories: 200 });
  const bad = await sp('POST', '/log', { day: 'kaputt', minutes: 5, heartRate: 999, distanceKm: -5 });
  assert.equal(bad.status, 200);
  assert.equal(bad.log.find((e) => e.seconds === 300).day, today, 'ungültiges Datum wird durch heute ersetzt');
  assert.equal(bad.log.find((e) => e.seconds === 300).heartRate, 250, 'Puls wird begrenzt');

  let st = await sp('GET', '');
  assert.equal(st.log.length, 3);
  assert.equal(st.log[2].day, '2020-01-01', 'neueste zuerst');
  assert.equal(st.totals.count, 3);
  assert.equal(st.totals.calories, 612);
  assert.equal(st.totals.distanceKm, 16.35);

  await sp('PUT', '/config', { show: true, title: 'Laufband-Wochen', period: 'month' });
  let v = await pub();
  assert.deepEqual([v.show, v.title, v.periodLabel, v.totals.count], [true, 'Laufband-Wochen', 'Dieser Monat', 2], 'nur Einheiten dieses Monats');
  assert.equal(v.totals.heartRate, Math.round((142 * 1800 + 250 * 300) / 2100), 'Puls ist nach Dauer gewichtet');
  await sp('PUT', '/config', { period: 'all' });
  v = await pub();
  assert.equal(v.totals.count, 3);
  assert.equal(v.recent.length, 3);
  assert.equal((await sp('PUT', '/config', { period: 'quatsch' })).config.period, 'all', 'ungültiger Zeitraum wird ignoriert');

  assert.equal((await sp('DELETE', '/log/zzzz')).status, 404);
  for (const e of st.log) st = await sp('DELETE', `/log/${e.id}`);
  assert.equal(st.log.length, 0);
  await db.delete('sport/config');
});

// ---- Automatische Sicherung
await test('Auto-Sicherung: einmal pro Tag ab der Uhrzeit, alte werden gelöscht, Status und Knopf im Admin', async () => {
  const ab = await import('../netlify/lib/system/autobackup.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wache-backup-'));
  process.env.BACKUP_DIR = dir;
  await admin(adminReq('PUT', 'settings', { backupKeep: 2, backupHour: 3 }, cookie));
  const at = (iso) => new Date(iso);
  assert.equal(await ab.backupTick(at('2026-11-12T01:00:00Z')), null, 'vor 3 Uhr (Berliner Zeit 2 Uhr) nichts');
  assert.deepEqual(await ab.backupTick(at('2026-11-12T10:00:00Z')), { ok: true, name: 'stadtwache-2026-11-12.json' });
  assert.equal(await ab.backupTick(at('2026-11-12T20:00:00Z')), null, 'am selben Tag nur einmal');
  for (const d of ['13', '14', '15']) await ab.backupTick(at(`2026-11-${d}T10:00:00Z`));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['stadtwache-2026-11-14.json', 'stadtwache-2026-11-15.json'], 'nur die letzten zwei bleiben');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'stadtwache-2026-11-15.json'), 'utf8'));
  assert.equal(saved.format, 'stadtwache-backup');
  assert.ok(saved.entries['config/settings'], 'Einstellungen sind drin');

  const st = await (await admin(adminReq('GET', 'backup/status', null, cookie))).json();
  assert.equal(st.available, true); assert.equal(st.dir, dir); assert.equal(st.files.length, 2); assert.equal(st.files[0].name, 'stadtwache-2026-11-15.json'); assert.equal(st.lastError, null);
  assert.equal((await admin(adminReq('GET', 'backup/status'))).status, 401, 'nur mit Anmeldung');
  const now = await (await admin(adminReq('POST', 'backup/now', {}, cookie))).json();
  assert.equal(now.ok, true);

  fs.chmodSync(dir, 0o500); // Ordner nicht beschreibbar: Fehler wird gemerkt und angezeigt
  if (process.getuid?.() !== 0) {
    assert.equal((await ab.runBackupNow(at('2026-11-20T10:00:00Z'))).ok, false);
    assert.match((await (await admin(adminReq('GET', 'backup/status', null, cookie))).json()).lastError, /EACCES|permission/i);
  }
  fs.chmodSync(dir, 0o700);
  await admin(adminReq('PUT', 'settings', { backupAutoEnabled: false }, cookie));
  assert.equal(await ab.backupTick(at('2026-12-01T10:00:00Z')), null, 'ausgeschaltet');
  await admin(adminReq('PUT', 'settings', { backupAutoEnabled: true, backupKeep: 7 }, cookie));
  delete process.env.BACKUP_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- Glitzerfarbe
await test('Chat-Leiste: !glitter <Farbe> stellt die Glitzerfarbe ein, auto und !reset nehmen sie weg, unbekannte Farben ändern nichts', async () => {
  const { getSettings } = await import('../netlify/lib/kern/settings.mjs');
  const { handleChat } = await import('../netlify/lib/chat/chat.mjs');
  await admin(adminReq('PUT', 'settings', { chatOverlayEnabled: true, chatOverlaySeconds: 0, chatOverlayMax: 10 }, cookie));
  await db.delete('chatlog');
  const say = async (text) => handleChat({ broadcaster_user_id: '999', chatter_user_id: 'gc1', chatter_user_name: 'Gold', badges: [{ set_id: 'vip' }], message_id: crypto.randomUUID(), message: { text, fragments: [{ type: 'text', text }] } }, await getSettings());
  const pub = async () => (await (await import('../netlify/functions/chatlog.mjs')).default(new Request(BASE + '/api/chatlog'))).json();
  const last = async () => (await pub()).messages.at(-1);
  await say('!glitter gold'); await say('hallo');
  assert.deepEqual([(await last()).s, (await last()).gl], [true, '#f2b705'], 'Farbe gesetzt und Glitzer an');
  await say('!glitter'); await say('aus');
  assert.equal((await last()).s, false, 'ohne Farbe schaltet es um');
  assert.equal((await last()).gl, '#f2b705', 'die Farbe bleibt gemerkt');
  await say('!glitter blabla'); assert.equal((await db.get('chatstyle/gc1')).glitter, false, 'unbekannte Farbe: nichts passiert');
  await say('!glitter #ff0000'); assert.equal((await db.get('chatstyle/gc1')).glitterColor, '#ff0000');
  await say('hallo'); assert.equal((await pub()).messages.every((m) => m.gl === '#ff0000'), true, 'auch schon sichtbare Nachrichten übernehmen die neue Farbe');
  await say('!glitter auto'); assert.equal((await db.get('chatstyle/gc1')).glitterColor, null);
  await say('x'); assert.equal('gl' in (await last()), false);
  await say('!glitter rot'); await say('!reset');
  assert.deepEqual([(await db.get('chatstyle/gc1')).glitter, (await db.get('chatstyle/gc1')).glitterColor], [false, null], '!reset setzt auch die Glitzerfarbe zurück');
  await db.delete('chatlog'); await db.delete('chatstyle/gc1');
  await admin(adminReq('PUT', 'settings', { chatOverlayEnabled: false }, cookie));
});

// ---- Update-Knopf
await test('Updates: Version anzeigen, ohne Einrichtung gesperrt, Watchtower anstoßen (fertig, läuft, Fehler)', async () => {
  const upd = (m) => admin(adminReq(m, 'update', m === 'GET' ? null : {}, cookie));
  assert.equal((await admin(adminReq('GET', 'update'))).status, 401, 'nur mit Anmeldung');
  assert.deepEqual(await (await upd('GET')).json(), { commit: null, builtAt: null, configured: false });
  assert.equal((await upd('POST')).status, 503, 'ohne WATCHTOWER_URL nichts zu tun');
  Object.assign(process.env, { BUILD_SHA: 'abc1234def', BUILD_DATE: '2026-11-11T18:00:00Z', WATCHTOWER_URL: 'http://watchtower.test:8081/', WATCHTOWER_TOKEN: 'wt-geheim', WATCHTOWER_WAIT_MS: '50' });
  assert.deepEqual(await (await upd('GET')).json(), { commit: 'abc1234def', builtAt: '2026-11-11T18:00:00Z', configured: true });
  const before = calls.length;
  assert.deepEqual(await (await upd('POST')).json(), { done: true });
  assert.equal(calls[before].path, '/v1/update');
  wtMode = 'slow';
  assert.deepEqual(await (await upd('POST')).json(), { started: true }, 'wird die Stadtwache ersetzt, antwortet Watchtower nie');
  wtMode = 'down';
  assert.equal((await upd('POST')).status, 502, 'Watchtower nicht erreichbar');
  wtMode = 'empty';
  const none = await upd('POST');
  assert.equal(none.status, 502, 'nichts gefunden darf nicht als „aktuell“ gelten');
  assert.match((await none.json()).error, /keinen Container/);
  wtMode = 'ok';
  process.env.WATCHTOWER_TOKEN = 'falsch';
  const bad = await upd('POST');
  assert.equal(bad.status, 502);
  assert.match((await bad.json()).error, /Schlüssel/);
  for (const k of ['BUILD_SHA', 'BUILD_DATE', 'WATCHTOWER_URL', 'WATCHTOWER_TOKEN', 'WATCHTOWER_WAIT_MS']) delete process.env[k];
});

// ---- Chat-Leiste (/chat)
const chatlogPub = (await import('../netlify/functions/chatlog.mjs')).default;
await test('Chat-Leiste: standardmäßig aus, zeigt Nachrichten mit Emotes, versteckt Befehle und Bots, kürzt und läuft ab', async () => {
  const cl = await import('../netlify/lib/chat/chatlog.mjs');
  const pub = async () => (await chatlogPub(new Request(BASE + '/api/chatlog'))).json();
  const ev = (name, message, extra = {}) => ({ broadcaster_user_id: '999', chatter_user_id: 'u-' + name, chatter_user_name: name, message_id: crypto.randomUUID(), message, ...extra });
  const send = (e) => webhook(signed('notification', { subscription: { type: 'channel.chat.message' }, event: e }, { id: 'cl-' + e.message_id }));

  assert.deepEqual(await pub(), { enabled: false, seconds: 0, max: 10, messages: [] }, 'standardmäßig aus');
  await send(ev('Anna', { text: 'unsichtbar' }));
  assert.deepEqual((await pub()).messages, [], 'ausgeschaltet merkt sich niemand etwas');

  assert.equal((await admin(adminReq('PUT', 'settings', { chatOverlayEnabled: true, chatOverlayMax: 2, chatOverlaySeconds: 60, creditsIgnore: 'Nightbot' }, cookie))).status, 200);
  await send(ev('Anna', { text: '!farbe #ff0000' }));
  await send(ev('Anna', { text: 'Hallo Kappa', fragments: [{ type: 'text', text: 'Hallo ' }, { type: 'emote', text: 'Kappa', emote: { id: '25' } }] }));
  await send(ev('Ben', { text: '!streak' }));
  await send(ev('Nightbot', { text: 'Folgt bitte' }));
  let v = await pub();
  assert.equal(v.enabled, true);
  assert.deepEqual(v.messages.map((m) => m.n), ['Anna'], 'Befehle und Bots erscheinen nicht');
  assert.deepEqual(v.messages[0].m, [{ x: 'Hallo ' }, { e: '25' }]);
  assert.equal(v.messages[0].c, '#ff0000');

  assert.deepEqual([v.messages[0].g, v.messages[0].s], [false, false]);
  await send(ev('Anna', { text: '!glitter' }));
  await send(ev('Anna', { text: 'ohne Abo' }));
  assert.equal((await pub()).messages.at(-1).s, false, 'Glitzer nur mit Abo, VIP oder Mod');
  await send(ev('Zoe', { text: '!verlauf' }, { badges: [{ set_id: 'subscriber', id: '1', info: '3' }] }));
  await send(ev('Zoe', { text: 'mit Abo' }, { badges: [{ set_id: 'subscriber', id: '1', info: '3' }] }));
  assert.equal((await pub()).messages.at(-1).g, true, 'Abo darf Verlauf');
  await send(ev('Zoe', { text: '!reset' }));
  await send(ev('Zoe', { text: 'zurückgesetzt' }));
  assert.equal((await pub()).messages.at(-1).g, false, '!reset setzt zurück');
  assert.deepEqual((await pub()).messages.filter((m) => m.n === 'Zoe').map((m) => m.g), [false, false], 'auch schon sichtbare Nachrichten übernehmen den aktuellen Stil');
  assert.ok((await pub()).messages.every((m) => !('u' in m) && !('p' in m)), 'Twitch-ID und Rechte gehen nicht nach außen');
  await send(ev('Ehrlich', { text: '!glitter' }, {}));
  await db.delete('chatlog');

  const dup = ev('Cleo', { text: 'doppelt' });
  await send(dup); await send(dup);
  assert.equal((await pub()).messages.filter((m) => m.n === 'Cleo').length, 1, 'doppelt zugestellt zählt einmal');
  await send(ev('Dennis', { text: 'vier' }));
  assert.deepEqual((await pub()).messages.map((m) => m.n), ['Cleo', 'Dennis'], 'höchstens so viele wie eingestellt, die neuesten');

  assert.equal(cl.pieces({ text: 'x'.repeat(500) }).map((p) => p.x).join('').length, 200, 'lange Nachrichten werden gekürzt');
  const settings = await (await import('../netlify/lib/kern/settings.mjs')).getSettings();
  assert.deepEqual((await cl.publicView(settings, Date.now() + 61_000)).messages, [], 'nach Ablauf der Zeit weg');
  assert.equal((await admin(adminReq('PUT', 'settings', { chatOverlayEnabled: false }, cookie))).status, 200);
  await db.delete('chatlog');
  for (const id of ['u-Anna', 'u-Zoe', 'u-Ehrlich']) await db.delete(`chatstyle/${id}`);
});

// ---- Alpakas im Overlay
const alpakasPub = (await import('../netlify/functions/alpakas.mjs')).default;
await test('Alpakas: Farben erkennen, Chatter laufen mit, Reward färbt, unbekannte Farbe gibt Punkte zurück', async () => {
  const al = await import('../netlify/lib/belohnungen/alpaca.mjs');
  assert.equal(al.parseColor('Rot'), '#e03a3a');
  assert.equal(al.parseColor('mach es bitte TÜRKIS'), '#27c9c0', 'Umlaute und Satz');
  assert.equal(al.parseColor('grün'), '#3fbf5f');
  assert.equal(al.parseColor('#FF8800'), '#ff8800');
  assert.equal(al.parseColor('#f80'), '#ff8800', 'Kurzform mit #');
  assert.equal(al.parseColor('00ff7f'), '#00ff7f', 'sechs Zeichen auch ohne #');
  assert.equal(al.parseColor('add'), null, 'drei Zeichen ohne # sind kein Hex-Code');
  assert.equal(al.parseColor('blabla'), null);
  assert.equal(al.parseColor(''), null);
  assert.match(al.parseColor('zufall'), /^#[0-9a-f]{6}$/);
  assert.ok(al.NATURAL.includes(al.colorFor('12345', null)), 'ohne Kauf ein natürlicher Ton');
  assert.equal(al.colorFor('12345', '#ff0000'), '#ff0000');

  const pub = async () => (await alpakasPub(new Request(BASE + '/api/alpakas'))).json();
  assert.deepEqual(await pub(), { enabled: false, alpacas: [] }, 'standardmäßig aus');
  await chatMsg('hallo', 'a1', 'Alpha');
  assert.deepEqual((await pub()).alpacas, [], 'ausgeschaltet merkt sich niemand etwas');

  assert.equal((await admin(adminReq('PUT', 'settings', { alpacaEnabled: true, alpacaMax: 2 }, cookie))).status, 200);
  const setupRes = await admin(adminReq('POST', 'setup', {}, cookie));
  const setup = await setupRes.json();
  assert.equal(setupRes.status, 200, JSON.stringify(setup));
  assert.equal(setup.alpaca, 'Alpaka färben');
  const state = await db.get('config/state');
  const reward = rewards.find((r) => r.id === state.alpacaRewardId);
  assert.equal(reward.cost, 500);
  const created = calls.filter((c) => c.path.endsWith('/custom_rewards') && c.method === 'POST').find((c) => c.body.title === 'Alpaka färben');
  assert.equal(created.body.is_user_input_required, true, 'Zuschauer schreibt die Farbe dazu');
  assert.ok(subs.some((x) => x.condition.reward_id === state.alpacaRewardId), 'Webhook für den Reward');
  assert.ok(subs.some((x) => x.transport && x.condition.user_id === '999'), 'Chat-Webhook für die Chatter');

  await chatMsg('hallo', 'a1', 'Alpha');
  let v = await pub();
  assert.equal(v.enabled, true);
  assert.deepEqual(v.alpacas.map((a) => a.name), ['Alpha']);
  assert.ok(al.NATURAL.includes(v.alpacas[0].color));
  await chatMsg('hi', 'a2', 'Beta');
  await chatMsg('ho', 'a3', 'Gamma');
  assert.equal((await pub()).alpacas.length, 2, 'höchstens alpacaMax Alpakas, die zuletzt aktiven');
  await chatMsg('bot', 'b1', 'Nightbot');
  assert.ok(!(await pub()).alpacas.some((a) => a.name === 'Nightbot'), 'Bots bekommen kein Alpaka');

  const statusOf = (rid) => calls.filter((c) => c.path.endsWith('/redemptions') && c.query.id === rid).at(-1)?.body.status;
  const redeem = async (id, userId, name, input) => {
    const ev = redemption(id, userId, name, state.alpacaRewardId);
    ev.event.user_input = input;
    const before = chats().length;
    await webhook(signed('notification', { subscription: { type: 'channel.channel_points_custom_reward_redemption.add' }, ...ev }));
    return chats().slice(before);
  };
  const say = await redeem('alp-1', 'a1', 'Alpha', 'Türkis');
  assert.equal(statusOf('alp-1'), 'FULFILLED');
  assert.match(say[0], /Alpha färbt sein Alpaka: Türkis/);
  v = await pub();
  assert.equal(v.alpacas.find((a) => a.name === 'Alpha').color, '#27c9c0', 'sofort sichtbar');
  assert.equal((await db.get('alpaca-color/a1')).color, '#27c9c0', 'dauerhaft gespeichert');

  const bad = await redeem('alp-2', 'a2', 'Beta', 'durchsichtig');
  assert.equal(statusOf('alp-2'), 'CANCELED', 'Punkte zurück');
  assert.match(bad[0], /Beta, diese Farbe kenne ich nicht/);
  assert.equal((await db.get('alpaca-color/a2')), null);
  assert.equal((await redeem('alp-3', 'a2', 'Beta', '')).length, 1, 'leere Eingabe: auch Hinweis');
  assert.equal(statusOf('alp-3'), 'CANCELED');

  // wer wiederkommt, behält die gekaufte Farbe
  await db.delete('alpaca-active'); // Liste weg, die gekaufte Farbe bleibt gespeichert
  await al.touchAlpaca('a1', 'Alpha', await getSettings(), Date.now() + 120_000);
  assert.equal((await pub()).alpacas.find((a) => a.name === 'Alpha').color, '#27c9c0');

  // nach dem Zeitfenster verschwindet das Alpaka wieder
  const cfg = await getSettings();
  const later = Date.now() + 120_000 + (cfg.alpacaMinutes + 1) * 60_000; // die letzte Nachricht war +2 Minuten
  assert.deepEqual((await al.publicView(cfg, later)).alpacas, []);

  await admin(adminReq('PUT', 'settings', { alpacaEnabled: false }, cookie));
  await admin(adminReq('POST', 'setup', {}, cookie));
  assert.equal((await db.get('config/state')).alpacaRewardId, undefined, 'Reward wird beim Ausschalten abgeschaltet');
  assert.equal(rewards.find((r) => r.id === state.alpacaRewardId).is_enabled, false);
  await db.delete('alpaca-active');
});

await test('Commands: Platzhalter {game} {title} {uptime} {viewers} {random} {count}', async () => {
  const { runActions } = await import('../netlify/lib/chat/commands.mjs');
  const settings = await getSettings();
  const cmd = { id: 'cafe0001', name: 'info', actions: [{ type: 'chat', text: '{game}|{title}|{uptime}|{viewers}|{random}|#{count}' }] };
  await db.delete('counter/cafe0001');
  await runActions(cmd, { user: 'Max' }, settings);
  await runActions(cmd, { user: 'Max' }, settings);
  await runActions(cmd, { user: 'Max', dry: true }, settings); // Test-Knopf: zeigt die nächste Zahl, zählt aber nicht
  const [first, second, dry] = chats().slice(-3);
  assert.match(first, /^Hades\|Testtitel\|2 Std 1\d Min\|12\|\d{1,3}\|#1$/);
  assert.match(second, /\|#2$/);
  assert.match(dry, /\|#3$/);
  assert.equal(await db.get('counter/cafe0001'), 2);
});

await test('Zitate: speichern und löschen nur Mods, anzeigen alle, !so nur Mods', async () => {
  const { handleChat } = await import('../netlify/lib/chat/chat.mjs');
  await admin(adminReq('PUT', 'settings', { chatEnabled: true, chatCommands: true, quoteEnabled: true, soEnabled: true, commandCooldown: 0 }, cookie));
  const s = await getSettings();
  const msg = (text, mod = false) => ({ broadcaster_user_id: '999', chatter_user_id: mod ? 'm1' : 'v1', chatter_user_name: mod ? 'Moddi' : 'Viewer', badges: mod ? [{ set_id: 'moderator' }] : [], message_id: crypto.randomUUID(), message: { text } });
  const before = chats().length;
  await handleChat(msg('!addquote Das war Absicht'), s); // kein Mod: nichts passiert
  assert.equal(chats().length, before);
  await handleChat(msg('!addquote Das war Absicht', true), s);
  assert.equal(chats().at(-1), '✅ Zitat #1 gespeichert.');
  await handleChat(msg('!quote 1'), s);
  assert.match(chats().at(-1), /^💬 Zitat #1: „Das war Absicht“ \(\d{1,2}\.\d{1,2}\.\d{4}\)$/);
  await handleChat(msg('!quote'), s);
  assert.match(chats().at(-1), /Zitat #1/);
  await handleChat(msg('!delquote 1'), s); // kein Mod
  assert.ok(await db.get('quote/1'));
  await handleChat(msg('!delquote 1', true), s);
  assert.equal(await db.get('quote/1'), null);
  await handleChat(msg('!quote'), s);
  assert.match(chats().at(-1), /noch kein Zitat/);
  await handleChat(msg('!addquote Zweites', true), s);
  assert.equal(chats().at(-1), '✅ Zitat #2 gespeichert.', 'Nummern werden nicht neu vergeben');

  // !so
  const shouts = () => calls.filter((c) => c.path.endsWith('/chat/shoutouts')).length;
  const sBefore = shouts();
  await handleChat(msg('!so raiderin'), s);
  assert.equal(shouts(), sBefore, 'Zuschauer dürfen nicht');
  await handleChat(msg('!so raiderin', true), s);
  assert.equal(shouts(), sBefore + 1);
  assert.match(chats().at(-1), /twitch\.tv\/raiderin – zuletzt gespielt: Hades/);
  await handleChat(msg('!so', true), s);
  assert.match(chats().at(-1), /wen soll ich shouten/);
});

await test('Auto-Shoutout: nur Listen-Namen, einmal pro Stream-Tag', async () => {
  const { autoShoutout } = await import('../netlify/lib/chat/extras.mjs');
  await admin(adminReq('PUT', 'settings', { chatEnabled: true, autoShoutoutEnabled: true, autoShoutoutUsers: 'Stammi, @Anna' }, cookie));
  const s = await getSettings();
  const ev = (name) => ({ chatter_user_id: 'id-' + name, chatter_user_name: name, chatter_user_login: name.toLowerCase() });
  const shouts = () => calls.filter((c) => c.path.endsWith('/chat/shoutouts')).length;
  const before = shouts();
  assert.equal(await autoShoutout(ev('Fremder'), s), false);
  assert.equal(await autoShoutout(ev('Stammi'), s), true);
  assert.equal(await autoShoutout(ev('Stammi'), s), false, 'am selben Tag nur einmal');
  assert.equal(await autoShoutout(ev('Anna'), s), true, '@ und Groß-/Kleinschreibung egal');
  assert.equal(shouts(), before + 2);
  await admin(adminReq('PUT', 'settings', { autoShoutoutEnabled: false }, cookie));
  assert.equal(await autoShoutout(ev('Stammi'), await getSettings(), new Date(Date.now() + 86_400_000 * 2)), false, 'ausgeschaltet');
});

await test('Einstellungen: Schema ist die einzige Quelle (Standardwerte, Grenzen, Sonderregeln)', async () => {
  const { sanitize, DEFAULTS } = await import('../netlify/lib/kern/settings.mjs');
  const { SCHEMA, SYNC_KEYS } = await import('../public/admin/js/schema.js');
  const items = Object.values(SCHEMA).flat().flatMap((g) => g.items);
  const ids = items.map((i) => i.id);
  assert.equal(new Set(ids).size, ids.length, 'jede Einstellung nur einmal im Schema');
  for (const i of items) {
    assert.ok(i.def !== undefined, `${i.id}: Standardwert fehlt`);
    assert.equal(DEFAULTS[i.id], i.def);
    if (i.type === 'number') assert.ok(Number.isFinite(i.attrs.min) && Number.isFinite(i.attrs.max), `${i.id}: min und max fehlen`);
    if (i.type === 'text' && !i.attrs.kind) assert.ok(i.attrs.maxlength, `${i.id}: maxlength fehlt`);
    // der eigene Standardwert muss die Prüfung bestehen (Leerer Text nur, wo erlaubt)
    const back = sanitize({ [i.id]: i.def });
    if (i.def === '' && !i.attrs.empty) assert.deepEqual(back, {}); else assert.deepEqual(back, { [i.id]: i.def }, `${i.id}: Standardwert besteht die eigene Prüfung nicht`);
  }
  for (const k of SYNC_KEYS) assert.ok(ids.includes(k), `SYNC_KEYS: ${k} gibt es nicht`);
  // Grenzen, Sonderregeln, Unbekanntes
  assert.deepEqual(sanitize({ rewardCost: 99_999_999, dayRolloverHour: -4, volume: 0.35, duration: '7000' }), { rewardCost: 1_000_000, dayRolloverHour: 0, volume: 0.35, duration: 7000 });
  assert.deepEqual(sanitize({ rewardCost: '', rewardTitle: '   ', chatEnabled: 'ja', unbekannt: 1 }), {});
  assert.deepEqual(sanitize({ soCommand: ' !SO ', quoteCommand: 'ohne', timezone: 'Europe/Paris' }), { soCommand: '!so', timezone: 'Europe/Paris' });
  assert.deepEqual(sanitize({ timezone: 'Mars/Olympus', milestoneLevels: '5, 10,x,20' }), { milestoneLevels: '5,10,20' });
  assert.equal(sanitize({ followMessage: '' }).followMessage, '', 'Schild-Nachricht darf leer sein');
  assert.equal(sanitize({ followTitle: 'x'.repeat(200) }).followTitle.length, 60);
});

await test('Chat-Befehle: eine Liste, ausgeschaltete reagieren nicht, Zuschauer verbrauchen die Pause von Mod-Befehlen nicht', async () => {
  const { handleChat } = await import('../netlify/lib/chat/chat.mjs');
  const { BEFEHLE, findeBefehl } = await import('../netlify/lib/chat/befehle.mjs');
  await admin(adminReq('PUT', 'settings', { chatEnabled: true, chatCommands: true, soEnabled: true, quoteEnabled: false, communityEnabled: false, commandCooldown: 60 }, cookie));
  const s = await getSettings();
  assert.deepEqual(BEFEHLE.map((b) => b.id), ['streak', 'top', 'verknuepfen', 'rangliste', 'so', 'quote', 'addquote', 'delquote', 'permit', 'geburtstag', 'pause', 'pauseende', 'umfrage', 'umfrageende', 'meine', 'level', 'discord', 'rezept', 'plan', 'adventure', 'music-song', 'music-wish', 'tickets', 'platz', 'absagen', 'dabei', 'steam', 'ticketadd', 'ticketremove']);
  assert.equal(findeBefehl('!quote', s), undefined, 'Zitate aus');
  assert.equal(findeBefehl('!verknuepfen', s), undefined, 'Community aus');
  assert.equal(findeBefehl('!so', s).id, 'so');
  const msg = (text, mod = false) => ({ broadcaster_user_id: '999', chatter_user_id: mod ? 'm2' : 'v2', chatter_user_name: mod ? 'Moddi' : 'Viewer', badges: mod ? [{ set_id: 'moderator' }] : [], message_id: crypto.randomUUID(), message: { text } });
  await db.delete('cooldown/!so');
  const before = chats().length;
  await handleChat(msg('!so raiderin'), s); // Zuschauer: still ignoriert, keine Pause verbraucht
  assert.equal(chats().length, before);
  const r = await handleChat(msg('!so raiderin', true), s);
  assert.equal(r.cooldown, undefined);
  assert.equal(chats().length, before + 1, 'Mod darf sofort');
  assert.equal((await handleChat(msg('!so raiderin', true), s)).cooldown, true, 'danach gilt die Pause');
  await handleChat(msg('!quote'), s); await handleChat(msg('!addquote x', true), s);
  assert.equal(chats().length, before + 1, 'ausgeschaltete Befehle schweigen');
  await admin(adminReq('PUT', 'settings', { chatEnabled: false }, cookie));
  await db.delete('cooldown/!streak');
  const quiet = chats().length; await handleChat(msg('!streak'), await getSettings());
  assert.equal(chats().length, quiet, 'ohne Chat-Erlaubnis schreibt der Bot nichts');
  await admin(adminReq('PUT', 'settings', { chatEnabled: true, soEnabled: false, commandCooldown: 10 }, cookie));
});

await test('Webhook-Abgleich: alte Anmeldung unter anderer Adresse (409) wird ersetzt', async () => {
  // Eine Bits-Anmeldung von früher (andere Adresse) blockiert bei Twitch die neue
  const old = { id: 'alt-cheer', type: 'channel.cheer', version: '1', status: 'enabled', condition: { broadcaster_user_id: '999' }, transport: { method: 'webhook', callback: 'https://alt.beispiel.de/api/twitch-webhook' } };
  subs = subs.filter((x) => x.type !== 'channel.cheer'); subs.push(old);
  await admin(adminReq('PUT', 'settings', { alertsEnabled: true }, cookie));
  const r = await (await admin(adminReq('POST', 'setup', {}, cookie))).json();
  assert.equal(r.ok, true);
  assert.equal(r.warnings, undefined, 'kein Fehler mehr');
  assert.match(r.notes.join(' '), /Alte Anmeldung für Bits bei alt\.beispiel\.de ersetzt/);
  const cheer = subs.filter((x) => x.type === 'channel.cheer');
  assert.equal(cheer.length, 1);
  assert.equal(cheer[0].transport.callback, 'https://beispiel.netlify.app/api/twitch-webhook', 'jetzt unter der richtigen Adresse');
  // Beim nächsten Abgleich ist nichts mehr zu ersetzen
  const again = await (await admin(adminReq('POST', 'setup', {}, cookie))).json();
  assert.equal(again.notes, undefined);
  assert.equal(again.warnings, undefined);
});

await test('Moderation: Links (Clips erlaubt), Wörter, Großbuchstaben, Wiederholung, Emotes, Ausnahmen, Stufen, Testmodus, Permit', async () => {
  const mod = await import('../netlify/lib/chat/moderation.mjs');
  const { handleChat } = await import('../netlify/lib/chat/chat.mjs');
  const put = (b) => admin(adminReq('PUT', 'settings', b, cookie));
  await put({ chatEnabled: true, chatCommands: true, commandCooldown: 0, modEnabled: true, modTestMode: false, modLinks: true, modAllowClips: true, modLinkAllow: 'youtube.com', modWords: 'Doofkopf', modCaps: true, modRepeat: true, modRepeatCount: 3, modEmotes: true, modEmoteMax: 3, modTrustVisits: 5, modTimeoutAfter: 0, modWarnTemplate: '⚠️ {user}, {reason}' });
  const s0 = await getSettings();
  // Erkennung
  assert.equal(mod.badLinks('schau https://clips.twitch.tv/FunnyClipName-abc123 an', s0).length, 0, 'Clip erlaubt');
  assert.equal(mod.badLinks('https://www.twitch.tv/anna/clip/CoolerMomentXYZ123', s0).length, 0, 'Clip mit Kanal erlaubt');
  assert.equal(mod.badLinks('https://twitch.tv/anna', s0).length, 1, 'Kanalseite ist kein Clip');
  assert.equal(mod.badLinks('https://www.youtube.com/watch?v=abc und youtube.com/x', s0).length, 0, 'Erlaubnisliste (auch Unterseiten und www)');
  assert.equal(mod.badLinks('kauf hier billig-sachen.shop/rabatt', s0).length, 1, 'Link ohne https');
  assert.equal(mod.badLinks('hallo, das war toll. bis dann', s0).length, 0, 'Satzzeichen sind kein Link');
  assert.equal(mod.badLinks('https://clips.twitch.tv/FunnyClipName-abc123', { ...s0, modAllowClips: false }).length, 1, 'Clips lassen sich abschalten');
  assert.equal(mod.badWord('du Doofkopf!', s0), 'doofkopf'); assert.equal(mod.badWord('Doofköpfe', s0), null, 'ganze Wörter');
  assert.equal(mod.tooManyCaps('DAS IST ALLES GROSS GESCHRIEBEN', s0), true); assert.equal(mod.tooManyCaps('KURZ', s0), false); assert.equal(mod.tooManyCaps('Ganz normaler Satz mit Text', s0), false);

  const msg = (text, o = {}) => ({ broadcaster_user_id: '999', chatter_user_id: o.id ?? 'z1', chatter_user_name: o.name ?? 'Zuschauer', chatter_user_login: (o.name ?? 'Zuschauer').toLowerCase(), badges: (o.badges ?? []).map((set_id) => ({ set_id })), message_id: crypto.randomUUID(), message: { text, fragments: o.fragments ?? [{ type: 'text', text }] } });
  const dels = () => calls.filter((c) => c.method === 'DELETE' && c.path.endsWith('/moderation/chat'));
  const bans = () => calls.filter((c) => c.path.endsWith('/moderation/bans'));
  const run = async (text, o) => handleChat(msg(text, o), await getSettings());
  await mod.clearLog();

  // Clip von Neuling: erlaubt und ganz normal verarbeitet
  let d = dels().length;
  assert.equal((await run('Mega! https://clips.twitch.tv/FunnyClipName-abc123')).moderated, undefined);
  assert.equal(dels().length, d, 'Clip bleibt stehen');
  // Link von Neuling: gelöscht und gewarnt
  let r = await run('billig kaufen www.spam-shop.de');
  assert.equal(r.moderated, 'link'); assert.equal(dels().length, d + 1);
  assert.equal(dels().at(-1).query.moderator_id, '999'); assert.ok(dels().at(-1).query.message_id);
  assert.match(chats().at(-1), /^⚠️ Zuschauer, bitte keine Links hier \(Twitch-Clips sind erlaubt/);
  // Ausnahmen: Mod, Sub, Stammgast, Bot aus der Ignorierliste, Broadcaster
  d = dels().length;
  await run('www.spam-shop.de', { id: 'm9', name: 'Moddi', badges: ['moderator'] });
  await run('www.spam-shop.de', { id: 's9', name: 'Subby', badges: ['subscriber'] });
  await db.set('user/t9', { name: 'Stammi', count: 5, days: [] });
  await run('www.spam-shop.de', { id: 't9', name: 'Stammi' });
  await run('www.spam-shop.de', { id: 'n9', name: 'Nightbot' });
  await run('www.spam-shop.de', { id: '999', name: 'Streamerin' });
  assert.equal(dels().length, d, 'Ausnahmen werden nie moderiert');
  await run('Doofkopf!', { id: 's9', name: 'Subby', badges: ['subscriber'] });
  assert.equal(dels().length, d + 1, 'Gesperrte Wörter gelten auch für Abonnenten');
  // Großbuchstaben, Emotes, Wiederholung
  assert.equal((await run('DAS IST ECHT ALLES GROSS GESCHRIEBEN', { id: 'c1', name: 'Caps' })).moderated, 'caps');
  const emotes = Array.from({ length: 4 }, () => ({ type: 'emote', text: 'Kappa' }));
  assert.equal((await run('Kappa Kappa Kappa Kappa', { id: 'e1', name: 'Emo', fragments: emotes })).moderated, 'emotes');
  for (const i of [1, 2]) assert.equal((await run('immer das gleiche', { id: 'r1', name: 'Rep' })).moderated, undefined, `Nachricht ${i} bleibt`);
  assert.equal((await run('immer das gleiche', { id: 'r1', name: 'Rep' })).moderated, 'repeat', 'dritte gleiche Nachricht wird gelöscht');

  // Stufen: ab dem 2. Verstoß Timeout (verdoppelt), Warnung nur ohne Timeout
  await put({ modTimeoutAfter: 2, modTimeoutSeconds: 30 });
  const b = bans().length;
  await db.delete('cooldown/modwarn-x1');
  await run('www.a-spam.de', { id: 'x1', name: 'Xaver' });
  assert.equal(bans().length, b, 'erster Verstoß: nur löschen');
  await run('www.b-spam.de', { id: 'x1', name: 'Xaver' });
  assert.equal(bans().length, b + 1); assert.equal(bans().at(-1).body.data.duration, 30); assert.equal(bans().at(-1).body.data.user_id, 'x1');
  await run('www.c-spam.de', { id: 'x1', name: 'Xaver' });
  assert.equal(bans().at(-1).body.data.duration, 60, 'verdoppelt');
  await put({ modTimeoutAfter: 0 });

  // Permit: Mod erlaubt einen Link für kurze Zeit
  const before = chats().length;
  await run('!permit Pia', { id: 'm9', name: 'Moddi', badges: ['moderator'] });
  assert.match(chats().at(-1), /@pia darf in den nächsten 60 Sekunden einen Link posten/);
  d = dels().length;
  await run('hier mein Kanal www.pias-seite.de', { id: 'p1', name: 'Pia' });
  assert.equal(dels().length, d, 'mit Permit erlaubt');
  await db.set('modpermit/pia', { until: Date.now() - 1000 });
  await run('nochmal www.pias-seite.de', { id: 'p1', name: 'Pia' });
  assert.equal(dels().length, d + 1, 'Permit abgelaufen');
  await run('!permit Pia', { id: 'v1', name: 'Viewer' }); // kein Mod
  assert.ok((await db.get('modpermit/pia')).until < Date.now(), 'Zuschauer darf nichts erlauben, die abgelaufene Erlaubnis bleibt abgelaufen');

  // Löschen scheitert (Berechtigung fehlt): Protokoll sagt es, kein Absturz
  modFails = true; r = await run('www.fehler-spam.de', { id: 'f1', name: 'Fehler' }); modFails = false;
  assert.equal(r.moderated, undefined);
  assert.match((await mod.readLog())[0].action, /Löschen fehlgeschlagen/);

  // Testmodus: nichts löschen, aber ins Protokoll; Nachricht wird normal weiterverarbeitet
  await put({ modTestMode: true });
  d = dels().length; await mod.clearLog();
  r = await run('www.test-spam.de', { id: 'q1', name: 'Quentin' });
  assert.equal(r.moderated, undefined); assert.equal(dels().length, d);
  const log = await mod.readLog();
  assert.equal(log.length, 1); assert.equal(log[0].rule, 'link'); assert.equal(log[0].user, 'Quentin'); assert.match(log[0].action, /^Test/);
  // Ausgeschaltet: nichts
  await put({ modEnabled: false }); await mod.clearLog();
  await run('www.test-spam.de', { id: 'q1', name: 'Quentin' });
  assert.equal((await mod.readLog()).length, 0);
  // Protokoll bleibt begrenzt
  for (let i = 0; i < mod.LOG_MAX + 5; i++) await mod.writeLog({ user: 'u' + i, rule: 'link', text: 'x', action: 'gelöscht' });
  assert.equal((await mod.readLog()).length, mod.LOG_MAX);
  await mod.clearLog();
});

await test('Moderation: Admin-Protokoll lesen und leeren, nur mit Login', async () => {
  const mod = await import('../netlify/lib/chat/moderation.mjs');
  await mod.clearLog();
  await mod.writeLog({ user: 'Max', rule: 'link', text: 'www.spam.de', action: 'gelöscht' });
  assert.equal((await admin(adminReq('GET', 'moderation'))).status, 401);
  const got = await (await admin(adminReq('GET', 'moderation', null, cookie))).json();
  assert.equal(got.log.length, 1); assert.equal(got.log[0].user, 'Max');
  assert.deepEqual((await (await admin(adminReq('DELETE', 'moderation', {}, cookie))).json()).log, []);
  assert.equal((await mod.readLog()).length, 0);
  // Einstellungen: Standard ist aus und im Testmodus, ungültige Werte werden begrenzt
  const { DEFAULTS, sanitize } = await import('../netlify/lib/kern/settings.mjs');
  assert.equal(DEFAULTS.modEnabled, false); assert.equal(DEFAULTS.modTestMode, true); assert.equal(DEFAULTS.modAllowClips, true);
  assert.deepEqual(sanitize({ modCapsPercent: 5, modTimeoutSeconds: 99999, modWords: '' }), { modCapsPercent: 50, modTimeoutSeconds: 600, modWords: '' });
});

await test('Glitzer-Reward: Kauf schaltet Glitzer frei (befristet, verlängerbar), !glitter an/aus, läuft ab, ohne Chat-Leiste Punkte zurück', async () => {
  const { handleChat } = await import('../netlify/lib/chat/chat.mjs');
  const put = (b) => admin(adminReq('PUT', 'settings', b, cookie));
  await put({ chatEnabled: true, chatCommands: true, commandCooldown: 0, chatOverlayEnabled: true, glitterEnabled: true, glitterDays: 30, modEnabled: false });
  const setup = await (await admin(adminReq('POST', 'setup', {}, cookie))).json();
  assert.equal(setup.glitter, 'Glitzer-Chat');
  const state = await db.get('config/state');
  const reward = rewards.find((r) => r.id === state.glitterRewardId);
  assert.equal(reward.cost, 5000); assert.ok(subs.some((x) => x.condition.reward_id === state.glitterRewardId), 'Webhook für den Reward');
  // Beschreibung in Twitch: Anleitung mit Dauer, höchstens 200 Zeichen, folgt der Einstellung
  const { glitterPrompt } = await import('../netlify/lib/kern/twitch.mjs');
  const createdGlitter = calls.filter((c) => c.path.endsWith('/custom_rewards') && c.method === 'POST').find((c) => c.body.title === 'Glitzer-Chat');
  assert.equal(createdGlitter.body.prompt, glitterPrompt(await getSettings()));
  assert.match(createdGlitter.body.prompt, /30 Tage lang.*!glitter.*an\/aus.*verlängert/);
  assert.ok(createdGlitter.body.prompt.length <= 200 && createdGlitter.body.prompt.length > 60, `Länge ${createdGlitter.body.prompt.length}`);
  assert.match(glitterPrompt({ glitterDays: 0 }), /für immer/);
  assert.ok(glitterPrompt({ glitterDays: 3650 }).length <= 200);

  const msg = (text, id = 'gv1', name = 'Glitzi', badges = []) => ({ broadcaster_user_id: '999', chatter_user_id: id, chatter_user_name: name, badges: badges.map((set_id) => ({ set_id })), message_id: crypto.randomUUID(), message: { text, fragments: [{ type: 'text', text }] } });
  const say = async (text, o = []) => { await handleChat(msg(text, ...o), await getSettings()); };
  const last = async () => (await db.get('chatlog')).at(-1);
  const statusOf = (rid) => calls.filter((c) => c.path.endsWith('/redemptions') && c.query.id === rid).at(-1)?.body.status;
  const redeem = async (rid, id = 'gv1', name = 'Glitzi') => {
    const before = chats().length;
    await webhook(signed('notification', { subscription: { type: 'channel.channel_points_custom_reward_redemption.add' }, ...redemption(rid, id, name, state.glitterRewardId) }));
    return chats().slice(before);
  };

  // vor dem Kauf: !glitter wirkt bei normalen Zuschauern nicht
  await say('!glitter'); await say('hallo');
  assert.equal((await last()).s, false);

  const t0 = Date.now();
  const out = await redeem('gl-1');
  assert.equal(statusOf('gl-1'), 'FULFILLED');
  assert.match(out[0], /^✨ Glitzi glitzert jetzt bis \d{1,2}\.\d{1,2}\.\d{4}! Mit !glitter/);
  const st = await db.get('chatstyle/gv1');
  assert.equal(st.glitter, true); assert.ok(Math.abs(st.glitterUntil - (t0 + 30 * 86_400_000)) < 5000, '30 Tage');
  await say('mein Glitzer'); assert.equal((await last()).s, true, 'Nachricht glitzert');

  // an- und ausschalten per !glitter (jetzt erlaubt)
  await say('!glitter'); await say('ohne'); assert.equal((await last()).s, false);
  await say('!glitter'); await say('mit'); assert.equal((await last()).s, true);
  await say('!reset'); await say('nach reset'); assert.equal((await last()).s, false);
  assert.ok((await db.get('chatstyle/gv1')).glitterUntil > Date.now(), '!reset nimmt den gekauften Glitzer nicht weg');
  await say('!glitter'); assert.equal((await db.get('chatstyle/gv1')).glitter, true);

  // erneut einlösen verlängert
  const before = (await db.get('chatstyle/gv1')).glitterUntil;
  await redeem('gl-2');
  assert.ok(Math.abs((await db.get('chatstyle/gv1')).glitterUntil - (before + 30 * 86_400_000)) < 1000, 'verlängert um weitere 30 Tage');

  // abgelaufen: kein Glitzer mehr, !glitter geht nicht
  await db.set('chatstyle/gv1', { hex: null, gradient: false, glitter: true, glitterUntil: Date.now() - 1000 });
  await say('abgelaufen'); assert.equal((await last()).s, false);
  await say('!glitter'); assert.equal((await db.get('chatstyle/gv1')).glitter, true, 'unverändert, !glitter wirkt nicht mehr');
  // Abo/VIP hat Glitzer auch ohne Kauf (wie bisher), auch nach Ablauf
  await say('!glitter', ['gs1', 'Subby', ['subscriber']]); await say('abo', ['gs1', 'Subby', ['subscriber']]);
  assert.equal((await last()).s, true);

  // unbegrenzt
  await put({ glitterDays: 0 });
  const forever = await redeem('gl-3', 'gv2', 'Ewig');
  assert.match(forever[0], /Ewig glitzert jetzt bis unbegrenzt!/);
  assert.ok((await db.get('chatstyle/gv2')).glitterUntil > Date.now() + 365 * 86_400_000 * 100);

  // Chat-Leiste aus: Punkte zurück
  await put({ chatOverlayEnabled: false });
  const off = await redeem('gl-4', 'gv3', 'Spät');
  assert.equal(statusOf('gl-4'), 'CANCELED'); assert.match(off[0], /Spät, die Chat-Leiste ist gerade aus/);
  assert.equal(await db.get('chatstyle/gv3'), null);

  // ausschalten: Reward wird abgeschaltet
  await put({ glitterEnabled: false, chatOverlayEnabled: false });
  await admin(adminReq('POST', 'setup', {}, cookie));
  assert.equal((await db.get('config/state')).glitterRewardId, undefined);
  assert.equal(rewards.find((r) => r.id === state.glitterRewardId).is_enabled, false);
});

await test('Verlauf-Reward: wie Glitzer, aber getrennt (eigene Dauer, !verlauf, beides kombinierbar, Ablauf)', async () => {
  const { handleChat } = await import('../netlify/lib/chat/chat.mjs');
  const { gradientPrompt } = await import('../netlify/lib/kern/twitch.mjs');
  const put = (b) => admin(adminReq('PUT', 'settings', b, cookie));
  await put({ chatEnabled: true, chatCommands: true, commandCooldown: 0, chatOverlayEnabled: true, glitterEnabled: true, glitterDays: 30, gradientEnabled: true, gradientDays: 14 });
  const setup = await (await admin(adminReq('POST', 'setup', {}, cookie))).json();
  assert.equal(setup.gradient, 'Verlauf-Chat');
  const state = await db.get('config/state');
  assert.ok(state.gradientRewardId && state.gradientRewardId !== state.glitterRewardId);
  assert.ok(subs.some((x) => x.condition.reward_id === state.gradientRewardId), 'Webhook für den Reward');
  const createdG = calls.filter((c) => c.path.endsWith('/custom_rewards') && c.method === 'POST').find((c) => c.body.title === 'Verlauf-Chat');
  assert.equal(createdG.body.prompt, gradientPrompt(await getSettings()));
  assert.match(createdG.body.prompt, /14 Tage lang.*2-3 Farben.*!verlauf rot blau.*verlängert/);
  assert.equal(createdG.body.is_user_input_required, true, 'Käufer schreibt die Farben dazu');
  assert.ok(createdG.body.prompt.length <= 200 && createdG.body.prompt.length > 60);
  assert.match(gradientPrompt({ gradientDays: 0 }), /für immer/);

  const msg = (text, id = 'vv1', name = 'Verlaufi') => ({ broadcaster_user_id: '999', chatter_user_id: id, chatter_user_name: name, badges: [], message_id: crypto.randomUUID(), message: { text, fragments: [{ type: 'text', text }] } });
  const say = async (text, id, name) => { await handleChat(msg(text, id, name), await getSettings()); };
  const last = async () => (await db.get('chatlog')).at(-1);
  const redeem = async (rid, rewardId, id = 'vv1', name = 'Verlaufi', input = 'auto') => {
    const before = chats().length;
    const ev = redemption(rid, id, name, rewardId); ev.event.user_input = input;
    await webhook(signed('notification', { subscription: { type: 'channel.channel_points_custom_reward_redemption.add' }, ...ev }));
    return chats().slice(before);
  };
  const statusOf = (rid) => calls.filter((c) => c.path.endsWith('/redemptions') && c.query.id === rid).at(-1)?.body.status;

  await say('!verlauf'); await say('vorher'); assert.deepEqual([(await last()).g, (await last()).s], [false, false], 'ohne Kauf wirkt !verlauf nicht');
  const t0 = Date.now();
  const out = await redeem('gr-1', state.gradientRewardId);
  assert.equal(statusOf('gr-1'), 'FULFILLED');
  assert.match(out[0], /^🌈 Verlaufi hat jetzt einen Farbverlauf bis \d{1,2}\.\d{1,2}\.\d{4}! Mit !verlauf/);
  let st = await db.get('chatstyle/vv1');
  assert.equal(st.gradient, true); assert.ok(Math.abs(st.gradientUntil - (t0 + 14 * 86_400_000)) < 5000, '14 Tage');
  assert.equal(st.glitterUntil, undefined, 'Glitzer bleibt ungekauft');
  await say('bunt'); assert.deepEqual([(await last()).g, (await last()).s], [true, false], 'nur Verlauf');
  await say('!glitter'); assert.equal((await db.get('chatstyle/vv1')).glitter, false, 'Glitzer lässt sich damit nicht schalten');

  // an/aus, dann beides kaufen: Verlauf mit Glitzer
  await say('!verlauf'); await say('aus'); assert.equal((await last()).g, false);
  await say('!verlauf');
  await redeem('gl-v', state.glitterRewardId);
  await say('beides'); assert.deepEqual([(await last()).g, (await last()).s], [true, true], 'Verlauf und Glitzer zusammen');

  // Verlängern und Ablauf (nur der Verlauf läuft ab, der Glitzer bleibt)
  const before = (await db.get('chatstyle/vv1')).gradientUntil;
  await redeem('gr-2', state.gradientRewardId);
  assert.ok(Math.abs((await db.get('chatstyle/vv1')).gradientUntil - (before + 14 * 86_400_000)) < 1000);
  st = await db.get('chatstyle/vv1');
  await db.set('chatstyle/vv1', { ...st, gradientUntil: Date.now() - 1000 });
  await say('nur noch glitzern'); assert.deepEqual([(await last()).g, (await last()).s], [false, true]);

  // unbegrenzt, Chat-Leiste aus
  await put({ gradientDays: 0 });
  assert.match((await redeem('gr-3', state.gradientRewardId, 'vv2', 'Ewig'))[0], /Ewig hat jetzt einen Farbverlauf bis unbegrenzt!/);
  await put({ chatOverlayEnabled: false });
  const off = await redeem('gr-4', state.gradientRewardId, 'vv3', 'Spät');
  assert.equal(statusOf('gr-4'), 'CANCELED'); assert.match(off[0], /Spät, die Chat-Leiste ist gerade aus, der Farbverlauf hätte nichts bewirkt/);
  assert.equal(await db.get('chatstyle/vv3'), null);

  // Eigene Farben beim Kauf, später ändern, zurück zu auto
  await put({ chatOverlayEnabled: true, gradientDays: 14 });
  const al = await import('../netlify/lib/belohnungen/alpaca.mjs');
  assert.deepEqual(al.parseColors('Rot, blau'), ['#e03a3a', '#3a7bff']);
  assert.deepEqual(al.parseColors('#ff8800 türkis und rosa gelb'), ['#ff8800', '#27c9c0', '#ff8fc0'], 'höchstens drei, Füllwörter egal');
  assert.deepEqual(al.parseColors('#f80'), ['#ff8800']); assert.deepEqual(al.parseColors('durchsichtig'), []);
  assert.equal(al.parseColors('zufall zufall', () => 0.5).length, 2);
  const bad = await redeem('gr-bad', state.gradientRewardId, 'vc1', 'Farbi', 'durchsichtig');
  assert.equal(statusOf('gr-bad'), 'CANCELED'); assert.match(bad[0], /^Farbi, diese Farben kenne ich nicht/);
  assert.equal(await db.get('chatstyle/vc1'), null, 'nichts gutgeschrieben');
  await redeem('gr-c1', state.gradientRewardId, 'vc1', 'Farbi', 'rot blau');
  assert.equal(statusOf('gr-c1'), 'FULFILLED');
  assert.deepEqual((await db.get('chatstyle/vc1')).gradientColors, ['#e03a3a', '#3a7bff']);
  await say('bunt', 'vc1', 'Farbi');
  assert.deepEqual((await last()).gc, ['#e03a3a', '#3a7bff'], 'das Overlay bekommt die Farben'); assert.equal((await last()).g, true);
  await say('!verlauf türkis rosa gelb', 'vc1', 'Farbi');
  assert.deepEqual((await db.get('chatstyle/vc1')).gradientColors, ['#27c9c0', '#ff8fc0', '#ffd93d'], 'später ändern');
  await say('!verlauf', 'vc1', 'Farbi'); assert.equal((await db.get('chatstyle/vc1')).gradient, false, 'ohne Farben: aus');
  assert.deepEqual((await db.get('chatstyle/vc1')).gradientColors, ['#27c9c0', '#ff8fc0', '#ffd93d'], 'Farben bleiben gemerkt');
  await say('!verlauf durchsichtig', 'vc1', 'Farbi'); assert.equal((await db.get('chatstyle/vc1')).gradient, false, 'unbekannte Farben: nichts passiert');
  await say('!verlauf auto', 'vc1', 'Farbi');
  st = await db.get('chatstyle/vc1'); assert.equal(st.gradientColors, null); assert.equal(st.gradient, true);
  await say('automatisch', 'vc1', 'Farbi'); assert.equal((await last()).gc, undefined, 'ohne eigene Farben schickt das Overlay keine');
  await say('!verlauf grün gelb', 'vx9', 'Fremd'); assert.equal(await db.get('chatstyle/vx9'), null, 'ohne Kauf geht das nicht');
  await say('!reset', 'vc1', 'Farbi'); assert.equal((await db.get('chatstyle/vc1')).gradientColors, null);
  await put({ chatOverlayEnabled: false });

  // ausschalten
  await put({ gradientEnabled: false, glitterEnabled: false });
  await admin(adminReq('POST', 'setup', {}, cookie));
  const after = await db.get('config/state');
  assert.equal(after.gradientRewardId, undefined); assert.equal(rewards.find((r) => r.id === state.gradientRewardId).is_enabled, false);
});

await test('Commands: Zähler {count} im Admin sehen, setzen und zurücksetzen', async () => {
  const { runActions } = await import('../netlify/lib/chat/commands.mjs');
  const api = (m, p, b) => admin(adminReq(m, p, b, cookie));
  const cmd = await (await api('POST', 'commands', { trigger: { type: 'command', word: '!zaehler' }, actions: [{ type: 'chat', text: 'Das war Tod Nummer {count}' }] })).json();
  assert.equal((await (await api('GET', 'commands')).json()).counts[cmd.id], 0);
  const settings = await getSettings();
  await runActions(cmd, { user: 'Max' }, settings); await runActions(cmd, { user: 'Max' }, settings);
  assert.equal((await (await api('GET', 'commands')).json()).counts[cmd.id], 2);
  assert.equal((await (await api('POST', `commands/${cmd.id}/counter`, { value: 41 })).json()).count, 41, 'auf eine Zahl setzen');
  await runActions(cmd, { user: 'Max' }, settings); assert.match(chats().at(-1), /Nummer 42$/);
  assert.equal((await (await api('POST', `commands/${cmd.id}/counter`, { value: 0 })).json()).count, 0, 'zurücksetzen');
  await runActions(cmd, { user: 'Max' }, settings); assert.match(chats().at(-1), /Nummer 1$/);
  assert.equal((await (await api('POST', `commands/${cmd.id}/counter`, { value: 'abc' })).json()).count, 0, 'Unsinn wird 0');
  assert.equal((await (await api('POST', `commands/${cmd.id}/counter`, { value: -5 })).json()).count, 0);
  assert.equal((await api('POST', 'commands/zzzzzzzz/counter', { value: 1 })).status, 404);
  assert.equal((await admin(adminReq('POST', `commands/${cmd.id}/counter`, { value: 1 }))).status, 401, 'ohne Login');
  await api('DELETE', `commands/${cmd.id}`); assert.equal(await db.get(`counter/${cmd.id}`), null, 'Zähler wird mit gelöscht');
});

await test('Störungs-Meldungen: Probleme erkennen, erst beim zweiten Mal melden, nicht wiederholen, Entwarnung, Senden wiederholen', async () => {
  const gh = await import('../netlify/lib/system/gesundheit.mjs');
  const put = (b) => admin(adminReq('PUT', 'settings', b, cookie));
  const HOOK = 'https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz0123456789';
  // Adresse wird geprüft
  assert.deepEqual((await put({ healthDiscordWebhook: 'http://evil.example/hook' })).status, 200);
  assert.equal((await getSettings()).healthDiscordWebhook, '', 'fremde Adresse wird nicht gespeichert');
  await put({ healthDiscordWebhook: HOOK, healthEnabled: true });
  assert.equal((await getSettings()).healthDiscordWebhook, HOOK);
  assert.equal(gh.validHook(HOOK), true); assert.equal(gh.validHook('https://discord.com/api/webhooks/x/y'), false);

  // sauberer Ausgangszustand: alles eingerichtet
  await put({ chatOverlayEnabled: false, glitterEnabled: false, gradientEnabled: false, alpacaEnabled: false, modEnabled: false });
  assert.equal((await admin(adminReq('POST', 'setup', {}, cookie))).status, 200);
  for (const x of subs) x.status = 'enabled'; // Twitch bestätigt neue Anmeldungen nach wenigen Sekunden
  await db.delete('health/state'); await db.delete('config/backup-state'); await db.delete('bot/seen'); await db.delete('stat/state'); // sauberer Stand: kein Bot gesehen
  const sent = () => calls.filter((c) => c.path.startsWith('/api/webhooks/')).map((c) => (typeof c.body === 'string' ? JSON.parse(c.body) : c.body).content);
  const T = Date.now();
  let n0 = sent().length;
  assert.deepEqual(await gh.healthTick(T), [], 'alles in Ordnung: nichts gemeldet');
  assert.equal(sent().length, n0);

  // Webhooks von Twitch widerrufen: erst beim zweiten Mal melden, dann nicht wiederholen
  await db.set('config/state', { ...(await db.get('config/state')), revoked: 'authorization_revoked' });
  assert.deepEqual(await gh.healthTick(T + 1000), [], 'beim ersten Mal still');
  assert.equal(sent().length, n0);
  const second = await gh.healthTick(T + 2000);
  assert.equal(second.length, 1); assert.match(sent().at(-1), /^⚠️ \*\*Stadtwache:\*\* Twitch hat die Webhooks widerrufen \(authorization_revoked\)/);
  assert.equal(sent().length, n0 + 1);
  assert.deepEqual(await gh.healthTick(T + 3000), [], 'nicht noch einmal'); assert.equal(sent().length, n0 + 1);
  assert.equal((await gh.healthTick(T + 25 * 3_600_000)).length, 1, 'nach einem Tag eine Erinnerung');
  await db.set('config/state', { ...(await db.get('config/state')), revoked: null });
  assert.match((await gh.healthTick(T + 25 * 3_600_000 + 1000))[0], /^✅ \*\*Stadtwache:\*\* Twitch-Webhooks \(widerrufen\) ist wieder in Ordnung\./);
  assert.deepEqual(await gh.healthTick(T + 26 * 3_600_000), [], 'danach wieder still');

  // Webhook-Anmeldungen fehlen
  const savedSubs = subs; subs = [];
  await gh.healthTick(T + 27 * 3_600_000);
  assert.match((await gh.healthTick(T + 27 * 3_600_000 + 1000))[0], /Twitch-Webhooks sind nicht in Ordnung \(„keine“\)/);
  subs = savedSubs;
  assert.match((await gh.healthTick(T + 27 * 3_600_000 + 2000))[0], /wieder in Ordnung/);

  // Sicherung fehlgeschlagen; Discord ist gerade nicht erreichbar: beim nächsten Mal noch einmal versuchen
  await db.set('config/backup-state', { lastOk: null, lastError: 'Platte voll', lastErrorAt: new Date().toISOString() });
  discordFails = true;
  await gh.healthTick(T + 28 * 3_600_000);
  assert.deepEqual(await gh.healthTick(T + 28 * 3_600_000 + 1000), [], 'Senden schlägt fehl, nichts als gemeldet gemerkt');
  discordFails = false;
  const retry = await gh.healthTick(T + 28 * 3_600_000 + 2000);
  assert.equal(retry.length, 1); assert.match(retry[0], /Die nächtliche Sicherung ist fehlgeschlagen: Platte voll/);
  await db.delete('config/backup-state');
  await gh.healthTick(T + 29 * 3_600_000);

  // Admin: Stand ansehen, Test-Nachricht
  const api = (m, p, b) => admin(adminReq(m, p, b, cookie));
  const st = await (await api('GET', 'health')).json();
  assert.deepEqual([st.enabled, st.hasWebhook, st.problems], [true, true, []]);
  n0 = sent().length;
  assert.equal((await (await api('POST', 'health/test', {})).json()).ok, true);
  assert.match(sent().at(-1), /Test erfolgreich/); assert.equal(sent().length, n0 + 1);
  discordFails = true; assert.equal((await api('POST', 'health/test', {})).status, 502); discordFails = false;
  assert.equal((await admin(adminReq('GET', 'health'))).status, 401, 'ohne Login');

  // Ausgeschaltet oder ohne Adresse: nichts
  await put({ healthEnabled: false });
  assert.equal(await gh.healthTick(T + 40 * 3_600_000), null);
  await put({ healthEnabled: true, healthDiscordWebhook: '' });
  assert.equal(await gh.healthTick(T + 40 * 3_600_000), null);
  assert.equal((await api('POST', 'health/test', {})).status, 400, 'ohne Adresse kein Test');
  await put({ healthEnabled: false }); await db.delete('health/state');
});

// ---- Ticket-System
await test('Tickets: Event mit Reward, Plätze, Warteliste, Ausverkauf, Doppel-Einlösung, Absage mit Nachrücken', async () => {
  const { handleChat } = await import('../netlify/lib/chat/chat.mjs');
  const T = (m, p, b) => admin(adminReq(m, p, b, cookie)).then((r) => r.json());
  await admin(adminReq('PUT', 'settings', { ticketsEnabled: true, chatEnabled: true, chatCommands: true, commandCooldown: 0 }, cookie));
  const made = await T('POST', 'tickets', { name: 'Community-Abend Mittwoch', startsAt: '2026-11-25T19:00', seats: 2, cost: 700, status: 'open', waitlistMax: 2 });
  assert.equal(made.warning, null);
  const ev = made.event;
  const reward = rewards.find((r) => r.id === ev.rewardId);
  assert.equal(reward.title, 'Ticket: Community-Abend Mittwoch');
  assert.equal(reward.cost, 700);
  assert.equal(reward.is_enabled, true);
  assert.ok(subs.some((x) => x.condition.reward_id === ev.rewardId), 'Webhook-Abo für den Reward');

  let rn = 0;
  const redeem = async (uid, name) => {
    const id = 'tr' + ++rn;
    const res = await webhook(signed('notification', { subscription: { type: 'channel.channel_points_custom_reward_redemption.add' }, event: { id, user_id: uid, user_name: name, user_input: '', reward: { id: ev.rewardId, title: reward.title } } }, { id: 'm' + id }));
    assert.equal(res.status, 204);
    return id;
  };
  const statusOf = (id) => calls.filter((c) => c.path.endsWith('/redemptions') && c.query.id === id).map((c) => c.body.status);
  const detail = async () => T('GET', `tickets/${ev.id}`);

  const a = await redeem('t1', 'Anna'); const b = await redeem('t2', 'Bernd');
  assert.deepEqual([statusOf(a), statusOf(b)], [['FULFILLED'], ['FULFILLED']]);
  assert.match(chats().at(-2), /Anna, du hast Platz 1 von 2/);
  const c = await redeem('t3', 'Carla'); const d = await redeem('t4', 'Dirk');
  assert.deepEqual([statusOf(c), statusOf(d)], [[], []], 'Warteliste bleibt unerfüllt in der Queue');
  assert.match(chats().at(-2), /Carla.*Position 1/); assert.match(chats().at(-1), /Dirk.*Position 2/);
  assert.equal(rewards.find((r) => r.id === ev.rewardId).is_paused, true, 'voll samt Warteliste: Reward pausiert');

  // Ausverkauft und doppelt
  const e5 = await redeem('t5', 'Emil');
  assert.deepEqual(statusOf(e5), ['CANCELED']); assert.match(chats().at(-1), /ausgebucht/);
  const dup = await redeem('t1', 'Anna');
  assert.deepEqual(statusOf(dup), ['CANCELED']); assert.match(chats().at(-1), /schon einen Platz/);
  assert.equal((await detail()).entries.length, 4);

  // Chat-Befehle
  const say = async (text, id = 't3', name = 'Carla', badges = []) => { const n0 = chats().length; await handleChat({ broadcaster_user_id: '999', chatter_user_id: id, chatter_user_name: name, badges, message_id: 'tk-' + Math.random(), message: { text } }, await getSettings()); return chats().slice(n0); };
  assert.match((await say('!tickets'))[0], /Community-Abend Mittwoch \(Mi 25\.11\. 19:00\): 0 von 2 Plätzen frei, Warteliste: 2/);
  assert.match((await say('!platz'))[0], /Carla.*Warteliste, Position 1/);
  assert.match((await say('!steam CarlaMC'))[0], /CarlaMC/);
  assert.equal((await detail()).entries.find((x) => x.name === 'Carla').ingame, 'CarlaMC');

  // Absage: Anna gibt zurück, Carla rückt nach, Einlösung wird erfüllt, Reward wieder frei
  const out = await say('!absagen', 't1', 'Anna');
  assert.match(out[0], /Carla ist nachgerückt/); assert.match(out[1], /Anna.*zurückgegeben/);
  assert.deepEqual(statusOf(c), ['FULFILLED']);
  assert.equal(rewards.find((r) => r.id === ev.rewardId).is_paused, false, 'Platz in der Warteliste frei: Reward wieder offen');
  const after = (await detail()).entries;
  assert.deepEqual(after.map((x) => [x.name, x.status, x.position]), [['Anna', 'cancelled', null], ['Bernd', 'ticket', null], ['Carla', 'ticket', null], ['Dirk', 'waitlist', 1]]);

  // Mods: von Hand hinzufügen und entfernen, normale Zuschauer dürfen das nicht
  assert.deepEqual(await say('!ticketadd raiderin', 't9', 'Zuschauer'), []);
  const mod = [{ set_id: 'moderator', id: '1' }];
  assert.match((await say('!ticketadd raiderin', 't9', 'ModMax', mod))[0], /RaiderIn steht auf der Warteliste.*Platz 2/);
  assert.match((await say('!ticketremove dirk', 't9', 'ModMax', mod))[0], /Dirk ist bei Community-Abend Mittwoch entfernt/);
  assert.deepEqual(statusOf(d), ['CANCELED'], 'Wartelisten-Einlösung wird erstattet');
  assert.match((await say('!ticketremove niemand', 't9', 'ModMax', mod))[0], /kein Ticket/);

  // Admin: Anwesenheit, Nachrücken von Hand, Event beenden
  assert.equal((await T('POST', `tickets/${ev.id}/attendance`, { userId: 't2', status: 'attended' })).ok, true);
  assert.equal((await T('POST', `tickets/${ev.id}/attendance`, { userId: 't3', status: 'noshow' })).ok, true);
  const csv = await (await admin(adminReq('GET', `tickets/${ev.id}/csv`, null, cookie))).text();
  assert.match(csv, /"Bernd","attended".*\n.*"Carla","noshow"/);
  const list = await T('GET', 'tickets');
  assert.deepEqual([list.events[0].attended, list.events[0].noshow, list.events[0].taken], [1, 1, 2]);
  const ended = await T('PUT', `tickets/${ev.id}`, { status: 'ended' });
  assert.equal(ended.event.status, 'ended');
  assert.equal((await detail()).entries.find((x) => x.name === 'RaiderIn').status, 'cancelled', 'Warteliste am Event-Ende storniert');
  assert.equal(rewards.find((r) => r.id === ev.rewardId).is_enabled, false);
});

await test('Tickets: gleichzeitige Einlösungen überschreiten das Limit nie; Ein-Ticket-pro-Woche; Nachrück-Frist', async () => {
  const { handleChat } = await import('../netlify/lib/chat/chat.mjs');
  const { sweepOffers } = await import('../netlify/lib/belohnungen/tickets.mjs');
  const T = (m, p, b) => admin(adminReq(m, p, b, cookie)).then((r) => r.json());
  const wed = (await T('POST', 'tickets', { name: 'Mittwoch', startsAt: '2026-11-25T19:00', seats: 3, cost: 500, status: 'open', waitlistMax: 20, oneWeek: true })).event;
  const fri = (await T('POST', 'tickets', { name: 'Freitag', startsAt: '2026-11-27T19:00', seats: 2, cost: 500, status: 'open', waitlistMax: 20, oneWeek: true, promoteMinutes: 10 })).event;
  let rn = 100;
  const redeem = (ev, uid, name) => webhook(signed('notification', { subscription: { type: 'channel.channel_points_custom_reward_redemption.add' }, event: { id: 'cr' + ++rn, user_id: uid, user_name: name, user_input: '', reward: { id: ev.rewardId, title: 'x' } } }, { id: 'cm' + rn }));
  await Promise.all(Array.from({ length: 8 }, (_, i) => redeem(wed, 'u' + i, 'Gast' + i)));
  const rows = (await T('GET', `tickets/${wed.id}`)).entries;
  assert.equal(rows.filter((x) => x.status === 'ticket').length, 3, 'genau 3 Tickets');
  assert.equal(rows.filter((x) => x.status === 'waitlist').length, 5);
  assert.deepEqual(rows.filter((x) => x.status === 'waitlist').map((x) => x.position).sort(), [1, 2, 3, 4, 5]);

  // wer am Mittwoch dabei ist (oder wartet), bekommt am Freitag kein Ticket
  const n0 = chats().length;
  await redeem(fri, 'u0', 'Gast0');
  assert.match(chats().at(-1), /pro Woche gibt es nur ein Ticket/);
  assert.equal(calls.filter((c) => c.path.endsWith('/redemptions') && c.query.id === 'cr' + rn).at(-1).body.status, 'CANCELED');
  assert.equal((await T('GET', `tickets/${fri.id}`)).entries.length, 0);

  // Nachrück-Frist am Freitag: 2 Plätze, 3 Leute
  await redeem(fri, 'f1', 'Fee'); await redeem(fri, 'f2', 'Flo'); const late = 'cr' + (rn + 1); await redeem(fri, 'f3', 'Fynn');
  const cancel = async (id, name, text = '!absagen') => handleChat({ broadcaster_user_id: '999', chatter_user_id: id, chatter_user_name: name, badges: [], message_id: 'ab-' + Math.random(), message: { text } }, await getSettings());
  await cancel('f1', 'Fee');
  let f = (await T('GET', `tickets/${fri.id}`)).entries.find((x) => x.name === 'Fynn');
  assert.equal(f.status, 'offered'); assert.match(chats().at(-2), /Fynn.*10 Minuten.*!dabei/);
  assert.deepEqual(calls.filter((c) => c.path.endsWith('/redemptions') && c.query.id === late).map((c) => c.body.status), [], 'noch nicht erfüllt');
  // Frist läuft ab: Platz wird frei, sonst steht niemand mehr auf der Warteliste
  assert.equal(await sweepOffers(await getSettings(), Date.now() + 11 * 60_000), 1);
  f = (await T('GET', `tickets/${fri.id}`)).entries.find((x) => x.name === 'Fynn');
  assert.equal(f.status, 'cancelled');
  assert.deepEqual(calls.filter((c) => c.path.endsWith('/redemptions') && c.query.id === late).map((c) => c.body.status), ['CANCELED']);
  assert.match(chats().at(-1), /Fynn hat sich nicht gemeldet/);

  // Event löschen räumt Reward und Abo ab
  for (const ev of [wed, fri]) assert.equal((await T('DELETE', `tickets/${ev.id}`)).ok, true);
  assert.ok(!rewards.some((r) => r.id === wed.rewardId));
  assert.ok(!subs.some((x) => x.condition.reward_id === wed.rewardId));
  assert.equal((await T('GET', 'tickets')).events.length, 1, 'nur das erste Event ist noch da');
  assert.equal((await admin(adminReq('GET', 'tickets'))).status, 401, 'ohne Login');
});

await test('Tickets: ausgeschaltet nimmt nichts an (Punkte zurück)', async () => {
  const T = (m, p, b) => admin(adminReq(m, p, b, cookie)).then((r) => r.json());
  const ev = (await T('POST', 'tickets', { name: 'Aus', startsAt: '2026-12-01T19:00', seats: 2, status: 'open' })).event;
  await admin(adminReq('PUT', 'settings', { ticketsEnabled: false }, cookie));
  await webhook(signed('notification', { subscription: { type: 'channel.channel_points_custom_reward_redemption.add' }, event: { id: 'off1', user_id: 'o1', user_name: 'Olli', user_input: '', reward: { id: ev.rewardId, title: 'x' } } }, { id: 'moff1' }));
  assert.deepEqual(calls.filter((c) => c.path.endsWith('/redemptions') && c.query.id === 'off1').map((c) => c.body.status), ['CANCELED']);
  assert.equal((await T('GET', `tickets/${ev.id}`)).entries.length, 0);
});


// ---- Geburtstags-Gewinnspiel
await test('Gewinnspiel: Ticket, Wochenpunkte, Lose-Deckel, Sperrliste, Ziehung, Links, Nachziehen, Adresse', async () => {
  const gw = await import('../netlify/lib/belohnungen/gewinn.mjs');
  const gewinnFn = await import('../netlify/functions/gewinn.mjs');
  const community = (await import('../netlify/functions/community.mjs')).default;
  const api = (m, p, b) => admin(adminReq(m, p, b, cookie));
  const pub = (p, init = {}) => gewinnFn.default(new Request(BASE + p, { headers: { 'x-forwarded-for': init.ip ?? '1.2.3.4', ...(init.body ? { 'content-type': 'application/json' } : {}) }, ...init, body: init.body ? JSON.stringify(init.body) : undefined }));
  const sent = () => calls.filter((c) => c.path.endsWith('/whispers'));
  const status = (id) => calls.filter((c) => c.method === 'PATCH' && c.query.id === id).map((c) => c.body.status).at(-1);

  // Ohne Login ist nichts erreichbar; einschalten, Rewards abgleichen
  assert.equal((await admin(adminReq('GET', 'gewinn'))).status, 401);
  assert.equal((await admin(adminReq('POST', 'gewinn/draw', { confirm: true }))).status, 401);
  await admin(adminReq('PUT', 'settings', { gwEnabled: true, gwRevealSeconds: 0, chatEnabled: true }, cookie));
  const setup = await (await api('POST', 'setup', {})).json();
  assert.equal(setup.gewinn, 'Geburtstags-Ticket');
  const state = await db.get('config/state');
  assert.ok(state.gwRewardId && subs.some((x) => x.condition.reward_id === state.gwRewardId), 'Reward und Webhook');

  // Ziehung anlegen: Zeiten liegen in der Vergangenheit, drei Preise
  let v = await (await api('POST', 'gewinn/new', {})).json();
  assert.equal(v.draw.prizes.length, 3);
  assert.equal(v.window, 'vorher', 'Standard: Fenster öffnet erst am 30.11.');
  // Zweite, einfache Verlosung: bleibt zunächst inaktiv, Tickets erst per Knopf, ein Los je Ticket
  const bdayId = v.draw.id;
  let v2 = await (await api('POST', 'gewinn/new', { simple: true })).json();
  assert.equal(v2.draw.id, bdayId, 'die laufende Ziehung bleibt aktiv');
  assert.equal(v2.draws.length, 2);
  const simple = v2.draws.find((x) => x.id !== bdayId);
  v2 = await (await api('POST', 'gewinn/select', { id: simple.id })).json();
  assert.equal(v2.draw.id, simple.id);
  assert.equal(v2.draw.prizes.length, 1);
  assert.equal(v2.draw.maxLots, 1);
  assert.equal(v2.window, 'vorher', 'Tickets öffnen erst per Knopf');
  assert.equal(v2.bonusWindow, 'zu');
  v2 = await (await api('POST', 'gewinn/window', { action: 'open' })).json();
  assert.equal(v2.window, 'offen');
  v = await (await api('POST', 'gewinn/select', { id: bdayId })).json();
  assert.equal(v.draw.id, bdayId);
  const keyPrize = v.draw.prizes[0];
  v = await (await api('PUT', 'gewinn/config', { pointsFrom: '2020-01-01T00:00', ticketOpen: '2020-01-01T00:00', prizes: [{ ...keyPrize, key: 'ABCD-1234' }, ...v.draw.prizes.slice(1)] }, )).json();
  assert.equal(v.window, 'offen');
  assert.equal(v.draw.pointsFrom, '2020-01-01T00:00', 'Zeiten in der Zeitzone des Kanals');
  const id = v.draw.id;
  const redeem = (rid, uid, name) => webhook(signed('notification', redemption(rid, uid, name, state.gwRewardId)));
  const lastChat = () => chats().at(-1);

  // Wochenpunkte: Check-in (mit Streak-Bonus) und Chat mit Mindestabstand
  await webhook(signed('notification', redemption('gwc1', '102', 'Bob')));
  assert.equal((await db.get(`gw/${id}/pts/102`)).points, 50 + 10, 'Check-in 50 + Streak 1 x 10');
  const settings = await getSettings();
  const t0 = Date.now();
  assert.deepEqual([await gw.countChat('102', 'Bob', settings, t0), await gw.countChat('102', 'Bob', settings, t0 + 5000), await gw.countChat('102', 'Bob', settings, t0 + 30_000)], [true, false, true], 'Abstand 20 s');
  assert.equal((await db.get(`gw/${id}/pts/102`)).points, 64);
  await db.set(`gw/${id}/pts/103`, { name: 'Cara', checkinDays: [], streakPts: 0, chatCount: 0, chatDay: null, dayMsgs: 0, lastAt: 0, points: 5000 });
  await db.set(`gw/${id}/pts/104`, { name: 'Dan', checkinDays: [], streakPts: 0, chatCount: 0, chatDay: null, dayMsgs: 0, lastAt: 0, points: 250 });
  assert.deepEqual([0, 99, 100, 250, 5000].map((p) => gw.lotsFor({ perPoints: 100, maxLots: 10 }, p)), [1, 1, 2, 3, 10], 'Deckel bei 10');

  // Ticket: eins pro Person, auch bei gleichzeitigen Einlösungen; Sperrliste; Fenster zu
  await redeem('gt101', '101', 'Alice');
  assert.equal(status('gt101'), 'FULFILLED'); assert.match(lastChat(), /Alice, dein Geburtstags-Ticket/);
  await redeem('gt101b', '101', 'Alice');
  assert.equal(status('gt101b'), 'CANCELED', 'zweites Ticket wird erstattet'); assert.match(lastChat(), /schon/);
  await redeem('gt101', '101', 'Alice'); // dieselbe Zustellung nochmal (EventSub wiederholt)
  assert.equal((await db.list(`gw/${id}/ticket/`)).length, 1);
  await Promise.all([redeem('gt106a', '106', 'Fred'), redeem('gt106b', '106', 'Fred')]);
  assert.equal((await db.list(`gw/${id}/ticket/`)).length, 2, 'gleichzeitig: nur ein Ticket');
  assert.deepEqual([status('gt106a'), status('gt106b')].sort(), ['CANCELED', 'FULFILLED']);
  v = await (await api('POST', 'gewinn/block', { name: 'Eve' })).json();
  await redeem('gt105', '105', 'Eve'); assert.equal(status('gt105'), 'CANCELED'); assert.match(lastChat(), /leider nicht mitmachen/);
  for (const [rid, uid, name] of [['gt102', '102', 'Bob'], ['gt103', '103', 'Cara'], ['gt104', '104', 'Dan']]) await redeem(rid, uid, name);
  assert.equal((await db.get(`gw/${id}/ticket/102`)).points, 64, 'Punktestand beim Einlösen wird protokolliert');
  v = await (await api('GET', 'gewinn')).json();
  assert.deepEqual(v.tickets.map((t) => [t.name, t.lots]), [['Alice', 1], ['Fred', 1], ['Bob', 1], ['Cara', 10], ['Dan', 3]]);
  assert.equal(v.stats.totalLots, 16); assert.equal(v.stats.participants, 5);
  await api('POST', 'gewinn/window', { action: 'close' }); await redeem('gt107', '107', 'Zu'); assert.equal(status('gt107'), 'CANCELED', 'Fenster zu');
  await api('POST', 'gewinn/window', { action: 'open' });

  // Gewichtete Ziehung: mit Seed nachvollziehbar, Gewichtung wirkt, ohne Zurücklegen
  const entries = [{ id: 'a', name: 'A', lots: 1 }, { id: 'b', name: 'B', lots: 9 }];
  assert.deepEqual(gw.weightedDraw(entries, 2, 'x').winners, gw.weightedDraw([...entries].reverse(), 2, 'x').winners, 'Reihenfolge der Eingabe egal');
  let bFirst = 0; for (let i = 0; i < 600; i++) { const r = gw.weightedDraw(entries, 2, 's' + i).winners; if (r[0].id === 'b') bFirst++; assert.notEqual(r[0].id, r[1].id); }
  assert.ok(bFirst > 480 && bFirst < 590, `Gewichtung 9:1, B vorn in ${bFirst}/600`);
  const t1 = await (await api('POST', 'gewinn/test-draw', { seed: 'probe' })).json();
  assert.deepEqual((await (await api('POST', 'gewinn/test-draw', { seed: 'probe' })).json()).winners, t1.winners, 'fester Seed, gleiches Ergebnis');
  assert.equal((await db.list(`gw/${id}/w/`)).length, 0, 'Test-Ziehung speichert nichts');

  // Echte Ziehung: Bestätigung nötig, einmalig, Protokoll, Chat und Links
  assert.equal((await api('POST', 'gewinn/draw', { seed: 'fest' })).status, 400);
  const chatsBefore = chats().length;
  v = await (await api('POST', 'gewinn/draw', { confirm: true, seed: 'fest' })).json();
  assert.equal((await api('POST', 'gewinn/draw', { confirm: true })).status, 409, 'nur einmal');
  const result = await db.get(`gw/${id}/result`);
  const expect = gw.weightedDraw(result.entries, 3, 'fest').winners.map((w) => w.id);
  assert.deepEqual(result.winners.map((w) => w.twitchId), expect);
  assert.ok(!result.entries.some((e) => e.id === '105'), 'Gesperrte zählen nicht'); assert.equal(result.participants, 5);
  assert.deepEqual(result.excluded, []); assert.match(result.hash, /^[0-9a-f]{64}$/); assert.equal(result.seed, 'fest');
  assert.equal(chats().slice(chatsBefore).filter((m) => /gewinnt/.test(m)).length, 3);
  assert.ok(chats().slice(chatsBefore)[0].startsWith('🎉 Platz 3'), 'vom letzten zum ersten Platz');
  assert.ok(!chats().slice(chatsBefore).join().includes('/gewinn/'), 'Link nie im öffentlichen Chat');
  assert.equal(sent().length, 3);
  assert.ok(sent().every((c) => /\/gewinn\/[A-Za-z0-9_-]{43}/.test(c.body.message)));
  assert.equal((await redeem('gt108', '108', 'Spät')).status, 204); assert.equal(status('gt108'), 'CANCELED', 'nach der Ziehung keine Tickets mehr');
  const proto = await (await api('GET', 'gewinn/protocol')).json();
  assert.equal(proto.result.log.length, 3);
  assert.equal((await api('PUT', 'gewinn/config', { perPoints: 1 })).status, 200);
  assert.equal((await db.get(`gw/${id}/../draw/${id}`) ?? await db.get(`gw/draw/${id}`)).perPoints, 100, 'Gewichtung nach der Ziehung gesperrt');

  // Öffentliche Overlay-Daten: nur Gewinner, keine Teilnehmerliste
  const ov = await (await pub('/gewinn/api/overlay')).json();
  assert.equal(ov.active, true); assert.equal(ov.winners.length, 3); assert.ok(!JSON.stringify(ov).includes('entries'));
  assert.equal((await pub('/gewinn/overlay')).status, 200);

  // Gewinner-Links
  const winners = (await db.list(`gw/${id}/w/`)).length && (await gw.winnersOf(id));
  const keyW = winners.find((w) => w.kind === 'key'), items = winners.filter((w) => w.kind === 'item');
  assert.ok(winners.every((w) => w.status === 'link_verschickt' && w.sentVia === 'whisper'));
  assert.equal((await pub('/gewinn/' + 'x'.repeat(43))).status, 404, 'falscher Code');
  assert.equal((await pub(`/gewinn/${keyW.code}`)).status, 200);
  const info = await (await pub(`/gewinn/api/${keyW.code}`)).json();
  assert.deepEqual([info.state, info.kind], ['confirm', 'key']);
  assert.equal((await pub(`/gewinn/api/${keyW.code}/confirm`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' })).status, 415);
  const got = await (await pub(`/gewinn/api/${keyW.code}/confirm`, { method: 'POST', body: {} })).json();
  assert.equal(got.key, 'ABCD-1234');
  assert.equal((await pub(`/gewinn/api/${keyW.code}/confirm`, { method: 'POST', body: {} })).status, 410, 'nicht erneut nutzbar');
  assert.equal((await (await pub(`/gewinn/api/${keyW.code}`)).json()).state, 'done');
  assert.equal((await gw.getWinner(id, keyW.id)).status, 'abgeschlossen');
  // Sachpreis: melden, dann Adresse (Zustimmung, Land, Pflichtfelder), danach verbraucht
  const it = items[0];
  assert.equal((await (await pub(`/gewinn/api/${it.code}/address`, { method: 'POST', body: {} })).status), 410, 'Adresse erst nach der Meldung');
  assert.equal((await (await pub(`/gewinn/api/${it.code}/confirm`, { method: 'POST', body: {} })).json()).kind, 'item');
  const addr = { name: 'Max Muster', street: 'Hauptstr. 1', zip: '12345', city: 'Berlin', country: 'DE', email: '', consent: true };
  assert.equal((await pub(`/gewinn/api/${it.code}/address`, { method: 'POST', body: { ...addr, consent: false } })).status, 400);
  assert.equal((await pub(`/gewinn/api/${it.code}/address`, { method: 'POST', body: { ...addr, country: 'AT' } })).status, 400, 'nur Deutschland');
  assert.equal((await pub(`/gewinn/api/${it.code}/address`, { method: 'POST', body: { ...addr, street: '' } })).status, 400);
  assert.equal((await pub(`/gewinn/api/${it.code}/address`, { method: 'POST', body: addr })).status, 200);
  assert.equal((await pub(`/gewinn/api/${it.code}/address`, { method: 'POST', body: addr })).status, 410, 'nur einmal');
  const raw = fs.readFileSync(path.join(process.env.LOCAL_STORE_DIR, 'checkin', encodeURIComponent(`gwaddr/${it.id}`)), 'utf8');
  assert.ok(!raw.includes('Hauptstr') && !raw.includes('Muster'), 'Adresse liegt verschlüsselt');
  assert.equal((await (await api('GET', `gewinn/winner/${it.id}/address`)).json()).address.city, 'Berlin');
  assert.equal((await admin(adminReq('GET', `gewinn/winner/${it.id}/address`))).status, 401);
  const bk = await (await api('GET', 'backup')).text();
  assert.ok(bk.includes('gw/draw/') && !bk.includes('gwaddr/') && !bk.includes('Hauptstr'), 'Sicherung enthält die Ziehung, aber keine Adressen');

  // Nicht gemeldet nach 24 Stunden: automatisch nachziehen, neuer Link, alter ungültig
  const late = (await gw.winnersOf(id)).find((w) => w.id === items[1].id);
  const oldCode = late.code, wBefore = sent().length;
  assert.deepEqual(await gw.gewinnTick(await getSettings(), Date.parse(late.deadline) - 1000), { redrawn: 0, deleted: 0 });
  assert.equal((await (await pub(`/gewinn/api/${oldCode}`)).json()).state, 'confirm');
  const r = await gw.gewinnTick(await getSettings(), Date.parse(late.deadline) + 1000);
  assert.equal(r.redrawn, 1);
  assert.equal((await gw.getWinner(id, late.id)).status, 'verfallen');
  assert.equal((await pub(`/gewinn/api/${oldCode}`)).status, 404, 'alter Link tot');
  const all = await gw.winnersOf(id);
  const fresh = all.find((w) => w.place === late.place && w.status === 'link_verschickt');
  assert.ok(fresh && fresh.twitchId !== late.twitchId && !winners.some((w) => w.twitchId === fresh.twitchId) , 'neuer Gewinner, kein bisheriger');
  assert.equal(sent().length, wBefore + 1); assert.match(chats().at(-1), /Nachgezogen/);
  assert.equal((await db.list(`gw/${id}/redraw/`)).length, 1, 'Nachziehen im Protokoll');
  // Abgelaufener Link (Frist vorbei, noch nicht nachgezogen)
  fresh.deadline = new Date(Date.now() - 1000).toISOString(); await gw.saveWinner(fresh);
  assert.equal((await (await pub(`/gewinn/api/${fresh.code}`)).json()).state, 'expired');
  assert.equal((await pub(`/gewinn/api/${fresh.code}/confirm`, { method: 'POST', body: {} })).status, 410);

  fresh.deadline = new Date(Date.now() + 60 * 86_400_000).toISOString(); await gw.saveWinner(fresh); // für die Zeitsprünge unten

  // Manuell: als versendet markieren, Adresse wird nach der Aufbewahrung gelöscht
  assert.equal((await api('POST', `gewinn/winner/${it.id}/shipped`, {})).status, 200);
  const shipped = await gw.getWinner(id, it.id); assert.equal(shipped.status, 'versendet');
  assert.equal((await gw.gewinnTick(await getSettings(), Date.now() + 29 * 86_400_000)).deleted, 0);
  assert.equal((await gw.gewinnTick(await getSettings(), Date.now() + 31 * 86_400_000)).deleted, 1);
  assert.equal(await gw.readAddress(it.id), null); assert.equal((await gw.getWinner(id, it.id)).status, 'abgeschlossen');

  // Flüstern geht nicht: verknüpftes Konto bekommt eine Discord-DM, sonst bleibt es bei „von Hand“
  whisperFails = true;
  const target = (await gw.winnersOf(id)).find((w) => w.status === 'link_verschickt' && w.kind === 'item');
  assert.ok(target);
  await db.set('link/twitch/' + target.twitchId, { discordId: '123456789012345678', discordName: 'x', twitchId: target.twitchId, twitchName: target.name });
  assert.equal((await api('POST', `gewinn/winner/${target.id}/link`, {})).status, 200);
  const re = await gw.getWinner(id, target.id);
  assert.equal(re.dmQueued, true); assert.equal(re.status, 'gezogen');
  process.env.LINK_SECRET ||= 'geheim-link';
  const cReq = (m, p, b) => community(new Request(BASE + '/api/community/' + p, { method: m, headers: { authorization: 'Bearer ' + process.env.LINK_SECRET }, body: b ? JSON.stringify(b) : undefined }));
  const dms = (await (await cReq('GET', 'gewinn/dm')).json()).dms;
  assert.equal(dms.length, 1); assert.match(dms[0].message, /\/gewinn\//);
  assert.equal((await community(new Request(BASE + '/api/community/gewinn/dm'))).status, 401);
  assert.equal((await (await cReq('POST', 'gewinn/dm/ack', { winnerId: dms[0].winnerId })).json()).ok, true);
  assert.equal((await gw.getWinner(id, target.id)).status, 'link_verschickt');
  // DM nicht zustellbar (Empfänger hat DMs gesperrt): Eintrag verschwindet, Dashboard zeigt „von Hand schicken“
  assert.equal((await api('POST', `gewinn/winner/${target.id}/link`, {})).status, 200);
  assert.equal((await (await cReq('GET', 'gewinn/dm')).json()).dms.length, 1);
  assert.equal((await (await cReq('POST', 'gewinn/dm/ack', { winnerId: target.id, failed: true })).json()).ok, true);
  const nodm = await gw.getWinner(id, target.id);
  assert.deepEqual([nodm.dmQueued, nodm.sendError, nodm.status], [false, 'Discord-DM nicht zustellbar', 'gezogen']);
  assert.equal((await (await cReq('GET', 'gewinn/dm')).json()).dms.length, 0);
  whisperFails = false;

  // Missbrauchsabwehr: viele falsche Codes von einer Adresse werden gebremst
  gewinnFn.resetLimits();
  const codes = []; for (let i = 0; i < 12; i++) codes.push((await pub(`/gewinn/api/${'y'.repeat(42)}${i % 10}`, { ip: '9.9.9.9' })).status);
  assert.deepEqual(codes.slice(0, 10), Array(10).fill(404)); assert.equal(codes[11], 429);
  assert.equal((await pub('/gewinn/api/overlay', { ip: '8.8.8.8' })).status, 200, 'andere Adresse unbetroffen');
  gewinnFn.resetLimits();
  // Bedingungen erst nach Veröffentlichung sichtbar
  assert.equal((await pub('/gewinn/bedingungen')).status, 404);
  await api('PUT', 'gewinn/config', { termsPublished: true });
  assert.match(await (await pub('/gewinn/bedingungen')).text(), /Twitch ist weder Veranstalter noch Sponsor/);
  await admin(adminReq('PUT', 'settings', { gwEnabled: false }, cookie));
});

await test('Gewinnspiel: Mitternachts-Los (Fenster, einmalig, Extra-Los nur mit Ticket, Reward-Pause)', async () => {
  const gw = await import('../netlify/lib/belohnungen/gewinn.mjs');
  const api = (m, p, b) => admin(adminReq(m, p, b, cookie));
  await api('PUT', 'settings', { gwEnabled: true, gwBonusEnabled: true, gwRevealSeconds: 0, chatEnabled: true });
  const setup = await (await api('POST', 'setup', {})).json();
  assert.equal(setup.gewinnBonus, 'Mitternachts-Los');
  assert.equal((await getSettings()).gwBonusRewardCost, 15, 'Preis 15 Kanalpunkte');
  const state = await db.get('config/state');
  assert.ok(state.gwBonusRewardId && subs.some((x) => x.condition.reward_id === state.gwBonusRewardId), 'Reward und Webhook');
  const made = await (await api('POST', 'gewinn/new', {})).json();
  const newId = made.draws.find((x) => x.id !== made.draw.id && !x.drawn)?.id ?? made.draw.id;
  const v = await (await api('POST', 'gewinn/select', { id: newId })).json();
  const id = v.draw.id;
  assert.equal(v.draw.bonusOpen, '2026-11-29T00:00'); assert.equal(v.draw.bonusClose, '2026-11-29T00:30');
  const d = await gw.getDraw(id);
  const tz = (await getSettings()).timezone;
  const at = (hhmm) => Date.parse(gw.parseLocal(`2026-11-29T${hhmm}`, tz));
  assert.deepEqual([at('23:59') - 86_400_000, at('00:00'), at('00:29'), at('00:30')].map((t) => gw.bonusState(d, t)), ['vorher', 'offen', 'offen', 'zu']);
  const bonus = (rid, uid, name) => ({ id: rid, user_id: uid, user_name: name, reward: { id: state.gwBonusRewardId } });
  const settings = await getSettings();
  // Außerhalb des Fensters: Hinweis und Punkte zurück
  const before = chats().length;
  assert.equal((await gw.handleGewinnBonus(bonus('b0', '301', 'Eva'), settings, at('00:00') - 60_000)).reason, 'closed');
  assert.equal(chats().length, before + 1);
  // Im Fenster: eins pro Person, auch bei gleichzeitigen Einlösungen
  const [r1, r2] = await Promise.all([gw.handleGewinnBonus(bonus('b1', '301', 'Eva'), settings, at('00:05')), gw.handleGewinnBonus(bonus('b2', '301', 'Eva'), settings, at('00:05'))]);
  assert.deepEqual([r1.ok, r2.ok].sort(), [false, true]);
  assert.equal((await db.list(`gw/${id}/bonus/`)).length, 1);
  // Extra-Los zählt nur mit Ticket, obendrauf und nicht gegen den Deckel
  await api('PUT', 'gewinn/config', { pointsFrom: '2020-01-01T00:00', ticketOpen: '2020-01-01T00:00' });
  const blank = { checkinDays: [], streakPts: 0, chatCount: 0, chatDay: null, dayMsgs: 0, lastAt: 0 };
  await db.set(`gw/${id}/pts/301`, { ...blank, name: 'Eva', points: 5000 });
  await db.set(`gw/${id}/pts/302`, { ...blank, name: 'Finn', points: 0 });
  await db.set(`gw/${id}/ticket/301`, { name: 'Eva', at: '2026-11-30T00:01:00.000Z', points: 0, redemptionId: 't1' });
  await db.set(`gw/${id}/ticket/302`, { name: 'Finn', at: '2026-11-30T00:02:00.000Z', points: 0, redemptionId: 't2' });
  await db.set(`gw/${id}/bonus/999`, { name: 'OhneTicket', at: new Date().toISOString(), redemptionId: 'b9' });
  const rows = await gw.participants(await gw.getDraw(id));
  assert.deepEqual(rows.map((r) => [r.name, r.lots, r.extra]), [['Eva', 11, true], ['Finn', 1, false]], 'Eva: 10 (Deckel) + 1 Extra, ohne Ticket zählt nichts');
  // Reward-Pause folgt dem Fenster
  const paused = () => calls.filter((c) => c.method === 'PATCH' && c.query.id === state.gwBonusRewardId && 'is_paused' in c.body).at(-1)?.body.is_paused;
  await gw.gewinnTick(settings, at('00:10')); assert.equal(paused(), false, 'im Fenster aktiv');
  await gw.gewinnTick(settings, at('00:40')); assert.equal(paused(), true, 'danach pausiert');
  await api('PUT', 'settings', { gwEnabled: false });
});

await test('Störungs-Meldung: stiller VerwirrBot (Lebenszeichen), Statistik misst nicht mehr, ausschaltbar', async () => {
  const gh = await import('../netlify/lib/system/gesundheit.mjs');
  const comm = (await import('../netlify/lib/belohnungen/community.mjs'));
  const communityFn = (await import('../netlify/functions/community.mjs')).default;
  const put = (b) => admin(adminReq('PUT', 'settings', b, cookie));
  await db.delete('bot/seen'); await db.delete('stat/state');
  await put({ healthBotWatch: true, statsEnabled: false });
  const T = Date.now(), MIN = 60_000;
  assert.equal((await gh.collect(await getSettings(), T)).bot, undefined, 'noch nie gesehen: kein Alarm (Bot gibt es vielleicht gar nicht)');

  // Ein Abruf mit dem Geheimwort ist das Lebenszeichen, ein falsches Geheimwort zählt nicht
  process.env.LINK_SECRET = 'geheimwort-12345';
  const ask = (secret) => communityFn(new Request(BASE + '/api/community/gewinn/dm', { headers: { authorization: `Bearer ${secret}` } }));
  assert.equal((await ask('falsch')).status, 401); assert.equal(await db.get('bot/seen'), null, 'falsches Geheimwort: kein Lebenszeichen');
  assert.equal((await ask('geheimwort-12345')).status, 200);
  const seen = (await db.get('bot/seen')).at;
  assert.ok(Math.abs(seen - Date.now()) < 5000);
  delete process.env.LINK_SECRET;

  assert.equal((await gh.collect(await getSettings(), seen + 14 * MIN)).bot, undefined, 'unter 15 Minuten: noch in Ordnung');
  assert.match((await gh.collect(await getSettings(), seen + 20 * MIN)).bot, /seit 20 Minuten nicht mehr gemeldet/);
  assert.match((await gh.collect(await getSettings(), seen + 5 * 3_600_000)).bot, /seit 5 Stunden/);
  await comm.noteBotSeen(seen + 19 * MIN); // meldet sich wieder
  assert.equal((await gh.collect(await getSettings(), seen + 20 * MIN)).bot, undefined, 'wieder da: Entwarnung');
  await db.set('bot/seen', { at: seen });
  await put({ healthBotWatch: false });
  assert.equal((await gh.collect(await getSettings(), seen + 3_600_000)).bot, undefined, 'ausgeschaltet: keine Meldung');

  // Das Dashboard zeigt es auch ohne Discord-Webhook
  await put({ healthBotWatch: true });
  const h = await (await admin(adminReq('GET', 'health', null, cookie))).json();
  assert.ok(Array.isArray(h.problems), 'die Admin-Ansicht liefert die Probleme auch ohne Discord-Webhook');

  // Statistik: Messfehler und Stillstand
  await db.delete('bot/seen');
  await put({ statsEnabled: true });
  await db.set('stat/state', { checkedAt: T, error: 'Twitch antwortet nicht' });
  assert.match((await gh.collect(await getSettings(), T)).stats, /schlägt fehl \(Twitch antwortet nicht\)/);
  await db.set('stat/state', { checkedAt: T, error: null });
  assert.equal((await gh.collect(await getSettings(), T + 5 * MIN)).stats, undefined);
  assert.match((await gh.collect(await getSettings(), T + 30 * MIN)).stats, /seit 30 Minuten nicht mehr gemessen/);
  await put({ statsEnabled: false });
  assert.equal((await gh.collect(await getSettings(), T + 30 * MIN)).stats, undefined, 'ausgeschaltet: keine Meldung');
  await db.delete('stat/state'); await put({ healthBotWatch: true });
});

await test('Sicherung: Tickets, Glücksrad, Statistik, Mediakit usw. sind dabei; eine ältere Datei löscht sie beim Einspielen nicht', async () => {
  const api = (m, p, b) => admin(adminReq(m, p, b, cookie));
  const fresh = ['ticket/event/t1', 'rad/wheel/r1', 'adv/entry/a1', 'countdown/config', 'chatstyle/9', 'quote/1', 'counter/c1', 'bonus/2030-01/7', 'bonuskey/clip1', 'rescue/7/2030-01-01', 'stat/session/000000000000001', 'mediakit/config', 'poll/state'];
  for (const k of fresh) await db.set(k, { marker: k });
  await db.set('gwaddr/w1', { geheim: 1 }); await db.set('bot/seen', { at: 1 }); await db.set('seen/x', 1);
  const file = await (await api('GET', 'backup')).json();
  assert.equal(file.version, 2); assert.ok(file.prefixes.includes('ticket/') && file.prefixes.includes('stat/'));
  for (const k of fresh) assert.deepEqual(file.entries[k], { marker: k }, `in der Sicherung: ${k}`);
  assert.ok(!Object.keys(file.entries).some((k) => k.startsWith('gwaddr/') || k.startsWith('seen/') || k.startsWith('bot/') || k === 'config/tokens'), 'Adressen, kurzlebiges und Tokens bleiben draußen');

  // Eine Datei aus der Zeit vor den neuen Bereichen (Version 1, ohne Liste der Bereiche)
  const NEW = ['ticket/', 'rad/', 'adv/', 'countdown/', 'chatstyle/', 'quote/', 'counter/', 'bonus/', 'bonuskey/', 'rescue/', 'stat/', 'mediakit/', 'poll/', 'level/'];
  const old = { format: 'stadtwache-backup', version: 1, created: '2026-01-01T00:00:00Z', media: false, entries: Object.fromEntries(Object.entries(file.entries).filter(([k]) => !NEW.some((p) => k.startsWith(p)))) };
  assert.equal((await api('POST', 'backup', { backup: old, confirm: true })).status, 200);
  for (const k of fresh) assert.deepEqual(await db.get(k), { marker: k }, `bleibt beim Einspielen einer älteren Datei: ${k}`);
  assert.deepEqual(await db.get('gwaddr/w1'), { geheim: 1 }); assert.deepEqual(await db.get('seen/x'), 1);

  // Die aktuelle Datei ersetzt dagegen auch diese Bereiche: Neueres verschwindet, Gesichertes kommt zurück
  await db.set('ticket/event/t2', { marker: 'neu' }); await db.delete('rad/wheel/r1');
  assert.equal((await api('POST', 'backup', { backup: file, confirm: true })).status, 200);
  assert.equal(await db.get('ticket/event/t2'), null); assert.deepEqual(await db.get('rad/wheel/r1'), { marker: 'rad/wheel/r1' });

  // Eine manipulierte Liste kann keine fremden Bereiche leeren (nur bekannte Bereiche zählen)
  const realTokens = await db.get('config/tokens');
  await db.set('config/tokens', { geheim: 'bleibt' });
  const tricky = { ...old, version: 2, prefixes: ['config/', 'seen/', 'gwaddr/'], entries: { ...old.entries, 'seen/y': 1 } };
  const res = await api('POST', 'backup', { backup: tricky, confirm: true });
  assert.equal(res.status, 200);
  assert.deepEqual(await db.get('config/tokens'), { geheim: 'bleibt' }); assert.deepEqual(await db.get('gwaddr/w1'), { geheim: 1 }); assert.equal(await db.get('seen/y'), null, 'Einträge außerhalb des Bereichs werden nicht übernommen');
  await db.set('config/tokens', realTokens);
  for (const k of [...fresh, 'gwaddr/w1', 'bot/seen', 'seen/x']) await db.delete(k);
});

await test('Gewinnspiel-Verwaltung: Chat-Befehl, mehrere gleichzeitig, Minuten-Fenster, Monatspunkte als Lose, Preis ohne Link, Löschen', async () => {
  const gw = await import('../netlify/lib/belohnungen/gewinn.mjs');
  const { handleChat } = await import('../netlify/lib/chat/chat.mjs');
  const api = (m, p, b) => admin(adminReq(m, p, b, cookie));
  const say = async (text, id, name) => handleChat({ broadcaster_user_id: '999', chatter_user_id: id, chatter_user_name: name, message_id: crypto.randomUUID(), message: { text, fragments: [{ type: 'text', text }] } }, await getSettings());
  await api('PUT', 'settings', { gwEnabled: true, gwRevealSeconds: 0, chatEnabled: true, communityEnabled: true });
  const before = (await (await api('GET', 'gewinn')).json());
  const ticketDraw = before.draw.id; // die Ticket-Ziehung aus dem Test davor bleibt die mit dem Reward

  // Schnelles Gewinnspiel: eigene Kennung, nimmt der Ticket-Ziehung den Reward nicht weg
  let v = await (await api('POST', 'gewinn/new', { kind: 'quick' })).json();
  const quick = v.draw.id;
  assert.notEqual(quick, ticketDraw); assert.equal(v.draw.entry, 'chat'); assert.equal(v.draw.command, '!gewinn'); assert.equal(v.draw.pointsSource, 'none'); assert.equal(v.draw.prizes[0].kind, 'none');
  assert.equal((await db.get('gw/current')).id, ticketDraw, 'der Ticket-Reward bleibt, wo er ist');
  assert.equal((await api('POST', 'gewinn/select', { id: quick })).status, 404, 'ein Chat-Gewinnspiel bekommt den Reward nie');
  v = await (await api('PUT', `gewinn/${quick}/config`, { name: 'Schnellrunde', command: 'Los!!', minutes: 5, prizes: [{ name: 'Ruhm und Ehre', kind: 'none' }] })).json();
  assert.equal(v.draw.command, '!los', 'Befehl wird aufgeräumt'); assert.equal(v.draw.name, 'Schnellrunde');

  // Vor dem Öffnen passiert nichts, auch keine Antwort
  const n0 = chats().length;
  assert.equal((await say('!los', 'q1', 'Anna')).gewinn, 'closed'); assert.equal(chats().length, n0);
  // Öffnen: Ansage im Chat, schließt nach 5 Minuten
  v = await (await api('POST', `gewinn/${quick}/window`, { action: 'open' })).json();
  assert.equal(v.window, 'offen'); assert.match(chats().at(-1), /Schnellrunde.*!los/);
  assert.ok(Math.abs(Date.parse(v.draw.closesAt) - Date.now() - 300_000) < 5000, 'schließt in 5 Minuten');
  assert.equal((await say('!los', 'q1', 'Anna')).gewinn, 'entered'); assert.match(chats().at(-1), /Anna ist dabei \(1 Los/);
  const n1 = chats().length;
  assert.equal((await say('!LOS bitte', 'q1', 'Anna')).gewinn, 'duplicate'); assert.equal(chats().length, n1, 'doppelt: still');
  await say('!los', 'q2', 'Ben'); await say('!los', 'q3', 'Cem');
  await say('!los', '999', 'Streamerin'); // der Kanalinhaber darf probieren, zählt aber nicht
  v = await (await api('GET', `gewinn/${quick}`)).json();
  assert.equal(v.draw.id, quick); assert.equal(v.tickets.length, 4); assert.equal(v.stats.participants, 3); assert.equal(v.stats.totalLots, 3);
  assert.deepEqual(v.draws.find((x) => x.id === quick) && [v.draws.find((x) => x.id === quick).count, v.draws.find((x) => x.id === quick).entry], [4, 'chat']);

  // Zweites Chat-Gewinnspiel läuft gleichzeitig mit eigenem Befehl und Bonuslosen aus den Monatspunkten
  v = await (await api('POST', 'gewinn/new', { kind: 'quick' })).json();
  const month = v.draw.id;
  await api('PUT', `gewinn/${month}/config`, { name: 'Monatsrunde', command: '!monat', minutes: 0, pointsSource: 'month', perPoints: 10, maxLots: 4, replyEntry: false });
  await api('POST', `gewinn/${month}/window`, { action: 'open' });
  const settings = await getSettings();
  const m = (await import('../netlify/lib/belohnungen/community.mjs')).monthOf(settings);
  await db.set(`cmonth/${m}/q1`, { name: 'Anna', msgs: 25, days: 0, lastDay: null, dayMsgs: 0, lastAt: 0 });
  await db.set(`cmonth/${m}/q2`, { name: 'Ben', msgs: 500, days: 0, lastDay: null, dayMsgs: 0, lastAt: 0 });
  assert.equal(await gw.monthPoints(settings, 'q1'), 25 * settings.communityWeightMsg);
  const n2 = chats().length;
  await say('!monat', 'q1', 'Anna'); await say('!monat', 'q2', 'Ben'); await say('!monat', 'q3', 'Cem');
  assert.equal(chats().length, n2, 'ohne Bestätigung bleibt der Chat ruhig');
  v = await (await api('GET', `gewinn/${month}`)).json();
  const expect = async (id) => Math.min(4, 1 + Math.floor((await gw.monthPoints(settings, id)) / 10));
  assert.deepEqual(v.tickets.map((t) => [t.name, t.lots]), [['Anna', await expect('q1')], ['Ben', 4], ['Cem', await expect('q3')]], '1 Los + 1 je 10 Monatspunkte, Deckel 4');
  assert.ok(v.tickets[0].lots >= 3 && v.tickets[0].points >= 25, 'Annas Monatspunkte geben Bonuslose');
  assert.equal((await say('!los', 'q4', 'Dora')).gewinn, 'entered', 'das erste läuft daneben weiter');

  // Zeit um: der Tick schließt im Chat (einmal), danach kommt niemand mehr rein
  const later = Date.now() + 6 * 60_000;
  await gw.gewinnTick(settings, later); assert.match(chats().at(-1), /Schnellrunde.*geschlossen.*5 machen mit/);
  const n3 = chats().length; await gw.gewinnTick(settings, later + 60_000); assert.equal(chats().length, n3, 'nur einmal ansagen');
  assert.equal((await gw.handleGewinnChat({ chatter_user_id: 'q5', chatter_user_name: 'Emil' }, '!los', settings, later)).gewinn, 'closed');

  // Ziehen: Preis ohne Link ist sofort erledigt, kein Flüstern, eigene Ansage
  const whispers = calls.filter((c) => c.path.endsWith('/whispers')).length;
  await api('POST', `gewinn/${quick}/window`, { action: 'close' });
  v = await (await api('POST', `gewinn/${quick}/draw`, { confirm: true, seed: 'schnell' })).json();
  assert.equal(v.winners.length, 1); assert.equal(v.winners[0].status, 'abgeschlossen'); assert.equal(v.winners[0].link, '');
  assert.ok(v.winners[0].name !== 'Streamerin'); assert.match(chats().at(-1), /gewinnt Ruhm und Ehre/);
  assert.equal(calls.filter((c) => c.path.endsWith('/whispers')).length, whispers, 'kein Link verschickt');
  assert.equal((await api('POST', `gewinn/${quick}/draw`, { confirm: true })).status, 409);
  assert.equal((await gw.getDraw(ticketDraw)).drawnAt === (await gw.getDraw(quick)).drawnAt, false, 'andere Ziehungen bleiben unberührt');
  assert.deepEqual(await gw.gewinnTick(settings, Date.now() + 48 * 3_600_000).then((r) => r.redrawn), 0, 'ohne Frist wird nichts nachgezogen');
  // Nachziehen von Hand geht auch ohne Link
  v = await (await api('POST', `gewinn/${quick}/winner/${v.winners[0].id}/redraw`, {})).json();
  assert.equal(v.winners.filter((w) => w.status === 'abgeschlossen').length, 1); assert.equal(v.winners.filter((w) => w.status === 'verfallen').length, 1);

  // Löschen: nur ungezogene, samt Tickets
  assert.equal((await api('DELETE', `gewinn/${quick}`)).status, 409, 'gezogen bleibt wegen des Protokolls');
  v = await (await api('DELETE', `gewinn/${month}`)).json();
  assert.equal(v.draws.some((x) => x.id === month), false); assert.equal((await db.list(`gw/${month}/`)).length, 0);
  assert.equal((await say('!monat', 'q6', 'Finn')).gewinn, undefined, 'der Befehl gehört zu nichts mehr');
  await api('PUT', 'settings', { gwEnabled: false, communityEnabled: false });
});

await test('Twitch-Statistik: misst nur wenn eingeschaltet, Streams mit Lücke, Follower, Kennzahlen, Wochen, Löschen, Fehler', async () => {
  const st = await import('../netlify/lib/statistik/stats.mjs');
  const api = (m, p, b) => admin(adminReq(m, p, b, cookie));
  assert.equal((await admin(adminReq('GET', 'stats'))).status, 401, 'nur mit Login');
  assert.deepEqual(await st.statTick(await getSettings()), { skipped: true }, 'ausgeschaltet: keine Messung');
  assert.equal((await api('POST', 'stats/check', {})).status, 400);
  await api('PUT', 'settings', { statsEnabled: true });
  const settings = await getSettings();
  const realFetch = globalThis.fetch;
  let live = null, followers = 100, streamsFail = false;
  globalThis.fetch = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/helix/streams')) return streamsFail ? new Response('{"error":"boom"}', { status: 500 }) : new Response(JSON.stringify({ data: live ? [{ viewer_count: live, title: 'Bauabend', game_name: 'Enshrouded' }] : [] }), { status: 200 });
    if (u.pathname.endsWith('/channels/followers')) return new Response(JSON.stringify({ total: followers, data: [] }), { status: 200 });
    if (u.pathname.endsWith('/helix/subscriptions')) return new Response(JSON.stringify({ total: 7, data: [] }), { status: 200 });
    return realFetch(url, init);
  };
  const T0 = Date.UTC(2030, 5, 10, 12, 0), MIN = 60_000; // ein Montag
  try {
    live = 10; assert.equal((await st.statTick(settings, T0)).live, true);
    live = 20; await st.statTick(settings, T0 + MIN);
    live = 30; await st.statTick(settings, T0 + 2 * MIN);
    live = 40; await st.statTick(settings, T0 + 8 * MIN); // Lücke unter 10 Minuten: derselbe Stream
    let all = await st.allSessions();
    assert.equal(all.length, 1);
    const s1 = all[0];
    assert.deepEqual([s1.samples, s1.peak, s1.sumViewers, s1.followersStart, s1.title, s1.game], [4, 40, 100, 100, 'Bauabend', 'Enshrouded']);
    assert.deepEqual(s1.curve, [[0, 10], [1, 20], [2, 30], [8, 40]]);

    live = null; followers = 105;
    await st.statTick(settings, T0 + 9 * MIN);
    assert.equal((await st.allSessions())[0].endedAt, null, 'nach einer Minute Pause noch nicht zu Ende');
    await st.statTick(settings, T0 + 19 * MIN);
    const closed = (await st.allSessions())[0];
    assert.equal(closed.endedAt, new Date(T0 + 8 * MIN).toISOString(), 'Ende = letzte Messung');
    assert.equal(closed.followersEnd, 105);
    assert.deepEqual(st.sessionInfo(closed), { id: s1.id, startedAt: new Date(T0).toISOString(), title: 'Bauabend', game: 'Enshrouded', minutes: 8, peak: 40, avg: 25, open: false, followerPlus: 5 });
    assert.deepEqual(await db.get('stat/day/2030-06-10'), { followers: 105, subs: 7 });

    live = 15; await st.statTick(settings, T0 + 60 * MIN);
    all = await st.allSessions();
    assert.equal(all.length, 2); assert.notEqual(all[0].id, s1.id, 'nach der Pause beginnt ein neuer Stream');
    live = null;

    // Kennzahlen: nur Streams mit Dauer zählen, Follower aus den Tageswerten
    await db.set('stat/day/2030-06-09', { followers: 100, subs: 5 });
    const k = st.numbers30(await st.allSessions(), await st.allDays(), settings, T0 + 2 * 60 * MIN);
    assert.deepEqual([k.streamDays, k.avgViewers, k.maxViewers, k.newFollowers], [1, 25, 40, 5]);
    assert.ok(Math.abs(k.hoursStreamed - 8 / 60) < 1e-9 && Math.abs(k.hoursWatched - (25 * 8) / 60) < 1e-9);
    assert.equal(st.numbers30(await st.allSessions(), await st.allDays(), settings, T0 + 40 * 86_400_000).streamDays, 0, 'älter als 30 Tage zählt nicht');

    // Admin-Ansicht und Verlauf
    const v = await (await api('GET', 'stats')).json();
    assert.equal(v.enabled, true); assert.equal(v.total.streams, 1); assert.equal(v.total.followers, 105); assert.equal(v.total.subs, 7);
    assert.equal(v.sessions.length, 2); assert.equal(v.sessions.find((x) => x.id === s1.id).followerPlus, 5);
    assert.deepEqual((await (await api('GET', `stats/${s1.id}`)).json()).curve, [[0, 10], [1, 20], [2, 30], [8, 40]]);
    assert.equal((await api('GET', 'stats/abc')).status, 404, 'ungültige Kennung');

    // Wochen mit mindestens zwei Streamtagen
    await db.set('stat/session/000000000000009', { id: '000000000000009', startedAt: new Date(T0 + 86_400_000).toISOString(), lastSeen: T0 + 86_400_000 + 5 * MIN, endedAt: null, samples: 3, sumViewers: 30, peak: 12, curve: [] });
    assert.deepEqual(st.weekConsistency(await st.allSessions(), settings, T0 + 8 * 86_400_000), { ok: 1, counted: 1 });
    assert.deepEqual(st.weekConsistency(await st.allSessions(), settings, T0 + 3 * 86_400_000), { ok: 0, counted: 0 }, 'die laufende Woche zählt noch nicht');
    assert.equal((await api('DELETE', 'stats/000000000000009')).status, 200);
    assert.equal((await api('DELETE', 'stats/000000000000009')).status, 404);
    assert.deepEqual(st.weekConsistency(await st.allSessions(), settings, T0 + 8 * 86_400_000), { ok: 0, counted: 1 });

    // Fehler von Twitch: Meldung statt Absturz, danach läuft es weiter
    streamsFail = true;
    assert.match((await st.statTick(settings, T0 + 70 * MIN)).error, /500/);
    assert.match((await (await api('GET', 'stats')).json()).error, /500/);
    streamsFail = false; live = 9; await st.statTick(settings, T0 + 71 * MIN);
    assert.equal((await (await api('GET', 'stats')).json()).error, null);
  } finally { globalThis.fetch = realFetch; }
  await api('PUT', 'settings', { statsEnabled: false });
});

await test('Stream-Rückblick: Chat-Zähler im Speicher, Ereignisse im Zeitraum, Check-ins, Vergleich, Spitze, Löschen', async () => {
  const st = await import('../netlify/lib/statistik/stats.mjs');
  const { streamDay } = await import('../netlify/lib/zuschauer/checkin.mjs');
  const api = (m, p, b) => admin(adminReq(m, p, b, cookie));
  await api('PUT', 'settings', { statsEnabled: true, creditsIgnore: 'nightbot' });
  const settings = await getSettings();
  for (const k of await db.list('stat/')) await db.delete(k); // sauberer Stand
  st.resetChatCounter();
  const realFetch = globalThis.fetch;
  let live = null;
  globalThis.fetch = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/helix/streams')) return new Response(JSON.stringify({ data: live ? [{ viewer_count: live, title: 'Turmbau', game_name: 'Enshrouded' }] : [] }), { status: 200 });
    if (u.pathname.endsWith('/channels/followers')) return new Response(JSON.stringify({ total: 200, data: [] }), { status: 200 });
    if (u.pathname.endsWith('/helix/subscriptions')) return new Response(JSON.stringify({ total: 4, data: [] }), { status: 200 });
    return realFetch(url, init);
  };
  const T0 = Date.UTC(2030, 8, 2, 18, 0), MIN = 60_000, day = streamDay(settings, new Date(T0));
  try {
    // Zwei frühere Streams mit Ø 10 Zuschauern als Vergleich
    for (const [i, d] of [[1, 3], [2, 5]]) {
      const id = String(T0 - d * 86_400_000).padStart(15, '0');
      await db.set(`stat/session/${id}`, { id, startedAt: new Date(T0 - d * 86_400_000).toISOString(), lastSeen: T0 - d * 86_400_000 + 60 * MIN, endedAt: new Date(T0 - d * 86_400_000 + 60 * MIN).toISOString(), samples: 10, sumViewers: 100, peak: 15, curve: [], title: `früher ${i}` });
    }
    st.countStreamChat('u1', 'Anna'); // vor dem Start: noch kein Stream, wird nicht gezählt
    live = 10; await st.statTick(settings, T0);
    for (let i = 0; i < 5; i++) st.countStreamChat('u1', 'Anna');
    for (let i = 0; i < 3; i++) st.countStreamChat('u2', 'Ben');
    st.countStreamChat('u3', 'Cem'); for (let i = 0; i < 9; i++) st.countStreamChat('nb', 'Nightbot');
    live = 20; await st.statTick(settings, T0 + MIN); // sichert den Zähler
    live = 30; await st.statTick(settings, T0 + 2 * MIN);
    const id = (await db.get('stat/live')).id;
    assert.deepEqual((await db.get(`stat/chat/${id}`)).users.u1, { name: 'Anna', n: 5 });
    st.countStreamChat('u2', 'Ben'); live = null; await st.statTick(settings, T0 + 3 * MIN); // Stream aus, letzte Nachrichten werden noch gesichert
    assert.equal((await db.get(`stat/chat/${id}`)).users.u2.n, 4);
    st.countStreamChat('u9', 'Spaet'); await st.statTick(settings, T0 + 20 * MIN); // Stream ist vorbei: nichts mehr zählen
    assert.equal((await db.get(`stat/chat/${id}`)).users.u9, undefined);

    // Ereignisse und Check-ins des Stream-Tags
    const ev = (n, x) => db.set(`log/${day}/${n}`, x);
    await ev('a1', { t: T0 + 5 * MIN, type: 'follow', user: 'F1' }); await ev('a2', { t: T0 + 6 * MIN, type: 'follow', user: 'F2' });
    await ev('a3', { t: T0 + 7 * MIN, type: 'sub', user: 'S1' }); await ev('a4', { t: T0 + 8 * MIN, type: 'gift', user: 'G1', total: 3 });
    await ev('a5', { t: T0 + 9 * MIN, type: 'cheer', user: 'B1', bits: 200 }); await ev('a6', { t: T0 + 10 * MIN, type: 'raid', user: 'Raiderin', viewers: 14 });
    await ev('a7', { t: T0 - 5 * 3_600_000, type: 'follow', user: 'Vorher' }); // lange vor dem Stream
    for (const u of ['u1', 'u2', 'u3']) await db.set(`checked/${day}/${u}`, 1);

    const r = await st.reviewOf(id, settings, T0 + 30 * MIN);
    assert.deepEqual([r.title, r.game, r.minutes, r.peak, r.avg, r.open], ['Turmbau', 'Enshrouded', 2, 30, 20, false]);
    assert.equal(r.peakMinute, 2); assert.deepEqual(r.curve.at(-1), [2, 30]);
    assert.deepEqual(r.chat, { measured: true, chatters: 3, messages: 10, top: [{ name: 'Anna', n: 5 }, { name: 'Ben', n: 4 }, { name: 'Cem', n: 1 }] }, 'Nightbot steht auf der Ignorierliste');
    assert.equal(r.checkins, 3);
    assert.deepEqual(r.events, { follows: 2, subs: 1, gifts: 3, bits: 200, raids: [{ name: 'Raiderin', viewers: 14 }] });
    assert.deepEqual(r.compare, { streams: 2, avg: 10, percent: 100 }, 'doppelt so viele wie sonst');
    assert.deepEqual([r.followersStart, r.followersEnd, r.subsTotal], [200, 200, 4]);

    // Über die Admin-Schnittstelle: ohne Login nichts, mit Login der Rückblick, der letzte Stream steht gleich in der Übersicht
    assert.equal((await admin(adminReq('GET', `stats/${id}`))).status, 401);
    assert.deepEqual((await (await api('GET', `stats/${id}`)).json()).chat.top[0], { name: 'Anna', n: 5 });
    const v = await (await api('GET', 'stats')).json();
    assert.equal(v.latest.id, id); assert.equal(v.latest.events.raids[0].name, 'Raiderin');
    // Ältere Streams ohne Chat-Zähler: „nicht gemessen“ statt Null
    const old = await (await api('GET', `stats/${String(T0 - 3 * 86_400_000).padStart(15, '0')}`)).json();
    assert.deepEqual(old.chat, { measured: false, chatters: 0, messages: 0, top: [] });
    assert.deepEqual(old.compare, { streams: 1, avg: 10, percent: 0 }, 'verglichen wird nur mit früheren Streams');
    assert.equal((await (await api('GET', `stats/${String(T0 - 5 * 86_400_000).padStart(15, '0')}`)).json()).compare, null, 'der erste Stream hat keinen Vergleich');

    // Löschen räumt den Zähler mit auf
    assert.equal((await api('DELETE', `stats/${id}`)).status, 200);
    assert.equal(await db.get(`stat/chat/${id}`), null);
  } finally { globalThis.fetch = realFetch; for (const k of await db.list('stat/')) await db.delete(k); for (const k of await db.list(`log/${day}/`)) await db.delete(k); for (const k of await db.list(`checked/${day}/`)) await db.delete(k); }
  await api('PUT', 'settings', { statsEnabled: false });
});

await test('Umfragen: Befehl nur für Mods, Zahl im Chat stimmt ab und ist änderbar, Ende nach Zeit mit Ergebnis, Gleichstand, Overlay ohne Namen, Admin', async () => {
  const { handleChat } = await import('../netlify/lib/chat/chat.mjs');
  const poll = await import('../netlify/lib/overlays/umfrage.mjs');
  const pollFn = (await import('../netlify/functions/umfrage.mjs')).default;
  const api = (m, p, b) => admin(adminReq(m, p, b, cookie));
  const chats = () => calls.filter((c) => c.path.endsWith('/chat/messages')).map((c) => (typeof c.body === 'string' ? JSON.parse(c.body) : c.body).message); // Texte mit „=“ gibt der Test-Twitch als Rohtext weiter
  const msg = (text, who = 'v1', name = 'Viewer', mod = false) => ({ broadcaster_user_id: '999', chatter_user_id: who, chatter_user_name: name, badges: mod ? [{ set_id: 'moderator' }] : [], message_id: crypto.randomUUID(), message: { text } });
  const view = async () => (await pollFn(new Request(BASE + '/api/umfrage'))).json();
  assert.equal((await admin(adminReq('GET', 'umfrage'))).status, 401, 'nur mit Login');
  assert.equal((await admin(adminReq('POST', 'umfrage/start', { question: 'x' }))).status, 401);
  await poll.hide();

  const s0 = await getSettings();
  assert.deepEqual(poll.parseArgs('Spielen wir?', s0), { question: 'Spielen wir?', options: ['Ja', 'Nein'], minutes: s0.pollMinutes });
  assert.deepEqual(poll.parseArgs('3 Welches Spiel? | Enshrouded | Satisfactory', s0), { question: 'Welches Spiel?', options: ['Enshrouded', 'Satisfactory'], minutes: 3 });
  assert.equal(poll.parseArgs('5min Pause? | jetzt | später', s0).minutes, 5);
  assert.deepEqual(poll.parseArgs('99 Spiele?', s0), { question: '99 Spiele?', options: ['Ja', 'Nein'], minutes: s0.pollMinutes }, 'über 60 ist keine Minutenzahl');

  // Ausgeschaltet passiert nichts
  await api('PUT', 'settings', { pollEnabled: false, chatEnabled: true, chatCommands: true, commandCooldown: 0, pollChat: true, pollMinutes: 2, pollShowSeconds: 30, creditsIgnore: 'nightbot' });
  await handleChat(msg('!umfrage Test?', 'm1', 'Moddi', true), await getSettings());
  assert.equal((await poll.getState()).status, 'idle');
  await api('PUT', 'settings', { pollEnabled: true });
  const s = await getSettings();

  // Nur Mods starten
  const n0 = chats().length;
  await handleChat(msg('!umfrage Wollen wir?'), s);
  assert.equal((await poll.getState()).status, 'idle'); assert.equal(chats().length, n0, 'Zuschauer werden still ignoriert');
  await handleChat(msg('!umfrage 3 Welches Spiel? | Enshrouded | Satisfactory', 'm1', 'Moddi', true), s);
  let st = await poll.getState();
  assert.deepEqual([st.status, st.question, st.options.map((o) => o.label), st.minutes], ['open', 'Welches Spiel?', ['Enshrouded', 'Satisfactory'], 3]);
  assert.match(chats().at(-1), /Umfrage: Welches Spiel\? .*1 = Enshrouded · 2 = Satisfactory.* 3 Min/);
  await handleChat(msg('!umfrage Noch eine?', 'm1', 'Moddi', true), s);
  assert.match(chats().at(-1), /läuft schon eine Umfrage/); assert.equal((await poll.getState()).question, 'Welches Spiel?');

  // Abstimmen: eine Stimme pro Person, neu wählen ersetzt, falsche Zahlen und Bots zählen nicht
  for (const [id, text] of [['v1', '1'], ['v2', '2'], ['v3', '!1'], ['v4', '1'], ['v5', '2']]) await handleChat(msg(text, id, 'Zuschauer ' + id), s);
  await handleChat(msg('2', 'v1', 'Zuschauer v1'), s); // v1 überlegt es sich anders
  await handleChat(msg('2', 'v2', 'Zuschauer v2'), s); // dieselbe Stimme noch einmal: bleibt eine
  await handleChat(msg('5', 'v6', 'Zuschauer v6'), s); await handleChat(msg('ich nehme 1', 'v7', 'Zuschauer v7'), s); await handleChat(msg('1', 'nb', 'Nightbot'), s);
  st = await poll.getState();
  assert.deepEqual([st.options[0].votes, st.options[1].votes, st.total], [2, 3, 5]);

  // Viele gleichzeitige Stimmen gehen nicht verloren
  await Promise.all(Array.from({ length: 30 }, (_, i) => poll.vote(`bulk${i}`, (i % 2) + 1)));
  st = await poll.getState();
  assert.deepEqual([st.options[0].votes, st.options[1].votes, st.total], [17, 18, 35]);
  assert.equal((await poll.vote('bulk0', 7)).reason, 'range');

  // Overlay: Frage, Antworten, Prozent, nie die Namen
  let v = await view();
  assert.deepEqual([v.show, v.status, v.question, v.total], [true, 'open', 'Welches Spiel?', 35]);
  assert.deepEqual(v.options.map((o) => [o.label, o.votes, o.percent, o.win]), [['Enshrouded', 17, 49, false], ['Satisfactory', 18, 51, false]]);
  assert.ok(!JSON.stringify(v).includes('bulk') && !JSON.stringify(v).includes('v1'), 'keine Namen oder IDs');

  // Ende nach Ablauf: genau eine Ergebnis-Nachricht, danach keine Stimmen mehr, Stimmen werden gelöscht
  assert.equal(await poll.tick(s, st.endsAt - 1000), null, 'vorher läuft sie noch');
  const n1 = chats().length;
  const closed = await poll.tick(s, st.endsAt + 1);
  assert.equal(closed.status, 'closed');
  assert.match(chats().at(-1), /Ergebnis „Welches Spiel\?“: Enshrouded 17 \(49 %\) · Satisfactory 18 \(51 %\)\. Vorn liegt: Satisfactory!/); assert.equal(chats().length, n1 + 1);
  assert.equal(await poll.tick(s, st.endsAt + 5000), null); assert.equal(chats().length, n1 + 1, 'nur einmal ansagen');
  assert.deepEqual(await poll.vote('spaet', 1, st.endsAt + 5000), { ok: false, reason: 'closed' });
  assert.equal((await db.list(`poll/vote/${st.id}/`)).length, 0, 'Stimmen sind aufgeräumt');
  v = await poll.publicView(s, st.endsAt + 10_000);
  assert.deepEqual([v.show, v.status, v.options.map((o) => o.win)], [true, 'closed', [false, true]]);
  assert.equal((await poll.publicView(s, closed.closedAt + 31_000)).show, false, 'nach 30 Sekunden verschwindet das Ergebnis');

  // Admin: starten, Fehler, Gleichstand mit !umfrageende, niemand hat abgestimmt, Ausblenden
  assert.equal((await api('POST', 'umfrage/start', { question: '' })).status, 400);
  assert.equal((await api('POST', 'umfrage/start', { question: 'Eine?', optionsText: 'A' })).status, 400);
  assert.equal((await api('POST', 'umfrage/start', { question: 'Gleich?', optionsText: 'A\na' })).status, 400, 'Antworten müssen verschieden sein');
  const big = await (await api('POST', 'umfrage/start', { question: 'Viele?', optionsText: 'a\nb\nc\nd\ne\nf\ng\nh', minutes: 1 })).json();
  assert.equal(big.state.options.length, 6, 'höchstens 6 Antworten'); assert.equal((await api('POST', 'umfrage/start', { question: 'Noch eine?' })).status, 409);
  await api('POST', 'umfrage/end', {}); assert.match(chats().at(-1), /niemand hat abgestimmt/);
  const tie = await (await api('POST', 'umfrage/start', { question: 'Gleichstand?', optionsText: 'A\nB', minutes: 1 })).json();
  assert.equal(tie.state.options.length, 2); await poll.vote('t1', 1); await poll.vote('t2', 2);
  await handleChat(msg('!umfrageende', 'm1', 'Moddi', true), s);
  assert.match(chats().at(-1), /Gleichstand: A und B/);
  const noOpts = await (await api('POST', 'umfrage/start', { question: 'Ohne Antworten?' })).json();
  assert.deepEqual(noOpts.state.options.map((o) => o.label), ['Ja', 'Nein'], 'ohne Antworten gibt es Ja und Nein');
  await poll.vote('h1', 1); await api('POST', 'umfrage/hide', {});
  assert.equal((await view()).show, false); assert.equal((await poll.getState()).status, 'idle'); assert.equal((await db.list(`poll/vote/${noOpts.state.id}/`)).length, 0);
  const admin1 = await (await api('GET', 'umfrage')).json();
  assert.equal(admin1.state, null); assert.equal(admin1.history.length, 3, 'drei beendete Umfragen, die ausgeblendete zählt nicht'); assert.match(admin1.history[0].result, /A 1 \(50 %\) · B 1 \(50 %\)/);

  // Ohne Chat-Ausgabe bleibt der Chat ruhig, die Umfrage läuft trotzdem
  await api('PUT', 'settings', { pollChat: false });
  const n2 = chats().length;
  await handleChat(msg('!umfrage Still?', 'm1', 'Moddi', true), await getSettings());
  assert.equal(chats().length, n2); assert.equal((await poll.getState()).status, 'open');
  await poll.hide();
  await api('PUT', 'settings', { pollEnabled: false, pollChat: true, creditsIgnore: '' });
});

await test('Meine Stadtwache: ohne Login nichts, nur eigene Zahlen, Streak, Meilenstein, Monat mit Rang und Hypothese, Einlaufsound, Befehl, ausschaltbar', async () => {
  const meine = (await import('../netlify/functions/meine.mjs')).default;
  const authFn = (await import('../netlify/functions/auth.mjs')).default;
  const { makeViewerSession } = await import('../netlify/lib/kern/http.mjs');
  const com = await import('../netlify/lib/belohnungen/community.mjs');
  const { forgetBoard } = await import('../netlify/lib/zuschauer/meine.mjs');
  const { streamDay } = await import('../netlify/lib/zuschauer/checkin.mjs');
  const { handleChat } = await import('../netlify/lib/chat/chat.mjs');
  const api = (m, p, b) => admin(adminReq(m, p, b, cookie));
  const viewer = (id, name) => `viewer=${encodeURIComponent(makeViewerSession({ id, name }))}`;
  const get = async (ck, path = '/api/meine') => meine(new Request(BASE + path, { headers: ck ? { cookie: ck } : {} }));
  const mia = viewer('501', 'Mia');

  await api('PUT', 'settings', { meineEnabled: false, communityEnabled: true, entrySoundEnabled: false, milestoneLevels: '10,25,50' });
  assert.deepEqual(await (await get(mia)).json(), { loggedIn: false, enabled: false }, 'ausgeschaltet: auch mit Login nichts');
  await api('PUT', 'settings', { meineEnabled: true });
  assert.deepEqual(await (await get()).json(), { loggedIn: false, enabled: true });
  assert.equal((await (await get('viewer=abc.def')).json()).loggedIn, false, 'gefälschte Anmeldung zählt nicht');
  assert.equal((await get(mia, '/api/meine/xyz')).status, 404);

  // Mia: drei Stream-Tage in Folge bis heute, 12 Besuche, 2 Stunden im Stream
  const settings = await getSettings();
  const dayAgo = (n) => streamDay(settings, new Date(Date.now() - n * 86_400_000));
  const days = [dayAgo(2), dayAgo(1), dayAgo(0)];
  for (const d of days) await db.setIfNew(`streamday/${d}`, 1);
  await db.set('checked/' + days[2] + '/501', 1);
  await db.set('user/501', { name: 'Mia', count: 12, first: '2029-01-05T19:00:00Z', last: new Date().toISOString(), days, sessions: { a: { minutes: 90 }, b: { minutes: 30 } } });
  const month = com.monthOf(settings);
  const checkins = days.filter((d) => d.startsWith(month)).length;
  await db.set(`cmonth/${month}/501`, { name: 'Mia', msgs: 40, days: 3, lastDay: null, dayMsgs: 0, lastAt: 0 });
  // Zwei verknüpfte Personen in der Rangliste: Alpha weit vorn, Beta weit hinten
  await com.saveLink({ discordId: '700000000000000001', discordName: 'A', twitchId: '601', twitchName: 'Alpha' });
  await com.saveLink({ discordId: '700000000000000002', discordName: 'B', twitchId: '602', twitchName: 'Beta' });
  await db.set(`cmonth/${month}/601`, { name: 'Alpha', msgs: 5000, days: 20, lastDay: null, dayMsgs: 0, lastAt: 0 });
  await db.set(`cmonth/${month}/602`, { name: 'Beta', msgs: 3, days: 1, lastDay: null, dayMsgs: 0, lastAt: 0 });
  forgetBoard();

  let me = await (await get(mia)).json();
  assert.deepEqual([me.loggedIn, me.name, me.visits.count, me.visits.minutes, me.visits.today, me.visits.streak.current], [true, 'Mia', 12, 120, true, 3]);
  assert.ok(me.visits.streak.record >= 3);
  assert.deepEqual(me.visits.next, { at: 25, left: 13 }, 'nächster Meilenstein');
  const points = 40 * settings.communityWeightMsg + 3 * settings.communityWeightDay + checkins * settings.communityWeightCheckin;
  const rows = (await com.monthBoard(settings, month)).rows; // enthält auch Verknüpfte aus früheren Tests
  assert.ok(rows.findIndex((r) => r.name === 'Alpha') < rows.findIndex((r) => r.name === 'Beta') && !rows.some((r) => r.twitchId === '501'), 'Alpha vor Beta, Mia (noch nicht verknüpft) fehlt');
  assert.deepEqual([me.month.points, me.month.linked, me.month.rank, me.month.total], [points, false, null, rows.length]);
  assert.equal(me.month.wouldRank, rows.filter((r) => r.points > points).length + 1, 'Ohne Verknüpfung nur die Hypothese');
  assert.ok(me.month.wouldRank >= 2 && me.month.wouldRank <= rows.length, 'hinter Alpha, vor Beta');
  assert.deepEqual(me.month.parts, { msgs: 40, days: 3, checkins, bonus: 0 }); assert.equal(me.entrySound, null, 'Einlaufsound aus');
  assert.ok(!JSON.stringify(me).includes('Alpha') && !JSON.stringify(me).includes('601') && !JSON.stringify(me).includes('Beta'), 'keine Daten anderer Personen');

  // Verknüpft: Platz in der Rangliste, dazu Bonuspunkte
  await com.saveLink({ discordId: '700000000000000003', discordName: 'M', twitchId: '501', twitchName: 'Mia' });
  await db.set(`bonus/${month}/501`, { points: 40, items: [] });
  forgetBoard();
  me = await (await get(mia)).json();
  const rows2 = (await com.monthBoard(settings, month)).rows;
  assert.deepEqual([me.month.linked, me.month.rank, me.month.total, me.month.wouldRank, me.month.parts.bonus, me.month.points], [true, rows2.findIndex((r) => r.twitchId === '501') + 1, rows2.length, null, 40, points + 40]);
  assert.equal(me.month.rank, rows2.filter((r) => r.points > points + 40).length + 1, 'Platz = Anzahl besserer Personen + 1'); assert.ok(me.month.rank >= 2, 'Alpha liegt vorn');

  // Neue Person ohne Daten, Einlaufsound an
  await api('PUT', 'settings', { entrySoundEnabled: true });
  const neu = await (await get(viewer('777', 'Neu'))).json();
  assert.deepEqual([neu.visits.count, neu.visits.streak.current, neu.visits.today, neu.visits.next, neu.month.rank, neu.month.wouldRank], [0, 0, false, { at: 10, left: 10 }, null, null]);
  assert.equal(neu.entrySound.status, 'none');
  assert.deepEqual(Object.keys(me).sort(), ['enabled', 'entrySound', 'level', 'loggedIn', 'month', 'name', 'visits']);

  // Anmeldung führt zurück auf /meine (andere Ziele werden nicht akzeptiert), Abmelden löscht den Cookie
  const login = await authFn(new Request(BASE + '/api/auth/viewer?next=/meine'));
  assert.match(login.headers.get('set-cookie'), /viewer_next=(%2F|\/)meine/);
  assert.match((await authFn(new Request(BASE + '/api/auth/viewer?next=https://boese.example'))).headers.get('set-cookie'), /viewer_next=(%2F|\/)einlaufsound/);
  const out = await meine(new Request(BASE + '/api/meine/logout', { method: 'POST' }));
  assert.match(out.headers.get('set-cookie'), /^viewer=; .*Max-Age=0/);

  // Chat-Befehl schreibt den Link, nur wenn eingeschaltet
  const chats = () => calls.filter((c) => c.path.endsWith('/chat/messages')).map((c) => (typeof c.body === 'string' ? JSON.parse(c.body) : c.body).message);
  await api('PUT', 'settings', { chatEnabled: true, chatCommands: true, commandCooldown: 0 });
  const n0 = chats().length;
  await handleChat({ broadcaster_user_id: '999', chatter_user_id: '501', chatter_user_name: 'Mia', badges: [], message_id: crypto.randomUUID(), message: { text: '!meine' } }, await getSettings());
  assert.match(chats().at(-1), /^Mia, deine persönliche Seite .*https:\/\/beispiel\.netlify\.app\/meine$/); assert.equal(chats().length, n0 + 1);
  await api('PUT', 'settings', { meineEnabled: false });
  await handleChat({ broadcaster_user_id: '999', chatter_user_id: '501', chatter_user_name: 'Mia', badges: [], message_id: crypto.randomUUID(), message: { text: '!meine' } }, await getSettings());
  assert.equal(chats().length, n0 + 1, 'ausgeschaltet: keine Antwort');
  await api('PUT', 'settings', { entrySoundEnabled: false, communityEnabled: false });
  for (const k of ['user/501', `cmonth/${month}/501`, `cmonth/${month}/601`, `cmonth/${month}/602`, `bonus/${month}/501`, 'checked/' + days[2] + '/501']) await db.delete(k);
  await com.removeLink({ discordId: '700000000000000001' }); await com.removeLink({ discordId: '700000000000000002' }); await com.removeLink({ discordId: '700000000000000003' });
  forgetBoard();
});

await test('Dorf-Level: Tabelle, Punkte über alle Monate, Stufe geht nie verloren, !level, Aufstieg beim Check-in, Meine Seite, Bot-Schnittstelle', async () => {
  const lv = await import('../netlify/lib/belohnungen/level.mjs');
  const com = await import('../netlify/lib/belohnungen/community.mjs');
  const { handleChat } = await import('../netlify/lib/chat/chat.mjs');
  const { handleRedemption } = await import('../netlify/lib/zuschauer/checkin.mjs');
  const { makeViewerSession } = await import('../netlify/lib/kern/http.mjs');
  const meine = (await import('../netlify/functions/meine.mjs')).default;
  const communityFn = (await import('../netlify/functions/community.mjs')).default;
  const api = (m, p, b) => admin(adminReq(m, p, b, cookie));
  const chats = () => calls.filter((c) => c.path.endsWith('/chat/messages')).map((c) => (typeof c.body === 'string' ? JSON.parse(c.body) : c.body).message);
  const msg = (text, id, name) => ({ broadcaster_user_id: '999', chatter_user_id: id, chatter_user_name: name, badges: [], message_id: crypto.randomUUID(), message: { text } });

  // Tabelle lesen: sortiert, erste Stufe bei 0, Ungültiges fliegt raus, zu wenig Gültiges = Standard
  const t = lv.parseTable('500 | Polier\n0 | Zaungast\nkaputt\n100 | Geselle\n100 | Doppelt\n-5 | Minus');
  assert.deepEqual(t, [{ n: 1, points: 0, title: 'Zaungast' }, { n: 2, points: 100, title: 'Geselle' }, { n: 3, points: 500, title: 'Polier' }]);
  assert.equal(lv.parseTable('50 | Erster\n200 | Zweiter')[0].points, 0, 'die erste Stufe beginnt immer bei 0');
  assert.equal(lv.parseTable('Unsinn').length, 10, 'ungültig: Standardtabelle'); assert.equal(lv.parseTable(Array.from({ length: 30 }, (_, i) => `${i * 10} | S${i}`).join('\n')).length, 20, 'höchstens 20 Stufen');
  const lf = lv.levelFor(t, 250);
  assert.deepEqual([lf.n, lf.title, lf.next, Math.round(lf.progress * 100)], [2, 'Geselle', { n: 3, title: 'Polier', at: 500, left: 250 }, 38]);
  assert.deepEqual([lv.levelFor(t, 9999).n, lv.levelFor(t, 9999).next, lv.levelFor(t, 9999).progress], [3, null, 1]);
  assert.equal(lv.levelFor(t, 10, 3).n, 3, 'eine schon erreichte Stufe bleibt');

  await api('PUT', 'settings', { levelEnabled: false, communityEnabled: true, chatEnabled: true, chatCommands: true, commandCooldown: 0, levelTable: '0 | Zaungast\n100 | Hilfsarbeiter\n300 | Handlanger\n600 | Maurerlehrling', levelUpChat: true });
  let settings = await getSettings();
  // Mia: Punkte aus zwei Monaten zusammen (Twitch-Chat, Tage, Check-ins, Bonus), Discord nur mit Verknüpfung
  await db.set('user/801', { name: 'Mia', count: 6, first: '2026-01-01T10:00:00Z', last: '2026-11-01T10:00:00Z', days: ['2026-09-03', '2026-10-05', '2026-10-06'], sessions: {} });
  await db.set('cmonth/2026-09/801', { name: 'Mia', msgs: 50, days: 2, lastDay: null, dayMsgs: 0, lastAt: 0 });
  await db.set('cmonth/2026-10/801', { name: 'Mia', msgs: 30, days: 1, lastDay: null, dayMsgs: 0, lastAt: 0 });
  await db.set('bonus/2026-10/801', { points: 40, items: [] });
  lv.forgetLevels();
  const w = (x) => settings[x];
  const expected = (50 * w('communityWeightMsg') + 2 * w('communityWeightDay') + 1 * w('communityWeightCheckin')) + (30 * w('communityWeightMsg') + 1 * w('communityWeightDay') + 2 * w('communityWeightCheckin') + 40);
  assert.equal(await lv.lifetimePoints(settings, '801'), expected, 'alle Monate zusammen');
  await com.saveLink({ discordId: '800000000000000801', discordName: 'M', twitchId: '801', twitchName: 'Mia' });
  await db.set('dmonth/2026-10/800000000000000801', { msgs: 20, days: 2 });
  assert.equal(await lv.lifetimePoints(settings, '801'), expected + 20 * w('communityWeightMsg') + 2 * w('communityWeightDay'), 'Discord zählt bei Verknüpften mit');

  // Ausgeschaltet: kein Befehl, kein Feld
  await handleChat(msg('!level', '801', 'Mia'), settings);
  const n0 = chats().length;
  assert.equal((await (await meine(new Request(BASE + '/api/meine', { headers: { cookie: `viewer=${encodeURIComponent(makeViewerSession({ id: '801', name: 'Mia' }))}` } }))).json()).level ?? null, null);
  await api('PUT', 'settings', { levelEnabled: true, meineEnabled: true }); settings = await getSettings(); lv.forgetLevels();
  const points = await lv.lifetimePoints(settings, '801');
  const want = lv.levelFor(lv.parseTable(settings.levelTable), points);

  // !level: Stufe, Punkte, nächster Schritt, und die Stufe wird gemerkt
  await handleChat(msg('!level', '801', 'Mia'), settings);
  assert.match(chats().at(-1), new RegExp(`^🏗️ Mia, du bist Level ${want.n}: ${want.title} mit ${points} Punkten\\. ${want.next ? `Noch ${want.next.left} Punkte bis ${want.next.title}\\.` : 'Höchste Stufe erreicht'}`));
  assert.equal((await db.get('level/801')).n, want.n);
  assert.ok(chats().length > n0);

  // Stufe geht nie verloren: Punkte sinken (andere Gewichte), das Level bleibt
  await api('PUT', 'settings', { communityWeightMsg: 0, communityWeightDay: 0, communityWeightCheckin: 0 }); settings = await getSettings();
  const low = await lv.levelOf(settings, '801');
  assert.deepEqual([low.points, low.n], [40, want.n], 'nur der Bonus ist übrig, die erreichte Stufe bleibt');
  await api('PUT', 'settings', { communityWeightMsg: 1, communityWeightDay: 10, communityWeightCheckin: 20 }); settings = await getSettings();

  // Aufstieg beim Check-in: neue Person ohne Level, bekommt beim Einlösen die Meldung (und nur einmal)
  await db.set('cmonth/2026-10/802', { name: 'Ben', msgs: 400, days: 20, lastDay: null, dayMsgs: 0, lastAt: 0 }); lv.forgetLevels();
  const redeem = (rid) => handleRedemption({ id: rid, user_id: '802', user_name: 'Ben', reward: { id: 'rw-lv' } }, settings);
  const n1 = chats().length;
  await redeem('lv-1');
  const up = chats().slice(n1).find((m) => m.startsWith('🧱'));
  assert.match(up, /^🧱 Ben ist jetzt Level \d: \w+! 🎉$/);
  const n2 = chats().length; await redeem('lv-2'); // zweiter Check-in am selben Tag zählt nicht
  assert.ok(!chats().slice(n2).some((m) => m.startsWith('🧱')), 'kein zweites Mal');
  assert.equal((await db.get('level/802')).n >= 2, true);
  await api('PUT', 'settings', { levelUpChat: false }); await db.delete('level/802'); await db.delete('checked/' + (await db.list('checked/')).find((k) => k.endsWith('/802'))?.split('/')[1] + '/802').catch(() => {});

  // Meine Seite: Level mit Fortschritt
  const me = await (await meine(new Request(BASE + '/api/meine', { headers: { cookie: `viewer=${encodeURIComponent(makeViewerSession({ id: '801', name: 'Mia' }))}` } }))).json();
  assert.deepEqual([me.level.n, me.level.title, me.level.points, me.level.total], [want.n, want.title, points, 4]);
  assert.ok(me.level.progress >= 0 && me.level.progress <= 1);

  // Bot-Schnittstelle: nur mit Geheimwort, Stufen und verknüpfte Personen (nur IDs und Zahlen, keine Namen)
  process.env.LINK_SECRET = 'geheimwort-12345';
  const ask = (secret) => communityFn(new Request(BASE + '/api/community/levels', { headers: secret ? { authorization: `Bearer ${secret}` } : {} }));
  assert.equal((await ask()).status, 401); assert.equal((await ask('falsch')).status, 401);
  lv.forgetLevels();
  const bot = await (await ask('geheimwort-12345')).json();
  assert.equal(bot.enabled, true); assert.deepEqual(bot.levels.map((l) => l.title), ['Zaungast', 'Hilfsarbeiter', 'Handlanger', 'Maurerlehrling']);
  const mine = bot.people.find((p) => p.discordId === '800000000000000801');
  assert.deepEqual(mine, { discordId: '800000000000000801', level: want.n >= 1 ? lv.levelFor(lv.parseTable(settings.levelTable), await lv.lifetimePoints(settings, '801'), 0).n : 1, points: await lv.lifetimePoints(settings, '801') });
  assert.ok(!JSON.stringify(bot).includes('Mia'), 'keine Namen an den Bot');
  await api('PUT', 'settings', { levelEnabled: false }); lv.forgetLevels();
  assert.deepEqual((await (await ask('geheimwort-12345')).json()).people, [], 'ausgeschaltet: keine Personen');
  delete process.env.LINK_SECRET;

  // Admin-Ansicht
  await api('PUT', 'settings', { levelEnabled: true }); lv.forgetLevels();
  const av = await (await api('GET', 'level')).json();
  assert.equal(av.levels.length, 4); assert.equal(av.levels.reduce((a, l) => a + l.people, 0), av.linked);
  assert.equal((await admin(adminReq('GET', 'level'))).status, 401);
  await api('PUT', 'settings', { levelEnabled: false, meineEnabled: false, communityEnabled: false });
  for (const k of ['user/801', 'cmonth/2026-09/801', 'cmonth/2026-10/801', 'cmonth/2026-10/802', 'bonus/2026-10/801', 'dmonth/2026-10/800000000000000801', 'level/801', 'level/802']) await db.delete(k);
  await com.removeLink({ discordId: '800000000000000801' }); lv.forgetLevels();
});

await test('!discord und !plan: Link aus den Einstellungen, Plan vom Bot (nur mit Geheimwort), heute/morgen, Vergangenes fällt weg, veralteter Plan', async () => {
  const plan = await import('../netlify/lib/chat/plan.mjs');
  const communityFn = (await import('../netlify/functions/community.mjs')).default;
  const { handleChat } = await import('../netlify/lib/chat/chat.mjs');
  const api = (m, p, b) => admin(adminReq(m, p, b, cookie));
  const chats = () => calls.filter((c) => c.path.endsWith('/chat/messages')).map((c) => (typeof c.body === 'string' ? JSON.parse(c.body) : c.body).message);
  const say = async (text) => handleChat({ broadcaster_user_id: '999', chatter_user_id: 'p1', chatter_user_name: 'Zuschauer', badges: [], message_id: crypto.randomUUID(), message: { text } }, await getSettings());
  await db.delete('bot/plan');

  // Ausgeschaltet: keine Antwort
  await api('PUT', 'settings', { chatEnabled: true, chatCommands: true, commandCooldown: 0, discordCmdEnabled: false, planCmdEnabled: false });
  const n0 = chats().length; await say('!discord'); await say('!plan'); assert.equal(chats().length, n0);
  // !discord
  await api('PUT', 'settings', { discordCmdEnabled: true, discordInvite: 'https://discord.gg/testlink' });
  await say('!discord'); assert.match(chats().at(-1), /^💬 Unser Discord: https:\/\/discord\.gg\/testlink /);

  // !plan ohne Plan vom Bot
  await api('PUT', 'settings', { planCmdEnabled: true });
  await say('!plan'); assert.match(chats().at(-1), /^📅 Den aktuellen Streamplan findest du in https:\/\/discord\.gg\/testlink\.$/);

  // Der Bot schickt den Plan: nur mit Geheimwort, Ungültiges wird verworfen
  process.env.LINK_SECRET = 'geheimwort-12345';
  const post = (secret, items) => communityFn(new Request(BASE + '/api/community/plan', { method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' }, body: JSON.stringify({ items }) }));
  const settings = await getSettings();
  const now = Date.UTC(2030, 5, 12, 14, 0); // Mittwoch 12.6.2030, 16:00 in Berlin
  const items = [
    { date: '2030-06-12', time: '10:00', text: 'Schon vorbei' }, { date: '2030-06-12', time: '15:30', text: 'Läuft noch' }, { date: '2030-06-12', time: '20:00', text: 'Bauabend' },
    { date: '2030-06-13', time: '', text: 'Ganztägig <b>' }, { date: '2030-06-14', time: '19:00', text: 'Enshrouded' }, { date: '2030-06-30', time: '19:00', text: 'Viel später' },
    { date: 'kaputt', time: '19:00', text: 'Ohne Datum' }, { date: '2030-06-15', time: '25:99', text: 'Zeit kaputt' }, { date: '2030-06-15', time: '19:00', text: '   ' },
  ];
  assert.equal((await post('falsch', items)).status, 401);
  assert.deepEqual(await (await post('geheimwort-12345', items)).json(), { ok: true, saved: 7 });
  delete process.env.LINK_SECRET;
  const stored = await plan.getPlan();
  assert.equal(stored.items.find((i) => i.text.startsWith('Zeit kaputt')).time, '', 'ungültige Uhrzeit wird zur leeren Zeit');

  await db.set('bot/plan', { ...stored, at: now });
  assert.equal(plan.planText(await plan.getPlan(), settings, now), '📅 Streamplan: heute 20:00 Bauabend · heute 15:30 Läuft noch · morgen Ganztägig <b> · Fr 14.06. 19:00 Enshrouded · Sa 15.06. Zeit kaputt'.replace('heute 20:00 Bauabend · heute 15:30 Läuft noch', 'heute 15:30 Läuft noch · heute 20:00 Bauabend'), 'Vergangenes fällt weg, heute und morgen als Wort, Fr 14.06. mit Datum, höchstens 5, später als 7 Tage nicht');
  assert.ok(!plan.planText(await plan.getPlan(), settings, now).includes('Schon vorbei') && !plan.planText(await plan.getPlan(), settings, now).includes('Viel später'));
  // nichts im Plan und veralteter Plan
  assert.match(plan.planText({ at: now, items: [{ date: '2030-01-01', time: '', text: 'alt' }] }, settings, now), /^📅 Gerade steht kein Stream im Plan\. Schau in https:\/\/discord\.gg\/testlink vorbei\.$/);
  assert.match(plan.planText({ at: now - 4 * 86_400_000, items: stored.items }, settings, now), /Den aktuellen Streamplan findest du/, 'älter als 3 Tage: der Bot meldet sich nicht mehr');
  await db.delete('bot/plan');
  // !rezept: Link zur öffentlichen Rezeptseite
  await api('PUT', 'settings', { rezeptEnabled: false });
  const n1 = chats().length; await say('!rezept'); assert.equal(chats().length, n1, 'ausgeschaltet: keine Antwort');
  await api('PUT', 'settings', { rezeptEnabled: true });
  await say('!rezept'); assert.match(chats().at(-1), /^🍲 Das Rezept zum Nachkochen: https?:\/\/\S+\/rezept$/);
  await api('PUT', 'settings', { rezeptEnabled: false });
  await api('PUT', 'settings', { discordCmdEnabled: false, planCmdEnabled: false });
});

await test('Mediakit: CSV (deutsch, ohne Einnahmen), Quelle, Kriterien, Veröffentlichung, öffentliche Seite mit Platzhaltern und Maskierung', async () => {
  const kit = await import('../netlify/lib/statistik/mediakit.mjs');
  const pub = async () => (await import('../netlify/functions/mediakit.mjs')).default(new Request(BASE + '/mediakit'));
  const api = (m, p, b) => admin(adminReq(m, p, b, cookie));
  assert.equal((await admin(adminReq('GET', 'mediakit'))).status, 401, 'nur mit Login');
  assert.equal((await pub()).status, 404, 'nicht veröffentlicht: nichts zu sehen');

  // CSV: Semikolon, Kommazahlen, Einnahmen-Spalte wird nicht gelesen
  const csv = 'Datum;Gestreamte Minuten;Durchschnittliche Anzahl Zuschauer;Max. Zuschauer;Angesehene Minuten;Follower;Einnahmen\n2026-11-01;120;20,5;30;2460;3;12,34\n2026-11-02;0;0;0;0;0;0\n2026-11-03;180;30;45;5400;5;1,00\n';
  const n = kit.csvNumbers(csv);
  assert.deepEqual([n.streamDays, n.avgViewers, n.maxViewers, n.hoursStreamed, n.hoursWatched, n.newFollowers, n.from, n.to], [2, 25.25, 45, 5, 131, 8, '2026-11-01', '2026-11-03']);
  assert.ok(!JSON.stringify(n).includes('12,34') && !('revenue' in n), 'Einnahmen werden nicht übernommen');
  assert.throws(() => kit.csvNumbers('Datum,Follower\n2026-11-01,3\n'), /fehlen Spalten/);
  assert.throws(() => kit.csvNumbers('Datum,Gestreamte Minuten,Average Viewers\n'), /fehlen Spalten/);
  const en = kit.csvNumbers('Date,Minutes Streamed,Average Viewers,Max Viewers,Minutes Watched,Follows\n11/01/2026,60,10,12,600,2\n');
  assert.deepEqual([en.streamDays, en.avgViewers, en.from], [1, 10, '2026-11-01'], 'englische Spaltennamen und Datum');
  const bad = await api('POST', 'mediakit/csv', { text: 'nur,Unsinn\n1,2\n' });
  assert.equal(bad.status, 400); assert.match((await bad.json()).error, /fehlen Spalten/);

  let v = await (await api('POST', 'mediakit/csv', { text: csv })).json();
  assert.equal(v.config.source, 'csv', 'nach dem Einlesen nimmt die Seite diese Zahlen'); assert.equal(v.numbers.avgViewers, 25.25); assert.equal(v.csv.readAt.length, 10);
  assert.deepEqual(v.missing, ['Zielgruppe', 'Preise', 'Geschäfts-E-Mail']);
  assert.deepEqual([v.criteria[0].name, v.criteria[0].goal, v.criteria[0].percent, v.criteria[0].ok], ['GPORTAL', 40, 63, false]);

  // Angaben prüfen und speichern
  assert.equal((await api('PUT', 'mediakit', { email: 'kein-mail' })).status, 400);
  v = await (await api('PUT', 'mediakit', { intro: 'Ruhiger <script>alert(1)</script> Stream', criteria: 'Anbieter A | 20 | läuft\nAnbieter B | 100' })).json();
  assert.deepEqual(v.criteria.map((c) => [c.name, c.ok, c.percent]), [['Anbieter A', true, 100], ['Anbieter B', false, 25]]);
  assert.equal(v.config.published, false, 'Veröffentlichen nur mit ausdrücklichem Haken');

  // Vorschau immer gesperrt für Suchmaschinen, öffentliche Seite erst nach dem Veröffentlichen
  const preview = (await (await api('GET', 'mediakit/preview')).json()).html;
  assert.match(preview, /name="robots" content="noindex"/); assert.ok(!/\{\{/.test(preview), 'keine offenen Platzhalter im Template');
  assert.equal((await pub()).status, 404);
  await api('PUT', 'mediakit', { published: true });
  let res = await pub(), html = await res.text();
  assert.equal(res.status, 200); assert.match(res.headers.get('content-type'), /text\/html/);
  assert.match(html, /<span class="ca">ca\.<\/span>25/); assert.match(html, /<b>45<\/b>/); assert.match(html, /Twitch-Analytics-Export/);
  assert.match(html, /class="placeholder">\[Altersgruppe/, 'fehlende Angaben stehen als Platzhalter da'); assert.match(html, /name="robots" content="noindex"/, 'solange etwas fehlt: gesperrt');
  assert.ok(!html.includes('<script>alert') && html.includes('&lt;script&gt;'), 'Eingaben werden maskiert');
  assert.ok(!html.includes('Anbieter A') && !html.includes('GPORTAL'), 'Anbieter-Kriterien stehen nie auf der öffentlichen Seite');
  assert.ok(html.includes('/img/mediakit-logo.jpg') && html.includes('/fonts/Silkscreen-Bold.ttf'));

  // Vollständig: keine Sperre, keine Platzhalter
  await api('PUT', 'mediakit', { audience: '25 bis 44 Jahre, Deutschland', prices: 'nach Absprache', email: 'marcel@beispiel.de' });
  html = await (await pub()).text();
  assert.ok(!html.includes('noindex') && !html.includes('class="placeholder"'));
  assert.match(html, /mailto:marcel@beispiel\.de/); assert.match(html, /25 bis 44 Jahre/);

  // Quelle zurück auf die eigene Messung
  v = await (await api('DELETE', 'mediakit/csv')).json();
  assert.equal(v.csv, null); assert.equal(v.config.source, 'stats');
  v = await (await api('PUT', 'mediakit', { source: 'csv' })).json();
  assert.equal(v.config.source, 'stats', 'ohne eingelesene Datei bleibt es bei der Messung');
  await api('PUT', 'mediakit', { published: false });
  assert.equal((await pub()).status, 404);
});

const { parseLocal: gwParseLocal } = await import('../netlify/lib/belohnungen/gewinn.mjs');
const gwParse = (str) => gwParseLocal(str, 'Europe/Berlin');
await test('Pause-Overlay: !pause Text / !weiter nur für Mods, öffentliche Seite, Admin-Knöpfe', async () => {
  const { handleChat } = await import('../netlify/lib/chat/chat.mjs');
  const pauseFn = (await import('../netlify/functions/pause.mjs')).default;
  const pub = async () => (await pauseFn(new Request(BASE + '/api/pause'))).json();
  const api = (m, p, b) => admin(adminReq(m, p, b, cookie));
  assert.equal((await admin(adminReq('GET', 'pause'))).status, 401, 'Admin nur mit Login');
  await api('PUT', 'settings', { chatEnabled: true, chatCommands: true, pauseEnabled: true, commandCooldown: 0 });
  const s = await getSettings();
  const msg = (text, mod = false) => ({ broadcaster_user_id: '999', chatter_user_id: mod ? 'm1' : 'v1', chatter_user_name: mod ? 'Moddi' : 'Viewer', badges: mod ? [{ set_id: 'moderator' }] : [], message_id: crypto.randomUUID(), message: { text } });
  assert.equal((await pub()).show, false, 'Standard unsichtbar');
  await handleChat(msg('!pause Kurz Trinkpause'), s);
  assert.equal((await pub()).show, false, 'Zuschauer dürfen nicht');
  await handleChat(msg('!pause Kurz Trinkpause', true), s);
  let v = await pub();
  assert.equal(v.show, true); assert.equal(v.text, 'Kurz Trinkpause'); assert.equal(v.until, null); assert.ok(v.now);
  assert.match(chats().at(-1), /^⏸️ Kurz Trinkpause/);
  await handleChat(msg('!pause 5 Essen holen', true), s);
  v = await pub();
  assert.equal(v.text, 'Essen holen'); assert.equal(v.until - v.startedAt, 5 * 60_000);
  await handleChat(msg('!pause', true), s);
  assert.equal((await pub()).text, s.pauseDefaultText, 'ohne Text kommt der Standardtext');
  await handleChat(msg('!weiter'), s);
  assert.equal((await pub()).show, true, 'Zuschauer dürfen nicht beenden');
  await handleChat(msg('!weiter', true), s);
  assert.equal((await pub()).show, false);
  assert.match(chats().at(-1), /Weiter geht/);
  // Admin von Hand, Text wird gekürzt
  v = await (await api('POST', 'pause/start', { text: 'x'.repeat(200), minutes: 3 })).json();
  assert.equal(v.state.active, true); assert.equal(v.state.text.length, 80);
  v = await (await api('POST', 'pause/stop', {})).json();
  assert.equal(v.state.active, false);
  await api('PUT', 'settings', { pauseEnabled: false });
  await handleChat(msg('!pause Test', true), await getSettings());
  assert.equal((await pub()).show, false, 'ausgeschaltet: Befehl tut nichts');
});

await test('Koch-Overlay: Schild, !rezept-Hinweis, Countdown (Minuten oder Zeitpunkt), Admin-Knöpfe', async () => {
  const kochenFn = (await import('../netlify/functions/kochen.mjs')).default;
  const pub = async () => (await kochenFn(new Request(BASE + '/api/kochen'))).json();
  const api = (m, p, b) => admin(adminReq(m, p, b, cookie));
  assert.equal((await admin(adminReq('GET', 'kochen'))).status, 401, 'Admin nur mit Login');
  assert.equal((await pub()).show, false, 'Standard unsichtbar');
  await api('POST', 'kochen/countdown', { minutes: 5 });
  assert.equal((await pub()).countdown, null, 'ohne Schild kein Countdown');
  let v = await (await api('POST', 'kochen/start', { title: 'Gulaschsuppe' })).json();
  assert.equal(v.state.active, true);
  v = await pub();
  assert.equal(v.show, true); assert.equal(v.title, 'Gulaschsuppe'); assert.equal(v.command, '', 'Befehl nur sichtbar, wenn !rezept an ist'); assert.ok(v.now);
  await api('PUT', 'settings', { rezeptEnabled: true });
  assert.equal((await pub()).command, (await getSettings()).rezeptCommand);
  await api('POST', 'kochen/countdown', { minutes: 0.01 });
  assert.equal((await pub()).countdown, null, 'zu kurz wird ignoriert');
  await api('POST', 'kochen/countdown', { minutes: 30, label: 'Essen ist fertig in' });
  v = await pub();
  assert.equal(v.countdown.doneText, 'Guten Appetit!', 'Standardtext');
  await api('POST', 'kochen/countdown', { minutes: 30, label: 'x', doneText: 'Essen ist fertig!' });
  assert.equal((await pub()).countdown.doneText, 'Essen ist fertig!', 'eigener Text');
  await api('POST', 'kochen/countdown', { minutes: 30, label: 'Essen ist fertig in' });
  v = await pub();
  assert.equal(v.countdown.label, 'Essen ist fertig in'); assert.ok(Math.abs(v.countdown.until - v.now - 30 * 60_000) < 5000);
  const at = Date.now() + 3 * 86_400_000;
  await api('POST', 'kochen/countdown', { at, label: '' });
  assert.equal((await pub()).countdown.until, at, 'bis zu einem Zeitpunkt');
  await api('POST', 'kochen/countdown', { at: Date.now() - 1000 });
  assert.equal((await pub()).countdown.until, at, 'Zeitpunkt in der Vergangenheit ändert nichts');
  await api('POST', 'kochen/start', { title: 'x'.repeat(200) });
  v = await pub();
  assert.equal(v.title.length, 60); assert.ok(v.countdown, 'Gericht ändern lässt den Countdown stehen');
  await api('POST', 'kochen/countdown/stop', {});
  assert.equal((await pub()).countdown, null);
  await api('POST', 'kochen/stop', {});
  assert.equal((await pub()).show, false);
  await api('PUT', 'settings', { rezeptEnabled: false });
});

await test('Startbildschirm: Vorlauf, Verlängern, Anekdoten, Hintergrundbild, öffentliche Seite', async () => {
  const pubFn = (await import('../netlify/functions/startscreen.mjs')).default;
  const bgFn = (await import('../netlify/functions/startscreen-bg.mjs')).default;
  const pub = async () => (await pubFn(new Request(BASE + '/api/startscreen'))).json();
  const api = (m, p, b) => admin(adminReq(m, p, b, cookie));
  assert.equal((await admin(adminReq('GET', 'startscreen'))).status, 401, 'Admin nur mit Login');
  let v = await pub();
  assert.equal(v.show, false, 'Standard unsichtbar'); assert.ok(v.anecdotes.length >= 20, 'Beispiel-Anekdoten sind dabei'); assert.equal(v.bg, null);
  assert.ok(v.anecdotes[0].head && v.anecdotes[0].text, 'Überschrift und Text getrennt');
  // Texte, Vorlauf, eigene Anekdoten (Zeile ohne Überschrift, leere Zeilen weg)
  await api('PUT', 'startscreen', { title: 'Bald!', minutes: 7, rotateSeconds: 1, anecdotes: 'Beton | trocknet\n\nNur Text' });
  let a = await (await api('GET', 'startscreen')).json();
  assert.equal(a.config.minutes, 7); assert.equal(a.config.rotateSeconds, 4, 'mindestens 4 Sekunden');
  await api('POST', 'startscreen/start', {});
  v = await pub();
  assert.equal(v.show, true); assert.equal(v.until - v.startedAt, 7 * 60_000); assert.equal(v.title, 'Bald!');
  assert.deepEqual(v.anecdotes, [{ head: 'Beton', text: 'trocknet' }, { head: '', text: 'Nur Text' }]);
  const until = v.until;
  await api('POST', 'startscreen/extend', { minutes: 5 });
  assert.equal((await pub()).until, until + 5 * 60_000, 'verlängert');
  await api('POST', 'startscreen/stop', {});
  assert.equal((await pub()).show, false);
  // Hintergrundbild: nur echte Bilder
  assert.equal((await bgFn(new Request(BASE + '/api/startscreen-bg'))).status, 404);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]).toString('base64');
  // animierter Hintergrund als HTML-Datei: wird abgeschottet ausgeliefert
  const htmlFile = '<!doctype html><html><body><canvas id=c></canvas><script>/* animation */</script></body></html>';
  assert.equal((await api('POST', 'startscreen/bg', { name: 'wald.html', data: Buffer.from(htmlFile).toString('base64') })).status, 200);
  v = await pub(); assert.equal(v.bgKind, 'html');
  const hres = await bgFn(new Request(BASE + v.bg));
  assert.match(hres.headers.get('content-type'), /^text\/html/); assert.match(hres.headers.get('content-security-policy'), /sandbox/); assert.equal(await hres.text(), htmlFile);
  assert.equal((await api('POST', 'startscreen/bg', { name: 'x.txt', data: Buffer.from('kein Bild').toString('base64') })).status, 400);
  const big = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(5_000_000)]).toString('base64');
  assert.equal((await api('POST', 'startscreen/bg', { name: 'gross.png', data: big })).status, 200, 'Hintergrund darf größer als 3 MB sein');
  await api('POST', 'startscreen/bg', { name: 'baustelle.png', data: png });
  v = await pub();
  assert.match(v.bg, /^\/api\/startscreen-bg\?v=\d+$/); assert.equal(v.bgKind, 'image', 'danach wieder ein Bild');
  const res = await bgFn(new Request(BASE + v.bg));
  assert.equal(res.status, 200); assert.equal(res.headers.get('content-type'), 'image/png');
  await api('DELETE', 'startscreen/bg', {});
  assert.equal((await pub()).bg, null); assert.equal((await bgFn(new Request(BASE + '/api/startscreen-bg'))).status, 404);
});

await test('Geburtstagswoche: Countdown (Zeitzone, öffentlich), Glücksrad (Gewicht, einmalig, Chat), !geburtstag', async () => {
  const cdFn = (await import('../netlify/functions/countdown.mjs')).default;
  const radFn = (await import('../netlify/functions/rad.mjs')).default;
  const cdLib = await import('../netlify/lib/overlays/countdown.mjs');
  const rad = await import('../netlify/lib/overlays/gluecksrad.mjs');
  const api = (m, p, b) => admin(adminReq(m, p, b, cookie));
  assert.equal((await admin(adminReq('GET', 'feier/rad'))).status, 401, 'Admin nur mit Login');

  // Countdown: Standard unsichtbar, Zielzeit in der Zeitzone des Kanals, öffentliche Seite liefert Serverzeit
  assert.equal((await (await cdFn(new Request(BASE + '/api/countdown'))).json()).show, false);
  let v = await (await api('PUT', 'feier/countdown', { title: 'Noch bis Mitternacht', target: '2026-11-29T00:00', show: true })).json();
  assert.equal(v.config.target, '2026-11-29T00:00');
  const pub = await (await cdFn(new Request(BASE + '/api/countdown'))).json();
  assert.equal(pub.show, true); assert.equal(pub.target, Date.parse(gwParse('2026-11-29T00:00'))); assert.ok(Math.abs(pub.now - Date.now()) < 5000);
  assert.equal((await api('PUT', 'feier/countdown', { target: 'quatsch' })).status, 400);
  assert.equal(cdLib.fmtRemaining(3 * 86_400_000 + 4 * 3_600_000 + 12 * 60_000), '3 Tage 4 Std 12 Min');
  assert.equal(cdLib.fmtRemaining(86_400_000 + 3_600_000), '1 Tag 1 Std 0 Min');
  assert.equal(cdLib.fmtRemaining(125_000), '2 Min 5 Sek');

  // !geburtstag: aus, solange nicht eingeschaltet; dann Restzeit und Plan; nach dem Ziel der andere Text
  await api('PUT', 'settings', { chatEnabled: true, chatCommands: true, commandCooldown: 0, bdayEnabled: false });
  assert.deepEqual(await chatMsg('!geburtstag', 'g1', 'Gast'), []);
  // Der Chat bekommt nur Restzeit und Link (er kennt keine Zeilenumbrüche), der Plan steht auf der öffentlichen Seite /woche
  const wocheFn = (await import('../netlify/functions/woche.mjs')).default;
  const plan = 'Mo 23.11. 19:00 Slides\nDi 24.11. ab 20:30 Bauabend\nSa 28.11. Mitternachtsstream\nIrgendein freier Text';
  assert.deepEqual(await (await wocheFn(new Request(BASE + '/api/woche'))).json(), { enabled: false }, 'Seite ist aus, solange der Befehl aus ist');
  await api('PUT', 'settings', { bdayEnabled: true, bdayPlan: plan });
  const msgs = await chatMsg('!geburtstag', 'g2', 'Gast');
  assert.equal(msgs.length, 1); assert.match(msgs[0], /^🎂 Noch .* bis Marcels Geburtstag! Das ganze Programm der Woche: .*\/woche$/);
  assert.ok(!msgs[0].includes('Slides'), 'Plan steht nicht im Chat');
  const wv = await (await wocheFn(new Request(BASE + '/api/woche'))).json();
  assert.equal(wv.enabled, true); assert.ok(Math.abs(wv.now - Date.now()) < 5000); assert.ok(wv.target);
  assert.deepEqual(wv.lines.map((l) => [l.day, l.date ? l.date.slice(5) : null, l.time, l.text]), [['Mo 23.11.', '11-23', '19:00', 'Slides'], ['Di 24.11.', '11-24', 'ab 20:30', 'Bauabend'], ['Sa 28.11.', '11-28', '', 'Mitternachtsstream'], ['', null, '', 'Irgendein freier Text']]);
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(wv.today));
  await api('PUT', 'settings', { bdayPlan: plan + '\n<script>alert(1)</script>' });
  assert.equal((await (await wocheFn(new Request(BASE + '/api/woche'))).json()).lines.at(-1).text, '<script>alert(1)</script>', 'Seite setzt Text per textContent ein, die API liefert ihn unverändert');
  await api('PUT', 'settings', { bdayPlan: plan });
  await api('PUT', 'feier/countdown', { target: '2020-01-01T00:00' });
  assert.match((await chatMsg('!geburtstag', 'g3', 'Gast'))[0], /Marcel hat Geburtstag/);
  await api('PUT', 'settings', { bdayEnabled: false });

  // Glücksrad: ohne Rad nichts, Felder aus Text mit Gewicht und Farbe, Beispiele, Gewicht, einmalig, Ergebnis im Chat
  assert.equal((await api('POST', 'feier/rad/spin', {})).status, 404);
  assert.equal((await api('POST', 'feier/rad/wheel', { name: 'Zu klein', segmentsText: 'nur eins' })).status, 400);
  const seg = rad.parseSegments('A\nB ; 3\nC ; 2 ; #FF8800\n\n  \nD ; 999 ; kaputt');
  assert.deepEqual(seg.map((x) => [x.label, x.weight, x.color]), [['A', 1, ''], ['B', 3, ''], ['C', 2, '#ff8800'], ['D', 100, '']]);
  assert.equal(rad.segmentsText({ segments: seg }).split('\n')[2], 'C ; 2 ; #ff8800');
  assert.throws(() => rad.parseSegments(Array.from({ length: 41 }, (_, i) => 'F' + i).join('\n')), /Höchstens 40/);
  v = await (await api('POST', 'feier/rad/examples', {})).json();
  assert.deepEqual(v.wheels.map((w) => w.name), ['Gebäudeart', 'Baustil', 'Community-Aktion']);
  assert.equal(v.state.wheelId, v.wheels[0].id, 'erstes Rad ist gewählt');
  assert.equal((await (await radFn(new Request(BASE + '/api/rad'))).json()).show, false);

  // Gewicht: ein Feld mit 99 gegen eins trifft fast immer
  const heavy = rad.parseSegments('Selten\nOft ; 99');
  let often = 0; for (let i = 0; i < 400; i++) if (rad.pick(heavy).label === 'Oft') often++;
  assert.ok(often > 360, `Gewicht wirkt (${often}/400)`);
  assert.equal(rad.pick(heavy.map((x) => ({ ...x, used: true }))), null);

  // Drehen: Ergebnis steht fest, zweiter Dreh währenddessen wird abgelehnt, Ergebnis kommt in den Chat, Rad ist sichtbar
  await api('PUT', 'settings', { chatEnabled: true, radChatEnabled: true, radTemplate: '🎡 {wheel}: {result}!' });
  const wheel = v.wheels[0];
  v = await (await api('PUT', `feier/rad/wheel/${wheel.id}`, { removeWon: true, segments: 'Eins\nZwei' })).json();
  const chatsBefore = chats().length;
  v = await (await api('POST', 'feier/rad/spin', {})).json();
  assert.ok(['Eins', 'Zwei'].includes(v.state.spin.label)); assert.equal(v.state.show, true);
  assert.equal((await api('POST', 'feier/rad/spin', {})).status, 409, 'dreht noch');
  const pubRad = await (await radFn(new Request(BASE + '/api/rad'))).json();
  assert.equal(pubRad.show, true); assert.equal(pubRad.wheel.segments.length, 2); assert.ok(pubRad.wheel.segments.every((x) => /^#[0-9a-f]{6}$/.test(x.color)), 'Farben aus der Palette');
  assert.equal(pubRad.wheel.segments.filter((x) => x.used).length, 1, 'gedrehtes Feld ist ausgegraut');
  assert.equal(pubRad.spin.index, pubRad.wheel.segments.findIndex((x) => x.label === v.state.spin.label));
  // zweiter und dritter Dreh nach der Drehzeit: jedes Feld nur einmal, danach „alle dran“, Zurücksetzen hilft
  const later = Date.now() + 20_000;
  assert.equal((await rad.spin(await getSettings(), { now: later, announce: false })).ok, true);
  assert.equal((await rad.spin(await getSettings(), { now: later + 20_000, announce: false })).status, 409);
  v = await (await api('POST', `feier/rad/wheel/${wheel.id}/reset`, {})).json();
  assert.ok(v.wheels[0].segments.every((x) => !x.used));
  assert.equal(chats().length, chatsBefore, 'Chat-Ergebnis kommt erst nach der Drehzeit');
  assert.equal(v.state.history.length, 2);
  // Rad wechseln setzt den Dreh zurück, Löschen räumt auf
  v = await (await api('PUT', 'feier/rad/state', { wheelId: v.wheels[1].id })).json();
  assert.equal(v.state.spin, null);
  assert.equal((await api('PUT', 'feier/rad/state', { wheelId: 'ffffffff' })).status, 400);
  v = await (await api('DELETE', `feier/rad/wheel/${v.wheels[1].id}`)).json();
  assert.equal(v.wheels.length, 2); assert.equal(v.state.wheelId, v.wheels[0].id);
  assert.equal((await api('DELETE', 'feier/rad/wheel/ffffffff')).status, 404);
  await api('PUT', 'settings', { radChatEnabled: false });
});

await test('Adventure-Einreichung: Twitch und Discord in einer Liste, Duplikate, Limit, verknüpfte Konten, aufs Glücksrad', async () => {
  const adv = await import('../netlify/lib/belohnungen/adventures.mjs');
  const rad = await import('../netlify/lib/overlays/gluecksrad.mjs');
  const com = await import('../netlify/lib/belohnungen/community.mjs');
  const community = (await import('../netlify/functions/community.mjs')).default;
  const api = (m, p, b) => admin(adminReq(m, p, b, cookie));
  process.env.LINK_SECRET = 'geheimwort-12345';
  const bot = (m, p, b) => community(new Request(BASE + '/api/community/' + p, { method: m, headers: { 'content-type': 'application/json', authorization: 'Bearer geheimwort-12345' }, body: b ? JSON.stringify(b) : undefined }));
  assert.equal((await admin(adminReq('GET', 'adventure'))).status, 401);

  // Ausgeschaltet: der Befehl reagiert nicht, Discord bekommt „geschlossen“
  await api('PUT', 'settings', { chatEnabled: true, chatCommands: true, commandCooldown: 0, advEnabled: false });
  assert.deepEqual(await chatMsg('!adventure Lamas Rache', 'a1', 'Anna'), []);
  assert.equal((await (await bot('POST', 'adventure', { discordId: '700000001', discordName: 'Zed', text: 'X' })).json()).reason, 'closed');
  await api('PUT', 'settings', { advEnabled: true, advOpen: true, advMaxPerPerson: 2 });

  // Twitch: angenommen, ohne Text gibt es einen Hinweis, doppelt wird abgelehnt (auch anders geschrieben), Limit 2 je Person
  assert.match((await chatMsg('!adventure Lamas Rache', 'a1', 'Anna'))[0], /Anna, dein Adventure „Lamas Rache“ ist in der Liste \(Nr\. 1\)/);
  assert.match((await chatMsg('!adventure', 'a1', 'Anna'))[0], /schreib den Namen oder den Link/);
  assert.match((await chatMsg('!adventure  lamas   RACHE ', 'a2', 'Ben'))[0], /schon in der Liste/);
  assert.match((await chatMsg('!adventure Die Mine https://example.com/mine javascript:alert(1)', 'a1', 'Anna'))[0], /Nr\. 2/);
  assert.match((await chatMsg('!adventure Dritte Karte', 'a1', 'Anna'))[0], /schon 2 Adventures eingereicht/);
  let list = (await adv.listEntries());
  assert.deepEqual(list.map((e) => [e.title, e.link, e.name, e.source]), [['Lamas Rache', '', 'Anna', 'twitch'], ['Die Mine javascript:alert(1)', 'https://example.com/mine', 'Anna', 'twitch']]);
  assert.deepEqual(adv.parseSubmission('https://www.beispiel.de/x?y=1'), { title: 'beispiel.de', link: 'https://www.beispiel.de/x?y=1' });
  assert.deepEqual(adv.parseSubmission('ftp://nein'), { title: 'ftp://nein', link: '' }, 'nur http(s) wird zum Link');

  // Discord (verknüpft: zählt mit den Twitch-Einreichungen derselben Person; unverknüpft: eigene Person)
  await com.saveLink({ discordId: '700000002', discordName: 'AnnaDC', twitchId: 'a1', twitchName: 'Anna' });
  const viaBot = async (id, name, text) => (await (await bot('POST', 'adventure', { discordId: id, discordName: name, text })).json());
  assert.equal((await viaBot('700000002', 'AnnaDC', 'Noch eins')).reason, 'limit', 'Anna hat über Twitch schon 2');
  const z1 = await viaBot('700000001', 'Zed', 'Burgbau');
  assert.equal(z1.ok, true); assert.match(z1.reply, /Zed, dein Adventure „Burgbau“/);
  assert.equal((await viaBot('700000001', 'Zed', 'Burgbau')).reason, 'duplicate');
  assert.equal((await bot('POST', 'adventure', { discordId: 'abc', text: 'x' })).status, 400);
  const view = await (await bot('GET', 'adventure')).json();
  assert.equal(view.count, 3); assert.ok(!JSON.stringify(view).includes('example.com'), 'Bot bekommt keine Links');

  // Geschlossen: nichts mehr, Admin kann trotzdem von Hand ergänzen
  await api('PUT', 'settings', { advOpen: false });
  assert.match((await chatMsg('!adventure Spät dran', 'a3', 'Cleo'))[0], /geschlossen/);
  let v = await (await api('POST', 'adventure/entry', { text: 'Vom Admin', name: 'Dora' })).json();
  assert.equal(v.counts.all, 4);
  assert.equal((await api('POST', 'adventure/entry', { text: '   ' })).status, 400);

  // Aufs Glücksrad: neues Rad mit Zusatzzeile und Verweis, nur offene Einträge
  const doraId = v.entries.find((e) => e.name === 'Dora').id;
  await api('PUT', `adventure/entry/${doraId}`, { status: 'gespielt' });
  v = await (await api('POST', 'adventure/to-wheel', { name: 'Adventures Freitag' })).json();
  assert.equal(v.used, 3); assert.equal(v.wheel.name, 'Adventures Freitag');
  const wheel = await rad.getWheel(v.wheel.id);
  assert.equal(wheel.removeWon, true);
  assert.deepEqual(wheel.segments.map((x) => [x.label, x.note]).sort(), [['Burgbau', 'eingereicht von Zed'], ['Die Mine javascript:alert(1)', 'eingereicht von Anna'], ['Lamas Rache', 'eingereicht von Anna']]);
  assert.ok(wheel.segments.every((x) => x.ref));
  // Text-Bearbeitung des Rads behält Zusatzzeile und Verweis bei gleichem Namen
  const edited = await rad.updateWheel(wheel.id, { segments: rad.segmentsText(wheel) + '\nNeu von Hand' });
  assert.equal(edited.segments.find((x) => x.label === 'Burgbau').note, 'eingereicht von Zed');
  assert.equal(edited.segments.length, 4);
  await rad.updateWheel(wheel.id, { segments: rad.segmentsText(wheel) }); // Zusatzfeld wieder weg
  // Drehen markiert den Eintrag als „vom Rad gewählt“ und liefert die Zusatzzeile
  await rad.updateState({ wheelId: wheel.id });
  const r = await rad.spin(await getSettings(), { announce: false });
  assert.ok(r.ok && r.spin.note.startsWith('eingereicht von '));
  const picked = (await adv.listEntries()).filter((e) => e.status === 'gedreht');
  assert.equal(picked.length, 1);
  // Löschen räumt auch die Doppel-Sperre auf; nur 1 Eintrag reicht nicht für ein Rad
  assert.equal((await api('DELETE', `adventure/entry/${doraId}`)).status, 200);
  assert.equal((await viaBot('700000009', 'Neu', 'Vom Admin')).ok, false, 'Einreichung ist noch geschlossen');
  await api('PUT', 'settings', { advOpen: true });
  assert.equal((await viaBot('700000009', 'Neu', 'Vom Admin')).ok, true, 'Titel ist nach dem Löschen wieder frei');
  await api('POST', 'adventure/clear', {});
  assert.equal((await adv.listEntries()).length, 0);
  assert.equal((await api('POST', 'adventure/to-wheel', {})).status, 400);
  await api('PUT', 'settings', { advEnabled: false });
  delete process.env.LINK_SECRET;
});

await test('Statistik-Export: Chatter, Streams und Verlauf als CSV, Zeitraum, Ignorierliste, Schutz vor Formeln, nur mit Login', async () => {
  const get = (p, c = cookie) => admin(adminReq('GET', `stats/export/${p}`, null, c));
  await admin(adminReq('PUT', 'settings', { creditsIgnore: 'nightbot' }, cookie));
  for (const k of await db.list('stat/')) await db.delete(k);
  const add = async (iso, x, users) => {
    const t = Date.parse(iso), id = String(t).padStart(15, '0');
    await db.set(`stat/session/${id}`, { id, startedAt: iso, lastSeen: t + 3_600_000, endedAt: new Date(t + 3_600_000).toISOString(), samples: 4, sumViewers: 50, peak: 20, curve: [], title: 'Bau', game: 'Enshrouded', ...x });
    if (users) await db.set(`stat/chat/${id}`, { users });
  };
  await add('2031-03-01T18:00:00.000Z', { title: 'Ohne Zähler' });
  await add('2031-03-05T18:00:00.000Z', { title: '=1+1; "Turm"', followersStart: 10, followersEnd: 7 }, { u1: { name: 'AltAnna', n: 4 }, u2: { name: 'Ben', n: 9 }, nb: { name: 'Nightbot', n: 50 } });
  await add('2031-03-09T18:00:00.000Z', {}, { u1: { name: 'Anna', n: 7 } });
  const lines = async (p) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(await (await get(p)).arrayBuffer()).trimEnd().split('\r\n');

  const res = await get('chatter');
  assert.match(res.headers.get('content-type'), /text\/csv/); assert.match(res.headers.get('content-disposition'), /stadtwache-chatter\.csv/);
  const c = await lines('chatter');
  assert.ok(c[0].startsWith('\uFEFF"Platz";'), 'BOM für Excel');
  assert.deepEqual(c.slice(1), ['1;"Anna";11;2;5,5;"05.03.2031";"09.03.2031"', '2;"Ben";9;1;9;"05.03.2031";"05.03.2031"'], 'neuester Name, ohne Nightbot');

  const raidKey = 'log/2031-03-05/export-raid-test';
  await db.set(raidKey, { t: Date.parse('2031-03-05T18:30:00Z'), type: 'raid', user: 'TestRaider', viewers: 23 });
  const s = await lines('streams');
  await db.delete(raidKey);
  assert.equal(s.length, 4);
  assert.ok(s[2].endsWith(';"TestRaider (23)"'), 'Raider und Zuschauer stehen im Gesamtexport');
  assert.ok(s[2].startsWith('"05.03.2031";"19:00";"\'=1+1; ""Turm""";"Enshrouded";60;12,5;20;-3;7;;2;13;'), s[2]);
  assert.ok(s[3].includes('"Ohne Zähler";"Enshrouded";60;12,5;20;;;;;;0;'), 'nicht gemessen bleibt leer');

  assert.equal((await lines('verlauf')).length, 4);
  assert.deepEqual((await lines('verlauf?from=2031-03-09&to=2031-03-09')).slice(1), ['"09.03.2031";"19:00";"Bau";"Enshrouded";"Anna";7']);
  assert.equal((await lines('chatter?from=2032-01-01')).length, 1, 'leerer Zeitraum: nur die Kopfzeile');
  assert.equal((await get('chatter?from=quatsch')).status, 400);
  assert.equal((await lines('verlauf?from=2031-03-09&to=2031-03-05')).length, 4, 'vertauschtes Von/Bis wird umgedreht');
  assert.equal((await get('constructor')).status, 404);
  assert.equal((await get('chatter', '')).status, 401);
  for (const k of await db.list('stat/')) await db.delete(k);
});

await test('Lichtshows: richtige Show je Event, ein Aufruf, Fehler stürzen nie ab', async () => {
  const licht = await import('../netlify/lib/ereignisse/licht.mjs');
  assert.equal(licht.showFor('channel.raid', {}), 'raid');
  assert.equal(licht.showFor('channel.follow', {}), 'follow');
  for (const t of ['channel.subscribe', 'channel.subscription.message', 'channel.subscription.gift', 'channel.cheer']) assert.equal(licht.showFor(t, {}), 'sub', t);
  assert.equal(licht.showFor('channel.subscribe', { is_gift: true }), null, 'Beschenkte lösen nichts aus');
  const calls = [];
  const realFetch = globalThis.fetch;
  let fail = false;
  globalThis.fetch = async (url, init) => { if (!String(url).startsWith('http://ha.test')) return realFetch(url, init); calls.push({ url: String(url), method: init?.method }); if (fail) throw new Error('weg'); return new Response('', { status: 200 }); };
  try {
    licht.handleLicht('channel.raid', {}, { lichtEnabled: false, lichtUrl: 'http://ha.test:8123' });
    assert.equal(calls.length, 0, 'ausgeschaltet: kein Aufruf');
    licht.handleLicht('channel.raid', {}, { lichtEnabled: true, lichtUrl: 'http://ha.test:8123/' });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(calls, [{ url: 'http://ha.test:8123/api/webhook/twitch-raid-p4x8m2k7', method: 'POST' }]);
    fail = true;
    assert.equal((await licht.triggerShow('follow', { lichtUrl: 'http://ha.test:8123' })).ok, false, 'Fehler wird nur gemeldet');
    assert.equal((await licht.triggerShow('follow', {})).ok, false, 'ohne Adresse kein Aufruf');
  } finally { globalThis.fetch = realFetch; }
});

await test('Licht-Effekte per Kanalpunkte: Rewards, immer nur ein Effekt, Sperrzeit, Freigabe, Fehler gibt Punkte zurück', async () => {
  const lr = await import('../netlify/lib/ereignisse/lichtreward.mjs');
  const realFetch = globalThis.fetch;
  const ha = [];
  const haBodies = [];
  let haFail = false;
  globalThis.fetch = async (url, init) => { if (!String(url).startsWith('http://ha.test')) return realFetch(url, init); ha.push(String(url)); haBodies.push(init?.body ? JSON.parse(init.body) : null); if (haFail) throw new Error('weg'); return new Response('', { status: 200 }); };
  try {
    assert.equal((await admin(adminReq('PUT', 'settings', { lichtEnabled: true, lichtUrl: 'http://ha.test:8123', lichtRewardsEnabled: true, lichtSperreMinuten: 5 }, cookie))).status, 200);
    const setupRes = await admin(adminReq('POST', 'setup', {}, cookie));
    const setup = await setupRes.json();
    assert.equal(setupRes.status, 200, JSON.stringify(setup));
    assert.deepEqual(setup.licht, ['Licht: Feuer', 'Licht: Nordlicht', 'Licht: Rotlicht']);
    const state = await db.get('config/state');
    const ids = [1, 2, 3].map((n) => state[`lichtRewardId${n}`]);
    assert.ok(ids.every(Boolean), 'drei Rewards angelegt');
    for (const id of ids) assert.ok(subs.some((x) => x.condition.reward_id === id), 'Webhook für den Reward');

    const statusOf = (rid) => calls.filter((c) => c.path.endsWith('/redemptions') && c.query.id === rid).at(-1)?.body.status;
    const pausedOf = (id) => calls.filter((c) => c.method === 'PATCH' && c.path.endsWith('/custom_rewards') && c.query.id === id && c.body && 'is_paused' in c.body).at(-1)?.body.is_paused;
    const redeem = async (id, userId, name, reward) => {
      const before = chats().length;
      await webhook(signed('notification', { subscription: { type: 'channel.channel_points_custom_reward_redemption.add' }, ...redemption(id, userId, name, reward) }));
      return chats().slice(before);
    };

    const say = await redeem('lx-1', 'l1', 'Lena', ids[0]);
    assert.deepEqual(ha, ['http://ha.test:8123/api/webhook/twitch-fx-fire-d4k9p2x7'], 'Feuer löst den Feuer-Webhook aus');
    assert.deepEqual(haBodies[0], { seconds: 300 }, 'Effektdauer (5 Minuten) geht an Home Assistant');
    assert.ok((await db.get(lr.LOCK_KEY)).until - Date.now() > 300_000, 'die Sperre dauert mindestens so lange wie der Effekt');
    assert.equal(statusOf('lx-1'), 'FULFILLED');
    assert.match(say[0], /Lena taucht das Licht in Feuer/);
    assert.ok(ids.every((id) => pausedOf(id) === true), 'alle drei Rewards sind pausiert');
    assert.equal((await db.get(lr.LOCK_KEY)).paused, true);

    // gleichzeitig ein zweiter Effekt: kein zweiter Aufruf, Punkte zurück
    const busy = await redeem('lx-2', 'l2', 'Max', ids[1]);
    assert.equal(ha.length, 1, 'es läuft nur ein Effekt');
    assert.equal(statusOf('lx-2'), 'CANCELED');
    assert.match(busy[0], /Max, es läuft gerade schon ein Licht-Effekt/);
    // doppelte Zustellung derselben Einlösung zählt nicht doppelt
    await redeem('lx-2', 'l2', 'Max', ids[1]);
    assert.equal(ha.length, 1);

    // Sperrzeit noch nicht vorbei: Rewards bleiben pausiert
    assert.equal(await lr.lichtTick(Date.now() + 2 * 60_000), false);
    assert.ok(ids.every((id) => pausedOf(id) === true));
    // nach der Sperrzeit wieder frei
    assert.equal(await lr.lichtTick(Date.now() + 6 * 60_000), true);
    assert.ok(ids.every((id) => pausedOf(id) === false), 'Rewards wieder freigegeben');
    assert.equal(await lr.lichtTick(Date.now() + 7 * 60_000), false, 'nur einmal freigeben');
    await db.set(lr.LOCK_KEY, { until: 0, fx: 'fire', paused: false });

    // Home Assistant nicht erreichbar: Punkte zurück, keine Sperre
    haFail = true;
    await redeem('lx-3', 'l3', 'Nora', ids[2]);
    assert.equal(statusOf('lx-3'), 'CANCELED');
    assert.equal((await db.get(lr.LOCK_KEY)).until, 0, 'ohne Erfolg keine Sperre');
    haFail = false;
    await redeem('lx-4', 'l3', 'Nora', ids[2]);
    assert.equal(statusOf('lx-4'), 'FULFILLED');
    assert.equal(ha.at(-1), 'http://ha.test:8123/api/webhook/twitch-fx-red-s7n4k2d8');
    await db.set(lr.LOCK_KEY, { until: 0, fx: 'red', paused: false });

    // ausgeschaltet: Punkte zurück
    await admin(adminReq('PUT', 'settings', { lichtRewardsEnabled: false }, cookie));
    await redeem('lx-5', 'l4', 'Ole', ids[0]);
    assert.equal(statusOf('lx-5'), 'CANCELED');
    await admin(adminReq('POST', 'setup', {}, cookie));
    assert.equal((await db.get('config/state')).lichtRewardId1, undefined, 'Rewards werden beim Ausschalten abgeschaltet');
    assert.equal(rewards.find((r) => r.id === ids[0]).is_enabled, false);
  } finally {
    globalThis.fetch = realFetch;
    await admin(adminReq('PUT', 'settings', { lichtEnabled: false, lichtRewardsEnabled: false }, cookie));
    await db.delete(lr.LOCK_KEY);
  }
});

await test('Party-Szene: Soundboard-Eintrag spielt Sound, startet Party mit Länge, teilt die Sperre mit den Effekten', async () => {
  const lr = await import('../netlify/lib/ereignisse/lichtreward.mjs');
  assert.equal(lr.partySeconds({ soundSeconds: 500 }), 120, 'höchstens 120 s');
  assert.equal(lr.partySeconds({ soundSeconds: 1 }), 5, 'mindestens 5 s');
  assert.equal(lr.partySeconds({}), 20, 'ohne Länge 20 s');
  const realFetch = globalThis.fetch;
  const ha = [];
  globalThis.fetch = async (url, init) => { if (!String(url).startsWith('http://ha.test')) return realFetch(url, init); ha.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null }); return new Response('', { status: 200 }); };
  let partyId = null;
  try {
    assert.equal((await admin(adminReq('PUT', 'settings', { lichtEnabled: true, lichtUrl: 'http://ha.test:8123', lichtRewardsEnabled: true, lichtSperreMinuten: 5 }, cookie))).status, 200);
    const entry = await (await admin(adminReq('POST', 'soundboard', { title: 'Party!', cost: 200 }, cookie))).json();
    partyId = entry.id;
    const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.from([36, 0, 0, 0]), Buffer.from('WAVE'), Buffer.alloc(40)]);
    const up = await (await admin(adminReq('POST', `soundboard/${entry.id}/sound`, { name: 'party.wav', data: wav.toString('base64'), seconds: 12.4 }, cookie))).json();
    assert.equal(up.soundSeconds, 12, 'Länge vom Browser gemerkt');
    assert.equal((await (await admin(adminReq('PUT', `soundboard/${entry.id}`, { party: true }, cookie))).json()).party, true);
    const setupRes = await admin(adminReq('POST', 'setup', {}, cookie));
    assert.equal(setupRes.status, 200, JSON.stringify(await setupRes.json()));
    const rewardId = (await (await admin(adminReq('GET', 'soundboard', null, cookie))).json()).find((e) => e.id === entry.id).rewardId;
    assert.ok(rewardId, 'Reward angelegt');
    const fireId = (await db.get('config/state')).lichtRewardId1;

    const statusOf = (rid) => calls.filter((c) => c.path.endsWith('/redemptions') && c.query.id === rid).at(-1)?.body.status;
    const pausedOf = (id) => calls.filter((c) => c.method === 'PATCH' && c.path.endsWith('/custom_rewards') && c.query.id === id && c.body && 'is_paused' in c.body).at(-1)?.body.is_paused;
    const redeem = async (id, userId, name, reward) => {
      const before = chats().length;
      await webhook(signed('notification', { subscription: { type: 'channel.channel_points_custom_reward_redemption.add' }, ...redemption(id, userId, name, reward) }));
      return chats().slice(before);
    };

    await redeem('pt-1', 'p1', 'Pia', rewardId);
    assert.deepEqual(ha, [{ url: 'http://ha.test:8123/api/webhook/twitch-party-j6t2q8z3', body: { seconds: 12 } }], 'Party-Webhook mit der Länge des Sounds');
    assert.equal(statusOf('pt-1'), 'FULFILLED');
    assert.ok(pausedOf(rewardId) === true && pausedOf(fireId) === true, 'Party und Effekte sind gemeinsam pausiert');

    // Effekt und zweite Party in der Sperre: Punkte zurück
    const busy = await redeem('pt-2', 'p2', 'Paul', fireId);
    assert.equal(statusOf('pt-2'), 'CANCELED');
    assert.match(busy[0], /Paul, es läuft gerade schon ein Licht-Effekt/);
    await redeem('pt-3', 'p3', 'Paula', rewardId);
    assert.equal(statusOf('pt-3'), 'CANCELED');
    assert.equal(ha.length, 1, 'nur ein Aufruf');

    assert.equal(await lr.lichtTick(Date.now() + 6 * 60_000), true);
    assert.ok(pausedOf(rewardId) === false && pausedOf(fireId) === false, 'nach der Sperre alles wieder frei');

    // Lichtshows aus: der Eintrag spielt einfach nur den Sound
    await db.set(lr.LOCK_KEY, { until: 0, fx: 'party', paused: false });
    await admin(adminReq('PUT', 'settings', { lichtEnabled: false }, cookie));
    await redeem('pt-4', 'p4', 'Pit', rewardId);
    assert.equal(statusOf('pt-4'), 'FULFILLED');
    assert.equal(ha.length, 1, 'ohne Lichtshows kein Aufruf');
  } finally {
    globalThis.fetch = realFetch;
    if (partyId) await admin(adminReq('DELETE', `soundboard/${partyId}`, {}, cookie));
    await admin(adminReq('PUT', 'settings', { lichtEnabled: false, lichtRewardsEnabled: false }, cookie));
    await admin(adminReq('POST', 'setup', {}, cookie));
    await db.delete(lr.LOCK_KEY);
  }
});


await test('Musik: sichere Kopplung, Titelbefehl, veraltete Daten, Wunschliste und enge Linkausnahme', async () => {
  const music = await import('../netlify/lib/chat/music.mjs');
  const endpoint = (await import('../netlify/functions/music-state.mjs')).default;
  const { fuehreAus, findeBefehl } = await import('../netlify/lib/chat/befehle.mjs');
  const { moderate } = await import('../netlify/lib/chat/moderation.mjs');
  const { buildBackup } = await import('../netlify/lib/admin/backup.mjs');
  const { DEFAULTS } = await import('../netlify/lib/kern/settings.mjs');
  const old = await db.get('config/settings');
  const put = async body => admin(adminReq('PUT', 'settings', body, cookie));
  const msg = (text, id='901') => ({ broadcaster_user_id:'999', chatter_user_id:id, chatter_user_name:'Musikfan', badges:[], message_id:crypto.randomUUID(), message:{text} });
  const a = 'A'.repeat(22), b = 'B'.repeat(22), c = 'C'.repeat(22), d = 'D'.repeat(22);
  const link = id => 'https://open.spotify.com/track/' + id;
  const post = (token, body) => endpoint(new Request(BASE+'/api/music-state', { method:'POST', headers:{ 'content-type':'application/json', authorization:'Bearer '+token }, body:JSON.stringify(body) }));
  try {
    assert.equal(DEFAULTS.musicSongEnabled, false);
    assert.equal(DEFAULTS.musicWishEnabled, false);
    assert.equal(findeBefehl('!song', DEFAULTS), undefined);
    assert.equal((await admin(adminReq('GET','music'))).status,401);
    assert.equal((await admin(adminReq('POST','music/pair',{}))).status,401);
    const pairing = await (await admin(adminReq('POST','music/pair',{},cookie))).json();
    assert.match(pairing.token,/^[a-f0-9]{64}$/);
    const secret = await db.get('music-private/pair');
    assert.ok(secret.hash && secret.hash!==pairing.token);
    await put({ musicSongEnabled:false });
    assert.equal((await post(pairing.token,{title:'Beispiel',artist:'Test',playing:true})).status,403);
    await put({ musicSongEnabled:true,musicWishEnabled:true,chatEnabled:true,chatCommands:true,commandCooldown:0,modEnabled:true,modTestMode:true,modLinks:true,modCaps:true,modWords:'verboten',modRepeat:false,modTrustVisits:0,modLinkAllow:'' });
    const good = {title:'Laternen am Dorfplatz',artist:'Test-Interpret',playing:true};
    assert.equal((await post('f'.repeat(64),good)).status,401);
    assert.equal((await post(pairing.token,{...good,playing:'true'})).status,400);
    assert.equal((await post(pairing.token,good)).status,200);
    const view=await (await admin(adminReq('GET','music',null,cookie))).json();
    assert.equal(view.paired,true);assert.equal(view.current.title,good.title);
    assert.ok(!JSON.stringify(view).includes(pairing.token));
    assert.match((await fuehreAus(msg('!song'),'!song',await getSettings())).reply,/Laternen am Dorfplatz – Test-Interpret/);
    await music.publishTrack(pairing.token,good,Date.now()-61_000);
    assert.match(await music.songReply(),/kein Titel/);
    assert.equal((await post(pairing.token,{title:'A',artist:'B',playing:false})).status,200);
    assert.match(await music.songReply(),/kein Titel/);
    const next = await (await admin(adminReq('POST','music/pair',{},cookie))).json();
    assert.notEqual(next.token,pairing.token);
    assert.equal((await post(pairing.token,good)).status,401);
    assert.equal((await post(next.token,good)).status,200);
    assert.ok(music.parseSpotifyTrack(link(a)+'?si=example'));
    assert.equal(music.parseSpotifyTrack('https://open.spotify.com/intl-de/track/'+a+'?si=example').url,link(a));
    for (const bad of ['https://evil.test/track/'+a,'https://open.spotify.com.evil.test/track/'+a,'https://open.spotify.com@evil.test/track/'+a,'http://open.spotify.com/track/'+a,'https://open.spotify.com/playlist/'+a,'https://spotify.link/abc',link(a)+' https://evil.test','https://open.spotify.com/track/kurz']) assert.equal(music.parseSpotifyTrack(bad),null,bad);
    let s=await getSettings();
    assert.equal(await moderate(msg('!songwunsch '+link(a)),s),null,'validierter Wunsch ist vom Linkfilter ausgenommen');
    assert.equal((await moderate(msg(link(a)),s)).rule,'link','Spotify-Link ohne Befehl bleibt geblockt');
    assert.equal((await moderate(msg('!songwunsch '+link(a)+' https://evil.test'),s)).rule,'link','zweiter Link bleibt geblockt');
    assert.equal((await moderate(msg('!songwunsch '+link(a)),{...s,musicWishEnabled:false})).rule,'link','inaktiver Befehl bleibt geblockt');
    const wish = async (id,uid='901')=>fuehreAus(msg('!songwunsch '+link(id),uid),'!songwunsch '+link(id),await getSettings());
    assert.match((await wish(a)).reply,/aufgenommen/);
    assert.match((await wish(a,'902')).reply,/schon auf/);
    assert.match((await wish(b)).reply,/aufgenommen/);
    assert.match((await wish(c)).reply,/aufgenommen/);
    assert.match((await wish(d)).reply,/3 offene/);
    assert.equal((await admin(adminReq('PUT','music/wish/'+a,{status:'gespielt'}))).status,401);
    assert.equal((await admin(adminReq('PUT','music/wish/'+a,{status:'gespielt'},cookie))).status,200);
    assert.match((await wish(d)).reply,/aufgenommen/);
    const backup = await buildBackup(false);
    assert.ok(backup.entries['music/wish/'+a]);
    assert.ok(!Object.keys(backup.entries).some(k=>k.startsWith('music-private/')));
    assert.equal((await admin(adminReq('DELETE','music/pair',{},cookie))).status,200);
    assert.equal((await post(next.token,good)).status,401);
    assert.match(await music.songReply(),/kein Titel/);
  } finally {
    await music.revokePair();
    for(const entry of await music.listWishes()) await music.removeWish(entry.id);
    await db.set('config/settings',old??{});
  }
});

await test('Live-Regie: geschützter, lokal lesender Snapshot, echte Commands, Wunschkonflikt und bestätigter Timeout', async () => {
  const music=await import('../netlify/lib/chat/music.mjs');
  const old=await db.get('config/settings');
  const get=path=>admin(adminReq('GET',path,null,cookie));
  const post=(path,body)=>admin(adminReq('POST',path,body,cookie));
  const put=(path,body)=>admin(adminReq('PUT',path,body,cookie));
  let id;
  const wishId='L'.repeat(22), url='https://open.spotify.com/track/'+wishId;
  try {
    assert.equal((await admin(adminReq('GET','live'))).status,401);
    assert.equal((await admin(adminReq('POST','live/timeout',{login:'raiderin',seconds:60,confirm:true}))).status,401);
    await put('settings',{chatEnabled:true,chatCommands:true,musicWishEnabled:true,musicSongEnabled:true,modEnabled:true,commandCooldown:0});
    const pairing=await music.makePair(); await music.publishTrack(pairing,{title:'Test Track',artist:'Test',playing:true});
    await music.wishReply({chatter_user_id:'901',chatter_user_name:'Live-Fan'},url,await getSettings());
    const cmd=await (await post('commands',{name:'Live-Test',trigger:{type:'command',word:'!regietest'},actions:[{type:'chat',text:'Live {user}: {args} #{count}'}],cooldown:5,enabled:true})).json();
    id=cmd.id;assert.ok(id);
    const before=calls.length;
    const snap=await (await get('live')).json();
    assert.equal(calls.length,before,'Snapshot löst keine Twitch-Netzwerkanfragen aus');
    assert.equal(snap.music.track.title,'Test Track');
    assert.equal(snap.music.wishes.find(w=>w.id===wishId).status,'offen');
    assert.ok(snap.commands.find(c=>c.id===id).needsArgs);
    assert.ok(!JSON.stringify(snap).includes(pairing));
    assert.equal((await put('music/wish/'+wishId,{status:'angenommen',expected:'offen'})).status,200);
    assert.equal((await put('music/wish/'+wishId,{status:'abgelehnt',expected:'offen'})).status,409);
    assert.equal((await put('music/wish/'+wishId,{status:'gespielt',expected:'angenommen'})).status,200);
    assert.equal((await post('live/command',{id,args:'Hello'})).status,200);
    assert.match(chats().at(-1),/Live .*Hello #1/);
    assert.equal((await db.get('counter/'+id)),1);
    assert.equal((await post('live/command',{id,args:'again'})).status,429);
    await put('commands/'+id,{enabled:false});
    assert.equal((await post('live/command',{id,args:'again'})).status,400);
    assert.equal((await post('live/builtin',{id:'music-song'})).status,200);
    assert.match(chats().at(-1),/Test Track/);
    const bans=()=>calls.filter(c=>c.path.endsWith('/moderation/bans'));
    const n=bans().length;
    assert.equal((await post('live/timeout',{login:'raiderin',seconds:60})).status,400);
    assert.equal((await post('live/timeout',{login:'raiderin',seconds:999999,confirm:true})).status,400);
    assert.equal(bans().length,n);
    assert.equal((await post('live/timeout',{login:'raiderin',seconds:60,confirm:true})).status,200);
    assert.equal(bans().length,n+1);
    assert.equal(bans().at(-1).body.data.duration,60);
    assert.ok((await (await get('live')).json()).log.some(e=>e.rule==='manual'&&e.user==='raiderin'));
  } finally {
    if(id)await admin(adminReq('DELETE','commands/'+id,{},cookie));
    await music.revokePair();await music.removeWish(wishId);await db.set('config/settings',old??{});
  }
});

fs.rmSync(process.env.LOCAL_STORE_DIR, { recursive: true, force: true });
console.log(`\n${n} Tests bestanden`);
