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
 * An empty face's feature-tree section belongs to the face being worked on,
 * not to every project that uses both faces (issue #1112 slice B review).
 *
 * The reported sequence: visit an empty Bottom from the menu, then return to
 * Around. Around already makes `projectUsesBothFaces` true, so rendering the
 * sections on that flag alone left Bottom behind after it was empty and no
 * longer current.
 *
 * Mutations checked one at a time against these assertions:
 * - rendering every face section whenever the project uses both faces → the
 *   "empty Bottom is hidden while Around is current" assertion fails;
 * - hiding every non-current face, content or not → the "Bottom with content
 *   stays" assertion fails;
 * - showing the current face only when it has content → the "current empty
 *   Bottom still says so" assertion fails;
 * - listing a canned model under both its authoring face and the current face
 *   → the "exactly one row" assertion fails (issue #1112);
 * - listing a canned model under every face, or under the current one instead
 *   of Around → the "row is in the Around section, on every face" assertions
 *   fail (issue #1112 rt3-a, item 27).
 *
 * Run with: npx tsx src/components/feature-tree/faceSectionVisibility.test.ts
 */

import * as React from 'react'
import { createElement, type ReactElement } from 'react'
import { parseHTML } from 'linkedom'
import { FeatureTree } from './FeatureTree'
import { isBarModelFeature } from '../../store/helpers/activeFace'
import { I18nProvider } from '../../i18n/I18nProvider'
import { enMessages } from '../../i18n/locales/en'
import { useProjectStore } from '../../store/projectStore'
import { defaultSetupForFace, provisionalSetupId } from '../../store/helpers/provisionalSetup'
import { newProject, rectProfile, roundStock } from '../../types/project'
import { squareStock } from '../../types/barStock'
import type { FeatureDefinition, FeatureInstance, Project } from '../../types/project'

// A DOM for the client render, in place before React DOM is first imported.
const { window, document } = parseHTML('<!doctype html><html><body></body></html>')
const globals = globalThis as unknown as Record<string, unknown>
globals.window = window
globals.document = document
globals.HTMLElement = window.HTMLElement
globals.Element = window.Element
globals.Node = window.Node
// React checks for input events before the first render. linkedom omits this property.
if (!('oninput' in document)) Object.defineProperty(document, 'oninput', { value: null })
if (typeof globals.navigator === 'undefined') globals.navigator = { language: 'en', languages: ['en'], userAgent: 'node', platform: '' }
// `useShellMode` asks for a coarse pointer and the viewport width on mount.
;(window as unknown as { matchMedia: (query: string) => unknown }).matchMedia = () => ({
  matches: false,
  media: '',
  onchange: null,
  addEventListener: () => {},
  removeEventListener: () => {},
  addListener: () => {},
  removeListener: () => {},
  dispatchEvent: () => false,
})
Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 })
// Components are authored with the automatic JSX runtime; the tsx runner
// transpiles this file with the classic one, which expects a global `React`.
;(globalThis as unknown as { React?: typeof React }).React = React

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

/** The default project, on a rotary bar so Around is a real face to be on. */
function projectOn(
  face: 'top' | 'around' | 'bottom',
  withBottomFeature = false,
  stockShape: 'round' | 'square' = 'round',
): Project {
  const base = newProject()
  const stock = stockShape === 'square' ? squareStock(12, 30, 'x') : roundStock(12, 30, 'x')
  const meta = { ...base.meta, projectType: 'rotary' as const }
  const around = defaultSetupForFace('around', { stock, meta })
  const project: Project = {
    ...base,
    meta,
    stock,
    setups: [...base.setups, around],
    activeSetupId: face === 'around'
      ? around.id
      : face === 'bottom'
        ? provisionalSetupId('bottom')
        : base.activeSetupId,
  }
  if (!withBottomFeature) return project

  const definition: FeatureDefinition = {
    id: 'def-bottom-pocket',
    kind: 'rect',
    profile: rectProfile(1, 1, 3, 2),
    dimensions: [],
    operation: 'subtract',
  }
  const instance: FeatureInstance = {
    id: 'bottom-pocket',
    name: 'Bottom pocket',
    definitionId: definition.id,
    transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
    constraints: [],
    z_top: 0.25,
    z_bottom: 0,
    authoringFace: 'bottom',
    folderId: null,
    visible: true,
    locked: false,
  }
  return {
    ...project,
    featureDefinitions: { ...project.featureDefinitions, [definition.id]: definition },
    features: [instance],
    featureTree: [{ type: 'feature', featureId: instance.id }],
  }
}

/**
 * One model row on the project: a **canned** Turn/Polygon when `canned` is
 * given, an imported mesh otherwise.
 *
 * A canned model is stored authored on Top — the face the persisted-model
 * loader accepts — but it is a solid about the bar, not a face shape, so the
 * authoring face says nothing about where its row belongs (issue #1112 rt3-a,
 * item 27). `authoringFace` is a parameter so the rule is pinned against the
 * stored default and against a row that names Around.
 */
function withModelRow(
  project: Project,
  options: { canned: boolean; authoringFace: 'top' | 'around' | 'bottom' },
): Project {
  const definition: FeatureDefinition = {
    id: 'def-model',
    kind: 'stl',
    profile: rectProfile(0, 0, 4, 4),
    dimensions: [],
    operation: 'model',
    stl: null,
    ...(options.canned ? { canned: { kind: 'polygon' as const, params: {} } } : {}),
  }
  const instance: FeatureInstance = {
    id: 'model',
    name: options.canned ? 'Hex' : 'Model',
    definitionId: definition.id,
    transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
    constraints: [],
    z_top: 4,
    z_bottom: 0,
    authoringFace: options.authoringFace,
    folderId: null,
    visible: true,
    locked: false,
  }
  return {
    ...project,
    featureDefinitions: { ...project.featureDefinitions, [definition.id]: definition },
    features: [instance],
    featureTree: [{ type: 'feature', featureId: instance.id }],
  }
}

/** The markup of one face layer's group, or empty when that layer is not drawn. */
function faceGroupMarkup(html: string, face: 'top' | 'bottom' | 'around'): string {
  const start = html.indexOf(`data-face="${face}"`)
  if (start === -1) return ''
  const next = html.indexOf('data-face="', start + 1)
  return next === -1 ? html.slice(start) : html.slice(start, next)
}

/** Render `element` as the browser would, and return its markup. */
async function render(element: ReactElement): Promise<string> {
  const { createRoot } = await import('react-dom/client')
  const { flushSync } = await import('react-dom')
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  flushSync(() => root.render(element))
  const html = host.innerHTML
  flushSync(() => root.unmount())
  host.remove()
  return html
}

async function renderTree(project: Project): Promise<string> {
  useProjectStore.setState({ project })
  return render(createElement(I18nProvider, null, createElement(FeatureTree)))
}

// An empty Bottom visited from the menu, then Around made current: both faces
// are in use because Around is, but Bottom has nothing and is not current.
{
  const html = await renderTree(projectOn('around'))
  assert(html.includes('data-face-layer="around"'), 'the current Around section is shown')
  assert(html.includes(enMessages['featureTree.face.empty']), 'the current empty Around section says so')
  assert(!html.includes('data-face-layer="bottom"'), 'the empty Bottom section is hidden while Around is current')
  assert(!html.includes('data-face-layer="top"'), 'the empty Top section is hidden while Around is current')
}

// The face being worked on keeps its section even when empty: it is where the
// next feature goes.
{
  const html = await renderTree(projectOn('bottom'))
  assert(html.includes('data-face-layer="bottom"'), 'the current empty Bottom section is shown')
  assert(html.includes(enMessages['featureTree.face.empty']), 'the current empty Bottom section says it is empty')
}

// Content keeps a face's section listed while another face is current.
{
  const html = await renderTree(projectOn('around', true))
  assert(html.includes('data-face-layer="bottom"'), 'a Bottom section with content stays while Around is current')
  assert(html.includes('data-face-state="ghost"'), 'that section is the ghost heading of the other face')
}

// Search reveals hidden folder contents in place without making a ghost editable
// or saving a change to the folder, including when two instances share a name.
{
  const project = projectOn('around', true)
  const feature = { ...project.features[0], folderId: 'bolts', visible: false, locked: true }
  project.features = [feature, { ...feature, id: 'second' }, { ...feature, id: 'slot', name: 'Slot' }]
  project.featureFolders = [{ id: 'bolts', name: 'Bolts', collapsed: true, section: 'features' }]
  project.featureTree = [{ type: 'folder', folderId: 'bolts' }]
  useProjectStore.setState({ project })
  const { createRoot } = await import('react-dom/client')
  const { flushSync } = await import('react-dom')
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  flushSync(() => root.render(createElement(I18nProvider, null, createElement(FeatureTree))))
  const toggle = host.querySelector<HTMLButtonElement>('[data-filter-toggle="features"]')
  assert(toggle && !host.querySelector('.tree-row--feature'), 'the folded ghost folder starts closed')
  flushSync(() => toggle.click())
  const input = host.querySelector<HTMLInputElement>('[data-live-filter="features"] input')
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
  assert(input && setValue, 'the Features filter opened')
  setValue.call(input, 'POCKET bottom')
  flushSync(() => input.dispatchEvent(new window.Event('input', { bubbles: true })))
  assert(!host.querySelector('[data-face-layer="around"]'), 'search hides even the active face without matches')
  const bottom = host.querySelector('[data-face="bottom"]')
  assert(bottom && bottom.querySelector('.tree-row--folder')?.textContent?.includes('Bolts'), 'matches retain their folder and face')
  const rows = bottom.querySelectorAll('.tree-row--feature')
  assert(rows.length === 2 && [...rows].every(row =>
    row.getAttribute('data-ghost') === 'true' && row.textContent?.includes('Bottom pocket')),
    'both matching instances remain ghosts and the nonmatching sibling is hidden')
  flushSync(() => toggle.click())
  assert(!host.querySelector('.tree-row--feature') && host.querySelector('[data-face-layer="around"]'),
    'closing the search restores the previous folds and active face')
  assert(useProjectStore.getState().project === project && project.featureFolders[0].collapsed,
    'the search never writes the stored folder')
  flushSync(() => root.unmount())
  host.remove()
}

// ── An imported model is listed once, in the layer being worked on (#1112 I) ──

/**
 * An imported model is not tied to a face: it is a normal, selectable row on
 * every face, and it appears once — in the current face's layer — rather than
 * under its authoring face and the current one. Mutations checked one at a
 * time: listing it only under its authoring face → the Around/Bottom counts
 * fail; listing it under both → the count of 2 fails.
 */
for (const face of ['top', 'bottom', 'around'] as const) {
  const html = await renderTree(withModelRow(projectOn(face), { canned: false, authoringFace: 'top' }))
  const rows = html.match(/data-feature-id="model"/g) ?? []
  assert(rows.length === 1, `imported model on ${face}: the row is listed once (${rows.length})`)
  assert(html.includes(`data-face-layer="${face}"`), `imported model on ${face}: its layer is the current one`)
  assert(faceGroupMarkup(html, face).includes('data-feature-id="model"'), `imported model on ${face}: the row is in that layer`)
}

// A through subtract is a normal, selectable row on the inactive flat face:
// it is not a ghost, because it can be a target from there too. A blind cut on
// the same face keeps its ghost row.
{
  const project = projectOn('top')
  const thickness = project.stock.thickness
  const definition: FeatureDefinition = {
    id: 'def-through',
    kind: 'rect',
    profile: rectProfile(1, 1, 3, 2),
    dimensions: [],
    operation: 'subtract',
  }
  const through: FeatureInstance = {
    id: 'through',
    name: 'Through',
    definitionId: definition.id,
    transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
    constraints: [],
    z_top: thickness,
    z_bottom: 0,
    authoringFace: 'top',
    folderId: null,
    visible: true,
    locked: false,
  }
  const blind: FeatureInstance = { ...through, id: 'blind', name: 'Blind', z_bottom: thickness / 2 }
  const html = await renderTree({
    ...project,
    features: [through, blind],
    featureTree: [{ type: 'feature', featureId: 'through' }, { type: 'feature', featureId: 'blind' }],
    featureDefinitions: { [definition.id]: definition },
    activeSetupId: provisionalSetupId('bottom'),
  })
  const rowTag = (markup: string, id: string): string => {
    const at = markup.indexOf(`data-feature-id="${id}"`)
    return markup.slice(markup.lastIndexOf('<div', at), markup.indexOf('>', at))
  }
  assert(html.includes('data-feature-id="through"'), 'the through feature is listed on Bottom')
  assert(!rowTag(html, 'through').includes('data-ghost="true"'), 'and it is not a ghost row')
  assert(rowTag(html, 'blind').includes('data-ghost="true"'), 'the blind cut on the other face is a ghost row')
}

// ── A canned Turn/Polygon is listed once, in the Around section (#1112 rt3-a, item 27) ──

// The rule the tree applies, on its own: a canned shape is a bar model only
// when it is a model — an imported mesh (no canned parameters) and a canned
// flat shape (a slot, an ngon) stay face geometry and keep their own layer.
{
  const project = projectOn('top')
  const canned = (kind: string, operation: 'model' | 'subtract') => (
    { kind: 'stl', canned: { kind, params: {} }, operation } as const
  )
  assert(isBarModelFeature(project, canned('turn', 'model')) === true, 'a canned Turn is a bar model')
  assert(isBarModelFeature(project, canned('polygon', 'model')) === true, 'a canned Polygon is a bar model')
  assert(isBarModelFeature(project, { kind: 'stl', operation: 'model' }) === false, 'an imported mesh is not a bar model')
  assert(isBarModelFeature(project, canned('turn', 'subtract')) === false, 'a canned shape that cuts a face is not a bar model')
  assert(isBarModelFeature(project, { kind: 'composite', operation: 'model' }) === false, 'a sheet feature is not a bar model')
}

/**
 * A canned model is a solid about the bar, not a shape on a face: its row
 * belongs to the Around section whichever face is being worked on, and
 * whichever face it was created from. Frank's sequence — the model listed under
 * every face on #1123, right on #1125, wrong again here — is exactly what
 * "listed in the current layer" produces: the row follows the workspace, so it
 * reads as a row under every face. Mutations checked one at a time: leaving the
 * model in the current layer (the bug) → the Top and Bottom assertions fail;
 * listing it in its authoring face *and* Around → both rows count 2; dropping
 * the Around layer when a model exists → no layer holds the row.
 */
for (const stockShape of ['round', 'square'] as const) {
  for (const face of ['top', 'bottom', 'around'] as const) {
    for (const authoringFace of ['top', 'around', 'bottom'] as const) {
      const label = `${stockShape} bar, workspace ${face}, created on ${authoringFace}`
      const html = await renderTree(withModelRow(projectOn(face, false, stockShape), { canned: true, authoringFace }))
      const rows = html.match(/data-feature-id="model"/g) ?? []
      assert(rows.length === 1, `${label}: the model row is listed once (${rows.length})`)
      assert(
        faceGroupMarkup(html, 'around').includes('data-feature-id="model"'),
        `${label}: the row is in the Around section`,
      )
      for (const other of ['top', 'bottom'] as const) {
        assert(
          !faceGroupMarkup(html, other).includes('data-feature-id="model"'),
          `${label}: the row is not in the ${other} section`,
        )
      }
    }
  }
}

// The row keeps the actions a selectable row has while another face is worked
// on: the dashed side view on Top or Bottom is clicked to select it, and the
// selection lands on this one row (issue #1112 rt3-a, items 19 and 27).
{
  const html = await renderTree(withModelRow(projectOn('top'), { canned: true, authoringFace: 'top' }))
  const rowTag = (() => {
    const at = html.indexOf('data-feature-id="model"')
    return html.slice(html.lastIndexOf('<div', at), html.indexOf('>', at))
  })()
  assert(!rowTag.includes('data-ghost="true"'), 'the Around row of a bar model is a normal row on Top, not a ghost')
  assert(html.includes('data-face-layer="around"'), 'the Around section exists on Top because the model lives there')
  assert(html.includes('data-face-state="ghost"'), 'and its heading is the way to that face')
}

console.log('face section visibility tests passed')
