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
import { listExportOperationOptions } from '../../components/export/exportOperationSelection'
import { normalizeProject } from '../../store/helpers/projectFormat'
import { useProjectStore } from '../../store/projectStore'
import { withBottomSetup } from '../../test/projectFixtures'
import { defaultTool, newProject, type Operation, type Project } from '../../types/project'
import { convertToolUnits } from '../../utils/units'
import { normalizeToolForProject } from '../toolpaths/geometry'
import { warningSeverity } from '../toolpaths/warningCodes'
import { BUNDLED_DEFINITIONS } from './definitions'
import { runPostProcessor } from './postprocessor'
import { planSetupPrograms } from './setupPrograms'
import { validateMachineDefinition, type MachineDefinition } from './types'

const mach3 = BUNDLED_DEFINITIONS.find((definition) => definition.id === 'mach3')!
const machStyle = validateMachineDefinition({
  ...mach3,
  program: { ...mach3.program, lineNumbers: false },
  toolChange: { ...mach3.toolChange!, commands: ['M5', 'T{toolNumber}M6', 'G43 H{toolNumber}'] },
})
const shopBot = BUNDLED_DEFINITIONS.find((definition) => definition.id === 'shopbot')!

function operation(id: string, toolRef: string): Operation {
  return {
    id, name: id, toolRef,
    kind: 'pocket', pass: 'rough', enabled: true, showToolpath: true, debugToolpath: false,
    target: { source: 'stock' }, stepdown: 1, stepover: 0.4, feed: 600, plungeFeed: 180, rpm: 12000,
    pocketPattern: 'offset', pocketAngle: 0, stockToLeaveRadial: 0, stockToLeaveAxial: 0,
    finishWalls: true, finishFloor: true, carveDepth: 1, maxCarveDepth: 1,
  }
}

function post(
  project: Project, ids: readonly string[], definition: MachineDefinition = machStyle, emitToolChanges = true,
) {
  return runPostProcessor({
    project,
    definition,
    operations: ids.map((id) => {
      const operation = project.operations.find((candidate) => candidate.id === id)!
      const tool = project.tools.find((candidate) => candidate.id === operation.toolRef)!
      return {
        operation,
        tool: normalizeToolForProject(tool, project),
        toolpath: { operationId: id, warnings: [], bounds: null, moves: [
          { kind: 'cut', from: { x: 4, y: 5, z: 3 }, to: { x: 12, y: 2, z: 2 } },
        ] },
      }
    }),
    options: { emitToolChanges, emitCoolant: false },
  })
}

function toolWords(program: string): string[] {
  return program.split('\n').filter((line) => /^T\d+M6$|^G43 H\d+$/.test(line))
}

const project = newProject('Sparse tools', 'mm')
project.tools = [
  { ...defaultTool('mm'), name: 'Rough cutter', number: 6 },
  { ...defaultTool('mm', 2), name: 'Finish cutter', number: 20 },
  { ...defaultTool('mm', 3), name: 'Alternative finish', number: 20 },
]
project.operations = [operation('Rough', 't1'), operation('Rough again', 't1'), operation('Finish', 't2')]
const ids = project.operations.map(({ id }) => id)
const expected = ['T6M6', 'G43 H6', 'T20M6', 'G43 H20']

const sparse = post(project, ids)
ok(sparse.gcode, JSON.stringify(sparse.warnings))
deepStrictEqual(toolWords(sparse.gcode), expected, sparse.gcode)
const reordered = { ...project, tools: [...project.tools].reverse() }
deepStrictEqual(toolWords(post(reordered, ids).gcode), expected)
const sbp = post(reordered, ids, shopBot).gcode
match(sbp, /^&Tool\s*=\s*6$/m)
match(sbp, /^&Tool\s*=\s*20$/m)

const legacy = {
  ...project,
  tools: project.tools.map(({ number: _number, ...tool }) => tool),
}
deepStrictEqual(toolWords(post(legacy, ids).gcode), ['T1M6', 'G43 H1', 'T2M6', 'G43 H2'])
const mixed = {
  ...project,
  tools: [
    { ...project.tools[0]!, number: 2 },
    { ...project.tools[1]!, number: undefined },
    project.tools[2]!,
  ],
}
const explicitCollision = { ...mixed, tools: mixed.tools.map((tool) => ({ ...tool, number: 2 })) }
for (const collision of [mixed, explicitCollision]) {
  for (const definition of [machStyle, shopBot]) {
    for (const emitChanges of [true, false]) {
      const { gcode, warnings } = post(collision, ids, definition, emitChanges)
      equal(gcode, '')
      deepStrictEqual(warnings, [{
        code: 'postToolNumberCollision', params: { number: 2, first: 'Rough cutter', second: 'Finish cutter' },
      }])
      equal(warningSeverity(warnings[0]!.code), 'error')
    }
  }
  deepStrictEqual(toolWords(post(collision, ['Finish']).gcode), ['T2M6', 'G43 H2'])
  const split = withBottomSetup(collision, { operationIds: ['Finish'] })
  const programs = planSetupPrograms(split, ids)
  equal(programs.length, 2)
  for (const { operationIds } of programs) {
    deepStrictEqual(toolWords(post(split, operationIds).gcode), ['T2M6', 'G43 H2'])
  }
}

const store = useProjectStore.getState
const savedProject = { ...reordered, operations: [
  ...reordered.operations,
  { ...operation('Disabled automatic', 't4'), enabled: false },
  { ...operation('Disabled unassigned', 't4'), enabled: false, toolRef: null },
], tools: [...reordered.tools, defaultTool('mm', 4)] }
store().openProjectFromText(JSON.stringify(savedProject), null)
const saved = store().saveProject()
const rawSaved = JSON.parse(saved)
ok(rawSaved.operations.every(({ enabled, toolRef }: Operation) => !enabled && toolRef === null))
// Older readers normalize the saved view without restoring numbered tool states.
equal(listExportOperationOptions(normalizeProject(rawSaved)).filter(({ exportable }) => exportable).length, 0)
store().openProjectFromText(saved, null)
deepStrictEqual(store().project.operations.map(({ toolRef, enabled }) => [toolRef, enabled]),
  savedProject.operations.map(({ toolRef, enabled }) => [toolRef, enabled]))
deepStrictEqual(toolWords(post(store().project, ids).gcode), expected)
equal(convertToolUnits(store().project.tools[0]!, 'inch').number, 20)

for (const invalid of [0, -2, 2.5, Number.MAX_SAFE_INTEGER + 1, '6', null]) {
  rawSaved.tools[0].number = invalid
  throws(() => store().openProjectFromText(JSON.stringify(rawSaved), null), /Invalid T-number/)
}
store().openProjectFromText(JSON.stringify(legacy), null)
const legacySave = JSON.parse(store().saveProject())
ok(legacySave.operations.every((row: Operation) => row.enabled && row.toolRef !== null && !('numberedToolState' in row)))
const cutter = legacy.tools[0]!
deepStrictEqual(store().importTools([{ ...cutter, number: 6 }, { ...cutter, number: 20 }]).length, 2)
equal(store().importTools([{ ...cutter, number: 6 }]).length, 0)

// Use the saved shape that shipped with Flat-bottom V-carve. Its clearance
// and required V-bit pass both carried their tool refs outside the legacy view.
const flatBottom = {
  ...legacy,
  tools: [legacy.tools[0]!, { ...legacy.tools[1]!, type: 'v_bit', vBitAngle: 60 }],
  operations: [
    {
      ...legacy.operations[0]!, flatBottomVCarve: { excludedWallIds: ['inside-wall'] },
      toolRef: null, enabled: false, linkedPassToolRef: 't1', flatBottomVCarveEnabled: true,
    },
    {
      ...legacy.operations[2]!, kind: 'v_carve_medial', pass: 'finish',
      chainLink: { rootId: legacy.operations[0]!.id, role: 'required' },
      toolRef: null, enabled: false, linkedPassToolRef: 't2',
    },
  ],
}
const toolAssignments = () => store().project.operations.map(({ toolRef, enabled }) => [toolRef, enabled])
store().openProjectFromText(JSON.stringify(flatBottom), null)
deepStrictEqual(toolAssignments(), [['t1', true], ['t2', true]])
const unnumberedFlatBottomSave = JSON.parse(store().saveProject())
equal(unnumberedFlatBottomSave.operations[0].linkedPassToolRef, 't1')
equal(unnumberedFlatBottomSave.operations[0].flatBottomVCarveEnabled, true)
equal(unnumberedFlatBottomSave.operations[1].linkedPassToolRef, 't2')

store().updateTool('t1', { number: 6 })
store().updateTool('t2', { number: 20 })
const numberedFlatBottomSave = store().saveProject()
const olderFlatBottomView = JSON.parse(numberedFlatBottomSave)
for (const operation of olderFlatBottomView.operations) {
  equal(operation.toolRef, null)
  equal(operation.enabled, false)
  ok(!('linkedPassToolRef' in operation) && !('flatBottomVCarveEnabled' in operation))
}
store().openProjectFromText(numberedFlatBottomSave, null)
deepStrictEqual(toolAssignments(), [['t1', true], ['t2', true]])
deepStrictEqual(store().project.tools.map(({ number }) => number), [6, 20])
deepStrictEqual(store().project.operations[0]?.flatBottomVCarve, { excludedWallIds: ['inside-wall'] })
deepStrictEqual(store().project.operations[1]?.chainLink, flatBottom.operations[1]?.chainLink)

console.log('program tool-number tests passed')
