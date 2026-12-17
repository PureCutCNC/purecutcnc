# INDEX — src/import/vectric/

Vectric Aspire (`.crv3d`), VCarve / Cut2D (`.crv`), and 3D clipart (`.3dClip`) binary parsers, EOS-less LZMA1 decoder, relief compositor (`rlfModelRelief` + `cmMeshModel`), 2D contour/tab translator, worker pipeline, and single-sheet `.camj` builder with conversion reporting.

## Files
- `vectric-3dclip-format.md` — `.3dClip` binary format specification
- `vectric-crv3d-format.md` — `.crv3d` & `.crv` binary format specification
- `errors.ts` — `VectricImportError`, typed failure codes (`VectricImportErrorCode`), and worker-serializable payload helpers
- `lzma.ts` — pure TypeScript EOS-less LZMA1 range decoder (`parseLzmaProperties`, `decodeLzmaRaw`) written from the published LZMA format description
- `cfb.ts` — lazy MS-CFB (OLE2 v3/v4) compound file reader over `ByteSliceSource` (`Blob.slice` or `Uint8Array`), MiniFAT + DIFAT + FAT chains; skips unrequested streams such as `Toolpaths/ToolpathData` without reading their sectors
- `clip3d.ts` — `.3dClip` TLV framing (`<HHHI` + `+4B` length deficit on `(9,0)`/`(10,0)`/`(12,0)`), UTF-16LE metadata, `(6,1)` PNG preview extraction, scene-instance affine transforms, 64B relief header peek, and relief grid decoding
- `carchive.ts` — buffered MFC `CArchive` reader (`AsyncArchiveReader`) with zero-I/O `skip()`, 1-based `loadArray` class/object table, immediate `registerObject` for cyclic `m_pParent` pointers, `CStringW`, `Vectric__Version`, `utUuid`, and `skipUtParameterList`
- `crv3d.ts` — `.crv3d` OLE2 stream parser (`VersionData/Version`, `SideData/Sides`, `VectorData/2dDataV2`, `ModelObjects/ObjectData`), 2D contour and `txtBlock` glyph extraction, 3D scene-graph reconstruction, and `summarizeCrv3dDocument`
- `compositor.ts` — Vectric 3D relief evaluator: `PoolReliefCache`, affine composition/inversion, sentinel (`0x4B18967F`) exclusion in `sampleReliefBilinear`, Z modifiers, 5 combine modes, `LevelEffectMirror`, `materializeCrv3dSheetReliefs`, and `materializeClip3dReliefs`
- `vectorsAndTabs.ts` — lossless `vdContour` span converter with Cartesian-to-top-down Y inversion, `classifyImportShapes` integration, `FeatureFolder` mapping, `authoringFace`, and `vcToolpathTab` → `Tab` conversion
- `heightfieldMesh.ts` — tolerance-driven adaptive heightfield triangulator (`triangulateReliefGrid`) producing closed 2-manifold `ImportedTriangleMesh` bodies within the 2,000,000-triangle budget with zero Three.js dependencies
- `vectricProtocol.ts` — typed worker request/response messages (`clip3d-tessellate`, `crv3d-inspect`, `crv3d-sheet-reliefs`)
- `vectric.worker.ts` — dedicated module Web Worker executing MS-CFB parsing, LZMA1 decompression, relief compositing, and heightfield meshing off the main thread
- `vectricImportClient.ts` — main-thread worker client (`inspectCrv3dFile`, `tessellateCrv3dSheetReliefs`, `tessellateClip3dFile`) with `AbortSignal` → `worker.terminate()` cancellation and Node test fallback
- `buildCrv3dProjects.ts` — single-sheet `.crv3d` → PureCutCNC `Project` assembler (`importCrv3dSheetProject`) returning `{ project, report, primedAssets }` plus `primeCrv3dImportCaches` and `serializeProjectAsCamj`

## Tests
- `__fixtures__/example.3dClip` — self-created real multi-component `.3dClip` fixture
- `__fixtures__/torture_test.crv3d` — self-created real `.crv3d` fixture with multi-layer 2D vectors, straight/curved text, and multi-level 3D reliefs
- `__fixtures__/metric_test.crv3d` — self-created real metric 2-sheet `.crv3d` fixture (`first sheet` + `Sheet 2`) with XY datum offset, closed polygon vectors, and a 10 mm 3D relief
- `__fixtures__/crv_test.crv` — sanitized self-created real VCarve Pro 2-sheet imperial `.crv` fixture (`6" × 4" × 0.75"`) with an embedded `cmMeshModel` 3D component, multi-layer 2D vectors, holding tabs, and skipped toolpaths
- `vectric.test.ts` — unit tests against all four real fixtures covering LZMA1 decompression, zero-read `Toolpaths/ToolpathData` skipping, `.3dClip` TLV + scene-instance placement, sentinel exclusion + combine modes, `.crv3d` and `.crv` single-sheet/multi-sheet project conversion (imperial and metric), unsaved dirty-state import, `ProjectConversionReport` output, explicit cap enforcement, and negative tests (truncated streams, oversized headers, corrupt CFB/LZMA)
