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

import { deepStrictEqual, equal, match, ok, throws } from 'node:assert/strict'
import { operationToolPresetPatch } from './components/cam/operationFields'
import { BUNDLED_DEFINITIONS } from './engine/gcode/definitions'
import { runPostProcessor } from './engine/gcode/postprocessor'
import { linkedRestSettings } from './engine/operations/operationChains'
import { computeOperationToolpath } from './engine/toolpaths/generateOperation'
import { normalizeToolForProject } from './engine/toolpaths/geometry'
import { defaultOperationForTarget } from './store/helpers/operationDefaults'
import { useProjectStore } from './store/projectStore'
import { projectWithFeatures } from './test/projectFixtures'
import { readCustomToolLibrary, serializeProjectToolLibrary } from './toolLibrary'
import { defaultPlasmaTool } from './toolPolicy'
import { defaultTool, newProject, rectProfile, type Operation, type Project, type ToolPreset } from './types/project'
import { convertLength, convertProjectUnits, convertToolUnits } from './utils/units'

const wood: ToolPreset = { name: 'Wood', feed: 900, plungeFeed: 225, rpm: 16000, stepdown: 3, stepover: 0.45 }
const aluminium: ToolPreset = { name: 'Aluminium', feed: 450, plungeFeed: 105, rpm: 9000, stepdown: 0.4, stepover: 0.25 }
const cutter = { ...defaultTool('mm'), id: 't1', name: '6 mm endmill', diameter: 6, number: 6 }
const tool = { ...cutter, presets: [wood, aluminium] }
const base = newProject('Material presets', 'mm')
base.stock = { ...base.stock, thickness: 12, profile: rectProfile(0, 0, 60, 45) }
base.tools = [tool]
const project = projectWithFeatures(base, [{
  id: 'pocket', name: 'Pocket', kind: 'rect', operation: 'subtract', authoringFace: 'top', folderId: null,
  sketch: { profile: rectProfile(8, 8, 32, 24), origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] },
  stl: null, z_top: 12, z_bottom: 6, visible: true, locked: false,
}])
const pocket = defaultOperationForTarget(project, 'pocket', 'rough', { source: 'features', featureIds: ['pocket'] }, 0)
project.operations = [pocket]
const fields = ({ feed, plungeFeed, rpm, stepdown, stepover }: Operation) =>
  ({ feed, plungeFeed, rpm, stepdown, stepover })
equal(pocket.feed, tool.defaultFeed, 'a tool with presets still seeds a new operation from its defaults')
equal(pocket.stepdown, tool.defaultStepdown)

const store = useProjectStore.getState
store().openProjectFromText(JSON.stringify(project), null)
const selected = () => store().project.operations[0]!
const apply = (preset: ToolPreset) => {
  const { project } = store()
  store().updateOperation(pocket.id, operationToolPresetPatch(selected(), project.tools[0]!, preset, project.meta.units))
}
const { name: _wood, ...woodSettings } = wood
const { name: _aluminium, ...aluminiumSettings } = aluminium
const historySize = store().history.past.length
apply(wood)
deepStrictEqual(fields(selected()), woodSettings)
equal(selected().toolRef, 't1')
equal(store().project.stock.material, base.stock.material)
equal(store().history.past.length, historySize + 1)
store().undo()
deepStrictEqual(fields(selected()), fields(pocket))
apply(wood)
const updatedWood = { ...wood, feed: 760, stepdown: 2 }
store().updateTool('t1', { presets: [updatedWood, aluminium] })
deepStrictEqual(fields(selected()), woodSettings, 'editing source settings leaves the operation snapshot intact')
apply(updatedWood)
equal(selected().feed, updatedWood.feed)
equal(selected().stepdown, 2)
store().updateOperation(pocket.id, { stepdown: 1.5 })
equal(selected().stepdown, 1.5, 'ordinary edits remain available after applying a preset')
store().openProjectFromText(store().saveProject(), null)
equal(selected().stepdown, 1.5)
deepStrictEqual(store().project.tools[0]?.presets, [updatedWood, aluminium])

const imperialProject = convertProjectUnits(store().project, 'inch')
equal(imperialProject.tools[0]?.units, 'mm', 'project conversion keeps intrinsic tool units')
const patch = operationToolPresetPatch(imperialProject.operations[0]!, tool, aluminium, 'inch')
deepStrictEqual(patch, {
  feed: convertLength(aluminium.feed, 'mm', 'inch'),
  plungeFeed: convertLength(aluminium.plungeFeed, 'mm', 'inch'),
  rpm: aluminium.rpm,
  stepdown: convertLength(aluminium.stepdown, 'mm', 'inch'),
  stepover: aluminium.stepover,
})
const inchCutter = convertToolUnits(tool, 'inch')
equal(inchCutter.number, tool.number)
const drill = { ...pocket, kind: 'drilling' as const }
ok(!('stepover' in operationToolPresetPatch(drill, tool, wood, 'mm')))
const linked = { ...pocket, id: 'rest', chainLink: { role: 'rest' as const, rootId: pocket.id } }
const editedPass = { ...linked, ...operationToolPresetPatch(linked, tool, aluminium, 'mm') }
deepStrictEqual(fields(linkedRestSettings(pocket, editedPass)), aluminiumSettings)

for (const definition of [tool, inchCutter]) {
  const library = readCustomToolLibrary(serializeProjectToolLibrary('Shop cutters', [definition]))
  deepStrictEqual(library.tools[0]?.presets, definition.presets)
  const legacy = readCustomToolLibrary(serializeProjectToolLibrary('Shop cutters', [cutter]))
  ok(!Object.hasOwn(legacy.tools[0]!, 'presets'))
  const sameProject = { ...imperialProject, tools: [definition] }
  store().openProjectFromText(JSON.stringify(sameProject), null)
  store().openProjectFromText(store().saveProject(), null)
  deepStrictEqual(store().project.tools[0]?.presets, definition.presets)
}

store().openProjectFromText(JSON.stringify({ ...project, tools: [tool] }), null)
equal(store().importTools([{ ...tool, presets: [{ ...wood }, { ...aluminium }] }]).length, 0)
equal(store().importTools([{ ...tool, presets: [updatedWood, aluminium] }]).length, 1)
equal(selected().toolRef, 't1')
deepStrictEqual(store().project.tools[0]?.presets, [wood, aluminium])
const beforeInvalid = store().project
store().updateTool('t1', { presets: [{ ...wood, stepdown: 0 }] })
equal(store().project, beforeInvalid)
const libraryRow = readCustomToolLibrary(serializeProjectToolLibrary('Shop cutters', [tool])).tools[0]!
for (const [presets, field] of [
  [[{ ...wood, feed: 0 }], 'presets[0].feed'],
  [[{ ...wood, rpm: 1000.5 }], 'presets[0].rpm'],
  [[{ ...wood, stepover: 1.1 }], 'presets[0].stepover'],
  [[{ ...wood, name: ' ' }], 'presets[0].name'],
  [[wood, { ...wood, name: 'wood' }], 'presets[1].name'],
  [[{ ...wood, diameter: 6 }], 'presets[0].diameter'],
  [true, 'presets'],
] as const) {
  throws(() => readCustomToolLibrary(JSON.stringify({ name: 'Shop', version: '1', tools: [{ ...libraryRow, presets }] })),
    { reason: 'field', row: 1, field })
  throws(() => store().openProjectFromText(JSON.stringify({ ...project, tools: [{ ...tool, presets }] }), null),
    /Invalid tool preset field/)
}
const torch = { ...defaultPlasmaTool('mm'), id: 'torch', name: 'Torch' }
throws(() => serializeProjectToolLibrary('Torch', [{ ...torch, presets: [wood] }]), { reason: 'field', field: 'presets' })
deepStrictEqual(operationToolPresetPatch(pocket, torch, wood, 'mm'), {})

store().openProjectFromText(JSON.stringify(project), null)
function generateAndPost(preset: ToolPreset) {
  apply(preset)
  const operation = selected()
  const project: Project = store().project
  const generated = computeOperationToolpath(project, operation)
  ok(generated && generated.result.moves.length > 0, 'the actual pocket generator should cut')
  const cutDepths = new Set(generated.result.moves.filter((move) => move.kind === 'cut').map((move) => move.to.z))
  const definition = BUNDLED_DEFINITIONS.find((entry) => entry.id === 'grbl')!
  const output = runPostProcessor({
    project, definition,
    operations: [{ operation, tool: normalizeToolForProject(tool, project), toolpath: generated.result }],
    options: { emitToolChanges: true, emitCoolant: false },
  })
  match(output.gcode, new RegExp(`\\bS${preset.rpm}(?:\\.0+)?\\b`))
  match(output.gcode, new RegExp(`\\bF${preset.feed}(?:\\.0+)?\\b`))
  match(output.gcode, new RegExp(`\\bF${preset.plungeFeed}(?:\\.0+)?\\b`))
  return cutDepths
}
const woodDepths = generateAndPost(wood)
const aluminiumDepths = generateAndPost(aluminium)
ok(woodDepths.has(9))
ok([...aluminiumDepths].some((depth) => Math.abs(depth - 11.6) < 1e-8))
ok(aluminiumDepths.size > woodDepths.size, 'the shallower stepdown creates more cutting levels')
console.log('tool preset validation, persistence, application and postprocessing passed')
