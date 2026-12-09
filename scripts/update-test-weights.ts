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
 * Regenerate `scripts/test-weights.json` from one PR-check run (#1305).
 *
 *   npx tsx scripts/update-test-weights.ts <run-id>
 *   npx tsx scripts/update-test-weights.ts --dir <folder-of-reports>
 *
 * With a run id it downloads that run's `unit-test-timings-*` artifacts with
 * `gh`: the Linux shards of any PR-check run (#1357), and the Windows and macOS
 * shards of a `full-ci` or nightly run. With `--dir` it reads every
 * `structural-timings.json` under the folder instead. Each platform present
 * must cover every test file with no failures (a failed or missing shard); a
 * platform the run did not measure keeps its current table. It then prints the
 * predicted shard loads. Use a finished run.
 */

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildWeights, mergeWeights, partitionFiles, SHARDS_BY_PLATFORM, weightOf, type TimingReport, type WeightsTable } from './test-shard'

const here = dirname(fileURLToPath(import.meta.url))
const outPath = join(here, 'test-weights.json')

interface FullReport extends TimingReport {
  discovered: number
  failed: number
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

const args = process.argv.slice(2)
let dir: string
let source: string
let cleanup = false
if (args[0] === '--dir' && args[1]) {
  dir = args[1]
  source = `reports in ${args[1]}`
} else if (args.length === 1 && /^\d+$/.test(args[0])) {
  dir = mkdtempSync(join(tmpdir(), 'test-weights-'))
  cleanup = true
  source = `pr-check run ${args[0]}`
  execFileSync('gh', ['run', 'download', args[0], '-D', dir, '-p', 'unit-test-timings-*'], { stdio: 'inherit' })
} else {
  console.error('usage: npx tsx scripts/update-test-weights.ts <run-id> | --dir <folder>')
  process.exit(2)
}

try {
  const reports = findReports(dir).map((path) => JSON.parse(readFileSync(path, 'utf8')) as FullReport)
  if (reports.length === 0) throw new Error(`no structural-timings.json under ${dir}`)

  const problems: string[] = []
  const covered = new Map<string, { files: Set<string>; discovered: number }>()
  for (const report of reports) {
    if (report.failed > 0) problems.push(`${report.runner.platform} report has ${report.failed} failed file(s)`)
    const entry = covered.get(report.runner.platform) ?? { files: new Set<string>(), discovered: 0 }
    for (const file of report.files) entry.files.add(file.path)
    entry.discovered = Math.max(entry.discovered, report.discovered)
    covered.set(report.runner.platform, entry)
  }
  // Each platform present must be complete; a platform absent from the run
  // keeps its current table (Linux runs on every PR, the others only with
  // full-ci or nightly).
  for (const [platform, entry] of covered) {
    if (entry.files.size !== entry.discovered) {
      problems.push(`${platform}: reports cover ${entry.files.size} of ${entry.discovered} files (missing or failed shard?)`)
    }
  }
  if (problems.length > 0) throw new Error(`not writing ${outPath}:\n  ${problems.join('\n  ')}`)

  const existing = JSON.parse(readFileSync(outPath, 'utf8')) as WeightsTable
  const table = mergeWeights(existing, buildWeights(reports, source))
  writeFileSync(outPath, JSON.stringify(table, null, 2) + '\n')
  console.log(`wrote ${outPath}: ${table.source}`)

  // Predicted shard loads, from the measured durations of this same run.
  for (const report of reports.filter((r, i, all) => all.findIndex((o) => o.runner.platform === r.runner.platform) === i)) {
    const platform = report.runner.platform
    const measured = new Map<string, number>()
    for (const r of reports.filter((o) => o.runner.platform === platform)) {
      for (const file of r.files) measured.set(file.path, file.durationMs)
    }
    const weights = table.platforms[platform]
    const shards = partitionFiles([...measured.keys()], SHARDS_BY_PLATFORM[platform] ?? 3, weights)
    const loads = shards.map((shard) => Math.round(shard.reduce((sum, file) => sum + (measured.get(file) ?? weightOf(weights, file)), 0) / 1000))
    console.log(`${platform}: ${Object.keys(weights.files).length} weighted files, default ${weights.defaultMs}ms, shard file-seconds ${loads.join(' / ')}`)
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
} finally {
  if (cleanup) rmSync(dir, { recursive: true, force: true })
}
