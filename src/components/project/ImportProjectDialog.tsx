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

import { useEffect, useId, useRef, useState, type CSSProperties } from 'react'
import {
  PROJECT_IMPORT_ACCEPT,
  VectricImportError,
  detectProjectImportAdapter,
  importCrv3dSheetProject,
  inspectCrv3dFile,
  type Crv3dInspection,
  type Crv3dSheetSummary,
  type ProjectConversionReport,
} from '../../import'
import { useI18n } from '../../i18n/i18nContext'
import { useFileActions } from '../../platform/useFileActions'
import { useProjectStore } from '../../store/projectStore'
import { convertLength, type Units } from '../../utils/units'
import {
  formatImportByteSize,
  projectConversionCategoryLabel,
  projectConversionFindingMessage,
  projectConversionStatusLabel,
  projectImportProgressMessage,
  vectricImportErrorMessage,
} from './vectricImportErrors'

interface ImportProjectDialogProps {
  onClose: () => void
}

function defaultToleranceForUnits(units: Units): string {
  return units === 'inch' ? '0.0005' : '0.01'
}

function toleranceStepForUnits(units: Units): string {
  return units === 'inch' ? '0.0005' : '0.01'
}

function formatSheetOptionLabel(sheet: Crv3dSheetSummary, units: Units): string {
  const w = convertLength(sheet.widthIn, 'inch', units)
  const h = convertLength(sheet.heightIn, 'inch', units)
  const th = convertLength(sheet.thicknessIn, 'inch', units)
  if (units === 'inch') {
    return `${sheet.name} (${w.toFixed(2)} × ${h.toFixed(2)} × ${th.toFixed(3)} in)`
  }
  return `${sheet.name} (${w.toFixed(1)} × ${h.toFixed(1)} × ${th.toFixed(1)} mm)`
}

export function ImportProjectDialog({ onClose }: ImportProjectDialogProps) {
  const { t, languageTag } = useI18n()
  const td = t
  const titleId = useId()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const abortRef = useRef<AbortController | null>(null)
  const fileActions = useFileActions()
  const currentProjectUnits = useProjectStore((s) => s.project.meta.units)

  const [sourceFile, setSourceFile] = useState<File | null>(null)
  const [inspection, setInspection] = useState<Crv3dInspection | null>(null)
  const [inspecting, setInspecting] = useState(false)
  const [selectedSheetUuid, setSelectedSheetUuid] = useState<string>('')
  const [targetUnits, setTargetUnits] = useState<Units>(currentProjectUnits)
  const [surfaceTolerance, setSurfaceTolerance] = useState(defaultToleranceForUnits(currentProjectUnits))
  const [importing, setImporting] = useState(false)
  const [progressStage, setProgressStage] = useState('')
  const [progressPct, setProgressPct] = useState(0)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [report, setReport] = useState<ProjectConversionReport | null>(null)

  useEffect(() => {
    return () => {
      abortRef.current?.abort()
    }
  }, [])

  function handleUnitsChange(nextUnits: Units): void {
    setTargetUnits(nextUnits)
    setSurfaceTolerance(defaultToleranceForUnits(nextUnits))
  }

  async function handleFileSelected(file: File): Promise<void> {
    const adapter = detectProjectImportAdapter(file.name)
    if (!adapter) {
      setErrorMessage(td('dialogs.importProject.unsupportedFormat'))
      return
    }

    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller

    setSourceFile(file)
    setInspection(null)
    setReport(null)
    setErrorMessage(null)
    setInspecting(true)
    setProgressStage(td('dialogs.importProject.inspecting'))
    setProgressPct(15)

    try {
      const nextInspection = await inspectCrv3dFile(file, {
        signal: controller.signal,
        onProgress: (event) => {
          setProgressStage(projectImportProgressMessage(event, td))
          setProgressPct(event.percent)
        },
      })
      if (controller.signal.aborted) return
      setInspection(nextInspection)
      const initialSheetUuid = nextInspection.activeSheetUuid ?? nextInspection.sheets[0]?.sheetUuid ?? ''
      setSelectedSheetUuid(initialSheetUuid)
      const initialSheet = nextInspection.sheets.find((s) => s.sheetUuid === initialSheetUuid)
      const detectedUnits = initialSheet?.sourceUnits ?? nextInspection.sourceUnits
      if (detectedUnits) {
        setTargetUnits(detectedUnits)
        setSurfaceTolerance(defaultToleranceForUnits(detectedUnits))
      }
      setInspecting(false)
    } catch (err) {
      if (controller.signal.aborted) return
      setInspecting(false)
      setErrorMessage(
        err instanceof VectricImportError
          ? vectricImportErrorMessage(err, td, languageTag)
          : err instanceof Error
            ? err.message
            : td('dialogs.importGeometry.error.importFailed'),
      )
    }
  }

  async function handleImport(): Promise<void> {
    if (!sourceFile || !inspection || !selectedSheetUuid) return

    const sheet = inspection.sheets.find((s) => s.sheetUuid === selectedSheetUuid)
    const sheetHasReliefs = Boolean(sheet && (sheet.topComponentCount + sheet.bottomComponentCount) > 0)
    const tol = sheetHasReliefs
      ? Number(surfaceTolerance.trim())
      : Number(defaultToleranceForUnits(targetUnits))
    if (!Number.isFinite(tol) || tol <= 0) {
      setErrorMessage(td('dialogs.importGeometry.error.vectricTolerance'))
      return
    }

    const okToReplace = await fileActions.confirmDiscardIfDirty()
    if (!okToReplace) return

    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller

    setErrorMessage(null)
    setImporting(true)
    setProgressStage(td('dialogs.importProject.importing'))
    setProgressPct(5)

    try {
      const baseProjectName = sourceFile.name.replace(/\.crv3d$/i, '').trim() || 'Imported Project'
      const result = await importCrv3dSheetProject(sourceFile, {
        baseProjectName,
        targetUnits,
        sheetUuid: selectedSheetUuid,
        surfaceTolerance: tol,
        signal: controller.signal,
        onProgress: (event) => {
          setProgressStage(projectImportProgressMessage(event, td))
          setProgressPct(event.percent)
        },
      })
      if (controller.signal.aborted) return

      useProjectStore.getState().openProjectFromText(result.serializedCamj, null, { markDirty: true })
      setImporting(false)
      setReport(result.report)
    } catch (err) {
      if (controller.signal.aborted) return
      setImporting(false)
      setErrorMessage(
        err instanceof VectricImportError
          ? vectricImportErrorMessage(err, td, languageTag)
          : err instanceof Error
            ? err.message
            : td('dialogs.importGeometry.error.importFailed'),
      )
    }
  }

  function handleCancel(): void {
    abortRef.current?.abort()
    onClose()
  }

  const activeSheet = inspection?.sheets.find((s) => s.sheetUuid === selectedSheetUuid) ?? null
  const activeSheetHasReliefs = Boolean(
    activeSheet && (activeSheet.topComponentCount + activeSheet.bottomComponentCount) > 0,
  )
  const previewUrl = inspection?.previewDataUrl ?? null
  const clampedPct = Math.min(100, Math.max(0, progressPct))
  const progressStyle = { '--progress': String(clampedPct / 100) } as CSSProperties

  return (
    <div className="dialog-backdrop" role="presentation" onClick={handleCancel}>
      <div
        className="dialog dialog--import dialog--import-project"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="dialog-header">
          <h2 id={titleId} className="dialog-title">
            {td('dialogs.importProject.title')}
          </h2>
          <button
            className="dialog-close"
            type="button"
            aria-label={td('dialogs.common.close')}
            onClick={handleCancel}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="dialog-body dialog-body--import">
          <div className="dialog-section">
            <input
              ref={fileInputRef}
              type="file"
              accept={PROJECT_IMPORT_ACCEPT}
              style={{ display: 'none' }}
              onChange={(event) => {
                const picked = event.target.files?.[0]
                event.target.value = ''
                if (picked) {
                  void handleFileSelected(picked)
                }
              }}
            />

            {!report ? (
              <>
                <div className="dialog-section-group">
                  <label className="dialog-section-title">{td('dialogs.importGeometry.sourceFile')}</label>
                  <button
                    className="btn-secondary import-dialog__file-button"
                    type="button"
                    disabled={importing}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    {sourceFile ? td('dialogs.importProject.chooseDifferentFile') : td('dialogs.importProject.chooseFile')}
                  </button>
                  <div className="import-dialog__file-name">
                    {sourceFile ? sourceFile.name : td('dialogs.importProject.noFileSelected')}
                  </div>
                  <div className="import-dialog__field-note import-dialog__field-note--warn">
                    {td('dialogs.importProject.replacesWorkspaceNote')}
                  </div>
                </div>

                {inspection && !importing ? (
                  <div className="dialog-section-group">
                    <label className="dialog-section-title">{td('dialogs.importGeometry.settings')}</label>

                    <div className="vectric-preview-strip">
                      {previewUrl ? (
                        <img
                          className="vectric-preview-strip__img"
                          src={previewUrl}
                          alt={td('dialogs.importProject.previewAlt')}
                          referrerPolicy="no-referrer"
                        />
                      ) : null}
                      <div className="vectric-preview-strip__meta">
                        <div>
                          {inspection.productName} v{inspection.versionLabel} · {inspection.sheets.length}{' '}
                          {td('dialogs.importProject.sheetsCount')} · {inspection.totalLayers}{' '}
                          {td('dialogs.importProject.layersCount')}
                        </div>
                        {inspection.skippedToolpathBytes > 0 ? (
                          <div className="import-dialog__field-note">
                            {td('dialogs.importProject.skippedToolpathsNote', {
                              size: formatImportByteSize(inspection.skippedToolpathBytes, td),
                            })}
                          </div>
                        ) : null}
                      </div>
                    </div>

                    <div className="import-dialog__info-row">
                      <label htmlFor="import-project-sheet">{td('dialogs.importProject.sheetLabel')}</label>
                      <select
                        id="import-project-sheet"
                        className="import-project__sheet-select"
                        value={selectedSheetUuid}
                        onChange={(e) => setSelectedSheetUuid(e.target.value)}
                      >
                        {inspection.sheets.map((sheet) => (
                          <option key={sheet.sheetUuid} value={sheet.sheetUuid}>
                            {formatSheetOptionLabel(sheet, targetUnits)}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="import-dialog__info-row">
                      <label htmlFor="import-project-units">{td('dialogs.importProject.targetUnits')}</label>
                      <select
                        id="import-project-units"
                        value={targetUnits}
                        onChange={(e) => handleUnitsChange(e.target.value as Units)}
                      >
                        <option value="inch">{td('dialogs.common.inch')}</option>
                        <option value="mm">{td('dialogs.common.millimeter')}</option>
                      </select>
                    </div>

                    {activeSheetHasReliefs ? (
                      <div className="import-dialog__info-row">
                        <label htmlFor="import-project-tolerance">
                          {td('dialogs.importProject.surfaceTolerance', {
                            unit: targetUnits === 'inch' ? 'in' : 'mm',
                          })}
                        </label>
                        <input
                          id="import-project-tolerance"
                          type="number"
                          min="0"
                          step={toleranceStepForUnits(targetUnits)}
                          value={surfaceTolerance}
                          onChange={(e) => setSurfaceTolerance(e.target.value)}
                        />
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {(inspecting || importing) ? (
                  <div className="import-progress-container">
                    <div className="import-progress-label">
                      {progressStage}… {clampedPct}%
                    </div>
                    <div className="import-progress-track">
                      <div className="import-progress-fill" style={progressStyle} />
                    </div>
                  </div>
                ) : null}

                {errorMessage ? <div className="cam-field-message">{errorMessage}</div> : null}
              </>
            ) : (
              <div className="vectric-report">
                <div className="vectric-report__header">
                  <strong>{td('dialogs.importProject.reportTitle')}</strong> — {report.sheetName}
                </div>
                <ul className="vectric-report__list">
                  {report.findings.map((finding, idx) => (
                    <li key={idx} className={`vectric-report__item vectric-report__item--${finding.status}`}>
                      <span className="vectric-report__badge">
                        {projectConversionStatusLabel(finding.status, td)}
                      </span>
                      <span className="vectric-report__cat">
                        {projectConversionCategoryLabel(finding.category, td)}:
                      </span>{' '}
                      <span>{projectConversionFindingMessage(finding, td)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>

        <div className="dialog-footer">
          {!report ? (
            <>
              <button className="btn-secondary" type="button" onClick={handleCancel}>
                {td('dialogs.common.cancel')}
              </button>
              <button
                className="btn-primary"
                type="button"
                disabled={!inspection || !selectedSheetUuid || inspecting || importing}
                onClick={() => void handleImport()}
              >
                {importing ? td('dialogs.importProject.importing') : td('dialogs.importProject.commit')}
              </button>
            </>
          ) : (
            <button className="btn-primary" type="button" onClick={onClose}>
              {td('dialogs.common.close')}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
