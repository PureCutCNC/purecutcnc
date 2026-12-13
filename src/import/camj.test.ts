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
 * Tests for .camj folder-import inspection and merge.
 *
 * Run with: npx tsx src/import/camj.test.ts
 */

import {
  IDENTITY_MATRIX,
  type FeatureFolder,
  type MachiningSetup,
  type Matrix2D,
  type NamedDimension,
  type Operation,
  type PersistedImportedMesh,
  type Project,
  type SketchFeature,
  type TextLayout,
  type Tool,
  newProject,
  rectProfile,
  roundStock,
  stockFromFeature,
} from '../types/project'
import { resolveFeatureInstance, resolvedProjectFeatures } from '../store/helpers/resolveFeatures'
import { squareStock } from '../types/barStock'
import { editBands } from '../store/helpers/bandEdits'
import { projectWithFeatures, replaceProjectFeatures, withBottomSetup } from '../test/projectFixtures'
import { camjImportWarnings } from '../components/project/camjImportWarnings'
import { rotarySolidCannedData } from '../store/helpers/rotarySolids'
import { normalizeTurnCannedParams } from '../cannedShapes/generators/turn'
import { inspectCamjString, mergeCamjFolders } from './camj'

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error('FAIL: ' + msg)
}

function approx(a: number, b: number, epsilon = 1e-6): boolean {
  return Math.abs(a - b) < epsilon
}

function makeFeature(
  overrides: Partial<SketchFeature> & {
    id: string
    name: string
    folderId: string | null
    definitionId?: string
    transform?: Matrix2D
  },
): SketchFeature & { definitionId?: string; transform?: Matrix2D } {
  return {
    id: overrides.id,
    name: overrides.name,
    kind: overrides.kind ?? 'rect',
    folderId: overrides.folderId,
    sketch: overrides.sketch ?? {
      profile: rectProfile(0, 0, 10, 10),
      origin: { x: 0, y: 0 },
      orientationAngle: 0,
      dimensions: [],
      constraints: [],
    },
    operation: overrides.operation ?? 'add',
    z_top: overrides.z_top ?? 5,
    z_bottom: overrides.z_bottom ?? 0,
    visible: overrides.visible ?? true,
    locked: overrides.locked ?? false,
    text: overrides.text ?? null,
    stl: overrides.stl ?? null,
    ...(overrides.definitionId ? { definitionId: overrides.definitionId } : {}),
    ...(overrides.transform ? { transform: overrides.transform } : {}),
    ...(overrides.canned ? { canned: overrides.canned } : {}),
  }
}

function makeFolder(id: string, name: string): FeatureFolder {
  return { id, name, collapsed: false, section: 'features' }
}

function makeTool(id: string, name: string, units: 'mm' | 'inch' = 'mm'): Tool {
  return {
    id,
    name,
    units,
    type: 'flat_endmill',
    diameter: 6,
    vBitAngle: null,
    flutes: 2,
    material: 'carbide',
    defaultRpm: 18000,
    defaultFeed: 800,
    defaultPlungeFeed: 300,
    defaultStepdown: 2,
    defaultStepover: 0.4,
    maxCutDepth: 0,
  }
}

function makeOperation(id: string, name: string, featureIds: string[], toolRef: string | null): Operation {
  return {
    id,
    name,
    kind: 'pocket',
    pass: 'rough',
    enabled: true,
    showToolpath: true,
    debugToolpath: false,
    target: { source: 'features', featureIds },
    toolRef,
    stepdown: 2,
    stepover: 0.4,
    feed: 800,
    plungeFeed: 300,
    rpm: 18000,
    pocketPattern: 'offset',
    pocketAngle: 0,
    stockToLeaveRadial: 0,
    stockToLeaveAxial: 0,
    finishWalls: false,
    finishFloor: false,
    carveDepth: 0,
    maxCarveDepth: 0,
  }
}

function makeMesh(): PersistedImportedMesh {
  return {
    storage: 'mesh-v1',
    sourceFormat: 'stl',
    vertexCount: 3,
    triangleCount: 1,
    positions: 'AAAAAA==',
    indices: 'AAAAAA==',
    bounds: { minX: 0, maxX: 1, minY: 0, maxY: 1, minZ: 0, maxZ: 1 },
  }
}

function makeSourceProject(units: 'mm' | 'inch' = 'mm'): Project {
  const base = newProject('Source', units)
  const features = [
    makeFeature({ id: 'f-src-1', name: 'Outline', folderId: 'fd-src-a' }),
    makeFeature({ id: 'f-src-2', name: 'Slot', folderId: 'fd-src-a' }),
    makeFeature({ id: 'f-src-3', name: 'Hole', folderId: 'fd-src-b', kind: 'circle' }),
  ]
  return projectWithFeatures({
    ...base,
    featureFolders: [makeFolder('fd-src-a', 'Bracket'), makeFolder('fd-src-b', 'Holes')],
    featureTree: [
      { type: 'folder', folderId: 'fd-src-a' },
      { type: 'folder', folderId: 'fd-src-b' },
    ],
  }, features)
}

// ---------------- inspectCamjString ----------------

function testInspectListsFoldersWithFeatures(): void {
  const source = makeSourceProject('mm')
  const inspection = inspectCamjString(JSON.stringify(source))
  assert(inspection.folderIds.length === 2, `expected 2 folders, got ${inspection.folderIds.length}`)
  assert(inspection.folderIds[0] === 'fd-src-a', `expected first folder fd-src-a, got ${inspection.folderIds[0]}`)
  assert(inspection.folderFeatureCount['fd-src-a'] === 2, 'expected Bracket to have 2 features')
  assert(inspection.folderFeatureCount['fd-src-b'] === 1, 'expected Holes to have 1 feature')
  assert(inspection.sourceUnits === 'mm', 'expected source units mm')
}

function testInspectHidesEmptyFolders(): void {
  const source = makeSourceProject('mm')
  source.featureFolders.push(makeFolder('fd-src-empty', 'Empty'))
  const inspection = inspectCamjString(JSON.stringify(source))
  assert(!inspection.folderIds.includes('fd-src-empty'), 'empty folders should not appear')
}

function testInspectRejectsBadJson(): void {
  let threw = false
  try {
    inspectCamjString('{not json')
  } catch {
    threw = true
  }
  assert(threw, 'expected inspectCamjString to throw on bad JSON')
}

function testInspectRejectsMissingFeatures(): void {
  let threw = false
  try {
    inspectCamjString(JSON.stringify({ meta: { units: 'mm' } }))
  } catch {
    threw = true
  }
  assert(threw, 'expected inspectCamjString to throw on missing features')
}

// ---------------- mergeCamjFolders ----------------

function testMergeImportsFolderWithFeatures(): void {
  const current = newProject('Target', 'mm')
  const source = makeSourceProject('mm')
  const result = mergeCamjFolders({
    currentProject: current,
    sourceProject: source,
    selectedFolderIds: ['fd-src-a'],
  })
  assert(result.createdFolderIds.length === 1, 'expected 1 new folder')
  assert(result.createdFeatureIds.length === 2, 'expected 2 new features')
  const newFolderId = result.createdFolderIds[0]
  assert(newFolderId !== 'fd-src-a', 'folder id should be remapped')
  assert(
    result.project.features.every((f) => f.id !== 'f-src-1' && f.id !== 'f-src-2'),
    'feature ids should all be remapped',
  )
  assert(
    result.project.features.filter((f) => f.folderId === newFolderId).length === 2,
    'both imported features should belong to the new folder',
  )
  assert(
    result.project.featureTree.some((entry) => entry.type === 'folder' && entry.folderId === newFolderId),
    'featureTree should contain the new folder entry',
  )
  assert(
    result.project.featureFolders.find((f) => f.id === newFolderId)?.name === 'Bracket',
    'folder name preserved',
  )
}

function testMergeRenamesOnNameCollision(): void {
  const existing = makeFeature({ id: 'f-existing', name: 'Outline', folderId: 'fd-existing' })
  const current = projectWithFeatures({
    ...newProject('Target', 'mm'),
    featureFolders: [makeFolder('fd-existing', 'Bracket')],
    featureTree: [{ type: 'folder', folderId: 'fd-existing' }],
  }, [existing])
  const source = makeSourceProject('mm')
  const result = mergeCamjFolders({
    currentProject: current,
    sourceProject: source,
    selectedFolderIds: ['fd-src-a'],
  })
  const newFolder = result.project.featureFolders.find((f) => result.createdFolderIds.includes(f.id))!
  assert(newFolder.name === 'Bracket 2', `expected suffixed folder name, got ${newFolder.name}`)
  const newOutline = result.project.features.find((f) => result.createdFeatureIds.includes(f.id) && f.name.startsWith('Outline'))!
  assert(newOutline.name === 'Outline 2', `expected suffixed feature name, got ${newOutline.name}`)
}

function testMergeCopiesReferencedMeshAssets(): void {
  const source = makeSourceProject('mm')
  source.modelAssets = { 'mesh-src-1': makeMesh(), 'mesh-unused': makeMesh() }
  const sourceInstance = source.features.find((feature) => feature.id === 'f-src-1')!
  source.featureDefinitions[sourceInstance.definitionId] = {
    ...source.featureDefinitions[sourceInstance.definitionId],
    kind: 'stl',
    stl: { meshAssetId: 'mesh-src-1', scale: 1 },
  }
  const current = newProject('Target', 'mm')
  const result = mergeCamjFolders({
    currentProject: current,
    sourceProject: source,
    selectedFolderIds: ['fd-src-a'],
  })
  const stlFeature = resolvedProjectFeatures(result.project).find((f) => result.createdFeatureIds.includes(f.id) && f.stl)!
  const remappedAssetId = stlFeature.stl!.meshAssetId!
  assert(remappedAssetId !== 'mesh-src-1', 'mesh asset id should be remapped')
  assert(result.project.modelAssets[remappedAssetId] !== undefined, 'mesh asset should be copied under new id')
  assert(result.project.modelAssets['mesh-unused'] === undefined, 'unreferenced asset should not be copied')
}

function testMergeCopiesReferencedDimensions(): void {
  const source = makeSourceProject('mm')
  const dim: NamedDimension = { id: 'dim-src-1', name: 'depth', value: 5, formula: null }
  source.dimensions = { 'dim-src-1': dim, 'dim-unused': { id: 'dim-unused', name: 'x', value: 1, formula: null } }
  source.features = source.features.map((f) =>
    f.id === 'f-src-1' ? { ...f, z_top: 'dim-src-1' as const } : f,
  )
  const current = newProject('Target', 'mm')
  const result = mergeCamjFolders({
    currentProject: current,
    sourceProject: source,
    selectedFolderIds: ['fd-src-a'],
  })
  const imported = result.project.features.find((f) => result.createdFeatureIds.includes(f.id) && typeof f.z_top === 'string')!
  const remappedDimId = imported.z_top as string
  assert(remappedDimId !== 'dim-src-1', 'dimension id should be remapped')
  assert(result.project.dimensions[remappedDimId]?.value === 5, 'dimension value should be preserved')
  assert(result.project.dimensions['dim-unused'] === undefined, 'unreferenced dimension should not be copied')
}

function testMergeImportsToolAndOperation(): void {
  const source = makeSourceProject('mm')
  source.tools = [makeTool('t-src-1', 'Endmill'), makeTool('t-unused', 'Unused')]
  source.operations = [
    makeOperation('op-src-1', 'Pocket A', ['f-src-1', 'f-src-2'], 't-src-1'),
    makeOperation('op-src-2', 'Pocket B', ['f-src-3'], 't-src-1'),
  ]
  const current = newProject('Target', 'mm')
  const result = mergeCamjFolders({
    currentProject: current,
    sourceProject: source,
    selectedFolderIds: ['fd-src-a'],
  })
  // Only Pocket A should come across — it targets features inside fd-src-a.
  const importedOps = result.project.operations
  assert(importedOps.length === 1, `expected 1 operation, got ${importedOps.length}`)
  const op = importedOps[0]
  assert(op.id !== 'op-src-1', 'operation id should be remapped')
  assert(op.target.source === 'features', 'expected feature-targeted operation')
  const importedFeatureIds = new Set(result.createdFeatureIds)
  if (op.target.source === 'features') {
    assert(op.target.featureIds.length === 2, `expected 2 target ids, got ${op.target.featureIds.length}`)
    assert(op.target.featureIds.every((id) => importedFeatureIds.has(id)), 'op target ids should be remapped to new feature ids')
  }
  // Tool should have been imported with new id.
  const newTools = result.project.tools.filter((t) => t.id !== 't-src-1' && t.name.startsWith('Endmill'))
  assert(newTools.length === 1, `expected 1 imported tool, got ${newTools.length}`)
  assert(op.toolRef === newTools[0].id, 'operation toolRef should be remapped to new tool id')
  // The unused tool should not be imported.
  assert(!result.project.tools.some((t) => t.name === 'Unused'), 'unused tool should not be imported')
}

function testMergeKeepsOperationTurn(): void {
  // Setup ids are per project (issue #944). An imported operation keeps the
  // turn it was made for: it joins the setup here that is turned the same way,
  // and when there is none that setup is added. It never lands on another face.
  const bottomSource = (axis: 'x' | 'y') => {
    const source = withBottomSetup({
      ...makeSourceProject('mm'),
      tools: [makeTool('t-src-1', 'Endmill')],
      operations: [
        makeOperation('op-top', 'Top pocket', ['f-src-1'], 't-src-1'),
        makeOperation('op-bottom', 'Bottom pocket', ['f-src-2'], 't-src-1'),
      ],
    }, { axis, operationIds: ['op-bottom'] })
    return {
      ...source,
      features: source.features.map((feature) => (
        feature.id === 'f-src-2' ? { ...feature, authoringFace: 'bottom' as const } : feature
      )),
    }
  }
  const merge = (currentProject: Project, sourceProject: Project) =>
    mergeCamjFolders({ currentProject, sourceProject, selectedFolderIds: ['fd-src-a'] }).project
  const setupOf = (project: Project, operationName: string) => {
    const operation = project.operations.find((entry) => entry.name === operationName)
    return project.setups.find((setup) => setup.id === operation?.setupId)
  }
  const turns = (project: Project) => project.setups.map((setup) => `${setup.orientation.angleDeg}${setup.orientation.axis}`)

  const split = (project: Project) => editBands(project, { action: 'split', splits: [project.stock.thickness / 2], glued: true })!
  const layered = split(bottomSource('y'))
  layered.operations = layered.operations.map((op, i) => ({ ...op, setupId: layered.setups[i].id }))
  const target = split(newProject('Layers', 'mm'))
  const bands = merge(target, layered)
  assert(setupOf(bands, 'Top pocket')?.band === 1, 'first Top operation joins the upper layer')
  assert(setupOf(bands, 'Bottom pocket')?.band === 0, 'second Top operation joins its distinct lower layer')

  // A setup turned the same way exists under another id: the operation joins it.
  const twoSided = withBottomSetup(newProject('Target', 'mm'), { axis: 'y', setup: { id: 'target-bottom' } })
  const mapped = merge(twoSided, bottomSource('y'))
  assert(setupOf(mapped, 'Top pocket')?.id === twoSided.setups[0].id, 'a Top operation joins the target Top setup')
  assert(setupOf(mapped, 'Bottom pocket')?.id === 'target-bottom', 'a Bottom operation joins the target Bottom setup, not the source id')
  assert(mapped.setups.length === 2, 'no setup is added when the turns match')
  assert(mapped.setups[1].operationIds.length === 1, 'the target setup lists the imported operation')

  // Top-only target: the Bottom operation must not become a Top operation.
  const topOnly = newProject('Top only', 'mm')
  const added = merge(topOnly, bottomSource('x'))
  const addedSetup = setupOf(added, 'Bottom pocket')
  assert(added.setups.length === 2, `a Bottom setup is added to a Top-only project, got ${turns(added).join(',')}`)
  assert(addedSetup?.orientation.angleDeg === 180 && addedSetup?.orientation.axis === 'x', 'the added setup keeps the source turn')
  assert(addedSetup?.id !== topOnly.activeSetupId, 'the Bottom operation does not join the active Top setup')
  assert(addedSetup?.operationIds.length === 1, 'the added setup lists the operation')
  assert(setupOf(added, 'Top pocket')?.id === topOnly.setups[0].id, 'the Top operation still joins Top')
  assert(added.activeSetupId === topOnly.activeSetupId, 'importing does not switch the workspace')
  const importedBottomFeature = added.features.find((feature) => feature.name === 'Slot')
  assert(importedBottomFeature?.authoringFace === 'bottom', 'the imported feature stays authored on Bottom')

  // A Bottom setup flipped about the other axis is a different turn: the
  // operation gets its own setup rather than the target's.
  const otherAxis = merge(twoSided, bottomSource('x'))
  const otherAxisSetup = setupOf(otherAxis, 'Bottom pocket')
  assert(otherAxisSetup?.orientation.axis === 'x', 'a different flip axis is not silently replaced')
  assert(otherAxisSetup?.id !== 'target-bottom', 'the operation does not join a setup flipped about another axis')
  assert(turns(otherAxis).join(',') === '0x,180y,180x', `expected a third setup, got ${turns(otherAxis).join(',')}`)
  assert(new Set(otherAxis.setups.map((setup) => setup.name)).size === 3, 'the added setup has a distinct name')
  // The added setup's id is new even when the target already uses the first id the generator would hand out.
  const idTaken = withBottomSetup(newProject('Target', 'mm'), { axis: 'y', setup: { id: 'su0001' } })
  const distinctIds = merge(idTaken, bottomSource('x')).setups.map((setup) => setup.id)
  assert(new Set(distinctIds).size === 3, `the added setup must not reuse a setup id, got ${distinctIds.join(',')}`)

  // A source saved before setups existed was made for Top — whichever face
  // the target is on, and even when the target has no Top setup at all.
  const preSetup = bottomSource('x')
  const legacySource = {
    ...preSetup,
    operations: preSetup.operations.map(({ setupId: _setupId, ...operation }) => { void _setupId; return operation }),
  }
  const onBottom = { ...twoSided, activeSetupId: 'target-bottom' }
  const legacy = merge(onBottom, legacySource)
  assert(setupOf(legacy, 'Top pocket')?.id === twoSided.setups[0].id, 'a pre-setup operation joins Top')
  assert(setupOf(legacy, 'Bottom pocket')?.id === twoSided.setups[0].id, 'a pre-setup operation joins Top, not the active Bottom setup')
  const bottomOnly = { ...onBottom, setups: [onBottom.setups[1]] }
  const legacyNoTop = merge(bottomOnly, legacySource)
  assert(setupOf(legacyNoTop, 'Top pocket')?.orientation.angleDeg === 0, 'a Top setup is added when the target has none')

  // An operation whose setup its own project does not define is not imported.
  const dangling = {
    ...preSetup,
    operations: preSetup.operations.map((operation) => (operation.id === 'op-bottom' ? { ...operation, setupId: 'gone' } : operation)),
  }
  const refused = mergeCamjFolders({ currentProject: topOnly, sourceProject: dangling, selectedFolderIds: ['fd-src-a'] })
  assert(!refused.project.operations.some((operation) => operation.name === 'Bottom pocket'), 'an operation with an unknown setup is not imported')
  assert(refused.warnings.some((warning) => warning.includes('Bottom pocket')), 'and the import says so')
  assert(refused.project.setups.length === 1, 'and no setup is added for it')
}

function testMergeSkipsOperationsTargetingNonImportedFeatures(): void {
  const source = makeSourceProject('mm')
  source.tools = [makeTool('t-src-1', 'Endmill')]
  source.operations = [
    makeOperation('op-mixed', 'Pocket Mixed', ['f-src-1', 'f-src-3'], 't-src-1'),
  ]
  const current = newProject('Target', 'mm')
  const result = mergeCamjFolders({
    currentProject: current,
    sourceProject: source,
    selectedFolderIds: ['fd-src-a'],
  })
  assert(result.project.operations.length === 0, 'mixed-target operation should be skipped')
  assert(result.project.tools.length === 0, 'tool only referenced by skipped operation should not be imported')
}

function testMergeSkipsStockTargetedOperations(): void {
  const source = makeSourceProject('mm')
  source.tools = [makeTool('t-src-1', 'Endmill')]
  source.operations = [
    {
      ...makeOperation('op-stock', 'Stock Op', [], 't-src-1'),
      target: { source: 'stock' },
    },
  ]
  const current = newProject('Target', 'mm')
  const result = mergeCamjFolders({
    currentProject: current,
    sourceProject: source,
    selectedFolderIds: ['fd-src-a'],
  })
  assert(result.project.operations.length === 0, 'stock-targeted operation should be skipped')
}

function testMergeScalesUnitsMmToInch(): void {
  const source = makeSourceProject('mm')
  const current = newProject('Target', 'inch')
  const result = mergeCamjFolders({
    currentProject: current,
    sourceProject: source,
    selectedFolderIds: ['fd-src-a'],
  })
  const imported = resolvedProjectFeatures(result.project).find((f) => result.createdFeatureIds.includes(f.id) && f.name.startsWith('Outline'))!
  // Source rect 10×10 mm → 10/25.4 in
  const expected = 10 / 25.4
  const lastSeg = imported.sketch.profile.segments[1]
  assert(approx((lastSeg as { to: { x: number } }).to.x, expected, 1e-6), `expected mm→inch scale on profile, got ${(lastSeg as { to: { x: number } }).to.x}`)
  assert(approx(imported.z_top as number, 5 / 25.4, 1e-6), 'z_top should be scaled mm→inch')
}

function testMergeScalesToolUnits(): void {
  const source = makeSourceProject('mm')
  source.tools = [makeTool('t-src-1', 'Endmill', 'mm')]
  source.operations = [makeOperation('op-src-1', 'Pocket A', ['f-src-1', 'f-src-2'], 't-src-1')]
  const current = newProject('Target', 'inch')
  const result = mergeCamjFolders({
    currentProject: current,
    sourceProject: source,
    selectedFolderIds: ['fd-src-a'],
  })
  const importedTool = result.project.tools.find((t) => t.name.startsWith('Endmill'))!
  assert(importedTool.units === 'inch', 'imported tool units should match target project')
  assert(approx(importedTool.diameter, 6 / 25.4, 1e-6), `tool diameter should be scaled mm→inch, got ${importedTool.diameter}`)
}

function testMergeHidesLooseFeatures(): void {
  const source = makeSourceProject('mm')
  // Add a loose (folderId: null) feature to the source.
  replaceProjectFeatures(source, [...source.features, makeFeature({ id: 'f-loose', name: 'Loose', folderId: null })])
  source.featureTree.push({ type: 'feature', featureId: 'f-loose' })
  const inspection = inspectCamjString(JSON.stringify(source))
  assert(!inspection.folderIds.includes('f-loose'), 'loose features should not appear in folder list')

  // And mergeCamjFolders should never bring it across regardless of selection.
  const current = newProject('Target', 'mm')
  const result = mergeCamjFolders({
    currentProject: current,
    sourceProject: source,
    selectedFolderIds: ['fd-src-a', 'fd-src-b'],
  })
  assert(
    !result.project.features.some((f) => result.createdFeatureIds.includes(f.id) && f.name.startsWith('Loose')),
    'loose feature should not be imported',
  )
}

function testMergeEmptySelectionReturnsUnchanged(): void {
  const current = newProject('Target', 'mm')
  const source = makeSourceProject('mm')
  const result = mergeCamjFolders({
    currentProject: current,
    sourceProject: source,
    selectedFolderIds: [],
  })
  assert(result.createdFolderIds.length === 0, 'no folders should be created on empty selection')
  assert(result.createdFeatureIds.length === 0, 'no features should be created on empty selection')
  assert(result.project === current, 'project should be unchanged on empty selection')
  assert(result.stockReplaced === false, 'stock should not be replaced on empty selection')
}

// ---------------- stock import ----------------

function makeFeatureBasedStockProject(units: 'mm' | 'inch' = 'mm'): Project {
  const base = makeSourceProject(units)
  const stockFeature = makeFeature({
    id: 'f-stock-src',
    name: 'StockFromFeature',
    folderId: null,
    sketch: {
      profile: rectProfile(0, 0, 80, 60),
      origin: { x: 0, y: 0 },
      orientationAngle: 0,
      dimensions: [],
      constraints: [],
    },
    z_top: 20,
    z_bottom: 0,
  })
  const withStockSource = projectWithFeatures(base, [...base.features, stockFeature])
  const sourceFeature = withStockSource.features.find((feature) => feature.id === stockFeature.id)!
  withStockSource.features = withStockSource.features.filter((feature) => feature.id !== stockFeature.id)
  return {
    ...withStockSource,
    stock: {
      ...stockFromFeature(stockFeature),
      sourceFeature,
      material: 'walnut',
      color: '#a87f5b',
      visible: false,
      origin: { x: 1, y: 2 },
    },
  }
}

function testInspectReportsStockIsFeatureBased(): void {
  const source = makeFeatureBasedStockProject('mm')
  const inspection = inspectCamjString(JSON.stringify(source))
  assert(inspection.stockIsFeatureBased === true, 'expected stockIsFeatureBased=true for feature-based stock')
}

function testInspectReportsStockNotFeatureBasedForRectStock(): void {
  const source = makeSourceProject('mm')
  const inspection = inspectCamjString(JSON.stringify(source))
  assert(inspection.stockIsFeatureBased === false, 'expected stockIsFeatureBased=false for rect stock')
}

function testMergeImportsStockReplacesCurrent(): void {
  const current = newProject('Target', 'mm')
  const sourceFeaturedStockProject = makeFeatureBasedStockProject('mm')
  // Give the source project a custom origin so we can verify it comes across.
  sourceFeaturedStockProject.origin = { name: 'CustomOrigin', x: 7, y: 3, z: 11, visible: true }
  const result = mergeCamjFolders({
    currentProject: current,
    sourceProject: sourceFeaturedStockProject,
    selectedFolderIds: ['fd-src-a'],
    importStock: true,
  })
  assert(result.stockReplaced === true, 'expected stockReplaced=true')
  const stock = result.project.stock
  assert(!!stock.sourceFeatureId, 'expected new stock to have sourceFeatureId')
  assert(stock.sourceFeatureId !== 'f-stock-src', 'expected sourceFeatureId to be remapped')
  assert(stock.sourceFeature?.id === stock.sourceFeatureId, 'sourceFeature.id should match sourceFeatureId')
  assert(stock.material === 'walnut', 'material should be preserved from source')
  assert(stock.color === '#a87f5b', 'color should be preserved from source')
  assert(stock.visible === false, 'visible should be preserved from source')
  assert(approx(stock.thickness, 20), `thickness should match source z_top, got ${stock.thickness}`)
  // Origin is imported verbatim from source.
  assert(result.project.origin.name === 'CustomOrigin', 'origin name should be imported verbatim')
  assert(approx(result.project.origin.x, 7, 1e-6), `origin.x should match source, got ${result.project.origin.x}`)
  assert(approx(result.project.origin.y, 3, 1e-6), `origin.y should match source, got ${result.project.origin.y}`)
  assert(approx(result.project.origin.z, 11, 1e-6), `origin.z should match source, got ${result.project.origin.z}`)
}

function testMergeImportsStockWithoutFolders(): void {
  const current = newProject('Target', 'mm')
  const sourceFeaturedStockProject = makeFeatureBasedStockProject('mm')
  const result = mergeCamjFolders({
    currentProject: current,
    sourceProject: sourceFeaturedStockProject,
    selectedFolderIds: [],
    importStock: true,
  })
  assert(result.stockReplaced === true, 'stock-only import should mark stockReplaced')
  assert(result.createdFolderIds.length === 0, 'stock-only import should not create folders')
  assert(result.createdFeatureIds.length === 0, 'stock-only import should not create features')
}

function testMergeImportsStockMmToInchScales(): void {
  const current = newProject('Target', 'inch')
  const sourceFeaturedStockProject = makeFeatureBasedStockProject('mm')
  const result = mergeCamjFolders({
    currentProject: current,
    sourceProject: sourceFeaturedStockProject,
    selectedFolderIds: [],
    importStock: true,
  })
  const stock = result.project.stock
  // 80mm → 80/25.4 in for the rect width
  const expectedWidth = 80 / 25.4
  const lastSeg = stock.profile.segments[0]
  assert(approx((lastSeg as { to: { x: number } }).to.x, expectedWidth, 1e-6), `stock profile should scale mm→inch, got ${(lastSeg as { to: { x: number } }).to.x}`)
  assert(approx(stock.thickness, 20 / 25.4, 1e-6), `stock thickness should scale mm→inch, got ${stock.thickness}`)
}

function testMergeStockImportNoOpWhenSourceNotFeatureBased(): void {
  const current = newProject('Target', 'mm')
  const source = makeSourceProject('mm') // rect-only stock
  const result = mergeCamjFolders({
    currentProject: current,
    sourceProject: source,
    selectedFolderIds: ['fd-src-a'],
    importStock: true,
  })
  assert(result.stockReplaced === false, 'stock should not be replaced when source is not feature-based')
  assert(result.project.stock === current.stock, 'current stock should be untouched')
  assert(result.warnings.some((w) => w.toLowerCase().includes('stock')), 'expected stock-related warning')
}

// ---------------- P1a regression: linked-instance transform preserved on import ----------------

function makeProjectWithLinkedPair(): Project {
  const source = newProject('Source', 'mm')
  const defId = 'def-shared'
  const definition = {
    id: defId,
    kind: 'rect' as const,
    profile: rectProfile(0, 0, 60, 40),
    dimensions: [] as import('../types/project').LocalDimension[],
    text: null,
    stl: null,
    operation: 'add' as const,
  }
  const features = [
    makeFeature({
      id: 'f-linked-origin',
      name: 'Linked Origin',
      folderId: 'fd-src',
      definitionId: defId,
      transform: IDENTITY_MATRIX,
    }),
    makeFeature({
      id: 'f-linked-offset',
      name: 'Linked Offset',
      folderId: 'fd-src',
      sketch: {
        profile: rectProfile(50, 0, 60, 40),
        origin: { x: 0, y: 0 },
        orientationAngle: 0,
        dimensions: [],
        constraints: [],
      },
      definitionId: defId,
      transform: { a: 1, b: 0, c: 0, d: 1, e: 50, f: 0 },
    }),
  ]
  return projectWithFeatures({
    ...source,
    featureDefinitions: { [defId]: definition },
    featureFolders: [makeFolder('fd-src', 'LinkedParts')],
    featureTree: [{ type: 'folder', folderId: 'fd-src' }],
  }, features)
}

function testMergePreservesLinkedInstanceTransform(): void {
  const source = makeProjectWithLinkedPair()
  const offsetFeature = source.features.find((f) => f.id === 'f-linked-offset')!
  assert(offsetFeature.definitionId === 'def-shared', 'fixture: offset feature should share definitionId')
  assert(offsetFeature.transform !== undefined && offsetFeature.transform.e === 50, 'fixture: offset feature should have translate-x=50 transform')

  const current = newProject('Target', 'mm')
  const result = mergeCamjFolders({
    currentProject: current,
    sourceProject: source,
    selectedFolderIds: ['fd-src'],
  })

  assert(result.createdFeatureIds.length === 2, 'both linked features should be imported')

  const importedInstances = result.project.features.filter((f) => result.createdFeatureIds.includes(f.id))
  const importedFeatures = resolvedProjectFeatures(result.project).filter((f) => result.createdFeatureIds.includes(f.id))
  const importedOffset = importedFeatures.find((f) => f.sketch.profile.start.x > 10)
  assert(importedOffset !== undefined, 'offset instance should be imported')
  if (!importedOffset) throw new Error('offset instance should be imported')
  const importedOffsetInstance = importedInstances.find((feature) => feature.id === importedOffset.id)!
  assert(importedOffsetInstance.transform.e === 50, `imported transform.e should be 50, got ${importedOffsetInstance.transform.e}`)
  assert(importedOffsetInstance.transform.a === 1 && importedOffsetInstance.transform.d === 1, 'imported transform should be a pure translate (a=1,d=1)')

  const resolved = resolveFeatureInstance(result.project, importedOffset.id)
  assert(resolved !== null, 'resolved offset should not be null')
  assert(Math.abs(resolved!.sketch.profile.start.x - 50) < 1e-6,
    `resolved start.x should be ~50 (offset), got ${resolved!.sketch.profile.start.x}`)

  const importedOrigin = importedFeatures.find((f) => f.sketch.profile.start.x < 10)
  assert(importedOrigin !== undefined, 'origin instance should be imported')
  if (!importedOrigin) throw new Error('origin instance should be imported')
  const resolvedOrigin = resolveFeatureInstance(result.project, importedOrigin.id)
  assert(resolvedOrigin !== null, 'resolved origin should not be null')
  assert(Math.abs(resolvedOrigin!.sketch.profile.start.x) < 1e-6,
    `resolved origin start.x should be ~0, got ${resolvedOrigin!.sketch.profile.start.x}`)
}

function testMergeRemapsIntersectionConstraintReferences(): void {
  const sourceFeatures = [
      makeFeature({
        id: 'f-horizontal',
        name: 'Horizontal',
        folderId: 'fd-src',
        sketch: {
          profile: {
            start: { x: 0, y: 0 },
            segments: [{ type: 'line', to: { x: 20, y: 0 } }],
            closed: false,
          },
          origin: { x: 0, y: 0 },
          orientationAngle: 0,
          dimensions: [],
          constraints: [],
        },
      }),
      makeFeature({
        id: 'f-vertical',
        name: 'Vertical',
        folderId: 'fd-src',
        sketch: {
          profile: {
            start: { x: 10, y: -10 },
            segments: [{ type: 'line', to: { x: 10, y: 10 } }],
            closed: false,
          },
          origin: { x: 0, y: 0 },
          orientationAngle: 0,
          dimensions: [],
          constraints: [],
        },
      }),
      makeFeature({
        id: 'f-owner',
        name: 'Owner',
        folderId: 'fd-src',
        sketch: {
          profile: {
            start: { x: 11, y: -5 },
            segments: [{ type: 'circle', center: { x: 10, y: -5 }, to: { x: 11, y: -5 }, clockwise: true }],
            closed: true,
          },
          origin: { x: 0, y: 0 },
          orientationAngle: 0,
          dimensions: [],
          constraints: [{
            id: 'c-intersection',
            type: 'fixed_distance',
            segment_ids: ['f-horizontal', 'f-vertical'],
            value: 5,
            anchor_index: -1,
            anchor_type: 'anchor',
            reference_feature_id: 'f-horizontal',
            reference_type: 'intersection',
            reference_point: { x: 10, y: 0 },
            reference_intersection: {
              a: { target: { source: 'feature', featureId: 'f-horizontal' }, segmentIndex: 0 },
              b: { target: { source: 'feature', featureId: 'f-vertical' }, segmentIndex: 0 },
            },
          }],
        },
      }),
    ]
  const source = projectWithFeatures({
    ...newProject('Source', 'mm'),
    featureFolders: [makeFolder('fd-src', 'Refs')],
    featureTree: [{ type: 'folder', folderId: 'fd-src' }],
  }, sourceFeatures)

  const result = mergeCamjFolders({
    currentProject: newProject('Target', 'mm'),
    sourceProject: source,
    selectedFolderIds: ['fd-src'],
  })

  const importedOwner = result.project.features.find((f) => f.name === 'Owner')
  const importedHorizontal = result.project.features.find((f) => f.name === 'Horizontal')
  const importedVertical = result.project.features.find((f) => f.name === 'Vertical')
  assert(importedOwner !== undefined, 'owner should be imported')
  assert(importedHorizontal !== undefined, 'horizontal reference should be imported')
  assert(importedVertical !== undefined, 'vertical reference should be imported')

  const constraint = importedOwner!.constraints[0]
  assert(constraint.reference_intersection !== undefined, 'intersection metadata should be preserved')
  assert(constraint.segment_ids.includes(importedHorizontal!.id), 'segment_ids should include remapped horizontal id')
  assert(constraint.segment_ids.includes(importedVertical!.id), 'segment_ids should include remapped vertical id')
  assert(constraint.reference_feature_id === importedHorizontal!.id, 'reference_feature_id should be remapped')
  const targetA = constraint.reference_intersection!.a.target
  const targetB = constraint.reference_intersection!.b.target
  assert(targetA.source === 'feature' && targetA.featureId === importedHorizontal!.id, 'intersection target A should be remapped')
  assert(targetB.source === 'feature' && targetB.featureId === importedVertical!.id, 'intersection target B should be remapped')
}

const IMPORTED_PATH_LAYOUT: TextLayout = {
  kind: 'path',
  path: rectProfile(0, 0, 20, 10),
  startOffset: 0,
  endOffset: 60,
  anchor: 'center',
  fit: 'natural',
  reversed: false,
  orientation: 'follow',
}

function testMergeRemapsTextPathSource(): void {
  const source = makeSourceProject('mm')
  source.features = source.features.map((feature) => (
    feature.id === 'f-src-1'
      ? { ...feature, textLayout: { ...IMPORTED_PATH_LAYOUT, sourceFeatureId: 'f-src-2' } }
      : feature
  ))
  const result = mergeCamjFolders({
    currentProject: newProject('Target', 'mm'),
    sourceProject: source,
    selectedFolderIds: ['fd-src-a'],
  })
  const imported = result.project.features.find((feature) => feature.textLayout?.kind === 'path')
  const layout = imported?.textLayout
  assert(layout?.kind === 'path', 'the path run should import')
  if (layout?.kind !== 'path') throw new Error('unreachable')
  assert(layout.sourceFeatureId !== 'f-src-2', 'the source id must not be the source project id')
  assert(
    layout.sourceFeatureId !== undefined
      && result.createdFeatureIds.includes(layout.sourceFeatureId),
    'the source id should point at the imported copy',
  )
}

function testMergeRemapsTurnProfileSource(): void {
  const source = makeSourceProject('mm')
  const frame = { axis: 'x' as const, thickness: 40, alongMin: 0, alongMax: 200, acrossCentre: 50 }
  const canned = rotarySolidCannedData(frame, {
    kind: 'turn',
    start: 20,
    length: 40,
    diameter: 10,
    profile: {
      sourceFeatureId: 'f-src-2',
      sourceName: 'Slot',
      contours: [{
        closed: false,
        points: [{ along: 20, radius: 5 }, { along: 60, radius: 5 }],
      }],
    },
  }, 'mm')
  assert(canned !== null, 'the Turn fixture has usable canned data')
  const withTurn = projectWithFeatures(source, [
    ...source.features,
    makeFeature({
      id: 'f-src-turn',
      name: 'Turn',
      folderId: 'fd-src-a',
      kind: 'stl',
      operation: 'model',
      canned,
    }),
  ])
  const result = mergeCamjFolders({
    currentProject: newProject('Target', 'mm'),
    sourceProject: withTurn,
    selectedFolderIds: ['fd-src-a'],
  })
  const importedTurn = result.project.features.find((feature) => feature.name === 'Turn')
  const importedSource = result.project.features.find((feature) => feature.name === 'Slot')
  assert(importedTurn !== undefined, 'the Turn imports')
  assert(importedSource !== undefined, 'the profile source imports with it')
  const definition = result.project.featureDefinitions[importedTurn!.definitionId]
  const params = normalizeTurnCannedParams(definition?.canned?.params ?? {})
  if (!params?.profile) throw new Error('FAIL: the copied profile survives the import')
  assert(
    params.profile.sourceFeatureId !== 'f-src-2',
    'the profile source id must not keep the source project id',
  )
  assert(
    params.profile.sourceFeatureId === importedSource!.id,
    'the profile source id must point at the imported copy so Refresh stays available',
  )
}

function testMergeClearsTextPathSourceOutsideTheImport(): void {
  const source = makeSourceProject('mm')
  source.features = source.features.map((feature) => (
    feature.id === 'f-src-1'
      // f-src-3 lives in fd-src-b, which is not selected, so the run's source
      // is not part of this import and has no row to point at.
      ? { ...feature, textLayout: { ...IMPORTED_PATH_LAYOUT, sourceFeatureId: 'f-src-3' } }
      : feature
  ))
  const result = mergeCamjFolders({
    currentProject: newProject('Target', 'mm'),
    sourceProject: source,
    selectedFolderIds: ['fd-src-a'],
  })
  const imported = result.project.features.find((feature) => feature.textLayout?.kind === 'path')
  const layout = imported?.textLayout
  assert(layout?.kind === 'path', 'the path run should import')
  if (layout?.kind !== 'path') throw new Error('unreachable')
  assert(
    layout.sourceFeatureId === undefined,
    'a source outside the import must be cleared, not left dangling',
  )
  assert(
    !('sourceFeatureId' in layout),
    'the serialized instance must not carry a cleared source key',
  )
}

testInspectListsFoldersWithFeatures()
testInspectHidesEmptyFolders()
testInspectRejectsBadJson()
testInspectRejectsMissingFeatures()
testMergeImportsFolderWithFeatures()
testMergeRenamesOnNameCollision()
testMergeCopiesReferencedMeshAssets()
testMergeCopiesReferencedDimensions()
testMergeImportsToolAndOperation()
testMergeKeepsOperationTurn()
testMergeSkipsOperationsTargetingNonImportedFeatures()
testMergeSkipsStockTargetedOperations()
testMergeScalesUnitsMmToInch()
testMergeScalesToolUnits()
testMergeHidesLooseFeatures()
testMergeEmptySelectionReturnsUnchanged()
testInspectReportsStockIsFeatureBased()
testInspectReportsStockNotFeatureBasedForRectStock()
testMergeImportsStockReplacesCurrent()
testMergeImportsStockWithoutFolders()
testMergeImportsStockMmToInchScales()
testMergeStockImportNoOpWhenSourceNotFeatureBased()
testMergePreservesLinkedInstanceTransform()
testMergeRemapsIntersectionConstraintReferences()
testMergeRemapsTextPathSource()
testMergeClearsTextPathSourceOutsideTheImport()
testMergeRemapsTurnProfileSource()
console.log('camj import tests passed')

function testMergeAroundKind(): void {
  // Around content is imported only onto a bar it can be cut on (issue #395):
  // its features keep the unrolled sheet's coordinates, so re-axing them onto
  // another bar would silently turn along-the-bar travel into rotation. X into
  // X imports; anything else leaves the Around content out and says so.
  const X_BAR = roundStock(40, 200, 'x', { x: 10, y: 30 })
  const Y_BAR = roundStock(40, 200, 'y', { x: 10, y: 30 })
  const aroundSetup = (id: string, axis: 'x' | 'y'): MachiningSetup => ({
    id, name: 'Around', kind: 'around', orientation: { axis, angleDeg: 0 },
    indexing: 'manual', registration: [], notes: '', operationIds: [],
  })
  const barTarget = (axis: 'x' | 'y'): Project => {
    const base = newProject('Target', 'mm')
    return {
      ...base,
      stock: axis === 'x' ? X_BAR : Y_BAR,
      setups: [...base.setups, aroundSetup('target-around', axis)],
      activeSetupId: base.setups[0].id,
    }
  }
  const aroundSource = (axis: 'x' | 'y'): Project => {
    const source = makeSourceProject('mm')
    source.stock = axis === 'x' ? X_BAR : Y_BAR
    source.tools = [makeTool('t-src-1', 'Endmill')]
    const top = source.setups[0]
    const around = aroundSetup('src-around', axis)
    source.setups = [top, around]
    source.features = source.features.map((feature) => (
      feature.id === 'f-src-2' ? { ...feature, authoringFace: 'around' as const } : feature
    ))
    source.operations = [
      { ...makeOperation('op-top', 'Top pocket', ['f-src-1'], 't-src-1'), setupId: top.id },
      { ...makeOperation('op-around', 'Around pocket', ['f-src-2'], 't-src-1'), setupId: around.id },
    ]
    return source
  }
  const merge = (currentProject: Project, sourceProject: Project) =>
    mergeCamjFolders({ currentProject, sourceProject, selectedFolderIds: ['fd-src-a'] })

  // X into X: imported, and the target's own Around setup is reused.
  const imported = merge(barTarget('x'), aroundSource('x'))
  const importedAround = imported.project.setups.filter((setup) => setup.kind === 'around')
  assert(importedAround.length === 1 && importedAround[0].id === 'target-around', 'X into X reuses the target Around setup')
  const aroundFeature = imported.project.features.find((feature) => feature.name === 'Slot')
  assert(aroundFeature?.authoringFace === 'around', 'an importable Around feature keeps its authoring face')
  const aroundOperation = imported.project.operations.find((entry) => entry.name === 'Around pocket')
  assert(aroundOperation?.setupId === 'target-around', 'its operation joins the reused Around setup')
  assert(imported.project.operations.some((entry) => entry.name === 'Top pocket'), 'the rest of the source comes too')
  assert(!imported.warnings.some((warning) => warning.includes('Around content was not imported')), 'X into X warns about nothing Around')
  const twice = merge(imported.project, aroundSource('x'))
  assert(twice.project.setups.filter((setup) => setup.kind === 'around').length === 1, 'a second X import still reuses one Around setup')

  // Y into X, X into Y and an Around source into a block: left out, warned,
  // and nothing else lost.
  for (const [label, target, source, missingAxis] of [
    ['Y into X', barTarget('x'), aroundSource('y'), 'Y'],
    ['X into Y', barTarget('y'), aroundSource('x'), 'X'],
    ['Around into a block', newProject('Target', 'mm'), aroundSource('x'), 'X'],
  ] as const) {
    const result = merge(target, source)
    assert(!result.project.features.some((feature) => feature.authoringFace === 'around'),
      `${label}: no Around feature is imported`)
    assert(!result.project.operations.some((entry) => entry.name === 'Around pocket'),
      `${label}: no Around operation is imported`)
    assert(result.project.features.some((feature) => feature.name === 'Outline'), `${label}: the Top features still import`)
    assert(result.project.operations.some((entry) => entry.name === 'Top pocket'), `${label}: the Top operations still import`)
    assert(result.project.setups.every((setup) => setup.kind !== 'around' || setup.id === 'target-around'),
      `${label}: no Around setup is created for the left-out work`)
    assert(result.warnings.some((warning) => warning.includes('Around content was not imported') && warning.includes(`along ${missingAxis}`)),
      `${label}: and the import says which bar it needed (${result.warnings.join(' | ')})`)
  }
}
testMergeAroundKind()

function testMergeSquareRotaryModel(): void {
  // #1016 C2-U1: a matching-axis square blank admits the generated-model
  // rotary pair (an ordinary Top-authored STL plus its rotary rough/finish),
  // while hand-drawn Around sheet geometry stays round-bar only. The matched
  // axis is part of the contract: a mismatch refuses the pair, never re-axes
  // it.
  const aroundSetup = (id: string, axis: 'x' | 'y'): MachiningSetup => ({
    id, name: 'Around', kind: 'around', orientation: { axis, angleDeg: 0 },
    indexing: 'manual', registration: [], notes: '', operationIds: [],
  })
  const squareTarget = (axis: 'x' | 'y'): Project => {
    const base = newProject('Square target', 'mm')
    return { ...base, stock: squareStock(40, 200, axis, { x: 10, y: 30 }) }
  }
  const modelSource = (axis: 'x' | 'y'): Project => {
    const base = newProject('Source', 'mm')
    const source = projectWithFeatures({
      ...base,
      featureFolders: [makeFolder('fd-src-a', 'Bracket')],
      featureTree: [{ type: 'folder', folderId: 'fd-src-a' }],
    }, [
      makeFeature({ id: 'f-src-1', name: 'Outline', folderId: 'fd-src-a' }),
      makeFeature({ id: 'f-src-2', name: 'Slot', folderId: 'fd-src-a' }),
      makeFeature({ id: 'f-src-model', name: 'Square to round Model', folderId: 'fd-src-a' }),
    ])
    source.stock = squareStock(40, 200, axis, { x: 10, y: 30 })
    source.tools = [makeTool('t-src-1', 'Endmill')]
    source.modelAssets = { 'mesh-model': makeMesh() }
    const modelInstance = source.features.find((feature) => feature.id === 'f-src-model')!
    source.featureDefinitions[modelInstance.definitionId] = {
      ...source.featureDefinitions[modelInstance.definitionId],
      kind: 'stl',
      operation: 'model',
      stl: { meshAssetId: 'mesh-model', scale: 1 },
    }
    source.features = source.features.map((feature) => (
      feature.id === 'f-src-2' ? { ...feature, authoringFace: 'around' as const } : feature
    ))
    const top = source.setups[0]
    const around = aroundSetup('src-around', axis)
    source.setups = [top, around]
    source.operations = [
      { ...makeOperation('op-top', 'Top pocket', ['f-src-1'], 't-src-1'), setupId: top.id },
      { ...makeOperation('op-rough', 'Rotary rough', ['f-src-model'], 't-src-1'), kind: 'rotary_rough', pass: 'rough', setupId: around.id },
      { ...makeOperation('op-finish', 'Rotary finish', ['f-src-model'], 't-src-1'), kind: 'rotary_finish', pass: 'finish', setupId: around.id },
      { ...makeOperation('op-around-line', 'Around line', ['f-src-2'], 't-src-1'), kind: 'follow_line', setupId: around.id },
    ]
    return source
  }
  const merge = (currentProject: Project, sourceProject: Project) =>
    mergeCamjFolders({ currentProject, sourceProject, selectedFolderIds: ['fd-src-a'] })

  // Matching square axis: the model, its asset and the rotary pair import; the
  // hand-drawn Around line is left out with an accurate warning.
  const imported = merge(squareTarget('x'), modelSource('x'))
  assert(imported.project.features.some((feature) => feature.name === 'Outline'), 'the ordinary Top feature imports')
  const model = imported.project.features.find((feature) => feature.name === 'Square to round Model')
  assert(model !== undefined, 'the generated model imports')
  const modelDefinition = model && imported.project.featureDefinitions[model.definitionId]
  assert(modelDefinition?.kind === 'stl' && modelDefinition.operation === 'model', 'the model keeps its ordinary definition')
  const meshAssetId = modelDefinition?.stl?.meshAssetId
  assert(meshAssetId !== undefined && imported.project.modelAssets[meshAssetId] !== undefined, 'and its mesh asset comes too')
  assert(imported.project.operations.some((entry) => entry.name === 'Top pocket'), 'the Top operation imports')
  assert(imported.project.operations.some((entry) => entry.name === 'Rotary rough'), 'rotary rough imports')
  assert(imported.project.operations.some((entry) => entry.name === 'Rotary finish'), 'rotary finish imports')
  assert(!imported.project.operations.some((entry) => entry.name === 'Around line'), 'the hand-drawn Around operation is left out')
  assert(!imported.project.features.some((feature) => feature.authoringFace === 'around'), 'and its feature too')
  const importedAround = imported.project.setups.filter((setup) => setup.kind === 'around')
  assert(importedAround.length === 1, 'exactly one Around setup carries the pair')
  assert(importedAround[0].orientation.axis === 'x', 'on the target blank axis')
  for (const name of ['Rotary rough', 'Rotary finish']) {
    assert(
      imported.project.operations.find((entry) => entry.name === name)?.setupId === importedAround[0].id,
      `${name} joins the imported Around setup`,
    )
  }
  assert(
    imported.warnings.some((warning) => warning.includes('Around content was not imported') && warning.includes('square')),
    `the warning is accurate for a square blank (${imported.warnings.join(' | ')})`,
  )
  assert(
    JSON.stringify(camjImportWarnings({
      currentProject: squareTarget('x'),
      sourceProject: modelSource('x'),
      selectedFolderIds: ['fd-src-a'],
    })) === JSON.stringify(imported.warnings),
    'camjImportWarnings shares the merge planner',
  )

  // Source mismatch: a Y source into an X blank refuses the Around work — the
  // hand-drawn feature and the rotary pair — and creates no Around setup.
  const mismatched = merge(squareTarget('x'), modelSource('y'))
  assert(!mismatched.project.features.some((feature) => feature.authoringFace === 'around'), 'no Around feature on a mismatch')
  assert(
    !mismatched.project.operations.some((entry) => entry.name === 'Rotary rough' || entry.name === 'Rotary finish'),
    'the rotary pair is refused on a mismatch, never transposed',
  )
  assert(mismatched.project.setups.every((setup) => setup.kind !== 'around'), 'and no Around setup is created')
  assert(mismatched.warnings.some((warning) => warning.includes('Around content was not imported')), 'with a warning')
  assert(mismatched.project.features.some((feature) => feature.name === 'Outline'), 'the rest of the folder still imports')
}
testMergeSquareRotaryModel()
