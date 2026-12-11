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
 * CI flake digest (#1357): one issue whose body lists the tests that failed a
 * first attempt in `pr-check` over the last 14 days, rewritten daily by
 * `.github/workflows/flake-digest.yml`. It never comments and never files one
 * issue per flake; deciding what to fix or quarantine stays with a maintainer.
 *
 * Three signals, strongest first:
 *   - an e2e test Playwright reports `flaky` (failed, then passed on retry);
 *   - an e2e test that failed every attempt on two or more branches — one
 *     branch is usually that branch's bug, several branches rarely are;
 *   - a unit file that failed a run whose re-run of the same commit passed,
 *     in PR Build Check or the native PR unit tests.
 *
 * Usage: `npx tsx scripts/flake-digest.ts [--dry-run]` with `gh` authenticated.
 * `--dry-run` prints the body instead of writing the issue.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const WINDOW_DAYS = 14
export const DIGEST_TITLE = 'CI flake digest'
export const DIGEST_LABEL = 'pinned'
const MAX_LINKED_RUNS = 3

export type OutcomeKind = 'flaky' | 'failed' | 'unit-rerun'

/** One test's bad first attempt in one workflow run. */
export interface Outcome {
  kind: OutcomeKind
  /** `e2e/file.spec.ts › describe › title`, or the unit test file path. */
  id: string
  runId: number
  runUrl: string
  branch: string
  createdAt: string
  /** Attempts the test made in that run, retries included. */
  attempts: number
}

export interface RunContext {
  runId: number
  runUrl: string
  branch: string
  createdAt: string
}

interface PlaywrightResult { status?: string }
interface PlaywrightTest { status?: string; results?: PlaywrightResult[] }
interface PlaywrightSpec { title: string; file?: string; tests?: PlaywrightTest[] }
interface PlaywrightSuite { title: string; file?: string; specs?: PlaywrightSpec[]; suites?: PlaywrightSuite[] }
export interface PlaywrightReport { suites?: PlaywrightSuite[] }

/** Every flaky or failed test in one Playwright JSON report. */
export function playwrightOutcomes(report: PlaywrightReport, run: RunContext): Outcome[] {
  const outcomes: Outcome[] = []
  const walk = (suite: PlaywrightSuite, path: string[]): void => {
    // A file-level suite's title is the file name; describe blocks nest below it.
    const here = [...path, suite.title].filter((part) => part.length > 0)
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        const kind = test.status === 'flaky' ? 'flaky' : test.status === 'unexpected' ? 'failed' : null
        if (!kind) continue
        const file = spec.file ?? suite.file ?? here[0] ?? ''
        const titles = here.slice(1)
        outcomes.push({
          kind,
          id: [file.startsWith('e2e/') ? file : `e2e/${file}`, ...titles, spec.title].join(' › '),
          ...run,
          attempts: test.results?.length ?? 1,
        })
      }
    }
    for (const child of suite.suites ?? []) walk(child, here)
  }
  for (const suite of report.suites ?? []) walk(suite, [])
  return outcomes
}

/** The files `run-tests.ts` reported as failed in a job log. */
export function failedUnitFiles(log: string): string[] {
  const files = new Set<string>()
  for (const match of log.matchAll(/run-tests: FAILED (\S+) \(exit/g)) files.add(match[1].split('\\').join('/'))
  return [...files].sort()
}

interface Row {
  id: string
  runs: Outcome[]
  branches: Set<string>
}

function group(outcomes: readonly Outcome[]): Row[] {
  const rows = new Map<string, Row>()
  for (const outcome of outcomes) {
    const row = rows.get(outcome.id) ?? { id: outcome.id, runs: [], branches: new Set<string>() }
    row.runs.push(outcome)
    row.branches.add(outcome.branch)
    rows.set(outcome.id, row)
  }
  return [...rows.values()].sort((a, b) =>
    b.runs.length - a.runs.length || b.branches.size - a.branches.size || a.id.localeCompare(b.id))
}

function renderTable(rows: readonly Row[]): string {
  if (rows.length === 0) return '_None._\n'
  const lines = ['| Test | Runs | Branches | Last seen | Recent runs |', '|---|---|---|---|---|']
  for (const row of rows) {
    const recent = [...row.runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    const links = recent.slice(0, MAX_LINKED_RUNS).map((run) => `[${run.runId}](${run.runUrl})`).join(' ')
    lines.push(`| \`${row.id.replace(/\|/g, '\\|')}\` | ${row.runs.length} | ${row.branches.size} | ${recent[0].createdAt.slice(0, 10)} | ${links} |`)
  }
  return lines.join('\n') + '\n'
}

/** The digest issue body. `now` and `runCount` only feed the header. */
export function renderDigest(outcomes: readonly Outcome[], runCount: number, now: Date): string {
  const flaky = group(outcomes.filter((o) => o.kind === 'flaky'))
  const failedWide = group(outcomes.filter((o) => o.kind === 'failed')).filter((row) => row.branches.size >= 2)
  const unit = group(outcomes.filter((o) => o.kind === 'unit-rerun'))
  return [
    `Rewritten daily by \`flake-digest.yml\` (#1357) from the last ${WINDOW_DAYS} days of PR Build Check: `
      + `${runCount} completed runs, as of ${now.toISOString().slice(0, 16).replace('T', ' ')} UTC. `
      + 'It never comments. A row here is evidence, not a verdict: quarantine is a maintainer\'s decision, with an issue and an expiry.',
    '',
    '### E2E: failed, then passed on retry',
    renderTable(flaky),
    '### E2E: failed every attempt on two or more branches',
    renderTable(failedWide),
    '### Unit files: failed, then passed on a re-run of the same commit',
    renderTable(unit),
  ].join('\n')
}

// ── GitHub I/O ──────────────────────────────────────────────────────

function gh(args: string[]): string {
  const result = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (result.status !== 0) throw new Error(`gh ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

/**
 * A job's raw log. Newer `gh` refuses output with terminal escape sequences
 * unless `--allow-escape-sequences` is passed, and older `gh` has no such flag,
 * so retry with it only when `gh` asks for it.
 */
function jobLog(repo: string, jobId: number): string {
  const args = ['api', `repos/${repo}/actions/jobs/${jobId}/logs`]
  try {
    return gh(args)
  } catch (error) {
    if (!retryWithEscapeSequences(error instanceof Error ? error.message : String(error))) throw error
    return gh([...args, '--allow-escape-sequences'])
  }
}

/** Whether a failed `gh` call asked for `--allow-escape-sequences`. */
export function retryWithEscapeSequences(message: string): boolean {
  return message.includes('--allow-escape-sequences')
}

interface ApiRun {
  id: number
  html_url: string
  head_branch: string
  head_sha: string
  created_at: string
  conclusion: string | null
  run_attempt: number
}

interface ApiJob { id: number; name: string; conclusion: string | null }

function findFiles(dir: string, name: string): string[] {
  if (!existsSync(dir)) return []
  const found: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) found.push(...findFiles(full, name))
    else if (entry === name) found.push(full)
  }
  return found
}

/** Workflows whose runs the digest reads; only `pr-check.yml` runs e2e. */
const WORKFLOWS = ['pr-check.yml', 'native-unit-tests-pr.yml']

/**
 * A failed job that runs the unit suite: a Linux shard, a native shard, or
 * `build`, which ran the whole suite until it was sharded (#1357).
 */
export function isUnitJob(name: string): boolean {
  return name === 'build'
    || /^Unit tests - linux \(\d+\/\d+\)$/.test(name)
    || /^Unit tests - .*shards \/ Shard \d+\/\d+$/.test(name)
}

function listRuns(repo: string, workflow: string, since: string): ApiRun[] {
  // One compact JSON object per line across all pages (`--slurp` needs a newer gh).
  const lines = gh(['api', '--paginate',
    `repos/${repo}/actions/workflows/${workflow}/runs?status=completed&per_page=100&created=>=${since}`,
    '--jq', '.workflow_runs[] | {id, html_url, head_branch, head_sha, created_at, conclusion, run_attempt}'])
  return lines.split('\n').filter((line) => line.trim().length > 0).map((line) => JSON.parse(line) as ApiRun)
    .filter((run) => run.conclusion === 'success' || run.conclusion === 'failure')
}

function collect(repo: string, now: Date): { outcomes: Outcome[], runCount: number } {
  const since = new Date(now.getTime() - WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10)
  const outcomes: Outcome[] = []
  let runCount = 0
  const scratch = mkdtempSync(join(tmpdir(), 'flake-digest-'))
  try {
    for (const workflow of WORKFLOWS) {
      const runs = listRuns(repo, workflow, since)
      if (workflow === 'pr-check.yml') runCount = runs.length
      for (const run of runs) {
        const context: RunContext = { runId: run.id, runUrl: run.html_url, branch: run.head_branch, createdAt: run.created_at }
        if (workflow === 'pr-check.yml') {
          const dir = join(scratch, String(run.id))
          // Runs from before #1357 uploaded no JSON report; they contribute nothing.
          const download = spawnSync('gh', ['run', 'download', String(run.id), '--repo', repo, '--pattern', 'playwright-json-*', '--dir', dir], { encoding: 'utf8' })
          if (download.status === 0) {
            for (const file of findFiles(dir, 'playwright-results.json')) {
              outcomes.push(...playwrightOutcomes(JSON.parse(readFileSync(file, 'utf8')) as PlaywrightReport, context))
            }
          }
        }
        // A re-run that passed: every unit file the earlier attempts failed was not the code.
        if (run.run_attempt > 1 && run.conclusion === 'success') {
          for (let attempt = 1; attempt < run.run_attempt; attempt += 1) {
            const jobs = JSON.parse(gh(['api', `repos/${repo}/actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=100`])) as { jobs: ApiJob[] }
            for (const job of jobs.jobs.filter((j) => isUnitJob(j.name) && j.conclusion === 'failure')) {
              const log = jobLog(repo, job.id)
              for (const file of failedUnitFiles(log)) outcomes.push({ kind: 'unit-rerun', id: file, ...context, attempts: attempt + 1 })
            }
          }
        }
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  return { outcomes, runCount }
}

function writeIssue(repo: string, body: string): void {
  const open = JSON.parse(gh(['issue', 'list', '--repo', repo, '--state', 'open', '--search', `"${DIGEST_TITLE}" in:title`, '--json', 'number,title'])) as Array<{ number: number, title: string }>
  const existing = open.find((issue) => issue.title === DIGEST_TITLE)
  if (existing) {
    gh(['issue', 'edit', String(existing.number), '--repo', repo, '--body', body])
    console.log(`flake-digest: rewrote #${existing.number}`)
    return
  }
  // `pinned` keeps the digest out of the backlog decay (AGENTS.md, R2).
  gh(['label', 'create', DIGEST_LABEL, '--repo', repo, '--force', '--color', 'ededed', '--description', 'Standing issue that automation keeps current; exempt from backlog decay'])
  const url = gh(['issue', 'create', '--repo', repo, '--title', DIGEST_TITLE, '--label', DIGEST_LABEL, '--label', 'process', '--body', body])
  console.log(`flake-digest: created ${url.trim()}`)
}

function main(): void {
  const repo = process.env.GITHUB_REPOSITORY ?? gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).trim()
  const now = new Date()
  const { outcomes, runCount } = collect(repo, now)
  const body = renderDigest(outcomes, runCount, now)
  if (process.argv.includes('--dry-run')) {
    console.log(body)
    return
  }
  writeIssue(repo, body)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()
