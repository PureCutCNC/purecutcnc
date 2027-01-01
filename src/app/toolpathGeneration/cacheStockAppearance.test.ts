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
 * The stock's look is not a toolpath or simulation input (issue #1605), and a
 * tool no operation uses is not a simulation input.
 *
 * The edits go through the real store, so undo and redo restore the copied
 * snapshots a user gets. Every operation of each document is checked: an
 * ordinary one, a linked chain and a split blank compare different parts of the
 * project by reference.
 *
 * Run with: npx tsx src/app/toolpathGeneration/cacheStockAppearance.test.ts
 */

import { readFileSync } from 'node:fs'
import { createElement, useState } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { editBands } from '../../store/helpers/bandEdits'
import { decodeProjectFormat } from '../../store/helpers/projectFormat'
import { useProjectStore } from '../../store/projectStore'
import { projectWithFeatures } from '../../test/projectFixtures'
import { defaultTool, newProject, rectProfile, type Project, type SketchFeature, type Stock } from '../../types/project'
import { useSimulationModel } from '../useSimulationModel'
import { captureCacheInputs, cacheInputsValid, sameStockExceptAppearance } from './cacheInputs'
import { makeOperation, makeResult } from './testSupport'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

const store = () => useProjectStore.getState()
const live = (): Project => store().project

function pocket(id: string, x: number): SketchFeature {
  return {
    id, name: id, kind: 'rect', folderId: null,
    sketch: {
      profile: rectProfile(x, 10, 20, 15),
      origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [],
    },
    operation: 'subtract', z_top: 20, z_bottom: 14, visible: true, locked: false,
  }
}

function plainProject(): Project {
  const base = newProject('stock-look', 'mm')
  base.stock = { ...base.stock, profile: rectProfile(0, 0, 100, 80), thickness: 20 }
  base.tools = [{ ...defaultTool('mm', 1), id: 't1', diameter: 6, maxCutDepth: 25 }]
  base.clamps = [{ id: 'c1', name: 'Clamp', type: 'step_clamp', x: 2, y: 2, w: 6, h: 4, height: 10, visible: true }]
  base.tabs = [{ id: 'tab1', name: 'Tab', x: 40, y: 10, w: 5, h: 2, z_bottom: 14, z_top: 16, visible: true }]
  const project = projectWithFeatures(base, [pocket('a', 10), pocket('b', 50)])
  return { ...project, operations: ['a', 'b'].map((id) => ({ ...makeOperation(id), setupId: project.activeSetupId })) }
}

function savedProject(path: string): Project {
  return decodeProjectFormat(JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'))).project
}

const split = editBands(plainProject(), { action: 'split', splits: [10] })
assert(split?.bands, 'fixture: the blank is split')

/** `b` turned into a Rest pass linked to `a`. */
function chainedProject(): Project {
  const project = plainProject()
  const [first, rest] = project.operations
  return { ...project, operations: [first, { ...rest, target: first.target, chainLink: { rootId: 'a', role: 'rest' } }] }
}

const documents: [string, Project][] = [
  ['plain', plainProject()],
  ['split blank', split],
  ['linked chain', chainedProject()],
  ['saved example', savedProject('../../../public/examples/badge.camj')],
]

for (const [name, project] of documents) {
  store().loadProject(project)
  const original = live()
  assert(name !== 'linked chain' || original.operations[1].chainLink, 'fixture: the chain survives loading')
  assert(original.operations.length > 0, `fixture: ${name} has operations`)
  const entries = original.operations.map((operation) => captureCacheInputs(original, operation))
  const validCount = () => entries
    .filter((entry) => cacheInputsValid(entry, live().operations.find((row) => row.id === entry.operation.id)!, live())).length
  const allValid = (step: string) =>
    assert(validCount() === entries.length, `${name}: ${step} keeps every toolpath (${validCount()} of ${entries.length})`)
  const noneValid = (step: string) => assert(validCount() === 0, `${name}: ${step} recalculates every toolpath`)
  const edit = (patch: Partial<Stock>) => store().setStock({ ...live().stock, ...patch } as Stock)

  const color = original.stock.color
  edit({ color: '#123456' })
  assert(live().stock.color === '#123456', `${name}: the new colour is stored`)
  allValid('a colour change')
  store().undo()
  assert(live().stock.color === color, `${name}: undo restores the colour`)
  allValid('undoing a colour change')
  store().redo()
  allValid('redoing a colour change')
  edit({ visible: !original.stock.visible })
  allValid('a visibility change')
  store().undo()
  store().undo()
  allValid('undoing both')

  edit({ thickness: original.stock.thickness + 5 })
  noneValid('a thickness change')
  store().undo()
  allValid('going back to the same thickness')
  const bounds = original.stock.profile
  edit({ profile: { ...bounds, start: { x: bounds.start.x - 1, y: bounds.start.y } } })
  noneValid('a shape change')
  store().undo()
  edit({ origin: { x: original.stock.origin.x + 1, y: original.stock.origin.y } })
  noneValid('a position change')
}

// A stock field nobody has classified counts as a change.
const stock = plainProject().stock
const withNewField: Stock = Object.assign({ ...stock }, { later: 1 })
assert(sameStockExceptAppearance(stock, structuredClone({ ...stock, color: '#000000' })), 'an equal copy in another colour is the same stock')
assert(!sameStockExceptAppearance(stock, withNewField), 'an unknown new field is a change')
assert(!sameStockExceptAppearance(withNewField, stock), 'and so is losing one')

// The simulation: one panel rendered with the project before and after an edit.
function simulateAcross(before: Project, after: Project) {
  const seen: ReturnType<typeof useSimulationModel>[] = []
  function Panel() {
    const [project, setProject] = useState(before)
    const selectedOperation = project.operations[0]
    const [selectedToolpath] = useState(() => makeResult(selectedOperation.id, 1))
    const [requestToolpath] = useState(() => () => Promise.resolve(null))
    const model = useSimulationModel({
      project, centerTab: 'simulation', simulationMode: 'selected', simulationDetailCells: 24,
      selectedOperation, selectedToolpath, requestToolpath,
    })
    seen.push(model)
    if (project !== after) setProject(after)
    return null
  }
  renderToStaticMarkup(createElement(Panel))
  const first = seen[0]
  const last = seen.at(-1)
  assert(seen.length > 1 && first.simulationPlaybackInput && last?.simulationPlaybackInput, 'the panel rendered both projects')
  return first.simulationPlaybackInput === last.simulationPlaybackInput
}

store().loadProject(plainProject())
const before = live()
store().setStock({ ...before.stock, color: '#123456' })
const recoloured = live()
assert(simulateAcross(before, recoloured), 'a colour change keeps the simulation')
store().undo()
assert(simulateAcross(recoloured, live()), 'undoing it keeps the simulation')
store().setStock({ ...live().stock, thickness: 25 })
assert(!simulateAcross(before, live()), 'a thickness change simulates again')

// A tool no operation uses is not a simulation input either.
store().loadProject(plainProject())
const beforeImport = live()
const [imported] = store().importTools([{ ...defaultTool('mm'), name: 'Imported', diameter: 1.234 }])
assert(imported && live().tools.length === beforeImport.tools.length + 1, 'fixture: the tool was imported')
const withImport = live()
assert(simulateAcross(beforeImport, withImport), 'importing a tool keeps the simulation')
store().undo()
assert(simulateAcross(withImport, live()), 'undoing the import keeps the simulation')
store().updateTool('t1', { diameter: 5 })
assert(!simulateAcross(beforeImport, live()), "changing the operation's own cutter simulates again")

console.log('stock appearance cache tests passed')
