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
 * Run every test file that holds a CPU-time gate, one at a time, with the gates
 * on (`PURECUT_PERF=1`, issue #1357).
 *
 * `npm test` skips those gates: a timing threshold under the build's parallel
 * pool measures machine load and clock granularity as much as the code. Here
 * nothing else runs beside the file being measured, so the ratio sees only the
 * code. `npm run test:perf` runs it locally; the nightly perf workflow runs it on
 * `main`.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tsxCliPath = require.resolve('tsx/cli')

function findGatedFiles(root: string): string[] {
  const results: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      if (statSync(full).isDirectory()) walk(full)
      else if (entry.endsWith('.test.ts') && readFileSync(full, 'utf8').includes('runPerfGate(')) results.push(full)
    }
  }
  if (existsSync(root)) walk(root)
  return results.sort()
}

const files = [join(repoRoot, 'src'), join(repoRoot, 'tools')].flatMap(findGatedFiles)
if (files.length === 0) {
  console.error('run-perf-gates: no test file calls runPerfGate — the discovery is broken')
  process.exit(1)
}

console.log(`run-perf-gates: ${files.length} files, serially, PURECUT_PERF=1`)
const failed: string[] = []
for (const file of files) {
  const rel = relative(repoRoot, file)
  const started = process.hrtime.bigint()
  const result = spawnSync(process.execPath, [tsxCliPath, file], {
    cwd: repoRoot,
    stdio: 'inherit',
    env: { ...process.env, PURECUT_PERF: '1' },
  })
  const ms = Math.round(Number(process.hrtime.bigint() - started) / 1e6)
  const ok = result.status === 0
  if (!ok) failed.push(rel)
  console.log(`run-perf-gates: ${ok ? 'PASS' : 'FAIL'} ${rel} (${ms}ms)`)
}

if (failed.length > 0) {
  console.error(`run-perf-gates: ${failed.length} of ${files.length} failed:\n  ${failed.join('\n  ')}`)
  process.exit(1)
}
console.log(`run-perf-gates: all ${files.length} passed`)
