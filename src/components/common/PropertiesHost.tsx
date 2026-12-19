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

import { useCallback, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useShellMode } from '../layout/useShellMode'
import { FilterButton, FilterField } from './LiveFilter'
import { usePropertyFilter } from './usePropertyFilter'
import type { LiveFilter } from './useLiveFilter'
import { keepFocusOnMouseDown, PropertiesExpandedContext, PropertiesFilteringContext } from './propertiesExpandedContext'
import { watchScrollEdges } from './scrollEdges'
import { Icon } from '../Icon'

interface PropertiesHostProps {
  filterKey?: string
  expanded: boolean
  onClose: () => void
  title: string
  closeLabel: string
  scrollUpLabel: string
  scrollDownLabel: string
  /** Live status beside the expanded dialog's title, such as toolpath generation. */
  titleExtra?: ReactNode
  children: ReactNode
}

// Unlike appendChild, a state-preserving DOM move keeps focus, caret and IME
// state. Older webviews need a fallback: suppress the synthetic blur commit
// only for the move, then restore the selection on the original input.
function moveEditor(editor: HTMLElement, to: HTMLElement) {
  const active = document.activeElement
  const focused = active instanceof HTMLElement && editor.contains(active) ? active : null
  if (editor.isConnected && to.isConnected && 'moveBefore' in to && typeof to.moveBefore === 'function') {
    to.moveBefore(editor, null)
  } else {
    const text = focused && (focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement) ? focused : null
    const start = text?.selectionStart
    const end = text?.selectionEnd
    const direction = text?.selectionDirection
    const preventCommit = (event: FocusEvent) => event.stopPropagation()
    editor.addEventListener('focusout', preventCommit, true)
    try {
      to.appendChild(editor)
    } finally {
      editor.removeEventListener('focusout', preventCommit, true)
    }
    focused?.focus({ preventScroll: true })
    if (text && start != null && end != null) text.setSelectionRange(start, end, direction ?? undefined)
  }
  focused?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  return focused
}

function containTab(this: HTMLElement, event: KeyboardEvent) {
  if (event.key !== 'Tab' || event.defaultPrevented) return
  const items = [...this.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex]')]
    .filter(el => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length > 0)
  const first = items[0]
  const last = items.at(-1)
  if (event.target === (event.shiftKey ? first : last)) {
    event.preventDefault()
    ;(event.shiftKey ? last : first)?.focus()
  }
}

// Keep the portal target stable: changing createPortal's container would
// remount every draft field. Only the surrounding dialog comes and goes.
// It lives outside the tablet drawer's transformed containing block.
export function PropertiesHost({ filterKey = '', expanded, title, closeLabel, scrollUpLabel, scrollDownLabel, titleExtra, children, onClose }: PropertiesHostProps) {
  const [editor] = useState(() => {
    if (typeof document === 'undefined') return null
    const node = document.createElement('div')
    node.style.display = 'contents'
    return node
  })
  const { filter, count, available } = usePropertyFilter(editor, filterKey, expanded)
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  const dock = useRef<HTMLDivElement | null>(null)
  const mountDock = useCallback((node: HTMLDivElement | null) => {
    dock.current = node
    if (node && editor) {
      node.appendChild(editor)
      setSlot(node.closest('section')?.querySelector<HTMLElement>('[data-properties-filter-slot]') ?? null)
    }
    // The docked panel's own scroll box shows which edges have more content.
    const scrollBox = node?.parentElement
    return scrollBox ? watchScrollEdges(scrollBox) : undefined
  }, [editor])

  // The callback ref cleanup runs before the dialog leaves the DOM. Moving
  // back later would already have detached (and blurred) the active field.
  const mountDialog = useCallback((node: HTMLDivElement | null) => {
    const origin = dock.current
    if (!node || !origin || !editor) return
    const scrollParent = origin.parentElement
    const scrollTop = scrollParent?.scrollTop ?? 0
    const dialog = node.parentElement
    const close = dialog?.querySelector<HTMLElement>('.dialog-close')
    dialog?.addEventListener('keydown', containTab)
    const unwatch = watchScrollEdges(node)
    if (!moveEditor(editor, node)) close?.focus({ preventScroll: true })
    return () => {
      unwatch()
      dialog?.removeEventListener('keydown', containTab)
      if (!origin.isConnected) return
      const focused = moveEditor(editor, origin)
      if (!focused) {
        if (scrollParent) scrollParent.scrollTop = scrollTop
        if (document.activeElement === close || document.activeElement === document.body) {
          origin.closest('section')?.querySelector<HTMLElement>('[data-properties-expand]')?.focus({ preventScroll: true })
        }
      }
    }
  }, [editor])

  if (!editor) return children
  return (
    <>
      <div style={{ display: 'contents' }} ref={mountDock} />
      {available && slot && createPortal(<FilterButton filter={filter} />, slot)}
      {createPortal(
        <PropertiesExpandedContext.Provider value={expanded}>
          {available && <FilterField filter={filter} count={count} />}
          <ScrollCue direction="up" label={scrollUpLabel} />
          <PropertiesFilteringContext.Provider value={filter.active}>
            {children}
          </PropertiesFilteringContext.Provider>
          <ScrollCue direction="down" label={scrollDownLabel} />
        </PropertiesExpandedContext.Provider>,
        editor,
      )}
      {expanded && createPortal(
        <ExpandedProperties filter={available ? filter : null} title={title} titleExtra={titleExtra} closeLabel={closeLabel} onClose={onClose} mountDialog={mountDialog} />,
        document.body,
      )}
    </>
  )
}

// Sticky in whichever box currently scrolls the editor, docked or expanded.
// CSS shows each button only while that box has more content in its direction.
// Out of the Tab order: keyboard users already scroll by moving focus.
function ScrollCue({ direction, label }: { direction: 'up' | 'down'; label: string }) {
  return (
    <div className={`properties-scroll-cue properties-scroll-cue--${direction}`}>
      <button type="button" tabIndex={-1} aria-label={label} title={label}
        data-testid={`properties-scroll-${direction}`}
        onMouseDown={keepFocusOnMouseDown}
        onClick={(event) => {
          const box = event.currentTarget.closest<HTMLElement>('[data-scroll-edges]')
          if (!box) return
          const smooth = !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
          box.scrollTo({ top: direction === 'up' ? 0 : box.scrollHeight, behavior: smooth ? 'smooth' : 'auto' })
        }}>
        <Icon id="chevron-down" size={18} />
      </button>
    </div>
  )
}

function ExpandedProperties({ filter, title, titleExtra, closeLabel, onClose, mountDialog }: Pick<PropertiesHostProps, 'title' | 'titleExtra' | 'closeLabel' | 'onClose'> & {
  filter: LiveFilter | null
  mountDialog: React.RefCallback<HTMLDivElement>
}) {
  const shellMode = useShellMode()
  return (
    <div
      className="dialog-backdrop"
      data-shell-mode={shellMode}
      onMouseDown={event => { if (event.target === event.currentTarget) keepFocusOnMouseDown(event) }}
      onClick={onClose}
    >
      <div className="dialog dialog--panel-expand" role="dialog" aria-modal="true" aria-label={title} onClick={event => event.stopPropagation()}>
        <div className="dialog-header">
          <h2 className="dialog-title">{title}</h2>
          {titleExtra}
          {filter && <FilterButton filter={filter} />}
          <button className="dialog-close" onMouseDown={keepFocusOnMouseDown} onClick={onClose} aria-label={closeLabel} type="button">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </div>
        <div className="dialog-body dialog-body--panel-expand" ref={mountDialog} />
      </div>
    </div>
  )
}
