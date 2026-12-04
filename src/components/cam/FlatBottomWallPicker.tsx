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

import type { Point } from '../../types/project'
import type { FlatBottomWallPreview } from '../../engine/toolpaths/types'
import { camT } from './camI18n'

function pathData(points: readonly Point[]): string {
  return points.map(({ x, y }, index) => `${index === 0 ? 'M' : 'L'}${x},${y}`).join(' ') + ' Z'
}

export function FlatBottomWallPicker({
  floor,
  walls,
  onToggle,
}: {
  floor: readonly Point[][]
  walls: readonly FlatBottomWallPreview[]
  onToggle: (wall: FlatBottomWallPreview) => void
}) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const wall of walls) {
    for (const { x, y } of wall.points) {
      minX = Math.min(minX, x)
      minY = Math.min(minY, y)
      maxX = Math.max(maxX, x)
      maxY = Math.max(maxY, y)
    }
  }
  const width = maxX - minX
  const height = maxY - minY
  const pad = Math.max(width, height) / 16

  return (
    <fieldset className="cam-flat-bottom-walls">
      <legend>{camT('cam.flatBottom.walls')}</legend>
      {Number.isFinite(pad) && pad > 0 ? (
        <svg className="cam-flat-bottom-preview" role="img" aria-label={camT('cam.flatBottom.preview')}
          viewBox={`${minX - pad} ${minY - pad} ${width + 2 * pad} ${height + 2 * pad}`}>
          {floor.length > 0 ? (
            <path d={floor.map(pathData).join(' ')} fill="currentColor" fillOpacity={0.18} fillRule="evenodd" />
          ) : null}
          {walls.map((wall) => (
            <path key={wall.id} d={pathData(wall.points)} fill="none" stroke="currentColor"
              opacity={wall.bevel ? 1 : 0.45} strokeDasharray={wall.bevel ? undefined : '3 3'}
              strokeWidth={wall.bevel ? 2.5 : 1.5} vectorEffect="non-scaling-stroke"
              onClick={wall.selectable ? () => onToggle(wall) : undefined} />
          ))}
        </svg>
      ) : null}
      <div className="cam-field-note">{camT('cam.flatBottom.previewLegend')}</div>
      {walls.filter((wall) => wall.selectable).map((wall, index) => (
        <label key={wall.id} className="properties-check">
          <input type="checkbox" checked={wall.bevel} onChange={() => onToggle(wall)} />
          <span>{camT('cam.flatBottom.wall', {
            index: index + 1,
            name: wall.name || camT('cam.flatBottom.outline'),
          })}</span>
        </label>
      ))}
    </fieldset>
  )
}
