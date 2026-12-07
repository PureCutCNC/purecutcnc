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

import { activeFace, activeSetup } from './activeFace'
import type { CamPlanDraft, CamPlanOperationDraft } from '../../engine/operations/camPlan/types'
import { camPlanProjectFingerprint } from '../../engine/operations/camPlan/createCamPlan'
import { uniqueName } from '../../import'
import { inferFeatureKind, type FeatureFolder, type Operation, type OperationTarget, type Project, type SketchFeature, type Tab } from '../../types/project'
import { createDefinitionForFeature, createFeatureInstance } from './featureDefinitions'
import { nextUniqueGeneratedId } from './ids'
import { normalizeFeatureZRange, syncFeatureTreeProject } from './normalize'
import { uniqueFolderName } from './naming'
import { isOperationTargetValid, toolMatchesTemplate } from './operationDefaults'
import { flatBottomVCarveChain, isFlatBottomVCarveTarget, operationChainPrefix } from '../../engine/operations/operationChains'
import { normalizeToolForProject } from '../../engine/toolpaths/geometry'
import { realizeProvisionalSetup } from './provisionalSetup'
import { setupGenerationBlock, targetAllowedInSetup } from '../../engine/setupTargets'

export type CamPlanMaterializationResult =
  | { ok: true; project: Project; operationIds: string[] }
  | { ok: false; reason: 'stale' | 'invalid'; message: string }

function importReferencedTools(project: Project, plan: CamPlanDraft, enabled: CamPlanOperationDraft[]): {
  project: Project
  toolIds: Map<string, string>
} {
  let next = project
  const toolIds = new Map(next.tools.map((tool) => [tool.id, tool.id]))
  const referenced = new Set(enabled.map((draft) => draft.operation.toolRef).filter((id): id is string => id !== null))
  for (const candidate of plan.tools) {
    if (!referenced.has(candidate.id) || candidate.source === 'existing') continue
    // The planned id comes off, nothing else does. A field-by-field copy here
    // silently drops whatever the list does not name — the plasma consumables
    // (pierce height, cut height, dwell, material number) were dropped exactly
    // that way in the same shape as the Add operation import (#983).
    const { id: _plannedToolId, ...template } = candidate.tool
    const existing = next.tools.find((tool) => toolMatchesTemplate(tool, template))
    if (existing) {
      toolIds.set(candidate.id, existing.id)
      continue
    }
    const id = nextUniqueGeneratedId(next, 't')
    next = { ...next, tools: [...next.tools, { ...template, id }] }
    toolIds.set(candidate.id, id)
  }
  return { project: next, toolIds }
}

function appendTabs(project: Project, plan: CamPlanDraft, enabledOperationKeys: ReadonlySet<string>): Project {
  let next = project
  for (const group of plan.sharedTabs.filter((draft) => (
    draft.enabled
    && !draft.reusedExistingTabs
    && draft.operationKeys.some((key) => enabledOperationKeys.has(key))
  ))) {
    for (const draft of group.tabs) {
      const tab: Tab = {
        ...draft,
        id: nextUniqueGeneratedId(next, 'tb'),
        name: uniqueName(draft.name, next.tabs.map((entry) => entry.name)),
      }
      next = { ...next, tabs: [...next.tabs, tab] }
    }
  }
  return next
}

function appendRestRegions(
  project: Project,
  draft: CamPlanOperationDraft,
): { project: Project; target: OperationTarget } {
  if (!draft.rest) return { project, target: draft.operation.target }
  let next = project
  const folder: FeatureFolder = {
    id: nextUniqueGeneratedId(next, 'fd'),
    name: uniqueFolderName(`${draft.operation.name} regions`, next.featureFolders),
    collapsed: false,
    section: 'regions',
  }
  next = { ...next, featureFolders: [...next.featureFolders, folder] }
  const regionIds: string[] = []

  for (const [index, region] of draft.rest.regions.entries()) {
    const id = nextUniqueGeneratedId(next, 'f')
    const feature = normalizeFeatureZRange({
      id,
      name: uniqueName(
        `${draft.operation.name} Region${draft.rest.regions.length > 1 ? ` ${index + 1}` : ''}`,
        next.features.map((entry) => entry.name),
      ),
      kind: inferFeatureKind(region.profile),
      folderId: folder.id,
      sketch: {
        profile: region.profile,
        origin: { x: 0, y: 0 },
        orientationAngle: 0,
        dimensions: [],
        constraints: [],
      },
      operation: 'region',
      regionMaskMode: region.regionMaskMode ?? 'include',
      z_top: next.stock.thickness,
      z_bottom: 0,
      visible: true,
      locked: false,
    } satisfies SketchFeature)
    const created = createDefinitionForFeature(next, feature)
    const instance = { ...createFeatureInstance(feature, created.definitionId), authoringFace: activeFace(next) }
    next = {
      ...next,
      features: [...next.features, instance],
      featureDefinitions: { ...next.featureDefinitions, [created.definition.id]: created.definition },
    }
    regionIds.push(id)
  }

  next = syncFeatureTreeProject({
    ...next,
    featureTree: [...next.featureTree, { type: 'folder', folderId: folder.id }],
  })
  return {
    project: next,
    target: { source: 'features', featureIds: [...draft.rest.sourceFeatureIds, ...regionIds] },
  }
}

function plannedChainsAreValid(project: Project, operations: Iterable<Operation>): boolean {
  const tools = new Map(project.tools.map((tool) => [tool.id, tool]))
  for (const pass of operations) {
    const prefix = operationChainPrefix(project.operations, pass)
    if (!prefix) return false
    const tool = pass.toolRef ? tools.get(pass.toolRef) : undefined
    if (pass.flatBottomVCarve && (!flatBottomVCarveChain(project.operations, pass) || tool?.type !== 'flat_endmill')) return false
    if (pass.chainLink?.role === 'required' && tool?.type !== 'v_bit') return false
    if (pass.chainLink?.role !== 'rest') continue
    const previous = prefix.at(-1)
    const previousTool = previous?.toolRef ? tools.get(previous.toolRef) : undefined
    if (pass.kind !== 'pocket' || pass.pass !== 'rough' || !tool || !previousTool
      || tool.type === 'drill' || tool.type === 'plasma'
      || (prefix[0]?.flatBottomVCarve && tool.type !== 'flat_endmill')) return false
    const radius = normalizeToolForProject(tool, project).radius
    const previousRadius = normalizeToolForProject(previousTool, project).radius
    if (!(radius > 0 && radius < previousRadius)) return false
  }
  return true
}

export function materializeCamPlan(project: Project, plan: CamPlanDraft): CamPlanMaterializationResult {
  if (camPlanProjectFingerprint(project) !== plan.sourceFingerprint) {
    return { ok: false, reason: 'stale', message: 'The project changed after this plan was calculated. Recalculate it before creating operations.' }
  }
  const enabled = plan.operations.filter((draft) => draft.enabled)
  if (enabled.some((draft) => draft.hardError || draft.staleReason || !draft.operation.toolRef)) {
    return { ok: false, reason: 'invalid', message: 'The plan still contains an invalid or stale operation.' }
  }

  const imported = importReferencedTools(project, plan, enabled)
  const enabledOperationKeys = new Set(enabled.map((draft) => draft.key))
  const setup = enabled.some((draft) => draft.operation.setupId === project.activeSetupId)
    ? realizeProvisionalSetup(imported.project)
    : { project: imported.project, id: project.activeSetupId }
  let next = appendTabs(setup.project, plan, enabledOperationKeys)
  const operationsByKey = new Map<string, Operation>()
  const operationIds: string[] = []
  for (const draft of enabled) {
    const root = draft.chain && operationsByKey.get(draft.chain.rootKey)
    if (draft.chain && (!root || root.chainLink || root.kind !== 'pocket' || root.pass !== 'rough' || draft.rest)) {
      return { ok: false, reason: 'invalid', message: 'A linked pass must follow its Pocket Rough operation.' }
    }
    const withRegions = appendRestRegions(next, draft)
    next = withRegions.project
    const toolRef = draft.operation.toolRef ? imported.toolIds.get(draft.operation.toolRef) ?? null : null
    const operation: Operation = {
      ...draft.operation,
      id: nextUniqueGeneratedId(next, 'op'),
      name: uniqueName(draft.operation.name, next.operations.map((entry) => entry.name)),
      target: root ? root.target : withRegions.target,
      setupId: draft.operation.setupId === project.activeSetupId ? setup.id : draft.operation.setupId,
      chainLink: root && draft.chain ? { rootId: root.id, role: draft.chain.role } : undefined,
      toolRef,
      showToolpath: true,
    }
    // Flat-bottom passes share the clearance target and the root's setup.
    // Other operations keep the ordinary per-kind target checks.
    const flatBottom = operation.flatBottomVCarve || root?.flatBottomVCarve
    const validTarget = flatBottom
      ? next.meta.projectType !== 'plasma' && isFlatBottomVCarveTarget(next, operation.target)
      : isOperationTargetValid(next, operation.kind, operation.target)
    if (!toolRef || !validTarget || !targetAllowedInSetup(next, operation.target, next.activeSetupId, flatBottom ? 'pocket' : operation.kind)) {
      return { ok: false, reason: 'invalid', message: `${draft.operation.name} no longer has a valid target or tool.` }
    }
    // The same generation gate the plan itself applies (issue #1112 J2): an
    // Around cut that reaches the bar's centreline must never be created, even
    // if a plan draft somehow lost its blocking reason on the way here. A
    // provisional setup is synthesized by the active-setup read, exactly as
    // the plan's own gate does.
    const setupId = operation.setupId
    const gateProject = !setupId || next.setups.some((entry) => entry.id === setupId)
      ? next
      : { ...next, setups: [...next.setups, activeSetup(next)] }
    if (setupGenerationBlock(gateProject, operation)?.reason === 'aroundCentreline') {
      return { ok: false, reason: 'invalid', message: `${draft.operation.name} reaches the bar's centreline and cannot be created on the Around face.` }
    }
    next = { ...next, operations: [...next.operations, operation] }
    operationsByKey.set(draft.key, operation)
    operationIds.push(operation.id)
  }

  if (!plannedChainsAreValid(next, operationsByKey.values())) {
    return { ok: false, reason: 'invalid', message: 'Check the order and tools of the linked Pocket passes.' }
  }
  return {
    ok: true,
    project: syncFeatureTreeProject({
      ...next,
      meta: { ...next.meta, modified: new Date().toISOString() },
    }),
    operationIds,
  }
}
