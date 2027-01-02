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

import { warningsEn } from './locales/en/warnings'
import { warningsZhCN } from './locales/zh-CN/warnings'
import { interpolate } from './catalog'
import { resetI18nStoreForTests, setActiveLocale } from './store'
import { toolpathWarningText } from './warningText'
import type { ToolpathWarning, ToolpathWarningCode } from '../engine/toolpaths/warningCodes'

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

// A value of the union type used purely to force this test to fail to
// compile if the union and this list drift apart: every member listed here
// is checked against the catalog, and the exhaustiveness helper below
// ensures the list IS the union.
const ALL_CODES = [
  'plasmaTopOnly', 'plasmaHoleBeforePart', 'plasmaPartialDepth', 'plasmaStraightLead',
  'plasmaInvalid', 'plasmaOpenPath', 'plasmaNoLead', 'plasmaSmallHole', 'plasmaCentrePierce', 'plasmaLeadOutOmitted',
  'plasmaOutlineBeforeHole',
  'finishScallopHeightOutOfRange', 'finishSlopeInvalid', 'finishSlopeEmpty', 'finishSlopeTooComplex',
  'targetsMissingOrWrongRole', 'closedProfilesOnly', 'bandEmptySubject', 'bandNoRegions', 'resolverNoBands',
  'regionExtendedBySubtractDepth',
  'subtractChainLimitReached',
  'resolverOnlyInsideEdge', 'resolverOnlyPocketVcarve', 'resolverNoValidKindTargets', 'resolverNoValidSubtracts', 'resolverNoTargets',
  'cutDepthExceedsToolMax', 'cutDepthExceedsToolMaxForFeature',
  'entryStrategyFallback', 'entryHelixDiameterClamped', 'debug',
  'xyLeadUnsupported', 'xyLeadRegionMask', 'xyLeadNoViablePath', 'xyLeadNeedsRampedEntry',
  'pointRoundoverInvalidGeometry', 'pointRoundoverDirectOnly',
  'bowlTrayInvalidGeometry', 'taperedBallInvalidGeometry', 'bowlTrayMillingOperationOnly', 'bowlTrayEngravingProfile', 'bowlTrayTrochoidalGrooveFloor', 'bowlTrayPocketEntry', 'bowlTrayStepover',
  'noToolAssigned', 'vBitAngleRange', 'maxCarveDepthPositive', 'toolDiameterPositive', 'stepdownPositive',
  'targetsNotFound', 'targetsMissing', 'targetsNoGeometry', 'stepoverRatioRange', 'operationStepoverRatioRange',
  'rotaryStepdownBelowMinimum', 'rotaryWorkBudgetExceeded', 'rotaryFinishWithoutRough',
  'vcarveMedialWrongKind', 'vcarveMedialNeedsVBit', 'vcarveBandNoDepth', 'vcarveDegenerateRegion',
  'vcarveSamplingBudget', 'vcarveNoMedialAxis', 'vcarveMedialNoMoves',
  'vcarveWrongKind', 'vcarveNeedsVBit', 'contourSpacingPositive', 'vBitInvalidSlope', 'vcarveNoMoves',
  'edgeRouteWrongKind', 'edgeRouteNoTargets', 'edgeRouteNoValidTargets',
  'edgeTrochoidalWidthTooSmall', 'edgeTrochoidalWidthNarrow', 'edgeTrochoidalWidthLeavesCore',
  'edgeTrochoidalAdvanceRange',
  'edgeTrochoidalParametersInvalid', 'edgeTrochoidalEntryStrategyUnsupported',
  'edgeTrochoidalInvalidGuide', 'edgeTrochoidalAdvanceDegenerate',
  'edgeTrochoidalMoveBudget', 'edgeTrochoidalEntryBudget',
  'edgeTrochoidalTabsRequireHelix', 'edgeTrochoidalTabUnsafe', 'edgeTrochoidalSmoothTabFallback',
  'edgeVerticalOvercut', 'edgeVerticalOvercutInvalid',
  'edgeTrochoidalSkippedSpan',
  'edgeTrochoidalNoSurvivingSpan', 'edgeTrochoidalSafetyCheck',
  'carveTrochoidalWidthTooSmall', 'carveTrochoidalWidthNarrow', 'carveTrochoidalWidthLeavesCore',
  'carveTrochoidalAdvanceRange', 'carveTrochoidalEntryStrategyUnsupported',
  'carveTrochoidalInvalidGuide', 'carveTrochoidalAdvanceDegenerate',
  'carveTrochoidalMoveBudget', 'carveTrochoidalEntryBudget',
  'carveTrochoidalNeedsConstantDiameterTool',
  'edgeNoCombinedContour', 'edgeFeatureNoCutDepth', 'edgeBandNoCutDepth',
  'edgeNoContourForFeature', 'edgeRouteBlockedByParts', 'edgeContinuousRampInterrupted', 'edgeNoInsideContour', 'edgeClosedProfilesOnly',
  'surface3dNeedsModel', 'surface3dNotMesh', 'surface3dLoadFailed', 'surface3dStockToLeaveTooLarge',
  'surface3dDegenerateBoundary', 'surface3dModelBelowStock', 'surface3dNoDepthInPocket', 'surface3dNoStepLevels', 'surface3dOpenMesh',
  'surface3dFloorCollapsed', 'surface3dNoLevels', 'surface3dMeshTooDense', 'surface3dFollowCleanupIncomplete',
  'tabOnlyEdgeRoute', 'tabsOverlapAmbiguous', 'tabNoIntersect', 'tabAboveStockTop', 'tabBelowStockBottom',
  'tabInvalidZRange', 'tabOutsideCutZ', 'tabsOutsideCutZ', 'tabsOutsideCutZList', 'tabsOutsideCutZListMore',
  'tabsBlockFinalDepth',
  'cornerReliefCornerTooTight', 'cornerReliefNoWallPath', 'cornerReliefCornerNotCut',
  'cornerReliefCornerObstructed', 'cornerReliefNoStepdown',
  'surfaceNoCleanupRegion', 'surfaceNoCleanupSegments', 'surfaceNoOffsetContours', 'surfaceFinishBothDisabled',
  'surfaceCleanWrongKind', 'surfaceCleanNoTargets', 'surfaceCleanNoValidTargets',
  'surfaceBandNoFinishDepth', 'surfaceBandNoRoughDepth', 'surfaceNoFinishContours',
  'surfaceTargetsWrongRole', 'surfaceClosedProfilesOnly', 'surfaceNoBands',
  'drillBottomAboveTop', 'drillSkippedUnderClamp', 'drillNoCenter', 'drillNoTargets', 'drillWrongKind', 'drillNoValidCircles',
  'drillPeckDepthPositive', 'drillNotDrillBit', 'drillHelicalToolUnsupported',
  'drillHelicalBoreTooSmall', 'drillHelicalBoreTooLarge', 'drillHelicalBoreUnmachinable', 'drillTargetsNotCircles',
  'drillRetractBelowStockTop',
  'drillCountersinkNeedsVBit', 'drillCountersinkDiameterPositive', 'drillCountersinkExceedsToolDiameter',
  'drillCountersinkDepthExceedsToolMax', 'drillCountersinkNotLargerThanHole',
  'carveDepthClamped', 'carveNotEnoughGeometry', 'carveDepthPositive', 'carveNoTargets', 'carveWrongKind',
  'carveNoValidTargets', 'carveNeighbourTrimmed', 'carveNeighbourTrimmedSpan', 'carveNeighbourTrimmedAway',
  'restOnlyEdgeRoute', 'restOnlyPocket', 'restNoValidOutsideTargets',
  'clampCrossedOne', 'clampCrossedMany', 'layerGap', 'layerReleased', 'layerSupportIncomplete', 'layerTabLost', 'surfacePreparation', 'surfacePreparationMultiple', 'drillSlopedEntry', 'drillNoMaterial', 'shapedSupport', 'bandBlocked', 'modelTravelLimitExceeded', 'clampTravelLimitExceeded', 'clampBlockedCut',
  'finishNeedsModel', 'finishNotMesh', 'finishNoDepthInPocket',
  'taperedBallShankClearance',
  'waterlineRefinementCoarsened', 'waterlineRefinementTruncated',
  'surfaceHeightMapReduced', 'surfaceSilhouetteDegenerate', 'constantScallopResolutionTooCoarse', 'constantScallopEmpty',
  'cleanupStockToLeaveOffsets', 'cleanupNoContours',
  'pocketNoFloorRegion', 'pocketNoFloorSegments', 'pocketWallCornerCleanupFallback',
  'pocketFinishIslandWallTooTight',
  'aroundStockMismatch', 'aroundCentreline', 'aroundCutReachesCentreline',
  'rotaryToolUnsupported', 'rotaryBelowCentreline', 'rotaryNoRoom', 'rotaryModelOutsideBar',
  'rotaryStockToLeaveInvalid',
  'setupTargetNotThrough', 'setupFlipAxisMismatch', 'postMixedSetups', 'postSetupOperationRefused',
  'workholdingDiameter', 'workholdingPlacement', 'ordinaryClampOverlap',
  'squareSheetNotTurned', 'squareSheetOnFlats',
  'postSetupNoRegistration', 'exportMachineTypeMismatch', 'exportMachineMissingRotaryAxis', 'exportMachineTemplateInvalid',
  'postPlasmaOperationSkipped', 'postPlasmaCutSkipped', 'postPlasmaMaterialMissing', 'postPlasmaCutFeedMissing', 'postPlasmaPlungeFeedMissing', 'postPlasmaSafeHeightMissing', 'postNoToolChangeCommands', 'postWcsNullSelect', 'postToolChangesDisabled',
  'postInvalidToolNumber', 'postToolNumberCollision', 'postNoCoolantCommands', 'postCannedCycleUnsupported',
  'postRotaryNoAxis', 'postRotaryNoInverseTime', 'postRotaryBorrowedAxisTravel', 'postRotaryNeedsRoundStock',
  'postRotaryAngleNotEstablished', 'postGSenderBorrowedYWord', 'postGSenderGeneratedYWord',
  'postGSenderBarAlongX', 'postRotaryTemplateUsesBorrowedAxis', 'postRotaryDrillNotExpanded',
  'postRotaryAxisMismatch', 'postRotaryInchUnits',
  'postRotarySquareTurnBelowEnvelope', 'postSquareAroundToolpathStale', 'postRotaryTurnWithoutClearance',
  'postArcNoCapability', 'postArcFallbackLinear',
  'replayNoTool', 'bookletNoTool', 'bookletNoToolpath',
  'flatBottomTargetUnavailable', 'flatBottomAmbiguousPocket', 'flatBottomWallDepthInvalid', 'flatBottomWallIncomplete',
  'flatBottomNeedsVBit', 'flatBottomNeedsFlatTool', 'flatBottomClearanceToolDepth', 'flatBottomFloorUnreachable',
  'restOperationNotFound', 'restChainInvalidLink', 'restChainInvalidPass', 'restChainSmallerTool', 'restChainMissingPrerequisite', 'restNothingToCut', 'restOnlyPocketEdgeTargets', 'restTrochoidalUnsupported',
  'pocketTrochoidalInvalidGuide', 'pocketTrochoidalMoveBudget', 'pocketTrochoidalEntryBudget',
  'pocketTrochoidalWidthTooSmall', 'pocketTrochoidalWidthLeavesCore', 'pocketTrochoidalAdvanceDegenerate',
  'pocketTrochoidalStepoverHigh', 'pocketTrochoidalCornerReliefUnsupported', 'pocketTrochoidalTightSpot',
] as const satisfies readonly ToolpathWarningCode[]

// Exhaustiveness both ways: the list is assignable to the union (satisfies
// above) and the union is assignable to the list's member type (below), so
// adding a code without listing it here fails to compile.
type ListedCode = (typeof ALL_CODES)[number]
const exhaustive: readonly ListedCode[] = [] as readonly ToolpathWarningCode[]
void exhaustive

// Every code has an English message and (via the zh module's Record type) a
// Chinese one; assert the runtime maps agree too.
for (const code of ALL_CODES) {
  const key = `warnings.${code}`
  assert(key in warningsEn, `en warnings catalog covers ${key}`)
  assert(key in warningsZhCN, `zh-CN warnings catalog covers ${key}`)
}

// No orphans: every warnings.* key (except the moveKind word table) matches
// a code in the union.
const codeSet = new Set<string>(ALL_CODES)
/** Word tables the warnings inject by id (see `warningText.ts`). */
const WORD_TABLES = ['warnings.moveKind.', 'warnings.neighbour.', 'warnings.side.']
for (const key of Object.keys(warningsEn)) {
  if (WORD_TABLES.some((prefix) => key.startsWith(prefix))) continue
  const code = key.slice('warnings.'.length)
  assert(codeSet.has(code), `catalog key ${key} corresponds to a ToolpathWarningCode`)
}

// The two rotary refusals added by #1045 slice O name the operation and say
// what to change, so the message is actionable rather than a generic range.
assert(
  interpolate(warningsEn['warnings.rotaryStepdownBelowMinimum'], { operation: 'Rotary rough' })
    .startsWith('Rotary rough: the stepdown is below 0.01 mm'),
  'the below-minimum stepdown message names the operation and the minimum',
)
assert(
  interpolate(warningsEn['warnings.rotaryWorkBudgetExceeded'], { operation: 'Rotary rough' })
    .startsWith('Rotary rough: this would generate too many moves'),
  'the work-budget message names the operation and the remedy',
)
// The 2026-10-22 finish advisory names the operation and states the consequence
// without claiming a refusal; since #1112 decision 7.11 it names the uncovered
// model instead of saying "this model".
assert(
  interpolate(warningsEn['warnings.rotaryFinishWithoutRough'], { operation: 'Rotary finish', model: 'Turn 2' })
    === 'Rotary finish: no earlier rough for Turn 2 comes before this finish in the setup; it will cut to full depth in one pass.',
  'the finish-without-rough advisory names the operation, the uncovered model and the consequence',
)

// The Follow line's neighbour keep-out (#1112 rt6-e) names the line, the
// distance, the material kept clear of and the end of the line it stopped at —
// and the last two are words, so they follow the language with the rest.
const neighbourWarning: ToolpathWarning = {
  code: 'carveNeighbourTrimmed',
  params: { name: 'Thread', distance: '0.033', units: 'in', neighbour: 'Hex', sideId: 'start' },
}
assert(
  toolpathWarningText(neighbourWarning)
    === 'Thread: stopped 0.033 in short of Hex at the start so the cutter does not cut into it.',
  'the neighbour warning reads as the report asked for it',
)
const barWarning: ToolpathWarning = {
  code: 'carveNeighbourTrimmed',
  params: { name: 'Thread', distance: '0.02', units: 'mm', neighbourId: 'bar', sideId: 'end' },
}
assert(
  toolpathWarningText(barWarning)
    === 'Thread: stopped 0.02 mm short of the uncut bar at the end so the cutter does not cut into it.',
  'the uncut bar is a translated word, not an English name baked into the engine',
)
setActiveLocale('de')
assert(
  toolpathWarningText(barWarning)
    === 'Thread: endet 0.02 mm vor dem ungeschnittenen Rohteil am Ende, damit der Fräser nicht hineinschneidet.',
  'the German message translates both nested words',
)
resetI18nStoreForTests()

// A list param is joined at display time in the active language (#1112 C2),
// not with a comma the engine baked in: switching language changes the
// conjunction while the operation and model names stay verbatim.
const multiModelWarning: ToolpathWarning = {
  code: 'rotaryFinishWithoutRough',
  params: { operation: 'Rotary finish', model: ['Model', 'Second'] },
}
assert(
  toolpathWarningText(multiModelWarning)
    === 'Rotary finish: no earlier rough for Model and Second comes before this finish in the setup; it will cut to full depth in one pass.',
  'English joins the uncovered models with "and" at display time',
)
setActiveLocale('de')
assert(
  toolpathWarningText(multiModelWarning).includes('Model und Second'),
  'German joins the same list with "und" without regenerating the warning',
)
resetI18nStoreForTests()

// The debug passthrough renders its text verbatim in both locales.
const debugWarning: ToolpathWarning = { code: 'debug', params: { text: 'Debug: xyz 42' } }
assert(
  interpolate(warningsEn['warnings.debug'], { text: 'Debug: xyz 42' }) === 'Debug: xyz 42',
  'en debug passthrough',
)
assert(
  interpolate(warningsZhCN['warnings.debug'], { text: 'Debug: xyz 42' }) === 'Debug: xyz 42',
  'zh debug passthrough',
)
assert(toolpathWarningText(debugWarning) === 'Debug: xyz 42', 'the mapper keeps the debug text verbatim')

console.log('warnings coverage tests passed')
