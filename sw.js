const CACHE='photo-pins-5';
const FILES=['./','./index.html','./manifest.webmanifest','./icon-192.png','./icon-512.png','./apple-touch-icon.png'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(CACHE).then(c=>c.addAll(FILES)).then(()=>self.skipWaiting()));});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));});
// offline first: answer from the cache, refresh the cache in the background when online
self.addEventListener('fetch',e=>{
  const r=e.request; if(r.method!=='GET'||new URL(r.url).origin!==location.origin) return;
  e.respondWith(caches.open(CACHE).then(async c=>{
    const net=fetch(r,{cache:'no-cache'}).then(res=>{ if(res.ok) c.put(r,res.clone()); return res; }).catch(()=>null);
    if(r.mode==='navigate'){ // newest version when online (3s max), saved copy when offline
      const fast=await Promise.race([net,new Promise(ok=>setTimeout(()=>ok(null),3000))]);
      if(fast) return fast;
    }
    const hit=await c.match(r,{ignoreSearch:true})||(r.mode==='navigate'?await c.match('./index.html'):null);
    return hit||(await net)||new Response('Offline',{status:503});
  }));
});
