# INDEX — src/import/

Geometry file importers: SVG, DXF, STL, OBJ, STEP, .3dClip, and .camj.

## Subfolders
- [vectric/](vectric/INDEX.md) — Vectric `.3dClip`, `.crv3d`, and `.crv` (VCarve / Cut2D) binary parsers, EOS-less LZMA1 decoder, relief compositor (including `cmMeshModel` 3D clipart), 2D contour/tab translator, worker mesher, and single-sheet `.camj` builder

## Files
- `types.ts` — import types: `ImportedShape`, `ImportContext`, `ImportGeometryMode`, `ClassificationResult`, `ClassifiedShape`; the accepted extensions and the picker's file type groups (`.stp` detects as `step`, `.png`/`.jpg`/`.jpeg` as `image`, `.3dclip` detects as `3dclip`)
- `stepUnits.ts` — STEP declared length units: only units a `GLOBAL_UNIT_ASSIGNED_CONTEXT` assigns count, mapped to the Open CASCADE output unit and the dialog's source-units default (issue #784)
- `stepTessellation.ts` — pure STEP tessellation core: Open CASCADE read → one named body per solid, absolute chordal tolerance, triangle cap, OCCT's parse diagnostic; runs in the worker and in Node tests
- `step.worker.ts` — module worker that loads the `occt-import-js` WASM (a `?url` asset passed as `wasmBinary`) and tessellates one file per worker
- `stepImportClient.ts` — main-thread client: byte and triangle caps (with the measurements they came from), a one-shot worker per import, cancellation by `terminate()`, typed failures
- `stepProtocol.ts` — STEP failure codes and worker message validation
- `heightImage/` — PNG/JPG depth maps as reliefs (issue #1506): `png.ts` (every PNG colour type and bit depth, because a canvas gives only 8 bits), `heightImage.ts` (picture → averaged samples → `DecodedReliefGrid`: invert, smoothing, transparent = bare base), `heightImageMesh.ts` (meshed by `vectric/heightfieldMesh.ts`, relaxing to at most 0.1 mm of surface error), `heightImage.worker.ts` / `heightImageClient.ts` (one worker per picture read or mesh built, #1606; JPG is read on the main thread where the browser has no `OffscreenCanvas`), `errors.ts`. `heightCurve.ts` (grey level → height, a monotone cubic that never overshoots its points, #1508), `heightImagePreview.ts` (shaded preview and histogram for the dialogs), `savedHeightImage.ts` (the picture and settings kept on the mesh asset as `modelAssets[id].heightImage`, up to 10 MB). The result is stored as an STL-style mesh, which stays authoritative
- `classifier.ts` — pure nesting classifier: determines import roles and exposes the shared smallest-strict-container operation inference used by manual closed-feature defaults
- `normalize.ts` — profile normalization, affine transforms, degenerate-profile detection, and `createImportedFeature` builder
- `svg.ts` — SVG parser: path/shape/text extraction, unit handling, paint-intent tracking (fill/stroke)
- `dxf.ts` — DXF parser: entity extraction, INSERT expansion, polyline/spline/lwpolyline profiles, open-profile stitching, deduplication
- `stl.ts` — STL/OBJ mesh silhouette extraction
- `camj.ts` — .camj inspection and folder/stock merge through the shared strict format decoder, including legacy-source conversion, attached plasma-start ID remapping and incompatible operation/tool-reference repair. Around content has two separate admissions since #1016 C2-U1: hand-drawn sheet **features** stay round-bar only (never re-axed), while an Around setup's `rotary_rough`/`rotary_finish` **operations** also come onto a matching-axis square blank, but only when every target is an ordinary Top-authored STL model (the C2-B generated pair); anything else is left out with a warning that names the square blank rather than the old round-bar requirement, and no geometry is ever transposed
- `projectImporters.ts` — minimal extensible `Import Project…` adapter contract (`ProjectImportAdapter`, `ProjectConversionReport`, `detectProjectImportAdapter`)
- `index.ts` — barrel re-exports

## Tests
- `supportedExtensions.test.ts` — accepted import extensions, accept string, and case-insensitive source-type detection
- `svg.test.ts` — SVG paint-intent: inherited/default fill, stroke-only, fill+stroke, inline style precedence, open geometry intent
- `classifier.test.ts` — nesting classifier: Paths/Solid regions/Auto modes, SVG paint intent, alternating nesting, smallest container, cross-layer nesting, ambiguity warnings, and manual-operation inference
- `camj.test.ts` — current-format .camj inspection plus folder, linked-instance, asset, constraint, operation, and stock merge coverage; a mixed folder into a matching square blank keeps the generated model, its asset and the rotary pair while dropping hand-drawn Around sheet work with an accurate warning, a mismatched axis refuses the pair, and `camjImportWarnings` provably shares the merge planner (#1016 C2-U1)
- `stl.test.ts`, `obj.test.ts` — mesh silhouette extraction

