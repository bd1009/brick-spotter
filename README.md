# Brick Spotter

Finds one brick piece in a mixed pile using the phone or laptop camera, and
knows the parts list of 20,000 sets so it can look for the real piece.
Everything runs in the browser on the device; no video leaves it.

## Using it

### Rebuilding a set (the app knows the real pieces)

1. **Choose piece → Pick it from a set's parts list.** Type the set number
   (on the box and the booklet cover) or its name. The parts list comes up
   with a picture, name, colour and count for every piece.
2. Tap the piece you are looking for. The app now knows the real piece: its
   size in studs from every side, its outline, its catalogue colour and how
   many bumps show from where. Nothing to set by hand.
   - Not sure which entry it is? Photograph its picture in the booklet and
     tap it: the app lists the closest pieces of the set, best guess first.
3. **Start camera** and rummage (Pile) or pour pieces past a propped phone (Pour).
4. Tap a boxed piece and answer **Yes, found it**: it is ticked off in the
   list (also with + and − in the list), and once all of that piece are
   found the list opens for the next one. The set and your progress are
   remembered on the device.

What the boxes mean:

- **Yellow box, two-note blip – likely.** Right colour, right size in studs,
  and the bumps were counted and fit.
- **Thin white box, short buzz – possible.** Colour and size fit one side of
  the piece but the bumps could not be confirmed; or most of a big piece is
  showing and the rest is covered. At most six are shown, best first.
- **Faint dashed box, no sound – worth a dig.** Only shown when nothing
  better is in view: a patch that could be the piece half buried.

The app measures how big a bump looks in the video (from any bumps in view),
so it works at any distance where bumps are a few pixels across. Until it
has that (a second or two) it shows nothing; if it never gets it (too far
away) it says so and falls back to colour and outline.

### Any piece, from a photo

1. **Choose piece** – photograph the loose piece or its picture in the
   instruction booklet (or grab the live view) and tap it.
2. Pick the **colour** you actually need (the scan only suggests one) and set
   the **bumps**: how many studs the piece has on top. Pieces that are too
   small or too big for that many bumps, or show more bumps, are dropped.
3. Start the camera as above. Yes teaches it the real colour and size.

In Pile mode everything seen is put on a map of the pile; spots where a
match was seen earlier are ringed, with arrows when they are out of view.

## Running it

`index.html` is the app; the `data/` folder next to it holds the parts lists
and piece shapes. There is no server code and nothing from the camera leaves
the device. The only downloads are the app's own files in `data/`, fetched
from wherever the page itself is hosted: about 2.5 MB the first time a set is
opened, then a few kilobytes per set and per piece picture.

- Phone: browsers only give camera access to pages served over **https**, so
  host the folder on any static https host (GitHub Pages, Netlify, …).
- Laptop: serve the folder (`python3 -m http.server`) and open
  `http://localhost:8000`. Opening `index.html` straight from disk still
  works for photo-chosen pieces, but browsers will not load the parts lists
  from a `file:` page.

Without a camera you can still load a photo or a filmed video of the pile.

## Limits

- It sees only what is on top of the pile, and a patch of plastic is rarely
  cut out cleanly from its neighbours, so sizes are approximate. Small plain
  pieces (a 1 x 2 plate on its edge looks like many things) mostly stay
  "possible" until the bumps can be counted, which needs the camera close.
- Catalogue colours are compared with what the camera sees under your light.
  Answering "Yes, found it" once, or Colour → "Tap a colour in the video",
  teaches it the colour as it looks on your table.
- Black, very dark and transparent pieces merge with shadows and are found
  least well.
- Printed and stickered pieces are matched by the shape of the plain piece.
- About 97% of the pieces in the catalogue's sets have a shape. The rest
  (string, rubber bands, sticker sheets, some moulds newer than the shape
  library) are listed as "shape not known" and matched on colour alone.
- Tested on photos and video of a real mixed pile in a desktop browser;
  the live camera on a phone is the part only you can test.

## Data

Built by `tools/build-data.js` from two public sources, then stored with the
app (the app never contacts either):

- **Parts lists**: [Rebrickable](https://rebrickable.com/downloads/) database
  downloads (sets, inventories, parts, colours, part relationships).
- **Piece shapes**: the [LDraw](https://www.ldraw.org/) parts library, © its
  authors, used under the Creative Commons Attribution licences it is
  published under (CC BY 2.0 / 4.0). The outlines in `data/views.bin` and the
  pictures in `data/thumb/` are derived from it.

| File | What it holds |
| --- | --- |
| `data/sets.txt` | set number, name, year, piece count (20,282 sets) |
| `data/inv/xx.txt` | parts list per set: part, colour, quantity; newest version, spares left out, minifigure parts included |
| `data/parts.txt` | part number, name, which shape it uses |
| `data/colors.json` | colour names and RGB values |
| `data/shapes.txt`, `data/views.bin` | per shape: total studs, and for 48 viewing directions the size in studs, three outline measures and the studs showing from front and back |
| `data/thumb/*.png` | a grey picture per shape, coloured in the app |

To rebuild: download the Rebrickable `.csv.gz` files into one folder, get an
LDraw library (the folder containing `parts/` and `p/`), then

    node tools/build-data.js catalog RB_FOLDER LDRAW_FOLDER data
    for k in 0 1 2 3; do node tools/build-data.js shapes LDRAW_FOLDER data $k 4 & done; wait
    node tools/build-data.js merge data 4

LEGO® is a trademark of the LEGO Group, which does not sponsor, authorise or
endorse this project.

## Changing it

Source is in `src/` (`core.js` vision, `app.js` screen, `style.css`,
`template.html`). `python3 build.py` joins them into `index.html`.
`tools/build-data.js` makes `data/` (see above).
