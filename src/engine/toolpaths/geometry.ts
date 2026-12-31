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

import { bowlTrayGeometry } from '../../bowlTrayGeometry'
import { invalidCutterProfileField } from '../../pointRoundoverGeometry'
import { taperedBallGeometry } from '../../taperedBallGeometry'
import ClipperLib from 'clipper-lib'
import '../clipperQueues'
import { copyCurveChords, markCurveChord, offsetPathsWithCurves } from './curveChordEvidence'
import type { ToolpathWarning } from './warningCodes'
import type {
  CutDirection,
  DimensionRef,
  Operation,
  Point,
  Project,
  SketchFeature,
  SketchProfile,
  Tool,
} from '../../types/project'
import { sampleProfilePoints } from '../../types/project'
import { isBarStock } from '../../types/barStock'
import { isToolCompatibleWithOperation, supportsPointRoundover } from '../../toolPolicy'
import { convertLength, convertToolUnits, type Units } from '../../utils/units'
import { DEFAULT_CLIPPER_SCALE } from '../clipperScale'
import type {
  ClipperPath,
  FlattenedPath,
  NormalizedTool,
  ResolvedFeatureZSpan,
  ResolvedToolpathOperation,
} from './types'

// Re-exported for the many callers that already read it from this module; the
// value lives in `clipperScale.ts` so a Clipper-only analysis can avoid this
// module's store/Three.js-reaching import graph.
export { DEFAULT_CLIPPER_SCALE } from '../clipperScale'

// Default curve-flattening parameters used when sampling profiles into
// polylines for Clipper. These are exported (rather than left as inline
// `flattenProfile` argument defaults) because the segment-annotation logic in
// `arcReconstruction.ts` must flatten with the IDENTICAL parameters to map
// Clipper integer coordinates back to their source segments — see issue #122.
export const DEFAULT_FLATTEN_CURVE_SAMPLES = 24
export const DEFAULT_FLATTEN_ARC_STEP = Math.PI / 36

function clonePoint(point: Point): Point {
  return { x: point.x, y: point.y }
}

export function xyDistanceSquared(
  a: { x: number; y: number },
  b: { x: number; y: number },
): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  return dx * dx + dy * dy
}

export interface NearestNeighborOptions<T> {
  /** Position used to measure distance to a candidate. */
  positionOf: (item: T) => { x: number; y: number }
  /** Where the tool ends after visiting the item. Defaults to positionOf. */
  exitOf?: (item: T) => { x: number; y: number }
  /** Explicit start point. Omit to keep the first item in place and seed from it. */
  start?: { x: number; y: number } | null
  /** When provided, exact ties prefer the lower value. Omit for first-encountered-wins. */
  tieBreakOf?: (item: T) => number
}

interface NearestNeighborEntry<T> {
  item: T
  position: { x: number; y: number }
  exit: { x: number; y: number }
  tieBreak: number | null
}

export function greedyNearestNeighbor<T>(items: T[], options: NearestNeighborOptions<T>): T[] {
  if (items.length <= 1) return items

  const entries = items.map<NearestNeighborEntry<T>>((item) => {
    const position = options.positionOf(item)
    return {
      item,
      position,
      exit: options.exitOf?.(item) ?? position,
      tieBreak: options.tieBreakOf?.(item) ?? null,
    }
  })
  const explicitStart = options.start ?? null
  const ordered = explicitStart ? [] : [entries[0]]
  const remaining = explicitStart ? entries : entries.slice(1)
  let current = explicitStart
    ? { x: explicitStart.x, y: explicitStart.y }
    : { x: entries[0].exit.x, y: entries[0].exit.y }

  while (remaining.length > 0) {
    let bestIndex = 0
    let bestDistance = xyDistanceSquared(current, remaining[0].position)
    for (let index = 1; index < remaining.length; index += 1) {
      const distance = xyDistanceSquared(current, remaining[index].position)
      const candidateTieBreak = remaining[index].tieBreak
      const bestTieBreak = remaining[bestIndex].tieBreak
      if (
        distance < bestDistance
        || (
          distance === bestDistance
          && options.tieBreakOf !== undefined
          && candidateTieBreak !== null
          && bestTieBreak !== null
          && candidateTieBreak < bestTieBreak
        )
      ) {
        bestIndex = index
        bestDistance = distance
      }
    }

    const [next] = remaining.splice(bestIndex, 1)
    ordered.push(next)
    current = { x: next.exit.x, y: next.exit.y }
  }

  return ordered.map((entry) => entry.item)
}

export function resolveDimensionRef(project: Pick<Project, 'dimensions'>, value: DimensionRef): number {
  if (typeof value === 'number') {
    return value
  }
  const named = project.dimensions[value]
  if (!named) {
    throw new Error(`Unknown dimension reference: ${value}`)
  }
  return named.value
}

export function resolveFeatureZSpan(project: Pick<Project, 'dimensions'>, feature: SketchFeature): ResolvedFeatureZSpan {
  const top = resolveDimensionRef(project, feature.z_top)
  const bottom = resolveDimensionRef(project, feature.z_bottom)
  const min = Math.min(top, bottom)
  const max = Math.max(top, bottom)
  return {
    top,
    bottom,
    min,
    max,
    height: max - min,
  }
}

/** Shared preflight, including for callers that post cached motion. */
export function cutterProfileToolError(project: Project, operation: Operation): ToolpathWarning | null {
  const tool = project.tools.find(({ id }) => id === operation.toolRef)
  if (tool?.type === 'point_roundover') {
    if (invalidCutterProfileField(tool)) return { code: 'pointRoundoverInvalidGeometry' }
    if (!supportsPointRoundover(project, operation)) return { code: 'pointRoundoverDirectOnly' }
    return Number.isFinite(operation.carveDepth) && operation.carveDepth > 0 ? null : { code: 'carveDepthPositive' }
  }
  if (tool?.type === 'tapered_ball_endmill') {
    if (!normalizeToolForProject(tool, project).taperedBall) return { code: 'taperedBallInvalidGeometry' }
    if (project.meta.projectType !== 'milling' || !isToolCompatibleWithOperation(tool, operation.kind)) {
      return { code: 'noToolAssigned' }
    }
    return null
  }
  if (tool?.type !== 'bowl_tray') return null
  if (!normalizeToolForProject(tool, project).bowlTray) return { code: 'bowlTrayInvalidGeometry' }
  if (project.meta.projectType !== 'milling' || !isToolCompatibleWithOperation(tool, operation.kind)) {
    return { code: 'bowlTrayMillingOperationOnly' }
  }
  if (operation.kind === 'follow_line') {
    return Number.isFinite(operation.carveDepth) && operation.carveDepth > 0 ? null : { code: 'carveDepthPositive' }
  }
  if (!Number.isFinite(operation.stepdown) || operation.stepdown <= 0) return { code: 'stepdownPositive' }
  if (!(operation.stepover > 0 && operation.stepover <= 1)) return { code: 'operationStepoverRatioRange' }
  return null
}

export function normalizeToolForProject(tool: Tool, project: Project): NormalizedTool {
  const normalizedTool = tool.units === project.meta.units ? tool : convertToolUnits(tool, project.meta.units)
  const milling = normalizedTool.type !== 'plasma'
  const bowlTray = bowlTrayGeometry(normalizedTool)
  const taperedBall = normalizedTool.type === 'tapered_ball_endmill'
    ? taperedBallGeometry(normalizedTool)
    : null
  const cuttingLength = bowlTray?.cuttingLength
    ?? taperedBall?.cuttingLength
    ?? (normalizedTool.type === 'point_roundover' ? normalizedTool.cuttingLength : undefined)
  return {
    id: tool.id,
    name: tool.name,
    sourceUnits: tool.units,
    units: project.meta.units,
    type: normalizedTool.type,
    diameter: normalizedTool.diameter,
    radius: normalizedTool.diameter / 2,
    ...(!milling ? {
      pierceHeight: normalizedTool.pierceHeight ?? 0, cutHeight: normalizedTool.cutHeight ?? 0,
      pierceDelay: normalizedTool.pierceDelay ?? 0, qtplasmacMaterialNumber: normalizedTool.qtplasmacMaterialNumber,
    } : {}),
    ...(bowlTray ? { bowlTray } : {}),
    ...(taperedBall ? { taperedBall } : {}),
    ...(cuttingLength !== undefined ? { cuttingLength } : {}),
    vBitAngle: normalizedTool.type === 'v_bit' ? normalizedTool.vBitAngle ?? 60 : null,
    flutes: milling ? normalizedTool.flutes : 0,
    material: normalizedTool.material,
    defaultRpm: milling ? normalizedTool.defaultRpm : 0,
    defaultFeed: normalizedTool.defaultFeed,
    // A plasma tool's plunge feed is its drop feed: G-code piercing drops from
    // pierce height to cut height at it (#983). It is a consumable value the
    // operator configures, so it survives normalization (converted to project
    // units with the rest of the tool) instead of being zeroed like the
    // milling-only fields below. Zero stays zero: an unconfigured tool blocks
    // the export rather than inventing a physical feed.
    defaultPlungeFeed: normalizedTool.defaultPlungeFeed,
    defaultStepdown: milling ? normalizedTool.defaultStepdown : 0,
    defaultStepover: milling ? normalizedTool.defaultStepover : 0,
    maxCutDepth: cuttingLength !== undefined
      ? Math.min(normalizedTool.maxCutDepth > 0 ? normalizedTool.maxCutDepth : Infinity, cuttingLength)
      : milling ? normalizedTool.maxCutDepth : 0,
  }
}

export function resolveOperationTool(project: Project, operation: Operation): ResolvedToolpathOperation {
  const tool = operation.toolRef ? project.tools.find((c) => c.id === operation.toolRef) ?? null : null
  return {
    operation,
    tool: tool && isToolCompatibleWithOperation(tool, operation.kind) ? normalizeToolForProject(tool, project) : null,
    units: project.meta.units,
  }
}

export function flattenProfile(profile: SketchProfile, curveSamples = DEFAULT_FLATTEN_CURVE_SAMPLES, arcStepRadians = DEFAULT_FLATTEN_ARC_STEP): FlattenedPath {
  const spans: Array<{ start: number; count: number; center: Point }> = []
  const points = sampleProfilePoints(profile, curveSamples, arcStepRadians, (start, count, center) => {
    spans.push({ start, count, center })
  }).map(clonePoint)
  for (const { start, count, center } of spans) {
    for (let i = start; i < start + count; i++) {
      // A closed profile drops its duplicate last vertex in the sampler.
      markCurveChord(points[i], points[(i + 1) % points.length], center)
    }
  }
  return { points, closed: profile.closed }
}

export function ensureClosedPath(points: Point[]): Point[] {
  if (points.length === 0) return []
  const first = points[0]
  const last = points[points.length - 1]
  const closed = points.map(clonePoint)
  if (first.x !== last.x || first.y !== last.y) closed.push(clonePoint(first))
  copyCurveChords(points, closed)
  return closed
}

export function signedArea(points: Point[]): number {
  if (points.length < 3) return 0
  let area = 0
  const closed = ensureClosedPath(points)
  for (let i = 0; i < closed.length - 1; i++) {
    const a = closed[i]
    const b = closed[i + 1]
    area += a.x * b.y - b.x * a.y
  }
  return area / 2
}

export function isClockwise(points: Point[]): boolean {
  return signedArea(points) < 0
}

export function normalizeWinding(points: Point[], wantClockwise: boolean): Point[] {
  const closed = ensureClosedPath(points)
  const alreadyClockwise = isClockwise(closed)
  if (alreadyClockwise === wantClockwise) return closed
  const reversed = [...closed].reverse()
  const first = reversed[0]
  const last = reversed[reversed.length - 1]
  if (first.x !== last.x || first.y !== last.y) {
    reversed.push({ x: first.x, y: first.y })
  }
  return reversed
}

export function applyContourDirection(contours: Point[][], direction: 'conventional' | 'climb' = 'conventional'): Point[][] {
  // Conventional = no-op: Clipper's natural output is CCW in machine Y-up (isClockwise=false),
  // which equals conventional direction for inside/pocket cuts.  For outside edge cuts the
  // caller must invert the direction before calling here (CCW = climb for outside cuts).
  // Climb simply reverses each contour.
  if (direction === 'conventional') {
    return contours
  }
  return contours.map((c) => normalizeWinding(c, !isClockwise(c)))
}

export function oppositeDirection(direction: CutDirection | undefined): CutDirection {
  return direction === 'climb' ? 'conventional' : 'climb'
}

/**
 * Apply cut direction to a mix of outer-of-region and hole-of-region contours
 * where the tool's relationship to the contour differs per ring.
 *
 * `outerRingRole` describes whether the OUTER (CCW) rings have the tool on the
 * inside (e.g. roughing's clearable polygon — pocket-like) or on the outside
 * (e.g. waterline's offset-shadow — around-the-bump). HOLE rings (CW) get the
 * opposite role automatically within the same call.
 *
 * Why this exists: the simpler `applyContourDirection` assumes all contours
 * share one role (tool-inside) and lets the caller pre-invert direction for
 * tool-outside cases. That doesn't work when one set of contours mixes both
 * roles, as waterline rings do (outer ring around model, hole rings inside
 * pockets). This helper classifies per contour by natural winding and picks
 * the winding that produces the requested cut direction.
 *
 * Open polylines (e.g. closed contours clipped by a tab/clamp/add-feature
 * into segments) inherit the parent ring's traversal order. They are direction-
 * adjusted by reversing the point order when natural ≠ desired. Winding is
 * inferred from the polyline's signed area; for fragments that are tiny or
 * nearly straight this is ambiguous, so callers can pass an explicit per-
 * contour `naturalIsClockwise` hint via `closed`.
 */
export function applyContourDirectionBySide(
  contours: Point[][],
  direction: 'conventional' | 'climb' = 'conventional',
  outerRingRole: 'tool-inside' | 'tool-outside' = 'tool-inside',
  closed?: boolean[],
  naturalIsClockwise?: boolean[],
  toolInsidePerContour?: boolean[],
): Point[][] {
  return contours.map((c, i) => {
    if (c.length < 2) return c
    const isClosed = closed ? closed[i] : c.length >= 3

    // Determine tool-inside / tool-outside topology for THIS contour.
    //
    // Preferred: the caller has classified by an external geometric test
    // (e.g., is the ring's centroid inside the slice material?). That is
    // always more reliable than inferring from winding because Clipper's
    // open-path difference can flip closed-ring traversal direction even
    // when it doesn't actually clip the ring.
    //
    // Fallback: infer from winding combined with `outerRingRole`.
    const outerToolInside = outerRingRole === 'tool-inside'
    let toolInside: boolean
    if (toolInsidePerContour && i < toolInsidePerContour.length && toolInsidePerContour[i] !== undefined) {
      toolInside = toolInsidePerContour[i]
    } else {
      // Pick a winding source: actual signed area for closed contours
      // (definitive), hint for open polylines (signed area on a fragment is
      // ambiguous), and signed area as the last-resort fallback.
      const clockwiseHint = naturalIsClockwise ? naturalIsClockwise[i] : null
      const clockwise = isClosed
        ? isClockwise(c)
        : (clockwiseHint !== null && clockwiseHint !== undefined
            ? clockwiseHint
            : isClockwise(c))
      toolInside = clockwise ? !outerToolInside : outerToolInside
    }

    // Decide the WINDING the output should have to honor the user's setting.
    //   tool-inside  + climb       => CW
    //   tool-inside  + conventional=> CCW
    //   tool-outside + climb       => CCW
    //   tool-outside + conventional=> CW
    const wantClimb = direction === 'climb'
    const wantClockwise = toolInside ? wantClimb : !wantClimb

    if (isClosed) {
      return normalizeWinding(c, wantClockwise)
    }
    // Open polyline: ensure traversal order matches the desired winding.
    // For closed-ring-fragments, signed area on the fragment is ambiguous;
    // use the hint if provided to know whether the current order matches
    // the source ring's natural winding.
    const clockwiseHint = naturalIsClockwise ? naturalIsClockwise[i] : null
    const currentClockwise = clockwiseHint !== null && clockwiseHint !== undefined
      ? clockwiseHint
      : isClockwise(c)
    if (currentClockwise === wantClockwise) return c
    return [...c].reverse()
  })
}

export function toClipperPath(points: Point[], scale = DEFAULT_CLIPPER_SCALE): ClipperPath {
  const closed = ensureClosedPath(points)
  const path = closed.map(p => ({ X: Math.round(p.x * scale), Y: Math.round(p.y * scale) }))
  copyCurveChords(closed, path, center => ({ x: center.x * scale, y: center.y * scale }))
  return path
}

export function fromClipperPath(path: ClipperPath, scale = DEFAULT_CLIPPER_SCALE): Point[] {
  const points = path.map(p => ({ x: p.X / scale, y: p.Y / scale }))
  copyCurveChords(path, points, center => ({ x: center.x / scale, y: center.y / scale }))
  return points
}

const MAX_ROUND_JOIN_DEVIATION_MM = 0.01
const ROUND_JOIN_ARC_TOLERANCE_RATIO = 0.01

/**
 * How far, in Clipper units, a round join's chords may lie inside the true arc
 * for an offset of `delta` Clipper units.
 *
 * Bounded both relatively and absolutely: small offsets stay proportionally
 * accurate, and large ones never deviate by more than 0.01 mm. Clipper units
 * are scaled project units, so the absolute bound has to be converted; read as
 * a bare 0.01 it let an inch project cut 0.01 in into a corner (#1227).
 */
export function roundJoinArcTolerance(delta: number, units: Units): number {
  const maxDeviation = convertLength(MAX_ROUND_JOIN_DEVIATION_MM, 'mm', units) * DEFAULT_CLIPPER_SCALE
  return Math.max(1, Math.min(maxDeviation, Math.abs(delta) * ROUND_JOIN_ARC_TOLERANCE_RATIO))
}

/** Coincidence tolerance for XY comparisons in project units. */
export const XY_EPSILON = 1e-9

/** True when two points are coincident in XY within `epsilon`. */
export function samePointXY(
  a: { x: number; y: number },
  b: { x: number; y: number },
  epsilon = XY_EPSILON,
): boolean {
  return Math.abs(a.x - b.x) <= epsilon && Math.abs(a.y - b.y) <= epsilon
}

/**
 * Grow (or shrink) a closed keep-out boundary. `delta` is in **Clipper units**,
 * not project units — unlike `modelProtection.offsetClipperPaths`, which scales
 * for you. Callers here pass `distance * DEFAULT_CLIPPER_SCALE`.
 *
 * Round joins follow `roundJoinArcTolerance`, which needs the project's units.
 * Every consumer that grows a keep-out (tab footprints, retained walls, obstacle envelopes)
 * must share this policy — two callers approximating the same boundary to
 * different tolerances is how one keep-out ends up with two disagreeing edges,
 * and a cutter threading the gap between them.
 */
export function offsetKeepOutPaths(
  paths: ClipperPath[],
  delta: number,
  units: Units,
  joinType: number = ClipperLib.JoinType.jtMiter,
): ClipperPath[] {
  if (paths.length === 0) {
    return []
  }

  return offsetPathsWithCurves(paths, delta, joinType, roundJoinArcTolerance(delta, units))
}

export function checkMaxCutDepthWarning(tool: NormalizedTool, cutDepth: number): ToolpathWarning | null {
  if (tool.maxCutDepth > 0 && cutDepth > tool.maxCutDepth) {
    return {
      code: 'cutDepthExceedsToolMax',
      params: { depth: cutDepth.toFixed(3), max: tool.maxCutDepth.toFixed(3), units: tool.units },
    }
  }
  return null
}

export function getOperationClearance(project: Project): number {
  return Math.max(0, project.meta.operationClearanceZ)
}

// A layer carries its own physical ceiling, independent of the assembly.
export const bandClearance = Symbol('physical blank clearance')

/**
 * Decide whether this target crosses the band boundary using placed dimensions.
 * Float32 mesh vertices can round a flush face above stock, especially in inches.
 * Keep the original level grid and finish paths for targets that fit (#1402).
 */
export function surfaceCutCeiling(project: Project, models: readonly SketchFeature[]): number {
  if (bandClearance in project) return project.stock.thickness
  const top = project.stock.thickness
  return !isBarStock(project.stock) && models.some((model) => resolveFeatureZSpan(project, model).max > top)
    ? top
    : Infinity
}

/** Setup-local clearance above all physical model material, even outside the target (#1402).
 * Cache comparisons also ask for the opposite face before setup transforms run.
 */
export function modelClearanceTopZ(project: Project, bottomFace = false): number {
  if (bandClearance in project && typeof project[bandClearance] === 'number') return project[bandClearance]
  let top = project.stock.thickness
  if (project.meta.modelAboveStock === 'not_cut_yet') return top
  for (const feature of project.features) {
    if (project.featureDefinitions?.[feature.definitionId]?.operation !== 'model') continue
    const a = resolveDimensionRef(project, feature.z_top)
    const b = resolveDimensionRef(project, feature.z_bottom)
    top = Math.max(top, bottomFace ? project.stock.thickness - Math.min(a, b) : Math.max(a, b))
  }
  return top
}

export function getOperationSafeZ(project: Project, featureSpans: ResolvedFeatureZSpan[] = []): number {
  const highestFeatureZ = featureSpans.reduce((h, span) => Math.max(h, span.max), 0)
  return Math.max(highestFeatureZ, modelClearanceTopZ(project)) + getOperationClearance(project)
}
