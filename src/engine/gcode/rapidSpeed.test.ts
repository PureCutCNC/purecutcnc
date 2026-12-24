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
 * Rapid traverse speeds (issue #642): the optional fields, the defaults and
 * the time a rapid takes. That exported programs never read the speeds is
 * checked for every bundled machine in `templateByteIdentity.test.ts`.
 *
 * Run with: npx tsx src/engine/gcode/rapidSpeed.test.ts
 */

import assert from 'node:assert/strict'
import { BUNDLED_DEFINITIONS } from './definitions'
import { DEFAULT_RAPID_SPEED_XY, DEFAULT_RAPID_SPEED_Z, rapidMoveSeconds, resolveRapidSpeeds, statesRapidSpeeds } from './rapidSpeed'
import { MachineDefinitionStructureSchema, validateMachineDefinition } from './types'
import type { MachineDefinition } from './types'

function machine(speeds: Record<string, unknown> = {}): MachineDefinition {
  const grbl = structuredClone(BUNDLED_DEFINITIONS.find((definition) => definition.id === 'grbl')!)
  return { ...grbl, motion: { ...grbl.motion, ...speeds } } as MachineDefinition
}

function near(actual: number, expected: number, message: string): void {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${message}: ${actual}, expected ${expected}`)
}

// A definition without the fields gains nothing from either reader, and no
// bundled machine states a speed (that would raise an update notice on every
// existing project).
for (const bundled of BUNDLED_DEFINITIONS) {
  for (const parsed of [validateMachineDefinition(bundled), MachineDefinitionStructureSchema.parse(bundled)]) {
    assert.ok(!('rapidSpeedXY' in parsed.motion) && !('rapidSpeedZ' in parsed.motion), `${bundled.id}: no speed is injected`)
  }
}

// A stated speed survives both readers; an unusable one is refused.
{
  const stated = machine({ rapidSpeedXY: 5000, rapidSpeedZ: 800 })
  for (const parsed of [validateMachineDefinition(stated), MachineDefinitionStructureSchema.parse(stated)]) {
    assert.equal(parsed.motion.rapidSpeedXY, 5000)
    assert.equal(parsed.motion.rapidSpeedZ, 800)
  }
  for (const key of ['rapidSpeedXY', 'rapidSpeedZ']) {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '5000', null]) {
      assert.throws(() => validateMachineDefinition(machine({ [key]: bad })), `${key}: ${String(bad)} is refused`)
    }
  }
}

// Each missing speed takes its own default, and only two stated speeds count
// as stated.
{
  assert.deepEqual(resolveRapidSpeeds(null, 'mm'), { xy: DEFAULT_RAPID_SPEED_XY, z: DEFAULT_RAPID_SPEED_Z })
  assert.deepEqual(resolveRapidSpeeds(machine(), 'mm'), { xy: DEFAULT_RAPID_SPEED_XY, z: DEFAULT_RAPID_SPEED_Z })
  assert.deepEqual(resolveRapidSpeeds(machine({ rapidSpeedXY: 5000 }), 'mm'), { xy: 5000, z: DEFAULT_RAPID_SPEED_Z })
  assert.deepEqual(resolveRapidSpeeds(machine({ rapidSpeedZ: 800 }), 'mm'), { xy: DEFAULT_RAPID_SPEED_XY, z: 800 })
  const both = machine({ rapidSpeedXY: 5080, rapidSpeedZ: 508 })
  assert.deepEqual(resolveRapidSpeeds(both, 'mm'), { xy: 5080, z: 508 })
  const inch = resolveRapidSpeeds(both, 'inch')
  near(inch.xy, 200, 'inch XY speed')
  near(inch.z, 20, 'inch Z speed')

  assert.equal(statesRapidSpeeds(null), false)
  assert.equal(statesRapidSpeeds(machine()), false)
  assert.equal(statesRapidSpeeds(machine({ rapidSpeedXY: 5000 })), false)
  assert.equal(statesRapidSpeeds(machine({ rapidSpeedZ: 800 })), false)
  assert.equal(statesRapidSpeeds(both), true)
}

// A rapid takes as long as its slowest axis.
{
  const speeds = { xy: 600, z: 60 }
  const origin = { x: 0, y: 0, z: 0 }
  near(rapidMoveSeconds(origin, origin, speeds), 0, 'no move')
  near(rapidMoveSeconds(origin, { x: 30, y: -40, z: 0 }, speeds), 4, 'a diagonal takes as long as its longer axis')
  near(rapidMoveSeconds(origin, { x: 0, y: 0, z: -5 }, speeds), 5, 'a Z rapid uses the Z speed')
  near(rapidMoveSeconds(origin, { x: 100, y: 0, z: 5 }, speeds), 10, 'XY governs a combined rapid when it is slower')
  near(rapidMoveSeconds(origin, { x: 10, y: 0, z: 5 }, speeds), 5, 'Z governs a combined rapid when it is slower')
}

console.log('rapid speed tests passed')
