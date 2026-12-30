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

import { useI18n } from '../../../i18n/i18nContext'
import { ToolbarActionButton } from './primitives'

function ShapeToolActions({
  pendingShapeAction,
  hasCannedSelection = false,
  tooltipSide,
  onJoin,
  onCut,
}: {
  pendingShapeAction: 'join' | 'cut' | null
  /** A generated shape is in the selection, so both actions refuse. */
  hasCannedSelection?: boolean
  tooltipSide?: 'bottom' | 'right'
  onJoin: () => void
  onCut: () => void
}) {
  const { t } = useI18n()
  const disabledReason = hasCannedSelection ? t('sketch.canned.actionRefused') : undefined

  return (
    <div className="toolbar-group">
      <ToolbarActionButton
        icon="merge"
        name={t('appShell.toolRail.join')}
        label={pendingShapeAction === 'join' ? t('sketch.boolean.cancelJoin') : t('sketch.boolean.join')}
        active={pendingShapeAction === 'join'}
        disabled={hasCannedSelection}
        disabledReason={disabledReason}
        tooltipSide={tooltipSide}
        onClick={onJoin}
      />
      <ToolbarActionButton
        icon="cut"
        name={t('appShell.toolRail.cut')}
        label={pendingShapeAction === 'cut' ? t('sketch.boolean.cancelCut') : t('sketch.boolean.cut')}
        active={pendingShapeAction === 'cut'}
        disabled={hasCannedSelection}
        disabledReason={disabledReason}
        tooltipSide={tooltipSide}
        onClick={onCut}
      />
    </div>
  )
}

export { ShapeToolActions }
