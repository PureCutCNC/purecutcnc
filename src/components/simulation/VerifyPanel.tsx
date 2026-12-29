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

/**
 * The Verify mode's panel (issue #1269): the comparison selector, the Run
 * button, the run's state (idle, running, stale, failed) and the results list
 * grouped by operation. Selecting a finding hands it to the viewport, which
 * frames and highlights it. Every operation the run covered is listed, an
 * unverified one with its reasons.
 *
 * It is a movable page-level panel like the canvas workflow panels
 * (`CanvasWorkflowPanel` + `useCanvasWorkflowPanel`): drag it by its header,
 * close it to leave Verify mode.
 */

import { toolpathWarningText } from '../../i18n/warningText'
import type { VerifyModel } from '../../app/verify/useVerifyModel'
import { useState, type RefObject } from 'react'
import { comparisonUsesModel, VERIFY_COMPARISONS } from '../../app/verify/verifyRequest'
import { defaultModelVerticalTolerance } from '../../engine/simulation/modelDeviation'
import {
  isDeviationFindingKind,
  type VerifyFinding,
  type VerifyFindingKind,
  type VerifyOperationReport,
  type VerifyRunResult,
} from '../../app/verify/verifyRun'
import { VerifyCutterContact } from './VerifyCutterContact'
import { useI18n } from '../../i18n/i18nContext'
import type { Units } from '../../utils/units'
import { CanvasWorkflowCancel } from '../canvas/CanvasWorkflowAction'
import { CanvasWorkflowPanel } from '../canvas/CanvasWorkflowPanel'
import { useCanvasWorkflowPanel } from '../canvas/useCanvasWorkflowPanel'
import {
  VERIFY_COMPARISON_KEYS,
  VERIFY_KIND_KEYS,
  VERIFY_VERDICT_KEYS,
  verifyFindingText,
  verifyReasonText,
} from './verifyText'

/** CSS colours of each finding kind and of an unverified operation's cells. */
export type VerifyKindColours = Record<VerifyFindingKind | 'unverified', string>

interface VerifyPanelProps {
  verify: VerifyModel
  units: Units
  /** The setup being verified and the operation the run is cumulative up to. */
  setupName: string
  uptoOperationName: string | null
  colours: VerifyKindColours
  selectedFindingId: string | null
  onSelectFinding: (finding: VerifyFinding) => void
  /** The simulation viewport: the panel opens at its top-left corner and returns focus to it on close. */
  containerRef: RefObject<HTMLElement | null>
  /** The viewport's toolbar; the panel opens below it. */
  toolbarRef: RefObject<HTMLElement | null>
  /** Leave Verify mode. */
  onClose: () => void
}

/** The panel holds no canvas state to clear. */
function noTransientState(): void {}

const LEGEND_KINDS: ReadonlyArray<VerifyFindingKind | 'unverified'> = ['gouge', 'intendedLeftover', 'unintendedLeftover', 'heavyCut', 'tipRubbing', 'unverified']
const MARKER_KINDS: ReadonlyArray<VerifyFindingKind | 'unverified'> = ['missingCut', 'extraCut', 'feed', 'unverified']
const STOCK_KINDS: ReadonlyArray<VerifyFindingKind | 'unverified'> = ['extraRemoval', 'exportedLeftover', ...MARKER_KINDS]

/**
 * The run's one-line result. A model comparison judges the stock after the
 * selected operation, so it says that; Internal ↔ Exported counts verdicts,
 * one per operation's program.
 */
function summaryText(t: ReturnType<typeof useI18n>['t'], result: VerifyRunResult): string {
  if (comparisonUsesModel(result.request.comparison)) {
    const selected = result.operations[result.operations.length - 1]
    if (!selected) return ''
    if (selected.verdict === 'unverified') return t('verify.summaryAfter.unverified', { operation: selected.name })
    const count = selected.findings.filter((finding) => isDeviationFindingKind(finding.kind)).length
    return count > 0
      ? t('verify.summaryAfter.deviations', { operation: selected.name, count })
      : t('verify.summaryAfter.clean', { operation: selected.name })
  }
  const counts = { verified: 0, deviation: 0, unverified: 0 }
  for (const operation of result.operations) if (operation.verdict !== 'included') counts[operation.verdict] += 1
  return t('verify.summary', counts)
}

export function VerifyPanel({ verify, units, setupName, uptoOperationName, colours, selectedFindingId, onSelectFinding, containerRef, toolbarRef, onClose }: VerifyPanelProps) {
  const { t } = useI18n()
  const panel = useCanvasWorkflowPanel({
    open: true,
    phaseKey: null,
    containerRef,
    canvasRef: containerRef,
    clearTransientCanvasState: noTransientState,
    focusCanvasOnOpen: false,
    pageLevel: true,
    openBelowRef: toolbarRef,
  })
  const { result, status, progress, staleness, comparison } = verify
  const running = status === 'running'
  const shownComparison = result?.request.comparison ?? comparison
  const defaultTolerance = defaultModelVerticalTolerance(units)
  // The text being typed; null shows the tolerance in effect.
  const [toleranceDraft, setToleranceDraft] = useState<string | null>(null)

  function commitTolerance(text: string): void {
    setToleranceDraft(null)
    const value = Number(text)
    if (text.trim() === '' || !Number.isFinite(value) || value <= 0) return
    verify.setTolerance(value === defaultTolerance ? null : value)
  }

  /** Who last cut where a model finding is, when that is not the operation it is listed under. */
  function findingCulprit(finding: VerifyFinding, listedUnder: string): string | null {
    if (finding.area === null || finding.operationId === listedUnder) return null
    if (finding.operationId === null) return t('verify.findingByNone')
    const name = result?.operations.find((entry) => entry.operationId === finding.operationId)?.name ?? finding.operationId
    return t('verify.findingBy', { operation: name })
  }

  function findingRow(finding: VerifyFinding, listedUnder: string) {
    const selected = finding.id === selectedFindingId
    const culprit = findingCulprit(finding, listedUnder)
    return (
      <li key={finding.id}>
        <button
          type="button"
          className={`verify-panel__finding${selected ? ' verify-panel__finding--selected' : ''}`}
          data-verify-finding={finding.kind}
          data-verify-tier={finding.tier ?? (isDeviationFindingKind(finding.kind) ? 'deviation' : 'advice')}
          aria-pressed={selected}
          title={t('verify.findingFocus')}
          onClick={() => onSelectFinding(finding)}
        >
          <span className="verify-panel__swatch" style={{ background: colours[finding.kind] }} aria-hidden="true" />
          <span className="verify-panel__finding-kind">
            {t(VERIFY_KIND_KEYS[finding.kind])}
            {culprit && <span className="verify-panel__finding-by" data-verify-culprit={finding.operationId ?? ''}>{culprit}</span>}
          </span>
          <span className="verify-panel__finding-detail">{verifyFindingText(t, finding, units)}</span>
          {finding.kind === 'tipRubbing' && (
            <span className="verify-panel__finding-note">{t('verify.findingTipRubbingAdvice')}</span>
          )}
          {finding.kind === 'heavyCut' && (
            <span className="verify-panel__finding-note">{t('verify.findingHeavyCutAdvice')}</span>
          )}
        </button>
      </li>
    )
  }

  function operationGroup(operation: VerifyOperationReport) {
    const more = operation.deviationCount - operation.findings.length
    return (
      <li key={operation.operationId} className="verify-panel__operation" data-verify-operation={operation.operationId} data-verify-verdict={operation.verdict}>
        <div className="verify-panel__operation-head">
          <span className="verify-panel__operation-name">{operation.name}</span>
          <span className={`verify-panel__verdict verify-panel__verdict--${operation.verdict}`}>{t(VERIFY_VERDICT_KEYS[operation.verdict])}</span>
        </div>
        {operation.reasons.length > 0 && (
          <ul className="verify-panel__reasons">
            {operation.reasons.map((reason, index) => <li key={`${reason.code}:${index}`}>{verifyReasonText(t, reason)}</li>)}
          </ul>
        )}
        {operation.findings.length > 0 ? (
          <ul className="verify-panel__findings">{operation.findings.map((finding) => findingRow(finding, operation.operationId))}</ul>
        ) : operation.verdict !== 'unverified' ? (
          <p className="verify-panel__empty">{t('verify.noFindings')}</p>
        ) : null}
        {more > 0 && <p className="verify-panel__empty">{t('verify.moreDeviations', { count: more })}</p>}
        {operation.heavyCutUnjudged && (
          <p className="verify-panel__empty" data-verify-heavy-cut-unjudged="">{t('verify.heavyCutUnjudged')}</p>
        )}
        {operation.cutterContact && (
          <VerifyCutterContact
            telemetry={operation.cutterContact}
            tipRubbingColour={colours.tipRubbing}
            units={units}
          />
        )}
      </li>
    )
  }

  const summary = result && result.status === 'verified' ? summaryText(t, result) : null
  const legend = result?.stockComparison === 'compared' ? STOCK_KINDS
    : shownComparison === 'internalExported' ? MARKER_KINDS : LEGEND_KINDS
  const hint = verify.profileStockComparison ? 'verify.comparisonHint.profileStock' : VERIFY_COMPARISON_KEYS[comparison].hint
  const toleranceHint = verify.profileStockComparison ? 'verify.stockToleranceHint' : 'verify.toleranceHint'

  return (
    <CanvasWorkflowPanel
      title={t('verify.panelLabel')}
      step={uptoOperationName !== null
        ? t('verify.scopeUpto', { operation: uptoOperationName })
        : t('verify.scopeAll', { setup: setupName })}
      position={panel.position}
      panelRef={panel.panelRef}
      handleProps={panel.handleProps}
      actionRowProps={panel.actionRowProps}
      className="canvas-workflow-panel--verify"
      pageLevel
      actions={<CanvasWorkflowCancel label={t('dialogs.common.close')} onClick={onClose} />}
    >
    <section className="verify-panel" aria-label={t('verify.panelLabel')} data-verify-status={status} data-verify-stale={staleness ?? undefined}>
      <label className="verify-panel__field">
        <span className="verify-panel__label">{t('verify.comparisonLabel')}</span>
        <select
          className="verify-panel__select"
          value={comparison}
          disabled={running}
          onChange={(event) => verify.setComparison(event.target.value as typeof comparison)}
        >
          {VERIFY_COMPARISONS.map((entry) => (
            <option key={entry} value={entry}>{t(VERIFY_COMPARISON_KEYS[entry].label)}</option>
          ))}
        </select>
      </label>
      <p className="verify-panel__hint">{t(hint)}</p>
      {(comparisonUsesModel(comparison) || verify.profileStockComparison) && (
        <label className="verify-panel__field" title={t(toleranceHint)}>
          <span className="verify-panel__label">{t('verify.toleranceLabel', { unit: units === 'inch' ? 'in' : 'mm' })}</span>
          <input
            className="verify-panel__tolerance"
            type="number"
            inputMode="decimal"
            min={0}
            step={units === 'inch' ? 0.0005 : 0.01}
            value={toleranceDraft ?? String(verify.tolerance ?? defaultTolerance)}
            disabled={running}
            onChange={(event) => setToleranceDraft(event.target.value)}
            onBlur={(event) => commitTolerance(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') commitTolerance(event.currentTarget.value) }}
          />
        </label>
      )}
      <div className="verify-panel__actions">
        {running ? (
          <>
            <span className="verify-panel__progress" role="status">
              {t('verify.running', { done: progress?.done ?? 0, total: progress?.total ?? 0 })}
            </span>
            <button type="button" className="verify-panel__button" onClick={verify.cancel}>{t('verify.cancel')}</button>
          </>
        ) : (
          <button type="button" className="verify-panel__button verify-panel__button--primary" onClick={verify.run}>
            {t('verify.run')}
          </button>
        )}
      </div>
      {status === 'failed' && <p className="verify-panel__notice verify-panel__notice--error" role="alert">{t('verify.failed')}</p>}
      {!result && status !== 'running' && status !== 'failed' && staleness !== 'projectEdited' && <p className="verify-panel__hint">{t('verify.idle')}</p>}
      {staleness === 'projectEdited' && status !== 'running' && (
        <p className="verify-panel__notice" role="status">{t('verify.stale.projectEdited')}</p>
      )}
      {result && staleness === 'requestChanged' && (
        <p className="verify-panel__notice" role="status">{t('verify.stale.requestChanged')}</p>
      )}
      {result && (
        <div className="verify-panel__results" aria-label={t('verify.resultsLabel')} data-verify-result={result.status}>
          <p className="verify-panel__comparison">{t(VERIFY_COMPARISON_KEYS[result.request.comparison].label)}</p>
          {result.reason && (
            <p className="verify-panel__notice">{t('verify.runUnverified', { reason: verifyReasonText(t, result.reason) })}</p>
          )}
          {summary && <p className="verify-panel__summary">{summary}</p>}
          {result.supportWarnings?.map((warning, i) => (
            <p className="verify-panel__notice" role="status" key={i}>{toolpathWarningText(warning)}</p>
          ))}
          {result.stockComparison === 'unavailable' && (
            <p className="verify-panel__notice" role="status">{t('verify.stockUnavailable')}</p>
          )}
          <ul className="verify-panel__legend" aria-label={t('verify.legendLabel')}>
            {legend.map((kind) => (
              <li key={kind}>
                <span className="verify-panel__swatch" style={{ background: colours[kind] }} aria-hidden="true" />
                {t(VERIFY_KIND_KEYS[kind])}
              </li>
            ))}
          </ul>
          <ul className="verify-panel__operations">
            {result.operations.map(operationGroup)}
            {result.unattributed.length > 0 && (
              <li className="verify-panel__operation" data-verify-operation="">
                <div className="verify-panel__operation-head">
                  <span className="verify-panel__operation-name">{t('verify.unattributed')}</span>
                </div>
                <ul className="verify-panel__findings">{result.unattributed.map((finding) => findingRow(finding, ''))}</ul>
              </li>
            )}
          </ul>
        </div>
      )}
    </section>
    </CanvasWorkflowPanel>
  )
}
