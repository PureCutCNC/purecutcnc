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

import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useWindowEvent } from '../../hooks/useEventListener'
import { useI18n } from '../../i18n/i18nContext'
import { faceAngles } from '../../store/helpers/activeFace'
import { modelPlacementFeatures, modelPlacementOverhang, type ModelPlacementAction } from '../../store/helpers/modelPlacement'
import { resolveFeatureInstance } from '../../store/helpers/resolveFeatures'
import { formatLength, parseLengthInput } from '../../utils/units'
import { IDENTITY_MATRIX, type Project } from '../../types/project'
import { CanvasWorkflowBack, CanvasWorkflowCancel } from '../canvas/CanvasWorkflowAction'
import { CanvasWorkflowPanel } from '../canvas/CanvasWorkflowPanel'
import { useCanvasWorkflowPanel } from '../canvas/useCanvasWorkflowPanel'
import { Icon } from '../Icon'
import { liftImportedModel, modelLiftPlacement } from '../project/importedModelArtifacts'
import { ModelOrientationSection } from './ModelOrientationSection'

const POSITION_ACTIONS = ['center', 'centerZ', 'position'] as const
const ORIENTATION_ACTIONS = ['align', 'alignZ', 'layFlat'] as const
const ICONS: Record<ModelPlacementAction, string> = {
  center: 'snap-center',
  centerZ: 'align-center-vertical',
  position: 'move',
  align: 'dim-horizontal',
  alignZ: 'dim-aligned',
  layFlat: 'align-bottom',
}

interface Props {
  project: Project
  ids: readonly string[]
  orientationId?: string
  workspaceRef: RefObject<HTMLDivElement | null>
  show: boolean
  returnTo?: ModelPlacementAction | 'rotate'
  notice: ReactNode
  onSelect: (action: ModelPlacementAction | 'rotate') => void
  onClose: () => void
}

export function ModelPlacementEditor({ project, ids, orientationId, workspaceRef, show, returnTo, notice, onSelect, onClose }: Props) {
  const { t } = useI18n()
  const [rotating, setRotating] = useState(false)
  const [returnFromRotation, setReturnFromRotation] = useState(false)
  const panel = useCanvasWorkflowPanel({
    open: show, phaseKey: null, containerRef: workspaceRef, focusCanvasOnOpen: false, pageLevel: true,
  })
  const models = modelPlacementFeatures(project, ids)
  const feature = orientationId && resolveFeatureInstance(project, orientationId)
  const manual = feature && feature.stl?.meshAssetId && !feature.locked ? feature : null
  const canPlace = !!models?.length && models.every((model) => !model.locked)
  const visible = models?.some((model) => model.visible)
  const modelName = ids.length === 1 ? project.features.find((row) => row.id === ids[0])?.name : undefined
  const showRotation = !!manual && rotating
  const title = t(showRotation ? 'featureTree.modelPlacement.rotate' : 'featureTree.modelPlacement.title')

  useEffect(() => {
    if (!show) return
    // The sketch tool may still have one scheduled canvas-focus frame as it
    // closes. Give focus to this panel after that frame has run.
    let focusFrame = 0
    const frame = requestAnimationFrame(() => {
      focusFrame = requestAnimationFrame(() => {
        const root = panel.panelRef.current
        const returning = showRotation ? undefined : returnFromRotation ? 'rotate' : returnTo
        const option = returning && root?.querySelector<HTMLElement>(`[data-placement-option="${returning}"]:not(:disabled)`)
        const first = root?.querySelector<HTMLElement>('.canvas-workflow-panel__body :is(button, input):not(:disabled)')
        const destination = option || first
        destination?.focus({ preventScroll: true })
      })
    })
    return () => {
      cancelAnimationFrame(frame)
      cancelAnimationFrame(focusFrame)
    }
  }, [panel.panelRef, returnFromRotation, returnTo, show, showRotation])

  function back() {
    setRotating(false)
    setReturnFromRotation(true)
  }

  useWindowEvent('keydown', (event) => {
    if (!show || event.key !== 'Escape' || event.defaultPrevented) return
    event.preventDefault()
    if (showRotation) back()
    else onClose()
  })

  function action(action: ModelPlacementAction) {
    return (
      <PlacementOption
        key={action}
        option={action}
        icon={ICONS[action]}
        label={t(`featureTree.modelPlacement.${action}`)}
        description={t(`featureTree.modelPlacement.${action}Description`)}
        disabled={(action === 'alignZ' || action === 'layFlat') && !visible}
        onClick={() => {
          setReturnFromRotation(false)
          onSelect(action)
        }}
      />
    )
  }

  if (!show) return null

  return (
    <CanvasWorkflowPanel
      className="canvas-workflow-panel--edit canvas-workflow-panel--model-placement"
      title={title}
      step={modelName}
      position={panel.position}
      panelRef={panel.panelRef}
      handleProps={panel.handleProps}
      actionRowProps={panel.actionRowProps}
      pageLevel
      dialogAria={{ label: title, modal: false }}
      actions={showRotation
        ? <CanvasWorkflowBack label={t('featureTree.modelPlacement.back')} onClick={back} />
        : <CanvasWorkflowCancel label={t('dialogs.common.close')} onClick={onClose} />}
    >
      {showRotation && manual ? (
        <ModelOrientationSection
          key={manual.id}
          face={faceAngles(project)}
          featureId={manual.id}
          orientation={manual.stl?.orientation}
          linkedInstanceCount={project.features.filter((row) => row.definitionId === manual.definitionId).length}
        />
      ) : (
        <>
          {(canPlace || manual) && (
            <section className="model-placement-section">
              <h3>{t('featureTree.modelPlacement.positionHeading')}</h3>
              {canPlace && <div className="model-placement-options">{POSITION_ACTIONS.map(action)}</div>}
              {manual && <ModelLift key={manual.id} feature={manual} project={project} hasNotice={notice !== null} />}
            </section>
          )}
          {(canPlace || manual) && (
            <section className="model-placement-section">
              <h3>{t('featureTree.modelPlacement.orientHeading')}</h3>
              <div className="model-placement-options">
                {(canPlace || manual) && (
                  <PlacementOption
                    option="rotate"
                    icon="rotate"
                    label={t(canPlace ? 'featureTree.modelPlacement.stockRotate' : 'featureTree.modelPlacement.rotate')}
                    description={t(canPlace ? 'featureTree.modelPlacement.stockRotateDescription' : 'featureTree.modelPlacement.rotateDescription')}
                    disabled={canPlace && !visible}
                    onClick={() => {
                      setReturnFromRotation(false)
                      if (canPlace) onSelect('rotate')
                      else setRotating(true)
                    }}
                  />
                )}
                {canPlace && ORIENTATION_ACTIONS.map(action)}
              </div>
            </section>
          )}
          {notice}
        </>
      )}
    </CanvasWorkflowPanel>
  )
}

function PlacementOption({ option, icon, label, description, disabled, onClick }: {
  option: ModelPlacementAction | 'rotate'
  icon: string
  label: string
  description: string
  disabled?: boolean
  onClick: () => void
}) {
  const descriptionId = useId()
  return (
    <button
      className="canvas-workflow-panel__tool model-placement-option"
      type="button"
      data-placement-option={option}
      aria-label={label}
      aria-describedby={descriptionId}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon id={icon} size={18} />
      <span>
        <strong>{label}</strong>
        <span id={descriptionId}>{description}</span>
      </span>
    </button>
  )
}

function ModelLift({ feature, project, hasNotice }: {
  feature: NonNullable<ReturnType<typeof resolveFeatureInstance>>
  project: Project
  hasNotice: boolean
}) {
  const { t } = useI18n()
  const units = project.meta.units
  const { bottom, height, signed } = modelLiftPlacement(project, feature)
  const dragging = useRef(false)
  const [draft, setDraft] = useState<number | null>(null)
  const value = draft ?? bottom
  const displayed = formatLength(value, units)
  const unitLabel = units === 'inch' ? 'in' : 'mm'
  const step = units === 'inch' ? 0.01 : 0.1
  const stockTop = project.stock.thickness
  const tolerance = 1e-7 * Math.max(1, stockTop, height, Math.abs(value))
  const overhangXY = useMemo(() => signed && modelPlacementOverhang(project, [feature], IDENTITY_MATRIX),
    [project, feature, signed])
  const overhang = signed && !hasNotice && (
    overhangXY || value < -tolerance || value + height > stockTop + tolerance
  )

  function cancelDrag() {
    dragging.current = false
    setDraft(null)
  }

  return (
    <div className="model-placement-fields">
      <label className="properties-field">
        <span>{t('featureTree.properties.model.lift')}</span>
        <input
          key={displayed}
          type="text"
          inputMode="decimal"
          defaultValue={displayed}
          spellCheck={false}
          data-numeric-entry="true"
          title={t(signed ? 'featureTree.properties.model.liftStockTooltip' : 'featureTree.properties.model.liftTooltip')}
          onBlur={(event) => {
            const raw = event.currentTarget
            const value = parseLengthInput(raw.value, units)
            if (value === null || (!signed && value < 0) || value === bottom) {
              raw.value = displayed
            } else {
              liftImportedModel(feature.id, value)
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur()
            if (event.key === 'Escape') {
              event.stopPropagation()
              event.currentTarget.value = displayed
              event.currentTarget.blur()
            }
          }}
        />
      </label>
      {signed && (
        <input
          className="model-placement-lift-slider"
          type="range"
          min={Math.floor(Math.min(-height, bottom) / step) * step}
          max={Math.ceil(Math.max(stockTop, bottom) / step) * step}
          step={step}
          value={value}
          aria-label={t('featureTree.properties.model.lift')}
          aria-valuetext={`${displayed} ${unitLabel}`}
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId)
            dragging.current = true
          }}
          onChange={(event) => {
            const next = event.currentTarget.valueAsNumber
            if (dragging.current) setDraft(next)
            else liftImportedModel(feature.id, next)
          }}
          onPointerUp={() => {
            if (!dragging.current) return
            cancelDrag()
            if (draft !== null) liftImportedModel(feature.id, draft)
          }}
          onPointerCancel={cancelDrag}
          onLostPointerCapture={cancelDrag}
        />
      )}
      {overhang && <span className="properties-warning" role="status">{t('featureTree.modelPlacement.layOverhang')}</span>}
      <div className="properties-model-hint">
        {t('featureTree.properties.model.heightHint', {
          height: `${formatLength(height, units)} ${unitLabel}`,
        })}
      </div>
    </div>
  )
}
