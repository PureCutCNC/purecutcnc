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

import { usePlasmaStartPointPick } from '../cam/plasmaStartPointPick'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { PropertiesHost } from '../common/PropertiesHost'
import { keepFocusOnMouseDown } from '../common/propertiesExpandedContext'
import { ExpandedPanelContext } from './expandedPanelContext'
import { useProjectStore } from '../../store/projectStore'
import { useLocalStorageState, type StorageCodec } from '../../hooks/useLocalStorageState'
import { getStockBounds, isRoundStock, roundStockDiameter, roundStockLength } from '../../types/project'
import { barLength, isSquareStock } from '../../types/barStock'
import type { Project } from '../../types/project'
import { formatLength } from '../../utils/units'
import { platform } from '../../platform'
import { useFileActions } from '../../platform/useFileActions'
import { loadVersion } from '../../utils/version'
import { PanelSplit } from '../cam/PanelSplit'
import { isTabletMode, useShellMode } from './useShellMode'
import { Icon } from '../Icon'
import { ChangeFaceDialog } from '../feature-tree/ChangeFaceDialog'
import { FindCavitiesDialog } from '../modelRecognition/FindCavitiesDialog'
import { FaceSwitch } from './FaceSwitch'
import { TopCommandBar } from './TopCommandBar'
import { CommandNoticeToast } from './CommandNoticeToast'
import { TextEditDialogHost } from '../project/TextEditDialogHost'
import { ToolRail } from './ToolRail'
import { TOOLBAR_EXPANDED_STORAGE_KEY, ToolbarExpandedContext } from './toolbar/toolbarExpanded'
import type { SnapMode, SnapSettings } from '../../sketch/snapping'
import '../../styles/layout.css'
import { useI18n } from '../../i18n/i18nContext'
import { resolvedProjectFeatures } from '../../store/helpers/resolveFeatures'
import { UnitConversionDialog } from '../project/UnitConversionDialog'
import { UnitConversionContext } from '../project/UnitConversionContext'
import { ImportProjectDialog } from '../project/ImportProjectDialog'



interface AppShellProps {
  globalToolbar: ReactNode
  creationToolbar: ReactNode
  sketchCanvas: ReactNode
  featureTree: ReactNode
  propertiesPanel: ReactNode
  viewport3d: ReactNode
  workspaceDialogActive?: boolean
  workspaceRef?: React.Ref<HTMLDivElement>
  workspaceOverlay?: ReactNode
  simulationViewport: ReactNode
  camPanel?: ReactNode
  centerTab: 'sketch' | 'preview3d' | 'simulation'
  onCenterTabChange: (tab: 'sketch' | 'preview3d' | 'simulation') => void
  rightTab: 'operations' | 'tools'
  onRightTabChange: (tab: 'operations' | 'tools') => void
  statusBarExtras?: ReactNode
  onZoomToModel: () => void
  onZoomWindow: () => void
  zoomWindowActive: boolean
  onImportComplete?: () => void
  onExportModel: () => void
  onPrintDesign?: () => void
  snapSettings: SnapSettings
  activeSnapMode?: SnapMode | null
  onToggleSnapEnabled: () => void
  onToggleSnapMode: (mode: SnapMode) => void
  /** Web only: open the About dialog. Desktop uses the native About menu. */
  onShowAbout?: () => void
}

function nextTab<T extends string>(tabs: readonly T[], current: T, direction: 1 | -1): T {
  const currentIndex = tabs.indexOf(current)
  const nextIndex = (currentIndex + direction + tabs.length) % tabs.length
  return tabs[nextIndex]
}

// Panel-split fractions persist as a bare number string, with the same
// `parseFloat` + (0,1) range guard the panels used inline. An out-of-range or
// non-finite stored value throws on deserialize so the hook falls back to the
// panel's default ratio.
const PANEL_RATIO_CODEC: StorageCodec<number> = {
  serialize: (ratio) => String(ratio),
  deserialize: (raw) => {
    const parsed = parseFloat(raw)
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed >= 1) {
      throw new Error('panel ratio out of range')
    }
    return parsed
  },
}

const LC_STORAGE_KEY = 'panel-split:left-center'
const CR_STORAGE_KEY = 'panel-split:center-right'

export function AppShell({
  globalToolbar,
  creationToolbar,
  sketchCanvas,
  featureTree,
  propertiesPanel,
  viewport3d,
  workspaceDialogActive = false,
  workspaceRef,
  workspaceOverlay,
  simulationViewport,
  camPanel,
  centerTab,
  onCenterTabChange,
  rightTab,
  onRightTabChange,
  statusBarExtras,
  onZoomToModel,
  onZoomWindow,
  zoomWindowActive,
  onImportComplete,
  onExportModel,
  onPrintDesign,
  snapSettings,
  activeSnapMode,
  onToggleSnapEnabled,
  onToggleSnapMode,
  onShowAbout,
}: AppShellProps) {
  const shellMode = useShellMode()
  const { t } = useI18n()
  const fileActions = useFileActions()
  const tabletShell = isTabletMode(shellMode)
  const [rightDrawerRequested, setRightDrawerOpen] = useState(false)
  const [leftDrawerRequested, setLeftDrawerOpen] = useState(false)
  // Preserve the launcher's panel for focus return while letting the model
  // dialog use the workspace without a drawer or its scrim on top.
  const rightDrawerOpen = rightDrawerRequested && !workspaceDialogActive
  const leftDrawerOpen = leftDrawerRequested && !workspaceDialogActive
  const [expandedPanel, setExpandedPanel] = useState<null | 'properties'>(null)
  useEffect(() => usePlasmaStartPointPick.subscribe(({ request }) => {
    if (request) { setRightDrawerOpen(false); setLeftDrawerOpen(false) }
  }), [])
  const expandedPanelContextValue = useMemo(
    () => ({ closeExpandedPanel: () => setExpandedPanel(null) }),
    [],
  )
  const [statusBarExpanded, setStatusBarExpanded] = useState(false)
  const [pendingUnits, setPendingUnits] = useState<Project['meta']['units'] | null>(null)
  const [showImportProjectDialog, setShowImportProjectDialog] = useState(false)
  const [appVersion, setAppVersion] = useState<string | null>(null)

  // Web only: surface the running version as an "About" affordance. The desktop
  // build has a native About menu, so we skip it there.
  useEffect(() => {
    if (platform.isDesktop || !onShowAbout) return
    let active = true
    loadVersion().then((v) => {
      if (active) setAppVersion(v)
    })
    return () => {
      active = false
    }
  }, [onShowAbout])

  const MIN_LEFT_WIDTH = 200
  const MIN_CENTER_WIDTH = 300
  const MIN_RIGHT_WIDTH = 200

  const [leftPanelRatio, setLeftPanelRatio] = useLocalStorageState<number>(LC_STORAGE_KEY, 0.17, {
    codec: PANEL_RATIO_CODEC,
  })

  const [rightPanelRatio, setRightPanelRatio] = useLocalStorageState<number>(CR_STORAGE_KEY, 0.265, {
    codec: PANEL_RATIO_CODEC,
  })

  // Desktop panel visibility — two independent booleans persisted beside the
  // split ratios, so the collapse choice survives a reload. Tablet ignores
  // these (its drawers are a separate model); the derived layout class below
  // pins tablet to the default `lcr` branch.
  const [leftPanelVisible, setLeftPanelVisible] = useLocalStorageState<boolean>('panel-visibility:left', true)
  const [rightPanelVisible, setRightPanelVisible] = useLocalStorageState<boolean>('panel-visibility:right', true)

  const [toolbarExpanded, setToolbarExpanded] = useLocalStorageState<boolean>(TOOLBAR_EXPANDED_STORAGE_KEY, false)
  const toolbarExpandedState = useMemo(
    () => ({ expanded: toolbarExpanded, toggle: () => setToolbarExpanded((value) => !value) }),
    [toolbarExpanded, setToolbarExpanded],
  )

  const leftPanelRef = useRef<HTMLElement>(null)
  const leftRailRef = useRef<HTMLElement>(null)
  const centrePanelRef = useRef<HTMLElement>(null)
  const rightPanelRef = useRef<HTMLElement>(null)
  const activeDividerRef = useRef<{ side: 'left' | 'right'; pointerId: number } | null>(null)

  // Toggle the top/bottom fade hints on the creation rail so users can tell
  // when tool buttons are scrolled out of view.
  useEffect(() => {
    const rail = leftRailRef.current
    if (!rail) {
      return
    }
    const updateFades = () => {
      rail.classList.toggle('app-left-rail--can-scroll-up', rail.scrollTop > 1)
      rail.classList.toggle(
        'app-left-rail--can-scroll-down',
        rail.scrollTop + rail.clientHeight < rail.scrollHeight - 1,
      )
    }
    updateFades()
    rail.addEventListener('scroll', updateFades, { passive: true })
    const observer = new ResizeObserver(updateFades)
    observer.observe(rail)
    return () => {
      rail.removeEventListener('scroll', updateFades)
      observer.disconnect()
    }
  }, [])

  const showLeft = leftPanelVisible
  const showRight = rightPanelVisible
  const showDockedRight = showRight && !tabletShell

  // The layout engine is still the preset-driven `.app-body--*` grid classes;
  // derive the class from the two booleans instead of storing a preset id.
  // Tablet ignores the persisted booleans and stays on the default `lcr` branch.
  const workspaceLayoutClass = tabletShell
    ? 'lcr'
    : showLeft && showRight
      ? 'lcr'
      : showLeft
        ? 'lc'
        : showRight
          ? 'cr'
          : 'c'

  const resizeLeftPanel = useCallback(
    (clientX: number) => {
      const leftEl = leftPanelRef.current
      const centreEl = centrePanelRef.current
      if (!leftEl || !centreEl) return
      const leftRect = leftEl.getBoundingClientRect()
      const centreRect = centreEl.getBoundingClientRect()
      const totalWidth = centreRect.right - leftRect.left
      const offsetX = clientX - leftRect.left
      const minRatio = MIN_LEFT_WIDTH / totalWidth
      const maxRatio = 1 - MIN_CENTER_WIDTH / totalWidth
      const newRatio = Math.max(minRatio, Math.min(maxRatio, offsetX / totalWidth))
      // useLocalStorageState persists leftPanelRatio to LC_STORAGE_KEY on change.
      setLeftPanelRatio(newRatio)
    },
    [setLeftPanelRatio],
  )

  const resizeRightPanel = useCallback(
    (clientX: number) => {
      const centreEl = centrePanelRef.current
      const rightEl = rightPanelRef.current
      if (!centreEl || !rightEl) return
      const centreRect = centreEl.getBoundingClientRect()
      const rightRect = rightEl.getBoundingClientRect()
      const totalWidth = rightRect.right - centreRect.left
      const offsetX = clientX - centreRect.left
      const minRatio = MIN_RIGHT_WIDTH / totalWidth
      const maxRatio = 1 - MIN_CENTER_WIDTH / totalWidth
      const newRatio = Math.max(minRatio, Math.min(maxRatio, 1 - offsetX / totalWidth))
      // useLocalStorageState persists rightPanelRatio to CR_STORAGE_KEY on change.
      setRightPanelRatio(newRatio)
    },
    [setRightPanelRatio],
  )

  const startDividerResize = useCallback((side: 'left' | 'right', e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    activeDividerRef.current = { side, pointerId: e.pointerId }
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // Window-level pointer tracking below keeps resizing working if capture is unavailable.
    }
  }, [])

  const handleLeftDividerPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (activeDividerRef.current?.side !== 'left' && !e.currentTarget.hasPointerCapture(e.pointerId)) return
      resizeLeftPanel(e.clientX)
    },
    [resizeLeftPanel],
  )

  const handleRightDividerPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (activeDividerRef.current?.side !== 'right' && !e.currentTarget.hasPointerCapture(e.pointerId)) return
      resizeRightPanel(e.clientX)
    },
    [resizeRightPanel],
  )

  useEffect(() => {
    function handleWindowPointerMove(event: PointerEvent) {
      const active = activeDividerRef.current
      if (!active || active.pointerId !== event.pointerId) return
      event.preventDefault()
      if (active.side === 'left') {
        resizeLeftPanel(event.clientX)
      } else {
        resizeRightPanel(event.clientX)
      }
    }

    function handleWindowPointerEnd(event: PointerEvent) {
      const active = activeDividerRef.current
      if (active && active.pointerId === event.pointerId) {
        activeDividerRef.current = null
      }
    }

    window.addEventListener('pointermove', handleWindowPointerMove, { passive: false })
    window.addEventListener('pointerup', handleWindowPointerEnd)
    window.addEventListener('pointercancel', handleWindowPointerEnd)
    return () => {
      window.removeEventListener('pointermove', handleWindowPointerMove)
      window.removeEventListener('pointerup', handleWindowPointerEnd)
      window.removeEventListener('pointercancel', handleWindowPointerEnd)
    }
  }, [resizeLeftPanel, resizeRightPanel])

  // Close the expanded-panel modal on Escape.
  useEffect(() => {
    if (!expandedPanel) return
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setExpandedPanel(null)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [expandedPanel])

  // left=L/(L+C), right=R/(C+R) → express as fr with centre always 1fr:
  //   L fr = leftRatio/(1-leftRatio), R fr = rightRatio/(1-rightRatio)
  const bodyStyle: React.CSSProperties = {}
  if (!tabletShell && (showLeft || showDockedRight)) {
    const railPrefix = 'var(--left-toolbar-width) '
    const leftCol = showLeft
      ? `minmax(${MIN_LEFT_WIDTH}px, ${leftPanelRatio / (1 - leftPanelRatio)}fr) `
      : ''
    const rightCol = showDockedRight
      ? ` minmax(${MIN_RIGHT_WIDTH}px, ${rightPanelRatio / (1 - rightPanelRatio)}fr)`
      : ''
    bodyStyle.gridTemplateColumns = `${railPrefix}${leftCol}minmax(${MIN_CENTER_WIDTH}px, 1fr)${rightCol}`
  }

  const {
    project,
    projectKey,
    selection,
    setGrid,
    setStock,
    setOrigin,
    updateBackdrop,
    setShowFeatureInfo,
    setAllRegionsVisible,
    setAllConstructionVisible,
    setAllTabsVisible,
    setAllClampsVisible,
    setUnits,
    selectStock,
  } = useProjectStore()
  const requestUnitConversion = useCallback((toUnits: Project['meta']['units']) => {
    if (toUnits !== project.meta.units) setPendingUnits(toUnits)
  }, [project.meta.units])
  const commitPendingUnits = useCallback((mode: 'convert' | 'reinterpret') => {
    if (!pendingUnits || pendingUnits === project.meta.units) return
    const nextUnits = pendingUnits
    setPendingUnits(null)
    setUnits(nextUnits, mode)
  }, [pendingUnits, project.meta.units, setUnits])
  const resolvedFeatures = useMemo(() => resolvedProjectFeatures(project), [project])
  const stockBounds = getStockBounds(project.stock)
  const stockWidth = stockBounds.maxX - stockBounds.minX
  const stockHeight = stockBounds.maxY - stockBounds.minY
  const regionCount = resolvedFeatures.filter((feature) => feature.operation === 'region').length
  const anyRegionsVisible = resolvedFeatures.some((feature) => feature.operation === 'region' && feature.visible)
  const constructionCount = resolvedFeatures.filter((feature) => feature.operation === 'construction').length
  const anyConstructionVisible = resolvedFeatures.some((feature) => feature.operation === 'construction' && feature.visible)
  const anyTabsVisible = project.tabs.some((tab) => tab.visible)
  const anyClampsVisible = project.clamps.some((clamp) => clamp.visible)
  const centerTabs = ['sketch', 'preview3d', 'simulation'] as const
  const rightTabs = ['operations', 'tools'] as const

  const nextUnits = project.meta.units === 'mm' ? 'inch' : 'mm'
  const currentUnitLabel = project.meta.units === 'mm'
    ? t('featureTree.properties.units.mm')
    : t('featureTree.properties.units.inch')
  const nextUnitLabel = nextUnits === 'mm'
    ? t('featureTree.properties.units.mm')
    : t('featureTree.properties.units.inch')
  const changeUnitsLabel = t('appShell.status.changeUnits', {
    from: currentUnitLabel,
    to: nextUnitLabel,
  })
  const stockDimensionsLabel = isRoundStock(project.stock)
    ? t('appShell.status.stockDimRound', {
        diameter: formatLength(roundStockDiameter(project.stock), project.meta.units),
        length: formatLength(roundStockLength(project.stock), project.meta.units),
        units: project.meta.units,
      })
    : isSquareStock(project.stock)
      ? t('appShell.status.stockDimSquare', {
          side: formatLength(project.stock.thickness, project.meta.units),
          length: formatLength(barLength(project.stock), project.meta.units),
          units: project.meta.units,
        })
      : t('appShell.status.stockDim', {
          width: formatLength(stockWidth, project.meta.units),
          height: formatLength(stockHeight, project.meta.units),
          thickness: formatLength(project.stock.thickness, project.meta.units),
          units: project.meta.units,
        })

  return (
    <UnitConversionContext.Provider value={requestUnitConversion}>
      <ExpandedPanelContext.Provider value={expandedPanelContextValue}>
    <div className="app-shell" data-shell-mode={shellMode} data-right-open={rightDrawerOpen ? 'true' : undefined} data-left-open={leftDrawerOpen ? 'true' : undefined}>
      <div className="tablet-rotate-overlay" aria-hidden="true">
        <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <rect x="4" y="2" width="16" height="20" rx="2" />
          <path d="M12 18h.01" />
        </svg>
        <span>{t('appShell.tablet.rotatePrompt')}</span>
      </div>
      {(rightDrawerOpen || leftDrawerOpen) && (
        <div
          className="tablet-drawer-scrim"
          aria-hidden="true"
          onClick={() => { setRightDrawerOpen(false); setLeftDrawerOpen(false) }}
        />
      )}
      {/* ── Top toolbar ── */}
      {tabletShell ? (
        <header className="app-toolbar app-toolbar--tablet">
          <TopCommandBar
            centerTab={centerTab}
            onCenterTabChange={onCenterTabChange}
            onZoomToModel={onZoomToModel}
            onZoomWindow={onZoomWindow}
            zoomWindowActive={zoomWindowActive}
            onOpenLeftDrawer={() => setLeftDrawerOpen(true)}
            onOpenRightDrawer={() => setRightDrawerOpen(true)}
            onImportComplete={onImportComplete}
            onExportModel={onExportModel}
            onPrintDesign={onPrintDesign}
            snapSettings={snapSettings}
            activeSnapMode={activeSnapMode}
            onToggleSnapEnabled={onToggleSnapEnabled}
            onToggleSnapMode={onToggleSnapMode}
          />
        </header>
      ) : (
        <header className="app-toolbar app-toolbar--left">
          {globalToolbar}
          <button
            className="tablet-drawer-toggle toolbar-btn"
            type="button"
            title={t('appShell.sidebar.openOperations')}
            aria-label={t('appShell.sidebar.openOperations')}
            aria-expanded={rightDrawerOpen}
            onClick={() => setRightDrawerOpen(true)}
          >
            {t('appShell.sidebar.operations')}{project.operations.length > 0 ? ` ${project.operations.length}` : ''}
          </button>
        </header>
      )}

      {/* Main work area */}
      <div className={`app-body app-body--${workspaceLayoutClass} app-body--toolbar-left ${tabletShell ? 'app-body--tablet' : ''} ${toolbarExpanded ? 'app-body--toolbar-expanded' : ''}`} style={bodyStyle}>
        <ToolbarExpandedContext.Provider value={toolbarExpandedState}>
        {tabletShell ? (
          <aside className="app-left-rail app-left-rail--tablet" aria-label={t('appShell.drawer.tools')}>
            <ToolRail onZoomToModel={onZoomToModel} onImportComplete={onImportComplete} />
          </aside>
        ) : (
          <aside className="app-left-rail" aria-label={t('appShell.drawer.creationTools')} ref={leftRailRef}>
            {creationToolbar}
          </aside>
        )}
        </ToolbarExpandedContext.Provider>

        <aside className="panel-left" id="panel-left" ref={leftPanelRef}>
          <PanelSplit storageKey="project-tree" initialRatio={0.55} minFirst={160} minSecond={160}>
            <section className="panel panel-tree">
              <div className="panel-header">
                <button
                  className="tablet-drawer-close tablet-drawer-close--left"
                  type="button"
                  aria-label={t('appShell.panel.closeProject')}
                  onClick={() => setLeftDrawerOpen(false)}
                >
                  ✕
                </button>
                {t('appShell.panel.projectTree')}
                <span className="feature-count">
                  {project.features.length + project.featureFolders.length + project.tabs.length + project.clamps.length + 6}
                </span>
                {/* On tablet the top command bar has no width slack at 1024/1180px,
                    so Import project lives in the Project drawer header instead. */}
                {tabletShell && (
                  <button
                    className="tree-action-btn"
                    type="button"
                    title={t('file.importProject')}
                    aria-label={t('file.importProject')}
                    onClick={async () => {
                      const ok = await fileActions.confirmDiscardIfDirty()
                      if (!ok) return
                      setLeftDrawerOpen(false)
                      setShowImportProjectDialog(true)
                    }}
                  >
                    <Icon id="import" />
                  </button>
                )}
              </div>
              <div className="panel-content">{featureTree}</div>
            </section>
            <section className="panel panel-properties">
              <div className="panel-header">
                <span>{t('appShell.panel.properties')}</span>
                <span data-properties-filter-slot />
                <button
                  className="tree-action-btn"
                  type="button"
                  title={t('appShell.panel.expandProperties')}
                  aria-label={t('appShell.panel.expandProperties')}
                  data-properties-expand
                  onMouseDown={keepFocusOnMouseDown}
                  onClick={() => setExpandedPanel('properties')}
                >
                  <Icon id="expand" />
                </button>
              </div>
              <div className="panel-content">
                <PropertiesHost
                  filterKey={JSON.stringify([projectKey, selection.selectedNode, selection.selectedFeatureIds,
                    selection.selectedTabIds, selection.selectedClampIds])}
                  expanded={expandedPanel === 'properties' && !workspaceDialogActive}
                  title={t('appShell.panel.properties')}
                  closeLabel={t('appShell.panel.close')}
                  scrollUpLabel={t('appShell.panel.scrollToTop')}
                  scrollDownLabel={t('appShell.panel.scrollToBottom')}
                  onClose={expandedPanelContextValue.closeExpandedPanel}
                >
                  {propertiesPanel}
                </PropertiesHost>
              </div>
            </section>
          </PanelSplit>
          <div
            className="panel-resize-divider"
            role="separator"
            aria-orientation="vertical"
            onPointerDown={(event) => startDividerResize('left', event)}
            onPointerMove={handleLeftDividerPointerMove}
          />
        </aside>

        <main className="panel-centre" ref={centrePanelRef}>
          <div className="panel centre-workspace">
            {/* The desktop shell's tab strip: the project and CAM pull-out
                handles, the workspace tabs, and the workspace's one face
                control at the right end of the row (issue #1112 F3, R2 item
                11). A tablet shell draws no row of its own — its view tabs
                and the face control both live in the top command bar
                (issue #1112 rt5-a, item 37), so nothing is left behind here.
                */}
            {!tabletShell && (
              <div className="panel-tabs-header">
                <button
                  id="panel-handle-left"
                  className={`panel-handle panel-handle--left${showLeft ? '' : ' panel-handle--collapsed'}`}
                  type="button"
                  title={showLeft ? t('appShell.panel.hideProject') : t('appShell.panel.showProject')}
                  aria-label={showLeft ? t('appShell.panel.hideProject') : t('appShell.panel.showProject')}
                  aria-expanded={showLeft}
                  aria-controls="panel-left"
                  onClick={() => setLeftPanelVisible(!showLeft)}
                >
                  <Icon id={showLeft ? 'chevrons-left' : 'chevrons-right'} size={18} />
                </button>
                <div className="panel-tablist" role="tablist" aria-label={t('appShell.workspace.tabList')}>
                  <button
                    id="workspace-tab-sketch"
                    className={`panel-tab ${centerTab === 'sketch' ? 'panel-tab--active' : ''}`}
                    onClick={() => onCenterTabChange('sketch')}
                    onKeyDown={(event) => {
                      if (event.key === 'ArrowRight') {
                        event.preventDefault()
                        onCenterTabChange(nextTab(centerTabs, centerTab, 1))
                      } else if (event.key === 'ArrowLeft') {
                        event.preventDefault()
                        onCenterTabChange(nextTab(centerTabs, centerTab, -1))
                      } else if (event.key === 'Home') {
                        event.preventDefault()
                        onCenterTabChange(centerTabs[0])
                      } else if (event.key === 'End') {
                        event.preventDefault()
                        onCenterTabChange(centerTabs[centerTabs.length - 1])
                      }
                    }}
                    type="button"
                    role="tab"
                    aria-selected={centerTab === 'sketch'}
                    aria-controls="workspace-panel-sketch"
                    tabIndex={centerTab === 'sketch' ? 0 : -1}
                  >
                    {t('appShell.workspace.sketch')}
                  </button>
                  <button
                    id="workspace-tab-preview3d"
                    className={`panel-tab ${centerTab === 'preview3d' ? 'panel-tab--active' : ''}`}
                    onClick={() => onCenterTabChange('preview3d')}
                    onKeyDown={(event) => {
                      if (event.key === 'ArrowRight') {
                        event.preventDefault()
                        onCenterTabChange(nextTab(centerTabs, centerTab, 1))
                      } else if (event.key === 'ArrowLeft') {
                        event.preventDefault()
                        onCenterTabChange(nextTab(centerTabs, centerTab, -1))
                      } else if (event.key === 'Home') {
                        event.preventDefault()
                        onCenterTabChange(centerTabs[0])
                      } else if (event.key === 'End') {
                        event.preventDefault()
                        onCenterTabChange(centerTabs[centerTabs.length - 1])
                      }
                    }}
                    type="button"
                    role="tab"
                    aria-selected={centerTab === 'preview3d'}
                    aria-controls="workspace-panel-preview3d"
                    tabIndex={centerTab === 'preview3d' ? 0 : -1}
                  >
                    {t('appShell.workspace.3d')}
                  </button>
                  <button
                    id="workspace-tab-simulation"
                    className={`panel-tab ${centerTab === 'simulation' ? 'panel-tab--active' : ''}`}
                    onClick={() => onCenterTabChange('simulation')}
                    onKeyDown={(event) => {
                      if (event.key === 'ArrowRight') {
                        event.preventDefault()
                        onCenterTabChange(nextTab(centerTabs, centerTab, 1))
                      } else if (event.key === 'ArrowLeft') {
                        event.preventDefault()
                        onCenterTabChange(nextTab(centerTabs, centerTab, -1))
                      } else if (event.key === 'Home') {
                        event.preventDefault()
                        onCenterTabChange(centerTabs[0])
                      } else if (event.key === 'End') {
                        event.preventDefault()
                        onCenterTabChange(centerTabs[centerTabs.length - 1])
                      }
                    }}
                    type="button"
                    role="tab"
                    aria-selected={centerTab === 'simulation'}
                    aria-controls="workspace-panel-simulation"
                    tabIndex={centerTab === 'simulation' ? 0 : -1}
                  >
                    {t('appShell.workspace.simulation')}
                  </button>
                </div>
                <div className="panel-tabs-spacer" />
                {/* The desktop shell's face control sits at the right end of the
                    tab row, just left of the CAM pull-out handle (issue #1112 F3,
                    R2 item 11): it reads as the face everything in the panel below
                    belongs to, and the pull-out handle keeps the far edge so the
                    row still ends where the panel edge is. The row's keyboard order
                    is the order it is drawn in — tabs, face control, handle. A
                    tablet shell has no row here: the same control rides in the top
                    command bar beside the view switch (issue #1112 rt5-a), and the
                    switch itself decides whether either home shows it
                    (`showsFaceSwitch`). */}
                <FaceSwitch />
                <button
                  id="panel-handle-right"
                  className={`panel-handle panel-handle--right${showRight ? '' : ' panel-handle--collapsed'}`}
                  type="button"
                  title={showRight ? t('appShell.panel.hideCam') : t('appShell.panel.showCam')}
                  aria-label={showRight ? t('appShell.panel.hideCam') : t('appShell.panel.showCam')}
                  aria-expanded={showRight}
                  aria-controls="panel-right"
                  onClick={() => setRightPanelVisible(!showRight)}
                >
                  <Icon id={showRight ? 'chevrons-right' : 'chevrons-left'} size={18} />
                </button>
              </div>
            )}
            <div className="centre-stage" ref={workspaceRef}>
              {workspaceOverlay}
              <div
                id="workspace-panel-sketch"
                className={`centre-view ${centerTab === 'sketch' ? 'centre-view--active' : ''}`}
                role="tabpanel"
                aria-labelledby="workspace-tab-sketch"
                aria-hidden={centerTab !== 'sketch'}
              >
                {sketchCanvas}
                <ChangeFaceDialog />
                <FindCavitiesDialog />
              </div>
              <div
                id="workspace-panel-preview3d"
                className={`centre-view ${centerTab === 'preview3d' ? 'centre-view--active' : ''}`}
                role="tabpanel"
                aria-labelledby="workspace-tab-preview3d"
                aria-hidden={centerTab !== 'preview3d'}
              >
                {viewport3d}
              </div>
              <div
                id="workspace-panel-simulation"
                className={`centre-view ${centerTab === 'simulation' ? 'centre-view--active' : ''}`}
                role="tabpanel"
                aria-labelledby="workspace-tab-simulation"
                aria-hidden={centerTab !== 'simulation'}
              >
                {simulationViewport}
              </div>
            </div>
          </div>
          {showDockedRight && (
            <div
              className="panel-resize-divider"
              role="separator"
              aria-orientation="vertical"
              onPointerDown={(event) => startDividerResize('right', event)}
              onPointerMove={handleRightDividerPointerMove}
            />
          )}
        </main>

        <aside className="panel-right" id="panel-right" ref={rightPanelRef} aria-label={t('appShell.panel.cam')}>
          <section className="panel panel-tabs">
            <div className="panel-tabs-header" role="tablist" aria-label={t('appShell.sidebar.tabList')}>
              <button
                className="tablet-drawer-close"
                type="button"
                aria-label={t('appShell.sidebar.closeOperations')}
                onClick={() => setRightDrawerOpen(false)}
              >
                ✕
              </button>
              <button
                id="sidebar-tab-operations"
                className={`panel-tab ${rightTab === 'operations' ? 'panel-tab--active' : ''}`}
                onClick={() => onRightTabChange('operations')}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowRight') {
                    event.preventDefault()
                    onRightTabChange(nextTab(rightTabs, rightTab, 1))
                  } else if (event.key === 'ArrowLeft') {
                    event.preventDefault()
                    onRightTabChange(nextTab(rightTabs, rightTab, -1))
                  } else if (event.key === 'Home') {
                    event.preventDefault()
                    onRightTabChange(rightTabs[0])
                  } else if (event.key === 'End') {
                    event.preventDefault()
                    onRightTabChange(rightTabs[rightTabs.length - 1])
                  }
                }}
                type="button"
                role="tab"
                aria-selected={rightTab === 'operations'}
                aria-controls="sidebar-panel-operations"
                tabIndex={rightTab === 'operations' ? 0 : -1}
              >
                {t('appShell.sidebar.operations')}
              </button>
              <button
                id="sidebar-tab-tools"
                className={`panel-tab ${rightTab === 'tools' ? 'panel-tab--active' : ''}`}
                onClick={() => onRightTabChange('tools')}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowRight') {
                    event.preventDefault()
                    onRightTabChange(nextTab(rightTabs, rightTab, 1))
                  } else if (event.key === 'ArrowLeft') {
                    event.preventDefault()
                    onRightTabChange(nextTab(rightTabs, rightTab, -1))
                  } else if (event.key === 'Home') {
                    event.preventDefault()
                    onRightTabChange(rightTabs[0])
                  } else if (event.key === 'End') {
                    event.preventDefault()
                    onRightTabChange(rightTabs[rightTabs.length - 1])
                  }
                }}
                type="button"
                role="tab"
                aria-selected={rightTab === 'tools'}
                aria-controls="sidebar-panel-tools"
                tabIndex={rightTab === 'tools' ? 0 : -1}
              >
                {t('appShell.sidebar.tools')}
              </button>
            </div>
            <div
              id={rightTab === 'operations' ? 'sidebar-panel-operations' : 'sidebar-panel-tools'}
              className="panel-content"
              role="tabpanel"
              aria-labelledby={
                rightTab === 'operations'
                  ? 'sidebar-tab-operations'
                  : 'sidebar-tab-tools'
              }
            >
              {camPanel ?? (
                <div className="panel-empty">
                  {t('appShell.empty.camPanel')}
                </div>
              )}
            </div>
          </section>
        </aside>

      </div>

      <footer className={`app-statusbar ${tabletShell ? (statusBarExpanded ? 'app-statusbar--tablet-expanded' : 'app-statusbar--tablet-compact') : ''}`}>
        <span>{project.meta.name}</span>
        <button
          className="statusbar-units"
          type="button"
          onClick={() => requestUnitConversion(nextUnits)}
          title={changeUnitsLabel}
          aria-label={changeUnitsLabel}
        >
          {project.meta.units.toUpperCase()}
        </button>
        <button
          className="statusbar-stock-dimensions"
          type="button"
          title={t('appShell.status.editStockDimensions')}
          aria-label={t('appShell.status.editStockDimensions')}
          onClick={() => {
            selectStock()
            if (tabletShell) {
              setLeftDrawerOpen(true)
            } else {
              setLeftPanelVisible(true)
            }
          }}
        >
          {stockDimensionsLabel}
        </button>
        {tabletShell ? (
          <button
            type="button"
            className="statusbar-expand-btn"
            onClick={() => setStatusBarExpanded((v) => !v)}
            title={statusBarExpanded ? t('appShell.status.collapse') : t('appShell.status.expand')}
            aria-label={statusBarExpanded ? t('appShell.status.collapse') : t('appShell.status.expand')}
            aria-expanded={statusBarExpanded}
          >
            {statusBarExpanded ? '▾' : '▸'}
          </button>
        ) : null}
        <div className={`statusbar-visibility ${tabletShell && !statusBarExpanded ? 'statusbar-visibility--hidden' : ''}`} aria-label={t('appShell.status.viewVisibility')}>
          <button
            className={`statusbar-toggle ${project.meta.showFeatureInfo ? 'statusbar-toggle--active' : ''}`}
            type="button"
            aria-pressed={project.meta.showFeatureInfo}
            title={project.meta.showFeatureInfo ? t('appShell.status.hideFeatureLabels') : t('appShell.status.showFeatureLabels')}
            onClick={() => setShowFeatureInfo(!project.meta.showFeatureInfo)}
          >
            {t('appShell.status.featureLabels')}
          </button>
          <button
            className={`statusbar-toggle ${project.grid.visible ? 'statusbar-toggle--active' : ''}`}
            type="button"
            aria-pressed={project.grid.visible}
            title={project.grid.visible ? t('appShell.status.hideGrid') : t('appShell.status.showGrid')}
            onClick={() => setGrid({ ...project.grid, visible: !project.grid.visible })}
          >
            {t('appShell.status.grid')}
          </button>
          <button
            className={`statusbar-toggle ${project.stock.visible ? 'statusbar-toggle--active' : ''}`}
            type="button"
            aria-pressed={project.stock.visible}
            title={project.stock.visible ? t('appShell.status.hideStock') : t('appShell.status.showStock')}
            onClick={() => setStock({ ...project.stock, visible: !project.stock.visible })}
          >
            {t('appShell.status.stock')}
          </button>
          <button
            className={`statusbar-toggle ${project.backdrop?.visible ? 'statusbar-toggle--active' : ''}`}
            type="button"
            aria-pressed={project.backdrop?.visible ?? false}
            disabled={!project.backdrop}
            title={!project.backdrop ? t('appShell.status.noBackdrop') : project.backdrop.visible ? t('appShell.status.hideBackdrop') : t('appShell.status.showBackdrop')}
            onClick={() => {
              if (project.backdrop) updateBackdrop({ visible: !project.backdrop.visible })
            }}
          >
            {t('appShell.status.backdrop')}
          </button>
          <button
            className={`statusbar-toggle ${project.origin.visible ? 'statusbar-toggle--active' : ''}`}
            type="button"
            aria-pressed={project.origin.visible}
            title={project.origin.visible ? t('appShell.status.hideOrigin') : t('appShell.status.showOrigin')}
            onClick={() => setOrigin({ ...project.origin, visible: !project.origin.visible })}
          >
            {t('appShell.status.origin')}
          </button>
          <button
            className={`statusbar-toggle ${anyRegionsVisible ? 'statusbar-toggle--active' : ''}`}
            type="button"
            aria-pressed={anyRegionsVisible}
            disabled={regionCount === 0}
            title={regionCount === 0 ? t('appShell.status.noRegions') : anyRegionsVisible ? t('appShell.status.hideRegions') : t('appShell.status.showRegions')}
            onClick={() => setAllRegionsVisible(!anyRegionsVisible)}
          >
            {t('appShell.status.regions')}
          </button>
          <button
            className={`statusbar-toggle ${anyConstructionVisible ? 'statusbar-toggle--active' : ''}`}
            type="button"
            aria-pressed={anyConstructionVisible}
            disabled={constructionCount === 0}
            title={constructionCount === 0 ? t('appShell.status.noConstruction') : anyConstructionVisible ? t('appShell.status.hideConstruction') : t('appShell.status.showConstruction')}
            onClick={() => setAllConstructionVisible(!anyConstructionVisible)}
          >
            {t('appShell.status.construction')}
          </button>
          <button
            className={`statusbar-toggle ${anyTabsVisible ? 'statusbar-toggle--active' : ''}`}
            type="button"
            aria-pressed={anyTabsVisible}
            disabled={project.tabs.length === 0}
            title={project.tabs.length === 0 ? t('appShell.status.noTabs') : anyTabsVisible ? t('appShell.status.hideTabs') : t('appShell.status.showTabs')}
            onClick={() => setAllTabsVisible(!anyTabsVisible)}
          >
            {t('appShell.status.tabs')}
          </button>
          <button
            className={`statusbar-toggle ${anyClampsVisible ? 'statusbar-toggle--active' : ''}`}
            type="button"
            aria-pressed={anyClampsVisible}
            disabled={project.clamps.length === 0}
            title={project.clamps.length === 0 ? t('appShell.status.noClamps') : anyClampsVisible ? t('appShell.status.hideClamps') : t('appShell.status.showClamps')}
            onClick={() => setAllClampsVisible(!anyClampsVisible)}
          >
            {t('appShell.status.clamps')}
          </button>
        </div>
        {statusBarExtras}
        {!platform.isDesktop && onShowAbout && (
          <button
            className="statusbar-about"
            type="button"
            onClick={onShowAbout}
            title={t('appShell.status.about')}
          >
            PureCutCNC{appVersion ? ` ${appVersion}` : ''}
          </button>
        )}
        {__PC_TEST_SEAM__ && (
          <span className="statusbar-shell-mode" title={t('appShell.status.shellMode')}>{shellMode}</span>
        )}
      </footer>

      <CommandNoticeToast />
      <TextEditDialogHost />

        </div>
      </ExpandedPanelContext.Provider>
      {pendingUnits && pendingUnits !== project.meta.units ? (
        <UnitConversionDialog
          fromUnits={project.meta.units}
          toUnits={pendingUnits}
          onConvert={() => commitPendingUnits('convert')}
          onReinterpret={() => commitPendingUnits('reinterpret')}
          onCancel={() => setPendingUnits(null)}
        />
      ) : null}
      {showImportProjectDialog ? (
        <ImportProjectDialog onClose={() => setShowImportProjectDialog(false)} />
      ) : null}
    </UnitConversionContext.Provider>
  )
}
