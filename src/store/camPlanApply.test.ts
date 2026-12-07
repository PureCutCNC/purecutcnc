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

import { deepEqual, notDeepEqual } from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { computeOperationToolpath } from '../engine/toolpaths/generateOperation'
import { choosePocketFinish, toggleLinkedPocket } from '../engine/operations/camPlan/linkedPocket'
import { createCamPlan } from '../engine/operations/camPlan'
import { projectWithFeatures } from '../test/projectFixtures'
import { newProject, rectProfile, type Project, type SketchFeature, type Tool } from '../types/project'
import { useProjectStore } from './projectStore'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

function flatTool(id: string, diameter: number): Tool {
  return {
    id,
    name: id,
    units: 'inch',
    type: 'flat_endmill',
    diameter,
    vBitAngle: null,
    flutes: 2,
    material: 'carbide',
    defaultRpm: 18000,
    defaultFeed: 40,
    defaultPlungeFeed: 12,
    defaultStepdown: 0.1,
    defaultStepover: 0.4,
    maxCutDepth: 1,
  }
}

const outer: SketchFeature = {
  id: 'outer',
  name: 'Outer part',
  kind: 'rect',
  folderId: null,
  sketch: { profile: rectProfile(0, 0, 2, 2), origin: { x: 0, y: 0 }, orientationAngle: 0, dimensions: [], constraints: [] },
  operation: 'add',
  z_top: 1,
  z_bottom: 0,
  visible: true,
  locked: false,
}

const base = newProject('CAM plan store', 'inch')
base.stock.thickness = 1
const project = projectWithFeatures({ ...base, tools: [flatTool('quarter', 0.25), flatTool('eighth', 0.125)] }, [outer])
useProjectStore.setState({ project, history: { past: [], future: [], transactionStart: null }, dirty: false })

const plan = createCamPlan(project, [])
const proposedTabCount = plan.sharedTabs.reduce((count, group) => count + group.tabs.length, 0)
assert(plan.sharedTabs.length === 1, 'rough and finish outside routes share one tab setup')
const result = useProjectStore.getState().applyCamPlan(plan)
assert(result.ok, 'store applies the plan')
const applied = useProjectStore.getState()
assert(applied.history.past.length === 1, 'the whole plan creates one history snapshot')
assert(applied.project.tabs.length === proposedTabCount, 'shared tabs are materialized once, not once per operation')
assert(applied.project.operations.length === plan.operations.filter((draft) => draft.enabled).length, 'all enabled operations are created')

applied.undo()
assert(JSON.stringify(useProjectStore.getState().project) === JSON.stringify(project), 'one undo restores the exact source project')

const planWithoutEdges = {
  ...plan,
  operations: plan.operations.map((draft) => (
    draft.operation.kind === 'edge_route_inside' || draft.operation.kind === 'edge_route_outside'
      ? { ...draft, enabled: false }
      : draft
  )),
}
const noEdgesResult = useProjectStore.getState().applyCamPlan(planWithoutEdges)
assert(noEdgesResult.ok, 'a plan with excluded edge operations still applies')
assert(useProjectStore.getState().project.tabs.length === 0, 'shared tabs are omitted when every related edge operation is excluded')

const chainProject: Project = JSON.parse(readFileSync(new URL('../test/camPlanChains.camj', import.meta.url), 'utf8'))
const store = useProjectStore.getState()
useProjectStore.setState({ project: chainProject, history: { past: [], future: [], transactionStart: null }, dirty: false })
const pocketPlan = createCamPlan(chainProject, [])
const [pocketRoot, firstRest, secondRest, pocketFinish] = pocketPlan.operations
deepEqual(pocketPlan.operations.map(({ operation, chain }) => [operation.toolRef, chain?.role]), [
  ['cutter-6', undefined], ['cutter-3', 'rest'], ['cutter-1.5', 'rest'], ['cutter-6', undefined],
])
assert(!pocketPlan.operations.some(({ operation }) => operation.flatBottomVCarve), 'Flat-bottom V-carve is opt-in')
assert(pocketFinish.operation.pass === 'finish', 'standalone Pocket Finish follows the linked roughing passes')
assert(firstRest.chain?.rootKey === pocketRoot.key && secondRest.chain?.rootKey === pocketRoot.key, 'both passes belong to the same root')
const excluded = toggleLinkedPocket(chainProject, pocketPlan, firstRest.key, false)
assert(!excluded.operations.find(({ key }) => key === firstRest.key)?.enabled, 'the first Rest can be excluded')
assert(excluded.operations.find(({ key }) => key === secondRest.key)?.operation.toolRef === 'cutter-1.5', 'the later Rest recalculates from the enabled prefix')

const interrupted = { ...pocketPlan, operations: [pocketRoot, firstRest, pocketFinish, secondRest] }
assert(!store.applyCamPlan(interrupted).ok, 'apply rejects a plan that splits a linked chain')
assert(useProjectStore.getState().project === chainProject, 'a rejected apply did not modify the project')
const appliedPocket = store.applyCamPlan(pocketPlan)
assert(appliedPocket.ok, 'linked Pocket applies')
const storedPocket = useProjectStore.getState().project
const rootId = storedPocket.operations[0].id
deepEqual(storedPocket.operations.map(({ toolRef, chainLink }) => [toolRef, chainLink?.rootId, chainLink?.role]), [
  ['cutter-6', undefined, undefined], ['cutter-3', rootId, 'rest'], ['cutter-1.5', rootId, 'rest'], ['cutter-6', undefined, undefined],
])
deepEqual(storedPocket.features, chainProject.features, 'linked Regions are derived by the generator')
const finePath = computeOperationToolpath(storedPocket, storedPocket.operations[2])?.result
assert(finePath?.generatedRestRegions?.length, 'the fine pass derives its Regions at cutting depths')
assert(finePath.moves.some(({ kind, to }) => kind === 'cut' && to.x > 60), 'the fine pass reaches the narrow branch')
assert(useProjectStore.getState().history.past.length === 1, 'all passes share an undo step')
store.undo()
assert(JSON.stringify(useProjectStore.getState().project) === JSON.stringify(chainProject), 'one undo restores the exact saved project')

const flatPlan = choosePocketFinish(chainProject, pocketPlan, pocketRoot.key, true)
deepEqual(flatPlan.operations.map(({ chain, operation }) => [chain?.role, operation.toolRef]), [
  [undefined, 'cutter-6'], ['rest', 'cutter-3'], ['rest', 'cutter-1.5'], ['required', 'vbit'],
])
assert(flatPlan.operations.every(({ hardError }) => !hardError), 'the flat-bottom preview validates with these tools')
assert(store.applyCamPlan(flatPlan).ok, 'the opted-in Flat-bottom V-carve applies')
const before = useProjectStore.getState().project
const [, middle, fine, finish] = before.operations
const restBefore = computeOperationToolpath(before, fine)?.result
const finishBefore = computeOperationToolpath(before, finish)?.result
assert(restBefore?.generatedRestRegions?.length && finishBefore?.moves.some(({ kind }) => kind === 'cut'), 'the applied chain generates Rest and finish motion')
store.updateOperation(middle.id, { toolRef: 'cutter-2.5' })
const after = useProjectStore.getState().project
deepEqual(after.operations.map(({ toolRef }) => toolRef), ['cutter-6', 'cutter-2.5', 'cutter-1.5', 'vbit'])
assert(after.operations.at(-1)?.id === finish.id && after.operations.at(-1)?.chainLink?.role === 'required', 'the V-bit finish stays last after editing clearance')
const restAfter = computeOperationToolpath(after, after.operations[2])?.result
const finishAfter = computeOperationToolpath(after, after.operations[3])?.result
assert(restAfter?.generatedRestRegions?.length && finishAfter?.moves.some(({ kind }) => kind === 'cut'), 'the edited chain still generates downstream')
notDeepEqual(restAfter.generatedRestRegions, restBefore.generatedRestRegions, 'Rest Regions now subtract the edited cutter sweep')

console.log('CAM plan store tests passed')
