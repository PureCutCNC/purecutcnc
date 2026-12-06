# Vectric Aspire `.3dClip` Binary File Format

> **Scope**: Reverse-engineered binary specification from Vectric Aspire `v12.010` toolpath preview exports ([Toolpath Preview front.3dClip](../Toolpath%20Preview%20front.3dClip) and [Toolpath Preview rear fence.3dClip](../Toolpath%20Preview%20rear%20fence.3dClip)).

---

## 1. Overview

A `.3dClip` file produced by **Vectric Aspire** stores a 3D clipart component tree, an embedded RGB preview thumbnail, and an **LZMA-compressed 2.5D single-valued `float32` heightfield** (Z-map / single-Z dexel grid).

> [!NOTE]
> Despite online documentation claiming `.3dClip` uses Microsoft OLE/Compound File Binary (`D0 CF 11 E0 A1 B1 1A E1`), Vectric Aspire `v12.010` `.3dClip` files use a **custom little-endian TLV chunked binary container** starting directly with chunk tag `(2, 1)` (`02 00 01 00 01 00 1a 00 00 00`).

---

## 2. Container Framing & The 4-Byte Trailer Rule

Every chunk begins with a **10-byte little-endian header** (`<HHHI`):

| Offset | Type | Field | Description |
| :--- | :--- | :--- | :--- |
| `0..2` | `uint16` | `tag_lo` | Primary chunk type ID |
| `2..4` | `uint16` | `tag_hi` | Sub-type / flags (`0` or `1`) |
| `4..6` | `uint16` | `version` | Chunk schema version (`1` in observed files) |
| `6..10` | `uint32` | `chunk_len` | Total chunk byte length **including** this 10-byte header (`payload_len = chunk_len - 10`) |

### Critical 4-Byte Trailer Quirk (`(9, 0)` and `(12, 0)`)

- **Standard metadata chunks** (`(2, 1)`, `(5, 0)`, `(4, 1)`, `(3, 0)`, `(3, 1)`, `(16, 0)`, `(6, 1)`, `(8, 0)`): the next sibling chunk starts immediately at `pos + chunk_len`.
- **Component metadata `(9, 0)` and component container `(12, 0)`**: each is followed by an **extra 4-byte `uint32` trailer** *not* included in `chunk_len`:
  - After an internal `(9, 0)` node header: `4` bytes hold `child_count` (`0` for a leaf relief node; `> 0` for a group with nested `(12, 0)` children).
  - After `(12, 0)` and after the root EOF `(9, 0)`: `4` bytes hold a trailing checksum/reference field.
  - **Parser rule**: Always advance by `pos += chunk_len + 4` when skipping `(9, 0)` or `(12, 0)`. Failing to add `+ 4` misaligns all subsequent reads by 4 bytes.

### UTF-16LE String Encoding

Strings inside chunks are length-prefixed UTF-16LE:
1. `uint8` encoding flag (`0x01`)
2. `uint16` `N` — **UTF-16 code unit (character) count**, *not* byte count
3. `2 * N` bytes of little-endian UTF-16 data (often NUL-padded, e.g., `N = 12` for `"Aspire\0\0\0\0\0\0"`)

---

## 3. Chunk Catalog & Container Hierarchy

```mermaid
flowchart TD
    Root["File Start (offset 0)"] --> C21["(2, 1) Document GUID (26 B)"]
    C21 --> C50["(5, 0) Creator UTF-16LE 'Aspire' (37 B)"]
    C50 --> C41["(4, 1) App Version 12.010 (14 B)"]
    C41 --> C30["(3, 0) Created Timestamp (18 B)"]
    C30 --> C31["(3, 1) Modified Timestamp (18 B)"]
    C31 --> C16["(16, 0) Document Flag = 2 (14 B)"]
    C16 --> C61["(6, 1) Embedded Preview PNG (14 + png_len B)"]
    C61 --> C12["(12, 0) Component Container (+4 B trailer)"]
    C12 --> C9a["(9, 0) Node Metadata (427 B + 4 B child_count)"]
    C9a --> C80["(8, 0) LZMA Relief Stream (26 + comp_len B)"]
    C12 --> C9b["(9, 0) Root Tree Node at EOF (427 B + 4 B trailer)"]
```

| Tag `(lo, hi)` | Size (bytes) | Trailer | Contents |
| :--- | :--- | :--- | :--- |
| `(2, 1)` | `26` | `0 B` | 16-byte Document GUID |
| `(5, 0)` | `37` | `0 B` | Creator string (`0x01`, `N=12` -> `"Aspire\0\0\0\0\0\0"`) |
| `(4, 1)` | `14` | `0 B` | Application version: `uint16 major = 12`, `uint16 minor = 10` (`v12.010`) |
| `(3, 0)` | `18` | `0 B` | Created timestamp (`uint64` Unix epoch seconds) |
| `(3, 1)` | `18` | `0 B` | Modified timestamp (`uint64` Unix epoch seconds) |
| `(16, 0)` | `14` | `0 B` | Document flag (`uint32 = 2`) |
| `(6, 1)` | `14 + png_len` | `0 B` | `uint32 png_len` followed by standard PNG (`89 50 4E 47 ...`). Observed: `512 × 401` 8-bit RGB with `tRNS = 00 00 00 00 00 00` black colorkey transparency. *Note: renders the entire sheet including unmachined `z_max` waste stock.* |
| `(12, 0)` | Variable | `+4 B` | Component container holding `(9, 0)` + `4B child_count` + either `(8, 0)` (leaf) or nested `(12, 0)` children |
| `(9, 0)` | `427` | `+4 B` | Component node metadata: 16 B GUID, UTF-16LE name (e.g. `"Toolpath Preview"`), combine mode & scale `1.0f`, unset 3D bbox sentinels (`DBL_MAX = 0x7fefffffffffffff`), two `3×3` `float64` affine/rotation matrices, and `float64` `(width, height, 0.0)` extents |
| `(8, 0)` | `26 + comp_len` | `0 B` | LZMA-compressed 2.5D relief heightfield stream |

---

## 4. Chunk `(8, 0)` Binary Layout & LZMA Decompression

| Offset (from `(8, 0)` start) | Type | Field | Description |
| :--- | :--- | :--- | :--- |
| `0..10` | `<HHHI` | Chunk header | `(8, 0, 1, c8_len)` where `c8_len == 26 + comp_len` |
| `10..12` | `uint16` | `sub_ver` | Sub-header version (`1`) |
| `12..16` | `uint32` | `comp_len` | Exact LZMA bitstream byte count |
| `16..17` | `uint8` | `comp_flag` | Compression method (`1` = LZMA) |
| `17..21` | `uint32` | `uncomp_len` | Exact decompressed byte count (`64 + nx * ny * 4`) |
| `21..26` | `5 bytes` | `lzma_props` | `5d 00 00 10 00` (`lc=3, lp=0, pb=2`, 1 MB dictionary `0x00100000`) |
| `26..26+comp_len` | `bytes` | `comp_stream` | Raw LZMA1 bitstream **without** an End-Of-Stream (EOS) marker |

### Decompression Rule (Python `lzma`)

Because Aspire omits the LZMA EOS marker, one-shot `lzma.decompress(...)` raises:
`_lzma.LZMAError: Compressed data ended before the end-of-stream marker was reached`.

Always prepend the 13-byte `FORMAT_ALONE` header (`lzma_props + struct.pack("<Q", uncomp_len)`) and decode with `LZMADecompressor(format=lzma.FORMAT_ALONE)` passing `max_length=uncomp_len`:

```python
lz_hdr = props + struct.pack("<Q", uncomp_len)
dec = lzma.LZMADecompressor(format=lzma.FORMAT_ALONE)
raw = dec.decompress(lz_hdr + comp_stream, max_length=uncomp_len)
```

---

## 5. Decompressed Relief Stream (64-Byte Header + Heightfield)

The decompressed buffer `raw` is always `64 + 4 * nx * ny` bytes.

### 5.1 64-Byte Grid Header (`<4I` + `<11fI`)

| Offset | Type | Field | Description |
| :--- | :--- | :--- | :--- |
| `0..4` | `uint32` | `version` | Grid header version (`2`) |
| `4..8` | `uint32` | `units_flag` | Units (`1` = inches) |
| `8..12` | `uint32` | `nx` | Grid width (columns along `+X`) |
| `12..16` | `uint32` | `ny` | Grid height (rows along `+Y`) |
| `16..20` | `float32` | `x_min` | Minimum X coordinate (inches) |
| `20..24` | `float32` | `y_min` | Minimum Y coordinate (inches) |
| `24..28` | `float32` | `x_max` | Maximum X coordinate (inches) |
| `28..32` | `float32` | `y_max` | Maximum Y coordinate (inches) |
| `32..36` | `float32` | `dx` | X sample spacing `(x_max - x_min) / nx` |
| `36..40` | `float32` | `dy` | Y sample spacing `(y_max - y_min) / ny` |
| `40..52` | `3 × float32` | `reserved` | `0.0, 0.0, 0.0` |
| `52..56` | `float32` | `z_min` | Floor Z (`0.0`) |
| `56..60` | `float32` | `z_max` | Stock thickness (e.g., `1.50"` or `1.25"`) |
| `60..64` | `uint32` | `tail_flag` | `1` |

### 5.2 Heightfield Data (`bytes 64 .. 64 + 4*nx*ny`)

- Stored as **row-major bottom-to-top** little-endian `float32` (`dtype='<f4'`), reshaped `(ny, nx)`:
  - Row `iy = 0` corresponds to `y_min`; row `iy = ny - 1` corresponds to `y_max`.
  - Column `ix = 0` corresponds to `x_min`; column `ix = nx - 1` corresponds to `x_max`.
  - Cell center coordinates: `X(ix) = x_min + (ix + 0.5) * dx`, `Y(iy) = y_min + (iy + 0.5) * dy`.
- **No `NaN` / `Inf` sentinels**: All samples are finite floats in `[z_min, z_max]`.

### 5.3 Toolpath-Preview Physical Z Semantics

1. **Unmachined waste stock vs. tangent carved peaks**:
   - Unmachined stock sits at bit-exact `Z == z_max` and is bounded by a sharp machined tool cliff (`0.50"–1.25"` drop).
   - Tall carved relief peaks can also tangentially kiss `Z == z_max` over a handful of pixels (`1–3` px) with virtually zero drop (`< 0.002"`) to adjacent pixels. Any waste-removal filter must distinguish true waste stock from carved apex kisses by boundary cliff height.
2. **Through-cut moat floor & ballnose stepover cusps**:
   - Profile/finishing passes cut moats down to `Z ≈ 0`, but ballnose stepover leaves microscopic floor cusps (`0.000006"–0.0008"`). Only a tiny fraction of cutout pixels are bit-exact `0.000000"`.
3. **Outer overcut / kerf collars**:
   - Where roughing and finishing toolpaths cut around a part inside waste stock, the outer wall of the moat consists of flat roughing steps (e.g. `0.25"`, `0.375"`, `0.75"`) plus the outer ballnose radius descending **monotonically** from `z_max` down to the `Z ≈ 0` moat floor.

---

## 6. Verified Project Files

| File | Grid (`nx × ny`) | Span (`X × Y`) | Pitch (`dx × dy`) | Stock `z_max` | Uncompressed Size |
| :--- | :--- | :--- | :--- | :--- | :--- |
| [Toolpath Preview front.3dClip](../Toolpath%20Preview%20front.3dClip) | `4523 × 3538` | `93.911" × 73.458"` | `0.02076" × 0.02076"` | `1.5000"` | `64,009,560 B` |
| [Toolpath Preview rear fence.3dClip](../Toolpath%20Preview%20rear%20fence.3dClip) | `12247 × 1306` | `75.000" × 8.000"` | `0.00612" × 0.00612"` | `1.2500"` | `63,978,392 B` |
