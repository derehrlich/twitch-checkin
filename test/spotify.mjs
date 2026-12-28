import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.LOCAL_STORE_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'stadtwache-spotify-test-'));
process.env.ADMIN_PASSWORD='test-only-password';
process.env.SITE_URL='https://wache.example.test';
const {db}=await import('../netlify/lib/kern/store.mjs');
const {makeSession}=await import('../netlify/lib/kern/http.mjs');
const {wishReply}=await import('../netlify/lib/chat/music.mjs');
const {DEFAULTS}=await import('../netlify/lib/kern/settings.mjs');
const {default:admin}=await import('../netlify/functions/admin.mjs');
const P='A'.repeat(22),T='B'.repeat(22),T2='C'.repeat(22),T3='D'.repeat(22),T4='E'.repeat(22),T5='F'.repeat(22),T6='G'.repeat(22),T7='H'.repeat(22),CLIENT='a'.repeat(32);
const cookie='session='+makeSession();
const call=(method,endpoint,body,authed=true)=>admin(new Request(process.env.SITE_URL+'/api/admin/'+endpoint,{method,headers:{...(authed?{cookie}:{}),...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})}));
const j=async(...args)=>{const r=await call(...args);assert.ok(r.ok,await r.clone().text());return r.json()};
let tracks=[],posts=0,refreshes=0,reads=0,networkCalls=0,failPost=false,denyPlaylist=false,playlistPublic=false,hideReadback=false,badPagination=false;
const orig=globalThis.fetch;
globalThis.fetch=async(url,init={})=>{
  networkCalls++;
  const u=new URL(url),ok=(x,status=200)=>new Response(JSON.stringify(x),{status,headers:{'content-type':'application/json'}});
  if(u.hostname==='accounts.spotify.com'){
    const b=new URLSearchParams(init.body);
    assert.equal(b.get('client_id'),CLIENT);
    if(b.get('grant_type')==='authorization_code'){
      assert.ok(b.get('code_verifier').length>43);assert.equal(b.get('redirect_uri'),process.env.SITE_URL+'/api/admin/spotify/callback');
      return ok({access_token:'secret-access',refresh_token:'secret-refresh',scope:'playlist-read-private playlist-modify-private',expires_in:1});
    }
    assert.equal(b.get('refresh_token'),'secret-refresh');refreshes++;
    return ok({access_token:'secret-renewed',expires_in:3600});
  }
  assert.equal(u.hostname,'api.spotify.com');assert.match(init.headers.authorization,/^Bearer secret-/);
  if(u.pathname==='/v1/me')return ok({id:'owner'});
  if(u.pathname===`/v1/playlists/${P}`)return ok({id:P,name:'Wünsche',public:playlistPublic,owner:{id:denyPlaylist?'someone-else':'owner'}});
  if(u.pathname===`/v1/playlists/${P}/items`&&init.method==='POST'){
    posts++;if(failPost)return ok({error:{message:'unavailable'}},503);
    if(!hideReadback)tracks.push(...JSON.parse(init.body).uris);return ok({snapshot_id:'changed'});
  }
  if(u.pathname===`/v1/playlists/${P}/items`){reads++;return ok(badPagination?{items:[]}:{items:tracks.map(uri=>({item:{uri}})),next:null,total:tracks.length});}
  throw Error('unexpected '+u.pathname);
};
try {
  assert.equal((await call('GET','spotify',null,false)).status,401);
  assert.equal((await call('PUT','spotify/config',{clientId:'bad',playlistId:P})).status,400);
  const c=await j('PUT','spotify/config',{clientId:CLIENT,playlistId:'https://open.spotify.com/playlist/'+P+'?si=abc'});
  assert.equal(c.playlistId,P);assert.equal(c.connected,false);assert.equal(c.redirect,process.env.SITE_URL+'/api/admin/spotify/callback');
  const begin=await j('POST','spotify/connect',{});const u=new URL(begin.url);
  assert.equal(u.hostname,'accounts.spotify.com');assert.equal(u.searchParams.get('code_challenge_method'),'S256');assert.equal(u.searchParams.get('scope'),'playlist-read-private playlist-modify-private');
  const state=u.searchParams.get('state');
  const wrong=await call('GET','spotify/callback?state=wrong&code=x');assert.equal(wrong.headers.get('location'),'/admin/?spotify=error#musik');
  assert.equal((await j('GET','spotify')).connected,false);
  const done=await call('GET','spotify/callback?state='+state+'&code=x');assert.equal(done.headers.get('location'),'/admin/?spotify=ok#musik');
  assert.equal((await j('GET','spotify')).connected,true);
  assert.ok(!JSON.stringify(await db.get('spotify-private/token')).includes('secret-refresh'));
  assert.ok(!JSON.stringify(await j('GET','spotify')).includes('secret-access'));
  const {buildBackup}=await import('../netlify/lib/admin/backup.mjs');
  assert.ok(!Object.keys((await buildBackup(false)).entries).some(k=>k.startsWith('spotify-private/')));
  const beforeStatus=networkCalls;const live=await j('GET','live');
  assert.equal(live.music.spotify.connected,true);assert.ok(!JSON.stringify(live).includes(CLIENT));assert.equal(networkCalls,beforeStatus);
  assert.equal((await call('GET','spotify/callback?state='+state+'&code=x',null,false)).status,401);
  const replay=await call('GET','spotify/callback?state='+state+'&code=x');assert.equal(replay.headers.get('location'),'/admin/?spotify=error#musik');
  let user=10;
  async function submit(id){await wishReply({chatter_user_id:String(user++),chatter_user_name:'Viewer'},'https://open.spotify.com/track/'+id,DEFAULTS);}
  async function wish(id,status){await submit(id);return j('PUT','music/wish/'+id,{status,expected:'offen'});}
  const a=await wish(T,'angenommen');assert.equal(a.wishes.find(x=>x.id===T).spotifySync.status,'added');assert.equal(posts,1);assert.equal(refreshes,1);assert.equal(reads,2,'Playlist vor und nach dem POST gelesen');
  await j('POST','spotify/sync/'+T,{});assert.equal(posts,1);
  await wish(T2,'abgelehnt');assert.equal(posts,1);
  tracks.push('spotify:track:'+T2);
  const a2=await j('PUT','music/wish/'+T2,{status:'angenommen'});assert.equal(a2.wishes.find(x=>x.id===T2).spotifySync.status,'added');assert.equal(posts,1);
  failPost=true;
  const a3=await wish(T3,'angenommen');assert.equal(a3.wishes.find(x=>x.id===T3).status,'angenommen');assert.equal(a3.wishes.find(x=>x.id===T3).spotifySync.status,'unknown');assert.equal(posts,2);
  await j('PUT','music/wish/'+T3,{status:'angenommen'});assert.equal(posts,2);
  tracks.push('spotify:track:'+T3);failPost=false;
  const retry=await j('POST','spotify/sync/'+T3,{});assert.equal(retry.status,'added');assert.equal(posts,2);
  // Ein später öffentlich gemachtes Ziel wird nicht beschrieben, auch mit gültigem Token.
  playlistPublic=true;const denied=await wish(T4,'angenommen');
  assert.equal(denied.wishes.find(x=>x.id===T4).spotifySync.status,'failed');assert.equal(posts,2);
  playlistPublic=false;assert.equal((await j('POST','spotify/sync/'+T4,{})).status,'added');assert.equal(posts,3);
  // Bestätigtes POST ohne sichtbaren Track bleibt unbekannt; niemals blind wiederholen.
  hideReadback=true;const hidden=await wish(T5,'angenommen');
  assert.equal(hidden.wishes.find(x=>x.id===T5).spotifySync.status,'unknown');assert.equal(posts,4);
  await j('PUT','music/wish/'+T5,{status:'angenommen',expected:'angenommen'});assert.equal(posts,4);
  hideReadback=false;tracks.push('spotify:track:'+T5);
  assert.equal((await j('POST','spotify/sync/'+T5,{})).status,'added');assert.equal(posts,4);
  // Ohne aussagekräftige Playlist-Antwort niemals hinzufügen.
  badPagination=true;const badPage=await wish(T6,'angenommen');
  assert.equal(badPage.wishes.find(x=>x.id===T6).spotifySync.status,'unknown');assert.equal(posts,4);
  badPagination=false;
  // Gleichzeitige Annahme/Ablehnung auf zwei Geräten: nur eine Aktion darf gewinnen.
  await submit(T7);
  const responses=await Promise.all([call('PUT','music/wish/'+T7,{status:'angenommen',expected:'offen'}),call('PUT','music/wish/'+T7,{status:'abgelehnt',expected:'offen'})]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
  const final=(await j('GET','live')).music.wishes.find(x=>x.id===T7);
  assert.equal(posts,final.status==='angenommen'?5:4);
  assert.equal((await call('PUT','music/wish/'+T7,{status:'gespielt',expected:'offen'})).status,409);
  await j('DELETE','music/wish/'+T,{});assert.ok(tracks.includes('spotify:track:'+T),'Lokal löschen entfernt keinen Spotify-Titel');
  await j('POST','spotify/disconnect',{});assert.equal((await j('GET','spotify')).connected,false);assert.equal(await db.get('spotify-private/token'),null);
  denyPlaylist=true;
  const b2=new URL((await j('POST','spotify/connect',{})).url);
  const d2=await call('GET','spotify/callback?state='+b2.searchParams.get('state')+'&code=x');assert.equal(d2.headers.get('location'),'/admin/?spotify=error#musik');assert.equal((await j('GET','spotify')).connected,false);
  console.log('Spotify-Test: Adminschutz, PKCE-State, Eigentümer, verschlüsselte Tokens, Refresh, Annahme, Duplikate, Fehler, manuelle Prüfung & Trennen OK');
}finally{globalThis.fetch=orig;fs.rmSync(process.env.LOCAL_STORE_DIR,{recursive:true,force:true})}
