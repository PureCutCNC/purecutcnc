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
 * shard — using the per-platform weights in `test-weights.json`, measured on
 * CI. Each platform has its own table because the same file slows down very
 * differently per runner (the worker-transport tests are ~3x slower on macOS
 * than on Linux). A file missing from the table gets the platform's
 * `defaultMs`, so a stale table only unbalances the shards; it never drops a
 * file.
 *
 * Keeping the table current: see "Test shard weights" in `scripts/INDEX.md`.
 * `scripts/update-test-weights.ts <run-id>` regenerates it from a PR-check
 * run's timing artifacts.
 */

/** Files at or above this many ms get their own entry in the table. */
export const WEIGHT_THRESHOLD_MS = 5000
/** A sharded run flags an unweighted file slower than this (CI warning). */
export const UNWEIGHTED_WARNING_MS = 30000
/**
 * Shards per platform: Linux runs in pr-check.yml (#1357), macOS and Windows in
 * native-unit-tests.yml. Change a count together with its workflow's matrix.
 */
export const SHARDS_BY_PLATFORM: Readonly<Record<string, number>> = { linux: 4, darwin: 3, win32: 3 }

/** Fallback when a platform table is missing entirely. */
export const DEFAULT_WEIGHT_MS = 1000

export interface PlatformWeights {
  /** Mean duration of the files below the threshold, used for unknown files. */
  defaultMs: number
  files: Record<string, number>
}

export interface WeightsTable {
  schemaVersion: 2
  /** Where the numbers came from, for the next person to refresh them. */
  source: string
  platforms: Record<string, PlatformWeights>
}

export interface ShardSpec {
  index: number
  count: number
}

export interface TimingReport {
  runner: { platform: string }
  files: ReadonlyArray<{ path: string; durationMs: number }>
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

/** This platform's table, else Linux's, else an empty one. */
export function weightsFor(table: WeightsTable, platform: string): PlatformWeights {
  return table.platforms[platform] ?? table.platforms.linux ?? { defaultMs: DEFAULT_WEIGHT_MS, files: {} }
}

export function weightOf(weights: PlatformWeights, relPath: string): number {
  return weights.files[weightKey(relPath)] ?? weights.defaultMs
}

/**
 * Split `files` (repo-relative paths) into `count` shards. The result is
 * independent of the input order and of the platform's path separator.
 */
export function partitionFiles(files: readonly string[], count: number, weights: PlatformWeights): string[][] {
  const shards: string[][] = Array.from({ length: count }, () => [])
  const loads = new Array<number>(count).fill(0)
  for (const file of longestFirst(files, weights)) {
    let target = 0
    for (let i = 1; i < count; i += 1) {
      if (loads[i] < loads[target]) target = i
    }
    shards[target].push(file)
    loads[target] += weightOf(weights, file)
  }
  return shards
}

/**
 * `files` heaviest first, ties by path: the order a pool should start them in
 * (#1357). Started last, one long file runs alone after every other lane has
 * drained, which makes it the pool's wall time on its own.
 */
export function longestFirst(files: readonly string[], weights: PlatformWeights): string[] {
  return files
    .map((file) => ({ file, key: weightKey(file), weight: weightOf(weights, file) }))
    .sort((a, b) => b.weight - a.weight || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((entry) => entry.file)
}

/**
 * Build a weights table from timing reports. Shard reports of one platform
 * are merged; a file measured more than once keeps its largest duration.
 */
export function buildWeights(reports: readonly TimingReport[], source: string): WeightsTable {
  const byPlatform = new Map<string, Map<string, number>>()
  for (const report of reports) {
    const files = byPlatform.get(report.runner.platform) ?? new Map<string, number>()
    for (const file of report.files) {
      const key = weightKey(file.path)
      files.set(key, Math.max(files.get(key) ?? 0, file.durationMs))
    }
    byPlatform.set(report.runner.platform, files)
  }
  const platforms: Record<string, PlatformWeights> = {}
  for (const platform of [...byPlatform.keys()].sort()) {
    const files = byPlatform.get(platform) as Map<string, number>
    const heavy: Record<string, number> = {}
    let lightSum = 0
    let lightCount = 0
    for (const key of [...files.keys()].sort()) {
      const ms = files.get(key) as number
      if (ms >= WEIGHT_THRESHOLD_MS) {
        heavy[key] = ms
      } else {
        lightSum += ms
        lightCount += 1
      }
    }
    platforms[platform] = { defaultMs: lightCount > 0 ? Math.round(lightSum / lightCount) : DEFAULT_WEIGHT_MS, files: heavy }
  }
  return { schemaVersion: 2, source, platforms }
}

/** Files that ran slower than the warning threshold but have no weight entry. */
export function unweightedSlowFiles(
  results: ReadonlyArray<{ rel: string; durationMs: number }>,
  weights: PlatformWeights,
): Array<{ rel: string; durationMs: number }> {
  return results.filter((result) => result.durationMs >= UNWEIGHTED_WARNING_MS && weights.files[weightKey(result.rel)] === undefined)
}

/**
 * `fresh`'s platforms replace `existing`'s and the rest are kept, so one
 * platform's table can be refreshed from a run that measured only it (#1357):
 * Linux shards run on every PR, macOS and Windows only on labelled PRs and
 * nightly.
 */
export function mergeWeights(existing: WeightsTable, fresh: WeightsTable): WeightsTable {
  const refreshed = Object.keys(fresh.platforms).sort()
  const kept = Object.keys(existing.platforms).filter((platform) => !(platform in fresh.platforms)).sort()
  const source = kept.length === 0
    ? fresh.source
    : `${refreshed.join(', ')}: ${fresh.source}; ${kept.join(', ')}: ${existing.source}`
  return { schemaVersion: 2, source, platforms: { ...existing.platforms, ...fresh.platforms } }
}
