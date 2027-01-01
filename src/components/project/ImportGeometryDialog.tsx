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
import { useRestoreCanvasFocus } from '../../utils/useRestoreCanvasFocus'
import {
  inspectCamjString,
  inspectClip3dBuffer,
  inspectDxfString,
  inspectSvgString,
  detectImportSourceType,
  IMPORT_FILE_TYPES,
  importAccept,
  importPickerExtensions,
  VectricImportError,
  type CamjInspection,
  type Clip3dInspection,
  type ImportGeometryMode,
  type ImportInspection,
  type ImportSourceType,
} from '../../import'
import { inspectStepFileUnits, type StepUnitInspection } from '../../import/stepUnits'
import { StepImportError } from '../../import/stepProtocol'
import { useProjectStore } from '../../store/projectStore'
import { activeFace } from '../../store/helpers/activeFace'
import type { ModelAxisOrientation } from '../../engine/importedMesh'
import type { Units } from '../../utils/units'
import { useImportGeometryAnalysis } from './useImportGeometryAnalysis'
import { ImportGeometryModeSection } from './ImportGeometryModeSection'
import { HeightImageError } from '../../import/heightImage/errors'
import type { HeightImage } from '../../import/heightImage/heightImage'
import { readHeightImageInWorker } from '../../import/heightImage/heightImageClient'
import { MAX_SAVED_PICTURE_BYTES } from '../../import/heightImage/savedHeightImage'
import { HeightImageSection } from './HeightImageSection'
import { EMPTY_HEIGHT_IMAGE_FORM, defaultHeightImageForm, heightImageErrorMessage, parseHeightImageForm } from './heightImageForm'
import { importModelFile, type ModelImportFormat } from './importModelFile'
import { camjImportWarnings } from './camjImportWarnings'
import { vectricImportErrorMessage } from './vectricImportErrors'
import { dialogsEn } from '../../i18n/locales/en/dialogs'
import type { MessageParams } from '../../i18n/catalog'
import { useI18n } from '../../i18n/i18nContext'
import { platform } from '../../platform'

interface LoadedImportFile {
  fileName: string
  text: string
  modelBuffer?: ArrayBuffer
  sourceType: ImportSourceType
  inspection: ImportInspection
  camj?: CamjInspection
  /** Declared length units, for STEP files only. */
  step?: StepUnitInspection
  /** Parsed container metadata and embedded PNG preview, for .3dClip files only. */
  clip3d?: Clip3dInspection
  /** Decoded samples, an object URL for the thumbnail and the file itself, for PNG and JPG files only. */
  heightImage?: { image: HeightImage; previewUrl: string; bytes: ArrayBuffer }
}

interface ImportGeometryDialogProps {
  onClose: () => void
  onImportComplete?: () => void
}

type DialogTranslate = (key: keyof typeof dialogsEn, params?: MessageParams) => string

function sourceTypeLabel(sourceType: ImportSourceType, td: DialogTranslate): string {
  if (sourceType === 'svg') return 'SVG'
  if (sourceType === 'dxf') return 'DXF'
  if (sourceType === 'stl') return 'STL'
  if (sourceType === 'obj') return 'OBJ'
  if (sourceType === 'step') return 'STEP'
  if (sourceType === '3dclip') return td('dialogs.importGeometry.formatLabel.3dclip')
  if (sourceType === 'image') return td('dialogs.importGeometry.formatLabel.image')
  if (sourceType === 'camj') return td('dialogs.importGeometry.formatLabel.camj')
  return td('dialogs.importGeometry.formatLabel.unknown')
}

/** The message sits under the settings, where a short window would hide it. */
function revealMessage(element: HTMLElement | null): void {
  element?.scrollIntoView({ block: 'nearest' })
}

function isModelSourceType(
  sourceType: ImportSourceType,
): sourceType is Extract<ImportSourceType, ModelImportFormat> {
  return sourceType === 'stl' || sourceType === 'obj' || sourceType === 'step' || sourceType === '3dclip' || sourceType === 'image'
}

function defaultJoinTolerance(units: Units): string {
  return units === 'inch' ? '0.01' : '0.25'
}

function joinToleranceStep(units: Units): string {
  return units === 'inch' ? '0.001' : '0.01'
}

/** The chord error allowed between a tessellated STEP surface and the true one. */
function defaultStepTolerance(units: Units): string {
  return units === 'inch' ? '0.0005' : '0.01'
}

function stepToleranceStep(units: Units): string {
  return units === 'inch' ? '0.0001' : '0.001'
}

function stepImportErrorText(error: StepImportError, td: DialogTranslate, languageTag: string): string {
  switch (error.code) {
    case 'invalid-tolerance':
      return td('dialogs.importGeometry.error.stepTolerance')
    case 'file-too-large':
      return td('dialogs.importGeometry.error.stepFileTooLarge', { limit: Math.round((error.limit ?? 0) / (1024 * 1024)) })
    case 'runtime-unavailable':
      return td('dialogs.importGeometry.error.stepRuntimeUnavailable')
    case 'unreadable':
      return td('dialogs.importGeometry.error.stepUnreadable')
    case 'no-geometry':
      return td('dialogs.importGeometry.error.stepNoGeometry')
    case 'too-many-triangles':
      return td('dialogs.importGeometry.error.stepTooManyTriangles', { limit: (error.limit ?? 0).toLocaleString(languageTag) })
    case 'out-of-memory':
      return td('dialogs.importGeometry.error.stepOutOfMemory')
    case 'tessellation-failed':
      return td('dialogs.importGeometry.error.stepTessellationFailed')
    case 'worker-failed':
      return td('dialogs.importGeometry.error.stepWorkerFailed')
    case 'cancelled':
      return td('dialogs.importGeometry.error.importFailed')
  }
}

/** The translated message, followed by the runtime's own diagnostic when there is one. */
function stepImportErrorMessage(error: StepImportError, td: DialogTranslate, languageTag: string): string {
  const message = stepImportErrorText(error, td, languageTag)
  return error.detail ? td('dialogs.importGeometry.error.stepDetail', { message, detail: error.detail }) : message
}

export function ImportGeometryDialog({ onClose, onImportComplete }: ImportGeometryDialogProps) {
  useRestoreCanvasFocus()
  const { project, importShapes, importCamjFolders } = useProjectStore()
  const { t, languageTag } = useI18n()

  function td(key: keyof typeof dialogsEn, params?: MessageParams): string {
    return t(key, params)
  }

  const [loadedFile, setLoadedFile] = useState<LoadedImportFile | null>(null)
  const [sourceUnits, setSourceUnits] = useState<Units | ''>('')
  const [joinTolerance, setJoinTolerance] = useState(defaultJoinTolerance(project.meta.units))
  const [allowCrossLayerJoins, setAllowCrossLayerJoins] = useState(false)
  const [selectedLayers, setSelectedLayers] = useState<Set<string>>(new Set())
  const [dialogError, setDialogError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [loadingProgress, setLoadingProgress] = useState<number | null>(null)
  const [loadingStage, setLoadingStage] = useState<string>(() => td('dialogs.importGeometry.processingModel'))
  const [axisSwap, setAxisSwap] = useState<'none' | 'yz' | 'xz' | 'xy'>('none')
  const [silhouetteZSteps, setSilhouetteZSteps] = useState('')
  const [importStock, setImportStock] = useState(false)
  const [geometryMode, setGeometryMode] = useState<ImportGeometryMode>('auto')
  const [stepTolerance, setStepTolerance] = useState(() => defaultStepTolerance(project.meta.units))
  const [heightImageForm, setHeightImageForm] = useState(EMPTY_HEIGHT_IMAGE_FORM)
  /** Name of the picture being read, which happens in a worker. */
  const [readingPicture, setReadingPicture] = useState<string | null>(null)
  // The newest file choice. A later one, or closing the dialog, aborts it.
  const fileLoadRef = useRef<AbortController | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  // Narrows the file picker only: any supported file still imports (issue #1513).
  const [tickedFileTypes, setTickedFileTypes] = useState<readonly string[]>([])
  const pickerExtensions = importPickerExtensions(tickedFileTypes)
  // The model import in flight. Closing the dialog aborts it, which terminates a
  // STEP tessellation and stops the import from landing after the dialog is gone.
  const importAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onClose])

  useEffect(() => {
    const importAbort = importAbortRef
    const fileLoad = fileLoadRef
    return () => {
      importAbort.current?.abort()
      fileLoad.current?.abort()
    }
  }, [])

  const previewUrl = loadedFile?.heightImage?.previewUrl
  useEffect(() => {
    if (!previewUrl) return
    return () => URL.revokeObjectURL(previewUrl)
  }, [previewUrl])

  // ── analysis hook (SVG/DXF parse + classify) ──────────────────────────
  const sourceType = loadedFile?.sourceType
  const fileText = loadedFile?.text
  const parsedJoinTolerance = Number.parseFloat(joinTolerance)
  const effectiveSourceUnitScale =
    loadedFile?.inspection.detectedUnits === sourceUnits
      ? (loadedFile?.inspection.sourceUnitScale ?? 1)
      : 1

  const {
    cachedShapes,
    parseWarnings,
    parseError,
    classification,
  } = useImportGeometryAnalysis({
    sourceType,
    fileText,
    fileName: loadedFile?.fileName ?? '',
    sourceUnits,
    targetUnits: project.meta.units,
    joinTolerance: Number.isFinite(parsedJoinTolerance) && parsedJoinTolerance >= 0
      ? parsedJoinTolerance
      : 0,
    allowCrossLayerJoins,
    selectedLayers,
    geometryMode,
    sourceUnitScale: effectiveSourceUnitScale,
    hasDxfLayers: (loadedFile?.inspection.layers?.length ?? 0) > 0,
  })

  // ── combined warnings (deduplicated parse + classifier) ───────────────
  const combinedWarnings = useMemo(() => {
    const classWarnings = classification?.result.warnings ?? []
    const seen = new Set<string>()
    const out: string[] = []
    for (const w of [...parseWarnings, ...classWarnings]) {
      if (!seen.has(w)) {
        seen.add(w)
        out.push(w)
      }
    }
    return out
  }, [parseWarnings, classification])

  // ── file loading ──────────────────────────────────────────────────────
  function resetDialogState() {
    setSourceUnits('')
    setJoinTolerance(defaultJoinTolerance(project.meta.units))
    setAllowCrossLayerJoins(false)
    setSelectedLayers(new Set())
    setSilhouetteZSteps('')
    setImportStock(false)
    setStepTolerance(defaultStepTolerance(project.meta.units))
  }

  async function loadHeightImage(file: File, signal: AbortSignal): Promise<void> {
    // The file chosen before goes at once, so it cannot be imported in place of this one.
    setLoadedFile(null)
    resetDialogState()
    setDialogError(null)
    setReadingPicture(file.name)
    try {
      const bytes = await file.arrayBuffer()
      const image = await readHeightImageInWorker(bytes, signal)
      if (signal.aborted) return
      setLoadedFile({
        fileName: file.name,
        text: '',
        sourceType: 'image',
        heightImage: { image, previewUrl: URL.createObjectURL(file), bytes },
        inspection: {
          layers: [], warnings: [], sourceUnitScale: 1, detectedUnits: project.meta.units, unitsReliable: true, summary: '',
        },
      })
      setHeightImageForm(defaultHeightImageForm(image, project.stock, project.meta.units))
      setSourceUnits(project.meta.units)
    } catch (error) {
      if (signal.aborted) return
      setDialogError(error instanceof HeightImageError && error.code !== 'worker-failed'
        ? heightImageErrorMessage(error, td, languageTag)
        : td('dialogs.importGeometry.error.inspectFailed'))
    }
    setReadingPicture(null)
  }

  function loadSelectedFile(file: File): void {
    fileLoadRef.current?.abort()
    const controller = new AbortController()
    fileLoadRef.current = controller
    const { signal } = controller
    setReadingPicture(null)
    const nextSourceType = detectImportSourceType(file.name)
    if (!nextSourceType) {
      setLoadedFile(null)
      resetDialogState()
      setDialogError(td('dialogs.importGeometry.error.unsupportedFormat'))
      return
    }
    if (nextSourceType === 'image') {
      void loadHeightImage(file, signal)
      return
    }

    const reader = new FileReader()
    reader.onload = (readerEvent) => {
      if (signal.aborted) return
      try {
        if (isModelSourceType(nextSourceType)) {
          const modelBuffer = readerEvent.target?.result
          if (!(modelBuffer instanceof ArrayBuffer)) throw new Error('Failed to read model file.')
          const label = sourceTypeLabel(nextSourceType, td)
          const step = nextSourceType === 'step' ? inspectStepFileUnits(modelBuffer) : undefined
          const clip3d = nextSourceType === '3dclip' ? inspectClip3dBuffer(new Uint8Array(modelBuffer)) : undefined
          const detectedUnits = step
            ? step.defaultSourceUnits
            : clip3d
              ? clip3d.sourceUnits
              : null
          setLoadedFile({
            fileName: file.name,
            text: '',
            modelBuffer,
            sourceType: nextSourceType,
            step,
            clip3d,
            inspection: {
              layers: [],
              warnings: [],
              sourceUnitScale: 1,
              detectedUnits,
              unitsReliable: step ? step.defaultSourceUnits !== null : Boolean(clip3d),
              summary: `${label} file - 3D mesh imported by top-down silhouette projection`,
            },
          })
          setSourceUnits(
            step
              ? (step.defaultSourceUnits ?? '')
              : clip3d
                ? clip3d.sourceUnits
                : project.meta.units,
          )
          setSelectedLayers(new Set())
        } else if (nextSourceType === 'camj') {
          const text = String(readerEvent.target?.result ?? '')
          const camjInspection = inspectCamjString(text)
          if (camjInspection.folderIds.length === 0) {
            throw new Error(td('dialogs.importGeometry.error.noCamjFolders'))
          }
          setLoadedFile({
            fileName: file.name,
            text,
            sourceType: nextSourceType,
            inspection: {
              layers: camjInspection.folderIds,
              warnings: camjInspection.warnings,
              sourceUnitScale: 1,
              detectedUnits: camjInspection.sourceUnits,
              unitsReliable: true,
              summary: `${sourceTypeLabel(nextSourceType, td)} - ${camjInspection.folderIds.length} importable folder${camjInspection.folderIds.length === 1 ? '' : 's'}`,
            },
            camj: camjInspection,
          })
          setSourceUnits(camjInspection.sourceUnits)
          setSelectedLayers(new Set(camjInspection.folderIds))
        } else {
          const text = String(readerEvent.target?.result ?? '')
          const inspection = nextSourceType === 'svg' ? inspectSvgString(text) : inspectDxfString(text)
          setLoadedFile({ fileName: file.name, text, sourceType: nextSourceType, inspection })
          setSourceUnits(inspection.detectedUnits ?? '')
          setSelectedLayers(new Set(inspection.layers))
        }
        setJoinTolerance(defaultJoinTolerance(project.meta.units))
        setAllowCrossLayerJoins(false)
        setSilhouetteZSteps('')
        setImportStock(false)
        setStepTolerance(defaultStepTolerance(project.meta.units))
        setDialogError(null)
      } catch (error) {
        setLoadedFile(null)
        resetDialogState()
        if (error instanceof VectricImportError) {
          setDialogError(vectricImportErrorMessage(error, td, languageTag))
        } else {
          setDialogError(error instanceof Error ? error.message : td('dialogs.importGeometry.error.inspectFailed'))
        }
      }
    }
    if (isModelSourceType(nextSourceType)) {
      reader.readAsArrayBuffer(file)
    } else {
      reader.readAsText(file)
    }
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    if (!file) return
    loadSelectedFile(file)
  }

  // ── layer / folder selection ──────────────────────────────────────────
  function toggleLayer(layer: string) {
    setSelectedLayers((prev) => {
      const next = new Set(prev)
      if (next.has(layer)) next.delete(layer)
      else next.add(layer)
      return next
    })
  }

  function setAllLayersSelected(value: boolean) {
    setSelectedLayers(value ? new Set(loadedFile?.inspection.layers ?? []) : new Set())
  }

  // ── import ────────────────────────────────────────────────────────────
  async function handleImport() {
    if (!loadedFile) {
      setDialogError(td('dialogs.importGeometry.error.chooseFile'))
      return
    }
    if (!sourceUnits) {
      setDialogError(td('dialogs.importGeometry.error.sourceUnits'))
      return
    }

    // The model refuses a 3D model on the unrolled bar (issue #395). Show
    // that refusal where the dialog's other errors go, before doing any work.
    if (isModelSourceType(loadedFile.sourceType) && activeFace(project) === 'around') {
      setDialogError(td('dialogs.importGeometry.error.modelOnAround'))
      return
    }

    setBusy(true)
    setLoadingProgress(0)
    setLoadingStage(td('dialogs.importGeometry.preparingImport'))
    setDialogError(null)

    try {
      const tolerance = Number.parseFloat(joinTolerance)
      if (loadedFile.sourceType === 'dxf' && (!Number.isFinite(tolerance) || tolerance < 0)) {
        setDialogError(td('dialogs.importGeometry.error.joinTolerance'))
        setBusy(false)
        return
      }

      let createdIds: string[] = []

      if (loadedFile.sourceType === 'camj') {
        const camj = loadedFile.camj
        if (!camj) throw new Error('Missing .camj inspection data.')
        const selectedFolderIds = [...selectedLayers]
        const wantsStock = importStock && camj.stockIsFeatureBased
        if (selectedFolderIds.length === 0 && !wantsStock) {
          setDialogError(td('dialogs.importGeometry.error.selectFolder'))
          setBusy(false)
          return
        }
        setLoadingStage(td('dialogs.importGeometry.mergingFolders'))
        // Read before the import changes the project: what the merge is about
        // to do that the user did not ask for by name (issue #946).
        const mergeWarnings = camjImportWarnings({
          currentProject: project,
          sourceProject: camj.project,
          selectedFolderIds,
          importStock: wantsStock,
        })
        createdIds = importCamjFolders({
          fileName: loadedFile.fileName,
          sourceProject: camj.project,
          selectedFolderIds,
          importStock: wantsStock,
        })
        if (createdIds.length === 0 && !wantsStock) {
          setDialogError(mergeWarnings[0] ?? td('dialogs.importGeometry.error.noFeaturesImported'))
          setBusy(false)
          return
        }
        if (mergeWarnings.length > 0) {
          const alertKey = createdIds.length === 1
            ? 'dialogs.importGeometry.importedFeaturesWarnings.one' as const
            : 'dialogs.importGeometry.importedFeaturesWarnings.other' as const
          window.alert(td(alertKey, { count: createdIds.length, warnings: mergeWarnings.join('\n') }))
        }
        setLoadingProgress(100)
      } else if (isModelSourceType(loadedFile.sourceType)) {
        const heightImage = loadedFile.heightImage
        // A picture is already decoded, so there is no file left to parse.
        const modelBuffer = loadedFile.modelBuffer ?? (heightImage ? new ArrayBuffer(0) : undefined)
        if (!modelBuffer) throw new Error('Missing file data')
        const controller = new AbortController()
        importAbortRef.current = controller
        createdIds = await importModelFile({
          modelFormat: loadedFile.sourceType,
          modelBuffer,
          fileName: loadedFile.fileName,
          projectUnits: project.meta.units,
          sourceUnits: sourceUnits as Units,
          axisSwap: heightImage ? 'none' : axisSwap,
          silhouetteZSteps,
          step: loadedFile.step ? { outputUnit: loadedFile.step.outputUnit, tolerance: stepTolerance } : undefined,
          clip3d: loadedFile.clip3d
            ? { tolerance: stepTolerance }
            : undefined,
          heightImage: heightImage
            ? {
                image: heightImage.image,
                settings: parseHeightImageForm(heightImageForm),
                file: { fileName: loadedFile.fileName, bytes: heightImage.bytes },
              }
            : undefined,
          signal: controller.signal,
          onProgress: (stage, pct) => { setLoadingStage(stage); setLoadingProgress(pct) },
        })
      } else {
        // SVG / DXF import — use pre-parsed shapes and classification
        setLoadingStage(td('dialogs.importGeometry.importingGeometry'))
        if (!cachedShapes || cachedShapes.length === 0) {
          setDialogError(td('dialogs.importGeometry.error.noGeometryFound'))
          setBusy(false)
          return
        }

        createdIds = importShapes({
          fileName: loadedFile.fileName,
          sourceType: loadedFile.sourceType,
          shapes: cachedShapes,
          classified: classification?.classified,
        })

        if (combinedWarnings.length > 0) {
          const alertKey = createdIds.length === 1
            ? 'dialogs.importGeometry.importedFeaturesWarnings.one' as const
            : 'dialogs.importGeometry.importedFeaturesWarnings.other' as const
          window.alert(td(alertKey, { count: createdIds.length, warnings: combinedWarnings.join('\n') }))
        }

        if (createdIds.length === 0) {
          setDialogError(combinedWarnings[0] ?? td('dialogs.importGeometry.error.noGeometryFound'))
          setBusy(false)
          return
        }
      }

      onImportComplete?.()
      onClose()
    } catch (error) {
      // Aborted only because the dialog is closing: there is nobody left to tell.
      if (importAbortRef.current?.signal.aborted) return
      if (error instanceof StepImportError) {
        setDialogError(stepImportErrorMessage(error, td, languageTag))
      } else if (error instanceof VectricImportError) {
        setDialogError(vectricImportErrorMessage(error, td, languageTag))
      } else if (error instanceof HeightImageError) {
        setDialogError(heightImageErrorMessage(error, td, languageTag))
      } else {
        setDialogError(error instanceof Error ? error.message : td('dialogs.importGeometry.error.importFailed'))
      }
      setBusy(false)
      setLoadingProgress(null)
      setLoadingStage(td('dialogs.importGeometry.processingModel'))
    }
  }

  // ── derived display values ────────────────────────────────────────────
  const inspectionWarnings = loadedFile?.inspection.warnings ?? []
  const isSvgDxf = sourceType === 'svg' || sourceType === 'dxf'
  const isCamj = loadedFile?.sourceType === 'camj'
  const showJoinTolerance = loadedFile?.sourceType === 'dxf'
  const dxfLayers = loadedFile?.sourceType === 'dxf' ? (loadedFile.inspection.layers ?? []) : []
  const camjFolderIds = isCamj ? (loadedFile?.camj?.folderIds ?? []) : []
  const showDxfLayers = dxfLayers.length > 0
  const showCamjFolders = camjFolderIds.length > 0
  const showLayers = showDxfLayers || showCamjFolders
  const allDxfLayersSelected = dxfLayers.length > 0 && dxfLayers.every((l) => selectedLayers.has(l))
  const someDxfLayersSelected = dxfLayers.some((l) => selectedLayers.has(l))
  const allCamjFoldersSelected = camjFolderIds.length > 0 && camjFolderIds.every((id) => selectedLayers.has(id))
  const someCamjFoldersSelected = camjFolderIds.some((id) => selectedLayers.has(id))
  const allLayersSelected = showDxfLayers ? allDxfLayersSelected : allCamjFoldersSelected
  const someLayersSelected = showDxfLayers ? someDxfLayersSelected : someCamjFoldersSelected
  const progressPercent = Math.min(100, Math.max(0, loadingProgress ?? 0))
  const progressStyle = { '--progress': String(progressPercent / 100) } as CSSProperties

  return (
    <div className="dialog-backdrop" onClick={onClose}>
      <div
        className={`dialog dialog--import${showLayers ? ' dialog--import-with-layers' : ''}`}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="dialog-header">
          <h2 className="dialog-title">{td('dialogs.importGeometry.title')}</h2>
          <button className="dialog-close" onClick={onClose} aria-label={td('dialogs.common.close')} type="button">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className={`dialog-body dialog-body--import${showLayers ? ' dialog-body--import-with-layers' : ''}`}>
          {/* ── Left / main settings column ── */}
          <div className="dialog-section">

            {/* File */}
            <div className="dialog-section-group">
              <label className="dialog-section-title">{td('dialogs.importGeometry.sourceFile')}</label>
              <div className="import-dialog__file-types" role="group" aria-labelledby="import-file-types-label">
                <span id="import-file-types-label">{td('dialogs.importGeometry.showOnly')}</span>
                {IMPORT_FILE_TYPES.map(({ label }) => (
                  <label className="import-dialog__file-type" key={label}>
                    <input
                      type="checkbox"
                      checked={tickedFileTypes.includes(label)}
                      onChange={(event) => setTickedFileTypes(event.target.checked
                        ? [...tickedFileTypes, label]
                        : tickedFileTypes.filter((ticked) => ticked !== label))}
                    />
                    {label}
                  </label>
                ))}
              </div>
              <button
                className="btn-secondary import-dialog__file-button"
                type="button"
                onClick={async () => {
                  if (platform.isDesktop) {
                    const f = await platform.pickImportFile(pickerExtensions)
                    if (f) loadSelectedFile(f)
                  } else {
                    fileInputRef.current?.click()
                  }
                }}
              >
                {td('dialogs.importGeometry.chooseFile')}
              </button>
              <input ref={fileInputRef} type="file" accept={importAccept(pickerExtensions)} onChange={handleFileChange} style={{ display: 'none' }} />
              <div className="import-dialog__file-name">
                {readingPicture ?? loadedFile?.fileName ?? td('dialogs.importGeometry.noFileSelected')}
              </div>
              {readingPicture !== null ? (
                <div className="import-progress-label" role="status">{td('dialogs.importGeometry.readingImage')}</div>
              ) : null}
            </div>

            {/* File info + settings — only shown once a file is loaded */}
            {loadedFile ? (
              <div className="dialog-section-group">
                <label className="dialog-section-title">{td('dialogs.importGeometry.settings')}</label>

                {/* Geometry mode — SVG/DXF only */}
                {isSvgDxf ? (
                  <ImportGeometryModeSection
                    sourceType={sourceType}
                    geometryMode={geometryMode}
                    onGeometryModeChange={setGeometryMode}
                    classification={classification}
                    combinedWarnings={combinedWarnings}
                    parseError={parseError}
                    hasShapes={cachedShapes !== null && cachedShapes.length > 0}
                  />
                ) : null}

                {/* Format */}
                <div className="import-dialog__info-row">
                  <span>{td('dialogs.importGeometry.format')}</span>
                  <strong>{sourceTypeLabel(loadedFile.sourceType, td)}</strong>
                </div>

                {/* Embedded .3dClip preview + metadata */}
                {loadedFile.clip3d ? (
                  <div className="vectric-clip-summary" data-testid="import-clip3d-summary">
                    {loadedFile.clip3d.previewPngDataUrl ? (
                      <img
                        className="vectric-clip-summary__thumb"
                        src={loadedFile.clip3d.previewPngDataUrl}
                        alt={td('dialogs.importGeometry.clip3dPreviewAlt')}
                        referrerPolicy="no-referrer"
                      />
                    ) : null}
                    <div className="vectric-clip-summary__meta">
                      <div className="vectric-clip-summary__line">
                        {td('dialogs.importGeometry.clip3dMeta', {
                          creator: loadedFile.clip3d.creator,
                          version: loadedFile.clip3d.versionLabel,
                          components: loadedFile.clip3d.components.length,
                        })}
                      </div>
                      {loadedFile.clip3d.estimatedGrid ? (
                        <div className="vectric-clip-summary__line vectric-clip-summary__line--nums">
                          {td('dialogs.importGeometry.clip3dGrid', {
                            nx: loadedFile.clip3d.estimatedGrid.nx,
                            ny: loadedFile.clip3d.estimatedGrid.ny,
                            width: (loadedFile.clip3d.estimatedGrid.xMax - loadedFile.clip3d.estimatedGrid.xMin).toFixed(
                              loadedFile.clip3d.sourceUnits === 'inch' ? 3 : 2,
                            ),
                            height: (loadedFile.clip3d.estimatedGrid.yMax - loadedFile.clip3d.estimatedGrid.yMin).toFixed(
                              loadedFile.clip3d.sourceUnits === 'inch' ? 3 : 2,
                            ),
                            depth: (loadedFile.clip3d.estimatedGrid.zMax - loadedFile.clip3d.estimatedGrid.zMin).toFixed(
                              loadedFile.clip3d.sourceUnits === 'inch' ? 3 : 2,
                            ),
                            unit: loadedFile.clip3d.sourceUnits === 'inch' ? 'in' : 'mm',
                          })}
                        </div>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {loadedFile.heightImage ? (
                  <HeightImageSection
                    image={loadedFile.heightImage.image}
                    previewUrl={loadedFile.heightImage.previewUrl}
                    form={heightImageForm}
                    units={project.meta.units}
                    onChange={setHeightImageForm}
                  />
                ) : null}
                {loadedFile.heightImage && loadedFile.heightImage.bytes.byteLength > MAX_SAVED_PICTURE_BYTES ? (
                  <div className="import-dialog__field-note import-dialog__field-note--warn">
                    {td('dialogs.relief.notKept', { limit: MAX_SAVED_PICTURE_BYTES / (1024 * 1024) })}
                  </div>
                ) : null}

                {/* Source Units; a picture has none, its size is typed in project units */}
                {loadedFile.heightImage ? null : <div className="import-dialog__info-row">
                  <span>{td('dialogs.importGeometry.sourceUnits')}</span>
                  {isCamj ? (
                    <strong>{sourceUnits === 'inch' ? td('dialogs.common.inch') : td('dialogs.common.millimeter')}</strong>
                  ) : (
                    <select
                      value={sourceUnits}
                      onChange={(event) => setSourceUnits(event.target.value as Units)}
                    >
                      <option value="">{td('dialogs.importGeometry.selectUnits')}</option>
                      <option value="mm">{td('dialogs.common.millimeter')}</option>
                      <option value="inch">{td('dialogs.common.inch')}</option>
                    </select>
                  )}
                </div>}
                {loadedFile.step && loadedFile.step.declaredUnits.length > 0 ? (
                  <div
                    className={`import-dialog__field-note${loadedFile.step.convertedToMm ? ' import-dialog__field-note--warn' : ''}`}
                    data-testid="import-step-units"
                  >
                    {td(
                      loadedFile.step.convertedToMm
                        ? 'dialogs.importGeometry.stepUnitsConverted'
                        : 'dialogs.importGeometry.stepUnitsDeclared',
                      { units: loadedFile.step.declaredUnits.join(', ') },
                    )}
                  </div>
                ) : null}
                {!loadedFile.inspection.detectedUnits
                  && (loadedFile.sourceType === 'step' || (!isModelSourceType(loadedFile.sourceType) && !isCamj)) ? (
                  <div className="import-dialog__field-note import-dialog__field-note--warn">
                    {td('dialogs.importGeometry.unitsNotDetected')}
                  </div>
                ) : null}
                {isCamj ? (
                  <div className="import-dialog__field-note">
                    {td('dialogs.importGeometry.camjImportNote')}
                  </div>
                ) : null}

                {/* Stock import (only when source stock is feature-based) */}
                {isCamj && loadedFile.camj?.stockIsFeatureBased ? (
                  <>
                    <label className="import-dialog__toggle-row">
                      <span className="import-dialog__toggle-label">{td('dialogs.importGeometry.importStock')}</span>
                      <input
                        className="import-dialog__toggle-input"
                        type="checkbox"
                        checked={importStock}
                        onChange={(event) => setImportStock(event.target.checked)}
                      />
                    </label>
                    {importStock ? (
                      <div className="import-dialog__field-note import-dialog__field-note--warn">
                        {td('dialogs.importGeometry.stockWillBeReplaced')}
                      </div>
                    ) : null}
                  </>
                ) : null}

                {/* Project Units */}
                <div className="import-dialog__info-row">
                  <span>{td('dialogs.importGeometry.projectUnits')}</span>
                  <strong>{project.meta.units === 'inch' ? td('dialogs.common.inch') : td('dialogs.common.millimeter')}</strong>
                </div>

                {/* Axis orientation for imported 3D models */}
                {isModelSourceType(loadedFile.sourceType) && !loadedFile.heightImage ? (
                  <div className="import-dialog__info-row">
                    <span>{td('dialogs.importGeometry.axisOrientation')}</span>
                    <select
                      value={axisSwap}
                      onChange={(event) => setAxisSwap(event.target.value as ModelAxisOrientation)}
                    >
                      <option value="none">{td('dialogs.importGeometry.axisOriginal')}</option>
                      <option value="yz">{td('dialogs.importGeometry.axisSwapYZ')}</option>
                      <option value="xz">{td('dialogs.importGeometry.axisSwapXZ')}</option>
                      <option value="xy">{td('dialogs.importGeometry.axisSwapXY')}</option>
                    </select>
                  </div>
                ) : null}

                {isModelSourceType(loadedFile.sourceType) && loadedFile.sourceType !== '3dclip' && !loadedFile.heightImage ? (
                  <div className="import-dialog__info-row">
                    <span>{td('dialogs.importGeometry.silhouetteZSteps')}</span>
                    <input
                      type="number"
                      min="8"
                      max="512"
                      step="1"
                      placeholder={td('dialogs.importGeometry.silhouetteAuto')}
                      value={silhouetteZSteps}
                      onChange={(event) => setSilhouetteZSteps(event.target.value)}
                    />
                  </div>
                ) : null}

                {/* Surface tolerance: shared by STEP and .3dClip adaptive heightfield meshing */}
                {loadedFile.sourceType === 'step' || loadedFile.sourceType === '3dclip' ? (
                  <div className="import-dialog__info-row">
                    <span>{td('dialogs.importGeometry.stepTolerance', { unit: project.meta.units === 'inch' ? 'in' : 'mm' })}</span>
                    <input
                      type="number"
                      min="0"
                      step={stepToleranceStep(project.meta.units)}
                      value={stepTolerance}
                      onChange={(event) => setStepTolerance(event.target.value)}
                      data-testid="import-step-tolerance"
                    />
                  </div>
                ) : null}

                {/* Join Tolerance */}
                {showJoinTolerance ? (
                  <>
                    <div className="import-dialog__info-row">
                      <span>{td('dialogs.importGeometry.joinTolerance', { unit: project.meta.units === 'inch' ? 'in' : 'mm' })}</span>
                      <input
                        type="number"
                        min="0"
                        step={joinToleranceStep(project.meta.units)}
                        value={joinTolerance}
                        onChange={(event) => setJoinTolerance(event.target.value)}
                      />
                    </div>

                    {/* Cross-Layer Join */}
                    <label className="import-dialog__toggle-row">
                      <span className="import-dialog__toggle-label">{td('dialogs.importGeometry.crossLayerJoin')}</span>
                      <input
                        className="import-dialog__toggle-input"
                        type="checkbox"
                        checked={allowCrossLayerJoins}
                        onChange={(event) => setAllowCrossLayerJoins(event.target.checked)}
                      />
                    </label>
                  </>
                ) : null}

                {/* Inspection warnings */}
                {inspectionWarnings.length > 0 ? (
                  <div className="export-warning-list">
                    {inspectionWarnings.map((warning) => (
                      <div key={warning} className="export-warning">{warning}</div>
                    ))}
                  </div>
                ) : null}

                {/* Progress */}
                {busy && loadingProgress !== null ? (
                  <div className="import-progress-container">
                    <div className="import-progress-label">{loadingStage}... {progressPercent}%</div>
                    <div className="import-progress-track">
                      <div className="import-progress-fill" style={progressStyle} />
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Error */}
            {dialogError ? <div key={dialogError} ref={revealMessage} className="cam-field-message">{dialogError}</div> : null}
          </div>

          {/* ── Right column: layers / folders ── */}
          {showLayers ? (
            <div className="import-dialog__layers-column">
              <div className="import-dialog__layers-header">
                <label className="dialog-section-title">{showCamjFolders ? td('dialogs.importGeometry.folders') : td('dialogs.importGeometry.layers')}</label>
                <button
                  className="import-dialog__layers-toggle"
                  type="button"
                  onClick={() => setAllLayersSelected(!allLayersSelected)}
                >
                  {allLayersSelected ? td('dialogs.importGeometry.deselectAll') : td('dialogs.importGeometry.selectAll')}
                </button>
              </div>
              <div className="import-dialog__layer-list import-dialog__layer-list--fill">
                {showCamjFolders
                  ? camjFolderIds.map((folderId) => {
                      const name = loadedFile?.camj?.folderNames[folderId] ?? folderId
                      const count = loadedFile?.camj?.folderFeatureCount[folderId] ?? 0
                      return (
                        <label key={folderId} className="import-dialog__layer-row">
                          <input
                            type="checkbox"
                            checked={selectedLayers.has(folderId)}
                            onChange={() => toggleLayer(folderId)}
                          />
                          <span className="import-dialog__layer-name">
                            {name} ({count})
                          </span>
                        </label>
                      )
                    })
                  : dxfLayers.map((layer) => (
                      <label key={layer} className="import-dialog__layer-row">
                        <input
                          type="checkbox"
                          checked={selectedLayers.has(layer)}
                          onChange={() => toggleLayer(layer)}
                        />
                        <span className="import-dialog__layer-name">{layer}</span>
                      </label>
                    ))}
              </div>
              {!someLayersSelected ? (
                <div className="cam-field-message">
                  {td('dialogs.importGeometry.selectAtLeastOne', {
                    type: td(showCamjFolders
                      ? 'dialogs.importGeometry.folderNoun'
                      : 'dialogs.importGeometry.layerNoun'),
                  })}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="dialog-footer">
          <button className="btn-secondary" onClick={onClose} type="button">{td('dialogs.common.cancel')}</button>
          <button
            className="btn-primary"
            onClick={handleImport}
            type="button"
            disabled={!loadedFile || !sourceUnits || busy || (showLayers && !someLayersSelected && !(isCamj && importStock))}
          >
            {td('dialogs.importGeometry.import')}
          </button>
        </div>
      </div>
    </div>
  )
}
