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

import type { BowlTrayGeometry } from '../../bowlTrayGeometry'
import type { TaperedBallProfile } from '../../taperedBallGeometry'
import type { Operation, Point, Tool, DrillType } from '../../types/project'
import type { Units } from '../../utils/units'
import type { EngagementTelemetry } from './engagement'
import type { ToolpathWarning } from './warningCodes'

export type ToolpathMoveKind = 'rapid' | 'plunge' | 'cut' | 'lead_in' | 'lead_out'

export interface ToolpathPoint {
  x: number
  y: number
  z: number
  /** Degrees the stock is turned to, about the bar's axis, when the tool is at
   *  this point. Absent = no rotary component (issue #393). */
  a?: number
}

export interface ToolpathMove {
  kind: ToolpathMoveKind
  from: ToolpathPoint
  to: ToolpathPoint
  /** DIAG source tag identifying which part of the algorithm created this move.
   *  Populated when operation.debugToolpath is active. Used in the 3D viewport
   *  to render shape markers that help visualise toolpath provenance. */
  source?: string
  /** Chord error of this generator-sampled curve span, in project units.
   *  Export adds this allowance to its segment check for this move only. */
  arcChordError?: number
  /** Multiplier applied to the operation's cut feed at G-code export time.
   *  Absent means 1 (normal feed). Set on fully engaged (slotting) pocket cuts
   *  when the operation's pocketSlotFeedPercent is below 100, or — when the
   *  operation's pocketFeedReduction is 'engagement' — on cuts whose
   *  sampled cutter engagement sits above the stepover's nominal wrap angle
   *  (a quantized scale between pocketSlotFeedPercent and 1). Never set on
   *  plunge moves (those use the plunge feed). */
  feedScale?: number
}

export interface ToolpathBounds {
  minX: number
  minY: number
  minZ: number
  maxX: number
  maxY: number
  maxZ: number
}

export interface DrillCycle {
  x: number
  y: number
  clearZ: number
  retractZ: number
  bottomZ: number
  drillType: DrillType
  peckDepth?: number
  dwellTime?: number
}

/** Generated in the operation's top-down setup coordinates for CAM inspection. */
/** What limits a 3D finish Rest pass (#1588). */
export interface FinishRestArea {
  /** Where its cutter centre cuts: the spots, with a little overlap. */
  spots: ClipperPath[]
  /** Where it may cross between them: ground an earlier pass finished. `null` for anywhere it may cut. */
  links: ClipperPath[] | null
}

export interface GeneratedRestRegion {
  z: number
  loops: Point[][]
}

export interface FlatBottomWallPreview {
  id: string
  name: string
  bevel: boolean
  selectable: boolean
  points: readonly Point[]
}

export interface ToolpathResult {
  flatBottomPreview?: { walls: FlatBottomWallPreview[]; floorDepth: number }
  generatedRestRegions?: GeneratedRestRegion[]
  operationId: string
  moves: ToolpathMove[]
  warnings: ToolpathWarning[]
  bounds: ToolpathBounds | null
  collidingClampIds?: string[]
  /** Indices into `moves` of segments that cross a clamp zone below required
   *  clearance. Refers to the final (adjusted) moves array. */
  collidingMoveIndices?: number[]
  /** True when the source operation has debugToolpath enabled. The 3D viewport
   *  renders extra diagnostic markers (source-tag symbols) when this is set. */
  debugToolpath?: boolean
  /** Structured drill cycle data for canned-cycle G-code emission.
   *  Present only for drilling operations. When non-empty and the active
   *  machine definition supports the cycle, the post-processor emits
   *  G81/G82/G83/G73 blocks instead of expanded G0/G1 moves. */
  drillCycles?: DrillCycle[]
}

export interface PocketToolpathResult extends ToolpathResult {
  stepLevels: number[]
  /** Distance-weighted engagement measurement for the whole operation,
   *  present only when the operation's pocketFeedReduction is
   *  'engagement' (issue #498 telemetry). */
  engagementTelemetry?: EngagementTelemetry
}

/**
 * Ephemeral, debug-only snapshot of a single operation's toolpath at both
 * sides of the always-on linear-move optimization. `raw` is the generated
 * toolpath before adjacent-collinear cut moves are merged; `optimized` is the
 * canonical result that caching, preview, simulation, and export consume.
 *
 * This is never serialised into `.camj` — it exists only in memory for the
 * exported-motion debug view (issue #356) so the "Generated" layer can be
 * rendered alongside the "Optimized" and parsed "Exported G-code" layers.
 */
export interface ToolpathGenerationTrace {
  operationId: string
  raw: ToolpathResult
  optimized: ToolpathResult
}

export interface NormalizedTool {
  bowlTray?: BowlTrayGeometry
  taperedBall?: TaperedBallProfile | null
  cuttingLength?: number
  id: string
  name: string
  sourceUnits: Units
  units: Units
  pierceHeight?: number
  cutHeight?: number
  pierceDelay?: number
  qtplasmacMaterialNumber?: number
  type: Tool['type']
  diameter: number
  radius: number
  vBitAngle: number | null
  flutes: number
  material: Tool['material']
  defaultRpm: number
  defaultFeed: number
  defaultPlungeFeed: number
  defaultStepdown: number
  defaultStepover: number
  maxCutDepth: number
}

export interface ResolvedFeatureZSpan {
  top: number
  bottom: number
  min: number
  max: number
  height: number
}

export interface ResolvedToolpathOperation {
  operation: Operation
  tool: NormalizedTool | null
  units: Units
}

export interface ResolvedPocketRegion {
  outer: Point[]
  islands: Point[][]
  targetFeatureIds: string[]
  islandFeatureIds: string[]
}

export interface ResolvedPocketBand {
  topZ: number
  bottomZ: number
  targetFeatureIds: string[]
  islandFeatureIds: string[]
  regions: ResolvedPocketRegion[]
}

export interface ResolvedPocketResult {
  operationId: string
  units: Units
  bands: ResolvedPocketBand[]
  warnings: ToolpathWarning[]
}

export interface ClipperPoint {
  X: number
  Y: number
}

export type ClipperPath = ClipperPoint[]

export interface FlattenedPath {
  points: Point[]
  closed: boolean
}
