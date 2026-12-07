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
 * Which text run the Edit text dialog is open on (issue #1325).
 *
 * Properties, the feature context menu and a canvas double-click all open the
 * same dialog, so the request lives here and `TextEditDialogHost` in the app
 * shell renders it. It is view state, never part of the saved document, so it
 * stays outside `ProjectStore`.
 */

import { create } from 'zustand'

interface TextEditRequestStore {
  /** The text feature the dialog edits, or null while it is closed. */
  featureId: string | null
  requestTextEdit: (featureId: string) => void
  clearTextEdit: () => void
}

export const useTextEditRequestStore = create<TextEditRequestStore>((set) => ({
  featureId: null,
  requestTextEdit: (featureId) => set({ featureId }),
  clearTextEdit: () => set({ featureId: null }),
}))
