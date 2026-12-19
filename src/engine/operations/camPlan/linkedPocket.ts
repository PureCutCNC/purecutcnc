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
import { activeSetup } from '../../../store/helpers/activeFace'
import { defaultOperationForTarget } from '../../../store/helpers/operationDefaults'
import { defaultTool, isTrochoidalPocket, type Operation, type Project } from '../../../types/project'
import type { Units } from '../../../utils/units'
import { translate } from '../../../i18n/store'
import { isFlatBottomVCarveTarget, linkedRestSettings } from '../operationChains'
import { setupFace } from '../../setupOrientation'
import { withoutUnreachableSubtracts } from '../../setupTargets'
import { offsetPathsWithCurves } from '../../toolpaths/curveChordEvidence'
import { pathsForRegions } from '../../toolpaths/flatBottomVCarveTarget'
import { DEFAULT_CLIPPER_SCALE } from '../../toolpaths/geometry'
import { differenceClipperPaths, intersectClipperPaths, unionClipperPaths } from '../../toolpaths/modelProtection'
import { buildInsetRegions } from '../../toolpaths/pocket'
import { resolvePocketRegions } from '../../toolpaths/resolver'
import { resolveTrochoidalGeometry } from '../../toolpaths/trochoidalPath'
import { computeOperationToolpath } from '../../toolpaths/generateOperation'
import type { ClipperPath, ResolvedPocketBand, ToolpathResult } from '../../toolpaths/types'
import { warningSeverity } from '../../toolpaths/warningCodes'
import { camPlanRoughStockToLeave, materiallySmallerCamPlanTools, operationWithSuggestedTool, rankCamPlanTools, toolChoiceReason } from './toolPlanning'
import { camPlanSetupProject } from './setupPlanning'
import type { CamPlanDraft, CamPlanOperationDraft, CamPlanTool } from './types'

const flatTools = ['flat_endmill'] as const
const vBits = ['v_bit'] as const

function pocketFinish(plan: CamPlanDraft, root: CamPlanOperationDraft): CamPlanOperationDraft | undefined {
  return plan.operations.find((draft) => draft.chain?.rootKey === root.key && draft.chain.role === 'required')
    ?? plan.operations.find((draft) => !draft.chain && !draft.rest && draft.operation.kind === 'pocket'
      && draft.operation.pass === 'finish' && draft.dependencies.includes(root.key)
      && draft.coveredFeatureIds.length === root.coveredFeatureIds.length
      && draft.coveredFeatureIds.every((id) => root.coveredFeatureIds.includes(id)))
}

export function canChoosePocketFinish(project: Project, plan: CamPlanDraft, root: CamPlanOperationDraft): boolean {
  return !root.chain && root.operation.kind === 'pocket' && root.operation.pass === 'rough'
    && project.meta.projectType !== 'plasma'
    && !!pocketFinish(plan, root) && isFlatBottomVCarveTarget(project, root.operation.target)
}

function withTool(draft: CamPlanOperationDraft, candidate: CamPlanTool, limit: number | null): CamPlanOperationDraft {
  return {
    ...draft,
    operation: operationWithSuggestedTool(draft.operation, candidate, new Set(draft.userOverrides)),
    toolReason: toolChoiceReason(candidate, draft.operation.kind, limit, false),
  }
}

export function choosePocketFinish(project: Project, plan: CamPlanDraft, rootKey: string, flatBottom: boolean): CamPlanDraft {
  const root = plan.operations.find((draft) => draft.key === rootKey)
  if (!root || !canChoosePocketFinish(project, plan, root) || !!root.operation.flatBottomVCarve === flatBottom) return plan
  const previous = pocketFinish(plan, root)!
  const context = camPlanSetupProject(project)
  const target = root.operation.target
  const kind = flatBottom ? 'v_carve_medial' : 'pocket'
  const depth = root.requiredCutDepth ?? 0
  const preferred = flatBottom ? flatTools : undefined
  const ranked = rankCamPlanTools(context, 'pocket', target, plan.tools, depth, new Set(), root.maximumToolDiameter, preferred)
  const clearance = ranked.tools.find(({ id }) => id === root.operation.toolRef) ?? ranked.tools[0]
  const finishTools = flatBottom
    ? plan.tools.filter(({ tool }) => tool.type === 'v_bit' && tool.diameter > 0 && tool.vBitAngle != null
      && tool.vBitAngle > 0 && tool.vBitAngle < 180 && (tool.maxCutDepth <= 0 || tool.maxCutDepth >= depth))
      .sort((a, b) => Number(b.source === 'existing') - Number(a.source === 'existing')
        || a.tool.diameter - b.tool.diameter || a.id.localeCompare(b.id))
    : ranked.tools
  const finishTool = flatBottom ? finishTools[0] : clearance
  const allowance = flatBottom ? 0 : camPlanRoughStockToLeave(project.meta.units)
  const nextRoot: CamPlanOperationDraft = {
    ...root,
    operation: {
      ...root.operation,
      name: flatBottom ? translate('cam.opDesc.flatBottomVCarve.title')
        : defaultOperationForTarget(context, 'pocket', 'rough', target, 0).name,
      toolRef: clearance?.id ?? null,
      flatBottomVCarve: flatBottom ? {} : undefined,
      arcFittingEnabled: flatBottom ? false : undefined,
      stockToLeaveAxial: allowance,
      stockToLeaveRadial: allowance,
    },
    preferredToolTypes: preferred,
    toolOptions: ranked.tools.map(({ id }) => id),
    hardError: clearance ? null : translate('cam.plan.missingTool'),
  }
  if (clearance && clearance.id !== root.operation.toolRef) {
    nextRoot.operation = operationWithSuggestedTool(nextRoot.operation, clearance, new Set(root.userOverrides))
    nextRoot.toolReason = toolChoiceReason(clearance, 'pocket', ranked.maximumDiameter, false)
  }
  let finish: CamPlanOperationDraft = {
    ...previous,
    enabled: flatBottom ? root.enabled : previous.enabled,
    operation: {
      ...defaultOperationForTarget(context, kind, 'finish', target, 0, {
        tool: finishTool?.tool ?? defaultTool(project.meta.units, 1),
        toolRef: finishTool?.id ?? null,
      }),
      id: previous.key,
      setupId: root.operation.setupId,
      ...(flatBottom ? { name: translate('cam.plan.vBitWallFinish'), arcFittingEnabled: false } : {}),
    },
    rationale: translate(flatBottom ? 'cam.plan.vBitWallRationale' : 'cam.plan.pocketFinishRationale'),
    toolReason: finishTool ? toolChoiceReason(finishTool, kind, null, false) : translate('cam.plan.missingTool'),
    toolOptions: finishTools.map(({ id }) => id),
    preferredToolTypes: flatBottom ? vBits : undefined,
    maximumToolDiameter: flatBottom ? null : ranked.maximumDiameter,
    requiredCutDepth: depth,
    dependencies: [root.key],
    chain: flatBottom ? { rootKey, role: 'required' } : undefined,
    hardError: finishTool ? null : translate('cam.plan.missingTool'),
    staleReason: null,
    userOverrides: [],
  }
  if (flatBottom && root.enabled && clearance && finishTools.length > 1) {
    const previewContext = previewProject(project, plan.tools)
    for (const candidate of finishTools) {
      const choice = withTool(finish, candidate, null)
      const path = preview(previewContext, nextRoot, [choice], choice)
      if (pathCuts(path) && !path.warnings.some(({ code }) => code === 'flatBottomWallIncomplete')) {
        finish = choice
        break
      }
    }
  }
  const revised = {
    ...plan,
    operations: plan.operations.map((draft) => draft === root ? nextRoot : draft === previous ? finish : draft),
  }
  return reconcileLinkedPocket(project, revised, rootKey)
}

function previewProject(project: Project, tools: CamPlanTool[]): Project {
  const setup = activeSetup(project)
  return {
    ...project,
    setups: project.setups.some(({ id }) => id === setup.id) ? project.setups : [...project.setups, setup],
    tools: [...project.tools, ...tools.filter(({ source }) => source === 'library').map(({ tool }) => tool)],
  }
}

function preview(project: Project, root: CamPlanOperationDraft, passes: CamPlanOperationDraft[], requested: CamPlanOperationDraft) {
  const operations = [root, ...passes].map((draft): Operation => ({
    ...draft.operation,
    id: draft.key,
    enabled: true,
    chainLink: draft.chain ? { rootId: root.key, role: draft.chain.role } : undefined,
  }))
  const operation = operations.find(({ id }) => id === requested.key)!
  return computeOperationToolpath({ ...project, operations: [...project.operations, ...operations] }, operation)?.result
}

function pathCuts(path: ToolpathResult | undefined): path is ToolpathResult {
  return !!path && path.moves.some(({ kind }) => kind === 'cut')
    && !path.collidingMoveIndices?.length
    && !path.warnings.some(({ code }) => warningSeverity(code) === 'error')
}

function restDraft(
  root: CamPlanOperationDraft,
  count: number,
  previous: CamPlanOperationDraft | undefined,
  candidates: CamPlanTool[],
): CamPlanOperationDraft {
  const key = `${root.key}:rest:${count}`
  const { flatBottomVCarve: _flatBottom, ...operation } = root.operation
  const chain = { rootKey: root.key, role: 'rest' } as const
  return {
    ...root,
    chain,
    restExcluded: previous?.restExcluded,
    enabled: root.enabled && !previous?.restExcluded,
    key,
    operation: previous?.operation ?? {
      ...operation,
      id: key,
      name: translate('cam.plan.linkedRestPass', { count }),
      stockToLeaveAxial: 0,
      stockToLeaveRadial: 0,
      toolRef: null,
    },
    rationale: translate('cam.plan.linkedRestRationale'),
    toolOptions: candidates.map(({ id }) => id),
    dependencies: [root.key],
    hardError: null,
    userOverrides: previous?.userOverrides ?? [],
  }
}

// Compare reachable stock per resolved depth band. Tracing every move here
// would make opening CAM Plan cost as much as generating all candidate paths.
function pocketCoverage(bands: ResolvedPocketBand[], operation: Operation, candidate: CamPlanTool, units: Units): ClipperPath[][] {
  const { diameter } = candidate.tool
  const radius = isTrochoidalPocket(operation)
    ? Math.max(diameter / 2, resolveTrochoidalGeometry(operation, diameter).cutWidth / 2 + diameter * 0.01)
    : diameter / 2
  return bands.map((band) => {
    if (band.bottomZ + operation.stockToLeaveAxial >= band.topZ) return []
    const centres = band.regions.flatMap((region) => buildInsetRegions(region, radius + operation.stockToLeaveRadial, units))
    const reachable = offsetPathsWithCurves(pathsForRegions(centres), radius * DEFAULT_CLIPPER_SCALE, ClipperLib.JoinType.jtRound)
    return intersectClipperPaths(reachable, pathsForRegions(band.regions))
  })
}

function addsPocketCoverage(covered: ClipperPath[][], next: ClipperPath[][]): boolean {
  return next.some((paths, index) => {
    // Ignore Clipper rounding and tessellation crumbs at a shared wall.
    const padded = offsetPathsWithCurves(covered[index], 4, ClipperLib.JoinType.jtRound)
    return differenceClipperPaths(paths, padded)
      .some((path) => Math.abs(ClipperLib.Clipper.Area(path)) > 16)
  })
}

export function reconcileLinkedPocket(project: Project, plan: CamPlanDraft, rootKey: string): CamPlanDraft {
  const root = plan.operations.find((draft) => draft.key === rootKey)
  if (!root || root.chain || root.operation.kind !== 'pocket' || root.operation.pass !== 'rough') return plan
  const previousPasses = plan.operations.filter((draft) => draft.chain?.rootKey === rootKey && draft.chain.role === 'rest')
  const finish = root.operation.flatBottomVCarve ? pocketFinish(plan, root) : undefined
  const setupProject = camPlanSetupProject(project)
  const ranked = rankCamPlanTools(setupProject, 'pocket', root.operation.target, plan.tools,
    root.requiredCutDepth ?? 0, new Set(), undefined, finish ? flatTools : undefined)
  const context = previewProject(project, plan.tools)
  const passes: CamPlanOperationDraft[] = []
  const excludedDiameters = new Set<number>()
  const flatDrafts = finish ? [finish] : []
  let sourceTool = plan.tools.find(({ id }) => id === root.operation.toolRef)

  if (root.enabled && !root.hardError && (!finish || finish.operation.toolRef) && sourceTool) {
    const face = setupFace(activeSetup(project))
    const bands = finish ? [] : resolvePocketRegions(withoutUnreachableSubtracts(setupProject, face), root.operation).bands
    let covered = finish ? [] : pocketCoverage(bands, root.operation, sourceTool, project.meta.units)
    const canClear = !!finish || covered.some((paths) => paths.length > 0)
    for (let index = 0; sourceTool && canClear; index += 1) {
      const key = `${rootKey}:rest:${index + 1}`
      const previous = previousPasses.find((draft) => draft.key === key)
      if (previous?.restExcluded) {
        const excluded = plan.tools.find(({ id }) => id === previous.operation.toolRef)
        if (excluded) excludedDiameters.add(excluded.tool.diameter)
        passes.push({ ...previous, enabled: false })
        continue
      }
      const previousDiameter = sourceTool.tool.diameter
      const compatible = ranked.tools.filter(({ tool }) => tool.diameter < previousDiameter
        && !excludedDiameters.has(tool.diameter))
      const recommended = materiallySmallerCamPlanTools(sourceTool, compatible)
      const selectedTool = compatible.find(({ id }) => id === previous?.operation.toolRef)
      const draft = restDraft(root, index + 1, previous, recommended)
      const fixedTool = previous?.userOverrides.includes('toolRef')
      const choices = fixedTool ? (selectedTool ? [selectedTool] : [])
        : excludedDiameters.size > 0 && selectedTool
          ? [selectedTool, ...recommended.filter((candidate) => candidate !== selectedTool)]
          : recommended
      let selected: CamPlanTool | undefined
      for (const candidate of choices) {
        const test = withTool(draft, candidate, ranked.maximumDiameter)
        if (finish) {
          const path = preview(context, root, [...passes.filter(({ enabled }) => enabled), test, ...flatDrafts], test)
          if (!pathCuts(path) || !path.generatedRestRegions?.length) continue
        } else {
          const next = pocketCoverage(bands, linkedRestSettings(root.operation, test.operation), candidate, project.meta.units)
          if (!addsPocketCoverage(covered, next)) continue
          covered = covered.map((paths, band) => unionClipperPaths([...paths, ...next[band]]))
        }
        selected = candidate
        passes.push(test)
        break
      }
      if (!selected) {
        if (fixedTool) passes.push({ ...draft, hardError: translate('cam.plan.linkedRestToolConflict') })
        break
      }
      sourceTool = selected
    }
  } else {
    passes.push(...previousPasses.map((draft) => ({ ...draft, enabled: root.enabled && !draft.restExcluded })))
  }

  const activePasses = passes.filter(({ enabled }) => enabled)
  let checkedFinish = finish
  if (finish && root.enabled && !root.hardError && root.operation.toolRef && finish.operation.toolRef && !activePasses.some(({ hardError }) => hardError)) {
    const result = preview(context, root, [...activePasses, finish], finish)
    checkedFinish = {
      ...finish,
      hardError: pathCuts(result) ? null : translate('cam.plan.flatBottomUnusable'),
    }
  }
  return {
    ...plan,
    operations: plan.operations.flatMap((draft) => {
      if (draft.chain?.rootKey === rootKey) return []
      return draft === root ? [root, ...passes, ...(checkedFinish ? [checkedFinish] : [])] : [draft]
    }),
  }
}

export function toggleLinkedPocket(project: Project, plan: CamPlanDraft, key: string, enabled: boolean): CamPlanDraft {
  const draft = plan.operations.find((entry) => entry.key === key)
  if (!draft || draft.chain?.role === 'required') return plan
  const rootKey = draft.chain?.rootKey ?? key
  const revised = {
    ...plan,
    operations: plan.operations.map((entry) => {
      if (entry === draft) return { ...entry, enabled, ...(draft.chain ? { restExcluded: !enabled } : {}) }
      if (entry.chain?.rootKey === key) return { ...entry, enabled: enabled && !entry.restExcluded }
      return entry
    }),
  }
  return reconcileLinkedPocket(project, revised, rootKey)
}
