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
import type { Project } from '../../types/project'
import { modelPlacementFeatures, type ModelPlacementAction } from '../../store/helpers/modelPlacement'

interface Props {
  project: Project
  ids: readonly string[]
  menu?: boolean
  onAction: (ids: readonly string[], action: ModelPlacementAction) => void
}

const ACTIONS = ['center', 'centerZ', 'position', 'align', 'alignZ', 'layFlat'] as const

export function ModelPlacementActions({ project, ids, menu, onAction }: Props) {
  const { t } = useI18n()
  const models = modelPlacementFeatures(project, ids)
  if (!models) return null
  const locked = models.some((model) => model.locked)
  const buttons = ACTIONS.map((action) => (
    <button
      className={menu ? 'feature-context-menu__item' : 'feat-btn'}
      type="button"
      key={action}
      disabled={locked}
      onClick={() => onAction(ids, action)}
    >
      {t(`featureTree.modelPlacement.${action}`)}
    </button>
  ))
  return menu
    ? <><div className="feature-context-menu__separator" />{buttons}</>
    : <div className="properties-actions">{buttons}</div>
}
