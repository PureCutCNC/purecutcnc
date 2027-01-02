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

import { refreshedStock } from './shapedSource'

import { validBandProject } from '../../engine/zBands'
import { invalidToolCutterProfileField } from '../../taperedBallGeometry'
import {
  circleProfile,
  defaultClampClearanceXY,
  defaultClampClearanceZ,
  defaultMaxTravelZ,
  defaultOperationClearanceZ,
  defaultOrigin,
  defaultTopSetup,
  getStockBounds,
  IDENTITY_MATRIX,
  BASE_PROJECT_VERSION, BOWL_TRAY_PROJECT_VERSION, CONTINUOUS_RAMP_PROJECT_VERSION, POINT_ROUNDOVER_PROJECT_VERSION, STENCIL_TEXT_PROJECT_VERSION, TAPERED_BALL_PROJECT_VERSION, TOOL_TYPES, cloneTextLayout,
  normalizeRoundStock,
} from '../../types/project'
import type {
  BlockStock,
  FeatureDefinition,
  FeatureInstance,
  MachiningSetup,
  Matrix2D,
  NestMargins,
  NestRecord,
  Operation,
  PersistedImportedMesh,
  Project,
  ProjectMeta,
  ProjectType,
  SketchFeature,
  Stock,
} from '../../types/project'
import { isTrochoidalEdgeRoughing, parseProjectVersion } from '../../types/project'
import { cloneCannedShapeData, cloneTextFeatureData, isCannedShapeData } from '../../types/project'
import { isBarStock, normalizeSquareStock } from '../../types/barStock'
import type { MachineDefinition } from '../../engine/gcode/types'
import type { MachineLoadDiagnostic } from '../../machine/diagnostics'
import { syncIdCounter } from './ids'
import { normalizeImportedModelStorage, pruneUnusedModelAssets } from './modelAssets'
import { alignRotatedModelOutlines } from './modelOutlineMigration'
import { rebuildCannedShapeModels } from '../../cannedShapes/model'
import {
  dedupeProjectIds,
  normalizeClamp,
  normalizeFeatureDefinition,
  normalizeFeatureZRange,
  normalizeMachineDefinitions,
  normalizeOperation,
  normalizeTab,
  normalizeTool,
  syncFeatureTreeProject,
  type MachineRescuer,
  type MachineSnapshotNormalization,
} from './normalize'
import { createFeatureInstance } from './featureDefinitions'
import { invertMatrix, multiplyMatrix } from './instanceTransforms'
import { resolveFeatureRow } from './resolveFeatures'
import { transformProfileAffine, transformStlFeatureData } from './transform'
import { assertOperationSetupsExist, decodeSetups, isSetupFace, syncProjectSetups } from './setups'
import { syncRoundWorkholding } from './roundWorkholding'
import { normalizeBackdrop } from '../slices/backdropSlice'
import { inferProjectTypeFrom } from './projectType'

export type LegacyFeatureRow = SketchFeature & {
  definitionId?: string
  transform?: Matrix2D
}

/**
 * A project's metadata as a file carries it. `projectType` is optional here
 * because every file saved before the field existed lacks it (issue #1028);
 * {@link normalizeProject} infers one.
 */
export type ProjectMetaFormatInput = Omit<ProjectMeta, 'projectType'> & { projectType?: ProjectType }

/** The oldest project schema that represents every operation, tool, layer and text run in this file. */
export function projectFormatVersion({ operations, tools, bands, stock, featureDefinitions }: Pick<Project, 'operations' | 'tools' | 'bands' | 'featureDefinitions'> & { stock?: { shaped?: unknown } }): Project['version'] {
  // An older build would cut this as an ordinary ramp, or not at all.
  if (operations.some(operation => operation.entryStrategy === 'continuous_ramp')) return CONTINUOUS_RAMP_PROJECT_VERSION
  if (tools.some(tool => tool.type === 'tapered_ball_endmill')) return TAPERED_BALL_PROJECT_VERSION
  // An older build would drop the bridges and cut the letters' middles loose.
  if (Object.values(featureDefinitions).some(definition => definition.text?.stencil)) return STENCIL_TEXT_PROJECT_VERSION
  if (stock?.shaped) return '3.7'
  if (bands) return '3.6'
  if (tools.some(tool => tool.type === 'point_roundover')) return POINT_ROUNDOVER_PROJECT_VERSION
  if (tools.some(tool => tool.type === 'bowl_tray')) return BOWL_TRAY_PROJECT_VERSION
  return BASE_PROJECT_VERSION
}

/**
 * A project as a file or snapshot carries it. `setups` and `activeSetupId`
 * are optional here because every file saved before setups existed lacks
 * them (issue #944); {@link normalizeProject} supplies them.
 */
export type ProjectFormatInput = Omit<Project, 'features' | 'setups' | 'activeSetupId' | 'meta'> & {
  meta: ProjectMetaFormatInput
  features: Array<FeatureInstance | LegacyFeatureRow>
  setups?: MachiningSetup[]
  activeSetupId?: string
}

/** What the machine-library compaction rescued or dropped while decoding. */
export interface DecodedMachineMigration {
  /** Custom definitions the file carried, for merging into **My Machines**. */
  customDefinitions: MachineDefinition[]
  /** True when the file stored more machines than the single embedded snapshot. */
  compacted: boolean
  /** A machine ID the file selected but could not resolve; the selection was cleared. */
  unresolvedSelectionId: string | null
  /** Structured rescue/retention reports for the load-warning surface (#1119). */
  diagnostics: MachineLoadDiagnostic[]
}

export interface DecodedProjectFormat {
  project: Project
  sourceVersion: string | null
  convertedLegacy: boolean
  /** Drilling retract-height values re-expressed absolute → relative by the
   *  format-3.1 migration on this decode (#481/#599); 0 when nothing moved. */
  retractHeightsReexpressed: number
  /** Edge-route entry strategies reset to plunge by the format-3.2 migration
   *  on this decode (#891); 0 when nothing changed. */
  edgeEntryStrategiesReset: number
  /** True when the backdrop was dropped because its image is not valid image
   *  data (#1467). */
  backdropRemoved: boolean
  /** Rotated models whose outline was moved back onto the mesh (#1503). */
  modelOutlinesCorrected: number
  machineMigration: DecodedMachineMigration
}

/** Out-param for callers that need to know what {@link normalizeProject}'s
 *  migrations rewrote, without widening its Project-returning signature. */
export interface ProjectMigrationInfo {
  retractHeightsReexpressed: number
  edgeEntryStrategiesReset: number
  /** Set when the backdrop was dropped because its image is not valid (#1467). */
  backdropRemoved?: boolean
  /** Rotated models whose outline was moved back onto the mesh (#1503). */
  modelOutlinesCorrected?: number
  /**
   * What machine reading rescued or retained (#1119). A caller that has an
   * application-library seam (`loadProject`, save, template extraction) merges
   * `rescuedMachineDefinitions` and shows `machineDiagnostics`; leaving them
   * unused is how the old code lost a project's other machines silently.
   */
  machineDiagnostics: MachineLoadDiagnostic[]
  rescuedMachineDefinitions: MachineDefinition[]
  /**
   * The durable library seam. When present, `normalizeProject` hands the
   * unselected machines to it and compacts them away only if it reports them
   * durably stored (#1119).
   */
  rescueMachineDefinitions?: MachineRescuer
  /** The machine normalization the project actually used, for `decodeProjectFormat`. */
  machineNormalization?: MachineSnapshotNormalization
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isLegacyFeatureRow(feature: FeatureInstance | LegacyFeatureRow): feature is LegacyFeatureRow {
  return 'sketch' in feature
}

function isFiniteMatrix(value: unknown): value is Matrix2D {
  if (!isRecord(value)) return false
  return ['a', 'b', 'c', 'd', 'e', 'f'].every((key) => Number.isFinite(value[key]))
}

function isFinitePoint(value: unknown): boolean {
  return isRecord(value) && Number.isFinite(value.x) && Number.isFinite(value.y)
}

function legacyImportedModelPlacement(
  feature: LegacyFeatureRow,
  normalized: LegacyFeatureRow,
): Matrix2D {
  const { origin, orientationAngle } = normalized.sketch
  if (!isFinitePoint(origin) || !Number.isFinite(orientationAngle)) {
    throw new Error(`Legacy imported model ${feature.id || '(unnamed)'} has invalid placement metadata.`)
  }

  const angleRadians = orientationAngle * (Math.PI / 180)
  const cos = Math.cos(angleRadians)
  const sin = Math.sin(angleRadians)
  const sketchPlacement: Matrix2D = {
    a: cos,
    b: sin,
    c: -sin,
    d: cos,
    e: origin.x,
    f: origin.y,
  }
  const existingTransform = feature.transform ?? IDENTITY_MATRIX
  if (!isFiniteMatrix(existingTransform)) {
    throw new Error(`Legacy imported model ${feature.id || '(unnamed)'} has an invalid transform.`)
  }

  // Legacy reference transforms describe a world-space delta, so they are
  // applied after the mesh's sketch-origin placement.
  const placement = multiplyMatrix(existingTransform, sketchPlacement)
  const determinant = placement.a * placement.d - placement.b * placement.c
  if (!isFiniteMatrix(placement) || !Number.isFinite(determinant) || Math.abs(determinant) < 1e-12) {
    throw new Error(`Legacy imported model ${feature.id || '(unnamed)'} has a non-invertible placement.`)
  }
  return placement
}

function canonicalizeLegacyImportedModel(
  feature: LegacyFeatureRow,
  normalized: LegacyFeatureRow,
): { feature: LegacyFeatureRow, transform: Matrix2D } {
  if (normalized.kind !== 'stl') {
    const transform = feature.transform ?? IDENTITY_MATRIX
    if (!isFiniteMatrix(transform)) {
      throw new Error(`Legacy project feature ${feature.id || '(unnamed)'} has an invalid transform.`)
    }
    return { feature: normalized, transform }
  }

  const transform = legacyImportedModelPlacement(feature, normalized)
  const inverse = invertMatrix(transform)
  const transformPoint = (point: { x: number, y: number }) => ({
    x: inverse.a * point.x + inverse.c * point.y + inverse.e,
    y: inverse.b * point.x + inverse.d * point.y + inverse.f,
  })
  return {
    feature: {
      ...normalized,
      sketch: {
        ...normalized.sketch,
        profile: transformProfileAffine(normalized.sketch.profile, transformPoint),
        origin: { x: 0, y: 0 },
        orientationAngle: 0,
      },
      stl: transformStlFeatureData(normalized.stl, transformPoint),
    },
    transform,
  }
}

function normalizeDefinition(id: string, value: unknown): FeatureDefinition {
  if (!isRecord(value)) {
    throw new Error(`Project definition ${id} is not an object.`)
  }
  if (!['rect', 'circle', 'ellipse', 'polygon', 'spline', 'composite', 'text', 'stl'].includes(String(value.kind))) {
    throw new Error(`Project definition ${id} has an invalid kind.`)
  }
  if (!['add', 'subtract', 'region', 'model', 'line', 'construction'].includes(String(value.operation))) {
    throw new Error(`Project definition ${id} has an invalid operation.`)
  }
  if (!isRecord(value.profile)
    || !isFinitePoint(value.profile.start)
    || !Array.isArray(value.profile.segments)
    || typeof value.profile.closed !== 'boolean') {
    throw new Error(`Project definition ${id} has an invalid profile.`)
  }
  for (const segment of value.profile.segments) {
    if (!isRecord(segment)
      || !['line', 'arc', 'circle', 'bezier'].includes(String(segment.type))
      || !isFinitePoint(segment.to)) {
      throw new Error(`Project definition ${id} has an invalid profile segment.`)
    }
    if ((segment.type === 'arc' || segment.type === 'circle') && !isFinitePoint(segment.center)) {
      throw new Error(`Project definition ${id} has an invalid arc or circle center.`)
    }
    if (segment.type === 'bezier'
      && (!isFinitePoint(segment.control1) || !isFinitePoint(segment.control2))) {
      throw new Error(`Project definition ${id} has invalid bezier controls.`)
    }
  }
  if (!Array.isArray(value.dimensions)) {
    throw new Error(`Project definition ${id} has invalid dimensions.`)
  }
  if (value.text !== undefined && value.text !== null && !isRecord(value.text)) {
    throw new Error(`Project definition ${id} has invalid text data.`)
  }
  // Canned shape data is additive (issue #1112): a definition either carries the
  // kind/params envelope or does not. An unregistered kind is kept verbatim, so
  // a file from a newer build never loses its shape data on an older one.
  if (value.canned !== undefined && value.canned !== null && !isCannedShapeData(value.canned)) {
    throw new Error(`Project definition ${id} has invalid canned shape data.`)
  }
  if (value.stl !== undefined && value.stl !== null && !isRecord(value.stl)) {
    throw new Error(`Project definition ${id} has invalid STL data.`)
  }
  if (value.regionMaskMode !== undefined
    && value.regionMaskMode !== 'include'
    && value.regionMaskMode !== 'exclude') {
    throw new Error(`Project definition ${id} has an invalid region mask mode.`)
  }
  return normalizeFeatureDefinition({
    ...value,
    id,
  } as unknown as FeatureDefinition)
}

function normalizeLegacyFeature(
  feature: LegacyFeatureRow,
  modelAssets: Record<string, PersistedImportedMesh>,
): LegacyFeatureRow {
  const sketch = {
    ...feature.sketch,
    origin: feature.sketch.origin ?? { ...feature.sketch.profile.start },
    orientationAngle: feature.sketch.orientationAngle ?? 0,
    dimensions: feature.sketch.dimensions ?? [],
    constraints: feature.sketch.constraints ?? [],
  }
  let upgradedFeature: LegacyFeatureRow = { ...feature, sketch }
  if (feature.kind === 'circle' && sketch.profile.segments.length === 4) {
    const firstArc = sketch.profile.segments[0]
    if (firstArc.type === 'arc') {
      const cx = firstArc.center.x
      const cy = firstArc.center.y
      const radius = Math.hypot(sketch.profile.start.x - cx, sketch.profile.start.y - cy)
      upgradedFeature = {
        ...upgradedFeature,
        sketch: { ...sketch, profile: circleProfile(cx, cy, radius) },
      }
    }
  }

  if (
    !sketch.profile.closed
    && upgradedFeature.operation !== 'line'
    && upgradedFeature.operation !== 'model'
    && upgradedFeature.operation !== 'region'
    && upgradedFeature.operation !== 'construction'
  ) {
    upgradedFeature = { ...upgradedFeature, operation: 'line' }
  }

  return normalizeFeatureZRange({
    ...upgradedFeature,
    stl: normalizeImportedModelStorage(upgradedFeature.id, upgradedFeature.stl, modelAssets),
  })
}

function normalizeInstance(feature: FeatureInstance, definitions: Record<string, FeatureDefinition>): FeatureInstance {
  const raw = feature as unknown as Record<string, unknown>
  const duplicatedField = ['sketch', 'kind', 'operation', 'regionMaskMode', 'text', 'canned', 'stl']
    .find((field) => field in raw)
  if (duplicatedField) {
    throw new Error(`Project feature ${feature.id || '(unnamed)'} contains definition-owned field ${duplicatedField}.`)
  }
  if (typeof feature.id !== 'string' || feature.id.length === 0 || typeof feature.name !== 'string') {
    throw new Error('Project feature has an invalid identity or name.')
  }
  if (!feature.definitionId || !definitions[feature.definitionId]) {
    throw new Error(`Project feature ${feature.id || '(unnamed)'} references a missing definition.`)
  }
  if (!isFiniteMatrix(feature.transform)) {
    throw new Error(`Project feature ${feature.id || '(unnamed)'} has an invalid transform.`)
  }
  if (!Array.isArray(feature.constraints)) {
    throw new Error(`Project feature ${feature.id || '(unnamed)'} has invalid constraints.`)
  }
  if ((typeof feature.z_top !== 'number' && typeof feature.z_top !== 'string')
    || (typeof feature.z_bottom !== 'number' && typeof feature.z_bottom !== 'string')
    || (typeof feature.z_top === 'number' && !Number.isFinite(feature.z_top))
    || (typeof feature.z_bottom === 'number' && !Number.isFinite(feature.z_bottom))) {
    throw new Error(`Project feature ${feature.id || '(unnamed)'} has an invalid Z range.`)
  }
  if ((feature.folderId !== null && typeof feature.folderId !== 'string')
    || typeof feature.visible !== 'boolean'
    || typeof feature.locked !== 'boolean') {
    throw new Error(`Project feature ${feature.id || '(unnamed)'} has invalid instance metadata.`)
  }
  // Absent on every file saved before setups existed (issue #944): those
  // features were all drawn on the top face.
  const authoringFace: unknown = feature.authoringFace ?? 'top'
  if (!isSetupFace(authoringFace)) {
    throw new Error(`Project feature ${feature.id || '(unnamed)'} has an invalid authoring face.`)
  }
  const normalized: FeatureInstance = {
    id: feature.id,
    name: feature.name,
    definitionId: feature.definitionId,
    transform: { ...feature.transform },
    // Deep-copied, not spread: a shared nested layout object (and, for a path
    // layout, a shared SketchProfile) would let one row's edit rewrite another.
    textLayout: cloneTextLayout(feature.textLayout),
    constraints: feature.constraints.map((constraint) => ({ ...constraint })),
    z_top: feature.z_top,
    z_bottom: feature.z_bottom,
    authoringFace,
    folderId: feature.folderId,
    visible: feature.visible,
    locked: feature.locked,
  }
  if (
    typeof normalized.z_top === 'number'
    && typeof normalized.z_bottom === 'number'
    && normalized.z_top < normalized.z_bottom
  ) {
    return { ...normalized, z_top: normalized.z_bottom, z_bottom: normalized.z_top }
  }
  return normalized
}

/**
 * Nest records are disposable layout output (issue #741), so a malformed one
 * is dropped rather than failing the load, and ids that no longer name an
 * instance are pruned — discard then simply skips what is already gone.
 */
function normalizeNests(value: unknown, features: FeatureInstance[]): NestRecord[] {
  if (!Array.isArray(value)) return []
  const featureIds = new Set(features.map((feature) => feature.id))
  const ids = (list: unknown) => (Array.isArray(list)
    ? list.filter((id): id is string => typeof id === 'string' && featureIds.has(id))
    : [])
  return value.flatMap((raw): NestRecord[] => {
    if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.name !== 'string') return []
    const settings = raw.settings
    if (!isRecord(settings)
      || !Array.isArray(settings.rotations) || !settings.rotations.every((r) => typeof r === 'number' && Number.isFinite(r))
      || typeof settings.minimumGap !== 'number' || !Number.isFinite(settings.minimumGap)
      || typeof settings.keepOriginals !== 'boolean') {
      return []
    }
    const movedOriginals = Array.isArray(raw.movedOriginals)
      ? raw.movedOriginals.flatMap((entry): NestRecord['movedOriginals'] => (
        isRecord(entry) && typeof entry.featureId === 'string' && featureIds.has(entry.featureId)
          && isFiniteMatrix(entry.transform)
          ? [{ featureId: entry.featureId, transform: { ...entry.transform } }]
          : []
      ))
      : []
    // Prototype records (#846) held one part as top-level sourceIds plus
    // settings.quantity; they load as a one-part nest.
    const rawParts = Array.isArray(raw.parts)
      ? raw.parts
      : [{ sourceIds: raw.sourceIds, quantity: settings.quantity }]
    const parts = rawParts.flatMap((part): NestRecord['parts'] => (
      isRecord(part) && typeof part.quantity === 'number' && Number.isFinite(part.quantity)
        ? [{ sourceIds: ids(part.sourceIds), quantity: part.quantity }]
        : []
    ))
    if (parts.length === 0) return []
    return [{
      id: raw.id,
      name: raw.name,
      folderId: typeof raw.folderId === 'string' ? raw.folderId : null,
      parts,
      copyIds: ids(raw.copyIds),
      movedOriginals,
      settings: {
        rotations: [...settings.rotations as number[]],
        minimumGap: settings.minimumGap,
        keepOriginals: settings.keepOriginals,
        ...normalizeNestMargins(settings.margins),
      },
    }]
  })
}

/** A nest's margins; a missing or bad side reads as 0, and all-zero margins as none. */
function normalizeNestMargins(raw: unknown): { margins?: NestMargins } {
  if (!isRecord(raw)) return {}
  const side = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)
  const margins = { top: side(raw.top), bottom: side(raw.bottom), left: side(raw.left), right: side(raw.right) }
  return Object.values(margins).some((value) => value > 0) ? { margins } : {}
}

function assertProjectEnvelope(input: unknown): asserts input is ProjectFormatInput {
  if (!isRecord(input)) throw new Error('Failed to load project: not a project object.')
  if (!isRecord(input.meta)) throw new Error('Failed to load project: missing metadata.')
  if (!Array.isArray(input.features)) throw new Error('Failed to load project: missing features.')
  if (!Array.isArray(input.tools) || !Array.isArray(input.operations)) {
    throw new Error('Failed to load project: missing tools or operations.')
  }
  if (!isRecord(input.stock)) throw new Error('Failed to load project: missing stock.')
}

/**
 * Format 3.1 reinterpreted drilling's `retractHeight` from an absolute
 * project-space Z into a distance above the material surface (issue #481).
 * Files saved by older builds are rewritten on load: each stored Z becomes an
 * offset from that operation's own material surface — `max(stock.thickness,
 * top of the operation's target features)`, the same quantity the generator
 * clamps against. The serialized instance `z_top` is authoritative for this:
 * resolving full geometry here would duplicate the engine's read model.
 *
 * Values below their surface land on 0, which reproduces exactly what the
 * issue #479 runtime clamp already produced at generation time — no saved
 * project changes behaviour. A target whose top cannot be determined from
 * serialized data (missing feature, constraint-linked DimensionRef top) leaves
 * the value untouched: under the new reading it resolves high and is capped at
 * the clearance plane, never skimming the part. The version gate makes the
 * migration idempotent — files stamped ≥ 3.1 already carry relative distances
 * and are never rewritten; positions without a file-read value are skipped so
 * normalizeOperation's injected default is not mistaken for an absolute Z.
 */
function migrateRetractHeightToRelative(
  project: Project,
  sourceVersion: string | null,
  fileRetractPositions: ReadonlySet<number>,
): { project: Project; rewritten: number } {
  if (sourceVersion !== null) {
    const [major, minor] = parseProjectVersion(sourceVersion)
    if (major > 3 || (major === 3 && minor >= 1)) return { project, rewritten: 0 }
  }
  // A stock without a finite thickness has no meaningful surface. Leave
  // everything untouched rather than compute NaN offsets — NaN survives
  // Math.max(0, …) and would post as a literal Z NaN (issue #481 review).
  if (!Number.isFinite(project.stock.thickness)) return { project, rewritten: 0 }
  const stockTop = project.stock.thickness

  // z_top is a DimensionRef — constraint-linked instances carry a key string,
  // which contributes no literal top of its own and reads as unknown here.
  const featureTops = new Map<string, number>()
  for (const feature of project.features) {
    if (typeof feature.z_top === 'number' && Number.isFinite(feature.z_top)) {
      featureTops.set(feature.id, feature.z_top)
    }
  }

  /** This operation's own material surface, or null when it cannot be
   *  determined from serialized data and the value must be left alone. */
  const operationSurface = (operation: Operation): number | null => {
    if (operation.target.source !== 'features') return stockTop
    let top: number | null = null
    for (const id of operation.target.featureIds) {
      const featureTop = featureTops.get(id)
      if (featureTop === undefined) return null
      top = top === null ? featureTop : Math.max(top, featureTop)
    }
    return Math.max(stockTop, top ?? stockTop)
  }

  let rewritten = 0
  const operations = project.operations.map((operation, index) => {
    if (!fileRetractPositions.has(index)) return operation
    if (typeof operation.retractHeight !== 'number' || !Number.isFinite(operation.retractHeight)) return operation
    const surface = operationSurface(operation)
    if (surface === null) return operation
    const next = Math.max(0, operation.retractHeight - surface)
    if (next === operation.retractHeight) return operation
    rewritten += 1
    return { ...operation, retractHeight: next }
  })
  return rewritten > 0 ? { project: { ...project, operations }, rewritten } : { project, rewritten: 0 }
}

/**
 * Format 3.2 made an edge route's `entryStrategy` live (issue #891). Builds up
 * to v0.4.0 wrote `entryStrategy: 'helix'` on every new rough edge route, but
 * only trochoidal edges read it: a contour edge route plunged and hid the
 * field. #708/#730 gave every edge route the entry policy without a format
 * bump, so that dormant helix started cutting material v0.4 never touched.
 *
 * Files older than 3.2 therefore get the plunge they actually cut with. Only
 * non-trochoidal edge routes are rewritten; trochoidal edges, pockets and
 * surface kinds honoured the field in v0.4 and keep it. The ramp angle and
 * helix size stay in the file, unused, exactly as before. The version gate
 * makes this idempotent. A dev build that saved a deliberate edge helix
 * before 3.2 also reads back as plunge — accepted, since those files cannot
 * be told apart from v0.4 ones.
 */
function migrateDormantEdgeEntryStrategy(
  project: Project,
  sourceVersion: string | null,
): { project: Project; rewritten: number } {
  if (sourceVersion !== null) {
    const [major, minor] = parseProjectVersion(sourceVersion)
    if (major > 3 || (major === 3 && minor >= 2)) return { project, rewritten: 0 }
  }
  let rewritten = 0
  const operations = project.operations.map((operation) => {
    if (operation.kind !== 'edge_route_inside' && operation.kind !== 'edge_route_outside') return operation
    if (isTrochoidalEdgeRoughing(operation)) return operation
    if (operation.entryStrategy === undefined || operation.entryStrategy === 'plunge') return operation
    rewritten += 1
    return { ...operation, entryStrategy: 'plunge' as const }
  })
  return rewritten > 0 ? { project: { ...project, operations }, rewritten } : { project, rewritten: 0 }
}

/**
 * Decode 1.0/2.0/2.1 baked rows or validate a lightweight 3.x project.
 *
 * `rescue` is the optional durable-library seam: open/load pass it so an
 * unselected machine is compacted away only once it is safely in My Machines.
 * Inspection omits it and reads what the source carried instead (#1119).
 */
export function decodeProjectFormat(
  input: unknown,
  rescue?: MachineRescuer,
): DecodedProjectFormat {
  // Old readers require a stock field. Omit it entirely for paired blanks.
  if (isRecord(input) && 'shapedBlank' in input) {
    if ('stock' in input || !isRecord(input.shapedBlank) || !input.shapedBlank.shaped) throw new Error('Invalid shaped blank.')
    const { shapedBlank, ...rest } = input
    input = { ...rest, stock: shapedBlank }
  }
  assertProjectEnvelope(input)
  for (const [index, tool] of input.tools.entries()) {
    if (!isRecord(tool) || (tool.type !== undefined && !TOOL_TYPES.includes(tool.type))) {
      throw new Error('Invalid cutting tool type in row ' + (index + 1) + '.')
    }
    const field = invalidToolCutterProfileField(tool)
    if (field) throw new Error('Invalid cutting profile field ' + field + ' in tool row ' + (index + 1) + '.')
  }
  const sourceVersion = typeof input.version === 'string' ? input.version : null
  const convertedLegacy = sourceVersion === null
    || sourceVersion === '1.0'
    || sourceVersion === '2.0'
    || sourceVersion === '2.1'
  const sourceFeature = (input.stock as unknown as Record<string, unknown>).sourceFeature
  const hasLegacyRows = input.features.some(isLegacyFeatureRow)
    || (sourceFeature !== null && sourceFeature !== undefined && isRecord(sourceFeature) && 'sketch' in sourceFeature)
  if (!convertedLegacy && hasLegacyRows) {
    throw new Error(`Project format ${sourceVersion ?? '(missing)'} contains legacy baked feature geometry.`)
  }
  const migrationInfo: ProjectMigrationInfo = {
    retractHeightsReexpressed: 0,
    edgeEntryStrategiesReset: 0,
    machineDiagnostics: [],
    rescuedMachineDefinitions: [],
    rescueMachineDefinitions: rescue,
  }
  // Nest records are session state, never read from a file (#889).
  const savedOperations = input.operations
  const owners = new Map(savedOperations.map((operation) => [operation.id, operation]))
  const operations = savedOperations.map((operation) => {
    const { linkedPassToolRef, bowlTrayToolState, pointRoundoverToolState, taperedBallToolState, numberedToolState, flatBottomVCarveEnabled, flatBottomVCarve, ...rest } = operation as typeof operation & {
      linkedPassToolRef?: unknown
      bowlTrayToolState?: unknown
      pointRoundoverToolState?: unknown
      taperedBallToolState?: unknown
      flatBottomVCarveEnabled?: unknown
      numberedToolState?: unknown
    }
    if ('chainLink' in operation && (!isRecord(operation.chainLink)
      || typeof operation.chainLink.rootId !== 'string'
      || (operation.chainLink.role !== 'rest' && operation.chainLink.role !== 'required'))) {
      throw new Error('Invalid operation chain link.')
    }
    if ('flatBottomVCarve' in operation && (!isRecord(flatBottomVCarve)
      || ('enclosingPocketId' in flatBottomVCarve && typeof flatBottomVCarve.enclosingPocketId !== 'string')
      || ('excludedWallIds' in flatBottomVCarve && (!Array.isArray(flatBottomVCarve.excludedWallIds)
        || flatBottomVCarve.excludedWallIds.some((id) => typeof id !== 'string'))))) {
      throw new Error('Invalid Flat-bottom V-carve settings.')
    }
    // Earlier testing builds saved an independent depth. The modeled
    // geometry now supplies the floor, so only wall and pocket choices survive.
    const restored = flatBottomVCarve ? {
      ...rest,
      flatBottomVCarve: {
        ...(flatBottomVCarve.enclosingPocketId !== undefined ? { enclosingPocketId: flatBottomVCarve.enclosingPocketId } : {}),
        ...(flatBottomVCarve.excludedWallIds !== undefined ? { excludedWallIds: flatBottomVCarve.excludedWallIds } : {}),
      },
    } : rest
    if (bowlTrayToolState !== undefined || pointRoundoverToolState !== undefined || taperedBallToolState !== undefined) {
      const type = taperedBallToolState !== undefined
        ? 'tapered_ball_endmill'
        : pointRoundoverToolState !== undefined ? 'point_roundover' : 'bowl_tray'
      const state = type === 'tapered_ball_endmill'
        ? taperedBallToolState
        : type === 'point_roundover' ? pointRoundoverToolState : bowlTrayToolState
      if (!isRecord(state) || typeof state.enabled !== 'boolean' || typeof state.toolRef !== 'string'
        || !input.tools.some((tool) => tool.type === type && tool.id === state.toolRef)) {
        const label = type === 'tapered_ball_endmill' ? 'tapered ball'
          : type === 'bowl_tray' ? 'bowl / tray' : 'point-cutting roundover'
        throw new Error(`Invalid saved operation settings for the ${label} cutter.`)
      }
      return { ...restored, toolRef: state.toolRef, enabled: state.enabled }
    }
    if (numberedToolState !== undefined) {
      if (!isRecord(numberedToolState) || typeof numberedToolState.enabled !== 'boolean'
        || (numberedToolState.toolRef !== null && typeof numberedToolState.toolRef !== 'string')) {
        throw new Error('Invalid saved operation settings for numbered tools.')
      }
      return { ...restored, toolRef: numberedToolState.toolRef, enabled: numberedToolState.enabled }
    }
    if (flatBottomVCarve && (linkedPassToolRef !== undefined || flatBottomVCarveEnabled !== undefined)) {
      if ((linkedPassToolRef !== null && typeof linkedPassToolRef !== 'string') || typeof flatBottomVCarveEnabled !== 'boolean') {
        throw new Error('Invalid saved Flat-bottom V-carve clearance pass.')
      }
      return { ...restored, toolRef: linkedPassToolRef, enabled: flatBottomVCarveEnabled }
    }
    if (!operation.chainLink || linkedPassToolRef === undefined) return restored
    const owner = owners.get(operation.chainLink.rootId) as (typeof operation & { flatBottomVCarveEnabled?: unknown }) | undefined
    if (linkedPassToolRef !== null && typeof linkedPassToolRef !== 'string') {
      throw new Error('Invalid tool reference in an operation chain.')
    }
    return {
      ...restored,
      toolRef: linkedPassToolRef,
      enabled: (owner?.flatBottomVCarveEnabled ?? owner?.enabled) === true,
    }
  })
  const project = normalizeProject({ ...input, operations, nests: undefined }, migrationInfo)
  const machines = migrationInfo.machineNormalization
    ?? normalizeMachineDefinitions(input as unknown as Project)
  return {
    project,
    sourceVersion,
    convertedLegacy,
    retractHeightsReexpressed: migrationInfo.retractHeightsReexpressed,
    edgeEntryStrategiesReset: migrationInfo.edgeEntryStrategiesReset,
    backdropRemoved: migrationInfo.backdropRemoved === true,
    modelOutlinesCorrected: migrationInfo.modelOutlinesCorrected ?? 0,
    machineMigration: {
      customDefinitions: machines.customDefinitions,
      compacted: machines.compacted,
      unresolvedSelectionId: machines.unresolvedSelectionId,
      diagnostics: machines.diagnostics,
    },
  }
}

/**
 * A loaded stock in canonical form. A round bar is repaired by
 * {@link normalizeRoundStock} and a square blank by
 * {@link normalizeSquareStock}, each keeping its shape and axis; anything else
 * — `shape` absent, `'block'`, or an unknown value — becomes a block with no
 * `shape` and no `axis` key, so files written before round stock existed
 * normalize exactly as they did before and an old 3.3 file is never read as a
 * bar.
 */
function canonicalizeStock(stock: Stock): Stock {
  const profile = { ...stock.profile, closed: stock.profile.closed ?? true }
  if (stock.shape === 'round') {
    return normalizeRoundStock({ ...stock, profile })
  }
  if (stock.shape === 'square') {
    return normalizeSquareStock({ ...stock, profile })
  }
  const { shape: _shape, axis: _axis, ...block } = stock as BlockStock & { axis?: unknown }
  return { ...block, profile }
}

/** Normalize a decoded project without ever placing resolved geometry in features. */
export function normalizeProject(input: ProjectFormatInput, migrationInfo?: ProjectMigrationInfo): Project {
  // Read before the envelope below is stamped with the output format:
  // the retract-height migration keys on what the file claims to be.
  const sourceVersion = typeof input.version === 'string' ? input.version : null
  // Positions whose retractHeight was actually read from the file. Everything
  // else gets its value injected by normalizeOperation's *relative* default
  // further down; migrating those would re-read the new default as an absolute
  // Z and collapse it onto the surface (issue #481 review).
  const fileRetractPositions = new Set<number>()
  input.operations.forEach((operation, index) => {
    if (typeof operation.retractHeight === 'number') fileRetractPositions.add(index)
  })
  const modelAssets: Record<string, PersistedImportedMesh> = { ...(input.modelAssets ?? {}) }
  const rawDefinitions = isRecord(input.featureDefinitions)
    ? input.featureDefinitions as Record<string, FeatureDefinition>
    : {}
  let featureDefinitions: Record<string, FeatureDefinition> = Object.fromEntries(
    Object.entries(rawDefinitions).map(([id, definition]) => {
      const normalized = normalizeDefinition(id, definition)
      return [id, {
        ...normalized,
        id,
        stl: normalizeImportedModelStorage(id, normalized.stl, modelAssets) ?? null,
      }]
    }),
  )
  const canonicalizedImportedDefinitions = new Set<string>()

  const features: FeatureInstance[] = input.features.map((feature) => {
    if (!isLegacyFeatureRow(feature)) {
      return normalizeInstance(feature, featureDefinitions)
    }

    const normalized = normalizeLegacyFeature(feature, modelAssets)
    const definitionId = feature.definitionId ?? feature.id
    const canonicalized = canonicalizeLegacyImportedModel(feature, normalized)
    if (!featureDefinitions[definitionId]
      || (canonicalized.feature.kind === 'stl' && !canonicalizedImportedDefinitions.has(definitionId))) {
      featureDefinitions = {
        ...featureDefinitions,
        [definitionId]: normalizeFeatureDefinition({
          id: definitionId,
          kind: canonicalized.feature.kind,
          profile: canonicalized.feature.sketch.profile,
          dimensions: canonicalized.feature.sketch.dimensions.map((dimension) => ({ ...dimension })),
          text: cloneTextFeatureData(canonicalized.feature.text),
          ...(canonicalized.feature.canned
            ? { canned: cloneCannedShapeData(canonicalized.feature.canned) }
            : {}),
          stl: canonicalized.feature.stl ? { ...canonicalized.feature.stl } : null,
          operation: canonicalized.feature.operation,
          regionMaskMode: canonicalized.feature.regionMaskMode,
        }),
      }
      if (canonicalized.feature.kind === 'stl') canonicalizedImportedDefinitions.add(definitionId)
    }
    return createFeatureInstance(canonicalized.feature, definitionId, canonicalized.transform)
  })

  const rawSourceFeature = (input.stock as unknown as Record<string, unknown>).sourceFeature as
    | FeatureInstance
    | LegacyFeatureRow
    | null
    | undefined
  let sourceFeature: FeatureInstance | null | undefined = rawSourceFeature == null
    ? rawSourceFeature
    : undefined
  if (rawSourceFeature) {
    if (isLegacyFeatureRow(rawSourceFeature)) {
      const normalized = normalizeLegacyFeature(rawSourceFeature, modelAssets)
      const definitionId = rawSourceFeature.definitionId ?? rawSourceFeature.id
      const canonicalized = canonicalizeLegacyImportedModel(rawSourceFeature, normalized)
      if (!featureDefinitions[definitionId]
        || (canonicalized.feature.kind === 'stl' && !canonicalizedImportedDefinitions.has(definitionId))) {
        featureDefinitions = {
          ...featureDefinitions,
          [definitionId]: normalizeFeatureDefinition({
            id: definitionId,
            kind: canonicalized.feature.kind,
            profile: canonicalized.feature.sketch.profile,
            dimensions: canonicalized.feature.sketch.dimensions.map((dimension) => ({ ...dimension })),
            text: cloneTextFeatureData(canonicalized.feature.text),
            ...(canonicalized.feature.canned
              ? { canned: cloneCannedShapeData(canonicalized.feature.canned) }
              : {}),
            stl: canonicalized.feature.stl ? { ...canonicalized.feature.stl } : null,
            operation: canonicalized.feature.operation,
            regionMaskMode: canonicalized.feature.regionMaskMode,
          }),
        }
        if (canonicalized.feature.kind === 'stl') canonicalizedImportedDefinitions.add(definitionId)
      }
      sourceFeature = createFeatureInstance(
        canonicalized.feature,
        definitionId,
        canonicalized.transform,
      )
    } else {
      sourceFeature = normalizeInstance(rawSourceFeature, featureDefinitions)
    }
  }

  // Machining setups (issue #944). 0.6.0 stays on one format number, so this
  // migration keys on the fields being absent, not on the version: a 3.2 file
  // and a 3.3 file saved before setups existed both lack `setups`, and both
  // become one Top setup holding every operation in order. A file that has
  // setups is validated strictly and then only reconciled.
  const rawSetups: { setups?: unknown; activeSetupId?: unknown } = input
  const setups = decodeSetups(rawSetups.setups) ?? [defaultTopSetup()]

  const outlines = alignRotatedModelOutlines({
    ...input,
    version: projectFormatVersion({ operations: input.operations, tools: input.tools, bands: input.bands, stock: input.stock, featureDefinitions }),
    // A placeholder only: the type the project actually gets is resolved just
    // below from the normalized machine snapshot, and nothing between the two
    // points reads `meta.projectType` (issue #1028).
    meta: { ...input.meta, projectType: input.meta.projectType ?? 'milling' },
    setups,
    activeSetupId: typeof rawSetups.activeSetupId === 'string' ? rawSetups.activeSetupId : setups[0].id,
    modelAssets,
    featureDefinitions,
    features,
    stock: {
      ...input.stock,
      sourceFeature,
    },
    annotations: input.annotations ?? [],
    featureFolders: input.featureFolders ?? [],
    featureTree: input.featureTree ?? [],
    tabs: input.tabs ?? [],
    clamps: input.clamps ?? [],
  })
  const authoritativeProject = outlines.project
  if (migrationInfo) migrationInfo.modelOutlinesCorrected = outlines.corrected
  const nests = normalizeNests(input.nests, features)
  if (nests.length > 0) authoritativeProject.nests = nests
  else delete authoritativeProject.nests
  const machines = normalizeMachineDefinitions(
    authoritativeProject,
    migrationInfo?.rescueMachineDefinitions,
  )
  // `normalizeMachineDefinitions` is the one rescue-or-keep gate for this path:
  // it already moved every unselected definition into the library on a durable
  // rescue, or kept it in `machineDefinitions` when the rescue failed. Running
  // the write gate again would rescue the originals a second time and re-embed
  // them under their old ids (an edited bundled copy would appear both in My
  // Machines under its new id and in the project under the bundled one), and
  // its diagnostics would disagree with `compacted` (#1119).
  const normalizedMachineDefinitions = machines.machineDefinitions
  const normalizedSelectedMachineId = machines.selectedMachineId
  if (migrationInfo) {
    migrationInfo.machineDiagnostics = machines.diagnostics
    migrationInfo.rescuedMachineDefinitions = machines.customDefinitions
    migrationInfo.machineNormalization = machines
  }
  const meta: ProjectMeta = {
    ...authoritativeProject.meta,
    // A stored type is kept exactly; a file without one gets what today's
    // machine and stock imply, read off the normalized snapshot so a cleared
    // selection cannot leave a plasma type behind (issue #1028).
    projectType: input.meta.projectType ?? inferProjectTypeFrom(
      {
        machineDefinitions: normalizedMachineDefinitions,
        selectedMachineId: normalizedSelectedMachineId,
      },
      authoritativeProject.stock,
    ),
    showFeatureInfo: authoritativeProject.meta.showFeatureInfo ?? true,
    showDimensions: authoritativeProject.meta.showDimensions ?? true,
    copyMode: authoritativeProject.meta.copyMode ?? 'reference',
    maxTravelZ: authoritativeProject.meta.maxTravelZ ?? defaultMaxTravelZ(authoritativeProject.meta.units),
    operationClearanceZ: authoritativeProject.meta.operationClearanceZ ?? defaultOperationClearanceZ(authoritativeProject.meta.units),
    clampClearanceXY: authoritativeProject.meta.clampClearanceXY ?? defaultClampClearanceXY(authoritativeProject.meta.units),
    clampClearanceZ: authoritativeProject.meta.clampClearanceZ ?? defaultClampClearanceZ(authoritativeProject.meta.units),
    machineDefinitions: normalizedMachineDefinitions,
    selectedMachineId: normalizedSelectedMachineId,
  }

  const stockBounds = getStockBounds(authoritativeProject.stock)
  // The legacy rule moves an origin that sits on the block's min corner (its
  // former default). A bar — round or square — is never a legacy file, so a
  // bar whose origin the user put on its min corner reloads unchanged
  // (#1016 C2-S2: a square blank keeps a custom corner origin too).
  const legacyDefaultOrigin = authoritativeProject.origin
    && authoritativeProject.origin.name === 'Origin'
    && authoritativeProject.origin.x === stockBounds.minX
    && authoritativeProject.origin.y === stockBounds.minY
    && authoritativeProject.origin.z === authoritativeProject.stock.thickness
    && !isBarStock(authoritativeProject.stock)
  const deduped = dedupeProjectIds({
    ...authoritativeProject,
    meta,
    stock: canonicalizeStock(authoritativeProject.stock),
    // normalizeTool backfills missing plasma fields, even in mid-release 3.3 files.
    tools: authoritativeProject.tools.map((tool, index) => normalizeTool(tool, authoritativeProject.meta.units, index)),
    tabs: authoritativeProject.tabs.map((tab, index) => normalizeTab(tab, authoritativeProject.meta.units, index)),
    clamps: authoritativeProject.clamps.map((clamp, index) => normalizeClamp(clamp, authoritativeProject.meta.units, index)),
    origin: authoritativeProject.origin
      ? (legacyDefaultOrigin ? defaultOrigin(authoritativeProject.stock) : authoritativeProject.origin)
      : defaultOrigin(authoritativeProject.stock),
  })
  const normalizedBase = syncFeatureTreeProject(deduped)
  // Plasma operation defaults also key on missing fields, including mid-release 3.3 files.
  const operations = authoritativeProject.operations.map((operation, index) => normalizeOperation(operation, normalizedBase, index))
  if (!validBandProject(normalizedBase)) throw new Error('Invalid stock layers, setup membership or stock thickness.')
  if (normalizedBase.bands?.layerTabs) {
    const index = setups.find(s => s.id === normalizedBase.activeSetupId)?.band ?? setups[0].band ?? 0
    normalizedBase.tabs = normalizedBase.bands.layerTabs[index]
  }
  assertOperationSetupsExist(operations, setups)
  const backdrop = normalizeBackdrop(authoritativeProject.backdrop, normalizedBase)
  if (migrationInfo) {
    migrationInfo.backdropRemoved = Boolean(authoritativeProject.backdrop?.imageDataUrl) && backdrop === null
  }
  // Stamps every operation with its setup and rebuilds each setup's list.
  const prunedProject = syncProjectSetups(pruneUnusedModelAssets({
    ...normalizedBase,
    backdrop,
    operations,
  }))
  const resolvedStockSource = prunedProject.stock.sourceFeature
    ? resolveFeatureRow(prunedProject, prunedProject.stock.sourceFeature)
    : null
  if (prunedProject.stock.shaped) {
    const shape = prunedProject.stock.shaped
    if (!shape.side || typeof shape.side.id !== 'string' || !shape.side.id ||
      !Number.isFinite(prunedProject.stock.thickness)) throw new Error('Invalid stock side source.')
    prunedProject.stock.shaped = { ...shape, side: normalizeInstance(shape.side, featureDefinitions) }
  }
  const paired = prunedProject.stock.shaped ? refreshedStock(prunedProject) : null
  if (typeof paired === 'string' || (paired && (prunedProject.features.length !== paired.features.length ||
    Math.abs(paired.stock.thickness - prunedProject.stock.thickness) > 1e-6))) throw new Error('Invalid shaped stock sources.')
  const migrated = migrateRetractHeightToRelative(paired ?? (resolvedStockSource
    ? {
        ...prunedProject,
        stock: {
          ...prunedProject.stock,
          profile: resolvedStockSource.sketch.profile,
          thickness: typeof resolvedStockSource.z_top === 'number'
            ? resolvedStockSource.z_top
            : prunedProject.stock.thickness,
        },
      }
    : prunedProject), sourceVersion, fileRetractPositions)
  const edgeEntry = migrateDormantEdgeEntryStrategy(migrated.project, sourceVersion)
  if (migrationInfo) {
    migrationInfo.retractHeightsReexpressed = migrated.rewritten
    migrationInfo.edgeEntryStrategiesReset = edgeEntry.rewritten
  }
  syncIdCounter(edgeEntry.project)
  // A round bar's chuck and tailstock are centred and their height derived
  // (#392 slice C). The stock and clamps are canonical by now. Canned models
  // regenerate their mesh from the saved parameters here, so a file opened in
  // another build cannot disagree with itself about the geometry (#1112 A2).
  const rebuiltCannedModels = rebuildCannedShapeModels(edgeEntry.project)
  return syncRoundWorkholding(pruneUnusedModelAssets(rebuiltCannedModels))
}
