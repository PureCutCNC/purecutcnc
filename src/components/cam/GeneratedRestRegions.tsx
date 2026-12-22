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
import { Select } from '../Select'
import { DisclosureSection } from '../common/DisclosureSection'
import type { GeneratedRestRegion } from '../../engine/toolpaths/types'
import { formatLength, type Units } from '../../utils/units'
import { camT } from './camI18n'

function regionPreviewShape(region: GeneratedRestRegion) {
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  const path = region.loops.map((loop) => {
    const commands = loop.map(({ x, y }, index) => {
      minX = Math.min(minX, x)
      maxX = Math.max(maxX, x)
      minY = Math.min(minY, y)
      maxY = Math.max(maxY, y)
      return (index === 0 ? 'M' : 'L') + x + ' ' + y
    })
    return commands.join(' ') + ' Z'
  }).join(' ')
  const width = maxX - minX
  const height = maxY - minY
  return width > 0 && height > 0 ? { path, viewBox: [minX, minY, width, height].join(' ') } : null
}

function RegionPreview({ region }: { region: GeneratedRestRegion }) {
  const shape = regionPreviewShape(region)
  if (!shape) return null
  return (
    <svg
      aria-hidden="true"
      width="100%"
      height="96"
      viewBox={shape.viewBox}
    >
      <path d={shape.path} fill="currentColor" fillOpacity="0.55" fillRule="evenodd" />
    </svg>
  )
}

export function GeneratedRestRegions({ regions, units }: { regions: GeneratedRestRegion[]; units: Units }) {
  const [selectedDepth, setSelectedDepth] = useState<number>()
  const previewable = regions.filter((region) => regionPreviewShape(region) !== null)
  const selected = previewable.find((region) => region.z === selectedDepth) ?? previewable[0]
  return (
    <DisclosureSection title={camT('cam.restOp.generatedRegions')} storageKey="cam-op-generated-regions">
      {selected ? (
        <>
          <label className="properties-field">
            <span>Z</span>
            <Select
              value={String(selected.z)}
              options={previewable.map(({ z }) => ({ value: String(z), label: formatLength(z, units) }))}
              onChange={(z) => setSelectedDepth(Number(z))}
            />
          </label>
          <RegionPreview region={selected} />
        </>
      ) : <div className="cam-field-note">{camT('cam.restOp.noRegions')}</div>}
    </DisclosureSection>
  )
}
