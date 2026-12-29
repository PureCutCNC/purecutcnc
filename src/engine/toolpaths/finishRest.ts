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
 * Where a linked 3D finish Rest pass cuts (#1588): the spots no earlier cutter
 * of the chain fits into.
 *
 * They come from the shape alone. The earlier cutters are dropped on the model
 * to get the surface they can reach; where the rest cutter goes lower on the
 * model than on that surface is a spot. Scallops therefore never count, stock
 * left on purpose is in both, and no earlier toolpath is needed.
 */

import type { Operation, Project } from '../../types/project'
import { effectiveToolTipRadius } from '../../taperedBallGeometry'
import { findOperationTool } from '../../toolPolicy'
import { convertLength } from '../../utils/units'
import { isRestSource, linkedRestSettings } from '../operations/operationChains'
import { machinableCentreDomain, prepareSurfaceDomainAndSupport, type PreparedSurfaceDomain } from './finishSurface'
import {
  computeXYBounds,
  getCachedHeightMap,
  MAX_HEIGHT_MAP_CELLS,
  safeToolTipZAt,
  type FinishSurfaceParallelCacheHost,
  type HeightMap,
} from './finishSurfaceParallel'
import { buildSurfaceSlopeDomain, gridAreaPaths, surfaceSlopeRange } from './finishSurfaceSlope'
import { DEFAULT_CLIPPER_SCALE, fromClipperPath, normalizeToolForProject } from './geometry'
import { unionClipperPaths } from './modelProtection'
import { finishScallopHeightIsValid, finishScallopSpacing, spacingToScallopHeight } from './scallopHeight'
import type { ClipperPath, FinishRestArea, NormalizedTool, ToolpathResult } from './types'
import type { ToolpathWarning } from './warningCodes'

/** Leftover thinner than this is not worth a pass, in mm. */
const SMALLEST_LEFTOVER_MM = 0.05

interface Pass { settings: Operation; tool: NormalizedTool }

function blocked(operation: Operation, warning: ToolpathWarning): ToolpathResult {
  return { operationId: operation.id, moves: [], warnings: [warning], bounds: null, generatedRestRegions: [] }
}

const hasCut = (result: ToolpathResult): boolean => (
  result.moves.some(({ kind, from, to }) => kind === 'cut' && (from.x !== to.x || from.y !== to.y))
)

/** The spacing between neighbouring cuts of a finish. */
const passSpacing = ({ settings, tool }: Pass): number => (
  finishScallopSpacing(settings, tool) ?? settings.stepover * 2 * effectiveToolTipRadius(tool)
)

/** What an earlier finish leaves everywhere, so not a spot. */
function smallestLeftover(project: Project, pass: Pass): number {
  const ball = pass.tool.type === 'ball_endmill' || pass.tool.type === 'tapered_ball_endmill'
  const scallop = ball ? spacingToScallopHeight(effectiveToolTipRadius(pass.tool), passSpacing(pass)) : null
  return Math.max(convertLength(SMALLEST_LEFTOVER_MM, 'mm', project.meta.units), scallop ?? 0)
}

/** One cell per place a cutter centre may stand, by even-odd fill of `paths`. */
function cellsInside(paths: ClipperPath[], map: HeightMap): Uint8Array {
  const { width, height, originX, originY, cellSize } = map
  const column = (X: number): number => (X / DEFAULT_CLIPPER_SCALE - originX) / cellSize - 0.5
  const row = (Y: number): number => (Y / DEFAULT_CLIPPER_SCALE - originY) / cellSize - 0.5
  const crossings: number[][] = Array.from({ length: height }, () => [])
  for (const path of paths) {
    path.forEach((from, i) => {
      const to = path[(i + 1) % path.length]
      const [low, high] = from.Y < to.Y ? [from, to] : [to, from]
      const [start, end] = [row(low.Y), row(high.Y)]
      for (let r = Math.max(0, Math.ceil(start)); r < end && r < height; r += 1) {
        crossings[r].push(column(low.X) + (column(high.X) - column(low.X)) * (r - start) / (end - start))
      }
    })
  }
  const inside = new Uint8Array(width * height)
  crossings.forEach((xs, r) => {
    xs.sort((a, b) => a - b)
    for (let i = 0; i + 1 < xs.length; i += 2) {
      const first = Math.max(0, Math.ceil(xs[i]))
      const last = Math.min(width - 1, Math.floor(xs[i + 1]))
      if (first <= last) inside.fill(1, r * width + first, r * width + last + 1)
    }
  })
  return inside
}

/** A map of the same grid holding `valueAt` for every cell. */
function mapOver(map: HeightMap, valueAt: (x: number, y: number, cell: number) => number): HeightMap {
  const { width, height, originX, originY, cellSize } = map
  const data = new Float32Array(width * height)
  for (let r = 0; r < height; r += 1) {
    for (let c = 0; c < width; c += 1) {
      data[r * width + c] = valueAt(originX + (c + 0.5) * cellSize, originY + (r + 0.5) * cellSize, r * width + c)
    }
  }
  return { data, width, height, originX, originY, cellSize }
}

/** How low the pass takes its cutter at each cell; `-Infinity` where it does not go. */
function lowestTips(project: Project, { settings, tool }: Pass, surface: PreparedSurfaceDomain, map: HeightMap): HeightMap {
  const inside = cellsInside(machinableCentreDomain(
    project, settings, surface.modelSilhouettePaths, surface.regionFeatures, tool, Math.max(0, settings.stockToLeaveRadial),
  ), map)
  const { axialLeave, retainedCheck, relatedSubtracts, stockFloor, effectiveBottom } = surface
  const levelFloor = relatedSubtracts.length === 0 && !project.tabs.some(({ visible }) => visible)
    ? Math.max(stockFloor, effectiveBottom)
    : null
  return mapOver(map, (x, y, cell) => {
    if (inside[cell] === 0) return -Infinity
    const lifted = safeToolTipZAt(x, y, map, tool) + axialLeave
    if (!Number.isFinite(lifted) || !surface.hasMachinableSurface({ x, y }, lifted)) return -Infinity
    return Math.max(lifted, levelFloor ?? surface.minCutZAtPoint({ x, y }), retainedCheck?.requiredTipZ(x, y) ?? -Infinity)
  })
}

/** Every cell within `cells` of a marked one. */
function grow(marked: Uint8Array, map: HeightMap, cells: number): Uint8Array {
  const { width, height } = map
  const grown = new Uint8Array(marked.length)
  marked.forEach((on, cell) => {
    if (on === 0) return
    const [col, row] = [cell % width, Math.floor(cell / width)]
    for (let r = Math.max(0, row - cells); r <= Math.min(height - 1, row + cells); r += 1) {
      const across = Math.floor(Math.sqrt(cells * cells - (r - row) ** 2))
      grown.fill(1, r * width + Math.max(0, col - across), r * width + Math.min(width - 1, col + across) + 1)
    }
  })
  return grown
}

/** The cells touching one, corners included. */
function around({ width, height }: HeightMap, cell: number): number[] {
  const [col, row] = [cell % width, Math.floor(cell / width)]
  const cells: number[] = []
  for (let r = Math.max(0, row - 1); r <= Math.min(height - 1, row + 1); r += 1) {
    for (let c = Math.max(0, col - 1); c <= Math.min(width - 1, col + 1); c += 1) {
      if (r !== row || c !== col) cells.push(r * width + c)
    }
  }
  return cells
}

/** A spot of at most this many cells may be no more than the grid's own error. */
const SPECK_CELLS = 4

/**
 * Unmark specks that a shift of one cell explains. Beside an upright wall the
 * grid can let the smaller cutter in a cell before the bigger one, where what
 * is left is a sliver thinner than a cell. A real pit stays: around it the
 * bigger cutter (`over`) is no lower.
 */
function dropSpecks(marked: Uint8Array, target: HeightMap, over: HeightMap): void {
  const seen = new Uint8Array(marked.length)
  marked.forEach((on, first) => {
    if (on === 0 || seen[first] === 1) return
    const spot = [first]
    seen[first] = 1
    for (let i = 0; i < spot.length; i += 1) {
      for (const cell of around(target, spot[i])) {
        if (marked[cell] === 0 || seen[cell] === 1) continue
        seen[cell] = 1
        spot.push(cell)
      }
    }
    const explained = (cell: number): boolean => around(target, cell).some((next) => over.data[next] <= target.data[cell])
    if (spot.length <= SPECK_CELLS && spot.every(explained)) for (const cell of spot) marked[cell] = 0
  })
}

interface FoundSpots extends FinishRestArea {
  /** The lowest the rest cutter goes in them. */
  lowestZ: number
}

/** The spots `own` can reach and none of `earlier` can. The reason when the shape cannot be read. */
function findSpots(project: Project, earlier: readonly Pass[], own: Pass): FoundSpots | ToolpathResult {
  const prepared = prepareSurfaceDomainAndSupport(project, own.settings)
  if (!prepared.ok) return prepared.result
  const { surface, modelTopZ } = prepared.data
  const { positions, index } = surface.mesh
  const bounds = computeXYBounds(positions)
  const cellSize = Math.max(
    effectiveToolTipRadius(own.tool) / 3,
    Math.sqrt((bounds.maxX - bounds.minX) * (bounds.maxY - bounds.minY) / MAX_HEIGHT_MAP_CELLS),
  )
  const map = getCachedHeightMap(surface.mesh as FinishSurfaceParallelCacheHost, positions, index, bounds, cellSize)

  // The lowest surface any earlier pass can cut, each less what it leaves everywhere.
  const left = new Float32Array(map.data.length).fill(Infinity)
  let finished: ClipperPath[] | null = []
  for (const pass of earlier) {
    const shape = prepareSurfaceDomainAndSupport(project, pass.settings)
    if (!shape.ok) return shape.result
    const tips = lowestTips(project, pass, shape.data, map)
    const negated = mapOver(map, (_x, _y, cell) => -tips.data[cell])
    negated.data.forEach((z, cell) => { if (z === Infinity) negated.data[cell] = -Infinity })
    const ignored = smallestLeftover(project, pass)
    const reached = mapOver(map, (x, y) => -safeToolTipZAt(x, y, negated, pass.tool) - ignored)
    left.forEach((z, cell) => { left[cell] = Math.min(z, reached.data[cell]) })
    if (finished !== null) {
      const slope = buildSurfaceSlopeDomain(pass.settings, map, (x, y) => safeToolTipZAt(x, y, map, pass.tool), [])
      finished = slope === null ? null : [...finished, ...slope]
    }
  }
  // Ground no earlier cutter touches stands above anything the rest cutter does.
  const standing = modelTopZ + 2 * own.tool.radius
  const leftMap = mapOver(map, (_x, _y, cell) => (Number.isFinite(map.data[cell]) ? Math.min(left[cell], standing) : -Infinity))

  const target = lowestTips(project, own, prepared.data, map)
  const over = mapOver(map, (x, y, cell) => (
    Number.isFinite(target.data[cell]) ? safeToolTipZAt(x, y, leftMap, own.tool) : Infinity
  ))
  const marked = new Uint8Array(map.data.length)
  target.data.forEach((z, cell) => { if (Number.isFinite(z) && over.data[cell] > z) marked[cell] = 1 })
  dropSpecks(marked, target, over)
  let lowestZ = Infinity
  marked.forEach((on, cell) => { if (on === 1) lowestZ = Math.min(lowestZ, target.data[cell]) })
  // Each pattern clips this to where its cutter may go, so growing over an edge is harmless.
  const overlap = grow(marked, map, Math.max(1, Math.round(passSpacing(own) / 2 / cellSize)))
  const spots = gridAreaPaths(map, (cell) => overlap[cell] === 1) ?? []
  return { spots, links: finished === null ? null : unionClipperPaths([...finished, ...spots]), lowestZ }
}

/** What a pattern reports when the spots leave it nothing to cut. */
const NO_SURFACE: ReadonlySet<ToolpathWarning['code']> = new Set<ToolpathWarning['code']>(['finishSlopeEmpty', 'constantScallopEmpty'])

/** Generate a 3D finish Rest pass from the passes before it in its chain. */
export function generateFinishRest(
  project: Project,
  operation: Operation,
  prefix: readonly Operation[],
  generate: (settings: Operation, area: FinishRestArea) => ToolpathResult | null,
): ToolpathResult {
  const root = prefix[0]
  const invalid = (name: string) => blocked(operation, { code: 'restChainInvalidPass', params: { operation: name } })
  if (!root || !isRestSource(root)) return invalid(root?.name ?? operation.name)

  const passes: Pass[] = []
  for (const pass of [...prefix, operation]) {
    const record = findOperationTool(project, pass)
    if (!record) return pass === operation ? blocked(operation, { code: 'noToolAssigned' }) : invalid(pass.name)
    const tool = normalizeToolForProject(record, project)
    const settings = pass === root ? pass : linkedRestSettings(root, pass)
    if (!(tool.radius > 0) || !Number.isFinite(tool.radius) || tool.type === 'drill') return invalid(pass.name)
    if (pass !== root && (pass.chainLink?.role !== 'rest' || pass.kind !== root.kind)) return invalid(pass.name)
    if (pass !== operation && (surfaceSlopeRange(settings) === 'invalid' || !finishScallopHeightIsValid(settings, tool))) {
      return invalid(pass.name)
    }
    const before = passes.at(-1)
    if (before && effectiveToolTipRadius(tool) >= effectiveToolTipRadius(before.tool)) {
      return blocked(operation, { code: 'restChainSmallerTool', params: { operation: pass.name } })
    }
    passes.push({ settings, tool })
  }

  const own = passes[passes.length - 1]
  const found = findSpots(project, passes.slice(0, -1), own)
  if ('moves' in found) return { ...found, operationId: operation.id, generatedRestRegions: [] }
  if (found.spots.length === 0) return blocked(operation, { code: 'restNothingToCut' })
  const result = generate(own.settings, found)
  if (!result) return invalid(operation.name)
  const generatedRestRegions = [{ z: found.lowestZ, loops: found.spots.map((path) => fromClipperPath(path)) }]
  const ownSlope = surfaceSlopeRange(own.settings) !== null
  if (hasCut(result) || ownSlope || result.warnings.some(({ code }) => !NO_SURFACE.has(code))) {
    return { ...result, generatedRestRegions }
  }
  return blocked(operation, { code: 'restNothingToCut' })
}
