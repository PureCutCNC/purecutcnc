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
 * The aggregate check behind the required `build` status once the unit suite
 * runs as parallel shards (#1357). A green shard proves only that the files it
 * ran passed; this proves the shards together ran the whole suite.
 *
 * It fails when a shard's report is missing, unfinished or from the wrong
 * split, when a file failed or timed out, when a discovered test ran in no
 * shard or in two, when a report names a file that no longer exists, or when a
 * file was skipped without being in KNOWN_FAILING_TESTS.
 *
 * Usage: npx tsx scripts/check-shard-coverage.ts <count> <dir-with-reports>
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { discoverTestFiles, KNOWN_FAILING_TESTS } from './test-files'

export interface ShardReport {
  complete?: boolean
  shard?: { index: number, count: number }
  files: Array<{ path: string, exitCode: number, timedOut?: boolean }>
  skippedFiles?: string[]
}

const norm = (path: string): string => path.split('\\').join('/')

/** Every problem with `reports` as a complete `count`-way split of `discovered`. */
export function shardCoverageProblems(
  reports: readonly ShardReport[],
  count: number,
  discovered: readonly string[],
  knownFailing: ReadonlySet<string> = KNOWN_FAILING_TESTS,
): string[] {
  const problems: string[] = []
  const seenShards = new Set<number>()
  const ranIn = new Map<string, number[]>()
  const skipped = new Set<string>()

  for (const report of reports) {
    const label = report.shard ? `shard ${report.shard.index}/${report.shard.count}` : 'an unsharded report'
    if (!report.shard || report.shard.count !== count) {
      problems.push(`${label} is not part of a ${count}-way split`)
      continue
    }
    if (seenShards.has(report.shard.index)) problems.push(`${label} reported twice`)
    seenShards.add(report.shard.index)
    if (report.complete !== true) problems.push(`${label} did not finish (its report is incomplete)`)
    for (const file of report.files) {
      const path = norm(file.path)
      ranIn.set(path, [...(ranIn.get(path) ?? []), report.shard.index])
      if (file.timedOut) problems.push(`${path} timed out in ${label}`)
      else if (file.exitCode !== 0) problems.push(`${path} failed in ${label} (exit ${file.exitCode})`)
    }
    for (const path of report.skippedFiles ?? []) skipped.add(norm(path))
  }

  for (let index = 1; index <= count; index += 1) {
    if (!seenShards.has(index)) problems.push(`no report from shard ${index}/${count}`)
  }
  // Coverage is only meaningful once every shard has reported.
  if (seenShards.size !== count) return problems

  const expected = new Set(discovered.map(norm))
  for (const path of [...expected].sort()) {
    const shards = ranIn.get(path)
    if (shards && shards.length > 1) problems.push(`${path} ran in shards ${shards.join(', ')}`)
    if (!shards && !skipped.has(path)) problems.push(`${path} ran in no shard`)
  }
  for (const path of [...ranIn.keys()].sort()) {
    if (!expected.has(path)) problems.push(`${path} is in a report but is not a discovered test file`)
  }
  for (const path of [...skipped].sort()) {
    if (!knownFailing.has(path)) problems.push(`${path} was skipped but is not in KNOWN_FAILING_TESTS`)
  }
  return problems
}

function findReports(dir: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) found.push(...findReports(full))
    else if (entry === 'structural-timings.json') found.push(full)
  }
  return found
}

function main(): void {
  const [countArg, dir] = process.argv.slice(2)
  const count = Number.parseInt(countArg ?? '', 10)
  if (!Number.isInteger(count) || count < 1 || !dir) {
    console.error('usage: npx tsx scripts/check-shard-coverage.ts <count> <dir-with-reports>')
    process.exit(2)
  }
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const discovered = discoverTestFiles(repoRoot).map((file) => relative(repoRoot, file))
  const reports = findReports(dir).map((path) => JSON.parse(readFileSync(path, 'utf8')) as ShardReport)
  const problems = shardCoverageProblems(reports, count, discovered)
  if (problems.length > 0) {
    for (const problem of problems) console.error(`check-shard-coverage: ${problem}`)
    process.exit(1)
  }
  const ran = reports.reduce((total, report) => total + report.files.length, 0)
  console.log(`check-shard-coverage: ${count} shards ran all ${discovered.length} test files once (${ran} executed), none failed`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()
