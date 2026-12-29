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
 * Stay down between the strokes of a V-carve (#1585): replace a retract, rapid
 * and plunge with a move through grooves this operation has already carved.
 *
 * With its tip inside an earlier position's cone, a V-bit is inside that cone
 * all over, because both have the same flanks. So a link that keeps its tip in
 * or above earlier cones cuts nothing.
 */

import type { Operation, Project } from '../../types/project'
import { convertLength } from '../../utils/units'
import { projectRapidSpeeds, rapidMoveSeconds } from '../gcode/rapidSpeed'
import { appendAll } from './appendAll'
import { expandedClampBounds, moveIntersectsClamp } from './clamps'
import { canStayDown } from './clearingControls'
import { normalizeToolForProject, surfaceCutCeiling } from './geometry'
import { updateBounds } from './pocket'
import { LIFT_SAVES_SECONDS, STAY_DOWN_SOURCE, STEP_GAP_MM } from './stayDown'
import type { ToolpathBounds, ToolpathMove, ToolpathPoint, ToolpathResult } from './types'

const EPS = 1e-6

const xyLength = (a: ToolpathPoint, b: ToolpathPoint): number => Math.hypot(b.x - a.x, b.y - a.y)

/** The lowest the tip can stand at (x, y) and stay inside the cones swept by `cut`. */
export function grooveHeight({ from: a, to: b }: Pick<ToolpathMove, 'from' | 'to'>, x: number, y: number, slope: number): number {
  const length = xyLength(a, b)
  if (length <= EPS) return Math.min(a.z, b.z) + Math.hypot(x - a.x, y - a.y) / slope
  const ux = (b.x - a.x) / length
  const uy = (b.y - a.y) / length
  const along = (x - a.x) * ux + (y - a.y) * uy
  const aside = Math.abs((y - a.y) * ux - (x - a.x) * uy)
  const rise = (b.z - a.z) / length
  // On a sloping cut the lowest cone is not the nearest one, but one further down.
  const lean = rise * slope
  const best = Math.abs(lean) < 1 ? along - (aside * lean) / Math.sqrt(1 - lean * lean) : -Math.sign(lean) * Infinity
  const at = Math.max(0, Math.min(length, best))
  return a.z + rise * at + Math.hypot(along - at, aside) / slope
}

export function stayDownInGrooves(project: Project, operation: Operation, result: ToolpathResult): ToolpathResult {
  if ((operation.movesBetweenCuts ?? project.meta.movesBetweenCuts) === 'full_retract') return result
  const toolRecord = project.tools.find((candidate) => candidate.id === operation.toolRef)
  if (!toolRecord || toolRecord.type !== 'v_bit' || !canStayDown(operation.kind, toolRecord.type)) return result
  const tool = normalizeToolForProject(toolRecord, project)
  const slope = Math.tan(((tool.vBitAngle ?? 0) * Math.PI) / 360)
  if (!(slope > EPS && tool.radius > 0 && operation.feed > 0 && operation.plungeFeed > 0)) return result

  const speeds = projectRapidSpeeds(project.meta)
  const surface = project.stock.thickness
  const ceiling = surfaceCutCeiling(project, [])
  const gap = convertLength(STEP_GAP_MM, 'mm', project.meta.units)
  const clamps = expandedClampBounds(project, tool.radius)
  // Deeper than the flanks reach, the shank is in the groove too and the cones no longer tell.
  const deepest = surface - tool.radius / slope
  const carved: ToolpathMove[] = []

  /** How high the tip must be to go straight from `a` to `b`, or null when that is above the surface. */
  const crossing = (a: ToolpathPoint, b: ToolpathPoint): number | null => {
    const near = carved.filter(({ from, to }) => {
      const reach = (surface - Math.min(from.z, to.z)) * slope
      return Math.min(from.x, to.x) - reach <= Math.max(a.x, b.x) && Math.max(from.x, to.x) + reach >= Math.min(a.x, b.x)
        && Math.min(from.y, to.y) - reach <= Math.max(a.y, b.y) && Math.max(from.y, to.y) + reach >= Math.min(a.y, b.y)
    })
    // Between two places checked, the height needed rises by at most half the gap.
    const steps = Math.max(1, Math.ceil(xyLength(a, b) / (gap * slope)))
    let highest = -Infinity
    // From the far end, which is the likeliest to be uncut.
    for (let step = steps; step >= 0; step -= 1) {
      const x = a.x + ((b.x - a.x) * step) / steps
      const y = a.y + ((b.y - a.y) * step) / steps
      let height = Infinity
      for (const cut of near) {
        height = Math.min(height, grooveHeight(cut, x, y, slope))
        if (height <= highest) break
      }
      if (height > surface + EPS) return null
      highest = Math.max(highest, height)
    }
    return highest
  }

  /** Moves that replace `travel` and the plunge that starts `next`, or null to keep both. */
  const link = (from: ToolpathPoint, travel: readonly ToolpathMove[], next: readonly ToolpathMove[]): ToolpathMove[] | null => {
    const [plunge] = next
    if (plunge.kind !== 'plunge' || xyLength(plunge.from, plunge.to) > EPS) return null
    const to = plunge.to
    const lift = travel.reduce((sum, move) => sum + rapidMoveSeconds(move.from, move.to, speeds), 0)
      + ((plunge.from.z - to.z) / operation.plungeFeed) * 60
    const allowed = Math.max(lift + LIFT_SAVES_SECONDS, lift * 2)
    if ((xyLength(from, to) / operation.feed) * 60 > allowed) return null
    const ground = crossing(from, to)
    if (ground === null) return null
    const z = Math.max(ground + gap, from.z, to.z)
    // A layer of split stock allows no cutting move above its top.
    if (z > ceiling) return null
    const seconds = ((z - from.z + xyLength(from, to)) / operation.feed + (z - to.z) / operation.plungeFeed) * 60
    if (seconds > allowed) return null
    const up = { ...from, z }
    const over = { ...to, z }
    const moves: ToolpathMove[] = [
      { kind: 'cut', from, to: up, source: STAY_DOWN_SOURCE },
      { kind: 'cut', from: up, to: over, source: STAY_DOWN_SOURCE },
      { ...plunge, from: over },
    ]
    if (moves.some((move) => clamps.some((clamp) => Math.min(move.from.z, move.to.z) < clamp.requiredZ && moveIntersectsClamp(move, clamp)))) return null
    return [...moves.filter((move) => xyLength(move.from, move.to) > EPS || Math.abs(move.to.z - move.from.z) > EPS), ...next.slice(1)]
  }

  const output: ToolpathMove[] = []
  let changed = false
  let index = 0
  while (index < result.moves.length) {
    const travelStart = index
    while (index < result.moves.length && result.moves[index].kind === 'rapid') index += 1
    const travel = result.moves.slice(travelStart, index)
    const runStart = index
    while (index < result.moves.length && result.moves[index].kind !== 'rapid') index += 1
    const run = result.moves.slice(runStart, index)
    const last = output.at(-1)
    const linked = last && run.length > 0 && travel.some(({ from, to }) => to.z > from.z + EPS) ? link(last.to, travel, run) : null
    if (linked) changed = true
    else appendAll(output, travel)
    appendAll(output, linked ?? run)
    for (const move of run) if (Math.min(move.from.z, move.to.z) >= deepest - EPS) carved.push(move)
  }
  if (!changed) return result

  let bounds: ToolpathBounds | null = null
  for (const { from, to } of output) bounds = updateBounds(updateBounds(bounds, from), to)
  return { ...result, moves: output, bounds }
}
