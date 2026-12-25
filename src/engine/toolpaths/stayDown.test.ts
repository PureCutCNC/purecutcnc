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
 * Moves at depth instead of lifts (#1495).
 *
 * Run with: npx tsx src/engine/toolpaths/stayDown.test.ts
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { decodeProjectFormat } from '../../store/helpers/projectFormat'
import { bandClearance, normalizeToolForProject } from './geometry'
import { restPocketProject, restProfileProject } from '../../test/linkCensusFixtures'
import type { Operation, Project } from '../../types/project'
import { computeOperationToolpath } from './generateOperation'
import { buildRowLink, transitionToRow } from './rowLink'
import { stayDownBetweenCuts, STAY_DOWN_SOURCE, SweptGround } from './stayDown'
import type { ToolpathMove, ToolpathPoint, ToolpathResult } from './types'

const base = restPocketProject()
const cutter = base.tools.find(({ id }) => id === base.operations[0].toolRef)
assert(cutter)
const project: Project = { ...base, tools: [{ ...cutter, units: 'mm', type: 'flat_endmill', diameter: 4 }] }
const operation: Operation = { ...base.operations[0], kind: 'pocket', feed: 600, plungeFeed: 300, pocketSlotFeedPercent: 50 }

const SAFE = 5
const at = (x: number, y: number, z = -1): ToolpathPoint => ({ x, y, z })
const cut = (...points: ToolpathPoint[]): ToolpathMove[] => points.slice(1).map((to, index) => ({ kind: 'cut', from: points[index], to }))
const lift = (from: ToolpathPoint, to: ToolpathPoint): ToolpathMove[] => [
  { kind: 'rapid', from, to: { ...from, z: SAFE } },
  { kind: 'rapid', from: { ...from, z: SAFE }, to: { ...to, z: SAFE } },
  { kind: 'plunge', from: { ...to, z: SAFE }, to },
]
const run = (moves: ToolpathMove[], op: Partial<Operation> = {}, meta: Partial<Project['meta']> = {}): ToolpathMove[] => {
  const result: ToolpathResult = { operationId: operation.id, moves, warnings: [], bounds: null }
  const output = stayDownBetweenCuts({ ...project, meta: { ...project.meta, ...meta } }, { ...operation, ...op }, result).moves
  for (let index = 1; index < output.length; index += 1) assert.deepEqual(output[index].from, output[index - 1].to, 'the path has no gaps')
  return output
}
const lifts = (moves: ToolpathMove[]): number => moves.filter(({ kind, from, to }) => kind === 'rapid' && to.z > from.z).length
const links = (moves: ToolpathMove[]): ToolpathMove[] => moves.filter(({ source }) => source === STAY_DOWN_SOURCE)

// A square loop, 40 across, then something else at the same depth.
const loop = cut(at(0, 0), at(40, 0), at(40, 40), at(0, 40), at(0, 0))

{
  const next = at(30, 0)
  const output = run([...loop, ...lift(at(0, 0), next), ...cut(next, at(30, 20))])
  assert.equal(lifts(output), 0, 'the way back along a cut needs no lift')
  assert.deepEqual(links(output).map(({ to }) => to), [next])
  assert.equal(links(output)[0].feedScale, undefined, 'a move over cleared ground keeps the normal feed')
}
{
  const corner = at(40, 10)
  const output = run([...loop, ...lift(at(0, 0), corner), ...cut(corner, at(60, 10))])
  assert.equal(lifts(output), 0)
  assert.deepEqual(links(output).map(({ to }) => to), [at(40, 0), corner], 'the link goes round the middle, which is uncut')
}
{
  const inside = at(20, 20)
  const input = [...loop, ...lift(at(0, 0), inside), ...cut(inside, at(25, 20))]
  assert.deepEqual(run(input), input, 'a lift over uncut ground stays')
  const deeper = at(30, 0, -2)
  const down = run([...loop, ...lift(at(0, 0), deeper), ...cut(deeper, at(30, 20, -2))])
  assert.equal(lifts(down), 0)
  assert.deepEqual(down.filter(({ kind }) => kind === 'plunge'), [{ kind: 'plunge', from: at(30, 0), to: deeper }], 'the plunge starts at the depth already cut')
  // A ramp into the next level may start partway down only over cleared ground.
  const ramp = (end: ToolpathPoint): ToolpathMove[] => {
    const start = at(30, 0)
    const middle = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2, z: -1.5 }
    return [
      { kind: 'rapid', from: at(0, 0), to: at(0, 0, SAFE) }, { kind: 'rapid', from: at(0, 0, SAFE), to: at(end.x, end.y, SAFE) },
      { kind: 'lead_in', from: at(end.x, end.y, SAFE), to: start }, { kind: 'lead_in', from: start, to: middle }, { kind: 'lead_in', from: middle, to: { ...end, z: -2 } },
    ]
  }
  const along = run([...loop, ...ramp(at(20, 0)), ...cut(at(20, 0, -2), at(0, 0, -2))])
  assert.equal(lifts(along), 0, 'a ramp along the last cut starts at its depth')
  assert.equal(along.find(({ kind }) => kind === 'lead_in')?.from.z, -1)
  assert.equal(lifts(run([...loop, ...ramp(at(30, 10)), ...cut(at(30, 10, -2), at(30, 0, -2))])), 1, 'a ramp over uncut ground starts from above it')
  const shallow = [...loop, ...lift(at(0, 0), at(30, 0, -0.5)), ...cut(at(30, 0, -0.5), at(30, 20, -0.5))]
  assert.equal(lifts(run(shallow)), 0, 'a cut higher up is reached by rising to it')
}
{
  // The next ring starts one stepover in. Its own first cut clears the way.
  const ring = at(1.5, 1.5)
  const output = run([...loop, ...lift(at(0, 0), ring), ...cut(ring, at(38, 1.5), at(38, 38))])
  assert.equal(lifts(output), 0)
  assert.equal(links(output).at(-1)?.feedScale, 0.5, 'a link that takes stock uses the slot feed')
}
{
  // A tab raises part of the loop. The link has to go the other way round.
  const tabbed = [
    ...cut(at(0, 0), at(15, 0)), ...cut(at(15, 0), at(15, 0, 0), at(25, 0, 0), at(25, 0)),
    ...cut(at(25, 0), at(40, 0), at(40, 40), at(0, 40), at(0, 0)),
  ]
  const target = at(40, 10)
  const input = [...tabbed, ...lift(at(0, 0), target), ...cut(target, at(60, 10))]
  assert.equal(lifts(run(input)), 1, 'at this feed the way round takes longer than a lift')
  const output = run(input, { feed: 3000 })
  assert.equal(lifts(output), 0)
  assert.deepEqual(links(output).map(({ to }) => to), [at(0, 40), at(40, 40), target], 'a link never crosses a tab')
}
{
  // Two deep cuts with only a higher level cleared between them (#1501).
  const clear = 0.5
  const gap = 0.25
  const level = (x: number): ToolpathMove[] => cut(...Array.from({ length: 11 }, (_, row) => (row % 2 === 0 ? [at(x, row * 3, -1), at(x + 40, row * 3, -1)] : [at(x + 40, row * 3, -1), at(x, row * 3, -1)])).flat())
  const first = [...lift(at(40, 30), at(0, 0, -3)), ...cut(at(0, 0, -3), at(5, 0, -3))]
  const start = at(30, 24, -3)
  const stepped = run([...level(0), ...first, ...lift(at(5, 0, -3), start), ...cut(start, at(35, 24, -3))], {}, { operationClearanceZ: clear })
  assert.equal(lifts(stepped), 0, 'neither deep cut needs a lift')
  const up = stepped.findIndex(({ from, to }) => from.x === 5 && from.y === 0 && to.z > from.z)
  assert.deepEqual(stepped.slice(up, up + 3).map(({ kind, to }) => ({ kind, to })), [
    { kind: 'cut', to: at(5, 0, -1 + gap) }, { kind: 'cut', to: at(30, 24, -1 + gap) }, { kind: 'plunge', to: start },
  ], 'up to just above the cleared level, across and down')

  // In a layer of split stock, a step that would rise above its top keeps the lift (#1528).
  const moves = [...level(0), ...first, ...lift(at(5, 0, -3), start), ...cut(start, at(35, 24, -3))]
  const layer = { ...project, stock: { ...project.stock, thickness: -1 }, [bandClearance]: SAFE }
  const layered = stayDownBetweenCuts(layer, operation, { operationId: operation.id, moves, warnings: [], bounds: null }).moves
  assert.ok(lifts(layered) > 0)
  assert.ok(layered.every(({ kind, from, to }) => kind !== 'cut' || Math.max(from.z, to.z) <= -1))

  // Uncut stock on the way keeps the lift, and the descent is fed only from just above the ground cut there.
  const far = at(130, 24, -3)
  const kept = run([...level(0), ...lift(at(40, 30), at(100, 0, -1)), ...level(100), ...lift(at(140, 30), at(0, 0, -3)), ...first.slice(3), ...lift(at(5, 0, -3), far), ...cut(far, at(135, 24, -3))], {}, { operationClearanceZ: clear })
  const down = kept.findIndex(({ kind, to }) => kind === 'plunge' && to.x === far.x && to.y === far.y)
  assert.deepEqual(kept[down], { kind: 'plunge', from: at(130, 24, -1 + clear), to: far }, 'fed only from just above the stock')
  assert.deepEqual(kept[down - 1], { kind: 'rapid', from: at(130, 24, SAFE), to: at(130, 24, -1 + clear) }, 'a rapid straight down before it')
  // Nothing was cut above this start, so all of its descent is fed.
  const alone = [...loop, ...lift(at(0, 0), at(60, 2)), ...cut(at(60, 2), at(70, 2))]
  assert.deepEqual(run(alone), alone, 'over uncut ground the descent stays')
}
{
  // A Rest pass also crosses what an earlier pass cut, as wide as its cutter was (#1499).
  const tool = normalizeToolForProject(project.tools[0], project)
  const wide = { ...tool, type: 'flat_endmill' as const, radius: tool.radius * 3, diameter: tool.diameter * 3 }
  const reach = wide.radius - tool.radius
  const target = at(30, reach)
  const input = [...cut(at(-5, reach), at(0, reach)), ...lift(at(0, reach), target), ...cut(target, at(35, reach))]
  const after = (y: number, cutter: typeof wide | (Omit<typeof wide, 'type'> & { type: 'ball_endmill' }) = wide): ToolpathMove[] => (
    stayDownBetweenCuts(project, operation, { operationId: operation.id, moves: input, warnings: [], bounds: null }, [{ moves: cut(at(-5, y), at(35, y)), tool: cutter }]).moves
  )
  assert.deepEqual(links(after(0)).map(({ to }) => to), [target], 'straight across the edge of what the wide cutter cut')
  assert.equal(lifts(after(-0.1)), 1, 'not past that edge')
  assert.equal(lifts(after(0, { ...wide, type: 'ball_endmill' })), 1, 'a ball leaves stock beside its tip')
  assert.equal(lifts(run(input)), 1, 'without an earlier pass, the lift stays')
}
{
  // Settings: the operation's own choice wins over the project's.
  const input = [...loop, ...lift(at(0, 0), at(30, 0)), ...cut(at(30, 0), at(30, 20))]
  assert.equal(run(input, {}, { movesBetweenCuts: 'full_retract' }).length, input.length)
  assert.equal(run(input, { movesBetweenCuts: 'full_retract' }).length, input.length)
  assert.equal(lifts(run(input, { movesBetweenCuts: 'stay_down' }, { movesBetweenCuts: 'full_retract' })), 0)
  // A way that takes far longer than a lift is not worth it.
  assert.equal(lifts(run(input, { feed: 30 })), 1, 'a slow link gives way to a lift')
  const ball = { ...project, tools: [{ ...project.tools[0], type: 'ball_endmill' as const }] }
  const result: ToolpathResult = { operationId: operation.id, moves: input, warnings: [], bounds: null }
  assert.equal(stayDownBetweenCuts(ball, operation, result), result, 'only a flat cutter leaves level ground')
}
{
  // Clearance is judged by the cutter's edge, not its centre.
  const ground = new SweptGround(2, 0.01)
  ground.add(cut(at(0, 0), at(20, 0)))
  ground.add(cut(at(0, 1), at(20, 1)))
  assert(ground.covers(at(2, 0.5), at(18, 0.5)), 'between two rows')
  assert(!ground.covers(at(2, -0.1), at(18, -0.1)), 'a tenth outside the row')
  assert(!ground.covers(at(2, 0, -1.5), at(18, 0, -1.5)), 'below the cut')
}

// Ground cut long ago still counts after many later cuts in the same place (#1549).
{
  const ground = new SweptGround(3, 0.01)
  const deep = (x: number, y: number) => ({ x, y, z: -5 })
  ground.add(cut(deep(0, 0), deep(20, 0)))
  for (let i = 0; i < 200; i += 1) ground.add(cut(deep(5, 4), deep(6, 4)))
  assert(ground.covers(deep(0, 0), deep(20, 0)))
  assert(!ground.covers(deep(0, 1), deep(20, 1)))
}

// Cuts past both sides of a clamp's corner: their round sweeps join inside the square the clamp check keeps clear (#1543).
{
  const side = 2.01
  const start = at(1, side)
  const moves = [
    ...cut(at(10, side), at(-8, side)),
    ...lift(at(-8, side), at(side, -8)), ...cut(at(side, -8), at(side, 10), at(side, 1)),
    ...lift(at(side, 1), start), ...cut(start, at(-8, side)),
  ]
  const linked = (clamps: Project['clamps']): ToolpathMove[] => {
    const held = { ...project, clamps, meta: { ...project.meta, clampClearanceXY: 0 } }
    return stayDownBetweenCuts(held, operation, { operationId: operation.id, moves, warnings: [], bounds: null }).moves
  }
  const crossesCorner = ({ from, to }: ToolpathMove): boolean => from.x === side && from.y === 1 && to.x === start.x && to.y === start.y
  assert(links(linked([])).some(crossesCorner), 'without the clamp the link goes straight across the corner')
  const clamp = { id: 'clamp', name: 'Clamp', type: 'step_clamp' as const, x: -10, y: -10, w: 10, h: 10, height: 5, visible: true }
  assert(!links(linked([clamp])).some(crossesCorner), 'the clamp keeps the lift')
}

// Parallel rows: a link follows the wall where the straight move would cut it.
{
  const square = (x: number, y: number, size: number) => [{ x, y }, { x: x + size, y }, { x: x + size, y: y + size }, { x, y: y + size }]
  const region = { outer: square(0, 0, 40), islands: [square(18, 18, 4)], targetFeatureIds: [], islandFeatureIds: [] }
  const rowLink = buildRowLink([region], 2, 'mm')
  assert.deepEqual(rowLink({ x: 0, y: 10 }, { x: 0, y: 12 }, 10), [{ x: 0, y: 12 }], 'straight along a wall')
  assert.deepEqual(rowLink({ x: 18, y: 19 }, { x: 19, y: 18 }, 10), [{ x: 18, y: 18 }, { x: 19, y: 18 }], 'round the corner of an island')
  assert.equal(rowLink({ x: 18, y: 19 }, { x: 22, y: 21 }, 5), null, 'too far round')
  const moves: ToolpathMove[] = []
  transitionToRow(moves, at(18, 19), at(19, 18), SAFE, 10, rowLink)
  assert.deepEqual(moves, cut(at(18, 19), at(18, 18), at(19, 18)))
  moves.length = 0
  transitionToRow(moves, at(18, 20), at(22, 20), SAFE, 3, rowLink)
  assert.equal(lifts(moves), 1)
}

// The Rest projects: each area goes from level to level without a lift, and the
// ground the rough pass cleared counts too (#1499), so only a move between areas
// with uncut stock in the way lifts.
for (const [base, ops] of [
  [restPocketProject(), [['rough', 0], ['rest', 1]]], [restProfileProject(), [['rest', 2]]],
] as const) {
  const generate = (movesBetweenCuts: Operation['movesBetweenCuts'], id: string): ToolpathMove[] => {
    const source = { ...base, operations: base.operations.map((candidate) => ({ ...candidate, movesBetweenCuts })) }
    const target = source.operations.find((candidate) => candidate.id === id)
    assert(target)
    return computeOperationToolpath(source, target)?.result.moves ?? []
  }
  for (const [id, least] of ops) {
    const before = generate('full_retract', id)
    const after = generate(undefined, id)
    assert(lifts(before) > least + 1)
    const between = lifts(after) - 1
    assert(between <= least, `${id}: ${between} lifts between cuts, expected at most ${least}`)
    const depths = (moves: ToolpathMove[]): number[] => [...new Set(moves.filter(({ kind }) => kind === 'cut').map(({ to }) => Math.round(to.z * 1e4)))].sort((a, b) => a - b)
    assert.deepEqual(depths(after), depths(before), `${id}: the same levels are cut`)
  }
}

// A 3D rough stays down too, with its own cuts unchanged (#1543).
{
  const raw = readFileSync(new URL('../test-fixtures/3d-imported-block-test3.camj', import.meta.url), 'utf8')
  const block = decodeProjectFormat(JSON.parse(raw)).project
  const rough = block.operations.find(({ kind }) => kind === 'rough_surface')
  assert(rough)
  for (const followModelSurface of [false, true]) {
    const generate = (movesBetweenCuts: Operation['movesBetweenCuts']): ToolpathMove[] => (
      computeOperationToolpath(block, { ...rough, followModelSurface, movesBetweenCuts })?.result.moves ?? []
    )
    const before = generate('full_retract')
    const after = generate('stay_down')
    assert.equal(links(before).length, 0)
    assert(lifts(after) < lifts(before) * 0.7, `lifts ${lifts(before)} -> ${lifts(after)}`)
    const own = (moves: ToolpathMove[]): ToolpathMove[] => moves.filter(({ kind, source }) => kind === 'cut' && source !== STAY_DOWN_SOURCE)
    assert.deepEqual(own(after), own(before), 'the same cuts are made')
  }
}

console.log('stay down tests passed')
