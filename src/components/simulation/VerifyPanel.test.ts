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

/// <reference types="node" />

/**
 * Linkedom render test for VerifyPanel's advice tier (tip rubbing, heavy cuts #1479) and collapsed 9-bin
 * Cutter contact disclosure (issue #1481).
 *
 * Run with: npx tsx src/components/simulation/VerifyPanel.test.ts
 */

import assert from 'node:assert/strict'
import * as React from 'react'
import { createElement, createRef } from 'react'
import { parseHTML } from 'linkedom'
import type { VerifyModel } from '../../app/verify/useVerifyModel'
import type { VerifyFinding } from '../../app/verify/verifyRun'
import { I18nProvider } from '../../i18n/I18nProvider'
import { newProject } from '../../types/project'
import { VerifyPanel, type VerifyKindColours } from './VerifyPanel'

const { window, document } = parseHTML('<!doctype html><html><body></body></html>')
const globals = globalThis as unknown as Record<string, unknown>
if (typeof globals.navigator === 'undefined') {
  globals.navigator = { language: 'en', languages: ['en'], userAgent: 'node', platform: '' }
}
Object.assign(globalThis, {
  React,
  window,
  document,
  HTMLElement: window.HTMLElement,
  SVGElement: window.SVGElement,
  Node: window.Node,
  Event: window.Event,
  MouseEvent: window.MouseEvent,
  MutationObserver: window.MutationObserver,
  requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 0 },
  cancelAnimationFrame: () => {},
})

const COLOURS: VerifyKindColours = {
  gouge: '#ff5a5a',
  intendedLeftover: '#5fb8ff',
  unintendedLeftover: '#ffb347',
  unverified: '#b07cff',
  missingCut: '#ff3df2',
  extraCut: '#ff3df2',
  extraRemoval: '#ff5a5a',
  exportedLeftover: '#ffb347',
  feed: '#ff3df2',
  tipRubbing: '#2dd4bf',
  heavyCut: '#f5e663',
}

async function run(): Promise<void> {
  const { createRoot } = await import('react-dom/client')
  const { flushSync } = await import('react-dom')
  const host = document.createElement('div')
  document.body.appendChild(host)
  const containerRef = createRef<HTMLElement>()
  const toolbarRef = createRef<HTMLElement>()
  const selectedCalls: VerifyFinding[] = []

  const tipFinding: VerifyFinding = {
    id: 'advice:tipRubbing:op-1',
    kind: 'tipRubbing',
    tier: 'advice',
    deadTipRatio: 0.62,
    operationId: 'op-1',
    size: 0.62,
    area: 120,
    at: { x: 10, y: 10, z: 2 },
    bounds: { minX: 5, minY: 5, maxX: 15, maxY: 15 },
    zRange: { min: 2, max: 2 },
  }

  const heavyFinding: VerifyFinding = {
    ...tipFinding, id: 'advice:heavyCut:op-1', kind: 'heavyCut', deadTipRatio: undefined, size: 5, depthLimit: 2, area: 12,
  }

  const project = newProject('Verify advice test', 'mm')
  const verify: VerifyModel = {
    active: true,
    setActive: () => {},
    comparison: 'modelInternal',
    setComparison: () => {},
    tolerance: null,
    setTolerance: () => {},
    status: 'done',
    progress: null,
    staleness: 'current',
    scope: { setupName: 'Top', uptoOperationName: 'Finish' },
    profileStockComparison: false,
    run: () => {},
    cancel: () => {},
    result: {
      request: {
        project,
        setupId: project.activeSetupId,
        comparison: 'modelInternal',
        uptoOperationId: 'op-1',
        detailCells: 160,
      },
      status: 'verified',
      reason: null,
      unattributed: [],
      display: null,
      operations: [{
        operationId: 'op-1',
        name: 'Finish',
        verdict: 'verified',
        reasons: [],
        deviationCount: 0,
        findings: [heavyFinding, tipFinding],
        heavyCutUnjudged: true,
        cutterContact: {
          latitudeBins: [62, 16, 9, 5, 3, 2, 1, 1, 1],
          taperFlankDistance: 12.5,
          totalCutDistance: 100,
          deadTipDistanceRatio: 0.62,
          downhillDistanceRatio: 0.25,
          climbDistanceRatio: 0.4,
          conventionalDistanceRatio: 0.5,
          contactSpreadIndex: 54,
        },
      }],
    },
  }

  const root = createRoot(host)
  try {
    flushSync(() => {
      root.render(createElement(
        I18nProvider,
        null,
        createElement(VerifyPanel, {
          verify,
          units: 'mm',
          setupName: 'Top',
          uptoOperationName: 'Finish',
          colours: COLOURS,
          selectedFindingId: null,
          onSelectFinding: (finding) => selectedCalls.push(finding),
          containerRef,
          toolbarRef,
          onClose: () => {},
        }),
      ))
    })

    const text = document.body.textContent ?? ''
    assert.ok(text.includes('After Finish: no deviations'), `expected clean summary, got: ${text}`)
    assert.ok(text.includes('Clear flat areas with a flat end mill'), 'expected flat-end-mill advice text')
    assert.ok(!/larger ball/i.test(text), 'advice wording must not suggest a larger ball')

    const opEl = document.body.querySelector('[data-verify-operation="op-1"]')
    assert.equal(opEl?.getAttribute('data-verify-verdict'), 'verified')

    const findingBtn = document.body.querySelector<HTMLButtonElement>('[data-verify-finding="tipRubbing"]')
    assert.ok(findingBtn, 'tipRubbing finding button rendered')
    assert.equal(findingBtn.getAttribute('data-verify-tier'), 'advice')
    flushSync(() => findingBtn.click())
    assert.equal(selectedCalls.length, 1)
    assert.equal(selectedCalls[0].id, tipFinding.id)

    const heavyBtn = document.body.querySelector<HTMLButtonElement>('[data-verify-finding="heavyCut"]')
    assert.ok(heavyBtn, 'heavyCut finding button rendered')
    assert.equal(heavyBtn.getAttribute('data-verify-tier'), 'advice')
    assert.ok(heavyBtn.textContent?.includes('5.000 mm deep in one pass, limit 2.000 mm'), 'depth and limit shown')
    assert.ok(heavyBtn.textContent?.includes('CAM panel order'), 'the order it assumes is stated')
    assert.ok(document.body.querySelector('[data-verify-heavy-cut-unjudged]')?.textContent?.includes('too coarse'), 'a coarse grid is stated')
    flushSync(() => heavyBtn.click())
    assert.equal(selectedCalls[1].id, heavyFinding.id)

    const toggle = document.body.querySelector<HTMLButtonElement>('.verify-contact__toggle')
    assert.ok(toggle, 'collapsed Cutter contact toggle rendered')
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    assert.equal(document.body.querySelectorAll('.verify-contact__bin-row').length, 0)

    flushSync(() => toggle.click())
    assert.equal(toggle.getAttribute('aria-expanded'), 'true')
    assert.equal(document.body.querySelectorAll('.verify-contact__bin-row').length, 9)
    assert.ok((document.body.textContent ?? '').includes('Taper flank'))
    console.log('VerifyPanel tests passed')
  } finally {
    flushSync(() => root.unmount())
    host.remove()
  }
}

await run()
