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

import { useLayoutEffect, useRef, useState } from 'react'
import { useLiveFilter } from './useLiveFilter'
import { clearPropertyResults, filterPropertyRows } from './propertyResults'

/** Moving focus into search is navigation, not a blur-to-commit edit. Keep
 * the actual input and selection range, not a second copy of the draft. */
function retainDraft(editor: HTMLElement, event: FocusEvent) {
  const field = event.target
  if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) return
  if (!field.closest('.properties-panel') || !(event.relatedTarget instanceof Element)
    || !event.relatedTarget.closest('[data-live-filter], [data-filter-toggle]')) return
  event.stopPropagation()
  const { selectionStart, selectionEnd, selectionDirection } = field
  return () => {
    if (!editor.contains(field) || !field.getClientRects().length) return
    field.focus({ preventScroll: true })
    if (selectionStart !== null && selectionEnd !== null) {
      field.setSelectionRange(selectionStart, selectionEnd, selectionDirection ?? undefined)
    }
  }
}

export function usePropertyFilter(editor: HTMLElement | null, selectionKey: string, expanded: boolean) {
  const [count, setCount] = useState(0)
  const [available, setAvailable] = useState(false)
  const restoreDraft = useRef<(() => void) | undefined>(undefined)
  const filter = useLiveFilter('properties', selectionKey)
  const { active, open, query } = filter
  const scrollTop = useRef<number | null>(null)

  useLayoutEffect(() => {
    if (!editor) return
    const blur = (event: FocusEvent) => {
      const restore = retainDraft(editor, event)
      if (restore) restoreDraft.current = restore
    }
    const focus = (event: FocusEvent) => {
      if (event.target instanceof Element && event.target.closest('.properties-panel')) restoreDraft.current = undefined
    }
    editor.addEventListener('focusout', blur, true)
    editor.addEventListener('focusin', focus, true)
    return () => {
      editor.removeEventListener('focusout', blur, true)
      editor.removeEventListener('focusin', focus, true)
      restoreDraft.current = undefined
      scrollTop.current = null
    }
  }, [editor, selectionKey])

  useLayoutEffect(() => {
    if (!editor || typeof MutationObserver === 'undefined') return
    // Discover new conditional fields and warnings after an edit or language
    // switch. Observe only the editor content, never the search result badge.
    const update = () => {
      const panel = editor.querySelector('.properties-panel')
      setAvailable(!!panel)
      if (!panel) return
      if (active) setCount(filterPropertyRows(panel, query))
      else clearPropertyResults(panel)
    }
    update()
    const observer = new MutationObserver(update)
    observer.observe(editor, { childList: true })
    const panel = editor.querySelector('.properties-panel')
    if (active && panel) observer.observe(panel, {
      childList: true, subtree: true, characterData: true, attributeFilter: ['aria-label', 'aria-invalid', 'class'],
    })
    return () => observer.disconnect()
  }, [active, editor, query, selectionKey])

  useLayoutEffect(() => {
    const box = editor?.closest<HTMLElement>('[data-scroll-edges]')
    if (!box) return
    if (open) {
      scrollTop.current ??= box.scrollTop
      if (active) box.scrollTop = 0
      else box.scrollTop = scrollTop.current
    } else {
      if (scrollTop.current !== null) box.scrollTop = scrollTop.current
      scrollTop.current = null
      restoreDraft.current?.()
      restoreDraft.current = undefined
    }
  }, [active, editor, expanded, open, query])

  return { filter, count, available }
}
