# Vectric `.3dClip` Binary File Format

> **Scope**: Binary specification derived from inspecting self-created `.3dClip` files (Vectric `v12.010` format).

---

## 1. Overview

A `.3dClip` file stores a 3D clipart component tree, an embedded RGB preview thumbnail, and an **LZMA-compressed 2.5D single-valued `float32` heightfield** (Z-map / single-Z dexel grid).

> [!NOTE]
> `.3dClip` files use a **custom little-endian TLV chunked binary container** starting directly with chunk tag `(2, 1)` (`02 00 01 00 01 00 1a 00 00 00`) rather than Microsoft OLE/Compound File Binary.

---

## 2. Container Framing & The 4-Byte Trailer Rule

Every chunk begins with a **10-byte little-endian header** (`<HHHI`):

| Offset | Type | Field | Description |
| :--- | :--- | :--- | :--- |
| `0..2` | `uint16` | `tag_lo` | Primary chunk type ID |
| `2..4` | `uint16` | `tag_hi` | Sub-type / flags (`0` or `1`) |
| `4..6` | `uint16` | `version` | Chunk schema version (`1` in observed files) |
| `6..10` | `uint32` | `chunk_len` | Total chunk byte length **including** this 10-byte header (`payload_len = chunk_len - 10`) |

### Critical 4-Byte Length Deficit (`(9, 0)`, `(10, 0)`, and `(12, 0)`)

- **Standard metadata chunks** (`(2, 1)`, `(5, 0)`, `(4, 1)`, `(3, 0)`, `(3, 1)`, `(16, 0)`, `(6, 1)`, `(8, 0)`): the next sibling chunk starts immediately at `pos + chunk_len`.
- **Component node `(9, 0)`, level/root node `(10, 0)`, and component container `(12, 0)`**: `chunk_len` is 4 bytes shorter than the actual byte span of the chunk (the trailing 4 bytes hold the end of the referenced/child GUID or `child_count`, and `(12, 0)` inherits that 4-byte deficit from its inner `(9, 0)`):
  - **Parser rule**: Always advance by `pos += chunk_len + 4` for `(9, 0)`, `(10, 0)`, and `(12, 0)`, and bound `(12, 0)` child reads to `pos + chunk_len + 4`. Failing to add `+ 4` misaligns all subsequent reads by 4 bytes.

### UTF-16LE String Encoding

Strings inside chunks are length-prefixed UTF-16LE:
1. `uint8` encoding flag (`0x01`)
2. `uint16` `N` — **UTF-16 code unit (character) count**, *not* byte count
3. `2 * N` bytes of little-endian UTF-16 data (often NUL-padded)

---

## 3. Chunk Catalog & Container Hierarchy

| Tag `(lo, hi)` | Size (bytes) | Trailer | Contents |
| :--- | :--- | :--- | :--- |
| `(2, 1)` | `26` | `0 B` | 16-byte Document GUID |
| `(5, 0)` | `37` | `0 B` | Creator string (`0x01`, UTF-16LE) |
| `(4, 1)` | `14` | `0 B` | Application version: `uint16 major`, `uint16 minor` |
| `(3, 0)` | `18` | `0 B` | Created timestamp (`uint64` Unix epoch seconds) |
| `(3, 1)` | `18` | `0 B` | Modified timestamp (`uint64` Unix epoch seconds) |
| `(16, 0)` | `14` | `0 B` | Document flag (`uint32 = 2`) |
| `(6, 1)` | `14 + png_len` | `0 B` | `uint32 png_len` followed by standard PNG (`89 50 4E 47 ...`) |
| `(12, 0)` | Variable | `+4 B` | Component container holding `(9, 0)` + `4B child_count` + either `(8, 0)` (leaf) or nested `(12, 0)` children |
| `(9, 0)` | Variable | `+4 B` | Component node metadata: `uint16 sub_ver=1`, 16 B GUID, UTF-16LE name, visibility, `scale1`/`baseZ`/`zScale`, combine mode (`0..4`), two `3×3` `float64` affine matrices (`m1`, `m2`), `bb1`/`bb2`, `parent_guid`, and 16 B `ref_model_guid` (non-zero on top-level scene instances referencing a `(12, 0)` pool model) |
| `(10, 0)` | Variable | `+4 B` | Level / root tree container node with `parent_guid`, `child_count`, and child GUID list |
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

Because the LZMA EOS marker is omitted, prepend the 13-byte `FORMAT_ALONE` header (`lzma_props + uint64_le(uncomp_len)`) and decode exactly `uncomp_len` bytes.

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
| `40..48` | `2 × float32` | `ox, oy` | Pool world origin offset (`X = ox + x_min + (ix + 0.5) * dx`) |
| `48..52` | `float32` | `reserved` | `0.0` |
| `52..56` | `float32` | `z_min` | Floor Z (or `9999999.0` sentinel when unset; scan non-sentinel samples) |
| `56..60` | `float32` | `z_max` | Stock thickness / max Z (or `9999999.0` sentinel when unset; scan non-sentinel samples) |
| `60..64` | `uint32` | `tail_flag` | `1` |

### 5.2 Heightfield Data (`bytes 64 .. 64 + 4*nx*ny`)

- Stored as **row-major bottom-to-top** little-endian `float32` (`<f4`), shaped `(ny, nx)`:
  - Row `iy = 0` corresponds to `y_min`; row `iy = ny - 1` corresponds to `y_max`.
  - Column `ix = 0` corresponds to `x_min`; column `ix = nx - 1` corresponds to `x_max`.
  - Cell center coordinates: `X(ix) = x_min + (ix + 0.5) * dx`, `Y(iy) = y_min + (iy + 0.5) * dy`.
- All samples are finite floats in `[z_min, z_max]`.

### 5.3 Toolpath-Preview Physical Z Semantics

1. **Unmachined waste stock vs. tangent carved peaks**:
   - Unmachined stock in toolpath-preview exports sits at bit-exact `Z == z_max` and is bounded by a sharp machined tool cliff.
   - Tall carved relief peaks can also tangentially kiss `Z == z_max` over a few pixels with virtually zero drop to adjacent pixels. Waste-removal filtering distinguishes true waste stock from carved apexes by boundary cliff height.
2. **Through-cut moat floor & ballnose stepover cusps**:
   - Finishing passes cut moats down to `Z ≈ 0` with microscopic floor cusps.
