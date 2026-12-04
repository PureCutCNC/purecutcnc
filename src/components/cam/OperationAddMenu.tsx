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

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useI18n } from '../../i18n/i18nContext'
import type { OperationKind } from '../../types/project'
import { OPERATION_DESCRIPTION_SEGMENT, operationDescriptions } from '../../types/operationDescriptions'
import type { camEn } from '../../i18n/locales/en/cam'
import { camT } from './camI18n'
import { Icon } from '../Icon'
import { DisclosureSection } from '../common/DisclosureSection'

/** camelCase segment used in cam.opDesc.<segment>.* catalog keys. */
const OP_DESC_SEG = OPERATION_DESCRIPTION_SEGMENT

interface OperationButton {
  kind: OperationKind
  label: string
  hint?: string
  /** Features "Select all" would select; empty when the affordance is unavailable. */
  selectAllFeatureIds?: string[]
  /**
   * Blocked by something the user can change that is not the selection (the
   * stock shape), so the row stays in the menu, disabled, with its reason
   * instead of collapsing into the selection's disclosure (#1112 K).
   */
  blockedInPlace?: boolean
}

interface OperationAddMenuProps {
  setupName?: string
  linkedOperation?: ReactNode
  operationButtons: OperationButton[]
  selectedNewOperationKind: OperationKind | null
  selectedNewOperationHint: string | null
  /**
   * #732: the one precondition an empty selection fails, rendered once above
   * the list. Every kind is invalid in that state, so its eleven per-kind
   * `cam.hint.empty.*` strings would otherwise be drawn eleven at a time.
   */
  emptySelectionHint?: string | null
  operationSupportsPass: (kind: OperationKind) => boolean
  onChooseOperation: (kind: OperationKind) => void
  onAddOperation: (kind: OperationKind, mode: 'rough' | 'finish' | 'pair') => void
  /** A1.3: arm a kind (on hover or tap-expand) so the canvas highlights its compatible features. */
  onHighlightOperation?: (kind: OperationKind | null) => void
  /** Replace the current selection (drives the hint row's "Select all" button). */
  onSelectFeatures?: (featureIds: string[]) => void
}

export function OperationAddMenu({
  setupName,
  linkedOperation,
  operationButtons,
  selectedNewOperationKind,
  selectedNewOperationHint,
  emptySelectionHint,
  operationSupportsPass,
  onChooseOperation,
  onAddOperation,
  onHighlightOperation,
  onSelectFeatures,
}: OperationAddMenuProps) {
  // Subscribe to locale changes: camT() reads the i18n store without
  // subscribing; this context read re-renders the menu on language switch.
  useI18n()
  // expandedOperationKind: which description card is open (one at a time).
  // selectedNewOperationKind (prop): which operation the user last attempted to add via the
  // + button for non-pass operations — separate from expansion state so the user can browse
  // descriptions without clearing the attempted-operation highlight.
  const [expandedOperationKind, setExpandedOperationKind] = useState<OperationKind | null>(null)
  // Which row the pointer is on (or was tap-armed on, for touch) — gates the
  // hint row's "Select all" button to the hovered operation only.
  const [hoveredOperationKind, setHoveredOperationKind] = useState<OperationKind | null>(null)
  const [imageErrors, setImageErrors] = useState<Set<OperationKind>>(new Set())
  const expandedRef = useRef<HTMLDivElement>(null)

  // Auto-scroll expanded card into view
  useEffect(() => {
    expandedRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }, [expandedOperationKind])

  // A1.3: clear the canvas highlight when the menu closes/unmounts.
  useEffect(() => () => onHighlightOperation?.(null), [onHighlightOperation])

  function handleOperationClick(kind: OperationKind) {
    onChooseOperation(kind)
  }

  function opDescKey(kind: OperationKind, slot: string): keyof typeof camEn {
    return `cam.opDesc.${OP_DESC_SEG[kind]}.${slot}` as keyof typeof camEn
  }

  // #732: `hint` is the validity signal — undefined means the current
  // selection can take this kind. Partition on it so usable operations come
  // first and the rest collapse into one labelled section instead of eleven
  // inline rejections. Order inside each partition is the untouched array
  // order, which carries the 2D-then-3D arrangement #398 relies on.
  //
  // A row blocked by the stock shape is not a selection failure, so it stays
  // in place, disabled with its own reason (decision 5: disable with the
  // reason what belongs here but is blocked by something the user can change).
  // Hiding it behind the disclosure makes "Needs a round bar" something the
  // user has to go looking for.
  const availableButtons = operationButtons.filter((button) => !button.hint)
  const inPlaceButtons = operationButtons.filter((button) => button.hint && button.blockedInPlace)
  const unavailableButtons = operationButtons.filter((button) => button.hint && !button.blockedInPlace)

  function renderOperationItem(button: OperationButton) {
    const isExpanded = expandedOperationKind === button.kind
    const description = operationDescriptions[button.kind]

    return (
      <div
        key={button.kind}
        className={`cam-operation-item ${isExpanded ? 'cam-operation-item--expanded' : ''}`}
        onMouseEnter={() => {
          setHoveredOperationKind(button.kind)
          onHighlightOperation?.(button.kind)
        }}
        onMouseLeave={() => {
          setHoveredOperationKind(null)
          onHighlightOperation?.(null)
        }}
      >
        {/* Operation row */}
        <div className="cam-operation-row">
          <button
            className={`cam-operation-label-btn ${isExpanded ? 'cam-operation-label-btn--expanded' : ''}`}
            type="button"
            title={button.hint ?? (isExpanded
              ? camT('cam.addMenu.collapseInfo', { label: button.label })
              : camT('cam.addMenu.expandInfo', { label: button.label }))}
            onClick={() => {
              // A1.5: arm the highlight on tap too, so touch users (no
              // hover) get the same compatible-feature highlight. Kept
              // armed on collapse — it matches hover (the pointer is
              // still on the row) and clears when the menu closes.
              setExpandedOperationKind(isExpanded ? null : button.kind)
              setHoveredOperationKind(button.kind)
              onHighlightOperation?.(button.kind)
            }}
          >
            <span className="cam-operation-label">{button.label}</span>
            <Icon id="chevron-down" size={12} />
          </button>

          {operationSupportsPass(button.kind) ? (
            <div className="cam-operation-pass-buttons">
              <button
                className="cam-subtab cam-subtab--compact"
                type="button"
                title={button.hint
                  ? camT('cam.addMenu.roughPassHint', { hint: button.hint })
                  : camT('cam.addMenu.roughPassTitle')}
                disabled={!!button.hint}
                onClick={() => onAddOperation(button.kind, 'rough')}
              >
                {camT('cam.addMenu.roughPass')}
              </button>
              <button
                className="cam-subtab cam-subtab--compact"
                type="button"
                title={button.hint
                  ? camT('cam.addMenu.finishPassHint', { hint: button.hint })
                  : camT('cam.addMenu.finishPassTitle')}
                disabled={!!button.hint}
                onClick={() => onAddOperation(button.kind, 'finish')}
              >
                {camT('cam.addMenu.finishPass')}
              </button>
              <button
                className="cam-subtab cam-subtab--compact"
                type="button"
                title={button.hint
                  ? camT('cam.addMenu.bothPassesHint', { hint: button.hint })
                  : camT('cam.addMenu.bothPassesTitle')}
                disabled={!!button.hint}
                onClick={() => onAddOperation(button.kind, 'pair')}
              >
                {camT('cam.addMenu.bothPasses')}
              </button>
            </div>
          ) : (
            <button
              className={`feat-btn ${selectedNewOperationKind === button.kind ? 'feat-btn--active' : ''}`}
              type="button"
              title={button.hint
                ? camT('cam.addMenu.addHint', { label: button.label, hint: button.hint })
                : camT('cam.addMenu.addLabel', { label: button.label })}
              disabled={!!button.hint}
              onClick={() => handleOperationClick(button.kind)}
            >
              {camT('cam.addMenu.add')}
            </button>
          )}
        </div>

        {/* A1.3: always-visible inline reason why this operation is
            unavailable, promoted from the button tooltip. */}
        {button.hint ? (
          <div className="cam-operation-hint" role="note">
            <span className="cam-operation-hint__text">{button.hint}</span>
            {hoveredOperationKind === button.kind
              && onSelectFeatures
              && (button.selectAllFeatureIds?.length ?? 0) > 0 ? (
              <button
                className="cam-subtab cam-subtab--compact cam-operation-hint__select-all"
                type="button"
                title={camT('cam.addMenu.selectAllHint', { label: button.label })}
                onClick={() => onSelectFeatures(button.selectAllFeatureIds ?? [])}
              >
                {camT('cam.addMenu.selectAll')}
              </button>
            ) : null}
          </div>
        ) : null}

        {/* Expanded card */}
        {isExpanded && description && (
          <div className="cam-operation-details" ref={expandedRef}>
            {description.exampleImageName ? <div className="cam-operation-details__image-container">
              {imageErrors.has(button.kind) ? (
                <div className="cam-operation-details__image-fallback">
                  {camT('cam.addMenu.missingImage')}<br />
                  <code>public/operation-examples/{description.exampleImageName}</code>
                </div>
              ) : (
                <img
                  src={`${import.meta.env.BASE_URL}operation-examples/${description.exampleImageName}`}
                  alt={camT('cam.addMenu.exampleImage', { title: camT(opDescKey(button.kind, 'title')) })}
                  className="cam-operation-details__image"
                  onError={() => setImageErrors((prev) => new Set(prev).add(button.kind))}
                />
              )}
            </div> : null}

            <p className="cam-operation-details__description">
              {camT(opDescKey(button.kind, 'fullDescription'))}
            </p>

            {description.keyPoints.length > 0 && (
              <div className="cam-operation-details__keypoints">
                <span className="cam-operation-details__keypoints-label">
                  {camT('cam.addMenu.keyPoints')}
                </span>
                <ul className="cam-operation-details__keypoints-list">
                  {description.keyPoints.map((_point, index) => (
                    <li key={index} className="cam-operation-details__keypoint">
                      {camT(opDescKey(button.kind, `keyPoint.${index}`))}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="cam-add-menu cam-add-menu--vertical">
      <div className="cam-add-menu__section">
        {setupName ? <p>{camT('cam.setup.addTo', { name: setupName })}</p> : null}
        <span className="cam-add-menu__label">{camT('cam.addMenu.operation')}</span>

        {/* #732: an empty selection is one precondition, not eleven separate
            failures — say it once, above the (then fully collapsed) list. */}
        {emptySelectionHint ? (
          <div className="cam-operation-hint cam-operation-hint--precondition" role="note">
            <span className="cam-operation-hint__text">{emptySelectionHint}</span>
          </div>
        ) : null}

        {linkedOperation}
        {availableButtons.length > 0 ? (
          <div className="cam-operations-list">
            {availableButtons.map((button) => renderOperationItem(button))}
          </div>
        ) : null}

        {/* Disabled in place, with the reason: the stock shape blocks these,
            not the selection, so they are not part of the disclosure below.
            The wrapper keeps them out of the "available for this selection"
            partition that tests and the disclosure count read. */}
        {inPlaceButtons.length > 0 ? (
          <div className="cam-add-menu__blocked">
            <div className="cam-operations-list">
              {inPlaceButtons.map((button) => renderOperationItem(button))}
            </div>
          </div>
        ) : null}

        {unavailableButtons.length > 0 ? (
          <DisclosureSection
            className="cam-add-menu__unavailable"
            title={camT('cam.addMenu.unavailable', { count: unavailableButtons.length })}
          >
            <div className="cam-operations-list">
              {unavailableButtons.map((button) => renderOperationItem(button))}
            </div>
          </DisclosureSection>
        ) : null}
      </div>

      {selectedNewOperationHint ? (
        <div className="cam-field-message" role="status">
          {selectedNewOperationHint}
        </div>
      ) : null}
    </div>
  )
}
