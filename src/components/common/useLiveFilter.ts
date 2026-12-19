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

import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react'

type Scope = 'features' | 'regions' | 'properties'

export type LiveFilter = ReturnType<typeof useLiveFilter>

export function useLiveFilter(scope: Scope, resetKey: string | number) {
  const id = useId()
  const input = useRef<HTMLInputElement>(null)
  // The expanded Properties header can coexist with its docked counterpart.
  const buttons = useRef(new Set<HTMLButtonElement>())
  const registerButton = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return
    const mounted = buttons.current
    mounted.add(button)
    return () => { mounted.delete(button) }
  }, [])
  const [state, setState] = useState<{ key: string | number; query: string | null }>({ key: resetKey, query: null })
  // Reset before rendering the next item's controls, without moving focus.
  if (state.key !== resetKey) setState({ key: resetKey, query: null })

  const open = state.query !== null
  const query = state.query ?? ''
  useLayoutEffect(() => {
    if (open) input.current?.focus({ preventScroll: scope === 'properties' })
  }, [open, scope])

  function setQuery(text: string) {
    setState({ key: resetKey, query: text })
  }

  function clear() {
    if (!open) return
    setQuery('')
    input.current?.focus({ preventScroll: true })
  }

  function close() {
    if (!open) return
    setState({ key: resetKey, query: null })
    const mounted = [...buttons.current]
    const button = mounted.find(node => node.closest('[role="dialog"]')) ?? mounted[0]
    button?.focus({ preventScroll: true })
  }

  function toggle() {
    if (open) close()
    else setQuery('')
  }

  return { scope, id, open, query, active: query.trim() !== '', setQuery, clear, close, toggle, input, registerButton }
}
