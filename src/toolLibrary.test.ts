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
 * Structural test for the bundled tool library (issue #490).
 *
 * `parseToolLibraryFile` drops an invalid entry rather than throwing — the right
 * runtime behaviour, since one bad tool must not take the whole library down,
 * but it means a typo in `public/tool-library.json` removes a tool with no
 * error anywhere. The count assertion below is what turns that silent drop into
 * a failed build.
 *
 * The V-bit rules matter beyond parsing. A V-bit cannot plunge past its own cone
 * height, `D / (2·tan(θ/2))`, so that height is the deepest countersink it can
 * cut — and Drilling's Countersink mode (#489) refuses any plunge deeper than
 * `maxCutDepth`. An entry whose `maxCutDepth` sits below its cone height would
 * therefore ship a bit that cannot cut its own full-diameter countersink.
 *
 * Run with: npx tsx src/toolLibrary.test.ts
 */

import { readFileSync } from 'node:fs'
import { deepStrictEqual, throws } from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { parseToolLibraryFile, readCustomToolLibrary, serializeProjectToolLibrary, ToolLibraryFileError } from './toolLibrary'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

const libraryPath = fileURLToPath(new URL('../public/tool-library.json', import.meta.url))
const bundledJson = readFileSync(libraryPath, 'utf8')
const raw = JSON.parse(bundledJson) as { tools: unknown[] }
const library = parseToolLibraryFile(raw)

assert(Array.isArray(raw.tools) && raw.tools.length > 0, 'tool-library.json should list tools')

// The load-bearing one: a dropped entry means a malformed tool.
assert(
  library.tools.length === raw.tools.length,
  `every bundled entry must survive parsing — ${raw.tools.length} in the file, `
  + `${library.tools.length} parsed (a dropped entry is a malformed one)`,
)

const seenKeys = new Set<string>()
const seenNames = new Set<string>()
for (const tool of library.tools) {
  assert(tool.key.length > 0, 'every entry needs a key')
  assert(!seenKeys.has(tool.key), `duplicate library key: ${tool.key}`)
  seenKeys.add(tool.key)

  // `toolMatchesLibraryEntry` compares on name among other fields, so two
  // entries sharing a name would fight over "already imported".
  assert(!seenNames.has(tool.name), `duplicate library tool name: ${tool.name}`)
  seenNames.add(tool.name)

  assert(tool.diameter > 0, `${tool.key}: diameter must be positive`)
  assert(tool.maxCutDepth >= 0, `${tool.key}: maxCutDepth cannot be negative`)
}

// Keep each Whiteside model available in both unit systems, with a pitch within its flat width.
for (const [model, units, diameter, radius, cuttingLength] of [
  [1370, 'inch', 0.4375, 0.125, 0.3125],
  [1370, 'mm', 11.1125, 3.175, 7.9375],
  [1372, 'inch', 0.75, 0.25, 0.625],
  [1372, 'mm', 19.05, 6.35, 15.875],
] as const) {
  const key = `bowl_tray_whiteside_${model}_${units}`
  const tool = library.tools.find((entry) => entry.key === key)
  assert(tool?.type === 'bowl_tray' && tool.units === units, `${key}: missing Bowl / tray cutter`)
  deepStrictEqual([tool.diameter, tool.cornerRadius, tool.cuttingLength, tool.maxCutDepth], [
    diameter, radius, cuttingLength, cuttingLength,
  ])
  assert(tool.defaultStepover * diameter <= diameter - 2 * radius, `${key}: stepover must fit the flat width`)
}

// ── V-bits ───────────────────────────────────────────────────────────

const vBits = library.tools.filter((tool) => tool.type === 'v_bit')
assert(vBits.length > 0, 'the library should ship V-bits')

for (const tool of vBits) {
  const angle = tool.vBitAngle
  assert(
    angle !== null && angle > 0 && angle < 180,
    `${tool.key}: a V-bit needs an included angle in (0, 180), got ${angle}`,
  )

  const coneHeight = tool.diameter / (2 * Math.tan((angle * Math.PI) / 360))
  assert(
    tool.maxCutDepth >= coneHeight,
    `${tool.key}: maxCutDepth ${tool.maxCutDepth} is below the cone height `
    + `${coneHeight.toFixed(4)}, so this bit cannot cut its own full-diameter countersink`,
  )
}

// Countersinking is the reason #490 added these: both fastener standards must be
// reachable, and a metric project must find a V-bit sized in mm rather than
// having to convert an imperial one.
for (const angle of [30, 60, 90, 120]) {
  for (const units of ['mm', 'inch'] as const) {
    assert(
      vBits.some((tool) => tool.vBitAngle === angle && tool.units === units),
      `the library should ship a ${angle}° V-bit in ${units}`,
    )
  }
}

assert(
  vBits.some((tool) => tool.vBitAngle === 82),
  'the library should ship an 82° bit for imperial flat-head countersinks',
)

console.log(`tool library: ${library.tools.length} entries, ${vBits.length} V-bits — all assertions passed`)

const custom = readCustomToolLibrary(bundledJson)
deepStrictEqual(custom, library, 'an unmodified bundled library is also a valid custom file')

const projectTools = custom.tools.map(({ key, ...tool }) =>
  tool.type === 'plasma'
    ? { ...tool, id: key, qtplasmacMaterialNumber: 46 }
    : { ...tool, id: key, ...(tool.type === 'flat_endmill' ? { number: tool.units === 'mm' ? 6 : 20 } : {}) },
)
const exported = readCustomToolLibrary(serializeProjectToolLibrary('Shop tools', projectTools))
assert(exported.name === 'Shop tools', 'export retains the library name')
deepStrictEqual(
  exported.tools.map(({ key: _key, ...tool }) => tool),
  projectTools.map(({ id: _id, ...tool }) => tool),
  'export/load preserves all milling and plasma settings in both unit systems',
)

function toolFile(tools: unknown[], version = '1'): string {
  return JSON.stringify({ name: 'Shop tools', version, tools })
}

const mill = custom.tools.find((tool) => tool.type === 'flat_endmill')!
const torch = custom.tools.find((tool) => tool.type === 'plasma')!
const vBit = custom.tools.find((tool) => tool.type === 'v_bit')!

for (const number of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '6', null]) {
  throws(() => readCustomToolLibrary(toolFile([{ ...mill, number }])), { reason: 'field', row: 1, field: 'number' })
}
throws(() => readCustomToolLibrary(toolFile([{ ...torch, number: 6 }])), { reason: 'field', row: 1, field: 'number' })

const differentlyNamedTools = ['', '   ', mill.name].map((name, index) => ({
  ...mill, id: String(index), name,
}))
const namesRoundTrip = readCustomToolLibrary(serializeProjectToolLibrary('Shop tools', differentlyNamedTools))
deepStrictEqual(
  namesRoundTrip.tools.map((tool) => tool.name),
  differentlyNamedTools.map((tool) => tool.name),
  'export/load preserves blank and whitespace-only project tool names',
)

for (const field of ['pierceHeight', 'cutHeight', 'pierceDelay'] as const) {
  const { [field]: _omitted, ...incompleteTorch } = torch
  throws(() => readCustomToolLibrary(toolFile([mill, incompleteTorch])), { reason: 'field', row: 2, field })
  throws(() => readCustomToolLibrary(toolFile([{ ...torch, [field]: -1 }])), { reason: 'field', row: 1, field })
  assert(readCustomToolLibrary(toolFile([{ ...torch, [field]: 0 }])).tools[0]?.[field] === 0,
    'explicit zero remains a valid plasma setting')
}

throws(() => readCustomToolLibrary('{'), { name: 'Error', reason: 'json' })
throws(() => readCustomToolLibrary('{"name":"Shop tools","version":"1"}'), { reason: 'format' })
throws(() => readCustomToolLibrary(toolFile([], '2')), { reason: 'version' })
throws(() => readCustomToolLibrary(toolFile([mill, {}])), { reason: 'field', row: 2, field: 'key' })
throws(() => readCustomToolLibrary(toolFile([{ ...mill, name: undefined }])), { reason: 'field', row: 1, field: 'name' })
throws(() => readCustomToolLibrary(toolFile([mill, mill])), { reason: 'duplicateKey', row: 2 })
throws(() => readCustomToolLibrary(toolFile([{ ...mill, defaultStepdown: -1 }])), { reason: 'row', row: 1 })
throws(() => readCustomToolLibrary(toolFile([{ ...mill, defaultRpm: 0.5 }])), { reason: 'field', row: 1, field: 'defaultRpm' })
throws(() => readCustomToolLibrary(toolFile([{ ...mill, presets: [{ name: 'Wood' }] }])), { reason: 'field', row: 1, field: 'presets[0].feed' })
throws(() => readCustomToolLibrary(toolFile([{ ...torch, defaultPlungeFeed: 'fast' }])), { reason: 'field', row: 1, field: 'defaultPlungeFeed' })
throws(() => readCustomToolLibrary(toolFile([{ ...torch, qtplasmacMaterialNumber: 0 }])), { reason: 'field', row: 1, field: 'qtplasmacMaterialNumber' })
throws(() => readCustomToolLibrary(toolFile([{ ...vBit, vBitAngle: null }])), { reason: 'field', row: 1, field: 'vBitAngle' })
throws(
  () => serializeProjectToolLibrary('Shop tools', [{ ...mill, id: 'invalid', maxCutDepth: -1 }]),
  ToolLibraryFileError,
  'export refuses legacy values that cannot be round-tripped',
)
