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
 * What a canvas click does during a Move or Copy (issue #1621).
 *
 * Run with: npx tsx src/components/canvas/moveTargetClick.test.ts
 */

import assert from 'node:assert/strict'
import { isMoveDistanceEdit, resolveMoveTargetClick } from './moveTargetClick'

const typing = { kind: 'move', distance: '5' } as const
const shown = { kind: 'copy', distance: '5', shownOnly: true } as const

// The target click.
assert.equal(resolveMoveTargetClick('mouse', false, null), 'finish', 'a mouse click finishes at the target')
assert.equal(resolveMoveTargetClick(null, false, null), 'finish', 'an unknown pointer behaves like a mouse')
assert.equal(resolveMoveTargetClick('touch', false, null), 'confirm', 'a tap shows the distance first')
assert.equal(resolveMoveTargetClick('pen', false, null), 'confirm', 'a pen behaves like a finger')

// A click while the distance is open.
assert.equal(resolveMoveTargetClick('mouse', true, typing), 'apply', 'a click uses the distance being edited')
assert.equal(resolveMoveTargetClick('touch', true, typing), 'apply', 'a tap keeps a distance being edited')
assert.equal(resolveMoveTargetClick('mouse', true, shown), 'apply')
assert.equal(resolveMoveTargetClick('touch', true, shown), 'confirm', 'a tap picks a new target while nothing is edited')

// The number-of-copies prompt owns the next step.
assert.equal(resolveMoveTargetClick('mouse', true, null), 'ignore')
assert.equal(resolveMoveTargetClick('touch', true, null), 'ignore')

assert.equal(isMoveDistanceEdit(typing), true)
assert.equal(isMoveDistanceEdit({ kind: 'offset', distance: '5' }), false)
assert.equal(isMoveDistanceEdit(null), false)

console.log('moveTargetClick.test.ts passed')
