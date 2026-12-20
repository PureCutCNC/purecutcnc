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
import { readFileSync, writeFileSync } from 'node:fs'

const root = 'work/p2/'
const read = path => JSON.parse(readFileSync(root + path + '.json', 'utf8'))
const { cases, count, pitch, indexMs, searchMs } = read('guitar')
const report = { count, pitch, indexMs, searchMs, regions: {}, browsers: {} }
const loads = [0, 1, 2]
function stats(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (!sorted.length) return null
  const at = p => sorted[Math.ceil(sorted.length * p) - 1]
  return { n: sorted.length, median: at(.5), p95: at(.95), worst: at(1) }
}
for (const { label, base, fine, adjacent, cover } of cases) {
  report.regions[label] = { base, fine, adjacent, coverMoves: cover.reduce((n, t) => n + t.count, 0) }
}
let failures = 0
for (const browser of ['chrome', 'safari']) {
  const dir = 'results/' + browser + '/'
  const all = key => loads.map(i => read(dir + i + '-' + key))
  assert(read(dir + '2-done'))
  const env = all('env')
  const summary = { env, setup: all('guitar'), coldControl: all('control'), accuracy: {}, timing: {} }
  report.browsers[browser] = summary
  for (const label of ['control', ...cases.map(c => c.label)]) {
    for (const level of ['base', 'fine', 'adjacent']) {
      const key = label + '-' + level
      const rows = all(key)
      summary.accuracy[key] = rows
      for (const { p2 } of rows) failures += p2.over + p2.through
      if (key === 'control-fine') assert(rows.every(r => r.p1.over && r.p2.cuts > r.p1.cuts))
    }
    if (label === 'control') continue
    for (const level of ['base', 'fine', 'cover']) {
      const key = label + '-' + level
      const samples = all(key + '-times')
      assert(samples.every(a => a.length === 34))
      const rows = samples.flat()
      const wall = stats(rows.map(r => r.wall))
      const submit = stats(rows.map(r => r.submit))
      const gpu = stats(rows.map(r => r.gpu))
      assert.equal(wall.n, 102)
      summary.timing[key] = { wall, submit, gpu, samples }
      console.log(browser, key, wall, 'GPU p95', gpu?.p95 ?? 'unavailable')
    }
  }
}
writeFileSync(root + 'results/report.json', JSON.stringify(report, null, 2))
assert.equal(failures, 0, 'Check height and cut-through mismatches in report.json')
