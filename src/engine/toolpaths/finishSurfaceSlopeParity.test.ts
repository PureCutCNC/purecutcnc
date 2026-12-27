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

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { normalizeProject } from '../../store/projectStore'
import { generateFinishSurfaceToolpath } from './finishSurface'
import { optimizeLinearMoves } from './linearMoveOptimization'
import { normalizeToolForProject } from './geometry'
import { runPostProcessor } from '../gcode/postprocessor'
import { validateMachineDefinition, type MachineDefinition } from '../gcode/types'
import type { Project } from '../../types/project'

// Captured BEFORE #702's generator changes at c2354aa618a45d4eba147d2d33123a5147958de7.
// Compared with the prior 31b36db capture, only #704's three flat-top waterline rows changed.
//
// One row has moved since, deliberately. #711 stopped the height-map strategies
// machining a flat pass at the depth limit where there is no surface to cut, and
// `model-in-pocket.camj` is exactly that shape: a flat-topped block inside a
// pocket whose subtract floors the finish at Z 0.5. Its cutter-location surface
// has only two levels — 0.750 on 16.3 % of cells (the model top) and 0.300 on
// 83.7 % (its base) — and **zero cells between them**, so nothing on that model
// is reachable between the floor and the top. The parallel row therefore drops
// 4,852 -> 786 moves: 4,041 moves and 126.71 of 164.32 length were a flat pass
// at Z 0.500 over ground the pocket had already cleared, and the rest were the
// ramps into and out of it. The real Z 0.750 machining is untouched and in fact
// grows slightly, 752 -> 777 moves and 23.50 -> 24.79 of length, because the
// pass is now split at the boundary. The waterline row is byte-identical, since
// waterline never takes this path.
//
// Six more rows have moved since, deliberately, all from #938's cliff
// refinement: a surface-following pass no longer takes a straight move across
// a cliff between two of its vertices. Measured against each model's own mesh
// under the cutter footprint:
// - `3d-imported-block-test3.camj` parallel (both ops): 3,915 -> 3,990 moves.
//   Main cut up to 0.167" into the block's walls at 128 sampled points; now
//   none.
// - The same file's waterline (both ops): 3,321 -> 3,323 moves. Main cut
//   0.019" in at 4 points; now none.
// - `issue-401-cone-finish.camj` waterline (both ops): 5,415 -> 5,481 moves.
//   The ball's deepest dip is unchanged at 0.0125", at fewer points (2,723 ->
//   2,625).
// Its parallel rows and every `model-in-pocket.camj` row are byte-identical.
//
// `3d-imported-block-test3.camj` waterline (both ops) moved again with #1470:
// 3,323 -> 3,908 moves. Its add overlaps the model, which used to keep every
// ordinary ring off the contact surface and to drop whole fill rings. Replayed
// on a 0.01" grid, 63 % of the model was never cut and 4 cells were gouged up
// to 0.018"; now 7 % and none.
// Both the raw toolpath result and posted program must remain byte-identical.
// The `gcode` hashes were re-captured for #1057 slice F: every posted program
// here writes a tool change, and a tool change now carries one restart block
// (`G90 G94 G17`, the units word, a safe-Z rapid and the start plane). The
// `motion` hashes did not move — the generated toolpaths are unchanged.
//
// Two rows have moved since, deliberately, from #1212's smooth cutter-location
// read: `issue-401-cone-finish.camj` parallel (both ops). Move counts are
// unchanged at 28,245. Of the 28,164 cut vertices at a shared XY, 22,424 rise,
// by at most 0.00013 in, and none goes lower: the single-sample read dipped
// between height-map cell centres, and those dips are what filled in. Every
// other row here is byte-identical, including both walled fixtures, whose
// passes run beside vertical cliffs where the raise is capped.
//
// Every parallel row has moved since, deliberately, from #1301: near a cliff a
// scan point takes the cutter's exact drop on the mesh (`exactCutterSupport.ts`),
// a link between scanlines follows the surface where its chord would dip, and
// the straight-link check has no cushion. Measured as the ball's 3D overlap with
// a fine (radius / 40) map of the model along every cut move:
// - `3d-imported-block-test3.camj` parallel (both ops): 3,990 -> 3,984 moves.
//   Main overlapped the block's walls by up to 0.0146" at 305 sampled points;
//   now 0.0013" at 8.
// - `issue-401-cone-finish.camj` parallel (both ops): 28,245 -> 28,615 moves,
//   links now raised over the cone's crest. Its 0.0023" overlap at the apex is
//   unchanged: it is on a smooth surface, not a cliff.
// - `model-in-pocket.camj` parallel: 786 -> 802 moves, raised links only; no
//   overlap before or after.
// Every waterline row is byte-identical.
//
// Two rows have moved since, deliberately, from #1303: the exact drop now also
// covers a crest sharper than a cell (`exactCutterSupport.ts`'s
// `CREST_BEND_DEGREES`). `issue-401-cone-finish.camj` parallel (both ops):
// move counts unchanged at 28,615, and the apex overlap measured as above goes
// from 0.0023" at 121 sampled points to 0.0003" at none over 0.0005". Every
// other row is byte-identical.
//
// Two rows have moved since, deliberately, from #1375: `refineSurfacePathAtCliffs`
// now probes equal-Z chords longer than one height-map cell instead of skipping
// them whenever `|dz| <= tolerance`, accelerated via `checkHeightMapSegment`
// with uncached interior Waterline probes so discarded probes do not collide
// in `targetToolTipZCache`. `issue-401-cone-finish.camj` waterline (both ops):
// 5,481 -> 6,081 moves, lifting long nearly-level `projectedBand` chords across
// the convex cone flank. Measured against a fine (`radius / 40`) height map
// sampled every `radius / 10` along every cut move: sampled points with 3D ball
// overlap > 0.003" drop 236 -> 10, > 0.002" drop 1,138 -> 108, > 0.001" drop
// 3,472 -> 1,094, and > 0.0005" drop 5,311 -> 3,573; worst overlap on level
// chords (`|dz| <= 0.01"`) drops 0.0043" -> 0.0034" (worst overall 0.0066" is
// unchanged on a single short vertical stepdown move). Every other row is
// byte-identical.
//
// Two rows have moved since, deliberately, from #1526: waterline reads the
// smooth cutter location, a ball takes the exact drop near a cliff, and the
// short link between two rings is checked against the surface.
// `issue-401-cone-finish.camj` waterline (both ops): 6,081 -> 5,920 moves.
// Verify at 0.0127 mm and 0.1 mm cells, on op0927 as saved: gouged area 107.7 ->
// 11.4 mm2, deepest 0.321 -> 0.040 mm. Every other row is byte-identical.
const baseline: Record<string, {moves: number; motion: string; gcode: string}> = {
  "3d-imported-block-test3.camj/op6792424/parallel": {
    "moves": 3984,
    "motion": "51453e033c91823c1cf8e9e32a26494b424d173989a3c719bd789da3cc21141b",
    "gcode": "d1e6594d112d368d37239cae1ecd2c8f08a59c16f9d9df73e911b6f2748e37ba"
  },
  "3d-imported-block-test3.camj/op6792424/waterline": {
    "moves": 3908,
    "motion": "c00c03d91c3469e630ca8dae4b5cfc80a27c327e722614a52fcda2b8fe01839d",
    "gcode": "96fcfc48a43f96650fd86c7108dcb7425fd67670c184536930a4221b1868b72e"
  },
  "3d-imported-block-test3.camj/op6792425/parallel": {
    "moves": 3984,
    "motion": "1e144cadd22f3d32589b6028a3e9d383d9f0e478eedae69d2b73ad60664fd071",
    "gcode": "b184ce27c2c95f3c29b644401cdb44a6f0cb9b32c3ace58a515a81bf3b4113d7"
  },
  "3d-imported-block-test3.camj/op6792425/waterline": {
    "moves": 3908,
    "motion": "2ca559bbc4f12f496f6478655f312517a43d2222c7b24609480cd25e8b29e2e6",
    "gcode": "c2e707e4539ed62bde1f79a5724028c272d0ebb3dde023b89759259ee8fa9c3d"
  },
  "issue-401-cone-finish.camj/op0925/parallel": {
    "moves": 28615,
    "motion": "2de0a2598ecec19dce3ca77cc6760d9ba723ae0d639c015572ba68cdb2da4bd7",
    "gcode": "302210ad61af8a79a426946a5756243bd1a21c48e33389634806df6a3a56977e"
  },
  "issue-401-cone-finish.camj/op0925/waterline": {
    "moves": 5920,
    "motion": "0128cf5bcfa3392723f54a42d2a8bd2644ac25055bb1bb9044d6ea6084e493a6",
    "gcode": "bd20db9e5b8cb9ee2d55c575aac32694abddb5249654017b2d3413bf94fa11a0"
  },
  "issue-401-cone-finish.camj/op0927/parallel": {
    "moves": 28615,
    "motion": "e0f46f26cfeb07948b6830d04a9fe920ec520fbf08ec4c362b88a33accd72549",
    "gcode": "3e7a4e07c27803633e021fcdbc755c548585bbb676f74762ab90e493f4751310"
  },
  "issue-401-cone-finish.camj/op0927/waterline": {
    "moves": 5920,
    "motion": "b645cb2f60c2b45ee3208f18c345c5e183678070dfe3cc08ce2fee050d6f6a7b",
    "gcode": "830c0228cef1bf2f3b78c23cc5f02fb9062ff9c489dd217725b053a8963fa006"
  },
  "model-in-pocket.camj/op6792442/parallel": {
    "moves": 802,
    "motion": "dfecca802bcaaca18bb604c6209b10f1ee31b2df8ed87f59189bd34ba1f8b274",
    "gcode": "91c07d836db354ccb3ca83d7ac20b22034bb40529da78c0751ed193e8fb3df66"
  },
  "model-in-pocket.camj/op6792442/waterline": {
    "moves": 3836,
    "motion": "e31625615929fefa03233a3dd1eb3554ecdcd27beb0578724958c5ddaa706a22",
    "gcode": "b146c8c4db7a47bad60d4dff623d7ba4a2b64a121944649761ea1f5e6b3da330"
  }
}

function testMachineDefinition(): MachineDefinition {
  return validateMachineDefinition({
    id: 'test',
    name: 'Test',
    description: 'Test controller',
    builtin: false,
    fileExtension: 'nc',
    coordinateSystem: { xAxis: 'X', yAxis: 'Y', zAxis: 'Z' },
    numberFormat: {
      decimalPlaces: { mm: 3, inch: 4 },
      trailingZeros: false,
      leadingZero: true,
    },
    units: { mmCommand: 'G21', inchCommand: 'G20' },
    program: {
      header: ['; {programName}'],
      footer: [],
      commentPrefix: ';',
      commentSuffix: '',
      lineNumbers: false,
      lineNumberIncrement: 10,
    },
    workCoordinates: { selectCommand: null },
    motion: {
      rapidCommand: 'G0',
      linearCommand: 'G1',
      cwArcCommand: 'G2',
      ccwArcCommand: 'G3',
      arcFormat: 'ij',
      modalMotion: true,
    },
    feedSpeed: {
      feedCommand: 'F',
      rpmCommand: 'S',
      spindleOnCW: 'M3',
      spindleOnCCW: 'M4',
      spindleOff: 'M5',
      inlineWithMotion: true,
      modalFeedSpeed: true,
    },
    toolChange: {
      commands: ['M0 ; Tool change: {toolName}'],
      stopSpindleFirst: true,
      pauseAfterChange: false,
      pauseCommand: 'M0',
    },
    cannedCycles: null,
    coolant: null,
    stop: { programEndCommand: 'M30' },
  })
}


const sha = (s: string) => createHash('sha256').update(s).digest('hex')
for (const name of ['3d-imported-block-test3.camj', 'issue-401-cone-finish.camj', 'model-in-pocket.camj']) {
  test(`${name}: omitted slope and scallop settings preserve pre-change moves and G-code`, () => {
    const serialized = readFileSync(new URL(`../test-fixtures/${name}`, import.meta.url), 'utf8')
    const rawProject = JSON.parse(serialized) as Project
    for (const operation of rawProject.operations) {
      assert(!('finishScallopHeight' in operation), `${name}/${operation.id} unexpectedly stores the new field`)
    }
    const project = normalizeProject(rawProject)
    const candidates = project.operations.filter(o => o.kind === 'finish_surface' || o.kind === 'finish_surface_cleanup')
    for (const original of candidates) for (const pocketPattern of ['parallel', 'waterline'] as const) {
      // Waterline links (#1519) are off, so these rows also pin what Full retract keeps.
      const operation = { ...original, kind: 'finish_surface' as const, pocketPattern, movesBetweenCuts: 'full_retract' as const }
      const result = generateFinishSurfaceToolpath(project, operation)
      const expected = baseline[`${name}/${original.id}/${pocketPattern}`]
      assert.equal(result.moves.length, expected.moves)
      assert.equal(sha(JSON.stringify(result)), expected.motion)
      const tool = normalizeToolForProject(project.tools.find(t => t.id === operation.toolRef)!, project)
      const post = runPostProcessor({ project, definition: testMachineDefinition(),
        operations: [{ operation, tool, toolpath: optimizeLinearMoves(result) }],
        options: { emitToolChanges: true, emitCoolant: false, programName: project.meta.name },
      })
      assert.equal(sha(post.gcode), expected.gcode)
      const cleared = generateFinishSurfaceToolpath(project, { ...operation, finishSlopeMin: undefined, finishSlopeMax: undefined })
      assert.equal(sha(JSON.stringify(cleared)), expected.motion)
    }
  })
}
