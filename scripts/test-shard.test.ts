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
import { readFileSync } from 'node:fs'
import { DEFAULT_WEIGHT_MS, parseShard, partitionFiles } from './test-shard'

const weights = JSON.parse(readFileSync(new URL('./test-weights.json', import.meta.url), 'utf8')) as Record<string, number>

// The real weighted files plus a batch the table does not know about.
const files = [
  ...Object.keys(weights),
  ...Array.from({ length: 40 }, (_, i) => `src/unknown/file${String(i).padStart(2, '0')}.test.ts`),
]

function testEveryFileExactlyOnce(): void {
  for (let count = 1; count <= 4; count += 1) {
    const shards = partitionFiles(files, count, weights)
    assert.equal(shards.length, count)
    const all = shards.flat()
    assert.equal(all.length, files.length, `count=${count}: total files`)
    assert.equal(new Set(all).size, files.length, `count=${count}: no duplicates`)
    for (const file of files) assert.ok(all.includes(file), `count=${count}: ${file} assigned`)
    for (const shard of shards) assert.ok(shard.length > 0, `count=${count}: no empty shard`)
  }
}

function testDeterministicAndOrderIndependent(): void {
  const forward = partitionFiles(files, 3, weights)
  const reversed = partitionFiles([...files].reverse(), 3, weights)
  assert.deepEqual(reversed, forward)
  // Windows separators map onto the same weights and the same assignment.
  const windows = partitionFiles(files.map((file) => file.split('/').join('\\')), 3, weights)
  assert.deepEqual(windows.map((shard) => shard.map((file) => file.split('\\').join('/'))), forward)
}

function testBalanced(): void {
  const shards = partitionFiles(files, 3, weights)
  const loads = shards.map((shard) => shard.reduce((sum, file) => sum + (weights[file] ?? DEFAULT_WEIGHT_MS), 0))
  const heaviest = Math.max(...Object.values(weights))
  // Greedy bound: no shard exceeds the average by more than the heaviest file.
  const average = loads.reduce((a, b) => a + b, 0) / loads.length
  for (const load of loads) assert.ok(load <= average + heaviest, `load ${load} within ${average} + ${heaviest}`)
}

function testParseShard(): void {
  assert.equal(parseShard(undefined), null)
  assert.equal(parseShard(''), null)
  assert.deepEqual(parseShard('2/3'), { index: 2, count: 3 })
  assert.deepEqual(parseShard(' 1 / 1 '), { index: 1, count: 1 })
  assert.throws(() => parseShard('0/3'))
  assert.throws(() => parseShard('4/3'))
  assert.throws(() => parseShard('1/0'))
  assert.throws(() => parseShard('a/b'))
  assert.throws(() => parseShard('2'))
}

testEveryFileExactlyOnce()
testDeterministicAndOrderIndependent()
testBalanced()
testParseShard()
console.log('scripts/test-shard.test.ts: all assertions passed')
