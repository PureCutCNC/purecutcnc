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
 * Link census (#1489): how every milling operation moves between cuts, so each
 * slice of #1485 can show numbers from before and after.
 *
 *   npx tsx scripts/link-census.ts --out before.json            tracked projects and the built-in rest projects
 *   npx tsx scripts/link-census.ts --work work --out all.json   the same plus every .camj in a folder
 *   npx tsx scripts/link-census.ts a.camj b.camj                only these projects
 *   npx tsx scripts/link-census.ts --compare before.json after.json
 *
 * Options: --rapid-xy and --rapid-z (mm/min), --timeout (seconds per project),
 * --max-cells (cells along the longer side of the measured area).
 *
 * The counts come from a grid of the remaining stock, so they are estimates.
 * They ignore clamps and the model itself. Rotary, plasma and turned or layered
 * setups are skipped and listed. Nothing here is shared with the link step the
 * census checks.
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bowlTraySurfaceOffset } from '../src/bowlTrayGeometry'
import { getManifoldModule } from '../src/engine/csg'
import { shapedColumn } from '../src/engine/shapedStock'
import { cutterSurfaceZ } from '../src/engine/simulation/tools'
import { computeOperationToolpath } from '../src/engine/toolpaths/generateOperation'
import { normalizeToolForProject } from '../src/engine/toolpaths/geometry'
import type { NormalizedTool, ToolpathMove, ToolpathPoint } from '../src/engine/toolpaths/types'
import { normalizeProject } from '../src/store/helpers/projectFormat'
import { LINK_CENSUS_FIXTURES } from '../src/test/linkCensusFixtures'
import { getStockBounds, sampleProfilePoints } from '../src/types/project'
import type { Operation, Project, Stock } from '../src/types/project'
import { convertLength } from '../src/utils/units'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const EPS = 1e-6

/** All speeds in project units per minute. */
export interface Speeds {
  rapidXY: number
  rapidZ: number
  cut: number
  plunge: number
}

export interface LinkCounts {
  /** Rapids that rise between two cuts. The last retract is not one. */
  lifts: number
  /** Lifts whose straight move at depth is clear, from this operation's own cuts. */
  avoidableOwn: number
  /** The same, also counting stock removed by earlier enabled operations. */
  avoidable: number
  /** Straight-down feed moves that meet stock. */
  plungesIntoStock: number
  /** Straight-down feed moves through space that is already clear. */
  plungesThroughAir: number
  /** Lengths in project units. */
  rapidXY: number
  rapidZ: number
  seconds: number
  rapidSeconds: number
}

type CutterShape = Pick<NormalizedTool, 'type' | 'radius' | 'vBitAngle' | 'taperedBall' | 'bowlTray'>

/** A cutter at the depth it works at. */
export interface Cutter {
  shape: CutterShape
  /** Radius of the part that can meet stock. A shallow V-bit cut uses only its tip. */
  reach: number
  /** Stock this thin does not count as being in the way. */
  allowance: number
}
type Bounds = { minX: number; minY: number; maxX: number; maxY: number }

/** Height of the cutter's surface above its tip, `distance` from its axis. */
function cutterOffset(tool: CutterShape, distance: number): number {
  if (tool.bowlTray) return bowlTraySurfaceOffset(tool.bowlTray, distance)
  const z = cutterSurfaceZ(tool.type, tool.radius, 0, Math.min(distance, tool.radius), tool.vBitAngle, tool.taperedBall ?? undefined)
  if (z === null) throw new Error(`no cutter shape for ${tool.type}`)
  return z
}

/** The cutter as used `depth` below the stock top. */
export function cutterAt(shape: CutterShape, depth: number): Cutter {
  let reach = shape.radius
  if (depth > 0 && cutterOffset(shape, reach) > depth) {
    let low = 0
    for (let i = 0; i < 40; i += 1) {
      const middle = (low + reach) / 2
      if (cutterOffset(shape, middle) > depth) reach = middle
      else low = middle
    }
  }
  return { shape, reach, allowance: Math.min(0.04 * reach, 0.1 * Math.max(depth, 0)) }
}

/** Remaining stock height per cell. A cell with no stock is -Infinity. */
export class StockGrid {
  readonly top: Float64Array
  private readonly bounds: Bounds
  readonly cell: number
  private readonly cols: number
  private readonly rows: number

  constructor(bounds: Bounds, cell: number, stockTop: (x: number, y: number) => number) {
    this.bounds = bounds
    this.cell = cell
    this.cols = Math.max(1, Math.ceil((bounds.maxX - bounds.minX) / cell))
    this.rows = Math.max(1, Math.ceil((bounds.maxY - bounds.minY) / cell))
    this.top = new Float64Array(this.cols * this.rows)
    for (let row = 0; row < this.rows; row += 1) {
      for (let col = 0; col < this.cols; col += 1) {
        this.top[row * this.cols + col] = stockTop(bounds.minX + (col + 0.5) * cell, bounds.minY + (row + 0.5) * cell)
      }
    }
  }

  /** Visit cells within `radius` of the segment until `visit` returns false. */
  private each(a: ToolpathPoint, b: ToolpathPoint, radius: number, visit: (index: number, tipZ: number, distance: number) => boolean): boolean {
    const { bounds, cell, cols, rows } = this
    const dx = b.x - a.x
    const dy = b.y - a.y
    const lengthSq = dx * dx + dy * dy
    const length = Math.sqrt(lengthSq)
    const nx = length > 0 ? (-dy / length) * radius : 0
    const ny = length > 0 ? (dx / length) * radius : 0
    const corners = [[a.x + nx, a.y + ny], [b.x + nx, b.y + ny], [b.x - nx, b.y - ny], [a.x - nx, a.y - ny]]
    const rowOf = (y: number): number => Math.floor((y - bounds.minY) / cell)
    const row1 = Math.min(rows - 1, rowOf(Math.max(a.y, b.y) + radius))
    for (let row = Math.max(0, rowOf(Math.min(a.y, b.y) - radius)); row <= row1; row += 1) {
      const y = bounds.minY + (row + 0.5) * cell
      // The swept outline is convex, so each row crosses it in one span.
      let from = Infinity
      let to = -Infinity
      for (const end of [a, b]) {
        const half = Math.sqrt(radius * radius - (y - end.y) ** 2)
        if (half >= 0) {
          from = Math.min(from, end.x - half)
          to = Math.max(to, end.x + half)
        }
      }
      if (length > 0) {
        for (let i = 0; i < 4; i += 1) {
          const [x0, y0] = corners[i]
          const [x1, y1] = corners[(i + 1) % 4]
          if (y0 === y1 || (y - y0) * (y - y1) > 0) continue
          const x = x0 + ((y - y0) / (y1 - y0)) * (x1 - x0)
          from = Math.min(from, x)
          to = Math.max(to, x)
        }
      }
      const col1 = Math.min(cols - 1, Math.floor((to - bounds.minX) / cell))
      for (let col = Math.max(0, Math.floor((from - bounds.minX) / cell)); col <= col1; col += 1) {
        const x = bounds.minX + (col + 0.5) * cell
        const t = lengthSq > 0 ? Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / lengthSq)) : 0
        const distance = Math.hypot(x - a.x - dx * t, y - a.y - dy * t)
        if (distance > radius) continue
        const tipZ = lengthSq > 0 ? a.z + (b.z - a.z) * t : Math.min(a.z, b.z)
        if (!visit(row * cols + col, tipZ, distance)) return false
      }
    }
    return true
  }

  cut(a: ToolpathPoint, b: ToolpathPoint, cutter: Cutter): void {
    this.each(a, b, cutter.reach, (index, tipZ, distance) => {
      const z = tipZ + cutterOffset(cutter.shape, distance)
      if (z < this.top[index]) this.top[index] = z
      return true
    })
  }

  /**
   * True when the cutter meets no stock on the move. The rim is drawn in by
   * 1.5 cells and a thin skin is allowed, so a wall the cutter only touches does
   * not read as stock in the way.
   */
  clear(a: ToolpathPoint, b: ToolpathPoint, cutter: Cutter): boolean {
    const radius = Math.max(cutter.reach - 1.5 * this.cell, this.cell * 0.75)
    return this.each(a, b, radius, (index, tipZ, distance) =>
      this.top[index] <= tipZ + cutterOffset(cutter.shape, distance) + cutter.allowance)
  }
}

const isEntry = (move: ToolpathMove): boolean => move.kind === 'plunge' || move.kind === 'lead_in'
const sameXY = (move: ToolpathMove): boolean => Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y) < EPS
const goesStraightDown = (move: ToolpathMove): boolean => move.kind !== 'rapid' && sameXY(move) && move.to.z < move.from.z - EPS

/** Where the next cut really starts: the end of the descent beginning at `index`. */
function cutStart(moves: ToolpathMove[], index: number): ToolpathPoint {
  let start = moves[index].from
  for (let i = index; i < moves.length && isEntry(moves[i]) && moves[i].to.z < moves[i].from.z - EPS; i += 1) start = moves[i].to
  return start
}

function rapidSeconds(move: ToolpathMove, speeds: Speeds): number {
  const xy = Math.max(Math.abs(move.to.x - move.from.x), Math.abs(move.to.y - move.from.y))
  return Math.max(xy / speeds.rapidXY, Math.abs(move.to.z - move.from.z) / speeds.rapidZ) * 60
}

/**
 * Walk one operation's moves. `own` holds the full stock and `real` the stock
 * earlier operations left; both are cut as the walk goes on.
 */
export function measureLinks(moves: ToolpathMove[], cutter: Cutter, own: StockGrid, real: StockGrid, speeds: Speeds): LinkCounts {
  const counts: LinkCounts = {
    lifts: 0, avoidableOwn: 0, avoidable: 0, plungesIntoStock: 0, plungesThroughAir: 0,
    rapidXY: 0, rapidZ: 0, seconds: 0, rapidSeconds: 0,
  }
  let end: ToolpathPoint | null = null
  let lifted = false
  moves.forEach((move, index) => {
    const xy = Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y)
    const dz = move.to.z - move.from.z
    if (move.kind === 'rapid') {
      const seconds = rapidSeconds(move, speeds)
      counts.rapidXY += xy
      counts.rapidZ += Math.abs(dz)
      counts.rapidSeconds += seconds
      counts.seconds += seconds
      if (dz > EPS) lifted = true
      return
    }
    if (lifted && end) {
      const start = cutStart(moves, index)
      const z = Math.max(start.z, end.z)
      const from = { x: end.x, y: end.y, z }
      const to = { x: start.x, y: start.y, z }
      counts.lifts += 1
      if (own.clear(from, to, cutter)) counts.avoidableOwn += 1
      if (real.clear(from, to, cutter)) counts.avoidable += 1
    }
    lifted = false
    // A descent split into several moves is one plunge.
    if (goesStraightDown(move) && !(index > 0 && goesStraightDown(moves[index - 1]))) {
      let last = index
      while (last + 1 < moves.length && goesStraightDown(moves[last + 1])) last += 1
      const bottom = moves[last].to
      if (real.clear(bottom, bottom, cutter)) counts.plungesThroughAir += 1
      else counts.plungesIntoStock += 1
    }
    own.cut(move.from, move.to, cutter)
    real.cut(move.from, move.to, cutter)
    const feed = move.kind === 'plunge' ? speeds.plunge : speeds.cut * (move.feedScale ?? 1)
    if (feed > 0) counts.seconds += (Math.hypot(xy, dz) / feed) * 60
    end = move.to
  })
  return counts
}

export interface OperationCensus extends LinkCounts {
  id: string
  type: string
  enabled: boolean
  /** Cell size in mm. Two runs compare only where this matches. */
  cell: number
  /** True when a cell is wider than the part of the cutter in the stock, so the counts are poor. */
  coarse: boolean
  generationMs: number
  /** Identifies equal operations in copies of a project. */
  digest: string
}

export interface ProjectCensus {
  project: string
  operations: OperationCensus[]
  skipped: { id: string; type: string; reason: string }[]
}

export interface Census {
  settings: { rapidXY: number; rapidZ: number; maxCells: number }
  projects: ProjectCensus[]
  failures: { project: string; reason: string }[]
}

export function operationType(operation: Operation): string {
  const pattern = operation.kind === 'finish_surface' ? ` ${operation.pocketPattern}` : ''
  return `${operation.kind} ${operation.pass}${pattern}${operation.chainLink?.role === 'rest' ? ' (rest)' : ''}`
}

/** Stock top at a point: -Infinity off the blank. */
function stockTopReader(stock: Stock): (x: number, y: number) => number {
  const outline = sampleProfilePoints(stock.profile)
  return (x, y) => {
    let inside = false
    for (let i = 0, j = outline.length - 1; i < outline.length; j = i, i += 1) {
      const a = outline[i]
      const b = outline[j]
      if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside
    }
    if (!inside) return -Infinity
    return shapedColumn(stock, stock.shaped?.axis === 'y' ? y : x)?.high ?? -Infinity
  }
}

export function measureProject(name: string, project: Project, settings: Census['settings']): ProjectCensus {
  const census: ProjectCensus = { project: name, operations: [], skipped: [] }
  const units = project.meta.units
  const toMm = (value: number): number => convertLength(value, units, 'mm')
  const setupOf = (operation: Operation) => project.setups.find((setup) => setup.id === operation.setupId) ?? project.setups[0]
  const excluded = (operation: Operation): string | null => {
    if (/^(rotary|plasma)_/.test(operation.kind)) return 'rotary or plasma'
    const setup = setupOf(operation)
    if (setup && (setup.kind || (setup.orientation?.angleDeg ?? 0) !== 0)) return 'turned or layered setup'
    return null
  }
  const toolOf = (operation: Operation): NormalizedTool | null => {
    const tool = project.tools.find((candidate) => candidate.id === operation.toolRef)
    return tool ? normalizeToolForProject(tool, project) : null
  }
  const generated = new Map<string, { moves: ToolpathMove[]; ms: number; error?: string }>()
  const generate = (operation: Operation) => {
    const known = generated.get(operation.id)
    if (known) return known
    const enabled = { ...operation, enabled: true }
    const input = { ...project, operations: project.operations.map((other) => other.id === operation.id ? enabled : other) }
    const started = performance.now()
    let result: { moves: ToolpathMove[]; ms: number; error?: string }
    try {
      const moves = computeOperationToolpath(input, enabled)?.result.moves ?? []
      result = { moves, ms: performance.now() - started }
    } catch (error) {
      result = { moves: [], ms: 0, error: error instanceof Error ? error.message : String(error) }
    }
    generated.set(operation.id, result)
    return result
  }

  const stockTop = stockTopReader(project.stock)
  const cutterFor = (tool: NormalizedTool, moves: ToolpathMove[]): Cutter => {
    let deepest = Infinity
    for (const { kind, to } of moves) if (kind !== 'rapid') deepest = Math.min(deepest, to.z)
    return cutterAt(tool, project.stock.thickness - deepest)
  }
  const stock = getStockBounds(project.stock)
  project.operations.forEach((operation, position) => {
    const type = operationType(operation)
    const skip = (reason: string): void => { census.skipped.push({ id: operation.id, type, reason }) }
    const reason = excluded(operation)
    if (reason) return skip(reason)
    const tool = toolOf(operation)
    if (!tool) return skip('no tool')
    const { moves, ms, error } = generate(operation)
    if (error) return skip(`generation failed: ${error}`)
    if (!moves.some((move) => move.kind !== 'rapid')) return skip('no cuts')

    const reach: Bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }
    for (const move of moves) {
      for (const point of [move.from, move.to]) {
        reach.minX = Math.min(reach.minX, point.x - tool.radius)
        reach.minY = Math.min(reach.minY, point.y - tool.radius)
        reach.maxX = Math.max(reach.maxX, point.x + tool.radius)
        reach.maxY = Math.max(reach.maxY, point.y + tool.radius)
      }
    }
    // Off the blank there is nothing to track.
    const area: Bounds = {
      minX: Math.max(reach.minX, stock.minX), minY: Math.max(reach.minY, stock.minY),
      maxX: Math.min(reach.maxX, stock.maxX), maxY: Math.min(reach.maxY, stock.maxY),
    }
    const cutter = cutterFor(tool, moves)
    const cell = Math.max(cutter.reach / 12, Math.max(area.maxX - area.minX, area.maxY - area.minY) / settings.maxCells)
    const own = new StockGrid(area, cell, stockTop)
    const real = new StockGrid(area, cell, stockTop)
    for (const earlier of project.operations.slice(0, position)) {
      if (!earlier.enabled || excluded(earlier) || setupOf(earlier)?.id !== setupOf(operation)?.id) continue
      const earlierTool = toolOf(earlier)
      if (!earlierTool) continue
      const earlierMoves = generate(earlier).moves
      const earlierCutter = cutterFor(earlierTool, earlierMoves)
      for (const move of earlierMoves) if (move.kind !== 'rapid') real.cut(move.from, move.to, earlierCutter)
    }
    const counts = measureLinks(moves, cutter, own, real, {
      rapidXY: convertLength(settings.rapidXY, 'mm', units),
      rapidZ: convertLength(settings.rapidZ, 'mm', units),
      cut: operation.feed || tool.defaultFeed,
      plunge: operation.plungeFeed || tool.defaultPlungeFeed,
    })
    const digest = createHash('sha256').update(type)
    for (const { kind, from, to } of moves) digest.update(`${kind} ${from.x} ${from.y} ${from.z} ${to.x} ${to.y} ${to.z}\n`)
    digest.update(JSON.stringify(counts))
    census.operations.push({
      id: operation.id, type, enabled: operation.enabled,
      ...counts, rapidXY: toMm(counts.rapidXY), rapidZ: toMm(counts.rapidZ),
      cell: toMm(cell), coarse: cell > cutter.reach, generationMs: ms, digest: digest.digest('hex').slice(0, 16),
    })
  })
  return census
}

const SUMMED = [
  'lifts', 'avoidableOwn', 'avoidable', 'plungesIntoStock', 'plungesThroughAir',
  'rapidXY', 'rapidZ', 'seconds', 'rapidSeconds', 'generationMs',
] as const
type Totals = Record<(typeof SUMMED)[number] | 'operations', number>

export function totalsByType(operations: OperationCensus[]): Map<string, Totals> {
  const totals = new Map<string, Totals>()
  for (const operation of operations) {
    let row = totals.get(operation.type)
    if (!row) {
      row = { operations: 0, ...Object.fromEntries(SUMMED.map((key) => [key, 0])) } as Totals
      totals.set(operation.type, row)
    }
    row.operations += 1
    for (const key of SUMMED) row[key] += operation[key]
  }
  return new Map([...totals].sort(([a], [b]) => a.localeCompare(b)))
}

/** Every measured operation, with copies in other projects dropped. */
export function distinctOperations(census: Census): OperationCensus[] {
  const seen = new Set<string>()
  return census.projects.flatMap((project) => project.operations).filter(({ digest }) => !seen.has(digest) && seen.add(digest))
}

/**
 * Pair two runs by project and operation. Copies are dropped by the first run's
 * digest, so both sides sum the same operations.
 */
export function pairRuns(before: Census, after: Census): { before: OperationCensus[]; after: OperationCensus[]; unpaired: string[] } {
  if (JSON.stringify(before.settings) !== JSON.stringify(after.settings)) throw new Error('the runs used different settings')
  const index = (census: Census) => new Map(census.projects.flatMap(({ project, operations }) =>
    operations.map((operation) => [`${project} ${operation.id}`, operation] as const)))
  const first = index(before)
  const second = index(after)
  const result = { before: [] as OperationCensus[], after: [] as OperationCensus[], unpaired: [] as string[] }
  const seen = new Set<string>()
  for (const [key, operation] of first) {
    const other = second.get(key)
    if (!other) result.unpaired.push(`${key}: only in the first run`)
    else if (other.type !== operation.type) result.unpaired.push(`${key}: the operation type changed`)
    else if (Math.abs(other.cell - operation.cell) > EPS) result.unpaired.push(`${key}: cell size ${operation.cell.toFixed(3)} and ${other.cell.toFixed(3)} mm`)
    else if (!seen.has(operation.digest)) {
      seen.add(operation.digest)
      result.before.push(operation)
      result.after.push(other)
    }
  }
  for (const key of second.keys()) if (!first.has(key)) result.unpaired.push(`${key}: only in the second run`)
  return result
}

const COLUMNS: [string, (row: Totals) => string][] = [
  ['Ops', (row) => String(row.operations)],
  ['Lifts', (row) => String(row.lifts)],
  ['Avoidable, own cuts', (row) => String(row.avoidableOwn)],
  ['Avoidable, with earlier ops', (row) => String(row.avoidable)],
  ['Plunges into stock', (row) => String(row.plungesIntoStock)],
  ['Plunges through air', (row) => String(row.plungesThroughAir)],
  ['Air, m', (row) => ((row.rapidXY + row.rapidZ) / 1000).toFixed(1)],
  ['Air, min', (row) => (row.rapidSeconds / 60).toFixed(1)],
  ['Total, min', (row) => (row.seconds / 60).toFixed(1)],
  ['Generation, s', (row) => (row.generationMs / 1000).toFixed(1)],
]

function table(title: string, before: Map<string, Totals>, after?: Map<string, Totals>): string {
  const rows = [...before].map(([type, row]) => {
    const other = after?.get(type)
    const cells = COLUMNS.map(([, read]) => other && read(other) !== read(row) ? `${read(row)} → ${read(other)}` : read(row))
    return `| ${type} | ${cells.join(' | ')} |`
  })
  return [`**${title}**`, '', `| Operation | ${COLUMNS.map(([name]) => name).join(' | ')} |`, `|---|${COLUMNS.map(() => '---:|').join('')}`, ...rows].join('\n')
}

/** Drilling is listed apart: its plunges are the point of the operation. */
export function report(before: OperationCensus[], after?: OperationCensus[]): string {
  const groups: [string, (type: string) => boolean][] = [
    ['Milling', (type) => !type.startsWith('drilling') && !type.endsWith('(rest)')],
    ['Rest passes', (type) => type.endsWith('(rest)')],
    ['Drilling (each peck counts as a lift and a plunge)', (type) => type.startsWith('drilling')],
  ]
  const pick = (operations: OperationCensus[], keep: (type: string) => boolean) => totalsByType(operations.filter(({ type }) => keep(type)))
  return groups.filter(([, keep]) => before.some(({ type }) => keep(type)))
    .map(([title, keep]) => table(title, pick(before, keep), after && pick(after, keep))).join('\n\n')
}

function loadProject(name: string): Project {
  const fixture = LINK_CENSUS_FIXTURES[name]
  return fixture ? fixture() : normalizeProject(JSON.parse(readFileSync(name, 'utf8')))
}

function option(args: string[], name: string): string | undefined {
  const at = args.indexOf(name)
  if (at < 0) return undefined
  const [, value] = args.splice(at, 2)
  if (value === undefined) throw new Error(`${name} needs a value`)
  return value
}

function positive(args: string[], name: string, fallback: number): number {
  const text = option(args, name)
  const value = text === undefined ? fallback : Number(text)
  if (!(value > 0 && Number.isFinite(value))) throw new Error(`${name} must be a positive number`)
  return value
}

/** Reported names stay free of local folders: repository-relative, or the folder's own name. */
function displayName(file: string): string {
  if (LINK_CENSUS_FIXTURES[file]) return file
  const inside = relative(REPO_ROOT, file).replaceAll('\\', '/')
  return inside.startsWith('..') || resolve(inside) === inside ? `${basename(dirname(file))}/${basename(file)}` : inside
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args[0] === '--compare') {
    if (args.length !== 3) throw new Error('--compare needs two result files')
    const [before, after] = args.slice(1).map((file) => JSON.parse(readFileSync(file, 'utf8')) as Census)
    const pairs = pairRuns(before, after)
    console.log(report(pairs.before, pairs.after))
    if (pairs.unpaired.length) console.log(`\nNot compared:\n${pairs.unpaired.map((line) => `- ${line}`).join('\n')}`)
    return
  }
  // #642 brings shared defaults for these; until it lands they are repeated here.
  const settings = { rapidXY: positive(args, '--rapid-xy', 3000), rapidZ: positive(args, '--rapid-z', 1000), maxCells: positive(args, '--max-cells', 1500) }
  const timeout = positive(args, '--timeout', 150)
  const out = option(args, '--out')
  const work = option(args, '--work')
  const child = option(args, '--child')
  const unknown = args.find((arg) => arg.startsWith('--'))
  if (unknown) throw new Error(`unknown option ${unknown}`)

  if (child) {
    await getManifoldModule()
    writeFileSync(out!, JSON.stringify(measureProject(displayName(child), loadProject(child), settings)))
    return
  }

  const files = args.map((file) => LINK_CENSUS_FIXTURES[file] ? file : resolve(file))
  if (!files.length) {
    const tracked = execFileSync('git', ['ls-files', '-z', '*.camj'], { cwd: REPO_ROOT, encoding: 'utf8' }).split('\0').filter(Boolean)
    files.push(...Object.keys(LINK_CENSUS_FIXTURES), ...tracked.map((file) => join(REPO_ROOT, file)))
  }
  if (work) files.push(...readdirSync(work).filter((name) => name.endsWith('.camj')).sort().map((name) => resolve(work, name)))

  const census: Census = { settings, projects: [], failures: [] }
  const folder = mkdtempSync(join(tmpdir(), 'link-census-'))
  try {
    files.forEach((file, index) => {
      const result = join(folder, `${index}.json`)
      const name = displayName(file)
      console.error(`[${index + 1}/${files.length}] ${name}`)
      // One process per project: a crash or a slow project costs only itself,
      // and generation times do not depend on what ran before.
      const run = spawnSync(process.execPath, [
        ...process.execArgv, fileURLToPath(import.meta.url), '--child', file, '--out', result,
        '--rapid-xy', String(settings.rapidXY), '--rapid-z', String(settings.rapidZ), '--max-cells', String(settings.maxCells),
      ], { timeout: timeout * 1000, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      if (run.status === 0) census.projects.push(JSON.parse(readFileSync(result, 'utf8')))
      else {
        const timedOut = (run.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT'
        const message = run.stderr?.split('\n').find((line) => /Error/.test(line))?.trim()
        census.failures.push({ project: name, reason: timedOut ? `no result within ${timeout} s` : message ?? `exit ${run.status ?? run.signal}` })
      }
    })
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }

  if (out) writeFileSync(out, `${JSON.stringify(census, null, 1)}\n`)
  const all = census.projects.flatMap((project) => project.operations)
  const distinct = distinctOperations(census)
  console.log(report(distinct))
  const cells = distinct.map(({ cell }) => cell)
  console.log(`\n${distinct.length} operations from ${census.projects.length} projects; ${all.length - distinct.length} copies counted once. Cell size ${Math.min(...cells).toFixed(3)} to ${Math.max(...cells).toFixed(3)} mm.`)
  const coarse = census.projects.flatMap(({ project, operations }) => operations.filter((operation) => operation.coarse).map(({ id }) => `${project} ${id}`))
  if (coarse.length) console.log(`Too fine for the grid, counts are poor (raise --max-cells): ${coarse.join(', ')}.`)
  const skipped = new Map<string, number>()
  for (const { reason } of census.projects.flatMap((project) => project.skipped)) skipped.set(reason, (skipped.get(reason) ?? 0) + 1)
  if (skipped.size) console.log(`Skipped: ${[...skipped].map(([reason, count]) => `${count} ${reason}`).join(', ')}.`)
  if (census.failures.length) console.log(`\nFailed:\n${census.failures.map(({ project, reason }) => `- ${project}: ${reason}`).join('\n')}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}
