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
 * Outlines of rotated models saved before #832 (issue #1503): on load they
 * rejoin their mesh, in the place on the stock where the outline already was.
 *
 * Run with: npx tsx src/store/helpers/modelOutlineMigration.test.ts
 */

import { loadSTLTransformedGeometry } from '../../engine/csg'
import {
  applyModelOrientationToPositions,
  computeMeshBounds,
  orientImportedMesh,
  serializeImportedMesh,
  type ImportedTriangleMesh,
} from '../../engine/importedMesh'
import { translate } from '../../i18n/store'
import { inspectCamjString } from '../../import/camj'
import { extractImportedMeshProfileAndBounds } from '../../import/stl'
import {
  IDENTITY_MATRIX,
  getProfileBounds,
  newProject,
  type Matrix2D,
  type ModelOrientation,
  type Project,
  type SketchProfile,
} from '../../types/project'
import { useProjectStore } from '../projectStore'
import { alignRotatedModelOutlines } from './modelOutlineMigration'
import { decodeProjectFormat, normalizeProject } from './projectFormat'
import { resolveFeatureInstance } from './resolveFeatures'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

type Extents = [number, number, number, number]

function assertExtents(actual: Extents, expected: Extents, message: string, tolerance = 1e-3): void {
  assert(actual.every((value, i) => Math.abs(value - expected[i]) <= tolerance),
    `${message}: got ${actual.join(', ')}, expected ${expected.join(', ')}`)
}

/** A lopsided tetrahedron well away from its file's origin. */
function sourceMesh(offset = { x: 30, y: 12, z: 5 }): ImportedTriangleMesh {
  const corners = [[0, 0, 0], [20, 3, 1], [4, 11, 2], [7, 5, 16]]
  const positions = new Float32Array(
    corners.flatMap(([x, y, z]) => [x + offset.x, y + offset.y, z + offset.z]),
  )
  const index = new Uint32Array([0, 2, 1, 0, 1, 3, 1, 2, 3, 2, 0, 3])
  return { positions, index, bounds: computeMeshBounds(positions) }
}

/** The mesh as builds before #832 rotated it: about the file's origin. */
function rotatedTheOldWay(mesh: ImportedTriangleMesh, orientation: ModelOrientation): ImportedTriangleMesh {
  const positions = new Float32Array(mesh.positions)
  applyModelOrientationToPositions(positions, orientation)
  return { positions, index: mesh.index, bounds: computeMeshBounds(positions) }
}

interface FixtureOptions {
  orientation?: ModelOrientation
  scale?: number
  transforms?: Matrix2D[]
  mesh?: ImportedTriangleMesh
  rotate?: typeof rotatedTheOldWay
}

async function savedProject({
  orientation,
  scale = 1,
  transforms = [IDENTITY_MATRIX],
  mesh = sourceMesh(),
  rotate = rotatedTheOldWay,
}: FixtureOptions): Promise<Project> {
  const outline = await extractImportedMeshProfileAndBounds(orientation ? rotate(mesh, orientation) : mesh)
  assert(outline, 'the fixture mesh has an outline')
  const scaled = (point: { x: number, y: number }) => ({ x: point.x * scale, y: point.y * scale })
  const project = newProject('Rotated model', 'mm')
  project.modelAssets = { asset: serializeImportedMesh(mesh, 'stl') }
  project.featureDefinitions = {
    shape: {
      id: 'shape',
      kind: 'stl',
      profile: {
        ...outline.profile,
        start: scaled(outline.profile.start),
        segments: outline.profile.segments.map((segment) => ({ ...segment, to: scaled(segment.to) })),
      },
      dimensions: [],
      text: null,
      stl: {
        format: 'stl',
        meshAssetId: 'asset',
        scale,
        axisSwap: 'none',
        ...(orientation ? { orientation } : {}),
        silhouettePaths: outline.silhouettePaths.map((path) => path.map(scaled)),
      },
      operation: 'model',
    },
  }
  project.features = transforms.map((transform, i) => ({
    id: `model-${i}`,
    name: `Model ${i}`,
    definitionId: 'shape',
    transform,
    constraints: [],
    z_top: 10,
    z_bottom: 0,
    authoringFace: 'top',
    folderId: null,
    visible: true,
    locked: false,
  }))
  project.featureTree = project.features.map(({ id }) => ({ type: 'feature', featureId: id }))
  return project
}

/** What decoding a file gives: plain JSON in, migrated project out. */
function load(project: Project) {
  return decodeProjectFormat(JSON.parse(JSON.stringify(project)))
}

function outlineOnStock(project: Project, id: string): Extents {
  const feature = resolveFeatureInstance(project, id)
  assert(feature, `${id} resolves`)
  const { minX, maxX, minY, maxY } = getProfileBounds(feature.sketch.profile)
  return [minX, maxX, minY, maxY]
}

function silhouetteOnStock(project: Project, id: string): Extents {
  const points = (resolveFeatureInstance(project, id)?.stl?.silhouettePaths ?? []).flat()
  const xs = points.map(({ x }) => x)
  const ys = points.map(({ y }) => y)
  return [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
}

function meshOnStock(project: Project, id: string): Extents {
  const feature = resolveFeatureInstance(project, id)
  const geometry = feature && loadSTLTransformedGeometry(feature, project)
  assert(geometry, `${id} has a mesh`)
  const bounds = computeMeshBounds(new Float32Array(geometry.positions))
  return [bounds.minX, bounds.maxX, bounds.minY, bounds.maxY]
}

const X90: ModelOrientation = { rx: 90, ry: 0, rz: 0 }
const LION: ModelOrientation = { rx: -90, ry: 0, rz: 90 }
const ODD: ModelOrientation = { rx: 17, ry: -38, rz: 71 }
const turn = (degrees: number, e: number, f: number, size = 1): Matrix2D => {
  const cos = Math.cos((degrees * Math.PI) / 180) * size
  const sin = Math.sin((degrees * Math.PI) / 180) * size
  return { a: cos, b: sin, c: -sin, d: cos, e, f }
}
const MIRROR: Matrix2D = { a: -1, b: 0, c: 0, d: 1, e: 90, f: 4 }

// ---------------------------------------------------------------------------
// 1. Affected files: outline and mesh rejoin where the outline was
// ---------------------------------------------------------------------------

const affected: Array<[string, FixtureOptions]> = [
  ['90 degrees', { orientation: X90 }],
  ['90 degrees on two axes', { orientation: LION }],
  ['odd angles', { orientation: ODD }],
  ['a scaled model', { orientation: LION, scale: 25.4 }],
  ['a scaled model at odd angles', { orientation: ODD, scale: 0.4 }],
  ['a turned and enlarged placement', { orientation: ODD, transforms: [turn(30, 5, -8, 2.25)] }],
  ['a mirrored placement', { orientation: LION, transforms: [MIRROR] }],
  ['linked copies', { orientation: ODD, transforms: [IDENTITY_MATRIX, turn(-65, 40, 12), MIRROR] }],
]
for (const [label, options] of affected) {
  const saved = await savedProject(options)
  const opened = load(saved)
  assert(opened.modelOutlinesCorrected === 1, `${label}: one shape is corrected`)
  for (const { id } of saved.features) {
    const before = outlineOnStock(saved, id)
    const tolerance = 1e-3 * (options.scale ?? 1) + 1e-3
    assertExtents(outlineOnStock(opened.project, id), before, `${label}, ${id}: the outline stays put`, 1e-6)
    assertExtents(silhouetteOnStock(opened.project, id), before, `${label}, ${id}: the silhouette stays put`, 1e-6)
    assertExtents(meshOnStock(opened.project, id), before, `${label}, ${id}: the mesh joins the outline`, tolerance)
  }

  const reopened = load(opened.project)
  assert(reopened.modelOutlinesCorrected === 0, `${label}: the second load corrects nothing`)
  assert(JSON.stringify(reopened.project) === JSON.stringify(opened.project), `${label}: the second load changes nothing`)
}

// ---------------------------------------------------------------------------
// 2. Everything else keeps its geometry exactly
// ---------------------------------------------------------------------------

const today = (mesh: ImportedTriangleMesh, orientation: ModelOrientation) => orientImportedMesh(mesh, orientation)
const centred = sourceMesh()
const centre = {
  x: (centred.bounds.minX + centred.bounds.maxX) / 2,
  y: (centred.bounds.minY + centred.bounds.maxY) / 2,
  z: (centred.bounds.minZ + centred.bounds.maxZ) / 2,
}
const unaffected: Array<[string, Project]> = [
  ['never rotated', await savedProject({ transforms: [turn(30, 5, -8)] })],
  ['rotated today, 90 degrees', await savedProject({ orientation: LION, rotate: today })],
  ['rotated today, odd angles', await savedProject({ orientation: ODD, rotate: today, scale: 25.4 })],
  ['centre on the file origin', await savedProject({
    orientation: X90,
    mesh: sourceMesh({ x: 30 - centre.x, y: 12 - centre.y, z: 5 - centre.z }),
  })],
  ['an outline that matches neither way', await savedProject({
    orientation: LION,
    rotate: (mesh, orientation) => {
      const rotated = rotatedTheOldWay(mesh, orientation)
      const positions = rotated.positions.map((value) => value + 100)
      return { ...rotated, positions, bounds: computeMeshBounds(positions) }
    },
  })],
]
for (const [label, project] of unaffected) {
  const result = alignRotatedModelOutlines(project)
  assert(result.project === project && result.corrected === 0, `${label}: untouched`)
  const opened = load(project)
  assert(JSON.stringify(opened.project.featureDefinitions.shape.profile)
    === JSON.stringify(project.featureDefinitions.shape.profile), `${label}: the outline loads unchanged`)
  assert(JSON.stringify(opened.project.features[0].transform)
    === JSON.stringify(project.features[0].transform), `${label}: the placement loads unchanged`)
}

// A slice-projected outline that misses the mesh's tips is still in place.
{
  const project = await savedProject({ orientation: LION, rotate: today })
  const { minX, maxX, minY, maxY } = getProfileBounds(project.featureDefinitions.shape.profile)
  const shrink = ({ x, y }: { x: number, y: number }) => ({
    x: (minX + maxX) / 2 + (x - (minX + maxX) / 2) * 0.97,
    y: (minY + maxY) / 2 + (y - (minY + maxY) / 2) * 0.97,
  })
  const shape = project.featureDefinitions.shape
  shape.profile = {
    ...shape.profile,
    start: shrink(shape.profile.start),
    segments: shape.profile.segments.map((segment) => ({ ...segment, to: shrink(segment.to) })),
  }
  shape.stl!.silhouettePaths = shape.stl!.silhouettePaths!.map((path) => path.map(shrink))
  assert(alignRotatedModelOutlines(project).project === project, 'a short outline inside its mesh is untouched')
}

// A mesh that cannot be read is left alone rather than stopping the load.
{
  const project = await savedProject({ orientation: LION })
  project.modelAssets.asset = { ...project.modelAssets.asset, vertexCount: 999 }
  assert(alignRotatedModelOutlines(project).project === project, 'an unreadable mesh is untouched')
}

// ---------------------------------------------------------------------------
// 3. Control points move, and so does a stock made from the model
// ---------------------------------------------------------------------------

{
  const project = await savedProject({ orientation: LION })
  const shape = project.featureDefinitions.shape
  const { minX, maxX, minY, maxY } = getProfileBounds(shape.profile)
  const curved: SketchProfile = {
    closed: true,
    start: { x: minX, y: minY },
    segments: [
      { type: 'bezier', control1: { x: minX + 1, y: minY }, control2: { x: maxX - 1, y: minY }, to: { x: maxX, y: minY } },
      { type: 'line', to: { x: maxX, y: maxY } },
      { type: 'line', to: { x: minX, y: maxY } },
      { type: 'arc', center: { x: minX - 500, y: (minY + maxY) / 2 }, clockwise: true, to: { x: minX, y: minY } },
    ],
  }
  shape.profile = curved
  project.stock = { ...project.stock, sourceFeature: { ...project.features[0], id: 'blank' } }
  const { project: moved, corrected } = alignRotatedModelOutlines(project)
  assert(corrected === 1, 'the curved outline is corrected')
  const profile = moved.featureDefinitions.shape.profile
  const dx = profile.start.x - curved.start.x
  const dy = profile.start.y - curved.start.y
  assert(Math.hypot(dx, dy) > 1, 'the outline moved')
  profile.segments.forEach((segment, i) => {
    for (const [key, value] of Object.entries(curved.segments[i])) {
      if (typeof value !== 'object') continue
      const point = (segment as unknown as Record<string, { x: number, y: number }>)[key]
      assert(Math.abs(point.x - value.x - dx) < 1e-9 && Math.abs(point.y - value.y - dy) < 1e-9,
        `segment ${i} ${key} moves with the outline`)
    }
  })
  for (const instance of [moved.features[0], moved.stock.sourceFeature!]) {
    assert(Math.abs(instance.transform.e + dx) < 1e-9 && Math.abs(instance.transform.f + dy) < 1e-9,
      `${instance.id} is held in place`)
  }
}

// ---------------------------------------------------------------------------
// 4. The user is told once, on every way in
// ---------------------------------------------------------------------------

{
  const store = () => useProjectStore.getState()
  const message = translate('featureTree.properties.model.outlineCorrectedOnLoad')
  const saved = await savedProject({ orientation: LION, transforms: [IDENTITY_MATRIX, MIRROR] })
  store().openProjectFromText(JSON.stringify(saved), null)
  assert(store().loadWarning === message, 'opening an affected file says so once')
  store().clearLoadWarning()

  // Edits, undo and save normalize the project again and must stay quiet.
  const placed = JSON.stringify(store().project.features.map(({ transform }) => transform))
  store().setProjectName('Renamed')
  store().undo()
  assert(JSON.stringify(store().project.features.map(({ transform }) => transform)) === placed, 'undo moves nothing')
  const written = store().saveProject()
  assert(store().loadWarning === null, 'undo and save do not repeat the message')
  store().openProjectFromText(written, null)
  assert(store().loadWarning === null, 'the saved file opens without the message')
  assert(JSON.stringify(store().project.features.map(({ transform }) => transform)) === placed, 'the saved file opens in place')

  store().loadProject(saved, { loadWarning: 'Recovered.' })
  assert(store().loadWarning === `Recovered.\n\n${message}`, 'loadProject reports it too')

  const imported = translate('featureTree.properties.model.outlineCorrectedOnImport')
  assert(inspectCamjString(JSON.stringify(saved)).warnings.includes(imported), 'importing from the file reports it')
  assert(!inspectCamjString(written).warnings.includes(imported), 'importing from a corrected file does not')
}

// The rotated mesh cache is keyed by asset id, which repeats between projects.
{
  const first = await savedProject({ orientation: LION, mesh: sourceMesh({ x: 300, y: -90, z: 40 }) })
  const second = await savedProject({ orientation: LION })
  for (const project of [first, second]) {
    const opened = normalizeProject(project)
    assert(alignRotatedModelOutlines(opened).corrected === 0, 'each project is measured against its own mesh')
    assert(opened.featureDefinitions.shape !== project.featureDefinitions.shape
      && JSON.stringify(opened.features[0].transform) !== JSON.stringify(IDENTITY_MATRIX), 'and is corrected')
  }
}

console.log('modelOutlineMigration.test.ts: all assertions passed')
