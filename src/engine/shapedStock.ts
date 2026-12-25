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

import { getProfileBounds, profileHasSelfIntersection, sampleProfilePoints } from '../types/project'
import type { FeatureInstance, Point, ShapedStock, SketchProfile, Stock } from '../types/project'

export type Alignment = Pick<ShapedStock, 'axis' | 'reverse' | 'offset' | 'align'>
export type ShapeError = 'closed' | 'intersection' | 'length' | 'gap' | 'layers' | 'source'

const eps = 1e-7

/** Even-odd intersections with a half-open scan line. */
function hits(ring: Point[], value: number, axis: 'x' | 'y') {
  const out: number[] = []
  const cross = axis === 'x' ? 'y' : 'x'
  let a = ring[ring.length - 1]
  for (const b of ring) {
    if ((a[axis] > value) !== (b[axis] > value)) {
      out.push(a[cross] + (b[cross] - a[cross]) * (value - a[axis]) / (b[axis] - a[axis]))
    }
    a = b
  }
  return out.sort((a, b) => a - b)
}

export function shapeFromProfiles(top: SketchProfile, side: SketchProfile, source: FeatureInstance,
  alignment: Alignment, splits: number[] = []): ShapeError | { shaped: ShapedStock; thickness: number } {
  for (const profile of [top, side]) {
    const points = sampleProfilePoints(profile)
    if (!profile.closed || points.length < 3 || points.some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y))) return 'closed'
    const area = points.reduce((sum,p,i) => {
      const q = points[(i + 1) % points.length]
      return sum + p.x*q.y - p.y*q.x
    }, 0)
    if (Math.abs(area) <= eps*eps) return 'intersection'
    if (profileHasSelfIntersection(profile)) return 'intersection'
  }
  const { axis, reverse, align } = alignment
  if (align !== undefined && align !== 'center' && align !== 'right') return 'source'
  if (!['x', 'y'].includes(axis) || typeof reverse !== 'boolean' || !Number.isFinite(alignment.offset)) return 'source'
  const t = getProfileBounds(top)
  const s = getProfileBounds(side)
  const start = axis === 'x' ? t.minX : t.minY
  const end = axis === 'x' ? t.maxX : t.maxY
  const spare = (s.maxX - s.minX) - (end - start)
  const offset = align === 'center' ? -spare / 2 : align === 'right' ? -spare : alignment.offset
  const thickness = s.maxY - s.minY
  if (![start, end, thickness, s.minX, s.maxX].every(Number.isFinite) || thickness <= eps ||
      end - start <= eps || spare < -eps || offset > eps || spare + offset < -eps) return 'length'
  if (splits.some(z => z >= thickness)) return 'layers'
  const section = sampleProfilePoints(side).map(p => ({
    x: start + offset + (reverse ? s.maxX - p.x : p.x - s.minX),
    y: s.maxY - p.y,
  }))
  // Between each pair of vertex events the crossing count is constant.
  const xs = [...new Set(section.map(p => p.x))].sort((a,b) => a-b)
  for (let i = 1; i < xs.length; i++) {
    if (xs[i] - xs[i - 1] > eps && hits(section, (xs[i] + xs[i - 1]) / 2, 'x').length !== 2) return 'gap'
  }
  return { shaped: { side: source, axis, reverse, offset, ...(align && { align }), section }, thickness }
}

/** Return the physical column for a point already inside the XY mask. */
export function shapedColumn(stock: Stock, along: number) {
  if (!stock.shaped) return { low: 0, high: stock.thickness }
  const ring = stock.shaped.section
  const z = hits(ring, along, 'x')
  if (!z.length) z.push(...hits(ring, along - eps, 'x'))
  const low = Math.max(0, z[0])
  const high = Math.min(stock.thickness, z[1])
  return high > low + eps ? { low, high } : null
}

export function columnAt(stock: Stock, point: Point) {
  const crossings = hits(sampleProfilePoints(stock.profile), point.y, 'y')
  if (crossings.filter(x => x > point.x).length % 2 === 0) return null
  return shapedColumn(stock, point[stock.shaped?.axis ?? 'x'])
}

/** Highest blank top within each grid cell, or `empty` where the cell holds no
 * blank. Every cell the blank touches counts, so a step or slope inside a cell
 * is never read lower than it is. */
export function shapedCellTops(stock: Stock, grid: { originX: number; originY: number; cellSize: number;
  width: number; height: number }, empty: number): Float32Array {
  const { originX, originY, cellSize, width, height } = grid
  const tops = new Float32Array(width * height).fill(empty)
  if (!stock.shaped) return tops
  const { section, axis } = stock.shaped
  const alongX = axis === 'x'
  const origin = alongX ? originX : originY
  const sliceTops = Array.from({ length: alongX ? width : height }, (_, i) => {
    const range = clippedRange(section, origin + i * cellSize - eps, origin + (i + 1) * cellSize + eps, 'x')
    return range ? Math.min(stock.thickness, range[1]) : empty
  })
  const plan = sampleProfilePoints(stock.profile)
  for (let row = 0; row < height; row++) {
    const y = originY + row * cellSize
    const spans: number[][] = []
    const inside = hits(plan, y + cellSize / 2, 'y')
    for (let i = 1; i < inside.length; i += 2) spans.push([inside[i-1], inside[i]])
    // The outline itself, for cells it crosses without covering their middle.
    for (let i = 0; i < plan.length; i++) {
      const span = clippedRange([plan[i], plan[(i + 1) % plan.length]], y - eps, y + cellSize + eps, 'y')
      if (span) spans.push(span)
    }
    for (const [a,b] of spans) {
      const first = Math.max(0, Math.floor((a - eps - originX) / cellSize))
      const last = Math.min(width - 1, Math.floor((b + eps - originX) / cellSize))
      for (let col = first; col <= last; col++) tops[row * width + col] = sliceTops[alongX ? col : row]
    }
  }
  return tops
}

/** Extent across `axis` of the ring's edges between two values along it. */
function clippedRange(ring: Point[], low: number, high: number, axis: 'x' | 'y'): number[] | null {
  const cross = axis === 'x' ? 'y' : 'x'
  let min = Infinity, max = -Infinity
  let a = ring[ring.length - 1]
  for (const b of ring) {
    const d = b[axis] - a[axis]
    if (Math.max(a[axis], b[axis]) >= low && Math.min(a[axis], b[axis]) <= high) {
      for (const end of [low, high]) {
        const t = d ? Math.max(0, Math.min(1, (end - a[axis]) / d)) : end === low ? 0 : 1
        const value = a[cross] + (b[cross] - a[cross]) * t
        min = Math.min(min, value)
        max = Math.max(max, value)
      }
    }
    a = b
  }
  return max >= min ? [min, max] : null
}

/** Keep ledges on either side of a horizontal face. */
function stripRanges(stock: Stock, z: number): number[][] {
  if (!stock.shaped || z < 0 || z > stock.thickness) return []
  const { section } = stock.shaped
  const ranges: number[][] = []
  for (const level of [z, z - eps]) {
    const xs = hits(section, level, 'y')
    for (let i = 1; i < xs.length; i += 2) ranges.push([xs[i-1], xs[i]])
  }
  const merged: number[][] = []
  for (const pair of ranges.sort((a,b) => a[0]-b[0])) {
    const last = merged.at(-1)
    if (last && pair[0] <= last[1] + eps) last[1] = Math.max(last[1], pair[1])
    else merged.push(pair)
  }
  return merged
}

export function sectionStrips(stock: Stock, z: number, ceiling?: number): Point[][] {
  const axis = stock.shaped?.axis
  const bounds = getProfileBounds(stock.profile)
  const lo = axis === 'x' ? bounds.minY : bounds.minX
  const hi = axis === 'x' ? bounds.maxY : bounds.maxX
  const ranges = ceiling === undefined ? stripRanges(stock, z) : materialIntervals(stock, z, ceiling)
  return ranges.map(([a,b]) => axis === 'x'
    ? [{x:a,y:lo},{x:b,y:lo},{x:b,y:hi},{x:a,y:hi}]
    : [{x:lo,y:a},{x:hi,y:a},{x:hi,y:b},{x:lo,y:b}])
}

/** A gap can start or end partway along a sloping edge. Sample each
 * interval between edge vertices and crossings of the two layer planes. */
export function unsupportedRanges(stock: Stock, low = 0, high = stock.thickness, bottom = false) {
  if (!stock.shaped) return []
  const { section, axis } = stock.shaped
  const b = getProfileBounds(stock.profile)
  const min = axis === 'x' ? b.minX : b.minY
  const max = axis === 'x' ? b.maxX : b.maxY
  const points = [...new Set([min, max, ...section.map(p => p.x), ...hits(section, low, 'y'), ...hits(section, high, 'y')])]
    .filter(x => x >= min && x <= max).sort((a,b) => a-b)
  const ranges: number[][] = []
  for (let i=1; i<points.length; i++) {
    const a = points[i-1], b = points[i]
    const c = shapedColumn(stock, (a+b)/2)
    if (!c || c.high <= low || c.low >= high || (bottom ? c.high >= high - eps : c.low <= low + eps)) continue
    const last = ranges.at(-1)
    if (last && last[1] === a) last[1] = b
    else ranges.push([a,b])
  }
  return ranges
}

/** A cutter disk touches a horizontal section if its nearest point in
 * the strip lies in the plan, or it reaches a clipped plan edge. This
 * includes narrow, disconnected strips between the centre and the rim. */
export function sectionContact(stock: Stock, radius: number) {
  const axis = stock.shaped?.axis
  const plan = sampleProfilePoints(stock.profile).map(p => axis === 'x' ? p : { x: p.y, y: p.x })
  const reach = (radius + eps) ** 2
  return (x: number, y: number, z: number) => {
    const u = axis === 'x' ? x : y
    const v = axis === 'x' ? y : x
    for (const [low,high] of stripRanges(stock,z)) {
      const near = Math.max(low, Math.min(high, u))
      if ((near-u)**2 > reach) continue
      if (hits(plan,v,'y').filter(along => along > near).length % 2) return true
      for (let i = 0; i < plan.length; i++) {
        const a = plan[i], b = plan[(i+1)%plan.length]
        if (Math.max(a.x,b.x) < low || Math.min(a.x,b.x) > high) continue
        const dx = b.x-a.x, dy = b.y-a.y
        const t0 = dx ? ((dx > 0 ? low : high)-a.x)/dx : 0
        const t1 = dx ? ((dx > 0 ? high : low)-a.x)/dx : 1
        const closest = ((u-a.x)*dx + (v-a.y)*dy)/(dx*dx + dy*dy || 1)
        const t = Math.max(0,t0,Math.min(1,t1,closest))
        if ((a.x + t*dx - u)**2 + (a.y + t*dy - v)**2 <= reach) return true
      }
    }
    return false
  }
}

/** Project material in (floor, ceiling] onto the shared axis. Between
 * vertices and crossings of either plane the section edges are linear.
 * A pass must remove thin stock even if its underside lies above the pass. */
export function materialIntervals(stock: Stock, floor: number, ceiling = stock.thickness) {
  const intervals: [number, number][] = []
  if (!stock.shaped || floor >= ceiling) return intervals
  const { section } = stock.shaped
  const events = [...new Set([...section.map(p => p.x), ...hits(section, floor, 'y'),
    ...hits(section, ceiling, 'y')])].sort((a, b) => a - b)
  for (let i = 1; i < events.length; i++) {
    const a = events[i - 1], b = events[i]
    const column = shapedColumn(stock, (a + b) / 2)
    if (!column || column.high <= floor || column.low >= ceiling) continue
    const last = intervals.at(-1)
    if (last && last[1] === a) last[1] = b
    else intervals.push([a, b])
  }
  return intervals
}

/** Extremes of the entry surface under a closed cutter disk. Between
 * events the plan/disk intersection cannot appear or disappear, and the
 * upper edge is affine or capped at the layer plane. Include both one-sided
 * limits at a vertical step, even on a narrow ledge. */
export function drillSurface(stock: Stock, center: Point, radius: number) {
  if (!stock.shaped) return null
  const { section, axis } = stock.shaped
  const plan = sampleProfilePoints(stock.profile)
  const cross = axis === 'x' ? 'y' : 'x'
  const start = center[axis] - radius, end = center[axis] + radius
  const events = [start, end, ...hits(section, 0, 'y'), ...hits(section, stock.thickness, 'y'),
    ...section.map(p => p.x)]
  let a = plan[plan.length - 1]
  for (const b of plan) {
    events.push(b[axis])
    const dx = b.x - a.x, dy = b.y - a.y
    const x = a.x - center.x, y = a.y - center.y
    const length2 = dx * dx + dy * dy
    const dot = x * dx + y * dy
    const disc = radius * radius * length2 - (x * dy - y * dx) ** 2
    if (length2 && disc >= 0) {
      for (const sign of [-1, 1]) {
        const t = (-dot + sign * Math.sqrt(disc)) / length2
        if (t > 0 && t < 1) events.push(a[axis] + (b[axis] - a[axis]) * t)
      }
    }
    a = b
  }
  const xs = [...new Set(events.filter(x => x >= start && x <= end))].sort((x, y) => x - y)
  let high = -Infinity, low = Infinity
  for (let i = 1; i < xs.length; i++) {
    const l = xs[i - 1], r = xs[i], mid = (l + r) / 2
    const half = Math.sqrt(Math.max(0, radius ** 2 - (mid - center[axis]) ** 2))
    const spans = hits(plan, mid, axis)
    if (!spans.some((v, j) => j % 2 && v > center[cross] - half && spans[j - 1] < center[cross] + half)) continue
    const z1 = shapedColumn(stock, (l + mid) / 2)?.high
    const z2 = shapedColumn(stock, (r + mid) / 2)?.high
    if (z1 === undefined || z2 === undefined) continue
    const delta = Math.abs(z2 - z1) / 2
    high = Math.max(high, Math.max(z1, z2) + delta)
    low = Math.min(low, Math.min(z1, z2) - delta)
  }
  return high === -Infinity ? null : { high: Math.min(stock.thickness, high), low }
}
