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

import { significantSilhouettePaths } from './silhouette'
import { appendAll } from './appendAll'
import { ShapeUtils, Vector2 } from 'three'
import { findOperationTool } from '../../toolPolicy'
import type { Operation, Point, Project } from '../../types/project'
import { invertMatrix } from '../../store/helpers/instanceTransforms'
import { applyMatrixToPoint, resolvedProjectFeatures } from '../../store/helpers/resolveFeatures'
import { layerMeshes, loadSTLTransformedGeometry, type STLTransformedData } from '../csg'
import { normalizeToolForProject, fromClipperPath, normalizeWinding, toClipperPath, isClockwise } from './geometry'
import { resolveClosedModelSection } from './modelSection'
import { featureFootprintPaths, offsetClipperPaths, unionClipperPaths, pointInClipperPaths } from './modelProtection'
import type { ClipperPath, ToolpathPoint } from './types'

/** Use the saved/projected outline by default. For bottom tabs the model
 * section is the outline that can actually touch a tab on that blank. */
export function layerPieces(local: Project, ops: Operation[], contactZ?: number): Point[][] {
  const targets = new Set(ops.flatMap(op => op.target.source === 'features' ? op.target.featureIds : []))
  const paths = resolvedProjectFeatures(local).flatMap(f => {
    // A region only limits where an operation cuts. It is not a part (#1557).
    if (!targets.has(f.id) || f.operation === 'subtract' || f.operation === 'region') return []
    if (contactZ !== undefined && f.kind === 'stl') {
      const mesh = loadSTLTransformedGeometry(f, local)
      if (!mesh) return []
      const section = resolveClosedModelSection(mesh, contactZ, 0)
      return section.paths.length ? [section.paths] : []
    }
    const rings = featureFootprintPaths(f).map(path => toClipperPath(normalizeWinding(fromClipperPath(path), false)))
    return rings.length ? [rings] : []
  })
  // Union can split a self-touching silhouette into one-cell slivers. Apply
  // the same silhouette tolerance after union, separately for each model so
  // a large neighbour cannot erase an independently targeted small part.
  const outer = (rings: ClipperPath[]) => unionClipperPaths(rings).map(path => fromClipperPath(path)).filter(path => !isClockwise(path))
  const pieces = paths.flatMap(rings => significantSilhouettePaths(outer(rings)))
  return paths.length < 2 ? pieces : outer(pieces.map(p => toClipperPath(p)))
}

// Offset each finished footprint by the required cutter-center clearance.
// If two exclusions join, there may be an unreachable channel between them.
export function layerGapWarning(local: Project, operation: Operation): boolean {
  const tool = findOperationTool(local, operation)
  if (!tool) return false
  const pieces = layerPieces(local, [operation])
  if (pieces.length < 2) return false
  const inset = normalizeToolForProject(tool, local).radius + Math.max(0, operation.stockToLeaveRadial)
  const expanded = offsetClipperPaths(pieces.map(p => toClipperPath(p)), inset)
  return expanded.filter(p => !isClockwise(fromClipperPath(p))).length < pieces.length
}

function clip(points: ToolpathPoint[], z: number, above: boolean): ToolpathPoint[] {
  const result: ToolpathPoint[] = []
  let a = points[points.length - 1]
  for (const b of points) {
    if ((a.z < z) !== (b.z < z)) {
      const t = (z - a.z) / (b.z - a.z)
      result.push({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y), z })
    }
    if ((b.z < z) !== above) result.push(b)
    a = b
  }
  return result
}

/** Project every triangle inside the interval. The end sections fill vertical
 * solids crossing both planes. A section alone misses flares between them. */
export function projectLayerMesh(mesh: STLTransformedData, height: number) {
  const { positions, index } = mesh
  const vertex = (i: number) => ({ x: positions[i * 3], y: positions[i * 3 + 1], z: positions[i * 3 + 2] })
  const pieces: ClipperPath[] = []
  const batch: ClipperPath[] = []
  const vertices: number[] = []
  const indices: number[] = []
  const triangle = (a: Point, b: Point, c: Point, z: number) => {
    const start = vertices.length / 3
    for (const p of [a, b, c]) vertices.push(p.x, p.y, z)
    indices.push(start, start + 1, start + 2)
  }
  // Keep the artificial top just outside the machining ceiling. It protects
  // the solid under the split without becoming a horizontal finish pass.
  const margin = Math.max(height * 1e-5, 1e-5)
  let crosses = false
  for (let i = 0; i < index.length; i += 3) {
    const a = vertex(index[i]), b = vertex(index[i + 1]), c = vertex(index[i + 2])
    const min = Math.min(a.z, b.z, c.z)
    const max = Math.max(a.z, b.z, c.z)
    // A triangulation ring may coincide exactly with the split. Its
    // upper wall still calls for a section even though it adds no facet.
    if (min === height && max > height) crosses = true
    if (min > height || max <= 0 || (min === height && max > height)) continue
    let polygon = [a, b, c]
    if (min < 0) polygon = clip(polygon, 0, true)
    if (max > height) {
      crosses = true
      polygon = clip(polygon, height, false)
    }
    if (polygon.length < 3) continue
    batch.push(toClipperPath(normalizeWinding(polygon, false)))
    if (batch.length >= 1024) {
      appendAll(pieces, unionClipperPaths(batch))
      batch.length = 0
    }
    const first = vertices.length / 3
    for (const p of polygon) vertices.push(p.x, p.y, p.z === height && max > height ? height + margin : p.z)
    for (let j = 2; j < polygon.length; j++) indices.push(first, first + j - 1, first + j)
  }
  appendAll(pieces, unionClipperPaths(batch))
  if (crosses) {
    const section = resolveClosedModelSection(mesh, height, 0).paths
    appendAll(pieces, section)
    const rings = section.map(path => fromClipperPath(path).map(p => new Vector2(p.x, p.y)))
    for (const [i, outer] of rings.entries()) {
      if (isClockwise(outer)) continue
      const holes = rings.filter(inner => isClockwise(inner) && pointInClipperPaths([section[i]], inner[0]))
      const faces = ShapeUtils.triangulateShape(outer, holes)
      const all = [...outer, ...holes.flat()]
      for (const [a, b, c] of faces) triangle(all[a], all[b], all[c], height + margin)
    }
  }
  const paths = unionClipperPaths(pieces)
  const geometry: STLTransformedData | null = !paths.length ? null : {
    positions: new Float32Array(vertices), index: new Uint32Array(indices),
    rawMinZ: mesh.rawMinZ, meshHeight: mesh.meshHeight,
  }
  return { paths, geometry }
}

// The transformed mesh cache already distinguishes placement, orientation,
// asset content and the layer-relative Z shift. Remember one ceiling per
// mesh, so dragging a split cannot accumulate old projections.
const projections = new WeakMap<STLTransformedData, {
  height: number
  projection: ReturnType<typeof projectLayerMesh>
}>()

function cachedProjection(mesh: STLTransformedData, height: number) {
  const entry = projections.get(mesh)
  if (entry?.height === height) return entry.projection
  const projection = projectLayerMesh(mesh, height)
  projections.set(mesh, { height, projection })
  return projection
}

/** Instance-specific outlines must not rewrite a shared saved definition. */
export function projectedLayer(project: Project): Project {
  const meshes = new Map<string, STLTransformedData | null>()
  const definitions = { ...project.featureDefinitions }
  const byId = new Map<string, string>()
  for (const feature of resolvedProjectFeatures(project)) {
    if (feature.operation !== 'model' || !feature.stl) continue
    const mesh = loadSTLTransformedGeometry(feature, project)
    if (!mesh) continue
    const { paths, geometry } = cachedProjection(mesh, project.stock.thickness)
    meshes.set(feature.id, geometry)
    if (!geometry) continue
    const inverse = invertMatrix(feature.transform)
    const silhouettePaths = paths.map(path => fromClipperPath(path).map(point => applyMatrixToPoint(inverse, point)))
    const source = definitions[feature.definitionId]
    let id = 'layer:' + feature.id
    while (definitions[id]) id += '-'
    definitions[id] = { ...source, id, stl: { ...source.stl!, silhouettePaths } }
    byId.set(feature.id, id)
  }
  const features = project.features.filter(f => meshes.get(f.id) !== null).map(f => {
    const definitionId = byId.get(f.id)
    return definitionId ? { ...f, definitionId } : f
  })
  const result = { ...project, features, featureDefinitions: definitions, [layerMeshes]: meshes }
  return result
}
