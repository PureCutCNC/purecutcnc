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
 * The see-through stock never hides the tabs and clamps inside it (issue #1431).
 *
 * Three.js sorts transparent meshes back to front by object position. A tab sits
 * inside the stock volume, so that order flips as the camera orbits. If the
 * stock wrote depth, the tab drawn after it would fail the depth test behind the
 * stock's front face and vanish. The stock must therefore not write depth.
 *
 * Mutation checked: removing `depthWrite: false` from `buildStockMesh` fails
 * "the stock does not write depth".
 */

import * as THREE from 'three'
import { rectProfile, type Stock, type Tab } from '../types/project'
import { buildStockMesh, buildTabMesh } from './csg'
import { THEME_PALETTES } from '../theme/palette'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

const threePalette = THEME_PALETTES.dark.three

const stock: Stock = {
  profile: rectProfile(0, 0, 100, 30),
  thickness: 20,
  material: 'aluminum_6061',
  color: '#b9a83c',
  visible: true,
  origin: { x: 0, y: 0 },
}

const tab: Tab = {
  id: 'tab-1',
  name: 'Tab 1',
  x: 40,
  y: -2,
  w: 8,
  h: 8,
  z_top: 4,
  z_bottom: 0,
  visible: true,
}

{
  const material = buildStockMesh(stock, threePalette).material
  assert(material instanceof THREE.MeshStandardMaterial, 'the stock has a standard material')
  assert(material.transparent, 'the stock is see-through')
  assert(material.depthWrite === false, 'the stock does not write depth')
}

{
  const material = buildTabMesh(tab, 'mm', false, threePalette).material
  assert(material instanceof THREE.MeshStandardMaterial, 'the tab has a standard material')
  assert(material.transparent, 'the tab is see-through')
  assert(material.depthTest, 'the tab still depth-tests, so the cut model in front of it hides it')
}

console.log('csgStockTransparency: all assertions passed')
