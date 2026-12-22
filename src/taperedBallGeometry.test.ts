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

import { ok, strictEqual, throws } from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  effectiveToolTipRadius,
  invalidTaperedBallField,
  invalidToolCutterProfileField,
  taperedBallGeometry,
  taperedBallReach,
  taperedBallSection,
  taperedBallSlope,
  taperedBallSurfaceOffset,
} from './taperedBallGeometry'
import { decodeProjectFormat } from './store/helpers/projectFormat'
import { defaultOperationForTarget } from './store/helpers/operationDefaults'
import { useProjectStore } from './store/projectStore'
import { parseToolLibraryFile, readCustomToolLibrary, serializeProjectToolLibrary } from './toolLibrary'
import { isToolCompatibleWithOperation, supportsTaperedBall } from './toolPolicy'
import { cutterProfileToolError } from './engine/toolpaths/geometry'
import { toolDefaultStepover } from './toolPresets'
import {
  TAPERED_BALL_PROJECT_VERSION,
  defaultTool,
  newProject,
  type Operation,
  type Tool,
} from './types/project'
import { convertToolUnits } from './utils/units'

function near(actual: number, expected: number, eps = 1e-10, message = ''): void {
  ok(
    Math.abs(actual - expected) <= eps,
    `${message ? `${message}: ` : ''}expected ${expected}, got ${actual}`,
  )
}

// 1. Canonical 1/4"-shank, 1/16"-tip (R1/32"), 5° tapered ball endmill
const quarterInchBit = {
  type: 'tapered_ball_endmill' as const,
  diameter: 0.25,
  tipRadius: 0.03125,
  taperAngle: 5,
  cuttingLength: 1.25,
}
strictEqual(invalidTaperedBallField(quarterInchBit), null)
strictEqual(invalidToolCutterProfileField(quarterInchBit), null)

const profile = taperedBallGeometry(quarterInchBit)
ok(profile !== null, 'expected valid TaperedBallProfile')
near(profile.outerRadius, 0.125)
near(profile.tipRadius, 0.03125)
near(profile.taperAngle, 5)
near(profile.cuttingLength, 1.25)
near(profile.tanRadius, 0.03125 * Math.cos((5 * Math.PI) / 180))
near(profile.tanHeight, 0.03125 * (1 - Math.sin((5 * Math.PI) / 180)))
near(profile.cotBeta, 1 / Math.tan((5 * Math.PI) / 180))
near(profile.apexOffset, 0.03125 * (1 - 1 / Math.sin((5 * Math.PI) / 180)))
ok(profile.apexOffset < 0, 'virtual cone apex sits below programmed tip')
near(profile.fluteTopRadius, 0.125, 1e-10, '1.25" flute length reaches full 1/4" shank')

// 2. C1 tangency: value and slope match on both sides of d_tan
const eps = 1e-8
const zSphere = taperedBallSurfaceOffset(profile, profile.tanRadius - eps)
const zAtTan = taperedBallSurfaceOffset(profile, profile.tanRadius)
const zCone = taperedBallSurfaceOffset(profile, profile.tanRadius + eps)
near(zAtTan, profile.tanHeight, 1e-12, 'height at tangency')
near((zAtTan - zSphere) / eps, profile.cotBeta, 5e-4, 'left derivative equals cot(beta)')
near((zCone - zAtTan) / eps, profile.cotBeta, 1e-5, 'right derivative equals cot(beta)')
near(taperedBallSlope(profile, 0), 0)
near(taperedBallSlope(profile, profile.tanRadius), profile.cotBeta, 1e-9)
near(taperedBallSlope(profile, (profile.tanRadius + profile.fluteTopRadius) / 2), profile.cotBeta, 1e-12)

// 3. Inverse relationship: reach(offset(d)) === d across sphere & cone
for (const d of [0, 0.01, profile.tanRadius * 0.5, profile.tanRadius, 0.05, 0.09, 0.125]) {
  const h = taperedBallSurfaceOffset(profile, d)
  near(taperedBallReach(profile, h), d, 1e-9, `reach(offset(${d}))`)
}
near(taperedBallReach(profile, -0.1), 0)
near(taperedBallReach(profile, profile.cuttingLength + 0.5), profile.outerRadius)

// 4. Short cuttingLength clamps fluteTopRadius below outerRadius and steps to outerRadius above L
const shortFlute = taperedBallGeometry({
  diameter: 6,
  tipRadius: 0.25,
  taperAngle: 5,
  cuttingLength: 10,
})
ok(shortFlute !== null)
ok(shortFlute.fluteTopRadius < shortFlute.outerRadius, 'short flute top stays inside shank')
near(taperedBallReach(shortFlute, 10), shortFlute.fluteTopRadius, 1e-9)
near(taperedBallReach(shortFlute, 10.001), shortFlute.outerRadius, 1e-9)
near(taperedBallSurfaceOffset(shortFlute, shortFlute.outerRadius), 10, 1e-9)

// 5. Validation catches invalid fields and stray fields on other cutter types
strictEqual(invalidTaperedBallField({ ...quarterInchBit, diameter: 0 }), 'diameter')
strictEqual(invalidTaperedBallField({ ...quarterInchBit, tipRadius: 0 }), 'tipRadius')
strictEqual(invalidTaperedBallField({ ...quarterInchBit, tipRadius: 0.125 }), 'tipRadius')
strictEqual(invalidTaperedBallField({ ...quarterInchBit, taperAngle: 0 }), 'taperAngle')
strictEqual(invalidTaperedBallField({ ...quarterInchBit, taperAngle: 90 }), 'taperAngle')
strictEqual(invalidTaperedBallField({ ...quarterInchBit, cuttingLength: profile.tanHeight * 0.5 }), 'cuttingLength')
strictEqual(invalidTaperedBallField({ ...quarterInchBit, cornerRadius: 0.05 }), 'cornerRadius')
strictEqual(invalidTaperedBallField({ type: 'flat_endmill', diameter: 0.25, tipRadius: 0.05 }), 'tipRadius')
strictEqual(invalidTaperedBallField({ type: 'flat_endmill', diameter: 0.25, taperAngle: 5 }), 'taperAngle')
strictEqual(invalidToolCutterProfileField({ type: 'flat_endmill', diameter: 0.25, cuttingLength: 1 }), 'cuttingLength')
strictEqual(invalidToolCutterProfileField({ type: 'bowl_tray', diameter: 0.5, cornerRadius: 0.1, cuttingLength: 0.5 }), null)
strictEqual(invalidToolCutterProfileField({ type: 'point_roundover', diameter: 0.5, cuttingLength: 0.5 }), null)

// 6. effectiveToolTipRadius
near(effectiveToolTipRadius({ radius: 0.125, taperedBall: profile }), 0.03125)
near(effectiveToolTipRadius({ radius: 0.125, tipRadius: 0.03125, type: 'tapered_ball_endmill' }), 0.03125)
near(effectiveToolTipRadius({ radius: 0.125, type: 'ball_endmill' }), 0.125)

// 7. Cross-section polyline starts at tip (0,0) and ends at outerRadius
const section = taperedBallSection(shortFlute)
strictEqual(section[0]?.radius, 0)
strictEqual(section[0]?.height, 0)
near(section[section.length - 1]!.radius, shortFlute.outerRadius)
near(section[section.length - 1]!.height, shortFlute.cuttingLength)

// 8. Policy: 3-axis milling finish_surface and linked rough_surface rest only
strictEqual(isToolCompatibleWithOperation({ type: 'tapered_ball_endmill' }, 'finish_surface'), true)
strictEqual(isToolCompatibleWithOperation({ type: 'tapered_ball_endmill' }, 'rough_surface'), true)
{
  const policyTool: Tool = {
    ...defaultTool('mm'),
    id: 'tb-policy',
    name: 'Policy Tapered Ball',
    type: 'tapered_ball_endmill',
    diameter: 6,
    tipRadius: 0.5,
    taperAngle: 5,
    cuttingLength: 20,
  }
  const policyProject = { ...newProject('Policy', 'mm'), tools: [policyTool] }
  const baseOp: Operation = {
    id: 'op-policy',
    name: 'Policy',
    kind: 'rough_surface',
    pass: 'rough',
    enabled: true,
    showToolpath: true,
    debugToolpath: false,
    target: { source: 'features', featureIds: [] },
    toolRef: policyTool.id,
    stepdown: 1,
    stepover: 0.4,
    feed: 1000,
    plungeFeed: 500,
    rpm: 12000,
    pocketPattern: 'offset',
    pocketAngle: 0,
    stockToLeaveRadial: 0,
    stockToLeaveAxial: 0,
    finishWalls: false,
    finishFloor: false,
    carveDepth: 1,
    maxCarveDepth: 1,
    cutDirection: 'conventional',
    machiningOrder: 'feature_first',
  }
  strictEqual(supportsTaperedBall(policyProject, baseOp), false, 'unchained rough_surface rejects tapered ball')
  strictEqual(cutterProfileToolError(policyProject, baseOp)?.code, 'noToolAssigned', 'preflight rejects tapered ball on unchained rough_surface')
  strictEqual(supportsTaperedBall(policyProject, { ...baseOp, chainLink: { rootId: 'r0', role: 'rest' } }), true, 'linked rough_surface rest accepts tapered ball')
  strictEqual(cutterProfileToolError(policyProject, { ...baseOp, chainLink: { rootId: 'r0', role: 'rest' } }), null, 'preflight accepts tapered ball on linked rough_surface rest')
  strictEqual(supportsTaperedBall(policyProject, { ...baseOp, kind: 'finish_surface', pass: 'finish' }), true, 'finish_surface accepts tapered ball')
}
for (const kind of [
  'pocket',
  'v_carve',
  'v_carve_medial',
  'edge_route_inside',
  'edge_route_outside',
  'surface_clean',
  'rotary_rough',
  'rotary_finish',
  'finish_surface_cleanup',
  'follow_line',
  'drilling',
  'plasma_profile',
] as const) {
  strictEqual(isToolCompatibleWithOperation({ type: 'tapered_ball_endmill' }, kind), false, `disallowed for ${kind}`)
}

// 9. Bundled tool library & custom export/import round-trip + units conversion
const libraryPath = fileURLToPath(new URL('../public/tool-library.json', import.meta.url))
const library = parseToolLibraryFile(JSON.parse(readFileSync(libraryPath, 'utf8')))
const bundledTapered = library.tools.filter((entry) => entry.type === 'tapered_ball_endmill')
strictEqual(bundledTapered.length, 5, 'expected 2 inch + 3 metric tapered ball presets')
for (const entry of bundledTapered) {
  strictEqual(invalidToolCutterProfileField(entry), null, `${entry.key} must be valid`)
  ok(taperedBallGeometry(entry) !== null, `${entry.key} must resolve a geometry profile`)
}
const exported = readCustomToolLibrary(serializeProjectToolLibrary(
  'Tapered',
  bundledTapered.map((entry, index) => ({ ...entry, id: `tb${index}` })),
))
strictEqual(exported.tools.length, 5)
throws(() => readCustomToolLibrary(JSON.stringify({
  name: 'Bad tapered',
  version: '1',
  tools: [{ ...bundledTapered[0], tipRadius: 0.125 }],
})), { reason: 'field', row: 1, field: 'tipRadius' })

// 10. Unit conversion scales tipRadius and cuttingLength, preserves taperAngle
const fullTool: Tool = {
  ...defaultTool('inch', 1),
  id: 't-tb',
  name: '1/16" 5° Tapered Ball',
  type: 'tapered_ball_endmill',
  diameter: 0.25,
  tipRadius: 0.03125,
  taperAngle: 5,
  cuttingLength: 1.25,
  defaultStepover: 0.12,
}
const converted = convertToolUnits(fullTool, 'mm')
near(converted.diameter, 6.35)
near(converted.tipRadius ?? 0, 0.79375)
strictEqual(converted.taperAngle, 5)
near(converted.cuttingLength ?? 0, 31.75)

// 11. 3D finish defaults scale stepover, scallop height, and waterline spacing by 2 * tipRadius
const baseProject = newProject('Tapered finish', 'inch')
baseProject.tools = [fullTool]
const finishOp = defaultOperationForTarget(
  baseProject,
  'finish_surface',
  'finish',
  { source: 'stock' },
  0,
  { tool: fullTool, toolRef: fullTool.id },
)
strictEqual(supportsTaperedBall(baseProject, finishOp), true)
near(toolDefaultStepover(fullTool), 0.12 * (0.0625 / 0.25))
near(finishOp.stepover * fullTool.diameter, 0.12 * 0.0625)
near(finishOp.waterlineMicroStepover ?? 0, 0.12 * 0.0625)
ok((finishOp.finishScallopHeight ?? 0) > 0, 'finishScallopHeight is seeded from tipRadius')

// 12. Format 3.6 & taperedBallToolState legacy-reader safeguard round-trip
baseProject.operations = [finishOp]
const store = useProjectStore.getState()
store.openProjectFromText(JSON.stringify(baseProject), null)
const savedJson = store.saveProject()
const savedRaw = JSON.parse(savedJson) as { version: string; operations: Array<Record<string, unknown>> }
strictEqual(savedRaw.version, TAPERED_BALL_PROJECT_VERSION)
strictEqual(savedRaw.operations[0]?.toolRef, null, 'legacy readers see null toolRef')
strictEqual(savedRaw.operations[0]?.enabled, false, 'legacy readers see disabled op')
ok(savedRaw.operations[0]?.taperedBallToolState !== undefined, 'taperedBallToolState written')
const decoded = decodeProjectFormat(savedRaw)
strictEqual(decoded.project.version, TAPERED_BALL_PROJECT_VERSION)
strictEqual(decoded.project.operations[0]?.toolRef, fullTool.id)
strictEqual(decoded.project.operations[0]?.enabled, true)

console.log('taperedBallGeometry tests passed')
