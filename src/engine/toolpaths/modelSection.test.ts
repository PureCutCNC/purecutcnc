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
 * Cumulative model keep-outs cover undercuts between levels (issue #1292).
 *
 * Run with: npx tsx src/engine/toolpaths/modelSection.test.ts
 */

import type { STLTransformedData } from '../csg'
import { MM_PER_INCH, type Units } from '../../utils/units'
import {
  buildCumulativeModelKeepOutPlan,
  buildCumulativeModelKeepOuts,
  modelMayHaveUndercut,
  modelSlabUndercutPaths,
  resolveClosedModelSection,
  sliceDecimationTolerance,
  type ImportedModelSection,
} from './modelSection'
import { differenceClipperPaths, pointInClipperPaths } from './modelProtection'
import { DEFAULT_CLIPPER_SCALE } from './geometry'
import type { ClipperPath } from './types'
import type { ToolpathWarning } from './warningCodes'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

type Corner = [number, number, number]

/** A closed hexahedron from its bottom and top quads, each counter-clockwise seen from above. */
function appendHexahedron(vertices: number[], indices: number[], bottom: Corner[], top: Corner[]): void {
  const offset = vertices.length / 3
  for (const corner of [...bottom, ...top]) vertices.push(...corner)
  const faces = [
    [0, 2, 1], [0, 3, 2],
    [4, 5, 6], [4, 6, 7],
    [0, 1, 5], [0, 5, 4],
    [1, 2, 6], [1, 6, 5],
    [2, 3, 7], [2, 7, 6],
    [3, 0, 4], [3, 4, 7],
  ]
  for (const face of faces) indices.push(offset + face[0], offset + face[1], offset + face[2])
}

function box(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): [Corner[], Corner[]] {
  return [
    [[minX, minY, minZ], [maxX, minY, minZ], [maxX, maxY, minZ], [minX, maxY, minZ]],
    [[minX, minY, maxZ], [maxX, minY, maxZ], [maxX, maxY, maxZ], [minX, maxY, maxZ]],
  ]
}

function mesh(...solids: Array<[Corner[], Corner[]]>): STLTransformedData {
  const vertices: number[] = []
  const indices: number[] = []
  for (const [bottom, top] of solids) appendHexahedron(vertices, indices, bottom, top)
  return { positions: new Float32Array(vertices), index: new Uint32Array(indices), rawMinZ: 0, meshHeight: 1 }
}

const TOLERANCE = 0.002

function section(geometry: STLTransformedData, decimationTolerance = TOLERANCE, units?: Units): ImportedModelSection {
  return { featureId: 'model', geometry, silhouettePaths: [], decimationTolerance, units }
}

function scaleMesh(model: STLTransformedData, factor: number): STLTransformedData {
  const positions = new Float32Array(model.positions.length)
  for (let i = 0; i < model.positions.length; i += 1) {
    positions[i] = model.positions[i] * factor
  }
  return {
    positions,
    index: new Uint32Array(model.index),
    rawMinZ: model.rawMinZ * factor,
    meshHeight: model.meshHeight * factor,
  }
}

function testLipBetweenLevels(): void {
  console.log('Testing a lip lying wholly between two levels is kept out at the lower one...')
  // A stem to Z 0.47 carrying a 2 x 2 lip from Z 0.47 to 0.49: at Z 0.5 there is
  // no model, at Z 0.45 only the stem, yet the lip overhangs both.
  const model = mesh(box(0.8, 0.8, 0, 1.2, 1.2, 0.47), box(0, 0, 0.47, 2, 2, 0.49))
  const warnings: ToolpathWarning[] = []
  const keepOuts = buildCumulativeModelKeepOuts([section(model)], [0.5, 0.45], warnings)
  const atLower = keepOuts.get(0.45) ?? []
  assert(pointInClipperPaths(atLower, { x: 1, y: 1 }), 'the stem is kept out')
  assert(pointInClipperPaths(atLower, { x: 1.8, y: 1.8 }), 'the lip over the lower level is kept out, though neither section holds it')
  assert(pointInClipperPaths(atLower, { x: 0.01, y: 1 }), 'the lip is kept out to its edge')
  assert(!pointInClipperPaths(atLower, { x: 2.05, y: 1 }), 'the keep-out ends a margin past the lip, not further')
  assert((keepOuts.get(0.5) ?? []).length === 0, 'above the model nothing is kept out')
  assert(warnings.length === 0, 'a closed mesh raises no warning')
}

function testNoUndercutAddsNothing(): void {
  console.log('Testing a model without an undercut keeps its keep-outs unchanged...')
  // A straight box and a frustum wider at the bottom: each slab lies within
  // its lower section, so no undercut is added.
  const straight = mesh(box(0, 0, 0, 2, 2, 1))
  const frustum = mesh([
    [[0, 0, 0], [2, 0, 0], [2, 2, 0], [0, 2, 0]],
    [[0.5, 0.5, 1], [1.5, 0.5, 1], [1.5, 1.5, 1], [0.5, 1.5, 1]],
  ])
  for (const [name, model] of [['box', straight], ['frustum', frustum]] as const) {
    const lower = resolveClosedModelSection(model, 0.4, TOLERANCE).paths
    assert(lower.length > 0, `${name}: the lower section exists`)
    assert(modelSlabUndercutPaths(model, 0.4, 0.6, lower, TOLERANCE).length === 0, `${name}: no undercut between 0.4 and 0.6`)
  }
}

function areaOf(paths: ClipperPath[]): number {
  let twice = 0
  for (const path of paths) {
    for (let i = 0, j = path.length - 1; i < path.length; j = i, i += 1) {
      twice += path[j].X * path[i].Y - path[i].X * path[j].Y
    }
  }
  return Math.abs(twice) / 2 / (DEFAULT_CLIPPER_SCALE * DEFAULT_CLIPPER_SCALE)
}

/** A closed cylinder of `facets` sides around (cx, cy), Z 0 to `top`. */
function cylinder(cx: number, cy: number, radius: number, top: number, facets: number): STLTransformedData {
  const positions: number[] = []
  const index: number[] = []
  for (let i = 0; i < facets; i += 1) {
    const angle = (2 * Math.PI * i) / facets
    const x = cx + radius * Math.cos(angle), y = cy + radius * Math.sin(angle)
    positions.push(x, y, 0, x, y, top)
  }
  const bottomCentre = positions.length / 3
  positions.push(cx, cy, 0)
  const topCentre = positions.length / 3
  positions.push(cx, cy, top)
  for (let i = 0; i < facets; i += 1) {
    const a = 2 * i, b = 2 * ((i + 1) % facets)
    index.push(a, b, b + 1, a, b + 1, a + 1)
    index.push(bottomCentre, b, a)
    index.push(topCentre, a + 1, b + 1)
  }
  return { positions: new Float32Array(positions), index: new Uint32Array(index), rawMinZ: 0, meshHeight: top }
}

function testSimplifiedSectionContainsExact(): void {
  console.log('Testing a simplified section is grown to contain the exact one (issue #1307)...')
  // A finely faceted round post: simplifying its slice at 0.002 merges facets,
  // and each merged chord cuts inside the true outline.
  const model = cylinder(2, 2, 1, 1, 400)
  const exact = resolveClosedModelSection(model, 0.5, 0).paths
  const simplified = resolveClosedModelSection(model, 0.5, TOLERANCE)
  assert(simplified.deviation > 0.0005, `the simplification must move the outline for the test to mean anything (${simplified.deviation})`)
  const inside = areaOf(differenceClipperPaths(exact, simplified.paths))
  const keepOut = buildCumulativeModelKeepOuts([section(model)], [0.5], []).get(0.5) ?? []
  const missed = areaOf(differenceClipperPaths(exact, keepOut))
  // Measured: the simplified outline alone misses 5.0e-3, the grown keep-out
  // 1.1e-6 — the Clipper grid's own rounding along the outline, far under a
  // tenth of a grid unit wide across the post's 6.3 perimeter.
  assert(inside > 1e-4, 'the simplified outline alone leaves part of the post outside it')
  assert(missed < 1e-5, `the keep-out contains the exact section (missed ${missed.toExponential(2)} square units)`)
}

function testStraightSidesUnchanged(): void {
  console.log('Testing a section with nothing to simplify keeps its keep-out unchanged...')
  const model = mesh(box(0, 0, 0, 2, 2, 1))
  const grown = buildCumulativeModelKeepOuts([section(model)], [0.8, 0.5], [])
  const plain = buildCumulativeModelKeepOutPlan([section(model)], [0.8, 0.5], []).keepOutsByLevel
  for (const z of [0.8, 0.5]) {
    assert(JSON.stringify(grown.get(z)) === JSON.stringify(plain.get(z)), `level ${z} is unchanged`)
  }
}

function testUndercutCheck(): void {
  console.log('Testing the cheap undercut check separates models that can have one...')
  const frustum = (bottomHalf: number, topHalf: number): STLTransformedData => mesh([
    [[1 - bottomHalf, 1 - bottomHalf, 0], [1 + bottomHalf, 1 - bottomHalf, 0], [1 + bottomHalf, 1 + bottomHalf, 0], [1 - bottomHalf, 1 + bottomHalf, 0]],
    [[1 - topHalf, 1 - topHalf, 1], [1 + topHalf, 1 - topHalf, 1], [1 + topHalf, 1 + topHalf, 1], [1 - topHalf, 1 + topHalf, 1]],
  ])
  // Standing on their bottoms with nothing overhanging: the faces above the
  // bottom plane cover the base section exactly once. The 400-facet post is
  // there for the rounding, its base outline is 400 chords on the Clipper grid.
  assert(!modelMayHaveUndercut(mesh(box(0, 0, 0, 2, 2, 1)), 0), 'a box has no undercut')
  assert(!modelMayHaveUndercut(frustum(1, 0.5), 0), 'a frustum wider at the bottom has no undercut')
  assert(!modelMayHaveUndercut(cylinder(2, 2, 1, 1, 400), 0), 'a faceted post has no undercut')
  // Side by side on shared vertical faces, as an assembled mesh often is.
  assert(!modelMayHaveUndercut(mesh(box(0, 0, 0, 1, 2, 1), box(1, 0, 0, 2, 2, 1)), 0), 'two abutting boxes have no undercut')

  assert(modelMayHaveUndercut(frustum(0.5, 1), 0), 'a frustum wider at the top overhangs')
  assert(modelMayHaveUndercut(mesh(box(0.8, 0.8, 0, 1.2, 1.2, 0.47), box(0, 0, 0.47, 2, 2, 0.49)), 0), 'a lip on a stem overhangs')
  // A slot cut in from below: two bars and the bridge left over it.
  assert(
    modelMayHaveUndercut(mesh(box(0, 0, 0, 0.9, 2, 1), box(1.1, 0, 0, 2, 2, 1), box(0.9, 0, 0.8, 1.1, 2, 1)), 0),
    'a slot cut in from below leaves an overhang',
  )
  // A lip 0.02 wide along one wall, about the least the keep-outs resolve.
  assert(modelMayHaveUndercut(mesh(box(0, 0, 0, 2, 2, 1), box(2, 0, 0.9, 2.02, 2, 1)), 0), 'a 0.02 lip is seen')
  assert(modelMayHaveUndercut(mesh(box(0, 0, 0.5, 2, 2, 1)), 0), 'a model floating above the floor has air under it')
  assert(!modelMayHaveUndercut(mesh(box(0, 0, 0.5, 2, 2, 1)), 0.5), 'the same model standing on the floor does not')
}

function testSliceDecimationToleranceUnits(): void {
  console.log('Testing sliceDecimationTolerance scales identically across mm and inch (issue #1378)...')
  const radiiMm = [0.1, 1.2, 3.175, 12.7, 0, -1, Number.NaN]
  for (const radiusMm of radiiMm) {
    const mm = sliceDecimationTolerance(radiusMm, 'mm')
    const defaultMm = sliceDecimationTolerance(radiusMm)
    const inch = sliceDecimationTolerance(radiusMm / MM_PER_INCH, 'inch')
    assert(defaultMm === mm, `default units match mm for r=${radiusMm} (${defaultMm} vs ${mm})`)
    assert(Number.isFinite(mm) && mm > 0, `mm tolerance must be finite positive for r=${radiusMm}, got ${mm}`)
    assert(Number.isFinite(inch) && inch > 0, `inch tolerance must be finite positive for r=${radiusMm}, got ${inch}`)
    assert(
      Math.abs(inch * MM_PER_INCH - mm) < 1e-12,
      `mm/inch scaling identity failed for r=${radiusMm} mm: inch*25.4=${inch * MM_PER_INCH}, mm=${mm}`,
    )
  }

  // Pin a 1/4" endmill (radius 0.125 in = 3.175 mm): 1% is 0.00125 in, which
  // clamps to the upper bound 0.02 / 25.4 in (not the raw mm lower bound 0.002 in).
  const quarterInchTol = sliceDecimationTolerance(0.125, 'inch')
  const expectedQuarterInchTol = 0.02 / MM_PER_INCH
  assert(
    Math.abs(quarterInchTol - expectedQuarterInchTol) < 1e-12,
    `0.125 in radius should clamp to 0.02 / 25.4 in (${expectedQuarterInchTol}), got ${quarterInchTol}`,
  )
}

function testInchNoUndercutAddsNothing(): void {
  console.log('Testing inch box and bottom-wider frustum emit no phantom undercut rings (issue #1378)...')
  const straight = scaleMesh(mesh(box(0, 0, 0, 2, 2, 1)), 1 / MM_PER_INCH)
  const frustum = scaleMesh(mesh([
    [[0, 0, 0], [2, 0, 0], [2, 2, 0], [0, 2, 0]],
    [[0.5, 0.5, 1], [1.5, 0.5, 1], [1.5, 1.5, 1], [0.5, 1.5, 1]],
  ]), 1 / MM_PER_INCH)
  const zLow = 0.4 / MM_PER_INCH
  const zHigh = 0.6 / MM_PER_INCH
  const smallInchTol = sliceDecimationTolerance(0.1 / MM_PER_INCH, 'inch')

  for (const [name, model] of [['box', straight], ['frustum', frustum]] as const) {
    for (const [tolName, tol] of [['zero', 0], ['small-inch-tol', smallInchTol]] as const) {
      const lower = resolveClosedModelSection(model, zLow, tol).paths
      assert(lower.length > 0, `${name} (${tolName}): lower section exists in inch`)
      const undercuts = modelSlabUndercutPaths(model, zLow, zHigh, lower, tol, { buffers: null }, 'inch')
      assert(
        undercuts.length === 0,
        `${name} (${tolName}): expected no phantom undercut rings in inch, got ${undercuts.length} ring(s)`,
      )
    }
  }
}

function testInchOverhangKeepOutAreaParity(): void {
  console.log('Testing mm vs inch overhang keep-out area parity (issue #1378)...')
  // A 10 mm stem + lip overhang with a Ø6.35 mm (Ø0.25 in) cutter: both units
  // clamp decimationTolerance to the same physical 0.02 mm (above the 4-unit
  // Clipper floor in inch), so the undercut keep-out area scales by 25.4^2.
  const modelMm = mesh(box(4, 4, 0, 6, 6, 4.7), box(0, 0, 4.7, 10, 10, 4.9))
  const modelInch = scaleMesh(modelMm, 1 / MM_PER_INCH)
  const tolMm = sliceDecimationTolerance(3.175, 'mm')
  const tolInch = sliceDecimationTolerance(3.175 / MM_PER_INCH, 'inch')
  const keepOutMm = buildCumulativeModelKeepOuts(
    [section(modelMm, tolMm, 'mm')],
    [5, 4.5],
    [],
  ).get(4.5) ?? []
  const keepOutInch = buildCumulativeModelKeepOuts(
    [section(modelInch, tolInch, 'inch')],
    [5 / MM_PER_INCH, 4.5 / MM_PER_INCH],
    [],
  ).get(4.5 / MM_PER_INCH) ?? []

  const areaMm = areaOf(keepOutMm)
  const areaInchInMm2 = areaOf(keepOutInch) * MM_PER_INCH * MM_PER_INCH
  assert(areaMm > 95, `expected overhang keep-out area near 100 mm^2, got ${areaMm.toFixed(4)}`)
  const relDiff = Math.abs(areaInchInMm2 - areaMm) / areaMm
  // With unit-aware tolerance both grow the 10 x 10 mm lip by ~0.02 mm
  // (~100.8 mm^2); without it inch grew by 0.0508 mm (~102.0 mm^2, > 1% drift).
  assert(
    relDiff < 0.005,
    `mm vs inch overhang keep-out area drifted by ${(relDiff * 100).toFixed(3)}% `
    + `(mm=${areaMm.toFixed(4)} mm^2, inch*25.4^2=${areaInchInMm2.toFixed(4)} mm^2)`,
  )
}

function testLargeInchRasterCapNoPhantomRingsAndCoversOverhang(): void {
  console.log('Testing raster cell cap keeps margin >= 2*cell so large inch slabs emit no phantom rings and still cover overhangs (issue #1378)...')
  // A 4" x 3" cylinder with a 1/8" tool (tol = 0.000625 in): desired cell
  // 0.0003125 in would take ~123M cells and clamps to ~0.000866 in (> tol).
  // Without scaling margin to 2*cell, boundary cells exceed margin and survive
  // opening as hundreds of phantom undercut rings.
  const largeCylinder = cylinder(2, 1.5, 1.5, 0.6, 200)
  const eighthInchTol = sliceDecimationTolerance(0.0625, 'inch')
  const lower = resolveClosedModelSection(largeCylinder, 0.2, eighthInchTol).paths
  assert(lower.length > 0, 'large inch cylinder lower section exists')
  const phantom = modelSlabUndercutPaths(largeCylinder, 0.2, 0.4, lower, eighthInchTol, { buffers: null }, 'inch')
  assert(
    phantom.length === 0,
    `large inch cylinder under raster cap must emit no phantom rings, got ${phantom.length}`,
  )

  // A 4" x 3" base with a genuine 0.1" lip lying wholly between Z=0.45 and Z=0.5
  // must still be detected and covered when the raster cap clamps `cell`.
  const overhanging = mesh(
    box(0, 0, 0, 3.8, 2.8, 0.46),
    box(0, 0, 0.46, 4.0, 3.0, 0.49),
  )
  const keepOut = buildCumulativeModelKeepOuts(
    [section(overhanging, eighthInchTol, 'inch')],
    [0.5, 0.45],
    [],
  ).get(0.45) ?? []
  assert(pointInClipperPaths(keepOut, { x: 3.95, y: 1.5 }), 'overhanging lip X edge is kept out under raster cap')
  assert(pointInClipperPaths(keepOut, { x: 2.0, y: 2.95 }), 'overhanging lip Y edge is kept out under raster cap')
  assert(!pointInClipperPaths(keepOut, { x: 4.05, y: 1.5 }), 'keep-out stays tight outside the lip under raster cap')
}

testLipBetweenLevels()
testUndercutCheck()
testNoUndercutAddsNothing()
testSimplifiedSectionContainsExact()
testStraightSidesUnchanged()
testSliceDecimationToleranceUnits()
testInchNoUndercutAddsNothing()
testInchOverhangKeepOutAreaParity()
testLargeInchRasterCapNoPhantomRingsAndCoversOverhang()
console.log('modelSection tests passed')
