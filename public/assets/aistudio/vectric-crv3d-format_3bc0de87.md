# Vectric Aspire `.crv3d` Binary Format Specification

- **Target Software**: Vectric Aspire `12.010` (verified on `"heather low bookcase trim depth adjusted.crv3d"`, `460,222,976` bytes)
- **Container**: Microsoft OLE2 Compound File Binary (**MS-CFB**), **NOT** `.3dClip`'s 10-byte `<HHHI` TLV container
- **Byte Order**: Little-endian (`<` in Python `struct`) throughout all streams
- **Coordinate Units**: Inches (`1 unit = 1 inch`) for sheet dimensions, `2dDataV2` vectors, and `rlfModelRelief` heightfields

---

## 1. MS-CFB Container & Stream Catalog

A `.crv3d` file begins with the standard 8-byte OLE2 signature `D0 CF 11 E0 A1 B1 1A E1`. On a 16 GB RAM host, **never** read `Toolpaths/ToolpathData` (`345 MB`) or decompress all relief streams at once; read `ObjectData` relief payloads lazily via sector-aligned stream slices.

| Stream Path | Observed Size (B) | Role |
| :--- | ---: | :--- |
| `VersionData/Version` | `224` | Product name (`Aspire`), version (`12.010`), build date, license GUID |
| `PreviewData/Preview2D_GIF` | `5,029` | Embedded 2D sheet thumbnail (`GIF89a`) |
| `PreviewData/Preview3D_PNG` | `7,961` | Embedded 3D viewport thumbnail (`PNG`) |
| `SideData/Sides` | `537` | `sdSideManager` -> `sdSidePair` -> `sdMaterialSide` (`"Top"`, `"Bottom"` UUIDs) |
| `VectorData/MaterialSize` | `434` | Active material dimensions and origin metadata |
| `VectorData/DocumentData` | `139` | Document-level settings |
| `VectorData/2dDataV2` | `67,307,106` | `8` `vcCadLayer` layers, 2D vectors (`vdContour`), and `12` `vcCadSheet` definitions |
| `ModelObjects/ObjectData` | `43,909,767` | Part A (`56`-entry shared relief pool) + Part B (`12` sheets × `2` sides scene graphs) |
| `ModelSettings/Settings` | `9` | Modeling resolution / settings header |
| `Toolpaths/ToolpathData` | `345,360,132` | Precomputed toolpath trees & meshes (**skip for RAM safety**) |
| `Toolpaths/ToolpathDataEx` | `1,270` | Extended toolpath metadata |
| `Toolpaths/Simulation` | `1,184` | Toolpath simulation state |

```mermaid
flowchart LR
    CRV["heather low bookcase trim depth adjusted.crv3d<br/>(OLE2 MS-CFB, 438.9 MiB)"]
    CRV --> SIDES["SideData/Sides<br/>Top & Bottom UUIDs"]
    CRV --> VEC["VectorData/2dDataV2<br/>8 vcCadLayer + 12 vcCadSheet"]
    CRV --> OBJ["ModelObjects/ObjectData"]
    CRV -. "Skip (345 MB)" .-> TP["Toolpaths/ToolpathData"]

    OBJ --> PARTA["Part A: sdModelManager<br/>56 Shared Pool Entries<br/>(rlfModelRelief / cmMeshModel LZMA)"]
    OBJ --> PARTB["Part B: 12 Sheets x 2 Sides<br/>VectricModelManager Scene Graphs<br/>(cmInstanceNode -> Pool GUID)"]
```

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
- **`utUuid`**: `<I 6>` `"utUuid"` + `Vectric__Version(1)` + `<I 36>` ASCII UUID string.

### Critical Cyclic `m_pParent` <-> `m_children` Rule
Inside `ObjectData` Part B, `VectricModelManager`'s first child (`cmLevelNode`) serializes `m_pParent`, which triggers **inline** serialization of `cmRootNode` and all sibling `cmLevelNode`s before returning to `VectricModelManager`'s remaining children (which are emitted as `OB_REF` back-pointers). **Always register `objects[obj_slot] = node` immediately upon reading `m_guid`, before recursing into `m_pParent`.**

---

## 3. `ModelObjects/ObjectData` Binary Layout

### 3.1 Part A: `sdModelManager` Shared Asset Pool
1. **Preamble**: `<I` (`3`), `16B` GUID, `<IB`, `"sdModelManager"`, `Vectric__Version(2)`, `<I pool_count>` (`56`).
2. **Per Pool Entry (`0..pool_count-1`)**:
   - `vmmObjectNode` (`<II` ver/flags) -> `cmModelNode` (`ver=14`, `meta_cnt`).
   - Optional metadata (`meta_cnt` entries):
     - `"ModelImport"`: stores original STL/model source path (`CStringW`, e.g. `D:\3d assets\*.stl`) as `stl_hint`.
     - `"CreateShape"`: stores parametric shape profile (`vdContour`).
   - `<IBIIB>` + `<I len><ASCII rcls>` (`"rlfModelRelief"` or `"cmMeshModel"` — **both** embed an LZMA relief heightfield).
   - **LZMA Relief Block**: `<III>` (`u0=0`, `uncomp_len`, `props_len=5`) + `5B props` + `<I comp_len>` + `comp_len` EOS-less `FORMAT_ALONE` LZMA bytes (prepend `props + struct.pack("<Q", uncomp_len)` to decompress with `lzma.FORMAT_ALONE`).
   - Post-LZMA trailer: `45B` (`cmMeshModel`) or `78B` (`rlfModelRelief`).

### 3.2 Decompressed 64-Byte Relief Header & Sentinel
Every decompressed pool relief begins with a 64-byte header followed by `nx * ny` little-endian `float32` heights (row-major `Y` outer, `X` inner):

| Offset | Type | Field | Description |
| :--- | :--- | :--- | :--- |
| `0x00` | `<4I` | `ver, units, nx, ny` | Grid version (`5`), units (`1`=in), width `nx`, height `ny` |
| `0x10` | `<4f` | `x_min, y_min, x_max, y_max` | Local bounding box (`x_min=0, y_min=0`) |
| `0x20` | `<2f` | `dx, dy` | Native pool pixel pitch (`(x_max - x_min) / nx`, `(y_max - y_min) / ny`) |
| `0x28` | `<2f` | `ox, oy` | Pool local origin offset (`pool_x = ox + x_min + (ix + 0.5)*dx`) |
| `0x30` | `<f` | `r2` | Optional internal Z reference |
| `0x34` | `<2f` | `z_min, z_max` | Raw height bounds in pool space |
| `0x3C` | `<I` | `tail_flag` | Flags (`0`) |
| `0x40` | `<f4[ny,nx]` | `z_grid` | **`0x4B18967F` (`9999999.0f`) = outside-footprint transparent sentinel**; `0.0f` = valid material height |

### 3.3 Part B: Per-Sheet Scene Graph & `cmNode` (`ver=14`) Layout
After the pool: `<I sheet_cnt>` (`12`), then per sheet `<IB>`, `utUuid` (`sheet_uuid`), `<I side_cnt>` (`2`), and per side a `VectricModelManager` tree followed by a side footer containing `<d side_d_val>` (Material Setup modeling-plane Z position).

| `cmNode` Field | Size / Type | Notes |
| :--- | :--- | :--- |
| `ver` | `<I` (`14`) | Node schema version |
| `guid` | `16B` | Little-endian GUID |
| `f5` | `5B` | Flags |
| `m1`, `m2` | `9d`, `9d` | Row-major `3x3` `float64` affine (`m1`: pool -> sheet; `m2`: inverse) |
| `m_pParent` | `ob_tag` | Cyclic parent pointer (pre-register `objects[slot]` first!) |
| `bb1`, `bb2` | `4d`, `4d` | Pre-transform pool bbox `[ox+x_min, oy+y_min, ...]` and post-transform sheet bbox |
| `f_scale1`, `f_base_z` | `<f`, `<f` | Shape height multiplier `f_scale1` + unscaled base Z height `f_base_z` |
| `params` | `utParameterList*` | Variable-length parameter list (`0x0000` if NULL) |
| `tail94` | `94B` | `+8:<f f_zscale>`, `+12:<B tilt_on>`, `+13:<5d tilt_deg, tx0, ty0, tx1, ty1>`, `+53:<B fade_on>`, `+54:<d fade_amt>`, `+62:<4d>` |
| `name` | `CStringW` | Component / Level / Group display name |
| `post45` | `45B` | `+0:<B vis>`, `+1:<I cmode>`, `+5:16B guid`, `+21:<2f p45_ff>` (placed `[z_min, z_max]`), `+29:<2d>` |
| `b_meta, meta_cnt` | `<BI` | Metadata count (`0` in Part B) |

Class-specific suffixes:
- **Container nodes** (`VectricModelManager`, `cmRootNode`, `cmLevelNode`, `cmGroupNode`): `<II ver_grp=6, child_cnt>` + `child_cnt` child tags, plus:
  - `cmLevelNode`: `<HIBI>` (`effect_cnt`) + effects (`LevelEffectDefault` `ver=1`, or `LevelEffectMirror` `ver=1` `<II ma, mb>`).
  - `cmGroupNode`: `<H>` (`2B`).
  - `cmRootNode`: `<HI>` (`6B`).
- **`cmInstanceNode`**: `<I 5>`, `16B ref_guid` (pool `cmModelNode` GUID), `<fB f_inst, b_inst>`.

```mermaid
flowchart TD
    VMM["VectricModelManager (cmode=3: Merge High)"]
    VMM --> L1["cmLevelNode 'Mirrored' (cmode=3)<br/>Effect: LevelEffectMirror(ma=1, mb=2)"]
    VMM --> L2["cmLevelNode 'Central Lily' (cmode=3)"]
    L1 --> I1["cmInstanceNode 'acanthus-8' (cmode=0: Add)<br/>m1 affine + f_zscale + f_scale1 + f_base_z + tilt"]
    L1 --> I2["cmInstanceNode 'acanthus-14' (cmode=0: Add)<br/>tilt_on=1, tilt_deg=-5.0"]
    L2 --> I3["cmInstanceNode 'Peony...' (cmode=0: Add)<br/>f_base_z=0.100"]
    I1 -. "ref_guid" .-> P1["Pool #k (rlfModelRelief LZMA)"]
    I2 -. "ref_guid" .-> P2["Pool #m (rlfModelRelief LZMA)"]
    I3 -. "ref_guid" .-> P3["Pool #n (rlfModelRelief LZMA)"]
```

---

## 4. Exact Compositing & Coordinate Math

1. **Sheet -> Pool Pixel Mapping**:
   Given sheet cell center $(x_s, y_s)$ and effective instance transform $M = M_{\text{parent}} \cdot m_1$:
   $$\begin{bmatrix} p_x \\ p_y \\ 1 \end{bmatrix} = M^{-1} \begin{bmatrix} x_s \\ y_s \\ 1 \end{bmatrix}, \quad f_x = \frac{p_x - (o_x + x_{\min})}{dx} - 0.5, \quad f_y = \frac{p_y - (o_y + y_{\min})}{dy} - 0.5$$
2. **Sentinel-Safe Bilinear Interpolation**:
   Exclude any of the 4 neighbor samples with `z >= 1e6` (`0x4B18967F`) from the weight sum `wsum`; if `wsum == 0`, return `np.nan` (never leak `9999999.0f`).
3. **Z Scaling, Base Height & Tilt**:
   $$z_{\text{placed}} = z_{\text{raw}} \cdot f_{\text{zscale}} \cdot f_{\text{scale1}} + f_{\text{base\_z}} \cdot f_{\text{zscale}} + \Delta z_{\text{tilt}}$$
   where if `tilt_on != 0`, $\Delta z_{\text{tilt}} = d_{\text{along}} \cdot \tan(\theta_{\text{deg}}) \cdot f_{\text{zscale}} \cdot f_{\text{scale1}}$ along $(tx_0, ty_0) \to (tx_1, ty_1)$ in pool space.
4. **Combine Modes (`post45[1:5]`)**:
   - `0`: `Add` ($A + B$)
   - `1`: `Subtract` ($A - B$)
   - `2`: `Merge Low` ($\min(A, B)$)
   - `3`: `Merge High` ($\max(A, B)$)
   - `4`: `Multiply` ($A \cdot B$)
   Pixels where only one operand is non-`NaN` take that operand directly (`-B` for `Subtract`).
5. **`LevelEffectMirror(ma, mb)`**:
   Reflects sheet query coordinates across sheet center (`ma=1`: $x' = x_{\min} + x_{\max} - x_s$; `ma=2`: $y' = y_{\min} + y_{\max} - y_s$) and combines the mirrored level pass using `Merge High` (`mb=2`).

---

## 5. `SideData/Sides` & `VectorData/2dDataV2`

- **`SideData/Sides`**: `sdSideManager` -> `sdSidePair` -> 2 × `sdMaterialSide` mapping `"top"` (`00f2b281-...`) and `"bottom"` (`8de3e0a6-...`) UUIDs.
- **`VectorData/2dDataV2`**:
  - `<III>` (`2, 5, layer_cnt=8`) -> `layer_cnt` × `vcCadLayer` (`guid`, `CStringW name`, `9B`, `u8 visible`, `ent_cnt` × `vcCadObject`, `3B`).
  - `vcCadObject` (`ver=10`): `ent_guid`, `layer_guid`, `24B`, `utParameterList*`, `side_uuid`, `bb4`, `mat3` (`3x3` `f64`), `sheet_uuid`, `sub_ver`, followed by class-specific payload:
    - `vcCadPolyline` (`sub_ver=2`) / `vcCadContour` (`sub_ver=2`): `vdContour` (`ver=7`, `<id>` + `u8 closed` + `9B` + `span_cnt` spans: `0`=line, `1`=bulge arc, `2`=cubic bezier, plus `16B` GUID + `<iH>` + `tab_cnt` `vcToolpathTab`s).
    - `vcCadObjectGroup` (`sub_ver=1`): `child_cnt` nested `vcCadObject`s.
    - `vcCadModelPreview` (`sub_ver=6`) / `vcCadToolpathPreview` (`sub_ver=4`): preview proxy bitmaps/contours (excluded from 2D CAD design vectors).
  - Footer: `16B active_layer_guid`, `<II u2=2, sheet_cnt=12>`, `12` × `vcCadSheet` (`ver=3`, `sheet_uuid`, `CStringW name`, `<IBB>`, `bbox6 = [x0, y0, -thickness, x1, y1, 0.0]`, `16B`, `side_cnt` × `mcMaterialSideData`, `mcRotaryMaterialData`), and active sheet UUID.

---

## 6. Ground-Truth Verification Summary (`tools/vectric_io.py`)

Verified via `open_crv3d_sheet` in tiled mode (lazy LRU `ReliefCache` <= 32 MB peak on 16 GB host):

| Sheet | Bounds (in) | `stock_z` (in) | Comps / 2D Vecs | Composited Z Range (in) | Ground-Truth Comparison |
| :--- | :--- | :--- | :---: | :--- | :--- |
| `"bookcase front"` | `(0.0, 0.0, 93.9112, 73.4583)` | `(0.0, 1.5)` | `30` / `9` | `[0.0004, 1.2376]` | `book case front.stl` `[0.0, 1.2380]`; `.3dClip` median diff `-0.0035"`, residual `abs_p50 = 0.0161"` |
| `"rear fence revised"` | `(0.0, 0.0, 75.0, 8.0)` | `(0.0, 1.25)` | `9` / `2` | `[-0.1458, 0.5609]` | `.3dClip` (shifted by Material Setup offset `+0.4604"`): residual `abs_p50 = 0.0184"` |
| `"bookcase corner"` | `(0.0, 0.0, 18.3185, 31.0)` | `(0.0, 0.5)` | `12` / `6` | `[0.0004, 0.4065]` | Every component matches `p45_ff` bounds to `<= 0.0004"` |
