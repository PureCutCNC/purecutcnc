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
 * Fail when a release build contains the Playwright test seam (#1357).
 *
 *   npx tsx scripts/check-seam-absent.ts [dist-dir]   (default: dist)
 *
 * The seam is guarded by `__PC_TEST_SEAM__`, which `vite.config.ts` sets to
 * false for every build but `--mode e2e`. This reads the built JavaScript and
 * HTML for markers only the seam carries, so a guard that stops folding away
 * fails `npm run build` instead of shipping. Run against the e2e bundle it
 * must fail; `check-seam-absent.test.ts` covers both directions.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Strings only the seam puts in a bundle: the window hooks, a seam method name, and the registry's error text. */
export const SEAM_MARKERS = ['__pcImport', '__pcTest=', 'getHoveredFeatureId', 'is not in src/e2eSeamModules.ts'] as const

function builtFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return builtFiles(path)
    return /\.(m?js|html)$/.test(name) ? [path] : []
  })
}

/** One line per seam marker found in `dir`, naming the file. Empty when the build is clean. */
export function seamFindings(dir: string): string[] {
  const findings: string[] = []
  for (const file of builtFiles(dir)) {
    const text = readFileSync(file, 'utf8')
    for (const marker of SEAM_MARKERS) {
      if (text.includes(marker)) findings.push(`${relative(dir, file).split(sep).join('/')} contains ${marker}`)
    }
  }
  return findings
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = resolve(process.argv[2] ?? 'dist')
  if (!existsSync(dir)) {
    console.error(`check-seam-absent: ${dir} does not exist; run vite build first`)
    process.exit(1)
  }
  const files = builtFiles(dir).length
  const findings = seamFindings(dir)
  if (findings.length > 0) {
    console.error(`check-seam-absent: the test seam is in a release build (${dir}):`)
    for (const finding of findings) console.error(`  ${finding}`)
    process.exit(1)
  }
  console.log(`check-seam-absent: no test seam in ${files} built files`)
}
