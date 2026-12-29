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
 * Reusing the first 3D rough of a Rest chain (#1580): the Rest path is the same
 * as without it, and any change the rough reads makes it calculate again.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { decodeProjectFormat } from '../../store/helpers/projectFormat'
import type { Operation, Project } from '../../types/project'
import { computeOperationToolpath } from './generateOperation'
import { RoughReuse } from './roughReuse'
import type { ToolpathResult } from './types'

function chain(): Project {
  const file = new URL('../test-fixtures/3d-imported-block-test3.camj', import.meta.url)
  const project = decodeProjectFormat(JSON.parse(readFileSync(file, 'utf8'))).project
  const own = project.operations.find(({ kind }) => kind === 'rough_surface')
  assert(own)
  const [tool] = project.tools
  const first: Operation = { ...own, id: 'first', toolRef: 'big', stepdown: 0.2 }
  return {
    ...project,
    tools: [{ ...tool, id: 'big', diameter: 0.25 }, { ...tool, id: 'small', diameter: 0.125 }, { ...tool, id: 'other' }],
    operations: [
      first,
      { ...first, id: 'rest', toolRef: 'small', stepdown: 0.1, chainLink: { rootId: 'first', role: 'rest' } },
      { ...own, id: 'later', kind: 'finish_surface', toolRef: 'other' },
    ],
  }
}

const pass = (project: Project, id: string): Operation => {
  const found = project.operations.find((operation) => operation.id === id)
  assert(found)
  return found
}
const change = (project: Project, id: string, settings: Partial<Operation>): Project => ({
  ...project, operations: project.operations.map((operation) => (operation.id === id ? { ...operation, ...settings } : operation)),
})
const path = (project: Project, id: string, roughReuse?: RoughReuse): ToolpathResult | undefined => (
  computeOperationToolpath(project, pass(project, id), { roughReuse })?.result
)

test('a rest pass after a kept rough is the same as one calculated afresh', () => {
  const project = chain()
  const reuse = new RoughReuse()
  const first = path(project, 'first', reuse)
  assert.deepEqual(first, path(project, 'first'))
  // As the worker gets it: a copy, with the rest pass changed.
  const next = structuredClone(change(project, 'rest', { stepdown: 0.05 }))
  assert.equal(reuse.pathFor(next, pass(next, 'first'), () => null), first, 'the rough is kept')
  const rest = path(next, 'rest', reuse)
  assert(rest && rest.moves.length > 0)
  assert.deepEqual(rest, path(next, 'rest'))
  assert.equal(path(next, 'first', reuse), first, 'and the rest pass left it as it was')
})

const project = chain()
const cases: [string, boolean, (project: Project) => Project][] = [
  ['the rest pass settings', true, (p) => change(p, 'rest', { toolRef: 'other', stepover: 0.2, followModelSurface: true })],
  ['the rest pass is removed', true, (p) => ({ ...p, operations: p.operations.filter(({ id }) => id !== 'rest') })],
  ['what is shown', true, (p) => change(p, 'first', { showToolpath: !pass(p, 'first').showToolpath })],
  ['a later operation\'s settings', true, (p) => change(p, 'later', { stepover: 0.3 })],
  ['another tool', true, (p) => ({ ...p, tools: p.tools.map((tool) => (tool.id === 'big' ? tool : { ...tool, diameter: 0.1 })) })],
  ['when it was saved', true, (p) => ({ ...p, meta: { ...p.meta, modified: 'later' } })],
  ['the rough\'s settings', false, (p) => change(p, 'first', { stepdown: 0.15 })],
  ['the rough\'s cutter', false, (p) => ({ ...p, tools: p.tools.map((tool) => (tool.id === 'big' ? { ...tool, diameter: 0.2 } : tool)) })],
  ['what a later operation machines', false, (p) => change(p, 'later', { target: { source: 'features', featureIds: ['another'] } })],
  ['whether a later operation is on', false, (p) => change(p, 'later', { enabled: !pass(p, 'later').enabled })],
  ['the stock', false, (p) => ({ ...p, stock: { ...p.stock, thickness: p.stock.thickness + 0.1 } })],
  ['a feature', false, (p) => ({ ...p, features: p.features.map((feature, i) => (i === 0 ? { ...feature, visible: !feature.visible } : feature)) })],
  ['a project setting', false, (p) => ({ ...p, meta: { ...p.meta, clampClearanceXY: 9 } })],
  ['a clamp', false, (p) => ({ ...p, clamps: [...p.clamps, { id: 'c', name: 'c', type: 'step_clamp', x: 0, y: 0, w: 1, h: 1, height: 1, visible: true }] })],
]
for (const [what, kept, edit] of cases) {
  test(`${kept ? 'keeps' : 'calculates'} the rough after a change of ${what}`, () => {
    const reuse = new RoughReuse()
    const result: ToolpathResult = { operationId: 'first', moves: [], warnings: [], bounds: null }
    reuse.pathFor(project, pass(project, 'first'), () => result)
    const next = structuredClone(edit(project))
    let calculated = false
    reuse.pathFor(next, pass(next, 'first'), () => { calculated = true; return result })
    assert.equal(calculated, !kept)
  })
}

test('keeps the last two roughs only', () => {
  const reuse = new RoughReuse()
  let calculated = 0
  const ask = (id: string): void => {
    reuse.pathFor(project, { ...pass(project, 'first'), id }, () => {
      calculated += 1
      return { operationId: id, moves: [], warnings: [], bounds: null }
    })
  }
  for (const id of ['a', 'b', 'a', 'c', 'a']) ask(id)
  assert.equal(calculated, 3)
  ask('b')
  assert.equal(calculated, 4)
})
