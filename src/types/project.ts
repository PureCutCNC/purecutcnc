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

import type { MachineDefinition } from '../engine/gcode/types'
import type { SnapMode } from '../sketch/snapping'

// ============================================================
// Core geometry primitives
// ============================================================

export interface Point {
  x: number
  y: number
}

export interface LineSegment {
  type: 'line'
  to: Point
}

export interface ArcSegment {
  type: 'arc'
  to: Point
  center: Point
  clockwise: boolean
}

export interface BezierSegment {
  type: 'bezier'
  to: Point
  control1: Point
  control2: Point
}

export type CircleSegment = {
  type: 'circle'
  center: Point
  to: Point
  clockwise: boolean
}

export type Segment = LineSegment | ArcSegment | BezierSegment | CircleSegment

export interface SketchProfile {
  start: Point
  segments: Segment[]
  closed: boolean
}

// ============================================================
// Dimensions (parametric)
// ============================================================

// A DimensionRef is either a literal number or a named dimension key
export type DimensionRef = number | string

export interface NamedDimension {
  id: string
  name: string
  value: number
  formula: string | null   // e.g. "stock_thickness - 3"
}

// ============================================================
// Dimension annotations (measure / drawing dimensions)
//
// These are *drawing* annotations (distances, radii, angles) shown on the
// sketch canvas. They are inert: toolpaths, G-code, CSG and simulation ignore
// them. Distinct from `Project.dimensions` (parametric NamedDimension values
// that drive feature Z-depths). A dimension never stores its measured value —
// the value is recomputed live from its anchors so it follows geometry edits.
// ============================================================

// What a non-free anchor points at. v1: features + stock + machine origin.
export type AnchorTarget =
  | { source: 'feature'; featureId: string }
  | { source: 'stock' }

export interface ConstraintSegmentReference {
  target: AnchorTarget
  segmentIndex: number
}

export interface ConstraintIntersectionReference {
  a: ConstraintSegmentReference
  b: ConstraintSegmentReference
}

// A reference to a live point in the scene. Resolves to a world Point each frame.
export type DimensionAnchor =
  | { kind: 'free'; point: Point }                                  // unattached, fixed world point
  | { kind: 'vertex'; target: AnchorTarget; vertexIndex: number }   // profile vertex (profileVertices order)
  | { kind: 'midpoint'; target: AnchorTarget; segmentIndex: number }
  | { kind: 'center'; target: AnchorTarget; segmentIndex: number }  // arc / circle centre
  // Point on an arc/circle boundary identified by an angle (radians) relative
  // to the segment's radius-handle direction. Lets a radius/diameter dimension
  // keep its drawn direction when the feature moves, rotates, or resizes.
  | { kind: 'circleEdge'; target: AnchorTarget; segmentIndex: number; relativeAngle: number }
  // Point along a straight segment at parameter t∈[0,1]. Lets a line-snap edge
  // pick on a line segment follow the feature instead of staying frozen in
  // world space (e.g. angle dimensions whose rays land on a rectangle edge).
  | { kind: 'segmentPoint'; target: AnchorTarget; segmentIndex: number; t: number }
  | { kind: 'origin' }                                              // machine origin

export type DimensionType =
  | 'aligned'     // true distance, dimension line parallel to the two points
  | 'horizontal'  // |Δx| between two points
  | 'vertical'    // |Δy| between two points
  | 'radius'      // R of an arc/circle (anchor a = center, anchor b = edge)
  | 'diameter'    // Ø of an arc/circle
  | 'angle'       // angle at vertex a between rays to b and c

export interface DimensionAnnotation {
  id: string                    // 'dim0001'
  type: DimensionType
  a: DimensionAnchor            // primary anchor (linear start / arc center / angle vertex)
  b?: DimensionAnchor           // second anchor (linear end / arc edge / angle ray-1)
  c?: DimensionAnchor           // third anchor (angle ray-2)
  offset: number                // perpendicular distance of the dimension line from the
                                // measured points (world units); sign chooses the side
  labelOffset?: number          // optional slide of the label along the dimension line (world units)
  textOverride?: string | null  // optional manual label text (value still computed for tooltip)
  precisionOverride?: number | null
  visible: boolean
  locked: boolean
}

// ============================================================
// Constraints
// ============================================================

export type LocalConstraintType =
  | 'horizontal'
  | 'vertical'
  | 'equal_length'
  | 'equal_radius'
  | 'tangent'
  | 'fixed_distance'
  | 'fixed_angle'
  | 'fixed_radius'

export type GlobalConstraintType =
  | 'concentric'
  | 'equal_spacing'
  | 'symmetric'
  | 'coincident_edge'

export interface LocalConstraint {
  id: string
  type: LocalConstraintType
  segment_ids: string[]
  value?: number
  anchor_point?: Point
  reference_point?: Point
  reference_segment?: {
    a: Point
    b: Point
  }

  // Semantic index references (source of truth when present)
  anchor_index?: number          // vertex index, or -1 for natural center
  anchor_type?: 'anchor' | 'midpoint'
  reference_feature_id?: string  // mirrors segment_ids[0]
  reference_index?: number       // vertex/segment index, or -1 for natural center
  reference_type?: 'anchor' | 'midpoint' | 'segment' | 'point_on_segment' | 'intersection'
  reference_t?: number  // fractional position [0,1] along segment for 'point_on_segment'
  reference_snap_mode?: SnapMode // original picked snap mode for UI display
  reference_intersection?: ConstraintIntersectionReference

  // Validity
  is_invalid?: boolean
  error_message?: string
}

export interface GlobalConstraint {
  id: string
  type: GlobalConstraintType
  feature_ids: string[]
  value?: number
}

// ============================================================
// Sketch — embedded in each feature
// ============================================================

export interface Sketch {
  profile: SketchProfile
  origin: Point               // position on stock
  orientationAngle: number    // local +Y axis angle in degrees, relative to project +X
  dimensions: LocalDimension[]
  constraints: LocalConstraint[]
}

export interface LocalDimension {
  id: string
  type: 'distance' | 'radius' | 'angle'
  value: number
  name?: string
  segment_ids: string[]
}

// ============================================================
// Feature — core building block
// ============================================================

export type FeatureOperation = 'add' | 'subtract' | 'region' | 'model' | 'line' | 'construction'
export type RegionMaskMode = 'include' | 'exclude'
export type TextFontStyle = 'skeleton' | 'outline'
export type TextFontId =
  | 'simple_stroke'
  | 'simple_stroke_italic'
  | 'simple_stroke_condensed'
  | 'simple_stroke_condensed_italic'
  | 'helvetiker_regular'
  | 'helvetiker_bold'
  | 'helvetiker_regular_italic'
  | 'helvetiker_bold_italic'
  | 'helvetiker_regular_condensed'
  | 'helvetiker_bold_condensed'
  | 'helvetiker_regular_condensed_italic'
  | 'helvetiker_bold_condensed_italic'
  | 'optimer_regular'
  | 'optimer_bold'
  | 'optimer_regular_italic'
  | 'optimer_bold_italic'
  | 'gentilis_regular'
  | 'gentilis_bold'
  | 'gentilis_regular_italic'
  | 'gentilis_bold_italic'
  | 'droid_sans_regular'
  | 'droid_sans_bold'
  | 'droid_sans_mono_regular'
  | 'droid_sans_regular_italic'
  | 'droid_sans_bold_italic'
  | 'droid_sans_mono_regular_italic'
  | 'droid_serif_regular'
  | 'droid_serif_bold'
  | 'droid_serif_regular_italic'
  | 'droid_serif_bold_italic'
export type FeatureKind = 'rect' | 'circle' | 'ellipse' | 'polygon' | 'spline' | 'composite' | 'text' | 'stl'

/** Whether glyphs rotate with the baseline tangent or keep world orientation. */
export type TextBaselineOrientation = 'fixed' | 'follow'

/** Which point of the text run sits at the layout's anchor position. */
export type TextBaselineAnchor = 'start' | 'center' | 'end'

/**
 * How the run's natural width, the baseline span, and the glyph size resolve
 * against each other. They are one equation (`width = radius * sweep` on an
 * arc), so exactly one of them has to give way.
 *
 * - `natural` keeps the size the user typed and lets the span follow.
 * - `fill`    keeps the span and scales the whole run *uniformly* to fit it.
 *
 * Uniform is load-bearing, not a detail: a horizontal-only stretch would cut
 * visibly distorted letterforms, and unlike a screen mock-up that cannot be
 * undone in the material.
 */
export type TextBaselineFit = 'natural' | 'fill'

/**
 * Which edge of the run lands on the curve.
 *
 * Derived from the travel direction rather than stored: the run always wants
 * its body on the outside of the curve, and which edge that is flips when the
 * direction does.
 */
export type TextBaselineAttach = 'bottom' | 'top'

/**
 * A curved baseline for a text feature. Absent/null is the historical straight
 * horizontal run, so every project saved before this existed loads unchanged
 * and no format version bump is needed.
 *
 * Geometry here is **template-local**: the arc is centred on the template
 * origin, and a path snapshot is stored in the same space. The template is
 * mapped onto the feature's frame at resolve time, so a `FeatureDefinition`
 * stays self-contained and every instance re-resolves under its own transform.
 */
export type TextLayout =
  | {
      kind: 'arc'
      /** Circle centre, in definition-local space. */
      center: Point
      radius: number
      /** Anchor position on the circle. 0 = 3 o'clock, positive = clockwise on screen. */
      angleDegrees: number
      sweepDegrees: number
      anchor: TextBaselineAnchor
      fit: TextBaselineFit
      /**
       * Travel direction, and with it which half of the circle the run
       * occupies and which edge of the run lands on the curve: `cw` writes
       * across the top with the run sitting on the circle, `ccw` across the
       * bottom with the run hanging below it. Both read left to right and
       * neither ends up inside the ring. (Upright at 12 o'clock and
       * at 6 o'clock). That is the top-arc / bottom-arc choice.
       */
      direction: 'cw' | 'ccw'
      orientation: TextBaselineOrientation
    }
  | {
      kind: 'path'
      /** Snapshot of the guide outline, baked at commit so the definition stays self-contained. */
      path: SketchProfile
      startOffset: number
      endOffset: number
      anchor: TextBaselineAnchor
      fit: TextBaselineFit
      /** Walk the guide backwards. The path analogue of `direction` above. */
      reversed: boolean
      orientation: TextBaselineOrientation
      /**
       * The feature the path was copied from, when it is still known. The path
       * itself stays baked (deleting or editing the source cannot break the
       * run); this only lets Properties offer "Refresh" to copy it again
       * (issue #1112 slice E). Absent on runs wrapped before the field existed.
       */
      sourceFeatureId?: string
    }

/**
 * Bridges that keep the enclosed middles of cut-through letters attached to the
 * sheet (issue #1242). Used by outline text with the Subtract operation; kept
 * but inert otherwise, so switching style or operation back restores it.
 */
export interface TextStencilSettings {
  /** Material left standing, measured on the finished part in project units. */
  bridgeWidth: number
  bridgesPerCounter: 1 | 2
}

export interface TextFeatureData {
  text: string
  style: TextFontStyle
  fontId: TextFontId
  size: number
  /** Absent means no stencil bridges. */
  stencil?: TextStencilSettings
}

/**
 * Deep-copy a text layout.
 *
 * Text data is copied with a shallow `{ ...text }` in several places (the
 * project normaliser, the `.camj` importer, definition edits). A shallow copy
 * would leave a definition and its source sharing one nested layout object —
 * and for a path layout, one `SketchProfile` — so every one of those sites has
 * to route through this instead.
 */
export function cloneTextLayout(layout: TextLayout | null | undefined): TextLayout | null {
  if (!layout) return null
  if (layout.kind === 'arc') return { ...layout, center: { ...layout.center } }
  return {
    ...layout,
    path: {
      start: { ...layout.path.start },
      segments: layout.path.segments.map((segment) => (
        segment.type === 'arc' || segment.type === 'circle'
          ? { ...segment, to: { ...segment.to }, center: { ...segment.center } }
          : segment.type === 'bezier'
            ? { ...segment, to: { ...segment.to }, control1: { ...segment.control1 }, control2: { ...segment.control2 } }
            : { ...segment, to: { ...segment.to } }
      )),
      closed: layout.path.closed,
    },
  }
}

/** Deep-copy text feature data. */
export function cloneTextFeatureData(text: TextFeatureData | null | undefined): TextFeatureData | null {
  return text ? { ...text, ...(text.stencil ? { stencil: { ...text.stencil } } : {}) } : null
}

/**
 * A value a canned-shape generator stores. The set is deliberately JSON-only:
 * every parameter has to survive the `.camj` round trip unchanged, so a stored
 * shape can regenerate the same outlines after a save and a load (issue #1112).
 */
export type CannedShapeParamValue =
  | number
  | string
  | boolean
  | null
  | CannedShapeParamValue[]
  | { [key: string]: CannedShapeParamValue }

/** Generator-owned parameters, keyed by the generator's own schema. */
export type CannedShapeParams = Record<string, CannedShapeParamValue>

/**
 * Shape data that keeps a parametric shape *canned*: the definition stores the
 * kind and parameters, and the outlines are generated on read instead of being
 * frozen into `profile` (the Text pattern, issue #1112).
 *
 * `kind` is a generator registry key rather than a `FeatureKind` member so a
 * new shape can be added by registering a generator, without widening the
 * stored model or the `FeatureKind` union. The registry lives in
 * `src/cannedShapes/`; the read path is `resolveCannedShapeProfiles` there.
 *
 * An unregistered kind is preserved verbatim on load: a file written by a later
 * build must not lose its shape data when an older build opens it.
 */
export interface CannedShapeData {
  /** Generator registry key, e.g. `'slot'`. */
  kind: string
  /** The generator's parameters, JSON-safe. */
  params: CannedShapeParams
}

function cloneCannedParamValue(value: CannedShapeParamValue): CannedShapeParamValue {
  if (Array.isArray(value)) {
    return value.map(cloneCannedParamValue)
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, cloneCannedParamValue(entry)]),
    )
  }
  return value
}

/** Deep-copy canned-shape data, so two definitions never share one params object. */
export function cloneCannedShapeData(canned: CannedShapeData | null | undefined): CannedShapeData | null {
  return canned
    ? { kind: canned.kind, params: cloneCannedParamValue(canned.params) as CannedShapeParams }
    : null
}

/**
 * Structural check for decorative `.camj` input. It validates only the
 * envelope this file owns (`kind` + `params`); a generator validates its own
 * parameter schema when it is asked to generate.
 */
export function isCannedShapeData(value: unknown): value is CannedShapeData {
  if (value === null || typeof value !== 'object') {
    return false
  }
  const candidate = value as { kind?: unknown; params?: unknown }
  return typeof candidate.kind === 'string'
    && candidate.kind.length > 0
    && candidate.params !== null
    && typeof candidate.params === 'object'
    && !Array.isArray(candidate.params)
}

/**
 * The file format an imported model came from. STEP and Vectric 3D reliefs
 * (`.3dClip` and `.crv3d`) are tessellated once at import (issue #784) and
 * stored as meshes like any other; their source files are never persisted.
 */
export type ImportedModelSourceFormat = 'stl' | 'obj' | 'step' | '3dclip' | 'crv3d'

export interface PersistedImportedMeshBounds {
  minX: number
  maxX: number
  minY: number
  maxY: number
  minZ: number
  maxZ: number
}

export interface PersistedImportedMesh {
  storage: 'mesh-v1'
  sourceFormat?: ImportedModelSourceFormat
  vertexCount: number
  triangleCount: number
  positions: string // base64 Float32Array bytes
  indices: string // base64 Uint32Array bytes
  bounds: PersistedImportedMeshBounds
  /** Present on a relief made from a picture; the mesh stays authoritative. */
  heightImage?: PersistedHeightImage
}

/**
 * The picture a relief was made from and how, so it can be edited again (issue
 * #1508). Optional and additive: a build that does not know it keeps the mesh.
 */
export interface PersistedHeightImage {
  fileName: string
  data: string // base64 bytes of the original PNG or JPG
  /** Lengths are in the mesh's own units, so `STLFeatureData.scale` applies to them too. */
  settings: {
    width: number
    relief: number
    base: number
    smoothing: number
    invert: boolean
    /** Grey level to height points, both 0 to 1. Absent is a straight line. */
    curve?: [number, number][]
  }
}

/**
 * Post-import 3D orientation of an imported model, in degrees.
 *
 * Applied to the definition-local mesh **X first, then Y, then Z** about the
 * model's own axes — i.e. the matrix is `Rz · Ry · Rx`. Degrees (not a
 * quaternion) because the dominant case is 90° snaps, which round-trip exactly
 * and stay readable in the `.camj`. Absent means identity, so every project
 * saved before this field existed loads unchanged.
 *
 * Lives on the definition (`FeatureDefinition.stl`) because the derived
 * silhouette, profile, and top-view image are definition-level; see
 * ARCHITECTURE §4.
 */
export interface ModelOrientation {
  /** Rotation about the model X axis, degrees. Applied first. */
  rx: number
  /** Rotation about the model Y axis, degrees. Applied second. */
  ry: number
  /** Rotation about the model Z axis, degrees. Applied last. */
  rz: number
}

export interface STLFeatureData {
  /** Imported model file format. Missing means legacy STL. */
  format?: ImportedModelSourceFormat
  filePath?: string
  /** Project modelAssets key. Preferred persisted representation for imported models. */
  meshAssetId?: string
  /** Transient/import migration mesh. Normalization moves this into Project.modelAssets. */
  mesh?: PersistedImportedMesh
  /** Legacy embedded source file. New imports should not write this field. */
  fileData?: string // base64
  scale: number
  axisSwap?: 'none' | 'yz' | 'xz' | 'xy'
  /** Post-import 3D orientation. Absent = identity (import orientation). */
  orientation?: ModelOrientation
  /** Legacy imported silhouette PNG. New imports store only topViewDataUrl. */
  silhouetteDataUrl?: string
  /** Project-coordinate projected model silhouette paths. The first/largest path is mirrored in sketch.profile for legacy tools. */
  silhouettePaths?: Point[][]
  topViewDataUrl?: string // pre-rendered top-down model image for sketch view
}


export interface SketchFeature {
  id: string
  name: string
  kind: FeatureKind
  text?: TextFeatureData | null
  /** Curved baseline, in the same space as `sketch.profile`. See {@link FeatureInstance.textLayout}. */
  textLayout?: TextLayout | null
  /** Canned-shape kind and parameters. Definition-owned; a draft carries it until it is minted. */
  canned?: CannedShapeData | null
  stl?: STLFeatureData | null
  folderId: string | null
  sketch: Sketch
  operation: FeatureOperation
  regionMaskMode?: RegionMaskMode
  z_top: DimensionRef
  z_bottom: DimensionRef
  /** See {@link FeatureInstance.authoringFace}. Missing on a draft means Top. */
  authoringFace?: SetupFace
  visible: boolean
  locked: boolean
}

// ============================================================
// Feature References — definition / instance split
// ============================================================

/** 2D affine matrix (a,b,c,d,e,f) representing the instance transform. */
export interface Matrix2D {
  a: number
  b: number
  c: number
  d: number
  e: number
  f: number
}

/** Identity matrix — definition-local geometry maps 1:1 into world space. */
export const IDENTITY_MATRIX: Matrix2D = {
  a: 1,
  b: 0,
  c: 0,
  d: 1,
  e: 0,
  f: 0,
}

/**
 * Shared, canonical feature definition.
 * One definition may be referenced by many FeatureInstances.
 */
export interface FeatureDefinition {
  id: string
  kind: FeatureKind
  profile: SketchProfile
  dimensions: LocalDimension[]
  text?: TextFeatureData | null
  /**
   * Canned shape, if this definition generates its outlines on read instead of
   * using `profile` verbatim. `profile` then holds the shape's placement frame
   * (as Text's holds its run frame), and `canned` is the authoritative data.
   */
  canned?: CannedShapeData | null
  stl?: STLFeatureData | null
  operation: FeatureOperation
  regionMaskMode?: RegionMaskMode
}

/**
 * A placed copy of a {@link FeatureDefinition}. Every feature tree row is an instance.
 */
export interface FeatureInstance {
  id: string
  name: string
  definitionId: string
  transform: Matrix2D
  /**
   * Curved baseline for a text run, in definition-local space. Absent/null is
   * the straight horizontal run.
   *
   * This lives on the **instance**, not the shared definition, because laying a
   * run on a circle is a placement act like `transform` rather than a change to
   * the shared shape: two copies of the same text must be able to wrap two
   * different circles, and curving one copy must not curve the others.
   */
  textLayout?: TextLayout | null
  constraints: LocalConstraint[]
  /**
   * Stock-space Z span — the volumetric truth, whichever face the feature was
   * drawn on. A depth measured from a face is a derived view of this span
   * (`depthFromFace` in `src/engine/setupOrientation.ts`) and is never stored
   * in its place.
   */
  z_top: DimensionRef
  z_bottom: DimensionRef
  /**
   * The stock face this feature is drawn and edited on (issue #944). It says
   * where the feature is authored, not what it means: the span above is
   * unchanged by it. Files saved before setups existed have no value and load
   * as `'top'`. Around stores unrolled plan coordinates with the surface at
   * `thickness` and depths downward, exactly like Top on the same bar.
   */
  authoringFace: SetupFace
  folderId: string | null
  visible: boolean
  locked: boolean
}

export interface FeatureFolder {
  id: string
  name: string
  collapsed: boolean
  section?: 'features' | 'regions' | 'construction'
  grouped?: boolean
}

export type FeatureTreeEntry =
  | { type: 'folder'; folderId: string }
  | { type: 'feature'; featureId: string }

// ============================================================
// Stock
// ============================================================

export interface ShapedStock {
  side: FeatureInstance
  axis: StockAxis
  reverse: boolean
  offset: number
  /** Keep a chosen alignment on resize. Absent for fixed offsets, including older files. */
  align?: 'center' | 'right'
  /** Shared coordinate and Z, rebuilt from the editable sources on load. */
  section: Point[]
}

interface StockBase {
  shaped?: ShapedStock
  // Stock boundary is also a profile (defaults to rectangle)
  profile: SketchProfile
  thickness: number           // Z height of stock block
  material: string            // e.g. "aluminum_6061"
  color: string
  visible: boolean
  origin: Point               // machine coordinate of stock corner
  /** When set, stock is derived from a feature. Feature is removed from features array and stored here. */
  sourceFeatureId?: string | null
  /** Lightweight source instance retained while the stock source is out of the feature tree. */
  sourceFeature?: FeatureInstance | null
}

/** The project axis a round bar lies along and turns about. */
export type StockAxis = 'x' | 'y'

/** A block: an outline extruded by `thickness`. `shape` is absent in files written before round stock existed and is never written for a block. */
export interface BlockStock extends StockBase {
  shape?: 'block'
}

/**
 * A round bar lying along `axis`. `profile` is the rectangle the bar shows
 * from above (length along `axis`, diameter across it) and `thickness` is the
 * diameter, so every reader of the stock's box needs no round case.
 */
export interface RoundStock extends StockBase {
  shape: 'round'
  axis: StockAxis
}

/**
 * A square bar lying along `axis` — the physical blank a square-to-round job
 * turns (#1016 C2-S1). `thickness` is the physical side and `profile` is the
 * rectangle the bar shows from above: side across `axis`, length along it. The
 * corner radius is therefore `thickness * √½`, not the round bar's half-side;
 * the pure geometry lives in `barStock.ts`.
 */
export interface SquareStock extends StockBase {
  shape: 'square'
  axis: StockAxis
}

/** The bar stock shapes: a round bar or a square blank. */
export type BarStock = RoundStock | SquareStock

export type Stock = BlockStock | RoundStock | SquareStock

export interface GridSettings {
  extent: number
  majorSpacing: number
  minorSpacing: number
  snapEnabled: boolean
  snapIncrement: number
  visible: boolean
}

// ============================================================
// Tools
// ============================================================

export const TOOL_TYPES = ['flat_endmill', 'ball_endmill', 'tapered_ball_endmill', 'bowl_tray', 'point_roundover', 'v_bit', 'drill', 'plasma'] as const
export type ToolType = typeof TOOL_TYPES[number]

export interface ToolPreset {
  name: string
  /** Feed, plunge feed, and stepdown use the tool's units. Stepover is a fraction. */
  feed: number
  plungeFeed: number
  rpm: number
  stepdown: number
  stepover: number
}

export interface Tool {
  id: string
  name: string
  /** Optional controller T-number for milling and rotary cutters. */
  number?: number
  presets?: ToolPreset[]
  units: ProjectMeta['units']
  type: ToolType
  /** Cutter diameter, or full kerf width for plasma consumables. */
  diameter: number
  /** Bowl/tray corner radius in tool units. */
  cornerRadius?: number
  /** Spherical tip radius of a tapered ball endmill, in tool units. */
  tipRadius?: number
  /** Side taper half-angle from vertical of a tapered ball endmill, in degrees (0 < beta < 90). */
  taperAngle?: number
  /** Cutting length of a bowl/tray, point-cutting roundover, or tapered ball tool, in tool units. */
  cuttingLength?: number
  /** Plasma heights in tool units; delay in seconds. Absent on milling tools. */
  pierceHeight?: number
  cutHeight?: number
  pierceDelay?: number
  qtplasmacMaterialNumber?: number
  vBitAngle: number | null
  flutes: number
  material: 'hss' | 'carbide'
  defaultRpm: number
  /** Milling feed, or plasma cut feed, in tool units per minute. */
  defaultFeed: number
  defaultPlungeFeed: number
  defaultStepdown: number
  defaultStepover: number
  maxCutDepth: number
}

// ============================================================
// Machining operations (Phase 3: schema and editing only)
// ============================================================

export type OperationKind =
  | 'plasma_profile'
  | 'pocket'
  | 'v_carve'
  | 'v_carve_medial'
  | 'edge_route_inside'
  | 'edge_route_outside'
  | 'surface_clean'
  | 'rotary_rough'
  | 'rotary_finish'
  | 'rough_surface'
  | 'finish_surface'
  | 'finish_surface_cleanup'
  | 'follow_line'
  | 'drilling'

export function isRotaryOperationKind(kind: OperationKind): boolean {
  return kind === 'rotary_rough' || kind === 'rotary_finish'
}

/**
 * How a rotary operation's passes travel over the bar (#1045 slice A).
 *
 * `'along'` is the original and the load-bearing default: every pass runs along
 * the bar at one angle and the passes step round in A. `'around'` runs a ring at
 * one along position instead, turning A round the bar while Z follows the model,
 * then steps along. A saved operation without the field must keep the along
 * motion it was saved with.
 */
export type RotaryPassDirection = 'along' | 'around'

export type OperationPass = 'rough' | 'finish'

export type EdgeStrategy = 'contour' | 'trochoidal'
export type CarveStrategy = 'direct' | 'trochoidal'
/**
 * Pocket clearing pattern. `seeded_offset` is `offset` preceded by a run of
 * full circles grown from the region's clearance seed, with the last circle
 * recorded as an island so the ring tree continues from it (issue #554).
 * Every project saved before it has `offset`, so the value is new-only and
 * legacy output is untouched.
 */
export type PocketPattern = 'offset' | 'parallel' | 'waterline' | 'constant_scallop' | 'seeded_offset' | 'trochoidal'
export type CutDirection = 'conventional' | 'climb'
/**
 * Drilling mode (issue #489 added `countersink`).
 *
 * `simple` is the load-bearing default: a saved operation without a `drillType`
 * must normalize to it, or every already-saved drilling operation would change
 * its motion. `countersink` is the one mode that is not a hole-making cycle —
 * it seats a screw head with a single V-bit plunge and deliberately emits no
 * canned cycle (see `generateDrillingToolpath`).
 */
export type DrillType = 'simple' | 'peck' | 'dwell' | 'chip_breaking' | 'helical' | 'countersink'
export type MachiningOrder = 'level_first' | 'feature_first'
/** What pockets and edge routes do between two cuts: move at depth where the way is already cut, or always lift (#1495). */
export type MovesBetweenCuts = 'stay_down' | 'full_retract'
/**
 * How the cutter gets down to depth. `'continuous_ramp'` (issue #1612) is more
 * than an entry: the whole cut path is one ramp, `stepdown` deep per lap. Only
 * some operations can cut that way, so read a stored value through
 * `resolvedEntryStrategy` in `engine/toolpaths/entry.ts`, never directly.
 */
export type EntryStrategy = 'plunge' | 'helix' | 'ramp' | 'continuous_ramp'
/**
 * XY lead-in / lead-out strategy (issue #695).
 *
 * Composes with `EntryStrategy` rather than replacing it: the Z-entry reaches a
 * staging point at final depth and the XY lead carries the cutter from there
 * onto the contour along a tangent arc, so the cutter never reaches a surface
 * that survives into the part by plunging onto it. `'none'` is the
 * load-bearing default — it must be what a saved operation without the field
 * behaves as, or every already-saved operation would change its motion.
 * `'arc'` applies BOTH the entry and the exit lead; a half-configured exit that
 * silently left the surface engagement unchanged is not a state worth offering.
 */
export type XyLeadStrategy = 'none' | 'arc'
/**
 * Corner-relief style for a clearing operation (issue #203).
 *
 * `'none'` is the load-bearing default: it must be what a saved operation
 * without the field normalizes to, or every already-saved pocket would silently
 * change its cut geometry. Because the field is optional with a `'none'`
 * default there is no `.camj` version bump and no migration.
 */
export type CornerReliefStyle = 'none' | 'dogbone' | 't_bone' | 'longest_edge'
/**
 * Pocket feed reduction mode (issue #498).
 *
 * `'slots_only'` is the load-bearing default: it must be what a saved operation
 * without the field normalizes to, or every already-saved pocket would change
 * its motion. `'engagement'` samples cutter engagement along each cut
 * level and interpolates the feed between `pocketSlotFeedPercent` (full slot)
 * and the nominal wrap angle implied by the operation's stepover. Because the
 * field is optional with a `'slots_only'` default there is no `.camj` version bump
 * and no migration.
 */
export type PocketFeedReduction = 'slots_only' | 'engagement'

export type OperationTarget =
  | { source: 'features'; featureIds: string[] }
  | { source: 'stock' }

export interface OperationChainLink {
  rootId: string
  role: 'rest' | 'required'
}

export interface FlatBottomVCarveSettings {
  /** Unchecked wall contours in the group's target preview. */
  excludedWallIds?: string[]
  /** Disambiguates the containing pocket for a raised selection. */
  enclosingPocketId?: string
}

export interface Operation {
  id: string
  /** Present on a pass owned by an earlier operation in the ordered operation list. */
  chainLink?: OperationChainLink
  /** Shared cutting intent on the Pocket clearance pass. */
  flatBottomVCarve?: FlatBottomVCarveSettings
  name: string
  description?: string
  /**
   * The machining setup this operation belongs to (issue #944). Every
   * operation of a loaded project has one: `syncProjectSetups` stamps it on
   * load and after each store change. It is optional in the type only so a
   * hand-built operation stays valid — read it through `setupForOperation`,
   * which treats a missing value as the Top orientation.
   */
  setupId?: string
  kind: OperationKind
  /** Plasma distances are in project units; absent values derive from stock/tool. */
  plasmaSide?: 'auto' | 'outside' | 'inside'
  plasmaReverseDirection?: boolean
  plasmaLeadIn?: 'line' | 'arc'
  plasmaLeadInLength?: number
  plasmaLeadOut?: 'line' | 'arc'
  plasmaLeadOutLength?: number
  /** Optional desired contour start, in resolved project XY; projected onto the contour. */
  plasmaStartPoint?: Point
  /** Optional contour-ID keyed starts in the owning instance's definition space. Missing entries stay automatic. */
  plasmaStartPoints?: Record<string, Point>
  pass: OperationPass
  enabled: boolean
  showToolpath: boolean
  debugToolpath: boolean
  target: OperationTarget
  toolRef: string | null
  stepdown: number
  stepover: number
  feed: number
  plungeFeed: number
  rpm: number
  pocketPattern: PocketPattern
  pocketAngle: number
  /** Edge-route roughing strategy. Missing values are legacy contour operations. */
  edgeStrategy?: EdgeStrategy
  /** Engrave (follow_line) strategy. Missing values are legacy direct operations. */
  carveStrategy?: CarveStrategy
  /** Trochoidal channel width in the project's length units. */
  trochoidalCutWidth?: number
  /** Trochoidal guide advance as a ratio of cutter diameter. */
  trochoidalAdvance?: number
  entryStrategy?: EntryStrategy
  entryRampAngle?: number
  entryHelixDiameterPercent?: number
  /** XY lead-in/lead-out (issue #695). Missing or `'none'` keeps today's
   *  direct final-depth entry and retract; only `'arc'` stages the descent off
   *  the contour and leads onto it along a tangent arc. Applies where a pass
   *  leaves a surface that survives into the part; every other operation
   *  ignores it and normalisation strips it there. */
  xyLeadStrategy?: XyLeadStrategy
  /** Feed percentage (1-100) applied to fully engaged (slotting) pocket cuts:
   *  each section's innermost offset loop, ring segments crossing uncleared
   *  pinch corridors, the parallel boundary pass and first fill line, and the
   *  first finish-floor cut. Undefined or 100 disables the reduction. */
  pocketSlotFeedPercent?: number
  /** Feed reduction for slotting pocket cuts (issue #498): 'engagement' replaces
   *  the shipped binary slot-feed rule with a continuous engagement estimate
   *  mapped onto quantized feed scales. Missing or 'slots_only' keeps the
   *  shipped rule — a slots-only operation must produce byte-identical G-code. */
  pocketFeedReduction?: PocketFeedReduction
  roundOutsideCorners?: boolean
  /** Tangential ring-to-ring links in offset pocket clearing (issue #545): the
   *  straight link is replaced by an S-curve that departs ring N along its
   *  travel tangent and arrives on a vertex of ring N+1 along its travel
   *  tangent, bounded by the cleared domain and the length budget; when no S
   *  fits, the straight link stays. Missing keeps today's straight links at
   *  the engine level; operation defaults and load-time normalisation
   *  backfill it on, mirroring roundOutsideCorners. */
  roundLinkCorners?: boolean
  /** Round the wall-adjacent (root) clearing ring too (issue #546). That ring
   *  defines the wall, so rounding it removes coverage the wall needs; each
   *  rounded corner therefore has to be paired with an immediate same-Z
   *  cleanup that returns and traverses the exact sharp source span. The trade
   *  is a large drop in peak corner engagement (177 deg to 124 deg measured on
   *  `pocket-feed-reduction.camj`) for roughly 2% cycle time, so it is opt-in:
   *  missing or false keeps the wall ring sharp. Only meaningful together with
   *  `roundOutsideCorners`, which governs the interior rings on their own. */
  cleanWallCorners?: boolean
  /** Corner-relief style cut as a dedicated stepped pass appended after the
   *  operation's main path. Missing or `'none'` emits no relief at all — a
   *  legacy operation must produce byte-identical G-code. Applies to Pocket and
   *  both Edge Route kinds; the relieved corners are the convex corners of
   *  whatever region that operation clears, so no operation kind is named. */
  cornerRelief?: CornerReliefStyle
  /** Distance an Edge Route's final bottom cut goes below its intended bottom,
   *  in project units (issue #834). Missing reads as zero, which is the motion
   *  every file saved before the field existed was cut with. Bounded by
   *  `ProjectMeta.maxSpoilboardCutDepth`: a negative, non-finite or over-limit
   *  value is never clamped, it refuses generation and export
   *  (`resolveVerticalOvercut`). Only the two Edge Route kinds keep it. */
  verticalOvercut?: number
  /** Bar length left uncut at each end, in project units. Missing reads as zero. */
  rotaryChuckSupport?: number
  rotaryTailSupport?: number
  /** Whether a rotary rough/finish cuts along the bar (step round in A) or
   *  around it (a ring at each along position, A turning). Missing reads as
   *  `'along'`, which is what a saved operation was cut with (#1045 slice A). */
  rotaryPassDirection?: RotaryPassDirection
  /** Whether a rotary rough/finish around the bar may cut a band of rings as
   *  one continuous helix, read exactly between the rings (#1237). Missing or
   *  false cuts rings only, which is what a saved operation gets; the exact
   *  helix read is slower to generate. Ignored for passes along the bar. */
  rotaryContinuousHelix?: boolean
  /** Whether a 3D surface rough continues each stepdown layer over the model
   *  surface instead of stopping flat at the layer floor (#1486). Missing or
   *  false keeps flat layers so existing projects cut unchanged. */
  followModelSurface?: boolean
  stockToLeaveRadial: number
  stockToLeaveAxial: number
  finishWalls: boolean
  finishFloor: boolean
  carveDepth: number
  maxCarveDepth: number
  cutDirection?: CutDirection
  machiningOrder?: MachiningOrder
  /** Absent = the project's setting. */
  movesBetweenCuts?: MovesBetweenCuts
  drillType?: DrillType
  peckDepth?: number
  dwellTime?: number
  /** Finished countersink mouth diameter in project length units, used only by
   *  the `countersink` drill type. It is the primary input because it is the
   *  dimension a fastener needs; the plunge depth is derived from it and the
   *  V-bit's included angle. Missing on every operation saved before issue #489,
   *  which is safe: those are not countersink operations. */
  countersinkDiameter?: number
  /** Distance above the material surface — `max(stock.thickness, highest
   *  feature top)` — where the drill parks between holes (issue #481).
   *  Format 3.1 stores this relative distance; files saved by ≤ 3.0 builds
   *  carry an absolute project-space Z and are migrated on load. Negative
   *  values are clamped back to the surface and warned about (#479). */
  retractHeight?: number
  debugShowRejectedCorners?: boolean
  /** Optional CL-surface slope bounds in degrees from horizontal (finish_surface only). */
  finishSlopeMin?: number
  finishSlopeMax?: number
  /** Desired cusp height for ball-endmill finish_surface passes, in project units. */
  finishScallopHeight?: number
  waterlineAdaptiveRefinement?: boolean
  waterlineMicroStepover?: number
  waterlineRefinementThreshold?: number
  waterlineMaxRingsPerBand?: number
  waterlineTipStepdown?: number
  /** When true, the postprocessor may replace contiguous linear cut moves
   *  that approximate a circular path with G2/G3 arc moves. This is an
   *  export-only preference — it does not affect the displayed or simulated
   *  toolpath. */
  arcFittingEnabled?: boolean
}

/**
 * True for an Edge Route operation that generates trochoidal orbits rather than
 * a plain offset contour.
 *
 * This is the single definition. The predicate gates generation, the tab pass in
 * `useToolpathGeneration`, the booklet's setting rows, and the CAM panel's field
 * visibility — and those must agree exactly, so none of them may re-spell it.
 * Note the `pass` term: a finish pass is always a contour, even if a stale
 * `edgeStrategy` survives on the operation from an earlier rough pass.
 */
export function isTrochoidalEdgeRoughing(operation: Operation): boolean {
  return operation.pass === 'rough'
    && (operation.kind === 'edge_route_inside' || operation.kind === 'edge_route_outside')
    && operation.edgeStrategy === 'trochoidal'
}

/**
 * True for an Engrave (follow_line) operation that generates trochoidal orbits
 * rather than a direct centreline trace.
 *
 * This is the single definition. The predicate gates generation, the CAM panel's
 * field visibility, and the channel-width readout — and those must agree exactly,
 * so none of them may re-spell it.
 */
export function isTrochoidalCarve(operation: Operation): boolean {
  return operation.kind === 'follow_line' && operation.carveStrategy === 'trochoidal'
}

/**
 * True for a clearing operation that generates trochoidal orbits on its offset
 * rings rather than tracing them as plain contours.
 *
 * This is the single definition, and it decides the CAM panel's field visibility
 * and the entry-strategy switch. It has to cover the finish pass too: a finish
 * FLOOR is cleared trochoidally by the same ring emitter, so an operation that
 * orbits needs its channel-width and advance fields whichever pass it is on.
 * Gating this on `pass === 'rough'` hid those fields from an operation that was
 * still emitting orbits, leaving a channel width the user could not set.
 *
 * A finish pass's WALLS are always a contour — but that is decided inside the
 * generator, which asks `areaCoverage` per ring, not by this predicate.
 */
export function isTrochoidalPocket(operation: Operation): boolean {
  if (operation.pocketPattern !== 'trochoidal') return false
  if (operation.kind !== 'pocket' && operation.kind !== 'surface_clean' && operation.kind !== 'rough_surface') {
    return false
  }
  return operation.pass === 'rough' || operation.finishFloor
}

// ============================================================
// Clamps
// ============================================================

export type ClampType = 'step_clamp' | 'toe_clamp' | 'vacuum_zone' | 'vise_jaw' | 'chuck' | 'tailstock'

/** Optional 3.3 chuck data. Missing means legacy equipment; never inferred on load. */
export interface ChuckData {
  size?: string
  /** Physical equipment capacity in millimetres, independent of project units. */
  clampingRangeMm?: { min: number; max: number }
  jawCount?: 3 | 4 | 6
  /**
   * The operator described this chuck by hand — a size pick, a jaw count, a
   * typed capacity or a dragged body. A stock size or shape change then leaves
   * its equipment alone, while an untouched default follows the bar (#1112 R2
   * item 23). Missing is the default/legacy reading: additive, no format bump.
   */
  manual?: boolean
}

export interface Clamp {
  id: string
  name: string
  type: ClampType
  chuck?: ChuckData
  x: number
  y: number
  w: number
  h: number
  height: number   // physical height — used for collision detection
  visible: boolean
}

// ============================================================
// Tabs
// ============================================================

export type TabShape = 'rect' | 'smooth'

export interface Tab {
  id: string
  name: string
  x: number
  y: number
  w: number
  h: number
  z_top: number
  z_bottom: number
  visible: boolean
  shape?: TabShape
}

/**
 * Resolved tab shape. Anything not explicitly `'smooth'` — a legacy tab with no
 * field at all, or an unrecognised future value — is rectangular. Defaulting the
 * unknown case to rectangular is the safe direction: a smooth tab of the same
 * nominal size leaves materially less holding cross-section, so a misread value
 * must never silently reduce the material holding the part.
 */
export function tabShape(tab: Tab): TabShape {
  return tab.shape === 'smooth' ? 'smooth' : 'rect'
}

// ============================================================
// Nests (issue #741)
// ============================================================

/** The settings a sheet nest was produced with, shared by all its parts. */
export interface NestSettings {
  /** Allowed rotations in degrees. */
  rotations: number[]
  /** Minimum clearance between parts, in project units. */
  minimumGap: number
  /** Originals stay where they are and are nested around, instead of being moved. */
  keepOriginals: boolean
  /** Uncut stock kept at each stock edge (#881); absent means none. */
  margins?: NestMargins
}

/**
 * Per stock side, as seen on the canvas (top = +Y, right = +X), in project
 * units: the uncut stock left between that edge and the cut. 0 lets the cut
 * run off the edge, as without margins.
 */
export interface NestMargins {
  top: number
  bottom: number
  left: number
  right: number
}

export interface NestRecordPart {
  sourceIds: string[]
  /** Parts on the sheet, originals included. */
  quantity: number
}

/**
 * A sheet-nesting result: disposable layout output, not design geometry.
 *
 * Membership is held here by instance id rather than as a field on each
 * instance, so it survives rows being dragged between folders and is never
 * copied onto a pasted duplicate. The folder is only for legibility.
 */
export interface NestRecord {
  id: string
  name: string
  folderId: string | null
  /** The nested parts: each part's own instances and how many were asked for. */
  parts: NestRecordPart[]
  /** Instances the nest created. Discard deletes exactly these. */
  copyIds: string[]
  /** Pre-nest transforms of the source instances the nest moved; Discard restores them. */
  movedOriginals: { featureId: string; transform: Matrix2D }[]
  settings: NestSettings
}

// ============================================================
// Backdrop
// ============================================================

export interface BackdropImage {
  name: string
  mimeType: string
  imageDataUrl: string
  intrinsicWidth: number
  intrinsicHeight: number
  center: Point
  width: number
  height: number
  orientationAngle: number
  opacity: number
  visible: boolean
}

// ============================================================
// Machining setups (issue #944)
// ============================================================

/** A stock face: where a feature is drawn, and which face a setup turns up. */
export type SetupFace = 'top' | 'bottom' | 'around'
/** A planar authoring face, with no unrolled rotary coordinates. */
export type FlatFace = Exclude<SetupFace, 'around'>

/**
 * How the stock is turned for a setup, stored as a rotation rather than a
 * face name so an indexed 3+1 setup (#394) adds an angle instead of a second
 * transform. The pivot is not stored: it is the centre of the stock at
 * mid-thickness, so the turned stock still occupies `[0, thickness]`.
 */
export interface SetupOrientation {
  /** Stock axis the part turns about: the flip axis for a Bottom setup. */
  axis: 'x' | 'y'
  /** 0 is Top, 180 is Bottom. This build accepts no other value. */
  angleDeg: number
}

/** `'manual'`: the operator mounts the part for each setup; Around wrapping is distinguished by `kind`. */
export type SetupIndexing = 'manual'

export type RegistrationKind = 'dowel' | 'fence' | 'corner'

/**
 * What a registration reference locates the stock against. Points are in
 * stock space, like feature geometry. A feature reference follows its feature
 * and is dropped when that feature is deleted.
 */
export type RegistrationTarget =
  | { type: 'feature'; featureId: string }
  | { type: 'point'; point: Point }
  | { type: 'edge'; start: Point; end: Point }

/** A declared locating reference. It records intent; it verifies nothing. */
export interface RegistrationReference {
  id: string
  kind: RegistrationKind
  target: RegistrationTarget
}

/**
 * One fixed orientation of the stock on the machine. Top and Bottom are
 * setups; the face is derived from the orientation (`setupFace`), not stored.
 * An Around setup is marked by `kind`: it wraps an unrolled sheet around a
 * round bar and carries Top-style feature heights.
 */
export interface MachiningSetup {
  /**
   * `'around'`: the setup cuts the unrolled sheet wrapped around the bar.
   * Absent on the flat Top and Bottom setups.
   */
  kind?: 'around' | 'band'
  /** Ascending layer index, independent of program order. */
  band?: number
  id: string
  name: string
  orientation: SetupOrientation
  indexing: SetupIndexing
  registration: RegistrationReference[]
  notes: string
  /**
   * This setup's operations, in cutting order. Derived, not authored:
   * membership is `Operation.setupId` and order is `Project.operations`, and
   * `syncProjectSetups` rewrites this list to match both.
   */
  operationIds: string[]
}

/** Whether a setup wraps its unrolled toolpath around a round bar. */
export function isAroundSetup(setup: Pick<MachiningSetup, 'kind'>): boolean {
  return setup.kind === 'around'
}

/** Id of the Top setup every new and every migrated project starts with. */
export const DEFAULT_SETUP_ID = 'setup-top'

export function defaultTopSetup(operationIds: string[] = []): MachiningSetup {
  return {
    id: DEFAULT_SETUP_ID,
    name: 'Top',
    orientation: { axis: 'x', angleDeg: 0 },
    indexing: 'manual',
    registration: [],
    notes: '',
    operationIds: [...operationIds],
  }
}

// ============================================================
// Project — top-level .camj document
// ============================================================

/**
 * What kind of job the project is (issue #1028). The user chooses it and the
 * rest follows: which machine suits it, which stock shapes it offers, whether
 * the Around face and the rotary operations exist, and whether plasma or
 * milling operations are cut.
 *
 * `projectType` is the stored field; read it through
 * `src/store/helpers/projectType.ts` (`projectType`), never directly, so a
 * hand-built project without it still reads correctly.
 */
export type ProjectType = 'milling' | 'plasma' | 'rotary'

export interface ProjectMeta {
  name: string
  created: string    // ISO 8601
  modified: string
  units: 'mm' | 'inch'
  /**
   * The project's type (issue #1028). Absent in every file saved before the
   * field existed, and in hand-built projects; `normalizeProject` infers one
   * from the machine and the stock on load (`inferProjectType`). Saving always
   * writes it. The format number stays 3.3 — the migration keys on the field
   * being missing, not on a version bump.
   */
  projectType: ProjectType
  showFeatureInfo: boolean
  showDimensions: boolean
  /** Default copy mode for Duplicate gesture and Copy/Paste. */
  copyMode: 'reference' | 'independent'
  maxTravelZ: number
  operationClearanceZ: number
  /** Only a separate blank has no upper material. Missing values clear the model (#1402). */
  modelAboveStock?: 'already_machined' | 'not_cut_yet'
  clampClearanceXY: number
  clampClearanceZ: number
  /**
   * How far below the nominal stock bottom (Z 0) an Edge Route's vertical
   * overcut may cut into the spoilboard, in project units (issue #834). Missing
   * reads as zero: no spoilboard cut allowed. Added without a format bump — a
   * file without it means exactly what it always did.
   */
  maxSpoilboardCutDepth?: number
  /** For operations without their own setting. Absent = `stay_down`, also in files saved before the field existed (#1495). */
  movesBetweenCuts?: MovesBetweenCuts
  /**
   * The project's embedded machine snapshot — normally one entry, and never a
   * library. The machine library lives in `src/machine/` as an application
   * preference; only the definition selected for this project travels with
   * the `.camj` file, so export stays deterministic for whoever opens it.
   * The array field is retained so older builds can still read the file.
   *
   * When the machine library cannot durably rescue an unselected definition,
   * it stays here instead of being compacted away (#1119). Such a retained
   * definition follows the selected one, and `selectedMachineId` may be null
   * while retained definitions remain after the user clears the selection.
   *
   * Invariant: every write goes through
   * `store/helpers/machineDefinitions.ts`, which only lets an entry leave
   * through an explicit user delete, an unmodified bundled copy, or a durable
   * rescue. The selected definition, when present, is `machineDefinitions[0]`.
   */
  machineDefinitions: MachineDefinition[]
  selectedMachineId: string | null
}

export interface MachineOrigin {
  name: string
  x: number
  y: number
  z: number
  visible: boolean
}

export interface Project {
  /** Schema version. '3.0' made lightweight definition-backed instances
 *  authoritative; '3.1' reinterpreted drilling `retractHeight` as a distance
 *  above the material surface (issue #481); '3.2' marks files whose edge-route
 *  `entryStrategy` is live rather than a dormant default (issue #891); '3.3'
 *  marks files whose embedded machine definition may carry `outputDialect`
 *  (issue #953). 3.3 changes no stored data: it exists so a build that would
 *  ignore the dialect and export G-code announces that the file is newer.
   *  3.4 marks projects containing a bowl/tray cutting profile (#1286).
   *  3.5 marks projects containing a point-cutting roundover profile (#1365).
   *  3.6 marks projects with separate stock layers / Z bands (#1406).
   *  3.7 marks projects with shaped stock (#1404).
   *  3.8 marks projects containing a tapered ball endmill (#1395).
   *  3.9 marks projects with a continuous ramp entry (#1612). */
  version: '1.0' | '2.0' | '2.1' | '3.0' | '3.1' | '3.2' | '3.3' | '3.4' | '3.5' | '3.6' | '3.7' | '3.8' | '3.9'
  meta: ProjectMeta
  grid: GridSettings
  stock: Stock
  origin: MachineOrigin
  backdrop: BackdropImage | null
  dimensions: Record<string, NamedDimension>
  annotations: DimensionAnnotation[]
  modelAssets: Record<string, PersistedImportedMesh>
  /** Feature definitions — the sole owner of feature shape and machining role data. */
  featureDefinitions: Record<string, FeatureDefinition>
  /** Lightweight feature-tree instances. World geometry is derived through the resolver. */
  features: FeatureInstance[]
  featureFolders: FeatureFolder[]
  featureTree: FeatureTreeEntry[]
  global_constraints: GlobalConstraint[]
  tools: Tool[]
  operations: Operation[]
  /**
   * Machining setups (issue #944) — always at least one. A file without the
   * field loads as a single Top setup holding every operation. The format
   * number does not mark it: 0.6.0 stays on 3.3, so the migration keys on the
   * field being absent.
   */
  setups: MachiningSetup[]
  /** Separate physical blanks in ascending assembly Z. Layer IDs survive edits. */
  bands?: {
    splits: number[]
    layers: { id: string; name: string }[]
    layerTabs: Tab[][]
    datum: 'surface' | 'table'
  }
  /** The setup the workspace is on; new operations join it. Always names an entry of `setups`. */
  activeSetupId: string
  tabs: Tab[]
  clamps: Clamp[]
  /**
   * Sheet nests made in this session (#741). Session state only (#889): kept
   * on the live project so undo and redo stay in step with the copies, but
   * never saved to or read from a file.
   */
  nests?: NestRecord[]
  ai_history: AIMessage[]
}

export interface AIMessage {
  role: 'user' | 'assistant'
  content: string
}

// ============================================================
// Helpers — profile constructors
// ============================================================

export function rectProfile(x: number, y: number, w: number, h: number): SketchProfile {
  return {
    start: { x, y },
    segments: [
      { type: 'line', to: { x: x + w, y } },
      { type: 'line', to: { x: x + w, y: y + h } },
      { type: 'line', to: { x, y: y + h } },
      { type: 'line', to: { x, y } },
    ],
    closed: true,
  }
}

export function circleProfile(cx: number, cy: number, r: number): SketchProfile {
  const start = { x: cx + r, y: cy }
  return {
    start,
    segments: [
      { type: 'circle', center: { x: cx, y: cy }, to: start, clockwise: true },
    ],
    closed: true,
  }
}

// κ ≈ 0.5523 — standard cubic bezier approximation of a quarter-ellipse
const KAPPA = 0.5523

export function ellipseProfile(cx: number, cy: number, rx: number, ry: number): SketchProfile {
  const kx = rx * KAPPA
  const ky = ry * KAPPA
  // Start at rightmost point, go clockwise (screen coords: +Y down)
  const p0 = { x: cx + rx, y: cy }
  const p1 = { x: cx, y: cy + ry }
  const p2 = { x: cx - rx, y: cy }
  const p3 = { x: cx, y: cy - ry }
  return {
    start: p0,
    segments: [
      { type: 'bezier', control1: { x: cx + rx, y: cy + ky }, control2: { x: cx + kx, y: cy + ry }, to: p1 },
      { type: 'bezier', control1: { x: cx - kx, y: cy + ry }, control2: { x: cx - rx, y: cy + ky }, to: p2 },
      { type: 'bezier', control1: { x: cx - rx, y: cy - ky }, control2: { x: cx - kx, y: cy - ry }, to: p3 },
      { type: 'bezier', control1: { x: cx + kx, y: cy - ry }, control2: { x: cx + rx, y: cy - ky }, to: p0 },
    ],
    closed: true,
  }
}

export function polygonProfile(points: Point[]): SketchProfile {
  const vertices = points.length >= 3 ? points : [...points]
  const start = vertices[0] ?? { x: 0, y: 0 }

  return {
    start,
    segments: vertices.slice(1).map((point) => ({
      type: 'line' as const,
      to: point,
    })).concat([
      { type: 'line' as const, to: start },
    ]),
    closed: true,
  }
}

export function slotProfile(p1: Point, p2: Point, width: number): SketchProfile {
  const r = width / 2
  const angle = Math.atan2(p2.y - p1.y, p2.x - p1.x)
  const px = -Math.sin(angle)
  const py = Math.cos(angle)

  const A: Point = { x: p1.x + r * px, y: p1.y + r * py }
  const B: Point = { x: p2.x + r * px, y: p2.y + r * py }
  const C: Point = { x: p2.x - r * px, y: p2.y - r * py }
  const D: Point = { x: p1.x - r * px, y: p1.y - r * py }

  return {
    start: A,
    segments: [
      { type: 'line', to: B },
      { type: 'arc', center: p2, to: C, clockwise: true },
      { type: 'line', to: D },
      { type: 'arc', center: p1, to: A, clockwise: true },
    ],
    closed: true,
  }
}

export function ngonProfile(
  cx: number,
  cy: number,
  n: number,
  circumradius: number,
  firstVertexAngle: number,
): SketchProfile {
  const vertices = Array.from({ length: n }, (_, i) => ({
    x: cx + circumradius * Math.cos(firstVertexAngle + (i * 2 * Math.PI) / n),
    y: cy + circumradius * Math.sin(firstVertexAngle + (i * 2 * Math.PI) / n),
  }))
  return polygonProfile(vertices)
}

function pointsEqual(a: Point, b: Point, epsilon = 1e-9): boolean {
  return Math.abs(a.x - b.x) <= epsilon && Math.abs(a.y - b.y) <= epsilon
}

function distanceSquared(a: Point, b: Point): number {
  const dx = a.x - b.x
  const dy = a.y - b.y
  return dx * dx + dy * dy
}

function isAxisAlignedLine(from: Point, to: Point, epsilon = 1e-9): boolean {
  const horizontal = Math.abs(from.y - to.y) <= epsilon && Math.abs(from.x - to.x) > epsilon
  const vertical = Math.abs(from.x - to.x) <= epsilon && Math.abs(from.y - to.y) > epsilon
  return horizontal || vertical
}

export function inferFeatureKind(profile: SketchProfile): FeatureKind {
  const { start, segments } = profile

  if (segments.length === 1 && segments[0].type === 'circle') {
    return 'circle'
  }

  if (segments.length === 4 && segments.every((segment) => segment.type === 'arc')) {
    const firstCenter = segments[0].type === 'arc' ? segments[0].center : null
    const closed = pointsEqual(segments[segments.length - 1].to, start)
    if (firstCenter && closed) {
      const startRadiusSq = distanceSquared(start, firstCenter)
      const isCircle = segments.every((segment) => (
        segment.type === 'arc' &&
        pointsEqual(segment.center, firstCenter) &&
        Math.abs(distanceSquared(segment.to, firstCenter) - startRadiusSq) <= 1e-6
      ))
      if (isCircle) {
        return 'circle'
      }
    }
  }

  if (segments.every((segment) => segment.type === 'line')) {
    const allPoints = [start, ...segments.map((segment) => segment.to)]
    const closed = pointsEqual(allPoints[allPoints.length - 1], start)
    if (
      closed &&
      segments.length === 4 &&
      allPoints.slice(0, -1).every((point, index, array) => array.findIndex((candidate) => pointsEqual(candidate, point)) === index) &&
      allPoints.slice(0, -1).every((point, index) => {
        const nextPoint = allPoints[index + 1]
        return nextPoint ? isAxisAlignedLine(point, nextPoint) : true
      })
    ) {
      return 'rect'
    }

    return 'polygon'
  }

  if (segments.length === 4 && segments.every((segment) => segment.type === 'bezier')) {
    // Detect ellipse: 4 bezier segments whose anchors are axis-aligned quadrant points
    // and whose control points follow the κ pattern.
    const anchors = [start, ...segments.map((s) => s.to)]
    // anchors[4] should equal anchors[0] (closed)
    if (pointsEqual(anchors[4] ?? anchors[0], anchors[0])) {
      const cx = (anchors[0].x + anchors[2].x) / 2
      const cy = (anchors[1].y + anchors[3].y) / 2
      const rx = Math.abs(anchors[0].x - cx)
      const ry = Math.abs(anchors[1].y - cy)
      if (rx > 1e-9 && ry > 1e-9) {
        const expected = ellipseProfile(cx, cy, rx, ry)
        const isEllipse = segments.every((seg, i) => {
          const exp = expected.segments[i] as BezierSegment
          return (
            seg.type === 'bezier' &&
            pointsEqual(seg.control1, exp.control1, 1e-4) &&
            pointsEqual(seg.control2, exp.control2, 1e-4)
          )
        })
        if (isEllipse) return 'ellipse'
      }
    }
    return 'spline'
  }

  return 'composite'
}

function lerpPoint(a: Point, b: Point, t: number): Point {
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
  }
}

export function bezierPoint(
  start: Point,
  control1: Point,
  control2: Point,
  end: Point,
  t: number,
): Point {
  const ab = lerpPoint(start, control1, t)
  const bc = lerpPoint(control1, control2, t)
  const cd = lerpPoint(control2, end, t)
  const abbc = lerpPoint(ab, bc, t)
  const bccd = lerpPoint(bc, cd, t)
  return lerpPoint(abbc, bccd, t)
}

export function splineProfile(points: Point[]): SketchProfile {
  if (points.length < 3) {
    return polygonProfile(points)
  }

  const start = points[0]
  const segments: BezierSegment[] = []

  for (let index = 0; index < points.length; index += 1) {
    const p0 = points[(index - 1 + points.length) % points.length]
    const p1 = points[index]
    const p2 = points[(index + 1) % points.length]
    const p3 = points[(index + 2) % points.length]

    segments.push({
      type: 'bezier',
      control1: {
        x: p1.x + (p2.x - p0.x) / 6,
        y: p1.y + (p2.y - p0.y) / 6,
      },
      control2: {
        x: p2.x - (p3.x - p1.x) / 6,
        y: p2.y - (p3.y - p1.y) / 6,
      },
      to: p2,
    })
  }

  return {
    start,
    segments,
    closed: true,
  }
}

export function defaultStock(
  w = 100,
  h = 80,
  thickness = 20,
  units: ProjectMeta['units'] = 'mm',
): Stock {
  const width = units === 'inch' ? 4 : w
  const height = units === 'inch' ? 3 : h
  const stockThickness = units === 'inch' ? 0.75 : thickness

  return {
    profile: rectProfile(0, 0, width, height),
    thickness: stockThickness,
    material: 'aluminum_6061',
    color: '#b9a83c', // theme-exempt: default stock colour is project data, not UI chrome
    visible: true,
    origin: { x: 0, y: 0 },
  }
}

/**
 * Build a Stock object from a SketchFeature's geometry.
 * The feature's profile (transformed by sketch.origin/orientationAngle) becomes the stock profile.
 * The feature's z_top becomes the stock thickness (z_bottom is assumed 0).
 */
export function stockFromFeature(feature: SketchFeature): Stock {
  // Use the feature's profile directly — it's already in project (world) coordinates.
  // The sketch.origin and orientationAngle describe the feature's local axis alignment,
  // not a rotation/translation to apply to the profile itself.
  const profile = feature.sketch.profile
  const zTop = typeof feature.z_top === 'number' ? feature.z_top : 20
  return {
    profile,
    thickness: zTop,
    material: 'aluminum_6061',
    color: '#b9a83c', // theme-exempt: default stock colour is project data, not UI chrome
    visible: true,
    origin: { x: 0, y: 0 },
    sourceFeatureId: feature.id,
  }
}

/** True when the stock is a round bar rather than a block. */
export function isRoundStock(stock: Stock): stock is RoundStock {
  return stock.shape === 'round'
}

/**
 * A round bar of `diameter` and `length` lying along `axis`. `at` is the min
 * corner of the rectangle the bar shows from above; axis `'x'` puts the length
 * along X, axis `'y'` puts it along Y.
 */
export function roundStock(
  diameter: number,
  length: number,
  axis: StockAxis = 'x',
  at: Point = { x: 0, y: 0 },
): RoundStock {
  return {
    shape: 'round',
    axis,
    profile: axis === 'x'
      ? rectProfile(at.x, at.y, length, diameter)
      : rectProfile(at.x, at.y, diameter, length),
    thickness: diameter,
    material: 'aluminum_6061',
    color: '#b9a83c', // theme-exempt: default stock colour is project data, not UI chrome
    visible: true,
    origin: { x: 0, y: 0 },
  }
}

export function roundStockDiameter(stock: RoundStock): number {
  return stock.thickness
}

/** The bar's length: its extent along {@link RoundStock.axis}. */
export function roundStockLength(stock: RoundStock): number {
  const bounds = getStockBounds(stock)
  return stock.axis === 'x' ? bounds.maxX - bounds.minX : bounds.maxY - bounds.minY
}

/** The centreline's coordinate across the bar: a Y value for axis 'x', an X value for axis 'y'. */
export function roundStockCentre(stock: RoundStock): number {
  const bounds = getStockBounds(stock)
  return stock.axis === 'x' ? (bounds.minY + bounds.maxY) / 2 : (bounds.minX + bounds.maxX) / 2
}

/**
 * The canonical round bar: a plain rectangle along `axis` that keeps the
 * current bounds' min/max, centred across `axis` on the existing centreline and
 * exactly `thickness` wide. Drops the feature source — a bar cannot be derived
 * from a feature — and maps an unknown axis to `'x'`. Idempotent.
 */
export function normalizeRoundStock(stock: RoundStock): RoundStock {
  const axis: StockAxis = stock.axis === 'y' ? 'y' : 'x'
  const bounds = getStockBounds(stock)
  const centre = axis === 'x' ? (bounds.minY + bounds.maxY) / 2 : (bounds.minX + bounds.maxX) / 2
  const at = axis === 'x'
    ? { x: bounds.minX, y: centre - stock.thickness / 2 }
    : { x: centre - stock.thickness / 2, y: bounds.minY }
  const { sourceFeatureId: _sourceFeatureId, sourceFeature: _sourceFeature, shaped: _shaped, ...rest } = stock
  return {
    ...rest,
    axis,
    profile: axis === 'x'
      ? rectProfile(at.x, at.y, bounds.maxX - bounds.minX, stock.thickness)
      : rectProfile(at.x, at.y, stock.thickness, bounds.maxY - bounds.minY),
  }
}

/**
 * Transform a feature's sketch profile by applying sketch.origin translation and
 * orientationAngle rotation, producing a profile in project coordinates.
 */
export function transformFeatureProfile(feature: SketchFeature): SketchProfile {
  const { profile, origin, orientationAngle } = feature.sketch
  if ((origin.x === 0 && origin.y === 0 && orientationAngle === 0)) {
    return profile
  }

  const angleRad = (orientationAngle * Math.PI) / 180
  const cosA = Math.cos(angleRad)
  const sinA = Math.sin(angleRad)

  function transformPoint(p: Point): Point {
    const x = p.x * cosA - p.y * sinA + origin.x
    const y = p.x * sinA + p.y * cosA + origin.y
    return { x, y }
  }

  const newSegments = profile.segments.map((seg) => {
    const transformedTo = transformPoint(seg.to)
    if (seg.type === 'line') {
      return { ...seg, to: transformedTo }
    }
    if (seg.type === 'arc') {
      return { ...seg, to: transformedTo, center: transformPoint(seg.center) }
    }
    if (seg.type === 'bezier') {
      return { ...seg, to: transformedTo, control1: transformPoint(seg.control1), control2: transformPoint(seg.control2) }
    }
    if (seg.type === 'circle') {
      return { ...seg, to: transformedTo, center: transformPoint(seg.center) }
    }
    return seg
  })

  return {
    start: transformPoint(profile.start),
    segments: newSegments,
    closed: profile.closed,
  }
}

/**
 * Returns the effective stock profile. When stock has a sourceFeatureId set,
 * returns the profile derived from the source feature. Otherwise returns
 * stock.profile directly (e.g. rectangle).
 */
export function getEffectiveStockProfile(stock: Stock): SketchProfile {
  return stock.profile
}

export function defaultGrid(units: ProjectMeta['units'] = 'mm'): GridSettings {
  if (units === 'inch') {
    return {
      extent: 8,
      majorSpacing: 1,
      minorSpacing: 0.25,
      snapEnabled: true,
      snapIncrement: 0.125,
      visible: true,
    }
  }

  return {
    extent: 200,
    majorSpacing: 10,
    minorSpacing: 2,
    snapEnabled: true,
    snapIncrement: 1,
    visible: true,
  }
}

export function defaultTool(units: ProjectMeta['units'] = 'mm', index = 1): Tool {
  if (units === 'inch') {
    return {
      id: `t${index}`,
      name: `1/4" Endmill ${index}`,
      units,
      type: 'flat_endmill',
      diameter: 0.25,
      vBitAngle: null,
      flutes: 2,
      material: 'carbide',
      defaultRpm: 18000,
      defaultFeed: 30,
      defaultPlungeFeed: 12,
      defaultStepdown: 0.1,
      defaultStepover: 0.4,
      maxCutDepth: 0,
    }
  }

  return {
    id: `t${index}`,
    name: `6 mm Endmill ${index}`,
    units,
    type: 'flat_endmill',
    diameter: 6,
    vBitAngle: null,
    flutes: 2,
    material: 'carbide',
    defaultRpm: 18000,
    defaultFeed: 800,
    defaultPlungeFeed: 300,
    defaultStepdown: 2,
    defaultStepover: 0.4,
    maxCutDepth: 0,
  }
}

export function defaultClampClearanceXY(units: ProjectMeta['units'] = 'mm'): number {
  return units === 'mm' ? 2 : 0.08
}

export function defaultOperationClearanceZ(units: ProjectMeta['units'] = 'mm'): number {
  return units === 'mm' ? 5 : 0.2
}

/** How far above the material surface a fresh drilling operation retracts by
 *  default, and what an operation without a stored `retractHeight` falls back
 *  to at generation time (issue #481). One definition shared by the creation
 *  seed, the CAM panel's display fallback, and the engine's field fallback so
 *  the three can never disagree on units again. */
export function defaultRetractOffset(units: ProjectMeta['units'] = 'mm'): number {
  // 1 mm / 1/25.4 inch — identical to convertLength(1, 'mm', units).
  return units === 'mm' ? 1 : 1 / 25.4
}

export function defaultMaxTravelZ(units: ProjectMeta['units'] = 'mm'): number {
  return units === 'mm' ? 50 : 2
}

export function defaultClampClearanceZ(units: ProjectMeta['units'] = 'mm'): number {
  return units === 'mm' ? 5 : 0.2
}

export function defaultOrigin(stock: Stock): MachineOrigin {
  const bounds = getStockBounds(stock)
  // Both bars sit their default origin on the centreline (#1016 C2-S2): the
  // round bar's former rule, with the same X-start / Y-start convention, so a
  // square blank's origin is X minX / Y centre (axis 'x') and X centre / Y maxY
  // (axis 'y'), and Z stays the physical top. A block keeps its corner origin.
  if (isRoundStock(stock) || stock.shape === 'square') {
    const centre = stock.axis === 'x'
      ? (bounds.minY + bounds.maxY) / 2
      : (bounds.minX + bounds.maxX) / 2
    return {
      name: 'Origin',
      x: stock.axis === 'x' ? bounds.minX : centre,
      y: stock.axis === 'x' ? centre : bounds.maxY,
      z: stock.thickness,
      visible: true,
    }
  }
  return {
    name: 'Origin',
    x: bounds.minX,
    y: bounds.maxY,
    z: stock.thickness,
    visible: true,
  }
}

export interface Bounds2D {
  minX: number
  maxX: number
  minY: number
  maxY: number
}

// Endpoint of a segment when walking a profile from `profileStart`. A closed
// circle has no distinct end vertex — its traversal endpoint is the profile
// start; every other segment kind ends at `to`. Narrows the discriminated union
// so callers don't reach for `(seg as any).to`.
export function segmentEndPoint(seg: Segment, profileStart: Point): Point {
  return seg.type === 'circle' ? profileStart : seg.to
}

// Returns editable vertices (without duplicate closure vertex).
export function profileVertices(profile: SketchProfile): Point[] {
  if (profile.segments.length === 1 && profile.segments[0].type === 'circle') {
    // Circle has one vertex: the radius handle at profile.start
    return [profile.start]
  }

  const points: Point[] = [profile.start, ...profile.segments.map((segment) => segment.to)]
  if (profile.closed && points.length > 1) {
    const first = points[0]
    const last = points[points.length - 1]
    if (first.x === last.x && first.y === last.y) {
      return points.slice(0, -1)
    }
  }
  return points
}

// Centre of the circle through a, b and c, or undefined when they are
// effectively collinear (the chord a-c bows by less than 1e-9 of its length).
function circumcenter(a: Point, b: Point, c: Point): Point | undefined {
  const bx = b.x - a.x, by = b.y - a.y
  const cx = c.x - a.x, cy = c.y - a.y
  const chord = Math.hypot(cx, cy)
  const cross = cx * by - cy * bx
  if (!(chord > 0) || !(Math.abs(cross) > chord * chord * 1e-9)) return undefined
  const b2 = bx * bx + by * by, c2 = cx * cx + cy * cy
  const x = a.x + (cy * b2 - by * c2) / (2 * (bx * cy - by * cx))
  const y = a.y + (bx * c2 - cx * b2) / (2 * (bx * cy - by * cx))
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : undefined
}

export function sampleProfilePoints(
  profile: SketchProfile,
  curveSamples = 16,
  arcStepRadians = Math.PI / 18,
  observeCircularSpan?: (start: number, count: number, center: Point) => void,
): Point[] {
  const points: Point[] = [profile.start]
  let current = profile.start

  for (const segment of profile.segments) {
    if (segment.type === 'line') {
      points.push(segment.to)
      current = segment.to
      continue
    }

    if (segment.type === 'bezier') {
      for (let sample = 1; sample <= curveSamples; sample += 1) {
        const point = bezierPoint(current, segment.control1, segment.control2, segment.to, sample / curveSamples)
        if (observeCircularSpan) {
          // Each chord bows from the curve by the sagitta of the circle through
          // its samples and the curve's midpoint. A straight chord reports none.
          const middle = bezierPoint(
            current, segment.control1, segment.control2, segment.to, (sample - 0.5) / curveSamples,
          )
          const center = circumcenter(points[points.length - 1], middle, point)
          if (center) observeCircularSpan(points.length - 1, 1, center)
        }
        points.push(point)
      }
      current = segment.to
      continue
    }

    if (segment.type === 'circle') {
      const radius = Math.hypot(current.x - segment.center.x, current.y - segment.center.y)
      const startAngle = Math.atan2(current.y - segment.center.y, current.x - segment.center.x)
      // Sample density matches the arc path (issue #359): use arcStepRadians
      // so full circles and broken-circle arcs have identical tessellation.
      const segmentCount = Math.max(8, Math.ceil((Math.PI * 2) / arcStepRadians))
      observeCircularSpan?.(points.length - 1, segmentCount, segment.center)
      for (let index = 1; index <= segmentCount; index += 1) {
        const angle = startAngle + (segment.clockwise ? -1 : 1) * (Math.PI * 2 * index) / segmentCount
        points.push({
          x: segment.center.x + Math.cos(angle) * radius,
          y: segment.center.y + Math.sin(angle) * radius,
        })
      }
      current = profile.start
      continue
    }

    const startAngle = Math.atan2(current.y - segment.center.y, current.x - segment.center.x)
    const endAngle = Math.atan2(segment.to.y - segment.center.y, segment.to.x - segment.center.x)
    const radius = Math.hypot(current.x - segment.center.x, current.y - segment.center.y)

    let sweep = endAngle - startAngle
    if (segment.clockwise && sweep > 0) {
      sweep -= Math.PI * 2
    } else if (!segment.clockwise && sweep < 0) {
      sweep += Math.PI * 2
    }

    const segmentCount = Math.max(8, Math.ceil(Math.abs(sweep) / arcStepRadians))
    observeCircularSpan?.(points.length - 1, segmentCount, segment.center)
    for (let index = 1; index <= segmentCount; index += 1) {
      const angle = startAngle + (sweep * index) / segmentCount
      points.push({
        x: segment.center.x + Math.cos(angle) * radius,
        y: segment.center.y + Math.sin(angle) * radius,
      })
    }
    current = segment.to
  }

  const first = points[0]
  const last = points[points.length - 1]
  if (profile.closed && first && last && Math.hypot(last.x - first.x, last.y - first.y) < 1e-6) {
    points.pop()
  }

  return points
}

export function getProfileBounds(profile: SketchProfile): Bounds2D {
  if (inferFeatureKind(profile) === 'ellipse') {
    const anchors = [profile.start, ...profile.segments.map((s) => s.to)]
    const cx = (anchors[0].x + anchors[2].x) / 2
    const cy = (anchors[1].y + anchors[3].y) / 2
    const rx = Math.abs(anchors[0].x - cx)
    const ry = Math.abs(anchors[1].y - cy)
    return { minX: cx - rx, maxX: cx + rx, minY: cy - ry, maxY: cy + ry }
  }

  if (profile.segments.length === 1 && profile.segments[0].type === 'circle') {
    const seg = profile.segments[0]
    const r = Math.hypot(profile.start.x - seg.center.x, profile.start.y - seg.center.y)
    return {
      minX: seg.center.x - r,
      maxX: seg.center.x + r,
      minY: seg.center.y - r,
      maxY: seg.center.y + r,
    }
  }

  const points = sampleProfilePoints(profile)
  let minX = points[0]?.x ?? 0
  let maxX = points[0]?.x ?? 0
  let minY = points[0]?.y ?? 0
  let maxY = points[0]?.y ?? 0

  for (const point of points) {
    if (point.x < minX) minX = point.x
    if (point.x > maxX) maxX = point.x
    if (point.y < minY) minY = point.y
    if (point.y > maxY) maxY = point.y
  }

  return { minX, maxX, minY, maxY }
}

function cross2d(a: Point, b: Point, c: Point): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
}

function onSegment(a: Point, b: Point, p: Point, epsilon: number): boolean {
  return (
    Math.min(a.x, b.x) - epsilon <= p.x &&
    p.x <= Math.max(a.x, b.x) + epsilon &&
    Math.min(a.y, b.y) - epsilon <= p.y &&
    p.y <= Math.max(a.y, b.y) + epsilon
  )
}

function segmentsIntersect(a1: Point, a2: Point, b1: Point, b2: Point, epsilon: number): boolean {
  const d1 = cross2d(a1, a2, b1)
  const d2 = cross2d(a1, a2, b2)
  const d3 = cross2d(b1, b2, a1)
  const d4 = cross2d(b1, b2, a2)

  if ((d1 > epsilon && d2 < -epsilon || d1 < -epsilon && d2 > epsilon) &&
      (d3 > epsilon && d4 < -epsilon || d3 < -epsilon && d4 > epsilon)) {
    return true
  }

  if (Math.abs(d1) <= epsilon && onSegment(a1, a2, b1, epsilon)) return true
  if (Math.abs(d2) <= epsilon && onSegment(a1, a2, b2, epsilon)) return true
  if (Math.abs(d3) <= epsilon && onSegment(b1, b2, a1, epsilon)) return true
  if (Math.abs(d4) <= epsilon && onSegment(b1, b2, a2, epsilon)) return true

  return false
}

export function profileHasSelfIntersection(profile: SketchProfile): boolean {
  if (!profile.closed) {
    return false
  }

  const points = sampleProfilePoints(profile, 24)
  const count = points.length
  if (count < 4) {
    return false
  }

  // Sweep the sampled edges left to right. Preserve the original ring indices
  // for adjacency and pad bounds so onSegment can still accept near touches.
  const epsilon = 1e-9
  const edges = points.map((start, index) => {
    const end = points[(index + 1) % count]
    return {
      start, end, index,
      minX: Math.min(start.x, end.x) - epsilon,
      maxX: Math.max(start.x, end.x) + epsilon,
      minY: Math.min(start.y, end.y) - epsilon,
      maxY: Math.max(start.y, end.y) + epsilon,
    }
  })
  edges.sort((a, b) => a.minX - b.minX)

  for (let i = 0; i < count; i += 1) {
    const a = edges[i]
    for (let j = i + 1; j < count; j += 1) {
      const b = edges[j]
      if (b.minX > a.maxX) break
      if (b.minY > a.maxY || a.minY > b.maxY) continue
      const distance = Math.abs(a.index - b.index)
      if (distance === 1 || distance === count - 1) continue
      if (segmentsIntersect(a.start, a.end, b.start, b.end, epsilon)) return true
    }
  }

  return false
}

export function getStockBounds(stock: Pick<Stock, 'profile'>): Bounds2D {
  return getProfileBounds(stock.profile)
}

export function profileExceedsStock(profile: SketchProfile, stock: Stock): boolean {
  const profileBounds = getProfileBounds(profile)
  const stockBounds = getStockBounds(stock)
  return (
    profileBounds.minX < stockBounds.minX
    || profileBounds.maxX > stockBounds.maxX
    || profileBounds.minY < stockBounds.minY
    || profileBounds.maxY > stockBounds.maxY
  )
}

/** The newest project schema version this build understands. */
export const BOWL_TRAY_PROJECT_VERSION = '3.4'
export const POINT_ROUNDOVER_PROJECT_VERSION = '3.5'
export const TAPERED_BALL_PROJECT_VERSION = '3.8'
/** Shares 3.8 with the tapered ball cutter: neither had been released when it was added (#1242). */
export const STENCIL_TEXT_PROJECT_VERSION = '3.8'
export const CONTINUOUS_RAMP_PROJECT_VERSION = '3.9'
export const LATEST_PROJECT_VERSION = CONTINUOUS_RAMP_PROJECT_VERSION
export const BASE_PROJECT_VERSION = '3.3'

/**
 * True when a loaded project's `version` is newer than this build supports
 * (the file was saved by a future version). Such files still open best-effort,
 * but newer data may be missing or fail to round-trip. Compares major.minor.
 */
/** Parse a project schema version into comparable major.minor numbers.
 *  Malformed components degrade to 0 so comparisons stay total. */
export function parseProjectVersion(version: string): [number, number] {
  const [maj, min] = version.split('.')
  return [Number.parseInt(maj, 10) || 0, Number.parseInt(min ?? '0', 10) || 0]
}

export function isProjectVersionNewerThanSupported(version: string | null | undefined): boolean {
  if (!version) return false
  const [fileMaj, fileMin] = parseProjectVersion(version)
  const [curMaj, curMin] = parseProjectVersion(LATEST_PROJECT_VERSION)
  return fileMaj > curMaj || (fileMaj === curMaj && fileMin > curMin)
}

export function newProject(name = 'Untitled', units: ProjectMeta['units'] = 'inch'): Project {
  const now = new Date().toISOString()
  const stock = defaultStock(undefined, undefined, undefined, units)
  return {
    version: BASE_PROJECT_VERSION,
    meta: {
      name,
      created: now,
      modified: now,
      units,
      projectType: 'milling' as const,
      showFeatureInfo: true,
      showDimensions: true,
      copyMode: 'reference' as const,
      maxTravelZ: defaultMaxTravelZ(units),
      operationClearanceZ: defaultOperationClearanceZ(units),
      clampClearanceXY: defaultClampClearanceXY(units),
      clampClearanceZ: defaultClampClearanceZ(units),
      machineDefinitions: [],
      selectedMachineId: null,
    },
    grid: defaultGrid(units),
    stock,
    origin: defaultOrigin(stock),
    backdrop: null,
    dimensions: {},
    annotations: [],
    modelAssets: {},
    featureDefinitions: {},
    features: [],
    featureFolders: [],
    featureTree: [],
    global_constraints: [],
    tools: [],
    operations: [],
    setups: [defaultTopSetup()],
    activeSetupId: DEFAULT_SETUP_ID,
    tabs: [],
    clamps: [],
    ai_history: [],
  }
}
