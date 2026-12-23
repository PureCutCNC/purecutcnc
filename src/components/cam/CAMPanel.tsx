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

import { bowlTrayGeometry, bowlTraySection } from '../../bowlTrayGeometry'
import { pointRoundoverSection } from '../../pointRoundoverGeometry'
import { invalidToolCutterProfileField } from '../../taperedBallGeometry'
import { TaperedBallFields } from './TaperedBallFields'
import { toolDefaultStepover } from '../../toolPresets'
import { operationChain } from '../../engine/operations/operationChains'
import { GeneratedRestRegions } from './GeneratedRestRegions'
import { verticalOvercutFieldNotice } from './verticalOvercutNotice'
import { isRotaryOperationKind } from '../../types/project'
import { usePlasmaStartPointPick } from './plasmaStartPointPick'
import { PlasmaOperationFields } from './PlasmaOperationFields'

import { activeSetup } from '../../store/helpers/activeFace'
import { camSetupSections, crossFaceTargets, operationOnActiveSetup } from './setupSections'
import { CamSetupSectionView } from './CamSetupSectionView'
import { SetupPropertiesDialog } from './SetupPropertiesDialog'
import { SetupOperationControls } from './SetupOperationControls'
import { OperationCuts } from './OperationCuts'
import { SurfaceSlopeFields } from './SurfaceSlopeFields'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { DragEvent, ReactNode } from 'react'
import { useI18n } from '../../i18n/i18nContext'
import { toolpathWarningText } from '../../i18n/warningText'
import type { ToolpathWarning } from '../../engine/toolpaths/warningCodes'
import type { SelectionState } from '../../store/types'
import { useProjectStore } from '../../store/projectStore'
import { loadBundledToolLibrary, serializeProjectToolLibrary, ToolLibraryFileError, type ToolLibraryEntry } from '../../toolLibrary'
import { ToolLibraryDialog } from './ToolLibraryDialog'
import { CAMPlanDialog } from './CAMPlanDialog'
import { createCamPlan, type CamPlanDraft } from '../../engine/operations/camPlan'
import { setupFace, setupForOperation } from '../../engine/setupOrientation'
import { Select } from '../Select'
import { OperationAddMenu } from './OperationAddMenu'
import { FlatBottomWallPicker } from './FlatBottomWallPicker'
import { isFlatBottomVCarveTarget } from '../../engine/operations/operationChains'
import { flatBottomEnclosingPockets } from '../../engine/toolpaths/flatBottomVCarveTarget'
import { OperationNoteField } from './OperationNoteField'
import { OperationParameterReference } from './OperationParameterReference'
import { allToolpathsToggle, allToolpathsToggleEnabled } from './toolpathToggle'
import { PropertiesHost } from '../common/PropertiesHost'
import { keepFocusOnMouseDown } from '../common/propertiesExpandedContext'
import { PropertiesGroup, PropertiesLayout } from '../common/PropertiesLayout'
import { DisclosureSection } from '../common/DisclosureSection'
import type {
  DrillType,
  EntryStrategy,
  FlatBottomVCarveSettings,
  OperationKind,
  OperationPass,
  PocketPattern,
  Project,
  RotaryPassDirection,
  Tool,
  ToolType,
  XyLeadStrategy,
} from '../../types/project'
import { findMillingOperationTool, isSelectableQtPlasmacMaterialNumber, isToolCompatibleWithOperation, defaultPlasmaTool, supportsPointRoundover, supportsTaperedBall } from '../../toolPolicy'
import { defaultTool, defaultRetractOffset, isTrochoidalEdgeRoughing, isTrochoidalPocket } from '../../types/project'
import type { ToolpathResult } from '../../engine/toolpaths'
import { normalizeToolForProject } from '../../engine/toolpaths/geometry'
import { offeredPocketPatterns, TROCHOIDAL_RING_STEPOVER } from '../../engine/toolpaths/pocketPatterns'
import { countersinkTipDepth } from '../../engine/toolpaths/drilling'
import {
  DEFAULT_WATERLINE_STEEP_SLOPE_DEGREES,
  spacingToScallopHeight,
} from '../../engine/toolpaths/scallopHeight'
import { createOperationBookletPdf } from '../../engine/operationBooklet'
import { ScallopHeightField } from './ScallopHeightField'
import { renderOperationSnapshotPng } from '../canvas/operationSnapshot'
import { afterNextPaint, BOOKLET_STAGE_MESSAGE_KEYS, bookletFileName, runBookletExport, type BookletStage } from './bookletExport'
import { platform } from '../../platform'
import { rotaryOperationHint, getOperationAddHint, operationKindLabel, operationTargetFromSelection, operationTargetsRegion } from './operationValidity'
import type { OperationDescriptionKind } from '../../types/operationDescriptions'
import { operationAddEntries, operationAddHint } from './operationAddEntries'
import { operationUncutWarning } from './uncutWork'
import { UncutWorkBadge } from '../common/UncutWorkBadge'
import { UncutWorkNote } from '../common/UncutWorkNote'
import { machineMode, operationCutOnMachine, selectableToolTypes, showsMillingAuthoring, uncutOperationCount } from './machineMode'
import { projectType } from '../../store/helpers/projectType'
import { convertToolUnits, formatAngle, formatLength, parseLengthInput } from '../../utils/units'
import { formatScallopHeight, formatStoredScallopHeight } from '../../utils/scallopHeightFormat'
import { Icon } from '../Icon'
import { GenerationSettingsMenu, type GenerationSettingsMenuProps } from './GenerationSettingsMenu'
import { isTabletMode, useShellMode } from '../layout/useShellMode'
import { PanelSplit } from './PanelSplit'
import { camT, toolLibraryFileErrorMessage, toolNumberLabel } from './camI18n'
import { effectiveToolNumber, projectToolNumber } from '../../toolNumbers'
import { ToolNumberField } from './ToolNumberField'
import { ToolPresetEditor } from './ToolPresetEditor'
import { OperationPresetPicker } from './OperationPresetPicker'
import { exportDialectLabels } from '../export/exportDialectLabels'
import { getActiveMachineDefinition } from '../../engine/gcode/definitions'
import {
  OPERATION_FIELD_GROUPS,
  isCountersinkDrill,
  isTrochoidalOperation,
  operationFieldsForGroup,
  operationGroupSummaryField,
  resolvedEntryStrategy,
  stockRadialRefVariant,
  type OperationFieldId,
} from './operationFields'

interface CAMPanelProps {
  mode: 'operations' | 'tools'
  selectedOperationId: string | null
  onSelectedOperationIdChange: (operationId: string | null) => void
  onExport: (operationIds?: string[]) => void
  /** Open the Export G-code dialog scoped to a single operation. */
  onExportOperation: (operationId: string) => void
  /**
   * Asynchronous acquisition (issue #675). The booklet awaits one operation's
   * path from the snapshot captured when the action started.
   */
  requestToolpath: (operationId: string, purpose: 'booklet', signal?: AbortSignal) => Promise<ToolpathResult | null>
  /** The document session the panel is looking at, so a booklet cannot span two. */
  documentKey: number
  toolpathWarnings?: ToolpathWarning[] | null
  generatedRestRegions?: ToolpathResult['generatedRestRegions']
  flatBottomPreview?: ToolpathResult['flatBottomPreview']
  generatingOperationIds?: Set<string>
  /** Operations whose toolpath has a warning or error; their rows take the warning colour. */
  warningOperationIds?: Set<string>
  /**
   * True while the user has stopped automatic generation. The operations in
   * `generatingOperationIds` still need generating — that is why they are
   * listed — but nothing is working on them, so a spinner would be claiming
   * progress that is not happening (issue #675).
   */
  generationPaused?: boolean
  /** Generation status and controls, shown behind the header gear (issue #675). */
  generationSettings?: GenerationSettingsMenuProps
  /** A1.3: arm an operation kind (on hover in the Add menu) for the canvas highlight. */
  onOperationHighlightChange?: (kind: OperationKind | null) => void
}

interface DraftTextInputProps {
  value: string
  onCommit: (value: string) => void
}

function DraftTextInput({ value, onCommit }: DraftTextInputProps) {
  function reset(element: HTMLInputElement) {
    element.value = value
  }

  function commit(element: HTMLInputElement) {
    if (element.value !== value) {
      onCommit(element.value)
    } else {
      reset(element)
    }
  }

  return (
    <input
      key={value}
      type="text"
      defaultValue={value}
      spellCheck={false}
      onBlur={(event) => commit(event.currentTarget)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.currentTarget.blur()
          return
        }

        if (event.key === 'Escape') {
          reset(event.currentTarget)
          event.currentTarget.blur()
        }
      }}
    />
  )
}

interface DraftLengthInputProps {
  value: number
  units: 'mm' | 'inch'
  min?: number
  max?: number
  /**
   * Shows the value in place of `formatLength`. A field that sets it shows the
   * stored value exactly, so leaving it untouched must not write anything back.
   */
  format?: (value: number) => string
  onCommit: (value: number) => void
}

function DraftLengthInput({ value, units, min, max, format, onCommit }: DraftLengthInputProps) {
  const displayValue = format ? format(value) : formatLength(value, units)

  function reset(element: HTMLInputElement) {
    element.value = displayValue
  }

  function commit(element: HTMLInputElement) {
    if (format && element.value.trim() === displayValue) {
      reset(element)
      return
    }
    const next = parseLengthInput(element.value, units)
    if (next === null || !Number.isFinite(next)) {
      reset(element)
      return
    }
    if (min !== undefined && next < min) {
      reset(element)
      return
    }
    if (max !== undefined && next > max) {
      reset(element)
      return
    }

    if (next !== value) {
      onCommit(next)
    } else {
      reset(element)
    }
  }

  return (
    <input
      key={value}
      type="text"
      inputMode="decimal"
      defaultValue={displayValue}
      spellCheck={false}
      onBlur={(event) => commit(event.currentTarget)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.currentTarget.blur()
          return
        }

        if (event.key === 'Escape') {
          reset(event.currentTarget)
          event.currentTarget.blur()
        }
      }}
    />
  )
}

interface DraftNumberInputProps {
  value: number
  min?: number
  max?: number
  onCommit: (value: number) => void
}

function DraftNumberInput({ value, min, max, onCommit }: DraftNumberInputProps) {
  function reset(element: HTMLInputElement) {
    element.value = String(value)
  }

  function commit(element: HTMLInputElement) {
    const next = Number(element.value)
    if (!Number.isFinite(next)) {
      reset(element)
      return
    }
    if (min !== undefined && next < min) {
      reset(element)
      return
    }
    if (max !== undefined && next > max) {
      reset(element)
      return
    }

    if (next !== value) {
      onCommit(next)
    } else {
      reset(element)
    }
  }

  return (
    <input
      key={value}
      type="text"
      inputMode="decimal"
      defaultValue={String(value)}
      spellCheck={false}
      onBlur={(event) => commit(event.currentTarget)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.currentTarget.blur()
          return
        }

        if (event.key === 'Escape') {
          reset(event.currentTarget)
          event.currentTarget.blur()
        }
      }}
    />
  )
}

function CutterSection({ tool }: { tool: Tool }) {
  const cuttingLength = tool.cuttingLength
  if (cuttingLength === undefined || invalidToolCutterProfileField(tool)) return null
  const toolRadius = tool.diameter / 2
  const bowl = bowlTrayGeometry(tool)
  const section = bowl ? bowlTraySection(bowl) : pointRoundoverSection(toolRadius, cuttingLength)
  const mirrored = section.slice(1).reverse().map(({ radius, height }) => ({ radius: -radius, height }))
  const points = [...mirrored, ...section].map(({ radius, height }) => radius + ',' + (cuttingLength - height)).join(' ')
  const padding = Math.max(toolRadius, cuttingLength) * 0.08
  return (
    <svg
      role="img"
      aria-label={camT('cam.tool.bowlTraySection')}
      viewBox={[-toolRadius - padding, -padding, 2 * (toolRadius + padding), cuttingLength + 2 * padding].join(' ')}
      width="100"
      height="65"
    >
      <polygon points={points} fill="none" stroke="currentColor" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

function toolTypeLabel(type: ToolType): string {
  switch (type) {
    case 'flat_endmill':
      return camT('cam.toolType.flatEndmill')
    case 'ball_endmill':
      return camT('cam.toolType.ballEndmill')
    case 'tapered_ball_endmill':
      return camT('cam.toolType.taperedBallEndmill')
    case 'bowl_tray':
      return camT('cam.toolType.bowlTray')
    case 'point_roundover':
      return camT('cam.toolType.pointRoundover')
    case 'v_bit':
      return camT('cam.toolType.vBit')
    case 'drill':
      return camT('cam.toolType.drill')
    case 'plasma':
      return camT('cam.toolType.plasma')
  }
}

function toolUnitsLabel(units: Tool['units']): string {
  return units === 'inch' ? 'in' : 'mm'
}

function toolInProjectUnits(tool: Tool | null, units: Project['meta']['units']): Tool | null {
  if (!tool) return null
  return tool.units === units ? tool : convertToolUnits(tool, units)
}

function toolTipDiameterInUnits(tool: Tool): number {
  return tool.type === 'tapered_ball_endmill' && tool.tipRadius && tool.tipRadius > 0
    ? tool.tipRadius * 2
    : tool.diameter
}

function defaultWaterlineAdaptiveSpacing(tool: Tool | null, units: Project['meta']['units']): number {
  const normalizedTool = toolInProjectUnits(tool, units)
  return normalizedTool ? Math.max(0, normalizedTool.defaultStepover * toolTipDiameterInUnits(normalizedTool)) : 0
}

function resolvedWaterlineAdaptiveSpacing(
  operation: Project['operations'][number],
  tool: Tool | null,
  units: Project['meta']['units'],
): number {
  if (operation.waterlineMicroStepover && operation.waterlineMicroStepover > 0) {
    return operation.waterlineMicroStepover
  }
  const normalizedTool = toolInProjectUnits(tool, units)
  return normalizedTool ? Math.max(0, operation.stepover * toolTipDiameterInUnits(normalizedTool)) : 0
}

function operationSupportsPassSelection(kind: OperationKind): boolean {
  return !isRotaryOperationKind(kind) && kind !== 'plasma_profile' && kind !== 'follow_line'
    && kind !== 'v_carve'
    && kind !== 'v_carve_medial'
    && kind !== 'drilling'
    && kind !== 'rough_surface'
    && kind !== 'finish_surface'
    && kind !== 'finish_surface_cleanup'
}

function drillTypeLabel(type: DrillType): string {
  switch (type) {
    case 'simple':
      return camT('cam.drillType.simple')
    case 'peck':
      return camT('cam.drillType.peck')
    case 'dwell':
      return camT('cam.drillType.dwell')
    case 'chip_breaking':
      return camT('cam.drillType.chipBreaking')
    case 'helical':
      return camT('cam.drillType.helical')
    case 'countersink':
      return camT('cam.drillType.countersink')
  }
}

function pocketPatternLabel(pattern: PocketPattern): string {
  switch (pattern) {
    case 'offset':
      return camT('cam.pocketPattern.offset')
    case 'parallel':
      return camT('cam.pocketPattern.parallel')
    case 'waterline':
      return camT('cam.pocketPattern.waterline')
    case 'constant_scallop':
      return camT('cam.pocketPattern.constantScallop')
    case 'seeded_offset':
      return camT('cam.pocketPattern.seededOffset')
    case 'trochoidal':
      return camT('cam.pocketPattern.trochoidal')
  }
}

function getOperationTargetUpdateHint(project: Project, selection: SelectionState, operation: Project['operations'][number]): string | null {
  // An update needs a real selection: adding a rotary operation may default to
  // every model, but "Use current selection" on an existing one must not reset
  // its target (and its region filter) from an empty selection (#1096). The
  // current target keeps the model half when the selection is only a region
  // (#1096 review, P2).
  const nextTarget = operationTargetFromSelection(project, selection, operation.kind, {
    requireSelection: true,
    currentTarget: operation.target,
  })
  if (nextTarget) {
    return null
  }

  if (selection.selectedFeatureIds.length === 0) {
    return camT('cam.hint.selectCompatible')
  }

  return getOperationAddHint(project, selection, operation.kind)
}

export function CAMPanel({
  mode,
  selectedOperationId: selectedOperationIdProp,
  onSelectedOperationIdChange,
  onExport,
  onExportOperation,
  requestToolpath,
  documentKey,
  toolpathWarnings,
  generatedRestRegions,
  flatBottomPreview,
  generatingOperationIds,
  warningOperationIds,
  generationPaused = false,
  generationSettings,
  onOperationHighlightChange,
}: CAMPanelProps) {
  // Subscribe to locale changes: camT() reads the i18n store without
  // subscribing, so this context read is what re-renders the panel (and its
  // in-file subcomponents) when the language switches.
  const { t } = useI18n()
  const [selectedToolIdState, setSelectedToolId] = useState<string | null>(null)
  const [libraryTools, setLibraryTools] = useState<ToolLibraryEntry[]>([])
  const [libraryLoading, setLibraryLoading] = useState(false)
  const [libraryError, setLibraryError] = useState<string | null>(null)
  const [libraryDialogDocument, setLibraryDialogDocument] = useState<number | null>(null)
  const [exportingToolLibrary, setExportingToolLibrary] = useState(false)
  const [toolLibraryExportError, setToolLibraryExportError] = useState<{
    documentKey: number
    error: ToolLibraryFileError | 'write'
  } | null>(null)
  const [showAddOperationMenu, setShowAddOperationMenu] = useState(false)
  const [editingSetupId, setEditingSetupId] = useState<string | null>(null)
  const [showCamPlan, setShowCamPlan] = useState(false)
  const [camPlan, setCamPlan] = useState<CamPlanDraft | null>(null)
  const [selectedNewOperationKind, setSelectedNewOperationKind] = useState<OperationKind | null>(null)
  const [targetUpdateMessage, setTargetUpdateMessage] = useState<{
    operationId: string
    selectionKey: string
    text: string
  } | null>(null)
  const [selectionUpdateConfirm, setSelectionUpdateConfirm] = useState<string | null>(null)
  const [noTabPlacement, setNoTabPlacement] = useState<string | null>(null)
  const [operationActionMessage, setOperationActionMessage] = useState<{
    operationId: string
    text: string
  } | null>(null)
  const [bookletExportMessage, setBookletExportMessage] = useState<{
    operationId: string
    text: string
  } | null>(null)
  const [exportingBookletOperationId, setExportingBookletOperationId] = useState<string | null>(null)
  const [bookletExportStage, setBookletExportStage] = useState<BookletStage | null>(null)
  const [expandedCamSection, setExpandedCamSection] = useState<null | 'operation' | 'tool'>(null)
  useEffect(() => usePlasmaStartPointPick.subscribe(({ request }) => {
    if (request) setExpandedCamSection(null)
  }), [])
  const importLibraryButtonRef = useRef<HTMLButtonElement>(null)
  const camPlanButtonRef = useRef<HTMLButtonElement>(null)
  const shellMode = useShellMode()
  const tabletShell = isTabletMode(shellMode)
  const [collapsedChains, setCollapsedChains] = useState<ReadonlySet<string>>(new Set())
  const [dragOperationId, setDragOperationId] = useState<string | null>(null)
  const addOperationMenuRef = useRef<HTMLDivElement>(null)
  const dragOverOperationId = useRef<string | null>(null)
  const gripDragRef = useRef<{ operationId: string; lastSwapY: number; pointerId: number } | null>(null)
  const selectionUpdateConfirmTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const {
    project,
    projectKey,
    selection,
    selectFeatures,
    selectStock,
    addTool,
    importTools,
    updateTool,
    deleteTool,
    duplicateTool,
    addOperation,
    addFlatBottomVCarve,
    updateOperation,
    setAllOperationToolpathVisibility,
    setSetupOperationToolpathVisibility,
    deleteOperation,
    duplicateOperation,
    reorderOperations,
    autoPlaceTabsForOperation,
    createRestOperation,
  } = useProjectStore()
  // #960: the machine this CAM panel follows, derived once from the selected
  // definition. It restricts what may be *added* — an operation or tool the
  // project already has stays listed and editable (machineMode.ts).
  const machine = machineMode(project)
  const uncutOperations = uncutOperationCount(machine, project.operations)
  // The export action is named after what the project's machine exports:
  // G-code, or a ShopBot part file (issue #953).
  const exportLabels = exportDialectLabels(getActiveMachineDefinition(project))
  const setupSections = camSetupSections(project)
  // One eye for the whole list (issue #1102, proposal 17): it hides while any
  // toolpath is drawn and shows once every one is hidden.
  const toolpathToggle = allToolpathsToggle(project.operations)
  const currentSetup = activeSetup(project)
  // The active setup's face decides what the CAM panel offers: Around hides
  // the cross-face target picker and the automatic plan (issue #395).
  const currentSetupFace = setupFace(currentSetup)
  const editingSetup = setupSections.sections.find((section) => section.setup.id === editingSetupId)?.setup
  const closeSetupProperties = useCallback(() => setEditingSetupId(null), [])

  const rootIdsWithPasses = new Set(project.operations.flatMap((operation) => operation.chainLink ? [operation.chainLink.rootId] : []))
  const selectedToolId =
    selectedToolIdState && project.tools.some((tool) => tool.id === selectedToolIdState)
      ? selectedToolIdState
      : project.tools[0]?.id ?? null

  const selectedTool = selectedToolId
    ? project.tools.find((tool) => tool.id === selectedToolId) ?? null
    : null

  const selectedOperationId =
    selectedOperationIdProp && project.operations.some((operation) => operation.id === selectedOperationIdProp)
      ? selectedOperationIdProp
      : null

  const selectedOperation = selectedOperationId
    ? project.operations.find((operation) => operation.id === selectedOperationId) ?? null
    : null
  const selectedOperationTool = selectedOperation?.toolRef
    ? project.tools.find((tool) => tool.id === selectedOperation.toolRef) ?? null
    : null
  const selectedOperationWaterlineSpacing = selectedOperation
    ? resolvedWaterlineAdaptiveSpacing(selectedOperation, selectedOperationTool, project.meta.units)
    : 0
  // A1.4: surface a plain-language note when a region feature is used as an
  // operation target, so "region" reads as a filter rather than cut geometry.
  const selectedOperationTargetsRegion = !!selectedOperation && operationTargetsRegion(project, selectedOperation)
  const selectionKey = `${selection.selectedNode?.type ?? 'none'}:${selection.selectedFeatureIds.join(',')}`
  const selectedOperationGenerating = !!selectedOperation && !!generatingOperationIds?.has(selectedOperation.id)

  useEffect(() => {
    if (selectedOperationId !== selectedOperationIdProp) {
      onSelectedOperationIdChange(selectedOperationId)
    }
  }, [onSelectedOperationIdChange, selectedOperationId, selectedOperationIdProp])

  const ensureBundledLibraryLoaded = useCallback(async (): Promise<ToolLibraryEntry[]> => {
    if (libraryLoading) {
      return libraryTools
    }

    if (libraryTools.length > 0) {
      return libraryTools
    }

    setLibraryLoading(true)
    try {
      const library = await loadBundledToolLibrary()
      setLibraryTools(library.tools)
      setLibraryError(null)
      return library.tools
    } catch (error) {
      setLibraryError(error instanceof Error ? error.message : camT('cam.library.failed'))
      return []
    } finally {
      setLibraryLoading(false)
    }
  }, [libraryLoading, libraryTools])

  useEffect(() => {
    if (mode !== 'tools' || libraryLoading || libraryTools.length > 0 || libraryError) {
      return
    }

    void ensureBundledLibraryLoaded()
  }, [ensureBundledLibraryLoaded, libraryError, libraryLoading, libraryTools.length, mode])
  // Close expanded section modal on Escape.
  useEffect(() => {
    if (!expandedCamSection) return
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setExpandedCamSection(null)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [expandedCamSection])


  // The menu's contents are `operationAddEntries`'s (issue #1112 K): the
  // Around face offers only wrapped work and leads with its rotary rows, and a
  // square blank keeps the round-only rows listed with the stock reason.
  const operationButtons = useMemo(
    () => operationAddEntries(project, selection, machine, currentSetupFace),
    [project, selection, machine, currentSetupFace]
  )

  // Kept work that can no longer be cut (issue #1112 K). The generation guard
  // and its feature map are expensive, so answer once per project change and
  // look up by id — never per row, per render, ghost rows included.
  const uncutWarnings = useMemo(() => {
    const warnings = new Map<string, string>()
    for (const operation of project.operations) {
      const warning = operationUncutWarning(project, operation)
      if (warning) warnings.set(operation.id, warning)
    }
    return warnings
  }, [project])

  const selectedNewOperationHint = selectedNewOperationKind
    ? operationAddHint(project, selection, machine, currentSetupFace, selectedNewOperationKind)
    : null

  // #732: with nothing selected every kind is invalid for the same reason, so
  // the Add menu states that precondition once instead of drawing eleven
  // per-kind `cam.hint.empty.*` rows.
  const emptySelectionHint = selection.selectedFeatureIds.length === 0
    ? camT('cam.addMenu.selectFirst')
    : null

  useEffect(() => {
    if (!showAddOperationMenu) {
      return
    }

    function handlePointerDown(event: PointerEvent) {
      const target = event.target as Node | null
      if (addOperationMenuRef.current?.contains(target)) {
        return
      }
      setShowAddOperationMenu(false)
      setSelectedNewOperationKind(null)
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setShowAddOperationMenu(false)
        setSelectedNewOperationKind(null)
      }
    }

    window.addEventListener('pointerdown', handlePointerDown)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [showAddOperationMenu])

  useEffect(() => {
    return () => {
      if (selectionUpdateConfirmTimeoutRef.current !== null) {
        clearTimeout(selectionUpdateConfirmTimeoutRef.current)
      }
    }
  }, [])

  function handleAddTool() {
    const toolId = addTool()
    setSelectedToolId(toolId)
  }

  function handleDeleteTool(toolId?: string) {
    const id = toolId ?? selectedTool?.id
    if (!id) {
      return
    }

    const inUse = project.operations.some((op) => op.toolRef === id)
    if (inUse) {
      return
    }

    const currentIndex = project.tools.findIndex((tool) => tool.id === id)
    const fallback = project.tools[currentIndex - 1]?.id ?? project.tools[currentIndex + 1]?.id ?? null
    deleteTool(id)
    setSelectedToolId(fallback)
  }

  function handleDuplicateToolById(toolId: string) {
    const toolToDupe = project.tools.find((t) => t.id === toolId)
    if (!toolToDupe) return
    const newId = duplicateTool(toolId)
    if (newId) {
      setSelectedToolId(newId)
    }
  }

  function handleOpenLibraryDialog() {
    setLibraryDialogDocument(documentKey)
    void ensureBundledLibraryLoaded()
  }

  async function handleExportToolLibrary() {
    setExportingToolLibrary(true)
    setToolLibraryExportError(null)
    try {
      const name = project.meta.name.trim() || camT('cam.panel.tools')
      const content = serializeProjectToolLibrary(name, project.tools)
      const basename = name.replace(/[<>:"/\\|?*]/g, '_')
      await platform.saveTextFile(`${basename}-tools.json`, content, 'json')
    } catch (error) {
      setToolLibraryExportError({ documentKey, error: error instanceof ToolLibraryFileError ? error : 'write' })
    } finally {
      setExportingToolLibrary(false)
    }
  }

  async function calculateCamPlan(): Promise<CamPlanDraft> {
    const availableTools = await ensureBundledLibraryLoaded()
    return createCamPlan(useProjectStore.getState().project, availableTools)
  }

  async function handleOpenCamPlan() {
    const next = await calculateCamPlan()
    setCamPlan(next)
    setShowCamPlan(true)
  }

  function handleLibraryDialogClose() {
    setLibraryDialogDocument(null)
  }

  function handleLibraryImport(tools: Array<Omit<Tool, 'id'>>): string[] {
    const importedIds = importTools(tools)
    if (importedIds.length > 0) {
      setSelectedToolId(importedIds[0] ?? null)
      setLibraryDialogDocument(null)
    }
    return importedIds
  }

  const flatBottomTarget = {
    source: 'features' as const,
    featureIds: [...selection.selectedFeatureIds],
  }
  const canAddFlatBottom = isFlatBottomVCarveTarget(project, flatBottomTarget)

  async function handleAddFlatBottom() {
    const library = await ensureBundledLibraryLoaded()
    const id = addFlatBottomVCarve(flatBottomTarget, library)
    if (!id) return
    onSelectedOperationIdChange(id)
    setShowAddOperationMenu(false)
    setSelectedNewOperationKind(null)
  }

  async function handleAddOperation(kind: OperationKind, mode: OperationPass | 'pair' = 'rough') {
    const target = operationTargetFromSelection(project, selection, kind)
    if (!target) {
      setSelectedNewOperationKind(kind)
      return
    }

    // Load the bundled library so addOperation can auto-pick/import a proper tool.
    const libraryTools = await ensureBundledLibraryLoaded()

    if ((kind === 'follow_line' || kind === 'v_carve' || kind === 'v_carve_medial' || kind === 'drilling' || kind === 'rough_surface' || kind === 'finish_surface') && mode === 'pair') {
      const operationId = addOperation(kind, 'rough', target, libraryTools)
      if (operationId) {
        onSelectedOperationIdChange(operationId)
        setShowAddOperationMenu(false)
        setSelectedNewOperationKind(null)
      }
      return
    }

    if (mode === 'pair') {
      const roughId = addOperation(kind, 'rough', target, libraryTools)
      const finishId = addOperation(kind, 'finish', target, libraryTools)
      const nextSelectedId = finishId ?? roughId
      if (nextSelectedId) {
        onSelectedOperationIdChange(nextSelectedId)
        setShowAddOperationMenu(false)
        setSelectedNewOperationKind(null)
      }
      return
    }

    const operationId = addOperation(kind, mode, target, libraryTools)
    if (operationId) {
      onSelectedOperationIdChange(operationId)
      setShowAddOperationMenu(false)
      setSelectedNewOperationKind(null)
    }
  }

  function handleChooseOperationForAdd(kind: OperationDescriptionKind) {
    if (kind === 'flat_bottom_v_carve') {
      void handleAddFlatBottom()
      return
    }
    setSelectedNewOperationKind(kind)

    const target = operationTargetFromSelection(project, selection, kind)
    if (!target) {
      return
    }

    if (!operationSupportsPassSelection(kind)) {
      handleAddOperation(kind, 'rough')
    }
  }

  function handleDuplicateOperation(operationId: string) {
    const newId = duplicateOperation(operationId)
    if (newId) {
      onSelectedOperationIdChange(newId)
    }
  }

  function handleDeleteOperation(operationId: string) {
    // The next selection is a neighbour on the face in view (issue #1102):
    // an operation from the other face is never selected from here.
    const current = project.operations.find((operation) => operation.id === operationId)
    const onFace = project.operations.filter((operation) => (
      operationOnActiveSetup(project, operation) && !operation.chainLink
    ))
    const currentIndex = onFace.findIndex((operation) => operation.id === operationId)
    const fallback = current?.chainLink?.rootId ?? onFace[currentIndex - 1]?.id ?? onFace[currentIndex + 1]?.id ?? null
    deleteOperation(operationId)
    onSelectedOperationIdChange(fallback)
  }

  function handleCreateRestOperation() {
    if (!selectedOperation) {
      return
    }

    const result = createRestOperation(selectedOperation.id)
    const text = result.operationId
      ? camT('cam.restOp.added')
      : (result.warnings[0] ? toolpathWarningText(result.warnings[0]) : camT('cam.restOp.empty'))
    setOperationActionMessage({ operationId: result.operationId ?? selectedOperation.id, text })
    if (result.operationId) {
      const rootId = selectedOperation.chainLink?.rootId ?? selectedOperation.id
      setCollapsedChains((previous) => {
        const next = new Set(previous)
        next.delete(rootId)
        return next
      })
      onSelectedOperationIdChange(result.operationId)
    }
  }

  function handleSelectOperation(operationId: string) {
    if (selectedOperationId === operationId) {
      onSelectedOperationIdChange(null)
      return
    }

    onSelectedOperationIdChange(operationId)
    const operation = project.operations.find((item) => item.id === operationId)
    if (!operation) {
      return
    }

    if (operation.target.source === 'stock') {
      selectStock()
      return
    }

    selectFeatures(operation.target.featureIds)
  }

  // WebKitGTK (the Linux desktop webview) will not complete an HTML5 drag whose
  // data store is empty: `dragover` fires but `drop` never does, so operations
  // dragged in the desktop build never reordered (#1178). The id also keeps the
  // payload available to other drop targets; the local drag state still decides
  // what the drop means.
  function handleOperationDragStart(event: DragEvent, operationId: string) {
    event.dataTransfer.setData('text/plain', operationId)
    event.dataTransfer.effectAllowed = 'move'
    setDragOperationId(operationId)
  }

  function handleOperationDragOver(event: DragEvent, operationId: string) {
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    dragOverOperationId.current = operationId
  }

  function handleOperationDrop() {
    if (!dragOperationId || !dragOverOperationId.current || dragOperationId === dragOverOperationId.current) {
      setDragOperationId(null)
      dragOverOperationId.current = null
      return
    }

    const ids = project.operations.filter((operation) => !operation.chainLink).map((operation) => operation.id)
    const fromIndex = ids.indexOf(dragOperationId)
    const toIndex = ids.indexOf(dragOverOperationId.current)
    if (fromIndex === -1 || toIndex === -1) {
      setDragOperationId(null)
      dragOverOperationId.current = null
      return
    }

    const nextIds = [...ids]
    nextIds.splice(fromIndex, 1)
    nextIds.splice(toIndex, 0, dragOperationId)
    reorderOperations(nextIds)

    setDragOperationId(null)
    dragOverOperationId.current = null
  }

  function handleMoveOperation(operationId: string, direction: -1 | 1) {
    const ids = project.operations.filter((operation) => !operation.chainLink).map((operation) => operation.id)
    const index = ids.indexOf(operationId)
    const swapIndex = index + direction
    if (index === -1 || swapIndex < 0 || swapIndex >= ids.length) return
    const nextIds = [...ids]
    ;[nextIds[index], nextIds[swapIndex]] = [nextIds[swapIndex], nextIds[index]]
    reorderOperations(nextIds)
  }

  function handleApplySelectionToOperation() {
    if (!selectedOperation || selectedOperation.chainLink) {
      return
    }

    const target = selectedOperation.flatBottomVCarve
      ? canAddFlatBottom ? flatBottomTarget : null
      : operationTargetFromSelection(project, selection, selectedOperation.kind, {
        requireSelection: true,
        currentTarget: selectedOperation.target,
      })
    if (!target) {
      setTargetUpdateMessage(
        {
          operationId: selectedOperation.id,
          selectionKey,
          text:
            getOperationTargetUpdateHint(project, selection, selectedOperation)
            ?? camT('cam.hint.notCompatible'),
        }
      )
      return
    }

    updateOperation(selectedOperation.id, { target })
    setTargetUpdateMessage(null)
    // P5: transient confirmation
    setSelectionUpdateConfirm(selectedOperation.id)
    if (selectionUpdateConfirmTimeoutRef.current !== null) {
      clearTimeout(selectionUpdateConfirmTimeoutRef.current)
    }
    selectionUpdateConfirmTimeoutRef.current = setTimeout(() => {
      setSelectionUpdateConfirm(null)
      selectionUpdateConfirmTimeoutRef.current = null
    }, 2000)
  }

  useEffect(() => setNoTabPlacement(null), [project, selectedOperationId])

  function handleAutoPlaceTabs() {
    if (!selectedOperation) return
    autoPlaceTabsForOperation(selectedOperation.id)
    setNoTabPlacement(useProjectStore.getState().project.tabs.length > project.tabs.length ? null : selectedOperation.id)
  }

  const bookletBusy = exportingBookletOperationId !== null && exportingBookletOperationId === selectedOperation?.id

  async function handleExportBooklet() {
    if (!selectedOperation) {
      return
    }

    // Captured together, before the first await: the picture, the parameter
    // rows and the moves in the finished booklet must all describe one
    // revision, and every step below is asynchronous (issue #675).
    const captured = { project, operation: selectedOperation, documentKey }
    const operationId = captured.operation.id
    const showMessage = (text: string): void => setBookletExportMessage({ operationId, text })
    setExportingBookletOperationId(operationId)

    try {
      const outcome = await runBookletExport({
        requestToolpath: () => requestToolpath(operationId, 'booklet'),
        normalizeTool: () => {
          const toolRecord = findMillingOperationTool(captured.project, captured.operation)
          return toolRecord ? normalizeToolForProject(toolRecord, captured.project) : null
        },
        renderSnapshot: (toolpath) => renderOperationSnapshotPng(captured.project, captured.operation, toolpath),
        buildPdf: ({ tool, toolpath, snapshotPng }) => createOperationBookletPdf({
          project: captured.project,
          operation: captured.operation,
          tool,
          toolpath,
          snapshotPng,
        }),
        save: (pdfBytes) => platform.saveBinaryFile(
          bookletFileName(captured.project, captured.operation),
          pdfBytes,
          'pdf',
          'application/pdf',
        ),
        yieldToPaint: afterNextPaint,
      }, (stage) => {
        setBookletExportStage(stage)
        showMessage(camT(BOOKLET_STAGE_MESSAGE_KEYS[stage]))
      })
      showMessage(outcome.status === 'exported'
        ? camT('cam.booklet.exported', { path: outcome.path })
        : outcome.status === 'cancelled' ? camT('cam.booklet.cancelled') : camT('cam.booklet.failed'))
    } catch (error) {
      showMessage(error instanceof Error ? error.message : camT('cam.booklet.failed'))
    } finally {
      setExportingBookletOperationId(null)
      setBookletExportStage(null)
    }
  }

  function renderOperationProperties() {
    if (!selectedOperation) {
      return <div className="panel-empty">{camT('cam.panel.emptyOperation')}</div>
    }
    const operation = selectedOperation
    const root = operation.chainLink ? project.operations.find((candidate) => candidate.id === operation.chainLink?.rootId) : null
    // The operation's own setup, not the workspace's face: a reference picture
    // describes where this operation cuts.
    const operationSetup = setupForOperation(project, operation) ?? currentSetup
    const operationFace = setupFace(operationSetup)
    const otherLayer = !!project.bands && operationSetup.band !== currentSetup.band
    const operationTool = selectedOperationTool
      ? normalizeToolForProject(selectedOperationTool, project)
      : null
    const operationToolInUnits = toolInProjectUnits(selectedOperationTool, project.meta.units)
    const ballRadius = operationTool?.type === 'ball_endmill'
      ? operationTool.radius
      : operationTool?.type === 'tapered_ball_endmill'
        ? (operationTool.taperedBall?.tipRadius ?? operationToolInUnits?.tipRadius ?? null)
        : null
    const slopeThreshold = operation.finishSlopeMin ?? DEFAULT_WATERLINE_STEEP_SLOPE_DEGREES
    const impliedScallop = (spacing: number): string | null => {
      if (ballRadius === null) return null
      const height = spacingToScallopHeight(ballRadius, spacing)
      return height === null ? null : formatScallopHeight(height, project.meta.units)
    }
    const stepoverScallop = impliedScallop(
      operation.stepover * (operationToolInUnits ? toolTipDiameterInUnits(operationToolInUnits) : (operationTool?.diameter ?? 0)),
    )
    const adaptiveScallop = impliedScallop(selectedOperationWaterlineSpacing)
    const slopeSin = Math.sin(slopeThreshold * Math.PI / 180)
    const stepdownScallop = slopeSin > 0 ? impliedScallop(operation.stepdown / slopeSin) : null
    // Shared predicates, not second spellings of them: generation, this panel's
    // field visibility, and the channel-width readout must agree exactly.
    const isTrochoidalRoughEdge = isTrochoidalEdgeRoughing(operation)
    const isTrochoidalOp = isTrochoidalOperation(operation)
    const trochoidalTool = selectedOperationTool && selectedOperationTool.units !== project.meta.units
      ? convertToolUnits(selectedOperationTool, project.meta.units)
      : selectedOperationTool
    const trochoidalToolDiameter = trochoidalTool?.diameter ?? 0
    const trochoidalAdvance = operation.trochoidalAdvance ?? 0.1
    // Undefined means "follow the tool". Only an explicit edit pins the value,
    // so swapping cutters re-derives the channel instead of leaving a width
    // that belonged to the previous tool.
    const trochoidalCutWidth = operation.trochoidalCutWidth ?? trochoidalToolDiameter * 1.5
    const trochoidalCutWidthFloor = trochoidalToolDiameter * 1.15
    // A pinned width can fall under the floor when the tool grows. The engine
    // refuses to generate in that case, so say so at the field rather than
    // leaving the user to find it in the warnings list.
    const trochoidalCutWidthBelowFloor = isTrochoidalOp
      && trochoidalToolDiameter > 0
      && trochoidalCutWidth < trochoidalCutWidthFloor
    // Countersink (issue #489). The depth is derived, never entered: it comes
    // from the requested mouth diameter and the V-bit's included angle. Both the
    // normalization and the formula are the engine's own, so the number shown
    // here is the number that will be cut.
    const countersinkTool = isCountersinkDrill(operation) && operationTool
      ? operationTool
      : null
    const countersinkDiameter = operation.countersinkDiameter ?? 0
    const countersinkAngle = countersinkTool?.type === 'v_bit' ? countersinkTool.vBitAngle : null
    const countersinkDepth = countersinkAngle !== null && countersinkDiameter > 0
      ? countersinkTipDepth(countersinkDiameter, countersinkAngle)
      : null
    // The two conditions the operator can fix at this field. Everything else the
    // engine rejects (per-target hole size, max cut depth) surfaces in the
    // warnings list, which already renders below.
    const countersinkNeedsVBit = countersinkTool !== null && countersinkTool.type !== 'v_bit'
    const countersinkExceedsTool = countersinkTool?.type === 'v_bit'
      && countersinkDiameter > countersinkTool.diameter
    const entryStrategy = resolvedEntryStrategy(operation)
    const entryLabels = {
      plunge: camT('cam.operation.entryPlunge'),
      helix: camT('cam.operation.entryHelix'),
      ramp: camT('cam.operation.entryRamp'),
    }
    const flatBottomSettings = operation.flatBottomVCarve
    const flatBottomPocketChoices = flatBottomSettings ? flatBottomEnclosingPockets(project, operation.target) : []
    const flatBottomPass = flatBottomSettings || root?.flatBottomVCarve
    const updateFlatBottom = (patch: Partial<FlatBottomVCarveSettings>) => {
      if (flatBottomSettings) updateOperation(operation.id, { flatBottomVCarve: { ...flatBottomSettings, ...patch } })
    }

    // One renderer per registry row. The `Record<OperationFieldId, …>` makes the
    // pairing exhaustive: a field declared in `operationFields.ts` without a
    // renderer here (or the reverse) fails to compile, so the declared order can
    // never drift from what is actually drawn.
    const fieldRenderers: Record<OperationFieldId, () => ReactNode> = {
      name: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.name')}</span>
          <DraftTextInput value={operation.name} onCommit={(value) => updateOperation(operation.id, { name: value })} />
        </label>
      ),
      description: () => (
        <OperationNoteField
          key={operation.id}
          value={operation.description ?? ''}
          onCommit={(value) => updateOperation(operation.id, { description: value })}
        />
      ),
      kind: () => (
        <div className="properties-field">
          <span>{camT('cam.operation.kind')}</span>
          <span className="properties-value">{operationKindLabel(operation.kind)}</span>
        </div>
      ),
      pass: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.pass')}</span>
          <Select
            value={operation.pass}
            options={[
              { value: 'rough', label: camT('cam.pass.rough') },
              { value: 'finish', label: camT('cam.pass.finish') },
            ]}
            onChange={(value) => updateOperation(operation.id, { pass: value })}
          />
        </label>
      ),
      maxCarveDepth: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.maxCarveDepth')}</span>
          <DraftLengthInput
            value={operation.maxCarveDepth}
            units={project.meta.units}
            min={0.0001}
            onCommit={(value) => updateOperation(operation.id, { maxCarveDepth: value })}
          />
          <OperationParameterReference kind="maxDepth" />
        </label>
      ),
      carveDepth: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.carveDepth')}</span>
          <DraftLengthInput
            value={operation.carveDepth}
            units={project.meta.units}
            min={0.0001}
            onCommit={(value) => updateOperation(operation.id, { carveDepth: value })}
          />
          <OperationParameterReference kind="maxDepth" />
        </label>
      ),
      target: () => operation.chainLink ? (
        <div className="properties-field">
          <span>{camT('cam.operation.targetSource')}</span>
          <span className="properties-value">{root?.name}</span>
        </div>
      ) : (
        <>
          {/* Two siblings in one fragment need distinct keys, or React reports
              a duplicated child for every selected operation. */}
          <SetupOperationControls key={`${operation.id}:controls`} operation={operation} requestToolpath={requestToolpath} />
          <OperationCuts key={`${operation.id}:cuts`} project={project} operation={operation} />
          {flatBottomPreview ? (
            <div className="properties-field">
              <span>{camT('cam.flatBottom.floorDepth')}</span>
              <span className="properties-value">{formatLength(flatBottomPreview.floorDepth, project.meta.units)}</span>
            </div>
          ) : null}
          {flatBottomSettings && flatBottomPocketChoices.length > 1 ? (
            <label className="properties-field">
              <span>{camT('cam.flatBottom.enclosingPocket')}</span>
              <Select value={flatBottomSettings.enclosingPocketId ?? ''} options={[
                { value: '', label: camT('cam.flatBottom.choosePocket') },
                ...flatBottomPocketChoices.map(({ id, name }) => ({ value: id, label: name })),
              ]} onChange={(id) => updateFlatBottom({ enclosingPocketId: id || undefined, excludedWallIds: undefined })} />
            </label>
          ) : null}
          {selectedOperationTargetsRegion ? (
            <div className="cam-region-note">
              <span className="cam-region-note__badge">{camT('cam.regionNote.badge')}</span>
              <span>{camT('cam.regionNote.text')}</span>
            </div>
          ) : null}
        </>
      ),
      targetSource: () => operation.chainLink ? null : (
        <>
          {/* #1096: the same target control every other operation has. For a
              rotary operation the selected model narrows the target and a
              selected closed Around region joins it as the mask that limits
              where the operation may cut; with nothing selected the operation
              keeps its target. An update needs a real selection, so a stray
              click cannot reset the target to every model. The Cuts list above
              removes a model the user no longer wants (issue #1112 I). */}
          <div className="properties-field">
            <span>{camT('cam.operation.targetSource')}</span>
            <button
              className="feat-btn"
              type="button"
              title={operation.flatBottomVCarve ? camT('cam.flatBottom.selectTarget') : getOperationTargetUpdateHint(project, selection, operation) ?? undefined}
              onClick={handleApplySelectionToOperation}
            >
              {camT('cam.operation.useCurrentSelection')}
            </button>
            {selectionUpdateConfirm === operation.id ? (
              <span className="cam-field-message cam-field-message--success">{camT('cam.operation.targetUpdated')}</span>
            ) : targetUpdateMessage
              && targetUpdateMessage.operationId === operation.id
              && targetUpdateMessage.selectionKey === selectionKey ? (
              <span className="cam-field-message">{targetUpdateMessage.text}</span>
            ) : null}
          </div>
        </>
      ),
      restMachining: () => (
        <div className="properties-field">
          <span>{camT('cam.operation.restMachining')}</span>
          <button
            className="feat-btn"
            type="button"
            disabled={isTrochoidalRoughEdge}
            title={isTrochoidalRoughEdge ? camT('cam.operation.restTrochoidalUnavailable') : undefined}
            onClick={handleCreateRestOperation}
          >
            {camT('cam.operation.createRestOp')}
          </button>
          {isTrochoidalRoughEdge ? (
            <span className="cam-field-message">{camT('cam.operation.restTrochoidalUnavailable')}</span>
          ) : null}
          {operationActionMessage?.operationId === operation.id ? (
            <span className="cam-field-message">{operationActionMessage.text}</span>
          ) : null}
        </div>
      ),
      // #960: adding tabs is milling authoring, so a plasma machine does not
      // offer it. Tabs the project already has stay listed and editable in the
      // feature tree.
      tabs: () => showsMillingAuthoring(machine) ? (
        <div className="properties-field">
          <span>{camT('cam.operation.tabs')}</span>
          <button className="feat-btn" type="button" disabled={otherLayer} onClick={handleAutoPlaceTabs}>
            {camT('cam.operation.autoPlaceTabs')}
          </button>
          {otherLayer ? (
            <span className="cam-field-message" role="status">{camT('cam.bands.activateForTabs', { setup: operationSetup.name })}</span>
          ) : noTabPlacement === operation.id && (
            <span className="cam-field-message" role="status">{camT('cam.bands.noTabs')}</span>
          )}
        </div>
      ) : null,
      tool: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.tool')}</span>
          <Select
            value={operation.toolRef ?? ''}
            options={[
              { value: '', label: camT('cam.operation.noTool') },
              ...project.tools.filter((tool) => ((tool.type === 'bowl_tray' || tool.type === 'point_roundover' || tool.type === 'tapered_ball_endmill') && tool.id === operation.toolRef)
                || (isToolCompatibleWithOperation(tool, operation.kind)
                && (tool.type !== 'bowl_tray' || project.meta.projectType === 'milling')
                && (tool.type !== 'point_roundover' || supportsPointRoundover(project, operation))
                && (tool.type !== 'tapered_ball_endmill' || supportsTaperedBall(project, operation))
                && (!flatBottomPass || tool.type === (operation.chainLink?.role === 'required' ? 'v_bit' : 'flat_endmill'))
                && (operation.kind !== 'v_carve' && operation.kind !== 'v_carve_medial' || tool.type === 'v_bit'))).map((tool) => ({
                value: tool.id,
                label: tool.type === 'plasma' ? tool.name
                  : `${tool.name} · ${toolNumberLabel(tool.number, projectToolNumber(project.tools, tool.id))}`,
              })),
            ]}
            onChange={(newToolId) => {
              const id = newToolId || null
              const newTool = id ? project.tools.find((t) => t.id === id) ?? null : null
              const toolInProjectUnits = newTool && newTool.units !== project.meta.units
                ? convertToolUnits(newTool, project.meta.units)
                : newTool
              const isVCarve = operation.kind === 'v_carve' || operation.kind === 'v_carve_medial'
              const waterlineSpacing = operation.kind === 'finish_surface' && operation.pocketPattern === 'waterline'
                ? defaultWaterlineAdaptiveSpacing(newTool, project.meta.units)
                : 0
              updateOperation(operation.id, {
                toolRef: id,
                ...(toolInProjectUnits ? {
                  feed: toolInProjectUnits.defaultFeed,
                  plungeFeed: toolInProjectUnits.defaultPlungeFeed,
                  ...(operation.kind !== 'finish_surface_cleanup'
                    ? { stepdown: toolInProjectUnits.defaultStepdown }
                    : {}),
                  stepover: toolDefaultStepover(toolInProjectUnits),
                  rpm: toolInProjectUnits.defaultRpm,
                  ...(isVCarve && toolInProjectUnits.maxCutDepth > 0 ? {
                    maxCarveDepth: toolInProjectUnits.maxCutDepth,
                  } : {}),
                  ...(waterlineSpacing > 0 ? {
                    waterlineMicroStepover: waterlineSpacing,
                  } : {}),
                } : {}),
              })
            }}
          />
        </label>
      ),
      enabled: () => (
        <label className="properties-check">
          <input
            type="checkbox"
            checked={operation.enabled}
            disabled={Boolean(operation.chainLink)}
            onChange={(event) => updateOperation(operation.id, { enabled: event.target.checked })}
          />
          <span>{camT('cam.operation.enabled')}</span>
        </label>
      ),
      arcFitting: () => (
        <label className="properties-check">
          <input
            type="checkbox"
            checked={operation.arcFittingEnabled ?? true}
            onChange={(event) => updateOperation(operation.id, { arcFittingEnabled: event.target.checked })}
            title={camT('cam.operation.arcFittingTip')}
          />
          <span>{camT('cam.operation.arcFitting')}</span>
        </label>
      ),
      stepdown: () => (
        <>
          <label className="properties-field">
            <span>{camT('cam.operation.stepdown')}</span>
            <DraftLengthInput
              value={operation.stepdown}
              units={project.meta.units}
              min={0.0001}
              onCommit={(value) => updateOperation(operation.id, {
                stepdown: value,
                ...(operation.kind === 'finish_surface' ? { finishScallopHeight: 0 } : {}),
              })}
            />
            <OperationParameterReference kind="stepdown" />
          </label>
          {operation.kind === 'finish_surface' && stepdownScallop !== null ? (
            <span className="properties-hint">
              {camT('cam.operation.impliedScallopAtSlope', { value: stepdownScallop, angle: slopeThreshold })}
            </span>
          ) : null}
        </>
      ),
      edgeStrategy: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.edgeStrategy')}</span>
          <Select
            value={operation.edgeStrategy ?? 'contour'}
            options={[
              { value: 'contour', label: camT('cam.operation.edgeStrategyContour') },
              { value: 'trochoidal', label: camT('cam.operation.edgeStrategyTrochoidal') },
            ]}
            // Write only the strategy. Cut width and advance stay
            // undefined until the user edits them so they keep
            // tracking the assigned tool, and machiningOrder is left
            // alone so switching back to Contour does not silently
            // discard the user's choice (trochoidal ignores it).
            onChange={(edgeStrategy) => updateOperation(operation.id, { edgeStrategy })}
          />
          <OperationParameterReference kind="edgeStrategy" variant={operation.edgeStrategy ?? 'contour'} />
        </label>
      ),
      carveStrategy: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.carveStrategy')}</span>
          <Select
            value={operation.carveStrategy ?? 'direct'}
            options={[
              { value: 'direct', label: camT('cam.operation.carveStrategyDirect') },
              { value: 'trochoidal', label: camT('cam.operation.carveStrategyTrochoidal') },
            ]}
            onChange={(carveStrategy) => updateOperation(operation.id, { carveStrategy })}
          />
          <OperationParameterReference kind="edgeStrategy" variant={operation.carveStrategy === 'trochoidal' ? 'trochoidal' : 'contour'} />
        </label>
      ),
      trochoidalCutWidth: () => (
        <>
          <label className="properties-field">
            <span>{camT('cam.operation.trochoidalCutWidth')}</span>
            <DraftLengthInput
              value={trochoidalCutWidth}
              units={project.meta.units}
              min={Math.max(0.0001, trochoidalCutWidthFloor)}
              onCommit={(value) => updateOperation(operation.id, { trochoidalCutWidth: value })}
            />
            <OperationParameterReference kind="trochoidalCutWidth" />
          </label>
          {trochoidalCutWidthBelowFloor ? (
            <div className="properties-field">
              <span />
              <span className="cam-field-message">
                {camT('cam.operation.trochoidalCutWidthBelowFloor', {
                  minimum: formatLength(trochoidalCutWidthFloor, project.meta.units),
                })}
              </span>
            </div>
          ) : null}
        </>
      ),
      trochoidalAdvance: () => (
        <>
          <label className="properties-field">
            <span>{camT('cam.operation.trochoidalAdvancePercent')}</span>
            {/* Percent of tool diameter is the only stored form. An
                absolute-distance twin fought this field: each wrote
                the same ratio back through a rounded display, so
                editing either nudged the other. The distance is
                shown derived instead. */}
            <DraftNumberInput
              value={trochoidalAdvance * 100}
              min={1}
              max={100}
              onCommit={(value) => updateOperation(operation.id, {
                trochoidalAdvance: Math.min(1, Math.max(0.01, value / 100)),
              })}
            />
            <OperationParameterReference kind="trochoidalAdvance" />
          </label>
          <div className="properties-field">
            <span>{camT('cam.operation.trochoidalAdvanceDistance')}</span>
            <span className="cam-field-derived">
              {formatLength(trochoidalAdvance * trochoidalToolDiameter, project.meta.units)}
            </span>
          </div>
        </>
      ),
      trochoidalCarveChannel: () => (
        <>
          <div className="properties-field">
            <span>{camT('cam.operation.carveChannelWidth')}</span>
            <span className="cam-field-derived">{formatLength(trochoidalCutWidth, project.meta.units)}</span>
          </div>
          <div className="properties-field">
            <span />
            <span className="cam-field-message">
              {camT('cam.operation.carveChannelWidthNote', { width: formatLength(trochoidalCutWidth, project.meta.units) })}
            </span>
          </div>
          {trochoidalTool?.type === 'v_bit' ? (
            <div className="properties-field">
              <span />
              <span className="cam-field-message">
                {camT('cam.operation.carveTrochoidalNeedsConstantDiameterTool')}
              </span>
            </div>
          ) : null}
        </>
      ),
      scallopHeight: () => operation.pocketPattern === 'constant_scallop' && ballRadius !== null ? (
        <ScallopHeightField
          key={`${operation.id}:${ballRadius}:${operation.finishScallopHeight}:${operation.stepover}:${project.meta.units}`}
          height={operation.finishScallopHeight}
          radius={ballRadius}
          legacySpacing={operation.stepover * (operationToolInUnits ? toolTipDiameterInUnits(operationToolInUnits) : (operationTool?.diameter ?? ballRadius * 2))}
          units={project.meta.units}
          onCommit={(value) => updateOperation(operation.id, { finishScallopHeight: value })}
        />
      ) : (
        <>
          <label className="properties-field" title={camT('cam.operation.scallopHeightTooltip')}>
            <span>{camT('cam.operation.scallopHeight')}</span>
            <DraftLengthInput
              value={operation.finishScallopHeight ?? 0}
              units={project.meta.units}
              min={0}
              max={ballRadius ?? undefined}
              format={formatStoredScallopHeight}
              onCommit={(value) => updateOperation(operation.id, { finishScallopHeight: value })}
            />
            <OperationParameterReference kind="scallopHeight" />
          </label>
          <span className="properties-hint">{camT('cam.operation.scallopHeightZeroHint')}</span>
          {operation.pocketPattern === 'waterline' && operation.finishSlopeMin === undefined ? (
            <span className="properties-hint">
              {camT('cam.operation.scallopWaterlineAssumption', {
                angle: DEFAULT_WATERLINE_STEEP_SLOPE_DEGREES,
              })}
            </span>
          ) : null}
        </>
      ),
      stepover: () => (
        <>
          <label
            className="properties-field"
            // A rotary stepover measures a different distance depending on the
            // Passes choice: round the bar in along mode, along it in around
            // mode (#1045 slice B). The field keeps its name in both.
            title={isRotaryOperationKind(operation.kind)
              ? camT(operation.rotaryPassDirection === 'around'
                ? 'cam.rotary.stepoverAroundTooltip'
                : 'cam.rotary.stepoverAlongTooltip')
              : undefined}
          >
            <span>
              {operation.kind === 'v_carve'
                ? camT('cam.operation.contourSpacing')
                : camT('cam.operation.stepoverRatio')}
            </span>
            <DraftNumberInput
              value={operation.stepover}
              min={0.001}
              onCommit={(value) => updateOperation(operation.id, {
                stepover: value,
                ...(operation.kind === 'finish_surface' ? { finishScallopHeight: 0 } : {}),
              })}
            />
            <OperationParameterReference kind="stepover" />
          </label>
          {operation.kind === 'finish_surface' && stepoverScallop !== null ? (
            <span className="properties-hint">
              {camT('cam.operation.impliedScallop', { value: stepoverScallop })}
            </span>
          ) : null}
          {operationTool?.bowlTray && !isTrochoidalPocket(operation) && (
            <span className="properties-hint">{camT('cam.operation.bowlTrayStepover', {
              ratio: (operationTool.bowlTray.flatRadius / operationTool.radius).toFixed(3),
            })}</span>
          )}
          {/* Trochoidal measures the stepover against the CHANNEL, not the
              cutter, so the same number means a different distance than it does
              on every other pattern. The resolved pitch says which, at the
              field, rather than leaving it to be inferred. */}
          {isTrochoidalPocket(operation) && trochoidalCutWidth > 0 ? (
            <div className="properties-field">
              <span />
              <span className="cam-field-message">
                {camT('cam.operation.trochoidalRingPitch', {
                  pitch: formatLength(trochoidalCutWidth * operation.stepover, project.meta.units),
                  width: formatLength(trochoidalCutWidth, project.meta.units),
                })}
              </span>
            </div>
          ) : null}
        </>
      ),
      entryStrategy: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.entryStrategy')}</span>
          <Select<EntryStrategy>
            value={entryStrategy}
            options={[
              { value: 'plunge', label: entryLabels.plunge },
              { value: 'helix', label: entryLabels.helix },
              ...(isTrochoidalOp ? [] : [{ value: 'ramp' as EntryStrategy, label: entryLabels.ramp }]),
            ]}
            onChange={(value) => updateOperation(operation.id, { entryStrategy: value })}
          />
          <OperationParameterReference kind="entryStrategy" variant={entryStrategy} />
        </label>
      ),
      entryRampAngle: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.entryRampAngle')}</span>
          <DraftNumberInput
            value={operation.entryRampAngle ?? 5}
            min={0.1}
            max={45}
            onCommit={(value) => updateOperation(operation.id, {
              entryRampAngle: Math.min(45, Math.max(0.1, value)),
            })}
          />
          <OperationParameterReference kind="entryRampAngle" />
        </label>
      ),
      entryHelixDiameter: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.entryHelixDiameter')}</span>
          <DraftNumberInput
            value={operation.entryHelixDiameterPercent ?? 80}
            min={1}
            max={100}
            onCommit={(value) => updateOperation(operation.id, {
              entryHelixDiameterPercent: Math.min(100, Math.max(1, value)),
            })}
          />
          <OperationParameterReference kind="entryHelixDiameter" />
        </label>
      ),
      pattern: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.pattern')}</span>
          <Select
            value={operation.pocketPattern}
            // The offered patterns are the kind's own, and the kind's own is
            // `OPERATION_PATTERN_SUPPORT` — the same table the generators
            // dispatch on, so a pattern can never be offered by a kind that
            // does not implement it (issue #609).
            options={offeredPocketPatterns(operation.kind).map((pattern) => ({
              value: pattern,
              label: pocketPatternLabel(pattern),
            }))}
            onChange={(value) => {
              const waterlineSpacing = value === 'waterline'
                ? defaultWaterlineAdaptiveSpacing(selectedOperationTool, project.meta.units)
                : 0
              // Trochoidal spaces its rings by the channel width, not the tool
              // diameter, so the contour-tuned stepover means something different
              // here. Retune it on the switch, where the user can see the new
              // number in the field and edit it.
              const trochoidalStepover = value === 'trochoidal' && operation.pocketPattern !== 'trochoidal'
                ? TROCHOIDAL_RING_STEPOVER
                : 0
              updateOperation(operation.id, {
                pocketPattern: value,
                ...(waterlineSpacing > 0 && !(operation.waterlineMicroStepover && operation.waterlineMicroStepover > 0)
                  ? { waterlineMicroStepover: waterlineSpacing }
                  : {}),
                ...(trochoidalStepover > 0 ? { stepover: trochoidalStepover } : {}),
              })
            }}
          />
          <OperationParameterReference kind="pattern" variant={operation.pocketPattern} />
        </label>
      ),
      rasterAngle: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.angle')}</span>
          <DraftNumberInput
            value={operation.pocketAngle}
            onCommit={(value) => updateOperation(operation.id, { pocketAngle: value })}
          />
          <OperationParameterReference kind="rasterAngle" />
        </label>
      ),
      cutDirection: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.cutDirection')}</span>
          <Select
            value={operation.cutDirection ?? 'conventional'}
            options={[
              { value: 'conventional', label: camT('cam.operation.conventional') },
              { value: 'climb', label: camT('cam.operation.climb') },
            ]}
            onChange={(value) => updateOperation(operation.id, { cutDirection: value })}
          />
          <OperationParameterReference kind="cutDirection" variant={operation.cutDirection ?? 'conventional'} />
        </label>
      ),
      machiningOrder: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.machiningOrder')}</span>
          <Select
            value={operation.machiningOrder ?? 'level_first'}
            options={[
              { value: 'feature_first', label: camT('cam.operation.featureFirst') },
              { value: 'level_first', label: camT('cam.operation.levelFirst') },
            ]}
            onChange={(value) => updateOperation(operation.id, { machiningOrder: value })}
          />
          <OperationParameterReference kind="machiningOrder" variant={operation.machiningOrder ?? 'level_first'} />
        </label>
      ),
      movesBetweenCuts: () => {
        const projectSetting = project.meta.movesBetweenCuts ?? 'stay_down'
        const label = { stay_down: camT('cam.operation.stayDown'), full_retract: camT('cam.operation.fullRetract') }
        return (
          <label className="properties-field">
            <span>{camT('cam.operation.movesBetweenCuts')}</span>
            <Select<'project' | 'stay_down' | 'full_retract'>
              value={operation.movesBetweenCuts ?? 'project'}
              options={[
                { value: 'project', label: camT('cam.operation.projectSetting', { value: label[projectSetting] }) },
                { value: 'stay_down', label: label.stay_down },
                { value: 'full_retract', label: label.full_retract },
              ]}
              onChange={(value) => updateOperation(operation.id, { movesBetweenCuts: value === 'project' ? undefined : value })}
            />
            <OperationParameterReference kind="movesBetweenCuts" variant={operation.movesBetweenCuts ?? projectSetting} />
          </label>
        )
      },
      roundOutsideCorners: () => (
        <label className="properties-check">
          <input
            type="checkbox"
            checked={operation.roundOutsideCorners ?? false}
            onChange={(event) => updateOperation(operation.id, { roundOutsideCorners: event.target.checked })}
          />
          <span>{camT('cam.operation.roundOutsideCorners')}</span>
        </label>
      ),
      roundLinkCorners: () => (
        <label className="properties-check">
          <input
            type="checkbox"
            checked={operation.roundLinkCorners ?? false}
            onChange={(event) => updateOperation(operation.id, { roundLinkCorners: event.target.checked })}
          />
          <span>{camT('cam.operation.roundLinkCorners')}</span>
        </label>
      ),
      cleanWallCorners: () => (
        <label
          className="properties-check"
          title={camT('cam.operation.cleanWallCornersTooltip')}
        >
          <input
            type="checkbox"
            checked={operation.cleanWallCorners ?? false}
            onChange={(event) => updateOperation(operation.id, { cleanWallCorners: event.target.checked })}
          />
          <span>{camT('cam.operation.cleanWallCorners')}</span>
        </label>
      ),
      cornerRelief: () => (
        <label
          className="properties-field"
          title={camT('cam.operation.cornerReliefTooltip')}
        >
          <span>{camT('cam.operation.cornerRelief')}</span>
          <Select
            value={operation.cornerRelief ?? 'none'}
            options={[
              { value: 'none', label: camT('cam.operation.cornerReliefNone') },
              { value: 'dogbone', label: camT('cam.operation.cornerReliefDogbone') },
              { value: 't_bone', label: camT('cam.operation.cornerReliefTBone') },
              { value: 'longest_edge', label: camT('cam.operation.cornerReliefLongestEdge') },
            ]}
            onChange={(value) => updateOperation(operation.id, { cornerRelief: value })}
          />
          <OperationParameterReference
            kind="cornerRelief"
            variant={operation.cornerRelief ?? 'none'}
          />
        </label>
      ),
      drillType: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.drillType')}</span>
          <Select
            value={operation.drillType ?? 'simple'}
            options={[
              { value: 'simple', label: drillTypeLabel('simple') },
              { value: 'peck', label: drillTypeLabel('peck') },
              { value: 'dwell', label: drillTypeLabel('dwell') },
              { value: 'chip_breaking', label: drillTypeLabel('chip_breaking') },
              { value: 'helical', label: drillTypeLabel('helical') },
              { value: 'countersink', label: drillTypeLabel('countersink') },
            ]}
            onChange={(value) => updateOperation(operation.id, { drillType: value })}
          />
          <OperationParameterReference kind="drillType" variant={operation.drillType ?? 'simple'} />
        </label>
      ),
      peckDepth: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.peckDepth')}</span>
          <DraftLengthInput
            value={operation.peckDepth ?? 0}
            units={project.meta.units}
            min={0}
            onCommit={(value) => updateOperation(operation.id, { peckDepth: value })}
          />
          <OperationParameterReference kind="peckDepth" />
        </label>
      ),
      dwellTime: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.dwellTime')}</span>
          <DraftNumberInput
            value={operation.dwellTime ?? 0}
            min={0}
            onCommit={(value) => updateOperation(operation.id, { dwellTime: value })}
          />
          <OperationParameterReference kind="dwell" />
        </label>
      ),
      countersinkDiameter: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.countersinkDiameter')}</span>
          <DraftLengthInput
            value={countersinkDiameter}
            units={project.meta.units}
            min={0}
            onCommit={(value) => updateOperation(operation.id, { countersinkDiameter: value })}
          />
          <OperationParameterReference kind="countersinkDiameter" />
        </label>
      ),
      countersinkDepth: () => (
        <>
          <div className="properties-field">
            <span>{camT('cam.operation.countersinkDepth')}</span>
            <span className="cam-field-derived">
              {countersinkDepth !== null ? formatLength(countersinkDepth, project.meta.units) : '—'}
            </span>
          </div>
          {countersinkNeedsVBit ? (
            <div className="properties-field">
              <span />
              <span className="cam-field-message">{camT('cam.operation.countersinkNeedsVBit')}</span>
            </div>
          ) : null}
          {countersinkExceedsTool ? (
            <div className="properties-field">
              <span />
              <span className="cam-field-message">
                {camT('cam.operation.countersinkExceedsTool', {
                  toolDiameter: formatLength(countersinkTool?.diameter ?? 0, project.meta.units),
                })}
              </span>
            </div>
          ) : null}
        </>
      ),
      xyLeadStrategy: () => (
        <label
          className="properties-field"
          title={camT('cam.operation.xyLeadStrategyTooltip')}
        >
          <span>{camT('cam.operation.xyLeadStrategy')}</span>
          <Select<XyLeadStrategy>
            value={operation.xyLeadStrategy ?? 'none'}
            options={[
              { value: 'none', label: camT('cam.operation.xyLeadNone') },
              { value: 'arc', label: camT('cam.operation.xyLeadArc') },
            ]}
            onChange={(value) => updateOperation(operation.id, { xyLeadStrategy: value })}
          />
          <OperationParameterReference kind="xyLeadStrategy" variant={operation.xyLeadStrategy ?? 'none'} />
        </label>
      ),
      retractHeight: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.retractHeight')}</span>
          <DraftLengthInput
            value={operation.retractHeight ?? defaultRetractOffset(project.meta.units)}
            units={project.meta.units}
            // A distance above the material surface (issue #481), so it cannot
            // be negative; the generator clamps negatives to the surface anyway.
            min={0}
            onCommit={(value) => updateOperation(operation.id, { retractHeight: value })}
          />
          <OperationParameterReference kind="retractHeight" />
        </label>
      ),
      finishWalls: () => (
        <label className="properties-check">
          <input
            type="checkbox"
            checked={operation.finishWalls}
            onChange={(event) => updateOperation(operation.id, { finishWalls: event.target.checked })}
          />
          <span>{camT('cam.operation.finishWalls')}</span>
          <OperationParameterReference kind="finishWalls" />
        </label>
      ),
      finishFloor: () => (
        <label className="properties-check">
          <input
            type="checkbox"
            checked={operation.finishFloor}
            onChange={(event) => updateOperation(operation.id, { finishFloor: event.target.checked })}
          />
          <span>{camT('cam.operation.finishFloor')}</span>
          <OperationParameterReference kind="finishFloor" />
        </label>
      ),
      feed: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.feed')}</span>
          <DraftLengthInput
            value={operation.feed}
            units={project.meta.units}
            min={0.0001}
            onCommit={(value) => updateOperation(operation.id, { feed: value })}
          />
          <OperationParameterReference kind="feed" />
        </label>
      ),
      plungeFeed: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.plungeFeed')}</span>
          <DraftLengthInput
            value={operation.plungeFeed}
            units={project.meta.units}
            min={0.0001}
            onCommit={(value) => updateOperation(operation.id, { plungeFeed: value })}
          />
          <OperationParameterReference kind="plungeFeed" />
        </label>
      ),
      slotFeed: () => (
        <label
          className="properties-field"
          title={camT('cam.operation.slotFeedTooltip')}
        >
          <span>{camT('cam.operation.slotFeed')}</span>
          <DraftNumberInput
            value={operation.pocketSlotFeedPercent ?? 100}
            min={1}
            max={100}
            onCommit={(value) => updateOperation(operation.id, {
              pocketSlotFeedPercent: Math.min(100, Math.max(1, Math.round(value))),
            })}
          />
          <OperationParameterReference kind="slotFeed" />
        </label>
      ),
      engagementMode: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.engagementMode')}</span>
          <Select
            value={operation.pocketFeedReduction ?? 'slots_only'}
            options={[
              { value: 'slots_only', label: camT('cam.operation.engagementModeLegacy') },
              { value: 'engagement', label: camT('cam.operation.engagementModeEngagementFeed') },
            ]}
            onChange={(value) => updateOperation(operation.id, { pocketFeedReduction: value })}
          />
          <OperationParameterReference
            kind="engagementMode"
            variant={operation.pocketFeedReduction ?? 'slots_only'}
          />
        </label>
      ),
      rpm: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.rpm')}</span>
          <DraftNumberInput
            value={operation.rpm}
            min={1}
            onCommit={(value) => updateOperation(operation.id, { rpm: Math.round(value) })}
          />
          <OperationParameterReference kind="rpm" />
        </label>
      ),
      stockToLeaveRadial: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.stockToLeaveRadial')}</span>
          <DraftLengthInput
            value={operation.stockToLeaveRadial}
            units={project.meta.units}
            min={0}
            onCommit={(value) => updateOperation(operation.id, { stockToLeaveRadial: value })}
          />
          {/* On a rotary operation the cleared wall is the bar's circumference,
              so the leave is drawn across a radial cross-section; any other
              operation on Around keeps the pocket picture with its radial-wall
              note (#1112 decisions 7.10, 8.16). */}
          <OperationParameterReference
            kind="stockRadial"
            variant={stockRadialRefVariant(operation, operationFace)}
          />
        </label>
      ),
      slopeFilter: () => <SurfaceSlopeFields operation={operation} onPatch={(patch) => updateOperation(operation.id, patch)} />,
      adaptiveRefinement: () => (
        <label
          className="properties-check"
          title={camT('cam.operation.adaptiveRefinementTooltip')}
        >
          <input
            type="checkbox"
            checked={operation.waterlineAdaptiveRefinement ?? true}
            onChange={(event) => {
              const enabled = event.target.checked
              const waterlineSpacing = defaultWaterlineAdaptiveSpacing(selectedOperationTool, project.meta.units)
              updateOperation(operation.id, {
                waterlineAdaptiveRefinement: enabled,
                ...(enabled
                  && waterlineSpacing > 0
                  && !(operation.waterlineMicroStepover && operation.waterlineMicroStepover > 0)
                  ? { waterlineMicroStepover: waterlineSpacing }
                  : {}),
              })
            }}
          />
          <span>{camT('cam.operation.adaptiveRefinement')}</span>
          <OperationParameterReference kind="adaptiveRefinement" />
        </label>
      ),
      adaptiveSpacing: () => (
        <>
          <label
            className="properties-field"
            title={camT('cam.operation.adaptiveSpacingTooltip')}
          >
            <span>{camT('cam.operation.adaptiveSpacing')}</span>
            <DraftLengthInput
              value={selectedOperationWaterlineSpacing}
              units={project.meta.units}
              min={0.0001}
              onCommit={(value) => updateOperation(operation.id, {
                waterlineMicroStepover: value,
                finishScallopHeight: 0,
              })}
            />
            <OperationParameterReference kind="adaptiveSpacing" />
          </label>
          {adaptiveScallop !== null ? (
            <span className="properties-hint">
              {camT('cam.operation.impliedScallop', { value: adaptiveScallop })}
            </span>
          ) : null}
        </>
      ),
      maxRings: () => (
        <label
          className="properties-field"
          title={camT('cam.operation.maxRingsTooltip')}
        >
          <span>{camT('cam.operation.maxRingsBand')}</span>
          <DraftNumberInput
            value={operation.waterlineMaxRingsPerBand ?? 0}
            min={0}
            max={512}
            onCommit={(value) => updateOperation(operation.id, { waterlineMaxRingsPerBand: Math.floor(value) })}
          />
          <OperationParameterReference kind="maxRings" />
        </label>
      ),
      rotaryChuckSupport: () => (
        <label className="properties-field" title={camT('cam.rotary.chuckSupportTooltip')}>
          <span>{camT('cam.rotary.chuckSupport')}</span>
          <DraftLengthInput value={operation.rotaryChuckSupport ?? 0} units={project.meta.units} min={0}
            onCommit={(value) => updateOperation(operation.id, { rotaryChuckSupport: value })} />
          <OperationParameterReference kind="rotaryChuckSupport" />
        </label>
      ),
      rotaryTailSupport: () => (
        <label className="properties-field" title={camT('cam.rotary.tailSupportTooltip')}>
          <span>{camT('cam.rotary.tailSupport')}</span>
          <DraftLengthInput value={operation.rotaryTailSupport ?? 0} units={project.meta.units} min={0}
            onCommit={(value) => updateOperation(operation.id, { rotaryTailSupport: value })} />
          <OperationParameterReference kind="rotaryTailSupport" />
        </label>
      ),
      rotaryPassDirection: () => (
        <label className="properties-field" title={camT('cam.rotary.passesTooltip')}>
          <span>{camT('cam.rotary.passes')}</span>
          <Select<RotaryPassDirection>
            value={operation.rotaryPassDirection ?? 'along'}
            options={[
              { value: 'along', label: camT('cam.rotary.passAlong') },
              { value: 'around', label: camT('cam.rotary.passAround') },
            ]}
            onChange={(value) => updateOperation(operation.id, { rotaryPassDirection: value })}
          />
          {/* Two motions, two pictures: along runs down the bar and steps
              around; around turns the bar under the cutter (#1112). */}
          <OperationParameterReference
            kind="passes"
            variant={operation.rotaryPassDirection ?? 'along'}
          />
        </label>
      ),
      rotaryContinuousHelix: () => (
        <label className="properties-check" title={camT('cam.rotary.continuousHelixTooltip')}>
          <input
            type="checkbox"
            checked={operation.rotaryContinuousHelix ?? false}
            onChange={(event) => updateOperation(operation.id, { rotaryContinuousHelix: event.target.checked })}
          />
          <span>{camT('cam.rotary.continuousHelix')}</span>
        </label>
      ),
      stockToLeaveAxial: () => (
        <label className="properties-field">
          <span>{camT('cam.operation.stockToLeaveAxial')}</span>
          <DraftLengthInput
            value={operation.stockToLeaveAxial}
            units={project.meta.units}
            min={0}
            onCommit={(value) => updateOperation(operation.id, { stockToLeaveAxial: value })}
          />
          <OperationParameterReference kind="stockAxial" />
        </label>
      ),
      verticalOvercut: () => {
        // Spoilboard overcut of the final bottom (issue #834). No `max`: a value
        // past the project limit is said and refused, never quietly rejected.
        const notice = verticalOvercutFieldNotice(project, operation)
        const stored: unknown = operation.verticalOvercut
        return (
          <>
            <label className="properties-field">
              <span>{camT('cam.operation.verticalOvercut')}</span>
              <DraftLengthInput
                value={stored === undefined ? 0 : typeof stored === 'number' ? stored : Number.NaN}
                units={project.meta.units}
                min={0}
                onCommit={(value) => updateOperation(operation.id, { verticalOvercut: value })}
              />
            </label>
            {notice ? (
              <div className="properties-field">
                <span />
                <span
                  className={notice.tone === 'error' ? 'cam-field-message' : `cam-field-message cam-field-message--${notice.tone}`}
                  data-testid="vertical-overcut-notice"
                  role={notice.tone === 'error' ? 'alert' : undefined}
                >
                  {camT(notice.key, notice.params)}
                </span>
              </div>
            ) : null}
          </>
        )
      },
    }

    const rotaryHint = rotaryOperationHint(project, operation)
    const uncutWarning = uncutWarnings.get(operation.id) ?? null
    const hasWarnings = Boolean(toolpathWarnings && toolpathWarnings.length > 0)
    const showBookletMessage = bookletExportMessage?.operationId === operation.id

    const panelKey = `${operation.id}-${operation.toolRef ?? ''}`
    const panelClass = 'cam-tool-properties cam-operation-properties'
    const status = hasWarnings || showBookletMessage || rotaryHint || uncutWarning ? (
      <>
        {hasWarnings || showBookletMessage ? (
          <div className="cam-operation-status">
            {showBookletMessage ? (
              <div className="cam-field-message">{bookletExportMessage?.text}</div>
            ) : null}
            {hasWarnings ? (
              <DisclosureSection
                title={camT('cam.operation.toolpathWarnings')}
                storageKey="cam-op-warnings"
                defaultOpen
                className="cam-operation-warnings"
                collapsedSuffix={`(${toolpathWarnings?.length ?? 0})`}
              >
                {toolpathWarnings?.map((warning, index) => (
                  <div key={`${operation.id}-warning-${index}`} className="cam-field-note">
                    {toolpathWarningText(warning)}
                  </div>
                ))}
              </DisclosureSection>
            ) : null}
          </div>
        ) : null}
        {rotaryHint ? <div className="cam-field-note">{rotaryHint}</div> : null}
        {/* Kept work that can no longer be cut (issue #1112 K): the operation
            stays listed and editable, and says in the user's terms why the
            current stock or face leaves it out. */}
        {uncutWarning ? <UncutWorkNote text={uncutWarning} /> : null}
      </>
    ) : null
    const restRegions = (operation.chainLink || flatBottomSettings) && generatedRestRegions ? (
      <GeneratedRestRegions key={operation.id} regions={generatedRestRegions} units={project.meta.units} />
    ) : null
    // The debug toggle belongs outside the editable groups (#559).
    const debugToggle = typeof __PC_TEST_SEAM__ !== 'undefined' && __PC_TEST_SEAM__ ? (
      <label className="properties-check cam-operation-dev-toggle">
        <input
          type="checkbox"
          checked={operation.debugToolpath}
          onChange={(event) => updateOperation(operation.id, { debugToolpath: event.target.checked })}
        />
        <span>{camT('cam.operation.debugToolpath')}</span>
      </label>
    ) : null

    const visibleGroups = OPERATION_FIELD_GROUPS.map((group) => ({
      group,
      fields: operationFieldsForGroup(group.id, operation, selectedOperationTool)
        .filter((field) => !(operation.chainLink || flatBottomPass)
          || !['pass', 'xyLeadStrategy', 'cornerRelief', 'edgeStrategy', 'verticalOvercut'].includes(field.id))
        .filter((field) => field.id !== 'movesBetweenCuts' || operationSetup?.kind !== 'around')
        .filter((field) => !flatBottomPass || !['stockToLeaveRadial', 'stockToLeaveAxial', 'machiningOrder', 'arcFittingEnabled'].includes(field.id)),
    })).filter(({ fields }) => fields.length > 0)

    const lengthSummary = (label: string, value: number) =>
      `${label} · ${formatLength(value, project.meta.units)} ${toolUnitsLabel(project.meta.units)}`
    // The groups' summary fields, as `operationGroupSummaryField` picks them.
    const summaries: Partial<Record<OperationFieldId, () => string>> = {
      name: () => operation.name,
      tool: () => selectedOperationTool?.name ?? camT('cam.operation.noTool'),
      stepdown: () => lengthSummary(camT('cam.operation.stepdown'), operation.stepdown),
      carveDepth: () => lengthSummary(camT('cam.operation.carveDepth'), operation.carveDepth),
      maxCarveDepth: () => lengthSummary(camT('cam.operation.maxCarveDepth'), operation.maxCarveDepth),
      rpm: () => `${operation.rpm} ${camT('cam.operation.rpm')}`,
      feed: () => `${camT('cam.operation.feed')} · ${formatLength(operation.feed, project.meta.units)}`,
      pattern: () => pocketPatternLabel(operation.pocketPattern),
      edgeStrategy: () => camT(operation.edgeStrategy === 'trochoidal' ? 'cam.operation.edgeStrategyTrochoidal' : 'cam.operation.edgeStrategyContour'),
      carveStrategy: () => camT(operation.carveStrategy === 'trochoidal' ? 'cam.operation.carveStrategyTrochoidal' : 'cam.operation.carveStrategyDirect'),
      rotaryPassDirection: () => camT(operation.rotaryPassDirection === 'around' ? 'cam.rotary.passAround' : 'cam.rotary.passAlong'),
      entryStrategy: () => entryLabels[entryStrategy],
      drillType: () => drillTypeLabel(operation.drillType ?? 'simple'),
    }
    const plasma = operation.kind === 'plasma_profile'
    const groups = visibleGroups.map(({ group, fields }, index) => {
      const summaryField = operationGroupSummaryField(group.id, fields)
      const content = (
        <>
          <DisclosureSection
            title={camT(group.titleKey)}
            storageKey={group.storageKey}
            defaultOpen={group.defaultOpen}
            collapsedSuffix={summaryField && summaries[summaryField]?.()}
          >
            {fields.map((field) => (
              <Fragment key={field.id}>
                {fieldRenderers[field.id]()}
                {field.id === 'tool' && selectedOperationTool && (
                  <OperationPresetPicker
                    key={`${operation.id}:${selectedOperationTool.id}`}
                    operation={operation}
                    tool={selectedOperationTool}
                    units={project.meta.units}
                    onApply={(patch) => updateOperation(operation.id, patch)}
                  />
                )}
              </Fragment>
            ))}
          </DisclosureSection>
          {group.id === 'target' && flatBottomSettings ? (
            <DisclosureSection title={camT('cam.flatBottom.walls')} storageKey="cam-op-flat-bottom-walls" defaultOpen>
              {flatBottomPreview?.walls.length ? (
                <FlatBottomWallPicker
                  walls={flatBottomPreview.walls.map((wall) => ({
                    ...wall,
                    bevel: wall.selectable && !flatBottomSettings.excludedWallIds?.includes(wall.id),
                  }))}
                  floor={generatedRestRegions?.[0]?.loops ?? []}
                  onToggle={(wall) => {
                    const excluded = new Set(flatBottomSettings.excludedWallIds ?? [])
                    if (wall.bevel) excluded.add(wall.id)
                    else excluded.delete(wall.id)
                    updateFlatBottom({ excludedWallIds: [...excluded] })
                  }}
                />
              ) : null}
            </DisclosureSection>
          ) : null}
        </>
      )
      // The first applicable group after Tool begins the cutting column. Plasma
      // has its own cutting group there.
      return (
        <Fragment key={group.id}>
          <PropertiesGroup startColumn={!plasma && visibleGroups[index - 1]?.group.id === 'tool'}>
            {content}
          </PropertiesGroup>
          {plasma && group.id === 'tool' ? (
            <PlasmaOperationFields operation={operation} project={project} onChange={(patch) => updateOperation(operation.id, patch)} />
          ) : null}
        </Fragment>
      )
    })

    return (
      <PropertiesLayout key={panelKey} className={panelClass} status={status} footer={debugToggle}>
        {restRegions && <PropertiesGroup>{restRegions}</PropertiesGroup>}
        {groups}
      </PropertiesLayout>
    )
  }

  function renderToolProperties() {
    if (!selectedTool) {
      return <div className="panel-empty">{camT('cam.panel.emptyTool')}</div>
    }
    return (
      <div key={selectedTool.id} className="properties-panel cam-tool-properties">
                      <div className="properties-group">
                      <label className="properties-field">
                        <span>{camT('cam.tool.name')}</span>
                        <DraftTextInput value={selectedTool.name} onCommit={(value) => updateTool(selectedTool.id, { name: value })} />
                      </label>
                      {selectedTool.type !== 'plasma' && (
                        <ToolNumberField
                          key={selectedTool.number}
                          tool={selectedTool}
                          tools={project.tools}
                          onCommit={(number) => updateTool(selectedTool.id, { number })}
                        />
                      )}
                      <label className="properties-field">
                        <span>{camT('cam.tool.type')}</span>
                        <Select
                          value={selectedTool.type}
                          options={selectableToolTypes(machine, selectedTool.type).map((type) => ({
                            value: type,
                            label: toolTypeLabel(type),
                          }))}
                          onChange={(nextType) => {
                            const millingDefaults = selectedTool.type === 'plasma' ? defaultTool(selectedTool.units) : selectedTool
                            updateTool(selectedTool.id, {
                              ...(nextType === 'plasma' ? defaultPlasmaTool(selectedTool.units)
                                : selectedTool.type === 'plasma' ? millingDefaults : {}),
                              ...(nextType === 'bowl_tray' && selectedTool.type !== 'bowl_tray' ? {
                                cornerRadius: millingDefaults.diameter / 4,
                                cuttingLength: millingDefaults.diameter,
                                defaultStepover: Math.min(millingDefaults.defaultStepover, 0.5),
                              } : {}),
                              ...(nextType === 'point_roundover' && selectedTool.type !== 'point_roundover'
                                ? { cuttingLength: millingDefaults.diameter } : {}),
                              ...(nextType === 'tapered_ball_endmill' && selectedTool.type !== 'tapered_ball_endmill' ? {
                                tipRadius: millingDefaults.diameter / 8,
                                taperAngle: 5,
                                cuttingLength: millingDefaults.diameter * 4,
                                defaultStepover: Math.min(millingDefaults.defaultStepover, 0.16),
                              } : {}),
                              id: selectedTool.id, name: selectedTool.name,
                              type: nextType,
                              vBitAngle: nextType === 'v_bit' ? (selectedTool.vBitAngle ?? 60) : null,
                            })
                          }}
                        />
                      </label>
                      <label className="properties-field">
                        <span>{camT('cam.tool.units')}</span>
                        <Select
                          value={selectedTool.units}
                          options={[
                            { value: 'mm', label: camT('cam.tool.unitsMm') },
                            { value: 'inch', label: camT('cam.tool.unitsInch') },
                          ]}
                          onChange={(value) => updateTool(selectedTool.id, convertToolUnits(selectedTool, value))}
                        />
                      </label>
                      <label className="properties-field">
                        <span>
                          {camT(selectedTool.type === 'plasma'
                            ? 'cam.tool.kerfWidth'
                            : selectedTool.type === 'tapered_ball_endmill'
                              ? 'cam.tool.shankDiameter'
                              : 'cam.tool.diameter')}
                        </span>
                        <DraftLengthInput
                          value={selectedTool.diameter}
                          units={selectedTool.units}
                          min={0.0001}
                          onCommit={(value) => updateTool(selectedTool.id, { diameter: value })}
                        />
                      </label>
                      {selectedTool.type === 'bowl_tray' && (
                        <label className="properties-field">
                          <span>{camT('cam.tool.cornerRadius')}</span>
                          <DraftLengthInput
                            value={selectedTool.cornerRadius ?? 0}
                            units={selectedTool.units}
                            min={0.0001}
                            onCommit={(cornerRadius) => updateTool(selectedTool.id, { cornerRadius })}
                          />
                        </label>
                      )}
                      {(selectedTool.type === 'bowl_tray' || selectedTool.type === 'point_roundover') && (
                        <>
                          <label className="properties-field">
                            <span>{camT('cam.tool.cuttingLength')}</span>
                            <DraftLengthInput
                              value={selectedTool.cuttingLength ?? 0}
                              units={selectedTool.units}
                              min={selectedTool.type === 'point_roundover' ? selectedTool.diameter / 2 : selectedTool.cornerRadius ?? 0.0001}
                              onCommit={(cuttingLength) => updateTool(selectedTool.id, { cuttingLength })}
                            />
                          </label>
                          <div className="properties-field">
                            <span>{camT('cam.tool.bowlTraySection')}</span>
                            <CutterSection tool={selectedTool} />
                          </div>
                          {selectedTool.type === 'point_roundover' && (
                            <p className="properties-hint">{camT('cam.tool.pointRoundoverPlacement')}</p>
                          )}
                        </>
                      )}
                      {selectedTool.type === 'tapered_ball_endmill' && (
                        <TaperedBallFields
                          tool={selectedTool}
                          onUpdate={(patch) => updateTool(selectedTool.id, patch)}
                        />
                      )}
                      {selectedTool.type === 'plasma' ? (
                        <>
                          <label className="properties-field">
                            <span>{camT('cam.tool.cutFeed')}</span>
                            <DraftLengthInput value={selectedTool.defaultFeed} units={selectedTool.units} min={0}
                              onCommit={(value) => updateTool(selectedTool.id, { defaultFeed: value })} />
                          </label>
                          <label className="properties-field">
                            {/* The plunge feed is the plasma drop feed: G-code
                                piercing drops from pierce height to cut height
                                at it (#983). 0 stays allowed and means
                                unconfigured, which blocks the export. */}
                            <span>{camT('cam.tool.plungeFeed')}</span>
                            <DraftLengthInput value={selectedTool.defaultPlungeFeed} units={selectedTool.units} min={0}
                              onCommit={(value) => updateTool(selectedTool.id, { defaultPlungeFeed: value })} />
                          </label>
                          <label className="properties-field">
                            <span>{camT('cam.tool.pierceHeight')}</span>
                            <DraftLengthInput value={selectedTool.pierceHeight ?? 0} units={selectedTool.units} min={0}
                              onCommit={(value) => updateTool(selectedTool.id, { pierceHeight: value })} />
                          </label>
                          <label className="properties-field">
                            <span>{camT('cam.tool.cutHeight')}</span>
                            <DraftLengthInput value={selectedTool.cutHeight ?? 0} units={selectedTool.units} min={0}
                              onCommit={(value) => updateTool(selectedTool.id, { cutHeight: value })} />
                          </label>
                          <label className="properties-field">
                            <span>{camT('cam.tool.pierceDelay')}</span>
                            <DraftNumberInput value={selectedTool.pierceDelay ?? 0} min={0}
                              onCommit={(value) => updateTool(selectedTool.id, { pierceDelay: value })} />
                          </label>
                          <label className="properties-field">
                            <span>{camT('cam.tool.qtplasmacMaterialNumber')}</span>
                            <input type="number" min={1} max={999999} step={1} value={selectedTool.qtplasmacMaterialNumber ?? ''}
                              onChange={(event) => {
                                const value = event.target.value === '' ? undefined : event.target.valueAsNumber
                                if (value === undefined || isSelectableQtPlasmacMaterialNumber(value)) {
                                  updateTool(selectedTool.id, { qtplasmacMaterialNumber: value })
                                }
                              }} />
                          </label>
                        </>
                      ) : <>
                      {selectedTool.type === 'v_bit' ? (
                        <label className="properties-field">
                          <span>{camT('cam.tool.vAngle')}</span>
                          <DraftNumberInput
                            value={selectedTool.vBitAngle ?? 60}
                            min={1}
                            max={179}
                            onCommit={(value) => updateTool(selectedTool.id, { vBitAngle: value })}
                          />
                        </label>
                      ) : null}
                      <label className="properties-field">
                        <span>{camT('cam.tool.flutes')}</span>
                        <DraftNumberInput
                          value={selectedTool.flutes}
                          min={1}
                          max={12}
                          onCommit={(value) => updateTool(selectedTool.id, { flutes: Math.round(value) })}
                        />
                      </label>
                      <label className="properties-field">
                        <span>{camT('cam.tool.material')}</span>
                        <Select
                          value={selectedTool.material}
                          options={[
                            { value: 'carbide', label: camT('cam.tool.materialCarbide') },
                            { value: 'hss', label: camT('cam.tool.materialHss') },
                          ]}
                          onChange={(value) => updateTool(selectedTool.id, { material: value })}
                        />
                      </label>
                      <label className="properties-field">
                        <span>{camT('cam.tool.defaultRpm')}</span>
                        <DraftNumberInput
                          value={selectedTool.defaultRpm}
                          min={1}
                          onCommit={(value) => updateTool(selectedTool.id, { defaultRpm: Math.round(value) })}
                        />
                      </label>
                      <label className="properties-field">
                        <span>{camT('cam.tool.defaultFeed')}</span>
                        <DraftLengthInput
                          value={selectedTool.defaultFeed}
                          units={selectedTool.units}
                          min={0.0001}
                          onCommit={(value) => updateTool(selectedTool.id, { defaultFeed: value })}
                        />
                      </label>
                      <label className="properties-field">
                        <span>{camT('cam.tool.plungeFeed')}</span>
                        <DraftLengthInput
                          value={selectedTool.defaultPlungeFeed}
                          units={selectedTool.units}
                          min={0.0001}
                          onCommit={(value) => updateTool(selectedTool.id, { defaultPlungeFeed: value })}
                        />
                      </label>
                      <label className="properties-field">
                        <span>{camT('cam.tool.stepdown')}</span>
                        <DraftLengthInput
                          value={selectedTool.defaultStepdown}
                          units={selectedTool.units}
                          min={0.0001}
                          onCommit={(value) => updateTool(selectedTool.id, { defaultStepdown: value })}
                        />
                      </label>
                      <label className="properties-field">
                        <span>{camT('cam.tool.maxCutDepth')}</span>
                        <DraftLengthInput
                          value={selectedTool.maxCutDepth}
                          units={selectedTool.units}
                          min={0}
                          onCommit={(value) => updateTool(selectedTool.id, { maxCutDepth: value })}
                        />
                      </label>
                      <label className="properties-field">
                        <span>{camT('cam.tool.stepoverRatio')}</span>
                        <DraftNumberInput
                          value={selectedTool.defaultStepover}
                          min={0.01}
                          max={1}
                          onCommit={(value) => updateTool(selectedTool.id, { defaultStepover: value })}
                        />
                      </label>
                      </>}
                      </div>
        {selectedTool.type !== 'plasma' && (
          <ToolPresetEditor
            key={selectedTool.units}
            tool={selectedTool}
            onChange={(presets) => updateTool(selectedTool.id, { presets })}
          />
        )}
      </div>
    )
  }

  return (
    <div className="cam-panel">
      {mode === 'operations' ? (
        <div className="cam-operations-shell">
          <PanelSplit className="cam-operations-layout" storageKey="operations" initialRatio={0.54} minFirst={160} minSecond={160}>
            <section className="cam-section cam-section--tree">
              <div className="cam-section-header">
                <span>{camT('cam.panel.operations')}</span>
                <span className="feature-count">{project.operations.length}</span>
              </div>
              <div className="cam-section-content cam-section-content--stack">
                <div className="cam-section-toolbar cam-section-toolbar--end">
                  <div className="cam-section-header-actions cam-operations-toolbar" ref={addOperationMenuRef}>
                    {/* The primary action leads the row (issue #1102, proposal
                        14); it kept its handler, popup wiring and warn state. */}
                    <button
                      className={`cam-header-action cam-header-action--primary${selection.selectedFeatureIds.length === 0 ? ' cam-header-action--warn' : ''}`}
                      type="button"
                      title={selection.selectedFeatureIds.length === 0 ? camT('cam.panel.addHint') : undefined}
                      aria-expanded={showAddOperationMenu}
                      aria-haspopup="dialog"
                      onClick={() => {
                        setSelectedNewOperationKind(null)
                        setShowAddOperationMenu((value) => !value)
                      }}
                    >
                      {setupSections.grouped ? camT('cam.setup.addTo', { name: currentSetup?.name ?? '' }) : camT('cam.panel.add')}
                    </button>
                    {showsMillingAuthoring(machine) ? (
                      <button
                        ref={camPlanButtonRef}
                        className="cam-header-action cam-header-action--plan"
                        type="button"
                        // Every face plans in its own cutting frame now: Top,
                        // Bottom (setup turn) and Around (bar/rotary, #1112).
                        disabled={project.features.length === 0}
                        onClick={() => void handleOpenCamPlan()}
                      >
                        {camT('cam.plan.launch')}
                      </button>
                    ) : null}
                    <button
                      className="cam-header-action"
                      type="button"
                      onClick={() => onExport()}
                    >
                      {camT('cam.panel.export')}
                    </button>
                    {/* Only grouped setups have a per-card gear, so this stays
                        the one way into a flat setup's properties. */}
                    {setupSections.grouped ? null : (
                      <button type="button" className="cam-header-action" onClick={() => setEditingSetupId(currentSetup?.id ?? null)}>{camT('cam.setup.properties')}</button>
                    )}
                    {/* The two icon buttons are one unit so the icons wrap
                        together when the row is too narrow, never the text
                        actions (issue #1102, proposal 14). */}
                    <div className="cam-operations-toolbar__icons">
                      <button
                        className={`tree-action-btn tree-action-btn--visibility${toolpathToggle.anyVisible ? '' : ' tree-action-btn--muted'}`}
                        type="button"
                        title={camT(toolpathToggle.anyVisible ? 'cam.panel.hideAllToolpaths' : 'cam.panel.showAllToolpaths')}
                        aria-label={camT(toolpathToggle.anyVisible ? 'cam.panel.hideAllToolpaths' : 'cam.panel.showAllToolpaths')}
                        aria-pressed={toolpathToggle.anyVisible}
                        disabled={!allToolpathsToggleEnabled(project.operations)}
                        onClick={() => setAllOperationToolpathVisibility(toolpathToggle.next)}
                      >
                        <Icon id={toolpathToggle.anyVisible ? 'eye' : 'eye-off'} />
                      </button>
                      {generationSettings && <GenerationSettingsMenu {...generationSettings} />}
                    </div>
                    {showAddOperationMenu ? (
                      <OperationAddMenu
                        setupName={setupSections.grouped ? currentSetup?.name : undefined}
                        operationButtons={operationButtons}
                        selectedNewOperationKind={selectedNewOperationKind}
                        selectedNewOperationHint={selectedNewOperationHint}
                        emptySelectionHint={emptySelectionHint}
                        operationSupportsPass={operationSupportsPassSelection}
                        onChooseOperation={handleChooseOperationForAdd}
                        onAddOperation={handleAddOperation}
                        onHighlightOperation={onOperationHighlightChange}
                        onSelectFeatures={selectFeatures}
                      />
                    ) : null}
                  </div>
                </div>
                <div className="cam-section-body">
                {uncutOperations > 0 ? (
                  // #960/#1034: the project type cuts one family only, so the
                  // program leaves the other family's operations out. The mode
                  // is the type, not the machine — say so before the list
                  // rather than only on each row.
                  <div className="cam-section-note cam-operations-notice" role="note">
                    {camT(
                      machine === 'plasma' ? 'cam.operations.leftOutPlasma' : 'cam.operations.leftOutRouter',
                      { count: uncutOperations },
                    )}
                  </div>
                ) : null}
                {project.operations.length === 0 && (!setupSections.grouped || !!project.bands) ? (
                  <div className="panel-empty">
                    {camT('cam.panel.operationsEmpty')}
                  </div>
                ) : (
                  <div className="feature-tree-panel cam-operation-tree">
                    <div className="tree-list">
                      {setupSections.sections.filter(s => !project.bands || s.operations.length).map((section) => (
                        <CamSetupSectionView key={section.setup.id} section={section} grouped={setupSections.grouped} projectType={projectType(project)} selectedOperationId={selectedOperationId} openForWarning={section.operations.some((operation) => uncutWarnings.has(operation.id))} generating={section.operations.some((operation) => generatingOperationIds?.has(operation.id))} generationPaused={generationPaused} onExport={onExport} onProperties={() => setEditingSetupId(section.setup.id)} onToggleToolpaths={(visible) => setSetupOperationToolpathVisibility(section.setup.id, visible)}>
                        {section.operations.map((operation) => {
                        // An operation of a setup the workspace is not on is a
                        // ghost row (issue #1102), like a feature from the other
                        // face in the feature tree: listed, with its eye, and
                        // selectable — selecting it turns the workspace over to
                        // its face (`revealOperationFace` in the app's
                        // `useOperationSelection`, issue #1112 F3), which is what
                        // keeps the header face control the one setup choice.
                        // It is never reordered or edited from here.
                        const rootId = operation.chainLink?.rootId
                        if (rootId && collapsedChains.has(rootId)) return null
                        const ghost = !operationOnActiveSetup(project, operation)
                        const child = Boolean(rootId)
                        const hasPasses = rootIdsWithPasses.has(operation.id)
                        const uncutWarning = uncutWarnings.get(operation.id)
                        const ghostTitle = ghost
                          ? camT(section.face === 'bottom'
                            ? 'cam.treeRow.ghostBottom'
                            : section.face === 'around' ? 'cam.treeRow.ghostAround' : 'cam.treeRow.ghostTop')
                          : undefined
                        return (
                        <div
                          key={operation.id}
                          className={[
                            'tree-row',
                            'tree-row--feature',
                            hasPasses ? 'cam-operation-row--chain-root' : '',
                            ghost ? 'tree-row--ghost' : '',
                            !ghost && operation.id === selectedOperationId ? 'tree-row--selected' : '',
                            !ghost && dragOperationId === operation.id ? 'tree-row--dragging' : '',
                            !ghost && warningOperationIds?.has(operation.id) ? 'cam-operation-row--warning' : '',
                            uncutWarning ? 'cam-operation-row--uncut' : '',
                          ].join(' ')}
                          data-ghost={ghost ? 'true' : undefined}
                          data-chain-pass={child || undefined}
                          style={child ? { paddingInlineStart: '1.6rem' } : undefined}
                          title={ghostTitle}
                          onClick={() => handleSelectOperation(operation.id)}
                          onKeyDown={(event) => {
                            // Only the row's own focus selects it (issue #1112
                            // F3 review of PR #1126, finding 3): key events
                            // bubble from the row's buttons, and claiming them
                            // here would replace the button's activation —
                            // Space on the eye would flip the workspace to the
                            // operation's face instead of showing its toolpath.
                            if (event.target !== event.currentTarget) return
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault()
                              handleSelectOperation(operation.id)
                            }
                          }}
                          role="button"
                          tabIndex={0}
                          draggable={ghost || child ? undefined : true}
                          onDragStart={ghost || child ? undefined : (event) => handleOperationDragStart(event, operation.id)}
                          onDragEnd={ghost || child ? undefined : () => setDragOperationId(null)}
                          onDragOver={ghost || child ? undefined : (event) => handleOperationDragOver(event, operation.id)}
                          onDrop={ghost || child ? undefined : handleOperationDrop}
                        >
                          {hasPasses ? null : (
                            <span
                              className={
                                generatingOperationIds?.has(operation.id)
                                  ? `tree-branch ${generationPaused ? 'tree-branch--paused' : 'tree-branch--generating'}`
                                  : 'tree-branch'
                              }
                              aria-hidden="true"
                            />
                          )}
                          {!ghost && !child && tabletShell && project.operations.length > 1 ? (
                            <button
                              className="tree-action-btn tree-drag-grip"
                              type="button"
                              title={camT('cam.treeRow.dragToReorder')}
                              aria-label={camT('cam.treeRow.dragToReorder')}
                              onPointerDown={(e) => {
                                if (e.pointerType !== 'touch') return
                                e.preventDefault()
                                e.stopPropagation()
                                e.currentTarget.setPointerCapture(e.pointerId)
                                gripDragRef.current = { operationId: operation.id, lastSwapY: e.clientY, pointerId: e.pointerId }
                              }}
                              onPointerMove={(e) => {
                                const state = gripDragRef.current
                                if (!state || state.pointerId !== e.pointerId) return
                                e.preventDefault()
                                const delta = e.clientY - state.lastSwapY
                                const threshold = 36
                                if (delta > threshold) {
                                  handleMoveOperation(state.operationId, 1)
                                  state.lastSwapY = e.clientY
                                } else if (delta < -threshold) {
                                  handleMoveOperation(state.operationId, -1)
                                  state.lastSwapY = e.clientY
                                }
                              }}
                              onPointerUp={(e) => {
                                gripDragRef.current = null
                                if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                                  e.currentTarget.releasePointerCapture(e.pointerId)
                                }
                              }}
                              onPointerCancel={(e) => {
                                gripDragRef.current = null
                                if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                                  e.currentTarget.releasePointerCapture(e.pointerId)
                                }
                              }}
                            >
                              <svg viewBox="0 0 14 14" width="12" height="12" focusable="false" aria-hidden="true" style={{ display: 'block' }}>
                                <circle cx="5" cy="3.5" r="1.2" fill="currentColor" /><circle cx="9" cy="3.5" r="1.2" fill="currentColor" />
                                <circle cx="5" cy="7" r="1.2" fill="currentColor" /><circle cx="9" cy="7" r="1.2" fill="currentColor" />
                                <circle cx="5" cy="10.5" r="1.2" fill="currentColor" /><circle cx="9" cy="10.5" r="1.2" fill="currentColor" />
                              </svg>
                            </button>
                          ) : null}
                          <span className="tree-label-wrap">
                            {hasPasses ? (
                              <button
                                type="button"
                                className="tree-action-btn cam-chain-toggle"
                                aria-label={camT('cam.restOp.togglePasses')}
                                aria-expanded={!collapsedChains.has(operation.id)}
                                onClick={(event) => {
                                  event.stopPropagation()
                                  setCollapsedChains((previous) => {
                                    const next = new Set(previous)
                                    if (next.has(operation.id)) next.delete(operation.id)
                                    else next.add(operation.id)
                                    return next
                                  })
                                }}
                              >
                                <Icon
                                  id="chevron-down"
                                  className={collapsedChains.has(operation.id) ? 'tree-chevron-icon tree-chevron-icon--collapsed' : 'tree-chevron-icon'}
                                />
                              </button>
                            ) : null}
                            <span className="tree-label cam-operation-label">
                              <span className="cam-operation-name">{operation.name}</span>
                              {crossFaceTargets(project, operation).length > 0 ? <span className="face-chip face-chip--thru">{camT('cam.setup.crossFace')}</span> : null}
                              {uncutWarning ? <UncutWorkBadge text={uncutWarning} /> : null}
                            </span>
                          </span>
                          <span className="tree-row-actions">
                            {generatingOperationIds?.has(operation.id) ? (
                              <span
                                className={`cam-operation-badge ${generationPaused ? 'cam-operation-badge--paused' : 'cam-operation-badge--generating'}`}
                                title={generationPaused ? camT('cam.treeRow.generationPaused') : camT('cam.treeRow.generating')}
                              >
                                {generationPaused
                                  ? <Icon id="pause" />
                                  : <span className="cam-generating-spinner" />}
                              </span>
                            ) : null}
                            <button
                              className="tree-action-btn"
                              type="button"
                              title={operation.showToolpath ? camT('cam.treeRow.hideToolpath') : camT('cam.treeRow.showToolpath')}
                              aria-label={camT('cam.treeRow.toolpathFor', {
                                action: operation.showToolpath ? camT('cam.treeRow.hide') : camT('cam.treeRow.show'),
                                name: operation.name,
                              })}
                              onClick={(event) => {
                                event.stopPropagation()
                                updateOperation(operation.id, { showToolpath: !operation.showToolpath })
                              }}
                            >
                              <Icon id={operation.showToolpath ? 'eye' : 'eye-off'} />
                            </button>
                            {!operation.enabled ? <span className="cam-operation-badge">{camT('cam.treeRow.off')}</span> : null}
                            {!operationCutOnMachine(machine, operation.kind) ? <span className="cam-operation-badge">{camT('cam.treeRow.notForProjectType')}</span> : null}
                            {ghost ? null : <>
                            {child ? null : <button
                              className="tree-action-btn"
                              type="button"
                              title={camT('cam.treeRow.duplicateOperation')}
                              aria-label={camT('cam.treeRow.duplicateOperation')}
                              onClick={(event) => {
                                event.stopPropagation()
                                handleDuplicateOperation(operation.id)
                              }}
                            >
                              <Icon id="copy" size={14} />
                            </button>}
                            {operation.chainLink?.role === 'required' ? null : <button
                              className="tree-action-btn tree-action-btn--delete"
                              type="button"
                              title={camT(child ? 'cam.restOp.removePass' : 'cam.treeRow.deleteOperation')}
                              aria-label={camT(child ? 'cam.restOp.removePass' : 'cam.treeRow.deleteOperation')}
                              onClick={(event) => {
                                event.stopPropagation()
                                handleDeleteOperation(operation.id)
                              }}
                            >
                              <Icon id="trash" />
                            </button>}
                            </>}
                          </span>
                        </div>
                        )
                        })}
                        </CamSetupSectionView>
                      ))}
                    </div>
                  </div>
                )}
                </div>
              </div>
            </section>

            <section className="cam-section cam-section--properties">
              <div className="cam-section-header">
                <span>{camT('cam.panel.properties')}</span>
                {selectedOperationGenerating ? <GenerationStatus paused={generationPaused} /> : null}
                <div className="cam-section-header-actions">
                  <button
                    className="tree-action-btn"
                    type="button"
                    title={camT(exportLabels.exportForOperation)}
                    aria-label={selectedOperation
                      ? camT(exportLabels.exportFor, { name: selectedOperation.name })
                      : camT(exportLabels.exportForSelected)}
                    disabled={!selectedOperation}
                    onClick={() => {
                      if (selectedOperation) {
                        const rootId = selectedOperation.chainLink?.rootId ?? selectedOperation.id
                        const chain = operationChain(project.operations, rootId)
                        if (chain.length > 1) {
                          const lastIndex = selectedOperation.chainLink
                            ? chain.findIndex((operation) => operation.id === selectedOperation.id)
                            : chain.length - 1
                          onExport(chain.slice(0, lastIndex + 1).map((operation) => operation.id))
                        } else {
                          onExportOperation(selectedOperation.id)
                        }
                      }
                    }}
                  >
                    <Icon id="gcode-export" />
                  </button>
                  <button
                    className="tree-action-btn"
                    type="button"
                    title={bookletBusy && bookletExportStage
                      ? camT(BOOKLET_STAGE_MESSAGE_KEYS[bookletExportStage])
                      : camT('cam.panel.exportBookletForOperation')}
                    aria-label={selectedOperation
                      ? camT('cam.panel.exportBookletFor', { name: selectedOperation.name })
                      : camT('cam.panel.exportBookletForSelected')}
                    aria-busy={bookletBusy}
                    disabled={!selectedOperation || bookletBusy}
                    onClick={handleExportBooklet}
                  >
                    {/* The spinner replaces the icon while exporting (issue
                        #924): the button is where the user clicked, and the
                        stage text in the status strip may be scrolled away. */}
                    {bookletBusy ? <span className="cam-generating-spinner" /> : <Icon id="booklet" />}
                  </button>
                  <span data-properties-filter-slot />
                  <button
                    className="tree-action-btn"
                    type="button"
                    title={camT('cam.panel.expandOperationProps')}
                    aria-label={camT('cam.panel.expandOperationProps')}
                    data-properties-expand
                    onMouseDown={keepFocusOnMouseDown}
                    onClick={() => setExpandedCamSection('operation')}
                  >
                    <Icon id="expand" />
                  </button>
                </div>
              </div>
              <div className="cam-section-content cam-section-content--stack">
                <div className="cam-section-body">
                  <PropertiesHost key="operation"
                    filterKey={JSON.stringify([projectKey, selectedOperationId])}
                    expanded={expandedCamSection === 'operation'}
                    onClose={() => setExpandedCamSection(null)}
                    title={camT('cam.panel.operationProperties')}
                    titleExtra={selectedOperationGenerating ? <GenerationStatus paused={generationPaused} labelled /> : null}
                    closeLabel={camT('cam.panel.close')}
                    scrollUpLabel={t('appShell.panel.scrollToTop')}
                    scrollDownLabel={t('appShell.panel.scrollToBottom')}
                  >
                    {renderOperationProperties()}
                  </PropertiesHost>
                </div>
              </div>
            </section>
          </PanelSplit>
        </div>
      ) : (
        <div className="cam-tools">
          <PanelSplit className="cam-tools-layout" storageKey="tools" initialRatio={0.42} minFirst={140} minSecond={140}>
            <section className="cam-section">
              <div className="cam-section-header">
                <span>{camT('cam.panel.tools')}</span>
                <span className="feature-count">{project.tools.length}</span>
              </div>
              <div className="cam-section-content cam-section-content--stack">
                <div className="cam-section-toolbar cam-section-toolbar--tool-library">
                  <button
                    className="cam-header-action"
                    type="button"
                    title={camT('cam.tools.addTool')}
                    aria-label={camT('cam.tools.addTool')}
                    onClick={handleAddTool}
                  >
                    <Icon id="tool-add" size={18} />
                  </button>
                  <button
                    className="cam-header-action"
                    type="button"
                    title={camT('cam.tools.importFromLibrary')}
                    aria-label={camT('cam.tools.importFromLibrary')}
                    onClick={handleOpenLibraryDialog}
                    ref={importLibraryButtonRef}
                  >
                    <Icon id="tool-library-import" size={18} />
                  </button>
                  <button
                    className="cam-header-action"
                    type="button"
                    title={camT('cam.tools.exportProjectTools')}
                    aria-label={camT('cam.tools.exportProjectTools')}
                    onClick={handleExportToolLibrary}
                    disabled={exportingToolLibrary || project.tools.length === 0}
                  >
                    <Icon id="tool-library-export" size={18} />
                  </button>
                  {toolLibraryExportError?.documentKey === documentKey && (
                    <span className="tl-file-error" role="alert">
                      {camT('cam.tools.exportFailed')}{' '}
                      {toolLibraryExportError.error === 'write' ? '' : toolLibraryFileErrorMessage(toolLibraryExportError.error)}
                    </span>
                  )}
                </div>
                <div className="cam-section-body cam-section-body--stack">
                  <div className="feature-tree-panel cam-tool-tree">
                    {project.tools.length === 0 ? (
                      <div className="panel-empty">{camT('cam.tools.empty')}</div>
                    ) : (
                      <div className="tree-list">
                        {project.tools.map((tool, index) => {
                          const usedByOperation = project.operations.some((op) => op.toolRef === tool.id)
                          return (
                            <div
                              key={tool.id}
                              className={[
                                'tree-row',
                                'tree-row--feature',
                                tool.id === selectedToolId ? 'tree-row--selected' : '',
                              ].join(' ')}
                              onClick={() => setSelectedToolId(tool.id)}
                              onKeyDown={(event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                  event.preventDefault()
                                  setSelectedToolId(tool.id)
                                }
                              }}
                              role="button"
                              tabIndex={0}
                            >
                              <span className="tree-branch" aria-hidden="true" />
                              <span className="tree-label cam-tool-label" title={tool.name}>
                                <span className="cam-tool-label__name">{tool.name}</span>
                                <span className="cam-tool-label__meta">
                                  {tool.type !== 'plasma' ? `${toolNumberLabel(tool.number, effectiveToolNumber(tool, index + 1))} · ` : ''}
                                  {toolTypeLabel(tool.type)} · {tool.type === 'plasma' ? camT('cam.tool.kerfWidth') + ' ' : '⌀'}{formatLength(tool.diameter, tool.units)} {toolUnitsLabel(tool.units)}
                                  {tool.type === 'tapered_ball_endmill' && tool.tipRadius !== undefined && tool.taperAngle !== undefined
                                    ? ` · R${formatLength(tool.tipRadius, tool.units)} ${toolUnitsLabel(tool.units)} · ${formatAngle(tool.taperAngle)}`
                                    : ''}
                                  {tool.type !== 'plasma' && tool.maxCutDepth > 0 ? ` · max ${formatLength(tool.maxCutDepth, tool.units)} ${toolUnitsLabel(tool.units)}` : ''}
                                </span>
                              </span>
                              <div className="tree-row-actions" onClick={(e) => e.stopPropagation()}>
                                <button
                                  type="button"
                                  className="tree-action-btn"
                                  title={camT('cam.tools.duplicateTool')}
                                  aria-label={camT('cam.tools.duplicateTool')}
                                  onClick={() => handleDuplicateToolById(tool.id)}
                                >
                                  ⧉
                                </button>
                                <button
                                  type="button"
                                  className={['tree-action-btn', usedByOperation ? 'tree-action-btn--muted' : 'tree-action-btn--delete'].join(' ')}
                                  title={usedByOperation ? camT('cam.tools.toolUsedByOperation') : camT('cam.tools.deleteTool')}
                                  aria-label={usedByOperation ? camT('cam.tools.toolUsedByOperation') : camT('cam.tools.deleteTool')}
                                  disabled={usedByOperation}
                                  onClick={() => handleDeleteTool(tool.id)}
                                >
                                  ✕
                                </button>
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </section>

            <section className="cam-section cam-section--properties">
              <div className="cam-section-header">
                <span>{camT('cam.panel.properties')}</span>
                <span data-properties-filter-slot />
                <button
                  className="tree-action-btn"
                  type="button"
                  title={camT('cam.panel.expandToolProps')}
                  aria-label={camT('cam.panel.expandToolProps')}
                  data-properties-expand
                  onMouseDown={keepFocusOnMouseDown}
                  onClick={() => setExpandedCamSection('tool')}
                >
                  <Icon id="expand" />
                </button>
              </div>
              <div className="cam-section-content cam-section-content--stack">
                <div className="cam-section-body">
                  <PropertiesHost key="tool"
                    filterKey={JSON.stringify([projectKey, selectedToolId])}
                    expanded={expandedCamSection === 'tool'}
                    onClose={() => setExpandedCamSection(null)}
                    title={camT('cam.panel.toolProperties')}
                    closeLabel={camT('cam.panel.close')}
                    scrollUpLabel={t('appShell.panel.scrollToTop')}
                    scrollDownLabel={t('appShell.panel.scrollToBottom')}
                  >
                    {renderToolProperties()}
                  </PropertiesHost>
                </div>
              </div>
            </section>
          </PanelSplit>
        </div>
      )}
      {editingSetup ? <SetupPropertiesDialog key={editingSetup.id} setup={editingSetup} onClose={closeSetupProperties} /> : null}

      {libraryDialogDocument === documentKey && (
        <ToolLibraryDialog
          key={documentKey}
          libraryEntries={libraryTools}
          mode={machine}
          loading={libraryLoading}
          error={libraryError}
          onRetry={() => {
            setLibraryError(null)
            setLibraryTools([])
            void ensureBundledLibraryLoaded()
          }}
          projectTools={project.tools}
          projectUnits={project.meta.units}
          onImport={handleLibraryImport}
          onClose={handleLibraryDialogClose}
          triggerRef={importLibraryButtonRef}
        />
      )}

      {showCamPlan && camPlan ? (
        <CAMPlanDialog
          initialPlan={camPlan}
          onRecalculate={calculateCamPlan}
          onClose={() => setShowCamPlan(false)}
          onCreated={(operationIds) => {
            setShowCamPlan(false)
            onSelectedOperationIdChange(operationIds.at(-1) ?? null)
          }}
          triggerRef={camPlanButtonRef}
        />
      ) : null}

    </div>
  )
}

/**
 * Generation status for the selected operation's properties, docked and
 * expanded (#1435). The tree's spinner is hidden behind the expanded dialog,
 * so the editor carries the same badge. `labelled` adds the words where the
 * dialog title has room for them.
 */
function GenerationStatus({ paused, labelled = false }: { paused: boolean; labelled?: boolean }) {
  const label = paused ? camT('cam.treeRow.generationPaused') : camT('cam.treeRow.generating')
  return (
    <span className="cam-properties-generation" role="status" title={label} aria-label={labelled ? undefined : label}
      data-testid="operation-generation-status">
      <span className={`cam-operation-badge ${paused ? 'cam-operation-badge--paused' : 'cam-operation-badge--generating'}`} aria-hidden="true">
        {paused ? <Icon id="pause" /> : <span className="cam-generating-spinner" />}
      </span>
      {labelled ? <span className="cam-properties-generation__label">{label}</span> : null}
    </span>
  )
}
