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
 * Tests for browser project-file persistence.
 *
 * Run with: npx tsx src/platform/browser.test.ts
 */

import { browserPlatform } from './browser'

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAIL: ${message}`)
}

let touchDevice = false
const downloadedNames: string[] = []

const testGlobal = globalThis as typeof globalThis & {
  document: Document
  window: Window & typeof globalThis
}

testGlobal.window = {
  matchMedia: () => ({ matches: touchDevice }),
} as unknown as Window & typeof globalThis
testGlobal.document = {
  createElement: () => ({
    href: '',
    download: '',
    click(this: HTMLAnchorElement): void {
      downloadedNames.push(this.download)
    },
  }),
} as unknown as Document

async function saveProject(touch: boolean, suggestedName: string): Promise<string | null> {
  touchDevice = touch
  downloadedNames.length = 0
  const savedName = await browserPlatform.saveProjectFile(suggestedName, '{}')
  assert(downloadedNames.length === 1, 'fallback download runs once')
  assert(downloadedNames[0] === savedName, 'returned filename matches downloaded filename')
  return savedName
}

async function testProjectSaveExtensionFollowsInputMode(): Promise<void> {
  assert(await saveProject(false, 'desktop-project') === 'desktop-project.camj',
    'desktop fallback without File System Access API saves .camj')
  assert(await saveProject(false, 'already.camj.json') === 'already.camj',
    'desktop normalizes a previous mobile filename to .camj')
  assert(await saveProject(true, 'tablet-project') === 'tablet-project.camj.json',
    'touch browser saves .camj.json for iOS picker compatibility')
  console.log('testProjectSaveExtensionFollowsInputMode PASS')
}

async function testBatchZipAndIframeFallback(): Promise<void> {
  touchDevice = false
  downloadedNames.length = 0
  const ok = await browserPlatform.saveBatchProjectFiles('cabinet-sign.crv3d', [
    { fileName: 'cabinet-sign - Front Plaque.camj', content: '{"version":"3.3"}' },
    { fileName: 'cabinet-sign - Back Brace.camj', content: '{"version":"3.3"}' },
  ])
  assert(ok === true, 'saveBatchProjectFiles succeeds')
  assert(downloadedNames.length === 1, 'saveBatchProjectFiles triggers one zip download')
  assert(downloadedNames[0] === 'cabinet-sign-sheets.zip', 'batch zip filename strips .crv3d suffix')

  testGlobal.window.showSaveFilePicker = async () => {
    throw new DOMException('Blocked in cross-origin subframe', 'SecurityError')
  }
  downloadedNames.length = 0
  const fallbackSaved = await browserPlatform.saveProjectFile('iframe-part', '{}')
  assert(fallbackSaved === 'iframe-part.camj', 'SecurityError falls back to anchor download')
  assert(downloadedNames[0] === 'iframe-part.camj', 'anchor download triggered on SecurityError')

  testGlobal.window.showSaveFilePicker = async () => {
    throw new DOMException('User cancelled', 'AbortError')
  }
  downloadedNames.length = 0
  const cancelled = await browserPlatform.saveProjectFile('cancelled-part', '{}')
  assert(cancelled === null, 'AbortError returns null without downloading')
  assert(downloadedNames.length === 0, 'no download triggered on AbortError')
  delete testGlobal.window.showSaveFilePicker
  console.log('testBatchZipAndIframeFallback PASS')
}

await testProjectSaveExtensionFollowsInputMode()
await testBatchZipAndIframeFallback()
