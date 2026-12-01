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

import type { ModelPlacementCommand } from '../../app/useModelPlacementCommands'
import { useState } from 'react'
import { useI18n } from '../../i18n/i18nContext'
import type { QuickOpsSubmenuPosition } from '../../app/useTreeContextMenu'
import type { Project } from '../../types/project'
import { modelPlacementFeatures } from '../../store/helpers/modelPlacement'

interface Props {
  project: Project
  ids: readonly string[]
  tabletShell: boolean
  onAction: (ids: readonly string[], action: ModelPlacementCommand) => void
}

const ACTIONS = ['center', 'centerZ', 'position', 'lift', 'rotate', 'align', 'alignZ', 'layFlat'] as const

export function ModelPlacementActions({ project, ids, tabletShell, onAction }: Props) {
  const { t } = useI18n()
  const [position, setPosition] = useState<QuickOpsSubmenuPosition | null>(null)
  const models = modelPlacementFeatures(project, ids)
  if (!models) return null
  const locked = models.some((model) => model.locked)
  const hasVisibleModel = models.some((model) => model.visible)

  function open(trigger: HTMLElement) {
    const rect = trigger.getBoundingClientRect()
    const openLeft = rect.right + 200 > window.innerWidth
    setPosition({ top: rect.top, left: openLeft ? rect.left : rect.right, side: openLeft ? 'left' : 'right' })
  }

  return (
    <>
      <div className="feature-context-menu__separator" />
      <div
        className="feature-context-menu__submenu-host"
        onMouseEnter={tabletShell ? undefined : (event) => open(event.currentTarget)}
        onMouseLeave={tabletShell ? undefined : () => setPosition(null)}
      >
        <button
          className="feature-context-menu__item feature-context-menu__item--submenu"
          type="button"
          aria-haspopup="menu"
          aria-expanded={position !== null}
          onClick={(event) => {
            if (tabletShell && position) setPosition(null)
            else open(event.currentTarget)
          }}
        >
          <span>{t('featureTree.modelPlacement.edit')}</span>
          <span className="feature-context-menu__submenu-caret" aria-hidden="true">›</span>
        </button>
        {position && (
          <div
            className={`feature-context-menu feature-context-menu__submenu feature-context-menu__submenu--${position.side}`}
            style={{ top: position.top, left: position.left }}
          >
            {ACTIONS.filter((action) => action !== 'lift' || models.length === 1).map((action) => (
              <button
                className="feature-context-menu__item"
                type="button"
                key={action}
                disabled={locked || (!hasVisibleModel && (action === 'rotate' || action === 'alignZ' || action === 'layFlat'))}
                onClick={() => onAction(ids, action)}
              >
                {t(action === 'rotate' ? 'featureTree.modelPlacement.stockRotate' : `featureTree.modelPlacement.${action}`)}
              </button>
            ))}
          </div>
        )}
      </div>
    </>
  )
}
