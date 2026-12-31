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

import { createContext, useContext } from 'react'

/** Device-local view preference; never part of the project (issue #1594). */
export const TOOLBAR_EXPANDED_STORAGE_KEY = 'left-toolbar:expanded'

export interface ToolbarExpandedState {
  expanded: boolean
  toggle: () => void
}

/**
 * Whether the left toolbar shows a name beside each icon. `AppShell` provides
 * it around the left toolbar only, so buttons that share the same primitives
 * elsewhere (the top bar, the Edit Sketch panel) stay icon-only. The pop-out
 * menus are portals, which keep the context of the button that opened them.
 */
export const ToolbarExpandedContext = createContext<ToolbarExpandedState | null>(null)

export function useToolbarExpanded(): boolean {
  return useContext(ToolbarExpandedContext)?.expanded ?? false
}
