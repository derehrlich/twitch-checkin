// Kleine Live-API hinter der vorhandenen Admin-Sitzung.
// Lesendes Dashboard: keine Twitch-Abfragen, keine Aufräumaktionen oder Geheimnisse.
import { db } from '../kern/store.mjs';
import { json } from '../kern/http.mjs';
import { getSettings } from '../kern/settings.mjs';
import { lookupUser, sendChat, timeoutChatter } from '../kern/twitch.mjs';
import { listWishes, currentTrack } from '../chat/music.mjs';
import { decorateWishes, playlistInfo } from '../chat/spotify-playlist.mjs';
import { listEntries } from '../belohnungen/entrysound.mjs';
import { getBoard, isActive } from '../belohnungen/soundboard.mjs';
import { readLog, writeLog } from '../chat/moderation.mjs';
import { getCommands, runManualCommand } from '../chat/commands.mjs';
import { BEFEHLE, cooling } from '../chat/befehle.mjs';
import { pushOverlay } from '../zuschauer/checkin.mjs';

const BUILTINS = { 'music-song': 'Aktueller Song', discord: 'Discord', plan: 'Streamplan', top: 'Top-Liste', quote: 'Zitat', so: 'Shoutout', permit: 'Linkfreigabe' };
const activeBuiltins = s => BEFEHLE.filter(b => Object.hasOwn(BUILTINS, b.id) && (!b.aktiv || b.aktiv(s))).map(b => ({ id: b.id, label: BUILTINS[b.id], word: b.wort(s), needsUser: ['so','permit'].includes(b.id) }));
const loginName = v => /^@?[a-zA-Z0-9_]{2,25}$/.test(String(v ?? '').trim()) ? String(v).trim().replace(/^@/,'').toLowerCase() : null;
const fail = (error, status = 400) => json({ error }, status);
let actions = Promise.resolve();
const serial = fn => { const next = actions.then(fn, fn); actions = next.catch(() => {}); return next; };

export async function live({ req, route, method, body }) {
  if (route.length === 1 && method === 'GET') {
    const settings = await getSettings();
    const tokens = await db.get('config/tokens');
    const [wishes, track, sounds, log, commands, board, spotify] = await Promise.all([
      listWishes().then(decorateWishes), currentTrack(), listEntries(settings), readLog(), getCommands(), getBoard(), playlistInfo(req),
    ]);
    return json({
      connection: { login: tokens?.login ?? null, chat: Boolean(settings.chatEnabled), commands: Boolean(settings.chatCommands), moderation: Boolean(settings.modEnabled), modTest: Boolean(settings.modTestMode) },
      music: { track, wishes, enabled: Boolean(settings.musicWishEnabled), spotify },
      entries: sounds.filter(e => e.pending).map(e => ({ id: e.id, name: e.name, pending: { name: e.pending.name, at: e.pending.at }, purchaseAt: e.purchaseAt })),
      log: log.slice(0, 12),
      commands: commands.map(c => ({ id: c.id, name: c.name, enabled: c.enabled, trigger: c.trigger, needsArgs: c.actions.some(a => /\{args\}/.test([a.text,a.title,a.message].join(' '))) })),
      builtins: activeBuiltins(settings),
      board: board.filter(isActive).map(e => ({ id: e.id, title: e.title })),
    });
  }
  if (method !== 'POST' || route.length !== 2) return;
  return serial(async () => {
    const settings = await getSettings();
    const tokens = await db.get('config/tokens');
    const kind = route[1];
    if (kind === 'command') {
      const cmd = (await getCommands()).find(c => c.id === body.id);
      if (!cmd || !cmd.enabled) return fail('Command nicht aktiv oder nicht gefunden');
      if (!tokens?.login) return fail('Twitch ist noch nicht verbunden');
      if (!settings.chatCommands || !settings.chatEnabled) return fail('Chat-Befehle sind deaktiviert');
      const result = await runManualCommand(cmd, { user: tokens.login, channel: tokens.login, args: String(body.args ?? '').slice(0, 200) }, settings);
      return result.cooldown ? fail('Der Command hat gerade noch Abklingzeit', 429) : json({ ok: true });
    }
    if (kind === 'builtin') {
      if (!tokens?.login || !settings.chatEnabled || !settings.chatCommands) return fail('Twitch oder Chat-Befehle sind nicht aktiv');
      const b = BEFEHLE.find(b => b.id === body.id && activeBuiltins(settings).some(x => x.id === b.id));
      if (!b) return fail('Befehl nicht verfügbar');
      const args = ['so','permit'].includes(b.id) ? loginName(body.login) : '';
      if (args === null) return fail('Bitte einen gültigen Twitch-Namen eingeben');
      if (await cooling(b.wort(settings), Math.max(2, settings.commandCooldown || 0))) return fail('Der Befehl hat noch Abklingzeit', 429);
      const response = await b.run({ e: { chatter_user_id: tokens.user_id, broadcaster_user_id: tokens.user_id, chatter_user_name: tokens.login, broadcaster_user_name: tokens.login }, args, settings });
      if (response) await sendChat(response, { strict: true });
      return json({ ok: true });
    }
    if (kind === 'timeout') {
      const login = loginName(body.login), seconds = Number(body.seconds);
      if (!login || ![30,60,300,600].includes(seconds) || body.confirm !== true) return fail('Nutzer, Dauer und Bestätigung sind erforderlich');
      if (!tokens?.user_id || login === String(tokens.login).toLowerCase()) return fail('Kein gültiger Zuschauer');
      const person = await lookupUser(login);
      if (!person || person.id === tokens.user_id) return fail('Zuschauer nicht gefunden oder eigener Kanal');
      await timeoutChatter(person.id, seconds, 'Stadtwache: manueller Timeout');
      const logged=await writeLog({user:login, rule:'manual', text:'', action:'Timeout '+seconds+' Sekunden'}).then(()=>true).catch(()=>false);
      return json({ ok: true, name: person.name, logged });
    }
    if (kind === 'sound') {
      const entry = (await getBoard()).find(e => e.id === body.id && isActive(e));
      if (!entry) return fail('Sound ist nicht verfügbar');
      if (await cooling('live-sound-' + entry.id, 2)) return fail('Sound gerade ausgelöst', 429);
      await pushOverlay({ type:'sound', id:entry.id, user:tokens?.login ?? 'Admin', title:entry.title, volume:entry.volume, src:`/api/soundboard?id=${entry.id}&v=${entry.soundVersion}` });
      return json({ ok:true });
    }
    return fail('Unbekannte Aktion', 404);
  });
}
