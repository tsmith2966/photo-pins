import base64, json, sys, os
from PIL import Image, ImageDraw
src='/home/user/app/src'; out='/home/user/app/dist'; pdfjs='/tmp/pdfjs/package/legacy/build'
os.makedirs(out, exist_ok=True)
VERSION=sys.argv[1] if len(sys.argv)>1 else '1'
h=open(f'{src}/index.html').read()
b64=lambda p: base64.b64encode(open(p,'rb').read()).decode()
js=open(f'{src}/app.js').read().replace('__VERSION__',VERSION)
assert '</script' not in js
h=h.replace('/*CSS*/',open(f'{src}/style.css').read())
h=h.replace('/*PDFJS_LIB*/',b64(f'{pdfjs}/pdf.min.mjs')).replace('/*PDFJS_WORKER*/',b64(f'{pdfjs}/pdf.worker.min.mjs'))
h=h.replace('/*PDFLIB*/',b64('/tmp/pdflib/package/dist/pdf-lib.min.js'))
h=h.replace('/*APPJS*/',js)
open(f'{out}/index.html','w').write(h)
json.dump({"name":"Drawing Photo Pins","short_name":"Photo Pins","start_url":"./","scope":"./","display":"standalone","orientation":"any",
  "background_color":"#1d2127","theme_color":"#262b33",
  "icons":[{"src":"icon-192.png","sizes":"192x192","type":"image/png"},{"src":"icon-512.png","sizes":"512x512","type":"image/png","purpose":"any maskable"}]},
  open(f'{out}/manifest.webmanifest','w'), indent=1)
open(f'{out}/sw.js','w').write(f"""const CACHE='photo-pins-{VERSION}';
const FILES=['./','./index.html','./manifest.webmanifest','./icon-192.png','./icon-512.png','./apple-touch-icon.png'];
self.addEventListener('install',e=>{{e.waitUntil(caches.open(CACHE).then(c=>c.addAll(FILES)).then(()=>self.skipWaiting()));}});
self.addEventListener('activate',e=>{{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));}});
// offline first: answer from the cache, refresh the cache in the background when online
self.addEventListener('fetch',e=>{{
  const r=e.request; if(r.method!=='GET'||new URL(r.url).origin!==location.origin) return;
  e.respondWith(caches.open(CACHE).then(async c=>{{
    const net=fetch(r,{{cache:'no-cache'}}).then(res=>{{ if(res.ok) c.put(r,res.clone()); return res; }}).catch(()=>null);
    if(r.mode==='navigate'){{ // newest version when online (3s max), saved copy when offline
      const fast=await Promise.race([net,new Promise(ok=>setTimeout(()=>ok(null),3000))]);
      if(fast) return fast;
    }}
    const hit=await c.match(r,{{ignoreSearch:true}})||(r.mode==='navigate'?await c.match('./index.html'):null);
    return hit||(await net)||new Response('Offline',{{status:503}});
  }}));
}});
""")
def icon(n):
    im=Image.new('RGB',(n,n),'#262b33'); d=ImageDraw.Draw(im); k=n/512
    d.rectangle([96*k,110*k,416*k,402*k],fill='#f8fafc'); 
    for x in (160,240,330): d.line([x*k,110*k,x*k,402*k],fill='#94a3b8',width=max(1,int(6*k)))
    for y in (190,300): d.line([96*k,y*k,416*k,y*k],fill='#94a3b8',width=max(1,int(6*k)))
    d.pieslice([156*k,96*k,436*k,376*k],210,270,fill='#3b82f6')
    d.ellipse([256*k,196*k,336*k,276*k],fill='#d97706',outline='white',width=max(2,int(12*k)))
    return im
icon(192).save(f'{out}/icon-192.png'); icon(512).save(f'{out}/icon-512.png'); icon(180).save(f'{out}/apple-touch-icon.png')
print('built', os.path.getsize(f'{out}/index.html'))
