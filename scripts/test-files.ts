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
 * The unit-test file set: what `run-tests.ts` runs and what
 * `check-shard-coverage.ts` holds the shards to (#1357). One definition, so a
 * shard can never be checked against a different list than the runner used.
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** Roots searched for `*.test.ts`, relative to the repository root. */
export const TEST_ROOTS = ['src', 'tools'] as const

// Tests that are known-failing for reasons unrelated to the build's freshness.
// Each entry should be paired with a follow-up issue/task tracking its fix.
// Paths are relative to repo root.
export const KNOWN_FAILING_TESTS = new Set<string>([])

/** Every `*.test.ts` under the test roots, as absolute paths, sorted. */
export function discoverTestFiles(repoRoot: string): string[] {
  const results: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      const stats = statSync(full)
      if (stats.isDirectory()) {
        walk(full)
      } else if (stats.isFile() && entry.endsWith('.test.ts')) {
        results.push(full)
      }
    }
  }
  for (const root of TEST_ROOTS) {
    const full = join(repoRoot, root)
    if (existsSync(full)) walk(full)
  }
  return results.sort()
}
