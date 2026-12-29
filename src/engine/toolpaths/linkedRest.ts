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
import type { Operation, Point, Project } from '../../types/project'
import { findOperationTool } from '../../toolPolicy'
import { bowlTrayReach } from '../../bowlTrayGeometry'
import { cutterSurfaceZ } from '../simulation/tools'
import { isRestSource, linkedRestSettings } from '../operations/operationChains'
import { appendAll } from './appendAll'
import { DEFAULT_CLIPPER_SCALE, fromClipperPath, normalizeToolForProject, toClipperPath } from './geometry'
import type { ClosedGuideFragment } from './guideFragments'
import { differenceClipperPaths, intersectClipperPaths, unionClipperPaths } from './modelProtection'
import { buildMaskFromClipperPaths } from './regions'
import { resolveRegionDomainCurve } from './regionDomain'
import type { EarlierCuts } from './stayDown'
import type { ClipperPath, GeneratedRestRegion, NormalizedTool, ToolpathMove, ToolpathResult } from './types'
import type { ToolpathWarning } from './warningCodes'
import { warningSeverity } from './warningCodes'

const GRID = 1 / DEFAULT_CLIPPER_SCALE
/** Integer-grid and arc sampling noise in a swept area. */
export const SWEEP_TOLERANCE = 4 * GRID

type RestPathGenerator = (operation: Operation, domain?: LinkedRestDomain) => ToolpathResult | null

/** What an earlier pass cut, and what limited where it could go. */
export interface CutCoverage extends EarlierCuts {
  radius: number
  radialLeave: number
  atDepth(z: number): ClipperPath[]
  /** The same round `areas` only, for depths asked for from the lowest up. */
  risingNear(areas: ClipperPath[]): (z: number) => ClipperPath[]
}

/** Segments offset together in a sweep. Clipper slows sharply when more of the path overlaps itself in one call. */
const SWEEP_PIECE_SEGMENTS = 200

function offsetOnce(paths: ClipperPath[], radius: number, end: number): ClipperPath[] {
  const offsetter = new ClipperLib.ClipperOffset(2, 1)
  offsetter.AddPaths(paths, ClipperLib.JoinType.jtRound, end)
  const result: ClipperPath[] = []
  offsetter.Execute(result, radius * DEFAULT_CLIPPER_SCALE)
  return result
}

/** Merge in pairs, so most unions only see a small neighbourhood. */
function mergePieces(pieces: ClipperPath[][]): ClipperPath[] {
  let merged = pieces
  while (merged.length > 1) {
    const next: ClipperPath[][] = []
    for (let i = 0; i < merged.length; i += 2) {
      next.push(i + 1 < merged.length ? unionClipperPaths([...merged[i], ...merged[i + 1]]) : merged[i])
    }
    merged = next
  }
  return merged[0] ?? []
}

/** The ground a round cutter covers along open paths. */
export function sweepPaths(paths: ClipperPath[], radius: number): ClipperPath[] {
  if (radius <= GRID) return []
  const pieces: ClipperPath[][] = []
  let piece: ClipperPath[] = []
  let room = SWEEP_PIECE_SEGMENTS
  for (const path of paths) {
    let start = 0
    do {
      const end = Math.min(path.length - 1, start + room)
      piece.push(path.slice(start, end + 1))
      room -= Math.max(1, end - start)
      start = end
      if (room <= 0) {
        pieces.push(piece)
        piece = []
        room = SWEEP_PIECE_SEGMENTS
      }
    } while (start < path.length - 1)
  }
  if (piece.length > 0) pieces.push(piece)
  return mergePieces(pieces.map((part) => offsetOnce(part, radius, ClipperLib.EndType.etOpenRound)))
}

interface AreaNode {
  Contour(): ClipperPath
  Childs(): AreaNode[]
}

/** Each separate area as its outline followed by its holes. */
function separateAreas(paths: ClipperPath[]): ClipperPath[][] {
  const clipper = new ClipperLib.Clipper()
  clipper.AddPaths(paths, ClipperLib.PolyType.ptSubject, true)
  const tree = new ClipperLib.PolyTree()
  clipper.Execute(ClipperLib.ClipType.ctUnion, tree, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero)
  const areas: ClipperPath[][] = []
  const outlines = [...(tree as unknown as AreaNode).Childs()]
  for (let outline = outlines.pop(); outline; outline = outlines.pop()) {
    const holes = outline.Childs()
    areas.push([outline.Contour(), ...holes.map((hole) => hole.Contour())])
    for (const hole of holes) appendAll(outlines, hole.Childs())
  }
  return areas
}

/**
 * Grow closed areas outwards. Each separate area is offset on its own: one call
 * over hundreds of overlapping results is slow and can drop small areas.
 */
export function growAreas(paths: ClipperPath[], radius: number): ClipperPath[] {
  if (paths.length === 0 || radius <= GRID) return []
  return mergePieces(separateAreas(paths).map((area) => offsetOnce(area, radius, ClipperLib.EndType.etClosedPolygon)))
}

/**
 * Shrink closed areas inwards, by taking off what a round cutter covers along
 * their edges. Offsetting inwards in one call can lose a whole small area.
 */
export function shrinkAreas(paths: ClipperPath[], radius: number): ClipperPath[] {
  if (paths.length === 0 || radius <= GRID) return paths
  return differenceClipperPaths(paths, sweepPaths(paths.map((path) => [...path, path[0]]), radius))
}

function pathsKey(paths: readonly ClipperPath[]): string {
  return paths.map((path) => path.map(({ X, Y }) => X + ',' + Y).join(';')).join('|')
}

function profileRadius(tool: NormalizedTool, tipZ: number, z: number): number {
  if (tipZ > z + GRID / 10) return 0
  if (tool.bowlTray) return bowlTrayReach(tool.bowlTray, z - tipZ)
  const heightAt = (r: number) => cutterSurfaceZ(tool.type, tool.radius, tipZ, r, tool.vBitAngle)
  const outer = heightAt(tool.radius)
  if (outer === null) return 0
  if (outer <= z + GRID / 10) return tool.radius
  let lower = 0
  let upper = tool.radius
  while (upper - lower > GRID) {
    const r = (upper + lower) / 2
    if ((heightAt(r) ?? Infinity) <= z) lower = r
    else upper = r
  }
  return lower
}

interface Frame { minX: number; minY: number; maxX: number; maxY: number }

/** The box round each separate area, grown by `reach`. */
function areaFrames(paths: ClipperPath[], reach: number): Frame[] {
  return separateAreas(paths).map(([outline]) => {
    const frame = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }
    for (const { X, Y } of outline) {
      frame.minX = Math.min(frame.minX, X * GRID - reach)
      frame.maxX = Math.max(frame.maxX, X * GRID + reach)
      frame.minY = Math.min(frame.minY, Y * GRID - reach)
      frame.maxY = Math.max(frame.maxY, Y * GRID + reach)
    }
    return frame
  })
}

function moveInFrame({ from, to }: ToolpathMove, frame: Frame): boolean {
  return Math.max(from.x, to.x) >= frame.minX && Math.min(from.x, to.x) <= frame.maxX
    && Math.max(from.y, to.y) >= frame.minY && Math.min(from.y, to.y) <= frame.maxY
}

/** The paths of a conservative cutter cross section over the part of a cut that reaches z, by radius. */
function cutPathsAtDepth(
  moves: readonly ToolpathMove[],
  tool: NormalizedTool,
  z: number,
): Map<number, ClipperPath[]> {
  const pathsByRadius = new Map<number, ClipperPath[]>()
  let active: { radius: number; points: ClipperPath } | undefined
  for (const move of moves) {
    if (move.kind === 'rapid' || move.kind === 'plunge'
      || (move.from.x === move.to.x && move.from.y === move.to.y)
      || Math.min(move.from.z, move.to.z) > z + GRID / 10) {
      active = undefined
      continue
    }
    let { from, to } = move
    if (Math.max(from.z, to.z) > z + GRID / 10) {
      const t = (z - from.z) / (to.z - from.z)
      const atDepth = { x: from.x + t * (to.x - from.x), y: from.y + t * (to.y - from.y), z }
      if (from.z > z) from = atDepth
      else to = atDepth
    }
    const radius = Math.floor(profileRadius(tool, Math.max(from.z, to.z), z) / GRID) * GRID
    if (radius <= GRID) {
      active = undefined
      continue
    }
    const [first, last] = toClipperPath([from, to])
    const tail = active?.points.at(-1)
    if (active?.radius === radius && tail?.X === first.X && tail.Y === first.Y) {
      active.points.push(last)
    } else {
      const points = [first, last]
      const paths = pathsByRadius.get(radius)
      if (paths) paths.push(points)
      else pathsByRadius.set(radius, [points])
      active = { radius, points }
    }
  }
  // Identical XY contours often repeat at every stepdown. Offset their
  // common sweep once, even when many levels reach this depth slice.
  for (const [radius, paths] of pathsByRadius) {
    pathsByRadius.set(radius, [...new Map(paths.map((path) => [pathsKey([path]), path])).values()])
  }
  return pathsByRadius
}

function coverageFor(result: ToolpathResult, tool: NormalizedTool, radialLeave: number): CutCoverage {
  const byDepth = new Map<number, ClipperPath[]>()
  // Neighbouring levels are often reached by exactly the same cuts.
  const byCuts = new Map<string, ClipperPath[]>()
  const sweepCuts = (cuts: Iterable<[number, ClipperPath[]]>): ClipperPath[] => (
    mergePieces([...cuts].map(([radius, paths]) => sweepPaths(paths, radius)))
  )
  return {
    moves: result.moves,
    tool,
    radius: tool.radius,
    radialLeave,
    atDepth(z) {
      const cached = byDepth.get(z)
      if (cached) return cached
      const cuts = [...cutPathsAtDepth(result.moves, tool, z)]
      const key = cuts.map(([radius, paths]) => radius + ':' + pathsKey(paths)).join('/')
      let covered = byCuts.get(key)
      if (!covered) {
        covered = sweepCuts(cuts)
        byCuts.set(key, covered)
      }
      byDepth.set(z, covered)
      return covered
    },
    risingNear(areas) {
      const frames = areaFrames(areas, tool.radius)
      let waiting = result.moves.filter((move) => frames.some((frame) => moveInFrame(move, frame)))
      let covered: ClipperPath[] = []
      return (z) => {
        const reached = sweepCuts(cutPathsAtDepth(waiting, tool, z))
        if (reached.length > 0) covered = unionClipperPaths([...covered, ...reached])
        // A flat cutter covers no more ground higher up than where it cut.
        if (tool.type === 'flat_endmill') waiting = waiting.filter(({ from, to }) => Math.max(from.z, to.z) > z)
        return covered
      }
    },
  }
}

export interface LinkedRestDomain {
  /** What the earlier passes of the chain cut. */
  earlier: readonly CutCoverage[]
  /** Show `paths` as rest area at this depth. */
  remember(z: number, paths: ClipperPath[]): void
  area(z: number, eligible: ClipperPath[], centres: ClipperPath[]): ClipperPath[]
  curves(z: number, fragments: ClosedGuideFragment[]): ClosedGuideFragment[]
}

/** The leftover of one eligible area, shared by every level with the same coverage. */
interface RestSearch {
  residual: ClipperPath[]
  /** Everywhere a cutter centre can reach the leftover from. */
  near: ClipperPath[]
  /** Leftover reached, by allowed cutter centres. */
  reached: Map<string, ClipperPath[]>
}

function remainingAreas(
  previous: readonly CutCoverage[],
  toolRadius: number,
  generated: Map<number, ClipperPath[]>,
): LinkedRestDomain {
  const coverages: { swept: ClipperPath[][]; covered: ClipperPath[]; searches: Map<string, RestSearch> }[] = []
  const coverageAt = (z: number) => {
    const swept = previous.map((pass) => pass.atDepth(z))
    let coverage = coverages.find((known) => known.swept.every((paths, index) => paths === swept[index]))
    if (!coverage) {
      // Suppress integer-grid and tessellation crumbs. The overlap below
      // still brings the cutter into the previous pass at a real handoff.
      const covered = growAreas(unionClipperPaths(swept.flat()), SWEEP_TOLERANCE)
      coverage = { swept, covered, searches: new Map() }
      coverages.push(coverage)
    }
    return coverage
  }
  const remember = (z: number, paths: ClipperPath[]) => {
    if (paths.length === 0) return
    generated.set(z, unionClipperPaths([...(generated.get(z) ?? []), ...paths]))
  }
  return {
    earlier: previous,
    remember,
    area(z, eligible, centres) {
      if (centres.length === 0) return []
      const { covered, searches } = coverageAt(z)
      const key = pathsKey(eligible)
      let search = searches.get(key)
      if (!search) {
        const residual = differenceClipperPaths(eligible, covered)
        search = { residual, near: growAreas(residual, toolRadius + SWEEP_TOLERANCE), reached: new Map() }
        searches.set(key, search)
      }
      // Always clipped from this level's own centres, which carry its curve evidence.
      const allowed = intersectClipperPaths(centres, search.near)
      if (allowed.length > 0) {
        const allowedKey = pathsKey(allowed)
        let reached = search.reached.get(allowedKey)
        if (!reached) {
          reached = intersectClipperPaths(search.residual, growAreas(allowed, toolRadius))
          search.reached.set(allowedKey, reached)
        }
        remember(z, reached)
      }
      return allowed
    },
    curves(z, fragments) {
      const guidePaths = fragments.map(({ points, closed }) => (
        toClipperPath(closed ? [...points, points[0]] : points)
      ))
      // The edge generators already account for the wall, manual Regions,
      // and obstacles. Only the swept corridor of their legal guide is eligible.
      const eligible = sweepPaths(guidePaths, toolRadius)
      const residual = differenceClipperPaths(eligible, coverageAt(z).covered)
      const allowed = growAreas(residual, toolRadius + SWEEP_TOLERANCE)
      const mask = buildMaskFromClipperPaths(allowed)
      if (!mask) return []
      const clipped = fragments.flatMap(({ points, closed }) => resolveRegionDomainCurve(points, closed, mask, 0))
      if (clipped.length > 0) remember(z, residual)
      return clipped
    },
  }
}

function blocked(operation: Operation, warning: ToolpathWarning): ToolpathResult {
  return { operationId: operation.id, moves: [], warnings: [warning], bounds: null }
}

function hasCut(result: ToolpathResult): boolean {
  return result.moves.some(({ kind, from, to }) => kind === 'cut' && (from.x !== to.x || from.y !== to.y))
}

function generatedRegions(levels: Map<number, ClipperPath[]>): GeneratedRestRegion[] {
  return [...levels.entries()].sort(([a], [b]) => b - a).map(([z, paths]) => ({
    z,
    loops: paths.map((path): Point[] => fromClipperPath(path)),
  }))
}

/** What a 3D rough reports when a pass's own settings leave it no levels to look at. */
const NO_ROUGH_LEVELS: ReadonlySet<ToolpathWarning['code']> = new Set<ToolpathWarning['code']>([
  'stepoverRatioRange', 'surface3dStockToLeaveTooLarge', 'surface3dNoDepthInPocket',
  'surface3dNoStepLevels', 'surface3dNoLevels', 'surface3dMeshTooDense',
])

/** Resolve the prefix once in the same top-down setup frame as the requested pass. */
export function generateLinkedRest(
  project: Project,
  operation: Operation,
  prefix: readonly Operation[],
  generate: RestPathGenerator,
): ToolpathResult {
  const root = prefix[0]
  const invalid = (name: string) => blocked(operation, {
    code: 'restChainInvalidPass',
    params: { operation: name },
  })
  if (!root || !isRestSource(root)
    || (root.kind !== 'pocket' && root.edgeStrategy === 'trochoidal')) return invalid(root?.name ?? operation.name)

  const previous: CutCoverage[] = []
  for (const pass of [...prefix, operation]) {
    const toolRecord = findOperationTool(project, pass)
    if (!toolRecord) return pass === operation ? blocked(operation, { code: 'noToolAssigned' }) : invalid(pass.name)
    const tool = normalizeToolForProject(toolRecord, project)
    if (!Number.isFinite(tool.radius) || tool.radius <= GRID || tool.type === 'drill') return invalid(pass.name)
    if (pass !== root && (pass.chainLink?.role !== 'rest' || pass.kind !== root.kind)) return invalid(pass.name)
    if (previous.length > 0 && tool.radius >= previous[previous.length - 1].radius) {
      return blocked(operation, { code: 'restChainSmallerTool', params: { operation: pass.name } })
    }
    const settings = pass === root ? pass : linkedRestSettings(root, pass)
    const levels = new Map<number, ClipperPath[]>()
    const domain = pass === root ? undefined : remainingAreas(previous, tool.bowlTray?.flatRadius ?? tool.radius, levels)
    const result = generate(settings, domain)
    if (!result || (pass === root && !hasCut(result))) return invalid(pass.name)
    if (pass !== operation && result.collidingMoveIndices?.length) return invalid(pass.name)
    if (result.warnings.some((warning) => warningSeverity(warning.code) === 'error'
      || warning.code === 'noToolAssigned' || warning.code === 'stepdownPositive'
      || warning.code === 'operationStepoverRatioRange' || warning.code === 'toolDiameterPositive')) {
      return pass === operation ? result : invalid(pass.name)
    }
    if (pass === operation) {
      const generatedRestRegions = generatedRegions(levels)
      const nothingToCut = root.kind === 'rough_surface' && generatedRestRegions.length === 0 && !hasCut(result)
        && !result.warnings.some(({ code }) => NO_ROUGH_LEVELS.has(code))
      const warnings: ToolpathWarning[] = nothingToCut ? [{ code: 'restNothingToCut' }, ...result.warnings] : result.warnings
      return { ...result, warnings, generatedRestRegions }
    }
    previous.push(coverageFor(result, tool, Math.max(0, settings.stockToLeaveRadial)))
  }
  return invalid(operation.name)
}
