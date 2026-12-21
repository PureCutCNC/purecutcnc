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
 * Backdrop image check on load (issue #1467): only `data:image/<type>;base64,`
 * data survives, and the user is told when a backdrop is dropped.
 *
 * Run with: npx tsx src/store/backdropLoad.test.ts
 */

import { newProject, type BackdropImage, type Project } from '../types/project'
import { translate } from '../i18n/store'
import { useProjectStore } from './projectStore'
import { isImageDataUrl } from './slices/backdropSlice'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

const store = () => useProjectStore.getState()
const REMOVED = translate('featureTree.properties.backdrop.removedOnLoad')

function projectWithImage(imageDataUrl: unknown): Project {
  const backdrop = {
    name: 'Trace',
    mimeType: 'image/png',
    imageDataUrl,
    intrinsicWidth: 100,
    intrinsicHeight: 50,
    center: { x: 10, y: 10 },
    width: 20,
    height: 10,
    orientationAngle: 90,
    opacity: 0.5,
    visible: true,
  } as BackdropImage
  return { ...newProject('Backdrop', 'mm'), backdrop }
}

function open(imageDataUrl: unknown): void {
  store().openProjectFromText(JSON.stringify(projectWithImage(imageDataUrl)), null)
}

const VALID = [
  'data:image/png;base64,iVBORw0KGgo=',
  'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
  'data:image/svg+xml;base64,PHN2Zy8+',
  'data:image/vnd.microsoft.icon;base64,AAABAAEA',
]
for (const image of VALID) {
  open(image)
  assert(store().project.backdrop?.imageDataUrl === image, `kept unchanged: ${image}`)
  assert(store().loadWarning === null, `no message: ${image}`)
}

const INVALID: unknown[] = [
  'data:image/png;base64,AAAA" data-marker="1',
  'data:image/png;base64,AAAA<b>marker</b>',
  'data:image/png" data-marker="1;base64,AAAA',
  'data:image/png;base64,AA==AA',
  'data:image/png;base64,AAAA\n',
  'data:image/png;base64,',
  'data:image/png,AAAA',
  'data:text/html;base64,AAAA',
  'https://example.com/a.png',
  42,
  ['data:image/png;base64,AAAA'],
  { marker: true },
]
for (const image of INVALID) {
  const label = JSON.stringify(image)
  open(image)
  assert(store().project.meta.name === 'Backdrop', `the project still opens: ${label}`)
  assert(store().project.backdrop === null, `the backdrop is removed: ${label}`)
  assert(store().loadWarning === REMOVED, `the user is told: ${label}`)
}

// A project without a backdrop is not reported as having lost one.
open(undefined)
assert(store().loadWarning === null, 'a missing image is not reported')
store().openProjectFromText(JSON.stringify(newProject('Plain', 'mm')), null)
assert(store().loadWarning === null, 'no backdrop, no message')

// loadProject, the other load path, reports it too and keeps the caller's text.
store().loadProject(projectWithImage(INVALID[0]), { loadWarning: 'Imported.' })
assert(store().project.backdrop === null, 'loadProject removes the backdrop')
assert(store().loadWarning === `Imported.\n\n${REMOVED}`, 'loadProject joins both messages')

// A large image is ordinary and must neither overflow the regex engine nor be rejected.
const large = `data:image/png;base64,${'Ab3/'.repeat(8 * 1024 * 1024)}`
assert(isImageDataUrl(large), 'a 32 MB image is accepted')
assert(!isImageDataUrl(`${large}"`), 'one bad character at the end of a 32 MB image is found')

// Edits keep a valid image; an edit that supplies a bad one is still checked.
open(VALID[0])
store().updateBackdrop({ opacity: 0.25 })
assert(store().project.backdrop?.opacity === 0.25, 'opacity edit applies')
assert(store().project.backdrop?.imageDataUrl === VALID[0], 'opacity edit keeps the image')
store().updateBackdrop({ imageDataUrl: 'https://example.com/a.png' })
assert(store().project.backdrop === null, 'an edit cannot store an unchecked image')

console.log('backdropLoad.test.ts: all assertions passed')
