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

import { createContext } from 'react'

export const PropertiesExpandedContext = createContext(false)
/** Reveal the searchable fields of folded sections without writing their saved state. */
export const PropertiesFilteringContext = createContext(false)

/**
 * A tap also dispatches mousedown before click. Cancel the focus change there
 * so moving the editor cannot commit a draft on blur. Cancelling pointerdown
 * instead can suppress the entire tap in WebKit.
 */
export function keepFocusOnMouseDown(event: { preventDefault: () => void }) {
  event.preventDefault()
}
