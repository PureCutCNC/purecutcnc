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

import { useContext, useEffect, useMemo, type ReactNode } from 'react'
import { PropertiesFilteringContext } from './propertiesExpandedContext'
import { Icon } from '../Icon'
import { useLocalStorageState, type StorageCodec } from '../../hooks/useLocalStorageState'
import {
  disclosureStorageKey,
  parseDisclosureOpen,
  serializeDisclosureOpen,
} from './disclosureState'

// Mounted sections sharing a storageKey follow each other's toggles, so the
// docked Properties panel and its expanded dialog never disagree (#808).
const openListeners = new Map<string, Set<(open: boolean) => void>>()

interface DisclosureSectionProps {
  /** Header label, e.g. "Advanced". */
  title: string
  children: ReactNode
  /**
   * Stable key for persisting the open/collapsed state in localStorage. When
   * omitted the state is in-memory only (resets on remount).
   */
  storageKey?: string
  /** Whether the section starts open the first time it is seen. Default false. */
  defaultOpen?: boolean
  /** Extra class names applied to the outer container. */
  className?: string
  /** Shown after the title only while collapsed, e.g. a count of what is hidden. */
  collapsedSuffix?: ReactNode
}

/**
 * A1.1: a reusable collapsible section so progressive disclosure ("Advanced"
 * groups) looks and behaves the same across the Properties and CAM panels.
 * Open/collapsed state persists per `storageKey` (consistent with PanelSplit).
 */
export function DisclosureSection({
  title,
  children,
  storageKey,
  defaultOpen = false,
  className,
  collapsedSuffix,
}: DisclosureSectionProps) {
  // Persist the open/collapsed boolean via the existing pure disclosureState
  // helpers ('open'/'closed' strings), so the stored format and corrupt-value
  // fallback are unchanged. No storageKey → in-memory only (enabled:false).
  const codec = useMemo<StorageCodec<boolean>>(
    () => ({
      serialize: serializeDisclosureOpen,
      deserialize: (raw) => parseDisclosureOpen(raw, defaultOpen),
    }),
    [defaultOpen],
  )
  const filtering = useContext(PropertiesFilteringContext)
  const [savedOpen, setOpen] = useLocalStorageState<boolean>(
    storageKey ? disclosureStorageKey(storageKey) : 'disclosure',
    defaultOpen,
    { codec, enabled: Boolean(storageKey) },
  )

  useEffect(() => {
    if (!storageKey) return
    const listeners = openListeners.get(storageKey) ?? new Set()
    openListeners.set(storageKey, listeners)
    listeners.add(setOpen)
    return () => {
      listeners.delete(setOpen)
    }
  }, [storageKey, setOpen])

  const open = filtering || savedOpen
  function toggle() {
    if (filtering) return
    const next = !open
    setOpen(next)
    if (storageKey) openListeners.get(storageKey)?.forEach((notify) => notify(next))
  }

  return (
    <div className={['disclosure-section', open ? 'disclosure-section--open' : '', className ?? ''].join(' ').trim()}>
      <button
        type="button"
        className="disclosure-section__header"
        aria-expanded={open}
        aria-disabled={filtering || undefined}
        onClick={toggle}
      >
        <Icon id="chevron-down" size={12} className={open ? 'disclosure-section__chevron disclosure-section__chevron--open' : 'disclosure-section__chevron'} />
        <span className="disclosure-section__title">{title}</span>
        {!open && collapsedSuffix !== undefined ? (
          <span className="disclosure-section__suffix">{collapsedSuffix}</span>
        ) : null}
      </button>
      {open ? <div className="disclosure-section__body">{children}</div> : null}
    </div>
  )
}
