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

import { taperedBallGeometry, taperedBallSection } from '../../taperedBallGeometry'
import type { Tool } from '../../types/project'
import { formatLength, parseLengthInput } from '../../utils/units'
import { camT } from './camI18n'

interface TaperedBallFieldsProps {
  tool: Tool
  onUpdate: (patch: Partial<Tool>) => void
}

function TaperedLengthInput({
  value,
  units,
  min,
  max,
  onCommit,
}: {
  value: number
  units: Tool['units']
  min?: number
  max?: number
  onCommit: (value: number) => void
}) {
  const displayValue = formatLength(value, units)

  function reset(element: HTMLInputElement) {
    element.value = displayValue
  }

  function commit(element: HTMLInputElement) {
    const next = parseLengthInput(element.value, units)
    if (next === null || !Number.isFinite(next)) {
      reset(element)
      return
    }
    if (min !== undefined && next < min) {
      reset(element)
      return
    }
    if (max !== undefined && next >= max) {
      reset(element)
      return
    }
    if (next !== value) {
      onCommit(next)
    } else {
      reset(element)
    }
  }

  return (
    <input
      key={`${value}:${units}`}
      type="text"
      inputMode="decimal"
      defaultValue={displayValue}
      spellCheck={false}
      onBlur={(event) => commit(event.currentTarget)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.currentTarget.blur()
          return
        }
        if (event.key === 'Escape') {
          reset(event.currentTarget)
          event.currentTarget.blur()
        }
      }}
    />
  )
}

function TaperedAngleInput({
  value,
  onCommit,
}: {
  value: number
  onCommit: (value: number) => void
}) {
  function reset(element: HTMLInputElement) {
    element.value = String(value)
  }

  function commit(element: HTMLInputElement) {
    const next = Number(element.value)
    if (!Number.isFinite(next) || next <= 0 || next >= 90) {
      reset(element)
      return
    }
    if (next !== value) {
      onCommit(next)
    } else {
      reset(element)
    }
  }

  return (
    <input
      key={value}
      type="text"
      inputMode="decimal"
      defaultValue={String(value)}
      spellCheck={false}
      onBlur={(event) => commit(event.currentTarget)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.currentTarget.blur()
          return
        }
        if (event.key === 'Escape') {
          reset(event.currentTarget)
          event.currentTarget.blur()
        }
      }}
    />
  )
}

function TaperedBallSection({ tool }: { tool: Tool }) {
  const profile = taperedBallGeometry(tool)
  if (!profile) return null
  const section = taperedBallSection(profile)
  const mirrored = section.slice(1).reverse().map(({ radius, height }) => ({ radius: -radius, height }))
  const points = [...mirrored, ...section]
    .map(({ radius, height }) => `${radius},${profile.cuttingLength - height}`)
    .join(' ')
  const padding = Math.max(profile.outerRadius, profile.cuttingLength) * 0.08
  return (
    <svg
      role="img"
      aria-label={camT('cam.tool.taperedBallSection')}
      viewBox={[
        -profile.outerRadius - padding,
        -padding,
        2 * (profile.outerRadius + padding),
        profile.cuttingLength + 2 * padding,
      ].join(' ')}
      width="100"
      height="65"
    >
      <polygon points={points} fill="none" stroke="currentColor" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

export function TaperedBallFields({ tool, onUpdate }: TaperedBallFieldsProps) {
  const profile = taperedBallGeometry(tool)
  const minCuttingLength = profile ? profile.tanHeight : 0.0001
  return (
    <div className="tapered-ball-fields">
      <label className="properties-field">
        <span>{camT('cam.tool.tipRadius')}</span>
        <TaperedLengthInput
          value={tool.tipRadius ?? 0}
          units={tool.units}
          min={0.0001}
          max={tool.diameter / 2}
          onCommit={(tipRadius) => onUpdate({ tipRadius })}
        />
      </label>
      <label className="properties-field">
        <span>{camT('cam.tool.taperAngle')}</span>
        <TaperedAngleInput
          value={tool.taperAngle ?? 5}
          onCommit={(taperAngle) => onUpdate({ taperAngle })}
        />
      </label>
      <label className="properties-field">
        <span>{camT('cam.tool.cuttingLength')}</span>
        <TaperedLengthInput
          value={tool.cuttingLength ?? 0}
          units={tool.units}
          min={minCuttingLength}
          onCommit={(cuttingLength) => onUpdate({ cuttingLength })}
        />
      </label>
      <div className="properties-field">
        <span>{camT('cam.tool.taperedBallSection')}</span>
        <TaperedBallSection tool={tool} />
      </div>
    </div>
  )
}
