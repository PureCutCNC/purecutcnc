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

import ClipperLib from 'clipper-lib'
import type { Operation, Point, Project } from '../../types/project'
import { findOperationTool, supportsTaperedBall } from '../../toolPolicy'
import { bowlTrayReach } from '../../bowlTrayGeometry'
import { effectiveToolTipRadius } from '../../taperedBallGeometry'
import { cutterSurfaceZ } from '../simulation/tools'
import { isRestSource, linkedRestSettings, linkedSurfaceRestSettings } from '../operations/operationChains'
import type { SurfaceRestInput } from './roughSurfaceRest3d'
import { DEFAULT_CLIPPER_SCALE, fromClipperPath, normalizeToolForProject, toClipperPath } from './geometry'
import type { ClosedGuideFragment } from './guideFragments'
import { differenceClipperPaths, intersectClipperPaths, unionClipperPaths } from './modelProtection'
import { buildMaskFromClipperPaths } from './regions'
import { resolveRegionDomainCurve } from './regionDomain'
import { precedingSurfaceStockOperations, type SurfaceStockSourcePass } from './surfaceStockMap'
import type { ClipperPath, GeneratedRestRegion, NormalizedTool, ToolpathMove, ToolpathResult } from './types'
import type { ToolpathWarning } from './warningCodes'
import { warningSeverity } from './warningCodes'

const GRID = 1 / DEFAULT_CLIPPER_SCALE
const SWEEP_TOLERANCE = 4 * GRID

type RestPathGenerator = (operation: Operation, domain?: LinkedRestDomain) => ToolpathResult | null

interface CutCoverage {
  radius: number
  atDepth(z: number): ClipperPath[]
}

function offset(paths: ClipperPath[], radius: number, end: number): ClipperPath[] {
  if (paths.length === 0 || radius <= GRID) return []
  const offsetter = new ClipperLib.ClipperOffset(2, 1)
  offsetter.AddPaths(paths, ClipperLib.JoinType.jtRound, end)
  const result: ClipperPath[] = []
  offsetter.Execute(result, radius * DEFAULT_CLIPPER_SCALE)
  return result
}

function profileRadius(tool: NormalizedTool, tipZ: number, z: number): number {
  if (tipZ > z + GRID / 10) return 0
  if (tool.bowlTray) return bowlTrayReach(tool.bowlTray, z - tipZ)
  const heightAt = (r: number) => cutterSurfaceZ(tool.type, tool.radius, tipZ, r, tool.vBitAngle)
  const outer = heightAt(tool.radius)
  if (outer === null) return 0
  if (outer <= z + GRID / 10) return tool.radius
  let lower = 0
  let upper = tool.radius
  while (upper - lower > GRID) {
    const r = (upper + lower) / 2
    if ((heightAt(r) ?? Infinity) <= z) lower = r
    else upper = r
  }
  return lower
}

/** Sweep a conservative cutter cross section over the part of a cut that reaches z. */
function sweptMovesAtDepth(moves: readonly ToolpathMove[], tool: NormalizedTool, z: number): ClipperPath[] {
  const pathsByRadius = new Map<number, ClipperPath[]>()
  let active: { radius: number; points: ClipperPath } | undefined
  for (const move of moves) {
    if (move.kind === 'rapid' || move.kind === 'plunge'
      || (move.from.x === move.to.x && move.from.y === move.to.y)
      || Math.min(move.from.z, move.to.z) > z + GRID / 10) {
      active = undefined
      continue
    }
    let { from, to } = move
    if (Math.max(from.z, to.z) > z + GRID / 10) {
      const t = (z - from.z) / (to.z - from.z)
      const atDepth = { x: from.x + t * (to.x - from.x), y: from.y + t * (to.y - from.y), z }
      if (from.z > z) from = atDepth
      else to = atDepth
    }
    const radius = Math.floor(profileRadius(tool, Math.max(from.z, to.z), z) / GRID) * GRID
    if (radius <= GRID) {
      active = undefined
      continue
    }
    const [first, last] = toClipperPath([from, to])
    const tail = active?.points.at(-1)
    if (active?.radius === radius && tail?.X === first.X && tail.Y === first.Y) {
      active.points.push(last)
    } else {
      const points = [first, last]
      const paths = pathsByRadius.get(radius)
      if (paths) paths.push(points)
      else pathsByRadius.set(radius, [points])
      active = { radius, points }
    }
  }
  const swept: ClipperPath[] = []
  for (const [radius, paths] of pathsByRadius) {
    // Identical XY contours often repeat at every stepdown. Offset their
    // common sweep once, even when many levels reach this depth slice.
    const unique = new Map(paths.map((path) => [path.map(({ X, Y }) => X + ',' + Y).join(';'), path]))
    for (const path of offset([...unique.values()], radius, ClipperLib.EndType.etOpenRound)) swept.push(path)
  }
  return unionClipperPaths(swept)
}

function coverageFor(result: ToolpathResult, tool: NormalizedTool): CutCoverage {
  const byDepth = new Map<number, ClipperPath[]>()
  return {
    radius: tool.radius,
    atDepth(z) {
      const cached = byDepth.get(z)
      if (cached) return cached
      const covered = sweptMovesAtDepth(result.moves, tool, z)
      byDepth.set(z, covered)
      return covered
    },
  }
}

export interface LinkedRestDomain {
  area(z: number, eligible: ClipperPath[], centres: ClipperPath[]): ClipperPath[]
  curves(z: number, fragments: ClosedGuideFragment[]): ClosedGuideFragment[]
  surfaceRest?: SurfaceRestInput
}

function remainingAreas(
  previous: readonly CutCoverage[],
  toolRadius: number,
  generated: Map<number, ClipperPath[]>,
): LinkedRestDomain {
  const coveredByLevel = new Map<number, ClipperPath[]>()
  const remaining = (z: number, eligible: ClipperPath[]): ClipperPath[] => {
    let covered = coveredByLevel.get(z)
    if (!covered) {
      const union = unionClipperPaths(previous.flatMap((pass) => pass.atDepth(z)))
      // Suppress integer-grid and tessellation crumbs. The overlap below
      // still brings the cutter into the previous pass at a real handoff.
      covered = offset(union, SWEEP_TOLERANCE, ClipperLib.EndType.etClosedPolygon)
      coveredByLevel.set(z, covered)
    }
    return differenceClipperPaths(eligible, covered)
  }
  const remember = (z: number, paths: ClipperPath[]) => {
    if (paths.length === 0) return
    generated.set(z, unionClipperPaths([...(generated.get(z) ?? []), ...paths]))
  }
  return {
    area(z, eligible, centres) {
      if (centres.length === 0) return []
      const residual = remaining(z, eligible)
      const search = offset(residual, toolRadius + SWEEP_TOLERANCE, ClipperLib.EndType.etClosedPolygon)
      const allowed = intersectClipperPaths(centres, search)
      if (allowed.length > 0) {
        const reachable = offset(allowed, toolRadius, ClipperLib.EndType.etClosedPolygon)
        remember(z, intersectClipperPaths(residual, reachable))
      }
      return allowed
    },
    curves(z, fragments) {
      const guidePaths = fragments.map(({ points, closed }) => (
        toClipperPath(closed ? [...points, points[0]] : points)
      ))
      // The edge generators already account for the wall, manual Regions,
      // and obstacles. Only the swept corridor of their legal guide is eligible.
      const eligible = offset(guidePaths, toolRadius, ClipperLib.EndType.etOpenRound)
      const residual = remaining(z, eligible)
      const allowed = offset(residual, toolRadius + SWEEP_TOLERANCE, ClipperLib.EndType.etClosedPolygon)
      const mask = buildMaskFromClipperPaths(allowed)
      if (!mask) return []
      const clipped = fragments.flatMap(({ points, closed }) => resolveRegionDomainCurve(points, closed, mask, 0))
      if (clipped.length > 0) remember(z, residual)
      return clipped
    },
  }
}

function blocked(operation: Operation, warning: ToolpathWarning): ToolpathResult {
  return { operationId: operation.id, moves: [], warnings: [warning], bounds: null }
}

function hasCut(result: ToolpathResult): boolean {
  return result.moves.some(({ kind, from, to }) => kind === 'cut' && (from.x !== to.x || from.y !== to.y))
}

function generatedRegions(levels: Map<number, ClipperPath[]>): GeneratedRestRegion[] {
  return [...levels.entries()].sort(([a], [b]) => b - a).map(([z, paths]) => ({
    z,
    loops: paths.map((path): Point[] => fromClipperPath(path)),
  }))
}

/** Resolve the prefix once in the same top-down setup frame as the requested pass. */
export function generateLinkedRest(
  project: Project,
  operation: Operation,
  prefix: readonly Operation[],
  generate: RestPathGenerator,
): ToolpathResult {
  const root = prefix[0]
  const invalid = (name: string) => blocked(operation, {
    code: 'restChainInvalidPass',
    params: { operation: name },
  })
  if (!root || !isRestSource(root)
    || (root.kind !== 'pocket' && root.kind !== 'rough_surface' && root.edgeStrategy === 'trochoidal')) {
    return invalid(root?.name ?? operation.name)
  }

  const isRoughSurfaceChain = root.kind === 'rough_surface'
  const priorSurfacePasses: SurfaceStockSourcePass[] = []
  if (isRoughSurfaceChain) {
    const precedingLastRoughByRoot = new Map<string, { operation: Operation; tool: NormalizedTool }>()
    for (const precedingOp of precedingSurfaceStockOperations(project, operation)) {
      const precedingToolRecord = findOperationTool(project, precedingOp)
      if (!precedingToolRecord) continue
      const precedingTool = normalizeToolForProject(precedingToolRecord, project)
      let precedingResult: ToolpathResult | null = null
      if (precedingOp.chainLink && precedingOp.kind === 'rough_surface') {
        const opRoot = project.operations.find((candidate) => candidate.id === precedingOp.chainLink!.rootId)
        const prevRough = opRoot ? precedingLastRoughByRoot.get(opRoot.id) : undefined
        if (!opRoot || !prevRough) continue
        const settings = linkedSurfaceRestSettings(opRoot, precedingOp)
        precedingResult = generate(settings, {
          area: () => [],
          curves: () => [],
          surfaceRest: {
            priorPasses: [...priorSurfacePasses],
            previousPass: prevRough,
            hasPrecedingRough: true,
          },
        })
        if (precedingResult) {
          precedingLastRoughByRoot.set(opRoot.id, { operation: settings, tool: precedingTool })
        }
      } else {
        precedingResult = generate(precedingOp)
        if (precedingResult && precedingOp.kind === 'rough_surface') {
          precedingLastRoughByRoot.set(precedingOp.id, { operation: precedingOp, tool: precedingTool })
        }
      }
      if (precedingResult && precedingResult.moves.length > 0) {
        priorSurfacePasses.push({ tool: precedingTool, moves: precedingResult.moves })
      }
    }
  }

  const previous: CutCoverage[] = []
  let previousTipRadius: number | undefined
  let previousRoughPass: { operation: Operation; tool: NormalizedTool; tipRadius: number } | undefined
  for (const pass of [...prefix, operation]) {
    const toolRecord = findOperationTool(project, pass)
    if (!toolRecord) return pass === operation ? blocked(operation, { code: 'noToolAssigned' }) : invalid(pass.name)
    const tool = normalizeToolForProject(toolRecord, project)
    const tipRadius = effectiveToolTipRadius(tool)
    if (!Number.isFinite(tool.radius) || tool.radius <= GRID
      || !Number.isFinite(tipRadius) || tipRadius <= GRID || tool.type === 'drill') {
      return invalid(pass.name)
    }
    if (isRoughSurfaceChain) {
      if (tool.type === 'tapered_ball_endmill' && (!tool.taperedBall || !supportsTaperedBall(project, pass))) {
        return invalid(pass.name)
      }
      if (pass !== root && (pass.chainLink?.role !== 'rest' || pass.kind !== 'rough_surface')) {
        return invalid(pass.name)
      }
      if (previousRoughPass !== undefined) {
        const smallerTool = tipRadius < previousRoughPass.tipRadius - 1e-9
        if (!smallerTool) {
          return blocked(operation, { code: 'restChainSmallerTool', params: { operation: pass.name } })
        }
      }
    } else {
      if (pass !== root && (pass.chainLink?.role !== 'rest' || pass.kind !== root.kind)) return invalid(pass.name)
      if (previousTipRadius !== undefined && tipRadius >= previousTipRadius) {
        return blocked(operation, { code: 'restChainSmallerTool', params: { operation: pass.name } })
      }
    }
    const settings = pass === root ? pass : linkedRestSettings(root, pass)
    const levels = new Map<number, ClipperPath[]>()
    const domain: LinkedRestDomain | undefined = pass === root
      ? undefined
      : isRoughSurfaceChain
        ? {
            area: () => [],
            curves: () => [],
            surfaceRest: {
              priorPasses: [...priorSurfacePasses],
              previousPass: { operation: previousRoughPass!.operation, tool: previousRoughPass!.tool },
              hasPrecedingRough: true,
            },
          }
        : remainingAreas(previous, tool.bowlTray?.flatRadius ?? tool.radius, levels)
    const result = generate(settings, domain)
    if (!result || (pass === root && !hasCut(result))) return invalid(pass.name)
    if (pass !== operation && result.collidingMoveIndices?.length) return invalid(pass.name)
    if (result.warnings.some((warning) => warningSeverity(warning.code) === 'error'
      || warning.code === 'noToolAssigned' || warning.code === 'stepdownPositive'
      || warning.code === 'operationStepoverRatioRange' || warning.code === 'toolDiameterPositive')) {
      return pass === operation ? result : invalid(pass.name)
    }
    if (pass === operation) {
      return isRoughSurfaceChain ? result : { ...result, generatedRestRegions: generatedRegions(levels) }
    }
    if (isRoughSurfaceChain) {
      priorSurfacePasses.push({ tool, moves: result.moves })
      previousRoughPass = { operation: settings, tool, tipRadius }
    } else {
      previousTipRadius = tipRadius
      previous.push(coverageFor(result, tool))
    }
  }
  return invalid(operation.name)
}
