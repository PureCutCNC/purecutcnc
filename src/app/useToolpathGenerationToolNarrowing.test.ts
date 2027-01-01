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
 * S5 Part B tests for useToolpathGeneration (issue #518): narrowing the tools
 * gate from whole-array identity to the operation's own tool. Kept in their
 * own file because `useToolpathGeneration.test.ts` sits at the `src/app`
 * max-lines ratchet (eslint.config.js), and the repo rule is to split rather
 * than bump the cap.
 * Run with: npx tsx src/app/useToolpathGenerationToolNarrowing.test.ts
 */

import { type ToolpathResult } from '../engine/toolpaths'
import type { Operation, Project, SketchFeature, Tool } from '../types/project'
import { defaultTool, newProject, rectProfile } from '../types/project'
import { projectWithFeatures } from '../test/projectFixtures'
import { flatBottomVerificationProject } from '../test/flatBottomVerificationFixture'
import { useProjectStore } from '../store/projectStore'
import {
  buildDisplayToolpathMap,
  buildToolpathCacheEntry,
  isCacheHit,
} from './useToolpathGeneration'
import { createToolpathGenerationService } from './toolpathGeneration/service'
import type { GenerationExecutor } from './toolpathGeneration/executor'
import type { GenerationOutcome } from './toolpathGeneration/types'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

function makeOperation(overrides: Partial<Operation> = {}): Operation {
  const target = { source: 'features', featureIds: ['f1'] } satisfies Operation['target']
  return {
    id: 'op-1',
    name: 'Operation 1',
    kind: 'pocket',
    pass: 'rough',
    enabled: true,
    showToolpath: true,
    debugToolpath: false,
    target,
    toolRef: 't1',
    stepdown: 2,
    stepover: 0.4,
    feed: 800,
    plungeFeed: 300,
    rpm: 18000,
    pocketPattern: 'offset',
    pocketAngle: 0,
    roundOutsideCorners: false,
    stockToLeaveRadial: 0,
    stockToLeaveAxial: 0,
    finishWalls: true,
    finishFloor: true,
    carveDepth: 1,
    maxCarveDepth: 2,
    cutDirection: 'conventional',
    machiningOrder: 'level_first',
    drillType: 'simple',
    peckDepth: 0.5,
    dwellTime: 0.1,
    retractHeight: 3,
    debugShowRejectedCorners: false,
    waterlineAdaptiveRefinement: false,
    waterlineMicroStepover: 0.02,
    waterlineRefinementThreshold: 0.01,
    waterlineMaxRingsPerBand: 4,
    waterlineTipStepdown: 0.05,
    arcFittingEnabled: true,
    ...overrides,
  }
}

function draftFeature(id: string, overrides: Partial<SketchFeature> = {}): SketchFeature {
  return {
    id,
    name: id,
    kind: 'rect',
    folderId: null,
    sketch: {
      profile: rectProfile(0, 0, 20, 10),
      origin: { x: 0, y: 0 },
      orientationAngle: 0,
      dimensions: [],
      constraints: [],
    },
    operation: 'subtract',
    z_top: 5,
    z_bottom: 0,
    visible: true,
    locked: false,
    ...overrides,
  }
}

/** Attach one real tool so `operationFootprint` can resolve a toolRef. */
function withTool(project: Project, tool: Tool = defaultTool('mm')): Project {
  return { ...project, tools: [tool] }
}

/**
 * One operation targeting f1 (the 20×10 rect at the origin) with the default
 * 6 mm tool (`t1`). Built the same way as `makeFootprintProject` in
 * `useToolpathGeneration.test.ts`.
 */
function makeToolProject(): Project {
  const operation = makeOperation()
  return withTool(
    projectWithFeatures(
      { ...newProject('toolpath-generation-tool-narrowing-test', 'mm'), operations: [operation] },
      [draftFeature('f1')],
    ),
  )
}

/** The operation object as normalized inside a fixture project. */
function footprintOperation(project: Project): Operation {
  const operation = project.operations.find((o) => o.id === 'op-1')
  assert(operation !== undefined, 'op-1 should exist')
  return operation
}

function makeResult(operationId: string): ToolpathResult {
  return {
    operationId,
    moves: [],
    warnings: [],
    bounds: null,
  }
}


function testIsCacheHitToolNarrowing() {
  console.log('Testing isCacheHit tool narrowing (S5 Part B)...')

  const project = makeToolProject()
  const operation = footprintOperation(project)
  const entry = buildToolpathCacheEntry(project, operation, makeResult(operation.id))
  const unrelatedTool: Tool = { ...defaultTool('mm'), id: 't2' }

  // 6. Importing an unrelated tool must not invalidate: the operation's own
  // tool row is untouched, and no engine call site reads any other tool.
  const imported: Project = { ...project, tools: [...project.tools, unrelatedTool] }
  assert(isCacheHit(entry, operation, imported), 'importing an unrelated tool must keep the cache hit')

  // 7. Editing the operation's own tool (diameter) must invalidate.
  const ownEdited: Project = { ...project, tools: [{ ...defaultTool('mm'), diameter: 8 }] }
  assert(!isCacheHit(entry, operation, ownEdited), "editing the operation's own tool must miss")

  // 8. Removing the operation's own tool must invalidate (unknown means
  // invalidate).
  const ownRemoved: Project = { ...project, tools: [] }
  assert(!isCacheHit(entry, operation, ownRemoved), "removing the operation's own tool must miss")

  // 9. Deleting an unrelated tool must not invalidate: build the entry from a
  // two-tool snapshot, then delete the unrelated one.
  const twoTools: Project = { ...project, tools: [...project.tools, unrelatedTool] }
  const twoEntry = buildToolpathCacheEntry(twoTools, operation, makeResult(operation.id))
  const oneTool: Project = { ...project, tools: [...project.tools] }
  assert(isCacheHit(twoEntry, operation, oneTool), 'deleting an unrelated tool must keep the cache hit')

  console.log('isCacheHit tool narrowing: PASSED')
}

async function testPipelineUnrelatedToolImport() {
  console.log('Testing pipeline: importing an unrelated tool must not regenerate (S5 Part B)...')

  const project = makeToolProject()
  const operation = footprintOperation(project)

  // Driven through the real service rather than the retired rAF pipeline
  // (issue #675). The claim under test is unchanged and still the user-visible
  // one: an unrelated tool import must neither recompute the operation nor
  // disturb what the viewport is drawing.
  let generatedCalls = 0
  const primedResult = makeResult(operation.id)
  const executor = (epoch: number): GenerationExecutor => ({
    kind: 'inline',
    epoch,
    supportsHardCancellation: false,
    run: (): Promise<GenerationOutcome> => {
      generatedCalls += 1
      return Promise.resolve({ status: 'completed', result: primedResult, raw: null })
    },
    terminate: () => {},
    dispose: () => {},
  })

  let context = { project, documentKey: 1 }
  const service = createToolpathGenerationService({
    getCurrentContext: () => context,
    createExecutor: (_kind, epoch) => executor(epoch),
  })

  // Prime the cache the way the preview does.
  service.setAutomaticDemand(context, [operation.id], false)
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
  assert(generatedCalls === 1, 'the first demand should generate exactly once')
  assert(service.peekCurrent(context, operation.id) === primedResult, 'the result should be cached')

  // 10. The user-visible behaviour: with the cache primed, importing an
  // unrelated tool must leave the generator untouched and the cached result
  // on the map.
  const unrelatedTool: Tool = { ...defaultTool('mm'), id: 't2' }
  context = { project: { ...project, tools: [...project.tools, unrelatedTool] }, documentKey: 1 }
  service.setAutomaticDemand(context, [operation.id], false)
  for (let index = 0; index < 8; index += 1) await Promise.resolve()

  assert(generatedCalls === 1, 'importing an unrelated tool must not regenerate the toolpath')
  const map = buildDisplayToolpathMap(service, context, [operation.id])
  assert(map.get(operation.id) === primedResult, 'the cached result must stay in the map')

  service.dispose()
  console.log('pipeline unrelated-tool import: PASSED')
}

/** Linked passes read each other's cutters, but never one no operation uses (issue #1605). */
function testImportKeepsLinkedPasses() {
  console.log('Testing a tool import keeps a flat-bottom V-carve and its linked passes...')
  const store = () => useProjectStore.getState()
  store().loadProject(flatBottomVerificationProject())
  const original = store().project
  const entries = original.operations.map((row) => buildToolpathCacheEntry(original, row, makeResult(row.id)))
  const hits = () => entries.filter((entry) => {
    const { project } = store()
    return isCacheHit(entry, project.operations.find((row) => row.id === entry.operation.id)!, project)
  }).length
  assert(original.operations.some((row) => row.flatBottomVCarve) && original.operations.some((row) => row.chainLink), 'fixture: linked passes')
  assert(hits() === entries.length, 'fixture: every entry starts valid')

  const [id] = store().importTools([{ ...defaultTool('mm'), name: 'Imported', diameter: 1.234 }])
  assert(id && store().project.tools.length === original.tools.length + 1, 'fixture: the tool was imported')
  assert(hits() === entries.length, `importing a tool keeps every toolpath (${hits()} of ${entries.length})`)
  store().undo()
  assert(store().project.tools.length === original.tools.length && hits() === entries.length, 'and so does undoing it')
  store().redo()
  store().deleteTool(id)
  assert(hits() === entries.length, 'and so does deleting it')

  const root = original.operations.find((row) => row.flatBottomVCarve)!
  store().updateTool(root.toolRef!, { diameter: original.tools.find((tool) => tool.id === root.toolRef)!.diameter * 1.1 })
  const chain = entries.filter(({ operation }) => operation.id === root.id || operation.chainLink?.rootId === root.id)
  assert(hits() <= entries.length - chain.length, "changing the Pocket's cutter recalculates the whole chain")
}

async function main(): Promise<void> {
  // Awaited, not fired and forgotten: the pipeline case became async when it
  // moved onto the service, and an unawaited rejection would leave this file
  // exiting 0 on a real failure.
  try {
    testIsCacheHitToolNarrowing()
    testImportKeepsLinkedPasses()
    await testPipelineUnrelatedToolImport()
    console.log('\nAll useToolpathGeneration S5 tool-narrowing tests PASSED.')
  } catch (e) {
    console.error(e)
    process.exit(1)
  }
}

void main()
