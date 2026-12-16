/**
 * Copyright 2026 Franja (Frank) Povazanj
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import type { ImportedModelSourceFormat, PersistedImportedMesh } from '../types/project'

export interface ImportedMeshBounds {
  minX: number
  maxX: number
  minY: number
  maxY: number
  minZ: number
  maxZ: number
}

export interface ImportedTriangleMesh {
  positions: Float32Array
  index: Uint32Array
  bounds: ImportedMeshBounds
}

interface Uint8ArrayWithBase64 {
  toBase64?: () => string
}

interface Uint8ArrayConstructorWithBase64 {
  fromBase64?: (data: string) => Uint8Array
}

export function computeMeshBounds(positions: Float32Array): ImportedMeshBounds {
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity

  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]
    const y = positions[i + 1]
    const z = positions[i + 2]
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }

  return { minX, maxX, minY, maxY, minZ, maxZ }
}

export function decodeBase64Data(
  data: string,
  options?: { disableNativeFromBase64?: boolean },
): ArrayBuffer | null {
  const comma = data.indexOf(',')
  const base64 = comma >= 0 ? data.slice(comma + 1) : data
  if (!base64) return null

  if (!options?.disableNativeFromBase64) {
    const fromBase64 = (Uint8Array as unknown as Uint8ArrayConstructorWithBase64).fromBase64
    if (typeof fromBase64 === 'function') {
      try {
        const decoded = fromBase64(base64)
        return decoded.byteOffset === 0 && decoded.byteLength === decoded.buffer.byteLength
          ? (decoded.buffer as ArrayBuffer)
          : (decoded.buffer.slice(decoded.byteOffset, decoded.byteOffset + decoded.byteLength) as ArrayBuffer)
      } catch {
        // Fall through to atob / lenient decoder so #1204 non-strict payloads behave identically.
      }
    }
  }

  // `globalThis`, not `window`: a Web Worker, a Node `worker_threads` angle
  // worker and Node itself all have `atob` but no `window`, and the hand-rolled
  // fallback below is ~13x slower — about 0.7 s on a 30 MB mesh. `atob` refuses
  // characters the fallback would silently strip, so a refusal still falls
  // through to it and malformed input decodes exactly as before.
  const atobFn = (globalThis as { atob?: (data: string) => string }).atob
  if (typeof atobFn === 'function') {
    let binaryString: string | null = null
    try {
      binaryString = atobFn(base64)
    } catch {
      binaryString = null
    }
    if (binaryString !== null) {
      const bytes = new Uint8Array(binaryString.length)
      for (let i = 0; i < binaryString.length; i += 1) {
        bytes[i] = binaryString.charCodeAt(i)
      }
      return bytes.buffer
    }
  }

  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/='
  const clean = base64.replace(/[^A-Za-z0-9+/=]/g, '')
  const bytes: number[] = []
  for (let i = 0; i < clean.length; i += 4) {
    const a = chars.indexOf(clean[i])
    const b = chars.indexOf(clean[i + 1])
    const c = chars.indexOf(clean[i + 2])
    const d = chars.indexOf(clean[i + 3])
    if (a < 0 || b < 0) continue
    bytes.push((a << 2) | (b >> 4))
    if (c >= 0 && c !== 64) bytes.push(((b & 15) << 4) | (c >> 2))
    if (d >= 0 && d !== 64) bytes.push(((c & 3) << 6) | d)
  }

  return new Uint8Array(bytes).buffer
}

export function encodeBytesToBase64(
  bytes: Uint8Array,
  options?: { disableNativeToBase64?: boolean; disableBuffer?: boolean },
): string {
  if (!options?.disableNativeToBase64) {
    const toBase64 = (bytes as unknown as Uint8ArrayWithBase64).toBase64
    if (typeof toBase64 === 'function') {
      return toBase64.call(bytes)
    }
  }

  if (!options?.disableBuffer) {
    const maybeBuffer = (globalThis as {
      Buffer?: {
        from: (
          buffer: ArrayBufferLike,
          byteOffset: number,
          length: number,
        ) => { toString: (encoding: 'base64') => string }
      }
    }).Buffer
    if (maybeBuffer) {
      return maybeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
    }
  }

  const btoaFn = (globalThis as { btoa?: (data: string) => string }).btoa
  if (typeof btoaFn === 'function') {
    const CHUNK_SIZE = 0x8000
    const parts: string[] = []
    for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
      const chunk = bytes.subarray(i, i + CHUNK_SIZE)
      parts.push(String.fromCharCode.apply(null, chunk as unknown as number[]))
    }
    return btoaFn(parts.join(''))
  }

  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let output = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0
    output += chars[a >> 2]
    output += chars[((a & 3) << 4) | (b >> 4)]
    output += i + 1 < bytes.length ? chars[((b & 15) << 2) | (c >> 6)] : '='
    output += i + 2 < bytes.length ? chars[c & 63] : '='
  }
  return output
}

export function serializeImportedMesh(
  mesh: ImportedTriangleMesh,
  sourceFormat?: ImportedModelSourceFormat,
): PersistedImportedMesh {
  return {
    storage: 'mesh-v1',
    sourceFormat,
    vertexCount: mesh.positions.length / 3,
    triangleCount: mesh.index.length / 3,
    positions: encodeBytesToBase64(new Uint8Array(mesh.positions.buffer, mesh.positions.byteOffset, mesh.positions.byteLength)),
    indices: encodeBytesToBase64(new Uint8Array(mesh.index.buffer, mesh.index.byteOffset, mesh.index.byteLength)),
    bounds: { ...mesh.bounds },
  }
}

export function deserializeImportedMesh(mesh: PersistedImportedMesh): ImportedTriangleMesh | null {
  if (mesh.storage !== 'mesh-v1') return null

  const positionBuffer = decodeBase64Data(mesh.positions)
  const indexBuffer = decodeBase64Data(mesh.indices)
  if (!positionBuffer || !indexBuffer) return null
  if (positionBuffer.byteLength !== mesh.vertexCount * 3 * Float32Array.BYTES_PER_ELEMENT) return null
  if (indexBuffer.byteLength !== mesh.triangleCount * 3 * Uint32Array.BYTES_PER_ELEMENT) return null

  return {
    positions: new Float32Array(positionBuffer),
    index: new Uint32Array(indexBuffer),
    bounds: { ...mesh.bounds },
  }
}
