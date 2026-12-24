/**
 * Import a relief STL, rough and finish it, and simulate the cut (issue #1505).
 *
 *   npx tsx scripts/simulate-relief.ts RELIEF.stl OUT_DIR [--tip 1] [--spacing 0.25] [--detail 2000] [--name relief]
 *
 * Runs the app's own import, toolpath and model-verification code without the
 * browser: a 6 mm flat end mill roughs with 0.5 mm left, then a 5 degree
 * tapered ball (tip radius 0.25, 0.5 or 1 mm, from the bundled library)
 * finishes in parallel passes. The stock is exactly the size of the model and
 * there are no clamps.
 *
 * Writes NAME.camj, NAME.json (move counts, time at the programmed feeds
 * without rapids or acceleration, warnings, deviation summary) and raw height
 * grids that the photo-to-relief skill's compare.py turns into pictures.
 *
 * The STL may show a real person. Keep OUT_DIR outside the repository.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

import { internalReplayItem } from '../src/app/verify/verifyRun'
import { importModelFile } from '../src/components/project/importModelFile'
import { loadImportedTriangleMesh } from '../src/engine/importedMesh'
import { verifyAgainstModel } from '../src/engine/simulation/modelDeviation'
import { computeOperationToolpath } from '../src/engine/toolpaths/generateOperation'
import { spacingToScallopHeight } from '../src/engine/toolpaths/scallopHeight'
import type { SimulationReplayItem } from '../src/engine/simulation/types'
import type { ToolpathResult } from '../src/engine/toolpaths/types'
import { useProjectStore } from '../src/store/projectStore'
import { newProject, rectProfile, type Operation, type Tool } from '../src/types/project'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    tip: { type: 'string', default: '1' },
    spacing: { type: 'string', default: '0.25' },
    detail: { type: 'string', default: '2000' },
    name: { type: 'string', default: 'relief' },
  },
})
const [stlPath, outDir] = positionals
if (!stlPath || !outDir) {
  console.error('Usage: npx tsx scripts/simulate-relief.ts RELIEF.stl OUT_DIR [--tip 1] [--spacing 0.25] [--detail 2000] [--name relief]')
  process.exit(1)
}
const tip = Number(values.tip)
const spacing = Number(values.spacing)
const detail = Number(values.detail)
const scallop = spacingToScallopHeight(tip, spacing)
if (scallop === null || !(scallop > 0) || !(detail > 0)) throw new Error('--tip, --spacing and --detail must be positive, with spacing under the tip diameter')

function libraryTool(match: (tool: Tool) => boolean): Omit<Tool, 'id'> {
  const parsed = JSON.parse(readFileSync(join(import.meta.dirname, '../public/tool-library.json'), 'utf8')) as Tool[] | { tools: Tool[] }
  const found = (Array.isArray(parsed) ? parsed : parsed.tools).find((tool) => tool.units === 'mm' && match(tool))
  if (!found) throw new Error('No matching tool in the bundled library')
  const { id: _id, ...tool } = found
  void _id
  return tool
}

function feedMinutes(result: ToolpathResult, operation: Operation): number {
  let minutes = 0
  for (const move of result.moves) {
    if (move.kind === 'rapid') continue
    const length = Math.hypot(move.to.x - move.from.x, move.to.y - move.from.y, move.to.z - move.from.z)
    minutes += length / (move.kind === 'plunge' ? operation.plungeFeed : operation.feed * (move.feedScale ?? 1))
  }
  return minutes
}

const store = () => useProjectStore.getState()
const file = readFileSync(stlPath)
const buffer = new Uint8Array(file).buffer
const mesh = loadImportedTriangleMesh('stl', buffer, 'none')
if (!mesh) throw new Error('Cannot read the STL')
const { bounds } = mesh

store().createNewProject(newProject(values.name, 'mm'), values.name)
store().setStock({
  ...store().project.stock,
  profile: rectProfile(0, 0, bounds.maxX - bounds.minX, bounds.maxY - bounds.minY),
  thickness: bounds.maxZ - bounds.minZ,
})
const featureIds = await importModelFile({
  modelFormat: 'stl', modelBuffer: buffer, fileName: `${values.name}.stl`, projectUnits: 'mm', sourceUnits: 'mm',
  axisSwap: 'none', silhouetteZSteps: '', onProgress: () => {}, notify: (message) => console.warn(message),
})

const [roughTool, finishTool] = store().importTools([
  libraryTool((tool) => tool.type === 'flat_endmill' && tool.diameter === 6),
  libraryTool((tool) => tool.type === 'tapered_ball_endmill' && tool.tipRadius === tip && tool.taperAngle === 5),
])
const target = { source: 'features' as const, featureIds }
const rough = store().addOperation('rough_surface', 'rough', target)
const finish = store().addOperation('finish_surface', 'finish', target)
if (!rough || !finish) throw new Error('The operations were refused')
const cutting = (id: string) => {
  const tool = store().project.tools.find((entry) => entry.id === id)!
  return { toolRef: id, stepdown: tool.defaultStepdown, feed: tool.defaultFeed, plungeFeed: tool.defaultPlungeFeed, rpm: tool.defaultRpm }
}
store().updateOperation(rough, { ...cutting(roughTool), stepover: 0.4, stockToLeaveAxial: 0.5, stockToLeaveRadial: 0.5 })
store().updateOperation(finish, {
  ...cutting(finishTool), pocketPattern: 'parallel', pocketAngle: 0, stepover: spacing / (2 * tip), finishScallopHeight: scallop,
})

mkdirSync(outDir, { recursive: true })
const { project } = store()
writeFileSync(join(outDir, `${values.name}.camj`), store().saveProject())

const items: SimulationReplayItem[] = []
const operations = []
for (const id of [rough, finish]) {
  const operation = project.operations.find((entry) => entry.id === id)!
  const result = computeOperationToolpath(project, operation)?.result
  const item = result && internalReplayItem(project, operation, result)
  if (!item) throw new Error(`No toolpath for ${operation.name}`)
  items.push(item)
  operations.push({ name: operation.name, moves: result.moves.length, feedMinutes: feedMinutes(result, operation), warnings: result.warnings })
}

const simulated = await verifyAgainstModel({ project, items, detailCells: detail, tolerance: 0.1 })
if (simulated.status !== 'verified') throw new Error(`Not verified: ${simulated.reason}`)
const { grid, target: model } = simulated
for (const [kind, heights] of [['cut', grid.topZ], ['model', model]] as const) {
  writeFileSync(join(outDir, `${values.name}-${kind}.f32`), Buffer.from(heights.buffer, heights.byteOffset, heights.byteLength))
}
const report = {
  size: [bounds.maxX - bounds.minX, bounds.maxY - bounds.minY, bounds.maxZ - bounds.minZ],
  tip, spacing, operations, summary: simulated.summary, tolerance: simulated.tolerance,
  grid: { cols: grid.cols, rows: grid.rows, cellSize: grid.cellSize },
}
writeFileSync(join(outDir, `${values.name}.json`), JSON.stringify(report, null, 2))
console.log(JSON.stringify(report, null, 2))
