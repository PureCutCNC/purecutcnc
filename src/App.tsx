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

import { useModelPlacementCommands } from './app/useModelPlacementCommands'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CAMPanel } from './components/cam/CAMPanel'
import { operationOnActiveSetup } from './components/cam/setupSections'
import { SketchCanvas, type SketchCanvasHandle } from './components/canvas/SketchCanvas'
import type { OperationKind } from './types/project'
import { FeatureContextMenu } from './components/feature-tree/FeatureContextMenu'
import { FeatureTree } from './components/feature-tree/FeatureTree'
import { PropertiesPanel } from './components/feature-tree/PropertiesPanel'
import { AppShell } from './components/layout/AppShell'
import { isTabletMode, useShellMode } from './components/layout/useShellMode'
import { CreationToolbar, GlobalToolbar } from './components/layout/Toolbar'
import { SimulationViewport, type SimulationViewportHandle } from './components/simulation/SimulationViewport'
import { Viewport3D, type Viewport3DHandle } from './components/viewport3d/Viewport3D'
import { type ToolpathVisibility, DEFAULT_TOOLPATH_VISIBILITY, ALL_TOOLPATH_HIDDEN } from './components/toolpathVisibility'
import { useToolpathLevelSelection } from './components/useToolpathLevelSelection'
import { ExportDialog } from './components/export/ExportDialog'
import { ModelExportDialog } from './components/export/ModelExportDialog'
import { PrintDesignDialog } from './components/export/PrintDesignDialog'
import { NewProjectDialog } from './components/project/NewProjectDialog'
import { ImportGeometryDialog } from './components/project/ImportGeometryDialog'
import { EmptyStateOverlay } from './components/onboarding/EmptyStateOverlay'
import { AboutDialog } from './components/about/AboutDialog'
import { MachineUpdateNotice } from './components/machine/MachineUpdateNotice'
import { toolpathGenerationDeferred, useProjectStore } from './store/projectStore'
import { useAppDesktopIntegration } from './app/useAppDesktopIntegration'
import { useLocalStorageState } from './hooks/useLocalStorageState'
import { useToolpathGeneration } from './app/useToolpathGeneration'
import { StatusBarExtras } from './components/layout/StatusBarExtras'
import { useExecutorPreference } from './app/toolpathGeneration/useExecutorPreference'
import { useSimulationModel, type SimulationMode } from './app/useSimulationModel'
import { useVerifyModel } from './app/verify/useVerifyModel'
import { useTreeContextMenu } from './app/useTreeContextMenu'
import { useFeatureTreeActions } from './app/useFeatureTreeActions'
import { useSnapSettings } from './app/useSnapSettings'
import { useZoomWindow } from './app/useZoomWindow'
import { useEmptyStateEngagement } from './app/useEmptyStateEngagement'
import { useOperationSelection } from './app/useOperationSelection'

const DEPTH_LEGEND_COLLAPSED_STORAGE_KEY = 'camcam.depthLegendCollapsed'

// Persist the depth-legend collapsed flag as the literal "true"/"false" string
// the previous hand-rolled site wrote (`String(bool)` / `=== 'true'`), not JSON,
// so existing stored values keep working unchanged.
const DEPTH_LEGEND_CODEC = {
  serialize: (collapsed: boolean): string => String(collapsed),
  deserialize: (raw: string): boolean => raw === 'true',
}

function App() {
  const [centerTab, setCenterTab] = useState<'sketch' | 'preview3d' | 'simulation'>('sketch')
  const [rightTab, setRightTab] = useState<'operations' | 'tools'>('operations')
  const tabletShell = isTabletMode(useShellMode())
  // The selection and its one write: selecting an operation of another face
  // turns the workspace over to that face (issue #1112 F3).
  const { selectedOperationId, selectOperation } = useOperationSelection()
  const [simulationDetailCells, setSimulationDetailCells] = useState(280)
  const [simulationMode, setSimulationMode] = useState<SimulationMode>('selected')
  // Non-null opens the Export G-code dialog; operationIds narrows the
  // pre-checked set to specific operations (per-operation export, issue #274).
  const [exportDialogRequest, setExportDialogRequest] = useState<{ operationIds?: string[] } | null>(null)
  const [showModelExportDialog, setShowModelExportDialog] = useState(false)
  const [showPrintDialog, setShowPrintDialog] = useState(false)
  const [showNewProjectDialog, setShowNewProjectDialog] = useState(false)
  const [showImportDialog, setShowImportDialog] = useState(false)
  const [showAboutDialog, setShowAboutDialog] = useState(false)
  const [toolpathVisibility, setToolpathVisibility] = useState<ToolpathVisibility>(DEFAULT_TOOLPATH_VISIBILITY)
  const [toolpathPanelExpanded, setToolpathPanelExpanded] = useState(true)
  const effectiveToolpathVisibility = toolpathPanelExpanded ? toolpathVisibility : ALL_TOOLPATH_HIDDEN
  // A1.3: operation kind armed in the CAM "Add operation" menu (on hover), so the
  // sketch canvas can highlight the features that operation could act on.
  const [operationHighlightKind, setOperationHighlightKind] = useState<OperationKind | null>(null)

  // Native menu "New" dispatches this after the dirty check — handled once here
  // rather than in each toolbar variant (GlobalToolbar / CreationToolbar / Toolbar).
  useEffect(() => {
    function handleMenuNew() { setShowNewProjectDialog(true) }
    window.addEventListener('purecutcnc:new-project', handleMenuNew)
    return () => window.removeEventListener('purecutcnc:new-project', handleMenuNew)
  }, [])

  const handleExportGcode = useCallback(() => setExportDialogRequest({}), [])
  const handlePrintDesign = useCallback(() => setShowPrintDialog(true), [])
  useAppDesktopIntegration({
    onExportGcode: handleExportGcode,
    onPrintDesign: handlePrintDesign,
    onShowAbout: () => setShowAboutDialog(true),
  })
  const { snapSettings, activeSnapMode, setActiveSnapMode, onToggleSnapEnabled, onToggleSnapMode } = useSnapSettings()
  const { zoomWindowActive, onZoomWindow, onZoomWindowComplete } = useZoomWindow()
  const [depthLegendCollapsed, setDepthLegendCollapsed] = useLocalStorageState<boolean>(
    DEPTH_LEGEND_COLLAPSED_STORAGE_KEY,
    // The feature-colour legend starts collapsed: it is a reference, not a
    // control, and it was taking the corner of the sketch (issue #1102 slice
    // D1). A stored choice from either direction is still honoured.
    true,
    { codec: DEPTH_LEGEND_CODEC },
  )
  const sketchCanvasRef = useRef<SketchCanvasHandle>(null)
  const viewport3dRef = useRef<Viewport3DHandle>(null)
  const simulationViewportRef = useRef<SimulationViewportHandle>(null)
  const hasAutoFramed3DRef = useRef(false)
  const {
    project,
    projectKey,
    projectLoading,
    loadWarning,
    clearLoadWarning,
    selection,
    startAddRectPlacement,
    pendingAdd,
  } = useProjectStore()

  const {
    treeContextMenu,
    menuRef,
    resolvedMenuPosition,
    menuFeature,
    menuTab,
    menuClamp,
    menuQuickOperations,
    menuFeatureTargetableFromFace,
    quickOpsSubmenu,
    setQuickOpsSubmenu,
    addToFolderSubmenu,
    setAddToFolderSubmenu,
    menuFeatureFolders,
    menuAddToOperationCandidates,
    menuRemoveFromOperationCandidates,
    addToOperationSubmenu,
    setAddToOperationSubmenu,
    removeFromOperationSubmenu,
    setRemoveFromOperationSubmenu,
    menuSelectionInGroupedFolder,
    menuSelectionSectionsMixed,
    menuSelectionIsGroup,
    menuHasMultipleSelection,
    menuCanUseAsStock,
    menuHasLockedSelection,
    menuFeatureHasLinkedInstances,
    openFeatureContextMenu,
    openClampContextMenu,
    openTabContextMenu,
    closeTreeContextMenu,
    openQuickOpsSubmenu,
    openAddToFolderSubmenu,
    openAddToOperationSubmenu,
    openRemoveFromOperationSubmenu,
  } = useTreeContextMenu({ project })

  // Selection follows the face (issue #1102): an operation of the setup the
  // workspace is not on is selected nowhere — not in the CAM list, the sketch
  // toolpaths or the simulation. The stored id is kept, so switching back to
  // its face restores the selection; only what reads it is derived.
  const selectedOperationForSetup = project.operations.find((operation) => operation.id === selectedOperationId)
  const effectiveSelectedOperationId =
    selectedOperationForSetup && operationOnActiveSetup(project, selectedOperationForSetup)
      ? selectedOperationForSetup.id
      : null

  const selectedOperation = useMemo(
    () => project.operations.find((operation) => operation.id === effectiveSelectedOperationId) ?? null,
    [effectiveSelectedOperationId, project.operations]
  )

  const selectedClampId = selection.selectedNode?.type === 'clamp' ? selection.selectedNode.clampId : null

  const { onWorkspaceViewChange, ...modelPlacement } = useModelPlacementCommands(project, projectKey, setCenterTab, closeTreeContextMenu)
  const handleCenterTabChange = useCallback((tab: 'sketch' | 'preview3d' | 'simulation') => {
    // The tab update is deliberately urgent: the simulation hook commits the
    // panel with a loading state and builds its heightfield afterwards, so a
    // transition here would only keep the panel aria-hidden for no benefit
    // (issue #1112 review P1).
    onWorkspaceViewChange(tab)
    setCenterTab(tab)
  }, [onWorkspaceViewChange])

  // Selecting another operation while the simulation panel is open is the
  // hook's input changing; it drops the old build and shows the overlay until
  // the new one lands. The selection itself stays cheap in every view.
  const handleSelectedOperationIdChange = selectOperation

  const featureActions = useFeatureTreeActions({
    setCenterTab,
    setRightTab,
    closeTreeContextMenu,
    onSelectedOperationIdChange: handleSelectedOperationIdChange,
  })

  const {
    emptyStateEngaged,
    onDraw: handleEmptyStateDraw,
    onImport: handleEmptyStateImport,
    onDismiss: handleEmptyStateDismiss,
    frameOpenedProject,
  } = useEmptyStateEngagement({
    projectKey,
    featureCount: project.features.length,
    pendingAdd,
    setCenterTab,
    setShowImportDialog,
    startAddRectPlacement,
    sketchCanvasRef,
    hasAutoFramed3DRef,
  })

  // Machine-local, deliberately outside the project and undo history: where a
  // toolpath was computed cannot change what it is (issue #675).
  const generationBackend = useExecutorPreference()

  // One regeneration per gesture or nest, when it ends — see toolpathGenerationDeferred.
  const deferGeneration = useProjectStore(toolpathGenerationDeferred)

  const {
    requestToolpath,
    generatingOperationIds, warningOperationIds,
    selectedToolpath,
    visibleToolpaths,
    collidingClampIds,
    generationStatus,
    stopGeneration,
    resumeGeneration,
    retryGeneration,
    service: generationService,
    contextRef: generationContextRef,
  } = useToolpathGeneration(
    project,
    selectedOperation,
    deferGeneration,
    // The document session (issue #675). A result produced before a new or
    // opened file must never land on the one that replaced it.
    projectKey,
    generationBackend.resolved,
  )

  const toolpathLevelSelection = useToolpathLevelSelection(selectedOperation, selectedToolpath)

  const { simulationResult, simulationChainWarning, simulationOperationCount, simulationInputPending, simulationPlaybackInput, simulationSetup, simulationClamps, simulationStock, simulationOrigin, simulationBar, simulationFlatRoundBar } = useSimulationModel({
    project,
    centerTab,
    simulationMode,
    simulationDetailCells,
    selectedOperation,
    selectedToolpath,
    requestToolpath,
  })

  // The simulation viewport's Verify mode (issue #1269): runs only on demand.
  const verifyModel = useVerifyModel({ project, selectedOperationId: selectedOperation?.id ?? null, detailCells: simulationDetailCells, requestToolpath })

  // Surface a one-time warning when a loaded file is newer than this build supports.
  useEffect(() => {
    if (loadWarning) {
      window.alert(loadWarning)
      clearLoadWarning()
    }
  }, [loadWarning, clearLoadWarning])

  useEffect(() => {
    if (centerTab !== 'preview3d' || hasAutoFramed3DRef.current) {
      return
    }

    let frame1 = 0
    let frame2 = 0
    frame1 = window.requestAnimationFrame(() => {
      frame2 = window.requestAnimationFrame(() => {
        viewport3dRef.current?.zoomToModel()
        hasAutoFramed3DRef.current = true
      })
    })

    return () => {
      window.cancelAnimationFrame(frame1)
      window.cancelAnimationFrame(frame2)
    }
  }, [centerTab])

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null
      if (
        target instanceof HTMLInputElement
        || target instanceof HTMLTextAreaElement
        || target instanceof HTMLSelectElement
        || target?.isContentEditable
      ) {
        return
      }

      const isPrimaryModifier = event.metaKey || event.ctrlKey
      if (!isPrimaryModifier) {
        return
      }

      if (event.key.toLowerCase() === 'a') {
        event.preventDefault()
        const { project, selectFeatures } = useProjectStore.getState()
        selectFeatures(project.features.filter((f) => f.visible).map((f) => f.id))
        return
      }

      // Cmd/Ctrl+P prints the design document instead of the app shell. On
      // desktop the native menu accelerator usually consumes the key first;
      // this covers the web app and any platform that lets it through.
      if (event.key.toLowerCase() === 'p' && !event.shiftKey) {
        event.preventDefault()
        setShowPrintDialog(true)
        return
      }

      if (event.key.toLowerCase() === 'z' && !event.shiftKey) {
        event.preventDefault()
        useProjectStore.getState().undo()
        return
      }

      if (
        (event.key.toLowerCase() === 'z' && event.shiftKey)
        || (event.ctrlKey && !event.metaKey && event.key.toLowerCase() === 'y')
      ) {
        event.preventDefault()
        useProjectStore.getState().redo()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [])

  function handleZoomToModel() {
    if (centerTab === 'preview3d') {
      viewport3dRef.current?.zoomToModel()
      return
    }

    if (centerTab === 'simulation') {
      simulationViewportRef.current?.zoomToModel()
      return
    }

    sketchCanvasRef.current?.zoomToModel()
  }

  function handleImportComplete() {
    setCenterTab('sketch')
    window.requestAnimationFrame(() => {
      sketchCanvasRef.current?.zoomToModel()
    })
  }


  return (
    <>
      <AppShell
        {...modelPlacement.workspaceProps}
        globalToolbar={
          <GlobalToolbar
            onZoomToModel={handleZoomToModel}
            onZoomWindow={onZoomWindow}
            zoomWindowActive={zoomWindowActive}
            onImportComplete={handleImportComplete}
            onExportModel={() => setShowModelExportDialog(true)}
            onPrintDesign={handlePrintDesign}
            snapSettings={snapSettings}
            activeSnapMode={activeSnapMode}
            onToggleSnapEnabled={onToggleSnapEnabled}
            onToggleSnapMode={onToggleSnapMode}
          />
        }
        creationToolbar={
          <CreationToolbar
            onZoomToModel={handleZoomToModel}
            layout="vertical"
          />
        }
        sketchCanvas={
          <>
            <SketchCanvas
              isActive={centerTab === 'sketch'}
              modelPlacementBack={modelPlacement.sketchBack}
              ref={sketchCanvasRef}
              onFeatureContextMenu={openFeatureContextMenu}
              onTabContextMenu={openTabContextMenu}
              onClampContextMenu={openClampContextMenu}
              toolpaths={visibleToolpaths}
              selectedOperationId={effectiveSelectedOperationId}
              collidingClampIds={collidingClampIds}
              snapSettings={snapSettings}
              zoomWindowActive={zoomWindowActive && centerTab === 'sketch'}
              onZoomWindowComplete={onZoomWindowComplete}
              onActiveSnapModeChange={setActiveSnapMode}
              depthLegendCollapsed={depthLegendCollapsed}
              onToggleDepthLegend={() => setDepthLegendCollapsed((value) => !value)}
              toolpathVisibility={effectiveToolpathVisibility}
              onToolpathVisibilityChange={setToolpathVisibility}
              toolpathPanelExpanded={toolpathPanelExpanded}
              onToolpathPanelExpandedChange={setToolpathPanelExpanded}
              toolpathLevel={toolpathLevelSelection.level}
              toolpathLevelValues={toolpathLevelSelection.levels}
              onToolpathLevelChange={toolpathLevelSelection.setLevel}
              operationHighlightKind={operationHighlightKind}
            />
            {project.features.length === 0 && !pendingAdd && !emptyStateEngaged ? (
              <EmptyStateOverlay
                onDraw={handleEmptyStateDraw}
                onImport={handleEmptyStateImport}
                onExampleOpened={frameOpenedProject}
                onDismiss={handleEmptyStateDismiss}
              />
            ) : null}
          </>
        }
        viewport3d={
          <Viewport3D
            ref={viewport3dRef}
            {...modelPlacement.previewProps}
            toolpaths={visibleToolpaths}
            isActive={centerTab === 'preview3d'}
            selectedOperationId={effectiveSelectedOperationId}
            collidingClampIds={collidingClampIds}
            originVisible={project.origin.visible}
            zoomWindowActive={zoomWindowActive && centerTab === 'preview3d'}
            onZoomWindowComplete={onZoomWindowComplete}
            toolpathVisibility={effectiveToolpathVisibility}
            onToolpathVisibilityChange={setToolpathVisibility}
            toolpathPanelExpanded={toolpathPanelExpanded}
            onToolpathPanelExpandedChange={setToolpathPanelExpanded}
            toolpathLevel={toolpathLevelSelection.level}
            toolpathLevelValues={toolpathLevelSelection.levels}
            onToolpathLevelChange={toolpathLevelSelection.setLevel}
          />
        }
        simulationViewport={
          <SimulationViewport
            ref={simulationViewportRef}
            operation={selectedOperation}
            simulation={simulationResult}
            isActive={centerTab === 'simulation'}
            detailCells={simulationDetailCells}
            onDetailCellsChange={setSimulationDetailCells}
            isComputing={simulationInputPending} chainWarning={simulationChainWarning}
            mode={simulationMode}
            onModeChange={setSimulationMode}
            operationCount={simulationOperationCount}
            clamps={simulationClamps}
            bar={simulationBar}
            flatRoundBar={simulationFlatRoundBar}
            setup={simulationSetup}
            selectedClampId={selectedClampId}
            collidingClampIds={collidingClampIds}
            origin={simulationOrigin} units={project.meta.units} stock={simulationStock}
            stockColor={project.stock.color}
            stockHasProfile={!!project.stock.sourceFeatureId}
            zoomWindowActive={zoomWindowActive && centerTab === 'simulation'}
            onZoomWindowComplete={onZoomWindowComplete}
            playbackInput={simulationPlaybackInput}
            projectKey={projectKey}
            verify={verifyModel}
          />
        }
        featureTree={<FeatureTree onFeatureContextMenu={openFeatureContextMenu} onTabContextMenu={openTabContextMenu} onClampContextMenu={openClampContextMenu} />}
        propertiesPanel={<PropertiesPanel onEditModelPlacement={modelPlacement.openEditor} />}
        camPanel={
          <CAMPanel
            mode={rightTab === 'tools' ? 'tools' : 'operations'}
            selectedOperationId={effectiveSelectedOperationId}
            onSelectedOperationIdChange={handleSelectedOperationIdChange}
            onExport={(operationIds) => setExportDialogRequest({ operationIds })}
            onExportOperation={(operationId) => setExportDialogRequest({ operationIds: [operationId] })}
            requestToolpath={requestToolpath}
            documentKey={projectKey}
            generationPaused={generationStatus.automaticPaused}
            generationSettings={{
              status: generationStatus,
              // Read from the service, not the preference: a worker that could
              // not start falls back to the main thread mid-session, and Stop
              // must stop being offered at the same moment (issue #1087).
              canStop: generationBackend.canStop && generationStatus.executorKind === 'worker',
              onStop: stopGeneration,
              onResume: resumeGeneration,
              onRetry: retryGeneration,
            }}
            toolpathWarnings={selectedToolpath?.warnings ?? null} generatedRestRegions={selectedToolpath?.generatedRestRegions} flatBottomPreview={selectedToolpath?.flatBottomPreview}
            generatingOperationIds={generatingOperationIds}
            warningOperationIds={warningOperationIds}
            onOperationHighlightChange={setOperationHighlightKind}
          />
        }
        centerTab={centerTab}
        onCenterTabChange={handleCenterTabChange}
        rightTab={rightTab}
        onRightTabChange={setRightTab}
        statusBarExtras={(
          <>
            {modelPlacement.notice}
            <StatusBarExtras
            showDepthLegend={centerTab === 'sketch' && depthLegendCollapsed}
            onExpandDepthLegend={() => setDepthLegendCollapsed(false)}
            />
          </>
        )}
        onZoomToModel={handleZoomToModel}
        onZoomWindow={onZoomWindow}
        zoomWindowActive={zoomWindowActive}
        onImportComplete={handleImportComplete}
        onExportModel={() => setShowModelExportDialog(true)}
        onPrintDesign={handlePrintDesign}
        snapSettings={snapSettings}
        activeSnapMode={activeSnapMode}
        onToggleSnapEnabled={onToggleSnapEnabled}
        onToggleSnapMode={onToggleSnapMode}
        onShowAbout={() => setShowAboutDialog(true)}
      />
      {showAboutDialog && <AboutDialog onClose={() => setShowAboutDialog(false)} />}

      {showImportDialog && (
        <ImportGeometryDialog
          onClose={() => setShowImportDialog(false)}
          onImportComplete={handleImportComplete}
        />
      )}

      {showModelExportDialog && (
        <ModelExportDialog onClose={() => setShowModelExportDialog(false)} />
      )}

      {showPrintDialog && (
        <PrintDesignDialog
          onClose={() => setShowPrintDialog(false)}
          getCurrentViewBounds={() => sketchCanvasRef.current?.getVisibleWorldBounds() ?? null}
          toolpaths={visibleToolpaths}
          toolpathVisibility={toolpathVisibility}
        />
      )}

      {exportDialogRequest && (
        <ExportDialog
          onClose={() => setExportDialogRequest(null)}
          service={generationService}
          contextRef={generationContextRef}
          initialOperationIds={exportDialogRequest.operationIds}
        />
      )}

      {showNewProjectDialog && (
        <NewProjectDialog
          onClose={() => setShowNewProjectDialog(false)}
          onCreated={() => {
            hasAutoFramed3DRef.current = false
            setCenterTab('sketch')
            window.requestAnimationFrame(() => {
              window.requestAnimationFrame(() => {
                sketchCanvasRef.current?.zoomToModel()
              })
            })
          }}
        />
      )}

      {/* Re-mounted per opened project so each project gets the notice once. */}
      <MachineUpdateNotice key={`machine-update-${projectKey}`} />

      {projectLoading && (
        <div className="toolpath-loading-overlay">
          <div className="toolpath-loading-content">
            <span className="toolpath-loading-spinner" />
            <span className="toolpath-loading-text">Opening project…</span>
          </div>
        </div>
      )}

      <FeatureContextMenu
        onModelPlacement={modelPlacement.run}
        menuRef={menuRef}
        position={resolvedMenuPosition}
        menuFeature={menuFeature}
        menuTab={menuTab}
        menuClamp={menuClamp}
        menuHasMultipleSelection={menuHasMultipleSelection}
        menuCanUseAsStock={menuCanUseAsStock}
        menuHasLockedSelection={menuHasLockedSelection}
        menuFeatureHasLinkedInstances={menuFeatureHasLinkedInstances}
        menuQuickOperations={menuQuickOperations}
        menuFeatureTargetableFromFace={menuFeatureTargetableFromFace}
        quickOpsSubmenu={quickOpsSubmenu}
        menuFeatureFolders={menuFeatureFolders}
        menuAddToOperationCandidates={menuAddToOperationCandidates}
        menuRemoveFromOperationCandidates={menuRemoveFromOperationCandidates}
        addToOperationSubmenu={addToOperationSubmenu}
        removeFromOperationSubmenu={removeFromOperationSubmenu}
        addToFolderSubmenu={addToFolderSubmenu}
        menuSelectionInGroupedFolder={menuSelectionInGroupedFolder}
        menuSelectionSectionsMixed={menuSelectionSectionsMixed}
        menuSelectionIsGroup={menuSelectionIsGroup}
        tabletShell={tabletShell}
        primaryId={treeContextMenu?.primaryId ?? null}
        ids={treeContextMenu?.ids ?? []}
        actions={featureActions}
        onOpenQuickOpsSubmenu={openQuickOpsSubmenu}
        onCloseQuickOpsSubmenu={() => setQuickOpsSubmenu(null)}
        onOpenAddToFolderSubmenu={openAddToFolderSubmenu}
        onCloseAddToFolderSubmenu={() => setAddToFolderSubmenu(null)}
        onOpenAddToOperationSubmenu={openAddToOperationSubmenu}
        onCloseAddToOperationSubmenu={() => setAddToOperationSubmenu(null)}
        onOpenRemoveFromOperationSubmenu={openRemoveFromOperationSubmenu}
        onCloseRemoveFromOperationSubmenu={() => setRemoveFromOperationSubmenu(null)}
      />
    </>
  )
}

export default App
