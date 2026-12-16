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
 * Translates Vectric 2D CAD layers (`vcCadLayer`), entities (`vcCadContour`,
 * `vcCadPolyline`, `vcCadObjectGroup`), bulge/Bezier spans (`vdContour`), and
 * contour-attached holding tabs (`vcToolpathTab`) into PureCutCNC Y-down
 * `SketchFeature`s, `FeatureFolder`s, and `Tab`s.
 */

import { classifyImportShapes } from '../classifier'
import { isProfileDegenerate } from '../normalize'
import type { ImportGeometryMode, ImportedShape } from '../types'
import {
  circleProfile,
  inferFeatureKind,
  type FeatureFolder,
  type FlatFace,
  type Point,
  type Segment,
  type SketchFeature,
  type SketchProfile,
  type Tab,
} from '../../types/project'
import { convertLength, type Units } from '../../utils/units'
import { applyMat3ToPoint, multiplyMat3 } from './compositor'
import {
  IDENTITY_MAT3,
  type Crv3dDocumentData,
  type Mat3RowMajor,
  type VectricCadContourEntity,
  type VectricCadEntity,
  type VectricCadSheet,
  type VectricContourSpan,
  type VectricContourTab,
} from './crv3d'

export interface SheetPlacementTransform {
  /** Sheet `x0` in Vectric inches. */
  sheetX0In: number
  /** Sheet `x1` in Vectric inches (for double-sided horizontal un-mirroring). */
  sheetX1In?: number
  /** Sheet `y0` in Vectric inches (for double-sided vertical un-mirroring). */
  sheetY0In?: number
  /** Sheet `y1` (`y0 + heightIn`) in Vectric inches (top edge -> `Y = 0` in PureCutCNC). */
  sheetY1In: number
  /** Double-sided flip axis (`'y'` = Vectric Horizontal flip about Y, `'x'` = Vertical flip about X). */
  bottomFlipAxis?: 'x' | 'y'
  /** Horizontal offset in inches when placing sheets side-by-side (`0` in per-sheet mode). */
  sheetOffsetXIn: number
  /** Scale factor from Vectric inches to `targetUnits` (`1` for `'inch'`, `25.4` for `'mm'`). */
  unitScale: number
  targetUnits: Units
  stockThickness: number
}

export interface TranslatedSheetVectorsAndTabs {
  folders: FeatureFolder[]
  features: SketchFeature[]
  tabs: Tab[]
  hasBottomContent: boolean
  warnings: string[]
}

function mat3Determinant2x2(m: Mat3RowMajor): number {
  return m[0] * m[4] - m[1] * m[3]
}

function mat3AverageLinearScale(m: Mat3RowMajor): number {
  const sx = Math.hypot(m[0], m[3])
  const sy = Math.hypot(m[1], m[4])
  return 0.5 * (sx + sy)
}

function mapSheetInchToProjectPoint(
  xs: number,
  ys: number,
  placement: SheetPlacementTransform,
  face: FlatFace = 'top',
): Point {
  let effX = xs
  let effY = ys
  if (face === 'bottom') {
    if ((placement.bottomFlipAxis ?? 'x') === 'y') {
      effX = placement.sheetX0In + (placement.sheetX1In ?? placement.sheetX0In) - xs
    } else {
      effY = (placement.sheetY0In ?? 0) + placement.sheetY1In - ys
    }
  }
  return {
    x: (effX - placement.sheetX0In + placement.sheetOffsetXIn) * placement.unitScale,
    y: (placement.sheetY1In - effY) * placement.unitScale,
  }
}

function bulgeCenterAndRadius(start: Point, end: Point, bulge: number): {
  center: Point
  radius: number
  clockwiseInYUp: boolean
} | null {
  if (Math.abs(bulge) <= 1e-9) return null
  const dx = end.x - start.x
  const dy = end.y - start.y
  const chord = Math.hypot(dx, dy)
  if (chord <= 1e-9) return null

  const offset = (chord * (1 - bulge * bulge)) / (4 * bulge)
  const midX = 0.5 * (start.x + end.x)
  const midY = 0.5 * (start.y + end.y)
  const leftNormalX = -dy / chord
  const leftNormalY = dx / chord
  const cx = midX + leftNormalX * offset
  const cy = midY + leftNormalY * offset
  const radius = Math.hypot(start.x - cx, start.y - cy)

  return {
    center: { x: cx, y: cy },
    radius,
    clockwiseInYUp: bulge < 0,
  }
}

/**
 * Detect whether a closed 2-span contour is an exact circle composed of two
 * opposing semicircle bulge arcs (`|bulge| ≈ 1`).
 */
function tryExtractCircleInSheetSpace(
  spans: readonly VectricContourSpan[],
  closed: boolean,
  worldMat: Mat3RowMajor,
): { centerIn: Point; edgePointIn: Point; clockwiseInProject: boolean } | null {
  if (!closed || spans.length !== 2) return null
  const s0 = spans[0]
  const s1 = spans[1]
  if (s0.type !== 'arc' || s1.type !== 'arc') return null
  if (Math.abs(Math.abs(s0.bulge) - 1) > 1e-4 || Math.abs(Math.abs(s1.bulge) - 1) > 1e-4) return null
  if (Math.sign(s0.bulge) !== Math.sign(s1.bulge)) return null

  // Check isotropic linear part of `worldMat` (circles stay circles under similarity transforms)
  const sx = Math.hypot(worldMat[0], worldMat[3])
  const sy = Math.hypot(worldMat[1], worldMat[4])
  const dot = worldMat[0] * worldMat[1] + worldMat[3] * worldMat[4]
  if (sx <= 1e-9 || Math.abs(sx - sy) > 1e-5 * sx || Math.abs(dot) > 1e-5 * sx * sy) {
    return null
  }

  const p0 = applyMat3ToPoint(worldMat, s0.x0, s0.y0)
  const p1 = applyMat3ToPoint(worldMat, s0.x1, s0.y1)
  const det = mat3Determinant2x2(worldMat)
  const effBulge = det < 0 ? -s0.bulge : s0.bulge
  const arc0 = bulgeCenterAndRadius(p0, p1, effBulge)
  const arc1 = bulgeCenterAndRadius(p1, p0, effBulge)
  if (!arc0 || !arc1) return null
  if (Math.hypot(arc0.center.x - arc1.center.x, arc0.center.y - arc1.center.y) > 1e-4 * Math.max(1, arc0.radius)) {
    return null
  }

  return {
    centerIn: arc0.center,
    edgePointIn: p0,
    // Y reflection flips winding once (`!clockwiseInYUp`)
    clockwiseInProject: !arc0.clockwiseInYUp,
  }
}

/**
 * Convert a `VectricCadContourEntity` into a PureCutCNC `SketchProfile`.
 */
export function convertVectricContourToProfile(
  contour: VectricCadContourEntity,
  parentMat: Mat3RowMajor,
  placement: SheetPlacementTransform,
  face: FlatFace = 'top',
): SketchProfile | null {
  if (contour.spans.length === 0) return null
  const worldMat = multiplyMat3(parentMat, contour.mat3)

  const circleHit = tryExtractCircleInSheetSpace(contour.spans, contour.closed, worldMat)
  if (circleHit) {
    const centerProj = mapSheetInchToProjectPoint(circleHit.centerIn.x, circleHit.centerIn.y, placement, face)
    const edgeProj = mapSheetInchToProjectPoint(circleHit.edgePointIn.x, circleHit.edgePointIn.y, placement, face)
    const radius = Math.hypot(edgeProj.x - centerProj.x, edgeProj.y - centerProj.y)
    if (radius <= 1e-7) return null
    const baseCircle = circleProfile(centerProj.x, centerProj.y, radius)
    const cw = face === 'bottom' ? !circleHit.clockwiseInProject : circleHit.clockwiseInProject
    return {
      ...baseCircle,
      segments: baseCircle.segments.map((seg) =>
        seg.type === 'circle' ? { ...seg, clockwise: cw } : seg,
      ),
    }
  }

  const det = mat3Determinant2x2(worldMat)
  const sx = Math.hypot(worldMat[0], worldMat[3])
  const sy = Math.hypot(worldMat[1], worldMat[4])
  const dot = worldMat[0] * worldMat[1] + worldMat[3] * worldMat[4]
  const isSimilarity = sx > 1e-9 && Math.abs(sx - sy) <= 1e-4 * sx && Math.abs(dot) <= 1e-4 * sx * sy

  const firstSpan = contour.spans[0]
  const startSheet = applyMat3ToPoint(worldMat, firstSpan.x0, firstSpan.y0)
  const startProj = mapSheetInchToProjectPoint(startSheet.x, startSheet.y, placement, face)
  const segments: Segment[] = []

  for (const span of contour.spans) {
    if (span.type === 'line') {
      const endSheet = applyMat3ToPoint(worldMat, span.x1, span.y1)
      segments.push({
        type: 'line',
        to: mapSheetInchToProjectPoint(endSheet.x, endSheet.y, placement, face),
      })
      continue
    }

    if (span.type === 'bezier') {
      const c1Sheet = applyMat3ToPoint(worldMat, span.c1x, span.c1y)
      const c2Sheet = applyMat3ToPoint(worldMat, span.c2x, span.c2y)
      const endSheet = applyMat3ToPoint(worldMat, span.x1, span.y1)
      segments.push({
        type: 'bezier',
        control1: mapSheetInchToProjectPoint(c1Sheet.x, c1Sheet.y, placement, face),
        control2: mapSheetInchToProjectPoint(c2Sheet.x, c2Sheet.y, placement, face),
        to: mapSheetInchToProjectPoint(endSheet.x, endSheet.y, placement, face),
      })
      continue
    }

    // Arc span (`bulge = tan(sweep / 4)`)
    if (isSimilarity) {
      const p0Sheet = applyMat3ToPoint(worldMat, span.x0, span.y0)
      const p1Sheet = applyMat3ToPoint(worldMat, span.x1, span.y1)
      const effBulge = det < 0 ? -span.bulge : span.bulge
      const arcInfo = bulgeCenterAndRadius(p0Sheet, p1Sheet, effBulge)
      const endProj = mapSheetInchToProjectPoint(p1Sheet.x, p1Sheet.y, placement, face)
      if (!arcInfo) {
        segments.push({ type: 'line', to: endProj })
      } else {
        const centerProj = mapSheetInchToProjectPoint(arcInfo.center.x, arcInfo.center.y, placement, face)
        segments.push({
          type: 'arc',
          to: endProj,
          center: centerProj,
          // Negating Y reverses orientation (`dxf.ts` line 381); bottom un-mirroring flips once more.
          clockwise: face === 'bottom' ? arcInfo.clockwiseInYUp : !arcInfo.clockwiseInYUp,
        })
      }
    } else {
      // Non-uniform anisotropic scaling of an arc -> sample with cubic Bezier approximation
      const localArc = bulgeCenterAndRadius({ x: span.x0, y: span.y0 }, { x: span.x1, y: span.y1 }, span.bulge)
      if (!localArc) {
        const endSheet = applyMat3ToPoint(worldMat, span.x1, span.y1)
        segments.push({ type: 'line', to: mapSheetInchToProjectPoint(endSheet.x, endSheet.y, placement, face) })
      } else {
        const a0 = Math.atan2(span.y0 - localArc.center.y, span.x0 - localArc.center.x)
        const totalSweep = 4 * Math.atan(span.bulge)
        const subCount = Math.max(1, Math.ceil(Math.abs(totalSweep) / (Math.PI / 2)))
        const subSweep = totalSweep / subCount
        const k = (4 / 3) * Math.tan(subSweep / 4)
        for (let s = 0; s < subCount; s += 1) {
          const th0 = a0 + s * subSweep
          const th1 = th0 + subSweep
          const cos0 = Math.cos(th0)
          const sin0 = Math.sin(th0)
          const cos1 = Math.cos(th1)
          const sin1 = Math.sin(th1)
          const p0x = localArc.center.x + localArc.radius * cos0
          const p0y = localArc.center.y + localArc.radius * sin0
          const p1x = localArc.center.x + localArc.radius * cos1
          const p1y = localArc.center.y + localArc.radius * sin1
          const c1 = applyMat3ToPoint(worldMat, p0x - k * localArc.radius * sin0, p0y + k * localArc.radius * cos0)
          const c2 = applyMat3ToPoint(worldMat, p1x + k * localArc.radius * sin1, p1y - k * localArc.radius * cos1)
          const pe = applyMat3ToPoint(worldMat, p1x, p1y)
          segments.push({
            type: 'bezier',
            control1: mapSheetInchToProjectPoint(c1.x, c1.y, placement, face),
            control2: mapSheetInchToProjectPoint(c2.x, c2.y, placement, face),
            to: mapSheetInchToProjectPoint(pe.x, pe.y, placement, face),
          })
        }
      }
    }
  }

  let closed = contour.closed
  if (closed && segments.length > 0 && segments[0].type !== 'circle') {
    const lastSeg = segments[segments.length - 1]
    if (Math.hypot(lastSeg.to.x - startProj.x, lastSeg.to.y - startProj.y) > 1e-4 * placement.unitScale) {
      segments.push({ type: 'line', to: { ...startProj } })
    } else {
      segments[segments.length - 1] = { ...lastSeg, to: { ...startProj } }
    }
  } else if (!closed && segments.length > 0) {
    const lastSeg = segments[segments.length - 1]
    if (Math.hypot(lastSeg.to.x - startProj.x, lastSeg.to.y - startProj.y) <= 1e-6 * placement.unitScale) {
      closed = true
      segments[segments.length - 1] = { ...lastSeg, to: { ...startProj } }
    }
  }

  const profile: SketchProfile = {
    start: startProj,
    segments,
    closed,
  }
  return isProfileDegenerate(profile) ? null : profile
}

function evaluateSpanPointInLocalSpace(span: VectricContourSpan, rawT: number): Point {
  const t = Math.max(0, Math.min(1, Number.isFinite(rawT) ? rawT : 0.5))
  if (span.type === 'line') {
    return {
      x: span.x0 + (span.x1 - span.x0) * t,
      y: span.y0 + (span.y1 - span.y0) * t,
    }
  }
  if (span.type === 'bezier') {
    const mt = 1 - t
    const w0 = mt * mt * mt
    const w1 = 3 * mt * mt * t
    const w2 = 3 * mt * t * t
    const w3 = t * t * t
    return {
      x: w0 * span.x0 + w1 * span.c1x + w2 * span.c2x + w3 * span.x1,
      y: w0 * span.y0 + w1 * span.c1y + w2 * span.c2y + w3 * span.y1,
    }
  }
  const arc = bulgeCenterAndRadius({ x: span.x0, y: span.y0 }, { x: span.x1, y: span.y1 }, span.bulge)
  if (!arc) {
    return {
      x: span.x0 + (span.x1 - span.x0) * t,
      y: span.y0 + (span.y1 - span.y0) * t,
    }
  }
  const a0 = Math.atan2(span.y0 - arc.center.y, span.x0 - arc.center.x)
  const sweep = 4 * Math.atan(span.bulge)
  const angle = a0 + sweep * t
  return {
    x: arc.center.x + arc.radius * Math.cos(angle),
    y: arc.center.y + arc.radius * Math.sin(angle),
  }
}

function convertContourTabs(
  contour: VectricCadContourEntity,
  worldMat: Mat3RowMajor,
  placement: SheetPlacementTransform,
  tabNamePrefix: string,
  startTabSeq: number,
): Tab[] {
  if (contour.tabs.length === 0 || contour.spans.length === 0) return []
  const minSize = convertLength(0.1, 'mm', placement.targetUnits)
  const linearScale = Math.max(0.01, mat3AverageLinearScale(worldMat))
  const out: Tab[] = []

  contour.tabs.forEach((vTab: VectricContourTab, idx: number) => {
    const clampedIdx = Math.max(0, Math.min(contour.spans.length - 1, vTab.spanIndex))
    const span = contour.spans[clampedIdx]
    const localPt = evaluateSpanPointInLocalSpace(span, vTab.paramT)
    const sheetPt = applyMat3ToPoint(worldMat, localPt.x, localPt.y)
    const projPt = mapSheetInchToProjectPoint(sheetPt.x, sheetPt.y, placement)

    const size = Math.max(minSize, vTab.length * linearScale * placement.unitScale)
    const thickness = Math.min(
      placement.stockThickness,
      Math.max(minSize, vTab.thickness * placement.unitScale),
    )

    const seq = startTabSeq + idx + 1
    out.push({
      id: `t${String(seq).padStart(4, '0')}`,
      name: `${tabNamePrefix} Tab ${idx + 1}`,
      x: projPt.x - size / 2,
      y: projPt.y - size / 2,
      w: size,
      h: size,
      z_bottom: 0,
      z_top: thickness,
      shape: vTab.is3dRamp ? 'smooth' : 'rect',
      visible: true,
    })
  })

  return out
}

interface RawExtractedContour {
  layerName: string
  layerVisible: boolean
  face: FlatFace
  profile: SketchProfile
  contour: VectricCadContourEntity
  worldMat: Mat3RowMajor
  name: string
}

function collectSheetContours(
  entities: readonly VectricCadEntity[],
  parentMat: Mat3RowMajor,
  sheetUuid: string,
  bottomSideUuid: string | null,
  layerName: string,
  layerVisible: boolean,
  placement: SheetPlacementTransform,
  out: RawExtractedContour[],
): void {
  for (const ent of entities) {
    if (ent.sheetUuid !== sheetUuid) continue
    if (ent.kind === 'contour') {
      const face: FlatFace = bottomSideUuid && ent.sideUuid === bottomSideUuid ? 'bottom' : 'top'
      const profile = convertVectricContourToProfile(ent, parentMat, placement, face)
      if (!profile) continue
      const worldMat = multiplyMat3(parentMat, ent.mat3)
      const kindLabel = profile.segments.length === 1 && profile.segments[0].type === 'circle'
        ? 'Circle'
        : profile.closed
          ? 'Contour'
          : 'Path'
      out.push({
        layerName,
        layerVisible,
        face,
        profile,
        contour: ent,
        worldMat,
        name: `${layerName} ${kindLabel} ${out.length + 1}`,
      })
    } else {
      const nextMat = multiplyMat3(parentMat, ent.mat3)
      collectSheetContours(
        ent.children,
        nextMat,
        sheetUuid,
        bottomSideUuid,
        layerName,
        layerVisible,
        placement,
        out,
      )
    }
  }
}

/**
 * Translate all 2D CAD layers, contours, and holding tabs belonging to `sheet`
 * into PureCutCNC `FeatureFolder`s, `SketchFeature`s, and `Tab`s.
 */
export function translateSheetVectorsAndTabs(params: {
  doc: Crv3dDocumentData
  sheet: VectricCadSheet
  placement: SheetPlacementTransform
  geometryMode: ImportGeometryMode
  importTabs: boolean
  folderPrefix?: string | null
  idCounters?: { folderSeq: number; featureSeq: number; tabSeq: number }
}): TranslatedSheetVectorsAndTabs {
  const {
    doc,
    sheet,
    placement,
    geometryMode,
    importTabs,
    folderPrefix = null,
    idCounters = { folderSeq: 0, featureSeq: 0, tabSeq: 0 },
  } = params

  const extracted: RawExtractedContour[] = []
  for (const layer of doc.layers) {
    collectSheetContours(
      layer.entities,
      IDENTITY_MAT3,
      sheet.sheetUuid,
      doc.bottomSideUuid,
      layer.name,
      layer.visible,
      placement,
      extracted,
    )
  }

  if (extracted.length === 0) {
    return { folders: [], features: [], tabs: [], hasBottomContent: false, warnings: [] }
  }

  // Classify Top and Bottom contours separately so nesting on Top never subtracts Bottom contours!
  const warnings: string[] = []
  const foldersByName = new Map<string, FeatureFolder>()
  const features: SketchFeature[] = []
  const tabs: Tab[] = []
  let hasBottomContent = false

  const getOrCreateFolderId = (rawLayerName: string): string => {
    const fullFolderName = folderPrefix ? `${folderPrefix} / ${rawLayerName}` : rawLayerName
    const existing = foldersByName.get(fullFolderName)
    if (existing) return existing.id
    idCounters.folderSeq += 1
    const folder: FeatureFolder = {
      id: `fd${String(idCounters.folderSeq).padStart(4, '0')}`,
      name: fullFolderName,
      section: 'features',
      collapsed: false,
      grouped: false,
    }
    foldersByName.set(fullFolderName, folder)
    return folder.id
  }

  const faces: FlatFace[] = ['top', 'bottom']
  for (const face of faces) {
    const faceItems = extracted.filter((item) => item.face === face)
    if (faceItems.length === 0) continue
    if (face === 'bottom') hasBottomContent = true

    const shapes: ImportedShape[] = faceItems.map((item) => ({
      name: item.name,
      sourceType: 'dxf',
      layerName: item.layerName,
      profile: item.profile,
    }))

    const { classified, result } = classifyImportShapes(shapes, geometryMode, 'dxf')
    warnings.push(...result.warnings)

    // Default Z range: full stock height for solids, shallow engraving step for open/closed lines
    const lineDepth = Math.min(
      placement.stockThickness * 0.25,
      convertLength(1, 'mm', placement.targetUnits),
    )

    for (const cShape of classified) {
      const src = faceItems[cShape.sourceIndex]
      const folderId = getOrCreateFolderId(src.layerName)
      idCounters.featureSeq += 1
      const featureId = `f${String(idCounters.featureSeq).padStart(4, '0')}`

      let zBottom = 0
      let zTop = placement.stockThickness
      if (cShape.operation === 'line') {
        if (face === 'bottom') {
          zTop = lineDepth
          zBottom = 0
        } else {
          zTop = placement.stockThickness
          zBottom = Math.max(0, placement.stockThickness - lineDepth)
        }
      }

      features.push({
        id: featureId,
        name: cShape.name,
        kind: inferFeatureKind(cShape.profile),
        folderId,
        authoringFace: face,
        sketch: {
          profile: cShape.profile,
          origin: { x: 0, y: 0 },
          orientationAngle: 90,
          dimensions: [],
          constraints: [],
        },
        operation: cShape.operation,
        z_top: zTop,
        z_bottom: zBottom,
        visible: src.layerVisible,
        locked: false,
      })

      if (importTabs && src.contour.tabs.length > 0 && face === 'top') {
        const contourTabs = convertContourTabs(
          src.contour,
          src.worldMat,
          placement,
          cShape.name,
          idCounters.tabSeq,
        )
        idCounters.tabSeq += contourTabs.length
        tabs.push(...contourTabs)
      }
    }
  }

  return {
    folders: Array.from(foldersByName.values()),
    features,
    tabs,
    hasBottomContent,
    warnings,
  }
}
