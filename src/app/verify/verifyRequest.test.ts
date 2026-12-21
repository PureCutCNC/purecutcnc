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

/// <reference types="node" />

/**
 * The Verify mode's request (issue #1269): the comparison list, which
 * operations a run covers, and when a result is stale.
 *
 * Run with: npx tsx src/app/verify/verifyRequest.test.ts
 */

import { editBands } from '../../store/helpers/bandEdits'
import { simulationOperations } from '../simulationCompute'
import { defaultTool, newProject, type Operation, type Project } from '../../types/project'
import {
  comparisonUsesExport,
  comparisonUsesModel,
  usesProfileStockComparison,
  VERIFY_COMPARISONS,
  verifyOperations,
  verifyStaleness,
  verifyUptoOperationId,
  type VerifyRequest,
} from './verifyRequest'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

function op(id: string, overrides: Partial<Operation> = {}): Operation {
  return {
    id, name: id, kind: 'pocket', pass: 'rough', enabled: true, showToolpath: true, debugToolpath: false,
    target: { source: 'stock' }, toolRef: 't1', stepdown: 1, stepover: 0.4, feed: 600, plungeFeed: 180, rpm: 12000,
    pocketPattern: 'offset', pocketAngle: 0, stockToLeaveRadial: 0, stockToLeaveAxial: 0,
    finishWalls: false, finishFloor: false, carveDepth: 0, maxCarveDepth: 0,
    ...overrides,
  }
}

function project(): Project {
  const base = newProject('Verify request', 'mm')
  return {
    ...base,
    tools: [defaultTool('mm', 1)],
    operations: [op('a'), op('hidden', { showToolpath: false }), op('off', { enabled: false }), op('b'), op('c')],
  }
}

function testComparisons(): void {
  console.log('Testing the comparison list...')
  assert(VERIFY_COMPARISONS.join() === 'modelInternal,modelExported,internalExported', 'three comparisons, in selector order')
  assert(!comparisonUsesExport('modelInternal') && comparisonUsesExport('modelExported') && comparisonUsesExport('internalExported'), 'which comparisons post the program')
  assert(comparisonUsesModel('modelInternal') && comparisonUsesModel('modelExported') && !comparisonUsesModel('internalExported'), 'which comparisons need the model')
}

function testCoveredOperations(): void {
  console.log('Testing a run covers the visible operations up to the selection...')
  const p = project()
  const ids = (selected: string | null) => verifyOperations(p, p.operations, selected).map((operation) => operation.id).join()
  assert(ids('b') === 'a,b', `up to b: a and b, got ${ids('b')}`)
  assert(ids(null) === 'a,b,c', `no selection: every visible operation, got ${ids(null)}`)
  assert(ids('hidden') === 'a,hidden', `a hidden selection is still verified, got ${ids('hidden')}`)
  assert(ids('off') === 'a', `a disabled selection is not, got ${ids('off')}`)
  assert(ids('elsewhere') === 'a,b,c', 'a selection outside the setup covers the whole setup')
  const top = p.setups[0]
  const bottom = { ...top, id: 'reverse', orientation: { axis: 'x' as const, angleDeg: 180 as const } }
  const two = { ...p, setups: [top, bottom] }
  const onTop = p.operations.map(o => ({ ...o, setupId: top.id }))
  const check = (project: Project) => verifyOperations(project, onTop, 'b').map(o => o.id).join()
  const other = op('back', { setupId: bottom.id })
  assert(check(two) === 'a,b', 'adding an empty Bottom must not reveal hidden Top cuts')
  assert(check({ ...two, operations: [...onTop, other] }) === 'a,b', 'later work cannot change the first program')
  const earlier = { ...two, setups: [bottom, top] }
  assert(check(earlier) === 'a,b', 'an empty earlier setup changes nothing')
  for (const skipped of [{ enabled: false }, { toolRef: null }, { toolRef: 'missing' }]) {
    assert(check({ ...earlier, operations: [{ ...other, ...skipped }, ...onTop] }) === 'a,b', 'no usable prior cut')
  }
  assert(check({ ...earlier, operations: [other, ...onTop] }) === 'a,hidden,b', 'actual prior work seeds combined replay')
  const layered = editBands({ ...p, operations: onTop }, { action: 'split', splits: [p.stock.thickness / 2] })!
  assert(check(layered) === 'a,hidden,b', 'layer verification keeps its enabled prefix')
  for (const mode of ['selected', 'through', 'visible'] as const) {
    const simulated = (source: Project) => simulationOperations(source, onTop, onTop[3], mode).map(o => o.id).join()
    assert(simulated(p) === simulated(two), mode + ' simulation is unchanged by an empty setup')
  }
  assert(verifyUptoOperationId(p.operations, 'b') === 'b', 'the selection names the run')
  assert(verifyUptoOperationId(p.operations, 'elsewhere') === null, 'another setup\'s selection does not')
  assert(verifyUptoOperationId(p.operations, null) === null, 'no selection names nothing')
}

function testStaleness(): void {
  console.log('Testing a result goes stale on an edit or another request, never by itself...')
  const p = project()
  const ran: VerifyRequest = { project: p, setupId: 's', comparison: 'modelInternal', uptoOperationId: 'b', detailCells: 280 }
  assert(verifyStaleness(ran, { ...ran }) === 'current', 'the same request is current')
  assert(verifyStaleness(ran, { ...ran, project: { ...p } }) === 'projectEdited', 'an edited project is stale')
  assert(verifyStaleness(ran, { ...ran, comparison: 'internalExported' }) === 'requestChanged', 'another comparison')
  assert(verifyStaleness(ran, { ...ran, uptoOperationId: 'c' }) === 'requestChanged', 'another operation')
  assert(verifyStaleness(ran, { ...ran, setupId: 't' }) === 'requestChanged', 'another setup')
  assert(verifyStaleness(ran, { ...ran, detailCells: 400 }) === 'requestChanged', 'another detail')
  assert(verifyStaleness(ran, { ...ran, project: { ...p }, detailCells: 400 }) === 'projectEdited', 'an edit outranks a request change')
}

function testProfileStockComparison(): void {
  console.log('Testing profile stock comparison detection...')
  const base = project()
  const taperedTool = {
    ...defaultTool('mm', 2),
    id: 'tb1',
    type: 'tapered_ball_endmill' as const,
    diameter: 6,
    tipRadius: 0.5,
    taperAngle: 5,
    cuttingLength: 20,
  }
  const withTapered: Project = {
    ...base,
    tools: [...base.tools, taperedTool],
    operations: [op('finish', { kind: 'finish_surface', pass: 'finish', toolRef: 'tb1' })],
  }
  const topSetup = withTapered.setups[0]!
  assert(usesProfileStockComparison(withTapered, topSetup, withTapered.operations), 'flat setup with tapered ball compares stock')
  assert(!usesProfileStockComparison(withTapered, { ...topSetup, kind: 'around' }, withTapered.operations), 'around setup never compares flat stock')
  assert(!usesProfileStockComparison(base, base.setups[0]!, base.operations), 'flat endmill alone does not trigger profile stock check')
}

testComparisons()
testCoveredOperations()
testStaleness()
testProfileStockComparison()
console.log('verifyRequest tests passed')
