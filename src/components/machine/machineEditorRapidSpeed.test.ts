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
 * The machine editor's rapid speed fields as rendered (issue #642): offered on
 * G-code and ShopBot machines, written when typed, removed when cleared, and
 * refused next to the field when the text is not a usable speed.
 *
 * Run with:
 *   NODE_OPTIONS=--no-experimental-global-navigator npx tsx src/components/machine/machineEditorRapidSpeed.test.ts
 */

import React from 'react'
import { parseHTML } from 'linkedom'

const { window, document } = parseHTML('<!doctype html><html><body></body></html>')
const globals = globalThis as unknown as Record<string, unknown>
globals.window = window
globals.document = document
globals.HTMLElement = window.HTMLElement
globals.Element = window.Element
globals.Node = window.Node
if (typeof globals.navigator === 'undefined') {
  globals.navigator = { language: 'en', languages: ['en'], userAgent: 'node', platform: '' }
}
// React decides once, when it first imports, whether an `input` event can drive
// `onChange` (`'oninput' in document`). linkedom's document has no `oninput`, so
// without this every controlled field would fall back to the legacy change path
// and take no edits at all.
if (!('oninput' in (document as unknown as object))) {
  Object.defineProperty(document, 'oninput', { value: null, writable: true, configurable: true })
}
globals.React = React

const { bundledMachines } = await import('../../machine/registry')
const { validateDef } = await import('./machineDefinitionForm')
const { createRoot } = await import('react-dom/client')
const { I18nProvider } = await import('../../i18n/I18nProvider')
const { MachineDefinitionEditorDialog } = await import('./MachineDefinitionEditorDialog')

type Definition = NonNullable<ReturnType<typeof validateDef>['ok']>

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20))
}

const dom = window as unknown as {
  Event: new (type: string, init?: { bubbles?: boolean }) => object
}

function machine(id: string, speeds: Partial<Definition['motion']> = {}): Definition {
  const bundled = bundledMachines().find((entry) => entry.id === id)
  assert(bundled, `${id} is bundled`)
  const definition = validateDef({ ...bundled, motion: { ...bundled.motion, ...speeds } }).ok
  assert(definition, `${id} validates`)
  return definition
}

function field(axis: 'xy' | 'z'): HTMLInputElement {
  const input = document.body.querySelector(`[data-testid="machine-rapid-speed-${axis}"]`)
  assert(input, `the editor offers the ${axis} rapid speed`)
  return input as unknown as HTMLInputElement
}

function saveButton(): HTMLButtonElement {
  const button = Array.from(document.body.querySelectorAll('button'))
    .find((candidate) => (candidate.textContent ?? '').trim() === 'Save')
  assert(button, 'the editor has a Save button')
  return button as unknown as HTMLButtonElement
}

async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set
  assert(setter, 'linkedom has an input value setter')
  setter.call(input, value)
  input.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event)
  await flush()
}

async function withEditor(definition: Definition, body: (saved: () => Definition | null) => Promise<void>): Promise<void> {
  let written: Definition | null = null
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  root.render(React.createElement(I18nProvider, null, React.createElement(MachineDefinitionEditorDialog, {
    definition,
    onSave: (saved: Definition) => { written = saved },
    onClose: () => {},
  })))
  await flush()
  try {
    await body(() => written)
  } finally {
    root.unmount()
    host.remove()
  }
}

for (const id of ['grbl', 'shopbot']) {
  await withEditor(machine(id), async (saved) => {
    assert(field('xy').value === '' && field('z').value === '', `${id}: unset speeds are blank`)
    assert(field('xy').getAttribute('placeholder') === '3000', `${id}: the XY default is shown`)
    assert(field('z').getAttribute('placeholder') === '1000', `${id}: the Z default is shown`)
    assert(saveButton().disabled, `${id}: an untouched machine has nothing to save`)

    await typeInto(field('z'), '-5')
    assert(saveButton().disabled, `${id}: a negative speed cannot be saved`)
    const alerts = Array.from(document.body.querySelectorAll('[role="alert"]')).map((node) => node.textContent ?? '')
    assert(alerts.length === 1 && alerts[0] === 'Rapid speed Z (mm/min): enter a number above 0, or leave it blank.', `${id}: the error names the field in plain words (${alerts.join(' | ')})`)

    await typeInto(field('z'), '800')
    await typeInto(field('xy'), '5000')
    assert(!saveButton().disabled, `${id}: usable speeds can be saved`)
    saveButton().click()
    await flush()
    const motion = saved()?.motion
    assert(motion?.rapidSpeedXY === 5000 && motion.rapidSpeedZ === 800, `${id}: both speeds are saved (${JSON.stringify(motion)})`)
  })
}

await withEditor(machine('grbl', { rapidSpeedXY: 5000, rapidSpeedZ: 800 }), async (saved) => {
  assert(field('xy').value === '5000' && field('z').value === '800', 'stated speeds are shown')
  await typeInto(field('xy'), '')
  saveButton().click()
  await flush()
  const motion = saved()?.motion
  assert(motion && !('rapidSpeedXY' in motion) && motion.rapidSpeedZ === 800, `clearing one speed drops only it (${JSON.stringify(motion)})`)
})

console.log('machine editor rapid speed tests passed')
