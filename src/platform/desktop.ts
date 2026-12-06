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

import { open, save, confirm } from '@tauri-apps/plugin-dialog'
import { readFile, readTextFile, writeFile, writeTextFile } from '@tauri-apps/plugin-fs'
import { getVersion } from '@tauri-apps/api/app'
import { openUrl, revealItemInDir } from '@tauri-apps/plugin-opener'
import { translate } from '../i18n/store'
import { SUPPORTED_IMPORT_EXTENSIONS } from '../import/types'
import type { PlatformApi, OpenProjectResult, BatchProjectFileEntry } from './api'
import { fileNameOf, joinFolder, rememberFolderOf, rememberedFolder, saveDefaultPath } from './dialogFolder'

// ---------------------------------------------------------------------------
// Desktop (Tauri) implementation
// ---------------------------------------------------------------------------

export const desktopPlatform: PlatformApi = {
  isDesktop: true,

  async openProjectFile(): Promise<OpenProjectResult | null> {
    const path = await open({
      defaultPath: rememberedFolder('project') ?? undefined,
      filters: [{ name: 'PureCutCNC or Vectric project', extensions: ['camj', 'crv3d'] }],
      multiple: false,
    })
    if (!path) return null
    rememberFolderOf('project', path)
    if (path.toLowerCase().endsWith('.crv3d')) {
      const name = fileNameOf(path)
      const bytes = await readFile(path)
      const buffer = new ArrayBuffer(bytes.byteLength)
      new Uint8Array(buffer).set(bytes)
      return {
        kind: 'crv3d',
        file: new File([new Blob([new Uint8Array(buffer)])], name),
        path: null,
      }
    }
    const content = await readTextFile(path)
    return { content, path }
  },

  async saveBatchProjectFiles(
    _baseName: string,
    files: readonly BatchProjectFileEntry[]
  ): Promise<boolean> {
    if (files.length === 0) return true
    const dir = await open({
      defaultPath: rememberedFolder('project') ?? undefined,
      directory: true,
      multiple: false,
    })
    if (!dir) return false
    for (const entry of files) {
      await writeTextFile(joinFolder(dir, entry.fileName), entry.content)
    }
    return true
  },

  async saveProjectFile(
    suggestedName: string,
    content: string,
    existingPath?: string | null
  ): Promise<string | null> {
    let targetPath = existingPath ?? null

    if (!targetPath) {
      const base = suggestedName.replace(/\.camj$/, '')
      targetPath = await save({
        defaultPath: saveDefaultPath('project', `${base}.camj`),
        filters: [{ name: 'PureCutCNC project', extensions: ['camj'] }],
      })
    }

    if (!targetPath) return null
    await writeTextFile(targetPath, content)
    rememberFolderOf('project', targetPath)
    return targetPath
  },

  async saveTextFile(
    suggestedName: string,
    content: string,
    extension: string,
    existingPath?: string | null
  ): Promise<string | null> {
    let targetPath = existingPath ?? null

    if (!targetPath) {
      const base = suggestedName.replace(new RegExp(`\\.${extension}$`), '')
      targetPath = await save({
        defaultPath: saveDefaultPath('file', `${base}.${extension}`),
        filters: [{ name: `${extension.toUpperCase()} file`, extensions: [extension] }],
      })
    }

    if (!targetPath) return null
    await writeTextFile(targetPath, content)
    rememberFolderOf('file', targetPath)
    return targetPath
  },

  async saveBinaryFile(
    suggestedName: string,
    content: Uint8Array,
    extension: string,
    _mimeType: string,
    existingPath?: string | null
  ): Promise<string | null> {
    let targetPath = existingPath ?? null

    if (!targetPath) {
      const base = suggestedName.replace(new RegExp(`\\.${extension}$`), '')
      targetPath = await save({
        defaultPath: saveDefaultPath('file', `${base}.${extension}`),
        filters: [{ name: `${extension.toUpperCase()} file`, extensions: [extension] }],
      })
    }

    if (!targetPath) return null
    await writeFile(targetPath, content)
    rememberFolderOf('file', targetPath)
    return targetPath
  },

  async pickJsonFile(): Promise<string | null> {
    const path = await open({
      defaultPath: rememberedFolder('file') ?? undefined,
      filters: [{ name: 'JSON', extensions: ['json'] }],
      multiple: false,
    })
    if (!path) return null
    rememberFolderOf('file', path)
    return readTextFile(path)
  },

  async pickImportFile(): Promise<File | null> {
    const path = await open({
      defaultPath: rememberedFolder('file') ?? undefined,
      filters: [{ name: 'PureCutCNC import', extensions: [...SUPPORTED_IMPORT_EXTENSIONS] }],
      multiple: false,
    })
    if (!path) return null
    rememberFolderOf('file', path)
    const name = fileNameOf(path)
    const bytes = await readFile(path)
    const buffer = new ArrayBuffer(bytes.byteLength)
    new Uint8Array(buffer).set(bytes)
    return new File([new Blob([new Uint8Array(buffer)])], name)
  },

  async revealInFileManager(path: string): Promise<void> {
    await revealItemInDir(path)
  },

  async confirmDiscardChanges(): Promise<boolean> {
    // "PureCutCNC" is the product name, deliberately untranslated.
    return confirm(translate('platform.confirmDiscard'), {
      title: 'PureCutCNC',
      kind: 'warning',
    })
  },

  async getAppVersion(): Promise<string> {
    return getVersion()
  },

  async openExternal(url: string): Promise<void> {
    await openUrl(url)
  },
}
