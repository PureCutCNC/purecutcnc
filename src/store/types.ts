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

import type { ToolpathWarning } from '../engine/toolpaths/warningCodes'
import type { ApplyCamPlanResult, CamPlanDraft } from '../engine/operations/camPlan/types'
import type { ClassifiedShape, ImportedShape, ImportSourceType } from '../import'
import type { MachineDefinition } from '../engine/gcode/types'
import type { MachineLoadDiagnostic } from '../machine/diagnostics'
import type { SnapMode } from '../sketch/snapping'
import type {
  BackdropImage,
  Clamp,
  ConstraintIntersectionReference,
  DimensionAnchor,
  DimensionAnnotation,
  DimensionType,
  FeatureFolder,
  FeatureTreeEntry,
  GridSettings,
  Operation,
  OperationKind,
  OperationPass,
  OperationTarget,
  Point,
  Project,
  Segment,
  SetupFace,
  SetupOrientation,
  MachiningSetup,
  SketchFeature,
  Stock,
  Tab,
  TextLayout,
  Tool,
} from '../types/project'
import type { TextToolConfig } from '../text'
import type { TextLayoutKind } from '../sketch/textPlacement'
import type { ToolLibraryEntry } from '../toolLibrary'
import type { GearCreationParams } from '../sketch/gearProfile'
import type { FeatureDistributionMode, FeatureDistributionSpec } from '../sketch/featureDistribution'
import type { ApplyNestInput } from './helpers/nestApply'
import type { AddRecognizedFeaturesInput } from './helpers/recognizedFeatures'
import type { RotaryPatternInput, RotaryPatternResult } from './helpers/rotaryPatterns'
import type { RotarySolidInput, RotarySolidResult } from './helpers/rotarySolids'

export type SelectionMode = 'feature' | 'sketch_edit'

export interface SelectionState {
  mode: SelectionMode
  selectedFeatureId: string | null
  selectedFeatureIds: string[]
  /** Multi-selected tab IDs when the active family is tabs. */
  selectedTabIds: string[]
  /** Multi-selected clamp IDs when the active family is clamps. */
  selectedClampIds: string[]
  selectedNode: SelectedNode
  hoveredFeatureId: string | null
  sketchEditTool: SketchEditTool | null
  activeControl: SketchControlRef | null
  /** When set, the current selection originated as a grouped-folder select-all. */
  groupFolderId?: string | null
}

export interface SketchControlRef {
  kind: 'anchor' | 'in_handle' | 'out_handle' | 'arc_handle' | 'segment' | 'circle_center'
  index: number
  t?: number
}

export type SketchEditTool = 'add_point' | 'delete_point' | 'delete_segment' | 'disconnect' | 'fillet' | 'chamfer' | 'trim' | 'extend'
export type OpenProfileEndpoint = 'start' | 'end'

export type FeatureAlignment =
  | 'left'
  | 'center_horizontal'
  | 'right'
  | 'top'
  | 'center_vertical'
  | 'bottom'

export type FeatureDistribution =
  | 'horizontal_gaps'
  | 'horizontal_centers'
  | 'vertical_gaps'
  | 'vertical_centers'

export type SketchInsertTarget =
  | { kind: 'segment'; segmentIndex: number; point: Point; t: number }
  | { kind: 'extend_start'; point: Point }
  | { kind: 'extend_end'; point: Point }

export type SelectedNode =
  | { type: 'project' }
  | { type: 'grid' }
  | { type: 'stock' }
  | { type: 'origin' }
  | { type: 'backdrop' }
  | { type: 'features_root' }
  | { type: 'regions_root' }
  | { type: 'construction_root' }
  | { type: 'tabs_root' }
  | { type: 'clamps_root' }
  | { type: 'folder'; folderId: string }
  | { type: 'feature'; featureId: string }
  | { type: 'tab'; tabId: string }
  | { type: 'clamp'; clampId: string }
  | null

export type PendingAddTool =
  | { shape: 'origin'; session: number }
  | { shape: 'rect'; anchor: Point | null; session: number }
  | { shape: 'circle'; anchor: Point | null; session: number }
  | { shape: 'ellipse'; anchor: Point | null; session: number }
  | { shape: 'tab'; anchor: Point | null; session: number }
  | { shape: 'clamp'; anchor: Point | null; session: number }
  | { shape: 'text'; config: TextToolConfig; session: number }
  | { shape: 'polygon'; points: Point[]; session: number }
  | { shape: 'spline'; points: Point[]; session: number }
  | {
      shape: 'composite'
      start: Point | null
      lastPoint: Point | null
      segments: Segment[]
      currentMode: CompositeSegmentMode
      pendingArcEnd: Point | null
      closed: boolean
      session: number
    }
  | { shape: 'slot'; points: Point[]; session: number }
  | { shape: 'ngon'; anchor: Point | null; sides: number; session: number }
  | {
      shape: 'gear'
      anchor: Point | null
      outsideRadius: number | null
      params: GearCreationParams
      session: number
    }
  | { shape: 'roundrect'; anchor: Point | null; corner: number; session: number }
  | { shape: 'chamferrect'; anchor: Point | null; corner: number; session: number }
  /**
   * A canned shape's parameters are being edited in the canvas side panel, the
   * same panel creation uses. The row exists already; Apply is one
   * `updateFeature` write. Transient, never persisted.
   */
  | { shape: 'canned-edit'; featureId: string; session: number }
  /**
   * A canned rotary model (Turn/Polygon) or pattern (Thread/Flutes) being
   * created in the canvas creation panel (issue #1112 rt2-b). The panel owns
   * the fields and calls the same store action the old dialog did, so the
   * pending session only says which shape's panel is open. Transient, never
   * persisted.
   */
  | { shape: 'rotary-solid'; kind: RotarySolidCannedKind; session: number }
  | { shape: 'rotary-pattern'; kind: RotaryPatternCannedKind; session: number }

/** The canned rotary models the canvas creation panel creates (Turn/Polygon). */
export type RotarySolidCannedKind = 'turn' | 'polygon'

/** The canned rotary patterns the canvas creation panel creates (Thread/Flutes). */
export type RotaryPatternCannedKind = 'thread' | 'flutes'

export type CompositeSegmentMode = 'line' | 'arc' | 'spline'
export type CreationTarget = 'feature' | 'line' | 'region' | 'construction'

/**
 * Transient tape-measure state. Not persisted, not in undo history.
 * `first` is the anchored start of an in-progress measurement; `frozen` is the
 * last completed A→B measurement, shown until the next click starts a new one.
 */
export interface TapeMeasureState {
  first: Point | null
  frozen: { a: Point; b: Point } | null
}

/**
 * Transient permanent-dimension placement tool. Anchors accumulate as the user
 * clicks (a, then b, then c for angles); the canvas then enters an offset-pick
 * phase and commits via `addDimensionAnnotation`. Not in undo history.
 */
export interface PendingDimensionTool {
  type: DimensionType
  a: DimensionAnchor | null
  b: DimensionAnchor | null
  c: DimensionAnchor | null
  session: number
}

export interface PendingMoveTool {
  mode: 'move' | 'copy'
  entityType: 'feature' | 'clamp' | 'tab' | 'backdrop'
  entityIds: string[]
  fromPoint: Point | null
  toPoint: Point | null
  session: number
  /** Override project copyMode for this placement gesture. */
  copyMode?: 'reference' | 'independent'
  modelPlacementBounds?: ReturnType<typeof import('../types/project').getStockBounds>
}

export interface PendingTransformTool {
  mode: 'resize' | 'rotate' | 'mirror'
  entityType: 'feature' | 'backdrop'
  entityIds: string[]
  referenceStart: Point | null
  referenceEnd: Point | null
  keepOriginals: boolean
  session: number
  modelAlignment?: true
}

export interface PendingOffsetTool {
  entityIds: string[]
  session: number
}

/** Transient one-shot copy-placement workflow; never stored in .camj. */
export type FeatureDistributionPickTarget = 'guide' | 'radial-center' | null

/** What a canvas click means while a text layout is being configured. */
export type TextLayoutPickTarget = 'guide' | 'center' | null

/**
 * An in-progress baseline edit on an existing text feature.
 *
 * Laying text on an arc or a guide is an *edit*, not part of creating the text
 * — it lives with the distribution workflows rather than the text tool, and it
 * can be reopened on a run that already curves. So it keys on a feature id
 * rather than riding on `pendingAdd`.
 */
export interface PendingTextLayout {
  featureId: string
  layout: TextLayout | null
  /** Arc centre, once picked; the radius drag runs from it. */
  center: Point | null
  /** Guide picked for a path layout. */
  guideId: string | null
  pickTarget: TextLayoutPickTarget
  /**
   * True once the user has set the arc direction themselves, after which the
   * drag stops inferring it from which side of the centre the cursor is on.
   * Transient: it describes the gesture, not the text.
   */
  directionPinned: boolean
  session: number
}

/** The Nest panel's subject (issue #741): the selection it was opened on. */
export interface PendingNest {
  sourceIds: string[]
  session: number
  /**
   * The nest this panel has made, which Nest again, Keep improving and Discard
   * act on; null until the first nest. Nests are not reopened from a selection
   * later: their records exist only in memory (#889).
   */
  nestId: string | null
}

export interface PendingFeatureDistribution {
  sourceIds: string[]
  guideId: string | null
  pickTarget: FeatureDistributionPickTarget
  radialCenterPicked: boolean
  spec: FeatureDistributionSpec
  session: number
}

export type PendingShapeActionTool =
  | {
      kind: 'join'
      entityIds: string[]
      keepOriginals: boolean
      session: number
    }
  | {
      kind: 'cut'
      cutterIds: string[]
      targetIds: string[]
      phase: 'cutters' | 'targets'
      keepOriginals: boolean
      session: number
    }

export interface ProjectHistory {
  past: Project[]
  future: Project[]
  transactionStart: Project | null
}

export interface SketchEditSession {
  entityType: 'feature' | 'clamp' | 'tab'
  entityId: string
  snapshot: Project
  pastLength: number
}

export interface PendingConstraint {
  featureId: string
  anchor: {
    point: Point
    snapMode: SnapMode | null
  } | null
  reference: {
    point: Point
    featureId: string | null
    snapMode: SnapMode | null
    segment?: { a: Point; b: Point }
    intersection?: ConstraintIntersectionReference
  } | null
  session: number
}

export interface PendingSketchEdit {
  tool: 'trim' | 'extend'
  phase: 'pick-subject' | 'pick-reference'
  subject?: {
    featureId: string
    segmentIndex: number
    point: Point
    t: number
  }
}

export interface LoadProjectOptions {
  filePath?: string | null
  markDirty?: boolean
  loadWarning?: string | null
}

export interface ProjectStore {
  project: Project
  selection: SelectionState
  creationTarget: CreationTarget
  pendingAdd: PendingAddTool | null
  pendingMove: PendingMoveTool | null
  pendingTransform: PendingTransformTool | null
  pendingOffset: PendingOffsetTool | null
  pendingFeatureDistribution: PendingFeatureDistribution | null
  pendingNest: PendingNest | null
  /**
   * A keep-improving search is running (#862). Its better layouts are applied
   * live, but toolpath generation waits until it ends, like during a drag.
   */
  nestSearching: boolean
  pendingShapeAction: PendingShapeActionTool | null
  backdropImageLoading: boolean
  sketchEditSession: SketchEditSession | null
  pendingConstraint: PendingConstraint | null
  pendingSketchEdit: PendingSketchEdit | null
  // ---- Measure & dimensions (transient tool state, not persisted) ----
  tapeMeasure: TapeMeasureState | null
  pendingDimension: PendingDimensionTool | null
  /** When true, the next canvas click on a dimension deletes it. */
  dimensionDeleteArmed: boolean
  /** Currently selected dimension annotation, or null. Not in undo history. */
  selectedAnnotationId: string | null
  history: ProjectHistory

  // ---- Session state (not persisted in .camj) ----
  /** True while a project file is being parsed and loaded. */
  projectLoading: boolean
  /** Set when a loaded file's schema version is newer than this build supports; surfaced once to the user. */
  loadWarning: string | null
  /**
   * Structured machine diagnostics from the most recent load (#1119):
   * a machine kept because its templates still break a rule, machines moved
   * to My Machines, duplicate consolidations and re-keyed ids. The load
   * warning carries the same information as one string; this list is what the
   * machine manager and the export dialog show line by line.
   */
  machineLoadDiagnostics: MachineLoadDiagnostic[]
  /** Clear the pending {@link loadWarning} after it has been shown. */
  clearLoadWarning: () => void
  /** Incremented each time a new project is created or loaded. Used by viewports to reset their view state. */
  projectKey: number
  /** Filesystem path of the currently open file. Null in the browser or when no file is open. */
  filePath: string | null
  /** Path of the most recent G-code export. Null until first export this session. */
  lastExportPath: string | null
  /** Path of the most recent 3D model export. Null until first export this session. */
  lastModelExportPath: string | null
  /** True when the project has unsaved changes. */
  dirty: boolean

  createNewProject: (template?: Project, name?: string) => void
  setProjectName: (name: string) => void
  setShowFeatureInfo: (visible: boolean) => void
  setShowDimensions: (visible: boolean) => void
  setCopyMode: (mode: 'reference' | 'independent') => void
  setProjectClearances: (patch: Partial<Pick<Project['meta'], 'maxTravelZ' | 'operationClearanceZ' | 'modelAboveStock' | 'clampClearanceXY' | 'clampClearanceZ' | 'maxSpoilboardCutDepth' | 'movesBetweenCuts'>>) => void
  setOrigin: (origin: Project['origin']) => void
  startPlaceOrigin: () => void
  placeOriginAt: (point: Point) => void
  loadBackdropImage: (input: Pick<BackdropImage, 'name' | 'mimeType' | 'imageDataUrl' | 'intrinsicWidth' | 'intrinsicHeight'>) => void
  setBackdropImageLoading: (loading: boolean) => void
  setBackdrop: (backdrop: BackdropImage | null) => void
  updateBackdrop: (patch: Partial<BackdropImage>) => void
  deleteBackdrop: () => void
  /**
   * Atomically embed (or clear) the project's machine snapshot. The machine
   * *library* is an application preference in `src/machine/` and is never
   * stored in the project; this copies the chosen definition by value so a
   * later library edit cannot change the project's exported G-code.
   */
  setProjectMachine: (definition: MachineDefinition | null) => void
  loadProject: (p: Project, options?: LoadProjectOptions) => void
  saveProject: () => string
  /** Called after a successful open — records the file path and clears the session. Pass `markDirty: true` when importing an external project so it starts unsaved. */
  openProjectFromText: (content: string, path: string | null, options?: { markDirty?: boolean }) => void
  /** Called after a successful save — records the path that was written to. */
  markSaved: (path: string | null) => void
  /** Called after a successful G-code export — records the export path. */
  markExported: (path: string) => void
  /** Called after a successful 3D model export — records the export path. */
  markModelExported: (path: string) => void
  undo: () => void
  redo: () => void
  beginHistoryTransaction: () => void
  commitHistoryTransaction: () => void
  cancelHistoryTransaction: () => void

  // ---- Measure & dimensions ----
  /** Persistent dimension annotation actions (history-tracked). */
  addDimensionAnnotation: (annotation: Omit<DimensionAnnotation, 'id'>) => string
  updateDimensionAnnotation: (id: string, patch: Partial<DimensionAnnotation>) => void
  deleteDimensionAnnotation: (id: string) => void
  selectAnnotation: (id: string | null) => void
  /** Transient tape-measure tool. */
  startTapeMeasure: () => void
  tapeMeasureClick: (point: Point) => void
  clearTapeMeasure: () => void
  /** Transient permanent-dimension placement tool. */
  startDimensionTool: (type: DimensionType) => void
  setPendingDimensionType: (type: DimensionType) => void
  pendingDimensionPick: (anchor: DimensionAnchor) => void
  cancelPendingDimension: () => void
  /** Transient "click a dimension to delete it" mode. */
  setDimensionDeleteArmed: (armed: boolean) => void

  setStock: (stock: Stock) => void
  /** Set the stock and the machine origin in one undo step (a block↔bar switch moves both). */
  setStockAndOrigin: (stock: Stock, origin: Project['origin']) => void
  /**
   * Switch the stock between a block, a round bar and a square blank in one
   * undo step: the origin follows, a bar gains a chuck, a block loses every
   * chuck and tailstock (#392 slice C, square blank #1016 C2-S2).
   */
  setStockShape: (shape: 'block' | 'round' | 'square') => void
  setShapedStock: (top: string, side: string, alignment: import('../engine/shapedStock').Alignment) => void
  setStockSourceFeature: (featureId: string | null) => void
  enterStockSketchEdit: (featureId: string) => void
  /** Resize rectangular stock by changing width or height while holding one side fixed. */
  setRectStockDimension: (axis: 'width' | 'height', value: number, heldSide: 'left' | 'right' | 'top' | 'bottom') => void
  setGrid: (grid: GridSettings) => void
  setUnits: (units: Project['meta']['units'], mode: 'convert' | 'reinterpret') => void
  setCreationTarget: (target: CreationTarget) => void

  addFeatureFolder: (section?: 'features' | 'regions' | 'construction') => string
  updateFeatureFolder: (id: string, patch: Partial<FeatureFolder>) => void
  deleteFeatureFolder: (id: string) => void
  assignFeaturesToFolder: (featureIds: string[], folderId: string | null) => void
  moveFeatureTreeFeature: (featureId: string, folderId: string | null, beforeFeatureId?: string | null) => void
  reorderFeatureTreeEntries: (entries: FeatureTreeEntry[]) => void
  setAllFeaturesVisible: (visible: boolean) => void
  setAllRegionsVisible: (visible: boolean) => void
  setAllConstructionVisible: (visible: boolean) => void
  toggleFolderVisible: (folderId: string) => void
  toggleRegionFolderVisible: (folderId: string) => void
  toggleConstructionFolderVisible: (folderId: string) => void
  selectFolderFeatures: (folderId: string) => void
  toggleFolderGrouped: (folderId: string) => void
  revealFeatureFolder: (folderId: string) => void
  groupSelectedFeaturesIntoNewFolder: () => string
  addFeature: (feature: SketchFeature) => void
  importShapes: (input: { fileName: string; sourceType: ImportSourceType; shapes: ImportedShape[]; classified?: ClassifiedShape[] }) => string[]
  importCamjFolders: (input: { fileName: string; sourceProject: Project; selectedFolderIds: string[]; importStock?: boolean }) => string[]
  /** Draws pockets and holes found on an imported model as features in a folder after it (issue #1206). */
  addRecognizedFeatures: (input: AddRecognizedFeaturesInput) => string[]
  updateFeature: (id: string, patch: Partial<SketchFeature>) => void
  updateFeatures: (ids: string[], patch: Partial<SketchFeature>) => void
  deleteFeature: (id: string) => void
  deleteFeatures: (ids: string[]) => void
  mergeSelectedFeatures: (keepOriginals?: boolean) => string[]
  cutSelectedFeatures: (keepOriginals?: boolean) => string[]
  offsetSelectedFeatures: (distance: number) => string[]
  expandTextFeature: (textFeatureId: string) => void
  /** Explode a canned shape into plain outline rows (issue #1112). */
  expandCannedFeature: (cannedFeatureId: string) => void
  reorderFeatures: (ids: string[]) => void
  alignFeatures: (ids: string[], alignment: FeatureAlignment) => void
  distributeFeatures: (ids: string[], distribution: FeatureDistribution) => void

  addClamp: () => string
  updateClamp: (id: string, patch: Partial<Clamp>) => void
  updateClamps: (ids: string[], patch: Partial<Clamp>) => void
  deleteClamp: (id: string) => void
  deleteClamps: (ids: string[]) => void
  setAllClampsVisible: (visible: boolean) => void
  startAddClampPlacement: () => void
  startMoveClamp: (clampId: string) => void
  startCopyClamp: (clampId: string) => void
  duplicateClamp: (id: string) => string | null

  enterTabEdit: (id: string) => void
  moveTabControl: (tabId: string, control: SketchControlRef, point: Point) => void
  updateTab: (id: string, patch: Partial<Tab>) => void
  updateTabs: (ids: string[], patch: Partial<Tab>) => void
  deleteTab: (id: string) => void
  deleteTabs: (ids: string[]) => void
  setAllTabsVisible: (visible: boolean) => void
  startAddTabPlacement: () => void
  startMoveTab: (tabId: string) => void
  startCopyTab: (tabId: string) => void
  autoPlaceTabsForOperation: (operationId: string) => void

  addTool: () => string
  importTools: (tools: Array<Omit<Tool, 'id'>>) => string[]
  updateTool: (id: string, patch: Partial<Tool>) => void
  deleteTool: (id: string) => void
  duplicateTool: (id: string) => string | null

  addOperation: (
    kind: OperationKind,
    pass: OperationPass,
    target: OperationTarget,
    libraryTools?: ToolLibraryEntry[],
  ) => string | null
  addFlatBottomVCarve: (target: OperationTarget, libraryTools?: ToolLibraryEntry[]) => string | null
  updateOperation: (id: string, patch: Partial<Operation>) => void
  createRestOperation: (operationId: string) => { operationId: string | null; regionIds: string[]; warnings: ToolpathWarning[] }
  applyCamPlan: (plan: CamPlanDraft) => ApplyCamPlanResult
  setAllOperationToolpathVisibility: (visible: boolean) => void
  /**
   * Show or hide the toolpaths of one setup's operations (issue #1186), as one
   * undo step. Membership is the CAM panel's: the operations the setup owns,
   * with one that names no setup reading as the project's first setup.
   */
  setSetupOperationToolpathVisibility: (setupId: string, visible: boolean) => void
  deleteOperation: (id: string) => void
  duplicateOperation: (id: string) => string | null
  reorderOperations: (ids: string[]) => void

  // ---- Machining setups (issue #944) ----
  /** Add a setup. Returns its id, or null when the orientation is not one this build can machine. */
  editBands: (edit: import('./helpers/bandEdits').BandEdit) => boolean
  createSetup: (input: { name?: string; orientation: SetupOrientation; kind?: 'around' }) => string | null
  renameSetup: (id: string, name: string) => void
  /** Atomic setup property edit; realizes a provisional setup in the same undo step. */
  updateSetup: (id: string, patch: { name?: string; flipAxis?: 'x' | 'y'; registration?: MachiningSetup['registration']; notes?: string }) => boolean
  /**
   * Remove a setup together with its operations, as one undo step. False for
   * the last setup or an unknown id. Destructive: a UI that calls this must
   * first confirm with the user, listing the operations that will go.
   */
  deleteSetup: (id: string) => boolean
  /**
   * Switch the workspace to a setup. New operations join it. A view choice,
   * not an edit: it is never an undo step, does not mark the project changed,
   * and undo/redo leave the workspace on the setup it is on.
   */
  setActiveSetup: (id: string) => void
  /**
   * Move an operation to another setup (issue #946). Its targets are judged
   * from the new face: those it cannot reach are dropped, and the move is
   * refused when no valid target would be left. Plan it with
   * `planOperationMove` first to show the user what will go.
   */
  assignOperationToSetup: (operationId: string, setupId: string) => void
  /** Change the face features are drawn on. Their stock-space Z span is not touched. */
  setFeatureAuthoringFace: (featureIds: string[], face: SetupFace) => void

  selectFeature: (id: string | null, additive?: boolean, expandGroup?: boolean) => void
  selectFeatures: (ids: string[]) => void
  selectProject: () => void
  selectGrid: () => void
  selectStock: () => void
  selectOrigin: () => void
  selectBackdrop: () => void
  selectFeaturesRoot: () => void
  selectRegionsRoot: () => void
  selectConstructionRoot: () => void
  selectTabsRoot: () => void
  selectClampsRoot: () => void
  selectFeatureFolder: (id: string) => void
  selectTab: (id: string, additive?: boolean) => void
  selectClamp: (id: string, additive?: boolean) => void
  selectTabs: (ids: string[]) => void
  selectClamps: (ids: string[]) => void
  selectAllTabs: () => void
  selectAllClamps: () => void
  hoverFeature: (id: string | null) => void
  enterSketchEdit: (id: string) => void
  enterClampEdit: (id: string) => void
  applySketchEdit: () => void
  cancelSketchEdit: () => void
  setSketchEditTool: (tool: SketchEditTool | null) => void
  setActiveControl: (control: SketchControlRef | null) => void
  setPendingSketchSubject: (subject: NonNullable<PendingSketchEdit['subject']>) => void
  cancelPendingSketchEdit: () => void
  moveFeatureControl: (featureId: string, control: SketchControlRef, point: Point) => void
  insertFeaturePoint: (featureId: string, target: SketchInsertTarget) => void
  joinOpenFeatureEndpoints: (
    featureId: string,
    endpoint: OpenProfileEndpoint,
    targetFeatureId: string,
    targetEndpoint: OpenProfileEndpoint,
  ) => boolean
  deleteFeaturePoint: (featureId: string, anchorIndex: number) => void
  deleteFeatureSegment: (featureId: string, segmentIndex: number) => void
  disconnectFeaturePoint: (featureId: string, anchorIndex: number) => void
  filletFeaturePoint: (featureId: string, anchorIndex: number, radius: number) => void
  chamferFeaturePoint: (featureId: string, anchorIndex: number, distance: number) => void
  trimFeatureSegment: (subject: { featureId: string; segmentIndex: number; point?: Point; t?: number }, cutter: { featureId: string; segmentIndex: number; point?: Point; t?: number }) => string[]
  extendFeatureEndpoint: (subject: { featureId: string; segmentIndex: number; point?: Point; t?: number }, target: { featureId: string; segmentIndex: number; point?: Point; t?: number }) => string[]
  makeUnique: (instanceId: string) => void
  moveClampControl: (clampId: string, control: SketchControlRef, point: Point) => void

  startAddRectPlacement: () => void
  startAddCirclePlacement: () => void
  startAddEllipsePlacement: () => void
  startAddPolygonPlacement: () => void
  startAddSplinePlacement: () => void
  startAddCompositePlacement: () => void
  startAddTextPlacement: (config: TextToolConfig) => void
  // Text baseline editing — an edit on an existing run, grouped with the
  // distribution workflows rather than with text creation.
  pendingTextLayout: PendingTextLayout | null
  /** Begin laying the selected text feature on an arc or a guide. */
  startTextLayout: (kind?: TextLayoutKind) => void
  cancelTextLayout: () => void
  /** Replace the pending baseline (null = straight). */
  updateTextLayout: (layout: TextLayout | null) => void
  setTextLayoutPickTarget: (target: TextLayoutPickTarget) => void
  /** Set or clear the arc centre; the radius drag runs from it. */
  setTextLayoutCenter: (center: Point | null) => void
  /** Bake a picked guide outline into the pending path layout. */
  setTextLayoutGuide: (featureId: string) => void
  /** Apply the pending baseline to the feature and resize its frame. */
  completeTextLayout: () => string[]
  startAddSlotPlacement: () => void
  startAddNgonPlacement: () => void
  startAddGearPlacement: () => void
  startAddRoundRectPlacement: () => void
  startAddChamferRectPlacement: () => void
  /** Reopen a canned shape's parameters in the canvas creation side panel. */
  beginCannedShapeEdit: (featureId: string) => void
  /**
   * Open the Turn/Polygon creation panel (issue #1112 rt2-b). Offered on every
   * face of a bar-stock rotary project, so the model can be made from Top or
   * Bottom as well as Around.
   */
  startAddRotarySolidPlacement: (kind: RotarySolidCannedKind) => void
  /** Open the Thread/Flutes creation panel; Around on a round bar only. */
  startAddRotaryPatternPlacement: (kind: RotaryPatternCannedKind) => void
  cancelPendingAdd: () => void
  setPendingAddAnchor: (point: Point) => void
  placePendingAddAt: (point: Point) => void
  placePendingTextAt: (point: Point) => string[]
  addPendingPolygonPoint: (point: Point) => void
  undoPendingPolygonPoint: () => void
  completePendingPolygon: () => void
  completePendingOpenPath: () => void
  setPendingCompositeMode: (mode: CompositeSegmentMode) => void
  addPendingCompositePoint: (point: Point) => void
  undoPendingCompositeStep: () => void
  closePendingCompositeDraft: () => void
  completePendingComposite: () => void
  completePendingOpenComposite: () => void
  setPendingNgonSides: (n: number) => void
  setPendingGearParams: (patch: Partial<GearCreationParams>) => void
  setPendingGearRadiusAt: (point: Point) => void
  completePendingGear: () => string[]
  setPendingRectCorner: (n: number) => void
  placePendingSlotAt: (p3: Point) => void
  placePendingNgonAt: (point: Point) => void
  startMoveFeature: (featureId: string) => void
  startModelPlacement: (ids: readonly string[], action: Exclude<import('./helpers/modelPlacement').ModelPlacementAction, 'layFlat' | 'alignZ'>) => import('./helpers/modelPlacement').ModelPlacementResult
  applyModelLayFlat: (source: Project, draft: import('./helpers/modelLayFlat').ModelLayFlatDraft, confirmIndependence: boolean) => boolean
  startCopyFeature: (featureId: string, copyMode?: 'reference' | 'independent') => void
  startResizeFeature: (featureId: string) => void
  startRotateFeature: (featureId: string) => void
  startMirrorFeature: (featureId: string) => void
  startMoveBackdrop: () => void
  startResizeBackdrop: () => void
  startRotateBackdrop: () => void
  startJoinSelectedFeatures: () => void
  startCutSelectedFeatures: () => void
  cancelPendingShapeAction: () => void
  confirmCutCutters: () => void
  setPendingShapeActionKeepOriginals: (keepOriginals: boolean) => void
  completePendingShapeAction: () => string[]
  startOffsetSelectedFeatures: () => void
  cancelPendingOffset: () => void
  completePendingOffset: (distance: number) => string[]
  cancelPendingMove: () => void
  setPendingMoveFrom: (point: Point) => void
  setPendingMoveTo: (point: Point) => void
  completePendingMove: (toPoint: Point, copyCount?: number) => void
  startFeatureDistribution: (mode?: FeatureDistributionMode) => void
  updateFeatureDistribution: (spec: FeatureDistributionSpec) => void
  setFeatureDistributionPickTarget: (target: FeatureDistributionPickTarget) => void
  setFeatureDistributionGuide: (featureId: string) => void
  setFeatureDistributionRadialCenter: (center: Point) => void
  cancelFeatureDistribution: () => void
  completeFeatureDistribution: () => string[]
  /** Open the Nest panel on the current feature selection (issue #741). */
  startNest: () => void
  cancelNest: () => void
  setNestSearching: (searching: boolean) => void
  /** Commit a computed sheet nest as one history step; returns the nest id, or null if nothing changed (issue #741). */
  applyNest: (input: ApplyNestInput) => string | null
  /** Remove a nest's copies, strip them from operations and restore moved originals, as one history step. */
  discardNest: (nestId: string) => void
  cancelPendingTransform: () => void
  setPendingTransformReferenceStart: (point: Point) => void
  setPendingTransformReferenceEnd: (point: Point) => void
  setPendingTransformKeepOriginals: (keepOriginals: boolean) => void
  completePendingTransform: (previewPoint: Point, copyCount?: number) => void

  addRectFeature: (name: string, x: number, y: number, w: number, h: number, depth: number) => void
  addCircleFeature: (name: string, cx: number, cy: number, r: number, depth: number) => void
  addEllipseFeature: (name: string, cx: number, cy: number, rx: number, ry: number, depth: number) => void
  addPolygonFeature: (name: string, points: Point[], depth: number) => void
  addSplineFeature: (name: string, points: Point[], depth: number) => void
  addSlotFeature: (name: string, p1: Point, p2: Point, width: number, depth: number) => void
  addNgonFeature: (name: string, cx: number, cy: number, sides: number, circumradius: number, firstVertexAngle: number, depth: number) => void
  addGearFeature: (name: string, center: Point, outsideRadius: number, params: GearCreationParams, depth: number) => string[]
  /**
   * Canned Thread/Flutes on the Around face (issue #1112 F): one canned feature
   * drawing all its open `line` outlines, in one undo step. Creation adds no
   * operation and takes no tool. Returns the feature id, or a typed refusal
   * that changed nothing.
   */
  addRotaryPattern: (input: RotaryPatternInput) => RotaryPatternResult
  /**
   * Canned Turn and Polygon models on the Around face (issue #1112 G): one
   * generated `model` feature with its mesh asset, in one undo step. Creation
   * adds no folder and no operation, and takes no tool; rotary operations are
   * added to the model the ordinary way. Changing the parameters later rebuilds
   * the mesh. A typed refusal changes nothing.
   */
  addRotarySolid: (input: RotarySolidInput) => RotarySolidResult
  addRoundRectFeature: (name: string, x: number, y: number, w: number, h: number, corner: number, depth: number) => void
  addChamferRectFeature: (name: string, x: number, y: number, w: number, h: number, corner: number, depth: number) => void

  beginConstraint: (featureId: string) => void
  setConstraintAnchor: (anchor: { point: Point; snapMode: SnapMode | null }) => void
  setConstraintReference: (reference: {
    point: Point
    featureId: string | null
    snapMode: SnapMode | null
    segment?: { a: Point; b: Point }
    intersection?: ConstraintIntersectionReference
  }) => void
  commitConstraintDistance: (distance: number) => void
  cancelPendingConstraint: () => void
  deleteConstraint: (featureId: string, constraintId: string) => void
  updateConstraintValue: (featureId: string, constraintId: string, newValue: number) => void
}
