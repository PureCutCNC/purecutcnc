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
 * The selected finding's highlight box wraps the finding where it is
 * (issue #1269).
 *
 * Run with: npx tsx src/components/simulation/verifyScene.test.ts
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { VerifyFinding } from '../../app/verify/verifyRun'
import { verifyFindingBox } from './verifyScene'

const grid = { cellSize: 0.01, stockBottomZ: 0, stockTopZ: 1 }
const margin = 0.12

function finding(extra: Partial<VerifyFinding>): VerifyFinding {
  return {
    id: 'region:0', kind: 'unintendedLeftover', operationId: 'finish', size: 0.01, area: 0.001,
    at: { x: 2, y: 3, z: 0.42 }, bounds: { minX: 1.9, minY: 2.9, maxX: 2.1, maxY: 3.1 }, ...extra,
  }
}

test('a region\'s box spans its own height range, not the stock\'s', () => {
  const box = verifyFindingBox(finding({ zRange: { min: 0.4, max: 0.43 } }), grid)
  assert(Math.abs(box.min.y - (0.4 - margin)) < 1e-9 && Math.abs(box.max.y - (0.43 + margin)) < 1e-9, `height ${box.min.y}..${box.max.y}`)
  assert(Math.abs(box.min.x - (1.9 - margin)) < 1e-9 && Math.abs(box.max.z - (3.1 + margin)) < 1e-9, 'plan bounds grow by the margin, plan Y in three\'s Z')
})

test('the box never reaches below the stock', () => {
  const box = verifyFindingBox(finding({ zRange: { min: 0.05, max: 0.1 } }), grid)
  assert.equal(box.min.y, 0)
})

test('a deviation with no height range keeps the stock\'s height', () => {
  const box = verifyFindingBox(finding({}), grid)
  assert.equal(box.min.y, 0)
  assert.equal(box.max.y, 1)
})
