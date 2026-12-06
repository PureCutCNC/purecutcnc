# INDEX — src/import/vectric/

Vectric Aspire project (`.crv3d`) and 3D clipart (`.3dClip`) binary parsers, relief compositor, 2D contour/tab translator, worker pipeline, and multi-sheet `.camj` / `.zip` builder.

## Files
- `errors.ts` — `VectricImportError`, typed failure codes (`VectricImportErrorCode`), and worker-serializable payload helpers
- `lzma.ts` — pure TypeScript EOS-less LZMA1 range decoder (`parseLzmaProperties`, `decodeLzmaRaw`) for Vectric's raw `0x5D` relief streams, plus `encodeLzmaRawForTest`
- `cfb.ts` — lazy MS-CFB (OLE2 v3/v4) compound file reader over `ByteSliceSource` (`Blob.slice` or `Uint8Array`), MiniFAT + DIFAT + FAT chains, and `buildCfbContainerForTest`; skips unrequested streams such as `Toolpaths/ToolpathData` without reading their sectors
- `clip3d.ts` — `.3dClip` TLV framing (`<HHHI` + `+4B` trailer alignment on `(9,0)`/`(12,0)`), UTF-16LE metadata, `(6,1)` PNG preview extraction, 64B relief header peek, relief grid decoding, `trimWasteStockAtZMax`, and `buildClip3dContainerForTest`
- `carchive.ts` — buffered MFC `CArchive` reader (`AsyncArchiveReader`) with zero-I/O `skip()`, 1-based `loadArray` class/object table, immediate `registerObject` for cyclic `m_pParent` pointers, `CStringW`, `Vectric__Version`, `utUuid`, `skipUtParameterList`, and `CArchiveWriter`
- `crv3d.ts` — `.crv3d` OLE2 stream parser (`Header`, `Thumbnail`, `Geometry/GeometryData`, `Models/Model {N}`), scene-graph reconstruction (`cmDocumentNode`, `cmSheetNode`, `cmLevelGroupNode`, `cmLevelNode`, `cmInstanceNode`, `vcCadDocument`, `vcCadSheet`, `vcCadLayer`, `vdContour`, `vcToolpathTab`), `summarizeCrv3dDocument`, and `buildCrv3dContainerForTest`
- `compositor.ts` — Vectric 3D relief evaluator: `PoolReliefCache`, column-vector `3×3` affine composition/inversion, sentinel (`0x4B18967F`) exclusion in `sampleReliefBilinear`, Z scale/base/tilt/fade modifiers, `Add`/`Subtract`/`MergeHigh`/`MergeLow`/`Multiply` combine modes, `LevelEffectMirror`, and `modelingPlaneZ` placement (`materializeCrv3dSheetReliefs`, `materializeClip3dReliefs`)
- `vectorsAndTabs.ts` — lossless `vdContour` span converter (`LineSegment`, `ArcSegment`/`CircleSegment` from bulge, cubic `BezierSegment`) with Cartesian-to-top-down Y inversion, `classifyImportShapes` integration, `<Layer>` or `<Sheet> / <Layer>` `FeatureFolder` mapping, `authoringFace`, and contour-attached `vcToolpathTab` → `Tab` (`rect`/`smooth`) conversion
- `heightfieldMesh.ts` — tolerance-driven adaptive heightfield triangulator (`triangulateReliefGrid`) producing closed 2-manifold `ImportedTriangleMesh` bodies (top surface, paired boundary skirts, bottom cap) within the 2,000,000-triangle budget with zero Three.js dependencies
- `vectricProtocol.ts` — typed worker request/response messages (`inspect-crv3d`, `tessellate-crv3d-sheets`, `tessellate-clip3d`) and runtime guards
- `vectric.worker.ts` — dedicated module Web Worker executing MS-CFB parsing, LZMA1 decompression, relief compositing, and heightfield meshing off the main thread
- `vectricImportClient.ts` — main-thread worker client (`inspectCrv3dFile`, `tessellateCrv3dSheetReliefs`, `tessellateClip3dFile`) with `AbortSignal` → `worker.terminate()` cancellation and Node test fallback
- `zipArchive.ts` — zero-dependency PKZIP archive builder (`buildZipArchive`, `listZipEntriesForTest`) using CRC-32 and Web `CompressionStream('deflate-raw')` (with Store fallback) for browser multi-sheet `.camj` batch export
- `buildCrv3dProjects.ts` — end-to-end `.crv3d` → PureCutCNC `Project` assembler (`importCrv3dProjects`) supporting both One Project per Sheet (with `.camj` batch export) and Side-by-Side Combined stock/folder layout

## Tests
- `vectric.test.ts` — binary round-trip unit tests covering LZMA1 EOS-less streams, MS-CFB MiniFAT/FAT and zero-read `Toolpaths/ToolpathData` skipping, `.3dClip` TLV + waste-stock trimming, `.crv3d` cyclic `CArchive` + relief combine/mirror compositor, 2D contours/tabs, adaptive heightfield meshing, and Per-Sheet `.zip` / Side-by-Side `.camj` conversion
