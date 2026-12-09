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

import { useEffect, useId, useRef, useState } from 'react'
import {
  PROJECT_IMPORT_ACCEPT,
  VectricImportError,
  detectProjectImportAdapter,
  importCrv3dSheetProject,
  inspectCrv3dFile,
  type Crv3dInspection,
  type ProjectConversionReport,
} from '../../import'
import { useI18n } from '../../i18n/i18nContext'
import { useFileActions } from '../../platform/useFileActions'
import { useProjectStore } from '../../store/projectStore'
import type { Units } from '../../utils/units'
import { vectricImportErrorMessage } from './vectricImportErrors'

interface ImportProjectDialogProps {
  onClose: () => void
}

function defaultToleranceForUnits(units: Units): string {
  return units === 'inch' ? '0.0005' : '0.01'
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
        onProgress: (stage, pct) => {
          setProgressStage(stage)
          setProgressPct(pct)
        },
      })
      if (controller.signal.aborted) return
      setInspection(nextInspection)
      setSelectedSheetUuid(
        nextInspection.activeSheetUuid ?? nextInspection.sheets[0]?.sheetUuid ?? '',
      )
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
        onProgress: (stage, pct) => {
          setProgressStage(stage)
          setProgressPct(pct)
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

  return (
    <div className="dialog-backdrop" role="presentation">
      <div
        className="dialog dialog--import-project"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className="dialog__header">
          <h2 id={titleId} className="dialog__title">
            {td('dialogs.importProject.title')}
          </h2>
          <button
            className="dialog__close"
            type="button"
            aria-label={t('dialogs.common.close')}
            onClick={handleCancel}
          >
            ×
          </button>
        </div>

        <div className="dialog__body">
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
              <div className="import-dialog__field-note import-dialog__field-note--warn">
                {td('dialogs.importProject.replacesWorkspaceNote')}
              </div>

              <div className="import-dialog__info-row">
                <span>{sourceFile ? sourceFile.name : td('dialogs.importProject.noFileSelected')}</span>
                <button
                  className="dialog__btn dialog__btn--secondary"
                  type="button"
                  disabled={importing}
                  onClick={() => fileInputRef.current?.click()}
                >
                  {sourceFile ? td('dialogs.importProject.chooseDifferentFile') : td('dialogs.importProject.chooseFile')}
                </button>
              </div>

              {(inspecting || importing) && (
                <div className="import-dialog__progress">
                  <div className="import-dialog__progress-label">
                    {progressStage} ({progressPct}%)
                  </div>
                  <div className="import-dialog__progress-bar">
                    <div
                      className="import-dialog__progress-fill"
                      style={{ width: `${Math.max(4, Math.min(100, progressPct))}%` }}
                    />
                  </div>
                </div>
              )}

              {errorMessage && (
                <div className="import-dialog__field-note import-dialog__field-note--error">
                  {errorMessage}
                </div>
              )}

              {inspection && !importing && (
                <>
                  <div className="vectric-preview-strip">
                    {previewUrl ? (
                      <img
                        className="vectric-preview-strip__img"
                        src={previewUrl}
                        alt={td('dialogs.importProject.previewAlt')}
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
                            sizeMb: (inspection.skippedToolpathBytes / (1024 * 1024)).toFixed(1),
                          })}
                        </div>
                      ) : null}
                    </div>
                  </div>

                  <div className="import-dialog__info-row">
                    <label htmlFor="import-project-sheet">{td('dialogs.importProject.sheetLabel')}</label>
                    <select
                      id="import-project-sheet"
                      value={selectedSheetUuid}
                      onChange={(e) => setSelectedSheetUuid(e.target.value)}
                    >
                      {inspection.sheets.map((sheet) => (
                        <option key={sheet.sheetUuid} value={sheet.sheetUuid}>
                          {sheet.name} ({sheet.widthIn.toFixed(2)} × {sheet.heightIn.toFixed(2)} ×{' '}
                          {sheet.thicknessIn.toFixed(3)} in)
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
                        {td('dialogs.importProject.surfaceTolerance', { unit: targetUnits })}
                      </label>
                      <input
                        id="import-project-tolerance"
                        type="text"
                        value={surfaceTolerance}
                        onChange={(e) => setSurfaceTolerance(e.target.value)}
                      />
                    </div>
                  ) : null}
                </>
              )}
            </>
          ) : (
            <div className="vectric-report">
              <div className="vectric-report__header">
                <strong>{td('dialogs.importProject.reportTitle')}</strong> — {report.sheetName}
              </div>
              <ul className="vectric-report__list">
                {report.findings.map((finding, idx) => (
                  <li key={idx} className={`vectric-report__item vectric-report__item--${finding.status}`}>
                    <span className="vectric-report__badge">{finding.status}</span>
                    <span className="vectric-report__cat">{finding.category}:</span>{' '}
                    <span>{finding.message}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        <div className="dialog__footer">
          {!report ? (
            <>
              <button
                className="dialog__btn dialog__btn--secondary"
                type="button"
                onClick={handleCancel}
              >
                {t('dialogs.common.cancel')}
              </button>
              <button
                className="dialog__btn dialog__btn--primary"
                type="button"
                disabled={!inspection || !selectedSheetUuid || inspecting || importing}
                onClick={() => void handleImport()}
              >
                {importing ? td('dialogs.importProject.importing') : td('dialogs.importProject.commit')}
              </button>
            </>
          ) : (
            <button
              className="dialog__btn dialog__btn--primary"
              type="button"
              onClick={onClose}
            >
              {t('dialogs.common.close')}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
