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

export type OpenProjectResult =
  | {
      kind?: 'camj'
      /** Raw file content */
      content: string
      /** Filesystem path, or null in the browser where there is no real path */
      path: string | null
    }
  | {
      kind: 'crv3d'
      /** Binary Vectric project file for lazy sector reading */
      file: File
      /** Always null so Save prompts for a .camj destination */
      path: null
    }

export interface BatchProjectFileEntry {
  fileName: string
  content: string
}

/**
 * Platform-agnostic interface for all file I/O operations.
 *
 * The browser implementation uses blob downloads and <input type="file">.
 * The desktop implementation uses native Tauri dialog + fs APIs.
 */
export interface PlatformApi {
  /**
   * Prompt the user to choose a .camj or .crv3d project file.
   * Returns null if the user cancels.
   */
  openProjectFile(): Promise<OpenProjectResult | null>

  /**
   * Write multiple standalone .camj project files produced by multi-sheet
   * Vectric import: downloads a single `<baseName>-sheets.zip` archive in the
   * browser, or writes individual `.camj` files into a chosen folder on desktop.
   * Returns true if saved, false if the user cancelled.
   */
  saveBatchProjectFiles(
    baseName: string,
    files: readonly BatchProjectFileEntry[]
  ): Promise<boolean>

  /**
   * Write a .camj file.
   *
   * - If existingPath is provided, write to that path without a dialog.
   * - If existingPath is null/undefined, show a Save As dialog first.
   *
   * Returns the path written to, or null if the user cancels.
   */
  saveProjectFile(
    suggestedName: string,
    content: string,
    existingPath?: string | null
  ): Promise<string | null>

  /**
   * Write a plain-text file (e.g. G-code).
   *
   * - If existingPath is provided, write to that path without a dialog.
   * - Otherwise show a Save As dialog first.
   *
   * Returns the path written to, or null if the user cancels.
   */
  saveTextFile(
    suggestedName: string,
    content: string,
    extension: string,
    existingPath?: string | null
  ): Promise<string | null>

  /**
   * Write a binary file (e.g. binary STL).
   *
   * - If existingPath is provided, write to that path without a dialog.
   * - Otherwise show a Save As dialog first.
   *
   * Returns the path written to, or null if the user cancels.
   */
  saveBinaryFile(
    suggestedName: string,
    content: Uint8Array,
    extension: string,
    mimeType: string,
    existingPath?: string | null
  ): Promise<string | null>

  /**
   * Prompt the user to choose a JSON file and return its content.
   * Returns null if the user cancels.
   */
  pickJsonFile(): Promise<string | null>

  /**
   * Prompt the user to choose an import file (svg/dxf/stl/obj/camj).
   * Returns a File (with name + content) or null on cancel.
   */
  pickImportFile(): Promise<File | null>

  /**
   * Open the OS file manager at the given path.
   * No-op on platforms/phases where this is not yet implemented.
   */
  revealInFileManager(path: string): Promise<void>

  /**
   * Ask the user whether they want to discard unsaved changes.
   * Returns true if they confirmed (i.e. safe to proceed), false if they cancelled.
   */
  confirmDiscardChanges(): Promise<boolean>

  /**
   * The running application version.
   * - Desktop: read from the bundle via Tauri (`@tauri-apps/api/app`).
   * - Browser: the version baked into the deployed build (version.json), or
   *   'dev' in local development.
   */
  getAppVersion(): Promise<string>

  /**
   * Open a URL in the user's default external browser.
   * - Desktop: via the Tauri opener plugin.
   * - Browser: a new tab/window.
   */
  openExternal(url: string): Promise<void>

  /** True when running inside Tauri, false in a plain browser. */
  isDesktop: boolean
}
