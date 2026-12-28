// Optional private Spotify playlist sync. No playback, downloads, user history or app secret.
import crypto from 'node:crypto';
import { db } from '../kern/store.mjs';
import { safeEqual } from '../kern/http.mjs';
import { siteUrl } from '../kern/twitch.mjs';
import { listWishes, setWishStatus, removeWish } from './music.mjs';

const CONFIG='spotify-private/config', TOKEN='spotify-private/token', PENDING='spotify-private/oauth';
const ID=/^[A-Za-z0-9]{22}$/, CLIENT=/^[a-f0-9]{32}$/i;
const SCOPES=['playlist-read-private','playlist-modify-private'];
const SCOPE=SCOPES.join(' ');
const TOKEN_URL='https://accounts.spotify.com/api/token';
const SYNC_TIMEOUT=20000;
const hash=v=>crypto.createHash('sha256').update(v).digest();
const key=()=>hash('stadtwache-spotify-v1:'+(process.env.SESSION_SECRET||process.env.ADMIN_PASSWORD||''));
function seal(data){
  const iv=crypto.randomBytes(12), cipher=crypto.createCipheriv('aes-256-gcm',key(),iv);
  const bytes=Buffer.concat([cipher.update(JSON.stringify(data),'utf8'),cipher.final()]);
  return {iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:bytes.toString('base64')};
}
function unseal(rec){
  if(!rec)return null;
  try {const d=crypto.createDecipheriv('aes-256-gcm',key(),Buffer.from(rec.iv,'base64'));
    d.setAuthTag(Buffer.from(rec.tag,'base64'));
    return JSON.parse(Buffer.concat([d.update(Buffer.from(rec.data,'base64')),d.final()]));}
  catch{return null}
}
const token=async()=>unseal(await db.get(TOKEN));
let tail=Promise.resolve();
const serial=fn=>{const p=tail.then(fn,fn);tail=p.catch(()=>{});return p;};
const syncKey=(playlist,id)=>'spotify-private/sync/'+playlist+'/'+id;
const err=(code,message)=>Object.assign(new Error(message),{code});
const validConfig=c=>Boolean(c&&CLIENT.test(c.clientId)&&ID.test(c.playlistId));
export function callbackUrl(req){
  const u=new URL(siteUrl(req)+'/api/admin/spotify/callback');
  if(u.username||u.password||u.search||u.hash)throw err('redirect','Ungültige Callback-Adresse.');
  if(u.protocol!=='https:'&&!(u.protocol==='http:'&&['127.0.0.1','[::1]'].includes(u.hostname)))throw err('redirect','Spotify benötigt eine HTTPS-Adresse (oder eine explizite Loopback-Adresse).');
  return u.href;
}
async function request(url,init={},deadline=Date.now()+8000){
  let r;
  const left=Math.min(8000,deadline-Date.now());
  if(left<=0)throw err('unknown','Zeitlimit für Spotify-Abgleich erreicht. Ergebnis erneut prüfen.');
  try{r=await fetch(url,{...init,signal:AbortSignal.timeout(left),redirect:'error'});}
  catch{throw err('unknown','Spotify ist gerade nicht erreichbar. Ergebnis vor einem erneuten Versuch prüfen.');}
  if(!r.ok){
    if(r.status===401)throw err('auth','Spotify-Verbindung erneuern.');
    if(r.status===403)throw err('permission','Spotify verweigert den Zugriff. Premium, App-Zugriff und Playlist-Berechtigung prüfen.');
    if(r.status===429)throw err('limit','Spotify-Limit erreicht. Später erneut versuchen.');
    if(r.status===404)throw err('missing','Playlist oder Titel nicht gefunden.');
    if(r.status>=500)throw err('unknown','Spotify-Serverfehler. Ergebnis vor einem erneuten Versuch prüfen.');
    throw err('bad','Spotify konnte die Anfrage nicht verarbeiten.');
  }
  try{return await r.json();}catch{throw err('unknown','Spotify lieferte keine auswertbare Antwort.');}
}
const oauth=(body,deadline)=>request(TOKEN_URL,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams(body)},deadline);
const api=(path,access,init={},deadline)=>request('https://api.spotify.com/v1/'+path,{...init,headers:{authorization:'Bearer '+access,...(init.body?{'content-type':'application/json'}:{})}},deadline);

function validToken(data,old=null){
  const scope=String(data.scope??old?.scope??'').split(/\s+/);
  const refresh=data.refresh_token??old?.refresh_token;
  if(typeof data.access_token!=='string'||!data.access_token||typeof refresh!=='string'||!refresh||!SCOPES.every(s=>scope.includes(s))||!Number.isFinite(Number(data.expires_in))||Number(data.expires_in)<=0)throw err('auth','Spotify hat die benötigten Playlist-Rechte nicht erteilt.');
  return {access_token:data.access_token,refresh_token:refresh,scope:scope.join(' '),expires_at:Date.now()+Number(data.expires_in)*1000};
}
async function access(c,deadline){
  let t=await token();
  if(!t||t.clientId!==c.clientId||t.playlistId!==c.playlistId)throw err('auth','Spotify noch nicht verbunden.');
  if(Date.now()>t.expires_at-30000){
    const fresh=await oauth({grant_type:'refresh_token',refresh_token:t.refresh_token,client_id:c.clientId},deadline);
    t={...t,...validToken(fresh,t)};
    await db.set(TOKEN,seal(t));
  }
  return t;
}
export async function spotifyInfo(req){
  const c=await db.get(CONFIG), t=await token();
  let redirect='';try{redirect=callbackUrl(req)}catch{}
  return {configured:validConfig(c),connected:Boolean(validConfig(c)&&t?.clientId===c.clientId&&t?.playlistId===c.playlistId),
    clientId:c?.clientId??'',playlistId:c?.playlistId??'',playlistName:t?.playlistName??'',redirect};
}
// Nur den für die Regie relevanten Status, keine OAuth-Konfiguration oder Tokens.
export async function playlistInfo(req){
  const {configured,connected,playlistId,playlistName}=await spotifyInfo(req);
  return {configured,connected,playlistId,playlistName};
}
export async function configureSpotify(req,{clientId,playlistId}){
  return serial(async()=>{
    clientId=String(clientId??'').trim();
    playlistId=String(playlistId??'').trim();
    if(playlistId.startsWith('https://open.spotify.com/')){
      const u=new URL(playlistId);playlistId=/^\/(?:intl-[a-z]{2}(?:-[a-z]{2})?\/)?playlist\/([A-Za-z0-9]{22})\/?$/i.exec(u.pathname)?.[1]??'';
    }
    const c={clientId,playlistId};
    if(!validConfig(c))throw err('bad','Bitte gültige Client-ID und Spotify-Playlist-ID angeben.');
    callbackUrl(req);
    const old=await db.get(CONFIG);
    if(old?.clientId!==clientId||old?.playlistId!==playlistId){
      await db.delete(TOKEN);await db.delete(PENDING);
    }
    await db.set(CONFIG,c);return spotifyInfo(req);
  });
}
export async function beginSpotify(req){
  return serial(async()=>{
    const c=await db.get(CONFIG);
    if(!validConfig(c))throw err('bad','Bitte zuerst die Spotify-Kopplung speichern.');
    const redirect=callbackUrl(req),state=crypto.randomBytes(32).toString('hex'),verifier=crypto.randomBytes(48).toString('base64url');
    await db.set(PENDING,seal({state,verifier,redirect,created:Date.now(),clientId:c.clientId,playlistId:c.playlistId}));
    const u=new URL('https://accounts.spotify.com/authorize');
    u.search=new URLSearchParams({response_type:'code',client_id:c.clientId,scope:SCOPE,redirect_uri:redirect,state,code_challenge_method:'S256',code_challenge:hash(verifier).toString('base64url')});
    return u.href;
  });
}
export async function completeSpotify(req){
  return serial(async()=>{
    const q=new URL(req.url).searchParams,p=unseal(await db.get(PENDING)),c=await db.get(CONFIG);
    if(!p||!validConfig(c)||Date.now()<p.created||Date.now()-p.created>600000||!q.get('state')||!safeEqual(p.state,q.get('state'))||p.clientId!==c.clientId||p.playlistId!==c.playlistId||p.redirect!==callbackUrl(req))throw err('auth','Anmeldung abgelaufen oder ungültig.');
    await db.delete(PENDING); // einmalig und vor dem Austausch verbraucht
    if(q.has('error')||!q.get('code'))throw err('auth','Spotify-Freigabe wurde nicht erteilt.');
    const t=validToken(await oauth({grant_type:'authorization_code',code:q.get('code'),redirect_uri:p.redirect,client_id:c.clientId,code_verifier:p.verifier}));
    const [me,playlist]=await Promise.all([api('me',t.access_token),api('playlists/'+c.playlistId+'?fields=id,name,owner(id),public',t.access_token)]);
    if(!me.id||playlist.owner?.id!==me.id||playlist.id!==c.playlistId||playlist.public!==false)throw err('permission','Bitte eine eigene private Playlist auswählen.');
    await db.set(TOKEN,seal({...t,clientId:c.clientId,playlistId:c.playlistId,ownerId:me.id,playlistName:String(playlist.name??'').slice(0,100)}));
    return true;
  });
}
export async function disconnectSpotify(){
  return serial(async()=>{await db.delete(TOKEN);await db.delete(PENDING);});
}
export async function decorateWishes(wishes=[]) {
  const c=await db.get(CONFIG);
  if(!validConfig(c))return wishes;
  return Promise.all(wishes.map(async w=>{
    const stored=await db.get(syncKey(c.playlistId,w.id));
    const spotifySync=stored?.status==='pending'&&Date.now()-stored.at>SYNC_TIMEOUT+5000
      ?{status:'unknown',message:'Letzter Abgleich wurde nicht bestätigt. Bitte erneut prüfen.',at:stored.at}:stored??null;
    return {...w,spotifySync};
  }));
}
async function contains(c,accessToken,id,deadline){
  for(let offset=0;offset<10000;offset+=50){
    const page=await api('playlists/'+c.playlistId+'/items?limit=50&offset='+offset,accessToken,{},deadline);
    if(!Array.isArray(page.items)||!Object.hasOwn(page,'next')||(page.next!==null&&typeof page.next!=='string'))throw err('unknown','Playlist konnte nicht verifiziert werden.');
    if(page.items.some(x=>(x.item??x.track)?.uri==='spotify:track:'+id))return true;
    if(page.next===null){
      if(Number.isFinite(page.total)&&page.total>offset+page.items.length)throw err('unknown','Playlist-Abfrage unvollständig.');
      return false;
    }
    if(!page.items.length)throw err('unknown','Playlist-Abfrage unvollständig.');
  }
  throw err('unknown','Playlist ist zu groß für eine sichere Duplikatprüfung.');
}
// Nur angenommene einzelne Wünsche, keine Abruf-/Play-Automatik. Vor jedem POST eine
// Duplikatprüfung und danach Readback. Statusänderung, Sync und Trennen sind serialisiert,
// damit ein abgelehnter Wunsch und eine parallele Annahme sich nicht gegenseitig überholen.
async function syncAccepted(id,{retry=false}={}){
  if(!ID.test(String(id)))throw err('bad','Ungültiger Wunsch.');
  const w=(await listWishes()).find(x=>x.id===id);
  if(!w||w.status!=='angenommen')throw err('bad','Nur angenommene Wünsche können hinzugefügt werden.');
  const c=await db.get(CONFIG);
  if(!validConfig(c))return {status:'not-configured'};
  const k=syncKey(c.playlistId,id),old=await db.get(k);
  if(!retry&&['added','unknown','pending'].includes(old?.status))return old;
  const deadline=Date.now()+SYNC_TIMEOUT;
  let result;
  await db.set(k,{status:'pending',at:Date.now()});
  try{
    const t=await access(c,deadline), a=t.access_token;
    // Eine zwischenzeitlich veröffentlichte oder fremde Playlist darf nie beschrieben werden.
    const playlist=await api('playlists/'+c.playlistId+'?fields=id,owner(id),public',a,{},deadline);
    if(!t.ownerId||playlist.id!==c.playlistId||playlist.owner?.id!==t.ownerId||playlist.public!==false)
      throw err('permission','Die gespeicherte Playlist ist nicht mehr deine eigene private Playlist.');
    if(!await contains(c,a,id,deadline)){
      const res=await api('playlists/'+c.playlistId+'/items',a,{method:'POST',body:JSON.stringify({uris:['spotify:track:'+id]})},deadline);
      if(!res.snapshot_id)throw err('unknown','Spotify bestätigte das Hinzufügen nicht eindeutig.');
      if(!await contains(c,a,id,deadline))throw err('unknown','Hinzufügen wurde gemeldet, der Titel aber noch nicht zurückgelesen.');
    }
    result={status:'added',at:Date.now()};
  }catch(e){result={status:e.code==='unknown'?'unknown':'failed',message:e.code?e.message:'Spotify-Abgleich fehlgeschlagen.',at:Date.now()};}
  await db.set(k,result);
  return result;
}
export async function syncApprovedWish(id,options={}){
  return serial(()=>syncAccepted(id,options));
}
export async function updateWishForSpotify(id,status,expected){
  return serial(async()=>{
    if(!await setWishStatus(id,status,expected))return false;
    // Annahme ist gespeichert, auch wenn Spotify unerreichbar ist. Kein Rollback.
    if(status==='angenommen'){
      try{await syncAccepted(id);}catch{ /* Wunschergebnis bleibt lokal gespeichert; Sync kann erneut geprüft werden. */ }
    }
    return true;
  });
}
export async function removeWishForSpotify(id){
  // Entfernen aus der lokalen Liste löscht nie einen bereits zur Playlist hinzugefügten Track.
  return serial(()=>removeWish(id));
}
