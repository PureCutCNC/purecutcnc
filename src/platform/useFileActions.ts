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

import { translate } from '../i18n/store'
import { useProjectStore } from '../store/projectStore'
import { platform } from './index'
import { dispatchOpenVectricProject } from './vectricOpenEvent'

/**
 * Shared file action logic used by both the Toolbar and the desktop menu
 * integration. All actions read from the Zustand store so they are always
 * operating on the current state.
 */
export function useFileActions() {
  const { project, filePath, dirty, saveProject, markSaved } =
    useProjectStore()

  /** Save to the current path (desktop) or trigger a download (browser). */
  async function save(): Promise<void> {
    const json = saveProject()
    const savedPath = await platform.saveProjectFile(
      project.meta.name.replace(/\s+/g, '_'),
      json,
      filePath
    )
    if (savedPath) markSaved(savedPath)
  }

  /** Always show a Save As dialog, ignoring the current path. */
  async function saveAs(): Promise<void> {
    const json = saveProject()
    const savedPath = await platform.saveProjectFile(
      project.meta.name.replace(/\s+/g, '_'),
      json,
      null // force dialog
    )
    if (savedPath) markSaved(savedPath)
  }

  /**
   * Show an open file dialog and load the chosen project.
   * Returns true if a file was opened, false if the user cancelled or
   * chose not to discard unsaved changes.
   */
  async function open(): Promise<boolean> {
    // On browsers without native dialogs (mobile Safari, Chrome/iOS), an
    // async `await` before `input.click()` breaks the user-gesture chain and
    // the file picker never opens.  `window.confirm` is synchronous, so we
    // call it directly here to keep the gesture alive.  The desktop platform
    // handles this in its own async `confirmDiscardChanges`.
    if (dirty) {
      if (platform.isDesktop) {
        const ok = await platform.confirmDiscardChanges()
        if (!ok) return false
      } else {
        if (!window.confirm(translate('platform.confirmDiscard'))) return false
      }
    }

    let result: Awaited<ReturnType<typeof platform.openProjectFile>>
    try {
      result = await platform.openProjectFile()
    } catch (error) {
      alert(error instanceof Error ? error.message : translate('platform.readProjectFailed'))
      return false
    }
    if (!result) return false

    if (result.kind === 'crv3d') {
      dispatchOpenVectricProject(result.file)
      return true
    }

    const store = useProjectStore.getState()
    useProjectStore.setState({ projectLoading: true })

    // Yield so the browser can paint the loading overlay before the
    // synchronous JSON parse + normalize blocks the main thread.
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    )

    try {
      store.openProjectFromText(result.content, result.path)
      return true
    } catch (error) {
      alert(error instanceof Error ? error.message : translate('platform.openProjectFailed'))
      return false
    } finally {
      useProjectStore.setState({ projectLoading: false })
    }
  }

  /**
   * If there are unsaved changes, ask the user whether to discard them.
   * Returns true when it is safe to proceed (no changes, or user confirmed).
   */
  async function confirmDiscardIfDirty(): Promise<boolean> {
    if (!dirty) return true
    return platform.confirmDiscardChanges()
  }

  return { save, saveAs, open, confirmDiscardIfDirty }
}
