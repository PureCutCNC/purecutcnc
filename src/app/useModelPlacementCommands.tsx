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

import { useCallback, useState } from 'react'
import { useI18n } from '../i18n/i18nContext'
import { isFaceEditInProgress } from '../store/helpers/activeFace'
import { modelPlacementFeatures, type ModelPlacementAction, type ModelPlacementResult } from '../store/helpers/modelPlacement'
import { useProjectStore } from '../store/projectStore'
import type { Project } from '../types/project'

export interface ModelLayFlatRequest {
  source: Project
  ids: readonly string[]
  mode: 'layFlat' | 'alignZ'
}

export function useModelPlacementCommands(
  project: Project,
  setCenterTab: (tab: 'sketch' | 'preview3d') => void,
  closeContextMenu: () => void,
) {
  const { t } = useI18n()
  const [layFlat, setLayFlat] = useState<ModelLayFlatRequest | null>(null)
  const [notice, setNotice] = useState<{ project: Project; result: Exclude<ModelPlacementResult, 'fits'> } | null>(null)

  const cancelLayFlat = useCallback(() => setLayFlat(null), [])

  function run(ids: readonly string[], action: ModelPlacementAction) {
    const state = useProjectStore.getState()
    setNotice(null)
    closeContextMenu()
    if (action === 'layFlat' || action === 'alignZ') {
      const models = modelPlacementFeatures(state.project, ids)
      if (!models?.some((model) => model.visible) || models.some((model) => model.locked) || isFaceEditInProgress(state)) {
        setNotice({ project: state.project, result: 'unavailable' })
        return
      }
      setLayFlat({ source: state.project, ids: [...ids], mode: action })
      setCenterTab('preview3d')
      return
    }

    setLayFlat(null)
    const result = state.startModelPlacement(ids, action)
    if (result !== 'unavailable' && action !== 'centerZ') setCenterTab('sketch')
    if (result !== 'fits') setNotice({ result, project: useProjectStore.getState().project })
  }

  return {
    run,
    request: layFlat?.source === project ? layFlat : null,
    cancelLayFlat,
    notice: notice?.project === project
      ? <span className="properties-warning" role="status">{t(`featureTree.modelPlacement.${notice.result}`)}</span>
      : null,
  }
}
