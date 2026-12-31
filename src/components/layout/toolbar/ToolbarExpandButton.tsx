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

import { useContext } from 'react'
import { useI18n } from '../../../i18n/i18nContext'
import { Icon } from '../../Icon'
import { ToolbarAction } from './primitives'
import { ToolbarExpandedContext } from './toolbarExpanded'
import { ToolbarName } from './ToolbarName'

/** Expands the left toolbar to icons with names, or collapses it to icons. */
export function ToolbarExpandButton({ variant }: { variant: 'toolbar' | 'rail' }) {
  const { t } = useI18n()
  const state = useContext(ToolbarExpandedContext)
  if (!state) return null

  const label = state.expanded ? t('appShell.toolRail.collapseToolbar') : t('appShell.toolRail.expandToolbar')
  const button = (
    <button
      className={variant === 'rail' ? 'tool-rail__btn tool-rail__expand-btn' : 'toolbar-icon-btn toolbar-expand-btn'}
      type="button"
      aria-label={label}
      aria-expanded={state.expanded}
      onClick={(event) => {
        state.toggle()
        // A pointer press gives the focus back, as the tools do; a keyboard
        // press keeps it, so the same key can undo it.
        if (event.detail > 0) event.currentTarget.blur()
      }}
    >
      <Icon id={state.expanded ? 'chevrons-left' : 'chevrons-right'} />
      <ToolbarName name={t('appShell.toolRail.collapse')} />
    </button>
  )

  if (variant === 'rail') {
    return (
      <div className="tool-rail__section">
        <div className="tool-rail__action">
          {button}
          <span className="tool-rail__tooltip" role="tooltip">{label}</span>
        </div>
      </div>
    )
  }
  return <ToolbarAction label={label} tooltipSide="right">{button}</ToolbarAction>
}
