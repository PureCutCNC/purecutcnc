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

import { useI18n } from '../../i18n/i18nContext'
import { modelPlacementFeatures } from '../../store/helpers/modelPlacement'
import type { Project } from '../../types/project'
import { Icon } from '../Icon'

interface Props {
  project: Project
  ids: readonly string[]
  orientationId?: string
  onOpen: (ids: readonly string[], launcher: HTMLButtonElement, orientationId?: string) => void
}

export function ModelPlacementButton({ project, ids, orientationId, onOpen }: Props) {
  const { t } = useI18n()
  const models = modelPlacementFeatures(project, ids)
  if (!models && !orientationId) return null
  const locked = project.features.some((row) => ids.includes(row.id) && row.locked)

  return (
    <div className="properties-actions">
      <button
        className="feat-btn model-placement-launcher"
        type="button"
        aria-haspopup="dialog"
        data-model-placement-target={JSON.stringify(ids)}
        disabled={locked}
        onClick={(event) => onOpen(ids, event.currentTarget, orientationId)}
      >
        <Icon id="move" size={16} />
        {t('featureTree.modelPlacement.edit')}
      </button>
    </div>
  )
}
