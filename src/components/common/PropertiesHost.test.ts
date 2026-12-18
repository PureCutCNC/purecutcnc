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

import * as React from 'react'
import { parseHTML } from 'linkedom'
import { PropertiesHost } from './PropertiesHost'
import { PropertiesExpandedContext } from './propertiesExpandedContext'
import { scrollMore } from './scrollEdges'

const { window, document } = parseHTML('<!doctype html><html><body></body></html>')
Object.assign(globalThis, { window, document, React, HTMLElement: window.HTMLElement, Node: window.Node })
// Node 20 (CI) has no global navigator; react-dom reads it on load.
const globals = globalThis as { navigator?: unknown }
if (typeof globals.navigator === 'undefined') {
  globals.navigator = { language: 'en', languages: ['en'], userAgent: 'node', platform: '' }
}
Object.defineProperty(window, 'innerWidth', { value: 1024 })
Object.defineProperty(window, 'matchMedia', { value: () => ({
  matches: true,
  addEventListener() {},
  removeEventListener() {},
}) })
const { createRoot } = await import('react-dom/client')
const { flushSync } = await import('react-dom')

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function Draft() {
  const expanded = React.useContext(PropertiesExpandedContext)
  return React.createElement('input', { defaultValue: '10', 'data-expanded': String(expanded) })
}

const dock = document.createElement('div')
document.body.appendChild(dock)
const root = createRoot(dock)
function show(expanded: boolean) {
  flushSync(() => root.render(React.createElement(React.StrictMode, null,
    React.createElement(PropertiesHost, {
      title: 'Stock', closeLabel: 'Close', scrollUpLabel: 'Up', scrollDownLabel: 'Down', expanded, onClose: () => {},
      children: React.createElement(Draft),
    }),
  )))
}

show(false)
const original = dock.querySelector('input')
assert(original, 'dock initially owns a field')
original.value = '-.'
show(true)
const dialog = document.querySelector('[role="dialog"]')
assert(dialog && !dock.contains(dialog), 'the expanded dialog escapes the transformed tablet drawer')
assert(dialog.closest('[data-shell-mode]')?.getAttribute('data-shell-mode') === 'tablet', 'portal keeps tablet sizing')
assert(document.querySelectorAll('input').length === 1 && dialog.contains(original), 'the original input moves into the dialog')
assert(original.dataset.expanded === 'true' && original.value === '-.', 'expanded context changes without resetting a partial draft')
show(false)
assert(!document.querySelector('[role="dialog"]') && dock.contains(original), 'the original input returns before dialog removal')
assert(original.getAttribute('data-expanded') === 'false' && original.value === '-.', 're-docking preserves the draft')
show(true)
flushSync(() => root.unmount())
assert(!document.querySelector('[role="dialog"], input'), 'unmounting an expanded panel removes both dialog and field')
assert(scrollMore(0, 400, 400) === '', 'content that fits shows no button')
assert(scrollMore(0, 400, 900) === 'bottom', 'more content below shows the down button')
assert(scrollMore(200, 400, 900) === 'top bottom', 'mid-scroll shows both buttons')
assert(scrollMore(500, 400, 900) === 'top', 'the end of the content shows only the up button')
console.log('PropertiesHost tests passed')
