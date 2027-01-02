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
 * `entry-helix-dense-islands.camj` still cuts exactly what it cut (issue #812).
 *
 * #812 is a pure pruning change to the helix placement search: one indexed pass
 * per clearance contour instead of up to four, plus a bounding-box skip. The
 * argument for it is that `pointToRegionDistance` returns a bit-identical value,
 * so the same placement is chosen and the same G-code comes out. Phase A of the
 * original plan — an early-out that would have been visible in the toolpath —
 * was withdrawn, which leaves this file as the *only* thing standing between a
 * refactor of `pointToRegionDistance` and a silently moved toolpath. It carries
 * the full weight of that argument, so it asserts hashes rather than counts.
 *
 * The fixture is built from scratch by `scripts/generate_entry_helix_fixture.py`
 * rather than copied: the reported project was a user's own file. It reproduces
 * the mechanism — sixteen slots one cutter wide, so the helix radius is clamped
 * to the region's own maximum clearance, and 104 tabs that `withEntryKeepOut`
 * hands to every region as islands. See `src/engine/test-fixtures/INDEX.md`.
 *
 * Every number below was measured twice on the same machine: once with `main`'s
 * `entry.ts` (`ae9bbdcc`) and once with #812's, and they matched — which is the
 * evidence, not the fact that they are written down here.
 *
 *     operation                    ms on main   ms with #812   moves
 *     Drill                                 1              1     679
 *     Edge route inside (rough)         3,534          1,168  45,882 (45,889 since #1227)
 *     Edge route inside (finish)        7,070            852  14,241 (14,251 since #1227)
 *     Edge route outside (rough)          245            167   5,049
 *     Edge route outside (finish)         109             59   1,115
 *     total                            10,959          2,247
 *
 * If a hash below moves, #812's premise is broken: the change is no longer
 * pruning, and the toolpath it produces is a different toolpath. Do not update
 * the hash without re-deciding the issue.
 *
 * The move hashes were re-recorded once, for #911, on the same tree with no
 * engine change: only the serialisation moved to `roundedMoves`.
 *
 * The `tabNoIntersect` counts were re-recorded for #916, which left every hash
 * here untouched. An edge route now judges only the tabs on its own walls, not
 * every tab in its cut box: the outside routes' 104 were all tabs standing in
 * the inner slots, and the inside routes' remaining 10 sit on slots too narrow
 * for the cutter (the `edgeNoInsideContour` bands), walls that genuinely go
 * uncut. The inside routes' hashes also pin #916's tab keep-out framing:
 * emptying the keep-out moved both (45,882 -> 54,931 and 14,241 -> 27,429
 * moves), so a helix that lost a nearby tab would show here.
 *
 * The inside routes and the posted program were re-recorded for #1227, which
 * draws the round joins of an inch project to 0.01 mm instead of 0.01 in. The
 * tab keep-outs the helix is placed against became that much truer, so some
 * entries moved, by at most 0.025 in. The cut, plunge and lead-out counts are
 * unchanged, and so are the warnings; #812's search was not touched.
 *
 * They were re-recorded again for #1619, which holds the step down off a tab to
 * the plunge feed. Sixteen vertical `lead_in` moves (4 rough, 12 finish) went
 * from F30 to F12. Every position and move kind, and the posted program apart
 * from its F words, compared equal before and after.
 *
 * Run with: npx tsx src/engine/toolpaths/entryDenseIslandsFixture.test.ts
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { BUNDLED_DEFINITIONS } from '../gcode/definitions'
import { runPostProcessor } from '../gcode/postprocessor'
import type { PostProcessorInput } from '../gcode/types'
import { normalizeProject } from '../../store/projectStore'
import type { Project } from '../../types/project'
import { computeOperationToolpath } from './generateOperation'
import { normalizeToolForProject } from './geometry'
import type { ToolpathResult } from './types'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

let passed = 0
let failed = 0

function test(name: string, fn: () => void): void {
  try {
    fn()
    passed += 1
    console.log(`   ✓ ${name}`)
  } catch (error: unknown) {
    failed += 1
    console.log(`   ✗ ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** First 16 hex digits of the sha256 — enough to pin, short enough to read. */
function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

/**
 * Every number in the moves, rounded to 1e-6 project units (a micro-inch here).
 *
 * The raw doubles are not portable: the macOS arm64 runner lands the last bit
 * of a few coordinates differently from x86 and moved two hashes, while the
 * move counts, the warnings and the posted G-code all stayed identical (#911).
 * A different helix centre moves a coordinate far more than this, so the hash
 * still tells one placement from another; last-bit noise does not.
 */
function roundedMoves(moves: ToolpathResult['moves']): string {
  return JSON.stringify(moves, (key, value: unknown) => {
    // The move hash pins the planned motion. The G-code hash covers arc fitting.
    if (key === 'arcChordError') return undefined
    return typeof value === 'number' ? Math.round(value * 1e6) / 1e6 : value
  })
}

interface Expectation {
  id: string
  kind: string
  label: string
  moves: number
  /** sha256 of the serialised move array, numbers rounded by `roundedMoves`. */
  hash: string
  /** Every warning the operation raises, by code. */
  warnings: Record<string, number>
}

const EXPECTED: Expectation[] = [
  {
    id: 'op0626', kind: 'drilling', label: 'Drill',
    moves: 679, hash: '5d6af0ece5069e57', warnings: {},
  },
  {
    id: 'op0627', kind: 'edge_route_inside', label: 'Edge route inside (rough)',
    moves: 45_889, hash: 'a42b9319183578f6',
    warnings: { edgeNoInsideContour: 21, entryStrategyFallback: 12, entryHelixDiameterClamped: 4, tabNoIntersect: 10 },
  },
  {
    id: 'op0628', kind: 'edge_route_inside', label: 'Edge route inside (finish)',
    moves: 14_251, hash: '4751d6753b7724df',
    warnings: { edgeNoInsideContour: 12, entryStrategyFallback: 17, entryHelixDiameterClamped: 3, tabNoIntersect: 10 },
  },
  {
    id: 'op0629', kind: 'edge_route_outside', label: 'Edge route outside (rough)',
    moves: 5_049, hash: 'd82d5e104e1ba53e', warnings: {},
  },
  {
    id: 'op0630', kind: 'edge_route_outside', label: 'Edge route outside (finish)',
    moves: 1_115, hash: 'ed4435dbc890c6db', warnings: {},
  },
]

/** Posted through the bundled `grbl` definition; the moves are what #812 touches, not the dialect. */
const EXPECTED_GCODE_BYTES = 1_545_680

/**
 * sha256 of the posted program, with the generation stamp normalised away.
 *
 * The stamp — `; Generated by PureCutCNC on 2026-09-21`, from
 * `postprocessor.ts`'s one `new Date()` — used to be hashed along with
 * everything else, which pinned the calendar: this fixture went red at the
 * first midnight after #817 landed, on a tree byte-identical to the one that
 * CI had passed hours earlier, and it stayed red for every later run. What this
 * file pins is #812's toolpath claim, and the per-operation move hashes above
 * carry that on their own; a clock is not part of it.
 *
 * #1253 retains the source lines where the outside edge routes fail the
 * segment-deviation check. The individual move hashes and the program with
 * arc fitting disabled match the previous export.
 */
const EXPECTED_GCODE_HASH = '4b8335f452e44577'

/** The one environment-dependent line of the program, replaced by a placeholder. */
function withoutGeneratedStamp(gcode: string): string {
  return gcode.replace(
    /^; Generated by PureCutCNC on \d{4}-\d{2}-\d{2}$/m,
    '; Generated by PureCutCNC on <date>',
  )
}

function loadFixture(): Project {
  const project = normalizeProject(
    JSON.parse(
      readFileSync(join('src', 'engine', 'test-fixtures', 'entry-helix-dense-islands.camj'), 'utf8'),
    ) as Project,
  )
  // Staying down (#1495) drops the entry turns made over cleared ground. The
  // entry search is judged on whole entries, which Full retract keeps.
  project.meta.movesBetweenCuts = 'full_retract'
  return project
}

// One generation shared by every assertion below — it is ~2.2 s, and nothing
// here mutates the results.
const project = loadFixture()
const generated = new Map<string, ToolpathResult>()
const posted: PostProcessorInput['operations'] = []
for (const operation of project.operations) {
  const envelope = computeOperationToolpath(project, operation)
  if (!envelope) continue
  generated.set(operation.id, envelope.result)
  const tool = project.tools.find((candidate) => candidate.id === operation.toolRef)
  if (tool) {
    posted.push({ operation, toolpath: envelope.result, tool: normalizeToolForProject(tool, project) })
  }
}

console.log('\nentry-helix-dense-islands fixture')

test('fixture still describes the repro: 35 features, 104 tabs, five operations, one 1/4in endmill', () => {
  assert(project.meta.units === 'inch', `expected an inch project, got ${project.meta.units}`)
  assert(project.features.length === 35, `expected 35 features, got ${project.features.length}`)
  assert(project.operations.length === 5, `expected 5 operations, got ${project.operations.length}`)
  const diameters = new Set(project.tools.map((tool) => tool.diameter))
  assert(diameters.size === 1 && diameters.has(0.25),
    `expected a single 1/4in cutter, got ${[...diameters].join(', ')}`)
  assert(project.tabs.length === 104, `expected 104 tabs, got ${project.tabs.length}`)
  const strategies = new Set(
    project.operations
      .filter((operation) => operation.kind !== 'drilling')
      .map((operation) => operation.entryStrategy),
  )
  // 63.7 s of the reported 64.6 s was the ramped (helix) entry path; with
  // `entryStrategy` forced to `plunge` the same five operations took 859 ms.
  // The tabs matter as much as the strategy: `withEntryKeepOut` hands all 104
  // keep-out loops to every clearance region as islands, which is what makes
  // one candidate cell rescan ~2,100 contour points.
  assert(strategies.size === 1 && strategies.has('helix'),
    `the repro is the helix entry path; got entry strategies ${[...strategies].join(', ')}`)
})

for (const expectation of EXPECTED) {
  test(`${expectation.label}: ${expectation.moves.toLocaleString('en-US')} moves, unchanged`, () => {
    const result = generated.get(expectation.id)
    assert(result !== undefined, `fixture must still contain ${expectation.id} (${expectation.label})`)
    const operation = project.operations.find((candidate) => candidate.id === expectation.id)
    assert(operation?.kind === expectation.kind,
      `expected ${expectation.id} to be a ${expectation.kind}, got ${String(operation?.kind)}`)
    assert(result.moves.length === expectation.moves,
      `expected ${expectation.moves} moves, got ${result.moves.length}`)
    const hash = digest(roundedMoves(result.moves))
    assert(hash === expectation.hash,
      `move hash ${hash}, expected ${expectation.hash}. #812 is pruning only — the same placement, `
      + 'the same moves. A different hash means the placement search now picks a different centre, '
      + 'which is a machining change and not what the issue approved.')
  })

  test(`${expectation.label}: warnings unchanged`, () => {
    const result = generated.get(expectation.id)
    assert(result !== undefined, `fixture must still contain ${expectation.id}`)
    const actual: Record<string, number> = {}
    for (const warning of result.warnings) actual[warning.code] = (actual[warning.code] ?? 0) + 1
    const codes = new Set([...Object.keys(expectation.warnings), ...Object.keys(actual)])
    for (const code of codes) {
      assert(actual[code] === expectation.warnings[code],
        `expected ${expectation.warnings[code] ?? 0} ${code} warnings, got ${actual[code] ?? 0}`)
    }
  })
}

test('the posted G-code is byte-identical but for its generation stamp', () => {
  const definition = BUNDLED_DEFINITIONS.find((candidate) => candidate.id === 'grbl')
  assert(definition !== undefined, 'the bundled grbl definition must exist')
  assert(posted.length === EXPECTED.length,
    `expected all ${EXPECTED.length} operations to post, got ${posted.length}`)
  const result = runPostProcessor({
    project,
    definition,
    operations: posted,
    options: { emitToolChanges: false, emitCoolant: false, programName: 'entry-812' },
  })
  assert(result.gcode.length === EXPECTED_GCODE_BYTES,
    `expected ${EXPECTED_GCODE_BYTES} bytes of G-code, got ${result.gcode.length}`)
  const hash = digest(withoutGeneratedStamp(result.gcode))
  assert(hash === EXPECTED_GCODE_HASH,
    `G-code hash ${hash}, expected ${EXPECTED_GCODE_HASH} — the machine sees a different program`)
})

console.log(`\nentry-helix-dense-islands fixture: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
