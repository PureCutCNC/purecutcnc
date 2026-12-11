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
 * Named project dimension and DimensionRef resolution in `buildFeatureMesh`
 * (issue #1372).
 *
 * Verifies that `buildFeatureMesh` and `buildScene` resolve `z_top` / `z_bottom`
 * through `resolveDimension` identically to `loadSTLTransformedGeometry` and
 * `buildFeatureSolid` across:
 *   1. Unoriented and post-import oriented imported STL `model` features (mm & inch).
 *   2. Non-STL sketch extrusions (named dimensions, numeric strings, unknown keys,
 *      and subtract-only `buildScene` where `modelMesh === null`).
 *   3. `operation === 'region'` perimeter-wall semantics (`stockThickness` override
 *      when present, resolved `z_top` down to `0` when omitted).
 *
 * Mutation checks verified against this file:
 *   - Reverting the STL branch in `buildFeatureMesh` to `Number(feature.z_top) || 0` /
 *     `Number(feature.z_bottom) || 0` fails §1 (named STL Z bounds collapse to 0).
 *   - Reverting the non-STL branch in `buildFeatureMesh` to
 *     `typeof feature.z_top === 'number' ? feature.z_top : 0` /
 *     `typeof feature.z_bottom === 'number' ? feature.z_bottom : 5` fails §2 and §3.
 *
 * Run with: npx tsx src/engine/csgFeatureMesh.test.ts
 */

import * as THREE from 'three'
import {
  IDENTITY_MATRIX,
  newProject,
  rectProfile,
  type DimensionRef,
  type ModelOrientation,
  type Project,
} from '../types/project'
import type { Units } from '../utils/units'
import { resolveFeatureInstance } from '../store/helpers/resolveFeatures'
import {
  buildFeatureMesh,
  buildFeatureSolid,
  buildScene,
  getManifoldModule,
  loadSTLTransformedGeometry,
  minRenderHeight,
} from './csg'
import { THEME_PALETTES } from '../theme/palette'
import { computeMeshBounds, serializeImportedMesh, type ImportedTriangleMesh } from './importedMesh'

const threePalette = THEME_PALETTES.dark.three

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

function assertApprox(actual: number, expected: number, label: string, epsilon = 1e-5): void {
  assert(Math.abs(actual - expected) <= epsilon, `${label}: expected ${expected}, got ${actual}`)
}

/** World-Y bounds — the viewport's vertical axis after `rotateX(-π/2)` + `scale.z = -1`. */
function worldBoundsY(object: THREE.Object3D): { minY: number; maxY: number } {
  object.updateMatrixWorld(true)
  const box = new THREE.Box3().setFromObject(object)
  return { minY: box.min.y, maxY: box.max.y }
}

function zExtent(positions: Float32Array): { minZ: number; maxZ: number } {
  let minZ = Infinity
  let maxZ = -Infinity
  for (let i = 2; i < positions.length; i += 3) {
    minZ = Math.min(minZ, positions[i])
    maxZ = Math.max(maxZ, positions[i])
  }
  return { minZ, maxZ }
}

/** Closed axis-aligned box spanning x∈[0,2], y∈[0,1], z∈[0,3]. */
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

function withNamedReliefDimensions(project: Project, floorVal: number, topVal: number): Project {
  project.dimensions = {
    relief_top: { id: 'relief_top', name: 'relief_top', value: topVal, formula: null },
    relief_floor: { id: 'relief_floor', name: 'relief_floor', value: floorVal, formula: null },
  }
  return project
}

function makeSTLModelProject(
  units: Units,
  zBottom: DimensionRef,
  zTop: DimensionRef,
  dimFloor: number,
  dimTop: number,
  orientation?: ModelOrientation,
): Project {
  const project = withNamedReliefDimensions(newProject(`STL dim refs (${units})`, units), dimFloor, dimTop)
  const assetId = 'm1'
  const featureId = 'stl-model-1'
  project.modelAssets = { [assetId]: serializeImportedMesh(makeBoxMesh(), 'stl') }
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
    name: 'Imported Model',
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

function makeRectFeatureProject(
  units: Units,
  operation: 'subtract' | 'region',
  zBottom: DimensionRef,
  zTop: DimensionRef,
  dimFloor: number,
  dimTop: number,
): Project {
  const project = withNamedReliefDimensions(newProject(`Rect dim refs (${units})`, units), dimFloor, dimTop)
  const featureId = 'rect-1'
  project.featureDefinitions = {
    [featureId]: {
      id: featureId,
      kind: 'rect',
      profile: rectProfile(0, 0, 10, 6),
      dimensions: [],
      text: null,
      stl: null,
      operation,
    },
  }
  project.features = [{
    id: featureId,
    name: 'Rect Feature',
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

const manifold = await getManifoldModule()

// ---------------------------------------------------------------------------
// 1. Unoriented & oriented imported STL `model` parity (mm and inch)
// ---------------------------------------------------------------------------

for (const { units, floorVal, topVal } of [
  { units: 'mm' as const, floorVal: 5, topVal: 15 },
  { units: 'inch' as const, floorVal: 0.125, topVal: 0.375 },
]) {
  for (const orientation of [undefined, { rx: 90, ry: 0, rz: 0 } as ModelOrientation]) {
    const tag = `${units} ${orientation ? 'oriented' : 'unoriented'} STL named dims`
    const project = makeSTLModelProject(units, 'relief_floor', 'relief_top', floorVal, topVal, orientation)
    const feature = resolveFeatureInstance(project, 'stl-model-1')
    assert(feature, `${tag}: feature should resolve`)

    const transformed = loadSTLTransformedGeometry(feature, project)
    assert(transformed, `${tag}: transformed CAM geometry should load`)
    const camZ = zExtent(transformed.positions)
    assertApprox(camZ.minZ, floorVal, `${tag} CAM minZ`)
    assertApprox(camZ.maxZ, topVal, `${tag} CAM maxZ`)

    const solid = buildFeatureSolid(manifold, project, feature)
    assert(solid, `${tag}: CSG solid should build`)
    const solidBox = solid.boundingBox()
    assertApprox(solidBox.min[2], floorVal, `${tag} CSG solid minZ`)
    assertApprox(solidBox.max[2], topVal, `${tag} CSG solid maxZ`)
    solid.delete()

    const preview = buildFeatureMesh(project, feature, false, false, undefined, threePalette)
    const previewY = worldBoundsY(preview)
    assertApprox(previewY.minY, floorVal, `${tag} preview minY`)
    assertApprox(previewY.maxY, topVal, `${tag} preview maxY`)

    const scene = await buildScene(project, threePalette)
    const sceneMesh = scene.featureMeshes.get(feature.id)
    assert(sceneMesh, `${tag}: buildScene should include feature mesh`)
    const sceneY = worldBoundsY(sceneMesh)
    assertApprox(sceneY.minY, floorVal, `${tag} buildScene minY`)
    assertApprox(sceneY.maxY, topVal, `${tag} buildScene maxY`)
  }
}

// ---------------------------------------------------------------------------
// 2. Non-STL sketch extrusion parity (named dims, numeric strings, unknown keys)
// ---------------------------------------------------------------------------

{
  // Use [5, 15], never [0, 5], because the pre-fix fallback hardcoded [0, 5].
  const project = makeRectFeatureProject('mm', 'subtract', 'relief_floor', 'relief_top', 5, 15)
  const feature = resolveFeatureInstance(project, 'rect-1')
  assert(feature, 'rect subtract feature should resolve')

  const solid = buildFeatureSolid(manifold, project, feature)
  assert(solid, 'rect subtract CSG solid should build')
  const solidBox = solid.boundingBox()
  assertApprox(solidBox.min[2], 5, 'rect subtract CSG solid minZ')
  assertApprox(solidBox.max[2], 15, 'rect subtract CSG solid maxZ')
  solid.delete()

  const preview = buildFeatureMesh(project, feature, false, false, undefined, threePalette)
  const previewY = worldBoundsY(preview)
  assertApprox(previewY.minY, 5, 'rect subtract preview minY')
  assertApprox(previewY.maxY, 15, 'rect subtract preview maxY')

  const scene = await buildScene(project, threePalette)
  assert(scene.modelMesh === null, 'subtract-only flat block project should have modelMesh === null')
  const sceneMesh = scene.featureMeshes.get(feature.id)
  assert(sceneMesh, 'subtract-only buildScene should render rect in featureMeshes')
  const sceneY = worldBoundsY(sceneMesh)
  assertApprox(sceneY.minY, 5, 'rect subtract buildScene minY')
  assertApprox(sceneY.maxY, 15, 'rect subtract buildScene maxY')
}

// Numeric string DimensionRefs in both STL and sketch branches
{
  const stlProject = makeSTLModelProject('mm', '3.25', '12.5', 5, 15)
  const stlFeature = resolveFeatureInstance(stlProject, 'stl-model-1')
  assert(stlFeature, 'numeric-string STL feature should resolve')
  const stlY = worldBoundsY(buildFeatureMesh(stlProject, stlFeature, false, false, undefined, threePalette))
  assertApprox(stlY.minY, 3.25, 'numeric-string STL preview minY')
  assertApprox(stlY.maxY, 12.5, 'numeric-string STL preview maxY')

  const rectProject = makeRectFeatureProject('mm', 'subtract', '3.25', '12.5', 5, 15)
  const rectFeature = resolveFeatureInstance(rectProject, 'rect-1')
  assert(rectFeature, 'numeric-string rect feature should resolve')
  const rectY = worldBoundsY(buildFeatureMesh(rectProject, rectFeature, false, false, undefined, threePalette))
  assertApprox(rectY.minY, 3.25, 'numeric-string rect preview minY')
  assertApprox(rectY.maxY, 12.5, 'numeric-string rect preview maxY')
}

// Unknown named dimension keys fall back to 0 (minRenderHeight thickness at Y = 0), matching buildFeatureSolid
{
  const minH = minRenderHeight('mm')

  const stlProject = makeSTLModelProject('mm', 'missing_dim', 'missing_dim', 5, 15)
  const stlFeature = resolveFeatureInstance(stlProject, 'stl-model-1')
  assert(stlFeature, 'unknown-key STL feature should resolve')
  const stlSolid = buildFeatureSolid(manifold, stlProject, stlFeature)
  assert(stlSolid, 'unknown-key STL solid should build')
  const stlSolidBox = stlSolid.boundingBox()
  assertApprox(stlSolidBox.min[2], 0, 'unknown-key STL solid minZ')
  assertApprox(stlSolidBox.max[2], minH, 'unknown-key STL solid maxZ')
  stlSolid.delete()
  const stlY = worldBoundsY(buildFeatureMesh(stlProject, stlFeature, false, false, undefined, threePalette))
  assertApprox(stlY.minY, 0, 'unknown-key STL preview minY')
  assertApprox(stlY.maxY, minH, 'unknown-key STL preview maxY')

  const rectProject = makeRectFeatureProject('mm', 'subtract', 'missing_dim', 'missing_dim', 5, 15)
  const rectFeature = resolveFeatureInstance(rectProject, 'rect-1')
  assert(rectFeature, 'unknown-key rect feature should resolve')
  const rectSolid = buildFeatureSolid(manifold, rectProject, rectFeature)
  assert(rectSolid, 'unknown-key rect solid should build')
  const rectSolidBox = rectSolid.boundingBox()
  assertApprox(rectSolidBox.min[2], 0, 'unknown-key rect solid minZ')
  assertApprox(rectSolidBox.max[2], minH, 'unknown-key rect solid maxZ')
  rectSolid.delete()
  const rectY = worldBoundsY(buildFeatureMesh(rectProject, rectFeature, false, false, undefined, threePalette))
  assertApprox(rectY.minY, 0, 'unknown-key rect preview minY')
  assertApprox(rectY.maxY, minH, 'unknown-key rect preview maxY')
}

// ---------------------------------------------------------------------------
// 3. Region perimeter wall preservation (`operation === 'region'`)
// ---------------------------------------------------------------------------

{
  const project = makeRectFeatureProject('mm', 'region', 'relief_floor', 'relief_top', 5, 15)
  const feature = resolveFeatureInstance(project, 'rect-1')
  assert(feature, 'region feature should resolve')

  // With explicit stockThickness = 18: full stock wall [0, 18], NOT [5, 15].
  const stockWallY = worldBoundsY(buildFeatureMesh(project, feature, false, false, 18, threePalette))
  assertApprox(stockWallY.minY, 0, 'region wall with stockThickness minY')
  assertApprox(stockWallY.maxY, 18, 'region wall with stockThickness maxY')

  // Without stockThickness: resolves z_top ('relief_top' = 15) down to 0 -> [0, 15].
  const fallbackWallY = worldBoundsY(buildFeatureMesh(project, feature, false, false, undefined, threePalette))
  assertApprox(fallbackWallY.minY, 0, 'region wall without stockThickness minY')
  assertApprox(fallbackWallY.maxY, 15, 'region wall without stockThickness maxY')
}

console.log('csgFeatureMesh.test.ts passed')
