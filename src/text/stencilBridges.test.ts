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
 * Stencil bridges keep the middles of cut-through letters attached (#1242).
 *
 * Run with: npx tsx src/text/stencilBridges.test.ts
 */

import ClipperLib from 'clipper-lib'
import {
  defaultTool, getProfileBounds, newProject, profileVertices, rectProfile,
  type Operation, type Point, type Project, type SketchFeature, type TextLayout, type TextStencilSettings,
} from '../types/project'
import { projectWithFeatures, resolvedFeature } from '../test/projectFixtures'
import { generateEdgeRouteToolpath } from '../engine/toolpaths/edge'
import { generatePlasmaProfileToolpath } from '../engine/toolpaths/plasma'
import { expandTextFeature } from '../store/helpers/textExpansion'
import { createTextFeatureAt } from '../store/helpers/naming'
import { decodeProjectFormat, projectFormatVersion } from '../store/helpers/projectFormat'
import { convertProjectUnits } from '../utils/units'
import { stencilBridgedContours } from './stencilBridges'
import {
  generateTextShapes, getTextFontOptions, getTextFrameProfile, resolveTextFeatureShapes, textLetterHeight,
  type GeneratedTextShape, type TextToolConfig,
} from './index'

let passed = 0
function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
  passed += 1
}

const close = (a: number, b: number, tolerance = 1e-3) => Math.abs(a - b) <= tolerance
const square = (minX: number, minY: number, maxX: number, maxY: number): Point[] => [
  { x: minX, y: minY }, { x: maxX, y: minY }, { x: maxX, y: maxY }, { x: minX, y: maxY },
]

const SCALE = 1e5
const toPath = (points: Point[]) => points.map(({ x, y }) => ({ X: Math.round(x * SCALE), Y: Math.round(y * SCALE) }))
const area = (points: Point[]) => Math.abs(ClipperLib.Clipper.Area(toPath(points))) / SCALE ** 2

/** Pieces of `points` left enclosed: contours nested in another one. */
function nested(contours: Point[][]): number {
  return contours.filter((inner, i) => contours.some((outer, j) => {
    if (i === j || area(outer) <= area(inner)) return false
    const clipper = new ClipperLib.Clipper()
    clipper.AddPaths([toPath(inner)], ClipperLib.PolyType.ptSubject, true)
    clipper.AddPaths([toPath(outer)], ClipperLib.PolyType.ptClip, true)
    const out = new ClipperLib.Paths()
    clipper.Execute(ClipperLib.ClipType.ctIntersection, out, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero)
    return out.length > 0
  })).length
}

// ── Plain contours ──────────────────────────────────────────────────
{
  const frame = { outer: square(0, 0, 20, 20), holes: [square(5, 5, 15, 15)] }
  const two = stencilBridgedContours([frame], { width: 2, bridgesPerCounter: 2 })!
  check(two.length === 2 && nested(two) === 0, 'two bridges split a ring into halves')
  check(close(two.reduce((sum, points) => sum + area(points), 0), 300 - 2 * 2 * 5), 'two bridges remove exactly their own strips')

  const one = stencilBridgedContours([frame], { width: 2, bridgesPerCounter: 1 })!
  check(one.length === 1 && close(area(one[0]), 300 - 2 * 5), 'one bridge opens the ring once')

  const stacked = { outer: square(0, 0, 20, 35), holes: [square(5, 5, 15, 15), square(5, 18, 15, 30)] }
  for (const bridgesPerCounter of [1, 2] as const) {
    const result = stencilBridgedContours([stacked], { width: 2, bridgesPerCounter })!
    check(nested(result) === 0, `stacked holes reach the outside with ${bridgesPerCounter} each`)
    const removed = 20 * 35 - 100 - 120 - result.reduce((sum, points) => sum + area(points), 0)
    // The shared 3-long wall is cut once; then one or both 5-long outer walls.
    check(close(removed, 2 * 3 + 2 * 5 * bridgesPerCounter), `the shared wall is bridged once (${removed})`)
  }

  check(stencilBridgedContours([{ outer: square(0, 0, 5, 5), holes: [] }], { width: 1, bridgesPerCounter: 2 }) === null, 'no hole, nothing to do')
  const huge = stencilBridgedContours([frame], { width: 500, bridgesPerCounter: 2 })
  check(huge !== null && huge.length > 0 && nested(huge) === 0, 'an impossible width still leaves a bridged shape')
}

// ── Letters ─────────────────────────────────────────────────────────
const STENCIL: TextStencilSettings = { bridgeWidth: 2, bridgesPerCounter: 2 }
const base: TextToolConfig = { text: 'O', style: 'outline', fontId: 'helvetiker_bold', size: 30, operation: 'subtract' }
const origin = { x: 0, y: 0 }
const contoursOf = (shapes: GeneratedTextShape[]) => shapes.map((shape) => profileVertices(shape.profile))

{
  const characters = Array.from({ length: 94 }, (_, index) => String.fromCharCode(33 + index))
  for (const font of getTextFontOptions('outline')) {
    for (const bridgesPerCounter of [1, 2] as const) {
      for (const text of characters) {
        const shapes = generateTextShapes({ ...base, text, fontId: font.id, stencil: { bridgeWidth: 2.4, bridgesPerCounter } }, origin)
        check(shapes.length > 0 && shapes.every((shape) => shape.operation === 'subtract'), `${font.id} "${text}" has no loose middle`)
      }
    }
  }
  for (const text of 'OPB8A4') {
    check(nested(contoursOf(generateTextShapes({ ...base, text, stencil: STENCIL }, origin))) === 0, `"${text}" has no nested contour`)
  }

  // One opening cut from two sides leaves two pieces; one bridge leaves one.
  for (const font of getTextFontOptions('outline')) {
    for (const text of 'ADOPR0469abdegopq') {
      const config: TextToolConfig = { ...base, text, fontId: font.id }
      if (generateTextShapes(config, origin).length !== 2) continue
      for (const bridgesPerCounter of [1, 2] as const) {
        const count = generateTextShapes({ ...config, stencil: { bridgeWidth: 2.4, bridgesPerCounter } }, origin).length
        check(count === bridgesPerCounter, `${font.id} "${text}": ${bridgesPerCounter} asked for, ${count} pieces`)
      }
    }
  }

  const same = (a: TextToolConfig, b: TextToolConfig) =>
    JSON.stringify(generateTextShapes(a, origin)) === JSON.stringify(generateTextShapes(b, origin))
  check(same({ ...base, text: 'L', stencil: STENCIL }, { ...base, text: 'L' }), 'a letter without an opening is unchanged')
  check(same({ ...base, operation: 'add', stencil: STENCIL }, { ...base, operation: 'add' }), 'Add text is not bridged')
  const skeleton: TextToolConfig = { ...base, style: 'skeleton', fontId: 'simple_stroke' }
  check(same({ ...skeleton, stencil: STENCIL }, skeleton), 'skeleton text is not bridged')
  check(generateTextShapes(base, origin).some((shape) => shape.operation === 'add'), 'without the option the opening stays')
  check(
    JSON.stringify(getTextFrameProfile({ ...base, stencil: STENCIL }, origin)) === JSON.stringify(getTextFrameProfile(base, origin)),
    'the frame does not depend on the option',
  )
}

// ── The bridge measures what was asked for ──────────────────────────
function textFeature(config: TextToolConfig, profile = getTextFrameProfile(config, { x: 20, y: 20 })): SketchFeature {
  return {
    id: 'text', name: 'text', kind: 'text', folderId: null,
    text: {
      text: config.text, style: config.style, fontId: config.fontId, size: config.size,
      ...(config.stencil ? { stencil: config.stencil } : {}),
    },
    textLayout: config.layout ?? null,
    sketch: { profile, origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] },
    operation: config.operation, z_top: 20, z_bottom: 0, visible: true, locked: false,
  }
}

/** Shortest distance between the two halves of a bridged "O". */
function gapBetween(contours: Point[][]): number {
  check(contours.length === 2, `an "O" becomes two halves, got ${contours.length}`)
  const toSegment = (p: Point, a: Point, b: Point) => {
    const dx = b.x - a.x, dy = b.y - a.y
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)))
    return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy)
  }
  const oneWay = (from: Point[], to: Point[]) =>
    Math.min(...from.flatMap((p) => to.map((a, index) => toSegment(p, a, to[(index + 1) % to.length]))))
  return Math.min(oneWay(contours[0], contours[1]), oneWay(contours[1], contours[0]))
}

{
  const config: TextToolConfig = { ...base, stencil: STENCIL }
  check(close(gapBetween(contoursOf(resolveTextFeatureShapes(textFeature(config)))), 2), 'natural frame')
  check(close(gapBetween(contoursOf(resolveTextFeatureShapes(textFeature(config, rectProfile(0, 0, 90, 40))))), 2), 'stretched frame')
  check(close(gapBetween(contoursOf(resolveTextFeatureShapes(textFeature(config, rectProfile(0, 0, 250, 300))))), 2), 'enlarged frame')

  const layout: TextLayout = {
    kind: 'arc', center: { x: 0, y: 0 }, radius: 60, angleDegrees: 300, sweepDegrees: 80,
    anchor: 'start', fit: 'fill', direction: 'cw', orientation: 'follow',
  }
  const curved: TextToolConfig = { ...config, text: 'OL', layout }
  const letterO = resolveTextFeatureShapes(textFeature(curved, getTextFrameProfile(curved, origin))).filter((shape) => shape.glyphIndex === 1)
  check(close(gapBetween(contoursOf(letterO)), 2), 'curved text with fill')
  check(
    JSON.stringify(getTextFrameProfile(curved, origin)) === JSON.stringify(getTextFrameProfile({ ...curved, stencil: null }, origin)),
    'the curved frame does not depend on the option',
  )

  const natural = getProfileBounds(getTextFrameProfile(config, origin))
  const width = natural.maxX - natural.minX, height = natural.maxY - natural.minY
  check(close(textLetterHeight(textFeature(config, rectProfile(0, 0, width * 2, height * 2))), 60, 1e-6), 'letter height follows the frame')
}

// ── Expansion, storage, units ───────────────────────────────────────
function projectWith(config: TextToolConfig): Project {
  return projectWithFeatures(newProject('stencil', 'mm'), [textFeature(config)])
}

{
  const project = projectWith({ ...base, stencil: STENCIL })
  const expanded = expandTextFeature(project, resolvedFeature(project, 'text'))
  check(expanded.features.length === 2, 'expansion keeps both halves')
  check(Object.values(expanded.definitions).every((definition) => definition.operation === 'subtract'), 'expansion adds no island')

  const plain = projectWith(base)
  check(projectFormatVersion(plain) === '3.3' && projectFormatVersion(project) === '3.8', 'only a file using the option gets 3.8')

  const stencilOf = (value: Project) => Object.values(value.featureDefinitions).find((definition) => definition.text)?.text?.stencil
  const reload = (value: Project) => decodeProjectFormat(JSON.parse(JSON.stringify(value))).project
  const loaded = reload(project)
  check(JSON.stringify(stencilOf(loaded)) === JSON.stringify(STENCIL) && loaded.version === '3.8', 'settings survive a reload')
  check(stencilOf(reload(plain)) === undefined && reload(plain).version === '3.3', 'a file without the option loads with it off')

  const broken = JSON.parse(JSON.stringify(project)) as Project
  Object.values(broken.featureDefinitions).forEach((definition) => {
    if (definition.text) definition.text.stencil = { bridgeWidth: -1, bridgesPerCounter: 2 }
  })
  check(stencilOf(reload(broken)) === undefined, 'an unusable stored width is dropped')

  check(close(stencilOf(convertProjectUnits(project, 'inch'))!.bridgeWidth, 2 / 25.4, 1e-9), 'the width converts with the project')

  const placed = createTextFeatureAt(project, { ...base, stencil: STENCIL }, origin)
  check(JSON.stringify(placed?.text?.stencil) === JSON.stringify(STENCIL), 'placed text stores the settings')
}

// ── Cuts stay off the bridges ───────────────────────────────────────
{
  const config: TextToolConfig = { ...base, size: 60, stencil: { bridgeWidth: 5, bridgesPerCounter: 2 } }
  const tool = { ...defaultTool('mm', 1), id: 't1', diameter: 2, defaultStepdown: 5 }
  const plasma = { ...defaultTool('mm', 1), id: 't1', type: 'plasma' as const, diameter: 1.5 }
  const operation = (kind: Operation['kind']): Operation => ({
    id: 'op1', name: 'op', kind, pass: 'rough', enabled: true, showToolpath: true, debugToolpath: false,
    target: { source: 'features', featureIds: ['text'] }, toolRef: 't1',
    stepdown: 5, stepover: 0.4, feed: 800, plungeFeed: 300, rpm: 18000,
    pocketPattern: 'offset', pocketAngle: 0, roundOutsideCorners: false,
    stockToLeaveRadial: 0, stockToLeaveAxial: 0, finishWalls: false, finishFloor: false,
    carveDepth: 0, maxCarveDepth: 0, cutDirection: 'conventional', machiningOrder: 'level_first',
  } as Operation)

  // Thin sheet, as plasma cuts it, so the lead-ins fit inside the letter.
  const thick = projectWith(config)
  const project: Project = { ...thick, stock: { ...thick.stock, thickness: 2 } }
  const halves = contoursOf(resolveTextFeatureShapes(resolvedFeature(project, 'text')))
  const bounds = halves.map((points) => ({ min: Math.min(...points.map((p) => p.x)), max: Math.max(...points.map((p) => p.x)) }))
    .sort((a, b) => a.min - b.min)
  const bridge = { min: bounds[0].max, max: bounds[1].min }
  check(close(bridge.max - bridge.min, 5), 'the bridge stands between the halves')

  const edge = operation('edge_route_inside')
  const profile: Operation = { ...operation('plasma_profile'), plasmaLeadInLength: 1 }
  for (const [name, result, radius] of [
    ['inside route', generateEdgeRouteToolpath({ ...project, tools: [tool], operations: [edge] }, edge), 1],
    ['plasma', generatePlasmaProfileToolpath({ ...project, tools: [plasma], operations: [profile] }, profile), 0.75],
  ] as const) {
    const cuts = result.moves.filter((move) => move.kind === 'cut')
    check(cuts.length > 0, `${name} cuts (${JSON.stringify(result.warnings)})`)
    check(cuts.every(({ from, to }) => {
      const left = Math.max(from.x, to.x) + radius <= bridge.min + 0.01
      const right = Math.min(from.x, to.x) - radius >= bridge.max - 0.01
      return left || right
    }), `${name} never cuts into a bridge`)
  }
}

console.log(`stencil bridges: ${passed} checks passed`)
