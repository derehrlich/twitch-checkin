// Mobile Live-Regie. Nur die aktive Seite fragt nach; Aktionen werden nie automatisch wiederholt.
import { $, api, esc, toast } from './core.js';

const GROUPS = [
  ['music','🎵','Musik'], ['commands','💬','Commands'], ['mod','🛡️','Moderation'], ['sounds','🎺','Sounds'],
  ['stream','🎬','Stream'], ['poll','📊','Umfragen'], ['giveaway','🎁','Gewinnspiel'], ['tickets','🎟️','Events'],
  ['wheel','🎡','Glücksrad'], ['raids','⚔️','Raids'], ['adventure','🗺️','Adventures'],
];
const PATHS = {stream:['pause','startscreen'], poll:['umfrage'], giveaway:['gewinn'], tickets:['tickets'], wheel:['feier/rad'], raids:['raids'], adventure:['adventure']};
const PREF = 'stadtwache-live-favourites';
let favourite = [];
let coreFresh = false;
try { const stored=JSON.parse(localStorage.getItem(PREF)||'[]'); if(Array.isArray(stored)) favourite=stored.filter(x=>typeof x==='string'); } catch {}
let section = 'music', data = null, extra = {}, ticketId = null, timer = null, active = false, inFlight = false, busy = false, generation = 0, audio = null, lastExtraError = false;
const enc = encodeURIComponent;
const time = t => t ? new Date(t).toLocaleString('de-DE',{dateStyle:'short',timeStyle:'short'}) : '–';
const empty = text => '<p class="live-empty">'+esc(text)+'</p>';
const h = (s) => '<h3>'+esc(s)+'</h3>';
const tile = (title, subtitle, contents = '', cls = '') => '<article class="live-tile '+cls+'"><strong>'+esc(title)+'</strong><span class="live-sub">'+esc(subtitle)+'</span>'+contents+'</article>';
const actions = (...items) => '<div class="live-actions">'+items.join('')+'</div>';
const button = (label, action, id='', cls='', disabled=false, value='') => '<button type="button" class="live-btn '+cls+'" data-live-act="'+esc(action)+'" data-id="'+esc(id)+'" data-value="'+esc(value)+'"'+(disabled?' disabled':'')+'>'+esc(label)+'</button>';
const link = (label, tab) => '<a class="live-btn ghost" href="#'+esc(tab)+'" data-go="'+esc(tab)+'">'+esc(label)+'</a>';
const grid = content => '<div class="live-grid">'+content+'</div>';
const enabled = () => data?.connection.login && data.connection.chat && data.connection.commands;
const wishList = () => data?.music.wishes ?? [];
const pendingWishes = () => wishList().filter(w=>w.status==='offen');
const acceptedWishes = () => wishList().filter(w=>w.status==='angenommen');
const badge = (n) => n ? ' <span class="live-badge">'+n+'</span>' : '';
const favControl = (key) => button(favourite.includes(key)?'★ Favorit':'☆ Anheften','fav',key,'ghost');
const fav = key => favourite.includes(key);
const rule = {link:'Link',word:'Gesperrtes Wort',caps:'Großbuchstaben',repeat:'Wiederholung',emotes:'Emote-Spam',manual:'Manuell'};
const validLogin = name => /^@?[a-zA-Z0-9_]{2,25}$/.test(String(name).trim());

function updateHtml(id, content) {
  const box=$(id);
  if (box.dataset.rendered === content) return;
  // Keine Neuzeichnung mitten in einer Eingabe oder bei einem noch gedrückten Knopf.
  if(box.contains(document.activeElement) && document.activeElement.matches('input,textarea,select')) return;
  box.innerHTML=content; box.dataset.rendered=content;
}
function renderHeader() {
  const c=data.connection, track=data.music.track;
  $('liveConnection').textContent=c.login?'Twitch: '+c.login:'Twitch nicht verbunden';
  $('liveConnection').classList.toggle('live-on',Boolean(c.login));
  $('liveConnection').classList.toggle('live-off',!c.login);
  $('liveSong').textContent=!track?.connected?'Spotify: kein aktuelles Signal':track.playing?(track.title+(track.artist?' · '+track.artist:'')):'Spotify: pausiert';
  $('liveSong').title=$('liveSong').textContent;
  const counts={music:pendingWishes().length,sounds:data.entries.length};
  const secondary=GROUPS.slice(4).find(g=>g[0]===section);
  $('liveMoreLabel').textContent=secondary?'Weitere Bereiche · '+secondary[2]:'Weitere Live-Bereiche (7)';
  // Menü bleibt stabil beim Aktualisieren; nur die Zahl und aktive Auswahl ändern.
  for(const [id] of GROUPS){
    const b=$('liveCategory-'+id); b.setAttribute('aria-pressed',String(section===id)); b.querySelector('.live-count').innerHTML=badge(counts[id]||0);
  }
  $('liveStatus').textContent='Aktualisiert '+new Date().toLocaleTimeString('de-DE')+(lastExtraError?' · Bereich nicht erreichbar':'');
}
function commandCard(c, compact=false) {
  const text=c.trigger.type==='timer'?'Timer · alle '+c.trigger.minutes+' Min.':c.trigger.type==='keyword'?'Stichwort: '+c.trigger.word:c.trigger.word;
  return tile(c.name,text+' · '+(c.enabled?'aktiv':'deaktiviert'),actions(
    button('▶ Auslösen','command',c.id,'primary',!c.enabled||!enabled()),
    ...(compact?[]:[button(c.enabled?'Deaktivieren':'Aktivieren','toggle',c.id,c.enabled?'ghost':'good',false,String(!c.enabled))]),
    favControl('cmd:'+c.id)
  ),c.enabled?'':'dim');
}
function builtinCard(c) {
  return tile(c.label,c.word+(c.needsUser?' · Twitch-Name':''),actions(button('▶ Auslösen','builtin',c.id,'primary',!enabled()),favControl('builtin:'+c.id)));
}
function renderFavourites() {
  const items = data.commands.filter(c=>fav('cmd:'+c.id)).map(c=>commandCard(c,true)).concat(data.builtins.filter(c=>fav('builtin:'+c.id)).map(builtinCard));
  $('liveFavWrap').classList.toggle('hidden',!items.length);
  updateHtml('liveFavourites',items.join(''));
}
function renderMusic() {
  const spotify=data.music.spotify||{};
  const syncStatus=w=>{
    const result=w.spotifySync;
    if(result?.status==='added')return '<p class="live-sync live-on">✓ In Spotify-Playlist bestätigt</p>';
    if(w.status!=='angenommen')return '';
    if(result?.status==='pending')return '<p class="live-sync muted">Spotify-Abgleich läuft …</p>';
    return '<p class="live-sync muted">'+esc(result?.message||(spotify.connected?'Spotify-Abgleich nicht bestätigt':'Spotify-Playlist noch nicht verbunden'))+'</p>'+
      (spotify.connected?button('↻ Spotify erneut prüfen','spotify-sync',w.id,'ghost'):link('Spotify verbinden','musik'));
  };
  const playlist=spotify.connected&&/^[A-Za-z0-9]{22}$/.test(spotify.playlistId||'')?'<a class="live-btn ghost" href="https://open.spotify.com/playlist/'+spotify.playlistId+'" target="_blank" rel="noopener noreferrer">↗ Wunschplaylist öffnen</a>':'';
  const wishCard=w=>{
    if(!/^[A-Za-z0-9]{22}$/.test(w.id))return '';
    const status=w.status;
    return tile(w.name||'Unbekannt','Wunsch vom '+time(w.at)+' · '+(status==='offen'?'Offen':'Angenommen'),
      '<a class="live-btn ghost" href="https://open.spotify.com/track/'+w.id+'" target="_blank" rel="noopener noreferrer">↗ Auf Spotify ansehen</a>'+
      actions(status==='offen'?button('✓ Annehmen','wish',w.id,'good',false,'angenommen'):button('♫ Gespielt','wish',w.id,'good',false,'gespielt'),button('✕ Ablehnen','wish',w.id,'bad',false,'abgelehnt'))+syncStatus(w),
      status==='offen'?'attention':''
    );
  };
  return (!data.music.enabled?'<p class="live-empty">Musikwunsch-Command derzeit deaktiviert. Aktivierung unter Musik-Titelanzeige.</p>':'')+h('Offene Musikwünsche ('+pendingWishes().length+')')+(pendingWishes().length?grid([...pendingWishes()].sort((a,b)=>b.at-a.at).map(wishCard).join('')):empty('Keine offenen Wünsche.'))+
    h('Angenommen ('+acceptedWishes().length+')')+(acceptedWishes().length?grid(acceptedWishes().map(wishCard).join('')):empty('Noch keine angenommenen Wünsche.'))+
    tile('Spotify-Wunschplaylist',spotify.connected?'Verbunden · '+(spotify.playlistName||'Private Playlist'):spotify.configured?'Gespeichert · noch nicht verbunden':'Noch nicht eingerichtet',
      '<p class="muted live-sync">'+(spotify.connected?'Angenommene Wünsche werden automatisch in diese private Playlist übernommen.':'Ohne Verbindung bleibt die Annahme ausschließlich in der Stadtwache.')+' Es wird keine Wiedergabe gestartet.</p>'+actions(playlist,link(spotify.connected?'Spotify-Einstellungen':'Playlist einrichten','musik'))) +
    actions(link('Alle Wünsche & Einstellungen','musik'));
}
function renderCommands(){
  return h('Eigene Commands')+(data.commands.length?grid(data.commands.map(c=>commandCard(c)).join('')):empty('Noch keine eigenen Commands.'))+
    h('Stadtwache-Befehle')+(data.builtins.length?grid(data.builtins.map(builtinCard).join('')):empty('Keine aktivierten Befehle.'))+
    (!enabled()?'<p class="live-empty">Chat oder Commands sind nicht aktiv. Auslösen erst nach Aktivierung.</p>':'')+actions(link('Commands bearbeiten','commands'));
}
function renderMod(){
  const permit=data.builtins.find(c=>c.id==='permit');
  return h('Manuelle Aktionen')+grid(
    tile('Link erlauben','Erlaubnis per Stadtwache-Befehl',actions(button('✓ Freigabe','builtin','permit','good',!permit||!enabled())))+
    tile('Timeout','Echter Timeout, nicht nur Protokoll',actions(button('⏳ Nutzer wählen','timeout','','bad',!data.connection.login)))
  )+h('Letzte Moderationsereignisse')+
    '<p class="muted">'+(data.connection.modTest?'Testmodus: Automatik protokolliert nur.':data.connection.moderation?'Automatische Moderation aktiv.':'Automatische Moderation deaktiviert.')+'</p>'+
    (data.log.length?grid(data.log.map(e=>tile(e.user, time(e.t)+' · '+(rule[e.rule]||e.rule)+' · '+e.action,'<p class="live-message">'+esc(e.text)+'</p>'+actions(button('Timeout …','timeout',e.user,'bad',!data.connection.login),button('Link erlauben','permit-log',e.user,'ghost',!permit||!enabled())))).join('')):empty('Noch keine Moderationsereignisse.'))+actions(link('Moderation einstellen','moderation'));
}
function renderSounds(){
 return h('Einlaufsounds zur Prüfung ('+data.entries.length+')')+
   (data.entries.length?grid(data.entries.map(e=>tile(e.name,e.pending.name+' · '+time(e.pending.at),actions(button('▶ Anhören','listen',e.id,'ghost'),button('✓ Freigeben','entry-approve',e.id,'good'),button('✕ Ablehnen','entry-reject',e.id,'bad'),e.purchaseAt?button('Ablehnen + erstatten','entry-refund',e.id,'bad'):'') ,'attention')).join('')):empty('Keine offenen Einlaufsounds.'))+
   h('Soundboard')+(data.board.length?grid(data.board.map(s=>tile(s.title,'Im Stream abspielen',actions(button('▶ Abspielen','sound',s.id,'primary')))).join('')):empty('Keine aktiven Sounds.'))+actions(link('Einlaufsounds verwalten','einlaufsound'),link('Soundboard verwalten','soundboard'));
}
function renderExtra() {
  if(lastExtraError) return empty('Bereich gerade nicht erreichbar. Erneuter Versuch in fünf Sekunden.');
  if(!(section in PATHS) || PATHS[section].some(p=>!(p in extra))) return empty('Lade Bereich …');
  if(section==='stream'){
    const p=extra.pause, s=extra.startscreen, ps=p.state, ss=s.state;
    const duration=s.config.minutes;
    const countdown=ss.active?(ss.until>Date.now()?'Countdown aktiv · bis '+time(ss.until):'Countdown abgelaufen · Overlay aktiv'):'Ausgeblendet · '+duration+' Min. Vorlauf';
    return h('Overlays steuern')+grid(
      tile('Pause',ps.active?'Aktiv: '+ps.text:'Inaktiv',actions(ps.active?button('▶ Weiter','pause-stop','','good'):button('⏸ Starten','pause-start','','primary'),link('Details','pause')))+
      tile('Startbildschirm (OBS-Overlay)',countdown,actions(button((ss.active?'↻ Neu starten':'▶ Startbildschirm starten')+' ('+duration+' Min)','start-start','','primary'),ss.active?button('+ 5 Minuten','start-extend','','ghost'):'',ss.active?button('■ Beenden','start-stop','','good'):'',link('Details','startscreen'))+'<p class="muted live-sync">Steuert den Countdown im Browser-Overlay. Die OBS-Szene selbst muss in OBS ausgewählt sein.</p>')
    );
  }
  if(section==='poll'){
    const p=extra.umfrage, s=p.state;
    const result=s?.options?.map(o=>tile(o.label,String(o.votes)+' Stimmen')).join('')||'';
    return tile(s?.question||'Keine Umfrage',s?(s.open?'Läuft':'Beendet')+' · '+s.total+' Stimmen':'Jetzt neue Umfrage anlegen',actions(s?.open?button('■ Beenden','poll-end','','good'):button('▶ Neue Umfrage','poll-start','','primary'),s?button('Ausblenden','poll-hide','','ghost'):'',link('Details','umfrage')))+(result?grid(result):'');
  }
  if(section==='giveaway'){
    const d=extra.gewinn, draws=d.draws||[];
    return h('Gewinnspiele')+(draws.length?grid(draws.map(g=>tile(g.name,(g.drawn?'Gezogen':g.window==='offen'?'Teilnahme offen':'Teilnahme geschlossen')+' · '+g.count+' Teilnehmer',
      g.drawn?actions(link('Gewinner ansehen','gewinn')):actions(button(g.window==='offen'?'Schließen':'Öffnen','gw-window',g.id,'primary',false,g.window==='offen'?'close':'open'),button('🎁 Ziehen','gw-draw',g.id,'good',g.window==='offen'||!g.count),link('Details','gewinn')))).join('')):empty('Keine Gewinnspiele.'))+actions(link('Gewinnspiel verwalten','gewinn'));
  }
  if(section==='tickets'){
    const events=extra.tickets.events||[], event=extra['ticket-event'];
    return h('Events und Tickets')+(events.length?grid(events.map(e=>tile(e.name,e.when+' · '+e.taken+'/'+e.seats+' Plätze · '+e.waiting+' Warteliste',actions(button(ticketId===e.id?'✓ Ausgewählt':'Teilnehmer','ticket-select',e.id,'primary'),link('Details','tickets')))).join('')):empty('Keine Events.'))+
      (event&&event.event.id===ticketId?h('Teilnehmer: '+event.event.name)+grid(event.entries.filter(e=>['ticket','attended','noshow','waitlist','offered'].includes(e.status)).map(e=>tile(e.name,e.status==='waitlist'?'Warteliste':e.status==='offered'?'Angebot offen':e.status==='attended'?'Anwesend':e.status==='noshow'?'Nicht erschienen':'Ticket',e.status==='ticket'?actions(button('✓ Anwesend','attendance',e.userId,'good',false,'attended'),button('✕ Nicht da','attendance',e.userId,'bad',false,'noshow')):'')).join('')):'');
  }
  if(section==='wheel'){
    const r=extra['feier/rad']; return h('Glücksrad')+grid(r.wheels.map(w=>tile(w.name,w.segments.length+' Felder'+(r.state.wheelId===w.id?' · ausgewählt':''),actions(button('Auswählen','wheel-select',w.id,'ghost',r.state.wheelId===w.id),r.state.wheelId===w.id?button(r.state.show?'Ausblenden':'Einblenden','wheel-show',w.id,'ghost',false,String(!r.state.show)):'',r.state.wheelId===w.id?button('🎡 Drehen','wheel-spin',w.id,'primary',!r.state.show):''))).join(''))+actions(link('Glücksrad bearbeiten','rad'));
  }
  if(section==='raids'){
    const r=[...extra.raids].filter(a=>a.last).sort((a,b)=>new Date(b.last)-new Date(a.last)).slice(0,12);
    return h('Letzte Raids')+(r.length?grid(r.map(a=>tile(a.name,time(a.last)+' · '+a.count+' Raids gesamt',actions(button('Shoutout …','raid-so',a.name,'primary',!data.builtins.some(c=>c.id==='so')||!enabled())))).join('')):empty('Noch keine Raids.'))+actions(link('Raid-Verlauf','raids'));
  }
  if(section==='adventure'){
    const a=extra.adventure, entries=a.entries.filter(e=>e.status==='offen');
    return h('Offene Adventures ('+entries.length+')')+grid(entries.map(e=>tile(e.title,e.name+' · '+e.source,e.link?'<p class="live-message">'+esc(e.link)+'</p>':'')).join(''))+
      actions(button('🎡 Offene aufs Glücksrad','adv-wheel','','primary',entries.length<2),link('Einreichungen verwalten','adventure'));
  }
  return '';
}
function render(){
  if(!active||!data)return;
  renderHeader(); renderFavourites();
  const functions={music:renderMusic,commands:renderCommands,mod:renderMod,sounds:renderSounds};
  updateHtml('liveContent',(functions[section]||renderExtra)());
}
function plan(){clearTimeout(timer); if(active&&!document.hidden) timer=setTimeout(refresh,5000);}
function isVisible(){ return active && !$('app').classList.contains('hidden') && !document.hidden; }
async function refresh(){
  clearTimeout(timer);
  if(!isVisible())return;
  if(inFlight||busy){plan();return;}
  inFlight=true; const v=generation, group=section;
  try{
    const core=await api('GET','live');
    if(!isVisible()||v!==generation)return;
    data=core; coreFresh=true; $('liveContent').classList.remove('live-stale'); render();
    const paths=PATHS[group]||[];
    if(paths.length){
      try{
        const values=await Promise.all(paths.map(p=>api('GET',p)));
        if(!isVisible()||v!==generation)return;
        extra=Object.fromEntries(paths.map((p,i)=>[p,values[i]]));
        if(group==='tickets'&&ticketId) {
          const id=ticketId, event=await api('GET','tickets/'+enc(id));
          if(!isVisible()||v!==generation||id!==ticketId)return;
          extra['ticket-event']=event;
        }
        lastExtraError=false;
      }catch(e){if(v!==generation)return;lastExtraError=true;}
      render();
    }
  }catch(e){if(isVisible()&&v===generation){coreFresh=false;$('liveStatus').textContent='Verbindung unterbrochen · erneuter Versuch'; $('liveContent').classList.add('live-stale');}}
  finally{inFlight=false; if(active){if(isVisible()&&v!==generation) refresh();else plan();}}
}
function switchSection(name){
  if(!GROUPS.some(g=>g[0]===name))return;
  section=name; generation++;extra={};lastExtraError=false;
  render(); if(!inFlight)refresh();
}
async function request(method,path,body){return api(method,path,body);}
function askLogin(initial=''){
  const value=prompt('Twitch-Login (nicht den Anzeigenamen):',initial);
  if(value===null)return null;
  if(!validLogin(value)){toast('Bitte einen gültigen Twitch-Namen eingeben.',true);return null;}
  return value.trim();
}
function minutes(question,defaultValue,max=240){
  const n=prompt(question,String(defaultValue)); if(n===null)return null;
  if(!/^\d+$/.test(n)||Number(n)<1||Number(n)>max){toast('Bitte 1 bis '+max+' Minuten eingeben.',true);return null;}
  return Number(n);
}
async function act(button){
  if(busy||!isVisible()||button.disabled)return;
  if(!coreFresh && button.dataset.liveAct!=='fav'){toast('Live-Daten nicht aktuell. Bitte kurz auf die nächste Aktualisierung warten.',true);return;}
  const {liveAct:kind,id,value}=button.dataset;
  if(kind==='fav'){
    favourite=fav(id)?favourite.filter(x=>x!==id):[...favourite,id];
    try{localStorage.setItem(PREF,JSON.stringify(favourite));}catch{}
    render();return;
  }
  if(kind==='ticket-select'){ticketId=id;switchSection('tickets');return;}
  busy=true; generation++; clearTimeout(timer);
  $('livePanel').classList.add('live-busy');
  try{
    switch(kind){
      case 'wish': {
        const w=wishList().find(x=>x.id===id); if(!w)return;
        const result=await request('PUT','music/wish/'+enc(id),{status:value,expected:w.status});
        if(value==='angenommen'){
          const sync=result.wishes.find(x=>x.id===id)?.spotifySync;
          toast(sync?.status==='added'?'Angenommen · in Spotify bestätigt ✓':'Angenommen · '+(sync?.message||'Spotify-Abgleich noch offen'),sync?.status==='failed'||sync?.status==='unknown');
          return;
        }
        break;
      }
      case 'spotify-sync': {
        const result=await request('POST','spotify/sync/'+enc(id),{});
        toast(result.status==='added'?'In Spotify bestätigt ✓':result.message||'Spotify-Abgleich noch offen',result.status!=='added');return;
      }
      case 'toggle': await request('PUT','commands/'+enc(id),{enabled:value==='true'});break;
      case 'command': {
        const c=data.commands.find(x=>x.id===id);if(!c)return;
        const args=c.needsArgs?prompt('Text für '+c.name+':',''):'';
        if(args===null)return;
        await request('POST','live/command',{id,args});break;
      }
      case 'permit-log':
      case 'raid-so':
      case 'builtin': {
        const key=kind==='permit-log'?'permit':kind==='raid-so'?'so':id;
        const c=data.builtins.find(x=>x.id===key);if(!c)return;
        const login=c.needsUser?askLogin(kind==='builtin'?'':id):'';
        if(login===null)return;
        await request('POST','live/builtin',{id:key,login});break;
      }
      case 'timeout': {
        const login=askLogin(id);if(login===null)return;
        const seconds=prompt('Timeout in Sekunden: 30, 60, 300 oder 600','60');
        if(seconds===null)return;
        if(!['30','60','300','600'].includes(seconds)){toast('Bitte eine der vier Dauern wählen.',true);return;}
        if(!confirm('@'+login.replace(/^@/,'')+' wirklich '+seconds+' Sekunden stummschalten? Das ist eine echte Twitch-Moderationsaktion.'))return;
        const result=await request('POST','live/timeout',{login,seconds:Number(seconds),confirm:true});
        if(result.logged===false){toast('Timeout ausgeführt. Protokoll konnte nicht gespeichert werden.',true);return;}break;
      }
      case 'listen': {
        const f=await request('GET','entrysound/'+enc(id)+'/pending');
        if(audio)audio.pause();audio=new Audio('data:'+f.type+';base64,'+f.data); await audio.play();toast('Vorschau nur auf deinem Gerät');return;
      }
      case 'entry-approve': {
        const e=data.entries.find(x=>x.id===id);if(!e)return;
        if(!confirm('Einlaufsound von '+e.name+' freigeben?'))return;
        await request('POST','entrysound/'+enc(id)+'/approve',{expectedAt:e.pending.at});break;
      }
      case 'entry-reject': case 'entry-refund': {
        const e=data.entries.find(x=>x.id===id);if(!e)return;
        const reason=prompt('Ablehnungsgrund (wird ggf. im Chat genannt):','');if(reason===null)return;
        const refund=kind==='entry-refund';
        if(refund&&!confirm('Kauf ablehnen und Kanalpunkte erstatten?'))return;
        await request('POST','entrysound/'+enc(id)+'/reject',{reason,refund,expectedAt:e.pending.at});break;
      }
      case 'sound': await request('POST','live/sound',{id});break;
      case 'pause-start': {
        const m=minutes('Pause in Minuten:',5);if(m===null)return;
        const text=prompt('Pausentext (leer = Standard)','');if(text===null)return;
        await request('POST','pause/start',{minutes:m,text});break;
      }
      case 'pause-stop': await request('POST','pause/stop',{});break;
      case 'start-start': {
        if(extra.startscreen?.state.active&&!confirm('Start-Countdown wirklich neu beginnen?'))return;
        extra.startscreen=await request('POST','startscreen/start',{});
        render();toast('Startbildschirm-Overlay läuft ✓');return;
      }
      case 'start-extend': extra.startscreen=await request('POST','startscreen/extend',{minutes:5});render();break;
      case 'start-stop': extra.startscreen=await request('POST','startscreen/stop',{});render();break;
      case 'poll-start': {
        const question=prompt('Frage der Umfrage:','');if(!question?.trim())return;
        const options=prompt('Antworten, mit | trennen:','Ja | Nein');if(options===null)return;
        const parsed=options.split('|').map(s=>s.trim()).filter(Boolean);if(parsed.length<2){toast('Mindestens zwei Antworten angeben.',true);return;}
        const m=minutes('Dauer in Minuten:',3,60);if(m===null)return;
        await request('POST','umfrage/start',{question,options:parsed,minutes:m});break;
      }
      case 'poll-end': if(!confirm('Umfrage beenden?'))return;await request('POST','umfrage/end',{});break;
      case 'poll-hide': if(!confirm('Umfrage ausblenden? Eine laufende Umfrage wird verworfen.'))return;await request('POST','umfrage/hide',{});break;
      case 'gw-window': if(!confirm('Teilnahme '+(value==='open'?'öffnen':'schließen')+'?'))return;await request('POST','gewinn/'+enc(id)+'/window',{action:value});break;
      case 'gw-draw': if(!confirm('Gewinner jetzt verbindlich ziehen?'))return;await request('POST','gewinn/'+enc(id)+'/draw',{confirm:true});break;
      case 'attendance': {
        if(!ticketId||!confirm(value==='attended'?'Anwesenheit bestätigen?':'Als nicht erschienen markieren? Je nach Event-Regel werden Kanalpunkte erstattet.'))return;
        await request('POST','tickets/'+enc(ticketId)+'/attendance',{userId:id,status:value});break;
      }
      case 'wheel-select': await request('PUT','feier/rad/state',{wheelId:id});break;
      case 'wheel-show': await request('PUT','feier/rad/state',{show:value==='true'});break;
      case 'wheel-spin': if(!confirm('Das ausgewählte Glücksrad jetzt drehen?'))return;await request('POST','feier/rad/spin',{});break;
      case 'adv-wheel': {
        const name=prompt('Name für ein neues Glücksrad:','Adventures');if(name===null)return;
        if(!confirm('Alle offenen Adventures in ein neues Glücksrad übernehmen?'))return;
        await request('POST','adventure/to-wheel',{name});break;
      }
      default:return;
    }
    toast('Erledigt ✓');
  }catch(error){if(error.message!=='Nicht angemeldet')toast(error.message,true);}
  finally{busy=false;$('livePanel').classList.remove('live-busy'); if(active)refresh();}
}
export function stopLive(){
  active=false;generation++;clearTimeout(timer);$('liveMore').open=false;
  if(audio){audio.pause();audio=null;}
  data=null;extra={};ticketId=null;coreFresh=false;$('liveFavWrap').classList.add('hidden');
  for(const id of ['liveFavourites','liveContent']){$(id).innerHTML='';delete $(id).dataset.rendered;}
  $('liveSong').textContent='';$('liveConnection').textContent='';$('liveStatus').textContent='Lädt …';
}
function startLive(){
  if(active)return;active=true;generation++;section='music';lastExtraError=false;refresh();
}
export function initLive(){
  const categories=groups=>groups.map(([id,icon,label])=>'<button type="button" class="live-category" id="liveCategory-'+id+'" data-live-group="'+id+'" aria-pressed="false"><span aria-hidden="true">'+icon+'</span><b>'+label+'</b><span class="live-count"></span></button>').join('');
  $('liveCategories').innerHTML=categories(GROUPS.slice(0,4));
  $('liveMoreCategories').innerHTML=categories(GROUPS.slice(4));
  $('liveBackOverview').addEventListener('click',()=>{switchSection('music');$('liveMore').open=false;scrollTo({top:0,behavior:'smooth'});});
  $('livePanel').addEventListener('click',e=>{
    const group=e.target.closest('[data-live-group]');if(group){switchSection(group.dataset.liveGroup);$('liveMore').open=false;return;}
    const b=e.target.closest('button[data-live-act]');if(b)act(b);
  });
  document.addEventListener('admin:tab',e=>{if(e.detail==='live'&&!$('app').classList.contains('hidden'))startLive();else stopLive();});
  document.addEventListener('admin:ready',()=>{if(location.hash==='#live')startLive();});
  document.addEventListener('admin:loggedout',stopLive);
  document.addEventListener('visibilitychange',()=>{generation++;clearTimeout(timer);if(isVisible()&&!inFlight)refresh();});
}
