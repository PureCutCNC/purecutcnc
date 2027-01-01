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
 * The light rig of the 3D view and the Simulation view (issue #1331).
 *
 * The lights ride with the camera: their directions are fixed in view space, so
 * whatever face the user is looking at is lit, from any orbit angle. A key light
 * sits above and to the left of the camera, a weak cool fill below and to the
 * right, and an ambient term keeps faces turned from both from going black.
 *
 * The intensities are balanced so a face square to the key light reaches about
 * 1.0 at exposure 1 and never clips, leaving walls, slopes and floors visibly
 * apart. Exposure scales the whole rig.
 *
 * three.js's built-in materials in both views read it through
 * {@link createSceneLightRig}, whose lights are re-aimed every frame.
 *
 * Simulated stock has a variant of its own (issue #1600), through
 * {@link LIGHTING_GLSL} and the shared {@link sceneLightUniforms}. The rig above
 * shines almost along the line of sight, where a small change of slope hardly
 * changes the light, so tool marks and gentle slopes on a tilted stock look
 * flat. There the key light comes from the side instead, with a weaker light
 * from the camera so no face that is in view goes black.
 */

import * as THREE from 'three'

/** View-space direction toward the key light: above and left of the camera. */
export const KEY_LIGHT_VIEW_DIR = new THREE.Vector3(-0.4, 0.6, 0.7).normalize()
/** View-space direction toward the fill light: below and right of the camera. */
export const FILL_LIGHT_VIEW_DIR = new THREE.Vector3(0.6, -0.2, 0.75).normalize()

export const AMBIENT_INTENSITY = 0.28
export const KEY_INTENSITY = 0.7
export const FILL_INTENSITY = 0.2
/**
 * View-space direction toward the simulated stock's key light: well to the left
 * and high up. Any lower and, seen from a tilted view, the block's left side is
 * as bright as its top and the edge between them disappears.
 */
export const STOCK_KEY_LIGHT_VIEW_DIR = new THREE.Vector3(-0.55, 0.7, 0.4).normalize()
export const STOCK_AMBIENT_INTENSITY = 0.22
export const STOCK_KEY_INTENSITY = 0.66
/** The light straight from the camera. */
export const STOCK_FRONT_INTENSITY = 0.27
/** The fill's cool tint, linear RGB. */
export const FILL_COLOR = new THREE.Color(0.588, 0.714, 1.0) // theme-exempt: scene lighting rig

export const LIGHT_EXPOSURE_MIN = 0.5
export const LIGHT_EXPOSURE_MAX = 2
export const LIGHT_EXPOSURE_DEFAULT = 1

/** Clamp an exposure to the slider's range; anything unreadable is the default. */
export function clampLightExposure(value: number): number {
  if (!Number.isFinite(value)) return LIGHT_EXPOSURE_DEFAULT
  return Math.min(LIGHT_EXPOSURE_MAX, Math.max(LIGHT_EXPOSURE_MIN, value))
}

/**
 * The uniforms every simulation shader that includes {@link LIGHTING_GLSL}
 * carries. The objects are shared, not copied, so setting
 * `sceneLightUniforms.uLightExposure.value` changes every material at once.
 */
export const sceneLightUniforms = {
  uLightExposure: { value: LIGHT_EXPOSURE_DEFAULT },
}

/** Set the exposure for every material and rig that reads the shared rig. */
export function setSceneLightExposure(value: number): void {
  sceneLightUniforms.uLightExposure.value = clampLightExposure(value)
}

const glslVec3 = (v: THREE.Vector3 | THREE.Color): string => {
  const parts = v instanceof THREE.Color ? [v.r, v.g, v.b] : [v.x, v.y, v.z]
  return `vec3(${parts.map((n) => n.toFixed(6)).join(', ')})`
}

/**
 * `calcLighting(worldNormal)`: simulated stock's linear light at a world-space normal.
 * The normal is turned into view space with three's `viewMatrix` (a built-in
 * uniform of every non-raw ShaderMaterial), where the light directions live.
 */
export const LIGHTING_GLSL = /* glsl */ `
  uniform float uLightExposure;

  vec3 calcLighting(vec3 normal) {
    vec3 viewNormal = normalize(mat3(viewMatrix) * normal);
    float key = max(dot(viewNormal, ${glslVec3(STOCK_KEY_LIGHT_VIEW_DIR)}), 0.0);
    float front = max(viewNormal.z, 0.0);
    return uLightExposure * vec3(
      ${STOCK_AMBIENT_INTENSITY.toFixed(6)}
      + ${STOCK_KEY_INTENSITY.toFixed(6)} * key
      + ${STOCK_FRONT_INTENSITY.toFixed(6)} * front
    );
  }
`

/** The same light as {@link LIGHTING_GLSL}, on the CPU, for tests. */
export function stockLighting(viewNormal: THREE.Vector3, exposure = LIGHT_EXPOSURE_DEFAULT): THREE.Color {
  const n = viewNormal.clone().normalize()
  const light = exposure * (
    STOCK_AMBIENT_INTENSITY
    + STOCK_KEY_INTENSITY * Math.max(n.dot(STOCK_KEY_LIGHT_VIEW_DIR), 0)
    + STOCK_FRONT_INTENSITY * Math.max(n.z, 0)
  )
  return new THREE.Color(light, light, light)
}

/** The rig of {@link createSceneLightRig}, as light at a normal, for tests. */
export function sceneLighting(viewNormal: THREE.Vector3, exposure = LIGHT_EXPOSURE_DEFAULT): THREE.Color {
  const n = viewNormal.clone().normalize()
  const key = Math.max(n.dot(KEY_LIGHT_VIEW_DIR), 0)
  const fill = Math.max(n.dot(FILL_LIGHT_VIEW_DIR), 0)
  return new THREE.Color(AMBIENT_INTENSITY, AMBIENT_INTENSITY, AMBIENT_INTENSITY)
    .add(new THREE.Color(KEY_INTENSITY, KEY_INTENSITY, KEY_INTENSITY).multiplyScalar(key))
    .add(FILL_COLOR.clone().multiplyScalar(FILL_INTENSITY * fill))
    .multiplyScalar(exposure)
}

/**
 * three.js's physically based lights divide diffuse light by π (Lambert BRDF),
 * so a built-in material needs the rig's intensities times π for a face square
 * to the key light to reach about 1.0.
 */
const BUILT_IN_LIGHT_SCALE = Math.PI

export interface SceneLightRig {
  /** Add to the scene once. */
  readonly group: THREE.Group
  /** Re-aim the lights at the camera and apply the current exposure. Call before each render. */
  update(camera: THREE.Camera): void
}

/** The rig as three.js lights, for built-in materials (stock, models, tools). */
export function createSceneLightRig(): SceneLightRig {
  const group = new THREE.Group()
  group.name = 'sceneLightRig'
  const ambient = new THREE.AmbientLight(0xffffff, 0) // theme-exempt: scene lighting rig
  const key = new THREE.DirectionalLight(0xffffff, 0) // theme-exempt: scene lighting rig
  const fill = new THREE.DirectionalLight(FILL_COLOR, 0)
  // A directional light shines from its position toward its target. The
  // targets stay at the origin (outside the scene, identity matrices), so each
  // light's position is its world-space direction.
  group.add(ambient, key, fill)
  const direction = new THREE.Vector3()
  return {
    group,
    update(camera) {
      const exposure = sceneLightUniforms.uLightExposure.value * BUILT_IN_LIGHT_SCALE
      ambient.intensity = AMBIENT_INTENSITY * exposure
      key.intensity = KEY_INTENSITY * exposure
      fill.intensity = FILL_INTENSITY * exposure
      camera.updateMatrixWorld()
      key.position.copy(direction.copy(KEY_LIGHT_VIEW_DIR).transformDirection(camera.matrixWorld))
      fill.position.copy(direction.copy(FILL_LIGHT_VIEW_DIR).transformDirection(camera.matrixWorld))
      // The renderer updated world matrices before calling this, so refresh
      // the moved lights' own matrices for this frame.
      key.updateMatrixWorld()
      fill.updateMatrixWorld()
    },
  }
}
