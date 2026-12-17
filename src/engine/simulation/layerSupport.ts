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

import type { ToolpathWarning } from '../toolpaths/warningCodes'
import type { Operation, Point, Project, Tab } from '../../types/project'
import { layerPieces } from '../toolpaths/layerProjection'
import { findOperationTool } from '../../toolPolicy'
import { bandFrame } from '../zBands'
import { localBandProject, translatePathZ } from '../toolpaths/bandFrame'
import { fromClipperPath, normalizeToolForProject, toClipperPath } from '../toolpaths/geometry'
import { offsetClipperPaths } from '../toolpaths/modelProtection'
import type { ToolpathResult } from '../toolpaths/types'
import { createSimulationGrid } from './grid'
import { replayItemsIntoGrid } from './replay'
import type { SimulationGrid, SimulationReplayItem } from './types'

export interface LayerCut { operation: Operation; toolpath: ToolpathResult }

// Rasterize a polygon by scanline, avoiding one point-in-mesh query per cell.
function mark(grid: SimulationGrid, points: Point[], labels: Int32Array, label: number) {
  const { rows, cols, cellSize, originX, originY } = grid
  const column = (x: number) => Math.max(0, Math.min(cols, Math.ceil((x - originX) / cellSize - 0.5)))
  for (let row = 0; row < rows; row++) {
    const y = originY + (row + 0.5) * cellSize
    const hits: number[] = []
    let a = points[points.length - 1]
    for (const b of points) {
      if ((a.y > y) !== (b.y > y)) hits.push(a.x + (b.x - a.x) * (y - a.y) / (b.y - a.y))
      a = b
    }
    hits.sort((a, b) => a - b)
    for (let i = 1; i < hits.length; i += 2) labels.fill(label, row * cols + column(hits[i - 1]), row * cols + column(hits[i]))
  }
}

export function layerVerificationArea(local: Project, grid: SimulationGrid, items: SimulationReplayItem[]) {
  const mask = new Int32Array(grid.topZ.length)
  for (const item of items) {
    const operation = local.operations.find(o => o.id === item.operationId)
    if (!operation) continue
    const pieces = layerPieces(local, [operation])
    if (!pieces.length) return null
    const allowance = Math.max(0, operation.stockToLeaveRadial)
    const paths = offsetClipperPaths(pieces.map(p => toClipperPath(p)), 2 * (item.toolRadius + allowance))
    for (const ring of paths) mark(grid, fromClipperPath(ring), mask, 1)
  }
  return mask
}

/** Only a continuous web to the stock perimeter counts. A neighbour has
 * to share a vertical interval, not just an XY edge. Do not flood *through*
 * another part to justify a tab between two detached pieces. */
export function connectedPieces(
  grid: SimulationGrid, bottom: Float32Array, pieces: Point[][], tabs: Tab[], original: Float32Array,
) {
  const { cols, rows, topZ, cellSize, originX, originY } = grid
  const labels = new Int32Array(topZ.length)
  pieces.forEach((p, i) => mark(grid, p, labels, i + 1))
  const queue = new Int32Array(topZ.length)
  const visited = new Uint8Array(topZ.length)
  const connected = new Set<number>()
  const liveTabs = new Set<string>()
  let count = 0
  for (let i = 0; i < topZ.length; i++) {
    if (labels[i] || topZ[i] <= bottom[i] + 1e-6) continue
    const x = i % cols
    if (x && x < cols - 1 && i >= cols && i < (rows - 1) * cols
      && original[i - 1] && original[i + 1] && original[i - cols] && original[i + cols]) continue
    visited[i] = 1
    queue[count++] = i
  }
  const visit = (i: number, j: number) => {
    if (visited[j]) return
    const low = Math.max(bottom[i], bottom[j])
    const high = Math.min(topZ[i], topZ[j])
    if (high <= low + 1e-6) return
    if (!labels[j]) {
      visited[j] = 1
      queue[count++] = j
      return
    }
    connected.add(labels[j] - 1)
    const x = originX + (i % cols + 0.5) * cellSize
    const y = originY + (Math.floor(i / cols) + 0.5) * cellSize
    for (const t of tabs) {
      if (t.visible && x >= t.x && x <= t.x + t.w && y >= t.y && y <= t.y + t.h
        && Math.min(high, t.z_top) > Math.max(low, t.z_bottom) + 1e-6) liveTabs.add(t.id)
    }
  }
  for (let n = 0; n < count; n++) {
    const i = queue[n]
    if (i % cols) visit(i, i - 1)
    if (i % cols < cols - 1) visit(i, i + 1)
    if (i >= cols) visit(i, i - cols)
    if (i + cols < topZ.length) visit(i, i + cols)
  }
  return { connected, liveTabs }
}

/** Replay in assembly XY. Each face has a decreasing height field measured
 * from its own table. Intersect the two after each operation to find the
 * first loss of support, including a release completed on the reverse. */
export function assessLayer(project: Project, index: number, cuts: LayerCut[]) {
  const setups = project.setups.filter(s => (s.band ?? 0) === index)
  const top = setups.find(s => !s.orientation.angleDeg) ?? (project.stock.shaped ? setups[0] : undefined)
  if (!top || (!project.bands && !project.stock.shaped)) return null
  const order = new Map(project.operations.map((op, i) => [op.id, i]))
  const ordered = setups.flatMap(s => cuts.filter(c => c.operation.setupId === s.id)
    .sort((a, b) => (order.get(a.operation.id) ?? Infinity) - (order.get(b.operation.id) ?? Infinity)))
  if (!ordered.length) return null
  const { low, height, tabs } = bandFrame(project, top)
  const local = project.bands ? localBandProject(project, top, { ...project, tabs }) : project
  const pieces = layerPieces(local, ordered.map(c => c.operation))
  if (!pieces.length) return null
  const grid = createSimulationGrid(local, { targetLongAxisCells: 512 })
  const original = grid.topZ.slice()
  const reverse = { ...grid, topZ: original.slice() }
  const bottom = grid.bottomZ?.slice() ?? new Float32Array(original.length)
  if (grid.originalBottomZ) {
    reverse.topZ = bottom.map((z,i) => original[i] ? height - z : 0)
    reverse.bottomZ = original.map(z => z ? height - z : 0)
  }
  const released = new Map<number, string>()
  let liveTabs = new Set<string>()
  for (const { operation, toolpath } of ordered) {
    const tool = findOperationTool(project, operation)
    if (!tool || !toolpath.moves.length) continue
    const flipped = setups.find(s => s.id === operation.setupId)!.orientation.angleDeg === 180
    const normalized = normalizeToolForProject(tool, project)
    const path = translatePathZ(toolpath, -low)
    const item = {
      operationId: operation.id, operationName: operation.name, toolRef: tool.id, toolType: tool.type,
      toolRadius: normalized.radius, vBitAngle: normalized.vBitAngle, bowlTray: normalized.bowlTray,
      toolpath: !flipped ? path : { ...path, moves: path.moves.map(m => ({
        ...m, from: { ...m.from, z: height - m.from.z }, to: { ...m.to, z: height - m.to.z },
      })) },
    }
    replayItemsIntoGrid(flipped ? reverse : grid, [item])
    if (flipped) for (let i = 0; i < bottom.length; i++) bottom[i] = height - reverse.topZ[i]
    const state = connectedPieces(grid, bottom, pieces, local.tabs, original)
    liveTabs = state.liveTabs
    pieces.forEach((_, i) => {
      if (!state.connected.has(i) && !released.has(i)) released.set(i, operation.id)
    })
  }
  return { pieces, released, liveTabs }
}

/** Verify and export report the same issues for the same cut sequence.
 * A severed tab belongs to the final result, a release to the first
 * operation that freed the piece. Neither changes the authored tabs. */
export function layerSupportWarnings(project: Project, index: number, cuts: LayerCut[]) {
  const warnings: { operationId?: string; warning: ToolpathWarning }[] = []
  const bands = project.bands
  const layer = bands?.layers[index] ?? (project.stock.shaped ? project.stock.sourceFeature : null)
  if (!layer) return warnings
  const support = assessLayer(project, index, cuts)
  if (!support) return warnings
  for (const [piece, operationId] of support.released) {
    const operation = cuts.find(c => c.operation.id === operationId)?.operation.name ?? operationId
    warnings.push({ operationId, warning: {
      code: 'layerReleased', params: { layer: layer.name, piece: piece + 1, operation },
    } })
  }
  for (const tab of bands?.layerTabs[index] ?? project.tabs) {
    if (tab.visible && !support.liveTabs.has(tab.id)) warnings.push({ warning: {
      code: 'layerTabLost', params: { layer: layer.name, tab: tab.name },
    } })
  }
  return warnings
}
