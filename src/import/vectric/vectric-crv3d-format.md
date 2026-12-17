# Vectric `.crv3d` & `.crv` Binary Format Specification

- **Scope**: Binary specification derived from inspecting self-created `.crv3d` files (Aspire `10.5`–`12.010`) and `.crv` files (VCarve / Cut2D `12.5`–`12.7`).
- **Container**: Microsoft OLE2 Compound File Binary (**MS-CFB**), **NOT** `.3dClip`'s 10-byte `<HHHI` TLV container.
- **Byte Order**: Little-endian (`<`) throughout all streams.
- **Coordinate Units**: Determined by the `MaterialSize` header byte 4 (`0x00` = inches, `0x01` = millimeters), present both in top-level `VectorData/MaterialSize` and embedded inside each `vcCadSheet` (`<I ver=8><B isMetric><B flag><6d bbox>`). Sheet dimensions, `2dDataV2` vectors, 3D scene transforms, and `ModelObjects/ObjectData` pool reliefs (`rlfModelRelief` and `cmMeshModel`) all use the sheet/document's native units (both classes write `u32[1] = 1` in both inch and metric files). The parser and `PoolReliefCache` normalize all parsed coordinates to canonical inches.
- **Double-Sided Flip Direction**: `VectorData/MaterialSize` `u32@0x42` (and `vcCadSheet` `tailBytes` `+12`) encodes `flipDirection`: `1` = Horizontal (left-to-right flip about Y), `0` = Vertical (top-to-bottom flip about X). Bottom-side 2D contours and 3D reliefs are un-mirrored / half-turned into canonical stock space using this axis.
- **Aspire 9.0–10.5 Schema Deltas**: `2dDataV2` uses `u1=4` and `vcCadSheet` `ver=2` (single sheet); `vcCadObject` `ver=8` (Aspire 9.0–9.5) omits `bb4` and `mat3`, while `ver=9` (Aspire 10.0–10.5) omits per-entity `sheet_uuid`. `ModelObjects/ObjectData` uses `sdModelManager` `ver=1` (single-sheet Part B without `sheet_cnt`/`sheet_uuid`), `cmNode` `ver=13` (omits `<I meta_cnt>`), `ver_grp=4|5|6`, and `level_ver=2|3|4`.
- **Aspire 6.5–8.0 Schema Deltas**: Single-sided only (no `SideData/Sides`). `2dDataV2` uses `u1=2` (`6.5`) or `u1=3` (`7.5`/`8.0`), `vcCadObject` `baseVer=5|6|7` (no `sideUuid`, `bb4`/`mat3`, or `sheetUuid`; `baseVer=5` skips `4B`, `6` skips `24B`, `7` skips `28B`), `vdContour` `ver=3|4` with MFC polymorphic span objects (`vdLineSpan`, `vdArcSpan`, `vdBezierSpan`, `vdTabLineSpan`, and base `vdSpan` `subSpanVer=5` with 48B endpoints and no 4B `spanFlags`; `ver=3` omits 2B `aux` before `tabCount`), `txtBlock` (`charVer=3` 73B tail, `lineVer=1` 32B/line + 20B pre-`txtBaseCurve`), and a `116B` bbox/transform block before `<I sheet_cnt=1><vcCadSheet ver=2>`. `ModelObjects/ObjectData` writes the scene graph first (`<I 2>` + `VectricModelManager` `vmmVer=2|3`, `cmNodeVer=11` `29B` post / `12` `45B` post, `ver_grp=3` `1B` trailer; Aspire 8.0 adds `cmLevelNode` `level_ver=1` + cyclic `cmRootNode`), followed by `<I pool_count>` × (`vmmObjectNode` + `cmModelNode` + `<I model_ver=2|3>` + `9B` + LZMA + `3B`/`45B` trailer), `rlfDrawableRelief`, and the stream-end `modelingPlaneZ` footer (`01 00*8 ff ff ff 00 <f64> <CStringW>`). Pre-Aspire 6.5 files (`2dDataV2` `u1 < 2`) are rejected with `unsupported-version`.

---

## 1. MS-CFB Container & Stream Catalog

A `.crv3d` file begins with the standard 8-byte OLE2 signature `D0 CF 11 E0 A1 B1 1A E1`. Read `ObjectData` relief payloads lazily via sector-aligned stream slices and skip `Toolpaths/ToolpathData` completely so large files stay within browser memory budgets.

| Stream Path | Role |
| :--- | :--- |
| `VersionData/Version` | Product name (`Aspire`, `VCarve Pro`, `VCarve Desktop`, `Cut2D Pro`, `Cut2D Desktop`), version (`12.010`, `12.511`, `12.70261107 Beta`), build date, license info |
| `PreviewData/Preview2D_GIF` | Embedded 2D sheet thumbnail (`GIF89a`) |
| `PreviewData/Preview3D_PNG` | Embedded 3D viewport thumbnail (`PNG`; omitted in 2D-only / `.crv` files) |
| `AssemblyData/Meshes` | Optional V13 assembly metadata stream (ignored on import) |
| `SideData/Sides` | `sdSideManager` -> `sdSidePair` -> `sdMaterialSide` (`"Top"`, `"Bottom"` UUIDs) |
| `VectorData/MaterialSize` | Active material dimensions and origin metadata |
| `VectorData/DocumentData` | Document-level settings |
| `VectorData/2dDataV2` | `vcCadLayer` layers, 2D vectors (`vdContour`), and `vcCadSheet` definitions |
| `ModelObjects/ObjectData` | Part A (shared relief pool) + Part B (per-sheet × per-side scene graphs) |
| `ModelSettings/Settings` | Modeling resolution / settings header |
| `Toolpaths/ToolpathData` | Precomputed toolpath trees & meshes (skipped on import) |
| `Toolpaths/ToolpathDataEx` | Extended toolpath metadata |
| `Toolpaths/Simulation` | Toolpath simulation state |

---

## 2. Stateful Microsoft MFC `CArchive` Serialization

Both `ModelObjects/ObjectData` and `VectorData/2dDataV2` are serialized via Microsoft MFC `CArchive` with a **1-based unified `m_pLoadArray`** (slot `0` reserved for `NULL`) that indexes **both** `CRuntimeClass` definitions and `CObject*` instance back-pointers in stream order.

| Tag (`<H`) | Meaning | Action on `m_pLoadArray` |
| :--- | :--- | :--- |
| `0x0000` | `NULL` pointer | None |
| `0xFFFF` | `NewClassTag`: `<H schema><H len><ASCII>` | Append `("class", name)` then `("obj", name)`; return `("new", name, obj_slot)` |
| `0x8000 \| idx` | `wClassTag` (`idx < 0x7FFF`) | Lookup class at `load_array[idx]`; append `("obj", name)`; return `("new", name, obj_slot)` |
| `0x7FFF` | `wBigObjectTag`: followed by `<I dw>` | If `dw & 0x80000000`: new instance of class `dw & 0x7FFFFFFF`; else `("ref", name, dw)` |
| `1..0x7FFE` | `OB_REF` back-pointer | Return `("ref", name, w)` |

### Primitive Helpers Interleaved in `CArchive`
- **`CStringW`**: `FF FE FF` prefix + `u8 len` (if `0xFF`, `u16 len`; if `0xFFFF`, `u32 len`) + `len * 2` UTF-16LE bytes.
- **`Vectric__Version`**: `<I 16>` `"Vectric__Version"` + `<I version>`.
- **`utUuid`**: `<I 6>` `"utUuid"` + `Vectric__Version(1)` + `<I 36>` ASCII UUID string (or inline 16B UUID in newer variants).

### Critical Cyclic `m_pParent` <-> `m_children` Rule
Inside `ObjectData` Part B, `VectricModelManager`'s first child (`cmLevelNode`) serializes `m_pParent`, which triggers **inline** serialization of `cmRootNode` and all sibling `cmLevelNode`s before returning to `VectricModelManager`'s remaining children (which are emitted as `OB_REF` back-pointers). **Always register `objects[obj_slot] = node` immediately upon reading `m_guid`, before recursing into `m_pParent`.**

---

## 3. `ModelObjects/ObjectData` Binary Layout

### 3.1 Part A: `sdModelManager` Shared Asset Pool
1. **Preamble**: `<I` (`3`), `16B` GUID, `<IB`, `"sdModelManager"`, `Vectric__Version(2)`, `<I pool_count>`.
2. **Per Pool Entry (`0..pool_count-1`)**:
   - `vmmObjectNode` (`<II` ver/flags) -> `cmModelNode` (`ver=14`, `meta_cnt`).
   - Optional metadata (`meta_cnt` entries), e.g. `"ModelImport"` or `"CreateShape"`.
   - `<IBIIB>` + `<I len><ASCII rcls>` (`"rlfModelRelief"` for sculpted Aspire reliefs, or `"cmMeshModel"` for embedded 3D clipart meshes in `.crv` and `.crv3d` — **both** embed an EOS-less LZMA1 `float32` relief heightfield).
   - **LZMA Relief Block**: `<III>` (`u0=0`, `uncomp_len`, `props_len=5`) + `5B props` + `<I comp_len>` + `comp_len` EOS-less `FORMAT_ALONE` LZMA bytes.
   - Post-LZMA trailer: `45B` (`cmMeshModel`) or `78B` (`rlfModelRelief`).
   - 2D-only `.crv` files (e.g. Cut2D) have `pool_count = 0` in `ModelObjects/ObjectData`.

### 3.2 Decompressed 64-Byte Relief Header & Sentinel
Every decompressed pool relief begins with a 64-byte header followed by `nx * ny` little-endian `float32` heights (row-major `Y` outer, `X` inner):

| Offset | Type | Field | Description |
| :--- | :--- | :--- | :--- |
| `0x00` | `<4I` | `ver, flags, nx, ny` | Grid version (`2` for `.3dClip` and `cmMeshModel`; `2` or `5` for `rlfModelRelief`), flags/units word (`1` in both inch and metric `.crv3d`/`.crv` pools; uses sheet `MaterialSize` units), width `nx`, height `ny` |
| `0x10` | `<4f` | `x_min, y_min, x_max, y_max` | Local bounding box (`x_min=0, y_min=0`) |
| `0x20` | `<2f` | `dx, dy` | Native pool pixel pitch (`(x_max - x_min) / nx`, `(y_max - y_min) / ny`) |
| `0x28` | `<2f` | `ox, oy` | Pool local origin offset (`pool_x = ox + x_min + ix * dx`) |
| `0x30` | `<f` | `r2` | Optional internal Z reference |
| `0x34` | `<2f` | `z_min, z_max` | Raw height bounds in pool space (`cmMeshModel` commonly writes `z_max = 9999999.0f`; recomputed from valid non-sentinel samples) |
| `0x3C` | `<I` | `tail_flag` | Flags (`0` or `1`) |
| `0x40` | `<f4[ny,nx]` | `z_grid` | **`0x4B18967F` (`9999999.0f`) = outside-footprint transparent sentinel**; `0.0f` = valid material height |

### 3.3 Part B: Per-Sheet Scene Graph & `cmNode` (`ver=14`) Layout
After the pool: `<I sheet_cnt>`, then per sheet `<IB>`, `utUuid` (`sheet_uuid`), `<I side_cnt>`, and per side a `VectricModelManager` tree followed by a side footer containing `<d side_d_val>` (Material Setup modeling-plane Z position).

| `cmNode` Field | Size / Type | Notes |
| :--- | :--- | :--- |
| `ver` | `<I` (`14`) | Node schema version |
| `guid` | `16B` | Little-endian GUID |
| `f5` | `5B` | `<B flag><I combine_mode>` (`0`=Add, `1`=Subtract, `2`=Merge High, `3`=Merge Low, `4`=Multiply) |
| `m1`, `m2` | `9d`, `9d` | Row-major `3x3` `float64` affine (`m1`: pool -> sheet; `m2`: inverse) |
| `m_pParent` | `ob_tag` | Cyclic parent pointer (pre-register `objects[slot]` first!) |
| `bb1`, `bb2` | `4d`, `4d` | Pre-transform pool bbox and post-transform sheet bbox |
| `f_scale1`, `f_base_z` | `<f`, `<f` | Shape height multiplier `f_scale1` + unscaled base Z height `f_base_z` |
| `params` | `utParameterList*` | Variable-length parameter list (`0x0000` if NULL) |
| `tail94` | `94B` | `+8:<f f_zscale>`, `+12:<B tilt_on>`, `+13:<5d tilt_deg, tx0, ty0, tx1, ty1>`, `+53:<B fade_on>`, `+54:<d fade_amt>`, `+62:<4d>` |
| `name` | `CStringW` | Component / Level / Group display name |
| `post45` | `45B` | `+0:<B vis>`, `+1:<I node_kind>`, `+5:16B guid`, `+21:<2f p45_ff>` (placed `[z_min, z_max]`), `+29:<2d>` |
| `b_meta, meta_cnt` | `<BI` | Metadata count |

Class-specific suffixes:
- **Container nodes** (`VectricModelManager`, `cmRootNode`, `cmLevelNode`, `cmGroupNode`): `<II ver_grp=6, child_cnt>` + `child_cnt` child tags, plus:
  - `cmLevelNode`: `<HIBI>` (`effect_cnt`) + effects (`LevelEffectDefault` `ver=1`, `LevelEffectMirror` `ver=1` `<II ma, mb>`, or `LevelEffectCrop` `ver=1` `<II>` + `vdContourGroup` + 17B trailer + `veEntityGroup`).
  - `cmGroupNode`: `<H>` (`2B`).
  - `cmRootNode`: `<HI>` (`6B`).
- **`cmInstanceNode`**: `<I 5>`, `16B ref_guid` (pool `cmModelNode` GUID), `<fB f_inst, b_inst>`.

---

## 4. Exact Compositing & Coordinate Math

1. **Sheet -> Pool Pixel Mapping**:
   Given sheet sample `(xs, ys)` and effective instance transform `M = M_parent * m1`, invert `M` to map `(xs, ys)` into pool coordinates `(px, py)`, then sample at `fx = (px - (ox + x_min)) / dx`, `fy = (py - (oy + y_min)) / dy`. Composited sheet reliefs are clipped to the active sheet material bounds `[x0, x1] × [y0, y1]`.
2. **Sentinel-Safe Bilinear Interpolation**:
   Exclude any of the 4 neighbor samples with `z >= 1e6` (`0x4B18967F`) from the weight sum `wsum`; if `wsum < 0.5`, return transparent.
3. **Z Scaling, Base Height & Tilt**:
   `z_placed = z_raw * f_zscale * f_scale1 + f_base_z * f_zscale + delta_z_tilt`.
4. **Combine Modes (`f5[1:5]`)**:
   - `0`: `Add` (`A + B`)
   - `1`: `Subtract` (`A - B`)
   - `2`: `Merge High` (`max(A, B)`)
   - `3`: `Merge Low` (`min(A, B)`)
   - `4`: `Multiply` (`A * B`; multiplying against transparent remains transparent)
5. **`LevelEffectMirror(ma, mb)` & `LevelEffectCrop`**:
   `LevelEffectMirror` reflects sheet query coordinates across sheet center (`ma=1`: X mirror; `ma=2`: Y mirror) and combines the mirrored level pass using `combineModeFromCode(mb)` (e.g., `mb=2` = `Merge High`). `LevelEffectCrop` is parsed in the `CArchive` stream to preserve alignment, not applied to composited relief pixels, and flagged in the conversion report (`level-crop-omitted`).
6. **Mixed-resolution sheet compositing**:
   When a multi-component sheet combines large reliefs with high-DPI `cmMeshModel` clipart whose union grid exceeds 16M cells, compositing resamples onto a sheet-budgeted grid within 16M cells and reports `reliefs-resampled` in the conversion report.

---

## 5. `SideData/Sides` & `VectorData/2dDataV2`

- **`SideData/Sides`**: `sdSideManager` -> `sdSidePair` -> 2 × `sdMaterialSide` mapping `"top"` and `"bottom"` UUIDs.
- **`VectorData/2dDataV2`**:
  - `<III>` (`2, 5, layer_cnt`) -> `layer_cnt` × `vcCadLayer` (`guid`, `CStringW name`, `9B`, `u8 visible`, `ent_cnt` × `vcCadObject`, `3B`).
  - `vcCadObject` (`ver=10`): `ent_guid`, `layer_guid`, `24B`, `utParameterList*`, `side_uuid`, `bb4`, `mat3` (`3x3` `f64`), `sheet_uuid`, `sub_ver`, followed by class-specific payload:
    - `vcCadPolyline` (`sub_ver=2`) / `vcCadContour` (`sub_ver=2`, or V13 `sub_ver=5`): `vdContour` (`ver=7`, `<id>` + `u8 closed` + `9B` + `span_cnt` spans: `0`=line, `1`=bulge arc, `2`=cubic bezier, `baseSpanVer=2` or V13 `baseSpanVer=3` with +8B header field, plus `16B` GUID + `<iH>` — or V13 `<u16 1>` + `16B` aux GUID — + `tab_cnt` `vcToolpathTab`s). Span coordinates are already stored in sheet space.
    - `vcCadObjectGroup` (`sub_ver=1`): `child_cnt` nested `vcCadObject`s.
    - `txtBlock` (`sub_ver=6`): `txtLine` -> `txtWord` -> `txtChar` (`vdContourGroup` glyph outlines + advance/origin/kerning metrics) + `txtBaseCurve` (`vdContour` baseline or curve guide), placed with `utParameterList` (`_txtblk*`) and `vcCadObject.mat3`.
    - `vcCadModelPreview` (`sub_ver=6`) / `vcCadToolpathPreview` (`sub_ver=4`): preview proxy bitmaps/contours (excluded from 2D CAD design vectors).
  - Footer: `16B active_layer_guid`, `<II u2=2|3, sheet_cnt>`, `sheet_cnt` × `vcCadSheet` (`ver=3|4`, `sheet_uuid`, `CStringW name`, `<I mat_ver=8><B is_metric><B flag>`, `bbox6 = [x0, y0, -thickness, x1, y1, 0.0]`, `16B`, `side_cnt` × `mcMaterialSideData`, `mcRotaryMaterialData`), and active sheet UUID.
