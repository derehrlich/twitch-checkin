import { $, api, esc, run, toast } from './core.js';

const labels = { offen: 'Offen', angenommen: 'Angenommen', gespielt: 'Gespielt', abgelehnt: 'Abgelehnt' };
function syncLabel(w, spotify={}) {
  const x=w.spotifySync;
  if(x?.status==='added')return '<small class="muted">✓ In Spotify</small>';
  if(w.status!=='angenommen')return '';
  if(x?.status==='pending')return '<small class="muted">Spotify-Abgleich läuft …</small>';
  return '<small class="muted">'+esc(x?.message||(spotify.connected?'Noch nicht in Spotify bestätigt':'Spotify-Playlist noch nicht verbunden'))+'</small>'+(spotify.connected?'<button type="button" class="ghost" data-spotify-sync>In Playlist übernehmen / prüfen</button>':'');
}
function render(data) {
  $('musicPairState').textContent = data.paired ? 'Verbindungsschlüssel vorhanden' : 'Noch nicht gekoppelt';
  const s = data.current;
  $('musicTrackState').textContent = !s?.connected ? 'Kein aktuelles Signal vom Windows-Helfer' : s.playing ? `Gerade läuft: ${s.title}${s.artist ? ' – ' + s.artist : ''}` : 'Verbunden · Musik pausiert';
  const wishes = Array.isArray(data.wishes) ? data.wishes : [];
  $('musicWishCount').textContent = String(wishes.filter(w => w.status === 'offen').length) + ' offen · ' + wishes.length + ' insgesamt';
  // Keine fremden URLs übernehmen: immer aus der validierten Spotify-ID neu erzeugen.
  const rows = wishes.filter(w => /^[A-Za-z0-9]{22}$/.test(w.id)).map(w =>
    `<tr data-music-id="${esc(w.id)}"><td>${esc(w.name)}</td><td><a href="https://open.spotify.com/track/${esc(w.id)}" target="_blank" rel="noopener noreferrer">Spotify-Titel öffnen</a></td><td>${esc(new Date(w.at).toLocaleString('de-DE'))}</td><td><select data-music-status data-previous="${esc(w.status)}" aria-label="Status für Musikwunsch">${Object.entries(labels).map(([v,label])=>`<option value="${v}"${w.status===v?' selected':''}>${label}</option>`).join('')}</select></td><td>${syncLabel(w,data.spotify)}<button class="ghost" type="button" data-music-remove>Entfernen</button></td></tr>`).join('');
  $('musicWishes').innerHTML = rows ? `<div style="overflow-x:auto"><table><thead><tr><th>Von</th><th>Titel-Link</th><th>Wann</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="muted">Noch keine Musikwünsche.</p>';
}
function renderSpotify(s) {
  $('spotifyClient').value=s.clientId;
  $('spotifyPlaylist').value=s.playlistId;
  $('spotifyRedirect').textContent=s.redirect||'HTTPS-Adresse fehlt';
  $('spotifyStatus').textContent=s.connected?'Verbunden · '+(s.playlistName||'private Playlist'):s.configured?'Gespeichert · noch nicht verbunden':'Noch nicht eingerichtet';
  $('spotifyConnect').disabled=!s.configured||!s.redirect;
  $('spotifyDisconnect').disabled=!s.connected;
}
export async function loadMusic() { const [music,spotify]=await Promise.all([api('GET','music'),api('GET','spotify')]);render(music);renderSpotify(spotify); }

export function initMusic() {
  const outcome=new URLSearchParams(location.search).get('spotify');
  if(outcome){toast(outcome==='ok'?'Spotify verbunden ✓':'Spotify-Kopplung nicht geändert. App, Redirect-Adresse und Rechte prüfen.',outcome!=='ok');const u=new URL(location.href);u.searchParams.delete('spotify');history.replaceState(null,'',u.pathname+u.search+u.hash);}
  $('spotifyRedirectCopy').addEventListener('click',run(async()=>{await navigator.clipboard.writeText($('spotifyRedirect').textContent);toast('Kopiert ✓');}));
  $('spotifySave').addEventListener('click',run(async()=>{
    renderSpotify(await api('PUT','spotify/config',{clientId:$('spotifyClient').value,playlistId:$('spotifyPlaylist').value}));toast('Gespeichert ✓');
  }));
  $('spotifyConnect').addEventListener('click',run(async()=>{
    const r=await api('POST','spotify/connect',{});
    if(!r.url?.startsWith('https://accounts.spotify.com/authorize?'))throw new Error('Ungültige Spotify-Adresse');
    location.href=r.url;
  }));
  $('spotifyDisconnect').addEventListener('click',run(async()=>{
    if(!confirm('Spotify-Verbindung trennen? Bereits hinzugefügte Titel bleiben in der Playlist.'))return;
    renderSpotify(await api('POST','spotify/disconnect',{}));await loadMusic();toast('Spotify getrennt');
  }));
  $('musicRefresh').addEventListener('click',run(loadMusic));
  $('musicPairCreate').addEventListener('click',run(async()=>{
    if(!confirm('Einen neuen Schlüssel erstellen? Ein bisheriger Schlüssel wird ungültig.')) return;
    const r=await api('POST','music/pair',{});
    $('musicToken').value=r.token;
    $('musicTokenBox').classList.remove('hidden');
    await loadMusic();
    toast('Schlüssel erstellt · nur jetzt sichtbar');
  }));
  $('musicTokenCopy').addEventListener('click',run(async()=>{
    if(!$('musicToken').value)return;
    await navigator.clipboard.writeText($('musicToken').value);
    toast('Schlüssel kopiert');
  }));
  $('musicTokenHide').addEventListener('click',()=>{$('musicToken').value='';$('musicTokenBox').classList.add('hidden');});
  $('musicPairRevoke').addEventListener('click',run(async()=>{
    if(!confirm('Verbindung zum Windows-Helfer widerrufen?'))return;
    render(await api('DELETE','music/pair',{}));
    $('musicToken').value='';$('musicTokenBox').classList.add('hidden');
    toast('Kopplung widerrufen');
  }));
  $('musicWishes').addEventListener('change',run(async(e)=>{
    const select=e.target.closest('[data-music-status]');
    const id=select?.closest('[data-music-id]')?.dataset.musicId;
    if(id){
      select.disabled=true;
      try{
        const next=await api('PUT','music/wish/'+encodeURIComponent(id),{status:select.value,expected:select.dataset.previous});
        render(next);
        if(select.value==='angenommen'){
          const sync=next.wishes.find(w=>w.id===id)?.spotifySync;
          toast(sync?.status==='added'?'Angenommen · in Spotify bestätigt ✓':'Angenommen · '+(sync?.message||'Spotify-Abgleich noch offen'),sync?.status==='failed'||sync?.status==='unknown');
        }
      }catch(e){await loadMusic();throw e;}finally{select.disabled=false;}
    }
  }));
  $('musicWishes').addEventListener('click',run(async(e)=>{
    const sync=e.target.closest('[data-spotify-sync]');
    if(sync){const id=sync.closest('[data-music-id]')?.dataset.musicId;if(!id)return;sync.disabled=true;try{const r=await api('POST','spotify/sync/'+encodeURIComponent(id),{});await loadMusic();toast(r.status==='added'?'In Spotify bestätigt ✓':r.message||'Spotify noch nicht verbunden',r.status!=='added');}finally{sync.disabled=false;}return;}
    const button=e.target.closest('[data-music-remove]');
    const id=button?.closest('[data-music-id]')?.dataset.musicId;
    if(id&&confirm('Diesen Musikwunsch entfernen?'))render(await api('DELETE','music/wish/'+encodeURIComponent(id),{}));
  }));
  document.addEventListener('admin:tab',e=>{
    if(e.detail==='musik') loadMusic().catch(()=>{});
    else {$('musicToken').value='';$('musicTokenBox').classList.add('hidden');}
  });
  document.addEventListener('admin:loggedout',()=>{$('musicToken').value='';$('musicTokenBox').classList.add('hidden');});
}
