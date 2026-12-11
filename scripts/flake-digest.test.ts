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
import { failedUnitFiles, isUnitJob, playwrightOutcomes, renderDigest, retryWithEscapeSequences, type Outcome, type PlaywrightReport, type RunContext } from './flake-digest'

const run = (runId: number, branch: string, createdAt = '2026-12-01T10:00:00Z'): RunContext => ({
  runId, runUrl: `https://github.com/o/r/actions/runs/${runId}`, branch, createdAt,
})

// The shape Playwright's JSON reporter writes: file suites, nested describes,
// `file` relative to testDir, a test status per spec and one result per attempt.
const report: PlaywrightReport = {
  suites: [{
    title: 'verifyExportedPath.smoke.spec.ts',
    file: 'verifyExportedPath.smoke.spec.ts',
    specs: [
      { title: 'top-level pass', file: 'verifyExportedPath.smoke.spec.ts', tests: [{ status: 'expected', results: [{ status: 'passed' }] }] },
      { title: 'top-level flake', file: 'verifyExportedPath.smoke.spec.ts', tests: [{ status: 'flaky', results: [{ status: 'failed' }, { status: 'passed' }] }] },
    ],
    suites: [{
      title: 'Verify exported path smoke',
      file: 'verifyExportedPath.smoke.spec.ts',
      specs: [
        { title: 'runs each comparison', file: 'verifyExportedPath.smoke.spec.ts', tests: [{ status: 'unexpected', results: [{ status: 'timedOut' }, { status: 'timedOut' }] }] },
        { title: 'skipped one', file: 'verifyExportedPath.smoke.spec.ts', tests: [{ status: 'skipped', results: [] }] },
      ],
    }],
  }],
}

function testPlaywrightOutcomes(): void {
  const outcomes = playwrightOutcomes(report, run(7, 'feat/a'))
  assert.deepEqual(outcomes.map(({ kind, id, attempts }) => ({ kind, id, attempts })), [
    { kind: 'flaky', id: 'e2e/verifyExportedPath.smoke.spec.ts › top-level flake', attempts: 2 },
    { kind: 'failed', id: 'e2e/verifyExportedPath.smoke.spec.ts › Verify exported path smoke › runs each comparison', attempts: 2 },
  ], 'flaky and unexpected tests only, ids carry the e2e path and describe titles')
  assert.equal(outcomes[0].runUrl, 'https://github.com/o/r/actions/runs/7')
  assert.deepEqual(playwrightOutcomes({}, run(1, 'x')), [], 'an empty report yields nothing')
}

function testFailedUnitFiles(): void {
  const log = [
    '2026-11-28T10:00:00Z run-tests: FAILED src\\engine\\toolpaths\\arcReconstruction.test.ts (exit 1)',
    'run-tests: FAILED src/engine/gcode/exportParity.matrix.test.ts (exit 1)',
    'run-tests: FAILED src/engine/gcode/exportParity.matrix.test.ts (exit 1)',
    'run-tests: TIMING src/a.test.ts 12ms (exit 0)',
  ].join('\n')
  assert.deepEqual(failedUnitFiles(log), [
    'src/engine/gcode/exportParity.matrix.test.ts',
    'src/engine/toolpaths/arcReconstruction.test.ts',
  ], 'deduplicated, sorted, forward slashes')
}

function testIsUnitJob(): void {
  assert.ok(isUnitJob('build'))
  assert.ok(isUnitJob('Unit tests - linux (3/4)'))
  assert.ok(isUnitJob('Unit tests - windows-latest shards / Shard 2/3'))
  assert.ok(!isUnitJob('Unit tests - windows-latest'), 'the gate job only reports the shards\' result')
  assert.ok(!isUnitJob('E2E - CAM and interaction'))
}

function testRenderDigest(): void {
  const failed = (runId: number, branch: string): Outcome => ({ kind: 'failed', id: 'e2e/x.spec.ts › fails', attempts: 2, ...run(runId, branch) })
  const outcomes: Outcome[] = [
    { kind: 'flaky', id: 'e2e/a.spec.ts › flakes', attempts: 2, ...run(1, 'feat/a', '2026-12-01T00:00:00Z') },
    { kind: 'flaky', id: 'e2e/a.spec.ts › flakes', attempts: 2, ...run(2, 'feat/b', '2026-12-03T00:00:00Z') },
    failed(3, 'feat/a'), failed(4, 'feat/b'),
    { kind: 'failed', id: 'e2e/y.spec.ts › one branch only', attempts: 2, ...run(5, 'feat/c') },
    { kind: 'unit-rerun', id: 'src/z.test.ts', attempts: 2, ...run(6, 'feat/d') },
  ]
  const body = renderDigest(outcomes, 42, new Date('2026-12-09T12:00:00Z'))
  assert.match(body, /42 completed runs, as of 2026-12-09 12:00 UTC/)
  assert.match(body, /\| `e2e\/a\.spec\.ts › flakes` \| 2 \| 2 \| 2026-12-03 \| \[2\]\(https:\/\/github\.com\/o\/r\/actions\/runs\/2\) \[1\]/,
    'flaky row: run count, branch count, last seen, newest run first')
  assert.match(body, /`e2e\/x\.spec\.ts › fails` \| 2 \| 2 \|/, 'a failure on two branches is listed')
  assert.doesNotMatch(body, /one branch only/, 'a failure on one branch is that branch\'s bug, not a flake')
  assert.match(body, /`src\/z\.test\.ts` \| 1 \| 1 \|/)
  assert.match(renderDigest([], 0, new Date()), /_None\._/, 'empty sections say so')
}

function testRetryWithEscapeSequences(): void {
  // The exact refusal newer gh prints for a raw job log (nightly run 48685378883).
  assert.equal(retryWithEscapeSequences('gh api repos/o/r/actions/jobs/1/logs failed: the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway'), true)
  assert.equal(retryWithEscapeSequences('gh api repos/o/r/actions/jobs/1/logs failed: HTTP 404: Not Found'), false)
}

testPlaywrightOutcomes()
testFailedUnitFiles()
testRetryWithEscapeSequences()
testIsUnitJob()
testRenderDigest()
console.log('scripts/flake-digest.test.ts: all assertions passed')
