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

import { useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react'
import {
  LINEAR_HEIGHT_CURVE, addCurvePoint, heightCurveFunction, isLinearHeightCurve, moveCurvePoint, removeCurvePoint, type HeightCurve,
} from '../../import/heightImage/heightCurve'
import { useI18n } from '../../i18n/i18nContext'

interface HeightCurveEditorProps {
  curve: HeightCurve
  /** Bar heights, 0 to 1, darkest level first. */
  histogram: readonly number[]
  onChange: (curve: HeightCurve) => void
}

const SIZE = 200
const PAD = 10
const SPAN = SIZE - PAD * 2
/** How near a press must be to grab a point: a fingertip, not a pixel. */
const GRAB_RADIUS = 14
const CURVE_STEPS = 120

const toX = (level: number): number => PAD + level * SPAN
const toY = (height: number): number => SIZE - PAD - height * SPAN
const percent = (value: number): number => Math.round(value * 1000) / 10

/**
 * Grey level (left to right) against height (bottom to top), over the
 * picture's histogram (issue #1508). Press to add or grab a point; the number
 * fields and arrow keys do the same without a pointer.
 */
export function HeightCurveEditor({ curve, histogram, onChange }: HeightCurveEditorProps) {
  const { t } = useI18n()
  const [selected, setSelected] = useState(0)
  const dragging = useRef<number | null>(null)
  const index = Math.min(selected, curve.length - 1)
  const isEnd = index === 0 || index === curve.length - 1

  function pointAt(event: MouseEvent<SVGSVGElement>): { x: number; y: number } {
    const box = event.currentTarget.getBoundingClientRect()
    return { x: ((event.clientX - box.left) / box.width) * SIZE, y: ((event.clientY - box.top) / box.height) * SIZE }
  }

  /** The curve point under a press, or -1. */
  function grabAt(x: number, y: number): number {
    let grabbed = -1
    let nearest = GRAB_RADIUS
    curve.forEach(([level, height], i) => {
      const distance = Math.hypot(toX(level) - x, toY(height) - y)
      if (distance <= nearest) {
        nearest = distance
        grabbed = i
      }
    })
    return grabbed
  }

  function handlePointerDown(event: PointerEvent<SVGSVGElement>) {
    if (event.button !== 0) return
    const { x, y } = pointAt(event)
    let grabbed = grabAt(x, y)
    if (grabbed < 0) {
      const added = addCurvePoint(curve, (x - PAD) / SPAN, (SIZE - PAD - y) / SPAN)
      if (!added) return
      grabbed = added.index
      onChange(added.curve)
    }
    dragging.current = grabbed
    setSelected(grabbed)
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  function handlePointerMove(event: PointerEvent<SVGSVGElement>) {
    if (dragging.current === null || dragging.current >= curve.length) return
    const { x, y } = pointAt(event)
    onChange(moveCurvePoint(curve, dragging.current, (x - PAD) / SPAN, (SIZE - PAD - y) / SPAN))
  }

  /** Leaves the point focused, so the arrow keys and Delete go on from the pointer. */
  function endDrag(event: PointerEvent<SVGSVGElement>) {
    if (dragging.current !== null) event.currentTarget.querySelectorAll('circle')[dragging.current]?.focus()
    dragging.current = null
  }

  /** On the graph, not the point: it holds the pointer, so it receives the event. */
  function handleDoubleClick(event: MouseEvent<SVGSVGElement>) {
    const { x, y } = pointAt(event)
    const at = grabAt(x, y)
    if (at >= 0) remove(at)
  }

  function remove(at: number) {
    dragging.current = null
    onChange(removeCurvePoint(curve, at))
    setSelected(Math.max(0, at - 1))
  }

  function handleKeyDown(event: KeyboardEvent<SVGCircleElement>, at: number) {
    const step = event.shiftKey ? 0.1 : 0.01
    const [level, height] = curve[at]
    if (event.key === 'ArrowLeft') onChange(moveCurvePoint(curve, at, level - step, height))
    else if (event.key === 'ArrowRight') onChange(moveCurvePoint(curve, at, level + step, height))
    else if (event.key === 'ArrowUp') onChange(moveCurvePoint(curve, at, level, height + step))
    else if (event.key === 'ArrowDown') onChange(moveCurvePoint(curve, at, level, height - step))
    else if (event.key === 'Delete' || event.key === 'Backspace') remove(at)
    else return
    // These keys nudge and delete features elsewhere in the app.
    event.preventDefault()
    event.stopPropagation()
  }

  function field(label: string, value: number, testId: string, commit: (next: number) => void) {
    return (
      <label className="height-curve__field">
        <span>{label}</span>
        <input
          key={`${index}:${value}`}
          type="number"
          min="0"
          max="100"
          step="1"
          defaultValue={percent(value)}
          data-testid={testId}
          onBlur={(event) => {
            const next = event.target.valueAsNumber
            if (Number.isFinite(next) && next !== percent(value)) commit(next / 100)
            // A clamped or refused entry goes back to what the curve holds.
            else event.target.value = String(percent(value))
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur()
          }}
        />
      </label>
    )
  }

  const evaluate = heightCurveFunction(curve)
  const line = Array.from({ length: CURVE_STEPS + 1 }, (_, i) => (
    `${toX(i / CURVE_STEPS).toFixed(2)},${toY(evaluate(i / CURVE_STEPS)).toFixed(2)}`
  )).join(' ')
  const bars = histogram.map((value, i) => {
    const width = SPAN / histogram.length
    // Square root, so a large dark background does not flatten everything else.
    const height = Math.sqrt(value) * SPAN
    return `M${toX(0) + i * width} ${toY(0)}v${-height}h${width}v${height}z`
  }).join('')

  return (
    <div className="height-curve">
      <div className="height-curve__title">{t('dialogs.relief.curve')}</div>
      <svg
        className="height-curve__graph"
        viewBox={`0 0 ${SIZE} ${SIZE}`}
        role="group"
        aria-label={t('dialogs.relief.curve')}
        data-testid="height-curve"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={handleDoubleClick}
      >
        <path className="height-curve__histogram" d={bars} />
        <path className="height-curve__grid" d={[0, 0.25, 0.5, 0.75, 1].map((v) => `M${toX(v)} ${toY(0)}V${toY(1)}M${toX(0)} ${toY(v)}H${toX(1)}`).join('')} />
        <polyline className="height-curve__line" points={line} />
        {curve.map(([level, height], i) => (
          <circle
            key={i}
            className={`height-curve__point${i === index ? ' height-curve__point--selected' : ''}`}
            cx={toX(level)}
            cy={toY(height)}
            r={5}
            tabIndex={0}
            role="slider"
            aria-label={t('dialogs.relief.point', { number: i + 1 })}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent(height)}
            aria-valuetext={t('dialogs.relief.pointValue', { level: percent(level), height: percent(height) })}
            onFocus={() => setSelected(i)}
            onKeyDown={(event) => handleKeyDown(event, i)}
          />
        ))}
      </svg>
      <div className="height-curve__fields">
        {field(t('dialogs.relief.level'), curve[index][0], 'height-curve-level', (next) => onChange(moveCurvePoint(curve, index, next, curve[index][1])))}
        {field(t('dialogs.relief.height'), curve[index][1], 'height-curve-height', (next) => onChange(moveCurvePoint(curve, index, curve[index][0], next)))}
      </div>
      <div className="height-curve__actions">
        <button className="btn-secondary" type="button" disabled={isEnd} onClick={() => remove(index)}>
          {t('dialogs.relief.removePoint')}
        </button>
        <button
          className="btn-secondary"
          type="button"
          disabled={isLinearHeightCurve(curve) && curve.length === 2}
          onClick={() => { onChange(LINEAR_HEIGHT_CURVE); setSelected(0) }}
        >
          {t('dialogs.relief.resetCurve')}
        </button>
      </div>
    </div>
  )
}
