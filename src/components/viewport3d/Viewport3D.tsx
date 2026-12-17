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

import { bandClearance } from '../../engine/toolpaths/geometry'
import type { ModelPlacement3DRequest } from '../../app/useModelPlacementCommands'
import { ModelRotateTool } from './ModelRotateTool'
import { ModelLiftTool } from './ModelLiftTool'
import { useModelLayFlat } from './useModelLayFlat'
import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { BandPlanes } from './BandPlanes'
import * as THREE from 'three'
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js'
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js'
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js'
import { ToolpathVisibilityPanel } from '../ToolpathVisibilityPanel'
import { toolpathHasEngagementTelemetry, feedColourLegendSteps as getFeedColourLegendSteps, type ToolpathVisibility } from '../toolpathVisibility'
import { moveMatchesToolpathLevel } from '../toolpathLevels'
import type { ToolpathMove, ToolpathMoveKind, ToolpathResult } from '../../engine/toolpaths/types'
import { useProjectStore } from '../../store/projectStore'
import { modelFeatures } from '../../store/helpers/featureRoles'
import { resolvedProjectFeatures } from '../../store/helpers/resolveFeatures'
import { applyClampHighlight, applyFeatureHighlights, applyTabHighlight, buildOriginTriad, buildScene } from '../../engine/csg'
import { getStockBounds, rectProfile } from '../../types/project'
import { convertLength } from '../../utils/units'
import { getFeaturesWorldBounds } from '../canvas/scenePrimitives'
import { getFeatureGeometryProfiles } from '../../text'
import {
  buildToolpathLinePositionChunks,
  buildToolpathOverlayLayers,
  displayToolpathLayerBuckets,
  moveMatchesZFilter,
  stockSpaceToolpath,
  toolpathOverlayOpacity,
  toolpathPointToWorldTuple,
  type DisplayToolpath,
  type ToolpathLayerBuckets,
  type ToolpathLayerZFilter,
  type ToolpathOverlayLayerKey,
} from './toolpathOverlay'
import { useTheme } from '../../theme/themeContext'
import { feedColourStep, pocketSlotFeedPercent, threeFeedColour, type ThreeThemePalette } from '../../theme/palette'
import { ARROW_KINDS, buildArrowBatch, type ArrowPlacement } from './arrowBatch'
import { createOrbitControls, type OrbitControls } from './orbitControls'
import type { FlatFace, SetupFace } from '../../types/project'
import { activeFace, activeSetup } from '../../store/helpers/activeFace'
import { useLayerDraft } from '../feature-tree/layerDraft'
import { bandFrame } from '../../engine/zBands'
import { localBandFrame, translatePathZ } from '../../engine/toolpaths/bandFrame'
import { setupFrame, setupOriginInCanonical } from '../../engine/setupOrientation'
import { projectInSetupFrame, toolpathInSetupFrame } from '../../engine/setupFrameProject'
import { mutedToolpathOperationIds } from '../toolpathSetupMuting'
import type { ViewPreset } from './viewPresets'
import { ViewPresetMenu } from './ViewPresetMenu'
import { attachWebglContextGuard } from './webglContextGuard'
import { createViewportRenderer, type WebglStatus } from './webglRenderer'
import { WebglStatusOverlay } from './WebglStatusOverlay'
import { createSceneLightRig } from '../../engine/sceneLighting'
import { LightButton } from './LightControl'
import { plasmaKerfGeometry, plasmaKerfWidth } from '../plasmaKerfPreview'
import { buildPlasmaKerfObjects, disposePlasmaKerfMaterial } from './plasmaKerfObjects'

function configureGridMaterial(material: THREE.Material | THREE.Material[]) {
  const materials = Array.isArray(material) ? material : [material]
  for (const entry of materials) {
    if (entry instanceof THREE.LineBasicMaterial) {
      entry.transparent = true
      entry.opacity = 0.85
      entry.depthWrite = false
    }
  }
}

/** Bounds of the visible objects, or null when there is nothing to frame. */
function visibleBounds(objects: readonly THREE.Object3D[]): THREE.Box3 | null {
  const bounds = new THREE.Box3()
  for (const object of objects) {
    if (object.visible) bounds.expandByObject(object)
  }
  return bounds.isEmpty() ? null : bounds
}

/**
 * The far clip plane follows the scene's extent (#967), so report it after
 * anything is added to the scene — grid, toolpaths and origin included.
 */
function reportSceneBounds(controls: OrbitControls | null, scene: THREE.Scene) {
  controls?.setSceneBounds(new THREE.Box3().setFromObject(scene))
}

export interface Viewport3DHandle {
  zoomToModel: () => void
}

interface Viewport3DProps {
  layFlatRequest?: ModelPlacement3DRequest | null
  onModelPoseClose?: (overhang?: boolean) => void
  modelPlacementBack?: boolean
  onLayFlatClose?: () => void
  toolpaths?: ToolpathResult[]
  /** False while another centre tab is showing. Gates the render loop only —
   *  the scene stays built so a tab switch shows the current state at once. */
  isActive?: boolean
  selectedOperationId?: string | null
  collidingClampIds?: string[]
  originVisible?: boolean
  zoomWindowActive?: boolean
  onZoomWindowComplete?: () => void
  toolpathVisibility: ToolpathVisibility
  onToolpathVisibilityChange: (visibility: ToolpathVisibility) => void
  toolpathPanelExpanded: boolean
  onToolpathPanelExpandedChange: (expanded: boolean) => void
  toolpathLevel?: number | null
  toolpathLevelValues?: readonly number[]
  onToolpathLevelChange?: (level: number | null) => void
}

function disposeObject3D(object: THREE.Object3D) {
  object.traverse((entry) => {
    // `LineSegments2` extends `Mesh`, so the band's geometry and material take
    // this branch too. `Points` is the pierce markers, whose material owns the
    // one texture in the kerf preview.
    if (entry instanceof THREE.Mesh || entry instanceof THREE.Line || entry instanceof THREE.Points) {
      entry.geometry.dispose()
      disposePlasmaKerfMaterial(entry.material)
    }
  })
}

function toolpathPointToWorld(point: ToolpathResult['moves'][number]['from']): THREE.Vector3 {
  return new THREE.Vector3(...toolpathPointToWorldTuple(point))
}

/**
 * The generated move a drawn piece came from (the piece itself when the path
 * is not wrapped). Level filtering and the rapid split read this, because a
 * wrapped piece's Z is the physical height on the bar, not the machining level
 * (issue #395).
 */
function generatedMoveAt(toolpath: DisplayToolpath, index: number): ToolpathMove {
  return toolpath.sources?.[index] ?? toolpath.moves[index]
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

/**
 * True for the workspace faces the camera has a named preset for. Around
 * (issue #395) is not one: the 3D view keeps showing the physical bar, so
 * switching to it moves nothing.
 */
function isFlatFace(face: SetupFace): face is FlatFace {
  return face === 'top' || face === 'bottom'
}

function buildToolpathEndpointMarkers(toolpath: DisplayToolpath, emphasized: boolean, palette: ThreeThemePalette, selectedLevel: number | null): THREE.Object3D[] {
  // Chosen by the generated move's level, drawn at the stock-space piece that
  // move produced (issue #395).
  let first: ToolpathMove | undefined
  let last: ToolpathMove | undefined
  for (let index = 0; index < toolpath.moves.length; index += 1) {
    if (!moveMatchesToolpathLevel(generatedMoveAt(toolpath, index), selectedLevel)) continue
    if (!first) first = toolpath.moves[index]
    last = toolpath.moves[index]
  }
  if (!first || !last) {
    return []
  }

  const firstPoint = toolpathPointToWorld(first.from)
  const lastPoint = toolpathPointToWorld(last.to)
  const bounds = toolpath.bounds
  const span = bounds
    ? Math.max(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY, bounds.maxZ - bounds.minZ)
    : 10
  const markerLength = clamp(span * 0.08, 0.2, 8)
  const headLength = markerLength * 0.38
  const headWidth = markerLength * 0.16
  const lineOpacity = emphasized ? 0.96 : 0.6

  const startArrow = new THREE.ArrowHelper(
    new THREE.Vector3(0, -1, 0),
    firstPoint.clone().add(new THREE.Vector3(0, markerLength, 0)),
    markerLength,
    palette.toolpathPlunge,
    headLength,
    headWidth,
  )
  const endArrow = new THREE.ArrowHelper(
    new THREE.Vector3(0, 1, 0),
    lastPoint,
    markerLength,
    palette.toolpathRapid,
    headLength,
    headWidth,
  )

  const markers = [startArrow, endArrow]
  for (const marker of markers) {
    marker.traverse((entry) => {
      if (entry instanceof THREE.Line || entry instanceof THREE.Mesh) {
        const material = Array.isArray(entry.material) ? entry.material : [entry.material]
        material.forEach((item) => {
          item.transparent = true
          item.opacity = lineOpacity
          item.depthWrite = false
          item.depthTest = false
        })
      }
    })
  }

  return markers
}

function buildToolpathDirectionMarkers(
  toolpath: DisplayToolpath,
  emphasized: boolean,
  visibility: ToolpathVisibility,
  palette: ThreeThemePalette,
  selectedLevel: number | null,
): THREE.Object3D[] {
  if (!emphasized || toolpath.moves.length === 0) {
    return []
  }

  const bounds = toolpath.bounds
  const span = bounds
    ? Math.max(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY, bounds.maxZ - bounds.minZ)
    : 10
  const preferredMarkerLength = clamp(span * 0.028, 0.04, 2.4)
  const preferredSpacing = clamp(span * 0.09, 0.12, 8)
  const horizontalTolerance = 1e-6
  const objects: THREE.Object3D[] = []
  const distanceSinceLastArrowByKind: Record<'cut' | 'rapid', number> = {
    cut: 0,
    rapid: 0,
  }
  const placements: Record<'cut' | 'rapid', ArrowPlacement[]> = { cut: [], rapid: [] }

  function getHorizontalDirection(moveIndex: number): THREE.Vector3 | null {
    const move = toolpath.moves[moveIndex]
    if (!move || (move.kind !== 'cut' && move.kind !== 'rapid') || !moveMatchesToolpathLevel(generatedMoveAt(toolpath, moveIndex), selectedLevel)) {
      return null
    }

    const from = toolpathPointToWorld(move.from)
    const to = toolpathPointToWorld(move.to)
    const delta = to.clone().sub(from)
    if (Math.abs(delta.y) > horizontalTolerance || delta.length() <= 1e-6) {
      return null
    }

    return delta.normalize()
  }

  for (let moveIndex = 0; moveIndex < toolpath.moves.length; moveIndex += 1) {
    const move = toolpath.moves[moveIndex]
    if (move.kind !== 'cut' && move.kind !== 'rapid') {
      continue
    }
    // The generated move's own Z is the machining level and the rapid's real
    // direction; the drawn piece's Z is the bar's surface (issue #395).
    const generated = generatedMoveAt(toolpath, moveIndex)
    if (!moveMatchesToolpathLevel(generated, selectedLevel)) continue

    // Respect visibility toggles
    if (move.kind === 'cut' && !visibility.cuts) continue
    if (move.kind === 'rapid') {
      // Same split as the line layers, via the same predicate on the same
      // generated move — the arrow code having its own copy is how the two
      // fell out of step (issue #482).
      const isRetraction = moveMatchesZFilter(generated, 'retract')
      if (isRetraction && !visibility.retractions) continue
      if (!isRetraction && !visibility.rapids) continue
    }

    const from = toolpathPointToWorld(move.from)
    const to = toolpathPointToWorld(move.to)
    const delta = to.clone().sub(from)
    if (Math.abs(delta.y) > horizontalTolerance) {
      distanceSinceLastArrowByKind[move.kind] = 0
      continue
    }

    const length = delta.length()
    if (!(length >= 0.001)) {
      continue
    }

    const direction = delta.clone().normalize()
    distanceSinceLastArrowByKind[move.kind] += length

    const previousDirection = getHorizontalDirection(moveIndex - 1)
    const nextDirection = getHorizontalDirection(moveIndex + 1)
    const directionTurn =
      previousDirection && nextDirection
        ? Math.min(
          direction.angleTo(previousDirection),
          direction.angleTo(nextDirection),
        )
        : null
    const isConnectorCut =
      move.kind === 'cut'
      && length <= preferredSpacing * 0.8
      && directionTurn !== null
      && directionTurn >= Math.PI / 10

    const shouldForceArrow = length >= preferredMarkerLength * 1.1
    const shouldPlaceBySpacing = distanceSinceLastArrowByKind[move.kind] >= preferredSpacing
    if (!shouldForceArrow && !shouldPlaceBySpacing && !isConnectorCut) {
      continue
    }

    const markerLength = clamp(Math.min(preferredMarkerLength, Math.max(length * 0.55, preferredMarkerLength * 0.45)), 0.02, 2.4)
    const headLength = markerLength * 0.45
    const headWidth = markerLength * 0.18
    const center = from.clone().add(to).multiplyScalar(0.5)
    const origin = center.clone().sub(direction.clone().multiplyScalar(markerLength * 0.5))
    placements[move.kind].push({ origin, direction, markerLength, headLength, headWidth })
    distanceSinceLastArrowByKind[move.kind] = 0
  }

  // One batch per kind rather than one `ArrowHelper` per arrow (issue #664).
  for (const kind of ARROW_KINDS) {
    const batch = placements[kind]
    if (batch.length === 0) continue
    const color = kind === 'rapid' ? palette.toolpathRapid : palette.toolpathCut
    objects.push(...buildArrowBatch(batch, color))
  }

  return objects
}

// ---------------------------------------------------------------------------
// Debug marker symbols — drawn as canvas sprites keyed to DIAG source tags.
// Only rendered when operation.debugToolpath is enabled.
// ---------------------------------------------------------------------------

/** What one generated toolpath puts on screen (issue #395 review). */
export interface ToolpathOverlayStats {
  /** Line segments drawn for the toolpath's own layers. */
  segments: number
  /** Lowest and highest Z of the drawn points, or null when nothing is drawn. */
  minZ: number | null
  maxZ: number | null
}

function buildToolpathOverlay(
  toolpath: ToolpathResult,
  /** The same path ready to draw: stock-space for a wrapped Around toolpath
   *  (issue #395), the toolpath itself otherwise. */
  display: DisplayToolpath,
  /** The layer split from the generated moves, already level-filtered and
   *  mapped to stock space (issue #395 review). */
  buckets: ToolpathLayerBuckets,
  emphasized: boolean,
  visibility: ToolpathVisibility,
  palette: ThreeThemePalette,
  resolution: THREE.Vector2,
  slotScale: number,
  selectedLevel: number | null,
  // Cut in a setup the workspace is not on (issue #947): faint and thin, so
  // the active setup's passes read through the other setup's.
  muted = false,
): { objects: THREE.Object3D[]; stats: ToolpathOverlayStats } {
  const schemaLayers = buildToolpathOverlayLayers(visibility)
  const layers: Array<{
    key: ToolpathOverlayLayerKey
    kinds: ToolpathMoveKind[]
    color: number
    opacity: number
    linewidth: number
    visible: boolean
    zFilter?: ToolpathLayerZFilter
  }> = schemaLayers.map((layer) => {
    const color =
      layer.key === 'cuts' || layer.key === 'leadIns' ? palette.toolpathCut
      : layer.key === 'rapids' || layer.key === 'retractions' ? palette.toolpathRapid
      : palette.toolpathPlunge
    const opacity =
      layer.key === 'cuts' || layer.key === 'leadIns' ? 0.98
      : layer.key === 'rapids' || layer.key === 'retractions' ? 0.75
      : 0.9
    const baseLinewidth =
      layer.key === 'cuts' || layer.key === 'leadIns' ? 2.5
      : layer.key === 'rapids' || layer.key === 'retractions' ? 1.8
      : 2.0
    const linewidth = emphasized ? baseLinewidth + 0.5 : muted ? 1 : Math.max(1.2, baseLinewidth - 0.5)
    return { key: layer.key, kinds: layer.kinds, color, opacity, linewidth, visible: layer.visible, zFilter: layer.zFilter }
  })
  // Feed colours are on when the toggle says so, or by default for the
  // selected engagement-mode operation (issue #498 S4). A move whose
  // feedScale is absent or 1 maps to step 0, which is toolpathCut exactly.
  // The ladder is derived from the toolpath's own slot feed (S5), so the
  // thresholds match what the engine emitted for this toolpath.
  const feedColoursOn = visibility.feedColours ?? (emphasized && toolpathHasEngagementTelemetry(toolpath))

  // The caller already bucketed the generated moves, filtered each layer by
  // the generated level and mapped the survivors to stock space (issue #395
  // review), so the lines are built from exactly those moves.
  const objects: THREE.Object3D[] = []
  const stats: ToolpathOverlayStats = { segments: 0, minZ: null, maxZ: null }
  for (const layer of layers) {
    if (!layer.visible) continue

    const moves = buckets[layer.key]

    if (moves.length === 0) {
      continue
    }

    for (const move of moves) {
      for (const point of [move.from, move.to]) {
        stats.minZ = stats.minZ === null ? point.z : Math.min(stats.minZ, point.z)
        stats.maxZ = stats.maxZ === null ? point.z : Math.max(stats.maxZ, point.z)
      }
    }

    const pushLines = (layerMoves: readonly ToolpathMove[], color: number): void => {
      const material = new LineMaterial({
        color,
        linewidth: layer.linewidth,
        worldUnits: false,
        resolution,
        transparent: true,
        opacity: toolpathOverlayOpacity(layer.opacity, emphasized, muted),
        depthWrite: false,
        depthTest: false,
      })

      for (const chunk of buildToolpathLinePositionChunks(layerMoves)) {
        stats.segments += chunk.segmentCount
        const geometry = new LineSegmentsGeometry()
        geometry.setPositions(chunk.positions)
        objects.push(new LineSegments2(geometry, material))
      }
    }

    if (layer.key === 'cuts' && feedColoursOn) {
      // One material per emitted feed bucket. Cuts only — lead-ins, rapids,
      // plunges and retractions keep their existing tokens.
      const byStep = new Map<number, ToolpathMove[]>()
      for (const move of moves) {
        const step = feedColourStep(move.feedScale, slotScale)
        const stepMoves = byStep.get(step)
        if (stepMoves) {
          stepMoves.push(move)
        } else {
          byStep.set(step, [move])
        }
      }
      for (const [step, stepMoves] of byStep) {
        pushLines(stepMoves, threeFeedColour(step, palette))
      }
      continue
    }

    pushLines(moves, layer.color)
  }

  if (emphasized && visibility.directions) {
    objects.push(...buildToolpathDirectionMarkers(display, emphasized, visibility, palette, selectedLevel))
    objects.push(...buildToolpathEndpointMarkers(display, emphasized, palette, selectedLevel))
  }

  return { objects, stats }
}

export const Viewport3D = forwardRef<Viewport3DHandle, Viewport3DProps>(function Viewport3D({
  layFlatRequest = null,
  modelPlacementBack,
  onLayFlatClose,
  onModelPoseClose,
  toolpaths: suppliedPaths = [],
  isActive = true,
  selectedOperationId = null,
  collidingClampIds = [],
  originVisible = true,
  zoomWindowActive = false,
  onZoomWindowComplete,
  toolpathVisibility,
  onToolpathVisibilityChange,
  toolpathPanelExpanded,
  onToolpathPanelExpandedChange,
  toolpathLevel = null,
  toolpathLevelValues = [],
  onToolpathLevelChange,
}, ref) {
  const { palette } = useTheme()
  const threePalette = palette.three
  // Mirrored into a ref because the render loop is raw RAF, not React-driven.
  const isActiveRef = useRef(isActive)
  isActiveRef.current = isActive
  const threePaletteRef = useRef(threePalette)
  const mountRef = useRef<HTMLDivElement>(null)
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null)
  const sceneRef = useRef<THREE.Scene | null>(null)
  const gridRef = useRef<THREE.Group | null>(null)
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null)
  const controlsRef = useRef<OrbitControls | null>(null)
  const frameRef = useRef<number>(0)
  const objectsRef = useRef<THREE.Object3D[]>([])
  // The most recently built fixture meshes, keyed by id, so selection/collision
  // highlight can recolor them in place without a full scene rebuild (issue #261).
  const clampMeshesRef = useRef<Map<string, THREE.Mesh>>(new Map())
  const tabMeshesRef = useRef<Map<string, THREE.Mesh>>(new Map())
  // The most recently built feature meshes, keyed by the id they were drawn
  // under, so selection/hover highlight can recolor them in place as well
  // (issue #1112 F5: a Turn or Polygon is drawn from its own mesh).
  const featureMeshesRef = useRef<Map<string, THREE.Object3D>>(new Map())
  const toolpathObjectsRef = useRef<THREE.Object3D[]>([])
  const originObjectRef = useRef<THREE.Object3D | null>(null)
  const buildRequestRef = useRef(0)
  // Set when a project is created or loaded; the scene build that lands next
  // frames it. See the projectKey effect below.
  const fitPendingRef = useRef(false)
  const [activePreset, setActivePreset] = useState<ViewPreset | null>('iso')
  // The presets follow the workspace face (issues #945, #947): a view parked
  // on Top or Bottom turns over with the stock, the isometric view moves to
  // the side of the stock the active setup cuts from, and any other view is
  // left where the user put it.
  const activePresetRef = useRef(activePreset)
  activePresetRef.current = activePreset
  const [webglStatus, setWebglStatus] = useState<WebglStatus>('ok')
  // The overlay's own drawn totals, published on the panel for the 3D smoke
  // (issue #395 review): a spec can then assert the wrap is really drawn
  // rather than regenerating the path beside it.
  const [toolpathStats, setToolpathStats] = useState<ToolpathOverlayStats>({ segments: 0, minZ: null, maxZ: null })
  // The model mesh's own triangle count, published for the Around 3D smoke
  // (issue #395): `null` when the scene built no model at all.
  const [modelTriangles, setModelTriangles] = useState<number | null>(null)
  const zoomWindowActiveRef = useRef(zoomWindowActive)
  const [zoomWindowBox, setZoomWindowBox] = useState<{ startX: number; startY: number; currentX: number; currentY: number } | null>(null)
  const zoomWindowBoxRef = useRef<{ startX: number; startY: number; currentX: number; currentY: number } | null>(null)

  const { project, selection, projectKey } = useProjectStore()
  const placement = isActive && layFlatRequest?.source === project ? layFlatRequest : null
  const layFlat = useModelLayFlat({
    request: placement?.mode === 'layFlat' || placement?.mode === 'alignZ' ? placement : null,
    onClose: onLayFlatClose, back: modelPlacementBack, containerRef: mountRef, sceneRef,
    markerColor: threePalette.meshFeatureSelected, webglReady: webglStatus === 'ok',
  })
  const [isolatedKey, setIsolatedKey] = useState<typeof projectKey | null>(null)
  const editingLayers = useLayerDraft(s => s.draft?.source === project)
  const isolated = !!project.bands && !editingLayers && projectKey === isolatedKey && !placement
  const layer = useMemo(() => {
    if (!project.bands) return null
    const setup = activeSetup(project)
    const frame = setupFrame(setup.orientation, project.stock)
    const slab = bandFrame(project, setup)
    const origin = setupOriginInCanonical({ ...project.origin, z: slab.zero }, frame)
    const scene = isolated ? localBandFrame(project, setup, projectInSetupFrame(project, frame)) : null
    return { setup, frame, slab, origin, scene }
  }, [project, isolated])
  const toolpaths = useMemo(() => layer?.scene ? suppliedPaths.filter(p =>
    project.operations.some(op => op.id === p.operationId && op.setupId === layer.setup.id))
    .map(p => translatePathZ(toolpathInSetupFrame(p, layer.frame), -layer.slab.base)) : suppliedPaths,
  [layer, project, suppliedPaths])
  const sceneProject = layFlat.previewProject ?? layer?.scene ?? project
  const workspaceFace = isolated ? 'top' : activeFace(project)
  const workspaceFaceRef = useRef(workspaceFace)
  workspaceFaceRef.current = workspaceFace
  const mutedKey = [...mutedToolpathOperationIds(project)].join('\n')
  const presetFaceRef = useRef(workspaceFace)
  useEffect(() => {
    if (presetFaceRef.current === workspaceFace) return
    presetFaceRef.current = workspaceFace
    // Around has no camera preset: the 3D view keeps showing the real bar
    // (issue #395), so turning the workspace to it leaves the camera alone.
    if (!isFlatFace(workspaceFace)) return
    const preset = activePresetRef.current
    if ((preset === 'top' || preset === 'bottom') && preset !== workspaceFace) {
      controlsRef.current?.setPreset(workspaceFace)
    } else if (preset === 'iso') {
      controlsRef.current?.setPreset('iso')
    }
  }, [workspaceFace])
  // The toolpath overlay effect reads the project through this ref so the
  // per-toolpath slot-feed lookup stays fresh without rebuilding overlays on
  // unrelated project edits (toolpaths already change when the slot feed does).
  const projectRef = useRef(project)
  // Mirror the zoom-window state into refs for the orbit-controls callback and
  // pointer handlers (which read them outside render). Write after commit, not
  // during render, so we don't touch refs while rendering.
  useLayoutEffect(() => {
    threePaletteRef.current = threePalette
    projectRef.current = project
    zoomWindowActiveRef.current = zoomWindowActive
    zoomWindowBoxRef.current = zoomWindowBox
  }, [threePalette, zoomWindowActive, zoomWindowBox, project])

  // Reset the zoom-window box during render when the tool deactivates (React-
  // recommended adjust-state-during-render; the ref mirror above nulls
  // zoomWindowBoxRef after commit, so we only touch state here).
  if (!zoomWindowActive && zoomWindowBox !== null) {
    setZoomWindowBox(null)
  }

  const syncGridVisibility = useCallback(() => {
    const gridGroup = gridRef.current
    if (!gridGroup) return
    gridGroup.visible = project.grid.visible
  }, [project.grid.visible])

  const zoomToModel = useCallback(() => {
    const bounds = visibleBounds(objectsRef.current)
    if (bounds) controlsRef.current?.fitToBounds(bounds)
  }, [])

  useEffect(() => {
    const mount = mountRef.current
    if (!mount) return

    const created = createViewportRenderer('Viewport3D')
    if (!created) {
      // No WebGL2 context: skip the scene. Sibling effects and the view handle
      // already guard on its refs, so the 2D workspace keeps working and the
      // overlay explains the empty view instead of the app error screen (#786).
      setWebglStatus('unavailable')
      // Grid visibility re-runs this effect; each attempt reports afresh.
      return () => setWebglStatus('ok')
    }
    // Re-bound so the hoisted `animate` declaration below sees a non-null type.
    const renderer = created
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.setSize(mount.clientWidth, mount.clientHeight)
    renderer.setClearColor(threePaletteRef.current.background, 1)
    renderer.domElement.style.display = 'block'
    renderer.domElement.style.touchAction = 'none'
    mount.appendChild(renderer.domElement)
    rendererRef.current = renderer

    const scene = new THREE.Scene()
    sceneRef.current = scene

    // The camera-relative rig shared with the Simulation view (issue #1331).
    const lightRig = createSceneLightRig()
    scene.add(lightRig.group)
    scene.onBeforeRender = (_renderer, _scene, renderCamera) => lightRig.update(renderCamera)

    const grid = new THREE.Group()
    grid.position.set(50, 0, 40)
    scene.add(grid)
    gridRef.current = grid

    const camera = new THREE.PerspectiveCamera(
      45,
      mount.clientWidth / mount.clientHeight,
      0.1,
      2000
    )
    cameraRef.current = camera

    const controls = createOrbitControls(camera, renderer.domElement, {
      onChange: () => {
        // Camera fits also run while hidden; the active RAF draws on show (#1368).
        if (!isActiveRef.current) return
        renderer.render(scene, camera)
      },
      onPresetChange: (preset) => {
        setActivePreset(preset)
        syncGridVisibility()
      },
      isInteractionBlocked: () => zoomWindowActiveRef.current,
      initialTarget: [50, 0, 40],
      presetFace: () => workspaceFaceRef.current,
    })
    controlsRef.current = controls

    // three rebuilds its GL state itself when the browser returns the context;
    // this only drives the overlay while the context is gone.
    const detachContextGuard = attachWebglContextGuard(renderer.domElement, {
      onLost: () => setWebglStatus('context-lost'),
      onRestored: () => setWebglStatus('ok'),
    })

    function animate() {
      frameRef.current = requestAnimationFrame(animate)
      // Skip the GPU draw while another centre tab is showing (issue #664).
      // All three tab panels stay mounted — `AppShell` hides them with CSS —
      // so without this the 3D scene was re-submitted at 60 Hz behind the 2D
      // sketch for the life of the session. The scene itself stays built, so
      // switching back shows the current state on the very next frame.
      if (!isActiveRef.current) return
      renderer.render(scene, camera)
    }
    animate()

    const ro = new ResizeObserver(() => {
      if (!mount) return
      renderer.setSize(mount.clientWidth, mount.clientHeight)
      camera.aspect = mount.clientWidth / mount.clientHeight
      camera.updateProjectionMatrix()
    })
    ro.observe(mount)

    return () => {
      cancelAnimationFrame(frameRef.current)
      detachContextGuard()
      controls.dispose()
      ro.disconnect()
      for (const object of objectsRef.current) {
        scene.remove(object)
        disposeObject3D(object)
      }
      objectsRef.current = []
      renderer.dispose()
      mount.removeChild(renderer.domElement)
      // The next run gets a fresh context; a stale 'context-lost' must not outlive this one.
      setWebglStatus('ok')
    }
  }, [syncGridVisibility])

  const disposeObjectMaterial = useCallback((material: THREE.Material | THREE.Material[]) => {
    // Also drops a `PointsMaterial`'s sprite texture (the pierce ring); the
    // band and line materials carry none.
    disposePlasmaKerfMaterial(material)
  }, [])

  const rebuildGridHelpers = useCallback(() => {
    const gridGroup = gridRef.current
    if (!gridGroup) return

    for (const child of [...gridGroup.children]) {
      gridGroup.remove(child)
      if (child instanceof THREE.LineSegments) {
        child.geometry.dispose()
        disposeObjectMaterial(child.material)
      }
    }

    const stockBounds = getStockBounds(project.stock)
    const centerX = stockBounds.minX + (stockBounds.maxX - stockBounds.minX) / 2
    const centerZ = stockBounds.minY + (stockBounds.maxY - stockBounds.minY) / 2

    // Keep the grid just below the stock to prevent z-fighting in either unit system.
    const gridGap = convertLength(0.05, 'mm', project.meta.units)
    gridGroup.position.set(centerX, -gridGap, centerZ)
    syncGridVisibility()
    if (!project.grid.visible) return

    const defaultExtent = Math.max(project.grid.extent, project.grid.minorSpacing)
    let extent = defaultExtent

    // Dynamically extend the grid to cover feature geometry on all sides.
    // Around features are unrolled onto the bar's surface (issue #395), so
    // their sheet coordinates must not stretch the grid around the solid.
    const featureWorldBounds = getFeaturesWorldBounds(
      resolvedProjectFeatures(project).filter((feature) => feature.authoringFace !== 'around'),
    )
    if (featureWorldBounds) {
      const toLeft = Math.abs(featureWorldBounds.minX - centerX)
      const toRight = Math.abs(featureWorldBounds.maxX - centerX)
      const toTop = Math.abs(featureWorldBounds.minY - centerZ)
      const toBottom = Math.abs(featureWorldBounds.maxY - centerZ)
      const neededReach = Math.max(toLeft, toRight, toTop, toBottom)
      const padding = project.grid.majorSpacing
      extent = Math.max(defaultExtent, (neededReach + padding) * 2)
    }

    // THREE.GridHelper expects total extent, not half-extent.
    const minorDivisions = Math.max(1, Math.round(extent / project.grid.minorSpacing))
    const majorDivisions = Math.max(1, Math.round(extent / project.grid.majorSpacing))

    const palette = threePaletteRef.current
    const minorGrid = new THREE.GridHelper(extent, minorDivisions, palette.gridMinorCenter, palette.gridMinor)
    const majorGrid = new THREE.GridHelper(extent, majorDivisions, palette.gridMajorCenter, palette.gridMajor)
    configureGridMaterial(minorGrid.material)
    configureGridMaterial(majorGrid.material)
    majorGrid.position.y = convertLength(0.001, 'mm', project.meta.units)

    gridGroup.add(minorGrid)
    gridGroup.add(majorGrid)
  }, [disposeObjectMaterial, project, syncGridVisibility])

  useEffect(() => {
    rendererRef.current?.setClearColor(threePalette.background, 1)
    rebuildGridHelpers()
    if (sceneRef.current) reportSceneBounds(controlsRef.current, sceneRef.current)
  }, [rebuildGridHelpers, threePalette])

  const clearRenderedObjects = useCallback((scene: THREE.Scene) => {
    for (const object of objectsRef.current) {
      scene.remove(object)
      disposeObject3D(object)
    }
    objectsRef.current = []
  }, [])

  const clearToolpathObjects = useCallback((scene: THREE.Scene) => {
    for (const object of toolpathObjectsRef.current) {
      scene.remove(object)
      if (object instanceof LineSegments2) {
        object.geometry.dispose()
        disposeObjectMaterial(object.material)
      } else if (object instanceof THREE.LineSegments) {
        object.geometry.dispose()
        disposeObjectMaterial(object.material)
      } else if (object instanceof THREE.Mesh) {
        // Mesh geometries are shared/cached so only dispose material — except
        // the plasma kerf band, which owns the flat mesh geometry it built.
        if (object.userData.plasmaKerfBand) {
          object.geometry.dispose()
        }
        disposeObjectMaterial(object.material)
      } else if (object instanceof THREE.Points) {
        // The plasma pierce markers: geometry is per-object and the material
        // owns the ring texture.
        object.geometry.dispose()
        disposeObjectMaterial(object.material)
      } else if (object instanceof THREE.Sprite) {
        object.material.dispose()
      }
    }
    toolpathObjectsRef.current = []
  }, [disposeObjectMaterial])

  const clearOriginObject = useCallback((scene: THREE.Scene) => {
    if (!originObjectRef.current) {
      return
    }
    scene.remove(originObjectRef.current)
    disposeObject3D(originObjectRef.current)
    originObjectRef.current = null
  }, [])

  // Selection/collision only tint fixtures — recolor the already-built clamp/tab
  // meshes in place rather than rebuilding the CSG model (issue #261). Keyed on
  // primitives so this stays cheap and never triggers the scene-build effect.
  const selectedClampId = selection.selectedNode?.type === 'clamp' ? selection.selectedNode.clampId : null
  const selectedTabId = selection.selectedNode?.type === 'tab' ? selection.selectedNode.tabId : null
  const applyFixtureHighlights = useCallback(() => {
    const collidingClampIdSet = new Set(collidingClampIds)
    for (const [id, mesh] of clampMeshesRef.current) {
      applyClampHighlight(mesh, id === selectedClampId, collidingClampIdSet.has(id), threePalette)
    }
    for (const [id, mesh] of tabMeshesRef.current) {
      applyTabHighlight(mesh, id === selectedTabId, threePalette)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- threePalette changes only on theme toggle; adding it would force fixture rebuilds
  }, [collidingClampIds, selectedClampId, selectedTabId])

  // Mirror the latest highlighter into a ref so the async scene-build callback can
  // apply the CURRENT selection/collision to freshly-built fixtures without listing
  // it as a dependency (which would rebuild the model on every selection change).
  const applyFixtureHighlightsRef = useRef(applyFixtureHighlights)
  useEffect(() => {
    applyFixtureHighlightsRef.current = applyFixtureHighlights
  }, [applyFixtureHighlights])

  // Recolor fixtures whenever selection/collision changes — no model rebuild.
  useEffect(() => {
    applyFixtureHighlights()
  }, [applyFixtureHighlights])

  // Feature meshes follow the same in-place rule: a canned model (Turn,
  // Polygon) is drawn from its own mesh (issue #1112 F5), so selecting or
  // hovering its row tints that mesh instead of rebuilding the scene. The 2D
  // canvas reads the same two primitives, so both views highlight alike.
  const selectedFeatureIds = selection.selectedFeatureIds
  const hoveredFeatureId = selection.hoveredFeatureId
  const applyFeatureHighlightsToScene = useCallback(() => {
    applyFeatureHighlights(featureMeshesRef.current, { selectedFeatureIds, hoveredFeatureId }, threePalette)
  }, [selectedFeatureIds, hoveredFeatureId, threePalette])

  // Mirrored for the async scene-build callback, exactly as fixtures are: the
  // ref keeps the current selection off that effect's dependency list, so a
  // selection change can never rebuild the model.
  const applyFeatureHighlightsRef = useRef(applyFeatureHighlightsToScene)
  useEffect(() => {
    applyFeatureHighlightsRef.current = applyFeatureHighlightsToScene
  }, [applyFeatureHighlightsToScene])

  // Recolor the feature meshes whenever selection/hover changes — no rebuild.
  useEffect(() => {
    applyFeatureHighlightsToScene()
  }, [applyFeatureHighlightsToScene])

  useEffect(() => {
    const scene = sceneRef.current
    if (!scene) return

    let cancelled = false
    const buildRequestId = buildRequestRef.current + 1
    buildRequestRef.current = buildRequestId

    const timeout = window.setTimeout(() => {
      void (async () => {
        const nextSceneObjects = await buildScene(sceneProject, threePaletteRef.current)

        if (cancelled || buildRequestRef.current !== buildRequestId) {
          nextSceneObjects.stockMesh.geometry.dispose()
          nextSceneObjects.stockWireframe.geometry.dispose()
          disposeObjectMaterial(nextSceneObjects.stockMesh.material)
          disposeObjectMaterial(nextSceneObjects.stockWireframe.material)
          nextSceneObjects.modelMesh?.geometry.dispose()
          if (nextSceneObjects.modelMesh) {
            disposeObjectMaterial(nextSceneObjects.modelMesh.material)
          }
          for (const featureMesh of nextSceneObjects.featureMeshes.values()) {
            disposeObject3D(featureMesh)
          }
          for (const tabMesh of nextSceneObjects.tabMeshes.values()) {
            tabMesh.geometry.dispose()
            disposeObjectMaterial(tabMesh.material)
          }
          for (const clampMesh of nextSceneObjects.clampMeshes.values()) {
            clampMesh.geometry.dispose()
            disposeObjectMaterial(clampMesh.material)
          }
          for (const clearanceBox of nextSceneObjects.clampClearanceBoxes) {
            disposeObject3D(clearanceBox)
          }
          for (const line of nextSceneObjects.batchedLines) {
            disposeObject3D(line)
          }
          return
        }

        clearRenderedObjects(scene)
        setModelTriangles(
          nextSceneObjects.modelMesh
            ? nextSceneObjects.modelMesh.geometry.getAttribute('position').count / 3
            : null,
        )

        // Limit only model geometry to the isolated blank. The table,
        // fixtures, origin and safe transfers can extend above its surface.
        if (rendererRef.current) rendererRef.current.localClippingEnabled = bandClearance in sceneProject
        if (bandClearance in sceneProject) {
          const planes = [new THREE.Plane(new THREE.Vector3(0, 1, 0), 0),
            new THREE.Plane(new THREE.Vector3(0, -1, 0), sceneProject.stock.thickness)]
          const clip = (object: THREE.Object3D) => {
            if (!(object instanceof THREE.Mesh)) return
            const materials: THREE.Material[] = Array.isArray(object.material) ? object.material : [object.material]
            for (const material of materials) material.clippingPlanes = planes
          }
          nextSceneObjects.modelMesh?.traverse(clip)
          for (const feature of nextSceneObjects.featureMeshes.values()) feature.traverse(clip)
        }
        scene.add(nextSceneObjects.stockMesh)
        scene.add(nextSceneObjects.stockWireframe)
        objectsRef.current.push(nextSceneObjects.stockMesh, nextSceneObjects.stockWireframe)

        if (nextSceneObjects.modelMesh) {
          scene.add(nextSceneObjects.modelMesh)
          objectsRef.current.push(nextSceneObjects.modelMesh)
        }

        for (const featureMesh of nextSceneObjects.featureMeshes.values()) {
          scene.add(featureMesh)
          objectsRef.current.push(featureMesh)
        }

        for (const line of nextSceneObjects.batchedLines) {
          scene.add(line)
          objectsRef.current.push(line)
        }

        for (const tabMesh of nextSceneObjects.tabMeshes.values()) {
          scene.add(tabMesh)
          objectsRef.current.push(tabMesh)
        }

        for (const clampMesh of nextSceneObjects.clampMeshes.values()) {
          scene.add(clampMesh)
          objectsRef.current.push(clampMesh)
        }

        // The keep-out the collision test uses, not the clamp box. It carries no
        // selection state, so it is added and disposed but never recolored.
        for (const clearanceBox of nextSceneObjects.clampClearanceBoxes) {
          scene.add(clearanceBox)
          objectsRef.current.push(clearanceBox)
        }

        // Track the freshly-built fixtures and immediately tint them to the
        // current selection/collision — buildScene builds them unhighlighted,
        // and selection may not have changed since the last rebuild (issue #261).
        clampMeshesRef.current = nextSceneObjects.clampMeshes
        tabMeshesRef.current = nextSceneObjects.tabMeshes
        featureMeshesRef.current = nextSceneObjects.featureMeshes
        applyFixtureHighlightsRef.current()
        applyFeatureHighlightsRef.current()

          const controls = controlsRef.current
        if (controls) {
          // Construction geometry is absent from the 3D scene — keep it out of
          // the camera-fit bounds as well (issue #199), and keep unrolled
          // Around features out for the same reason (issue #395).
          const sceneFeatures = resolvedProjectFeatures(project).filter((feature) => feature.authoringFace !== 'around')
          const visibleFeatures = modelFeatures(sceneFeatures).filter((feature) => feature.visible)
          const visibleTabs = project.tabs.filter((tab) => tab.visible)
          const visibleClamps = project.clamps.filter((clamp) => clamp.visible)
          const profiles =
            visibleFeatures.length > 0 || visibleTabs.length > 0 || visibleClamps.length > 0
              ? [
                  ...visibleFeatures.flatMap((feature) => getFeatureGeometryProfiles(feature)),
                  ...visibleTabs.map((tab) => ({
                    start: { x: tab.x, y: tab.y },
                    segments: rectProfile(tab.x, tab.y, tab.w, tab.h).segments,
                  })),
                  ...visibleClamps.map((clamp) => ({
                    start: { x: clamp.x, y: clamp.y },
                    segments: rectProfile(clamp.x, clamp.y, clamp.w, clamp.h).segments,
                  })),
                ]
              : [project.stock.profile]
          const points = profiles.flatMap((profile) => [profile.start, ...profile.segments.map((segment) => segment.to)])

          const minX = Math.min(...points.map((point) => point.x))
          const maxX = Math.max(...points.map((point) => point.x))
          const minWorldZ = Math.min(...points.map((point) => point.y))
          const maxWorldZ = Math.max(...points.map((point) => point.y))
          const sceneMinX = originVisible ? Math.min(minX, project.origin.x) : minX
          const sceneMaxX = originVisible ? Math.max(maxX, project.origin.x) : maxX
          const sceneMinWorldZ = originVisible ? Math.min(minWorldZ, project.origin.y) : minWorldZ
          const sceneMaxWorldZ = originVisible ? Math.max(maxWorldZ, project.origin.y) : maxWorldZ
          const verticalValues =
            visibleFeatures.length > 0 || visibleTabs.length > 0 || visibleClamps.length > 0
              ? [
                  ...visibleFeatures.flatMap((feature) => {
                    const top = typeof feature.z_top === 'number' ? feature.z_top : 0
                    const bottom = typeof feature.z_bottom === 'number' ? feature.z_bottom : 0
                    return [top, bottom]
                  }),
                  ...visibleTabs.flatMap((tab) => [tab.z_top, tab.z_bottom]),
                  ...visibleClamps.flatMap((clamp) => [0, clamp.height]),
                ]
              : [
                0,
                project.stock.visible ? project.stock.thickness : 0,
              ]
          const minY = Math.min(...verticalValues, originVisible ? project.origin.z : Infinity)
          const maxY = Math.max(...verticalValues, originVisible ? project.origin.z : -Infinity)

          const centerX = sceneMinX + (sceneMaxX - sceneMinX) / 2
          const centerY = minY + (maxY - minY) / 2
          const centerZ = sceneMinWorldZ + (sceneMaxWorldZ - sceneMinWorldZ) / 2

          controls.setTarget(centerX, centerY, centerZ)
          rebuildGridHelpers()
          reportSceneBounds(controls, scene)

          if (fitPendingRef.current) {
            fitPendingRef.current = false
            const bounds = visibleBounds(objectsRef.current)
            if (bounds) {
              controls.fitToBounds(bounds, true)
            } else {
              controls.reset()
            }
          }
        }
      })()
    }, 150)

    return () => {
      cancelled = true
      window.clearTimeout(timeout)
    }
    // Keyed on geometry inputs only. Selection and collision no longer rebuild
    // the CSG model — separate effects recolor fixtures and feature meshes via
    // applyFixtureHighlights / applyFeatureHighlights (issues #261, #1112 F5).
    // Both ...Ref helpers are stable refs, so they are omitted.
  }, [clearRenderedObjects, disposeObjectMaterial, originVisible, project, rebuildGridHelpers, sceneProject])

  useEffect(() => {
    const scene = sceneRef.current
    if (!scene) {
      return
    }

    clearToolpathObjects(scene)

    const mount = mountRef.current
    const resolution = new THREE.Vector2(
      mount?.clientWidth || window.innerWidth,
      mount?.clientHeight || window.innerHeight,
    )
    // Every setup's passes, in stock space as generated: a Bottom pass comes
    // from under the stock. Another setup's are muted (issue #947). A wrapped
    // Around pass is drawn wrapped around the bar (issue #395).
    const muted = mutedToolpathOperationIds(projectRef.current)
    const stock = projectRef.current.stock
    // What the overlay really put on screen, published on the panel for the
    // 3D smoke (issue #395 review): the segment count and the lowest and
    // highest drawn point, so a missing overlay cannot pass the spec.
    const stats: ToolpathOverlayStats = { segments: 0, minZ: null, maxZ: null }
    const mergeStats = (next: ToolpathOverlayStats): void => {
      stats.segments += next.segments
      if (next.minZ !== null) stats.minZ = stats.minZ === null ? next.minZ : Math.min(stats.minZ, next.minZ)
      if (next.maxZ !== null) stats.maxZ = stats.maxZ === null ? next.maxZ : Math.max(stats.maxZ, next.maxZ)
    }
    const nextObjects = toolpaths.flatMap((toolpath) => {
      if (toolpath.moves.length === 0) {
        return []
      }
      const emphasized = toolpath.operationId === selectedOperationId
      const isMuted = muted.has(toolpath.operationId)
      // A wrapped Around toolpath is drawn wrapped around the bar (issue
      // #395); every other toolpath is drawn from its own moves unchanged.
      const display = stockSpaceToolpath(toolpath, stock)
      // The split, the level filter and the retract split all run on the
      // generated moves — whose Z is the machining level — and the surviving
      // moves are drawn in stock space (issue #395 review). `stockSpaceToolpath`
      // caches the subdivision, and the buckets are cached per level, so a
      // rebuild redoes neither.
      const buckets = displayToolpathLayerBuckets(toolpath, stock, emphasized ? toolpathLevel : null)
      // Colour rungs derive from the toolpath's own operation slot feed so the
      // thresholds match the scales that operation emitted (issue #498 S5).
      const slotFeedPercent = pocketSlotFeedPercent(projectRef.current.operations.find((op) => op.id === toolpath.operationId))
      // Plasma kerf band and pierce markers for a `plasma_profile` operation,
      // drawn BEFORE that toolpath's lines so the centre line stays on top
      // (issue #961). A non-plasma toolpath gets none and draws as before.
      const kerfWidth = plasmaKerfWidth(projectRef.current, toolpath.operationId)
      const kerfObjects = kerfWidth === null
        ? []
        : buildPlasmaKerfObjects(plasmaKerfGeometry(toolpath), {
            width: kerfWidth,
            topZ: projectRef.current.stock.thickness,
            cutColor: threePalette.toolpathCut,
            leadColor: threePalette.toolpathPlunge,
            emphasized,
            muted: isMuted,
            showContour: toolpathVisibility.cuts,
            showLeads: toolpathVisibility.leadIns,
            showPierces: toolpathVisibility.plunges,
          })
      const overlay = buildToolpathOverlay(
        toolpath,
        display,
        buckets,
        emphasized,
        toolpathVisibility,
        threePalette,
        resolution,
        slotFeedPercent === null ? 1 : slotFeedPercent / 100,
        toolpathLevel,
        isMuted,
      )
      mergeStats(overlay.stats)
      return [...kerfObjects, ...overlay.objects]
    })
    setToolpathStats((current) => (
      current.segments === stats.segments && current.minZ === stats.minZ && current.maxZ === stats.maxZ
        ? current
        : stats
    ))
    if (nextObjects.length === 0) {
      return
    }
    for (const object of nextObjects) {
      scene.add(object)
    }
    toolpathObjectsRef.current = nextObjects
    reportSceneBounds(controlsRef.current, scene)

    return () => {
      clearToolpathObjects(scene)
    }
  // threePalette is stable per theme; adding it would recreate the overlay on a
  // theme toggle. mutedKey stands in for the muted set read through projectRef:
  // a face switch changes it without changing toolpaths (issue #947).
  // eslint-disable-next-line react-hooks/exhaustive-deps -- see above
  }, [clearToolpathObjects, selectedOperationId, toolpaths, toolpathVisibility, toolpathLevel, mutedKey])

  useEffect(() => {
    const scene = sceneRef.current
    if (!scene) {
      return
    }

    clearOriginObject(scene)
    if (!originVisible) {
      return
    }

    const stockBounds = getStockBounds(project.stock)
    const stockWidth = stockBounds.maxX - stockBounds.minX
    const stockHeight = stockBounds.maxY - stockBounds.minY
    const axisSize = Math.max(Math.max(stockWidth, stockHeight, project.stock.thickness) * 0.05, 0.05)
    const origin = layer && !isolated ? { ...project.origin, ...layer.origin } : sceneProject.origin
    const triad = buildOriginTriad(origin, axisSize, threePalette)
    scene.add(triad)
    originObjectRef.current = triad
    reportSceneBounds(controlsRef.current, scene)

    return () => {
      clearOriginObject(scene)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- threePalette is stable per theme; adding would rebuild triad on theme toggle
  }, [clearOriginObject, originVisible, project.origin, project.stock, layer, isolated, sceneProject.origin])
// Reset to the default isometric view when a new project is created/loaded.
// The scene is rebuilt asynchronously, so the fit is left to that build: a
// timer here fired first and framed the previous project's objects, leaving a
// sheet-sized project zoomed in at the old project's distance (#967).
useEffect(() => {
  if (projectKey === 0) return
  fitPendingRef.current = true
}, [projectKey])

useImperativeHandle(ref, () => ({
  zoomToModel,
}), [zoomToModel])

  const zoomBoxStyle = zoomWindowBox
    ? {
        left: Math.min(zoomWindowBox.startX, zoomWindowBox.currentX),
        top: Math.min(zoomWindowBox.startY, zoomWindowBox.currentY),
        width: Math.abs(zoomWindowBox.currentX - zoomWindowBox.startX),
        height: Math.abs(zoomWindowBox.currentY - zoomWindowBox.startY),
      }
    : null

  // The feed-colour toggle's auto default: on when the selected operation is
  // an engagement-mode pocket, off otherwise (issue #498 S4). The legend
  // describes only the selected operation's toolpath — one ladder, no union
  // across operations, so duplicate labels and non-monotonic ramps are
  // unreachable (issue #622). The per-toolpath scan is cached by toolpath
  // identity, so no move scan runs on this render path.
  const selectedToolpathForLegend = toolpaths.find((toolpath) => toolpath.operationId === selectedOperationId) ?? null
  const feedColoursDefault = selectedToolpathForLegend !== null && toolpathHasEngagementTelemetry(selectedToolpathForLegend)
  const feedColourLegendSteps = selectedToolpathForLegend !== null
    ? getFeedColourLegendSteps(selectedToolpathForLegend, (() => {
        const percent = pocketSlotFeedPercent(project.operations.find((op) => op.id === selectedOperationId))
        return percent === null ? 1 : percent / 100
      })())
    : []

  return (
    <div
      className="viewport-3d"
      style={{ width: '100%', height: '100%', position: 'relative' }}
      // Read by the Around 3D smoke (issue #395 review): what the overlay drew,
      // without sampling WebGL pixels. Same naming as `data-simulation-*`.
      data-toolpath-segments={toolpathStats.segments}
      data-toolpath-min-z={toolpathStats.minZ === null ? undefined : toolpathStats.minZ.toFixed(3)}
      data-toolpath-max-z={toolpathStats.maxZ === null ? undefined : toolpathStats.maxZ.toFixed(3)}
      // The model mesh's triangle count, absent when there is no model (issue
      // #395 review of the Around model).
      data-model-triangles={modelTriangles === null ? undefined : modelTriangles}
      data-model-placement-preview={layFlat.previewProject ? 'true' : undefined}
    >
      {(project.bands || editingLayers) && <BandPlanes key={projectKey} isolated={isolated} setIsolated={v => setIsolatedKey(v ? projectKey : null)} active={isActive} cameraRef={cameraRef} sceneRef={sceneRef} />}
      <div ref={mountRef} style={{ width: '100%', height: '100%' }} />
      {layFlat.panel}
      {placement?.mode === 'rotate' && onModelPoseClose && (
        <ModelRotateTool request={placement} containerRef={mountRef} cameraRef={cameraRef}
          featureMeshes={featureMeshesRef} onClose={onModelPoseClose} />
      )}
      {placement?.mode === 'lift' && onModelPoseClose && (
        <ModelLiftTool request={placement} containerRef={mountRef} cameraRef={cameraRef} sceneRef={sceneRef}
          axisColor={threePalette.originAxisZ} featureMeshes={featureMeshesRef} onClose={onModelPoseClose} back={modelPlacementBack} />
      )}
      <WebglStatusOverlay status={webglStatus} view="view3d" />
      {zoomWindowActive && (
        <div
          className="viewport-zoom-select-overlay"
          onPointerDown={(event) => {
            event.preventDefault()
            const bounds = event.currentTarget.getBoundingClientRect()
            const x = event.clientX - bounds.left
            const y = event.clientY - bounds.top
            const nextBox = { startX: x, startY: y, currentX: x, currentY: y }
            zoomWindowBoxRef.current = nextBox
            setZoomWindowBox(nextBox)
          }}
          onPointerMove={(event) => {
            const bounds = event.currentTarget.getBoundingClientRect()
            const nextX = event.clientX - bounds.left
            const nextY = event.clientY - bounds.top
            setZoomWindowBox((current) => {
              if (!current) {
                return current
              }
              const nextBox = {
                ...current,
                currentX: nextX,
                currentY: nextY,
              }
              zoomWindowBoxRef.current = nextBox
              return nextBox
            })
          }}
          onPointerUp={() => {
            const nextBox = zoomWindowBoxRef.current
            if (nextBox) {
              controlsRef.current?.fitToScreenRect(nextBox.startX, nextBox.startY, nextBox.currentX, nextBox.currentY)
            }
            zoomWindowBoxRef.current = null
            setZoomWindowBox(null)
            onZoomWindowComplete?.()
          }}
          onPointerLeave={() => {
            if (!zoomWindowBoxRef.current) {
              return
            }
            zoomWindowBoxRef.current = null
            setZoomWindowBox(null)
          }}
        >
          {zoomBoxStyle && <div className="viewport-zoom-select-box" style={zoomBoxStyle} />}
        </div>
      )}
      <div className="viewport-3d__toolbar">
        {toolpaths.length > 0 && (
          <ToolpathVisibilityPanel
            visibility={toolpathVisibility}
            onChange={onToolpathVisibilityChange}
            expanded={toolpathPanelExpanded}
            onExpandedChange={onToolpathPanelExpandedChange}
            feedColoursDefault={feedColoursDefault}
            legendSteps={feedColourLegendSteps}
            levelValues={toolpathLevelValues}
            selectedLevel={toolpathLevel}
            onLevelChange={onToolpathLevelChange}
            units={project.meta.units}
          />
        )}
        <div className="viewport-presets">
          <LightButton />
          <ViewPresetMenu
            activePreset={activePreset}
            onSelect={(preset) => controlsRef.current?.setPreset(preset)}
            onFit={() => zoomToModel()}
            onReset={() => {
              controlsRef.current?.reset()
              zoomToModel()
            }}
          />
        </div>
      </div>
    </div>
  )
})
