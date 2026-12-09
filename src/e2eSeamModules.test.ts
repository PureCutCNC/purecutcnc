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
 * The e2e bundle can only hand a spec the modules `e2eSeamModules.ts` lists
 * (#1357). This fails when a spec names a module that is not listed, when a
 * spec goes back to a dev-server-only URL, or when app code guards a seam with
 * `import.meta.env.DEV`, which the e2e bundle builds as false.
 */

import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { E2E_SEAM_MODULES } from './e2eSeamModules'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const e2eDir = join(repoRoot, 'e2e')

function resolves(path: string): boolean {
  return [path, `${path}.ts`, `${path}.tsx`, `${path}/index.ts`].some((key) => key in E2E_SEAM_MODULES)
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith('.d.ts') ? [path] : []
  })
}

// Every listed module exists.
for (const key of Object.keys(E2E_SEAM_MODULES)) {
  if (key === 'three') continue
  assert.ok(existsSync(join(repoRoot, key)), `e2eSeamModules.ts lists ${key}, which does not exist`)
}

// Every module a spec loads in the page is listed, and no spec uses a URL only
// the dev server can answer.
let named = 0
for (const name of readdirSync(e2eDir).filter((file) => file.endsWith('.ts'))) {
  const text = readFileSync(join(e2eDir, name), 'utf8')
  const paths = [
    ...[...text.matchAll(/__pcImport\('([^']+)'\)/g)].map((match) => match[1]),
    ...[...text.matchAll(/(?:Url|url|modulePath) = '(\/(?:src|e2e)\/[^']+)'/g)].map((match) => match[1]),
  ]
  for (const path of paths) {
    named += 1
    assert.ok(resolves(path), `e2e/${name} loads ${path}; add it to src/e2eSeamModules.ts`)
  }
  for (const pattern of [/await import\('\/(?:src|e2e)\//, /await import\('\.\.\/src\//, /from '\/(?:src|e2e|node_modules)\//, /\/node_modules\/\.vite\//]) {
    assert.ok(!pattern.test(text), `e2e/${name} loads a module by dev-server URL (${pattern}); use window.__pcImport`)
  }
}
assert.ok(named > 100, `expected the specs to name over 100 seam modules, found ${named}`)

// App code guards seams with __PC_TEST_SEAM__, which the e2e bundle keeps.
for (const file of sourceFiles(join(repoRoot, 'src'))) {
  const text = readFileSync(file, 'utf8')
  assert.ok(!/import\.meta\.env\??\.DEV\b/.test(text), `${relative(repoRoot, file)} uses import.meta.env.DEV; guard test seams with __PC_TEST_SEAM__`)
}

assert.equal(resolves('/src/store/projectStore'), true)
assert.equal(resolves('/src/not/a/module.ts'), false)

console.log('e2eSeamModules tests passed')
