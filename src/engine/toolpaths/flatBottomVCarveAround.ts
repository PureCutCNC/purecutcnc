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

import { getStockBounds, rectProfile } from '../../types/project'
import type { FeatureInstance, OperationTarget, Project } from '../../types/project'
import { multiplyMatrix } from '../../store/helpers/instanceTransforms'
import { resolvedProjectFeatures } from '../../store/helpers/resolveFeatures'
import { buildSurfaceIndex, surfaceAtRange } from '../../store/helpers/rotarySurface'
import { getFeatureGeometryBounds } from '../../text'
import { unrolledProject, type AroundFrame } from '../aroundFrame'
import { DEFAULT_CLIPPER_SCALE, flattenProfile, normalizeWinding, toClipperPath } from './geometry'
import type { ClipperPath } from './types'

export interface FlatBottomAround {
  axis: AroundFrame['axis']
  radius: number
  surface: { topZ: number; shoulders: ClipperPath[] } | null
}

function shiftedFeature(feature: FeatureInstance, axis: AroundFrame['axis'], offset: number): FeatureInstance {
  if (offset === 0) return feature
  const x = axis === 'x' ? 0 : offset
  const y = axis === 'x' ? offset : 0
  return { ...feature, transform: multiplyMatrix({ a: 1, b: 0, c: 0, d: 1, e: x, f: y }, feature.transform) }
}

export function flatBottomAroundSheet(project: Project, frame: AroundFrame, target: OperationTarget) {
  const ids = new Set(target.source === 'features' ? target.featureIds : [])
  const outlines = resolvedProjectFeatures(project)
    .filter((feature) => feature.authoringFace === 'around')
    .map((feature) => {
      const b = getFeatureGeometryBounds(feature)
      return { feature, across: frame.axis === 'x' ? [b.minY, b.maxY] : [b.minX, b.maxX],
        along: frame.axis === 'x' ? [b.minX, b.maxX] : [b.minY, b.maxY] }
    })
  const selected = outlines.filter(({ feature }) => ids.has(feature.id) && feature.operation !== 'region')
  const { radius, circumference, axis } = frame
  const anchor = selected[0]
  const center = anchor ? (anchor.across[0] + anchor.across[1]) / 2 : frame.zero
  const start = center - circumference / 2
  const stock = getStockBounds(project.stock)
  const lo = axis === 'x' ? stock.minX : stock.minY
  const hi = axis === 'x' ? stock.maxX : stock.maxY
  const makeProfile = (left: number, right: number, begin = start, width = circumference) => (
    axis === 'x' ? rectProfile(left, begin, right - left, width)
      : rectProfile(begin, left, width, right - left)
  )
  const flat = unrolledProject(project, { ...frame, sheetStart: start })
  const placement = new Map(outlines.map(({ feature, across }) => [
    feature.id, circumference * Math.round((center - (across[0] + across[1]) / 2) / circumference),
  ]))
  // The sheet edges are an angular seam. Tile other geometry one turn either
  // side so an island or pocket can meet the selected target from the next turn.
  const features = flat.features.flatMap((feature) => {
    const placed = shiftedFeature(feature, axis, placement.get(feature.id) ?? 0)
    if (ids.has(feature.id)) return [placed]
    return [placed, ...[-1, 1].map((turn) => ({
      ...shiftedFeature(placed, axis, turn * circumference),
      id: `around-copy:${turn}:${feature.id}`,
    }))]
  })

  // A cylindrical face can end at a shoulder. Only the round section that
  // actually carries the target is the subject of open-surface clearance.
  const index = buildSurfaceIndex(project)
  const targetMin = Math.min(...selected.map(({ along }) => along[0]))
  const targetMax = Math.max(...selected.map(({ along }) => along[1]))
  const before = project.features.findIndex(({ id }) => selected.some(({ feature }) => feature.id === id))
  const actual = anchor && index ? surfaceAtRange(project, index, { min: targetMin, max: targetMax }, before) : null
  let left = lo
  let right = hi
  for (const band of [...(index?.turns ?? []), ...(index?.models ?? [])]) {
    if (band.order >= before) continue
    if (actual?.kind === 'turn' && 'id' in band && band.id === actual.turnFeatureId) {
      left = Math.max(left, band.alongMin)
      right = Math.min(right, band.alongMax)
    } else if (band.alongMax <= targetMin) {
      left = Math.max(left, band.alongMax)
    } else if (band.alongMin >= targetMax) {
      right = Math.min(right, band.alongMin)
    }
  }
  const shoulders = [
    ...(left > lo ? [makeProfile(lo - radius, left, start - circumference, 3 * circumference)] : []),
    ...(right < hi ? [makeProfile(right, hi + radius, start - circumference, 3 * circumference)] : []),
  ].map((profile) => toClipperPath(normalizeWinding(flattenProfile(profile).points, false)))
  const around: FlatBottomAround = {
    axis,
    radius: circumference / (2 * Math.PI),
    surface: actual?.kind === 'bar' || actual?.kind === 'turn' ? { topZ: actual.diameter / 2, shoulders } : null,
  }
  return { project: { ...flat, features, stock: { ...flat.stock, profile: makeProfile(left, right) } }, around }
}

/** Conservative lateral scale for cone contact at a physical radial wall height. */
export function wrappedConeScale(sheetRadius: number, wallRadius: number, tipRadius: number, slope: number): number {
  const angle = Math.atan(slope)
  // At larger angular separations the wall top is either below the tip or
  // farther from its axis than the cone reaches. Within this angle sin(t)/t
  // is bounded below by its value at the contact angle.
  const contact = angle - Math.asin(Math.max(0, Math.min(1, tipRadius / wallRadius)) * Math.sin(angle))
  return wallRadius / sheetRadius * (contact > 1 / DEFAULT_CLIPPER_SCALE ? Math.sin(contact) / contact : 1)
}
