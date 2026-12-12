# Brick Spotter

Finds one brick piece in a mixed pile using the phone or laptop camera.
Everything runs in the browser on the device; no video leaves it.

## Using it

1. **Choose piece** – photograph the loose piece or its picture in the
   instruction booklet (or grab the live view) and tap it.
2. Pick the **colour** you actually need (the scan only suggests one), and set
   the **size** so the outline matches how big the piece looks in the video.
3. **Start camera**.
   - **Pile** mode: point at the pile and rummage. Likely matches are boxed and
     beep. Everything seen is put on a map of the pile; spots where a match was
     seen earlier are ringed, with arrows when they are out of view.
   - **Pour** mode: prop the phone, scoop pieces and let them slide past. It
     beeps and keeps a still of each match.
4. Tap a boxed piece to answer yes or no. Yes teaches it the real colour and size.

## Running it

`index.html` is the whole app (no server code, no downloads).

- Laptop: open `index.html` in Chrome, Edge or Firefox and allow the camera.
- Phone: browsers only give camera access to pages served over **https**, so
  put `index.html` on any static https host (GitLab/GitHub Pages, Netlify, …)
  and open that address.

Without a camera you can still load a photo or a filmed video of the pile.

## Limits

It matches colour, apparent size and outline of what is visible on top of the
pile. It narrows the pile to candidates; it does not identify part numbers, and
it cannot tell two similar parts of the same colour apart. Black and very dark
pieces merge with shadows and are found least well.

## Changing it

Source is in `src/` (`core.js` vision, `app.js` screen, `style.css`,
`template.html`). `python3 build.py` joins them into `index.html`.
