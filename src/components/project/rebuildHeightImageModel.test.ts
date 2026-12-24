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
 * Editing a relief after import (issue #1508): the picture travels with the
 * project, and a rebuild changes the shape and nothing else.
 *
 * Run with: npx tsx src/components/project/rebuildHeightImageModel.test.ts
 */

import { Quaternion, Vector3 } from 'three'
import { computeMeshBounds } from '../../engine/importedMesh'
import { loadSTLTransformedGeometry } from '../../engine/csg'
import type { HeightImageSettings } from '../../import/heightImage/heightImage'
import { readHeightImage } from '../../import/heightImage/heightImage'
import type { MeshHeightImageFn } from '../../import/heightImage/heightImageClient'
import { meshHeightImage } from '../../import/heightImage/heightImageMesh'
import { MAX_SAVED_PICTURE_BYTES, saveHeightImage, savedHeightImageBytes } from '../../import/heightImage/savedHeightImage'
import { decodeProjectFormat } from '../../store/helpers/projectFormat'
import { resolveFeatureInstance } from '../../store/helpers/resolveFeatures'
import { useProjectStore } from '../../store/projectStore'
import { pngFile } from '../../test/pngFixtures'
import { newProject, type Project } from '../../types/project'
import { reorientImportedModel } from './importedModelArtifacts'
import { importModelFile } from './importModelFile'
import { prepareModelRotation } from './prepareModelLayFlat'
import { editableHeightImage, rebuildHeightImageModel } from './rebuildHeightImageModel'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

function near(actual: number, expected: number, message: string, tolerance = 0.03): void {
  assert(Math.abs(actual - expected) <= tolerance, `${message}: expected ${expected}, got ${actual}`)
}

const store = useProjectStore.getState
const meshHere: MeshHeightImageFn = async ({ image, settings, units }) => {
  const { positions, index } = meshHeightImage(image, settings, units)
  return { positions, index, bounds: computeMeshBounds(positions) }
}
const SETTINGS: HeightImageSettings = { width: 60, relief: 8, base: 4, smoothing: 0, invert: false }
const picture = pngFile({
  width: 60, height: 40, bitDepth: 16, colorType: 0,
  pixel: (x, y) => [Math.round(65535 * Math.max(0, 1 - Math.hypot(x - 20, y - 20) / 18))],
}).buffer
const image = await readHeightImage(picture)

async function importRelief(settings = SETTINGS): Promise<string> {
  const project = newProject('relief', 'mm')
  store().loadProject({ ...project, stock: { ...project.stock, thickness: 20 } })
  const [id] = await importModelFile({
    modelFormat: 'image', modelBuffer: new ArrayBuffer(0), fileName: 'dome.png',
    projectUnits: 'mm', sourceUnits: 'mm', axisSwap: 'none', silhouetteZSteps: '',
    heightImage: { image, settings, file: { fileName: 'dome.png', bytes: picture } },
    meshHeightImage: meshHere, onProgress: () => {},
  })
  return id
}

/** Where the model really stands, as the 3D view and toolpaths see it. */
function placed(project: Project, id: string) {
  const feature = resolveFeatureInstance(project, id)
  assert(feature, 'the feature exists')
  const mesh = loadSTLTransformedGeometry(feature, project)
  assert(mesh, 'the model loads')
  return computeMeshBounds(mesh.positions)
}

async function edit(id: string, settings: HeightImageSettings): Promise<Project> {
  return rebuildHeightImageModel(store().project, id, image, settings, { meshHeightImage: meshHere })
}

function commit(project: Project): void {
  assert(store().applyModelLayFlat(store().project, { project, needsIndependentCopies: false, overhang: false }, false), 'the rebuild commits')
}

// ── The picture is saved, reopened and merged with the relief ───────────
{
  const id = await importRelief({ ...SETTINGS, curve: [[0, 0], [0.5, 0.8], [1, 1]] })
  const reopened = decodeProjectFormat(JSON.parse(store().saveProject())).project
  const saved = editableHeightImage(reopened, id)
  assert(saved && saved.fileName === 'dome.png', 'the picture reopens with the project')
  assert(JSON.stringify(saved.settings.curve) === '[[0,0],[0.5,0.8],[1,1]]', 'the curve reopens')
  const bytes = savedHeightImageBytes(saved)
  assert(bytes && Buffer.from(bytes).equals(Buffer.from(picture)), 'the file bytes are unchanged')
  assert(reopened.version === newProject('x', 'mm').version, 'the project version does not change')

  const folder = store().addFeatureFolder('features')
  store().updateFeature(id, { folderId: folder })
  const source = store().project
  store().loadProject(newProject('target', 'mm'))
  const [mergedId] = store().importCamjFolders({ fileName: 'relief.camj', sourceProject: source, selectedFolderIds: [folder] })
  assert(mergedId && editableHeightImage(store().project, mergedId), 'the picture follows a .camj merge')
}

// ── A rebuild keeps the place and undoes in one step ────────────────────
{
  const id = await importRelief()
  store().updateFeature(id, { z_bottom: 5, z_top: 17 })
  const before = store().project
  const was = placed(before, id)
  const steps = store().history.past.length

  const curved = await edit(id, { ...SETTINGS, curve: [[0, 0], [0.2, 0.7], [1, 1]] })
  assert(store().project === before, 'building does not touch the project')
  commit(curved)
  const now = placed(store().project, id)
  for (const key of ['minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ'] as const) near(now[key], was[key], `curve only, ${key}`)
  assert(store().history.past.length === steps + 1, 'one undo step')
  assert(Object.keys(store().project.modelAssets).length === 1, 'the old mesh is dropped')

  commit(await edit(id, { ...SETTINGS, width: 30, relief: 4, base: 2 }))
  const resized = placed(store().project, id)
  near(resized.minX, was.minX, 'the left edge stays')
  near(resized.maxY, was.maxY, 'the lower edge stays')
  near(resized.minZ, 5, 'the underside stays')
  near(resized.maxX - resized.minX, 30, 'new width')
  near(resized.maxZ - resized.minZ, 6, 'new height')
  assert(editableHeightImage(store().project, id)?.settings.width === 30, 'the new settings are saved')

  store().undo()
  store().undo()
  const undone = placed(store().project, id)
  near(undone.maxX, was.maxX, 'undo restores the shape')
}

// ── Linked copies, a rotated relief, and a project changed to inches ────
{
  const id = await importRelief()
  const row = store().project.features.find((feature) => feature.id === id)
  assert(row, 'the relief exists')
  const copy = { ...row, id: 'copy', name: 'copy', transform: { ...row.transform, e: 100 }, z_bottom: 2, z_top: 14 }
  store().loadProject({ ...store().project, features: [...store().project.features, copy] })
  commit(await edit(id, { ...SETTINGS, relief: 2 }))
  const linked = store().project.features.find((feature) => feature.id === 'copy')
  near(Number(linked?.z_top), 8, 'a linked copy gets the new height above its own underside')
}
{
  const id = await importRelief()
  assert(await reorientImportedModel(id, { rx: 0, ry: 0, rz: 90 }), 'the relief turns')
  const was = placed(store().project, id)
  commit(await edit(id, { ...SETTINGS, curve: [[0, 0], [0.5, 0.2], [1, 1]] }))
  const now = placed(store().project, id)
  for (const key of ['minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ'] as const) near(now[key], was[key], `turned, ${key}`)

  // The Rotate model tool stores a new mesh; the relief must stay editable.
  const turned = await prepareModelRotation(
    store().project, [id], new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2), new AbortController().signal,
  )
  assert(turned && editableHeightImage(turned.project, id), 'Rotate model keeps the picture')
}
{
  const id = await importRelief()
  store().setUnits('inch', 'convert')
  const was = placed(store().project, id)
  const saved = editableHeightImage(store().project, id)
  near(saved?.settings.width ?? 0, 60 / 25.4, 'lengths are offered in project units', 1e-6)
  assert(saved, 'still editable')
  commit(await edit(id, { ...saved.settings, curve: [[0, 0], [0.5, 0.2], [1, 1]] }))
  const now = placed(store().project, id)
  for (const key of ['minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ'] as const) near(now[key], was[key], `inches, ${key}`, 0.002)
  near(editableHeightImage(store().project, id)?.settings.width ?? 0, 60 / 25.4, 'and saved in them', 1e-6)
}

// ── Limits and damaged data ─────────────────────────────────────────────
{
  assert(!saveHeightImage({ fileName: 'big.png', bytes: new ArrayBuffer(MAX_SAVED_PICTURE_BYTES + 1) }, SETTINGS), 'a huge picture is not kept')
  const id = await importRelief()
  const project = store().project
  const [assetId, asset] = Object.entries(project.modelAssets)[0]
  assert(asset.heightImage, 'the relief has its picture')
  for (const heightImage of [undefined, { ...asset.heightImage, settings: { ...asset.heightImage.settings, curve: [[0, 0]] as [number, number][] } }]) {
    const other = { ...project, modelAssets: { [assetId]: { ...asset, heightImage } } }
    assert(editableHeightImage(other, id) === null, 'a missing or damaged picture only removes the edit command')
    assert(decodeProjectFormat(JSON.parse(JSON.stringify(other))).project.features.length === 1, 'the project still opens')
  }
}

console.log('rebuildHeightImageModel.test.ts: all tests passed')
