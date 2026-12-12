# Brick Spotter

Finds one brick piece in a mixed pile using the phone or laptop camera.
Everything runs in the browser on the device; no video leaves it.

## Using it

1. **Choose piece** – photograph the loose piece or its picture in the
   instruction booklet (or grab the live view) and tap it.
2. Pick the **colour** you actually need (the scan only suggests one) and set
   the **bumps**: how many studs the piece has on top. With the bumps set, the
   app measures how big a bump looks in the video, sizes every candidate in
   bumps, and counts the bumps it can see on each one. Pieces that are too
   small or too big for that many bumps, or show more bumps, are dropped.
3. **Start camera**.
   - **Pile** mode: point at the pile and rummage. Likely matches are boxed and
     beep. Everything seen is put on a map of the pile; spots where a match was
     seen earlier are ringed, with arrows when they are out of view.
   - **Pour** mode: prop the phone, scoop pieces and let them slide past. It
     beeps and keeps a still of each match.
4. Tap a boxed piece to answer yes or no. Yes teaches it the real colour and size.

A yellow box and a two-note blip mean a likely match: the bumps were counted
and fit. A thin white box and a short buzz mean a possible match: colour and
size fit, but the bumps could not be seen.

## Running it

`index.html` is the whole app (no server code, no downloads).

- Laptop: open `index.html` in Chrome, Edge or Firefox and allow the camera.
- Phone: browsers only give camera access to pages served over **https**, so
  put `index.html` on any static https host (GitLab/GitHub Pages, Netlify, …)
  and open that address.

Without a camera you can still load a photo or a filmed video of the pile.

## Limits

It matches colour, outline, size in bumps and the bump count of what is visible
on top of the pile. It does not identify part numbers. Bumps can only be
counted when they are several pixels across, so hold the camera close; from
further away it falls back to colour and size. Black and very dark pieces
merge with shadows and are found least well.

## Changing it

Source is in `src/` (`core.js` vision, `app.js` screen, `style.css`,
`template.html`). `python3 build.py` joins them into `index.html`.
