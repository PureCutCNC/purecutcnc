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

/** Verify's heavy-cut advice (issue #1479): cuts too deep and too wide for one pass. */

import { MODEL_DEVIATION_CLASSES, type ModelVerificationResult } from '../../engine/simulation/modelDeviation'
import type { VerifyFindingCellOverlay, VerifyOperationReport } from './verifyRun'

/** Overlay code of a selected heavy cut; the codes below it are in `verifyRun.ts` and `verifyStock.ts`. */
export const VERIFY_CELL_HEAVY_CUT = MODEL_DEVIATION_CLASSES.length + 4

/** List each heavy cut under the operation that makes it, or say the grid is too coarse to judge. */
export function addHeavyCutAdvice(
  model: Extract<ModelVerificationResult, { status: 'verified' }>,
  reports: ReadonlyMap<string, VerifyOperationReport>,
  unverifiedOperations: ReadonlySet<string>,
  findingCells: Map<string, VerifyFindingCellOverlay>,
): void {
  const reportOf = (item: number) => {
    const operationId = model.operationIds[item]
    return unverifiedOperations.has(operationId) ? undefined : reports.get(operationId)
  }
  for (const cut of model.heavyCut.cuts) {
    const entry = reportOf(cut.item)
    if (!entry) continue
    const id = `advice:heavyCut:${entry.operationId}`
    entry.findings.push({
      id, kind: 'heavyCut', tier: 'advice', operationId: entry.operationId, size: cut.depth, depthLimit: cut.limit,
      area: cut.area, at: cut.at, bounds: cut.bounds, zRange: cut.zRange,
    })
    findingCells.set(id, { code: VERIFY_CELL_HEAVY_CUT, cells: cut.cells })
  }
  for (const item of model.heavyCut.unjudged) {
    const entry = reportOf(item)
    if (entry) entry.heavyCutUnjudged = true
  }
}
