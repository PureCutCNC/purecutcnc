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

/**
 * Single source of truth for DOM selectors used in browser smoke tests.
 *
 * WHEN THE UI CHANGES: update the selector here — every spec picks it up
 * automatically. Specs MUST NOT inline raw selectors.
 *
 * New feature areas add their own logical groups; nothing else in the
 * harness needs to change.
 */

import type { Locator, Page } from '@playwright/test'

// ── Appearance ─────────────────────────────────────────────────────

export const appearance = {
  trigger: (page: Page) => page.getByRole('button', { name: /^Appearance:/ }),
  menu: (page: Page) => page.getByRole('menu', { name: 'Appearance theme' }),
  option: (page: Page, label: 'Dark' | 'Light' | 'System') =>
    appearance.menu(page).getByRole('menuitemradio', { name: new RegExp(`^${label}`) }),
  customOption: (page: Page, name: string) =>
    appearance.menu(page).getByRole('menuitemradio').filter({ has: page.getByText(name, { exact: true }) }),
  manageEntry: (page: Page) =>
    appearance.menu(page).getByRole('menuitem', { name: /^Manage themes/ }),
  positiveActionProbe: (page: Page) =>
    page.getByRole('button', { name: 'Positive action contrast probe' }),
}

// ── Language ───────────────────────────────────────────────────────

export const language = {
  // The trigger's accessible name is localized ("Language: English" /
  // "语言：简体中文" / "Sprache: Deutsch" / "Idioma: Español" / "Langue : Français"),
  // so match every shipped locale.
  trigger: (page: Page) => page.getByRole('button', { name: /^(Language:|Idioma:|Sprache:|Langue :|语言：)/ }),
  menu: (page: Page) => page.getByRole('menu', { name: /^(Interface language|Idioma de la interfaz|Oberflächensprache|Langue de l’interface|界面语言)$/ }),
  option: (page: Page, label: string) =>
    language.menu(page).getByRole('menuitemradio', { name: new RegExp(`^${label}`) }),
  manageEntry: (page: Page) =>
    language.menu(page).getByRole('menuitem', { name: /^(Manage languages|Gérer les langues)/ }),
}

// ── Language manager & editor ──────────────────────────────────────

export const languageManager = {
  dialog: (page: Page) => page.getByRole('dialog', { name: 'Manage languages' }),
  localeItem: (page: Page, name: string) =>
    languageManager.dialog(page).getByRole('option')
      .filter({ has: page.getByText(name, { exact: true }) }),
  detailName: (page: Page) =>
    languageManager.dialog(page).locator('.machine-manager-detail-name'),
  progress: (page: Page) =>
    languageManager.dialog(page).locator('.language-manager-progress'),
  useButton: (page: Page) =>
    languageManager.dialog(page).getByRole('button', { name: 'Use this language' }),
  duplicateButton: (page: Page) =>
    languageManager.dialog(page).getByRole('button', { name: 'Duplicate & edit' }),
  editButton: (page: Page) =>
    languageManager.dialog(page).getByRole('button', { name: 'Edit', exact: true }),
  renameButton: (page: Page) =>
    languageManager.dialog(page).getByRole('button', { name: 'Rename' }),
  renameInput: (page: Page) =>
    languageManager.dialog(page).getByRole('textbox', { name: 'Language name' }),
  saveNameButton: (page: Page) =>
    languageManager.dialog(page).getByRole('button', { name: 'Save name' }),
  importButton: (page: Page) =>
    languageManager.dialog(page).getByRole('button', { name: 'Import language' }),
  exportButton: (page: Page) =>
    languageManager.dialog(page).getByRole('button', { name: 'Export language' }),
  deleteButton: (page: Page) =>
    languageManager.dialog(page).getByRole('button', { name: 'Delete language' }),
  notice: (page: Page) =>
    languageManager.dialog(page).locator('.theme-manager-notice'),
  doneButton: (page: Page) =>
    languageManager.dialog(page).getByRole('button', { name: 'Done' }),
}

export const languageEditor = {
  dialog: (page: Page) => page.getByRole('dialog', { name: /^Edit language/ }),
  nameInput: (page: Page) =>
    languageEditor.dialog(page).getByLabel('Language name'),
  tagInput: (page: Page) =>
    languageEditor.dialog(page).getByLabel('BCP-47 language tag'),
  searchInput: (page: Page) =>
    languageEditor.dialog(page).getByRole('searchbox'),
  filterSelect: (page: Page) =>
    languageEditor.dialog(page).getByLabel('Show'),
  section: (page: Page, namespace: string) =>
    languageEditor.dialog(page).locator('.language-editor-section')
      .filter({ has: page.locator('.language-editor-section__name', { hasText: new RegExp(`^${namespace}$`) }) }),
  keyInput: (page: Page, key: string) =>
    languageEditor.dialog(page).getByRole('textbox', { name: key, exact: true }),
  rowIssue: (page: Page) =>
    languageEditor.dialog(page).locator('.language-editor-row__issue'),
  footerBlocked: (page: Page) =>
    languageEditor.dialog(page).locator('.theme-editor-footer-blocked'),
  previewingNote: (page: Page) =>
    languageEditor.dialog(page).locator('.language-editor-footer-note'),
  previewButton: (page: Page) =>
    languageEditor.dialog(page).getByRole('button', { name: 'Preview in app' }),
  applyButton: (page: Page) =>
    languageEditor.dialog(page).getByRole('button', { name: 'Apply', exact: true }),
  cancelButton: (page: Page) =>
    languageEditor.dialog(page).getByRole('button', { name: 'Cancel', exact: true }),
}

// ── Theme manager & editor ─────────────────────────────────────────

export const themeManager = {
  dialog: (page: Page) => page.getByRole('dialog', { name: 'Manage themes' }),
  themeItem: (page: Page, name: string) =>
    themeManager.dialog(page).getByRole('option')
      .filter({ has: page.getByText(name, { exact: true }) }),
  detailName: (page: Page) =>
    themeManager.dialog(page).locator('.machine-manager-detail-name'),
  useButton: (page: Page) =>
    themeManager.dialog(page).getByRole('button', { name: 'Use this theme' }),
  duplicateButton: (page: Page) =>
    themeManager.dialog(page).getByRole('button', { name: /^Duplicate/ }),
  editButton: (page: Page) =>
    themeManager.dialog(page).getByRole('button', { name: 'Edit', exact: true }),
  renameButton: (page: Page) =>
    themeManager.dialog(page).getByRole('button', { name: 'Rename' }),
  renameInput: (page: Page) =>
    themeManager.dialog(page).getByRole('textbox', { name: 'Theme name' }),
  saveNameButton: (page: Page) =>
    themeManager.dialog(page).getByRole('button', { name: 'Save name' }),
  resetButton: (page: Page) =>
    themeManager.dialog(page).getByRole('button', { name: 'Reset to base' }),
  importButton: (page: Page) =>
    themeManager.dialog(page).getByRole('button', { name: 'Import theme' }),
  exportButton: (page: Page) =>
    themeManager.dialog(page).getByRole('button', { name: 'Export theme' }),
  deleteButton: (page: Page) =>
    themeManager.dialog(page).getByRole('button', { name: 'Delete theme' }),
  notice: (page: Page) =>
    themeManager.dialog(page).locator('.theme-manager-notice'),
  fixedModeRadio: (page: Page) =>
    themeManager.dialog(page).getByRole('radio', { name: 'Fixed theme' }),
  systemModeRadio: (page: Page) =>
    themeManager.dialog(page).getByRole('radio', { name: 'Follow system light/dark' }),
  systemLightSelect: (page: Page) =>
    themeManager.dialog(page).getByLabel('Light theme'),
  systemDarkSelect: (page: Page) =>
    themeManager.dialog(page).getByLabel('Dark theme'),
  doneButton: (page: Page) =>
    themeManager.dialog(page).getByRole('button', { name: 'Done' }),
}

export const themeEditor = {
  dialog: (page: Page) => page.getByRole('dialog', { name: /^Edit theme/ }),
  nameInput: (page: Page) =>
    themeEditor.dialog(page).getByLabel('Theme name'),
  colorText: (page: Page, label: string) =>
    themeEditor.dialog(page).getByLabel(label, { exact: true }),
  resetField: (page: Page, label: string) =>
    themeEditor.dialog(page).getByRole('button', { name: `Reset ${label} to base value` }),
  restoreButton: (page: Page) =>
    themeEditor.dialog(page).getByRole('button', { name: 'Restore saved colors' }),
  applyButton: (page: Page) =>
    themeEditor.dialog(page).getByRole('button', { name: 'Apply theme' }),
  cancelButton: (page: Page) =>
    themeEditor.dialog(page).getByRole('button', { name: 'Cancel' }),
  blockers: (page: Page) =>
    themeEditor.dialog(page).locator('.theme-editor-contrast__item--block'),
  contrastOk: (page: Page) =>
    themeEditor.dialog(page).locator('.theme-editor-contrast__ok'),
}

// ── Status bar and About dialog ────────────────────────────────────

export const statusBar = {
  root: (page: Page) => page.locator('.app-statusbar'),
  toggle: (page: Page, label: string) =>
    statusBar.root(page).getByRole('button', { name: label, exact: true }),
  units: (page: Page) =>
    statusBar.root(page).getByRole('button', { name: /^Change project units from / }),
  stockDimensions: (page: Page) =>
    statusBar.root(page).getByRole('button', { name: 'Edit stock dimensions' }),
  about: (page: Page) => statusBar.root(page).locator('.statusbar-about'),
}

export const aboutDialog = {
  root: (page: Page) => page.getByRole('dialog', { name: 'About PureCutCNC' }),
  title: (page: Page) => aboutDialog.root(page).locator('.dialog-title'),
  productName: (page: Page) => aboutDialog.root(page).locator('.about-name'),
}

// ── New Project dialog ─────────────────────────────────────────────

export const newProjectDialog = {
  root: (page: Page) => page.locator('.dialog--new-project'),
  template: (page: Page, label: string) =>
    newProjectDialog.root(page).getByRole('button', { name: new RegExp(`^${label}`) }),
  stockDimension: (page: Page, dimension: 'width' | 'height' | 'thickness' | 'size' | 'length') =>
    newProjectDialog.root(page).locator(`#new-project-stock-${dimension}`),
  /** The project type tiles, chosen once here (issue #1046), first in the dialog since #1102. */
  typeTile: (page: Page, label: string) =>
    newProjectDialog.root(page).getByRole('radiogroup', { name: 'Project type' }).getByRole('radio', { name: label, exact: true }),
  /** The note saying a template's own type is what the new project gets (issue #1112, item 24). */
  typeLockNote: (page: Page) => newProjectDialog.root(page).locator('.new-project-type-note'),
  /** A rotary blank's Shape picker — Round bar or Square blank (issue #1046). */
  stockShapeTrigger: (page: Page) =>
    newProjectDialog.root(page).locator('.properties-field--stock-shape .ui-select__trigger'),
  stockShapeValue: (page: Page) =>
    newProjectDialog.root(page).locator('.properties-field--stock-shape .ui-select__label'),
  stockShapeOption: (page: Page, label: 'Round bar' | 'Square blank') =>
    newProjectDialog.root(page).locator('.properties-field--stock-shape').getByRole('option', { name: label, exact: true }),
  /** A rotary blank's Axis picker — X or Y (issue #1046). */
  stockAxisTrigger: (page: Page) =>
    newProjectDialog.root(page).locator('.properties-field--stock-axis .ui-select__trigger'),
  stockAxisValue: (page: Page) =>
    newProjectDialog.root(page).locator('.properties-field--stock-axis .ui-select__label'),
  stockAxisOption: (page: Page, label: 'X' | 'Y') =>
    newProjectDialog.root(page).locator('.properties-field--stock-axis').getByRole('option', { name: label, exact: true }),
}

// ── CAM operation properties ───────────────────────────────────────

export const cam = {
  plasmaReverse: (page: Page) => page.getByRole('checkbox', { name: 'Reverse direction (opposite swirl consumables)', exact: true }),
  plasmaStart: (page: Page) => page.getByRole('button', { name: 'Pick start point', exact: true }),
  plasmaHelp: (page: Page) => page.locator('.cam-operation-properties .cam-field-note').filter({ hasText: 'Experimental plasma:' }),
  /**
   * The operation-properties row whose label is exactly `label`. Anchored on the
   * `.properties-field` row rather than "parent of the text node", so wrapping a
   * field in another element does not silently retarget the locator, and scoped
   * to the operation panel so a matching word elsewhere cannot claim it.
   */
  operationField: (page: Page, label: string) =>
    page.locator('.cam-operation-properties .properties-field')
      .filter({ has: page.getByText(label, { exact: true }) }),

  /**
   * The header of the operation-properties group titled exactly `title` — the
   * click target that opens or closes it. Anchored on the disclosure header so
   * a group title that also names a field (e.g. "Strategy") cannot be confused
   * with that field's own row.
   */
  operationGroup: (page: Page, title: string) =>
    page.locator('.cam-operation-properties .disclosure-section__header')
      .filter({ has: page.getByText(title, { exact: true }) }),
}

// ── Feature tree ────────────────────────────────────────────────────

export const tree = {
  /** Opens the tablet project drawer. */
  openProjectPanelButton: (page: Page) => page.getByRole('button', { name: 'Open project panel' }),

  /** All tree rows (any kind). */
  rows: (page: Page) => page.locator('.tree-row'),

  /** Project headings and folders share a wrapping action bar. */
  sections: (page: Page) => page.locator('.feature-tree-panel:visible .tree-row--section'),
  sectionLabel: (row: Locator) => row.locator('.tree-label'),

  /** Project root row. */
  projectRow: (page: Page) => page.locator('.tree-row--project'),

  settingsRow: (page: Page, kind: 'grid' | 'origin' | 'backdrop') =>
    page.locator(`.tree-row--${kind}`),

  /** Stock row (opens the stock properties, #392). */
  stockRow: (page: Page) => page.locator('.tree-row--stock'),

  /** Feature rows only (excludes folders, section headers, etc.). */
  featureRows: (page: Page) => page.locator('.tree-row.tree-row--feature'),

  /** Tab rows only. */
  tabRows: (page: Page) => page.locator('.tree-row.tree-row--tab'),

  /** Clamp rows only. */
  clampRows: (page: Page) => page.locator('.tree-row.tree-row--clamp'),

  /** Feature-folder rows only. */
  folderRows: (page: Page) => page.locator('.tree-row.tree-row--folder'),

  /** The "first feature must be Add" warning above the feature list. */
  warning: (page: Page) => page.locator('.feature-tree-warning'),

  /** A specific feature row by its label text. */
  rowByName: (page: Page, name: string) =>
    page.locator('.tree-row--feature').filter({ hasText: name }),

  /** A specific feature-folder row by its label text. */
  folderRowByName: (page: Page, name: string) =>
    page.locator('.tree-row--folder').filter({ hasText: name }),

  /** Adds a folder to the machining-features section. */
  addFolderButton: (page: Page) => page.getByRole('button', { name: 'Add folder', exact: true }),

  /** Rows that are currently selected. */
  selectedRows: (page: Page) => page.locator('.tree-row--selected'),

  /** The label + badge wrapper inside a row. */
  labelWrap: (row: Locator) => row.locator('.tree-label-wrap'),

  /** The action buttons wrapper inside a row. */
  actions: (row: Locator) => row.locator('.tree-row-actions'),

  /**
   * The "⋮" more-actions button inside a row. Rendered only by the tablet
   * shell, where it is the touch replacement for right-click and opens the
   * same context menu.
   */
  rowMoreButton: (row: Locator) => row.locator('.tree-action-btn--more'),
}

// ── Linked badge ────────────────────────────────────────────────────

export const badge = {
  /** All linked badges on the page. */
  linked: (page: Page) => page.locator('.tree-linked-badge'),

  /** Linked badge within a specific row. */
  linkedInRow: (row: Locator) => row.locator('.tree-linked-badge'),

  /** The SVG <use> element inside a badge (resolves to #link icon). */
  icon: (badgeEl: Locator) => badgeEl.locator('svg use'),
}

// ── Context menu ────────────────────────────────────────────────────

export const contextMenu = {
  /** The open context menu container. */
  container: (page: Page) => page.locator('.feature-context-menu'),

  /** The open context-menu flyout submenu. */
  submenu: (page: Page) => page.locator('.feature-context-menu__submenu'),

  /** A menu item by its label text. */
  item: (menu: Locator, label: string) =>
    menu.locator('.feature-context-menu__item', { hasText: label }),

  /**
   * A menu item whose accessible name is exactly `label`. `item()` matches a
   * substring, so it also reaches every refused row whose visible reason
   * happens to contain the same words ("Expand to features first"); use this
   * when the row itself is what is wanted (#1112 rt4-a).
   */
  itemExact: (menu: Locator, label: string) =>
    menu.getByRole('button', { name: label, exact: true }),

  /** Non-interactive group headings (the quick-op 2D/3D split). */
  groupLabels: (menu: Locator) => menu.locator('.feature-context-menu__group-label'),
}

// ── Machine manager & update notice ────────────────────────────────

export const machineManager = {
  dialog: (page: Page) => page.getByRole('dialog', { name: 'Manage machines' }),
  /** A row in the library list (built-in, My Machines, or the project copy). */
  item: (page: Page, name: string) =>
    machineManager.dialog(page).locator('.machine-manager-item')
      .filter({ has: page.getByText(name, { exact: true }) }),
  groupLabel: (page: Page, text: string) =>
    machineManager.dialog(page).locator('.machine-manager-group-label', { hasText: text }),
  detailName: (page: Page) =>
    machineManager.dialog(page).locator('.machine-manager-detail-name'),
  badge: (page: Page, text: string) =>
    machineManager.dialog(page).locator('.machine-manager-detail-header .machine-manager-badge', { hasText: text }),
  comparison: (page: Page) =>
    machineManager.dialog(page).locator('.machine-manager-comparison'),
  /** Template diagnostics for the previewed machine (#1119). */
  diagnostics: (page: Page) =>
    machineManager.dialog(page).getByTestId('machine-diagnostics'),
  /** The library's own state banner (unreadable envelope, refused writes). */
  libraryNotices: (page: Page) =>
    machineManager.dialog(page).locator('.machine-manager-library-notices'),
  useButton: (page: Page) =>
    machineManager.dialog(page).getByRole('button', { name: 'Use this machine' }),
  updateProjectCopyButton: (page: Page) =>
    machineManager.dialog(page).getByRole('button', { name: 'Update project copy' }),
  saveToMyMachinesButton: (page: Page) =>
    machineManager.dialog(page).getByRole('button', { name: 'Save to my machines' }),
  duplicateButton: (page: Page) =>
    machineManager.dialog(page).getByRole('button', { name: /^Duplicate/ }),
  editButton: (page: Page) =>
    machineManager.dialog(page).getByRole('button', { name: 'Edit', exact: true }),
  removeButton: (page: Page) =>
    machineManager.dialog(page).getByRole('button', { name: 'Remove machine' }),
  doneButton: (page: Page) =>
    machineManager.dialog(page).getByRole('button', { name: 'Done' }),
  /** The preview's rotary-axis summary line, absent when the machine has none. */
  rotarySummary: (page: Page) =>
    machineManager.dialog(page).getByTestId('machine-manager-rotary'),
}

export const machineEditor = {
  field: (page: Page, label: string) => machineEditor.dialog(page).getByRole(
    label === 'Machine kind' || label === 'Pierce mode' ? 'combobox' : /\((?:mm|mm\/min)\)$/.test(label) ? 'spinbutton' : 'textbox',
    { name: label, exact: true },
  ),
  advancedToggle: (page: Page) => machineEditor.dialog(page).getByRole('button', { name: 'Advanced (raw JSON)' }),
  advancedJson: (page: Page) => machineEditor.dialog(page).getByRole('textbox', { name: 'Advanced (raw JSON)' }),
  dialog: (page: Page) => page.getByRole('dialog', { name: /^Edit machine/ }),
  saveButton: (page: Page) =>
    machineEditor.dialog(page).getByRole('button', { name: 'Save', exact: true }),
  cancelButton: (page: Page) =>
    machineEditor.dialog(page).getByRole('button', { name: 'Cancel', exact: true }),
  /** Rotary-axis group (#393): axis picker, its drive picker, and the reversal box. */
  rotaryAxis: (page: Page) => machineEditor.dialog(page).getByTestId('machine-rotary-axis'),
  rotaryDrive: (page: Page) => machineEditor.dialog(page).getByTestId('machine-rotary-drive'),
  rotaryReversed: (page: Page) => machineEditor.dialog(page).getByTestId('machine-rotary-reversed'),
  /** The program-word helper text under the drive picker. */
  rotaryWord: (page: Page) => machineEditor.dialog(page).getByTestId('machine-rotary-word'),
  /** Live template diagnostics while editing (#1119). */
  diagnostics: (page: Page) => machineEditor.dialog(page).getByTestId('machine-diagnostics'),
}

export const machineUpdateNotice = {
  root: (page: Page) => page.locator('.machine-update-notice'),
  reviewButton: (page: Page) =>
    machineUpdateNotice.root(page).getByRole('button', { name: 'Review update' }),
  keepButton: (page: Page) =>
    machineUpdateNotice.root(page).getByRole('button', { name: 'Keep project copy' }),
  updateButton: (page: Page) =>
    machineUpdateNotice.root(page).getByRole('button', { name: 'Update project copy' }),
}

// ── Properties panel ────────────────────────────────────────────────

/** Scope identical Properties controls to the editor being filtered. */
export function liveFilter(page: Page, target: 'features' | 'regions' | 'left' | 'cam' | 'expanded') {
  const scope = target === 'left' ? page.locator('.panel-properties')
    : target === 'cam' ? page.locator('.cam-section--properties:visible')
    : target === 'expanded' ? properties.expandedDialog(page) : page
  const section = target === 'features' || target === 'regions' ? target : 'properties'
  const field = scope.locator(`[data-live-filter="${section}"]`)
  return {
    toggle: scope.locator(`[data-filter-toggle="${section}"]`),
    input: field.getByRole('searchbox'),
    status: field.getByRole('status'),
    clear: field.getByRole('button', { name: 'Clear filter' }),
  }
}

export const properties = {
  /** The properties panel container. */
  panel: (page: Page) => page.locator('.properties-panel'),

  /** Any element containing the given text within the panel. */
  text: (page: Page, text: string | RegExp) =>
    page.locator('.properties-panel').getByText(text),

  /** Exact text match within the panel. */
  exactText: (page: Page, text: string) =>
    page.locator('.properties-panel').getByText(text, { exact: true }),

  gridGroups: (page: Page) => page.getByTestId('grid-properties').locator('.properties-layout-group'),
  settingsGroup: (page: Page, group: 'origin-settings' | 'origin-placement' | 'backdrop-image' | 'backdrop-transform') =>
    page.getByTestId(group),

  projectGroup: (page: Page, group: 'identity' | 'machine' | 'clearances') =>
    page.getByTestId('project-properties').getByTestId(`project-${group}`),
  projectSafeZ: (page: Page) =>
    properties.projectGroup(page, 'clearances').getByRole('textbox', { name: 'Safe Z', exact: true }),

  /** Project Units custom-select trigger, visible when the project root is selected. */
  unitsTrigger: (page: Page) =>
    page.locator('.properties-panel .properties-field').filter({ hasText: 'Units' }).locator('.ui-select__trigger'),

  /** An option in the open Project Units custom select. */
  unitsOption: (page: Page, label: string) =>
    page.locator('.properties-panel .properties-field').filter({ hasText: 'Units' }).getByRole('option', { name: label }),

  /** Project Machine custom-select trigger, visible when the project root is selected. */
  machineTrigger: (page: Page) =>
    page.locator('.properties-panel .properties-field--machine .ui-select__trigger'),

  /** An option in the open Project Machine custom select. */
  machineOption: (page: Page, label: string) =>
    page.locator('.properties-panel .properties-field--machine').getByRole('option', { name: label, exact: true }),

  /**
   * The project type's read-only value, visible when the project root is
   * selected. The type is chosen once in the New project dialog and cannot be
   * changed afterwards (issue #1046).
   */
  projectTypeValue: (page: Page) =>
    page.locator('.properties-panel .properties-field--project-type [data-testid="project-type"]'),

  /** There is no project-type picker any more (issue #1046); this proves it. */
  projectTypeSelect: (page: Page) =>
    page.locator('.properties-panel .properties-field--project-type .ui-select'),

  modelAboveStock: (page: Page) => page.getByTestId('model-above-stock').getByRole('button'),
  modelAboveStockOption: (page: Page, name: string) =>
    page.getByTestId('model-above-stock').getByRole('option', { name }),

  /** The machine/type mismatch note under the machine picker (issue #1028). */
  machineTypeMismatch: (page: Page) => page.getByTestId('machine-type-mismatch'),

  /** The badge row under the machine picker (built-in/custom + status). */
  machineStatus: (page: Page) => page.locator('.properties-panel .properties-machine-status'),

  /** "Manage machines…" action in the project properties. */
  manageMachines: (page: Page) =>
    page.locator('.properties-panel').getByRole('button', { name: 'Manage machines…' }),

  /** Z-range slider component within the properties panel. */
  zRangeSlider: (page: Page) => page.locator('.properties-panel .z-range-slider'),

  /** Z-range slider top field input. */
  zRangeTopField: (page: Page) => page.locator('.properties-panel .z-range-slider__field--top'),

  /** Z-range slider bottom field input. */
  zRangeBottomField: (page: Page) => page.locator('.properties-panel .z-range-slider__field--bot'),

  /** Delete Selected button in bulk panels. */
  deleteSelectedButton: (page: Page) =>
    page.locator('.properties-panel').getByRole('button', { name: 'Delete selected' }),

  /** Section headers in the docked Properties panel (#808). */
  dockedSectionHeaders: (page: Page) =>
    page.locator('.panel-properties .disclosure-section__header'),

  /** "Expand properties panel" button in the docked panel header. */
  expandButton: (page: Page) => page.getByRole('button', { name: 'Expand properties panel' }),

  /** The expanded Properties dialog. */
  expandedDialog: (page: Page) => page.locator('.dialog--panel-expand'),

  /** Section headers in the expanded Properties dialog (#808). */
  expandedSectionHeaders: (page: Page) =>
    page.locator('.dialog--panel-expand .disclosure-section__header'),

  // ── Stock shape controls (#392) ──
  /** The Shape field's custom-select root (Block / Round bar). */
  stockShape: (page: Page) => page.getByTestId('stock-shape'),

  /** An option in the open Shape select. */
  stockShapeOption: (page: Page, label: 'Block' | 'Round bar' | 'Square blank') =>
    properties.stockShape(page).getByRole('option', { name: label, exact: true }),

  /** The Diameter number input, present only for a round bar. */
  stockDiameter: (page: Page) => page.getByTestId('stock-diameter').locator('input'),

  /** The Side number input, present only for a square blank. */
  stockSide: (page: Page) => page.getByTestId('stock-side').locator('input'),

  /** The Length number input, present for either bar shape. */
  stockLength: (page: Page) => page.getByTestId('stock-length').locator('input'),

  /** The Axis custom-select root, present for either bar shape. */
  stockAxis: (page: Page) => page.getByTestId('stock-axis'),

  /** An option in the open Axis select. */
  stockAxisOption: (page: Page, label: 'X' | 'Y') =>
    properties.stockAxis(page).getByRole('option', { name: label, exact: true }),

  // ── Clamp type and diameter (#392 slice C) ──
  /** The Type select for a single clamp, present on either bar shape (#1016 C2 F1). */
  clampType: (page: Page) => page.getByTestId('clamp-type'),

  /** An option in the open clamp Type select. */
  clampTypeOption: (page: Page, label: 'Clamp' | 'Chuck' | 'Tailstock') =>
    properties.clampType(page).getByRole('option', { name: label, exact: true }),

  /** The Diameter number input for a chuck or tailstock. */
  clampDiameter: (page: Page) => page.getByTestId('clamp-diameter').locator('input'),

  /** The standard-size select for a chuck (#1112 M); its label is the diameter. */
  chuckSize: (page: Page) => page.getByTestId('chuck-size'),

  /** An option in the open chuck-size select. */
  chuckSizeOption: (page: Page, label: string) =>
    properties.chuckSize(page).getByRole('option', { name: label, exact: true }),
}

// ── Project unit conversion dialog ─────────────────────────────────

export const unitConversionDialog = {
  root: (page: Page) => page.getByRole('dialog', { name: 'Change project units?' }),
  directionArrow: (page: Page) => page.locator('.unit-conversion-route__arrow'),
  convertButton: (page: Page) => page.getByRole('button', { name: /Convert values/ }),
  reinterpretButton: (page: Page) => page.getByRole('button', { name: /Keep numeric values/ }),
  cancelButton: (page: Page) => page.getByRole('button', { name: 'Cancel', exact: true }),
}

// ── CAM operations ──────────────────────────────────────────────────

export const operations = {
  /** Tablet drawer entry point for the operations/export panel. */
  openPanelButton: (page: Page) => page.getByRole('button', { name: 'Open operations panel', exact: true }),

  /** Visible operation-count badge in the CAM panel. */
  countBadge: (page: Page) =>
    page.locator('.cam-panel .cam-section--tree .cam-section-header .feature-count'),

  /** Rendered CAM operation rows. */
  rows: (page: Page) => page.locator('.cam-operation-tree .tree-row--feature'),

  /** A specific CAM operation row by its label text. */
  rowByName: (page: Page, name: string) =>
    page.locator('.cam-operation-tree .tree-row--feature').filter({ hasText: name }),

  /** The "Export" button in the Operations panel header (exports the default set). */
  headerExportButton: (page: Page) =>
    page.locator('.cam-panel .cam-section-toolbar').getByRole('button', { name: 'Export', exact: true }),

  /** The "Add" button and menu in the Operations panel header. */
  headerAddButton: (page: Page) =>
    page.locator('.cam-panel .cam-section-toolbar').getByRole('button', { name: 'Add', exact: true }),
  addMenu: (page: Page) => page.locator('.cam-add-menu--vertical'),
  addMenuHint: (page: Page) => page.locator('.cam-add-menu--vertical .cam-operation-hint').first(),

  /** #732: rows in the Add menu's available partition (above the disclosure). */
  addMenuAvailableRows: (page: Page) =>
    page.locator('.cam-add-menu__section > .cam-operations-list .cam-operation-item'),

  /** #732: the "Not available for this selection (N)" disclosure. */
  addMenuUnavailableToggle: (page: Page) =>
    page.locator('.cam-add-menu__unavailable .disclosure-section__header'),

  /** #732: rows inside that disclosure (present only while it is expanded). */
  addMenuUnavailableRows: (page: Page) =>
    page.locator('.cam-add-menu__unavailable .cam-operation-item'),

  /** Operation labels within an Add-menu row locator. */
  addMenuRowLabels: (rows: Locator) => rows.locator('.cam-operation-label'),

  /** The Properties-header export action for the selected operation. Its name
   *  says what the project's machine exports ("G-code" unless told otherwise). */
  propertiesExportButton: (page: Page, name: string, format = 'G-code') =>
    page
      .locator('.cam-section--properties .cam-section-header')
      .getByRole('button', { name: `Export ${format} for ${name}`, exact: true }),
}

// ── Export G-code dialog ────────────────────────────────────────────

export const exportDialog = {
  /** The export dialog root. Found by its body, not its title: the title
   *  names the machine's output format and differs for a ShopBot machine. */
  root: (page: Page) =>
    page.locator('.dialog').filter({ has: page.locator('.dialog-body--gcode-export') }),

  /** The dialog title. */
  title: (page: Page) => exportDialog.root(page).locator('.dialog-title'),

  /**
   * The machine the export will use, exactly as the dialog names it. It is read
   * from the project's own embedded snapshot, so asserting it is how a test
   * proves the header and the export agree (issue #1112, item 35).
   */
  machineName: (page: Page) => exportDialog.root(page).getByTestId('export-machine-name'),

  /** All rows of the operation checklist. */
  operationOptions: (page: Page) =>
    exportDialog.root(page).locator('.export-operation-list .export-option'),

  /** A checklist row by operation name. */
  operationOption: (page: Page, name: string) =>
    exportDialog.operationOptions(page).filter({ hasText: name }),

  /** The checkbox inside a named checklist row. */
  operationCheckbox: (page: Page, name: string) =>
    exportDialog.operationOption(page, name).locator('input[type="checkbox"]'),

  /** The "Select all" / "Deselect all" toggle above the checklist. */
  selectionToggle: (page: Page) =>
    exportDialog.root(page).locator('.export-operations-toggle'),

  /** Warning entries shown in the dialog. */
  warnings: (page: Page) => exportDialog.root(page).locator('.export-warning'),

  /** Error entries shown in the dialog — the tier that blocks Export (issue #755). */
  errors: (page: Page) => exportDialog.root(page).locator('.export-error'),

  /** The machine's template diagnostics, the same list the manager shows (#1119). */
  machineDiagnostics: (page: Page) =>
    exportDialog.root(page).getByTestId('machine-diagnostics'),

  /** The "Emit tool changes (M6)" checkbox in the options group. */
  emitToolChanges: (page: Page) =>
    exportDialog.root(page)
      .locator('.export-option', { hasText: 'Emit tool changes' })
      .locator('input[type="checkbox"]'),

  /** The primary footer button that performs the export. */
  exportButton: (page: Page) => exportDialog.root(page).locator('.dialog-footer .btn-primary'),

  /** A setup heading in the operation checklist, by the face it cuts. */
  setupHeading: (page: Page, face: 'top' | 'bottom' | 'around') =>
    exportDialog.root(page).locator(`.export-setup-heading[data-setup-face="${face}"]`),

  /** A program card in the per-setup program list, by the face it cuts. */
  programCard: (page: Page, face: 'top' | 'bottom' | 'around') =>
    exportDialog.root(page).locator(`.export-program[data-setup-face="${face}"]`),
}

/** The G-code preview body and its move/line summary. */
export const exportPreview = {
  body: (page: Page) => exportDialog.root(page).locator('.dialog-preview'),
  summary: (page: Page) => exportDialog.root(page).locator('.export-preview-summary'),
}

// ── Generation status and execution backend (issue #675) ───────────

export const generation = {
  /** The gear in the CAM panel header that opens generation settings. */
  root: (page: Page) => page.locator('.cam-generation-gear'),
  /**
   * The live status line, inside the menu — only readable while it is open.
   *
   * For assertions made with the menu closed use {@link gearStatus}: the gear
   * carries the same text in its accessible name, so status is available to a
   * screen reader (and to a test) without opening anything.
   */
  summary: (page: Page) => page.locator('.cam-generation-menu__status'),
  /** The status as exposed on the gear's accessible name. */
  gearStatus: (page: Page) => page.locator('.cam-generation-gear'),
  stopButton: (page: Page) => page.locator('.cam-generation-menu__actions button', { hasText: 'Stop' }),
  resumeButton: (page: Page) => page.locator('.cam-generation-menu__actions button', { hasText: 'Resume' }),
  /** Opens the generation menu. */
  backendTrigger: (page: Page) => page.locator('.cam-generation-gear'),
  backendOption: (page: Page, name: string | RegExp) =>
    page.getByRole('menuitemradio', { name }),
  /** The backend menu. Portalled to the body, so it is not inside `.generation-status`. */
  backendMenu: (page: Page) => page.locator('.cam-generation-menu'),
  /**
   * Per-operation "still generating" badges in the CAM panel.
   *
   * These are driven by cache validity, not by the queue, so they are the
   * honest signal for whether preview work is outstanding — the status-bar
   * summary reads from the queue and can say "up to date" while these spin.
   */
  pendingOperationBadges: (page: Page) => page.locator('.cam-operation-badge--generating'),
  /** Outstanding operations while generation is paused — a still pause mark, not a spinner. */
  pausedOperationBadges: (page: Page) => page.locator('.cam-operation-badge--paused'),
  /** The animated spinner itself, so "nothing is spinning" is directly assertable. */
  operationSpinners: (page: Page) => page.locator('.cam-generating-spinner'),
}

// ── Canvas ──────────────────────────────────────────────────────────

export const canvas = {
  /** The sketch (2D) canvas. */
  sketch: (page: Page) => page.locator('canvas.sketch-canvas'),

  /** The first <canvas> on the page (sketch in default tab layout). */
  any: (page: Page) => page.locator('canvas').first(),
}

// ── 3D viewport (issue #1015) ──────────────────────────────────────

/**
 * The 3D preview panel: its canvas, and the `.viewport-3d` element that carries
 * the scene's published `data-model-*` / `data-toolpath-*` attributes.
 */
export const viewport3d = {
  canvas: (page: Page) => page.locator('#workspace-panel-preview3d canvas'),

  overlay: (page: Page) => page.locator('#workspace-panel-preview3d .viewport-3d'),
}

// ── Overlap feature picker ─────────────────────────────────────────

export const overlapFeaturePicker = {
  root: (page: Page) => page.getByRole('dialog', { name: 'Select feature' }),
  list: (page: Page) => overlapFeaturePicker.root(page).locator('.overlap-feature-picker__list'),
  candidates: (page: Page) => overlapFeaturePicker.root(page).locator('.overlap-feature-picker__candidate'),
  candidate: (page: Page, name: string) => overlapFeaturePicker.root(page).getByRole('button', { name: new RegExp(`Select ${name}`) }),
  cancelButton: (page: Page) => overlapFeaturePicker.root(page).getByRole('button', { name: 'Cancel', exact: true }),
}

// ── Toolbar ─────────────────────────────────────────────────────────

export const toolbar = {
  /** All toolbar groups. */
  groups: (page: Page) => page.locator('.toolbar-group'),

  /** Legacy rail-style add-point button, scoped to the global toolbars/rail.
   *  Since issue #556 the tool lives in the Edit Sketch panel (its desktop
   *  button also carries aria-label="Add point"), so this selector matches
   *  nothing and guards that the rail group is gone. */
  addPointButton: (page: Page) => page.locator('.toolbar button[aria-label="Add point"], .tool-rail button[aria-label="Add point"]'),

  /** Opens the New Project dialog. */
  newProjectButton: (page: Page) => page.getByRole('button', { name: 'New project' }),

  /** The Print design action (desktop rail toolbar and the top command bar).
   *  Matched by its stable command hook: on Around its accessible name is the
   *  print-disabled sentence, and the Export model button carries a different
   *  one now, so a name prefix cannot tell the two apart. */
  printButton: (page: Page) => page.locator('[data-command="print-design"]'),

  /** The Export model action (desktop rail toolbar and the top command bar). */
  exportModelButton: (page: Page) => page.locator('[data-command="export-model"]'),
}

// ── View preset menu (3D + simulation viewports) ───────────────────

export const viewMenu = {
  /** The workspace tab buttons for switching center views. */
  tab3d: (page: Page) => page.getByRole('tab', { name: '3D' }),
  tabSimulation: (page: Page) => page.getByRole('tab', { name: 'Simulation' }),

  /** The single trigger button that shows the current view, scoped to the 3D panel. */
  trigger3d: (page: Page) =>
    page.locator('#workspace-panel-preview3d').getByRole('button', { name: 'Camera view' }),

  /** The trigger button scoped to the simulation panel. */
  triggerSim: (page: Page) =>
    page.locator('#workspace-panel-simulation').getByRole('button', { name: 'Camera view' }),

  /** The open dropdown menu scoped to a panel. */
  menu3d: (page: Page) =>
    page.locator('#workspace-panel-preview3d').getByRole('menu', { name: 'Camera view' }),

  menuSim: (page: Page) =>
    page.locator('#workspace-panel-simulation').getByRole('menu', { name: 'Camera view' }),

  /** A named-preset option (Top, Bottom, Front, …) by its localized label, in the 3D menu. */
  option3d: (page: Page, label: string) =>
    viewMenu.menu3d(page).getByRole('menuitemradio', { name: new RegExp(`^${label}`) }),

  /** A named-preset option in the simulation menu. */
  optionSim: (page: Page, label: string) =>
    viewMenu.menuSim(page).getByRole('menuitemradio', { name: new RegExp(`^${label}`) }),

  /** An action option (Fit to model, Reset view) in the 3D menu. */
  action3d: (page: Page, label: string) =>
    viewMenu.menu3d(page).getByRole('menuitem', { name: new RegExp(`^${label}`) }),
}

// ── Toolpath visibility panel ──────────────────────────────────────

export const toolpathVis = {
  /** The sketch-view toolpath visibility panel. */
  sketchPanel: (page: Page) => page.locator('.sketch-toolpath-vis'),

  /** The 3D-view toolpath visibility panel (no extra class). */
  view3dPanel: (page: Page) =>
    page.locator('#workspace-panel-preview3d .viewport-toolpath-vis'),

  /** The toggle button (now the g-code icon). Scoped to the sketch panel. */
  toggle: (page: Page) =>
    toolpathVis.sketchPanel(page).locator('.viewport-toolpath-vis__label'),

  /** All expanded items in the sketch panel. */
  sketchItems: (page: Page) =>
    toolpathVis.sketchPanel(page).locator('.viewport-toolpath-vis__item'),

  /** All expanded items in the 3D panel. */
  view3dItems: (page: Page) =>
    toolpathVis.view3dPanel(page).locator('.viewport-toolpath-vis__item'),
}

// ── Panel pull-out handles (issue #557) ────────────────────────────

export const panelHandles = {
  /** Left pull-out handle; its accessible name flips with the state. */
  leftHandle: (page: Page) =>
    page.getByRole('button', { name: /^(Show|Hide) project panel$/ }),

  /** Right pull-out handle; its accessible name flips with the state. */
  rightHandle: (page: Page) =>
    page.getByRole('button', { name: /^(Show|Hide) CAM panel$/ }),

  /** The centre workspace tablist — must contain only the three tabs. */
  centreTablist: (page: Page) => page.getByRole('tablist', { name: 'Workspace views' }),

  /** The left panel aside (Project Tree + Properties). */
  leftPanel: (page: Page) => page.locator('#panel-left'),

  /** The right panel aside (Operations + Tools). */
  rightPanel: (page: Page) => page.locator('#panel-right'),

  /** The active sketch stage — measured to prove canvas reclamation. */
  sketchStage: (page: Page) => page.locator('#workspace-panel-sketch'),
}

// ── Left toolbar: icons with names (issue #1594) ───────────────────

export const leftToolbar = {
  rail: (page: Page) => page.locator('.app-left-rail'),
  expandButton: (page: Page) => page.getByRole('button', { name: 'Expand toolbar', exact: true }),
  collapseButton: (page: Page) => page.getByRole('button', { name: 'Collapse toolbar', exact: true }),
  buttons: (page: Page) => leftToolbar.rail(page).getByRole('button'),
  names: (page: Page) => leftToolbar.rail(page).locator('.toolbar-name'),
  menu: (page: Page) => page.locator('.toolbar-popover--floating, .tool-rail__popover--floating'),
  /** The Shapes menu opener, in any language. */
  shapesButton: (page: Page) => leftToolbar.rail(page).locator('button:has(use[href$="#feature-drawer"])'),
  alignButton: (page: Page) => leftToolbar.rail(page).locator('button:has(use[href$="#align"])'),
  distributeButton: (page: Page) => leftToolbar.rail(page).locator('button:has(use[href$="#distribute"])'),
}

// ── Top / Bottom / Around faces (issues #945, #395, #1112) ─────────

/** The lowercase face a menu entry and the control's `data-face` carry. */
function faceKey(name: 'Top' | 'Bottom' | 'Around'): 'top' | 'bottom' | 'around' {
  return name.toLowerCase() as 'top' | 'bottom' | 'around'
}

export const face = {
  /** The switch's host: present only where the workspace shows a face control. */
  switchGroup: (page: Page) => page.locator('.face-switch'),
  /** The one compact control; its `data-face` names the face it is on (issue #1112). */
  current: (page: Page) => page.locator('.face-switch__trigger'),
  /** The menu the control opens, portalled to the body. */
  menu: (page: Page) => page.locator('.face-switch__menu'),
  item: (page: Page, name: 'Top' | 'Bottom' | 'Around') =>
    page.locator(`.face-switch__menu-item[data-face="${faceKey(name)}"]`),
  otherSideItem: (page: Page) => page.locator('.face-switch__menu-item--other-side'),
  /** Toggle the ghost overlay the way a user does: open the menu and pick it. */
  toggleOtherSide: async (page: Page): Promise<void> => {
    await face.current(page).click()
    await face.otherSideItem(page).click()
  },
  /**
   * Switch the workspace face the way a user does: open the control's menu and
   * pick the face. Picking the face already in view is a no-op, so it skips
   * the menu exactly as the old segmented control did.
   */
  switchTo: async (page: Page, name: 'Top' | 'Bottom' | 'Around'): Promise<void> => {
    if (await face.current(page).getAttribute('data-face') === faceKey(name)) return
    await face.current(page).click()
    await face.item(page, name).click()
  },
  /**
   * The desktop control's home: the right end of the centre panel's tab bar
   * (issue #1112 F3). A tablet shell draws no such bar — it carries the control
   * in the top command bar instead (issue #1112 rt5-a), which is
   * {@link face.topBarControl}.
   */
  tabBarControl: (page: Page) => page.locator('.panel-tabs-header .face-switch'),
  /**
   * The tablet control's home: the top command bar, directly after the
   * Sketch / 3D / Sim switch (issue #1112 rt5-a, item 37).
   */
  topBarControl: (page: Page) => page.locator('.top-command-bar .face-switch'),
  /** A face section heading in the tree: a button that switches face (#1107). */
  heading: (page: Page, which: 'top' | 'bottom' | 'around') => page.locator(`[data-face-layer="${which}"]`),
  layer: (page: Page, which: 'top' | 'bottom' | 'around') => page.locator(`[data-face-layer="${which}"]`),
  /** Feature-tree ghost rows only: CAM operation ghost rows (#1102) carry the same classes. */
  ghostRows: (page: Page) => page.locator('.feature-tree-panel:not(.cam-operation-tree) .tree-row--feature[data-ghost="true"]'),
  /** The face tag on a tree row or properties row. */
  chip: (page: Page, which: 'top' | 'bottom' | 'around') => page.locator(`.face-chip--${which}`),
  /** The Z range of a Bottom feature: the same slider Top uses, read with the stock flipped. */
  zRange: (page: Page): Locator => page.locator('.properties-panel .face-z-range'),
  zField: (page: Page, which: 'top' | 'bottom'): Locator =>
    face.zRange(page).locator(which === 'top' ? '.z-range-slider__field--top' : '.z-range-slider__field--bot'),
  stockSpan: (page: Page) => page.getByTestId('stock-z-span'),
  changeFaceDialog: (page: Page) => page.getByRole('dialog', { name: /^Move / }),
}

// Simulation toolbar and its fresh-stock info button (#947; issue #1112 F3
// replaced the setup picker and the full-width note with one info button).
export const simSetup = {
  canvas: (page: Page) => page.locator('#workspace-panel-simulation canvas'),
  progress: (page: Page) => page.locator('#workspace-panel-simulation .simulation-playback-bar__readout'),
  /** The A-axis DRO cell; present only in the bar view (issue #395). */
  coordA: (page: Page) => page.locator('#workspace-panel-simulation .simulation-playback-bar__coord--a .simulation-playback-bar__coord-value'),
  playPause: (page: Page) => page.locator('#workspace-panel-simulation .simulation-playback-bar__btn--primary'),
  viewport: (page: Page) => page.locator('#workspace-panel-simulation .simulation-viewport'),
  /**
   * The info button at the end of the toolbar: present only when the project
   * has more than one setup. Its title and accessible name carry the sentence.
   */
  info: (page: Page) => page.locator('#workspace-panel-simulation .simulation-setup-info__button'),
  /** The sentence the button opens on a tap (a `title` alone never shows on touch). */
  note: (page: Page) => page.locator('#workspace-panel-simulation .simulation-setup-info__text'),
  modeSelected: (page: Page) => page.locator('#workspace-panel-simulation').getByRole('button', { name: 'Selected', exact: true }),
  modeThrough: (page: Page) => page.locator('#workspace-panel-simulation').getByRole('button', { name: 'Through selected', exact: true }),
  modeVisible: (page: Page) => page.locator('#workspace-panel-simulation').getByRole('button', { name: 'Visible', exact: true }),
  playTool: (page: Page) => page.locator('#workspace-panel-simulation').getByRole('button', { name: 'Play tool', exact: true }),
  /** Detail slider: the grid resolution both the app and its witness build at. */
  detail: (page: Page) => page.locator('#workspace-panel-simulation .simulation-detail-control__slider'),
  /** The playback progress range (0..1000), aria-labelled "Playback progress". */
  progressSlider: (page: Page) => page.locator('#workspace-panel-simulation .simulation-playback-bar__progress input[type="range"]'),
  /** The button naming the current multiplier; opens the Speed and Step popout (issue #1441). */
  speedButton: (page: Page) => page.locator('#workspace-panel-simulation').getByRole('button', { name: /^Speed and step/ }),
  speedPanel: (page: Page) => page.locator('#workspace-panel-simulation .simulation-playback-speed__panel'),
  /** Stop & reset — the playback teardown that restores the starting stock. */
  stop: (page: Page) => page.locator('#workspace-panel-simulation .simulation-playback-bar__btn[title="Stop & reset"]'),
}

// The simulation viewport's Verify mode (issue #1269).
export const verify = {
  modeButton: (page: Page) => page.locator('#workspace-panel-simulation [data-simulation-mode="verify"]'),
  panel: (page: Page) => page.locator('.verify-panel'),
  comparison: (page: Page) => page.locator('.verify-panel__select'),
  tolerance: (page: Page) => page.locator('.verify-panel__tolerance'),
  run: (page: Page) => page.locator('.verify-panel').getByRole('button', { name: 'Run verification', exact: true }),
  cancel: (page: Page) => page.locator('.verify-panel').getByRole('button', { name: 'Cancel', exact: true }),
  progress: (page: Page) => page.locator('.verify-panel__progress'),
  /** The panel's movable chrome (portaled to the page) and its header drag handle and Close button. */
  chrome: (page: Page) => page.locator('.canvas-workflow-panel--verify'),
  handle: (page: Page) => page.locator('.canvas-workflow-panel--verify .canvas-workflow-panel__handle'),
  close: (page: Page) => page.locator('.canvas-workflow-panel--verify .canvas-workflow-panel__actions button'),
  results: (page: Page) => page.locator('.verify-panel__results'),
  operation: (page: Page, operationId: string) => page.locator(`.verify-panel__operation[data-verify-operation="${operationId}"]`),
  operations: (page: Page) => page.locator('.verify-panel__operation[data-verify-verdict]'),
  findings: (page: Page) => page.locator('.verify-panel__finding'),
  cutterContactHeader: (page: Page) => page.locator('.verify-panel .verify-contact__toggle'),
  cutterContactBinRows: (page: Page) => page.locator('.verify-panel .verify-contact__bin-row'),
}

// CAM setup sections, scoped Add targets and setup dialogs (#946, #395).
export const setupCam = {
  section: (page: Page, face: 'top' | 'bottom' | 'around') => page.locator(`.cam-setup-group[data-setup-face="${face}"]`),
  properties: (page: Page) => page.locator('.cam-section--properties'),
  add: (page: Page) => page.getByRole('button', { name: /^Add to (Top|Bottom|Around)$/ }),
  /**
   * The Add-operation header action itself, whatever it is called: the button
   * names the setup ("Add to Top") only when the project groups setups, and is
   * the bare "Add" for a single-setup project (#1112 rt4-a).
   */
  addAction: (page: Page) =>
    page.locator('.cam-panel .cam-operations-toolbar .cam-header-action--primary'),
  addMenu: (page: Page) => page.locator('.cam-add-menu'),
  dialog: (page: Page) => page.locator('.dialog--setup'),
  /** The "Plan" (automatic CAM plan) header action. */
  planButton: (page: Page) => page.locator('.cam-header-action--plan'),
}

// Thread and Flutes on the Around face (#1016 C1). The commands carry a stable
// `data-command` hook; their accessible names are localized button labels.
// Since #1112 rt2-b the form is the canvas side panel the other canned shapes
// use, not a modal, so `dialog` names that panel root and the field ids are
// unchanged. The panel holds one `Select` (Direction), scoped by its own stable
// wrapper class.
export const rotary = {
  threadButton: (page: Page) => page.locator('[data-command="rotary-thread"]'),
  flutesButton: (page: Page) => page.locator('[data-command="rotary-flutes"]'),
  dialog: (page: Page) => page.locator('.rotary-pattern-panel'),
  field: (page: Page, name: 'start' | 'length' | 'pitch' | 'starts' | 'depth' | 'count' | 'twist') =>
    page.locator(`#rotary-${name}`),
  /** The Right/Left physical-hand group shown by both panels. */
  direction: (page: Page) => rotary.dialog(page).locator('.rotary-panel__direction'),
  directionTrigger: (page: Page) => rotary.direction(page).locator('.ui-select__trigger'),
  directionOption: (page: Page, name: string) => rotary.direction(page).getByRole('option', { name }),
  createButton: (page: Page) => rotary.dialog(page).locator('.rotary-panel__create'),
  cancelButton: (page: Page) => rotary.dialog(page).getByRole('button', { name: 'Cancel' }),
  error: (page: Page) => rotary.dialog(page).locator('.rotary-panel__error'),
  note: (page: Page) => rotary.dialog(page).locator('.rotary-panel__note'),
  // The read-only surface line: a Turn diameter, or the model/two-diameter/
  // taper warning (issue #1112 H, decision 10).
  surfaceNote: (page: Page) => rotary.dialog(page).locator('.rotary-panel__surface-note'),
  surfaceWarning: (page: Page) => rotary.dialog(page).locator('.rotary-panel__surface-warning'),
}

// Turn and Polygon canned models (#1112 G), created and edited in the canvas
// panel since rt2-b. Both entries work on a round bar or a square blank and on
// every face of one, and carry stable `data-command` hooks. Each rotary form
// lives in its own panel root, so the two selectors can never be confused if
// both are mounted.
export const rotarySolid = {
  turnButton: (page: Page) => page.locator('[data-command="rotary-turn"]'),
  polygonButton: (page: Page) => page.locator('[data-command="rotary-polygon"]'),
  dialog: (page: Page) => page.locator('.rotary-solid-panel'),
  field: (page: Page, name: 'start' | 'length' | 'sides' | 'across-flats' | 'rotation' | 'diameter') =>
    page.locator(`#rotary-solid-${name}`),
  createButton: (page: Page) => rotarySolid.dialog(page).locator('.rotary-panel__create'),
  cancelButton: (page: Page) => rotarySolid.dialog(page).getByRole('button', { name: 'Cancel' }),
  error: (page: Page) => rotarySolid.dialog(page).locator('.rotary-panel__error'),
  note: (page: Page) => rotarySolid.dialog(page).locator('.rotary-panel__note'),
  // Turn side profile (#1112 H, items 16/17): Pick a shape, the drawing hint,
  // Refresh and the copied summary, plus the picture beside them.
  profile: (page: Page) => rotarySolid.dialog(page).locator('.rotary-panel__profile'),
  profileTrigger: (page: Page) => rotarySolid.profile(page).locator('.ui-select__trigger'),
  profileOption: (page: Page, name: string) => rotarySolid.profile(page).getByRole('option', { name }),
  profileRefresh: (page: Page) => rotarySolid.profile(page).locator('.rotary-panel__profile-refresh'),
  profileMissing: (page: Page) => rotarySolid.profile(page).locator('.rotary-panel__profile-missing'),
  profileHint: (page: Page) => rotarySolid.profile(page).locator('.rotary-panel__profile-empty'),
  profileFigure: (page: Page) => rotarySolid.profile(page).locator('.rotary-panel__profile-figure'),
}


