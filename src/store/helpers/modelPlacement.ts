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

import ClipperLib from 'clipper-lib'
import { loadSTLTransformedGeometry } from '../../engine/csg'
import { computeMeshBounds } from '../../engine/importedMesh'
import { flattenProfile, normalizeWinding, toClipperPath } from '../../engine/toolpaths/geometry'
import type { Matrix2D, Point, Project } from '../../types/project'
import { getStockBounds } from '../../types/project'
import { isBarStock } from '../../types/barStock'
import { activeFace, isGhostFeature } from './activeFace'
import { executeClipPaths } from './clipping'
import { moveDelta, multiplyMatrix, rotateDelta } from './instanceTransforms'
import { resolveFeatureInstances } from './resolveFeatures'
import type { SnapSettings } from '../../sketch/snapping'
import type { PendingMoveTool } from '../types'

export type ModelPlacementAction = 'center' | 'centerZ' | 'position' | 'align' | 'alignZ' | 'layFlat'
export type ModelPlacementResult = 'unavailable' | 'fits' | 'overhang' | 'overhangZ'
export type StockAlignmentAxis = 'x' | 'y'
type Bounds = ReturnType<typeof getStockBounds>

const EPSILON = 1e-8

export function modelPlacementFeatures(project: Project, ids: readonly string[]) {
  if (!ids.length || isBarStock(project.stock) || activeFace(project) === 'around') return null
  const features = resolveFeatureInstances(project, [...ids])
  if (features.length !== ids.length || features.some((feature) =>
    feature.kind !== 'stl' || feature.canned || feature.operation !== 'model'
    || !feature.stl?.meshAssetId || isGhostFeature(project, feature)
  )) return null
  return features
}

export function modelPlacementBounds(project: Project, features: NonNullable<ReturnType<typeof modelPlacementFeatures>>, delta?: Matrix2D): Bounds | null {
  const bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }
  for (const feature of features) {
    const mesh = loadSTLTransformedGeometry(feature, project)
    if (!mesh?.positions.length) return null
    for (let i = 0; i < mesh.positions.length; i += 3) {
      const px = mesh.positions[i]
      const py = mesh.positions[i + 1]
      const x = delta ? delta.a * px + delta.c * py + delta.e : px
      const y = delta ? delta.b * px + delta.d * py + delta.f : py
      bounds.minX = Math.min(bounds.minX, x)
      bounds.maxX = Math.max(bounds.maxX, x)
      bounds.minY = Math.min(bounds.minY, y)
      bounds.maxY = Math.max(bounds.maxY, y)
    }
  }
  return Object.values(bounds).every(Number.isFinite) ? bounds : null
}

export function centerModelInstancesZ(
  project: Project, features: NonNullable<ReturnType<typeof modelPlacementFeatures>>,
): { project: Project; overhang: boolean } | null {
  const spans = new Map<string, { minZ: number; maxZ: number }>()
  let minZ = Infinity
  let maxZ = -Infinity
  for (const feature of features) {
    const mesh = loadSTLTransformedGeometry(feature, project)
    if (!mesh?.positions.length) return null
    const span = computeMeshBounds(mesh.positions)
    spans.set(feature.id, span)
    minZ = Math.min(minZ, span.minZ)
    maxZ = Math.max(maxZ, span.maxZ)
  }
  const thickness = project.stock.thickness
  if (![minZ, maxZ, thickness].every(Number.isFinite)) return null

  const tolerance = 1e-7 * Math.max(1, Math.abs(minZ), Math.abs(maxZ), thickness)
  const overhang = maxZ - minZ > thickness + tolerance
  const delta = (thickness - minZ - maxZ) / 2
  if (Math.abs(delta) <= tolerance) return { project, overhang }
  return {
    overhang,
    project: {
      ...project,
      features: project.features.map((instance) => {
        const span = spans.get(instance.id)
        return span ? { ...instance, z_bottom: span.minZ + delta, z_top: span.maxZ + delta } : instance
      }),
      meta: { ...project.meta, modified: new Date().toISOString() },
    },
  }
}

export function footprintCenter(bounds: Bounds): Point {
  return { x: (bounds.minX + bounds.maxX) / 2, y: (bounds.minY + bounds.maxY) / 2 }
}

export function snapModelPlacementTarget(
  stock: Bounds, bounds: Bounds, raw: Point, settings: SnapSettings, scale: number,
): { point: Point; mode: 'center' | 'line' } | null {
  if (!settings.enabled || !(scale > 0)) return null
  const radius = settings.pixelRadius / scale
  const stockCenter = footprintCenter(stock)
  if (settings.modes.includes('center') && Math.hypot(raw.x - stockCenter.x, raw.y - stockCenter.y) <= radius) {
    return { point: stockCenter, mode: 'center' }
  }
  if (!settings.modes.includes('line')) return null
  const halfWidth = (bounds.maxX - bounds.minX) / 2
  const halfHeight = (bounds.maxY - bounds.minY) / 2
  function nearest(value: number, first: number, second: number) {
    const target = Math.abs(value - first) <= Math.abs(value - second) ? first : second
    return Math.abs(value - target) <= radius ? target : value
  }
  const x = nearest(raw.x, stock.minX + halfWidth, stock.maxX - halfWidth)
  const y = nearest(raw.y, stock.minY + halfHeight, stock.maxY - halfHeight)
  return x === raw.x && y === raw.y ? null : { point: { x, y }, mode: 'line' }
}

export function modelMoveOverhang(project: Project, pending: PendingMoveTool, target: Point): boolean {
  const bounds = pending.modelPlacementBounds
  if (!bounds || !pending.fromPoint) return false
  const delta = modelMoveDelta(pending.fromPoint, target)
  const features = modelPlacementFeatures(project, pending.entityIds)
  return !!features && modelPlacementOverhang(project, features, delta, {
    minX: bounds.minX + delta.e, maxX: bounds.maxX + delta.e,
    minY: bounds.minY + delta.f, maxY: bounds.maxY + delta.f,
  })
}

export function modelMoveDelta(from: Point, to: Point): Matrix2D {
  return moveDelta(to.x - from.x, to.y - from.y)
}

/** The axis is parallel in canonical and active-face space. Choosing the direction
 * nearest the picked reference keeps the same result through the Bottom mirror. */
export function stockAxisTarget(start: Point, end: Point, axis: StockAlignmentAxis, reverse: boolean): Point | null {
  const dx = end.x - start.x
  const dy = end.y - start.y
  const length = Math.hypot(dx, dy)
  if (!Number.isFinite(length) || length <= EPSILON) return null
  const direction = ((axis === 'x' ? dx : dy) < 0 ? -1 : 1) * (reverse ? -1 : 1)
  return axis === 'x' ? { x: start.x + length * direction, y: start.y } : { x: start.x, y: start.y + length * direction }
}

export function modelAlignmentDelta(start: Point, end: Point, target: Point): Matrix2D {
  const dx = end.x - start.x
  const dy = end.y - start.y
  const tx = target.x - start.x
  const ty = target.y - start.y
  return rotateDelta(start, Math.atan2(dx * ty - dy * tx, dx * tx + dy * ty))
}

export function modelPlacementOverhang(
  project: Project,
  features: NonNullable<ReturnType<typeof modelPlacementFeatures>>,
  delta: Matrix2D,
  bounds = modelPlacementBounds(project, features, delta),
): boolean {
  if (!bounds) return true
  const stock = getStockBounds(project.stock)
  // Match the integer-domain clipper tolerance, including the precision of a
  // float mesh after placement.
  const tolerance = Math.max(1e-6, 2e-7 * Math.max(...Object.values(stock).map(Math.abs)))
  if (bounds.minX < stock.minX - tolerance || bounds.maxX > stock.maxX + tolerance
    || bounds.minY < stock.minY - tolerance || bounds.maxY > stock.maxY + tolerance) return true
  const stockOutline = flattenProfile(project.stock.profile).points
  const corners = new Set(stockOutline.map((point) => `${point.x},${point.y}`))
  if (corners.size === 4 && stockOutline.every((point) =>
    (point.x === stock.minX || point.x === stock.maxX)
    && (point.y === stock.minY || point.y === stock.maxY)
  )) return false
  const stockPath = toClipperPath(normalizeWinding(stockOutline, false))
  return features.some((feature) => {
    const outlines = feature.stl?.silhouettePaths ?? [flattenProfile(feature.sketch.profile).points]
    const paths = outlines.map((outline) => toClipperPath(normalizeWinding(outline.map(({ x, y }) => ({
      x: delta.a * x + delta.c * y + delta.e,
      y: delta.b * x + delta.d * y + delta.f,
    })), false)))
    return executeClipPaths(paths, [stockPath], ClipperLib.ClipType.ctDifference).length > 0
  })
}

/** A model placement changes the selected instances, including when their mesh
 * definition is shared with a linked copy elsewhere in the project. */
export function placeModelInstances(project: Project, ids: readonly string[], delta: Matrix2D): Project {
  const features = modelPlacementFeatures(project, ids)
  if (!features || features.some((feature) => feature.locked)
    || !Object.values(delta).every(Number.isFinite)
    || Math.max(Math.abs(delta.a - 1), Math.abs(delta.b), Math.abs(delta.c), Math.abs(delta.d - 1), Math.abs(delta.e), Math.abs(delta.f)) <= EPSILON) return project
  const selected = new Set(ids)
  return {
    ...project,
    features: project.features.map((instance) => selected.has(instance.id) ? {
      ...instance,
      transform: multiplyMatrix(delta, instance.transform),
    } : instance),
    meta: { ...project.meta, modified: new Date().toISOString() },
  }
}
