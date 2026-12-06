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

import { useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ChangeEvent } from 'react'
import {
  importCrv3dProjects,
  inspectCrv3dFile,
  VectricImportError,
  type Crv3dInspection,
  type Crv3dSheetSummary,
  type ImportGeometryMode,
  type MultiSheetImportMode,
  type ReliefImportMode,
} from '../../import'
import { useI18n } from '../../i18n/i18nContext'
import type { MessageParams } from '../../i18n/catalog'
import { dialogsEn } from '../../i18n/locales/en/dialogs'
import { platform } from '../../platform'
import { OPEN_VECTRIC_PROJECT_EVENT, type OpenVectricProjectDetail } from '../../platform/vectricOpenEvent'
import { useProjectStore } from '../../store/projectStore'
import { convertLength, type Units } from '../../utils/units'
import { useRestoreCanvasFocus } from '../../utils/useRestoreCanvasFocus'
import { vectricImportErrorMessage } from './vectricImportErrors'

interface VectricProjectImportDialogProps {
  initialFile: File
  onClose: () => void
  onOpened: () => void
}

function defaultSurfaceTolerance(units: Units): string {
  return units === 'inch' ? '0.0005' : '0.01'
}

function surfaceToleranceStep(units: Units): string {
  return units === 'inch' ? '0.0001' : '0.001'
}

function defaultSheetGutter(units: Units): string {
  return units === 'inch' ? '2.0' : '50'
}

function sheetGutterStep(units: Units): string {
  return units === 'inch' ? '0.25' : '5'
}

function formatLengthForUnits(inches: number, targetUnits: Units): string {
  const val = convertLength(inches, 'inch', targetUnits)
  return targetUnits === 'inch' ? val.toFixed(3).replace(/\.?0+$/, '') : val.toFixed(2).replace(/\.?0+$/, '')
}

function parseSilhouetteZStepsOrNull(raw: string): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const parsed = Number(trimmed)
  if (!Number.isInteger(parsed) || parsed < 8 || parsed > 512) {
    throw new Error('Silhouette Z steps must be between 8 and 512.')
  }
  return parsed
}

export function VectricProjectImportDialog({
  initialFile,
  onClose,
  onOpened,
}: VectricProjectImportDialogProps) {
  useRestoreCanvasFocus()
  const currentProjectUnits = useProjectStore((s) => s.project.meta.units)
  const { t, languageTag } = useI18n()

  function td(key: keyof typeof dialogsEn, params?: MessageParams): string {
    return t(key, params)
  }

  const [sourceFile, setSourceFile] = useState<File>(initialFile)
  const [inspection, setInspection] = useState<Crv3dInspection | null>(null)
  const [inspecting, setInspecting] = useState(true)
  const [targetUnits, setTargetUnits] = useState<Units>(currentProjectUnits)
  const [selectedSheetIds, setSelectedSheetIds] = useState<Set<string>>(new Set())
  const [multiSheetMode, setMultiSheetMode] = useState<MultiSheetImportMode>('per-sheet')
  const [primarySheetUuid, setPrimarySheetUuid] = useState<string>('')
  const [sheetGutter, setSheetGutter] = useState<string>(() => defaultSheetGutter(currentProjectUnits))
  const [referenceThicknessSheetUuid, setReferenceThicknessSheetUuid] = useState<string>('')
  const [include3dReliefs, setInclude3dReliefs] = useState(true)
  const [reliefMode, setReliefMode] = useState<ReliefImportMode>('composited')
  const [geometryMode, setGeometryMode] = useState<ImportGeometryMode>('auto')
  const [importTabs, setImportTabs] = useState(true)
  const [surfaceTolerance, setSurfaceTolerance] = useState<string>(() => defaultSurfaceTolerance(currentProjectUnits))
  const [silhouetteZSteps, setSilhouetteZSteps] = useState<string>('')
  const [busy, setBusy] = useState(false)
  const [progressStage, setProgressStage] = useState<string>('')
  const [progressPct, setProgressPct] = useState<number>(0)
  const [dialogError, setDialogError] = useState<string | null>(null)

  const fileInputRef = useRef<HTMLInputElement>(null)
  const activeAbortRef = useRef<AbortController | null>(null)

  // Keep Prop updates in sync if user picks another .crv3d via global Open while dialog is open
  useEffect(() => {
    setSourceFile(initialFile)
  }, [initialFile])

  // Escape closes when idle, or cancels active worker import first
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      if (busy && activeAbortRef.current) {
        activeAbortRef.current.abort()
        return
      }
      onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [busy, onClose])

  // Abort any in-flight worker on unmount
  useEffect(() => {
    const abortRef = activeAbortRef
    return () => abortRef.current?.abort()
  }, [])

  // Inspect selected .crv3d archive lazily in worker
  useEffect(() => {
    const controller = new AbortController()
    activeAbortRef.current = controller
    setInspecting(true)
    setInspection(null)
    setDialogError(null)

    void inspectCrv3dFile(sourceFile, {
      signal: controller.signal,
    })
      .then((result) => {
        if (controller.signal.aborted) return
        setInspection(result)
        const allIds = result.sheets.map((s) => s.sheetUuid)
        setSelectedSheetIds(new Set(allIds))
        const defaultPrimary =
          result.sheets.find((s) => s.sheetUuid === result.activeSheetUuid)?.sheetUuid ??
          result.sheets[0]?.sheetUuid ??
          ''
        setPrimarySheetUuid(defaultPrimary)
        setReferenceThicknessSheetUuid(defaultPrimary)
        setInspecting(false)
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setInspecting(false)
        if (error instanceof VectricImportError) {
          setDialogError(vectricImportErrorMessage(error, td, languageTag))
        } else {
          setDialogError(error instanceof Error ? error.message : td('dialogs.importGeometry.error.inspectFailed'))
        }
      })

    return () => controller.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceFile, languageTag])

  function handleUnitsChange(nextUnits: Units): void {
    if (nextUnits === targetUnits) return
    const prevTol = Number(surfaceTolerance)
    if (Number.isFinite(prevTol) && prevTol > 0) {
      const converted = convertLength(prevTol, targetUnits, nextUnits)
      setSurfaceTolerance(nextUnits === 'inch' ? converted.toFixed(4).replace(/\.?0+$/, '') : converted.toFixed(3).replace(/\.?0+$/, ''))
    } else {
      setSurfaceTolerance(defaultSurfaceTolerance(nextUnits))
    }

    const prevGutter = Number(sheetGutter)
    if (Number.isFinite(prevGutter) && prevGutter >= 0) {
      const convertedGutter = convertLength(prevGutter, targetUnits, nextUnits)
      setSheetGutter(nextUnits === 'inch' ? convertedGutter.toFixed(2).replace(/\.?0+$/, '') : convertedGutter.toFixed(1).replace(/\.?0+$/, ''))
    } else {
      setSheetGutter(defaultSheetGutter(nextUnits))
    }
    setTargetUnits(nextUnits)
  }

  function handleFileInputChange(event: ChangeEvent<HTMLInputElement>): void {
    const picked = event.target.files?.[0]
    if (!picked) return
    setSourceFile(picked)
  }

  const sheets = useMemo(() => inspection?.sheets ?? [], [inspection])
  const checkedSheets = useMemo(
    () => sheets.filter((s) => selectedSheetIds.has(s.sheetUuid)),
    [sheets, selectedSheetIds],
  )

  // Keep primarySheetUuid & referenceThicknessSheetUuid pointing at a checked sheet
  useEffect(() => {
    if (checkedSheets.length === 0) return
    if (!checkedSheets.some((s) => s.sheetUuid === primarySheetUuid)) {
      setPrimarySheetUuid(checkedSheets[0].sheetUuid)
    }
    if (!checkedSheets.some((s) => s.sheetUuid === referenceThicknessSheetUuid)) {
      setReferenceThicknessSheetUuid(checkedSheets[0].sheetUuid)
    }
  }, [checkedSheets, primarySheetUuid, referenceThicknessSheetUuid])

  const allSheetsSelected = sheets.length > 0 && checkedSheets.length === sheets.length
  const any3dInSelectedSheets = checkedSheets.some(
    (s) => s.topComponentCount + s.bottomComponentCount > 0,
  )
  const anyNonAdditiveReliefs = checkedSheets.some((s) => s.hasNonAdditiveOrMirrorReliefs)

  const thicknessMismatchInChecked = useMemo(() => {
    if (checkedSheets.length < 2) return false
    const first = checkedSheets[0].thicknessIn
    return checkedSheets.some((s) => Math.abs(s.thicknessIn - first) > 1e-4)
  }, [checkedSheets])

  const baseProjectName = useMemo(
    () => sourceFile.name.replace(/\.crv3d$/i, '').trim() || 'Vectric Project',
    [sourceFile.name],
  )

  const isBatchExportActive =
    multiSheetMode === 'per-sheet' && checkedSheets.length > 1

  function toggleSheet(sheetUuid: string): void {
    setSelectedSheetIds((prev) => {
      const next = new Set(prev)
      if (next.has(sheetUuid)) next.delete(sheetUuid)
      else next.add(sheetUuid)
      return next
    })
  }

  function setAllSheets(selected: boolean): void {
    setSelectedSheetIds(selected ? new Set(sheets.map((s) => s.sheetUuid)) : new Set())
  }

  async function handleCommitImport(): Promise<void> {
    if (!inspection || checkedSheets.length === 0) {
      setDialogError(td('dialogs.vectricProject.selectAtLeastOneSheet'))
      return
    }

    const tol = Number(surfaceTolerance.trim())
    if (!surfaceTolerance.trim() || !Number.isFinite(tol) || tol <= 0) {
      setDialogError(td('dialogs.importGeometry.error.vectricTolerance'))
      return
    }

    const gutter = Number(sheetGutter.trim())
    if (multiSheetMode === 'side-by-side' && checkedSheets.length > 1 && (!Number.isFinite(gutter) || gutter < 0)) {
      setDialogError(td('dialogs.vectricProject.error.gutter'))
      return
    }

    let zSteps: number | null = null
    try {
      zSteps = parseSilhouetteZStepsOrNull(silhouetteZSteps)
    } catch (err) {
      setDialogError(err instanceof Error ? err.message : td('dialogs.importGeometry.error.importFailed'))
      return
    }

    const controller = new AbortController()
    activeAbortRef.current = controller
    setBusy(true)
    setDialogError(null)
    setProgressPct(2)
    setProgressStage(td('dialogs.vectricProject.importing'))

    try {
      const result = await importCrv3dProjects(sourceFile, {
        baseProjectName,
        targetUnits,
        selectedSheetUuids: checkedSheets.map((s) => s.sheetUuid),
        multiSheetMode: sheets.length > 1 ? multiSheetMode : 'per-sheet',
        primarySheetUuid,
        sheetGutter: Number.isFinite(gutter) && gutter >= 0 ? gutter : 0,
        referenceThicknessSheetUuid,
        reliefMode,
        include3dReliefs,
        geometryMode,
        importTabs,
        surfaceTolerance: tol,
        silhouetteZSteps: zSteps,
        signal: controller.signal,
        onProgress: (stage, pct) => {
          setProgressStage(stage)
          setProgressPct(pct)
        },
      })

      if (result.batchFiles.length > 0) {
        const savedBatch = await platform.saveBatchProjectFiles(baseProjectName, result.batchFiles)
        if (!savedBatch) {
          setBusy(false)
          return
        }
      }

      const store = useProjectStore.getState()
      store.loadProject(result.primaryProject)
      // Mark as an unsaved PureCutCNC project (`filePath: null`) so Save writes
      // `.camj` and never attempts to overwrite the source `.crv3d` file.
      useProjectStore.setState({
        filePath: null,
        dirty: true,
        lastModelExportPath: null,
      })

      onOpened()
      onClose()
    } catch (error: unknown) {
      if (controller.signal.aborted) {
        setBusy(false)
        setProgressPct(0)
        return
      }
      if (error instanceof VectricImportError) {
        setDialogError(vectricImportErrorMessage(error, td, languageTag))
      } else {
        setDialogError(error instanceof Error ? error.message : td('dialogs.importGeometry.error.importFailed'))
      }
      setBusy(false)
    }
  }

  const unitShort = targetUnits === 'inch' ? 'in' : 'mm'
  const progressClamped = Math.min(100, Math.max(0, Math.round(progressPct)))
  const progressStyle = { '--progress': String(progressClamped / 100) } as CSSProperties

  function renderSheetMeta(sheet: Crv3dSheetSummary): string {
    const dims = td('dialogs.vectricProject.sheetDimensions', {
      width: formatLengthForUnits(sheet.widthIn, targetUnits),
      height: formatLengthForUnits(sheet.heightIn, targetUnits),
      thickness: formatLengthForUnits(sheet.thicknessIn, targetUnits),
      unit: unitShort,
    })
    const qualifiers: string[] = [dims]
    if (sheet.isRotary) qualifiers.push(td('dialogs.vectricProject.sheetRotaryTag'))
    if (sheet.hasBottomContent) qualifiers.push(td('dialogs.vectricProject.sheetDoubleSidedTag'))
    return qualifiers.join(' · ')
  }

  const commitButtonLabel = busy
    ? td('dialogs.vectricProject.importing')
    : isBatchExportActive
      ? platform.isDesktop
        ? td('dialogs.vectricProject.commitBatchDesktop', { count: checkedSheets.length })
        : td('dialogs.vectricProject.commitBatchBrowser', { count: checkedSheets.length })
      : td('dialogs.vectricProject.commitOpen')

  return (
    <div
      className="dialog-backdrop"
      onClick={() => {
        if (!busy) onClose()
      }}
    >
      <div
        className="dialog dialog--vectric-project"
        role="dialog"
        aria-modal="true"
        aria-labelledby="vectric-project-dialog-title"
        onClick={(event) => event.stopPropagation()}
        data-testid="vectric-project-import-dialog"
      >
        <div className="dialog-header">
          <h2 id="vectric-project-dialog-title" className="dialog-title">
            {td('dialogs.vectricProject.title')}
          </h2>
          <button
            className="dialog-close"
            onClick={() => {
              activeAbortRef.current?.abort()
              onClose()
            }}
            aria-label={td('dialogs.common.close')}
            type="button"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="dialog-body dialog-body--vectric-project">
          {/* ── Left column: file summary, units, geometry & 3D options ── */}
          <div className="dialog-section vectric-dialog__left">
            <div className="dialog-section-group">
              <div className="vectric-dialog__file-bar">
                <div className="vectric-dialog__file-info">
                  <span className="dialog-section-title">{td('dialogs.vectricProject.sourceFile')}</span>
                  <strong className="vectric-dialog__file-title">{sourceFile.name}</strong>
                </div>
                <button
                  className="btn-secondary vectric-dialog__file-btn"
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    if (platform.isDesktop) {
                      const next = await platform.openProjectFile()
                      if (next && next.kind === 'crv3d') {
                        setSourceFile(next.file)
                      }
                    } else {
                      fileInputRef.current?.click()
                    }
                  }}
                >
                  {td('dialogs.vectricProject.chooseDifferentFile')}
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".crv3d"
                  onChange={handleFileInputChange}
                  style={{ display: 'none' }}
                />
              </div>

              {inspecting ? (
                <div className="vectric-dialog__inspecting" data-testid="vectric-inspecting">
                  {td('dialogs.vectricProject.inspecting')}
                </div>
              ) : null}

              {inspection ? (
                <>
                  <div className="vectric-project-hero">
                    {inspection.previewDataUrl ? (
                      <img
                        className="vectric-project-hero__thumb"
                        src={inspection.previewDataUrl}
                        alt={td('dialogs.vectricProject.previewAlt')}
                        referrerPolicy="no-referrer"
                      />
                    ) : (
                      <div className="vectric-project-hero__empty">
                        {td('dialogs.vectricProject.noPreview')}
                      </div>
                    )}
                    <div className="vectric-project-hero__meta">
                      <div className="vectric-project-hero__summary">
                        {td('dialogs.vectricProject.metaSummary', {
                          product: inspection.productName,
                          version: inspection.versionLabel,
                          sheets: inspection.sheets.length,
                          layers: inspection.totalLayers,
                          models: inspection.totalPoolModels,
                        })}
                      </div>
                      {inspection.skippedToolpathBytes > 0 ? (
                        <div className="vectric-project-hero__note">
                          {td('dialogs.vectricProject.skippedToolpathsNote', {
                            sizeMb: Math.max(0.1, inspection.skippedToolpathBytes / (1024 * 1024)).toFixed(1),
                          })}
                        </div>
                      ) : null}
                    </div>
                  </div>
                </>
              ) : null}
            </div>

            {inspection ? (
              <div className="dialog-section-group">
                <span className="dialog-section-title">{td('dialogs.vectricProject.optionsSection')}</span>

                <div className="import-dialog__info-row">
                  <label htmlFor="vectric-target-units">{td('dialogs.vectricProject.targetUnits')}</label>
                  <select
                    id="vectric-target-units"
                    value={targetUnits}
                    disabled={busy}
                    onChange={(event) => handleUnitsChange(event.target.value as Units)}
                    data-testid="vectric-target-units"
                  >
                    <option value="inch">{td('dialogs.common.inch')}</option>
                    <option value="mm">{td('dialogs.common.millimeter')}</option>
                  </select>
                </div>

                <div className="import-dialog__info-row">
                  <label htmlFor="vectric-vector-mode">{td('dialogs.vectricProject.vectorMode')}</label>
                  <select
                    id="vectric-vector-mode"
                    value={geometryMode}
                    disabled={busy}
                    onChange={(event) => setGeometryMode(event.target.value as ImportGeometryMode)}
                    data-testid="vectric-vector-mode"
                  >
                    <option value="auto">{td('dialogs.vectricProject.vectorModeAuto')}</option>
                    <option value="paths">{td('dialogs.vectricProject.vectorModePaths')}</option>
                    <option value="solid-regions">{td('dialogs.vectricProject.vectorModeSolid')}</option>
                  </select>
                </div>

                <label className="import-dialog__toggle-row">
                  <span className="import-dialog__toggle-label">{td('dialogs.vectricProject.importTabs')}</span>
                  <input
                    className="import-dialog__toggle-input"
                    type="checkbox"
                    checked={importTabs}
                    disabled={busy}
                    onChange={(event) => setImportTabs(event.target.checked)}
                    data-testid="vectric-import-tabs"
                  />
                </label>

                {inspection.totalPoolModels > 0 || any3dInSelectedSheets ? (
                  <>
                    <label className="import-dialog__toggle-row">
                      <span className="import-dialog__toggle-label">{td('dialogs.vectricProject.include3dReliefs')}</span>
                      <input
                        className="import-dialog__toggle-input"
                        type="checkbox"
                        checked={include3dReliefs}
                        disabled={busy}
                        onChange={(event) => setInclude3dReliefs(event.target.checked)}
                        data-testid="vectric-include-reliefs"
                      />
                    </label>

                    {include3dReliefs ? (
                      <>
                        <div className="import-dialog__info-row">
                          <label htmlFor="vectric-relief-mode">{td('dialogs.vectricProject.reliefMode')}</label>
                          <select
                            id="vectric-relief-mode"
                            value={reliefMode}
                            disabled={busy}
                            onChange={(event) => setReliefMode(event.target.value as ReliefImportMode)}
                            data-testid="vectric-relief-mode"
                          >
                            <option value="composited">{td('dialogs.vectricProject.reliefModeComposited')}</option>
                            <option value="separate">{td('dialogs.vectricProject.reliefModeComponents')}</option>
                          </select>
                        </div>
                        {reliefMode === 'separate' && anyNonAdditiveReliefs ? (
                          <div className="import-dialog__field-note import-dialog__field-note--warn">
                            {td('dialogs.vectricProject.reliefNonAdditiveWarn')}
                          </div>
                        ) : null}

                        <div className="import-dialog__info-row">
                          <label htmlFor="vectric-surface-tolerance">
                            {td('dialogs.vectricProject.surfaceTolerance', { unit: unitShort })}
                          </label>
                          <input
                            id="vectric-surface-tolerance"
                            type="number"
                            min="0"
                            step={surfaceToleranceStep(targetUnits)}
                            value={surfaceTolerance}
                            disabled={busy}
                            onChange={(event) => setSurfaceTolerance(event.target.value)}
                            data-testid="vectric-surface-tolerance"
                          />
                        </div>

                        <div className="import-dialog__info-row">
                          <label htmlFor="vectric-silhouette-z-steps">
                            {td('dialogs.vectricProject.silhouetteZSteps')}
                          </label>
                          <input
                            id="vectric-silhouette-z-steps"
                            type="number"
                            min="8"
                            max="512"
                            step="1"
                            placeholder={td('dialogs.vectricProject.silhouetteAuto')}
                            value={silhouetteZSteps}
                            disabled={busy}
                            onChange={(event) => setSilhouetteZSteps(event.target.value)}
                          />
                        </div>
                      </>
                    ) : null}
                  </>
                ) : null}

                {busy ? (
                  <div className="import-progress-container" data-testid="vectric-progress">
                    <div className="import-progress-label">
                      {progressStage} ({progressClamped}%)
                    </div>
                    <div className="import-progress-track">
                      <div className="import-progress-fill" style={progressStyle} />
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {dialogError ? (
              <div className="cam-field-message" role="alert" data-testid="vectric-dialog-error">
                {dialogError}
              </div>
            ) : null}
          </div>

          {/* ── Right column: sheets checklist + multi-sheet handling ── */}
          {inspection ? (
            <div className="vectric-dialog__right">
              <div className="dialog-section-group vectric-dialog__sheets-group">
                <div className="import-dialog__layers-header">
                  <span className="dialog-section-title">{td('dialogs.vectricProject.sheetsSection')}</span>
                  {sheets.length > 1 ? (
                    <button
                      className="import-dialog__layers-toggle"
                      type="button"
                      disabled={busy}
                      onClick={() => setAllSheets(!allSheetsSelected)}
                    >
                      {allSheetsSelected
                        ? td('dialogs.vectricProject.deselectAllSheets')
                        : td('dialogs.vectricProject.selectAllSheets')}
                    </button>
                  ) : null}
                </div>

                <div className="vectric-sheet-list" data-testid="vectric-sheet-list">
                  {sheets.map((sheet) => {
                    const checked = selectedSheetIds.has(sheet.sheetUuid)
                    return (
                      <label
                        key={sheet.sheetUuid}
                        className={`vectric-sheet-row${checked ? ' vectric-sheet-row--checked' : ''}`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={busy}
                          onChange={() => toggleSheet(sheet.sheetUuid)}
                        />
                        <div className="vectric-sheet-row__body">
                          <div className="vectric-sheet-row__top">
                            <span className="vectric-sheet-row__name">{sheet.name}</span>
                            <span className="vectric-sheet-row__dims">{renderSheetMeta(sheet)}</span>
                          </div>
                          <div className="vectric-sheet-row__counts">
                            {td('dialogs.vectricProject.sheetCounts', {
                              vectors: sheet.vectorCount,
                              tabs: sheet.tabCount,
                              models: sheet.topComponentCount + sheet.bottomComponentCount,
                            })}
                          </div>
                        </div>
                      </label>
                    )
                  })}
                </div>

                {checkedSheets.length === 0 ? (
                  <div className="cam-field-message">
                    {td('dialogs.vectricProject.selectAtLeastOneSheet')}
                  </div>
                ) : null}
              </div>

              {sheets.length > 1 ? (
                <div className="dialog-section-group" data-testid="vectric-multisheet-section">
                  <span className="dialog-section-title">{td('dialogs.vectricProject.multiSheetSection')}</span>

                  <div className="vectric-mode-cards">
                    <label
                      className={`vectric-mode-card${multiSheetMode === 'per-sheet' ? ' vectric-mode-card--active' : ''}`}
                    >
                      <input
                        type="radio"
                        name="vectric-multisheet-mode"
                        value="per-sheet"
                        checked={multiSheetMode === 'per-sheet'}
                        disabled={busy}
                        onChange={() => setMultiSheetMode('per-sheet')}
                        data-testid="vectric-mode-per-sheet"
                      />
                      <div className="vectric-mode-card__body">
                        <div className="vectric-mode-card__title">
                          {td('dialogs.vectricProject.modePerSheet')}
                        </div>
                        <div className="vectric-mode-card__desc">
                          {checkedSheets.length <= 1
                            ? td('dialogs.vectricProject.modePerSheetDescSingle')
                            : platform.isDesktop
                              ? td('dialogs.vectricProject.modePerSheetDescBatchDesktop', {
                                  count: checkedSheets.length,
                                })
                              : td('dialogs.vectricProject.modePerSheetDescBatchBrowser', {
                                  count: checkedSheets.length,
                                  archive: `${baseProjectName}-sheets.zip`,
                                })}
                        </div>
                      </div>
                    </label>

                    <label
                      className={`vectric-mode-card${multiSheetMode === 'side-by-side' ? ' vectric-mode-card--active' : ''}`}
                    >
                      <input
                        type="radio"
                        name="vectric-multisheet-mode"
                        value="side-by-side"
                        checked={multiSheetMode === 'side-by-side'}
                        disabled={busy}
                        onChange={() => setMultiSheetMode('side-by-side')}
                        data-testid="vectric-mode-side-by-side"
                      />
                      <div className="vectric-mode-card__body">
                        <div className="vectric-mode-card__title">
                          {td('dialogs.vectricProject.modeSideBySide')}
                        </div>
                        <div className="vectric-mode-card__desc">
                          {td('dialogs.vectricProject.modeSideBySideDesc')}
                        </div>
                      </div>
                    </label>
                  </div>

                  {multiSheetMode === 'per-sheet' && checkedSheets.length > 1 ? (
                    <div className="import-dialog__info-row">
                      <label htmlFor="vectric-primary-sheet">{td('dialogs.vectricProject.primarySheet')}</label>
                      <select
                        id="vectric-primary-sheet"
                        value={primarySheetUuid}
                        disabled={busy}
                        onChange={(event) => setPrimarySheetUuid(event.target.value)}
                        data-testid="vectric-primary-sheet"
                      >
                        {checkedSheets.map((s) => (
                          <option key={s.sheetUuid} value={s.sheetUuid}>
                            {s.name}
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : null}

                  {multiSheetMode === 'side-by-side' && checkedSheets.length > 1 ? (
                    <>
                      <div className="import-dialog__info-row">
                        <label htmlFor="vectric-sheet-gutter">
                          {td('dialogs.vectricProject.sheetGutter', { unit: unitShort })}
                        </label>
                        <input
                          id="vectric-sheet-gutter"
                          type="number"
                          min="0"
                          step={sheetGutterStep(targetUnits)}
                          value={sheetGutter}
                          disabled={busy}
                          onChange={(event) => setSheetGutter(event.target.value)}
                          data-testid="vectric-sheet-gutter"
                        />
                      </div>

                      {thicknessMismatchInChecked ? (
                        <>
                          <div className="import-dialog__info-row">
                            <label htmlFor="vectric-reference-thickness">
                              {td('dialogs.vectricProject.referenceThickness')}
                            </label>
                            <select
                              id="vectric-reference-thickness"
                              value={referenceThicknessSheetUuid}
                              disabled={busy}
                              onChange={(event) => setReferenceThicknessSheetUuid(event.target.value)}
                              data-testid="vectric-reference-thickness"
                            >
                              {checkedSheets.map((s) => (
                                <option key={s.sheetUuid} value={s.sheetUuid}>
                                  {s.name} ({formatLengthForUnits(s.thicknessIn, targetUnits)} {unitShort})
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="import-dialog__field-note import-dialog__field-note--warn">
                            {td('dialogs.vectricProject.thicknessMismatchWarn')}
                          </div>
                        </>
                      ) : null}
                    </>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="dialog-footer">
          <button
            className="btn-secondary"
            type="button"
            onClick={() => {
              if (busy) {
                activeAbortRef.current?.abort()
              } else {
                onClose()
              }
            }}
          >
            {td('dialogs.common.cancel')}
          </button>
          <button
            className="btn-primary"
            type="button"
            onClick={handleCommitImport}
            disabled={inspecting || !inspection || busy || checkedSheets.length === 0}
            data-testid="vectric-commit-import"
          >
            {commitButtonLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

export function VectricProjectImportHost({ onOpened }: { onOpened: () => void }) {
  const [vectricProjectFile, setVectricProjectFile] = useState<File | null>(null)

  useEffect(() => {
    function handleOpenVectric(event: Event) {
      const custom = event as CustomEvent<OpenVectricProjectDetail>
      if (custom.detail?.file) {
        setVectricProjectFile(custom.detail.file)
      }
    }
    window.addEventListener(OPEN_VECTRIC_PROJECT_EVENT, handleOpenVectric)
    return () => window.removeEventListener(OPEN_VECTRIC_PROJECT_EVENT, handleOpenVectric)
  }, [])

  if (!vectricProjectFile) return null
  return (
    <VectricProjectImportDialog
      initialFile={vectricProjectFile}
      onClose={() => setVectricProjectFile(null)}
      onOpened={onOpened}
    />
  )
}
