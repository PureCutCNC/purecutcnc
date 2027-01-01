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
 * The shared camera-relative light rig (issue #1331).
 *
 * Run with: npx tsx src/engine/sceneLighting.test.ts
 */

import * as THREE from 'three'
import {
  clampLightExposure,
  createSceneLightRig,
  KEY_LIGHT_VIEW_DIR,
  LIGHT_EXPOSURE_DEFAULT,
  LIGHT_EXPOSURE_MAX,
  LIGHT_EXPOSURE_MIN,
  LIGHTING_GLSL,
  sceneLighting,
  sceneLightUniforms,
  setSceneLightExposure,
  STOCK_FRONT_INTENSITY,
  STOCK_KEY_LIGHT_VIEW_DIR,
  stockLighting,
} from './sceneLighting'
import { createHeightfieldMaterial } from './simulation/heightfieldShader'
import { createFloorMaterial, createInstancedWallMaterial } from './simulation/instancedBoundary'
import { createHeightfieldTexture } from './simulation/gpuMesh'
import type { SimulationGrid } from './simulation/types'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

const maxChannel = (c: THREE.Color) => Math.max(c.r, c.g, c.b)

// No face clips at the default exposure: the brightest is the face square to the key light.
{
  let brightest = 0
  for (let i = 0; i < 2000; i += 1) {
    const n = new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5)
    if (n.lengthSq() < 1e-6) continue
    brightest = Math.max(brightest, maxChannel(sceneLighting(n)))
  }
  brightest = Math.max(brightest, maxChannel(sceneLighting(KEY_LIGHT_VIEW_DIR)))
  assert(brightest <= 1.05, `the brightest face stays at about 1.0, got ${brightest.toFixed(3)}`)
}

// A face looking at the camera is lit well above ambient, and walls to either
// side differ, so relief reads from the default view.
{
  const facing = maxChannel(sceneLighting(new THREE.Vector3(0, 0, 1)))
  const left = maxChannel(sceneLighting(new THREE.Vector3(-1, 0, 0)))
  const right = maxChannel(sceneLighting(new THREE.Vector3(1, 0, 0)))
  assert(facing > 0.8, `a face toward the camera is well lit, got ${facing.toFixed(3)}`)
  assert(Math.abs(left - right) > 0.1, `left and right walls read apart, got ${left.toFixed(3)} vs ${right.toFixed(3)}`)
  assert(Math.min(left, right) < facing - 0.3, 'a wall is clearly darker than a face toward the camera')
}

// Exposure scales the rig linearly and is clamped to the slider range.
{
  const n = new THREE.Vector3(0.2, 0.5, 0.8)
  const base = sceneLighting(n, 1)
  const doubled = sceneLighting(n, 2)
  assert(Math.abs(doubled.g - 2 * base.g) < 1e-9, 'exposure multiplies the light')
  assert(clampLightExposure(10) === LIGHT_EXPOSURE_MAX, 'exposure clamps high')
  assert(clampLightExposure(0) === LIGHT_EXPOSURE_MIN, 'exposure clamps low')
  assert(clampLightExposure(Number.NaN) === LIGHT_EXPOSURE_DEFAULT, 'an unreadable exposure is the default')
}

// Simulated stock's own light (issue #1600): nothing clips, and seen from the
// usual tilted views the top, the left side and the right side all differ.
{
  let brightest = 0
  for (let i = 0; i < 2000; i += 1) {
    const n = new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5)
    if (n.lengthSq() > 1e-6) brightest = Math.max(brightest, maxChannel(stockLighting(n)))
  }
  assert(brightest <= 1.05, `the brightest face stays at about 1.0, got ${brightest.toFixed(3)}`)
  for (const degrees of [20, 35, 50]) {
    const up = degrees * Math.PI / 180
    const side = Math.SQRT1_2
    const top = maxChannel(stockLighting(new THREE.Vector3(0, Math.cos(up), Math.sin(up))))
    const left = maxChannel(stockLighting(new THREE.Vector3(-side, -side * Math.sin(up), side * Math.cos(up))))
    const right = maxChannel(stockLighting(new THREE.Vector3(side, -side * Math.sin(up), side * Math.cos(up))))
    assert(left < 0.9 * top && right < 0.85 * left, `from ${degrees}° up, the faces read apart: ${[top, left, right].map((v) => v.toFixed(2)).join(', ')}`)
  }
  // A slope of five degrees on a top seen from above is brighter on one side than on the other.
  const tilt = Math.sin(5 * Math.PI / 180)
  const lit = maxChannel(stockLighting(new THREE.Vector3(-tilt, 0, 1)))
  const away = maxChannel(stockLighting(new THREE.Vector3(tilt, 0, 1)))
  assert(lit > 1.05 * away, `a gentle slope shows, got ${lit.toFixed(3)} and ${away.toFixed(3)}`)
}

// The shader light is the CPU light: same directions, view-space normal, exposure uniform.
{
  assert(LIGHTING_GLSL.includes('mat3(viewMatrix) * normal'), 'the shader lights in view space, so the light follows the camera')
  assert(LIGHTING_GLSL.includes('uniform float uLightExposure'), 'the shader reads the shared exposure')
  assert(LIGHTING_GLSL.includes(STOCK_KEY_LIGHT_VIEW_DIR.x.toFixed(6)), 'the shader uses the key direction')
  assert(LIGHTING_GLSL.includes(STOCK_FRONT_INTENSITY.toFixed(6)), 'the shader uses the light from the camera')
}

// Every stock material carries the one shared exposure uniform, so the slider
// reaches them all (a missing uniform would read 0 and draw the stock black).
{
  const grid: SimulationGrid = {
    originX: 0, originY: 0, cellSize: 1, cols: 2, rows: 2, stockBottomZ: 0, stockTopZ: 5,
    topZ: new Float32Array(4).fill(5),
  } as SimulationGrid
  const texture = createHeightfieldTexture(grid)
  const color = new THREE.Color(0.5, 0.5, 0.5)
  const materials = [
    createHeightfieldMaterial(texture, grid, color),
    createInstancedWallMaterial(texture, grid, color, true),
    createFloorMaterial(texture, grid, color),
  ]
  for (const material of materials) {
    assert(material.uniforms.uLightExposure === sceneLightUniforms.uLightExposure, 'the material shares the exposure uniform object')
  }
  setSceneLightExposure(1.5)
  assert(materials.every((m) => m.uniforms.uLightExposure.value === 1.5), 'one exposure change reaches every material')
  setSceneLightExposure(LIGHT_EXPOSURE_DEFAULT)
}

// The built-in-material rig follows the camera: orbiting moves the key light
// with it, so it stays above-left of the view.
{
  const rig = createSceneLightRig()
  const camera = new THREE.PerspectiveCamera()
  const keyLight = rig.group.children.find((c): c is THREE.DirectionalLight => (c as THREE.DirectionalLight).isDirectionalLight === true)
  assert(keyLight, 'the rig has a key light')
  for (const position of [new THREE.Vector3(0, 50, 100), new THREE.Vector3(-100, 20, -80), new THREE.Vector3(0, 100, 1)]) {
    camera.position.copy(position)
    camera.lookAt(0, 0, 0)
    rig.update(camera)
    const expected = KEY_LIGHT_VIEW_DIR.clone().transformDirection(camera.matrixWorld)
    assert(keyLight.position.clone().normalize().distanceTo(expected) < 1e-6, 'the key light sits at the same place relative to the camera')
  }
  assert(Math.abs(keyLight.intensity - 0.7 * Math.PI) < 1e-9, 'built-in lights carry the rig times π (three.js divides diffuse by π)')
}

console.log('sceneLighting tests passed')
