---
name: photo-to-relief
description: Turn a photo into a carvable bas-relief - a 16-bit depth map, a shaded preview and a watertight STL - using local depth and cutout models. Use when the user wants to carve a photo, make a relief or depth map from an image, or prepare a picture for 3D CNC work in PureCutCNC.
---

# Photo to relief

Everything runs locally; the photo is never uploaded. The scripts do the maths. Your job is to look at the photo and
the previews, choose the masks and settings, and judge the result.

Only a few portraits and landscapes have been tried and none has been cut on a machine. Do not promise that a kind of
picture will work: try it and look. The settings below are starting points.

`S` is this skill's folder. `PY` is `~/.cache/photo-to-relief/venv/bin/python`. Use a scratch folder outside any repo
as `OUT`. These are personal photos: never commit, publish or upload them or the results.

## 1. Setup
Run `bash $S/scripts/setup.sh --check`. If it reports anything missing, tell the user what it downloads (depth model
1.34 GB, Apache 2.0; cutout model 224 MB, MIT; the Depth Anything 3 code; about 1 GB of Python packages) and get a yes
before running `bash $S/scripts/setup.sh`.

## 2. Prepare
    $PY $S/scripts/relief.py prepare PHOTO OUT
Writes `OUT/overlay.png`: the photo with a pixel grid and the automatic cutout outlined. Read it. Decide:
- what the subject is, and whether the cutout includes extras (other people, cutlery, table) or misses parts;
- what stands in front of the subject and spoils it (cans, straws, cups);
- the face box, a little larger than the head including hair or hat;
- flat printed artwork (shirt logos, labels) that must not be embossed;
- or whether it is a scene with no single subject (landscape, street, room). Then the cutout does not apply: see
  Scenes below.

All coordinates below are full-photo pixels, read from the grid labels. Zoom by cropping the photo when unsure.

## 3. Estimate depth
    $PY $S/scripts/relief.py depth OUT --focus x0,y0,x1,y1
`--focus` repeats; each box gets its own pass and is blended in. Only its fine
shape is added, so boxes leave no seams. One on the face matters a lot; hands or a pet's head can have one too. `OUT/depth.png` shows the merged depth.

## 4. Shape
    $PY $S/scripts/relief.py shape OUT TAG [options]
Writes `TAG_shade.png` (shaded relief), `TAG_cmp.png` (depth only beside depth plus detail). Takes seconds, so run two
or three settings at once and compare them.

| Option | Default | Meaning |
|---|---|---|
| `--drop POLY` | | remove from the subject (background things, crop below a line) |
| `--keep POLY` | | force into the subject |
| `--fill POLY` | | erase an object, or a bump, by bending the surrounding surface across it |
| `--split LINE` | | a hidden edge inside a fill, where one surface passes behind another |
| `--plain POLY` | | no photo detail here (printed artwork, labels). Depth is unchanged |
| `--detail MM` | 0.1 | photo detail depth |
| `--comp 0..1` | 0.35 | how much of the big depth jumps to keep; lower flattens them more |
| `--width MM` | 165 | finished part width, including the sloped border |
| `--relief MM` | 12 | relief height |
| `--step MM` | 1.5 | minimum height of the figure above the background |
| `--maxslope DEG` | 70 | steepest wall, filled outward |

`POLY` is `x,y x,y x,y ...` in quotes; each option repeats. Trace polygons a few pixels outside the object.

What has worked so far:
- Judge the shaded preview, not the depth map; a good depth map looks blurry.
- Keep `--detail` near 0.1. At 0.2 and above faces age, closed eyes look open and knit fabric turns to gravel.
- Compare `--comp` 0.35 and 0.5 on every portrait. Lower when something close to the camera steals the depth range and
  the face goes flat; higher when overlapping parts (a hand over a chest) merge together.
- Printed artwork often shows in the depth too. If a ghost of it remains after `--plain`, put a tight `--fill` on it.
- When a removed object hid an inner edge, such as a sleeve against the body, draw the edge with `--split`, running it
  well past the fill at both ends so it joins the visible edge. Without it the two surfaces melt together.
- `--fill` polygons must not include parts of the subject you want to keep.
- `--fill` cannot invent what was hidden. Say which parts are a guess. If the object covers the edge
  of the subject, `--drop` it, or crop the figure higher up.
- Fur and hair come out smooth. Say so rather than raising detail everywhere.

Check at full size: eyes, mouth, nose, fingers, the outline, and leftover straight cuts. Fix and rerun until a stranger
would recognise the subject. Do not present the first try if it has visible faults you can fix.

### Scenes
Skip `--focus` and use `--scene`: the whole photo becomes a rectangular panel and the sky a flat low background.
Portrait settings turn scenes into noise. Start from `--scene --comp 0.7 --detail 0.45`.

| Option | Default | Meaning |
|---|---|---|
| `--minfeature MM` | 1.2 | anything thinner is not cut at full height; raise it for a larger finishing bit |
| `--faint POLY` | | show what is here as low lines on the sky (bare trees, wires); keep solid things out of it |
| `--twigs MM` | 0.5 | height of those lines |
| `--tone MM` | 0 | clouds and glow as gentle height in the sky; 0.6 works |
| `--disc x,y,r,mm` | | a raised dome for the sun or moon, radius in photo pixels |

Dense foliage tends to become texture. Aim for clear layers, silhouettes and ground, and tell the user what was lost.

## 5. Export
    $PY $S/scripts/relief.py export OUT TAG [--base 4] [--grid 0.3]
Writes `relief.stl` (mm), `relief_depth16.png`, and `relief_preview.png` (photo, depth, relief). It must print
`watertight True` and `winding True`; otherwise do not hand over the STL.

`relief_depth16.png` is the one to use in PureCutCNC (white high, black low): Import geometry, **Choose**, pick the PNG.
The app suggests a size that fits the stock. Suggest a width, relief height and base thickness for the picture, in the
user's units; the app's height curve and **Edit relief…** adjust the grades later. The PNG already has the shape from
step 4, so start with a straight curve. Use the STL for other software, or for step 6.

Show the user the preview and give the file paths, the size in mm, the settings used, what is still weak, and what you removed or
healed. Say plainly that toolpaths have not been checked unless you generated and simulated them.

## 6. Simulate the cut (from a PureCutCNC checkout)
    npx tsx scripts/simulate-relief.ts OUT/relief.stl OUT/sim --name relief [--tip 1 --spacing 0.25]
    $PY $S/scripts/compare.py OUT/sim relief
The first runs the app's own import, toolpaths and model check and writes a `.camj`. The second writes
`relief-relief-vs-cut.png` and `relief-leftover.png` (yellow over 0.1 mm left, red over 0.25 mm) and prints how closely
the cut matches. Report the gouge count, the warnings and the time. The time uses library feeds without rapids or
acceleration, the stock is exactly part size, and clamps are not modelled.
