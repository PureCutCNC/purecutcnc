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
 * Carve one letter with a V-carve operation, simulate it and compare the result
 * with the shape it should be (issue #1565).
 *
 * The correct shape comes from the letter outline alone: the distance to the
 * nearest edge, the bit angle and the depth. It deliberately uses neither the
 * V-carve planning code nor Verify's model target, so it cannot repeat a
 * mistake made there.
 */

import { computeOperationToolpath } from '../engine/toolpaths/generateOperation'
import { normalizeToolForProject } from '../engine/toolpaths/geometry'
import { simulateReplayItemsHeightfield } from '../engine/simulation/replay'
import { classifyImportShapes } from '../import/classifier'
import { importDxfString } from '../import/dxf'
import { expandTextFeature } from '../store/helpers/textExpansion'
import { defaultOperationForTarget } from '../store/helpers/operationDefaults'
import { generateTextShapes, getTextFrameProfile, type TextToolConfig } from '../text'
import {
  defaultTool, newProject, polygonProfile, rectProfile, sampleProfilePoints,
  type FeatureOperation, type Operation, type Point, type Project, type SketchFeature, type SketchProfile, type TextFontId,
} from '../types/project'
import { projectWithFeatures, type TestFeatureRow } from './projectFixtures'

// ── Cases ───────────────────────────────────────────────────────────────────

export const LETTERING_OPERATIONS = ['offset', 'medial', 'flatRaised', 'flatPocketed'] as const
export type LetteringOperation = typeof LETTERING_OPERATIONS[number]
/** How the letter reaches the project: a live text feature, that text expanded, or a DXF import. */
export type LetteringSource = 'text' | 'expanded' | 'dxf'

/** A letter that is not in any font, as closed outlines in mm. */
export interface LetteringOutline {
  name: string
  contours: Point[][]
}

export interface LetteringCase {
  operation: LetteringOperation
  source: LetteringSource
  /** A character of a font, or a hand-made outline (which has no live text). */
  glyph: { char: string; fontId: TextFontId } | LetteringOutline
  bitAngle: number
}

export function letteringCaseName({ operation, source, glyph, bitAngle }: LetteringCase): string {
  const letter = 'char' in glyph ? `${glyph.fontId} "${glyph.char}"` : glyph.name
  return `${operation} ${bitAngle}deg ${source} ${letter}`
}

/** An E whose strokes end in full half circles, the shape behind issue #1563. */
export function roundEndedE(stroke = 6, arm = 30, capSegments = 16): LetteringOutline {
  const radius = stroke / 2
  const cap = (x: number, y: number): Point[] => Array.from({ length: capSegments + 1 }, (_, i) => {
    const angle = -Math.PI / 2 + (Math.PI * i) / capSegments
    return { x: x + radius * Math.cos(angle), y: y + radius + radius * Math.sin(angle) }
  })
  return {
    name: `round-ended E (stroke ${stroke}, arm ${arm}, ${capSegments} segments)`,
    contours: [[
      { x: 0, y: 0 }, ...cap(arm, 0), { x: stroke, y: stroke }, { x: stroke, y: 21 },
      ...cap(arm - 7, 21), { x: stroke, y: 21 + stroke }, { x: stroke, y: 48 - stroke },
      ...cap(arm, 48 - stroke), { x: 0, y: 48 },
    ]],
  }
}

// ── Project ─────────────────────────────────────────────────────────────────

const LETTER_SIZE = 40
const MARGIN = 6
const STOCK = 20
const FLAT_DEPTH = 2
const FLAT_DIAMETER = 2
/** Wider than any stroke. The simulator's work grows with it. */
const BIT_DIAMETER = 16
/** Contour spacing of the offset V-carve, in mm. */
const OFFSET_STEPOVER = 0.5
/** Deep enough that a V-bit reaches the full depth of every stroke. */
const FULL_DEPTH = 18

interface Shape { profile: SketchProfile; hole: boolean }

function letterShapes(glyph: LetteringCase['glyph']): { shapes: Shape[]; text: TextToolConfig | null } {
  if (!('char' in glyph)) {
    return { shapes: glyph.contours.map((points, i) => ({ profile: polygonProfile(points), hole: i > 0 })), text: null }
  }
  const text: TextToolConfig = { text: glyph.char, style: 'outline', fontId: glyph.fontId, size: LETTER_SIZE, operation: 'add' }
  const shapes = generateTextShapes(text, { x: 0, y: 0 })
    .map(({ profile, operation }) => ({ profile, hole: operation !== 'add' }))
  return { shapes, text }
}

/** Without the closing point that repeats the first. */
function loop(profile: SketchProfile): Point[] {
  const points = sampleProfilePoints(profile)
  const [first, last] = [points[0], points[points.length - 1]]
  return Math.hypot(first.x - last.x, first.y - last.y) < 1e-9 ? points.slice(0, -1) : points
}

function extent(loops: readonly Point[][]) {
  const points = loops.flat()
  const xs = points.map(({ x }) => x)
  const ys = points.map(({ y }) => y)
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) }
}

function dxfOf(loops: readonly Point[][]): string {
  const entities = loops.flatMap((points) => [
    0, 'LWPOLYLINE', 8, 'letter', 90, points.length, 70, 1, ...points.flatMap(({ x, y }) => [10, x, 20, y]),
  ])
  return [0, 'SECTION', 2, 'HEADER', 9, '$INSUNITS', 70, 4, 0, 'ENDSEC', 0, 'SECTION', 2, 'ENTITIES', ...entities, 0, 'ENDSEC', 0, 'EOF'].join('\n')
}

function feature(id: string, operation: FeatureOperation, profile: SketchProfile, top: number, bottom: number): SketchFeature {
  return {
    id, name: id, kind: 'composite', folderId: null, visible: true, locked: false, operation, z_top: top, z_bottom: bottom,
    sketch: { profile, origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] },
  }
}

const inverse = (operation: FeatureOperation): FeatureOperation => (operation === 'add' ? 'subtract' : 'add')

export interface LetteringProject {
  project: Project
  /** The letter's closed outlines, straight from its source. */
  loops: Point[][]
  topZ: number
}

export function letteringProject(testCase: LetteringCase): LetteringProject {
  const { operation, source, bitAngle } = testCase
  const { shapes, text } = letterShapes(testCase.glyph)
  if (shapes.length === 0) throw new Error(`${letteringCaseName(testCase)}: the letter has no outline`)
  const box = extent(shapes.map(({ profile }) => loop(profile)))
  const shift = { x: MARGIN - box.minX, y: MARGIN - box.minY }
  const move = (p: Point): Point => ({ x: p.x + shift.x, y: p.y + shift.y })
  const loops = shapes.map(({ profile }) => loop(profile).map(move))
  const width = box.maxX - box.minX + 2 * MARGIN
  const height = box.maxY - box.minY + 2 * MARGIN

  const raised = operation === 'flatRaised'
  const flat = raised || operation === 'flatPocketed'
  const depth = flat ? FLAT_DEPTH : FULL_DEPTH
  const letterOperation: FeatureOperation = raised ? 'add' : 'subtract'
  const letterTop = STOCK
  const letterBottom = STOCK - depth

  const base = newProject(letteringCaseName(testCase), 'mm')
  base.stock = { ...base.stock, profile: rectProfile(0, 0, width, height), thickness: STOCK }
  base.tools = [
    { ...defaultTool('mm', 1), id: 'flat', type: 'flat_endmill', diameter: FLAT_DIAMETER, maxCutDepth: 12 },
    { ...defaultTool('mm', 2), id: 'cone', type: 'v_bit', diameter: BIT_DIAMETER, vBitAngle: bitAngle, maxCutDepth: STOCK },
  ]
  const board = feature('Board', 'add', rectProfile(0, 0, width, height), raised ? letterBottom : STOCK, 0)

  let letter: TestFeatureRow[]
  let folders: Project['featureFolders'] = []
  let definitions: Project['featureDefinitions'] = {}
  let targets: string[]
  if (source === 'dxf') {
    // DXF measures Y up and the project down, so write it mirrored to import in place.
    const mirrored = loops.map((points) => points.map(({ x, y }) => ({ x, y: -y })))
    const { shapes: imported } = importDxfString(dxfOf(mirrored), { fileName: 'letter.dxf', targetUnits: 'mm' })
    // The importer reads a letter as raised; a carved one is flipped by the user.
    const rows = classifyImportShapes(imported, 'auto', 'dxf').classified.map((shape, i) => ({ id: `dxf${i}`, shape }))
    letter = rows.map(({ id, shape }) => feature(
      id, raised ? shape.operation : inverse(shape.operation), shape.profile, letterTop, letterBottom,
    ))
    targets = rows.filter(({ shape }) => shape.operation === 'add').map(({ id }) => id)
  } else {
    if (!text) {
      letter = shapes.map(({ hole }, i) => feature(
        `outline${i}`, hole ? inverse(letterOperation) : letterOperation, polygonProfile(loops[i]), letterTop, letterBottom,
      ))
      targets = shapes.flatMap(({ hole }, i) => (hole ? [] : [`outline${i}`]))
    } else {
      const live: SketchFeature = {
        ...feature('Text', letterOperation, getTextFrameProfile({ ...text, operation: letterOperation }, shift), letterTop, letterBottom),
        kind: 'text', text: { text: text.text, style: text.style, fontId: text.fontId, size: text.size },
      }
      if (source === 'text') {
        letter = [live]
        targets = [live.id]
      } else {
        const expanded = expandTextFeature(base, live)
        folders = expanded.folders
        definitions = expanded.definitions
        letter = expanded.features
        targets = expanded.features
          .filter(({ definitionId }) => definitions[definitionId].operation === letterOperation)
          .map(({ id }) => id)
      }
    }
  }

  const project = projectWithFeatures({
    ...base, featureFolders: folders, featureDefinitions: definitions,
    // The tree sets the order features are cut from the board in.
    featureTree: [{ type: 'feature', featureId: board.id }, ...(folders.length > 0
      ? folders.map(({ id }) => ({ type: 'folder' as const, folderId: id }))
      : letter.map(({ id }) => ({ type: 'feature' as const, featureId: id })))],
  }, [board, ...letter])
  const target = { source: 'features' as const, featureIds: targets }
  const carve = (kind: 'v_carve' | 'v_carve_medial', index: number): Operation => ({
    ...defaultOperationForTarget(project, kind, 'finish', target, index),
    id: 'carve', toolRef: 'cone', maxCarveDepth: depth, arcFittingEnabled: false,
    ...(kind === 'v_carve' ? { stepover: OFFSET_STEPOVER } : {}),
  })
  if (!flat) return { project: { ...project, operations: [carve(operation === 'offset' ? 'v_carve' : 'v_carve_medial', 0)] }, loops, topZ: STOCK }
  const clearing: Operation = {
    ...defaultOperationForTarget(project, 'pocket', 'rough', target, 0),
    id: 'clearing', toolRef: 'flat', stepdown: depth, stepover: 0.4, arcFittingEnabled: false, flatBottomVCarve: {},
  }
  const walls: Operation = { ...carve('v_carve_medial', 1), id: 'walls', chainLink: { rootId: clearing.id, role: 'required' } }
  return { project: { ...project, operations: [clearing, walls] }, loops, topZ: STOCK }
}

// ── Correct shape ───────────────────────────────────────────────────────────

export interface HeightGrid {
  cols: number
  rows: number
  cellSize: number
  originX: number
  originY: number
}

export interface CorrectShape {
  /** Depth every cell must at least reach. */
  required: Float32Array
  /** Depth no cell may pass. */
  allowed: Float32Array
}

export interface CorrectShapeOptions {
  /** Tangent of the bit's half angle: how far a wall runs sideways per unit of depth. */
  slope: number
  depth: number
  /** Raised: the letter stays and its surroundings and holes are cut. */
  raised?: boolean
  /** Radius of the flat endmill that clears the floor; without one, only the walls are required. */
  clearingRadius?: number
}

/**
 * How deep each cell should be. A wall descends from the outline at the bit's
 * angle down to `depth`. Beyond the walls the floor is required only where the
 * clearing endmill fits.
 */
export function correctShape(grid: HeightGrid, loops: readonly Point[][], options: CorrectShapeOptions): CorrectShape {
  const { cols, rows, cellSize, originX, originY } = grid
  const { slope, depth, raised = false, clearingRadius } = options
  const edges = loops.flatMap((points) => points.map((b, i) => ({ a: points[(i || points.length) - 1], b })))
  /** Distance to the outline on the side that is cut, or -1 on the side that is not. */
  const distance = new Float32Array(cols * rows)
  for (let row = 0; row < rows; row += 1) {
    const y = originY + (row + 0.5) * cellSize
    for (let col = 0; col < cols; col += 1) {
      const x = originX + (col + 0.5) * cellSize
      let inside = false
      let nearestSq = Infinity
      for (const { a, b } of edges) {
        const dx = b.x - a.x
        const dy = b.y - a.y
        if ((b.y > y) !== (a.y > y) && x < (dx * (y - a.y)) / dy + a.x) inside = !inside
        const lengthSq = dx * dx + dy * dy
        const t = lengthSq > 0 ? Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / lengthSq)) : 0
        const ex = x - a.x - t * dx
        const ey = y - a.y - t * dy
        nearestSq = Math.min(nearestSq, ex * ex + ey * ey)
      }
      distance[row * cols + col] = inside === raised ? -1 : Math.sqrt(nearestSq)
    }
  }

  const wall = depth * slope
  const required = new Float32Array(cols * rows)
  const allowed = new Float32Array(cols * rows)
  for (let cell = 0; cell < distance.length; cell += 1) {
    if (distance[cell] < 0) continue
    allowed[cell] = Math.min(depth, distance[cell] / slope)
    if (distance[cell] <= wall) required[cell] = allowed[cell]
  }
  if (clearingRadius !== undefined) {
    const reach = Math.floor(clearingRadius / cellSize)
    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < cols; col += 1) {
        if (distance[row * cols + col] < wall + clearingRadius + cellSize) continue
        for (let r = Math.max(0, row - reach); r <= Math.min(rows - 1, row + reach); r += 1) {
          for (let c = Math.max(0, col - reach); c <= Math.min(cols - 1, col + reach); c += 1) {
            if (Math.hypot(r - row, c - col) * cellSize <= clearingRadius) required[r * cols + c] = depth
          }
        }
      }
    }
    for (let cell = 0; cell < required.length; cell += 1) required[cell] = Math.min(required[cell], allowed[cell])
  }
  return { required, allowed }
}

// ── Comparison ──────────────────────────────────────────────────────────────

export interface LetteringResult {
  /** Area cut noticeably shallower than it should be, in mm². */
  uncutArea: number
  /** Area cut noticeably deeper than it should be, outside the letter included. */
  overcutArea: number
  /** Largest shortfall and excess, as the sideways distance a wall is off by, in mm. */
  worstUncut: number
  worstOvercut: number
  /** Area that should be cut. */
  requiredArea: number
}

export interface LetteringTolerance {
  /** Sideways distance a wall may be off by, in mm. */
  uncut: number
  overcut: number
}

export function compareWithCorrectShape(
  cutDepth: ArrayLike<number>, shape: CorrectShape, cellSize: number, slope: number, tolerance: LetteringTolerance,
): LetteringResult {
  const cellArea = cellSize * cellSize
  const result: LetteringResult = { uncutArea: 0, overcutArea: 0, worstUncut: 0, worstOvercut: 0, requiredArea: 0 }
  for (let cell = 0; cell < shape.required.length; cell += 1) {
    const uncut = (shape.required[cell] - cutDepth[cell]) * slope
    const overcut = (cutDepth[cell] - shape.allowed[cell]) * slope
    if (shape.required[cell] > 0) result.requiredArea += cellArea
    if (uncut > tolerance.uncut) result.uncutArea += cellArea
    if (overcut > tolerance.overcut) result.overcutArea += cellArea
    result.worstUncut = Math.max(result.worstUncut, uncut)
    result.worstOvercut = Math.max(result.worstOvercut, overcut)
  }
  return result
}

const CELL = 0.25
export const LETTERING_TOLERANCE: Record<LetteringOperation, LetteringTolerance> = {
  // The spaced contours leave a ridge up to two spacings high along the middle of a stroke.
  offset: { uncut: 2 * OFFSET_STEPOVER + CELL, overcut: CELL },
  medial: { uncut: 2 * CELL, overcut: CELL },
  flatRaised: { uncut: 2 * CELL, overcut: CELL },
  flatPocketed: { uncut: 2 * CELL, overcut: CELL },
}
export interface LetteringProblem {
  /** `empty`: no operation cut anything. */
  kind: 'uncut' | 'overcut' | 'empty'
  /** Area that is wrong, in mm². */
  area: number
  text: string
}

export interface LetteringOutcome {
  name: string
  /** What is wrong with the cut, however small; `letteringVerdict` judges it. */
  problems: LetteringProblem[]
}

export function checkLetteringCase(testCase: LetteringCase): LetteringOutcome {
  const { operation, bitAngle } = testCase
  const { project, loops, topZ } = letteringProject(testCase)
  const warnings = new Set<string>()
  const items = project.operations.map((entry) => {
    const toolpath = computeOperationToolpath(project, entry)?.result
    for (const { code } of toolpath?.warnings ?? []) warnings.add(code)
    const tool = normalizeToolForProject(project.tools.find(({ id }) => id === entry.toolRef)!, project)
    return {
      operationId: entry.id, operationName: entry.name, toolRef: tool.id, toolType: tool.type,
      toolRadius: tool.radius, vBitAngle: tool.vBitAngle,
      toolpath: toolpath ?? { operationId: entry.id, moves: [], warnings: [], bounds: null },
    }
  })
  const { maxX, maxY } = extent(loops)
  const { grid } = simulateReplayItemsHeightfield(project, items, {
    targetLongAxisCells: Math.round((Math.max(maxX, maxY) + MARGIN) / CELL),
  })
  const raised = operation === 'flatRaised'
  const flat = raised || operation === 'flatPocketed'
  const slope = Math.tan((bitAngle * Math.PI) / 360)
  const shape = correctShape(grid, loops, {
    slope, depth: flat ? FLAT_DEPTH : FULL_DEPTH, raised, ...(flat ? { clearingRadius: FLAT_DIAMETER / 2 } : {}),
  })
  const cutDepth = grid.topZ.map((z) => topZ - z)
  const result = compareWithCorrectShape(cutDepth, shape, grid.cellSize, slope, LETTERING_TOLERANCE[operation])
  const said = warnings.size > 0 ? ` (warned: ${[...warnings].join(', ')})` : ' (no warning)'
  const problems: LetteringProblem[] = []
  if (items.every(({ toolpath }) => toolpath.moves.length === 0)) {
    problems.push({ kind: 'empty', area: result.requiredArea, text: `nothing was cut${said}` })
  }
  if (result.uncutArea > 0) {
    problems.push({
      kind: 'uncut', area: result.uncutArea,
      text: `${result.uncutArea.toFixed(1)} of ${result.requiredArea.toFixed(0)} mm2 left uncut, off by up to ${result.worstUncut.toFixed(2)} mm${said}`,
    })
  }
  if (result.overcutArea > 0) {
    problems.push({
      kind: 'overcut', area: result.overcutArea,
      text: `${result.overcutArea.toFixed(1)} mm2 cut too deep, off by up to ${result.worstOvercut.toFixed(2)} mm${said}`,
    })
  }
  return { name: letteringCaseName(testCase), problems }
}
