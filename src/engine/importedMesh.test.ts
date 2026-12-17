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
 * Tests for shared imported mesh parsing.
 *
 * Run with: npx tsx src/engine/importedMesh.test.ts
 */

import * as THREE from 'three'
import {
  MAX_UINT16_INDEX,
  clearImportedModelCaches,
  computeMeshBounds,
  loadImportedBufferGeometry,
  loadImportedTriangleMesh,
  loadObjBufferGeometry,
  loadObjTriangleMesh,
  loadPersistedBufferGeometry,
  loadPersistedBufferGeometryChunks,
  loadPersistedTriangleMesh,
  loadStlBufferGeometry,
  loadStlTriangleMesh,
  normalizeImportedMeshForStorage,
  primePersistedMeshCaches,
  serializeImportedMesh,
  splitMeshByConnectedComponents,
  triangleMeshToBufferGeometry,
  triangleMeshToBufferGeometryChunks,
  type ImportedTriangleMesh,
  type ModelAxisOrientation,
} from './importedMesh'
import { decodeBase64Data, encodeBytesToBase64 } from './persistedMeshCodec'
import { chunkIndexedMeshBuffers, computeVertexNormalsArray } from './meshChunking'

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

function approx(a: number, b: number, epsilon = 1e-6): boolean {
  return Math.abs(a - b) < epsilon
}

function makeAsciiStlBase64(): string {
  const stl = `solid wedge
  facet normal 0 0 1
    outer loop
      vertex 0 0 0
      vertex 2 0 0
      vertex 0 3 4
    endloop
  endfacet
endsolid wedge
`
  return btoa(stl)
}

function makeObjBase64(text: string): string {
  return btoa(text)
}

function makeObjBuffer(text: string): ArrayBuffer {
  const bytes = new TextEncoder().encode(text)
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
}

function makeWedgeObjBase64(): string {
  return makeObjBase64(`# wedge
v 0 0 0
v 2 0 0
v 0 3 4
f 1 2 3
`)
}

function testBounds(axisOrientation: ModelAxisOrientation, expected: { maxX: number; maxY: number; maxZ: number }): void {
  const mesh = loadStlTriangleMesh(makeAsciiStlBase64(), axisOrientation)
  if (!mesh) throw new Error(`mesh should parse for axis ${axisOrientation}`)
  assert(approx(mesh.bounds.minX, 0), `minX should be 0 for ${axisOrientation}`)
  assert(approx(mesh.bounds.minY, 0), `minY should be 0 for ${axisOrientation}`)
  assert(approx(mesh.bounds.minZ, 0), `minZ should be 0 for ${axisOrientation}`)
  assert(approx(mesh.bounds.maxX, expected.maxX), `maxX should be ${expected.maxX} for ${axisOrientation}, got ${mesh.bounds.maxX}`)
  assert(approx(mesh.bounds.maxY, expected.maxY), `maxY should be ${expected.maxY} for ${axisOrientation}, got ${mesh.bounds.maxY}`)
  assert(approx(mesh.bounds.maxZ, expected.maxZ), `maxZ should be ${expected.maxZ} for ${axisOrientation}, got ${mesh.bounds.maxZ}`)
}

function testObjBounds(axisOrientation: ModelAxisOrientation, expected: { maxX: number; maxY: number; maxZ: number }): void {
  const mesh = loadObjTriangleMesh(makeWedgeObjBase64(), axisOrientation)
  if (!mesh) throw new Error(`OBJ mesh should parse for axis ${axisOrientation}`)
  assert(approx(mesh.bounds.minX, 0), `OBJ minX should be 0 for ${axisOrientation}`)
  assert(approx(mesh.bounds.minY, 0), `OBJ minY should be 0 for ${axisOrientation}`)
  assert(approx(mesh.bounds.minZ, 0), `OBJ minZ should be 0 for ${axisOrientation}`)
  assert(approx(mesh.bounds.maxX, expected.maxX), `OBJ maxX should be ${expected.maxX} for ${axisOrientation}, got ${mesh.bounds.maxX}`)
  assert(approx(mesh.bounds.maxY, expected.maxY), `OBJ maxY should be ${expected.maxY} for ${axisOrientation}, got ${mesh.bounds.maxY}`)
  assert(approx(mesh.bounds.maxZ, expected.maxZ), `OBJ maxZ should be ${expected.maxZ} for ${axisOrientation}, got ${mesh.bounds.maxZ}`)
}

function testAxisOrientations(): void {
  console.log('Testing STL axis orientation bounds...')
  testBounds('none', { maxX: 2, maxY: 3, maxZ: 4 })
  testBounds('yz', { maxX: 2, maxY: 4, maxZ: 3 })
  testBounds('xz', { maxX: 4, maxY: 3, maxZ: 2 })
  testBounds('xy', { maxX: 3, maxY: 2, maxZ: 4 })

  console.log('Testing OBJ axis orientation bounds...')
  testObjBounds('none', { maxX: 2, maxY: 3, maxZ: 4 })
  testObjBounds('yz', { maxX: 2, maxY: 4, maxZ: 3 })
  testObjBounds('xz', { maxX: 4, maxY: 3, maxZ: 2 })
  testObjBounds('xy', { maxX: 3, maxY: 2, maxZ: 4 })
}

function testTriangleMeshCacheReuse(): void {
  console.log('Testing triangle mesh cache reuse...')
  const base64 = makeAsciiStlBase64()
  const first = loadStlTriangleMesh(base64, 'none')
  const second = loadStlTriangleMesh(base64, 'none')
  if (!first || !second) throw new Error('mesh should parse')
  assert(first === second, 'triangle mesh cache should return the same immutable mesh object')
}

function testGeometryCloneCache(): void {
  console.log('Testing buffer geometry cache clone behavior...')
  const base64 = makeAsciiStlBase64()
  const first = loadStlBufferGeometry(base64, 'none', false)
  const second = loadStlBufferGeometry(base64, 'none', false)
  if (!first || !second) throw new Error('geometry should parse')
  assert(first !== second, 'buffer geometry cache should return clones for mutable callers')

  first.translate(100, 0, 0)
  first.computeBoundingBox()
  second.computeBoundingBox()
  const firstBounds = first.boundingBox
  const secondBounds = second.boundingBox
  if (!firstBounds || !secondBounds) throw new Error('bounding boxes should compute')
  assert(firstBounds.min.x > 99, 'first geometry should be translated')
  assert(approx(secondBounds.min.x, 0), 'second geometry should not inherit first geometry mutation')
}

function testGenericFormatDispatch(): void {
  console.log('Testing generic imported model format dispatch...')
  const base64 = makeAsciiStlBase64()
  const mesh = loadImportedTriangleMesh('stl', base64, 'none')
  const geometry = loadImportedBufferGeometry('stl', base64, 'none', true)
  assert(mesh !== null, 'generic triangle mesh dispatch should load STL')
  assert(geometry !== null, 'generic buffer geometry dispatch should load STL')

  const objBase64 = makeWedgeObjBase64()
  const objMesh = loadImportedTriangleMesh('obj', objBase64, 'none')
  const objGeometry = loadImportedBufferGeometry('obj', objBase64, 'none', true)
  assert(objMesh !== null, 'generic triangle mesh dispatch should load OBJ')
  assert(objGeometry !== null, 'generic buffer geometry dispatch should load OBJ')
}

function testArrayBufferModelInput(): void {
  console.log('Testing ArrayBuffer model input...')
  const objBuffer = makeObjBuffer(`# wedge
v 0 0 0
v 2 0 0
v 0 3 4
f 1 2 3
`)
  const mesh = loadImportedTriangleMesh('obj', objBuffer, 'none')
  const geometry = loadImportedBufferGeometry('obj', objBuffer, 'none', false)
  assert(mesh !== null, 'ArrayBuffer OBJ input should parse')
  assert(geometry !== null, 'ArrayBuffer OBJ input should build geometry')
  assert(mesh !== null && approx(mesh.bounds.maxZ, 4), `expected ArrayBuffer OBJ maxZ=4, got ${mesh?.bounds.maxZ}`)
}

function testObjFaceSyntaxAndTriangulation(): void {
  console.log('Testing OBJ face syntax and triangulation...')
  const obj = makeObjBase64(`
# square with texture and normal indices
v 0 0 0
v 2 0 0
v 2 2 0
v 0 2 0
v 1 3 0
vt 0 0
vn 0 0 1
o part
g main
s off
usemtl ignored
f 1/1/1 2/1/1 3/1/1 4/1/1 5/1/1
f -5//1 -4//1 -3//1
`)
  const mesh = loadObjTriangleMesh(obj, 'none')
  if (!mesh) throw new Error('OBJ mesh should parse common face syntax')
  assert(mesh.index.length === 12, `expected 4 triangles from n-gon plus negative-index triangle, got ${mesh.index.length / 3}`)
  assert(approx(mesh.bounds.maxX, 2), `expected OBJ maxX=2, got ${mesh.bounds.maxX}`)
  assert(approx(mesh.bounds.maxY, 3), `expected OBJ maxY=3, got ${mesh.bounds.maxY}`)
}

function testObjInvalidFaces(): void {
  console.log('Testing OBJ invalid faces are rejected...')
  const obj = makeObjBase64(`
v 0 0 0
v 1 0 0
v 0 1 0
f 0 1 2
`)
  assert(loadObjTriangleMesh(obj, 'none') === null, 'OBJ with only invalid face index 0 should not load')
}

function testObjGeometryCloneCache(): void {
  console.log('Testing OBJ buffer geometry cache clone behavior...')
  const base64 = makeWedgeObjBase64()
  const first = loadObjBufferGeometry(base64, 'none', false)
  const second = loadObjBufferGeometry(base64, 'none', false)
  if (!first || !second) throw new Error('OBJ geometry should parse')
  assert(first !== second, 'OBJ buffer geometry cache should return clones for mutable callers')

  first.translate(100, 0, 0)
  first.computeBoundingBox()
  second.computeBoundingBox()
  const firstBounds = first.boundingBox
  const secondBounds = second.boundingBox
  if (!firstBounds || !secondBounds) throw new Error('OBJ bounding boxes should compute')
  assert(firstBounds.min.x > 99, 'first OBJ geometry should be translated')
  assert(approx(secondBounds.min.x, 0), 'second OBJ geometry should not inherit first geometry mutation')
}

function testPersistedMeshRoundTrip(): void {
  console.log('Testing persisted imported mesh round trip...')
  const parsed = loadObjTriangleMesh(makeWedgeObjBase64(), 'none')
  if (!parsed) throw new Error('OBJ mesh should parse')

  const normalized = normalizeImportedMeshForStorage(parsed, 2)
  const persisted = serializeImportedMesh(normalized, 'obj')
  const decoded = loadPersistedTriangleMesh(persisted)
  if (!decoded) throw new Error('persisted mesh should decode')

  assert(decoded.positions.length === normalized.positions.length, 'decoded positions length should match')
  assert(decoded.index.length === normalized.index.length, 'decoded index length should match')
  assert(approx(decoded.bounds.maxX, 4), `expected decoded maxX=4, got ${decoded.bounds.maxX}`)
  assert(approx(decoded.bounds.maxY, 6), `expected decoded maxY=6, got ${decoded.bounds.maxY}`)
  assert(approx(decoded.bounds.maxZ, 8), `expected decoded maxZ=8, got ${decoded.bounds.maxZ}`)

  const firstGeometry = loadPersistedBufferGeometry(persisted, false)
  const secondGeometry = loadPersistedBufferGeometry(persisted, false)
  if (!firstGeometry || !secondGeometry) throw new Error('persisted geometry should load')
  assert(firstGeometry !== secondGeometry, 'persisted geometry cache should return mutable clones')
}

// Render-safety invariant: every BufferGeometry destined for a Three.js Mesh
// must use a Uint16Array index buffer with at most MAX_UINT16_INDEX vertices.
// This is the structural guarantee that prevents the Chrome/macOS Uint32-index
// rendering bug from recurring.
function assertWebGLSafe(label: string, chunks: THREE.BufferGeometry[]): void {
  assert(chunks.length > 0, `${label}: expected at least one chunk`)
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i]
    const position = chunk.getAttribute('position')
    const index = chunk.getIndex()
    if (!index) throw new Error(`${label}: chunk ${i} is non-indexed`)
    assert(
      index.array instanceof Uint16Array,
      `${label}: chunk ${i} must use Uint16Array indices, got ${index.array.constructor.name}`,
    )
    assert(
      position.count <= MAX_UINT16_INDEX,
      `${label}: chunk ${i} has ${position.count} vertices, exceeds ${MAX_UINT16_INDEX}`,
    )
    const normal = chunk.getAttribute('normal')
    assert(normal !== undefined, `${label}: chunk ${i} is missing normal attribute`)
    assert(
      normal.count === position.count,
      `${label}: chunk ${i} normal count ${normal.count} !== position count ${position.count}`,
    )
  }
}

function makeTriangleMesh(positions: Float32Array, index: Uint32Array): ImportedTriangleMesh {
  let minX = Infinity, maxX = -Infinity
  let minY = Infinity, maxY = -Infinity
  let minZ = Infinity, maxZ = -Infinity
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i], y = positions[i + 1], z = positions[i + 2]
    if (x < minX) minX = x; if (x > maxX) maxX = x
    if (y < minY) minY = y; if (y > maxY) maxY = y
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
  }
  return { positions, index, bounds: { minX, maxX, minY, maxY, minZ, maxZ } }
}

function testChunkerSmallMeshSingleUint16Chunk(): void {
  console.log('Testing chunker: small mesh stays single Uint16 chunk...')
  const vertexCount = 1000
  const triangleCount = 500
  const positions = new Float32Array(vertexCount * 3)
  for (let i = 0; i < vertexCount; i += 1) {
    positions[i * 3] = i
    positions[i * 3 + 1] = 0
    positions[i * 3 + 2] = 0
  }
  const index = new Uint32Array(triangleCount * 3)
  for (let t = 0; t < triangleCount; t += 1) {
    index[t * 3] = t * 2
    index[t * 3 + 1] = t * 2 + 1
    index[t * 3 + 2] = (t * 2 + 2) % vertexCount
  }
  const mesh = makeTriangleMesh(positions, index)
  const chunks = triangleMeshToBufferGeometryChunks(mesh, false)
  assert(chunks.length === 1, `expected 1 chunk, got ${chunks.length}`)
  assertWebGLSafe('small-mesh', chunks)
  const position = chunks[0].getAttribute('position')
  const idx = chunks[0].getIndex()!
  assert(position.count === vertexCount, `expected ${vertexCount} verts, got ${position.count}`)
  assert(idx.count === triangleCount * 3, `expected ${triangleCount * 3} indices, got ${idx.count}`)
  for (const chunk of chunks) chunk.dispose()
}

function testChunkerLargeMeshSplits(): void {
  console.log('Testing chunker: large mesh splits into multiple Uint16 chunks...')
  // Construct a mesh where each triangle uses three fresh vertices, forcing
  // splits as the chunker walks triangles in order.
  const triangleCount = 33334
  const vertexCount = triangleCount * 3
  const positions = new Float32Array(vertexCount * 3)
  const index = new Uint32Array(triangleCount * 3)
  for (let v = 0; v < vertexCount; v += 1) {
    positions[v * 3] = v
    positions[v * 3 + 1] = v * 0.5
    positions[v * 3 + 2] = v * 0.25
  }
  for (let t = 0; t < triangleCount; t += 1) {
    index[t * 3] = t * 3
    index[t * 3 + 1] = t * 3 + 1
    index[t * 3 + 2] = t * 3 + 2
  }
  const mesh = makeTriangleMesh(positions, index)
  const chunks = triangleMeshToBufferGeometryChunks(mesh, false)
  assert(chunks.length >= 2, `expected ≥2 chunks for ${vertexCount}-vert mesh, got ${chunks.length}`)
  assertWebGLSafe('large-mesh', chunks)

  // Sum of triangle counts across chunks must equal the input.
  let totalTriangles = 0
  for (const chunk of chunks) {
    const chunkIndex = chunk.getIndex()!
    totalTriangles += chunkIndex.count / 3
  }
  assert(
    totalTriangles === triangleCount,
    `expected ${triangleCount} triangles across chunks, got ${totalTriangles}`,
  )

  // Multiset equality of triangles: decode every chunk's triangles back into
  // world-space vertex triples and verify the set matches the input.
  const triangleKey = (ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number): string => {
    return `${ax},${ay},${az}|${bx},${by},${bz}|${cx},${cy},${cz}`
  }
  const expected = new Set<string>()
  for (let t = 0; t < triangleCount; t += 1) {
    const a = index[t * 3], b = index[t * 3 + 1], c = index[t * 3 + 2]
    expected.add(triangleKey(
      positions[a * 3], positions[a * 3 + 1], positions[a * 3 + 2],
      positions[b * 3], positions[b * 3 + 1], positions[b * 3 + 2],
      positions[c * 3], positions[c * 3 + 1], positions[c * 3 + 2],
    ))
  }
  const seen = new Set<string>()
  for (const chunk of chunks) {
    const chunkPos = chunk.getAttribute('position').array as Float32Array
    const chunkIdx = chunk.getIndex()!.array as Uint16Array
    for (let t = 0; t < chunkIdx.length / 3; t += 1) {
      const a = chunkIdx[t * 3], b = chunkIdx[t * 3 + 1], c = chunkIdx[t * 3 + 2]
      seen.add(triangleKey(
        chunkPos[a * 3], chunkPos[a * 3 + 1], chunkPos[a * 3 + 2],
        chunkPos[b * 3], chunkPos[b * 3 + 1], chunkPos[b * 3 + 2],
        chunkPos[c * 3], chunkPos[c * 3 + 1], chunkPos[c * 3 + 2],
      ))
    }
  }
  assert(seen.size === expected.size, `expected ${expected.size} unique triangles, decoded ${seen.size}`)
  for (const key of expected) {
    assert(seen.has(key), `chunked output is missing triangle ${key}`)
  }
  for (const chunk of chunks) chunk.dispose()
}

function testChunkerVertexShared(): void {
  console.log('Testing chunker: shared-vertex mesh preserves triangle set...')
  // ~80k unique vertices, but triangles share neighbouring vertices in pairs
  // so the chunker has to track per-chunk uniqueness correctly.
  const stripVertCount = 80000
  const triangleCount = stripVertCount - 2 // triangle strip
  const positions = new Float32Array(stripVertCount * 3)
  const index = new Uint32Array(triangleCount * 3)
  for (let v = 0; v < stripVertCount; v += 1) {
    positions[v * 3] = v
    positions[v * 3 + 1] = (v % 2) * 1
    positions[v * 3 + 2] = 0
  }
  for (let t = 0; t < triangleCount; t += 1) {
    // strip pattern: (t, t+1, t+2)
    index[t * 3] = t
    index[t * 3 + 1] = t + 1
    index[t * 3 + 2] = t + 2
  }
  const mesh = makeTriangleMesh(positions, index)
  const chunks = triangleMeshToBufferGeometryChunks(mesh, false)
  assert(chunks.length >= 2, `expected ≥2 chunks for ${stripVertCount}-vert mesh, got ${chunks.length}`)
  assertWebGLSafe('shared-vertex', chunks)

  let totalTriangles = 0
  for (const chunk of chunks) {
    totalTriangles += chunk.getIndex()!.count / 3
  }
  assert(
    totalTriangles === triangleCount,
    `expected ${triangleCount} triangles, got ${totalTriangles}`,
  )
  for (const chunk of chunks) chunk.dispose()
}

function testChunkerMergeVertices(): void {
  console.log('Testing chunker: mergeVertices welds duplicates within a chunk...')
  // Six co-located triangles' worth of vertices, all at the same point.
  const vertexCount = 9
  const positions = new Float32Array(vertexCount * 3)
  for (let v = 0; v < vertexCount; v += 1) {
    // First triangle at origin, second at (1,0,0) — duplicate co-located verts.
    positions[v * 3] = v < 3 ? 0 : 1
    positions[v * 3 + 1] = 0
    positions[v * 3 + 2] = 0
  }
  // Just two degenerate triangles with duplicated verts — enough to assert
  // mergeVertices fires.
  const index = new Uint32Array([0, 1, 2, 3, 4, 5])
  const mesh = makeTriangleMesh(positions, index.slice(0, 6))

  const merged = triangleMeshToBufferGeometryChunks(mesh, true)
  assert(merged.length === 1, `expected single chunk, got ${merged.length}`)
  const mergedCount = merged[0].getAttribute('position').count
  assert(
    mergedCount < vertexCount,
    `expected mergeVertices to reduce vertex count below ${vertexCount}, got ${mergedCount}`,
  )
  assertWebGLSafe('merge-vertices', merged)
  for (const chunk of merged) chunk.dispose()
}

function testLoadPersistedBufferGeometryChunksInvariant(): void {
  console.log('Testing loadPersistedBufferGeometryChunks honours the WebGL-safe invariant...')
  // Build a >65535-vert ImportedTriangleMesh, persist it, then load through
  // the chunked loader and assert the cached result respects the invariant.
  const triangleCount = 30000
  const vertexCount = triangleCount * 3
  const positions = new Float32Array(vertexCount * 3)
  const index = new Uint32Array(triangleCount * 3)
  for (let v = 0; v < vertexCount; v += 1) {
    positions[v * 3] = v
    positions[v * 3 + 1] = 0
    positions[v * 3 + 2] = 0
  }
  for (let t = 0; t < triangleCount; t += 1) {
    index[t * 3] = t * 3
    index[t * 3 + 1] = t * 3 + 1
    index[t * 3 + 2] = t * 3 + 2
  }
  const persisted = serializeImportedMesh(makeTriangleMesh(positions, index), 'stl')
  const chunks = loadPersistedBufferGeometryChunks(persisted, false)
  if (!chunks) throw new Error('expected chunked geometry from persisted mesh')
  assert(chunks.length >= 2, `expected chunked output for ${vertexCount}-vert mesh, got ${chunks.length}`)
  assertWebGLSafe('persisted-chunks', chunks)
  for (const chunk of chunks) chunk.dispose()
}

function makeWaveGridMesh(size: number): ImportedTriangleMesh {
  const vertexCount = size * size
  const positions = new Float32Array(vertexCount * 3)
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const v = y * size + x
      positions[v * 3] = x
      positions[v * 3 + 1] = y
      positions[v * 3 + 2] = 15 * Math.sin(x * 0.1) * Math.cos(y * 0.1)
    }
  }
  const quads = (size - 1) * (size - 1)
  const index = new Uint32Array(quads * 6)
  let ptr = 0
  for (let y = 0; y < size - 1; y += 1) {
    for (let x = 0; x < size - 1; x += 1) {
      const v00 = y * size + x
      const v10 = v00 + 1
      const v01 = v00 + size
      const v11 = v01 + 1
      index[ptr++] = v00
      index[ptr++] = v10
      index[ptr++] = v11
      index[ptr++] = v00
      index[ptr++] = v11
      index[ptr++] = v01
    }
  }
  return makeTriangleMesh(positions, index)
}

function expandToUnweldedSoup(mesh: ImportedTriangleMesh): ImportedTriangleMesh {
  const rawVerts = mesh.index.length
  const positions = new Float32Array(rawVerts * 3)
  const index = new Uint32Array(rawVerts)
  for (let i = 0; i < rawVerts; i += 1) {
    const src = mesh.index[i] * 3
    positions[i * 3] = mesh.positions[src]
    positions[i * 3 + 1] = mesh.positions[src + 1]
    positions[i * 3 + 2] = mesh.positions[src + 2]
    index[i] = i
  }
  return { positions, index, bounds: { ...mesh.bounds } }
}

function assertChunksMatchFullNormals(
  label: string,
  ref: THREE.BufferGeometry,
  chunks: THREE.BufferGeometry[],
  minSharedBoundaryVerts: number,
): void {
  const refPos = ref.getAttribute('position').array as Float32Array
  const refNorm = ref.getAttribute('normal').array as Float32Array
  const refNormalsByPos = new Map<string, [number, number, number]>()
  for (let i = 0; i < refPos.length; i += 3) {
    const key = `${refPos[i]},${refPos[i + 1]},${refPos[i + 2]}`
    refNormalsByPos.set(key, [refNorm[i], refNorm[i + 1], refNorm[i + 2]])
  }

  const seenByPos = new Map<string, { chunkIndex: number; normal: [number, number, number] }>()
  const sharedBoundaryPositions = new Set<string>()
  let maxDelta = 0
  let maxSeamDelta = 0

  for (let c = 0; c < chunks.length; c += 1) {
    const pos = chunks[c].getAttribute('position').array as Float32Array
    const norm = chunks[c].getAttribute('normal').array as Float32Array
    for (let i = 0; i < pos.length; i += 3) {
      const key = `${pos[i]},${pos[i + 1]},${pos[i + 2]}`
      const expected = refNormalsByPos.get(key)
      assert(expected !== undefined, `${label}: chunk ${c} vertex ${key} missing from reference`)
      const nx = norm[i]
      const ny = norm[i + 1]
      const nz = norm[i + 2]
      const delta = Math.max(
        Math.abs(nx - expected![0]),
        Math.abs(ny - expected![1]),
        Math.abs(nz - expected![2]),
      )
      if (delta > maxDelta) maxDelta = delta

      const prev = seenByPos.get(key)
      if (prev) {
        if (prev.chunkIndex !== c) {
          sharedBoundaryPositions.add(key)
          const seamDelta = Math.max(
            Math.abs(nx - prev.normal[0]),
            Math.abs(ny - prev.normal[1]),
            Math.abs(nz - prev.normal[2]),
          )
          if (seamDelta > maxSeamDelta) maxSeamDelta = seamDelta
        }
      } else {
        seenByPos.set(key, { chunkIndex: c, normal: [nx, ny, nz] })
      }
    }
  }

  assert(
    sharedBoundaryPositions.size >= minSharedBoundaryVerts,
    `${label}: expected >= ${minSharedBoundaryVerts} boundary vertices across chunks, got ${sharedBoundaryPositions.size}`,
  )
  assert(
    maxDelta < 1e-6,
    `${label}: chunk normals diverged from full-mesh reference (max delta=${maxDelta})`,
  )
  assert(
    maxSeamDelta < 1e-6,
    `${label}: duplicated seam vertex normals diverged across chunks (max delta=${maxSeamDelta})`,
  )
}

function testChunkerPreservesSmoothNormalsAcrossBoundaries(): void {
  console.log('Testing chunker: welded >65k curved mesh preserves smooth normals across chunk boundaries...')
  const mesh = makeWaveGridMesh(260)
  const ref = triangleMeshToBufferGeometry(mesh, false)
  const chunks = triangleMeshToBufferGeometryChunks(mesh, false)
  try {
    assert(chunks.length >= 2, `expected >= 2 chunks for 67,600-vert mesh, got ${chunks.length}`)
    assertWebGLSafe('smooth-wave-chunks', chunks)
    assertChunksMatchFullNormals('smooth-wave-chunks', ref, chunks, 200)
  } finally {
    ref.dispose()
    for (const chunk of chunks) chunk.dispose()
  }
}

function testChunkerWeldsUnweldedSoupAcrossBoundaries(): void {
  console.log('Testing chunker: unwelded >65k triangle soup welds and preserves normals across chunks...')
  const soup = expandToUnweldedSoup(makeWaveGridMesh(260))
  const ref = triangleMeshToBufferGeometry(soup, true)
  const chunks = triangleMeshToBufferGeometryChunks(soup, true)
  try {
    assert(chunks.length >= 2, `expected >= 2 chunks for post-weld 67,600-vert soup, got ${chunks.length}`)
    assertWebGLSafe('smooth-wave-soup-chunks', chunks)
    assertChunksMatchFullNormals('smooth-wave-soup-chunks', ref, chunks, 200)
  } finally {
    ref.dispose()
    for (const chunk of chunks) chunk.dispose()
  }
}

function testChunkerCollapsesLargeSoupBelowUint16Limit(): void {
  console.log('Testing chunker: >65k unwelded soup collapsing below 65,535 post-weld stays single Uint16 chunk...')
  const soup = expandToUnweldedSoup(makeWaveGridMesh(160))
  assert(soup.positions.length / 3 > MAX_UINT16_INDEX, 'input soup must exceed MAX_UINT16_INDEX raw vertices')
  const ref = triangleMeshToBufferGeometry(soup, true)
  const chunks = triangleMeshToBufferGeometryChunks(soup, true)
  try {
    assert(chunks.length === 1, `expected 1 chunk after welding to 25,600 verts, got ${chunks.length}`)
    assertWebGLSafe('collapsed-soup-chunk', chunks)
    assert(
      chunks[0].getAttribute('position').count === 25600,
      `expected 25600 welded vertices, got ${chunks[0].getAttribute('position').count}`,
    )
    assertChunksMatchFullNormals('collapsed-soup-chunk', ref, chunks, 0)
  } finally {
    ref.dispose()
    for (const chunk of chunks) chunk.dispose()
  }
}

function testChunkerEmptyMeshWebGLSafe(): void {
  console.log('Testing chunker: empty mesh remains WebGL-safe for both mergeVertices settings...')
  const empty: ImportedTriangleMesh = {
    positions: new Float32Array(0),
    index: new Uint32Array(0),
    bounds: { minX: 0, maxX: 0, minY: 0, maxY: 0, minZ: 0, maxZ: 0 },
  }
  for (const mergeVertices of [false, true]) {
    const chunks = triangleMeshToBufferGeometryChunks(empty, mergeVertices)
    try {
      assert(chunks.length === 1, `expected 1 empty chunk (mergeVertices=${mergeVertices}), got ${chunks.length}`)
      assertWebGLSafe(`empty-mesh-${mergeVertices}`, chunks)
      assert(chunks[0].getAttribute('position').count === 0, 'empty mesh chunk should have 0 vertices')
    } finally {
      for (const chunk of chunks) chunk.dispose()
    }
  }
}

/**
 * #1204: outside a browser window (Node here, a Web Worker in the app) the
 * persisted mesh must decode through `globalThis.atob` byte-for-byte, and a
 * payload `atob` refuses must still decode the way the old fallback did, by
 * dropping the characters it does not know.
 */
function testPersistedMeshDecodeWithoutWindow(): void {
  assert(typeof (globalThis as { window?: unknown }).window === 'undefined', 'test expects no window')
  const positions = new Float32Array([0, 0, 0, 1.5, -2.25, 3e-7, 1e6, 0.1, -0.3])
  const index = new Uint32Array([0, 1, 2])
  const persisted = serializeImportedMesh(makeTriangleMesh(positions, index), 'stl')

  const decoded = loadPersistedTriangleMesh(persisted)
  if (!decoded) throw new Error('expected a decoded mesh')
  assert(decoded.positions.every((value, i) => Object.is(value, positions[i])), 'positions must round-trip exactly')
  assert(decoded.index.every((value, i) => value === index[i]), 'indices must round-trip exactly')

  const tainted = `${persisted.positions.slice(0, 4)}-${persisted.positions.slice(4)}`
  let refused = false
  try { atob(tainted) } catch { refused = true }
  assert(refused, 'atob should refuse the tainted payload')
  const fallback = loadPersistedTriangleMesh({ ...persisted, positions: tainted })
  if (!fallback) throw new Error('expected the fallback decoder to accept the tainted payload')
  assert(fallback.positions.every((value, i) => Object.is(value, positions[i])), 'fallback must strip the bad character')
}

/**
 * Build an axis-aligned cube triangle mesh (12 triangles, 8 vertices) at the
 * given origin and with the given side length. Vertices are pre-shared, so the
 * resulting mesh forms a single connected component under union-find without
 * requiring weld.
 */
function makeCubeMesh(originX: number, originY: number, originZ: number, side: number): ImportedTriangleMesh {
  const corners: Array<[number, number, number]> = [
    [0, 0, 0], [side, 0, 0], [side, side, 0], [0, side, 0],
    [0, 0, side], [side, 0, side], [side, side, side], [0, side, side],
  ]
  const positions = new Float32Array(8 * 3)
  for (let i = 0; i < 8; i += 1) {
    positions[i * 3] = originX + corners[i][0]
    positions[i * 3 + 1] = originY + corners[i][1]
    positions[i * 3 + 2] = originZ + corners[i][2]
  }
  // 6 faces × 2 triangles, CCW from outside.
  const faces: number[][] = [
    [0, 2, 1], [0, 3, 2], // -Z
    [4, 5, 6], [4, 6, 7], // +Z
    [0, 1, 5], [0, 5, 4], // -Y
    [2, 3, 7], [2, 7, 6], // +Y
    [1, 2, 6], [1, 6, 5], // +X
    [0, 4, 7], [0, 7, 3], // -X
  ]
  const index = new Uint32Array(faces.length * 3)
  for (let i = 0; i < faces.length; i += 1) {
    index[i * 3] = faces[i][0]
    index[i * 3 + 1] = faces[i][1]
    index[i * 3 + 2] = faces[i][2]
  }
  return { positions, index, bounds: computeMeshBounds(positions) }
}

function concatMeshes(...meshes: ImportedTriangleMesh[]): ImportedTriangleMesh {
  const totalVerts = meshes.reduce((acc, m) => acc + m.positions.length / 3, 0)
  const totalTris = meshes.reduce((acc, m) => acc + m.index.length / 3, 0)
  const positions = new Float32Array(totalVerts * 3)
  const index = new Uint32Array(totalTris * 3)
  let vOffset = 0
  let iOffset = 0
  for (const mesh of meshes) {
    positions.set(mesh.positions, vOffset * 3)
    for (let i = 0; i < mesh.index.length; i += 1) {
      index[iOffset + i] = mesh.index[i] + vOffset
    }
    vOffset += mesh.positions.length / 3
    iOffset += mesh.index.length
  }
  return { positions, index, bounds: computeMeshBounds(positions) }
}

function testSplitSingleBody(): void {
  console.log('Testing splitMeshByConnectedComponents single-body passthrough...')
  const cube = makeCubeMesh(0, 0, 0, 5)
  const split = splitMeshByConnectedComponents(cube)
  assert(split.length === 1, `expected 1 component for a single cube, got ${split.length}`)
  assert(split[0].positions.length === cube.positions.length, 'vertex count should be preserved')
  assert(split[0].index.length === cube.index.length, 'triangle count should be preserved')
  assert(split[0] !== cube, 'returned mesh should be a clone, not the input reference')
  assert(approx(split[0].bounds.maxX, 5), `expected maxX=5, got ${split[0].bounds.maxX}`)
}

function testSplitTwoDisjointCubes(): void {
  console.log('Testing splitMeshByConnectedComponents two disjoint cubes...')
  const cubeA = makeCubeMesh(0, 0, 0, 10)
  const cubeB = makeCubeMesh(20, 0, 0, 10)
  const merged = concatMeshes(cubeA, cubeB)
  const split = splitMeshByConnectedComponents(merged)
  assert(split.length === 2, `expected 2 components, got ${split.length}`)

  const totalVerts = split.reduce((acc, m) => acc + m.positions.length / 3, 0)
  const totalTris = split.reduce((acc, m) => acc + m.index.length / 3, 0)
  assert(totalVerts === merged.positions.length / 3, 'vertex counts must sum to input')
  assert(totalTris === merged.index.length / 3, 'triangle counts must sum to input')

  // Find which sub-mesh corresponds to which cube via X bounds.
  const sortedByX = [...split].sort((a, b) => a.bounds.minX - b.bounds.minX)
  assert(approx(sortedByX[0].bounds.minX, 0) && approx(sortedByX[0].bounds.maxX, 10),
    `expected first body X=[0,10], got [${sortedByX[0].bounds.minX},${sortedByX[0].bounds.maxX}]`)
  assert(approx(sortedByX[1].bounds.minX, 20) && approx(sortedByX[1].bounds.maxX, 30),
    `expected second body X=[20,30], got [${sortedByX[1].bounds.minX},${sortedByX[1].bounds.maxX}]`)

  // Each sub-mesh should be self-contained: indices reference only its own vertices.
  for (const sub of split) {
    const subVerts = sub.positions.length / 3
    for (let i = 0; i < sub.index.length; i += 1) {
      assert(sub.index[i] < subVerts, `sub-mesh index ${sub.index[i]} out of range (verts=${subVerts})`)
    }
  }
}

function testSplitThreeDisjointCubes(): void {
  console.log('Testing splitMeshByConnectedComponents three disjoint cubes...')
  const merged = concatMeshes(
    makeCubeMesh(0, 0, 0, 5),
    makeCubeMesh(20, 0, 0, 5),
    makeCubeMesh(0, 20, 0, 5),
  )
  const split = splitMeshByConnectedComponents(merged)
  assert(split.length === 3, `expected 3 components, got ${split.length}`)
}

function testSplitEmptyMesh(): void {
  console.log('Testing splitMeshByConnectedComponents empty mesh...')
  const empty: ImportedTriangleMesh = {
    positions: new Float32Array(0),
    index: new Uint32Array(0),
    bounds: { minX: 0, maxX: 0, minY: 0, maxY: 0, minZ: 0, maxZ: 0 },
  }
  const split = splitMeshByConnectedComponents(empty)
  assert(split.length === 0, `expected 0 components for empty mesh, got ${split.length}`)
}

/**
 * Build a cube whose 12 triangles each carry their own copy of every vertex
 * position (36 distinct vertex slots, all positionally coincident in groups
 * of 3 at each corner). This mimics STLLoader output before merging, where
 * per-face normals prevent attribute-based weld from collapsing positional
 * duplicates. The connected-component algorithm must rely on position
 * equivalence to recognize this as a single body.
 */
function makeUnweldedCubeMesh(originX: number, originY: number, originZ: number, side: number): ImportedTriangleMesh {
  const corners: Array<[number, number, number]> = [
    [0, 0, 0], [side, 0, 0], [side, side, 0], [0, side, 0],
    [0, 0, side], [side, 0, side], [side, side, side], [0, side, side],
  ]
  const faces: number[][] = [
    [0, 2, 1], [0, 3, 2],
    [4, 5, 6], [4, 6, 7],
    [0, 1, 5], [0, 5, 4],
    [2, 3, 7], [2, 7, 6],
    [1, 2, 6], [1, 6, 5],
    [0, 4, 7], [0, 7, 3],
  ]
  const positions = new Float32Array(faces.length * 3 * 3)
  const index = new Uint32Array(faces.length * 3)
  for (let t = 0; t < faces.length; t += 1) {
    for (let k = 0; k < 3; k += 1) {
      const cornerIdx = faces[t][k]
      const c = corners[cornerIdx]
      const vSlot = t * 3 + k
      positions[vSlot * 3] = originX + c[0]
      positions[vSlot * 3 + 1] = originY + c[1]
      positions[vSlot * 3 + 2] = originZ + c[2]
      index[vSlot] = vSlot
    }
  }
  return { positions, index, bounds: computeMeshBounds(positions) }
}

function testSplitPositionWeldRecognizesSingleBody(): void {
  console.log('Testing splitMeshByConnectedComponents position-weld on unwelded cube...')
  // Each triangle has its own vertex copies. Index-only union-find would
  // give 12 disjoint components (one per triangle). Position-based weld must
  // collapse them to 1 body — this is the STLLoader-output shape that
  // triggered the 384-bodies regression.
  const cube = makeUnweldedCubeMesh(0, 0, 0, 5)
  const split = splitMeshByConnectedComponents(cube)
  assert(split.length === 1, `expected 1 component via position weld, got ${split.length}`)
  assert(approx(split[0].bounds.maxX, 5), `expected maxX=5, got ${split[0].bounds.maxX}`)
}

function testSplitPositionWeldTwoUnweldedCubes(): void {
  console.log('Testing splitMeshByConnectedComponents position-weld on two unwelded cubes...')
  const cubeA = makeUnweldedCubeMesh(0, 0, 0, 10)
  const cubeB = makeUnweldedCubeMesh(20, 0, 0, 10)
  const merged = concatMeshes(cubeA, cubeB)
  const split = splitMeshByConnectedComponents(merged)
  assert(split.length === 2, `expected 2 components via position weld, got ${split.length}`)

  const sortedByX = [...split].sort((a, b) => a.bounds.minX - b.bounds.minX)
  assert(approx(sortedByX[0].bounds.maxX, 10), `body A maxX=${sortedByX[0].bounds.maxX}, expected 10`)
  assert(approx(sortedByX[1].bounds.minX, 20), `body B minX=${sortedByX[1].bounds.minX}, expected 20`)
}

function testSplitSharedVertexTreatedAsOne(): void {
  console.log('Testing splitMeshByConnectedComponents shared-corner bodies treated as one...')
  // Two cubes sharing a single vertex via the concat (we construct that by
  // overlapping a vertex). We pre-shared the vertex by using the same index.
  // We build it manually: cube A at origin with corner (0,0,0); cube B sharing
  // that corner. The union-find sees one component because they share a vertex.
  const cubeA = makeCubeMesh(0, 0, 0, 5)
  const cubeB = makeCubeMesh(0, 0, 0, 5) // identical positions → after concat, vertices duplicated
  // Build a mesh where cubeB triangles re-use the SAME vertex indices as cubeA.
  const positions = new Float32Array(cubeA.positions)
  const index = new Uint32Array(cubeA.index.length + cubeB.index.length)
  index.set(cubeA.index, 0)
  index.set(cubeB.index, cubeA.index.length)
  const mesh: ImportedTriangleMesh = { positions, index, bounds: computeMeshBounds(positions) }
  const split = splitMeshByConnectedComponents(mesh)
  assert(split.length === 1, `expected 1 component when bodies share vertices, got ${split.length}`)
}

function testPersistedMeshCodecSubViewsAndFallbacks(): void {
  console.log('Testing persistedMeshCodec sub-view slices and encode/decode fallbacks...')
  const raw = new Uint8Array(64)
  for (let i = 0; i < raw.length; i += 1) raw[i] = (i * 37 + 13) & 0xff
  const sub = raw.subarray(5, 53)

  const nativeEncoded = encodeBytesToBase64(sub)
  const bufferEncoded = encodeBytesToBase64(sub, { disableNativeToBase64: true })
  const btoaEncoded = encodeBytesToBase64(sub, { disableNativeToBase64: true, disableBuffer: true })
  assert(nativeEncoded === bufferEncoded, 'native toBase64 and Buffer fallback must match')
  assert(nativeEncoded === btoaEncoded, 'native toBase64 and btoa fallback must match')

  const nativeDecoded = decodeBase64Data(nativeEncoded)
  const atobDecoded = decodeBase64Data(nativeEncoded, { disableNativeFromBase64: true })
  if (!nativeDecoded || !atobDecoded) throw new Error('expected decoded buffers')
  assert(nativeDecoded.byteLength === sub.byteLength, 'native decoded length must match sub-view')
  assert(atobDecoded.byteLength === sub.byteLength, 'atob decoded length must match sub-view')
  const a = new Uint8Array(nativeDecoded)
  const b = new Uint8Array(atobDecoded)
  for (let i = 0; i < sub.length; i += 1) {
    assert(a[i] === sub[i] && b[i] === sub[i], `byte mismatch at ${i}`)
  }
}

function testPersistedChunksDisposalIsolationAndCachePriming(): void {
  console.log('Testing persisted chunk disposal isolation and cache priming...')
  clearImportedModelCaches()
  const mesh = makeWaveGridMesh(20)
  const normals = computeVertexNormalsArray(mesh.positions, mesh.index)
  const chunkBuffers = chunkIndexedMeshBuffers(mesh.positions, normals, mesh.index, true)
  const persisted = serializeImportedMesh(mesh, 'stl')
  // Use a non-decodable sentinel payload to prove cache hits do NOT run decodeBase64Data.
  const sentinelPersisted = { ...persisted, positions: 'NOT_VALID_BASE64!!!' }

  primePersistedMeshCaches(sentinelPersisted, mesh, chunkBuffers)
  const cachedMesh = loadPersistedTriangleMesh(sentinelPersisted)
  assert(cachedMesh === mesh, 'primePersistedMeshCaches should serve primed ImportedTriangleMesh')

  const firstChunks = loadPersistedBufferGeometryChunks(sentinelPersisted, false)
  if (!firstChunks || firstChunks.length !== 1) throw new Error('expected 1 primed chunk')
  for (const chunk of firstChunks) chunk.dispose()

  const secondChunks = loadPersistedBufferGeometryChunks(sentinelPersisted, false)
  if (!secondChunks || secondChunks.length !== 1) throw new Error('expected 1 primed chunk after dispose')
  assert(secondChunks[0] !== firstChunks[0], 'cache hit must return a fresh BufferGeometry shell')
  assert(
    secondChunks[0].getAttribute('position') !== firstChunks[0].getAttribute('position'),
    'cache hit must return fresh BufferAttribute shells',
  )
  assert(
    secondChunks[0].getAttribute('position').count === mesh.positions.length / 3,
    'cached chunk position count must remain intact after disposing prior shell',
  )
  for (const chunk of secondChunks) chunk.dispose()

  clearImportedModelCaches()
  assert(loadPersistedTriangleMesh(sentinelPersisted) === null, 'clearImportedModelCaches must evict primed mesh')
}

testAxisOrientations()
testTriangleMeshCacheReuse()
testGeometryCloneCache()
testGenericFormatDispatch()
testArrayBufferModelInput()
testObjFaceSyntaxAndTriangulation()
testObjInvalidFaces()
testObjGeometryCloneCache()
testPersistedMeshRoundTrip()
testPersistedMeshDecodeWithoutWindow()
testPersistedMeshCodecSubViewsAndFallbacks()
testPersistedChunksDisposalIsolationAndCachePriming()
testChunkerSmallMeshSingleUint16Chunk()
testChunkerLargeMeshSplits()
testChunkerVertexShared()
testChunkerMergeVertices()
testLoadPersistedBufferGeometryChunksInvariant()
testChunkerPreservesSmoothNormalsAcrossBoundaries()
testChunkerWeldsUnweldedSoupAcrossBoundaries()
testChunkerCollapsesLargeSoupBelowUint16Limit()
testChunkerEmptyMeshWebGLSafe()
testSplitSingleBody()
testSplitTwoDisjointCubes()
testSplitThreeDisjointCubes()
testSplitEmptyMesh()
testSplitPositionWeldRecognizesSingleBody()
testSplitPositionWeldTwoUnweldedCubes()
function testComputeVertexNormalsArrayMatchesThreeOnLargeMesh(): void {
  console.log('Testing computeVertexNormalsArray matches Three.js computeVertexNormals on >65k mesh...')
  const mesh = makeWaveGridMesh(260)
  assert(mesh.positions.length / 3 > MAX_UINT16_INDEX, 'expected >65,535 vertices')
  const threeGeo = triangleMeshToBufferGeometry(mesh, false)
  try {
    const threeNormals = threeGeo.getAttribute('normal').array as Float32Array
    const pureNormals = computeVertexNormalsArray(mesh.positions, mesh.index)
    assert(pureNormals.length === threeNormals.length, 'normal buffer lengths must match')
    let maxDelta = 0
    for (let i = 0; i < pureNormals.length; i += 1) {
      const delta = Math.abs(pureNormals[i] - threeNormals[i])
      if (delta > maxDelta) maxDelta = delta
    }
    assert(maxDelta < 1e-6, `computeVertexNormalsArray diverged from Three.js (maxDelta=${maxDelta})`)
  } finally {
    threeGeo.dispose()
  }
}

testSplitSharedVertexTreatedAsOne()
testComputeVertexNormalsArrayMatchesThreeOnLargeMesh()

console.log('importedMesh tests passed')
