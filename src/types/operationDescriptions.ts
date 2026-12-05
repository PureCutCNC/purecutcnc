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

import type { OperationKind } from './project'

/** Includes linked workflows listed in the Add menu as one entry. */
export type OperationDescriptionKind = OperationKind | 'flat_bottom_v_carve'

interface OperationDescription {
  title: string
  shortSummary: string
  fullDescription: string
  keyPoints: string[]
  /** File name (without path) that will be resolved from /operation-examples/ */
  exampleImageName: string
}

/**
 * Catalog-key segment per kind: `cam.opDesc.<segment>.<slot>`.
 *
 * Lives beside the descriptions themselves because the UI renders one bullet
 * per entry in `keyPoints` but takes the *text* from the catalog. If the two
 * drift, the surplus bullets render blank — see operationDescriptions.test.ts,
 * which holds them in step.
 */
export const OPERATION_DESCRIPTION_SEGMENT: Record<OperationDescriptionKind, string> = {
  rotary_rough: 'rotaryRough',
  rotary_finish: 'rotaryFinish',
  plasma_profile: 'plasmaProfile',
  pocket: 'pocket',
  v_carve: 'vCarve',
  v_carve_medial: 'vCarveMedial',
  flat_bottom_v_carve: 'flatBottomVCarve',
  edge_route_inside: 'edgeRouteInside',
  edge_route_outside: 'edgeRouteOutside',
  surface_clean: 'surfaceClean',
  rough_surface: 'roughSurface',
  finish_surface: 'finishSurface',
  finish_surface_cleanup: 'finishSurfaceCleanup',
  follow_line: 'followLine',
  drilling: 'drilling',
}

export const operationDescriptions: Record<OperationDescriptionKind, OperationDescription> = {
  rotary_rough: { title: 'Rotary rough', shortSummary: 'Rough an imported model in radial layers', fullDescription: 'Turn a round bar and rough the imported model in radial layers, keeping stock at both ends for support.', keyPoints: [], exampleImageName: '' },
  rotary_finish: { title: 'Rotary finish', shortSummary: 'Finish an imported model all around the bar', fullDescription: 'Run passes along the bar and step around it, following the imported model with a ball nose or flat end mill.', keyPoints: [], exampleImageName: '' },
  plasma_profile: { title: 'Plasma through-cut', shortSummary: 'Cut a closed contour through the sheet', fullDescription: 'Experimental plasma profile with scrap-side kerf and leads.', keyPoints: [], exampleImageName: '' },
  pocket: {
    title: 'Pocket',
    shortSummary: 'Clear material from inside a closed profile to a fixed depth',
    fullDescription:
      'Pocket clears the interior of one or more closed subtract profiles down to a fixed Z. Choose a clearing pattern: offset (concentric), seeded circles (open areas cleared with growing circles first, then offset rings), parallel (scanlines at a configurable angle) or trochoidal (orbiting rings for low tool engagement).',
    keyPoints: [
      'Requires one or more closed subtract profiles',
      'Offset, seeded circles, parallel or trochoidal clearing pattern',
      'Supports rough and finish passes',
      'Best with flat endmills for clean floors',
      'Optional closed regions act as XY filters',
    ],
    exampleImageName: 'pocket-example.png',
  },
  v_carve: {
    title: 'V-carve offset',
    shortSummary: 'Cut inset contours at increasing depth with a V-bit',
    fullDescription:
      'V-Carve Offset follows progressively narrower inset contours of a closed profile, lowering Z on each pass so the V-bit\'s angled flank carves a clean V-groove that tapers to the centerline. Depth per pass is derived from contour spacing and the V-bit half-angle.',
    keyPoints: [
      'Requires one or more closed subtract profiles',
      'Requires a V-bit tool (set the tip angle on the tool first)',
      'Single-pass operation (no rough/finish split)',
      'Ideal for engraving, signage, and decorative edges',
      'Optional closed regions act as XY filters',
    ],
    exampleImageName: 'vcarve-offset-example.png',
  },
  v_carve_medial: {
    title: 'V-carve medial',
    shortSummary: 'Geometric medial-axis V-carve with exact depth from the true skeleton',
    fullDescription:
      'V-Carve Medial computes the true medial axis of a closed profile from the Voronoi diagram of its boundary and cuts a V-groove whose depth exactly tracks the local half-width. Sharp corners receive skeleton tips that rise to the surface for crisp points; smooth curves stay clean thanks to geometric filtering. Sampling resolution adjusts automatically to each shape\'s size.',
    keyPoints: [
      'Requires one or more closed subtract profiles',
      'Requires a V-bit tool (set the tip angle on the tool first)',
      'Exact depth: V flanks touch both walls everywhere along the skeleton',
      'Automatic shape-scaled sampling keeps small lettering clean',
      'Crisp zero-depth tips in sharp corners; no artifacts on smooth curves',
      'Single-pass operation (no rough/finish split)',
      'Optional closed regions act as XY filters',
    ],
    exampleImageName: 'vcarve-medial-example.png',
  },
  flat_bottom_v_carve: {
    title: 'Flat-bottom V-carve',
    shortSummary: 'Clear a flat floor and bevel selected walls',
    fullDescription:
      'Flat-bottom V-carve combines flat end mill clearance and V-bit wall finishing in one linked operation. It follows the model’s Z geometry to make a flat floor, while the V-bit angle sets the slope of the beveled walls. Select a pocket to start with its outer and island walls selected, or select raised text to bevel just the letters. Recessed lettering uses its own outline.',
    keyPoints: [
      'Assign a flat end mill for clearance and a V-bit for wall finishing',
      'Use the wall picker to choose which walls to bevel',
      'Enclosed letter openings are included wherever the tools fit',
      'Add smaller rest passes to clear stock left by earlier tools',
      'On an open flat face, clearance follows the face boundary',
      'Use an optional region to limit the clearing area',
    ],
    exampleImageName: 'flat-bottom-v-carve-example.png',
  },
  edge_route_inside: {
    title: 'Edge route inside',
    shortSummary: 'Cut along the inside of a closed subtract profile',
    fullDescription:
      'Edge route inside follows the inside edge of one or more closed subtract profiles. A contour pass offsets inward by the tool radius; rough passes can instead use trochoidal loops to reduce radial engagement while leaving stock for a contour finish.',
    keyPoints: [
      'Requires one or more closed subtract profiles',
      'Contour or trochoidal roughing strategy',
      'Trochoidal roughing uses Helix or Plunge entry; tabs require Helix',
      'Finish passes always use a contour',
      'Regions are supported by contour routing only',
    ],
    exampleImageName: 'edge-route-inside-example.png',
  },
  edge_route_outside: {
    title: 'Edge route outside',
    shortSummary: 'Cut along the outside of a closed add/model profile',
    fullDescription:
      'Edge route outside follows the outside edge of one or more closed add or model profiles. A contour pass offsets outward by the tool radius; rough passes can instead use trochoidal loops to reduce radial engagement while leaving stock for a contour finish.',
    keyPoints: [
      'Requires one or more closed add or model profiles',
      'Contour or trochoidal roughing strategy',
      'Trochoidal roughing uses Helix or Plunge entry; tabs require Helix',
      'Finish passes always use a contour',
      'Regions are supported by contour routing only',
    ],
    exampleImageName: 'edge-route-outside-example.png',
  },
  surface_clean: {
    title: 'Surface clean',
    shortSummary: 'Clean the flat top of an add/model around taller features sitting on it',
    fullDescription:
      'Surface clean machines the flat top surface of one or more add/model features in the area around any taller add features that sit on top of them. It produces a band of cleanup passes at each step height — useful for finishing pads, terraces, and stepped surfaces. Pattern can be offset, seeded circles, parallel or trochoidal.',
    keyPoints: [
      'Requires one or more closed add or model features',
      'Clears the area between taller features at each step height',
      'Offset, seeded circles, parallel or trochoidal clearing pattern',
      'Supports rough and finish passes',
      'Optional closed regions act as XY filters',
    ],
    exampleImageName: 'surface-clean-example.png',
  },
  follow_line: {
    title: 'Engrave',
    shortSummary: 'Trace open or closed sketch paths at a fixed depth',
    fullDescription:
      'Engrave traces along any sketch path — open or closed — at a fixed carve depth. Direct follows the centerline for text, decorative lines, alignment marks, and following complex curves on the stock surface. Trochoidal cuts a wider channel with overlapping orbits, for functional slots (T-track, inlay, dado, wire routing) where the groove is meant to be wider than the cutter.',
    keyPoints: [
      'Accepts open or closed path features',
      'Direct follows the centerline; Trochoidal cuts a wider slot',
      'Single-pass operation (no rough/finish split)',
      'Typically shallow; stepdown applies if carve depth exceeds it',
      'Optional closed regions act as XY filters',
    ],
    exampleImageName: 'engrave-example.png',
  },
  drilling: {
    title: 'Drill',
    shortSummary: 'Drill holes at circle feature locations',
    fullDescription:
      'Drilling produces a hole at the center of each selected circle feature. Choose the drill type and depth on the operation: simple (G81), peck (G83), dwell (G82) or chip breaking (G73) canned cycles; helical, which bores a hole wider than a flat endmill along a helix; or countersink, which opens a countersink with a V-bit.',
    keyPoints: [
      'Requires one or more circle features',
      'Six drill types: simple (G81), peck (G83), dwell (G82), chip breaking (G73), helical, countersink',
      'Peck and chip-breaking cycles use a peck increment',
      'Fast for repeated hole patterns',
      'Optional closed regions filter which holes are drilled',
    ],
    exampleImageName: 'drilling-example.png',
  },
  rough_surface: {
    title: '3D surface rough',
    shortSummary: 'Level-by-level roughing of an imported 3D model',
    fullDescription:
      'Rough surface slices the imported 3D model at constant Z levels (waterline-style) and clears each level with the chosen pattern (offset, seeded circles, parallel or trochoidal), leaving radial and axial stock for finishing. Use larger stepdown and stepover for speed; follow with a finish operation for accuracy.',
    keyPoints: [
      'Requires an imported 3D model',
      'Waterline-style level slicing; offset, seeded circles, parallel or trochoidal clearing per level',
      'Honors radial and axial stock-to-leave for the finish pass',
      'Single-pass operation (no rough/finish split — this op is roughing)',
      'Optional closed regions act as XY filters',
    ],
    exampleImageName: 'rough-surface-example.png',
  },
  finish_surface: {
    title: '3D surface finish',
    shortSummary: 'Finish pass over an imported 3D model using parallel, constant scallop or waterline strategy',
    fullDescription:
      'Finish surface produces the final surface on an imported 3D model. Choose parallel (scanlines at a configurable angle) for shallower geometry, constant scallop (passes spaced evenly along the surface itself) for sculpted and carved tops, or waterline (constant-Z contours) for steeper walls. For constant scallop with a ball endmill, set scallop height: smaller values give a finer finish and longer machining time.',
    keyPoints: [
      'Requires an imported 3D model',
      'Parallel (scanline), constant scallop or waterline (constant-Z) pattern',
      'Single-pass operation (no rough/finish split — this op is the finish)',
      'Usually follows 3D surface rough',
      'Optional closed regions act as XY filters',
    ],
    exampleImageName: 'finish-surface-example.png',
  },
  finish_surface_cleanup: {
    title: '3D surface cleanup',
    shortSummary: 'Finish walls and floors at the deepest Z of each rough-surface step',
    fullDescription:
      'Surface cleanup emits finish-only wall and floor passes at the deepest retained Z of each step left by the 3D rough operation. It deduplicates repeated wall/floor columns across levels so each is cut once at its lowest effective depth — cleaning up rough-surface terraces without re-roughing. Floors are cleared with an offset, seeded circles or parallel pattern.',
    keyPoints: [
      'Requires an imported 3D model',
      'Independent finish walls and finish floor toggles',
      'Offset, seeded circles or parallel pattern for floors',
      'Typically run after 3D surface rough as the final pass',
      'Optional closed regions act as XY filters',
    ],
    exampleImageName: 'finish-surface-cleanup-example.png',
  },
}
