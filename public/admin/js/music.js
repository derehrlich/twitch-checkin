import { $, api, esc, run, toast } from './core.js';

const labels = { offen: 'Offen', angenommen: 'Angenommen', gespielt: 'Gespielt', abgelehnt: 'Abgelehnt' };
function render(data) {
  $('musicPairState').textContent = data.paired ? 'Verbindungsschlüssel vorhanden' : 'Noch nicht gekoppelt';
  const s = data.current;
  $('musicTrackState').textContent = !s?.connected ? 'Kein aktuelles Signal vom Windows-Helfer' : s.playing ? `Gerade läuft: ${s.title}${s.artist ? ' – ' + s.artist : ''}` : 'Verbunden · Musik pausiert';
  const wishes = Array.isArray(data.wishes) ? data.wishes : [];
  $('musicWishCount').textContent = String(wishes.filter(w => w.status === 'offen').length) + ' offen · ' + wishes.length + ' insgesamt';
  // Keine fremden URLs übernehmen: immer aus der validierten Spotify-ID neu erzeugen.
  const rows = wishes.filter(w => /^[A-Za-z0-9]{22}$/.test(w.id)).map(w =>
    `<tr data-music-id="${esc(w.id)}"><td>${esc(w.name)}</td><td><a href="https://open.spotify.com/track/${esc(w.id)}" target="_blank" rel="noopener noreferrer">Spotify-Titel öffnen</a></td><td>${esc(new Date(w.at).toLocaleString('de-DE'))}</td><td><select data-music-status aria-label="Status für Musikwunsch">${Object.entries(labels).map(([v,label])=>`<option value="${v}"${w.status===v?' selected':''}>${label}</option>`).join('')}</select></td><td><button class="ghost" type="button" data-music-remove>Entfernen</button></td></tr>`).join('');
  $('musicWishes').innerHTML = rows ? `<div style="overflow-x:auto"><table><thead><tr><th>Von</th><th>Titel-Link</th><th>Wann</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="muted">Noch keine Musikwünsche.</p>';
}
export async function loadMusic() { render(await api('GET','music')); }

export function initMusic() {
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
    if(id)render(await api('PUT','music/wish/'+encodeURIComponent(id),{status:select.value}));
  }));
  $('musicWishes').addEventListener('click',run(async(e)=>{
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
