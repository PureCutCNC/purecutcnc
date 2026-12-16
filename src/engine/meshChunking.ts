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

/**
 * Pure Three.js-free vertex normal computation and Uint16 chunking for
 * triangle meshes. Shared between `importedMesh.ts` (main-thread BufferGeometry
 * assembly) and `vectric.worker.ts` (off-thread relief pre-chunking).
 */

/**
 * Maximum index value representable in a Uint16Array. Chunks must stay at or
 * below this vertex count so their index buffers can be Uint16 — Chrome on
 * macOS mis-renders Uint32-indexed BufferGeometry, so we mirror the chunking
 * pattern used by simulation/gpuMesh.ts.
 */
export const MAX_UINT16_INDEX = 65535

export interface TriangleMeshChunkBuffer {
  positions: Float32Array
  normals: Float32Array
  indices: Uint16Array
}

/**
 * Compute area-weighted smooth vertex normals matching
 * `THREE.BufferGeometry.prototype.computeVertexNormals()`.
 */
export function computeVertexNormalsArray(
  positions: Float32Array,
  index: ArrayLike<number>,
): Float32Array {
  const normals = new Float32Array(positions.length)

  for (let i = 0, il = index.length; i + 2 < il; i += 3) {
    const a3 = index[i] * 3
    const b3 = index[i + 1] * 3
    const c3 = index[i + 2] * 3

    const pBx = positions[b3]
    const pBy = positions[b3 + 1]
    const pBz = positions[b3 + 2]

    const cbx = positions[c3] - pBx
    const cby = positions[c3 + 1] - pBy
    const cbz = positions[c3 + 2] - pBz

    const abx = positions[a3] - pBx
    const aby = positions[a3 + 1] - pBy
    const abz = positions[a3 + 2] - pBz

    const nx = cby * abz - cbz * aby
    const ny = cbz * abx - cbx * abz
    const nz = cbx * aby - cby * abx

    normals[a3] += nx
    normals[a3 + 1] += ny
    normals[a3 + 2] += nz

    normals[b3] += nx
    normals[b3 + 1] += ny
    normals[b3 + 2] += nz

    normals[c3] += nx
    normals[c3 + 1] += ny
    normals[c3 + 2] += nz
  }

  for (let j = 0, jl = normals.length; j + 2 < jl; j += 3) {
    const nx = normals[j]
    const ny = normals[j + 1]
    const nz = normals[j + 2]
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz)
    if (len > 0) {
      const inv = 1 / len
      normals[j] = nx * inv
      normals[j + 1] = ny * inv
      normals[j + 2] = nz * inv
    }
  }

  return normals
}

/**
 * Partition an indexed triangle mesh into render-safe `Uint16Array` chunks with
 * at most `MAX_UINT16_INDEX` vertices each. Preserves exact greedy triangle
 * ordering and smooth cross-chunk seam normals (#1373) using reusable typed
 * scratch buffers and epoch stamps instead of per-chunk `Map` / `number[]`.
 */
export function chunkIndexedMeshBuffers(
  positions: Float32Array,
  normals: Float32Array,
  index: ArrayLike<number>,
  ownNormals = false,
): TriangleMeshChunkBuffer[] {
  const vertexCount = positions.length / 3
  const triangleCount = Math.floor(index.length / 3)

  if (vertexCount <= MAX_UINT16_INDEX) {
    const indices = new Uint16Array(triangleCount * 3)
    for (let i = 0; i < indices.length; i += 1) {
      indices[i] = index[i]
    }
    return [{
      positions: new Float32Array(positions),
      normals: ownNormals ? normals : new Float32Array(normals),
      indices,
    }]
  }

  const chunks: TriangleMeshChunkBuffer[] = []
  const stamp = new Int32Array(vertexCount)
  const mappedIndex = new Uint16Array(vertexCount)
  const scratchPositions = new Float32Array(MAX_UINT16_INDEX * 3)
  const scratchNormals = new Float32Array(MAX_UINT16_INDEX * 3)
  let scratchIndices = new Uint16Array(Math.min(Math.max(triangleCount * 3, 3), MAX_UINT16_INDEX * 18))

  let chunkId = 1
  let chunkVertCount = 0
  let chunkIndexLen = 0

  const finalizeChunk = (): void => {
    if (chunkIndexLen === 0) return
    chunks.push({
      positions: scratchPositions.slice(0, chunkVertCount * 3),
      normals: scratchNormals.slice(0, chunkVertCount * 3),
      indices: scratchIndices.slice(0, chunkIndexLen),
    })
    chunkId += 1
    chunkVertCount = 0
    chunkIndexLen = 0
  }

  for (let t = 0; t < triangleCount; t += 1) {
    const a = index[t * 3]
    const b = index[t * 3 + 1]
    const c = index[t * 3 + 2]

    let newVerts = 0
    if (stamp[a] !== chunkId) newVerts += 1
    if (stamp[b] !== chunkId && b !== a) newVerts += 1
    if (stamp[c] !== chunkId && c !== a && c !== b) newVerts += 1

    if (chunkVertCount + newVerts > MAX_UINT16_INDEX && chunkIndexLen > 0) {
      finalizeChunk()
    }

    if (chunkIndexLen + 3 > scratchIndices.length) {
      const grown = new Uint16Array(Math.max(scratchIndices.length * 2, chunkIndexLen + 3))
      grown.set(scratchIndices.subarray(0, chunkIndexLen))
      scratchIndices = grown
    }

    if (stamp[a] !== chunkId) {
      const mapped = chunkVertCount
      chunkVertCount += 1
      stamp[a] = chunkId
      mappedIndex[a] = mapped
      const src = a * 3
      const dst = mapped * 3
      scratchPositions[dst] = positions[src]
      scratchPositions[dst + 1] = positions[src + 1]
      scratchPositions[dst + 2] = positions[src + 2]
      scratchNormals[dst] = normals[src]
      scratchNormals[dst + 1] = normals[src + 1]
      scratchNormals[dst + 2] = normals[src + 2]
    }
    if (stamp[b] !== chunkId) {
      const mapped = chunkVertCount
      chunkVertCount += 1
      stamp[b] = chunkId
      mappedIndex[b] = mapped
      const src = b * 3
      const dst = mapped * 3
      scratchPositions[dst] = positions[src]
      scratchPositions[dst + 1] = positions[src + 1]
      scratchPositions[dst + 2] = positions[src + 2]
      scratchNormals[dst] = normals[src]
      scratchNormals[dst + 1] = normals[src + 1]
      scratchNormals[dst + 2] = normals[src + 2]
    }
    if (stamp[c] !== chunkId) {
      const mapped = chunkVertCount
      chunkVertCount += 1
      stamp[c] = chunkId
      mappedIndex[c] = mapped
      const src = c * 3
      const dst = mapped * 3
      scratchPositions[dst] = positions[src]
      scratchPositions[dst + 1] = positions[src + 1]
      scratchPositions[dst + 2] = positions[src + 2]
      scratchNormals[dst] = normals[src]
      scratchNormals[dst + 1] = normals[src + 1]
      scratchNormals[dst + 2] = normals[src + 2]
    }

    scratchIndices[chunkIndexLen] = mappedIndex[a]
    scratchIndices[chunkIndexLen + 1] = mappedIndex[b]
    scratchIndices[chunkIndexLen + 2] = mappedIndex[c]
    chunkIndexLen += 3
  }

  finalizeChunk()
  return chunks
}
