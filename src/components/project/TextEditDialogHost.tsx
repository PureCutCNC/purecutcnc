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
 * The one Edit text dialog (issue #1325). Properties, the feature context menu
 * and a canvas double-click publish a request to `textEditRequestStore`; this
 * host opens `TextToolDialog` on that run's current values and commits the
 * change through `updateFeature`, so every entry point is one write and one
 * undo step (issue #1112).
 */

import { useProjectStore } from '../../store/projectStore'
import { useTextEditRequestStore } from '../../store/textEditRequestStore'
import { resolveFeatureInstance } from '../../store/helpers/resolveFeatures'
import { textLetterHeight } from '../../text'
import { TextToolDialog } from './TextToolDialog'

export function TextEditDialogHost() {
  const featureId = useTextEditRequestStore((state) => state.featureId)
  const clearTextEdit = useTextEditRequestStore((state) => state.clearTextEdit)
  const project = useProjectStore((state) => state.project)
  const updateFeature = useProjectStore((state) => state.updateFeature)

  const feature = featureId ? resolveFeatureInstance(project, featureId) : null
  const text = feature?.kind === 'text' ? feature.text : null
  if (!featureId || !feature || !text) return null

  return (
    <TextToolDialog
      // A new run reopens the dialog from that run's values.
      key={featureId}
      mode="edit"
      initial={{
        text: text.text,
        style: text.style,
        fontId: text.fontId,
        size: text.size,
        operation: feature.operation,
        stencil: text.stencil ?? null,
      }}
      letterHeight={textLetterHeight(feature)}
      onClose={clearTextEdit}
      onConfirm={(config) => {
        updateFeature(featureId, {
          text: {
            text: config.text,
            style: config.style,
            fontId: config.fontId,
            size: config.size,
            ...(config.stencil ? { stencil: config.stencil } : {}),
          },
          operation: config.operation,
        })
        clearTextEdit()
      }}
    />
  )
}
