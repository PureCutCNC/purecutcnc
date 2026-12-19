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

import type { SyntheticEvent } from 'react'
import { useI18n } from '../../i18n/i18nContext'
import { Icon } from '../Icon'
import type { LiveFilter } from './useLiveFilter'

function stop(event: SyntheticEvent) {
  event.stopPropagation()
}

// A tree section can select, fold or offer a context menu. None of those
// actions should fire for a click, long press or keystroke on the filter.
const localEvents = {
  onPointerDown: stop,
  onDoubleClick: stop,
  onContextMenu: stop,
  onDragStart: stop,
  onKeyUp: stop,
}

export function FilterButton({ filter }: { filter: LiveFilter }) {
  const { t } = useI18n()
  const { registerButton } = filter
  const label = t(`featureTree.filter.${filter.scope}`)
  return (
    <button
      {...localEvents}
      type="button"
      className="live-filter-toggle"
      data-filter-toggle={filter.scope}
      data-active={filter.active}
      ref={registerButton}
      aria-label={label}
      title={label}
      aria-expanded={filter.open}
      aria-controls={filter.open ? filter.id : undefined}
      onKeyDown={stop}
      onMouseDown={event => {
        // Keep an unfinished draft focused until click hands it to the filter.
        event.preventDefault()
        event.stopPropagation()
      }}
      onClick={event => {
        event.stopPropagation()
        filter.toggle()
      }}
    >
      <Icon id="filter" size={20} />
    </button>
  )
}

type FilterFieldProps = { filter: LiveFilter; count: number }

export function FilterField({ filter, count }: FilterFieldProps) {
  const { t, tPlural } = useI18n()
  const { input } = filter
  if (!filter.open) return null
  const label = t(`featureTree.filter.${filter.scope}`)
  const clear = t('featureTree.filter.clear')
  const empty = filter.active && count === 0
  return (
    <div
      {...localEvents}
      className="live-filter"
      data-live-filter={filter.scope}
      onMouseDown={stop}
      onClick={stop}
      onKeyDown={event => {
        event.stopPropagation()
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        event.preventDefault()
        if (filter.query) filter.clear()
        else filter.close()
      }}
    >
      <input
        type="search"
        id={filter.id}
        ref={input}
        aria-label={label}
        placeholder={label}
        value={filter.query}
        onChange={event => filter.setQuery(event.currentTarget.value)}
        autoComplete="off"
        spellCheck={false}
      />
      <span role="status" aria-atomic="true">
        {filter.active && (empty
          ? t(`featureTree.filter.empty.${filter.scope}`)
          : tPlural(count, 'featureTree.filter.matches.one', 'featureTree.filter.matches.other', { count }))}
      </span>
      {filter.query && (
        <button
          className="live-filter-clear"
          type="button"
          aria-label={clear}
          title={clear}
          onMouseDown={event => event.preventDefault()}
          onClick={filter.clear}
        >
          {empty ? clear : <Icon id="close" size={16} />}
        </button>
      )}
    </div>
  )
}
