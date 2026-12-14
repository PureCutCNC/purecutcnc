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
 * Post-import 3D model orientation (issue #241).
 *
 * The load-bearing assertion here is the rigid-rotation regression: rotating a
 * model must not change its proportions. A naive implementation that leaves
 * `z_top`/`z_bottom` alone passes every other check in this file and fails that
 * one, because the Z fit in `csg.ts` stretches the mesh to fill the band.
 */

import { deepStrictEqual } from 'node:assert'
import { defaultOperationForTarget } from '../store/helpers/operationDefaults'
import { activeSetup } from '../store/helpers/activeFace'
import { defaultSetupForFace } from '../store/helpers/provisionalSetup'
import { switchWorkspaceFace } from '../store/workspaceFace'
import { defaultTool } from '../types/project'
import { canonicalToSetupPoint, setupFrame } from './setupOrientation'
import { computeOperationToolpath } from './toolpaths/generateOperation'
import { liftImportedModel, modelLiftPlacement } from '../components/project/importedModelArtifacts'
import { prepareModelAxisAlignment, prepareModelLayFlat, prepareModelRotation } from '../components/project/prepareModelLayFlat'
import { alignModelZMeshes, layFlatModelPlacement, modelRotationFrame, modelRotationToReference, modelZAxisMarker } from '../store/helpers/modelLayFlat'
import { footprintCenter, modelPlacementBounds, modelPlacementFeatures, modelPlacementOverhang, stockAxisTarget } from '../store/helpers/modelPlacement'
import { moveDelta, rotateDelta } from '../store/helpers/instanceTransforms'
import { useProjectStore } from '../store/projectStore'
import { getStockBounds } from '../types/project'
import { convertProjectUnits } from '../utils/units'
import * as THREE from 'three'
import { newProject, rectProfile, IDENTITY_MATRIX, type ModelOrientation, type Operation, type Project } from '../types/project'
import { resolveFeatureInstance } from '../store/helpers/resolveFeatures'
import { buildFeatureMesh, buildFeatureSolid, getManifoldModule, loadSTLTransformedGeometry } from './csg'
import { THEME_PALETTES } from '../theme/palette'
import { computeMeshBounds, orientImportedMesh, serializeImportedMesh, type ImportedTriangleMesh } from './importedMesh'
import { assembleModelExportMesh } from './modelExport/assemble'
import {
  isIdentityModelOrientation,
  modelOrientationKey,
  modelOrientationMatrix4,
  normalizeModelOrientation,
  rotatePointByModelOrientation,
} from './importedModelTransform'

const threePalette = THEME_PALETTES.dark.three

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

function approx(left: number, right: number, epsilon = 1e-6): boolean {
  return Math.abs(left - right) <= epsilon
}

function assertApprox(actual: number, expected: number, label: string, epsilon = 1e-6): void {
  assert(approx(actual, expected, epsilon), `${label}: expected ${expected}, got ${actual}`)
}

/** Axis-aligned box spanning x∈[0,2], y∈[0,1], z∈[0,3] — three distinct extents. */
function makeBoxMesh(): ImportedTriangleMesh {
  const positions = new Float32Array([
    0, 0, 0, 2, 0, 0, 2, 1, 0, 0, 1, 0,
    0, 0, 3, 2, 0, 3, 2, 1, 3, 0, 1, 3,
  ])
  const index = new Uint32Array([
    0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7,
    0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5,
    2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7,
  ])
  return { positions, index, bounds: computeMeshBounds(positions) }
}

function offsetBoxMesh(dx: number, dy: number, dz: number): ImportedTriangleMesh {
  const mesh = makeBoxMesh()
  const positions = new Float32Array(mesh.positions)
  for (let i = 0; i < positions.length; i += 3) {
    positions[i] += dx
    positions[i + 1] += dy
    positions[i + 2] += dz
  }
  return { positions, index: mesh.index, bounds: computeMeshBounds(positions) }
}

function makeProject(
  orientation: ModelOrientation | undefined,
  zBottom: number,
  zTop: number,
  featureId = 'model',
  mesh = makeBoxMesh(),
): Project {
  const project = newProject('Model orientation', 'mm')
  const assetId = `model-asset-${featureId}`
  project.modelAssets = { [assetId]: serializeImportedMesh(mesh, 'stl') }
  project.featureDefinitions = {
    [featureId]: {
      id: featureId,
      kind: 'stl',
      profile: rectProfile(0, 0, 2, 1),
      dimensions: [],
      text: null,
      stl: {
        format: 'stl',
        scale: 1,
        axisSwap: 'none',
        orientation,
        meshAssetId: assetId,
        silhouettePaths: [[
          { x: 0, y: 0 }, { x: 2, y: 0 }, { x: 2, y: 1 }, { x: 0, y: 1 },
        ]],
      },
      operation: 'model',
    },
  }
  project.features = [{
    id: featureId,
    name: 'Model',
    definitionId: featureId,
    transform: IDENTITY_MATRIX,
    constraints: [],
    z_top: zTop,
    z_bottom: zBottom,
    authoringFace: 'top',
    folderId: null,
    visible: true,
    locked: false,
  }]
  return project
}

function positionBounds(positions: Float32Array) {
  let minX = Infinity, maxX = -Infinity
  let minY = Infinity, maxY = -Infinity
  let minZ = Infinity, maxZ = -Infinity
  for (let i = 0; i < positions.length; i += 3) {
    minX = Math.min(minX, positions[i]); maxX = Math.max(maxX, positions[i])
    minY = Math.min(minY, positions[i + 1]); maxY = Math.max(maxY, positions[i + 1])
    minZ = Math.min(minZ, positions[i + 2]); maxZ = Math.max(maxZ, positions[i + 2])
  }
  return { minX, maxX, minY, maxY, minZ, maxZ }
}

// ---------------------------------------------------------------------------
// 1. Rotation primitive: axis conventions and application order
// ---------------------------------------------------------------------------

const X90: ModelOrientation = { rx: 90, ry: 0, rz: 0 }
const Y90: ModelOrientation = { rx: 0, ry: 90, rz: 0 }
const Z90: ModelOrientation = { rx: 0, ry: 0, rz: 90 }

{
  const yAfterX = rotatePointByModelOrientation(X90, 0, 1, 0)
  assert(approx(yAfterX.x, 0) && approx(yAfterX.y, 0) && approx(yAfterX.z, 1),
    'rx=90 should map +Y to +Z')

  const zAfterY = rotatePointByModelOrientation(Y90, 0, 0, 1)
  assert(approx(zAfterY.x, 1) && approx(zAfterY.y, 0) && approx(zAfterY.z, 0),
    'ry=90 should map +Z to +X')

  const xAfterZ = rotatePointByModelOrientation(Z90, 1, 0, 0)
  assert(approx(xAfterZ.x, 0) && approx(xAfterZ.y, 1) && approx(xAfterZ.z, 0),
    'rz=90 should map +X to +Y')

  // Order is X, then Y, then Z. Composing the single-axis rotations by hand in
  // that order must reproduce the combined orientation; the reverse order gives
  // a different point, which is what makes this test meaningful.
  const combined: ModelOrientation = { rx: 90, ry: 90, rz: 0 }
  const step1 = rotatePointByModelOrientation(X90, 0, 1, 0)
  const step2 = rotatePointByModelOrientation(Y90, step1.x, step1.y, step1.z)
  const atOnce = rotatePointByModelOrientation(combined, 0, 1, 0)
  assert(approx(atOnce.x, step2.x) && approx(atOnce.y, step2.y) && approx(atOnce.z, step2.z),
    'combined orientation should equal X-then-Y composition')

  const reversedStep1 = rotatePointByModelOrientation(Y90, 0, 1, 0)
  const reversed = rotatePointByModelOrientation(X90, reversedStep1.x, reversedStep1.y, reversedStep1.z)
  assert(!approx(reversed.z, atOnce.z) || !approx(reversed.x, atOnce.x),
    'Y-then-X should differ from X-then-Y, otherwise the order test proves nothing')
}

// ---------------------------------------------------------------------------
// 2. Matrix form agrees with the point form
// ---------------------------------------------------------------------------

{
  const orientation: ModelOrientation = { rx: 33, ry: -71, rz: 12 }
  const matrix = modelOrientationMatrix4(orientation)
  const point = { x: 1.7, y: -0.4, z: 2.9 }
  const viaMatrix = {
    x: matrix[0] * point.x + matrix[4] * point.y + matrix[8] * point.z + matrix[12],
    y: matrix[1] * point.x + matrix[5] * point.y + matrix[9] * point.z + matrix[13],
    z: matrix[2] * point.x + matrix[6] * point.y + matrix[10] * point.z + matrix[14],
  }
  const viaPoint = rotatePointByModelOrientation(orientation, point.x, point.y, point.z)
  assertApprox(viaMatrix.x, viaPoint.x, 'matrix vs point rotation x')
  assertApprox(viaMatrix.y, viaPoint.y, 'matrix vs point rotation y')
  assertApprox(viaMatrix.z, viaPoint.z, 'matrix vs point rotation z')

  // Rigid: length preserved.
  const sourceLength = Math.hypot(point.x, point.y, point.z)
  const rotatedLength = Math.hypot(viaPoint.x, viaPoint.y, viaPoint.z)
  assertApprox(rotatedLength, sourceLength, 'rotation should preserve length')
}

// ---------------------------------------------------------------------------
// 3. Identity, normalization, and exact 90° round-trips
// ---------------------------------------------------------------------------

{
  assert(isIdentityModelOrientation(undefined), 'absent orientation is identity')
  assert(isIdentityModelOrientation({ rx: 0, ry: 0, rz: 0 }), 'zero orientation is identity')
  assert(isIdentityModelOrientation({ rx: 360, ry: -720, rz: 0 }), 'full turns are identity')
  assert(!isIdentityModelOrientation(X90), '90° is not identity')

  assert(normalizeModelOrientation({ rx: 0, ry: 0, rz: 0 }) === null,
    'identity normalizes to null so nothing is persisted')
  assert(normalizeModelOrientation({ rx: 4 * 90, ry: 0, rz: 0 }) === null,
    'four 90° turns round-trip exactly to identity')
  const wrapped = normalizeModelOrientation({ rx: 270, ry: 0, rz: 0 })
  assert(wrapped && wrapped.rx === -90, '270° should normalize to -90°')

  assert(modelOrientationKey(undefined) === 'none', 'absent orientation keys as none')
  assert(modelOrientationKey({ rx: 0, ry: 0, rz: 0 }) === 'none', 'identity keys as none')
  assert(modelOrientationKey(X90) !== modelOrientationKey(Y90),
    'different orientations must produce different cache keys')

  // Four exact quarter-turns applied to a vertex return it unchanged — this is
  // why the 90° cases short-circuit trig instead of going through Math.sin.
  let point = { x: 1, y: 2, z: 3 }
  for (let turn = 0; turn < 4; turn += 1) {
    point = rotatePointByModelOrientation(X90, point.x, point.y, point.z)
  }
  assert(point.x === 1 && point.y === 2 && point.z === 3,
    'four exact 90° X turns should return the original vertex bit-for-bit')
}

// ---------------------------------------------------------------------------
// 4. orientImportedMesh — bounds recomputed, identity is free
// ---------------------------------------------------------------------------

{
  const mesh = makeBoxMesh()
  assert(orientImportedMesh(mesh, undefined) === mesh, 'identity orientation returns the same mesh')
  assert(orientImportedMesh(mesh, { rx: 0, ry: 0, rz: 0 }) === mesh, 'zero orientation returns the same mesh')

  const rotated = orientImportedMesh(mesh, X90)
  assert(rotated !== mesh, 'a real rotation returns a new mesh')
  // The source bounds center (1, 0.5, 1.5) remains fixed.
  assertApprox(rotated.bounds.minX, 0, 'rotated minX')
  assertApprox(rotated.bounds.maxX, 2, 'rotated maxX')
  assertApprox(rotated.bounds.minY, -1, 'rotated minY')
  assertApprox(rotated.bounds.maxY, 2, 'rotated maxY')
  assertApprox(rotated.bounds.minZ, 1, 'rotated minZ')
  assertApprox(rotated.bounds.maxZ, 2, 'rotated maxZ')
  assert(mesh.bounds.maxZ === 3, 'the source mesh must not be mutated in place')
}

// ---------------------------------------------------------------------------
// 5. Rigid rotation through every geometry consumer (D3 regression)
// ---------------------------------------------------------------------------

const manifold = await getManifoldModule()

{
  // The box is 2 × 1 × 3. Rotated 90° about X it becomes 2 × 3 × 1, so a rigid
  // rotation is one whose Z band is exactly 1 unit tall. This is the band the
  // reorient commit computes; here we assert the geometry consumers honour it.
  const project = makeProject(X90, 2, 3, 'rigid')
  const feature = resolveFeatureInstance(project, 'rigid')
  assert(feature, 'rotated model should resolve')

  const transformed = loadSTLTransformedGeometry(feature, project)
  assert(transformed, 'rotated transformed geometry should load')
  const bounds = positionBounds(transformed.positions)
  assertApprox(bounds.maxX - bounds.minX, 2, 'rotated X extent')
  assertApprox(bounds.maxY - bounds.minY, 3, 'rotated Y extent')
  assertApprox(bounds.maxZ - bounds.minZ, 1, 'rotated Z extent — a squashed model fails here')
  assertApprox(bounds.minZ, 2, 'rotated geometry sits on its z_bottom')
  assertApprox(bounds.maxZ, 3, 'rotated geometry reaches its z_top')
  assertApprox(bounds.minY, -1, 'rotated geometry Y min')
  assertApprox(bounds.maxY, 2, 'rotated geometry Y max')

  // Preview world axes are (modelX, modelZ, modelY) after rotateX(-π/2) and the
  // final Z flip, mirroring the mapping asserted in importedModelTransform.test.
  const preview = buildFeatureMesh(project, feature, false, false, undefined, threePalette)
  preview.updateMatrixWorld(true)
  const previewBounds = new THREE.Box3().setFromObject(preview)
  assertApprox(previewBounds.min.x, bounds.minX, 'preview X min matches CAM geometry')
  assertApprox(previewBounds.max.x, bounds.maxX, 'preview X max matches CAM geometry')
  assertApprox(previewBounds.min.y, bounds.minZ, 'preview Z min matches CAM geometry')
  assertApprox(previewBounds.max.y, bounds.maxZ, 'preview Z max matches CAM geometry')
  assertApprox(previewBounds.min.z, bounds.minY, 'preview Y min matches CAM geometry')
  assertApprox(previewBounds.max.z, bounds.maxY, 'preview Y max matches CAM geometry')

  const solid = buildFeatureSolid(manifold, project, feature)
  assert(solid, 'rotated CSG solid should build')
  const solidBounds = solid.boundingBox()
  assertApprox(solidBounds.min[0], bounds.minX, 'solid X min matches CAM geometry')
  assertApprox(solidBounds.max[0], bounds.maxX, 'solid X max matches CAM geometry')
  assertApprox(solidBounds.min[1], bounds.minY, 'solid Y min matches CAM geometry')
  assertApprox(solidBounds.max[1], bounds.maxY, 'solid Y max matches CAM geometry')
  assertApprox(solidBounds.min[2], bounds.minZ, 'solid Z min matches CAM geometry')
  assertApprox(solidBounds.max[2], bounds.maxZ, 'solid Z max matches CAM geometry')
  solid.delete()
}

// ---------------------------------------------------------------------------
// 6. Offset and separate bodies retain their own placement across consumers
// ---------------------------------------------------------------------------

// Each body uses its own original bounds, even when source coordinates are
// offset. The committed Z band reseats the rotated mesh at its intended lift.
for (const [bodyIndex, source] of [
  offsetBoxMesh(40, 25, 7),
  offsetBoxMesh(70, 45, 11),
].entries()) {
  const originalCenterX = (source.bounds.minX + source.bounds.maxX) / 2
  const originalCenterY = (source.bounds.minY + source.bounds.maxY) / 2
  const firstX = orientImportedMesh(source, X90)
  orientImportedMesh(source, Y90)
  const secondX = orientImportedMesh(source, X90)
  assert(firstX.positions.every((value, i) => value === secondX.positions[i]),
    `body ${bodyIndex}: repeated edits must derive from the original mesh`)

  for (const [axis, orientation] of [['X', X90], ['Y', Y90], ['Z', Z90]] as const) {
    const oriented = orientImportedMesh(source, orientation)
    assertApprox((oriented.bounds.minX + oriented.bounds.maxX) / 2, originalCenterX,
      `body ${bodyIndex} ${axis}: sketch X center`)
    assertApprox((oriented.bounds.minY + oriented.bounds.maxY) / 2, originalCenterY,
      `body ${bodyIndex} ${axis}: sketch Y center`)

    const height = oriented.bounds.maxZ - oriented.bounds.minZ
    const project = makeProject(orientation, 4, 4 + height, `body-${bodyIndex}-${axis}`, source)
    const feature = resolveFeatureInstance(project, `body-${bodyIndex}-${axis}`)
    assert(feature, `${axis}: model should resolve`)
    const cam = loadSTLTransformedGeometry(feature, project)
    assert(cam, `${axis}: CAM geometry should load`)
    const bounds = positionBounds(cam.positions)
    assertApprox(bounds.minX, oriented.bounds.minX, `${axis}: CAM X min`)
    assertApprox(bounds.maxX, oriented.bounds.maxX, `${axis}: CAM X max`)
    assertApprox(bounds.minY, oriented.bounds.minY, `${axis}: CAM Y min`)
    assertApprox(bounds.maxY, oriented.bounds.maxY, `${axis}: CAM Y max`)
    assertApprox(bounds.minZ, 4, `${axis}: reseated bottom`)
    assertApprox(bounds.maxZ, 4 + height, `${axis}: rigid rotated height`)

    const preview = buildFeatureMesh(project, feature, false, false, undefined, threePalette)
    preview.updateMatrixWorld(true)
    const previewBounds = new THREE.Box3().setFromObject(preview)
    assertApprox(previewBounds.min.x, bounds.minX, `${axis}: preview X min`)
    assertApprox(previewBounds.max.x, bounds.maxX, `${axis}: preview X max`)
    assertApprox(previewBounds.min.y, bounds.minZ, `${axis}: preview Z min`)
    assertApprox(previewBounds.max.y, bounds.maxZ, `${axis}: preview Z max`)
    assertApprox(previewBounds.min.z, bounds.minY, `${axis}: preview Y min`)
    assertApprox(previewBounds.max.z, bounds.maxY, `${axis}: preview Y max`)

    const exported = await assembleModelExportMesh(project, {
      includeImportedMeshes: true,
      curveQuality: 'normal',
    })
    const exportBounds = positionBounds(exported.mesh.positions)
    assertApprox(exportBounds.minX, bounds.minX, `${axis}: export X min`)
    assertApprox(exportBounds.maxX, bounds.maxX, `${axis}: export X max`)
    assertApprox(exportBounds.minY, -bounds.maxY, `${axis}: export Y min`)
    assertApprox(exportBounds.maxY, -bounds.minY, `${axis}: export Y max`)
    assertApprox(exportBounds.minZ, bounds.minZ, `${axis}: export Z min`)
    assertApprox(exportBounds.maxZ, bounds.maxZ, `${axis}: export Z max`)
  }
}

// ---------------------------------------------------------------------------
// 6b. Scale ≠ 1 with a translated instance: preview still matches CAM (#1412)
// ---------------------------------------------------------------------------

{
  // An inch project converted to mm sets `stl.scale` to 25.4 and scales the
  // instance translation, while the asset stays in inches. The preview must
  // rotate about the mesh-local centre before scaling, exactly as CAM does;
  // scaling first slid the drawn model away from its toolpaths.
  for (const [axis, orientation] of [['X', X90], ['Y', Y90], ['Z', Z90], ['bust', { rx: 0, ry: 180, rz: -90 }]] as const) {
    const source = offsetBoxMesh(1.5, -0.5, 0.25)
    const oriented = orientImportedMesh(source, orientation)
    const height = oriented.bounds.maxZ - oriented.bounds.minZ
    const id = `scaled-${axis}`
    const inch = makeProject(orientation, 0.5, 0.5 + height, id, source)
    inch.meta.units = 'inch'
    inch.features[0].transform = { ...IDENTITY_MATRIX, e: 0.75, f: -0.4 }
    const project = convertProjectUnits(inch, 'mm')
    const definition = project.featureDefinitions[id]
    assertApprox(definition.stl?.scale ?? 1, 25.4, `${axis}: converted scale`)

    const feature = resolveFeatureInstance(project, id)
    assert(feature, `${axis}: scaled model should resolve`)
    const cam = loadSTLTransformedGeometry(feature, project)
    assert(cam, `${axis}: scaled CAM geometry should load`)
    const bounds = positionBounds(cam.positions)
    assertApprox(bounds.minX, (oriented.bounds.minX + 0.75) * 25.4, `${axis}: CAM X min in mm`, 1e-3)
    assertApprox(bounds.minY, (oriented.bounds.minY - 0.4) * 25.4, `${axis}: CAM Y min in mm`, 1e-3)

    const preview = buildFeatureMesh(project, feature, false, false, undefined, threePalette)
    preview.updateMatrixWorld(true)
    const previewBounds = new THREE.Box3().setFromObject(preview)
    const eps = 1e-3
    assertApprox(previewBounds.min.x, bounds.minX, `${axis}: scaled preview X min`, eps)
    assertApprox(previewBounds.max.x, bounds.maxX, `${axis}: scaled preview X max`, eps)
    assertApprox(previewBounds.min.y, bounds.minZ, `${axis}: scaled preview Z min`, eps)
    assertApprox(previewBounds.max.y, bounds.maxZ, `${axis}: scaled preview Z max`, eps)
    assertApprox(previewBounds.min.z, bounds.minY, `${axis}: scaled preview Y min`, eps)
    assertApprox(previewBounds.max.z, bounds.maxY, `${axis}: scaled preview Y max`, eps)
  }
}

// ---------------------------------------------------------------------------
// 7. A Z band that does not match the rotated height still fits, as before
// ---------------------------------------------------------------------------

{
  // Orientation must not change the meaning of the Z fit itself — a band of a
  // different height still stretches the model, exactly as it does unrotated.
  // (The reorient commit is what keeps the band honest; this guards against
  // accidentally hard-coding rigid behaviour into the geometry layer.)
  const project = makeProject(X90, 0, 5, 'stretched')
  const feature = resolveFeatureInstance(project, 'stretched')
  assert(feature, 'stretched model should resolve')
  const transformed = loadSTLTransformedGeometry(feature, project)
  assert(transformed, 'stretched geometry should load')
  const bounds = positionBounds(transformed.positions)
  assertApprox(bounds.maxZ - bounds.minZ, 5, 'Z band still governs the fitted height')
  assertApprox(bounds.maxY - bounds.minY, 3, 'XY is unaffected by the Z fit')
}

// ---------------------------------------------------------------------------
// 8. Cache key includes orientation (stale-geometry guard)
// ---------------------------------------------------------------------------

{
  // Same feature id, same Z band, same asset — only the orientation differs.
  // If orientation were missing from stlTransformedGeometryCacheKey the second
  // call would hand back the first call's geometry.
  const unrotated = makeProject(undefined, 1, 4, 'cached')
  const unrotatedFeature = resolveFeatureInstance(unrotated, 'cached')
  assert(unrotatedFeature, 'unrotated model should resolve')
  const first = loadSTLTransformedGeometry(unrotatedFeature, unrotated)
  assert(first, 'unrotated geometry should load')
  const firstBounds = positionBounds(first.positions)
  assertApprox(firstBounds.maxY - firstBounds.minY, 1, 'unrotated Y extent')

  const rotated = makeProject(X90, 1, 4, 'cached')
  const rotatedFeature = resolveFeatureInstance(rotated, 'cached')
  assert(rotatedFeature, 'rotated model should resolve')
  const second = loadSTLTransformedGeometry(rotatedFeature, rotated)
  assert(second, 'rotated geometry should load')
  const secondBounds = positionBounds(second.positions)
  assertApprox(secondBounds.maxY - secondBounds.minY, 3,
    'rotated Y extent — equal to the unrotated one means a stale cache hit')
}

console.log('Model orientation tests passed')

function placementFixture(): Project {
  const project = makeProject({ rx: 22, ry: 11, rz: 37 }, 2, 5)
  project.stock.profile = rectProfile(-10, -20, 40, 35)
  const first = project.features[0]
  first.transform = rotateDelta({ x: 0, y: 0 }, Math.PI / 6)
  project.features.push({
    ...first, id: 'second', transform: moveDelta(6, 4), z_top: 7, z_bottom: 4,
  }, {
    ...first, id: 'linked-outside-selection', transform: moveDelta(16, -14),
  })
  return project
}

function placedGeometry(project: Project, id: string) {
  const row = resolveFeatureInstance(project, id)
  const mesh = row && loadSTLTransformedGeometry(row, project)
  assert(mesh, `mesh for ${id}`)
  return mesh
}

function checkCenteredGroup() {
  for (const units of ['mm', 'inch'] as const) {
    const input = placementFixture()
    useProjectStore.getState().loadProject(units === 'inch' ? convertProjectUnits(input, 'inch') : input)
    const ids = ['model', 'second']
    const before = useProjectStore.getState().project
    const first = placedGeometry(before, ids[0])
    const second = placedGeometry(before, ids[1])
    const outside = placedGeometry(before, 'linked-outside-selection')
    assert(useProjectStore.getState().startModelPlacement(ids, 'center') === 'fits', 'centered group fits')
    const after = useProjectStore.getState().project
    const models = modelPlacementFeatures(after, ids)
    assert(models, 'centered group is still two imported bodies')
    const bounds = modelPlacementBounds(after, models)
    assert(bounds, 'centered mesh bounds')
    const actual = footprintCenter(bounds)
    const expected = footprintCenter(getStockBounds(after.stock))
    assertApprox(actual.x, expected.x, 'center X')
    assertApprox(actual.y, expected.y, 'center Y')
    const afterFirst = placedGeometry(after, ids[0])
    const afterSecond = placedGeometry(after, ids[1])
    assert(afterFirst !== first, 'transformed mesh cache invalidated')
    for (let i = 0; i < 3; i++) {
      assertApprox(afterFirst.positions[i] - first.positions[i], afterSecond.positions[i] - second.positions[i], 'one translation for every body')
    }
    assertApprox(afterFirst.positions[2], first.positions[2], 'centering preserves Z')
    assert(placedGeometry(after, 'linked-outside-selection').positions.every((n, i) => n === outside.positions[i]), 'unselected linked body stays put')
    useProjectStore.getState().startModelPlacement(ids, 'center')
    assert(useProjectStore.getState().history.past.length === 1, 'a second center adds no history')
    useProjectStore.getState().undo()
    assertApprox(placedGeometry(useProjectStore.getState().project, ids[0]).positions[0], first.positions[0], 'undo restores the first pose')
    useProjectStore.getState().redo()
    assertApprox(placedGeometry(useProjectStore.getState().project, ids[0]).positions[0], afterFirst.positions[0], 'redo restores the centered pose')
    useProjectStore.getState().loadProject(JSON.parse(JSON.stringify(after)) as Project)
    assertApprox(placedGeometry(useProjectStore.getState().project, ids[0]).positions[0], afterFirst.positions[0], 'center persists on reload')
  }
}

function checkAxisAndOutline() {
  const project = placementFixture()
  useProjectStore.getState().loadProject(project)
  const store = useProjectStore.getState()
  const ids = ['model', 'second']
  const start = { x: 2, y: 3 }
  const end = { x: 9, y: 8 }
  const target = stockAxisTarget(start, end, 'y', true)
  assert(target && target.x === start.x && target.y < start.y, 'reversed target follows Y')
  assert(stockAxisTarget(start, start, 'x', false) === null, 'coincident points are rejected')
  const before = placedGeometry(store.project, ids[0]).positions
  store.startModelPlacement(ids, 'align')
  store.setPendingTransformReferenceStart(start)
  store.setPendingTransformReferenceEnd(end)
  store.completePendingTransform(target)
  const after = useProjectStore.getState().project
  const aligned = placedGeometry(after, ids[0]).positions
  assertApprox(aligned[2], before[2], 'planar alignment preserves mesh height')
  const oldPose = store.project.features[0].transform
  const newPose = after.features[0].transform
  const localX = oldPose.a * (end.x - start.x) + oldPose.b * (end.y - start.y)
  const localY = oldPose.c * (end.x - start.x) + oldPose.d * (end.y - start.y)
  assertApprox(newPose.a * localX + newPose.c * localY, 0, 'aligned reference X component')
  assert(newPose.b * localX + newPose.d * localY < 0, 'aligned reference follows requested Y direction')

  const shaped = makeProject(undefined, 0, 3)
  shaped.stock.profile = {
    start: { x: -2, y: -2 }, closed: true,
    segments: [
      { type: 'line', to: { x: 4, y: -2 } }, { type: 'line', to: { x: 4, y: 3 } },
      { type: 'line', to: { x: 3, y: 3 } }, { type: 'line', to: { x: 3, y: -1 } },
      { type: 'line', to: { x: -1, y: -1 } }, { type: 'line', to: { x: -1, y: 3 } },
      { type: 'line', to: { x: -2, y: 3 } }, { type: 'line', to: { x: -2, y: -2 } },
    ],
  }
  const models = modelPlacementFeatures(shaped, ['model'])
  assert(models, 'shaped blank model')
  assert(modelPlacementOverhang(shaped, models, IDENTITY_MATRIX), 'a concave blank warns even when its bounding box contains the footprint')
  shaped.features[0].locked = true
  store.loadProject(shaped)
  assert(useProjectStore.getState().startModelPlacement(['model'], 'center') === 'unavailable', 'locked model is refused')
}

function modelPlane(mesh: { positions: Float32Array }, top = false) {
  const { positions } = mesh
  return (top ? [4, 5, 7] : [0, 1, 3]).map((i) => ({
    x: positions[i * 3], y: positions[i * 3 + 1], z: positions[i * 3 + 2],
  }))
}

function tiltedNeckFixture(): Project {
  const mesh = makeBoxMesh()
  const positions = Float32Array.from(mesh.positions, (value, i) => value * [40, 10, 2][i % 3])
  // One thicker end and uneven triangulation on the broad underside.
  positions[5 * 3 + 2] += 4
  positions[6 * 3 + 2] += 4
  const extended = Float32Array.from([...positions, 50, 5, 0])
  const index = Uint32Array.from([0, 2, 8, 2, 1, 8, 1, 0, 8, ...mesh.index.slice(3)])
  const neckMesh = { positions: extended, index, bounds: computeMeshBounds(extended) }
  const orientation = { rx: 0, ry: -12, rz: 0 }
  const bounds = orientImportedMesh(neckMesh, orientation).bounds
  const project = makeProject(orientation, 7, 7 + bounds.maxZ - bounds.minZ, 'model', neckMesh)
  project.stock.profile = rectProfile(-30, -20, 180, 80)
  project.stock.thickness = 55
  const first = project.features[0]
  project.features.push({
    ...first, id: 'second', transform: moveDelta(8, 18), z_bottom: 25, z_top: Number(first.z_top) + 18,
  }, {
    ...first, id: 'linked-outside-selection', transform: moveDelta(25, -14),
  })
  return project
}

async function checkLayFlatPlacement() {
  const input = tiltedNeckFixture()
  const store = useProjectStore.getState()
  store.loadProject(input)
  const source = useProjectStore.getState().project
  const ids = ['model', 'second']
  const first = placedGeometry(source, ids[0])
  const second = placedGeometry(source, ids[1])
  assert(Math.abs(modelPlane(first)[0].z - modelPlane(first)[1].z) > 10, 'neck starts visibly pitched')
  const result = await prepareModelLayFlat(source, ids, new AbortController().signal)
  assert(result && result.needsIndependentCopies, 'lay-flat draft requires approval to unlink shared definitions')
  assert(!store.applyModelLayFlat(source, result, false), 'unconfirmed draft cannot alter a linked model')
  assert(useProjectStore.getState().project === source, 'preview changes no project state')
  assert(store.applyModelLayFlat(source, result, true), 'lay-flat draft commits')
  const after = useProjectStore.getState().project
  const aligned = placedGeometry(after, ids[0])
  const alignedSecond = placedGeometry(after, ids[1])
  const level = modelPlane(aligned)
  assertApprox(level[0].z, level[1].z, 'lay flat removes pitch')
  assertApprox(level[0].z, level[2].z, 'lay flat levels across the width')
  assertApprox(level[0].z, 0, 'the broad underside makes contact with the stock')
  assertApprox(level[0].y, level[1].y, 'lay flat keeps the stock X heading')
  assertApprox(Math.min(computeMeshBounds(aligned.positions).minZ, computeMeshBounds(alignedSecond.positions).minZ), 0, 'whole selection seats at the base')
  const gap = (a: Float32Array, b: Float32Array) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
  assertApprox(gap(aligned.positions, alignedSecond.positions), gap(first.positions, second.positions), 'rigid tilt preserves assembly spacing', 1e-5)
  const centerX = (...bodies: ReturnType<typeof placedGeometry>[]) => {
    const boxes = bodies.map((body) => computeMeshBounds(body.positions))
    return (Math.min(...boxes.map((box) => box.minX)) + Math.max(...boxes.map((box) => box.maxX))) / 2
  }
  assertApprox(centerX(aligned, alignedSecond), centerX(first, second), 'layout retains the selection XY centre', 1e-5)
  assert(after.features[2].definitionId === source.features[2].definitionId, 'unselected linked copy keeps its definition')
  assert(after.features[0].definitionId !== source.features[0].definitionId, 'selected copy is independent')
  assert(!store.applyModelLayFlat(source, result, true), 'stale draft cannot commit twice')
  store.undo()
  assert(useProjectStore.getState().project.features[0].definitionId === source.features[0].definitionId, 'one undo restores original linkage')
  store.redo()
  store.loadProject(JSON.parse(JSON.stringify(after)) as Project)
  const reloaded = useProjectStore.getState().project
  assertApprox(modelPlane(placedGeometry(reloaded, ids[0]))[0].z, level[0].z, 'laid-flat pose survives reload')

}

checkCenteredGroup()
checkAxisAndOutline()
await checkLayFlatPlacement()

function checkBottomSeating() {
  const project = makeProject({ rx: 0, ry: 15, rz: 0 }, 2, 5)
  project.stock.thickness = 12
  for (const feature of project.features) feature.authoringFace = 'bottom'
  useProjectStore.getState().loadProject(project)
  assert(switchWorkspaceFace('bottom'), 'Bottom can be selected')
  const bottom = useProjectStore.getState().project
  const frame = setupFrame(activeSetup(bottom).orientation, bottom.stock)
  const placement = layFlatModelPlacement(bottom, ['model'])
  assert(placement && 'pose' in placement, 'Bottom finds the broad supporting face')
  const mesh = placement.pose.bodies.get('model')
  assert(mesh, 'Bottom body geometry exists')
  const alignedPlane = modelPlane(mesh, true).map((point) => canonicalToSetupPoint(point, frame))
  assertApprox(alignedPlane[0].z, alignedPlane[1].z, 'Bottom resting plane aligns with stock')
  assertApprox(alignedPlane[0].z, alignedPlane[2].z, 'Bottom resting plane aligns across the stock')
  assertApprox(mesh.bounds.maxZ, bottom.stock.thickness, 'Bottom model seats at the active setup base')
}

function checkStraightDrop() {
  const sphere = new THREE.SphereGeometry(12, 28, 14)
  const positions = new Float32Array(sphere.getAttribute('position').array)
  const index = new Uint32Array(sphere.index!.array)
  sphere.dispose()
  const initial = makeProject({ rx: 9, ry: 13, rz: 17 }, 9, 33, 'model',
    { positions, index, bounds: computeMeshBounds(positions) })
  const first = initial.features[0]
  initial.features.push({ ...first, id: 'linked', z_bottom: 18, z_top: 42 })
  for (const side of ['top', 'bottom'] as const) {
    for (const feature of initial.features) feature.authoringFace = side
    useProjectStore.getState().loadProject(initial)
    if (side === 'bottom') assert(switchWorkspaceFace('bottom'), 'Bottom can be selected for straight drop')
    const source = useProjectStore.getState().project
    const placement = layFlatModelPlacement(source, ['model'])
    assert(placement && 'draft' in placement && placement.draft.keptAngle, 'a curved underside keeps its current angle')
    const { project, needsIndependentCopies } = placement.draft
    assert(!needsIndependentCopies && project.featureDefinitions === source.featureDefinitions, 'a drop preserves the linked definition')
    assert(project.features[1] === source.features[1], 'a drop leaves the unselected copy unchanged')
    const before = computeMeshBounds(placedGeometry(source, 'model').positions)
    const after = computeMeshBounds(placedGeometry(project, 'model').positions)
    assertApprox(after.maxZ - after.minZ, before.maxZ - before.minZ, 'a drop does not change the model height', 1e-5)
    assertApprox(after.minX, before.minX, 'a drop leaves the model XY position')
    assertApprox(side === 'top' ? after.minZ : after.maxZ, side === 'top' ? 0 : project.stock.thickness,
      'a drop stops at the active setup base')
  }
}

function checkPlacedToolpath() {
  const project = makeProject(undefined, 0, 3)
  project.stock.profile = rectProfile(-4, -6, 24, 20)
  project.stock.thickness = 5
  project.tools = [{ ...defaultTool('mm', 1), diameter: 0.5, maxCutDepth: 10 }]
  const op = defaultOperationForTarget(project, 'finish_surface', 'finish', { source: 'features', featureIds: ['model'] }, 0)
  project.operations = [op]
  useProjectStore.getState().loadProject(project)
  const before = useProjectStore.getState().project
  const firstPath = computeOperationToolpath(before, before.operations[0])?.result
  assert(firstPath && firstPath.moves.length > 0 && firstPath.bounds, 'toolpath generates before placement')
  assert(useProjectStore.getState().startModelPlacement(['model'], 'center') === 'fits', 'machining fixture centers')
  const after = useProjectStore.getState().project
  const nextPath = computeOperationToolpath(after, after.operations[0])?.result
  assert(nextPath && nextPath.moves.length > 0 && nextPath.bounds, 'toolpath regenerates on the centered model')
  assert(nextPath.bounds.minX - firstPath.bounds.minX > 5, 'regenerated finish follows the translated model')
}

checkBottomSeating()
checkStraightDrop()
checkPlacedToolpath()

function checkSunkenModelToolpaths() {
  const box = makeBoxMesh()
  const positions = box.positions.map((value, index) => index % 3 === 2 ? value + box.positions[index - 2] * 0.8 : value)
  const mesh = { ...box, positions, bounds: computeMeshBounds(positions) }
  const strategies: Array<Pick<Operation, 'kind' | 'pocketPattern'>> = [
    { kind: 'rough_surface', pocketPattern: 'offset' },
    { kind: 'rough_surface', pocketPattern: 'seeded_offset' },
    { kind: 'finish_surface', pocketPattern: 'parallel' },
    { kind: 'finish_surface', pocketPattern: 'constant_scallop' },
    { kind: 'finish_surface', pocketPattern: 'waterline' },
    { kind: 'finish_surface_cleanup', pocketPattern: 'offset' },
  ]

  for (const face of ['top', 'bottom'] as const) {
    const fixture = makeProject(undefined, 0, mesh.bounds.maxZ, 'model', mesh)
    fixture.stock.thickness = 2
    fixture.setups = [defaultSetupForFace('top'), defaultSetupForFace('bottom', fixture)]
    fixture.features[0].authoringFace = face
    fixture.tools = [{ ...defaultTool('mm', 1), type: 'ball_endmill', diameter: 0.25, maxCutDepth: 10 }]
    useProjectStore.getState().loadProject(fixture)
    assert(switchWorkspaceFace(face), `select the ${face} setup for Lift`)

    const before = useProjectStore.getState().project
    const frame = setupFrame(activeSetup(before).orientation, before.stock)
    const beforeGeometry = placedGeometry(before, 'model')
    liftImportedModel('model', -3.5)
    const partiallySunken = useProjectStore.getState().project
    const model = resolveFeatureInstance(partiallySunken, 'model')
    assert(model, 'resolved model after lift')
    assertApprox(modelLiftPlacement(partiallySunken, model).bottom, -3.5, `${face} Lift reads back in setup coordinates`)
    deepStrictEqual(partiallySunken.featureDefinitions, before.featureDefinitions, 'Lift keeps the original mesh definition')
    deepStrictEqual(partiallySunken.features[0].transform, before.features[0].transform, 'Lift preserves the XY transform')
    const movedGeometry = placedGeometry(partiallySunken, 'model')
    const zDelta = movedGeometry.positions[2] - beforeGeometry.positions[2]
    for (let i = 0; i < movedGeometry.positions.length; i += 3) {
      assertApprox(movedGeometry.positions[i], beforeGeometry.positions[i], 'Lift preserves mesh X')
      assertApprox(movedGeometry.positions[i + 1], beforeGeometry.positions[i + 1], 'Lift preserves mesh Y')
      assertApprox(movedGeometry.positions[i + 2], beforeGeometry.positions[i + 2] + zDelta, 'Lift is one Z translation')
    }

    const assertPaths = (project: Project, buried: boolean) => {
      for (const strategy of strategies) {
        const pass = strategy.kind === 'rough_surface' ? 'rough' : 'finish'
        const op = {
          ...defaultOperationForTarget(project, strategy.kind, pass, { source: 'features', featureIds: ['model'] }, 0),
          ...strategy,
          setupId: activeSetup(project).id,
          stepdown: 0.5,
          stepover: 0.35,
        }
        const label = `${face} ${strategy.kind} ${strategy.pocketPattern}`
        const result = computeOperationToolpath(project, op)?.result
        assert(result, `${label} returns a result`)
        if (buried) {
          assert(result.moves.length === 0, `${label} emits no moves for a fully buried model`)
          assert(result.warnings.some((warning) => warning.code === 'surface3dModelBelowStock'), `${label} explains why it cannot cut`)
        } else {
          assert(result.moves.some((move) => move.kind === 'cut'),
            `${label} cuts the exposed surface (${result.warnings.map((warning) => warning.code).join(', ')})`)
          for (const move of result.moves) {
            assert(canonicalToSetupPoint(move.from, frame).z >= -1e-9 && canonicalToSetupPoint(move.to, frame).z >= -1e-9,
              `${label} keeps all moves at or above the setup stock bottom`)
          }
        }
      }
    }

    assertPaths(partiallySunken, false)
    liftImportedModel('model', -5)
    assertPaths(useProjectStore.getState().project, true)
    useProjectStore.getState().undo()
    assertApprox(placedGeometry(useProjectStore.getState().project, 'model').positions[2], movedGeometry.positions[2],
      'undo restores the previous sunken placement')
  }
}

checkSunkenModelToolpaths()

function checkCenterZ() {
  const input = placementFixture()
  useProjectStore.getState().loadProject(input)
  const before = useProjectStore.getState().project
  const ids = ['model', 'second']
  const original = ids.map((id) => computeMeshBounds(placedGeometry(before, id).positions))
  assert(useProjectStore.getState().startModelPlacement(ids, 'centerZ') === 'fits', 'Z centered model fits')
  const after = useProjectStore.getState().project
  const spans = ids.map((id) => computeMeshBounds(placedGeometry(after, id).positions))
  assertApprox((Math.min(...spans.map((b) => b.minZ)) + Math.max(...spans.map((b) => b.maxZ))) / 2,
    after.stock.thickness / 2, 'combined height is centered')
  assertApprox(spans[0].minZ - original[0].minZ, spans[1].minZ - original[1].minZ, 'bodies get one Z offset')
  for (const [index, span] of spans.entries()) {
    assert(after.features[index].transform === before.features[index].transform, 'Center Z preserves XY transform')
    assertApprox(span.maxZ - span.minZ, original[index].maxZ - original[index].minZ, 'Center Z preserves body height')
  }
  useProjectStore.getState().startModelPlacement(ids, 'centerZ')
  assert(useProjectStore.getState().history.past.length === 1, 'Center Z is one undo step and a second center is a no-op')
  useProjectStore.getState().undo()
  assertApprox(placedGeometry(useProjectStore.getState().project, ids[0]).positions[2],
    placedGeometry(before, ids[0]).positions[2], 'undo returns the original model height')
}

async function checkModelAxisAlignment() {
  for (const face of ['top', 'bottom'] as const) {
    const fixture = placementFixture()
    for (const feature of fixture.features) feature.authoringFace = face
    useProjectStore.getState().loadProject(fixture)
    assert(switchWorkspaceFace(face), 'active setup selected')
    const before = useProjectStore.getState().project
    const ids = ['model', 'second']
    const reference = 'second'
    const frame = setupFrame(activeSetup(before).orientation, before.stock)
    for (const [target, expected] of [['+X', { x: 1, y: 0 }], ['−Y', { x: 0, y: 1 }]] as const) {
      const geometry = alignModelZMeshes(before, ids, reference, target)
      assert(geometry?.changed, 'tilted body rotates toward requested axis')
      const result = await prepareModelAxisAlignment(before, ids, reference, target, new AbortController().signal)
      assert(result?.needsIndependentCopies, 'linked bodies require confirmation')
      const pose = result.project
      const marker = modelZAxisMarker(pose, reference)
      assert(marker, 'aligned local +Z remains available on the placed body')
      const axis = canonicalToSetupPoint(marker.direction, frame)
      const base = canonicalToSetupPoint({ x: 0, y: 0, z: 0 }, frame)
      assertApprox(axis.x - base.x, expected.x, 'stock X direction')
      assertApprox(axis.y - base.y, expected.y, 'signed stock Y direction')
      assertApprox(axis.z - base.z, 0, 'model Z lies in the stock plane')
      for (const id of ids) {
        const after = placedGeometry(pose, id).positions
        const wanted = geometry.bodies.get(id)?.positions
        assert(wanted && after.length === wanted.length, 'real mesh and draft contain the same vertices')
        assert(after.every((value, i) => Math.abs(value - wanted[i]) < 1e-5), 'saving the pose preserves the complete rigid group transform')
      }
      const repeat = alignModelZMeshes(pose, ids, reference, target)
      assert(repeat && !repeat.changed, 'aligning to the same axis again is a no-op')
      assert(pose.features[2].definitionId === before.features[2].definitionId, 'unselected linked model retains its definition')
      useProjectStore.getState().loadProject(JSON.parse(JSON.stringify(pose)) as Project)
      const reloaded = useProjectStore.getState().project
      assert(switchWorkspaceFace(face), 'reopened setup selected')
      const persistedMarker = modelZAxisMarker(useProjectStore.getState().project, reference)
      assert(persistedMarker && persistedMarker.direction.distanceTo(marker.direction) < 1e-6, 'model Z persists on reload')
      assert(reloaded.version === before.version, 'pose uses the current project format')
    }
  }
}

checkCenterZ()
await checkModelAxisAlignment()

async function checkStockAxisTurns() {
  for (const side of ['top', 'bottom'] as const) {
    const project = makeProject(undefined, 2, 5)
    project.features[0].authoringFace = side
    project.stock.thickness = 12
    project.features.push({ ...project.features[0], id: 'linked', transform: moveDelta(7, 4) })
    useProjectStore.getState().loadProject(project)
    assert(switchWorkspaceFace(side), 'stock-axis setup selected')
    const source = useProjectStore.getState().project
    const ids = ['model']
    const frame = modelRotationFrame(source, ids)
    assert(frame, 'stock-axis rings have a valid frame')
    const { axes, center } = frame
    const setup = setupFrame(activeSetup(source).orientation, source.stock)
    const pivot = canonicalToSetupPoint({ x: center.x, y: center.z, z: center.y }, setup)
    const rotation = new THREE.Quaternion()
    for (const axis of ['x', 'y', 'x'] as const) {
      rotation.premultiply(new THREE.Quaternion().setFromAxisAngle(axes[axis], Math.PI / 2))
    }
    const { positions } = placedGeometry(source, 'model')
    const signal = new AbortController().signal
    const posed = await prepareModelRotation(source, ids, rotation, signal)
    assert(posed?.needsIndependentCopies, 'a shared definition requires confirmation before turning one instance')
    assert(!useProjectStore.getState().applyModelLayFlat(source, posed, false), 'unconfirmed rotation cannot commit')
    assert(useProjectStore.getState().applyModelLayFlat(source, posed, true), 'compound rotation commits')
    const committed = useProjectStore.getState().project
    assert(committed.features[1].definitionId === source.features[1].definitionId, 'a linked copy keeps its original definition')
    const reloaded = JSON.parse(JSON.stringify(committed)) as Project
    const after = placedGeometry(reloaded, 'model').positions
    for (let index = 0; index < positions.length; index += 3) {
      const start = canonicalToSetupPoint({ x: positions[index], y: positions[index + 1], z: positions[index + 2] }, setup)
      const finish = canonicalToSetupPoint({ x: after[index], y: after[index + 1], z: after[index + 2] }, setup)
      // A fixed-stock X/Y/X permutation swaps and negates the relative X and
      // Y and reverses Z. Reusing local axes for the last turn does not.
      assertApprox(finish.x - pivot.x, pivot.y - start.y, 'stock X/Y/X maps -Y to X')
      assertApprox(finish.y - pivot.y, pivot.x - start.x, 'stock X/Y/X maps -X to Y')
      assertApprox(finish.z - pivot.z, pivot.z - start.z, 'stock X/Y/X reverses Z')
    }
    const reset = modelRotationToReference(committed, 'model')
    assert(reset, 'compound roll retains a reset to the import orientation')
    const restored = await prepareModelRotation(committed, ids, reset, signal)
    assert(restored, 'reset builds a valid pose')
    const restoredVertices = placedGeometry(restored.project, 'model').positions
    assert(restoredVertices.every((n, i) => Math.abs(n - positions[i]) < 1e-5), 'reset recovers the full original box orientation')

    assert(useProjectStore.getState().history.past.length === 1, 'compound turns form one undo step')
    useProjectStore.getState().undo()
    assert(placedGeometry(useProjectStore.getState().project, 'model').positions.every((n, i) => n === positions[i]),
      'one undo restores the original pose and position')
  }
}

await checkStockAxisTurns()
