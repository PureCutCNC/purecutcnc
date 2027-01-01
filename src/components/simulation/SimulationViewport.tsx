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

import type { BowlTrayGeometry } from '../../bowlTrayGeometry'
import type { TaperedBallProfile } from '../../taperedBallGeometry'
import type { ToolpathWarning } from '../../engine/toolpaths/warningCodes'
import { toolpathWarningText } from '../../i18n/warningText'
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { buildClampMesh, buildOriginTriad } from '../../engine/csg'
import { updateHeightfieldTexture, uploadHeightfieldRegion } from '../../engine/simulation/gpuMesh'
import type { OutlineCorners } from '../../engine/simulation/outlineCorners'
import type { ReliefShade } from '../../engine/simulation/reliefShade'
import type { WinnerShading } from '../../engine/simulation/winnerShading'
import { buildSimulationStockScene } from '../../engine/simulation/simulationScene'
import type { SimulationMode } from '../../app/simulationCompute'
import type { SimulationBar } from '../../app/simulationSetup'
import type { AroundFrame } from '../../engine/aroundFrame'
import { barReadout, createBarTurnGroup, aroundFrameKey, simulationBarAngle, simulationToolPoint, turnSimulationBar } from './aroundView'
import { PlaybackController } from '../../engine/simulation/playback'
import { buildToolMesh, disposeToolMesh } from '../../engine/simulation/toolMesh'
import { attachWebglContextGuard } from '../viewport3d/webglContextGuard'
import { createViewportRenderer, type WebglStatus } from '../viewport3d/webglRenderer'
import { WebglStatusOverlay } from '../viewport3d/WebglStatusOverlay'
import { createOrbitControls, type OrbitControls } from '../viewport3d/orbitControls'
import type { ViewPreset } from '../viewport3d/viewPresets'
import { ViewPresetMenu } from '../viewport3d/ViewPresetMenu'
import type { PlaybackPose } from '../../engine/simulation/playback'
import type { FlatRoundBarDescriptor, SimulationGrid, SimulationResult } from '../../engine/simulation'
import type { ToolpathMove } from '../../engine/toolpaths/types'
import { effectiveFeed } from '../../engine/toolpaths/feed'
import { isSquareStock } from '../../types/barStock'
import type { Clamp, MachineOrigin, Operation, Stock, ToolType } from '../../types/project'
import type { Units } from '../../utils/units'
import { useTheme } from '../../theme/themeContext'
import { useI18n } from '../../i18n/i18nContext'
import { PlaybackSpeedButton } from './PlaybackSpeedButton'
import { SimulationSetupInfo } from './SimulationSetupInfo'
import type { VerifyModel } from '../../app/verify/useVerifyModel'
import { activeVerifyCellCodes, type VerifyFinding } from '../../app/verify/verifyRun'
import { createCellTintTexture, writeCellTint } from '../../engine/simulation/cellTint'
import { VerifyPanel } from './VerifyPanel'
import { createSceneLightRig } from '../../engine/sceneLighting'
import { Icon } from '../Icon'
import { LightButton } from '../viewport3d/LightControl'
import { useLightExposure } from '../viewport3d/lightExposure'
import { useLocalStorageState } from '../../hooks/useLocalStorageState'
import { createSharpView, type SharpView } from './sharpView'
import { useVerifySceneObjects, verifyFindingBox, verifyKindColours, verifyTintColours } from './verifyScene'

const EMPTY_PLAYBACK_POSE: PlaybackPose = { x: 0, y: 0, z: 0, moveKind: null, feedScale: undefined }

export interface SimulationPlaybackInput {
  /**
   * Starting stock state (prior operations already applied). A thunk so the
   * heightfield replay of prior operations runs when the user actually starts
   * playback — not eagerly on every project change while the tab is open. The
   * provider caches the result until its inputs change.
   */
  getBaseGrid: () => SimulationGrid
  moves: ToolpathMove[]
  toolType: ToolType
  toolRadius: number
  vBitAngle: number | null
  bowlTray?: BowlTrayGeometry
  taperedBall?: TaperedBallProfile
  /** Flute / cutting portion length in project units. */
  toolCutLength?: number
  /** Shank length above the flutes in project units. */
  toolShankLength?: number
  /** Max length of any single internal sub-move. Long sources get split. */
  maxSegmentLength?: number
  /** Project units for UI labels ('mm' or 'in'). */
  units?: 'mm' | 'in'
  /**
   * Operation feed rate converted to project-units-per-second. When provided, this
   * becomes the "1×" baseline for the playback speed multiplier so the user can
   * scrub faster/slower relative to the real cutting feed. Omit (or pass 0) to
   * fall back to the generic per-unit default.
   */
  feedPerSecond?: number
  /** Operation plunge feed in project-units-per-second, for the live feed readout
   *  during plunge moves. Omit when unavailable. */
  plungeFeedPerSecond?: number
}

/**
 * The setup the simulation is showing (issue #1112 F3): always the one the
 * workspace face is on, because the header face control is the one place a
 * face is chosen. Flat milling retains earlier work on the physical blank.
 */
export interface SimulationSetupView {
  /** The setup the heightfield runs in. */
  id: string
  name: string
  /** True when the project has more than one setup: the fresh-stock note applies. */
  freshStockNote: boolean
  combined?: boolean
}

interface SimulationViewportProps {
  operation: Operation | null
  simulation: SimulationResult | null
  detailCells: number
  onDetailCellsChange: (cells: number) => void
  mode: SimulationMode
  onModeChange: (mode: SimulationMode) => void
  operationCount: number
  clamps: Clamp[]
  selectedClampId: string | null
  collidingClampIds: string[]
  origin: MachineOrigin
  /** The project's real units, used for unit-aware minimum render heights.
   *  Deliberately not derived from `playbackInput`, which is absent until an
   *  operation is simulated and would fall back to mm for an inch project. */
  units: Units
  /**
   * The stock a flat setup draws. A round bar draws its chuck and tailstock
   * round too; a block draws those same bands as flat boxes. An Around setup
   * draws the real bar instead, through `bar.stock` (issue #395).
   */
  stock: Stock
  bar?: SimulationBar
  /**
   * The flat (Top/Bottom) setup's round-bar profile (issue #1049). The
   * heightfield carries the machinable upper half only; this descriptor builds
   * the static lower half the cutter cannot reach, so the bar is not read as a
   * block with vertical sides. Absent for a block, a square blank and an
   * Around setup.
   */
  flatRoundBar?: FlatRoundBarDescriptor
  stockColor?: string
  stockHasProfile?: boolean
  zoomWindowActive?: boolean
  onZoomWindowComplete?: () => void
  playbackInput: SimulationPlaybackInput | null
  /**
   * The setup being simulated and, when the project has another one, that its
   * fresh stock is explained behind the toolbar's info button (issue #1112 F3).
   */
  setup?: SimulationSetupView
  /** True while a new simulation result is being computed (e.g. detail slider change). */
  isComputing?: boolean
  chainWarning?: ToolpathWarning | null
  /** True while the simulation tab is the active centre tab. When false the
   *  render loop skips drawing so switching to another tab isn't held up
   *  waiting for the next heavy GPU frame. */
  isActive?: boolean
  /** Incremented each time the project changes so the viewport can reset its camera. */
  projectKey?: number
  /**
   * The Verify mode (issue #1269). While it is active the toolbar's Verify
   * button is on, playback is off, the panel lists the run, and a run's
   * cumulative stock replaces the simulation, coloured by class.
   */
  verify?: VerifyModel
}

export interface SimulationViewportHandle {
  zoomToModel: () => void
}

const SIMULATION_DETAIL_MIN = 240

/**
 * Refresh the wall-outline corner textures (issue #973) and the winner-move
 * textures (issue #1209) that went stale since the last draw. Runs ahead of
 * every `renderer.render`, so a draw never reads data older than the heights
 * it shows.
 */
function updateSimulationOutlines(
  renderer: THREE.WebGLRenderer,
  ...outlines: Array<{ current: Pick<OutlineCorners | ReliefShade | WinnerShading, 'update'> | null }>
): void {
  for (const outline of outlines) outline.current?.update(renderer)
}
const SIMULATION_DETAIL_MAX = 1500
const SIMULATION_DETAIL_STEP = 40

/**
 * Playback speed is a multiplier of the operation's feed rate ("1×" means "play at
 * the real cutting feed"). The UI renders a log-scaled slider so the low end (where
 * small changes matter visually) gets as much travel as the high end. When the op
 * doesn't expose a feed rate we fall back to a generic per-unit default.
 */
const PLAYBACK_MULTIPLIER_MIN = 1
// Above ~30× the per-frame Step cap and the browser's RAF cadence both saturate,
// so further increases stop translating into faster playback. Cap at 32× to keep
// the slider's range meaningful end-to-end.
const PLAYBACK_MULTIPLIER_MAX = 32
const PLAYBACK_DEFAULT_MULTIPLIER = 2
const PLAYBACK_SLIDER_STEPS = 100
const PLAYBACK_FALLBACK_FEED_MM = 50
const PLAYBACK_FALLBACK_FEED_IN = 2

/**
 * Map a linear slider position (0..STEPS) to a multiplier using a log scale so the
 * low end feels precise even when the top end reaches into the hundreds.
 */
function sliderPositionToMultiplier(position: number): number {
  const t = Math.max(0, Math.min(1, position / PLAYBACK_SLIDER_STEPS))
  const log = Math.log(PLAYBACK_MULTIPLIER_MIN) + t * (Math.log(PLAYBACK_MULTIPLIER_MAX) - Math.log(PLAYBACK_MULTIPLIER_MIN))
  return Math.exp(log)
}

function multiplierToSliderPosition(multiplier: number): number {
  const clamped = Math.max(PLAYBACK_MULTIPLIER_MIN, Math.min(PLAYBACK_MULTIPLIER_MAX, multiplier))
  const t = (Math.log(clamped) - Math.log(PLAYBACK_MULTIPLIER_MIN))
    / (Math.log(PLAYBACK_MULTIPLIER_MAX) - Math.log(PLAYBACK_MULTIPLIER_MIN))
  return Math.round(t * PLAYBACK_SLIDER_STEPS)
}

/** Always one decimal, so the label keeps its width while the slider moves (issue #1441). */
function formatMultiplierLabel(multiplier: number): string {
  return `${multiplier.toFixed(1)}×`
}

/**
 * Max distance the tool can advance in a single animation frame, expressed in project
 * units. Chunks are applied via partial-move cuts, so one step can span many small moves
 * or just a slice of a larger one — per your request, we throttle by distance, not count.
 */
const PLAYBACK_STEP_SIZES_MM = [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]
const PLAYBACK_STEP_SIZES_IN = [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5]
// 0.1 in ≈ 2.5 mm — same visual cadence in either unit system.
const PLAYBACK_DEFAULT_STEP_MM = 2.5
const PLAYBACK_DEFAULT_STEP_IN = 0.1

function disposeSceneObject(object: THREE.Object3D): void {
  const geometries = new Set<THREE.BufferGeometry>()
  const materials = new Set<THREE.Material>()

  object.traverse((entry) => {
    if (entry instanceof THREE.Mesh || entry instanceof THREE.Line) {
      geometries.add(entry.geometry)
      const material = entry.material
      if (Array.isArray(material)) {
        material.forEach((item) => materials.add(item))
      } else {
        materials.add(material)
      }
    }
  })

  geometries.forEach((geometry) => geometry.dispose())
  materials.forEach((material) => material.dispose())
}

/**
 * The removal evidence of a live heightfield grid. A round or flat grid starts
 * uniformly at `stockTopZ`; a square blank carries the per-cell `initialTopZ`
 * baseline. These are the shared statistics the playback evidence attributes
 * read, so a square playback reports removal against its true cross section
 * exactly as the static result does.
 */
interface PlaybackGridStats {
  removedCells: number
  minTopZ: number
}

function playbackGridStats(grid: SimulationGrid): PlaybackGridStats {
  const baseline = grid.initialTopZ
  let removedCells = 0
  let minTopZ = grid.stockTopZ
  for (let index = 0; index < grid.topZ.length; index += 1) {
    const z = grid.topZ[index]
    const start = baseline ? baseline[index] : grid.stockTopZ
    if (z < start - 1e-9) removedCells += 1
    if (z < minTopZ) minTopZ = z
  }
  return { removedCells, minTopZ }
}

function formatCoord(value: number, units: 'mm' | 'in'): string {
  if (!Number.isFinite(value)) return '\u2014'
  if (units === 'in') {
    return value.toFixed(3)
  }
  return value.toFixed(2)
}

function formatSpeedLabel(perSecond: number, units: 'mm' | 'in'): string {
  // Internally the sim advances by distance-per-second (it's what RAF multiplies
  // by dt), but CNC operators think in feed-per-minute — so display units/min to
  // match how the operation's feed was authored. Multiply back up by 60.
  const perMinute = perSecond * 60
  // Inches read nicer with a couple of decimals, mm can stay whole for normal feeds.
  const digits = units === 'in' ? 1 : 0
  const rounded = Number(perMinute.toFixed(digits))
  return `${rounded} ${units}/min`
}

/**
 * The real cutting feed of the current move (project-units-per-second), used for
 * the live feed readout. Unlike playback speed this ignores the speed multiplier
 * — it reports the authored feed so the reduced slot feed is visible on slotting
 * cuts. Returns null for rapids (no feed) and when the feed isn't known.
 */
function currentFeedPerSecond(
  pose: PlaybackPose,
  feedPerSecond: number | undefined,
  plungeFeedPerSecond: number | undefined,
): number | null {
  if (!pose.moveKind || pose.moveKind === 'rapid') return null
  const cutFps = feedPerSecond && feedPerSecond > 0 ? feedPerSecond : 0
  const plungeFps = plungeFeedPerSecond && plungeFeedPerSecond > 0 ? plungeFeedPerSecond : 0
  const feed = effectiveFeed(pose.moveKind, pose.feedScale, cutFps, plungeFps)
  return feed > 0 ? feed : null
}

export const SimulationViewport = forwardRef<SimulationViewportHandle, SimulationViewportProps>(function SimulationViewport({
  operation,
  simulation,
  detailCells,
  onDetailCellsChange,
  mode,
  onModeChange,
  clamps,
  selectedClampId,
  collidingClampIds,
  origin,
  units,
  stock,
  bar,
  flatRoundBar,
  stockColor,
  zoomWindowActive = false,
  onZoomWindowComplete,
  playbackInput,
  setup,
  isComputing = false,
  chainWarning,
  isActive = true,
  projectKey,
  verify,
}, ref) {
  const { palette } = useTheme()
  const { t } = useI18n()
  const threePalette = palette.three
  const initialThreePaletteRef = useRef(threePalette)
  // An Around setup draws the bar, and only the bar (issue #395 G3): there is
  // no second flat view, so `bar` being present always means the bar view.
  const wrappedFrame = bar?.frame
  // The Verify mode's stock (issue #1269): a run's flat cumulative grid. An
  // Around setup keeps its wrapped simulation; a flat grid is never wrapped.
  const verifyActive = verify?.active === true
  const verifyResult = verifyActive ? verify.result : null
  const verifyDisplay = verifyResult && !wrappedFrame ? verifyResult.display : null
  const verifyTintRef = useRef<THREE.DataTexture | null>(null)
  const [verifyFinding, setVerifyFinding] = useState<VerifyFinding | null>(null)
  // The frame's values, not its identity, key the viewport's Around effects.
  // `bar` and its `frame` are new objects on every recompute of the setup
  // input (selecting another operation, any project edit), which must not
  // tear the turn group down or re-frame the camera. The bar's shape and
  // thickness are part of the key (#1016 C2-R2V): a square blank and the round
  // bar of the same box share the nominal frame numbers but not their starting
  // cross section or radial envelope, and a side change must replace the
  // preview.
  const frameKey = aroundFrameKey(wrappedFrame, bar?.stock)
  const simulationView = bar ? 'bar' : 'flat'
  const viewOrigin = bar ? bar.origin : origin
  // Latest values for callbacks and effects that must not re-run on identity.
  const wrappedFrameRef = useRef<AroundFrame | undefined>(undefined)
  wrappedFrameRef.current = wrappedFrame
  const barRef = useRef<SimulationBar | undefined>(undefined)
  barRef.current = bar
  // The flat round-bar descriptor is rebuilt with the setup input too, so its
  // values — not its identity — key the renderer effects, exactly as
  // `frameKey` does for the Around frame. A block, a square blank and an Around
  // setup have none: the key stays empty and their scenes are unchanged.
  const flatRoundBarKey = flatRoundBar
    ? `${flatRoundBar.axis}:${flatRoundBar.pivot}:${flatRoundBar.radius}:${flatRoundBar.centre}:${flatRoundBar.length}`
    : ''
  const flatRoundBarRef = useRef<FlatRoundBarDescriptor | undefined>(undefined)
  flatRoundBarRef.current = flatRoundBar
  // A square blank's side, so the wrapped bar view can clamp its own surface
  // onto the blank and never draw outside it (issue #1112 rt3-b). The blank's
  // side is the stock's thickness, the same number that seeds the grid, and it
  // is read from the real bar rather than from a grid value because the bar is
  // what the view draws. A block, a round bar and a flat setup have none.
  const squareBlankSide = bar && isSquareStock(bar.stock) ? bar.stock.thickness : undefined
  const squareBlankSideRef = useRef<number | undefined>(undefined)
  squareBlankSideRef.current = squareBlankSide
  const barTurnRef = useRef<ReturnType<typeof createBarTurnGroup> | null>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const presetsRef = useRef<HTMLDivElement>(null)
  const [activePreset, setActivePreset] = useState<ViewPreset | null>('iso')
  const playbackUnits = playbackInput?.units ?? 'mm'
  const fallbackFeed = playbackUnits === 'in' ? PLAYBACK_FALLBACK_FEED_IN : PLAYBACK_FALLBACK_FEED_MM
  // Anchor the playback speed multiplier to the operation's feed (units/sec). If the
  // operation has no feed defined, anchor to a sensible per-unit fallback so the UI
  // still behaves like "1× = a reasonable starting pace".
  const baseSpeed = playbackInput?.feedPerSecond && playbackInput.feedPerSecond > 0
    ? playbackInput.feedPerSecond
    : fallbackFeed
  const stepSizes = playbackUnits === 'in' ? PLAYBACK_STEP_SIZES_IN : PLAYBACK_STEP_SIZES_MM
  const defaultStep = playbackUnits === 'in' ? PLAYBACK_DEFAULT_STEP_IN : PLAYBACK_DEFAULT_STEP_MM

  const [playbackEnabled, setPlaybackEnabled] = useState(false)
  const [isPlaying, setIsPlaying] = useState(false)
  // True between "Play tool" click and the moment the playback meshes finish
  // building. Drives the spinner so the user has visual feedback while the
  // heavy heightfield + shader-driven boundary mesh is allocated.
  const [isPlaybackBuilding, setIsPlaybackBuilding] = useState(false)
  const [isPlaybackReady, setIsPlaybackReady] = useState(false)
  // What is actually mounted in the scene, as a shared evidence seam for the
  // browser smoke tests: every bar shape draws the same heightfield surface and
  // instanced boundary, so a shape that skipped them would leave this unset.
  const [staticSurfaceMounted, setStaticSurfaceMounted] = useState(false)
  const [playbackSurfaceMounted, setPlaybackSurfaceMounted] = useState(false)
  // The lower half is evidence too: it is mounted only when the shared scene
  // builder returned one, not from the descriptor prop alone (issue #1049).
  const [staticLowerHalfMounted, setStaticLowerHalfMounted] = useState(false)
  const [playbackLowerHalfMounted, setPlaybackLowerHalfMounted] = useState(false)
  // The playback controller's own removal statistics, measured against the base
  // grid's baseline. At progress 0 this is the prior operation's material, not
  // virgin stock, which is what the square playback smoke test pins.
  const [playbackStats, setPlaybackStats] = useState<PlaybackGridStats | null>(null)
  // Shared with the 3D preview (see WebglStatus). On context loss this view
  // also pauses playback until the browser restores the context.
  const [webglStatus, setWebglStatus] = useState<WebglStatus>('ok')
  // Mirror isActive into a ref so the render loop (raw RAF, not React-driven)
  // can read it without re-binding the closure each prop change.
  const isActiveRef = useRef(isActive)
  // Render-on-demand: the RAF loop only draws when something changed (scene
  // mutation, texture upload, tool pose, resize) or playback is running.
  // Camera interaction renders imperatively via the orbit controls' onChange.
  // Without this the viewport re-rendered a potentially multi-million-vertex
  // scene at 60 fps while completely idle.
  const needsRenderRef = useRef(true)
  // A Light slider change (issue #1331) moves the shared rig; draws are on demand.
  const [lightExposure] = useLightExposure()
  useEffect(() => {
    needsRenderRef.current = true
  }, [lightExposure])
  useEffect(() => {
    isActiveRef.current = isActive
    // When becoming active again, kick a render so the scene is current
    // immediately instead of after the next animate() tick fires (which can
    // be up to ~16 ms away and reads stale buffers on the first paint).
    if (isActive) {
      needsRenderRef.current = true
      const renderer = rendererRef.current
      const scene = sceneRef.current
      const camera = cameraRef.current
      if (renderer && scene && camera) {
        updateSimulationOutlines(renderer, staticOutlineRef, playbackOutlineRef, staticReliefRef, playbackReliefRef, staticWinnersRef, playbackWinnersRef)
        renderer.render(scene, camera)
      }
    }
  }, [isActive])
  const [playbackMultiplier, setPlaybackMultiplier] = useState<number>(PLAYBACK_DEFAULT_MULTIPLIER)
  const [playbackMaxStep, setPlaybackMaxStep] = useState(defaultStep)
  const [playbackProgress, setPlaybackProgress] = useState(0)
  // Latest progress fraction — written every RAF frame, flushed to React state at ~10 Hz
  // so heavy ticks don't trigger a cascading setState loop (max-update-depth) under
  // concurrent rendering.
  const latestProgressRef = useRef(0)
  // Latest pose from the playback controller — written every RAF frame.
  const latestPoseRef = useRef<PlaybackPose>(EMPTY_PLAYBACK_POSE)
  // Throttled state for the UI readout — updated at ~10 Hz to avoid re-render churn.
  const [displayPose, setDisplayPose] = useState<PlaybackPose>(EMPTY_PLAYBACK_POSE)
  const playbackControllerRef = useRef<PlaybackController | null>(null)
  const toolMeshRef = useRef<THREE.Group | null>(null)
  // The complete stock scenes both views mount. Holding the group (not just
  // its pieces) is what lets one disposal remove surface, walls and lower half
  // together (issue #1049).
  const staticSceneGroupRef = useRef<THREE.Group | null>(null)
  const playbackSceneGroupRef = useRef<THREE.Group | null>(null)
  const playbackMaterialMeshRef = useRef<THREE.Object3D | null>(null)
  const playbackBoundaryMeshRef = useRef<THREE.Object3D | null>(null)
  const playbackHeightfieldTextureRef = useRef<THREE.DataTexture | null>(null)
  // The wall-outline corner passes of the static and playback scenes (issue
  // #973): refreshed before a draw whenever their heightfield changed.
  const staticOutlineRef = useRef<OutlineCorners | null>(null)
  const playbackOutlineRef = useRef<OutlineCorners | null>(null)
  // The hollows and rims of the same two scenes (issue #1600).
  const staticReliefRef = useRef<ReliefShade | null>(null)
  const playbackReliefRef = useRef<ReliefShade | null>(null)
  // The winner-move shading data of the same two scenes (issue #1209).
  const staticWinnersRef = useRef<WinnerShading | null>(null)
  const playbackWinnersRef = useRef<WinnerShading | null>(null)
  // Boundary mesh color is fixed at build time — the shader-driven mesh stays
  // alive for the duration of playback and only the heightfield texture updates.
  const boundaryMeshRef = useRef<THREE.Object3D | null>(null)
  // The static lower half of a flat round bar (issue #1049). Fixed geometry:
  // built with the grid, disposed with it, never touched while cutting.
  const flatRoundBarLowerHalfRef = useRef<THREE.Object3D | null>(null)
  const playbackFlatRoundBarLowerHalfRef = useRef<THREE.Object3D | null>(null)
  const playbackFrameRef = useRef<number>(0)
  const playbackLastTimeRef = useRef<number>(0)
  // Scrub coalescing: latest requested slider fraction + the RAF that applies it.
  const pendingSeekFractionRef = useRef<number | null>(null)
  const seekFrameRef = useRef<number>(0)
  const isPlayingRef = useRef(false)
  const playbackSpeedRef = useRef(baseSpeed * PLAYBACK_DEFAULT_MULTIPLIER)
  const playbackMaxStepRef = useRef(playbackMaxStep)
  useEffect(() => {
    isPlayingRef.current = isPlaying
  }, [isPlaying])
  useEffect(() => {
    // The RAF tick reads speed from a ref so it stays current without restarting
    // the loop. Recompute on every baseSpeed or multiplier change.
    playbackSpeedRef.current = baseSpeed * playbackMultiplier
  }, [baseSpeed, playbackMultiplier])
  useEffect(() => {
    playbackMaxStepRef.current = playbackMaxStep
  }, [playbackMaxStep])
  // Reset the step default if the project units change under us — but leave the
  // multiplier alone so the user's chosen pace is preserved across operations.
  useEffect(() => {
    setPlaybackMaxStep(defaultStep)
  }, [defaultStep])

  const [zoomWindowBox, setZoomWindowBox] = useState<{ startX: number; startY: number; currentX: number; currentY: number } | null>(null)
  const zoomWindowBoxRef = useRef<{ startX: number; startY: number; currentX: number; currentY: number } | null>(null)
  const mountRef = useRef<HTMLDivElement>(null)

  // Playback bar drag state — simple pointer-based dragging
  const [barPosition, setBarPosition] = useState<{ x: number; y: number; width: number } | null>(null)
  const barDragRef = useRef<{ pointerId: number; startX: number; startY: number; startBarX: number; startBarY: number } | null>(null)

  const rendererRef = useRef<THREE.WebGLRenderer | null>(null)
  const sceneRef = useRef<THREE.Scene | null>(null)
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null)
  const controlsRef = useRef<OrbitControls | null>(null)
  const frameRef = useRef<number>(0)
  const objectRef = useRef<THREE.Object3D | null>(null)
  const clampObjectsRef = useRef<THREE.Mesh[]>([])
  const originObjectRef = useRef<THREE.Object3D | null>(null)
  const hasAutoFramedRef = useRef(false)
  // The visible stock cut again at screen resolution (issue #1600), off by default.
  const sharpViewRef = useRef<SharpView | null>(null)
  const [sharpViewEnabled, setSharpViewEnabled] = useLocalStorageState('purecut.simulation.sharpView', false)
  const sharpViewEnabledRef = useRef(sharpViewEnabled)
  useEffect(() => {
    sharpViewEnabledRef.current = sharpViewEnabled
    sharpViewRef.current?.setEnabled(sharpViewEnabled)
    needsRenderRef.current = true
  }, [sharpViewEnabled])
  const zoomWindowActiveRef = useRef(zoomWindowActive)
  zoomWindowActiveRef.current = zoomWindowActive
  zoomWindowBoxRef.current = zoomWindowBox

  const disposeCurrentMesh = useCallback(() => {
    sharpViewRef.current?.setStock(null)
    if (staticSceneGroupRef.current) {
      staticSceneGroupRef.current.removeFromParent()
      disposeSceneObject(staticSceneGroupRef.current)
      staticSceneGroupRef.current = null
    }
    staticOutlineRef.current?.dispose()
    staticOutlineRef.current = null
    staticReliefRef.current?.dispose()
    staticReliefRef.current = null
    staticWinnersRef.current?.dispose()
    staticWinnersRef.current = null
    objectRef.current = null
    boundaryMeshRef.current = null
    flatRoundBarLowerHalfRef.current = null
    setStaticSurfaceMounted(false)
    setStaticLowerHalfMounted(false)
    needsRenderRef.current = true
  }, [])

  const disposePlaybackScene = useCallback(() => {
    if (playbackSceneGroupRef.current) {
      playbackSceneGroupRef.current.removeFromParent()
      disposeSceneObject(playbackSceneGroupRef.current)
      playbackSceneGroupRef.current = null
    }
    playbackOutlineRef.current?.dispose()
    playbackOutlineRef.current = null
    playbackReliefRef.current?.dispose()
    playbackReliefRef.current = null
    playbackWinnersRef.current?.dispose()
    playbackWinnersRef.current = null
    playbackMaterialMeshRef.current = null
    playbackBoundaryMeshRef.current = null
    playbackFlatRoundBarLowerHalfRef.current = null
    setPlaybackSurfaceMounted(false)
    setPlaybackLowerHalfMounted(false)
    needsRenderRef.current = true
  }, [])

  const disposeClampMeshes = useCallback(() => {
    for (const mesh of clampObjectsRef.current) {
      mesh.removeFromParent()
      mesh.geometry.dispose()
      if (Array.isArray(mesh.material)) {
        mesh.material.forEach((entry) => entry.dispose())
      } else {
        mesh.material.dispose()
      }
    }
    clampObjectsRef.current = []
    needsRenderRef.current = true
  }, [])

  const disposeOriginMesh = useCallback((scene: THREE.Scene) => {
    if (!originObjectRef.current) {
      return
    }
    scene.remove(originObjectRef.current)
    originObjectRef.current.traverse((entry) => {
      if (entry instanceof THREE.Mesh || entry instanceof THREE.Line) {
        entry.geometry.dispose()
        if (Array.isArray(entry.material)) {
          entry.material.forEach((material) => material.dispose())
        } else {
          entry.material.dispose()
        }
      }
    })
    originObjectRef.current = null
    needsRenderRef.current = true
  }, [])

  const zoomToModel = useCallback(() => {
    const controls = controlsRef.current
    const isBar = barRef.current !== undefined
    const object = objectRef.current
      ?? (isBar ? playbackMaterialMeshRef.current : null)
    if (!controls || !object) {
      return
    }

    // The heightfield surface's geometry box already follows the grid's radial
    // envelope (`aroundBounds` defaults to `grid.stockTopZ`), so the same framing
    // holds a round bar and a square blank's taller corners.
    if (isBar) object.updateWorldMatrix(true, false)
    const bounds = new THREE.Box3().setFromObject(object)
    // A flat round bar's static lower half is a separate mesh; the surface box
    // alone would frame only the upper half (issue #1049).
    if (!isBar && flatRoundBarLowerHalfRef.current) {
      bounds.expandByObject(flatRoundBarLowerHalfRef.current)
    }
    for (const clamp of clampObjectsRef.current) {
      if (clamp.visible) {
        bounds.expandByObject(clamp)
      }
    }
    if (origin.visible && originObjectRef.current) {
      bounds.expandByObject(originObjectRef.current)
    }

    if (bounds.isEmpty()) {
      return
    }

    controls.fitToBounds(bounds)
  }, [origin.visible])

  useEffect(() => {
    const mount = mountRef.current
    if (!mount) {
      return
    }

    const created = createViewportRenderer('SimulationViewport')
    if (!created) {
      // Leave the refs null — every sibling effect guards on them — so the
      // fallback message renders in place of the scene.
      setWebglStatus('unavailable')
      return
    }
    // Re-bound so the hoisted `animate` declaration below sees a non-null type.
    const renderer = created
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.setSize(mount.clientWidth, mount.clientHeight)
    renderer.setClearColor(initialThreePaletteRef.current.background, 1)
    renderer.domElement.style.display = 'block'
    renderer.domElement.style.touchAction = 'none'
    mount.appendChild(renderer.domElement)
     
    rendererRef.current = renderer

    const scene = new THREE.Scene()
     
    sceneRef.current = scene

    // The camera-relative rig shared with the 3D view and the stock shaders (issue #1331).
    const lightRig = createSceneLightRig()
    scene.add(lightRig.group)
    scene.onBeforeRender = (_renderer, _scene, renderCamera) => lightRig.update(renderCamera)

    const camera = new THREE.PerspectiveCamera(45, mount.clientWidth / mount.clientHeight, 0.1, 5000)
     
    cameraRef.current = camera

    // Camera changes request a draw from the RAF loop rather than rendering
    // inline: pointermove can outpace the display refresh, and the loop
    // coalesces those into at most one render per frame.
    const controls = createOrbitControls(camera, renderer.domElement, {
      onChange: () => {
        needsRenderRef.current = true
      },
      onPresetChange: (preset) => {
        setActivePreset(preset)
      },
      isInteractionBlocked: () => zoomWindowActiveRef.current,
    })
    controlsRef.current = controls

    const sharpView = createSharpView((state) => { mount.dataset.sharpView = state })
    mount.dataset.sharpView = sharpView.state
    sharpView.setEnabled(sharpViewEnabledRef.current)
    sharpViewRef.current = sharpView

    const detachContextGuard = attachWebglContextGuard(renderer.domElement, {
      onLost: () => {
        // Left running, playback would keep simulating invisibly: the tick
        // loop advances the cut while three no-ops render(). Pause it; the
        // user resumes after restore. The ref stops the loop on its very next
        // frame, ahead of the state update.
        isPlayingRef.current = false
        setIsPlaying(false)
        setWebglStatus('context-lost')
      },
      onRestored: () => {
        // three rebuilds its GL state itself and re-uploads textures/geometry
        // from CPU-side data on the next animate() frame — only the overlay
        // needs clearing (plus a render request, since draws are on-demand).
        // The outline corner textures are render targets, which three cannot
        // re-upload from CPU data: recompute them from the restored heights.
        staticOutlineRef.current?.invalidate()
        staticReliefRef.current?.invalidate()
        playbackOutlineRef.current?.invalidate()
        playbackReliefRef.current?.invalidate()
        staticWinnersRef.current?.invalidate()
        playbackWinnersRef.current?.invalidate()
        sharpView.reset()
        needsRenderRef.current = true
        setWebglStatus('ok')
      },
    })

    function animate() {
      frameRef.current = requestAnimationFrame(animate)
      // Skip the GPU draw when the simulation tab isn't visible. A tab switch
      // would otherwise have to wait for the current frame's heavy render to
      // finish before React could commit the new layout.
      if (!isActiveRef.current) return
      if (sharpView.frame(renderer, camera, performance.now())) needsRenderRef.current = true
      // Draw only when something changed (or playback animates every frame).
      if (!needsRenderRef.current && !isPlayingRef.current) return
      needsRenderRef.current = false
      updateSimulationOutlines(renderer, staticOutlineRef, playbackOutlineRef, staticReliefRef, playbackReliefRef, staticWinnersRef, playbackWinnersRef)
      renderer.render(scene, camera)
    }
    animate()

    const resizeObserver = new ResizeObserver(() => {
      renderer.setSize(mount.clientWidth, mount.clientHeight)
      camera.aspect = mount.clientWidth / mount.clientHeight
      camera.updateProjectionMatrix()
      needsRenderRef.current = true
    })
    resizeObserver.observe(mount)

    return () => {
      cancelAnimationFrame(frameRef.current)
      detachContextGuard()
      disposeCurrentMesh()
      sharpView.dispose()
      sharpViewRef.current = null
      disposeClampMeshes()
      controls.dispose()
      resizeObserver.disconnect()
      renderer.dispose()
      mount.removeChild(renderer.domElement)
    }
  }, [disposeClampMeshes, disposeCurrentMesh])

  useEffect(() => {
    rendererRef.current?.setClearColor(threePalette.background, 1)
    needsRenderRef.current = true
  }, [threePalette])

  useEffect(() => {
    const scene = sceneRef.current
    const frame = wrappedFrameRef.current
    if (!scene) return
    // `frameKey` is the whole dependency: a rebuilt `frame` with the same
    // values must not tear the group down and rebuild it. Nothing here resets
    // `hasAutoFramedRef` — only a `projectKey` change does, exactly as for a
    // flat setup, so an unrelated edit cannot re-frame the camera.
    if (!frame) return
    const turn = createBarTurnGroup(frame)
    barTurnRef.current = turn
    scene.add(turn.pivot)
    return () => {
      turn.pivot.removeFromParent()
      barTurnRef.current = null
    }
  }, [frameKey])

  useEffect(() => {
    const scene = sceneRef.current
    const controls = controlsRef.current
    if (!scene || !controls) {
      return
    }

    // Force renderer resize to current mount dimensions.
    // When the component first mounts (tab hidden), the mount may have zero or
    // incorrect dimensions.  On tab switch to simulation, the ResizeObserver
    // only fires on actual dimension changes — but switching tabs only toggles
    // opacity/visibility, not size.  Resize explicitly here so camera aspect
    // and renderer viewport are correct before mesh creation and auto-frame.
    const mount = mountRef.current
    const renderer = rendererRef.current
    const camera = cameraRef.current
    if (mount && renderer && camera) {
      renderer.setSize(mount.clientWidth, mount.clientHeight)
       
      camera.aspect = mount.clientWidth / mount.clientHeight
      camera.updateProjectionMatrix()
    }

    if (playbackEnabled) {
      disposeCurrentMesh()
      return
    }

    disposeCurrentMesh()

    const grid = verifyDisplay?.grid ?? simulation?.grid
    if (!grid) {
      return
    }

    // Under the Verify overlay the stock is the theme's neutral default, so a
    // project's stock colour can never be mistaken for a deviation class.
    const color = stockColor && !verifyDisplay ? new THREE.Color(stockColor) : new THREE.Color(threePalette.stockDefault)
    const frame = wrappedFrameRef.current
    const parent = barTurnRef.current?.content ?? scene
    // Verify (issue #1269): each cell coloured by its class, from the theme.
    const tint = verifyDisplay ? createCellTintTexture(grid, verifyDisplay.cellCodes, verifyTintColours(threePalette)) : null
    verifyTintRef.current = tint

    // One builder mounts the heightfield surface, the shader-driven walls and
    // — for a flat round bar — the static lower half the top-down heightfield
    // cannot represent. The static and playback views share it, so neither can
    // mount a bar without the half below its equator (issue #1049).
    const built = buildSimulationStockScene(grid, color, frame, flatRoundBarRef.current, squareBlankSideRef.current, tint ?? undefined)
    parent.add(built.group)
    // The viewport attributes report what is actually in the scene, not only
    // what the builder returned, so a dropped mount cannot read as mounted.
    const sceneMounted = built.group.parent === parent
    staticSceneGroupRef.current = built.group
    staticOutlineRef.current = built.outline
    staticReliefRef.current = built.relief
    staticWinnersRef.current = built.winners
    // Verify colours the ordinary grid's own cells, so it keeps that grid.
    if (!tint) sharpViewRef.current?.setStock({ grid, winners: built.winners, relief: built.relief, group: built.group, color })
    objectRef.current = built.surface
    boundaryMeshRef.current = built.boundary
    flatRoundBarLowerHalfRef.current = built.lowerHalf
    setStaticSurfaceMounted(sceneMounted)
    setStaticLowerHalfMounted(sceneMounted && built.lowerHalf !== null)
    needsRenderRef.current = true

    if (!hasAutoFramedRef.current) {
      built.surface.updateWorldMatrix(true, false)
      const bounds = new THREE.Box3().setFromObject(built.surface)
      // The upper half alone would frame the camera above the equator and crop
      // the lower half; the bar is framed whole.
      if (built.lowerHalf) bounds.expandByObject(built.lowerHalf)
      if (!bounds.isEmpty()) {
        controls.fitToBounds(bounds, true)
        hasAutoFramedRef.current = true
      }
    }
    return () => {
      built.heightfieldTexture.dispose()
      tint?.dispose()
      if (verifyTintRef.current === tint) verifyTintRef.current = null
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- threePalette is read from a stable theme; adding it would rebuild geometry on theme toggle (the verify tint follows it in its own effect below). `frameKey` and `flatRoundBarKey` stand in for the objects read through refs (`squareBlankSideRef` is the bar's own side, so it can only change with `frameKey`), so a rebuilt identical input does not rebuild the mesh.
  }, [disposeCurrentMesh, playbackEnabled, simulation, stockColor, frameKey, flatRoundBarKey, verifyDisplay])

  const verifyCellCodes = useMemo(
    () => (verifyDisplay ? activeVerifyCellCodes(verifyDisplay, verifyFinding?.id ?? null) : null),
    [verifyDisplay, verifyFinding],
  )

  // A theme change or finding selection recolours the verify tint in place instead of rebuilding the scene.
  useEffect(() => {
    const tint = verifyTintRef.current
    if (!tint || !verifyCellCodes) return
    writeCellTint(tint.image.data as Uint8Array, verifyCellCodes, verifyTintColours(threePalette))
    tint.needsUpdate = true
    needsRenderRef.current = true
  }, [threePalette, verifyCellCodes])

  // Internal ↔ Exported draws motion deviations as markers and stock regions as tints. A selected
  // heavy cut gets one too: where it goes through the stock no surface is left to tint.
  const verifyMarkers = useMemo(() => {
    if (!verifyDisplay) return null
    if (verifyFinding?.kind === 'heavyCut') return [verifyFinding]
    return verifyResult?.request.comparison === 'internalExported'
      ? verifyResult.operations.flatMap((operation) => operation.findings.filter(({ area }) => area === null))
      : null
  }, [verifyDisplay, verifyFinding, verifyResult])
  // A new result, or leaving Verify, drops the selection.
  useEffect(() => {
    setVerifyFinding(null)
  }, [verifyResult])
  const verifyHighlight = useMemo(
    () => (verifyFinding && verifyDisplay ? verifyFindingBox(verifyFinding, verifyDisplay.grid) : null),
    [verifyDisplay, verifyFinding],
  )
  useVerifySceneObjects({ sceneRef, needsRenderRef, markers: verifyMarkers, highlight: verifyHighlight, three: threePalette })
  const verifyColours = useMemo(() => verifyKindColours(threePalette), [threePalette])
  const selectVerifyFinding = useCallback((finding: VerifyFinding) => {
    setVerifyFinding((current) => {
      const next = current?.id === finding.id ? null : finding
      if (next && verifyDisplay) {
        controlsRef.current?.fitToBounds(verifyFindingBox(next, verifyDisplay.grid))
      }
      return next
    })
  }, [verifyDisplay])

  // The playback boundary mesh is static — walls track the heightfield texture
  // in the vertex shader — so the only per-tick GPU work is pushing the cells
  // the cutter actually touched this frame (the controller's dirty region)
  // into the texture. Falls back to a full re-upload until the texture has
  // been rendered once (no GL handle yet) or when partial upload is
  // unavailable. No-ops when nothing changed since the last flush. Every bar
  // shape follows this one path, round or square.
  const flushPlaybackGridToGpu = useCallback(() => {
    const controller = playbackControllerRef.current
    if (!controller) {
      return
    }
    // The move being cut is shown only as far as the tool has reached it
    // (issue #1209), whether or not this step changed a cell.
    const progress = controller.getWinnerProgress()
    playbackWinnersRef.current?.setProgress(progress.index, progress.fraction)
    const region = controller.getDirtyRegion()
    if (!region) {
      return
    }
    const texture = playbackHeightfieldTextureRef.current
    if (!texture) {
      return
    }
    const renderer = rendererRef.current
    const uploaded = renderer
      ? uploadHeightfieldRegion(renderer, texture, controller.liveGrid, region)
      : false
    if (!uploaded) {
      updateHeightfieldTexture(texture)
    }
    // The wall outline follows the new heights: the corners near the cells
    // that changed, or every corner after a full re-upload (issue #973).
    playbackOutlineRef.current?.invalidate(uploaded ? region : undefined)
    playbackReliefRef.current?.invalidate(uploaded ? region : undefined)
    playbackWinnersRef.current?.invalidate(uploaded ? region : undefined)
    controller.clearDirtyRegion()
    needsRenderRef.current = true
  }, [])


  const updateToolMeshPose = useCallback(() => {
    const controller = playbackControllerRef.current
    const tool = toolMeshRef.current
    if (!controller || !tool) {
      return
    }
    const pose = controller.getPose()
    const frame = wrappedFrameRef.current
    // Store latest pose for UI readout — read by throttled state updater
    latestPoseRef.current = pose
    // Toolpath (x, y, z) → world (x, z, y): the viewport treats world Y as vertical.
    if (frame) tool.position.copy(simulationToolPoint(pose, frame))
    else tool.position.set(pose.x, pose.z, pose.y)
    if (frame && barTurnRef.current) {
      const angle = simulationBarAngle(pose, frame)
      turnSimulationBar(barTurnRef.current.pivot, angle, frame)
      viewportRef.current?.setAttribute('data-simulation-bar-angle', angle.toFixed(3))
    }
    needsRenderRef.current = true
  }, [])

  /**
   * Refresh the playback's removed-cell evidence from its live grid. Progress 0
   * of a playback opened on an operation is the prior operation's material, so
   * this is what tells the browser smoke test "prior rough", not virgin stock.
   * Called on the same ~10 Hz cadence as the readout, and immediately on a
   * reset/seek so the evidence never lags the visible state.
   */
  const syncPlaybackStats = useCallback(() => {
    const controller = playbackControllerRef.current
    setPlaybackStats(controller ? playbackGridStats(controller.liveGrid) : null)
  }, [])

  const resetPlaybackRuntime = useCallback((building: boolean) => {
    cancelAnimationFrame(playbackFrameRef.current)
    playbackFrameRef.current = 0
    cancelAnimationFrame(seekFrameRef.current)
    seekFrameRef.current = 0
    pendingSeekFractionRef.current = null
    playbackLastTimeRef.current = 0
    isPlayingRef.current = false
    setIsPlaying(false)
    setIsPlaybackReady(false)
    setIsPlaybackBuilding(building)
    latestProgressRef.current = 0
    latestPoseRef.current = EMPTY_PLAYBACK_POSE
    const frame = wrappedFrameRef.current
    if (barTurnRef.current && frame) turnSimulationBar(barTurnRef.current.pivot, 0, frame)
    viewportRef.current?.setAttribute('data-simulation-bar-angle', '0.000')
    setPlaybackProgress(0)
    setDisplayPose(EMPTY_PLAYBACK_POSE)
    setPlaybackSurfaceMounted(false)
    setPlaybackStats(null)
  }, [])

  useEffect(() => {
    const scene = sceneRef.current
    if (!scene) {
      return
    }

    if (!playbackEnabled || !playbackInput) {
      disposePlaybackScene()
      if (playbackHeightfieldTextureRef.current) {
        playbackHeightfieldTextureRef.current.dispose()
        playbackHeightfieldTextureRef.current = null
      }
      if (toolMeshRef.current) {
        scene.remove(toolMeshRef.current)
        disposeToolMesh(toolMeshRef.current)
        toolMeshRef.current = null
      }
      playbackControllerRef.current = null
      resetPlaybackRuntime(false)
      needsRenderRef.current = true
      return
    }

    playbackControllerRef.current = null
    resetPlaybackRuntime(true)

    // Defer the heavy mesh build by one RAF so React has time to commit and
    // the browser can paint the "building" spinner before the main thread is
    // blocked allocating the heightfield texture + shader-driven wall mesh.
    let cancelled = false
    const buildHandle = requestAnimationFrame(() => {
      if (cancelled) return

      const controller = new PlaybackController(
        playbackInput.getBaseGrid(),
        playbackInput.moves,
        {
          toolType: playbackInput.toolType,
          toolRadius: playbackInput.toolRadius,
          vBitAngle: playbackInput.vBitAngle,
          ...(playbackInput.bowlTray ? { bowlTray: playbackInput.bowlTray } : {}),
          ...(playbackInput.taperedBall ? { taperedBall: playbackInput.taperedBall } : {}),
        },
        {
          maxSegmentLength: playbackInput.maxSegmentLength,
          // Anchor the tool's motion to the operation's cut feed so reduced
          // slot-feed cuts (and slower plunges) visibly slow down, matching the
          // feed readout instead of playing every move at one constant pace.
          referenceFeedPerSecond: playbackInput.feedPerSecond,
          plungeFeedPerSecond: playbackInput.plungeFeedPerSecond,
        },
      )
      playbackControllerRef.current = controller

      const grid = controller.liveGrid
      // Under the Verify overlay the stock is the theme's neutral default, so a
    // project's stock colour can never be mistaken for a deviation class.
    const color = stockColor && !verifyDisplay ? new THREE.Color(stockColor) : new THREE.Color(threePalette.stockDefault)
      const frame = wrappedFrameRef.current
      const parent = barTurnRef.current?.content ?? scene

      // The same complete scene the static view mounts, including the fixed
      // lower half of a flat round bar; only the upper heightfield changes
      // during playback (issue #1049).
      const built = buildSimulationStockScene(grid, color, frame, flatRoundBarRef.current, squareBlankSideRef.current)
      parent.add(built.group)
      // Same mounted-scene truth as the static view (issue #1049): the
      // playback attributes follow the group's real parent.
      const sceneMounted = built.group.parent === parent
      playbackSceneGroupRef.current = built.group
      playbackHeightfieldTextureRef.current = built.heightfieldTexture
      playbackOutlineRef.current = built.outline
      playbackReliefRef.current = built.relief
      playbackWinnersRef.current = built.winners
      const progress = controller.getWinnerProgress()
      built.winners?.setProgress(progress.index, progress.fraction)
      playbackMaterialMeshRef.current = built.surface
      playbackBoundaryMeshRef.current = built.boundary
      playbackFlatRoundBarLowerHalfRef.current = built.lowerHalf
      built.surface.updateWorldMatrix(true, false)
      const fitBounds = new THREE.Box3().setFromObject(built.surface)
      setPlaybackSurfaceMounted(sceneMounted)
      setPlaybackLowerHalfMounted(sceneMounted && built.lowerHalf !== null)

      const tool = buildToolMesh({
        toolType: playbackInput.toolType,
        toolRadius: playbackInput.toolRadius,
        vBitAngle: playbackInput.vBitAngle,
        ...(playbackInput.bowlTray ? { bowlTray: playbackInput.bowlTray } : {}),
        ...(playbackInput.taperedBall ? { taperedBall: playbackInput.taperedBall } : {}),
        cutLength: playbackInput.toolCutLength,
        shankLength: playbackInput.toolShankLength,
        threePalette,
      })
      scene.add(tool)
      toolMeshRef.current = tool

      latestProgressRef.current = controller.totalPathLength > 0 ? controller.getDistanceTraveled() / controller.totalPathLength : 0
      setPlaybackProgress(latestProgressRef.current)
      setPlaybackStats(playbackGridStats(grid))
      updateToolMeshPose()
      if (barRef.current && !hasAutoFramedRef.current && fitBounds && !fitBounds.isEmpty()) {
        controlsRef.current?.fitToBounds(fitBounds, true)
        hasAutoFramedRef.current = true
      }
      setIsPlaybackReady(true)
      setIsPlaybackBuilding(false)
    })

    return () => {
      cancelled = true
      cancelAnimationFrame(buildHandle)
      disposePlaybackScene()
      if (playbackHeightfieldTextureRef.current) {
        playbackHeightfieldTextureRef.current.dispose()
        playbackHeightfieldTextureRef.current = null
      }
      if (toolMeshRef.current) {
        scene.remove(toolMeshRef.current)
        disposeToolMesh(toolMeshRef.current)
        toolMeshRef.current = null
      }
      playbackControllerRef.current = null
      setIsPlaybackReady(false)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- threePalette is from stable theme; adding rebuilds on toggle. `frameKey` and `flatRoundBarKey` stand in for the objects read through refs; `barRef` and `squareBlankSideRef` are read at build time. `disposePlaybackScene` is stable.
  }, [playbackEnabled, playbackInput, resetPlaybackRuntime, stockColor, updateToolMeshPose, frameKey, flatRoundBarKey])

  useEffect(() => {
    if (!playbackEnabled || !isPlaying) {
      cancelAnimationFrame(playbackFrameRef.current)
      playbackFrameRef.current = 0
      return
    }

    const controller = playbackControllerRef.current
    if (!controller) {
      return
    }

    playbackLastTimeRef.current = performance.now()

    const tick = () => {
      const controllerInner = playbackControllerRef.current
      if (!controllerInner || !isPlayingRef.current) {
        playbackFrameRef.current = 0
        return
      }

      const now = performance.now()
      const dt = Math.min((now - playbackLastTimeRef.current) / 1000, 0.1)
      playbackLastTimeRef.current = now

      // Advance by speed × dt, but never more than the user-selected "step per frame"
      // distance. This is what makes geometry-heavy operations (long straights) pace
      // the same as move-heavy ones (tight arcs) — we step by distance, not by move.
      const requested = playbackSpeedRef.current * dt
      const step = playbackMaxStepRef.current > 0
        ? Math.min(requested, playbackMaxStepRef.current)
        : requested
      controllerInner.advance(step)
      updateToolMeshPose()
      flushPlaybackGridToGpu()

      latestProgressRef.current = controllerInner.totalPathLength > 0
        ? controllerInner.getDistanceTraveled() / controllerInner.totalPathLength
        : 1

      if (controllerInner.isFinished()) {
        flushPlaybackGridToGpu()

        setPlaybackProgress(latestProgressRef.current)
        syncPlaybackStats()
        setIsPlaying(false)
        playbackFrameRef.current = 0
        return
      }

      playbackFrameRef.current = requestAnimationFrame(tick)
    }

    playbackFrameRef.current = requestAnimationFrame(tick)

    return () => {
      cancelAnimationFrame(playbackFrameRef.current)
      playbackFrameRef.current = 0
    }
  }, [isPlaying, playbackEnabled, flushPlaybackGridToGpu, updateToolMeshPose, syncPlaybackStats])

  // Convert a toolpath pose to machine-relative coordinates.
  // X and Z follow the usual origin-relative subtraction.
  // Y is inverted because project space increases downward on screen while
  // machine space increases upward from the chosen origin.
  // See src/engine/gcode/utils.ts projectToMachinePoint() for the same pattern.
  const toOriginRelative = useCallback((pose: PlaybackPose): PlaybackPose => ({
    x: pose.x - origin.x,
    y: origin.y - pose.y,
    z: pose.z - origin.z,
    moveKind: pose.moveKind,
    feedScale: pose.feedScale,
  }), [origin.x, origin.y, origin.z])

  // The readout pose. A flat setup shows the origin-relative tool position it
  // always did. The bar view shows the tool as the program has it — the wrapped
  // point in the real project origin, plus the program's own angle — so Y reads
  // the bar's centreline and Z the real height (issue #395).
  const toReadoutPose = useCallback((pose: PlaybackPose): PlaybackPose => {
    const currentBar = barRef.current
    const frame = wrappedFrameRef.current
    if (currentBar && frame) {
      return { ...barReadout(pose, frame, currentBar.origin), moveKind: pose.moveKind, feedScale: pose.feedScale }
    }
    return toOriginRelative(pose)
  }, [toOriginRelative])

  // Throttled state update: pose + progress are written to refs every RAF frame,
  // flushed to React state at ~10 Hz so the UI readout stays responsive without
  // triggering a React re-render on every animation frame. Coupling setState to
  // RAF causes a max-update-depth cascade once ticks become slow (CPU-heavy ops).
  useEffect(() => {
    if (!playbackEnabled) {
      return
    }

    // Immediately reflect the initial pose (handles seek while paused).
    setDisplayPose(toReadoutPose(latestPoseRef.current))

    const interval = setInterval(() => {
      setDisplayPose(toReadoutPose(latestPoseRef.current))
      setPlaybackProgress(latestProgressRef.current)
      syncPlaybackStats()
    }, 100)

    return () => clearInterval(interval)
  }, [playbackEnabled, toReadoutPose, syncPlaybackStats])

  useEffect(() => {
    // Switching to Through selected can briefly leave us waiting for prior paths.
    if (playbackEnabled && (mode !== 'through' || (!playbackInput && !isComputing))) {
      setPlaybackEnabled(false)
    }
  }, [mode, playbackEnabled, playbackInput, isComputing])

  const handlePlaybackToggle = useCallback(() => {
    if (!playbackEnabled) {
      if (mode === 'selected') onModeChange('through')
      setIsPlaybackBuilding(true)
    }
    setPlaybackEnabled(!playbackEnabled)
  }, [mode, onModeChange, playbackEnabled])

  const playbackControlsDisabled = isPlaybackBuilding || !isPlaybackReady || webglStatus !== 'ok'

  const handlePlayPause = useCallback(() => {
    const controller = playbackControllerRef.current
    if (!controller) {
      return
    }
    if (controller.isFinished()) {
      controller.reset()
      flushPlaybackGridToGpu()
      latestProgressRef.current = 0
      setPlaybackProgress(0)
      syncPlaybackStats()
      updateToolMeshPose()
    }
    setIsPlaying((current) => !current)
  }, [flushPlaybackGridToGpu, updateToolMeshPose, syncPlaybackStats])

  const handleStop = useCallback(() => {
    const controller = playbackControllerRef.current
    if (!controller) {
      return
    }
    setIsPlaying(false)
    controller.reset()
    flushPlaybackGridToGpu()
    updateToolMeshPose()
    latestProgressRef.current = 0
    setPlaybackProgress(0)
    syncPlaybackStats()
  }, [flushPlaybackGridToGpu, updateToolMeshPose, syncPlaybackStats])

  // Scrubbing fires a change event per mousemove; each engine seek can replay a
  // large slice of the toolpath. Coalesce to one seek per animation frame: the
  // slider position updates immediately, the engine applies the latest
  // requested fraction on the next RAF. Forward drags are incremental in the
  // controller (cuts are monotonic), so only leftward drags pay for a replay.
  const handleSeek = useCallback((fraction: number) => {
    latestProgressRef.current = fraction
    setPlaybackProgress(fraction)
    pendingSeekFractionRef.current = fraction
    if (seekFrameRef.current) {
      return
    }
    seekFrameRef.current = requestAnimationFrame(() => {
      seekFrameRef.current = 0
      const controller = playbackControllerRef.current
      const pending = pendingSeekFractionRef.current
      pendingSeekFractionRef.current = null
      if (!controller || pending === null) {
        return
      }
      controller.seekToFraction(pending)
      flushPlaybackGridToGpu()
      updateToolMeshPose()
      syncPlaybackStats()
    })
  }, [flushPlaybackGridToGpu, updateToolMeshPose, syncPlaybackStats])

  useEffect(() => {
    const scene = sceneRef.current
    if (!scene) {
      return
    }

    disposeClampMeshes()

    // `wrappedFrame` present means the bar view (issue #395 G3), so the bar's
    // own visible fixtures and real round stock are what is drawn; otherwise
    // the flat setup's clamp list and stock are.
    const frame = wrappedFrameRef.current
    const currentBar = barRef.current
    const visibleClamps = frame && currentBar ? currentBar.clamps : clamps
    if (visibleClamps.length === 0) {
      return
    }

    const collidingClampIdSet = new Set(collidingClampIds)
    const nextClampMeshes = visibleClamps.map((clamp) =>
      buildClampMesh(clamp, clamp.id === selectedClampId, collidingClampIdSet.has(clamp.id), units, threePalette, frame && currentBar ? currentBar.stock : stock),
    )
    const parent = barTurnRef.current?.content ?? scene
    for (const mesh of nextClampMeshes) {
      parent.add(mesh)
    }
    clampObjectsRef.current = nextClampMeshes
    needsRenderRef.current = true

    return () => {
      disposeClampMeshes()
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- threePalette is from stable theme; adding rebuilds on toggle. `frameKey` stands in for the frame object (read through its ref) so a rebuilt identical frame does not rebuild the fixtures.
  }, [clamps, collidingClampIds, disposeClampMeshes, selectedClampId, units, stock, frameKey])

  useEffect(() => {
    const scene = sceneRef.current
    if (!scene) {
      return
    }

    disposeOriginMesh(scene)
    if (!viewOrigin.visible || !simulation) {
      return
    }

    const width = simulation.grid.cols * simulation.grid.cellSize
    const height = simulation.grid.rows * simulation.grid.cellSize
    const axisSize = Math.max(
      Math.max(
        width,
        height,
        simulation.grid.stockTopZ - simulation.grid.stockBottomZ,
      ) * 0.05,
      0.05,
    )
    const triad = buildOriginTriad(viewOrigin, axisSize, threePalette)
    scene.add(triad)
    originObjectRef.current = triad
    needsRenderRef.current = true

    return () => {
      disposeOriginMesh(scene)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- threePalette is from stable theme; adding rebuilds on toggle
  }, [disposeOriginMesh, viewOrigin, simulation])

  // Reset camera on project change so the viewport doesn't keep the previous
  // project's camera position/orientation when a new project is created.
  useEffect(() => {
    if (!projectKey) return
    hasAutoFramedRef.current = false
    const controls = controlsRef.current
    if (!controls) return
    controls.setPreset('iso')
    // Wait for any pending simulation build (debounced 150ms) to complete,
    // then auto-frame if a mesh exists.
    const timer = setTimeout(() => {
      const object = objectRef.current ?? null
      if (object) {
        object.updateWorldMatrix(true, false)
        const bounds = new THREE.Box3().setFromObject(object)
        // The flat round bar's lower half is its own mesh (#1049); frame it too.
        if (!barRef.current && flatRoundBarLowerHalfRef.current) {
          bounds.expandByObject(flatRoundBarLowerHalfRef.current)
        }
        if (!bounds.isEmpty()) {
          controls.fitToBounds(bounds, true)
          hasAutoFramedRef.current = true
        }
      }
    }, 300)
    return () => clearTimeout(timer)
  }, [projectKey])

  useImperativeHandle(ref, () => ({
    zoomToModel,
  }), [zoomToModel])

  useEffect(() => {
    if (!zoomWindowActive) {
      zoomWindowBoxRef.current = null
      setZoomWindowBox(null)
    }
  }, [zoomWindowActive])

  const zoomBoxStyle = zoomWindowBox
    ? {
        left: Math.min(zoomWindowBox.startX, zoomWindowBox.currentX),
        top: Math.min(zoomWindowBox.startY, zoomWindowBox.currentY),
        width: Math.abs(zoomWindowBox.currentX - zoomWindowBox.startX),
        height: Math.abs(zoomWindowBox.currentY - zoomWindowBox.startY),
      }
    : null

  // The fresh-stock explanation is an info button at the end of the toolbar
  // (issue #1112 F3), not a full-width line under it.
  const setupNote = setup?.freshStockNote
    ? t(setup.combined && (verifyActive || mode !== 'selected') ? 'viewport.sim.combinedStockNote' : 'viewport.sim.freshStockNote', { setup: setup.name })
    : null

  return (
    <div
      ref={viewportRef}
      className="simulation-viewport"
      data-simulation-view={simulationView}
      data-simulation-bar-angle="0.000"
      // Read by the setup simulation e2e (issue #947): which setup is shown
      // and what the heightfield removed, without sampling WebGL pixels.
      data-simulation-setup={setup?.id}
      // The Verify mode's overlay (issue #1269): set while a run's coloured stock is shown.
      data-verify-overlay={verifyDisplay ? 'cells' : undefined}
      data-verify-selected-finding={verifyFinding?.kind ?? undefined}
      data-simulation-removed-cells={simulation?.stats.removedCellCount}
      data-simulation-min-z={simulation?.stats.minTopZ}
      // The mounted surface, shared by every bar shape (#1016 C2). A shape that
      // skipped the heightfield would leave these unset.
      data-simulation-surface={staticSurfaceMounted ? 'heightfield' : undefined}
      data-simulation-playback-surface={playbackSurfaceMounted ? 'heightfield' : undefined}
      // A flat round bar's static lower half (issue #1049). A block, square
      // blank or Around setup leaves this unset.
      data-simulation-lower-half={staticLowerHalfMounted ? 'round-bar' : undefined}
      data-simulation-playback-lower-half={playbackLowerHalfMounted ? 'round-bar' : undefined}
      // The square playback test compares fresh and previously cut stock at progress zero.
      data-simulation-playback-progress={playbackEnabled ? playbackProgress.toFixed(6) : undefined}
      data-simulation-playback-removed-cells={
        playbackEnabled && playbackStats !== null ? playbackStats.removedCells : undefined
      }
      data-simulation-playback-min-z={
        playbackEnabled && playbackStats !== null ? playbackStats.minTopZ : undefined
      }
    >
      <div ref={mountRef} className="simulation-viewport__canvas" />
      {(isComputing || isPlaybackBuilding) && (
        <div className="simulation-viewport__computing-overlay">
          <div className="simulation-viewport__spinner" />
        </div>
      )}
      <WebglStatusOverlay status={webglStatus} view="simulation" />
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
      <div className="viewport-presets" ref={presetsRef}>
        {chainWarning && !verifyActive ? (
          <div className="cam-field-message" role="alert">{toolpathWarningText(chainWarning)}</div>
        ) : null}
        <div className="simulation-mode-toggle" role="group" aria-label={t('viewport.sim.modeLabel')}>
          {([
            ['selected', 'sim-selected', 'viewport.sim.modeSelected', 'viewport.sim.selectedHint'],
            ['through', 'sim-through', 'viewport.sim.modeThrough', 'viewport.sim.throughHint'],
            ['visible', 'sim-visible', 'viewport.sim.modeVisible', 'viewport.sim.visibleHint'],
          ] as const).map(([value, icon, label, hint]) => (
            <button
              key={value}
              className={`simulation-mode-toggle__btn ${mode === value && !verifyActive ? 'simulation-mode-toggle__btn--active' : ''}`}
              type="button"
              data-simulation-mode={value}
              aria-pressed={mode === value && !verifyActive}
              aria-label={t(label)}
              title={t('viewport.buttonTooltip', { name: t(label), hint: t(hint) })}
              onClick={() => {
                verify?.setActive(false)
                onModeChange(value)
              }}
            >
              <Icon id={icon} size={20} />
            </button>
          ))}
        </div>
        {verify && (
          <button
            className="simulation-toolbar-toggle"
            type="button"
            data-simulation-mode="verify"
            aria-pressed={verifyActive}
            aria-label={t('verify.mode')}
            title={t('verify.modeTitle')}
            onClick={() => {
              if (playbackEnabled) handlePlaybackToggle()
              verify.setActive(!verifyActive)
            }}
          >
            <Icon id="verify" size={20} />
          </button>
        )}
        <label className="simulation-detail-control" title={t('viewport.sim.detailTitle')}>
          <span className="simulation-detail-control__label">{t('viewport.sim.detailLabel')}</span>
          <input
            className="simulation-detail-control__slider"
            type="range"
            min={SIMULATION_DETAIL_MIN}
            max={SIMULATION_DETAIL_MAX}
            step={SIMULATION_DETAIL_STEP}
            value={detailCells}
            onChange={(event) => onDetailCellsChange(Number(event.target.value))}
          />
          <span className="simulation-detail-control__value">{detailCells}</span>
        </label>
        <button
          className="simulation-toolbar-toggle"
          type="button"
          data-testid="simulation-sharp-view"
          aria-pressed={sharpViewEnabled}
          aria-label={t('viewport.sim.sharpView')}
          title={t('viewport.buttonTooltip', { name: t('viewport.sim.sharpView'), hint: t('viewport.sim.sharpViewHint') })}
          onClick={() => setSharpViewEnabled((previous) => !previous)}
        >
          <Icon id="sharp-view" size={20} />
        </button>
        <button
          className="simulation-toolbar-toggle"
          aria-pressed={playbackEnabled}
          type="button"
          onClick={handlePlaybackToggle}
          disabled={verifyActive || mode === 'visible' || !operation?.enabled || !playbackInput || webglStatus === 'unavailable'}
          aria-label={t('viewport.sim.playTool')}
          title={t('viewport.buttonTooltip', {
            name: t('viewport.sim.playTool'),
            hint: mode === 'visible'
              ? t('viewport.sim.playToolDisabledMode')
              : !playbackInput
                ? t('viewport.sim.playToolDisabledNoOp')
                : t('viewport.sim.playToolToggle'),
          })}
        >
          <Icon id="play-tool" size={20} />
        </button>
        <div className="viewport-presets__group viewport-presets__group--views">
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
        <SimulationSetupInfo note={setupNote} />
      </div>
      {verifyActive && verify && (
        <VerifyPanel
          verify={verify}
          units={units}
          setupName={verify.scope.setupName}
          uptoOperationName={verify.scope.uptoOperationName}
          colours={verifyColours}
          selectedFindingId={verifyFinding?.id ?? null}
          onSelectFinding={selectVerifyFinding}
          containerRef={viewportRef}
          toolbarRef={presetsRef}
          onClose={() => verify.setActive(false)}
        />
      )}
      {playbackEnabled && playbackInput && (
        <div
          className={`simulation-playback-bar${barPosition ? ' simulation-playback-bar--dragged' : ''}`}
          style={barPosition ? { left: barPosition.x, top: barPosition.y, width: barPosition.width } : undefined}
        >
          <div
            className="simulation-playback-bar__handle"
            onPointerDown={(event) => {
              if (event.button !== 0) return
              event.preventDefault()
              event.currentTarget.setPointerCapture(event.pointerId)
              const bar = event.currentTarget.parentElement
              const rect = bar?.getBoundingClientRect()
              barDragRef.current = {
                pointerId: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                startBarX: rect?.left ?? event.clientX,
                startBarY: rect?.top ?? event.clientY,
              }
            }}
            onPointerMove={(event) => {
              const drag = barDragRef.current
              if (!drag || drag.pointerId !== event.pointerId) return
              event.preventDefault()
              const { width, height } = event.currentTarget.parentElement!.getBoundingClientRect()
              setBarPosition({
                width,
                x: Math.max(0, Math.min(window.innerWidth - width, drag.startBarX + event.clientX - drag.startX)),
                y: Math.max(0, Math.min(window.innerHeight - height, drag.startBarY + event.clientY - drag.startY)),
              })
            }}
            onPointerUp={(event) => {
              const drag = barDragRef.current
              if (!drag || drag.pointerId !== event.pointerId) return
              event.preventDefault()
              barDragRef.current = null
              try { event.currentTarget.releasePointerCapture(event.pointerId) } catch { /* already released */ }
            }}
            onPointerCancel={(event) => {
              const drag = barDragRef.current
              if (!drag || drag.pointerId !== event.pointerId) return
              barDragRef.current = null
              try { event.currentTarget.releasePointerCapture(event.pointerId) } catch { /* already released */ }
            }}
          >
            ⠿
          </div>
          <div className="simulation-playback-bar__controls">
            <button
              type="button"
              className="simulation-playback-bar__btn simulation-playback-bar__btn--primary"
              onClick={handlePlayPause}
              disabled={playbackControlsDisabled}
              title={isPlaying ? t('viewport.sim.pause') : t('viewport.sim.play')}
            >
              {isPlaying ? '❚❚' : '▶'}
            </button>
            <button
              type="button"
              className="simulation-playback-bar__btn"
              onClick={handleStop}
              disabled={playbackControlsDisabled}
              title={t('viewport.sim.stop')}
            >
              ■
            </button>
          </div>
          <div className="simulation-playback-bar__progress">
            <span className="simulation-playback-bar__readout">
              {Math.round(playbackProgress * 100)}%
            </span>
            <input
              type="range"
              min={0}
              max={1000}
              step={1}
              value={Math.round(playbackProgress * 1000)}
              onChange={(event) => handleSeek(Number(event.target.value) / 1000)}
              disabled={playbackControlsDisabled}
              aria-label={t('viewport.sim.progressAria')}
            />
          </div>
          <PlaybackSpeedButton
            multiplier={formatMultiplierLabel(playbackMultiplier)}
            disabled={playbackControlsDisabled}
          >
            <label
              className="simulation-playback-bar__speed simulation-playback-bar__speed--slider"
              title={
                playbackInput.feedPerSecond && playbackInput.feedPerSecond > 0
                  ? t('viewport.sim.speedTooltipFeed', { feed: formatSpeedLabel(baseSpeed, playbackUnits), multiplier: formatMultiplierLabel(playbackMultiplier) })
                  : t('viewport.sim.speedTooltipFallback', { feed: formatSpeedLabel(baseSpeed, playbackUnits), multiplier: formatMultiplierLabel(playbackMultiplier) })
              }
            >
              <span>{t('viewport.sim.speedLabel')}</span>
              <input
                type="range"
                min={0}
                max={PLAYBACK_SLIDER_STEPS}
                step={1}
                value={multiplierToSliderPosition(playbackMultiplier)}
                onChange={(event) => setPlaybackMultiplier(sliderPositionToMultiplier(Number(event.target.value)))}
                disabled={playbackControlsDisabled}
                aria-label={t('viewport.sim.speedAria')}
              />
              <span className="simulation-playback-speed__value">{formatMultiplierLabel(playbackMultiplier)}</span>
            </label>
            <label
              className="simulation-playback-bar__speed"
              title={t('viewport.sim.stepTooltip')}
            >
              <span>{t('viewport.sim.stepLabel')}</span>
              <select
                value={playbackMaxStep}
                onChange={(event) => setPlaybackMaxStep(Number(event.target.value))}
                disabled={playbackControlsDisabled}
              >
                {stepSizes.map((value) => (
                  <option key={value} value={value}>{value} {playbackUnits}</option>
                ))}
              </select>
            </label>
          </PlaybackSpeedButton>
          <div className="simulation-playback-bar__xyz">
            <div className="simulation-playback-bar__coord">
              <span className="simulation-playback-bar__coord-label">X</span>
              <span className="simulation-playback-bar__coord-value">{formatCoord(displayPose.x, playbackUnits)}</span>
            </div>
            <div className="simulation-playback-bar__coord">
              <span className="simulation-playback-bar__coord-label">Y</span>
              <span className="simulation-playback-bar__coord-value">{formatCoord(displayPose.y, playbackUnits)}</span>
            </div>
            <div className="simulation-playback-bar__coord">
              <span className="simulation-playback-bar__coord-label">Z</span>
              <span className="simulation-playback-bar__coord-value">{formatCoord(displayPose.z, playbackUnits)}</span>
            </div>
            {bar && (
              // The bar view's A axis (issue #395). The program's angle in
              // degrees, never reduced to one turn, so a 1.5-turn pass reads up
              // to 540°. A flat setup has no A axis and shows no cell.
              <div className="simulation-playback-bar__coord simulation-playback-bar__coord--a">
                <span className="simulation-playback-bar__coord-label">A</span>
                <span className="simulation-playback-bar__coord-value">
                  {displayPose.a !== undefined ? `${displayPose.a.toFixed(3)}°` : '—'}
                </span>
              </div>
            )}
          </div>
          <div
            className="simulation-playback-bar__feed"
            title={t('viewport.sim.feedTooltip')}
          >
            <span
              className={`simulation-playback-bar__move-kind simulation-playback-bar__move-kind--${displayPose.moveKind ?? 'none'}`}
              title={t('viewport.sim.moveKindIdle')}
            />
            <span className="simulation-playback-bar__feed-value">
              {(() => {
                const feed = currentFeedPerSecond(displayPose, playbackInput.feedPerSecond, playbackInput.plungeFeedPerSecond)
                if (feed !== null) return formatSpeedLabel(feed, playbackUnits)
                if (isPlaying && displayPose.moveKind === 'rapid') return 'Rapid'
                return '—'
              })()}
            </span>
            <span className="simulation-playback-bar__engagement">
              {displayPose.feedScale !== undefined ? `${Math.round(displayPose.feedScale * 100)}%` : '100%'}
            </span>
          </div>
        </div>
      )}
    </div>
  )
})
