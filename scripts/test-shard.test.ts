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
import {
  buildWeights,
  DEFAULT_WEIGHT_MS,
  longestFirst,
  mergeWeights,
  parseShard,
  partitionFiles,
  unweightedSlowFiles,
  weightOf,
  weightsFor,
  type WeightsTable,
} from './test-shard'

const table = JSON.parse(readFileSync(new URL('./test-weights.json', import.meta.url), 'utf8')) as WeightsTable

function testCheckedInTable(): void {
  assert.equal(table.schemaVersion, 2)
  for (const platform of ['linux', 'darwin', 'win32']) {
    const weights = table.platforms[platform]
    assert.ok(weights, `table has ${platform}`)
    assert.ok(weights.defaultMs > 0, `${platform} defaultMs`)
    assert.ok(Object.keys(weights.files).length > 0, `${platform} has weighted files`)
    for (const key of Object.keys(weights.files)) assert.ok(!key.includes('\\'), `${platform} key ${key} uses forward slashes`)
  }
}

function filesFor(platform: string): string[] {
  // The real weighted files plus a batch the table does not know about.
  return [
    ...Object.keys(weightsFor(table, platform).files),
    ...Array.from({ length: 40 }, (_, i) => `src/unknown/file${String(i).padStart(2, '0')}.test.ts`),
  ]
}

function testEveryFileExactlyOnce(): void {
  for (const platform of ['linux', 'darwin', 'win32']) {
    const weights = weightsFor(table, platform)
    const files = filesFor(platform)
    for (let count = 1; count <= 4; count += 1) {
      const shards = partitionFiles(files, count, weights)
      assert.equal(shards.length, count)
      const all = shards.flat()
      assert.equal(all.length, files.length, `${platform} count=${count}: total files`)
      assert.equal(new Set(all).size, files.length, `${platform} count=${count}: no duplicates`)
      for (const file of files) assert.ok(all.includes(file), `${platform} count=${count}: ${file} assigned`)
      for (const shard of shards) assert.ok(shard.length > 0, `${platform} count=${count}: no empty shard`)
    }
  }
}

function testDeterministicAndOrderIndependent(): void {
  const weights = weightsFor(table, 'win32')
  const files = filesFor('win32')
  const forward = partitionFiles(files, 3, weights)
  assert.deepEqual(partitionFiles([...files].reverse(), 3, weights), forward)
  // Windows separators map onto the same weights and the same assignment.
  const windows = partitionFiles(files.map((file) => file.split('/').join('\\')), 3, weights)
  assert.deepEqual(windows.map((shard) => shard.map((file) => file.split('\\').join('/'))), forward)
}

function testBalanced(): void {
  for (const platform of ['linux', 'darwin', 'win32']) {
    const weights = weightsFor(table, platform)
    const shards = partitionFiles(filesFor(platform), 3, weights)
    const loads = shards.map((shard) => shard.reduce((sum, file) => sum + weightOf(weights, file), 0))
    const heaviest = Math.max(...Object.values(weights.files))
    // Greedy bound: no shard exceeds the average by more than the heaviest file.
    const average = loads.reduce((a, b) => a + b, 0) / loads.length
    for (const load of loads) assert.ok(load <= average + heaviest, `${platform} load ${load} within ${average} + ${heaviest}`)
  }
}

function testPlatformFallback(): void {
  assert.equal(weightsFor(table, 'darwin'), table.platforms.darwin)
  assert.equal(weightsFor(table, 'win32'), table.platforms.win32)
  assert.equal(weightsFor(table, 'freebsd'), table.platforms.linux)
  const empty: WeightsTable = { schemaVersion: 2, source: 'test', platforms: {} }
  assert.deepEqual(weightsFor(empty, 'darwin'), { defaultMs: DEFAULT_WEIGHT_MS, files: {} })
}

function testBuildWeights(): void {
  const built = buildWeights([
    { runner: { platform: 'win32' }, files: [{ path: 'src\\a.test.ts', durationMs: 9000 }, { path: 'src\\b.test.ts', durationMs: 1000 }] },
    { runner: { platform: 'win32' }, files: [{ path: 'src\\c.test.ts', durationMs: 3000 }, { path: 'src\\a.test.ts', durationMs: 7000 }] },
    { runner: { platform: 'linux' }, files: [{ path: 'src/a.test.ts', durationMs: 4000 }] },
  ], 'unit')
  assert.deepEqual(built, {
    schemaVersion: 2,
    source: 'unit',
    platforms: {
      linux: { defaultMs: 4000, files: {} },
      win32: { defaultMs: 2000, files: { 'src/a.test.ts': 9000 } },
    },
  })
}

function testUnweightedSlowFiles(): void {
  const weights = { defaultMs: 1000, files: { 'src/known.test.ts': 40000 } }
  const flagged = unweightedSlowFiles([
    { rel: 'src\\known.test.ts', durationMs: 60000 },
    { rel: 'src/new-heavy.test.ts', durationMs: 31000 },
    { rel: 'src/new-light.test.ts', durationMs: 2000 },
  ], weights)
  assert.deepEqual(flagged.map((file) => file.rel), ['src/new-heavy.test.ts'])
}

function testLongestFirst(): void {
  const weights = { defaultMs: 1000, files: { 'src/b.test.ts': 9000, 'src/c.test.ts': 9000, 'src/a.test.ts': 50 } }
  const files = ['src/a.test.ts', 'src/d.test.ts', 'src/c.test.ts', 'src/b.test.ts']
  assert.deepEqual(
    longestFirst(files, weights),
    ['src/b.test.ts', 'src/c.test.ts', 'src/d.test.ts', 'src/a.test.ts'],
    'heaviest first, ties by path, unknown files at the default weight',
  )
  assert.deepEqual(longestFirst([...files].reverse(), weights), longestFirst(files, weights), 'independent of input order')
  for (const shard of partitionFiles(filesFor('linux'), 3, weightsFor(table, 'linux'))) {
    const weightsOf = shard.map((file) => weightOf(weightsFor(table, 'linux'), file))
    assert.deepEqual(weightsOf, [...weightsOf].sort((a, b) => b - a), 'each shard comes out heaviest first')
  }
}

function testMergeWeights(): void {
  const existing: WeightsTable = {
    schemaVersion: 2,
    source: 'pr-check run 1',
    platforms: {
      linux: { defaultMs: 900, files: { 'src/a.test.ts': 9000 } },
      darwin: { defaultMs: 1500, files: { 'src/a.test.ts': 20000 } },
    },
  }
  const fresh: WeightsTable = { schemaVersion: 2, source: 'pr-check run 2', platforms: { linux: { defaultMs: 800, files: {} } } }
  const merged = mergeWeights(existing, fresh)
  assert.deepEqual(merged.platforms.linux, fresh.platforms.linux, 'the refreshed platform is replaced whole')
  assert.deepEqual(merged.platforms.darwin, existing.platforms.darwin, 'an unmeasured platform is kept')
  assert.equal(merged.source, 'linux: pr-check run 2; darwin: pr-check run 1', 'the source says where each table came from')
  const all = mergeWeights(existing, { ...fresh, platforms: { ...existing.platforms, ...fresh.platforms } })
  assert.equal(all.source, 'pr-check run 2', 'a full refresh names one source')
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

testCheckedInTable()
testEveryFileExactlyOnce()
testLongestFirst()
testMergeWeights()
testDeterministicAndOrderIndependent()
testBalanced()
testPlatformFallback()
testBuildWeights()
testUnweightedSlowFiles()
testParseShard()
console.log('scripts/test-shard.test.ts: all assertions passed')
