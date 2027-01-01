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
 * Stay down between cuts (#1495): replace a retract, rapid and plunge with a
 * move at depth.
 *
 * A link may only cross ground this operation has already cut to that depth, or
 * that the next cut is about to clear as it starts. So the link never takes
 * stock the operation would leave: a wall, an island, a tab, a clamp or a
 * neighbouring part stands where the operation itself did not cut. A Rest pass
 * also counts what the earlier passes of its chain cut (#1499). Ground that any
 * other operation cleared counts as uncut.
 *
 * Where that depth is not clear all the way (#1501), the cutter steps up to just
 * above ground cut at a higher level, crosses it at feed and goes down again.
 * Where a lift stays, the descent after it is fed only from just above the
 * remaining stock.
 */

import type { Operation, Project } from '../../types/project'
import { convertLength } from '../../utils/units'
import { projectRapidSpeeds, rapidMoveSeconds } from '../gcode/rapidSpeed'
import { appendAll } from './appendAll'
import { expandedClampBounds, moveIntersectsClamp } from './clamps'
import { canStayDown } from './clearingControls'
import { getOperationClearance, normalizeToolForProject, surfaceCutCeiling } from './geometry'
import { resolveSlotFeedScale, updateBounds } from './pocket'
import type { NormalizedTool, ToolpathBounds, ToolpathMove, ToolpathPoint, ToolpathResult } from './types'

export const STAY_DOWN_SOURCE = 'stay-down'

const Z_EPS = 1e-6
const XY_EPS = 1e-7
/** How far a link's edge may pass into uncut ground, in mm: arc sampling, not a cut. */
const EDGE_TOLERANCE_MM = 0.01
/** A lift has to save at least this much, and half the link's time, to be kept. */
export const LIFT_SAVES_SECONDS = 3
/** Bounds on the search for a way along earlier cuts. */
const ROUTE_TRIES = 100
const ROUTE_PLACES = 4000
/** How many of the latest moves in each cell to try before all of them. */
const LATEST_CUTS = 30
/** A rapid below safe Z keeps at least this far above the ground, in mm. */
const LEAST_CLEARANCE_MM = 0.5
/** Going lower than safe Z is not worth checking for less than this, in mm. */
const LEAST_GAIN_MM = 1
/** How far above cleared ground the cutter crosses it, in mm, so vibration leaves no marks. */
export const STEP_GAP_MM = 0.25

/** A move, with the radius it swept when an earlier pass's cutter made it. */
interface Span { a: ToolpathPoint; b: ToolpathPoint; radius?: number }

/** One number per cell of the grid, for cells up to 2^25 from its origin. */
const cellKey = (ix: number, iy: number): number => ix * 2 ** 26 + iy

/** What an earlier pass of a Rest chain cut, and with which cutter. */
export interface EarlierCuts { moves: readonly ToolpathMove[]; tool: NormalizedTool }

const xyLength = (a: ToolpathPoint, b: ToolpathPoint): number => Math.hypot(b.x - a.x, b.y - a.y)

const between = (a: ToolpathPoint, b: ToolpathPoint, t: number): ToolpathPoint => (
  { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t }
)

/** The part of a move at or below `z`. */
function partBelow(span: Span, z: number): Span | null {
  const { a, b, radius } = span
  const limit = z + Z_EPS
  if (a.z <= limit && b.z <= limit) return span
  if (a.z > limit && b.z > limit) return null
  const cross = between(a, b, (limit - a.z) / (b.z - a.z))
  return a.z > limit ? { a: cross, b, radius } : { a, b: cross, radius }
}

/** Shortest distance from (x, y) to the span. */
function distanceTo({ a, b }: Span, x: number, y: number): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const lengthSq = dx * dx + dy * dy
  const t = lengthSq > 0 ? Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / lengthSq)) : 0
  const offX = x - a.x - dx * t
  const offY = y - a.y - dy * t
  return Math.sqrt(offX * offX + offY * offY)
}

/** Closest place on the span to `p`, at the height of `p`. */
function closestOn({ a, b }: Span, p: ToolpathPoint): ToolpathPoint {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const lengthSq = dx * dx + dy * dy
  const t = lengthSq > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSq)) : 0
  return { x: a.x + dx * t, y: a.y + dy * t, z: p.z }
}

/** True when the span may come within `reach` of the path from `a` to `b`. Never false for one that does. */
function mayReach(span: Span, a: ToolpathPoint, b: ToolpathPoint, reach: number): boolean {
  const length = xyLength(a, b)
  if (length === 0) return distanceTo(span, a.x, a.y) <= reach
  const ux = (b.x - a.x) / length
  const uy = (b.y - a.y) / length
  const s0 = (span.a.x - a.x) * ux + (span.a.y - a.y) * uy
  const s1 = (span.b.x - a.x) * ux + (span.b.y - a.y) * uy
  const d0 = (span.a.y - a.y) * ux - (span.a.x - a.x) * uy
  const d1 = (span.b.y - a.y) * ux - (span.b.x - a.x) * uy
  return Math.max(s0, s1) >= -reach && Math.min(s0, s1) <= length + reach
    && Math.max(d0, d1) >= -reach && Math.min(d0, d1) <= reach
}

const placeKey = (p: ToolpathPoint): string => `${Math.round(p.x * 1e5)},${Math.round(p.y * 1e5)}`

/** Smallest cost first. */
class Queue<T> {
  private readonly items: { cost: number; value: T }[] = []

  push(cost: number, value: T): void {
    const { items } = this
    let i = items.push({ cost, value }) - 1
    while (i > 0) {
      const parent = (i - 1) >> 1
      if (items[parent].cost <= items[i].cost) break
      ;[items[parent], items[i]] = [items[i], items[parent]]
      i = parent
    }
  }

  pop(): { cost: number; value: T } | undefined {
    const { items } = this
    const first = items[0]
    const last = items.pop()
    if (!first || !last || items.length === 0) return first
    items[0] = last
    for (let i = 0; ;) {
      let least = i
      for (const child of [2 * i + 1, 2 * i + 2]) if (child < items.length && items[child].cost < items[least].cost) least = child
      if (least === i) return first
      ;[items[least], items[i]] = [items[i], items[least]]
      i = least
    }
  }
}

/** A place reached along ground already cut. `done` marks the way off it to the goal. */
interface Step { at: ToolpathPoint; length: number; before: Step | null; done: boolean }

/** The ground a flat cutter has swept, as the moves that swept it. */
export class SweptGround {
  private readonly cells = new Map<number, Span[]>()
  /** Spans by the places they start and end, for walking along them. */
  private readonly ends = new Map<string, Span[]>()
  /** Heights the cutter worked at, lowest first. */
  private levels: number[] = []
  private readonly radius: number
  private readonly tolerance: number
  /** The widest cutter that swept any of it. */
  private widest: number

  constructor(radius: number, tolerance: number) {
    this.radius = radius
    this.widest = radius
    this.tolerance = Math.min(tolerance, radius / 20)
  }

  private cellsNear(a: ToolpathPoint, b: ToolpathPoint, margin: number): number[] {
    const size = this.radius
    const steps = Math.max(1, Math.ceil(xyLength(a, b) / size))
    // Long moves are walked, so a diagonal does not claim its whole box.
    const near: number[] = []
    const seen = steps > 1 ? new Set<number>() : null
    for (let step = 0; step < steps; step += 1) {
      const p = between(a, b, step / steps)
      const q = between(a, b, (step + 1) / steps)
      for (let ix = Math.floor((Math.min(p.x, q.x) - margin) / size); ix <= Math.floor((Math.max(p.x, q.x) + margin) / size); ix += 1) {
        for (let iy = Math.floor((Math.min(p.y, q.y) - margin) / size); iy <= Math.floor((Math.max(p.y, q.y) + margin) / size); iy += 1) {
          const key = cellKey(ix, iy)
          if (seen?.has(key)) continue
          seen?.add(key)
          near.push(key)
        }
      }
    }
    return near
  }

  /** Add what a cutter swept. Its radius is never less than this cutter's. */
  add(moves: readonly ToolpathMove[], radius = this.radius): void {
    this.widest = Math.max(this.widest, radius)
    for (const { from: a, to: b } of moves) {
      const span = { a, b, radius }
      if (Math.abs(a.z - b.z) <= Z_EPS && !this.levels.some((z) => Math.abs(z - a.z) <= Z_EPS)) {
        this.levels = [...this.levels, a.z].sort((p, q) => p - q)
      }
      for (const key of this.cellsNear(a, b, 0)) {
        const cell = this.cells.get(key)
        if (cell) cell.push(span)
        else this.cells.set(key, [span])
      }
      if (xyLength(a, b) <= XY_EPS) continue
      for (const key of new Set([placeKey(a), placeKey(b)])) {
        const joined = this.ends.get(key)
        if (joined) joined.push(span)
        else this.ends.set(key, [span])
      }
    }
  }

  /** True when the cutter moving level from `a` to `b` stays on swept ground, `extra` included. */
  covers(a: ToolpathPoint, b: ToolpathPoint, extra: readonly ToolpathMove[] = []): boolean {
    return this.coversPaths([{ a, b }], extra)
  }

  /** The same for several level moves, all at one height. */
  coversPaths(path: readonly Span[], extra: readonly ToolpathMove[] = []): boolean {
    const { radius, tolerance, widest } = this
    const { z } = path[0].a
    const spans: Span[] = []
    for (const { from, to } of extra) {
      const below = partBelow({ a: from, b: to }, z)
      if (below) spans.push(below)
    }

    // Cheap points first: the middle and both edges of the path.
    const inner = radius - tolerance
    for (const { a, b } of path) {
      const length = xyLength(a, b)
      const nx = length > 0 ? (-(b.y - a.y) / length) * inner : 0
      const ny = length > 0 ? ((b.x - a.x) / length) * inner : 0
      const steps = Math.max(1, Math.ceil(length / (radius / 2)))
      for (let step = 0; step <= steps; step += 1) {
        const p = between(a, b, step / steps)
        for (const side of [0, 1, -1]) {
          const x = p.x + nx * side
          const y = p.y + ny * side
          if (!spans.some((span) => distanceTo(span, x, y) <= radius) && !this.sweptAt(x, y, z)) return false
        }
      }
    }
    // The latest cuts nearby are mostly enough to show that the path is clear.
    return [LATEST_CUTS, Infinity].some((latest) => {
      const nearby = new Set(path.flatMap(({ a, b }) => this.near(a, b, radius + widest, latest)))
      const below: Span[] = []
      for (const span of [...spans, ...nearby]) {
        const part = partBelow(span, z)
        if (part) below.push(part)
      }
      if (latest !== Infinity) return this.pathInside(path, below)
      // Every level repeats the same moves, and one copy of each is enough.
      const known = new Map(below.map((span) => [`${placeKey(span.a)};${placeKey(span.b)};${span.radius ?? radius}`, span]))
      return this.pathInside(path, [...known.values()])
    })
  }

  /** True when a cutter swept the point at or below `z`. Looks at the latest moves first. */
  private sweptAt(x: number, y: number, z: number): boolean {
    const p = { x, y, z }
    for (const key of this.cellsNear(p, p, this.widest)) {
      const cell = this.cells.get(key) ?? []
      for (let i = cell.length - 1; i >= 0; i -= 1) {
        const below = partBelow(cell[i], z)
        if (below && distanceTo(below, x, y) <= (below.radius ?? this.radius)) return true
      }
    }
    return false
  }

  /** The lowest level from `least` to `most` at which the whole path is on swept ground, or null. */
  lowestClear(path: readonly Span[], least: number, most: number): number | null {
    const levels = this.levels.filter((z) => z >= least - Z_EPS && z <= most)
    const clearAt = (z: number): boolean => this.coversPaths(path.map(({ a, b }) => ({ a: { ...a, z }, b: { ...b, z } })))
    // Ground clear at one height is clear at every height above it.
    let high = levels.length - 1
    if (high < 0 || !clearAt(levels[high])) return null
    let low = 0
    while (low < high) {
      const middle = (low + high) >> 1
      if (clearAt(levels[middle])) high = middle
      else low = middle + 1
    }
    return levels[high]
  }

  /** Moves that may come within `reach` of the path, at most the `latest` in each cell. */
  private near(a: ToolpathPoint, b: ToolpathPoint, reach: number, latest = Infinity): Span[] {
    const seen = new Set<Span>()
    const found: Span[] = []
    const top = Math.max(a.z, b.z) + Z_EPS
    for (const key of this.cellsNear(a, b, reach)) {
      const cell = this.cells.get(key) ?? []
      for (let i = Math.max(0, cell.length - latest); i < cell.length; i += 1) {
        const span = cell[i]
        // Most of what a deep cut finds nearby was swept higher up.
        if ((span.a.z > top && span.b.z > top) || seen.has(span)) continue
        seen.add(span)
        if (mayReach(span, a, b, reach)) found.push(span)
      }
    }
    return found
  }

  /**
   * The shortest way from `a` to `b`, both at the same height: straight if that
   * is clear, otherwise back along moves already cut and then straight off them.
   * `null` when there is none within `limit`. `extra` is what the next cut will
   * clear first; `slides` says the way needs it.
   */
  route(a: ToolpathPoint, b: ToolpathPoint, extra: readonly ToolpathMove[], limit: number): { points: ToolpathPoint[]; slides: boolean } | null {
    if (xyLength(a, b) > limit) return null
    if (this.covers(a, b)) return { points: [b], slides: false }
    if (this.covers(a, b, extra)) return { points: [b], slides: true }

    const { radius } = this
    const passable = (span: Span): boolean => span.a.z <= a.z + Z_EPS && span.b.z <= a.z + Z_EPS
    const queue = new Queue<Step>()
    const settled = new Set<string>()
    const visit = (step: Step): void => {
      const cost = step.length + xyLength(step.at, b)
      if (cost <= limit) queue.push(cost, step)
    }
    const walk = (from: Step, span: Span): void => {
      const leave = closestOn(span, b)
      if (xyLength(leave, b) <= radius * 2) {
        visit({ at: leave, length: from.length + xyLength(from.at, leave), before: from, done: true })
      }
      for (const end of [span.a, span.b]) {
        if (settled.has(placeKey(end))) continue
        visit({ at: { x: end.x, y: end.y, z: a.z }, length: from.length + xyLength(from.at, end), before: from, done: false })
      }
    }
    const start: Step = { at: a, length: 0, before: null, done: false }
    for (const span of this.near(a, a, XY_EPS)) if (passable(span) && distanceTo(span, a.x, a.y) <= XY_EPS) walk(start, span)

    const tried = new Set<string>()
    for (let next = queue.pop(); next; next = queue.pop()) {
      const step = next.value
      if (step.done) {
        const place = placeKey(step.at)
        if (tried.has(place)) continue
        tried.add(place)
        const direct = this.covers(step.at, b)
        if (direct || this.covers(step.at, b, extra)) {
          const points = [b]
          for (let at: Step | null = step; at?.before; at = at.before) {
            if (xyLength(at.at, points[0]) > XY_EPS && xyLength(at.at, a) > XY_EPS) points.unshift(at.at)
          }
          return { points, slides: !direct }
        }
        if (tried.size >= ROUTE_TRIES) return null
        continue
      }
      const key = placeKey(step.at)
      if (settled.has(key)) continue
      settled.add(key)
      if (settled.size > ROUTE_PLACES) return null
      for (const span of this.ends.get(key) ?? []) if (passable(span)) walk(step, span)
    }
    return null
  }

  /**
   * Exact test, to within the tolerance. A square is clear once one span's sweep
   * holds all four corners, because the sweep is convex. Others are split.
   */
  private pathInside(path: readonly Span[], spans: readonly Span[]): boolean {
    const { radius, tolerance, widest } = this
    const inner = radius - tolerance
    const clear = (x: number, y: number, half: number, nearPath: readonly Span[], nearSpans: readonly Span[]): boolean => {
      const reach = half * Math.SQRT2
      let inPath = false
      const pathHere = nearPath.filter((span) => {
        const distance = distanceTo(span, x, y)
        if (distance <= inner) inPath = true
        return distance <= inner + reach
      })
      if (pathHere.length === 0) return true
      let swept = false
      const spansHere: Span[] = []
      for (const span of nearSpans) {
        const distance = distanceTo(span, x, y)
        const own = span.radius ?? radius
        if (distance + reach <= own) return true
        if (distance <= own) swept = true
        if (distance <= own + reach) spansHere.push(span)
      }
      if (inPath && !swept) return false
      if (half <= tolerance / 4) return true
      if (swept && spansHere.some((span) => {
        const own = span.radius ?? radius
        return distanceTo(span, x - half, y - half) <= own && distanceTo(span, x - half, y + half) <= own
          && distanceTo(span, x + half, y - half) <= own && distanceTo(span, x + half, y + half) <= own
      })) return true
      const next = half / 2
      return clear(x - next, y - next, next, pathHere, spansHere) && clear(x - next, y + next, next, pathHere, spansHere)
        && clear(x + next, y - next, next, pathHere, spansHere) && clear(x + next, y + next, next, pathHere, spansHere)
    }
    return path.every((move) => {
      // One earlier sweep, being convex, often holds the whole move.
      if (spans.some((span) => {
        const spare = (span.radius ?? radius) - inner
        return distanceTo(span, move.a.x, move.a.y) <= spare && distanceTo(span, move.b.x, move.b.y) <= spare
      })) return true
      // One square per half cutter, so a long link does not start from a huge one.
      const steps = Math.max(1, Math.ceil(xyLength(move.a, move.b) / radius))
      for (let step = 0; step < steps; step += 1) {
        const a = between(move.a, move.b, step / steps)
        const b = between(move.a, move.b, (step + 1) / steps)
        const nearSpans = spans.filter((span) => mayReach(span, a, b, radius + widest))
        if (!clear((a.x + b.x) / 2, (a.y + b.y) / 2, xyLength(a, b) / 2 + radius, [{ a, b }], nearSpans)) return false
      }
      return true
    })
  }
}

/** Where a run of cuts starts, once its first descent is done. */
interface RunStart {
  /** Number of leading moves that go down. */
  descent: number
  at: ToolpathPoint
}

function runStart(run: readonly ToolpathMove[]): RunStart {
  let descent = 0
  while (
    descent < run.length
    && (run[descent].kind === 'plunge' || run[descent].kind === 'lead_in')
    && run[descent].to.z < run[descent].from.z - Z_EPS
  ) descent += 1
  return { descent, at: descent > 0 ? run[descent - 1].to : run[0].from }
}

/** The descent from height `z` down, or null when it does not pass through it. */
function descentFrom(run: readonly ToolpathMove[], descent: number, z: number): ToolpathMove[] | null {
  for (let index = 0; index < descent; index += 1) {
    const { from, to } = run[index]
    if (to.z > z + Z_EPS) continue
    if (from.z < z - Z_EPS) return null
    const start = between(from, to, Math.max(0, Math.min(1, (z - from.z) / (to.z - from.z))))
    return [{ ...run[index], from: { ...start, z } }, ...run.slice(index + 1)]
  }
  return null
}

/** The first `distance` of a run. */
function firstPart(run: readonly ToolpathMove[], distance: number): ToolpathMove[] {
  const part: ToolpathMove[] = []
  let left = distance
  for (const move of run) {
    if (left <= 0) break
    part.push(move)
    left -= xyLength(move.from, move.to)
  }
  return part
}

export function stayDownBetweenCuts(
  project: Project,
  operation: Operation,
  result: ToolpathResult,
  earlier: readonly EarlierCuts[] = [],
): ToolpathResult {
  if ((operation.movesBetweenCuts ?? project.meta.movesBetweenCuts) === 'full_retract') return result
  const toolRecord = project.tools.find((candidate) => candidate.id === operation.toolRef)
  if (!toolRecord || !canStayDown(operation.kind, toolRecord.type)) return result
  const tool = normalizeToolForProject(toolRecord, project)
  if (!(tool.radius > 0)) return result

  const units = project.meta.units
  const speeds = projectRapidSpeeds(project.meta)
  const slotScale = resolveSlotFeedScale(operation)
  const ground = new SweptGround(tool.radius, convertLength(EDGE_TOLERANCE_MM, 'mm', units))
  for (const cuts of earlier) {
    if (cuts.tool.type === 'flat_endmill') ground.add(cuts.moves.filter(({ kind }) => kind !== 'rapid'), cuts.tool.radius)
  }
  const ceiling = surfaceCutCeiling(project, [])
  const stepGap = convertLength(STEP_GAP_MM, 'mm', units)
  const leastGain = convertLength(LEAST_GAIN_MM, 'mm', units)
  const clearance = Math.max(getOperationClearance(project), convertLength(LEAST_CLEARANCE_MM, 'mm', units))

  // The clamp check keeps a square corner clear, which ground cut by a round cutter can reach into.
  const clamps = expandedClampBounds(project, tool.radius)
  const clearOfClamps = (moves: ToolpathMove[] | null): ToolpathMove[] | null => (
    moves?.some((move) => move.source === STAY_DOWN_SOURCE && clamps.some((clamp) => (
      Math.min(move.from.z, move.to.z) < clamp.requiredZ && moveIntersectsClamp(move, clamp)
    ))) ? null : moves
  )

  /** Where a descent goes, seen from above. */
  const footprint = (path: readonly ToolpathMove[], z: number): Span[] => {
    // Each turn of a helix repeats the last, and one of them is enough.
    const kept: Span[] = []
    const near = convertLength(EDGE_TOLERANCE_MM, 'mm', units) / 4
    for (const { from: a, to: b } of path) {
      const repeats = [a, between(a, b, 0.5), b].every((p) => kept.some((span) => distanceTo(span, p.x, p.y) <= near))
      if (!repeats) kept.push({ a: { ...a, z }, b: { ...b, z } })
    }
    return kept
  }

  const descentIsClear = (path: readonly ToolpathMove[], count: number, z: number): boolean => {
    const kept = footprint(path.slice(0, count), z)
    return kept.length === 0 || ground.coversPaths(kept)
  }

  /** Moves that replace `travel` and the start of `next`, or null to keep both. */
  const link = (from: ToolpathPoint, travel: readonly ToolpathMove[], next: readonly ToolpathMove[]): ToolpathMove[] | null => {
    const { descent, at } = runStart(next)
    const down = from.z > at.z + Z_EPS
    const rest = down ? descentFrom(next, descent, from.z) : next.slice(descent)
    if (!rest || rest.length === 0) return null
    const to = down ? rest[0].from : at
    const start = { x: from.x, y: from.y, z: to.z }
    // The part of the descent left out would have cleared the stock above the
    // rest of it, so that has to be clear already.
    if (down && !descentIsClear(rest, descent - (next.length - rest.length), from.z)) return null
    const fed = (path: readonly ToolpathMove[]): number => path.reduce((sum, move) => (
      sum + (Math.hypot(xyLength(move.from, move.to), move.to.z - move.from.z) / (move.kind === 'plunge' ? operation.plungeFeed : operation.feed)) * 60
    ), 0)
    const timed = operation.feed > 0 && operation.plungeFeed > 0
    let limit = Infinity
    if (timed) {
      const liftSeconds = travel.reduce((sum, move) => sum + rapidMoveSeconds(move.from, move.to, speeds), 0) + fed(next) - fed(rest)
      const allowed = Math.max(liftSeconds + LIFT_SAVES_SECONDS, liftSeconds * 2)
      limit = (allowed / 60) * operation.feed - (start.z - from.z)
    }
    const moves: ToolpathMove[] = []
    if (to.z > from.z + Z_EPS) moves.push({ kind: 'cut', from, to: start, source: STAY_DOWN_SOURCE })
    if (xyLength(start, to) > XY_EPS) {
      const route = ground.route(start, to, firstPart(rest, tool.diameter), limit)
      if (!route) return null
      let at = start
      for (const [index, point] of route.points.entries()) {
        const slides = route.slides && index === route.points.length - 1
        moves.push({
          kind: 'cut', from: at, to: point, source: STAY_DOWN_SOURCE,
          ...(slides && slotScale !== null ? { feedScale: slotScale } : null),
        })
        at = point
      }
    }
    return [...moves, ...rest]
  }

  /** A lift that stays, with the descent after it fed only from just above the ground already cut. */
  const shorterDescent = (travel: readonly ToolpathMove[], next: readonly ToolpathMove[]): ToolpathMove[] => {
    const { descent, at } = runStart(next)
    const top = next[0].from
    const kept = [...travel, ...next]
    if (descent === 0) return kept
    const under = ground.lowestClear(footprint(next.slice(0, descent), at.z), at.z, top.z - clearance - leastGain)
    const entry = under === null ? null : descentFrom(next, descent, under + clearance)
    if (!entry) return kept
    const start = entry[0].from
    const above = { ...start, z: top.z }
    const down: ToolpathMove[] = [{ kind: 'rapid', from: above, to: start }]
    // A ramp or helix is joined part way along, so the rapid over it ends there.
    if (xyLength(top, above) > XY_EPS) down.unshift({ kind: 'rapid', from: top, to: above })
    return [...travel, ...down, ...entry]
  }

  /** Step up to just above ground already cut, cross it at feed and go down again, or null. */
  const stepOver = (from: ToolpathPoint, travel: readonly ToolpathMove[], next: readonly ToolpathMove[]): ToolpathMove[] | null => {
    const { descent, at } = runStart(next)
    if (descent === 0 || !(operation.feed > 0 && operation.plungeFeed > 0)) return null
    const top = next[0].from
    const floor = ground.lowestClear([{ a: from, b: from }, ...footprint(next.slice(0, descent), at.z)], Math.max(from.z, at.z), top.z - stepGap)
    const entry = floor === null ? null : descentFrom(next, descent, floor + stepGap)
    if (!entry) return null
    const start = entry[0].from
    // A layer of split stock allows no cutting move above its top.
    if (start.z > ceiling) return null
    const up = { ...from, z: start.z }
    const seconds = [...travel, { from: top, to: start }].reduce((sum, move) => sum + rapidMoveSeconds(move.from, move.to, speeds), 0)
    const limit = (Math.max(seconds + LIFT_SAVES_SECONDS, seconds * 2) / 60) * operation.feed - (up.z - from.z)
    const route = ground.route(up, start, [], limit)
    if (!route) return null
    const way = [from, up, ...route.points]
    return [...way.slice(1).map((to, index): ToolpathMove => ({ kind: 'cut', from: way[index], to, source: STAY_DOWN_SOURCE })), ...entry]
  }

  const output: ToolpathMove[] = []
  let changed = false
  let index = 0
  while (index < result.moves.length) {
    const travelStart = index
    while (index < result.moves.length && result.moves[index].kind === 'rapid') index += 1
    const travel = result.moves.slice(travelStart, index)
    const runStartIndex = index
    while (index < result.moves.length && result.moves[index].kind !== 'rapid') index += 1
    let run = result.moves.slice(runStartIndex, index)
    const last = output.at(-1)
    if (last && run.length > 0 && travel.some(({ from, to }) => to.z > from.z + Z_EPS)) {
      run = clearOfClamps(link(last.to, travel, run)) ?? clearOfClamps(stepOver(last.to, travel, run)) ?? shorterDescent(travel, run)
      changed = true
    } else {
      appendAll(output, travel)
    }
    ground.add(run)
    appendAll(output, run)
  }
  if (!changed) return result

  let bounds: ToolpathBounds | null = null
  for (const { from, to } of output) bounds = updateBounds(updateBounds(bounds, from), to)
  return { ...result, moves: output, bounds }
}
