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
 * Supported import extensions — constants and detection.
 *
 * Run with: npx tsx src/import/supportedExtensions.test.ts
 */

import {
  IMPORT_FILE_TYPES, SUPPORTED_IMPORT_EXTENSIONS, detectImportSourceType, importAccept, importPickerExtensions,
} from './types'
import { PROJECT_IMPORT_ACCEPT, detectProjectImportAdapter } from './projectImporters'

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error('FAIL: ' + msg)
}

// ── Constants ──

assert(
  SUPPORTED_IMPORT_EXTENSIONS.length === 11,
  'SUPPORTED_IMPORT_EXTENSIONS has 11 entries'
)
assert(
  SUPPORTED_IMPORT_EXTENSIONS[0] === 'svg' &&
  SUPPORTED_IMPORT_EXTENSIONS[1] === 'dxf' &&
  SUPPORTED_IMPORT_EXTENSIONS[2] === 'stl' &&
  SUPPORTED_IMPORT_EXTENSIONS[3] === 'obj' &&
  SUPPORTED_IMPORT_EXTENSIONS[4] === 'step' &&
  SUPPORTED_IMPORT_EXTENSIONS[5] === 'stp' &&
  SUPPORTED_IMPORT_EXTENSIONS[6] === '3dclip' &&
  SUPPORTED_IMPORT_EXTENSIONS[7] === 'camj' &&
  SUPPORTED_IMPORT_EXTENSIONS[8] === 'png' &&
  SUPPORTED_IMPORT_EXTENSIONS[9] === 'jpg' &&
  SUPPORTED_IMPORT_EXTENSIONS[10] === 'jpeg',
  'SUPPORTED_IMPORT_EXTENSIONS contains svg,dxf,stl,obj,step,stp,3dclip,camj,png,jpg,jpeg in order'
)

// The browser accept list and the desktop picker filter both derive from this.
assert(
  importAccept(importPickerExtensions([])) === '.svg,.dxf,.stl,.obj,.step,.stp,.3dclip,.camj,.png,.jpg,.jpeg',
  'nothing ticked accepts .svg,.dxf,.stl,.obj,.step,.stp,.3dclip,.camj,.png,.jpg,.jpeg'
)

// ── File type checkboxes (issue #1513) ──

assert(
  IMPORT_FILE_TYPES.flatMap((type) => type.extensions).join() === SUPPORTED_IMPORT_EXTENSIONS.join(),
  'the file types cover every supported extension exactly once'
)
assert(importAccept(importPickerExtensions(['PNG'])) === '.png', 'PNG alone accepts only .png')
assert(
  importAccept(importPickerExtensions(['JPG', 'STEP'])) === '.step,.stp,.jpg,.jpeg',
  'STEP and JPG bring both of their spellings'
)

// ── detectImportSourceType ──

assert(detectImportSourceType('part.svg') === 'svg', 'part.svg → svg')
assert(detectImportSourceType('part.dxf') === 'dxf', 'part.dxf → dxf')
assert(detectImportSourceType('model.stl') === 'stl', 'model.stl → stl')
assert(detectImportSourceType('mesh.obj') === 'obj', 'mesh.obj → obj')
assert(detectImportSourceType('relief.3dclip') === '3dclip', 'relief.3dclip → 3dclip')
assert(detectImportSourceType('project.camj') === 'camj', 'project.camj → camj')
assert(detectProjectImportAdapter('sign.crv3d')?.id === 'crv3d', 'sign.crv3d → crv3d project adapter')
assert(detectProjectImportAdapter('sign.crv')?.id === 'crv3d', 'sign.crv → crv3d project adapter')
assert(detectProjectImportAdapter('SIGN.CRV')?.id === 'crv3d', 'SIGN.CRV → crv3d project adapter')
assert(PROJECT_IMPORT_ACCEPT.split(',').includes('.crv'), 'PROJECT_IMPORT_ACCEPT includes .crv')
assert(detectProjectImportAdapter('part.camj') === null, 'part.camj → null project adapter')
assert(detectImportSourceType('bracket.step') === 'step', 'bracket.step → step')
assert(detectImportSourceType('bracket.stp') === 'step', 'bracket.stp → step (one source type, two spellings)')

assert(detectImportSourceType('depth.png') === 'image', 'depth.png → image')
assert(detectImportSourceType('depth.jpg') === 'image', 'depth.jpg → image')
assert(detectImportSourceType('DEPTH.JPEG') === 'image', 'DEPTH.JPEG → image')

// Case-insensitive
assert(detectImportSourceType('PART.SVG') === 'svg', 'PART.SVG → svg')
assert(detectImportSourceType('Model.StL') === 'stl', 'Model.StL → stl')
assert(detectImportSourceType('BRACKET.STP') === 'step', 'BRACKET.STP → step')
assert(detectImportSourceType('Rosette.3dClip') === '3dclip', 'Rosette.3dClip → 3dclip')

// Rejected extensions
assert(detectImportSourceType('image.gif') === null, 'image.gif → null')
assert(detectImportSourceType('doc.txt') === null, 'doc.txt → null')
assert(detectImportSourceType('nofile') === null, 'no extension → null')
assert(detectImportSourceType('') === null, 'empty → null')

console.log('supportedExtensions.test.ts: all tests passed')