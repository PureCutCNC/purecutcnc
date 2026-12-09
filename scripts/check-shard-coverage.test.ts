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
import { shardCoverageProblems, type ShardReport } from './check-shard-coverage'

const discovered = ['src/a.test.ts', 'src/b.test.ts', 'src/c.test.ts', 'tools/d.test.ts']
const pass = (path: string) => ({ path, exitCode: 0 })
const shard = (index: number, files: ShardReport['files'], extra: Partial<ShardReport> = {}): ShardReport => ({
  complete: true, shard: { index, count: 2 }, files, ...extra,
})
const good = (): ShardReport[] => [
  shard(1, [pass('src/a.test.ts'), pass('tools/d.test.ts')]),
  shard(2, [pass('src/b.test.ts'), pass('src/c.test.ts')]),
]

assert.deepEqual(shardCoverageProblems(good(), 2, discovered), [], 'a complete, disjoint, green split passes')

assert.deepEqual(
  shardCoverageProblems([good()[0]], 2, discovered),
  ['no report from shard 2/2'],
  'a missing shard is named, and coverage is not judged on half the reports',
)

{
  const reports = good()
  reports[1] = shard(2, [pass('src/b.test.ts')])
  assert.deepEqual(shardCoverageProblems(reports, 2, discovered), ['src/c.test.ts ran in no shard'])
}
{
  const reports = good()
  reports[1].files.push(pass('src/a.test.ts'))
  assert.deepEqual(shardCoverageProblems(reports, 2, discovered), ['src/a.test.ts ran in shards 1, 2'])
}
{
  const reports = good()
  reports[0].files[0] = { path: 'src\\a.test.ts', exitCode: 1 }
  reports[1].files[0] = { path: 'src/b.test.ts', exitCode: 124, timedOut: true }
  assert.deepEqual(shardCoverageProblems(reports, 2, discovered), [
    'src/a.test.ts failed in shard 1/2 (exit 1)',
    'src/b.test.ts timed out in shard 2/2',
  ], 'failures and timeouts are named; Windows separators match')
}
{
  const reports = good()
  reports[0].complete = false
  assert.deepEqual(shardCoverageProblems(reports, 2, discovered), ['shard 1/2 did not finish (its report is incomplete)'])
}
{
  const reports = good()
  reports[1] = shard(2, [pass('src/b.test.ts')], { skippedFiles: ['src/c.test.ts'] })
  assert.deepEqual(shardCoverageProblems(reports, 2, discovered), ['src/c.test.ts was skipped but is not in KNOWN_FAILING_TESTS'])
  assert.deepEqual(shardCoverageProblems(reports, 2, discovered, new Set(['src/c.test.ts'])), [], 'a known-failing skip is allowed')
}
{
  const reports = good()
  reports[1].files.push(pass('src/gone.test.ts'))
  assert.deepEqual(shardCoverageProblems(reports, 2, discovered), ['src/gone.test.ts is in a report but is not a discovered test file'])
}
{
  const reports = [...good(), shard(2, [])]
  assert.ok(shardCoverageProblems(reports, 2, discovered).includes('shard 2/2 reported twice'))
  const wrongSplit = good().map((r) => ({ ...r, shard: { index: r.shard?.index ?? 0, count: 3 } }))
  assert.ok(shardCoverageProblems(wrongSplit, 2, discovered).includes('shard 1/3 is not part of a 2-way split'))
  const { complete: _complete, ...legacy } = good()[0]
  assert.ok(shardCoverageProblems([{ ...legacy }, good()[1]], 2, discovered).includes('shard 1/2 did not finish (its report is incomplete)'),
    'a report without the complete flag (older runner) counts as unfinished')
}

console.log('scripts/check-shard-coverage.test.ts: all assertions passed')
