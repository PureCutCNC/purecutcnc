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
 * Carve the full alphabet with every V-carve operation and compare each letter
 * with its correct shape (issue #1565). Too slow for PRs, which run the small
 * set in `vcarveLettering.test.ts`; `vcarve-letters-nightly.yml` runs this on
 * `main`, and a release needs it green.
 *
 *   npm run test:vcarve-letters
 *   npm run test:vcarve-letters -- --only "medial 90deg text helvetiker_bold"
 *   npm run test:vcarve-letters -- --shard 1/4
 *
 * `--report FILE` writes every outcome as JSON, for building the known-failure list.
 * `VCARVE_LETTERS_JOBS` sets the number of processes (default: one per core).
 */

import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { cpus } from 'node:os'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { checkLetteringCase, letteringCaseName, type LetteringCase, type LetteringOutcome } from '../src/test/vcarveLettering'
import { fullLetteringCases, letteringVerdict, type LetteringVerdict } from '../src/test/vcarveLetteringCases'

type Outcome = LetteringOutcome & LetteringVerdict & { ms: number }

const argument = (name: string): string | undefined => {
  const index = process.argv.indexOf(name)
  return index < 0 ? undefined : process.argv[index + 1]
}

/** Every n-th case, so the slow operations and fonts spread evenly. */
function pick<T>(items: readonly T[], share: string | undefined): T[] {
  if (!share) return [...items]
  const [index, count] = share.split('/').map(Number)
  if (!(count >= 1 && index >= 1 && index <= count)) throw new Error(`bad share "${share}", expected i/n`)
  return items.filter((_, i) => i % count === index - 1)
}

function check(testCase: LetteringCase): Outcome {
  const started = performance.now()
  try {
    const outcome = checkLetteringCase(testCase)
    return { ...outcome, ...letteringVerdict(outcome), ms: performance.now() - started }
  } catch (error) {
    const message = `threw: ${error instanceof Error ? error.message : String(error)}`
    return { name: letteringCaseName(testCase), problems: [], status: 'wrong', messages: [message], ms: performance.now() - started }
  }
}

const only = argument('--only')
const cases = pick(fullLetteringCases().filter((entry) => !only || letteringCaseName(entry).includes(only)), argument('--shard'))

const lane = argument('--lane')
if (lane) {
  for (const testCase of pick(cases, lane)) console.log(JSON.stringify(check(testCase)))
} else {
  if (cases.length === 0) {
    console.error('run-vcarve-letters: no case matches')
    process.exit(1)
  }
  const jobs = Math.min(cases.length, Math.max(1, Number(process.env.VCARVE_LETTERS_JOBS) || cpus().length))
  const tsx = createRequire(import.meta.url).resolve('tsx/cli')
  console.log(`run-vcarve-letters: ${cases.length} cases in ${jobs} processes`)
  const started = performance.now()
  const outcomes: Outcome[] = []
  const exits = await Promise.all(Array.from({ length: jobs }, (_, i) => new Promise<number>((resolve) => {
    const child = spawn(process.execPath, [tsx, fileURLToPath(import.meta.url), ...process.argv.slice(2), '--lane', `${i + 1}/${jobs}`], {
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    createInterface({ input: child.stdout }).on('line', (line) => {
      const outcome = JSON.parse(line) as Outcome
      outcomes.push(outcome)
      if (outcome.status === 'wrong') console.log(`FAIL ${outcome.name}: ${outcome.messages.join('; ')}`)
    })
    child.on('close', (code) => resolve(code ?? 1))
  })))
  const count = (status: Outcome['status']): number => outcomes.filter((outcome) => outcome.status === status).length
  const total = outcomes.reduce((sum, { ms }) => sum + ms, 0)
  console.log(`run-vcarve-letters: ${count('correct')} correct, ${count('known')} known failures, ${count('wrong')} wrong, `
    + `${((performance.now() - started) / 60_000).toFixed(1)} min (${(total / 60_000).toFixed(1)} min of work)`)
  const report = argument('--report')
  if (report) writeFileSync(report, JSON.stringify(outcomes))
  if (exits.some((code) => code !== 0) || outcomes.length !== cases.length) {
    console.error(`run-vcarve-letters: a process stopped early, ${outcomes.length} of ${cases.length} cases ran`)
    process.exit(1)
  }
  if (count('wrong') > 0) process.exit(1)
}
