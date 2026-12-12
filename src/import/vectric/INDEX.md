# INDEX — src/import/vectric/

Vectric 3D clipart (`.3dClip`) binary parser, EOS-less LZMA1 decoder, relief compositor, adaptive heightfield triangulator, and worker pipeline.

## Files
- `vectric-3dclip-format.md` — reverse-engineered `.3dClip` binary format specification
- `errors.ts` — `VectricImportError`, typed failure codes (`VectricImportErrorCode`), and worker-serializable payload helpers
- `lzma.ts` — pure TypeScript EOS-less LZMA1 range decoder (`parseLzmaProperties`, `decodeLzmaRaw`) for Vectric's raw `0x5D` relief streams
- `clip3d.ts` — `.3dClip` TLV framing (`<HHHI` + `+4B` trailer alignment on `(9,0)`/`(10,0)`/`(12,0)`), UTF-16LE metadata, `(6,1)` PNG preview extraction, 64B relief header peek, and relief grid decoding
- `compositor.ts` — Vectric 3D relief evaluator: sentinel (`0x4B18967F`) exclusion in `sampleReliefBilinear`, 5 combine modes, and `materializeClip3dReliefs`
- `heightfieldMesh.ts` — tolerance-driven adaptive heightfield triangulator (`triangulateReliefGrid`) producing closed 2-manifold `ImportedTriangleMesh` bodies (top surface, paired boundary skirts, bottom cap) within the 2,000,000-triangle budget with zero Three.js dependencies
- `vectricProtocol.ts` — typed worker request/response messages (`clip3d-tessellate`)
- `vectric.worker.ts` — dedicated module Web Worker executing LZMA1 decompression, relief compositing, and heightfield meshing off the main thread
- `vectricImportClient.ts` — main-thread worker client (`tessellateClip3dFile`) with `AbortSignal` → `worker.terminate()` cancellation and Node test fallback

## Tests
- `__fixtures__/example.3dClip` — self-created real multi-component `.3dClip` fixture
- `vectric.test.ts` — unit tests against `__fixtures__/example.3dClip` covering LZMA1 EOS-less decompression, `.3dClip` TLV + scene-instance affine placement, sentinel exclusion + combine modes, adaptive heightfield meshing, explicit cap enforcement, and negative tests (truncated streams, oversized headers, corrupt LZMA)
