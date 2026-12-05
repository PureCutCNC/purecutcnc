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

import type { MouseEvent } from 'react'
import type { Point } from '../../types/project'
import type { FlatBottomWallPreview } from '../../engine/toolpaths/types'
import { camT } from './camI18n'

const HIT_RADIUS_PX = 12

function distanceSquaredToSegment(point: Point, start: Point, end: Point): number {
  const dx = end.x - start.x
  const dy = end.y - start.y
  const lengthSquared = dx * dx + dy * dy
  const offsetX = point.x - start.x
  const offsetY = point.y - start.y
  const fraction = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, (offsetX * dx + offsetY * dy) / lengthSquared))
  return (offsetX - fraction * dx) ** 2 + (offsetY - fraction * dy) ** 2
}

function pickWall(event: MouseEvent<SVGSVGElement>, walls: readonly FlatBottomWallPreview[]): FlatBottomWallPreview | undefined {
  const matrix = event.currentTarget.getScreenCTM()
  if (!matrix) return undefined
  const scale = Math.hypot(matrix.a, matrix.b)
  if (scale === 0) return undefined
  const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse())
  let nearest = (HIT_RADIUS_PX / scale) ** 2
  let picked: FlatBottomWallPreview | undefined
  for (const wall of walls) {
    if (!wall.selectable) continue
    for (let index = 0; index < wall.points.length; index += 1) {
      const distance = distanceSquaredToSegment(point, wall.points[index], wall.points[(index + 1) % wall.points.length])
      if (distance < nearest) {
        nearest = distance
        picked = wall
      }
    }
  }
  return picked
}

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
    <div className="cam-flat-bottom-walls">
      {Number.isFinite(pad) && pad > 0 ? (
        <svg className="cam-flat-bottom-preview" role="img" aria-label={camT('cam.flatBottom.preview')}
          onClick={(event) => {
            const wall = pickWall(event, walls)
            if (wall) onToggle(wall)
          }}
          viewBox={`${minX - pad} ${minY - pad} ${width + 2 * pad} ${height + 2 * pad}`}>
          {floor.length > 0 ? (
            <path d={floor.map(pathData).join(' ')} fill="currentColor" fillOpacity={0.18} fillRule="evenodd" />
          ) : null}
          {walls.map((wall) => (
            <path key={wall.id} d={pathData(wall.points)} fill="none" stroke="currentColor"
              opacity={wall.bevel ? 1 : 0.45} strokeDasharray={wall.bevel ? undefined : '3 3'}
              strokeWidth={wall.bevel ? 2.5 : 1.5} vectorEffect="non-scaling-stroke" />
          ))}
        </svg>
      ) : null}
      <div className="properties-hint">{camT('cam.flatBottom.previewLegend')}</div>
      {walls.filter((wall) => wall.selectable).map((wall, index) => (
        <label key={wall.id} className="properties-check">
          <input type="checkbox" checked={wall.bevel} onChange={() => onToggle(wall)} />
          <span>{camT('cam.flatBottom.wall', {
            index: index + 1,
            name: wall.name || camT('cam.flatBottom.outline'),
          })}</span>
        </label>
      ))}
    </div>
  )
}
