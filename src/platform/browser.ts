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

import type { PlatformApi, OpenProjectResult, BatchProjectFileEntry } from './api'
import { translate } from '../i18n/store'
import { loadVersion } from '../utils/version'
import { SUPPORTED_IMPORT_ACCEPT } from '../import/types'
import { buildZipArchive } from '../import/vectric/zipArchive'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function pickFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    // Some iOS browsers (Chrome/WKWebView) require the input to be in the DOM
    // for the programmatic .click() to open the file picker.
    input.style.position = 'fixed'
    input.style.left = '-9999px'
    input.style.opacity = '0'
    document.body.appendChild(input)
    function cleanup() {
      input.remove()
    }
    input.onchange = () => {
      const file = input.files?.[0] ?? null
      cleanup()
      resolve(file)
    }
    input.addEventListener('cancel', () => {
      cleanup()
      resolve(null)
    })
    input.click()
  })
}

function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(new Error('Failed to read file'))
    reader.readAsText(file)
  })
}

function triggerDownload(content: BlobPart, fileName: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName
  anchor.click()
  URL.revokeObjectURL(url)
}

/**
 * Save via the File System Access API when available.  This lets us detect
 * when the user cancels the native "Save As" dialog (throws AbortError).
 * Returns the chosen file name on success, or null on cancel.
 * Falls back to triggerDownload (always succeeds) when the API is missing.
 */
async function saveFile(
  content: BlobPart,
  fileName: string,
  mimeType: string,
  description: string,
  extensions: string[]
): Promise<string | null> {
  if (typeof window.showSaveFilePicker === 'function') {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: fileName,
        types: [{ description, accept: { [mimeType]: extensions } }],
      })
      const writable = await handle.createWritable()
      await writable.write(content)
      await writable.close()
      return handle.name
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') return null
      if (
        !(err instanceof DOMException && (err.name === 'SecurityError' || err.name === 'NotAllowedError'))
      ) {
        throw err
      }
    }
  }
  // Fallback — no way to detect cancel, assume success
  triggerDownload(content, fileName, mimeType)
  return fileName
}

// ---------------------------------------------------------------------------
// Browser implementation
// ---------------------------------------------------------------------------

export const browserPlatform: PlatformApi = {
  isDesktop: false,

  async openProjectFile(): Promise<OpenProjectResult | null> {
    // iOS doesn't recognise the custom .camj extension (no registered UTI),
    // so the file picker hides those files.  On touch devices we accept .json
    // (which iOS does recognise) and rely on browser saves using .camj.json.
    // Desktop browsers with the File System Access API handle .camj natively.
    const isTouchDevice = window.matchMedia('(pointer: coarse)').matches
    const accept = isTouchDevice
      ? '.json,application/json,.crv3d'
      : '.camj,.camj.json,.json,application/json,.crv3d'
    const file = await pickFile(accept)
    if (!file) return null
    if (file.name.toLowerCase().endsWith('.crv3d')) {
      return { kind: 'crv3d', file, path: null }
    }
    try {
      const content = await readFileAsText(file)
      return { content, path: null }
    } catch {
      throw new Error(translate('platform.readFileError', { name: file.name }))
    }
  },

  async saveBatchProjectFiles(
    baseName: string,
    files: readonly BatchProjectFileEntry[]
  ): Promise<boolean> {
    if (files.length === 0) return true
    const cleanBase = baseName.replace(/\.crv3d$/i, '').replace(/\.camj(\.json)?$/i, '').trim() || 'project'
    const zipBytes = await buildZipArchive(files)
    const buffer = new ArrayBuffer(zipBytes.byteLength)
    new Uint8Array(buffer).set(zipBytes)
    triggerDownload(buffer, `${cleanBase}-sheets.zip`, 'application/zip')
    return true
  },

  async saveProjectFile(suggestedName: string, content: string): Promise<string | null> {
    const baseName = suggestedName.replace(/\.camj(\.json)?$/i, '')

    // iOS needs the registered .json UTI for a saved project to appear in its
    // file picker. Desktop browsers can download a custom .camj extension
    // regardless of File System Access API support.
    const extension = window.matchMedia('(pointer: coarse)').matches ? '.camj.json' : '.camj'
    return saveFile(content, `${baseName}${extension}`, 'application/json', 'PureCutCNC project', [extension])
  },

  async saveTextFile(
    suggestedName: string,
    content: string,
    extension: string
  ): Promise<string | null> {
    const fileName = suggestedName.endsWith(`.${extension}`)
      ? suggestedName
      : `${suggestedName}.${extension}`
    return saveFile(content, fileName, 'text/plain', `${extension.toUpperCase()} file`, [`.${extension}`])
  },

  async saveBinaryFile(
    suggestedName: string,
    content: Uint8Array,
    extension: string,
    mimeType: string
  ): Promise<string | null> {
    const fileName = suggestedName.endsWith(`.${extension}`)
      ? suggestedName
      : `${suggestedName}.${extension}`
    // Copy into a Uint8Array<ArrayBuffer> so it satisfies BlobPart under
    // TS 5.7+ (the default Uint8Array generic is now ArrayBufferLike which
    // includes SharedArrayBuffer and isn't a BlobPart).
    const buffer = new ArrayBuffer(content.byteLength)
    new Uint8Array(buffer).set(content)
    return saveFile(buffer, fileName, mimeType, `${extension.toUpperCase()} file`, [`.${extension}`])
  },

  async pickJsonFile(): Promise<string | null> {
    const file = await pickFile('.json,application/json')
    if (!file) return null
    return readFileAsText(file)
  },

  async pickImportFile(): Promise<File | null> {
    return pickFile(SUPPORTED_IMPORT_ACCEPT)
  },

  async revealInFileManager(): Promise<void> {
    // Not supported in the browser (no filesystem path to reveal)
  },

  async confirmDiscardChanges(): Promise<boolean> {
    return window.confirm(translate('platform.confirmDiscard'))
  },

  async getAppVersion(): Promise<string> {
    return loadVersion()
  },

  async openExternal(url: string): Promise<void> {
    window.open(url, '_blank', 'noopener,noreferrer')
  },
}
