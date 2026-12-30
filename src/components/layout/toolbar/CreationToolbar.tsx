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

import { useProjectStore } from '../../../store/projectStore'
import { AlignmentActions, DistributionActions } from './AlignmentActions'
import { BackdropEditActions } from './BackdropEditActions'
import { CreationActions } from './CreationActions'
import { FeatureEditActions } from './FeatureEditActions'
import { ShapeToolActions } from './ShapeToolActions'
import { ToolbarDialog } from './ToolbarDialog'
import { ToolbarExpandButton } from './ToolbarExpandButton'
import { useToolbarState } from './useToolbarState'
import type { CreationToolbarProps, ToolbarProps } from './shared'

export function CreationToolbar({
  onZoomToModel,
  onImportComplete,
  layout = 'horizontal',
}: Pick<ToolbarProps, 'onZoomToModel' | 'onImportComplete'> & CreationToolbarProps) {
  const toolbar = useToolbarState(onZoomToModel, onImportComplete)

  return (
    <>
      <div className={`toolbar toolbar--creation toolbar--${layout}`}>
        {layout === 'vertical' && <ToolbarExpandButton variant="toolbar" />}
        <CreationActions
          pendingShape={toolbar.pendingShape}
          creationTarget={toolbar.creationCommands.creationTarget}
          tooltipSide={layout === 'vertical' ? 'right' : 'bottom'}
          onCreationTargetChange={toolbar.creationCommands.setCreationTarget}
          onRect={toolbar.creationCommands.shapeCommands[0].onActivate}
          onCircle={toolbar.creationCommands.shapeCommands[1].onActivate}
          onEllipse={toolbar.creationCommands.shapeCommands[2].onActivate}
          onPolygon={toolbar.creationCommands.shapeCommands[3].onActivate}
          onSpline={toolbar.creationCommands.shapeCommands[4].onActivate}
          onComposite={toolbar.creationCommands.shapeCommands[5].onActivate}
          onText={toolbar.creationCommands.shapeCommands[6].onActivate}
          onSlot={toolbar.creationCommands.shapeCommands[7].onActivate}
          onNgon={toolbar.creationCommands.shapeCommands[8].onActivate}
          onGear={toolbar.creationCommands.shapeCommands[9].onActivate}
          onRoundRect={toolbar.creationCommands.shapeCommands[10].onActivate}
          onChamferRect={toolbar.creationCommands.shapeCommands[11].onActivate}
        />
        <ShapeToolActions
          pendingShapeAction={toolbar.sketchCommands.boolean.join.active ? 'join' : toolbar.sketchCommands.boolean.cut.active ? 'cut' : null}
          hasCannedSelection={toolbar.sketchCommands.predicates.hasCannedSelectedFeatures}
          tooltipSide={layout === 'vertical' ? 'right' : 'bottom'}
          onJoin={toolbar.sketchCommands.boolean.join.onActivate}
          onCut={toolbar.sketchCommands.boolean.cut.onActivate}
        />
        <FeatureEditActions
          enabled={toolbar.sketchCommands.predicates.hasSelectedFeatures}
          hasLockedSelection={toolbar.sketchCommands.predicates.hasLockedSelectedFeatures}
          hasClosedSelection={toolbar.sketchCommands.predicates.hasOffsetEligibleSelectedFeatures}
          hasCannedSelection={toolbar.sketchCommands.predicates.hasCannedSelectedFeatures}
          hasRotaryCannedSelection={toolbar.sketchCommands.predicates.hasRotaryCannedSelectedFeatures}
          rotaryCannedShapeLabelKey={toolbar.sketchCommands.predicates.rotaryCannedShapeLabelKey}
          pendingMoveMode={toolbar.sketchCommands.transform.move.active ? 'move' : toolbar.sketchCommands.transform.copy.active ? 'copy' : null}
          pendingTransformMode={toolbar.sketchCommands.transform.resize.active ? 'resize' : toolbar.sketchCommands.transform.rotate.active ? 'rotate' : toolbar.sketchCommands.transform.mirror.active ? 'mirror' : null}
          pendingOffset={toolbar.sketchCommands.boolean.offset.active}
          tooltipSide={layout === 'vertical' ? 'right' : 'bottom'}
          onCopy={toolbar.sketchCommands.transform.copy.onActivate}
          onMove={toolbar.sketchCommands.transform.move.onActivate}
          onDelete={toolbar.sketchCommands.transform.delete.onActivate}
          onResize={toolbar.sketchCommands.transform.resize.onActivate}
          onRotate={toolbar.sketchCommands.transform.rotate.onActivate}
          onMirror={toolbar.sketchCommands.transform.mirror.onActivate}
          onOffset={toolbar.sketchCommands.boolean.offset.onActivate}
          onConstraint={toolbar.sketchCommands.constraint.onActivate}
          constraintActive={toolbar.sketchCommands.constraint.active}
        />
        <AlignmentActions
          enabled={toolbar.sketchCommands.predicates.canAlignSelectedFeatures}
          tooltipSide={layout === 'vertical' ? 'right' : 'bottom'}
          onAlign={toolbar.sketchCommands.arrange.alignFeature}
        />
        <DistributionActions
          enabled={toolbar.sketchCommands.predicates.hasSelectedFeatures}
          tooltipSide={layout === 'vertical' ? 'right' : 'bottom'}
          canDistributeEvenly={toolbar.sketchCommands.predicates.canDistributeSelectedFeatures}
          canCreatePattern={toolbar.sketchCommands.predicates.canCreateFeatureDistribution}
          onDistribute={toolbar.sketchCommands.arrange.distributeFeatures}
          onCreatePattern={toolbar.sketchCommands.arrange.startFeatureDistribution}
          canLayOutText={toolbar.sketchCommands.predicates.canLayOutText}
          onLayOutText={toolbar.sketchCommands.arrange.startTextLayout}
          canNest={toolbar.sketchCommands.predicates.canNest}
          onNest={toolbar.sketchCommands.arrange.startNest}
        />
        <BackdropEditActions
          enabled={toolbar.hasSelectedBackdrop}
          pendingMoveMode={toolbar.pendingMove?.entityType === 'backdrop' && toolbar.pendingMove.mode === 'move' ? 'move' : null}
          pendingTransformMode={toolbar.pendingTransform?.entityType === 'backdrop' && toolbar.pendingTransform.mode !== 'mirror' ? toolbar.pendingTransform.mode : null}
          tooltipSide={layout === 'vertical' ? 'right' : 'bottom'}
          onMove={toolbar.handleBackdropMove}
          onDelete={toolbar.handleBackdropDelete}
          onResize={toolbar.handleBackdropResize}
          onRotate={toolbar.handleBackdropRotate}
        />
      </div>
      <ToolbarDialog
        showNewProjectDialog={toolbar.showNewProjectDialog}
        showImportProjectDialog={toolbar.showImportProjectDialog}
        showImportDialog={toolbar.showImportDialog}
        showTextDialog={toolbar.showTextDialog}
        onCloseNewProject={() => {
          toolbar.setNameVal(useProjectStore.getState().project.meta.name)
          toolbar.setEditingName(false)
          toolbar.setShowNewProjectDialog(false)
        }}
        onCloseImportProject={() => toolbar.setShowImportProjectDialog(false)}
        onCloseImport={() => toolbar.setShowImportDialog(false)}
        onCloseText={() => toolbar.setShowTextDialog(false)}
        onConfirmText={toolbar.confirmTextTool}
        onImportComplete={onImportComplete}
      />
    </>
  )
}
