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
import {
  activeEntries, expiredEntries, nightlySummary, quarantineGrep, quarantineProblems, readQuarantine, type QuarantineEntry,
} from './e2e-quarantine'

const entry = (test: string, expires: string): QuarantineEntry => ({ test, owner: 'zabooma', issue: 1357, expires })
const nested = entry('e2e/a.smoke.spec.ts › group › does (one) thing', '2026-12-20')
const top = entry('e2e/b.smoke.spec.ts › top level', '2026-12-10')

// Expiry: the entry stops applying on its expiry day, so gating comes back by itself.
assert.deepEqual(activeEntries([nested, top], '2026-12-09'), [nested, top])
assert.deepEqual(activeEntries([nested, top], '2026-12-10'), [nested])
assert.deepEqual(expiredEntries([nested, top], '2026-12-10'), [top])

// The grep matches Playwright's title string exactly: leading empty root and
// project titles, the file relative to testDir, describes, title, then tags.
assert.equal(quarantineGrep([]), null)
const grep = quarantineGrep([nested, top])!
assert.ok(grep.test('  a.smoke.spec.ts group does (one) thing'))
assert.ok(grep.test('  b.smoke.spec.ts top level'))
assert.ok(grep.test('  b.smoke.spec.ts top level @slow'))
assert.ok(!grep.test('  b.smoke.spec.ts top level too'), 'a longer title is a different test')
assert.ok(!grep.test('  b.smoke.spec.ts top'), 'a shorter title is a different test')
assert.ok(!grep.test('  xb.smoke.spec.ts top level'), 'another file')
assert.ok(!grep.test('  a.smoke.spec.ts group does one thing'), 'regex characters are literal')

// Validation.
const today = '2026-12-09'
assert.deepEqual(quarantineProblems([nested, top], today), [])
assert.deepEqual(quarantineProblems({}, today), ['e2e/quarantine.json must be a JSON array'])
assert.deepEqual(quarantineProblems([entry('e2e/a.smoke.spec.ts › x', '2027-01-08')], today), [])
assert.deepEqual(quarantineProblems([entry('e2e/a.smoke.spec.ts › x', '2027-01-09')], today), [
  'e2e/a.smoke.spec.ts › x: expires 2027-01-09 is more than 30 days away (latest 2027-01-08)',
])
assert.deepEqual(quarantineProblems([entry('e2e/a.smoke.spec.ts › x', '2026-02-30')], today), [
  'e2e/a.smoke.spec.ts › x: expires must be a YYYY-MM-DD date',
])
assert.deepEqual(quarantineProblems([nested, nested], today), [`${nested.test}: listed twice`])
assert.deepEqual(quarantineProblems([{ test: 'a.smoke.spec.ts › x', owner: ' ', issue: 0, expires: '2026-12-20' }], today), [
  'a.smoke.spec.ts › x: test must be "e2e/<file>.spec.ts › … › <title>"',
  'a.smoke.spec.ts › x: owner is required',
  'a.smoke.spec.ts › x: issue must be an issue number',
])

// Nightly summary: outcomes per active entry over the repeats, expired entries listed.
const spec = (title: string, statuses: string[]) => ({
  title, file: 'a.smoke.spec.ts', tests: statuses.map((status) => ({ projectName: '', status })),
})
const nightly = nightlySummary([nested, top, entry('e2e/c.smoke.spec.ts › gone', '2026-12-01')], {
  suites: [{ title: 'a.smoke.spec.ts', suites: [{ title: 'group', specs: [spec('does (one) thing', ['expected', 'flaky', 'unexpected', 'expected'])] }] }],
}, today)
assert.match(nightly, /\| e2e\/a\.smoke\.spec\.ts › group › does \(one\) thing \| #1357 \| @zabooma \| 2026-12-20 \| 2 \| 1 \| 1 \| 0 \|/)
assert.match(nightly, /\| e2e\/b\.smoke\.spec\.ts › top level \| #1357 \| @zabooma \| 2026-12-10 \| 0 \| 0 \| 0 \| 0 \|/)
assert.match(nightly, /- e2e\/c\.smoke\.spec\.ts › gone \(#1357, expired 2026-12-01\)/)
assert.match(nightlySummary([], null, today), /No active entries/)

// The checked-in file parses.
assert.ok(Array.isArray(readQuarantine()))

console.log('e2e-quarantine tests passed')
