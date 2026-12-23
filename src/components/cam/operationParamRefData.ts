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

import type { camEn } from '../../i18n/locales/en/cam'
import { camT } from './camI18n'

export const OPERATION_PARAM_REF_KINDS = [
  'stepdown',
  'scallopHeight',
  'stepover',
  'edgeStrategy',
  'trochoidalCutWidth',
  'trochoidalAdvance',
  'maxDepth',
  'retractHeight',
  'peckDepth',
  'feed',
  'plungeFeed',
  'entryStrategy',
  'entryRampAngle',
  'entryHelixDiameter',
  'xyLeadStrategy',
  'slotFeed',
  'engagementMode',
  'rpm',
  'dwell',
  'cutDirection',
  'pattern',
  'machiningOrder',
  'movesBetweenCuts',
  'rasterAngle',
  'cornerRelief',
  'finishWalls',
  'finishFloor',
  'stockRadial',
  'stockAxial',
  'passes',
  'rotaryChuckSupport',
  'rotaryTailSupport',
  'adaptiveSpacing',
  'adaptiveRefinement',
  'maxRings',
  'drillType',
  'countersinkDiameter',
  'plasmaSide',
  'plasmaReverse',
  'plasmaLeadIn',
  'plasmaLeadInLength',
  'plasmaLeadOut',
  'plasmaLeadOutLength',
  'plasmaStart',
] as const

export type OperationParamRefKind = typeof OPERATION_PARAM_REF_KINDS[number]

const OP_PARAM_REF_KEY: Record<OperationParamRefKind, keyof typeof camEn> = {
  stepdown: 'cam.paramRef.stepdown',
  scallopHeight: 'cam.paramRef.scallopHeight',
  stepover: 'cam.paramRef.stepover',
  edgeStrategy: 'cam.paramRef.edgeStrategy',
  trochoidalCutWidth: 'cam.paramRef.trochoidalCutWidth',
  trochoidalAdvance: 'cam.paramRef.trochoidalAdvance',
  maxDepth: 'cam.paramRef.maxDepth',
  retractHeight: 'cam.paramRef.retractHeight',
  peckDepth: 'cam.paramRef.peckDepth',
  feed: 'cam.paramRef.feed',
  plungeFeed: 'cam.paramRef.plungeFeed',
  entryStrategy: 'cam.paramRef.entryStrategy',
  entryRampAngle: 'cam.paramRef.entryRampAngle',
  entryHelixDiameter: 'cam.paramRef.entryHelixDiameter',
  xyLeadStrategy: 'cam.paramRef.xyLeadStrategy',
  slotFeed: 'cam.paramRef.slotFeed',
  engagementMode: 'cam.paramRef.engagementMode',
  rpm: 'cam.paramRef.rpm',
  dwell: 'cam.paramRef.dwell',
  cutDirection: 'cam.paramRef.cutDirection',
  pattern: 'cam.paramRef.pattern',
  machiningOrder: 'cam.paramRef.machiningOrder',
  movesBetweenCuts: 'cam.paramRef.movesBetweenCuts',
  rasterAngle: 'cam.paramRef.rasterAngle',
  cornerRelief: 'cam.paramRef.cornerRelief',
  finishWalls: 'cam.paramRef.finishWalls',
  finishFloor: 'cam.paramRef.finishFloor',
  stockRadial: 'cam.paramRef.stockRadial',
  stockAxial: 'cam.paramRef.stockAxial',
  passes: 'cam.paramRef.passes',
  rotaryChuckSupport: 'cam.paramRef.rotaryChuckSupport',
  rotaryTailSupport: 'cam.paramRef.rotaryTailSupport',
  adaptiveSpacing: 'cam.paramRef.adaptiveSpacing',
  adaptiveRefinement: 'cam.paramRef.adaptiveRefinement',
  maxRings: 'cam.paramRef.maxRings',
  drillType: 'cam.paramRef.drillType',
  countersinkDiameter: 'cam.paramRef.countersinkDiameter',
  plasmaSide: 'cam.paramRef.plasmaSide',
  plasmaReverse: 'cam.paramRef.plasmaReverse',
  plasmaLeadIn: 'cam.paramRef.plasmaLeadIn',
  plasmaLeadInLength: 'cam.paramRef.plasmaLeadInLength',
  plasmaLeadOut: 'cam.paramRef.plasmaLeadOut',
  plasmaLeadOutLength: 'cam.paramRef.plasmaLeadOutLength',
  plasmaStart: 'cam.paramRef.plasmaStart',
}

export function operationParamRefLabel(kind: OperationParamRefKind): string {
  return camT(OP_PARAM_REF_KEY[kind])
}
