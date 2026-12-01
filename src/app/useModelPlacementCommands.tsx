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

import { useCallback, useRef, useState } from 'react'
import { ModelPlacementEditor } from '../components/feature-tree/ModelPlacementEditor'
import { useI18n } from '../i18n/i18nContext'
import { activeFace, isFaceEditInProgress } from '../store/helpers/activeFace'
import { modelPlacementFeatures, type ModelPlacementAction, type ModelPlacementResult } from '../store/helpers/modelPlacement'
import { useProjectStore } from '../store/projectStore'
import type { Project } from '../types/project'

export interface ModelLayFlatRequest {
  source: Project
  ids: readonly string[]
  mode: 'layFlat' | 'alignZ'
}

export interface ModelRotateRequest {
  source: Project
  ids: readonly string[]
  mode: 'rotate'
}

export interface ModelLiftRequest {
  source: Project
  ids: readonly string[]
  mode: 'lift'
}

export type ModelPlacement3DRequest = ModelLayFlatRequest | ModelRotateRequest | ModelLiftRequest
export type ModelPlacementCommand = ModelPlacementAction | 'rotate' | 'lift'

type EditorTool =
  | { kind: 'position' | 'align'; session: number }
  | { kind: '3d'; request: ModelPlacement3DRequest }

interface PlacementEditor {
  ids: readonly string[]
  orientationId?: string
  projectKey: ReturnType<typeof useProjectStore.getState>['projectKey']
  face: ReturnType<typeof activeFace>
  launcher: HTMLButtonElement
  tool?: EditorTool
}

export function useModelPlacementCommands(
  project: Project,
  projectKey: ReturnType<typeof useProjectStore.getState>['projectKey'],
  setCenterTab: (tab: 'sketch' | 'preview3d') => void,
  closeContextMenu: () => void,
) {
  const { t } = useI18n()
  const workspaceRef = useRef<HTMLDivElement>(null)
  const [layFlat, setLayFlat] = useState<ModelPlacement3DRequest | null>(null)
  const [editor, setEditor] = useState<PlacementEditor | null>(null)
  const [notice, setNotice] = useState<{ project: Project; result: Exclude<ModelPlacementResult, 'fits'> | 'layOverhang' } | null>(null)
  const moveSession = useProjectStore((state) => state.pendingMove?.session)
  const alignSession = useProjectStore((state) => state.pendingTransform?.session)
  const currentEditor = editor?.projectKey === projectKey && editor.face === activeFace(project)
    && editor.ids.every((id) => project.features.some((row) => row.id === id))
    ? editor : null
  const request = layFlat?.source === project ? layFlat : null
  const tool = currentEditor?.tool
  const sketchToolActive = !!tool && (
    (tool.kind === 'position' && tool.session === moveSession) || (tool.kind === 'align' && tool.session === alignSession)
  )
  const previewToolActive = tool?.kind === '3d' && tool.request === request

  const cancelLayFlat = useCallback(() => setLayFlat(null), [])

  const onWorkspaceViewChange = useCallback((tab: 'sketch' | 'preview3d' | 'simulation') => {
    if (tab !== 'preview3d') cancelLayFlat()
    if (tab === 'sketch') return
    const state = useProjectStore.getState()
    if (tool?.kind === 'position' && state.pendingMove?.session === tool.session) state.cancelPendingMove()
    if (tool?.kind === 'align' && state.pendingTransform?.session === tool.session) state.cancelPendingTransform()
  }, [cancelLayFlat, tool])

  function openEditor(ids: readonly string[], launcher: HTMLButtonElement, orientationId?: string) {
    const state = useProjectStore.getState()
    if (isFaceEditInProgress(state)) {
      setNotice({ project: state.project, result: 'unavailable' })
      return
    }
    cancelLayFlat()
    setNotice(null)
    setEditor({ ids, orientationId, launcher, projectKey, face: activeFace(project) })
  }

  function closeEditor() {
    setEditor(null)
    setNotice(null)
    if (!currentEditor) return
    const { launcher } = currentEditor
    const target = launcher.dataset.modelPlacementTarget
    requestAnimationFrame(() => {
      // The expanded tablet Properties panel can remount its launcher.
      const button = launcher.isConnected ? launcher : [...document.querySelectorAll<HTMLButtonElement>('[data-model-placement-target]')]
        .find((candidate) => candidate.dataset.modelPlacementTarget === target && candidate.getClientRects().length > 0)
      button?.focus({ preventScroll: true })
    })
  }

  function closePoseTool(overhang?: boolean) {
    cancelLayFlat()
    if (overhang) setNotice({ project: useProjectStore.getState().project, result: 'layOverhang' })
  }

  function run(ids: readonly string[], action: ModelPlacementCommand, fromEditor = false) {
    const state = useProjectStore.getState()
    setNotice(null)
    closeContextMenu()
    if (!fromEditor) setEditor(null)
    if (action === 'layFlat' || action === 'alignZ' || action === 'rotate' || action === 'lift') {
      const models = modelPlacementFeatures(state.project, ids)
      const available = action === 'lift' ? models?.length === 1 : models?.some((model) => model.visible)
      if (!available || models?.some((model) => model.locked) || isFaceEditInProgress(state)) {
        setNotice({ project: state.project, result: 'unavailable' })
        return
      }
      const next: ModelPlacement3DRequest = { source: state.project, ids: [...ids], mode: action }
      setLayFlat(next)
      if (fromEditor) setEditor((previous) => previous && { ...previous, tool: { kind: '3d', request: next } })
      setCenterTab('preview3d')
      return
    }

    if (fromEditor && isFaceEditInProgress(state)) {
      setNotice({ project: state.project, result: 'unavailable' })
      return
    }
    setLayFlat(null)
    const result = state.startModelPlacement(ids, action)
    const updated = useProjectStore.getState()
    if (result !== 'unavailable') {
      if (action === 'position' || action === 'align') {
        const session = action === 'position' ? updated.pendingMove?.session : updated.pendingTransform?.session
        if (fromEditor && session !== undefined) {
          setEditor((previous) => previous && { ...previous, tool: { kind: action, session } })
        }
        setCenterTab('sketch')
      } else if (action === 'center' && !fromEditor) {
        setCenterTab('sketch')
      }
    }
    if (result !== 'fits') setNotice({ result, project: updated.project })
  }

  const visibleNotice = notice?.project === project
    ? <span className="properties-warning" role="status">{t(`featureTree.modelPlacement.${notice.result}`)}</span>
    : null

  const workspaceOverlay = currentEditor && (
    <ModelPlacementEditor
      project={project}
      show={!sketchToolActive && !previewToolActive}
      returnTo={tool?.kind === '3d' ? tool.request.mode : tool?.kind}
      ids={currentEditor.ids}
      orientationId={currentEditor.orientationId}
      workspaceRef={workspaceRef}
      notice={visibleNotice}
      onSelect={(action) => run(currentEditor.ids, action, true)}
      onClose={closeEditor}
    />
  )

  return {
    run,
    onWorkspaceViewChange,
    openEditor,
    sketchBack: sketchToolActive,
    workspaceProps: { workspaceRef, workspaceOverlay, workspaceDialogActive: !!currentEditor || !!request },
    previewProps: { layFlatRequest: request, onLayFlatClose: cancelLayFlat, onModelPoseClose: closePoseTool, modelPlacementBack: previewToolActive },
    notice: currentEditor ? null : visibleNotice,
  }
}
