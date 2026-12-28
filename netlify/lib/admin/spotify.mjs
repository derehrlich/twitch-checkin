// Spotify OAuth hinter derselben Admin-Sitzung, die Musik-Regie verwendet.
import { json } from '../kern/http.mjs';
import { spotifyInfo, configureSpotify, beginSpotify, completeSpotify, disconnectSpotify, syncApprovedWish } from '../chat/spotify-playlist.mjs';
const go=(status)=>new Response(null,{status:303,headers:{location:'/admin/?spotify='+status+'#musik','cache-control':'no-store','referrer-policy':'no-referrer'}});
export async function spotify({req,route,method,body}){
  try{
    if(route.length===1&&method==='GET')return json(await spotifyInfo(req));
    if(route[1]==='config'&&route.length===2&&method==='PUT')return json(await configureSpotify(req,body));
    if(route[1]==='connect'&&route.length===2&&method==='POST')return json({url:await beginSpotify(req)});
    if(route[1]==='callback'&&route.length===2&&method==='GET'){try{await completeSpotify(req);return go('ok')}catch{return go('error')}}
    if(route[1]==='disconnect'&&route.length===2&&method==='POST'){await disconnectSpotify();return json(await spotifyInfo(req));}
    if(route[1]==='sync'&&route.length===3&&method==='POST')return json(await syncApprovedWish(route[2],{retry:true}));
  }catch(e){return json({error:e.code?e.message:'Spotify-Aktion fehlgeschlagen.'},400)}
}
