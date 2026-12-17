# NADC Site Photo Pins

An iPad web app for pinning job-site photos to PDF construction drawings.

- Open a drawing PDF, tap where you're standing, take the photo. The pin shows which way you were facing.
- Tap a pin later to see its photos full screen with a mini map of the spot.
- Works offline once installed. Drawings and photos are stored only on the device; nothing is uploaded.
- 🛰 GPS: set the drawing scale (read off the sheet when possible), plan north and one starting point; a blue dot then follows you and Add pin drops at your spot.
- Back up / share a whole project as a `.dpins` file. Save PDF makes one PDF (drawings with clickable pins, then a page per pin with map, notes and photos) that opens on any computer.

Install: open the GitHub Pages link in Safari on the iPad, tap Share, then **Add to Home Screen**.

`index.html`, `sw.js`, `manifest.webmanifest` and the icons are the built site. `source/` holds the editable source; `source/build.py` rebuilds the site (it inlines pdf.js 4.10.38 (`pdfjs-dist`) and pdf-lib 1.17.1 from npm).
