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

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SEAM_MARKERS, seamFindings } from './check-seam-absent'

const dir = mkdtempSync(join(tmpdir(), 'seam-absent-'))
try {
  mkdirSync(join(dir, 'assets'))
  writeFileSync(join(dir, 'index.html'), '<script type="module" src="./assets/index.js"></script>')
  // The software-WebGL flag name is in release builds on purpose: it is read only when the seam is on.
  writeFileSync(join(dir, 'assets', 'index.js'), 'const f=`__pcTestAllowSoftwareWebgl`;function g(e){return e?globalThis[f]===!0:!1}')
  writeFileSync(join(dir, 'assets', 'notes.txt'), '__pcImport is ignored outside js and html')
  assert.deepEqual(seamFindings(dir), [])

  for (const marker of SEAM_MARKERS) {
    writeFileSync(join(dir, 'assets', 'chunk.js'), `var a=1;${marker};`)
    assert.deepEqual(seamFindings(dir), [`assets/chunk.js contains ${marker}`])
  }
  writeFileSync(join(dir, 'assets', 'chunk.js'), 'window.__pcTest={getHoveredFeatureId:async()=>null};window.__pcImport=async e=>e')
  assert.equal(seamFindings(dir).length, 3)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log('check-seam-absent tests passed')
