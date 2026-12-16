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

import { useState, type ReactNode } from 'react'
import type { CamSetupSection } from './setupSections'
import { setupCardHeader } from './setupSections'
import { useProjectStore } from '../../store/projectStore'
import { isFaceEditInProgress } from '../../store/helpers/activeFace'
import { allToolpathsToggle, allToolpathsToggleEnabled } from './toolpathToggle'
import { projectTypeLabelKey } from '../feature-tree/projectTypeChoice'
import { useI18n } from '../../i18n/i18nContext'
import { Icon } from '../Icon'
import type { ProjectType } from '../../types/project'

export function CamSetupSectionView({ section, grouped, projectType, selectedOperationId, openForWarning = false, generating = false, generationPaused = false, onExport, onProperties, onToggleToolpaths, children }: {
  section: CamSetupSection; grouped: boolean; projectType: ProjectType; selectedOperationId: string | null
  /**
   * The section holds work that is kept but can no longer cut (issue #1112 K).
   * Its rows — and the warning on them — must not hide behind an expand step,
   * so the section opens without the user asking.
   */
  openForWarning?: boolean
  /**
   * One of the section's operations is generating (issue #1143). The header
   * shows the same badge as the rows, so a collapsed card still says so.
   */
  generating?: boolean
  generationPaused?: boolean
  onExport: (ids: string[]) => void; onProperties: () => void
  /** Show or hide every toolpath on this card (issue #1186), in one undo step. */
  onToggleToolpaths: (visible: boolean) => void
  children: ReactNode
}) {
  const { t } = useI18n()
  // `null` until the user asks for something else: the default is that an
  // active setup, a selected operation or kept-but-uncut work opens the card,
  // and one click on the header still collapses it.
  const [expanded, setExpanded] = useState<boolean | null>(null)
  const layer = section.setup.kind === 'band'
  const activate = () => {
    const store = useProjectStore.getState()
    if (!isFaceEditInProgress(store)) store.setActiveSetup(section.setup.id)
  }
  const open = layer ? (expanded ?? (section.active || openForWarning)) : section.active
    || (expanded ?? (openForWarning || section.operations.some((operation) => operation.id === selectedOperationId)))
  const header = setupCardHeader(section, t)
  // The card's own eye follows the panel-level one's rule over this card's
  // operations: it hides while anything here is drawn, and shows once every
  // one is hidden (issue #1186).
  const toolpaths = allToolpathsToggle(section.operations)
  const toolpathLabel = t(toolpaths.anyVisible ? 'cam.setup.hideToolpaths' : 'cam.setup.showToolpaths')
  // An empty setup is one slim row: there is nothing to expand or export, and
  // no status block was left to show. It still opens the properties dialog.
  if (!grouped) return <>{children}</>
  return <section className={`cam-setup-group cam-setup-group--${section.face}${section.active ? ' cam-setup-group--active' : ''}`} data-setup-face={section.face} data-active={section.active}>
    <div className="cam-setup-group__header">
      {layer && <button className="tree-action-btn" type="button" aria-expanded={open}
        aria-label={t(open ? 'cam.bands.collapse' : 'cam.bands.expand', { setup: header.ariaLabel })}
        onClick={() => setExpanded(!open)}><Icon id="chevron-down" className={open ? 'tree-chevron-icon' : 'tree-chevron-icon tree-chevron-icon--collapsed'} /></button>}
      <button
        type="button"
        className="cam-setup-group__toggle"
        aria-expanded={layer || header.empty ? undefined : open}
        aria-pressed={layer ? section.active : undefined}
        aria-label={layer ? t('cam.bands.activate', { setup: header.ariaLabel }) : header.ariaLabel}
        title={header.ariaLabel}
        onClick={layer ? activate : () => setExpanded(!open)}
      >
        {layer && <span className="face-chip">{header.programChip}</span>}
        <span className="cam-setup-group__name">{header.label}</span>
        {header.empty ? <span className="cam-setup-group__empty">{t('cam.setup.empty')}</span> : (
          <>
            <span className="feature-count">{section.operations.length}</span>
            {!layer && <span className="face-chip">{header.programChip}</span>}
          </>
        )}
        {generating ? (
          <span
            className={`cam-operation-badge cam-setup-group__generating ${generationPaused ? 'cam-operation-badge--paused' : 'cam-operation-badge--generating'}`}
            title={generationPaused ? t('cam.treeRow.generationPaused') : t('cam.treeRow.generating')}
          >
            {generationPaused ? <Icon id="pause" /> : <span className="cam-generating-spinner" />}
          </span>
        ) : null}
        {header.warn ? (
          <span
            className="cam-setup-group__warn"
            role="img"
            title={t('cam.setup.noRegistration')}
            aria-label={t('cam.setup.noRegistration')}
          >⚠</span>
        ) : null}
      </button>
      {/* The card's own eye (issue #1186), in the header's actions: same look
          and the same rule as the panel-level toggle, over this card's
          operations. The tooltip names the setup when the header shows one. */}
      <button
        className={`tree-action-btn tree-action-btn--visibility${toolpaths.anyVisible ? '' : ' tree-action-btn--muted'}`}
        type="button"
        title={header.label ? `${toolpathLabel} — ${header.label}` : toolpathLabel}
        aria-label={toolpathLabel}
        aria-pressed={toolpaths.anyVisible}
        disabled={!allToolpathsToggleEnabled(section.operations)}
        onClick={() => onToggleToolpaths(toolpaths.next)}
      >
        <Icon id={toolpaths.anyVisible ? 'eye' : 'eye-off'} />
      </button>
      <button className="tree-action-btn" type="button" aria-label={t('cam.setup.propertiesFor', { name: section.setup.name })} onClick={onProperties}><Icon id="gear" /></button>
      {header.empty ? null : (
        <button className="tree-action-btn" type="button" aria-label={t('cam.setup.export', { name: section.setup.name })} disabled={!section.operations.some((op) => op.enabled)} onClick={() => onExport(section.operations.filter((op) => op.enabled).map((op) => op.id))}><Icon id="gcode-export" /></button>
      )}
    </div>
    {open && !header.empty ? <div className="cam-setup-group__body">
      {section.face === 'around' && projectType !== 'rotary' ? (
        // Kept in the project, not cut in a project with no rotary face
        // (issue #1028, rule (a)): said here rather than left as silence.
        <div className="cam-section-note cam-setup-group__note" role="note" data-testid="around-not-cut">
          {t('cam.setup.aroundKeptNotCut', { type: t(projectTypeLabelKey(projectType)) })}
        </div>
      ) : null}
      {children}
    </div> : null}
  </section>
}
