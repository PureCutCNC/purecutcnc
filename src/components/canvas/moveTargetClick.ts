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

import type { OperationDimEdit } from './manualEntry'

/** The distance field of an open Move or Copy. */
export type MoveDistanceEdit = Extract<OperationDimEdit, { kind: 'move' | 'copy' }>

export function isMoveDistanceEdit(edit: OperationDimEdit | null): edit is MoveDistanceEdit {
  return edit?.kind === 'move' || edit?.kind === 'copy'
}

/**
 * What a canvas click does once a Move or Copy has its from point (#1621).
 *
 * - `finish`: the clicked point is the target.
 * - `confirm`: the clicked point is the target, and the panel shows the
 *   distance without focusing it. A finger or pen has no preview before it
 *   touches the canvas and usually no Tab key, so this is where it can still
 *   enter a distance. Another tap picks a new target.
 * - `apply`: the distance being edited is used, as the preview draws it.
 * - `ignore`: the target is set and the panel asks for the number of copies.
 */
export type MoveTargetClick = 'finish' | 'confirm' | 'apply' | 'ignore'

export function resolveMoveTargetClick(
  pointerType: string | null,
  hasTarget: boolean,
  edit: OperationDimEdit | null,
): MoveTargetClick {
  const direct = pointerType === 'touch' || pointerType === 'pen'
  if (!hasTarget) return direct ? 'confirm' : 'finish'
  if (!isMoveDistanceEdit(edit)) return 'ignore'
  return direct && edit.shownOnly ? 'confirm' : 'apply'
}
