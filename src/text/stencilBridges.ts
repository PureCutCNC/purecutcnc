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
 * Stencil bridges (issue #1242).
 *
 * Cutting an outline right through a sheet frees whatever its holes enclose.
 * This removes strips from the cut area so every enclosed piece stays joined to
 * the surrounding material. It works on plain contours and knows nothing about
 * text, so other shapes can use it later.
 */

import ClipperLib from 'clipper-lib'
import { DEFAULT_CLIPPER_SCALE } from '../engine/clipperScale'
import type { Point } from '../types/project'

export interface StencilPart {
  outer: Point[]
  holes: Point[][]
}

export interface StencilBridgeOptions {
  /** Width of the material left standing, in the contours' own units. */
  width: number
  bridgesPerCounter: 1 | 2
  /** Clockwise-on-screen rotation of the shape's upright, in radians. */
  angle?: number
}

/** Finer than the engine scale: lettering in an inch project is a fraction of a unit tall. */
const SCALE = DEFAULT_CLIPPER_SCALE * 100

/** How often an unworkable width is halved before giving up. */
const WIDTH_ATTEMPTS = 6

/** Counts a strip reaches past the wall it cuts, so rounding cannot leave a film behind. */
const OVERLAP = 4

/** Where along the hole to try a strip, as a fraction of its width from the middle. */
const STRIP_OFFSETS = [0, -0.1, 0.1, -0.2, 0.2, -0.3, 0.3]

/** How finely to look for where a pointed hole reaches the strip's width. */
const POINT_STEPS = 64

/** How much moving off the middle costs, relative to a longer wall. */
const OFF_CENTRE_COST = 0.5

/** Removed-area crumbs smaller than this fraction of a bridge square are left as material. */
const CRUMB_RATIO = 0.05

interface ClipperPoint { X: number; Y: number }
type Path = ClipperPoint[]

interface Box { minX: number; maxX: number; minY: number; maxY: number }

interface Bridge {
  paths: Path[]
  length: number
  cost: number
  /** Goes through a point, so a single bridge goes elsewhere if it can. */
  pointed: boolean
}

function toPath(points: Point[], cos: number, sin: number): Path {
  return points.map(({ x, y }) => ({
    X: Math.round((x * cos + y * sin) * SCALE),
    Y: Math.round((y * cos - x * sin) * SCALE),
  }))
}

function fromPath(path: Path, cos: number, sin: number): Point[] {
  return path.map(({ X, Y }) => ({
    x: (X * cos - Y * sin) / SCALE,
    y: (X * sin + Y * cos) / SCALE,
  }))
}

function boxOf(path: Path): Box {
  const box = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity }
  for (const { X, Y } of path) {
    box.minX = Math.min(box.minX, X)
    box.maxX = Math.max(box.maxX, X)
    box.minY = Math.min(box.minY, Y)
    box.maxY = Math.max(box.maxY, Y)
  }
  return box
}

function rect(minX: number, minY: number, maxX: number, maxY: number): Path {
  return [{ X: minX, Y: minY }, { X: maxX, Y: minY }, { X: maxX, Y: maxY }, { X: minX, Y: maxY }]
}

/** Boolean of two path sets. Clipper returns outers positive and holes negative. */
function clip(subject: Path[], other: Path[], type: number): Path[] {
  const clipper = new ClipperLib.Clipper()
  clipper.AddPaths(subject, ClipperLib.PolyType.ptSubject, true)
  clipper.AddPaths(other, ClipperLib.PolyType.ptClip, true)
  const solution = new ClipperLib.Paths()
  clipper.Execute(type, solution, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero)
  return solution as Path[]
}

const area = (path: Path): number => ClipperLib.Clipper.Area(path)
const holesOf = (region: Path[]): Path[] => region.filter((path) => area(path) < 0)

/** Where a vertical line at `x` crosses a closed path, in increasing Y. */
function crossings(path: Path, x: number): number[] {
  const found: number[] = []
  for (let index = 0; index < path.length; index += 1) {
    const a = path[index]
    const b = path[(index + 1) % path.length]
    if ((a.X <= x) !== (b.X <= x)) {
      found.push(a.Y + ((x - a.X) * (b.Y - a.Y)) / (b.X - a.X))
    }
  }
  return found.sort((a, b) => a - b)
}

/**
 * Where to put a strip on a side where the hole comes to a point, like the top
 * of an `A` or `4`: where the hole has just opened to the strip's width, so the
 * strip lines up with the point and bites into neither edge. Null when the side
 * is not pointed.
 */
function pointedStrip(hole: Path, side: 'up' | 'down', width: number): { x: number; inside: number } | null {
  const box = boxOf(hole)
  const height = box.maxY - box.minY
  const turned = hole.map(({ X, Y }) => ({ X: Y, Y: X }))
  const chordAt = (depth: number) => {
    const level = side === 'up' ? box.minY + depth : box.maxY - depth
    const xs = crossings(turned, level)
    return xs.length < 2 ? null : { level, x: (xs[0] + xs[xs.length - 1]) / 2, span: xs[xs.length - 1] - xs[0] }
  }
  const start = Math.min(width, height / 2)
  let chord = chordAt(start)
  if (!chord || chord.span >= width) return null
  for (let step = 1; step < POINT_STEPS && chord.span < width; step += 1) {
    const next = chordAt(start + ((height - start) * step) / POINT_STEPS)
    if (next && next.span > chord.span) chord = next
  }
  return { x: chord.x, inside: chord.level }
}

/** The strip that joins `hole` to whatever lies past the wall on one side of it. */
function bridgeAt(region: Path[], hole: Path, x: number, side: 'up' | 'down', width: number, extent: Box, start?: number): Bridge | null {
  const ys = crossings(hole, x)
  if (ys.length < 2) return null
  const up = side === 'up'
  const wall = up ? ys[0] : ys[ys.length - 1]
  // Start inside the hole so a strip wider than a curved edge still reaches it.
  const inside = start ?? (up ? (ys[0] + ys[1]) / 2 : (ys[ys.length - 1] + ys[ys.length - 2]) / 2)
  const minX = Math.round(x - width / 2)
  const maxX = minX + Math.max(1, Math.round(width))
  const column = up
    ? rect(minX, extent.minY - OVERLAP, maxX, Math.round(inside))
    : rect(minX, Math.round(inside), maxX, extent.maxY + OVERLAP)
  const probe = { X: Math.round(x), Y: Math.round(wall + (up ? -OVERLAP : OVERLAP)) }
  const pieces = clip(region, [column], ClipperLib.ClipType.ctIntersection)
  // Only the wall next to the hole: a stroke further along the column stays cut.
  const piece = pieces.find((path) => area(path) > 0 && crossings(path, probe.X).filter((y) => y < probe.Y).length % 2 === 1)
  if (!piece) return null

  const box = boxOf(piece)
  const length = up ? wall - box.minY : box.maxY - wall
  // Shift copies along the strip only, so the overlap never widens the bridge.
  const shifted = (dy: number): Path => piece.map(({ X, Y }) => ({ X, Y: Y + dy }))
  return { paths: [piece, shifted(-OVERLAP), shifted(OVERLAP)], length, cost: length, pointed: start !== undefined }
}

function bestBridge(region: Path[], hole: Path, side: 'up' | 'down', width: number, extent: Box): Bridge | null {
  const point = pointedStrip(hole, side, width)
  if (point) {
    const bridge = bridgeAt(region, hole, point.x, side, width, extent, point.inside)
    if (bridge) return bridge
  }
  const box = boxOf(hole)
  // Room to keep the strip inside the hole's own width, clear of the strokes beside it.
  const room = Math.max(0, (box.maxX - box.minX - width) / 2)
  const middle = (box.minX + box.maxX) / 2
  let best: Bridge | null = null
  for (const offset of STRIP_OFFSETS) {
    const shift = Math.max(-room, Math.min(room, offset * (box.maxX - box.minX)))
    const bridge = bridgeAt(region, hole, middle + shift, side, width, extent)
    if (!bridge) continue
    bridge.cost = bridge.length + Math.abs(shift) * OFF_CENTRE_COST
    if (!best || bridge.cost < best.cost - 1) best = bridge
  }
  return best
}

/** The bridges a hole could have, the one to use on its own first. */
function bridgesFor(region: Path[], hole: Path, width: number, extent: Box): Bridge[] {
  return (['up', 'down'] as const)
    .map((side) => bestBridge(region, hole, side, width, extent))
    .filter((bridge): bridge is Bridge => bridge !== null)
    .sort((a, b) => Number(a.pointed) - Number(b.pointed) || a.cost - b.cost)
}

function overlaps(a: Bridge, b: Bridge): boolean {
  return clip([a.paths[0]], [b.paths[0]], ClipperLib.ClipType.ctIntersection).length > 0
}

/**
 * The area to cut once every hole is bridged, as closed contours without holes.
 *
 * Bridging can split a shape, so one part may come back as several contours.
 * A width too large for the shape is halved until it works: a thin bridge still
 * holds the piece, and none at all would cut it loose. Returns `null` when there
 * is no hole to bridge, so a caller can keep its original geometry untouched.
 */
export function stencilBridgedContours(parts: StencilPart[], options: StencilBridgeOptions): Point[][] | null {
  for (let attempt = 0, width = options.width; attempt < WIDTH_ATTEMPTS; attempt += 1, width /= 2) {
    const contours = bridgeAtWidth(parts, { ...options, width })
    if (contours !== 'unworkable') return contours
  }
  return null
}

function bridgeAtWidth(parts: StencilPart[], options: StencilBridgeOptions): Point[][] | null | 'unworkable' {
  if (!(options.width > 0) || !Number.isFinite(options.width) || parts.every((part) => part.holes.length === 0)) {
    return null
  }
  const cos = Math.cos(options.angle ?? 0)
  const sin = Math.sin(options.angle ?? 0)
  const oriented = (points: Point[]): Path => {
    const path = toPath(points, cos, sin)
    return area(path) < 0 ? path.reverse() : path
  }
  let region: Path[] = []
  for (const part of parts) {
    const solid = clip([oriented(part.outer)], part.holes.map(oriented), ClipperLib.ClipType.ctDifference)
    region = clip(region, solid, ClipperLib.ClipType.ctUnion)
  }
  if (region.length === 0) return null

  const extent = boxOf(region.flat())
  const width = options.width * SCALE
  const chosen: Bridge[] = []
  for (const hole of holesOf(region)) {
    const wanted = bridgesFor(region, hole, width, extent).slice(0, options.bridgesPerCounter)
    for (const bridge of wanted) {
      // Two stacked holes share one wall; a second strip there would only widen the first.
      if (!chosen.some((other) => overlaps(other, bridge))) chosen.push(bridge)
    }
  }
  const remove = (bridges: Bridge[]): void => {
    region = clip(region, bridges.flatMap((bridge) => bridge.paths), ClipperLib.ClipType.ctDifference)
  }
  if (chosen.length > 0) remove(chosen)

  // A bridge between two holes joins them to each other, not to the sheet. Each
  // pass joins the first remaining hole to something, so the count only falls.
  for (let holes = holesOf(region); holes.length > 0;) {
    const next = bridgesFor(region, holes[0], width, extent)[0]
    if (!next) break
    remove([next])
    const left = holesOf(region)
    if (left.length >= holes.length) break
    holes = left
  }

  if (holesOf(region).length > 0) return 'unworkable'
  const kept = region.filter((path) => area(path) > width * width * CRUMB_RATIO)
  return kept.length > 0 ? kept.map((path) => fromPath(path, cos, sin)) : 'unworkable'
}
