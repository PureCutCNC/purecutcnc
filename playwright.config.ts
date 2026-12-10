import { existsSync } from 'node:fs'
import { defineConfig } from '@playwright/test'
import { activeEntries, quarantineGrep, readQuarantine, todayUtc } from './scripts/e2e-quarantine'

const isCI = Boolean(process.env.CI)
const requestedPort = Number(process.env.PURECUT_E2E_PORT)
const e2ePort = Number.isInteger(requestedPort) && requestedPort > 0 ? requestedPort : 1420
const useIsolatedServer = process.env.PURECUT_E2E_ISOLATED === '1'
// PURECUT_E2E_BUNDLE=1 serves the `npm run build:e2e` bundle with `vite preview`
// instead of starting the dev server (#1357). The bundle keeps the test seam
// (`__PC_TEST_SEAM__`) and loads a page from a few files rather than ~850
// on-demand modules, so pages load fast enough to run tests within a file in
// parallel on CI as well.
const useBundle = process.env.PURECUT_E2E_BUNDLE === '1'
const bundleDir = 'dist-e2e'
if (useBundle && !existsSync(`${bundleDir}/index.html`)) {
  throw new Error(`PURECUT_E2E_BUNDLE=1 needs ${bundleDir}/; run npm run build:e2e first`)
}
// Quarantined tests (#1357): `skip` leaves the active entries of
// e2e/quarantine.json out (the PR check), `only` runs just them (the nightly
// run), unset runs everything. scripts/e2e-quarantine.ts has the policy.
const quarantineMode = process.env.PURECUT_E2E_QUARANTINE
if (quarantineMode && quarantineMode !== 'skip' && quarantineMode !== 'only') {
  throw new Error(`PURECUT_E2E_QUARANTINE must be skip or only, not ${quarantineMode}`)
}
const quarantined = quarantineMode
  ? quarantineGrep(activeEntries(readQuarantine(), process.env.PURECUT_E2E_QUARANTINE_DATE || todayUtc()))
  : null
if (quarantineMode === 'only' && !quarantined) throw new Error('PURECUT_E2E_QUARANTINE=only: no active quarantine entries')

export default defineConfig({
  testDir: './e2e',
  ...(quarantined && quarantineMode === 'skip' ? { grepInvert: quarantined } : {}),
  ...(quarantined && quarantineMode === 'only' ? { grep: quarantined } : {}),
  forbidOnly: isCI,
  // One retry on CI only. The dev server serves the app as ~450+ on-demand ESM
  // module requests, and on a 2-vCPU runner with two workers loading pages at
  // once that waterfall can outrun the 60s navigation budget — `page.goto` then
  // times out waiting for `load` before any test code runs. That is runner
  // capacity, not a product defect, and with retries at 0 a single wobble failed
  // the whole lane. Local runs stay at 0 so a real flake is still visible here.
  retries: isCI ? 1 : 0,
  workers: isCI ? 2 : undefined,
  // fullyParallel runs tests within each file concurrently — great locally
  // but on CI's 2-vCPU runners the Vite dev server gets overwhelmed when
  // multiple pages load/reload simultaneously. Tests across files still
  // run in parallel via workers.
  fullyParallel: useBundle || !isCI,
  timeout: 60000,
  // CI keeps the per-test log lines (list), the annotations (github) and a JSON
  // record of every attempt, flaky passes included, that the workflow uploads
  // (#1357). Do not pass --reporter on the command line: it replaces this list.
  reporter: isCI
    ? [['list'], ['github'], ['json', { outputFile: 'test-results/playwright-results.json' }], ['html', { outputFolder: 'playwright-report', open: 'never' }]]
    : 'list',
  expect: { timeout: 10000 },
  use: {
    // The dev server, or the e2e bundle under PURECUT_E2E_BUNDLE=1. A release
    // build would not do: it has no test seam.
    baseURL: `http://localhost:${e2ePort}`,
    headless: true,
    trace: isCI ? 'retain-on-failure' : 'off',
    viewport: { width: 1440, height: 900 },
    // Keep Chrome off the macOS keychain: without these a local run can pop
    // up "A keychain cannot be found to store Chrome" mid-suite (#877).
    launchOptions: { args: ['--use-mock-keychain', '--password-store=basic'] },
  },
  webServer: {
    command: useBundle
      ? `npx vite preview --outDir ${bundleDir} --port ${e2ePort} --strictPort`
      : `npm run dev -- --port ${e2ePort} --strictPort`,
    url: `http://localhost:${e2ePort}`,
    reuseExistingServer: useIsolatedServer ? false : !isCI,
    timeout: 30000,
  },
})
