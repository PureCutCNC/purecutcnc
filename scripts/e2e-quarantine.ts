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
 * E2E quarantine (#1357, phase 3): the tests in `e2e/quarantine.json` that
 * the required `e2e` check leaves out until their expiry date, while the
 * nightly quarantine run keeps running them. Nothing quarantines a test
 * automatically; a maintainer adds the entry, with an owner, an issue and an
 * expiry. On the expiry date the entry stops applying and the test gates PRs
 * again without anyone editing the file.
 *
 * `playwright.config.ts` applies it through `PURECUT_E2E_QUARANTINE`:
 *   - `skip`: leave the active entries out (the PR check);
 *   - `only`: run just the active entries (the nightly run);
 *   - unset: run everything, as a local run does.
 * `PURECUT_E2E_QUARANTINE_DATE` (YYYY-MM-DD, UTC) pins "today", so the PR
 * check's test list and its shards agree when a run straddles midnight.
 *
 *   npx tsx scripts/e2e-quarantine.ts check            validate the file
 *   npx tsx scripts/e2e-quarantine.ts active [date]    print the active ids
 *   npx tsx scripts/e2e-quarantine.ts expired [date]   print the expired ids
 *   npx tsx scripts/e2e-quarantine.ts summary <date> [results.json]
 *                                         the nightly run's job summary
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { reportTests, type PlaywrightReport } from './check-e2e-shard-coverage'

export interface QuarantineEntry {
  /** `e2e/file.spec.ts › describe › title`, as the flake digest names it. */
  test: string
  /** GitHub login of whoever answers for the test while it is out. */
  owner: string
  /** The issue that tracks the fix. */
  issue: number
  /** YYYY-MM-DD (UTC): from this day the test gates PRs again. */
  expires: string
  reason?: string
}

/** The longest a single entry may run before someone has to renew it. */
export const MAX_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000
const DATE = /^\d{4}-\d{2}-\d{2}$/
const SEPARATOR = ' › '

export const QUARANTINE_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'e2e', 'quarantine.json')

export function readQuarantine(path = QUARANTINE_FILE): QuarantineEntry[] {
  return JSON.parse(readFileSync(path, 'utf8')) as QuarantineEntry[]
}

export function todayUtc(now = new Date()): string {
  return now.toISOString().slice(0, 10)
}

function isDate(value: unknown): value is string {
  return typeof value === 'string' && DATE.test(value) && todayUtc(new Date(`${value}T00:00:00Z`)) === value
}

/** Entries still in force on `today`: a test stops being quarantined on its expiry day. */
export function activeEntries(entries: QuarantineEntry[], today: string): QuarantineEntry[] {
  return entries.filter((entry) => entry.expires > today)
}

export function expiredEntries(entries: QuarantineEntry[], today: string): QuarantineEntry[] {
  return entries.filter((entry) => entry.expires <= today)
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * A Playwright `grep` matching exactly the entries' tests, or null when there
 * are none. Playwright matches against the suite titles (empty root and
 * project, the file path relative to `testDir`, the describes) and the test
 * title joined by spaces, then any tags.
 */
export function quarantineGrep(entries: QuarantineEntry[]): RegExp | null {
  if (entries.length === 0) return null
  const alternatives = entries.map((entry) => {
    const [file, ...titles] = entry.test.split(SEPARATOR)
    return escapeRegExp([file.replace(/^e2e\//, ''), ...titles].join(' '))
  })
  // The untitled root and project suites lead the path with empty titles.
  return new RegExp(`^ *(?:${alternatives.join('|')})(?: @\\S+)*$`)
}

/** Problems with the file's entries; empty when every entry is well formed and in range. */
export function quarantineProblems(entries: unknown, today: string): string[] {
  if (!Array.isArray(entries)) return ['e2e/quarantine.json must be a JSON array']
  const problems: string[] = []
  const seen = new Set<string>()
  const latest = todayUtc(new Date(Date.parse(`${today}T00:00:00Z`) + MAX_DAYS * DAY_MS))
  entries.forEach((raw: Partial<QuarantineEntry>, index) => {
    const label = typeof raw?.test === 'string' ? raw.test : `entry ${index + 1}`
    if (typeof raw?.test !== 'string' || !/^e2e\/[^ ]+\.spec\.ts › ./.test(raw.test)) {
      problems.push(`${label}: test must be "e2e/<file>.spec.ts › … › <title>"`)
    } else if (seen.has(raw.test)) {
      problems.push(`${label}: listed twice`)
    } else {
      seen.add(raw.test)
    }
    if (typeof raw?.owner !== 'string' || raw.owner.trim() === '') problems.push(`${label}: owner is required`)
    if (!Number.isInteger(raw?.issue) || (raw.issue as number) < 1) problems.push(`${label}: issue must be an issue number`)
    if (!isDate(raw?.expires)) {
      problems.push(`${label}: expires must be a YYYY-MM-DD date`)
    } else if (raw.expires > latest) {
      problems.push(`${label}: expires ${raw.expires} is more than ${MAX_DAYS} days away (latest ${latest})`)
    }
  })
  return problems
}

/**
 * Markdown for the nightly run's job summary: each active entry's outcomes
 * over the run's repeats, then the entries that have expired and gate again.
 * `report` is the run's Playwright JSON, or null when no tests ran.
 */
export function nightlySummary(entries: QuarantineEntry[], report: PlaywrightReport | null, today: string): string {
  const counts = new Map<string, Record<string, number>>()
  for (const test of report ? reportTests(report) : []) {
    const key = test.key.replace(/ \[[^\]]*\]$/, '')
    const row = counts.get(key) ?? {}
    row[test.status] = (row[test.status] ?? 0) + 1
    counts.set(key, row)
  }
  const active = activeEntries(entries, today)
  const expired = expiredEntries(entries, today)
  const lines = [`## E2E quarantine, ${today}`, '']
  if (active.length === 0) {
    lines.push('No active entries in `e2e/quarantine.json`.')
  } else {
    lines.push('| Test | Issue | Owner | Expires | Passed | Flaky | Failed | Other |', '| --- | --- | --- | --- | --- | --- | --- | --- |')
    for (const entry of active) {
      const row = counts.get(entry.test.replace(/^e2e\//, '')) ?? {}
      const { expected = 0, flaky = 0, unexpected = 0, ...rest } = row
      const other = Object.values(rest).reduce((sum, value) => sum + value, 0)
      lines.push(`| ${entry.test} | #${entry.issue} | @${entry.owner} | ${entry.expires} | ${expected} | ${flaky} | ${unexpected} | ${other} |`)
    }
    lines.push('', 'A row of zeros means the entry matches no test: its title has changed.')
  }
  if (expired.length > 0) {
    lines.push('', 'Expired, so gating PRs again; remove these entries:', '')
    for (const entry of expired) lines.push(`- ${entry.test} (#${entry.issue}, expired ${entry.expires})`)
  }
  return lines.join('\n') + '\n'
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, dateArg, reportPath] = process.argv.slice(2)
  const today = dateArg ?? todayUtc()
  if (command === 'summary') {
    const report = reportPath && existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, 'utf8')) as PlaywrightReport : null
    process.stdout.write(nightlySummary(readQuarantine(), report, today))
  } else if (command === 'check') {
    const problems = quarantineProblems(JSON.parse(readFileSync(QUARANTINE_FILE, 'utf8')), today)
    if (problems.length > 0) {
      console.error(`e2e-quarantine: ${problems.length} problem(s) in e2e/quarantine.json:`)
      for (const problem of problems) console.error(`  ${problem}`)
      process.exit(1)
    }
    const count = activeEntries(readQuarantine(), today).length
    console.log(`e2e-quarantine: file OK, ${count} active ${count === 1 ? 'entry' : 'entries'}`)
  } else if (command === 'active' || command === 'expired') {
    const pick = command === 'active' ? activeEntries : expiredEntries
    for (const entry of pick(readQuarantine(), today)) console.log(entry.test)
  } else {
    console.error('usage: e2e-quarantine.ts check | active [date] | expired [date] | summary <date> [results.json]')
    process.exit(2)
  }
}
