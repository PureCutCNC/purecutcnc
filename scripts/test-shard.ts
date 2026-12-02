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
 * Test sharding for `scripts/run-tests.ts` (#1305).
 *
 * `RUN_TESTS_SHARD=<i>/<n>` runs shard `i` of `n`. Files are split by a
 * deterministic greedy pass — heaviest first, each into the currently lightest
 * shard — using the checked-in weights in `test-weights.json` (Linux CI
 * per-file milliseconds). A file missing from the table gets
 * `DEFAULT_WEIGHT_MS`, so a stale table only unbalances the shards; it never
 * drops a file.
 */

export const DEFAULT_WEIGHT_MS = 1000

export interface ShardSpec {
  index: number
  count: number
}

/** Parse `<i>/<n>` (1-based). Returns null when unset or empty. */
export function parseShard(raw: string | undefined): ShardSpec | null {
  if (raw === undefined || raw.trim() === '') return null
  const match = /^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(raw)
  if (!match) throw new Error(`RUN_TESTS_SHARD must look like <i>/<n>, got "${raw}"`)
  const index = Number(match[1])
  const count = Number(match[2])
  if (count < 1 || index < 1 || index > count) {
    throw new Error(`RUN_TESTS_SHARD ${raw} is out of range (need 1 <= i <= n)`)
  }
  return { index, count }
}

/** Repo-relative path with forward slashes, the key used in the weights table. */
export function weightKey(relPath: string): string {
  return relPath.split('\\').join('/')
}

/**
 * Split `files` (repo-relative paths) into `count` shards. The result is
 * independent of the input order and of the platform's path separator.
 */
export function partitionFiles(
  files: readonly string[],
  count: number,
  weights: Readonly<Record<string, number>>,
): string[][] {
  const weighted = files.map((file) => ({ file, key: weightKey(file), weight: weights[weightKey(file)] ?? DEFAULT_WEIGHT_MS }))
  weighted.sort((a, b) => b.weight - a.weight || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  const shards: string[][] = Array.from({ length: count }, () => [])
  const loads = new Array<number>(count).fill(0)
  for (const entry of weighted) {
    let target = 0
    for (let i = 1; i < count; i += 1) {
      if (loads[i] < loads[target]) target = i
    }
    shards[target].push(entry.file)
    loads[target] += entry.weight
  }
  return shards
}
