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
import { e2eShardCoverageProblems, reportTests, type PlaywrightReport } from './check-e2e-shard-coverage'

type Entry = [file: string, describe: string | null, title: string, status?: string]

function report(entries: Entry[], shard?: { current: number, total: number }): PlaywrightReport {
  const files = new Map<string, Entry[]>()
  for (const entry of entries) files.set(entry[0], [...(files.get(entry[0]) ?? []), entry])
  return {
    config: { shard: shard ?? null },
    suites: [...files].map(([file, fileEntries]) => ({
      title: file,
      specs: fileEntries.filter((entry) => entry[1] === null).map(([, , title, status]) => ({
        title, file, tests: [{ projectName: '', status }],
      })),
      suites: [...new Set(fileEntries.map((entry) => entry[1]).filter((name): name is string => name !== null))].map((describe) => ({
        title: describe,
        specs: fileEntries.filter((entry) => entry[1] === describe).map(([, , title, status]) => ({
          title, file, tests: [{ projectName: '', status }],
        })),
      })),
    })),
  }
}

const all: Entry[] = [
  ['a.spec.ts', null, 'one'],
  ['a.spec.ts', 'group', 'two'],
  ['b.spec.ts', null, 'three'],
  ['b.spec.ts', 'group', 'two'],
]
const listed = report(all)
const ran = (entries: Entry[], current: number, status = 'expected'): PlaywrightReport =>
  report(entries.map(([file, describe, title]) => [file, describe, title, status]), { current, total: 2 })

// Keys keep describe titles and the file, so equal titles in different places stay distinct.
assert.deepEqual(reportTests(listed).map((test) => test.key), [
  'a.spec.ts › one []', 'a.spec.ts › group › two []', 'b.spec.ts › three []', 'b.spec.ts › group › two []',
])

// A clean split, including a flaky pass, which counts as run.
assert.deepEqual(e2eShardCoverageProblems(listed, [ran(all.slice(0, 2), 1), ran(all.slice(2), 2, 'flaky')], 2), [])

// Shard bookkeeping is judged before coverage.
assert.deepEqual(e2eShardCoverageProblems(listed, [ran(all, 1)], 2), ['shard 2/2 has no report'])
assert.deepEqual(e2eShardCoverageProblems(listed, [ran(all.slice(0, 2), 1), ran(all.slice(2), 1)], 2), [
  'shard 1/2 reported twice', 'shard 2/2 has no report',
])
assert.deepEqual(e2eShardCoverageProblems(listed, [report(all), ran(all, 1), ran([], 2)], 2), [
  'a report is not part of the 2-way split (shard missing)',
])

// Coverage: a test in no shard, a test in two, a test that is not listed.
assert.deepEqual(e2eShardCoverageProblems(listed, [ran(all.slice(0, 1), 1), ran(all.slice(2), 2)], 2), [
  'ran in no shard: a.spec.ts › group › two []',
])
assert.deepEqual(e2eShardCoverageProblems(listed, [ran(all.slice(0, 2), 1), ran(all.slice(1), 2)], 2), [
  'ran in 2 shards: a.spec.ts › group › two []',
])
assert.deepEqual(e2eShardCoverageProblems(listed, [ran(all.slice(0, 2), 1), ran([...all.slice(2), ['c.spec.ts', null, 'new']], 2)], 2), [
  'not in the test list: c.spec.ts › new []',
])

// A final failure fails the check; skipped tests count as run.
assert.deepEqual(e2eShardCoverageProblems(listed, [ran(all.slice(0, 2), 1, 'unexpected'), ran(all.slice(2), 2, 'skipped')], 2), [
  'failed: a.spec.ts › one []', 'failed: a.spec.ts › group › two []',
])

console.log('check-e2e-shard-coverage tests passed')
