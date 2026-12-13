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

import { useState } from 'react'
import { Icon } from '../Icon'
import { useProjectStore } from '../../store/projectStore'
import { ImportGeometryDialog } from '../project/ImportGeometryDialog'
import { NewProjectDialog } from '../project/NewProjectDialog'
import type { SnapMode, SnapSettings } from '../../sketch/snapping'
import { SnapPopover } from './SnapPopover'
import { DimensionPopover } from './DimensionPopover'
import { useFileCommands } from '../../commands/fileCommands'
import { useI18n } from '../../i18n/i18nContext'
import { AppearanceControl } from './AppearanceControl'
import { FaceSwitch } from './FaceSwitch'
import { LanguageControl } from './LanguageControl'

interface TopCommandBarProps {
  centerTab: 'sketch' | 'preview3d' | 'simulation'
  onCenterTabChange: (tab: 'sketch' | 'preview3d' | 'simulation') => void
  onZoomToModel: () => void
  onZoomWindow: () => void
  zoomWindowActive: boolean
  onOpenLeftDrawer: () => void
  onOpenRightDrawer: () => void
  onImportComplete?: () => void
  onExportModel: () => void
  onPrintDesign?: () => void
  snapSettings: SnapSettings
  activeSnapMode?: SnapMode | null
  onToggleSnapEnabled: () => void
  onToggleSnapMode: (mode: SnapMode) => void
}

export function TopCommandBar({
  centerTab,
  onCenterTabChange,
  onZoomToModel,
  onZoomWindow,
  zoomWindowActive,
  onOpenLeftDrawer,
  onOpenRightDrawer,
  onImportComplete,
  onExportModel,
  onPrintDesign,
  snapSettings,
  activeSnapMode,
  onToggleSnapEnabled,
  onToggleSnapMode,
}: TopCommandBarProps) {
  const {
    project,
    dirty,
    setProjectName,
  } = useProjectStore()
  const { t } = useI18n()

  const [editingName, setEditingName] = useState(false)
  const [nameVal, setNameVal] = useState(project.meta.name)
  const [showNewProjectDialog, setShowNewProjectDialog] = useState(false)
  const [showImportDialog, setShowImportDialog] = useState(false)
  const fileCommands = useFileCommands({
    onNewProject: () => setShowNewProjectDialog(true),
    onImportGeometry: () => setShowImportDialog(true),
    onExportModel,
    onPrintDesign: onPrintDesign ?? (() => undefined),
  })

  // Sync the edit field with the project name when it changes externally
  // (load / new project) while not editing — adjusting state during render
  // instead of a synchronous setState-in-effect. Entering edit mode seeds
  // `nameVal` in its own click handler.
  const [syncedName, setSyncedName] = useState(project.meta.name)
  if (!editingName && project.meta.name !== syncedName) {
    setSyncedName(project.meta.name)
    setNameVal(project.meta.name)
  }

  return (
    <>
      <div className="top-command-bar">
        {/* Left section: project drawer + project name */}
        <div className="top-command-bar__left">
          <button
            className="top-cmd-btn top-cmd-btn--project-panel"
            type="button"
            aria-label={t('shell.topBar.openProjectPanel')}
            onClick={onOpenLeftDrawer}
          >
            <Icon id="project" />
          </button>
          <div className="top-command-bar__project">
            {editingName ? (
              <input
                className="toolbar-name-input"
                value={nameVal}
                onChange={(e) => setNameVal(e.target.value)}
                onBlur={() => {
                  setProjectName(nameVal.trim() || 'Untitled')
                  setEditingName(false)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    setProjectName(nameVal.trim() || 'Untitled')
                    setEditingName(false)
                  }
                  if (e.key === 'Escape') {
                    setNameVal(project.meta.name)
                    setEditingName(false)
                  }
                }}
                autoFocus
              />
            ) : (
              <button
                className="top-command-bar__name"
                type="button"
                title={t('shell.topBar.renameProject')}
                onClick={() => {
                  setNameVal(project.meta.name)
                  setEditingName(true)
                }}
              >
                {project.meta.name}
              </button>
            )}
            <span
              className={`top-command-bar__save-state ${dirty ? 'top-command-bar__save-state--dirty' : ''}`}
            >
              {dirty ? t('shell.topBar.unsaved') : t('shell.topBar.saved')}
            </span>
          </div>
        </div>

        {/* Center section: file ops + undo/redo + view tabs */}
        <div className="top-command-bar__center">
          <div className="top-cmd-group">
            <button className="top-cmd-btn" type="button" aria-label={fileCommands.commands.newProject.label} onClick={fileCommands.commands.newProject.onActivate}>
              <Icon id="new" />
            </button>
            <button className="top-cmd-btn" type="button" aria-label={fileCommands.commands.openProject.label} onClick={fileCommands.commands.openProject.onActivate}>
              <Icon id="open" />
            </button>
            <button className="top-cmd-btn" type="button" aria-label={fileCommands.commands.importGeometry.label} onClick={fileCommands.commands.importGeometry.onActivate}>
              <Icon id="import-geometry" />
            </button>
            <button className="top-cmd-btn" data-command="export-model" type="button" aria-label={fileCommands.commands.exportModel.label} disabled={!fileCommands.commands.exportModel.enabled} title={fileCommands.commands.exportModel.enabled ? undefined : fileCommands.commands.exportModel.label} onClick={fileCommands.commands.exportModel.onActivate}>
              <Icon id="export-model" />
            </button>
            <button className="top-cmd-btn top-cmd-btn--print" data-command="print-design" type="button" aria-label={fileCommands.commands.printDesign.label} disabled={!fileCommands.commands.printDesign.enabled} title={fileCommands.commands.printDesign.enabled ? undefined : fileCommands.commands.printDesign.label} onClick={fileCommands.commands.printDesign.onActivate}>
              <Icon id="print" />
            </button>
            <button
              className={`top-cmd-btn ${dirty ? 'top-cmd-btn--emphasized' : ''}`}
              type="button"
              aria-label={fileCommands.commands.saveProject.label}
              onClick={fileCommands.commands.saveProject.onActivate}
            >
              <Icon id="save" />
            </button>
          </div>

          <div className="top-cmd-group">
            <button className="top-cmd-btn" type="button" aria-label={fileCommands.commands.undo.label} onClick={fileCommands.commands.undo.onActivate} disabled={!fileCommands.commands.undo.enabled}>
              <Icon id="undo" />
            </button>
            <button className="top-cmd-btn" type="button" aria-label={fileCommands.commands.redo.label} onClick={fileCommands.commands.redo.onActivate} disabled={!fileCommands.commands.redo.enabled}>
              <Icon id="redo" />
            </button>
          </div>

          {/* The view switch is the tablet's only tab strip. The centre panels
              keep their `role="tabpanel"` and name themselves with
              `aria-labelledby="workspace-tab-*"` (`AppShell`), and on a tablet
              the desktop row that otherwise carries those ids is not rendered
              at all (issue #1112 rt5-a, item 37). These buttons therefore carry
              the same ids and name the panel each one controls, exactly as the
              desktop tabs do — the two homes are mutually exclusive, so an id
              never lands in the document twice. Without them the panels have no
              accessible name on a tablet (issue #1112 rt5-a review). */}
          <div className="top-cmd-group top-cmd-group--tabs">
            <button
              id="workspace-tab-sketch"
              className={`top-cmd-tab ${centerTab === 'sketch' ? 'top-cmd-tab--active' : ''}`}
              type="button"
              aria-controls="workspace-panel-sketch"
              onClick={() => onCenterTabChange('sketch')}
            >
              {t('shell.topBar.tabSketch')}
            </button>
            <button
              id="workspace-tab-preview3d"
              className={`top-cmd-tab ${centerTab === 'preview3d' ? 'top-cmd-tab--active' : ''}`}
              type="button"
              aria-controls="workspace-panel-preview3d"
              onClick={() => onCenterTabChange('preview3d')}
            >
              {t('shell.topBar.tab3d')}
            </button>
            <button
              id="workspace-tab-simulation"
              className={`top-cmd-tab ${centerTab === 'simulation' ? 'top-cmd-tab--active' : ''}`}
              type="button"
              aria-controls="workspace-panel-simulation"
              onClick={() => onCenterTabChange('simulation')}
            >
              {t('shell.topBar.tabSim')}
            </button>
          </div>

          {/* The workspace face control, directly beside the view switch it
              belongs with: the face is what the Sketch / 3D / Sim view shows,
              and on a tablet this bar is the shell's one header row
              (issue #1112 rt5-a, item 37). It is the same control the desktop
              shell draws at the right end of the centre panel's tab row, and it
              decides for itself whether it shows (`showsFaceSwitch`); the
              tablet's own styling in `face.css` makes it the 44px, icon-only
              button the rest of this bar is. */}
          <FaceSwitch />
        </div>

        {/* Right section: zoom + snap + operations */}
        <div className="top-command-bar__right">
          <div className="top-cmd-group">
            <button className="top-cmd-btn" type="button" aria-label={t('shell.topBar.zoomToModel')} onClick={onZoomToModel}>
              <Icon id="fit" />
            </button>
            <button
              className={`top-cmd-btn ${zoomWindowActive ? 'top-cmd-btn--active' : ''}`}
              type="button"
              aria-label={t('shell.topBar.zoomSelected')}
              onClick={onZoomWindow}
            >
              <Icon id="fit-window" />
            </button>
          </div>
          <SnapPopover
            snapSettings={snapSettings}
            activeSnapMode={activeSnapMode}
            onToggleSnapEnabled={onToggleSnapEnabled}
            onToggleSnapMode={onToggleSnapMode}
          />
          <DimensionPopover />
          <AppearanceControl />
          <LanguageControl />
          <button
            className="top-cmd-btn top-cmd-btn--operations"
            type="button"
            aria-label={t('shell.topBar.openOperationsPanel')}
            onClick={onOpenRightDrawer}
          >
            {t('shell.topBar.operations')}{project.operations.length > 0 ? ` ${project.operations.length}` : ''}
          </button>
        </div>
      </div>

      {showNewProjectDialog && (
        <NewProjectDialog onClose={() => {
          setNameVal(useProjectStore.getState().project.meta.name)
          setEditingName(false)
          setShowNewProjectDialog(false)
        }} />
      )}
      {showImportDialog && (
        <ImportGeometryDialog
          onClose={() => setShowImportDialog(false)}
          onImportComplete={onImportComplete}
        />
      )}
    </>
  )
}
