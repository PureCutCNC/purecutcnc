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

/**
 * Keep a half-typed field focused while a mouse presses Expand or Close, so
 * the move does not blur and commit it. Touch is left alone: WebKit drops the
 * tap's click when its pointerdown is cancelled.
 */
export function keepFocusOnMouseDown(event: { pointerType: string; preventDefault: () => void }) {
  if (event.pointerType === 'mouse') event.preventDefault()
}
