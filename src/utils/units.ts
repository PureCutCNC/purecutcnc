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

import type { ToolCuttingSettings } from '../toolPresets'
import type {
  BackdropImage,
  Clamp,
  DimensionAnchor,
  DimensionAnnotation,
  DimensionRef,
  FeatureDefinition,
  FeatureInstance,
  GlobalConstraint,
  GridSettings,
  LocalConstraint,
  LocalDimension,
  MachiningSetup,
  NamedDimension,
  Operation,
  Point,
  Project,
  ProjectMeta,
  Segment,
  SketchProfile,
  STLFeatureData,
  Stock,
  Tab,
  TextFeatureData,
  Tool,
} from '../types/project'
import { convertCannedShapeData } from '../cannedShapes'

export type Units = ProjectMeta['units']

export const MM_PER_INCH = 25.4

/**
 * Geometric tolerance, in millimetres, shared by export-stage arc fitting and
 * the exported-motion verification that checks its result.
 *
 * Both sides must read this same value: the fitter accepts a run whose points
 * lie within this residual of the fitted circle, and the verifier confirms the
 * emitted arc still holds those points to the same bound. If the two drifted
 * apart, export would emit arcs the diagnostic then reports as deviations
 * (issue #370).
 */
export const EXPORT_GEOMETRY_TOLERANCE_MM = 0.01

/** {@link EXPORT_GEOMETRY_TOLERANCE_MM} expressed in the project's own units. */
export function exportGeometryTolerance(units: Units): number {
  return units === 'mm' ? EXPORT_GEOMETRY_TOLERANCE_MM : EXPORT_GEOMETRY_TOLERANCE_MM / MM_PER_INCH
}

export function convertLength(value: number, from: Units, to: Units): number {
  if (from === to) {
    return value
  }

  return from === 'mm' ? value / MM_PER_INCH : value * MM_PER_INCH
}

export function parseLengthInput(text: string, _units: Units): number | null {
  void _units
  const normalized = text.trim().replace(/,/g, '')
  if (!normalized) {
    return null
  }

  const parsed = Number(normalized)
  return Number.isFinite(parsed) ? parsed : null
}

export function formatLength(
  value: number,
  units: Units,
  options?: { maximumFractionDigits?: number },
): string {
  const maximumFractionDigits = options?.maximumFractionDigits ?? (units === 'inch' ? 4 : 3)
  const fixed = value.toFixed(maximumFractionDigits)
  return fixed.replace(/(\.\d*?[1-9])0+$/u, '$1').replace(/\.0+$/u, '')
}

export function formatAngle(degrees: number, options?: { maximumFractionDigits?: number }): string {
  const maximumFractionDigits = options?.maximumFractionDigits ?? 1
  const fixed = degrees.toFixed(maximumFractionDigits)
  const trimmed = fixed.replace(/(\.\d*?[1-9])0+$/u, '$1').replace(/\.0+$/u, '')
  return `${trimmed}°`
}

function convertPoint(point: Point, from: Units, to: Units): Point {
  return {
    x: convertLength(point.x, from, to),
    y: convertLength(point.y, from, to),
  }
}

function convertSegment(segment: Segment, from: Units, to: Units): Segment {
  if (segment.type === 'arc' || segment.type === 'circle') {
    return {
      ...segment,
      to: convertPoint(segment.to, from, to),
      center: convertPoint(segment.center, from, to),
    }
  }

  if (segment.type === 'bezier') {
    return {
      ...segment,
      to: convertPoint(segment.to, from, to),
      control1: convertPoint(segment.control1, from, to),
      control2: convertPoint(segment.control2, from, to),
    }
  }

  return {
    ...segment,
    to: convertPoint(segment.to, from, to),
  }
}

function convertProfile(profile: SketchProfile, from: Units, to: Units): SketchProfile {
  return {
    ...profile,
    start: convertPoint(profile.start, from, to),
    segments: profile.segments.map((segment) => convertSegment(segment, from, to)),
    closed: profile.closed,
  }
}

function convertDimensionRef(value: DimensionRef, from: Units, to: Units): DimensionRef {
  return typeof value === 'number' ? convertLength(value, from, to) : value
}

function convertNamedDimension(dimension: NamedDimension, from: Units, to: Units): NamedDimension {
  return {
    ...dimension,
    value: convertLength(dimension.value, from, to),
  }
}

function convertLocalDimension(dimension: LocalDimension, from: Units, to: Units): LocalDimension {
  if (dimension.type === 'angle') {
    return dimension
  }

  return {
    ...dimension,
    value: convertLength(dimension.value, from, to),
  }
}

function convertLocalConstraint(constraint: LocalConstraint, from: Units, to: Units): LocalConstraint {
  if (constraint.value === undefined) {
    return constraint
  }

  if (constraint.type === 'fixed_angle') {
    return constraint
  }

  if (constraint.type === 'fixed_distance' || constraint.type === 'fixed_radius') {
    return {
      ...constraint,
      value: convertLength(constraint.value, from, to),
      anchor_point: constraint.anchor_point
        ? { x: convertLength(constraint.anchor_point.x, from, to), y: convertLength(constraint.anchor_point.y, from, to) }
        : constraint.anchor_point,
      reference_point: constraint.reference_point
        ? { x: convertLength(constraint.reference_point.x, from, to), y: convertLength(constraint.reference_point.y, from, to) }
        : constraint.reference_point,
      reference_segment: constraint.reference_segment
        ? {
            a: { x: convertLength(constraint.reference_segment.a.x, from, to), y: convertLength(constraint.reference_segment.a.y, from, to) },
            b: { x: convertLength(constraint.reference_segment.b.x, from, to), y: convertLength(constraint.reference_segment.b.y, from, to) },
          }
        : constraint.reference_segment,
    }
  }

  return constraint
}

function convertDimensionAnchor(anchor: DimensionAnchor, from: Units, to: Units): DimensionAnchor {
  // Only `free` anchors store a literal coordinate; anchored kinds resolve from
  // geometry at render time and need no conversion.
  if (anchor.kind === 'free') {
    return { ...anchor, point: convertPoint(anchor.point, from, to) }
  }
  return anchor
}

function convertDimensionAnnotation(annotation: DimensionAnnotation, from: Units, to: Units): DimensionAnnotation {
  return {
    ...annotation,
    a: convertDimensionAnchor(annotation.a, from, to),
    b: annotation.b ? convertDimensionAnchor(annotation.b, from, to) : annotation.b,
    c: annotation.c ? convertDimensionAnchor(annotation.c, from, to) : annotation.c,
    // offset/labelOffset are world lengths regardless of dimension type. Angle
    // dimensions carry no length value (it is computed live), so nothing else converts.
    offset: convertLength(annotation.offset, from, to),
    labelOffset: annotation.labelOffset === undefined
      ? annotation.labelOffset
      : convertLength(annotation.labelOffset, from, to),
  }
}

function convertGlobalConstraint(constraint: GlobalConstraint, from: Units, to: Units): GlobalConstraint {
  if (constraint.value === undefined) {
    return constraint
  }

  if (constraint.type === 'equal_spacing') {
    return {
      ...constraint,
      value: convertLength(constraint.value, from, to),
    }
  }

  return constraint
}

function convertTextFeatureData(text: TextFeatureData | null | undefined, from: Units, to: Units): TextFeatureData | null | undefined {
  if (!text) return text
  return {
    ...text,
    size: convertLength(text.size, from, to),
    ...(text.stencil
      ? { stencil: { ...text.stencil, bridgeWidth: convertLength(text.stencil.bridgeWidth, from, to) } }
      : {}),
  }
}

/**
 * Convert a definition's STL record.
 *
 * `convertScale` is false for a canned definition: its mesh is regenerated in
 * the new units from the converted parameters by `rebuildCannedShapeModels`, so
 * `stl.scale` is the dimensionless user factor applied to that mesh, not a
 * bridge between two coordinate systems. Converting it too would apply the unit
 * change twice and grow the model 25.4x on inch -> mm (issue #1157). An imported
 * model's asset stays in its source coordinates, so its scale does convert.
 */
function convertStlFeatureData(
  stl: STLFeatureData | null | undefined,
  from: Units,
  to: Units,
  convertScale: boolean,
): STLFeatureData | null | undefined {
  if (!stl) return stl
  return {
    ...stl,
    ...(convertScale ? { scale: convertLength(stl.scale, from, to) } : {}),
    // A canned definition has no silhouette of its own: nothing creates one, and
    // the rebuild regenerates the mesh from the parameters and drops any stored
    // paths. Converting a stale one is therefore harmless. An imported model's
    // silhouette is real project-space geometry and must convert.
    silhouettePaths: stl.silhouettePaths?.map((path) =>
      path.map((point) => convertPoint(point, from, to))),
  }
}

function convertFeatureDefinition(
  definition: FeatureDefinition,
  from: Units,
  to: Units,
): FeatureDefinition {
  return {
    ...definition,
    profile: convertProfile(definition.profile, from, to),
    dimensions: definition.dimensions.map((dimension) => convertLocalDimension(dimension, from, to)),
    text: convertTextFeatureData(definition.text, from, to),
    // Canned parameters are project-unit lengths. The generator owns which of
    // its fields are lengths; a stored shape whose parameters kept the old unit
    // would regenerate at the wrong size (issue #1112).
    ...(definition.canned
      ? { canned: convertCannedShapeData(definition.canned, (value) => convertLength(value, from, to)) }
      : {}),
    // A canned definition regenerates its mesh in the new units, so its scale
    // must not be converted with it (issue #1157). Imported models keep theirs.
    stl: convertStlFeatureData(definition.stl, from, to, !definition.canned),
  }
}

function convertFeatureInstance(
  feature: FeatureInstance,
  from: Units,
  to: Units,
): FeatureInstance {
  return {
    ...feature,
    transform: {
      ...feature.transform,
      e: convertLength(feature.transform.e, from, to),
      f: convertLength(feature.transform.f, from, to),
    },
    constraints: feature.constraints.map((constraint) => convertLocalConstraint(constraint, from, to)),
    z_top: convertDimensionRef(feature.z_top, from, to),
    z_bottom: convertDimensionRef(feature.z_bottom, from, to),
  }
}

function convertStock(stock: Stock, from: Units, to: Units): Stock {
  return {
    ...stock,
    profile: convertProfile(stock.profile, from, to),
    thickness: convertLength(stock.thickness, from, to),
    origin: convertPoint(stock.origin, from, to),
    ...(stock.shaped && { shaped: { ...stock.shaped,
      offset: convertLength(stock.shaped.offset, from, to),
      section: stock.shaped.section.map(p => convertPoint(p, from, to)),
      side: convertFeatureInstance(stock.shaped.side, from, to),
    } }),
    sourceFeature: stock.sourceFeature
      ? convertFeatureInstance(stock.sourceFeature, from, to)
      : stock.sourceFeature,
  }
}

function convertGrid(grid: GridSettings, from: Units, to: Units): GridSettings {
  return {
    ...grid,
    extent: convertLength(grid.extent, from, to),
    majorSpacing: convertLength(grid.majorSpacing, from, to),
    minorSpacing: convertLength(grid.minorSpacing, from, to),
    snapIncrement: convertLength(grid.snapIncrement, from, to),
  }
}

export function convertToolPresetUnits<T extends ToolCuttingSettings>(preset: T, from: Units, to: Units): T {
  if (from === to) return preset
  return {
    ...preset,
    feed: convertLength(preset.feed, from, to),
    plungeFeed: convertLength(preset.plungeFeed, from, to),
    stepdown: convertLength(preset.stepdown, from, to),
  }
}

function convertTool(tool: Tool, from: Units, to: Units): Tool {
  return {
    ...tool,
    units: to,
    diameter: convertLength(tool.diameter, from, to),
    ...(tool.cornerRadius === undefined ? {} : { cornerRadius: convertLength(tool.cornerRadius, from, to) }),
    ...(tool.tipRadius === undefined ? {} : { tipRadius: convertLength(tool.tipRadius, from, to) }),
    ...(tool.cuttingLength === undefined ? {} : { cuttingLength: convertLength(tool.cuttingLength, from, to) }),
    defaultFeed: convertLength(tool.defaultFeed, from, to),
    defaultPlungeFeed: convertLength(tool.defaultPlungeFeed, from, to),
    defaultStepdown: convertLength(tool.defaultStepdown, from, to),
    maxCutDepth: convertLength(tool.maxCutDepth, from, to),
    ...(tool.presets ? { presets: tool.presets.map((preset) => convertToolPresetUnits(preset, from, to)) } : {}),
    ...(tool.type === 'plasma' ? {
      pierceHeight: convertLength(tool.pierceHeight ?? 0, from, to),
      cutHeight: convertLength(tool.cutHeight ?? 0, from, to),
    } : {}),
  }
}

export function convertToolUnits(tool: Tool, toUnits: Units): Tool {
  return convertTool(tool, tool.units, toUnits)
}

function convertOperation(operation: Operation, from: Units, to: Units): Operation {
  return {
    ...operation,
    ...(operation.plasmaLeadInLength === undefined ? {} : { plasmaLeadInLength: convertLength(operation.plasmaLeadInLength, from, to) }),
    ...(operation.plasmaLeadOutLength === undefined ? {} : { plasmaLeadOutLength: convertLength(operation.plasmaLeadOutLength, from, to) }),
    ...(operation.plasmaStartPoint === undefined ? {} : { plasmaStartPoint: { x: convertLength(operation.plasmaStartPoint.x, from, to), y: convertLength(operation.plasmaStartPoint.y, from, to) } }),
    ...(operation.plasmaStartPoints === undefined ? {} : { plasmaStartPoints: Object.fromEntries(Object.entries(operation.plasmaStartPoints).map(([id, point]) => [id, { x: convertLength(point.x, from, to), y: convertLength(point.y, from, to) }])) }),
    stepdown: convertLength(operation.stepdown, from, to),
    feed: convertLength(operation.feed, from, to),
    plungeFeed: convertLength(operation.plungeFeed, from, to),
    // Only a number converts: a stored null or other non-number stays exactly
    // as it was, so it is still refused after a unit change (issue #834).
    ...(typeof operation.verticalOvercut === 'number' ? { verticalOvercut: convertLength(operation.verticalOvercut, from, to) } : {}),
    ...(operation.rotaryChuckSupport === undefined ? {} : { rotaryChuckSupport: convertLength(operation.rotaryChuckSupport, from, to) }),
    ...(operation.rotaryTailSupport === undefined ? {} : { rotaryTailSupport: convertLength(operation.rotaryTailSupport, from, to) }),
    stockToLeaveRadial: convertLength(operation.stockToLeaveRadial, from, to),
    stockToLeaveAxial: convertLength(operation.stockToLeaveAxial, from, to),
    trochoidalCutWidth: operation.trochoidalCutWidth === undefined
      ? undefined
      : convertLength(operation.trochoidalCutWidth, from, to),
    carveDepth: convertLength(operation.carveDepth, from, to),
    maxCarveDepth: convertLength(operation.maxCarveDepth, from, to),
    peckDepth: operation.peckDepth === undefined
      ? undefined
      : convertLength(operation.peckDepth, from, to),
    countersinkDiameter: operation.countersinkDiameter === undefined
      ? undefined
      : convertLength(operation.countersinkDiameter, from, to),
    retractHeight: operation.retractHeight === undefined
      ? undefined
      : convertLength(operation.retractHeight, from, to),
    finishScallopHeight: operation.finishScallopHeight === undefined
      ? undefined
      : convertLength(operation.finishScallopHeight, from, to),
    waterlineMicroStepover: operation.waterlineMicroStepover === undefined
      ? undefined
      : convertLength(operation.waterlineMicroStepover, from, to),
    waterlineRefinementThreshold: operation.waterlineRefinementThreshold === undefined
      ? undefined
      : convertLength(operation.waterlineRefinementThreshold, from, to),
    waterlineTipStepdown: operation.waterlineTipStepdown === undefined
      ? undefined
      : convertLength(operation.waterlineTipStepdown, from, to),
  }
}

function convertTab(tab: Tab, from: Units, to: Units): Tab {
  return {
    ...tab,
    x: convertLength(tab.x, from, to),
    y: convertLength(tab.y, from, to),
    w: convertLength(tab.w, from, to),
    h: convertLength(tab.h, from, to),
    z_top: convertLength(tab.z_top, from, to),
    z_bottom: convertLength(tab.z_bottom, from, to),
  }
}

function convertClamp(clamp: Clamp, from: Units, to: Units): Clamp {
  return {
    ...clamp,
    x: convertLength(clamp.x, from, to),
    y: convertLength(clamp.y, from, to),
    w: convertLength(clamp.w, from, to),
    h: convertLength(clamp.h, from, to),
    height: convertLength(clamp.height, from, to),
  }
}

function convertOrigin(origin: Project['origin'], from: Units, to: Units): Project['origin'] {
  return {
    ...origin,
    x: convertLength(origin.x, from, to),
    y: convertLength(origin.y, from, to),
    z: convertLength(origin.z, from, to),
  }
}

/** Registration points are stock-space lengths; everything else about a setup is unitless. */
function convertSetup(setup: MachiningSetup, from: Units, to: Units): MachiningSetup {
  return {
    ...setup,
    registration: setup.registration.map((reference) => {
      const { target } = reference
      if (target.type === 'point') {
        return { ...reference, target: { ...target, point: convertPoint(target.point, from, to) } }
      }
      if (target.type === 'edge') {
        return {
          ...reference,
          target: { ...target, start: convertPoint(target.start, from, to), end: convertPoint(target.end, from, to) },
        }
      }
      return reference
    }),
  }
}

function convertBackdrop(backdrop: BackdropImage, from: Units, to: Units): BackdropImage {
  return {
    ...backdrop,
    center: convertPoint(backdrop.center, from, to),
    width: convertLength(backdrop.width, from, to),
    height: convertLength(backdrop.height, from, to),
  }
}

export function convertProjectUnits(project: Project, toUnits: Units): Project {
  const fromUnits = project.meta.units
  if (fromUnits === toUnits) {
    return project
  }

  return {
    ...project,
    meta: {
      ...project.meta,
      units: toUnits,
      maxTravelZ: convertLength(project.meta.maxTravelZ, fromUnits, toUnits),
      operationClearanceZ: convertLength(project.meta.operationClearanceZ, fromUnits, toUnits),
      clampClearanceXY: convertLength(project.meta.clampClearanceXY, fromUnits, toUnits),
      clampClearanceZ: convertLength(project.meta.clampClearanceZ, fromUnits, toUnits),
      ...(typeof project.meta.maxSpoilboardCutDepth === 'number'
        ? { maxSpoilboardCutDepth: convertLength(project.meta.maxSpoilboardCutDepth, fromUnits, toUnits) }
        : {}),
    },
    grid: convertGrid(project.grid, fromUnits, toUnits),
    stock: convertStock(project.stock, fromUnits, toUnits),
    origin: convertOrigin(project.origin, fromUnits, toUnits),
    backdrop: project.backdrop ? convertBackdrop(project.backdrop, fromUnits, toUnits) : null,
    dimensions: Object.fromEntries(
      Object.entries(project.dimensions).map(([key, dimension]) => [
        key,
        convertNamedDimension(dimension, fromUnits, toUnits),
      ]),
    ),
    annotations: project.annotations.map((annotation) => convertDimensionAnnotation(annotation, fromUnits, toUnits)),
    featureDefinitions: Object.fromEntries(
      Object.entries(project.featureDefinitions).map(([id, definition]) => [
        id,
        convertFeatureDefinition(definition, fromUnits, toUnits),
      ]),
    ),
    features: project.features.map((feature) => convertFeatureInstance(feature, fromUnits, toUnits)),
    global_constraints: project.global_constraints.map((constraint) => convertGlobalConstraint(constraint, fromUnits, toUnits)),
    tools: project.tools,
    operations: project.operations.map((operation) => convertOperation(operation, fromUnits, toUnits)),
    ...(project.bands && { bands: {
      splits: project.bands.splits.map(z => convertLength(z, fromUnits, toUnits)),
      layers: project.bands.layers,
      datum: project.bands.datum,
      layerTabs: project.bands.layerTabs.map(layer => layer.map(tab => convertTab(tab, fromUnits, toUnits))),
    } }),
    setups: (project.setups ?? []).map((setup) => convertSetup(setup, fromUnits, toUnits)),
    tabs: project.tabs.map((tab) => convertTab(tab, fromUnits, toUnits)),
    clamps: project.clamps.map((clamp) => convertClamp(clamp, fromUnits, toUnits)),
  }
}
