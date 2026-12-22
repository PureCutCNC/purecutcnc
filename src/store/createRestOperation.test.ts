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
 * Tests for rest operation creation behavior.
 *
 * Run with: npx tsx src/store/createRestOperation.test.ts
 */

import { useProjectStore } from './projectStore'
import {
  newProject,
  polygonProfile,
  rectProfile,
  type FeatureFolder,
  type Operation,
  type Project,
  type SketchFeature,
} from '../types/project'
import { projectWithFeatures } from '../test/projectFixtures'
import { decodeProjectFormat } from './helpers/projectFormat'
import { mergeCamjFolders } from '../import/camj'
import { operationChainPrefix } from '../engine/operations/operationChains'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

function makeFeature(
  id: string,
  name: string,
  operation: SketchFeature['operation'],
  profile = rectProfile(0, 0, 10, 5),
): SketchFeature {
  return {
    id,
    name,
    kind: 'polygon',
    folderId: null,
    sketch: {
      profile,
      origin: { x: 0, y: 0 },
      orientationAngle: 90,
      dimensions: [],
      constraints: [],
    },
    operation,
    z_top: 5,
    z_bottom: 0,
    visible: true,
    locked: false,
  }
}

function makeProject(): { project: Project; operation: Operation; machiningId: string; regionIds: string[] } {
  const machiningId = 'f-machining'
  const regionIds = ['f-region-a', 'f-region-b']
  const machiningFeature = makeFeature(machiningId, 'Machining Feature', 'subtract')
  const regionA = makeFeature(
    regionIds[0],
    'Region A',
    'region',
    polygonProfile([
      { x: 0, y: 0 },
      { x: 8, y: 0 },
      { x: 8, y: 8 },
      { x: 0, y: 8 },
    ]),
  )
  const regionB = makeFeature(
    regionIds[1],
    'Region B',
    'region',
    polygonProfile([
      { x: 10, y: 0 },
      { x: 16, y: 0 },
      { x: 16, y: 6 },
      { x: 10, y: 6 },
    ]),
  )

  const operation: Operation = {
    id: 'op-source',
    name: 'Edge route inside',
    kind: 'edge_route_inside',
    pass: 'rough',
    enabled: true,
    showToolpath: true,
    debugToolpath: false,
    target: {
      source: 'features',
      featureIds: [machiningId, ...regionIds],
    },
    toolRef: 't1',
    stepdown: 1,
    stepover: 0.5,
    feed: 100,
    plungeFeed: 50,
    rpm: 12000,
    pocketPattern: 'offset',
    pocketAngle: 0,
    stockToLeaveRadial: 0,
    stockToLeaveAxial: 0,
    finishWalls: true,
    finishFloor: true,
    carveDepth: 1,
    maxCarveDepth: 1,
    cutDirection: 'conventional',
    machiningOrder: 'feature_first',
  }

  const project = projectWithFeatures({
    ...newProject('Edge rest test'),
    tools: [
      {
        id: 't1',
        name: 'Tool 1',
        units: 'mm' as const,
        type: 'flat_endmill' as const,
        diameter: 6,
        vBitAngle: null,
        flutes: 2,
        material: 'carbide' as const,
        defaultRpm: 12000,
        defaultFeed: 100,
        defaultPlungeFeed: 50,
        defaultStepdown: 1,
        defaultStepover: 0.5,
        maxCutDepth: 0,
      },
    ],
    featureFolders: [] as FeatureFolder[],
    featureTree: [
      { type: 'feature', featureId: machiningId },
      { type: 'feature', featureId: regionIds[0] },
      { type: 'feature', featureId: regionIds[1] },
    ],
    operations: [operation],
  }, [machiningFeature, regionA, regionB])

  return { project, operation, machiningId, regionIds }
}

function testLinkedRestLifecycle(): void {
  const { project, operation, regionIds } = makeProject()
  const unrelated = { ...operation, id: 'unrelated', name: 'Standalone Rest' }
  useProjectStore.setState({
    project: { ...project, operations: [operation, unrelated] },
    history: { past: [], future: [], transactionStart: null },
  })
  const store = useProjectStore.getState()
  const first = store.createRestOperation(operation.id)
  assert(first.operationId !== null, 'a Rest pass was created')
  const second = store.createRestOperation(first.operationId)
  assert(second.operationId !== null, 'another Rest pass can be appended from the first')
  const firstId = first.operationId
  const secondId = second.operationId
  const before = useProjectStore.getState().project
  assert(before.operations.map((pass) => pass.id).join() === [operation.id, firstId, secondId, unrelated.id].join(), 'chain stays contiguous')
  assert(before.operations[1].toolRef === null && before.operations[1].chainLink?.rootId === operation.id, 'new pass requires its own tool')
  assert(before.features.length === project.features.length && before.featureFolders.length === project.featureFolders.length, 'generated Regions stay out of the sketch')
  assert(before.features.filter((feature) => regionIds.includes(feature.id)).length === 2, 'manual Regions stay in place')
  store.updateOperation(secondId, { toolRef: 't1' })

  const saved = store.saveProject()
  const wire = JSON.parse(saved) as Project
  assert(wire.operations[2].toolRef === null && !wire.operations[2].enabled, 'older readers see no enabled cutter for a linked pass')
  const reopened = decodeProjectFormat(wire).project
  assert(reopened.operations[2].chainLink?.rootId === operation.id, 'chain survives save and reopen')
  assert(reopened.operations[2].toolRef === 't1' && reopened.operations[2].enabled, 'assigned tools and enablement survive save and reopen')
  assert(!reopened.operations[3].chainLink, 'existing standalone Rest stays standalone')

  const folderId = 'fixture-folder'
  const source: Project = {
    ...reopened,
    featureFolders: [{ id: folderId, name: 'Fixture', collapsed: false }],
    featureTree: [{ type: 'folder', folderId }],
    features: reopened.features.map((feature) => ({ ...feature, folderId })),
  }
  const imported = mergeCamjFolders({
    sourceProject: source,
    currentProject: newProject('Import destination', source.meta.units),
    selectedFolderIds: [folderId],
  }).project
  const [importedRoot, importedFirst, importedSecond] = imported.operations
  assert(importedRoot?.id !== operation.id && importedFirst?.chainLink?.rootId === importedRoot?.id
    && importedSecond?.chainLink?.rootId === importedRoot?.id, 'whole-chain import remaps the root ID')

  const duplicateId = store.duplicateOperation(operation.id)
  assert(duplicateId !== null, 'duplicate the root and its passes')
  const duplicates = useProjectStore.getState().project.operations.slice(-3)
  assert(duplicates[0].id === duplicateId && duplicates.slice(1).every((pass) => pass.chainLink?.rootId === duplicateId), 'duplicated passes refer to the duplicate root')
  store.undo()

  store.reorderOperations([unrelated.id, operation.id])
  const ordered = useProjectStore.getState().project.operations
  assert(ordered.map((pass) => pass.id).join() === [unrelated.id, operation.id, firstId, secondId].join(), 'reordering moves the whole chain')
  store.updateOperation(operation.id, { enabled: false })
  assert(useProjectStore.getState().project.operations.slice(1).every((pass) => !pass.enabled), 'root toggle disables every pass')
  store.updateOperation(operation.id, { enabled: true })

  store.deleteOperation(firstId)
  const shortened = useProjectStore.getState().project
  assert(operationChainPrefix(shortened.operations, shortened.operations[2])?.length === 1, 'later pass depends directly on root after middle removal')
  store.deleteOperation(operation.id)
  assert(useProjectStore.getState().project.operations.length === 1, 'delete removes the remaining child with the root')
  store.undo()
  assert(useProjectStore.getState().project.operations.length === 3, 'one undo restores root and child')
}

function testTrochoidalEdgeRestIsRejectedWithoutMutation(): void {
  console.log('Testing trochoidal edge rest operation is rejected...')
  const { project, operation } = makeProject()
  const trochoidalOperation: Operation = { ...operation, edgeStrategy: 'trochoidal' }
  useProjectStore.setState({
    project: { ...project, operations: [trochoidalOperation] },
    history: { past: [], future: [], transactionStart: null },
  })

  const before = useProjectStore.getState().project
  const result = useProjectStore.getState().createRestOperation(trochoidalOperation.id)

  assert(result.operationId === null, 'trochoidal edge rest creation should not create an operation')
  assert(result.regionIds.length === 0, 'trochoidal edge rest creation should not create regions')
  assert(result.warnings.length === 1 && result.warnings[0].code === 'restTrochoidalUnsupported', 'trochoidal edge rest creation should explain why it is unavailable')
  assert(useProjectStore.getState().project === before, 'trochoidal edge rest rejection must not mutate the project')
  assert(useProjectStore.getState().history.past.length === 0, 'trochoidal edge rest rejection must not add history')
}

function testRoughSurfaceLinkedRestChains(): void {
  console.log('Testing linked rough_surface rest creation and tool policy...')
  const { project } = makeProject()
  const model: SketchFeature = {
    ...makeFeature('model-1', 'Relief Model', 'model'),
    kind: 'stl',
  }
  const taperedTool = {
    ...project.tools[0],
    id: 't-taper',
    name: 'Tapered Ball',
    type: 'tapered_ball_endmill' as const,
    diameter: 6.35,
    tipRadius: 0.79375,
    taperAngle: 5,
    cuttingLength: 15,
  }
  const roughRoot: Operation = {
    ...project.operations[0],
    id: 'op-rough-3d',
    name: 'Rough 3D',
    kind: 'rough_surface',
    pass: 'rough',
    target: { source: 'features', featureIds: ['model-1'] },
    stockToLeaveAxial: 0.3,
    stockToLeaveRadial: 0.25,
    stepdown: 4,
  }
  const baseProject = projectWithFeatures({
    ...project,
    tools: [...project.tools, taperedTool],
    operations: [roughRoot],
  }, [model])
  useProjectStore.setState({
    project: baseProject,
    history: { past: [], future: [], transactionStart: null },
  })
  const store = useProjectStore.getState()

  // Unchained rough_surface rejects tapered_ball_endmill.
  store.updateOperation(roughRoot.id, { toolRef: taperedTool.id })
  assert(useProjectStore.getState().project.operations[0].toolRef === 't1', 'unchained rough_surface rejects tapered_ball_endmill')

  // Linked rough rest preserves allowances and starts unassigned.
  const r1 = store.createRestOperation(roughRoot.id)
  assert(r1.operationId !== null, 'linked rough rest pass created')
  const r1Op = useProjectStore.getState().project.operations.find((op) => op.id === r1.operationId)!
  assert(r1Op.kind === 'rough_surface' && r1Op.pass === 'rough', 'rough rest keeps rough kind/pass')
  assert(r1Op.stockToLeaveAxial === 0.3 && r1Op.stockToLeaveRadial === 0.25, 'rough rest preserves axial/radial leave')
  assert(r1Op.toolRef === null, 'rough rest starts with unassigned tool')
  assert(r1Op.chainLink?.rootId === roughRoot.id && r1Op.chainLink.role === 'rest', 'rough rest links to rough root')

  // Linked rough rest accepts tapered_ball_endmill.
  store.updateOperation(r1Op.id, { toolRef: taperedTool.id, stockToLeaveAxial: 0.2, stockToLeaveRadial: 0.15 })
  const r1Updated = useProjectStore.getState().project.operations.find((op) => op.id === r1Op.id)!
  assert(r1Updated.toolRef === taperedTool.id, 'linked rough rest accepts tapered_ball_endmill')

  // Second rough rest copies allowance from the preceding rough rest pass.
  const r2 = store.createRestOperation(r1Op.id)
  assert(r2.operationId !== null, 'second rough rest created')
  const ops = useProjectStore.getState().project.operations
  assert(ops.map((op) => op.id).join(',') === [roughRoot.id, r1.operationId, r2.operationId].join(','), 'rough rest chain stays ordered')
  const r2Op = ops[2]
  assert(r2Op.stockToLeaveAxial === 0.2 && r2Op.stockToLeaveRadial === 0.15, 'second rough rest preserves last pass allowance')
  assert(ops.every((op) => op.id === roughRoot.id || operationChainPrefix(ops, op) !== null), 'chain prefix valid for every rough rest')

  // Reject createRestOperation on finish_surface in #1478.
  const finishRoot: Operation = {
    ...roughRoot,
    id: 'op-finish-root',
    name: 'Finish Root',
    kind: 'finish_surface',
    pass: 'finish',
  }
  useProjectStore.setState({
    project: { ...baseProject, operations: [finishRoot] },
    history: { past: [], future: [], transactionStart: null },
  })
  const rejected = useProjectStore.getState().createRestOperation(finishRoot.id)
  assert(rejected.operationId === null && rejected.warnings[0]?.code === 'restOnlyPocketEdgeTargets', 'finish_surface rest creation rejected in #1478')
}

testLinkedRestLifecycle()
testTrochoidalEdgeRestIsRejectedWithoutMutation()
testRoughSurfaceLinkedRestChains()

console.log('createRestOperation tests passed')
