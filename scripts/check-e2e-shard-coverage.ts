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
 * The required `e2e` check's verdict on the Playwright bundle shards (#1357).
 *
 *   npx tsx scripts/check-e2e-shard-coverage.ts <shard-count> <test-list.json> <results-dir>
 *
 * `<test-list.json>` is `playwright test --list --reporter=json` for the whole
 * suite; `<results-dir>` holds each shard's `playwright-results.json`. Fails
 * on a missing or duplicate shard report, a test that ran in no shard or in
 * two, a test no longer in the list, or a test whose final outcome failed. A
 * test that failed once and passed on retry counts as run; the flake digest
 * reports it. Coverage is judged only once every shard has reported.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

interface PlaywrightTest { projectName?: string, status?: string }
interface PlaywrightSpec { title: string, file: string, tests: PlaywrightTest[] }
interface PlaywrightSuite { title?: string, specs?: PlaywrightSpec[], suites?: PlaywrightSuite[] }
export interface PlaywrightReport {
  config?: { shard?: { current: number, total: number } | null }
  suites: PlaywrightSuite[]
}

/** One entry per test: a stable key (file, describe titles, test title, project) and its outcome. */
export function reportTests(report: PlaywrightReport): Array<{ key: string, status: string }> {
  const tests: Array<{ key: string, status: string }> = []
  const walk = (suite: PlaywrightSuite, titles: string[]): void => {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests) {
        tests.push({
          key: [spec.file, ...titles, spec.title].join(' › ') + ` [${test.projectName ?? ''}]`,
          status: test.status ?? 'listed',
        })
      }
    }
    // The top-level suite title is the file name, already in spec.file.
    for (const child of suite.suites ?? []) walk(child, child.title ? [...titles, child.title] : titles)
  }
  for (const suite of report.suites) walk(suite, [])
  return tests
}

/** Problems with `shards` as a `count`-way split of `listed`. Empty when the shards ran the suite exactly once and passed. */
export function e2eShardCoverageProblems(listed: PlaywrightReport, shards: PlaywrightReport[], count: number): string[] {
  const problems: string[] = []
  const seen = new Set<number>()
  for (const report of shards) {
    const shard = report.config?.shard
    if (!shard || shard.total !== count || shard.current < 1 || shard.current > count) {
      problems.push(`a report is not part of the ${count}-way split (shard ${shard ? `${shard.current}/${shard.total}` : 'missing'})`)
      continue
    }
    if (seen.has(shard.current)) problems.push(`shard ${shard.current}/${count} reported twice`)
    seen.add(shard.current)
  }
  for (let index = 1; index <= count; index += 1) {
    if (!seen.has(index)) problems.push(`shard ${index}/${count} has no report`)
  }
  if (problems.length > 0) return problems

  const runs = new Map<string, number>()
  for (const report of shards) {
    for (const test of reportTests(report)) {
      runs.set(test.key, (runs.get(test.key) ?? 0) + 1)
      if (test.status === 'unexpected') problems.push(`failed: ${test.key}`)
    }
  }
  const expected = new Set(reportTests(listed).map((test) => test.key))
  for (const key of expected) {
    const times = runs.get(key) ?? 0
    if (times === 0) problems.push(`ran in no shard: ${key}`)
    else if (times > 1) problems.push(`ran in ${times} shards: ${key}`)
  }
  for (const key of runs.keys()) {
    if (!expected.has(key)) problems.push(`not in the test list: ${key}`)
  }
  return problems
}

function resultFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return resultFiles(path)
    return name === 'playwright-results.json' ? [path] : []
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [countArg, listPath, dir] = process.argv.slice(2)
  const count = Number(countArg)
  if (!Number.isInteger(count) || count < 1 || !listPath || !dir) {
    console.error('usage: check-e2e-shard-coverage.ts <shard-count> <test-list.json> <results-dir>')
    process.exit(2)
  }
  const read = (path: string): PlaywrightReport => JSON.parse(readFileSync(path, 'utf8')) as PlaywrightReport
  const listed = read(listPath)
  const shards = resultFiles(resolve(dir)).map(read)
  const problems = e2eShardCoverageProblems(listed, shards, count)
  if (problems.length > 0) {
    console.error(`check-e2e-shard-coverage: ${problems.length} problem(s):`)
    for (const problem of problems.slice(0, 50)) console.error(`  ${problem}`)
    process.exit(1)
  }
  console.log(`check-e2e-shard-coverage: ${count} shards ran all ${reportTests(listed).length} listed tests once, none failed`)
}
