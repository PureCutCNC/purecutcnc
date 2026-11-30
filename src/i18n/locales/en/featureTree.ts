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
 * Feature-tree namespace: tree section/row labels, empty states, TreeRow
 * component tooltips/badges, operation names and descriptions, the properties
 * panel, the feature context menu, and the Z-range slider.
 *
 * Keys are permanent identifiers: renaming one orphans it in every custom
 * language pack, so treat renames as breaking and only do them deliberately.
 */
export const featureTreeEn = {
  // ── Tree section labels ──
  'featureTree.modelPlacement.edit': 'Edit model placement…',
  'featureTree.modelPlacement.title': 'Model placement',
  'featureTree.modelPlacement.back': 'Back',
  'featureTree.modelPlacement.positionHeading': 'Position',
  'featureTree.modelPlacement.orientHeading': 'Orient',
  'featureTree.modelPlacement.rotate': 'Rotate X/Y/Z',
  'featureTree.modelPlacement.rotateDescription': 'Set angles, turn by 90°, or reset orientation.',
  'featureTree.modelPlacement.centerDescription': 'Center the footprint on the stock.',
  'featureTree.modelPlacement.centerZDescription': 'Center through the stock thickness.',
  'featureTree.modelPlacement.positionDescription': 'Place the footprint by point or X/Y coordinates.',
  'featureTree.modelPlacement.alignDescription': 'Straighten a reference line to stock X or Y in the sketch.',
  'featureTree.modelPlacement.alignZDescription': 'Point the model’s Z axis along stock X or Y in 3D.',
  'featureTree.modelPlacement.layFlatDescription': 'Automatically seat the underside on the stock bottom.',
  'featureTree.modelPlacement.layFlat': 'Lay flat',
  'featureTree.modelPlacement.layPreparing': 'Preparing the preview…',
  'featureTree.modelPlacement.layPreview': 'Review the model seated at the base of the stock.',
  'featureTree.modelPlacement.layDropped': 'No clear flat underside found. The model keeps its current angle and moves to first contact with the stock bottom.',
  'featureTree.modelPlacement.layFailed': 'Could not prepare the preview.',
  'featureTree.modelPlacement.layOverhang': 'Model extends beyond the stock in XY or Z.',
  'featureTree.modelPlacement.layIndependent': 'Applying will make the selected linked models independent. Their other copies keep their current shape and position.',
  'featureTree.modelPlacement.layConfirm': 'Make independent and apply',
  'featureTree.modelPlacement.center': 'Center X/Y',
  'featureTree.modelPlacement.centerZ': 'Center Z',
  'featureTree.modelPlacement.alignZ': 'Align model Z',
  'featureTree.modelPlacement.alignZGuide': 'Choose the stock direction for the model’s +Z arrow.',
  'featureTree.modelPlacement.alignZReference': 'Reference body',
  'featureTree.modelPlacement.alignZFailed': 'Could not align the model’s Z axis.',
  'featureTree.modelPlacement.overhangZ': 'Model is taller than the stock.',
  'featureTree.modelPlacement.position': 'Position model',
  'featureTree.modelPlacement.align': 'Align to stock axis',
  'featureTree.modelPlacement.overhang': 'Model extends beyond the stock outline.',
  'featureTree.modelPlacement.unavailable': 'The model placement could not be started.',
  'featureTree.modelPlacement.target': 'Pick the new center in the sketch, or enter X and Y from the stock’s lower-left corner.',
  'featureTree.modelPlacement.axisFirst': 'Pick the first point on the model’s reference line.',
  'featureTree.modelPlacement.axisSecond': 'Pick a second point along the reference line.',
  'featureTree.modelPlacement.axisChoose': 'Choose a stock axis and apply.',
  'featureTree.modelPlacement.reverse': 'Reverse direction',
  'featureTree.modelPlacement.apply': 'Apply',
  'featureTree.tree.project': 'Project',
  'featureTree.tree.grid': 'Grid',
  'featureTree.tree.stock': 'Stock',
  'featureTree.tree.origin': 'Origin',
  'featureTree.tree.backdrop': 'Backdrop',
  'featureTree.tree.features': 'Features',
  'featureTree.tree.regions': 'Regions',
  'featureTree.tree.construction': 'Construction',
  'featureTree.tree.tabs': 'Tabs',
  'featureTree.tree.clamps': 'Clamps',

  // ── Tree branch abbreviations ──
  'featureTree.tree.branch.project': 'proj',
  'featureTree.tree.branch.grid': 'grid',
  'featureTree.tree.branch.stock': 'root',
  'featureTree.tree.branch.origin': 'orig',
  'featureTree.tree.branch.backdrop': 'back',
  'featureTree.tree.branch.features': 'feat',
  'featureTree.tree.branch.regions': 'regn',
  'featureTree.tree.branch.construction': 'cnst',
  'featureTree.tree.branch.tabs': 'root',
  'featureTree.tree.branch.clamps': 'clmp',
  'featureTree.tree.branch.tab': 'node',
  'featureTree.tree.branch.clamp': 'node',
  'featureTree.tree.branch.feature': 'node',

  // ── Tree empty states ──
  'featureTree.tree.empty.features': 'No feature nodes yet.',
  'featureTree.tree.empty.regions': 'No regions yet.',
  'featureTree.tree.empty.construction': 'No construction geometry yet.',
  'featureTree.tree.empty.tabs': 'No tabs yet.',
  'featureTree.tree.empty.clamps': 'No clamps yet.',
  'featureTree.tree.empty.folder': 'Empty folder.',

  // ── Tree warning ──
  'featureTree.tree.warning.firstFeaturePrefix': '⚠ First 2.5D feature must be ',
  'featureTree.tree.warning.firstFeatureSuffix': '. The 3D model will not build until this is fixed.',
  'featureTree.treeRow.warning.noEffect': 'No effect on the final shape: later features cover it.',
  'featureTree.surfaceStart.fix': 'Start at turn surface',
  'featureTree.surfaceStart.crossing': 'Crosses a diameter change on {turn}: part of it starts above the surface, and there is no single surface to start from.',
  'featureTree.surfaceStart.above': 'Starts {distance} above the surface of {turn}: the first pass cuts air.',

  // ── TreeRow: folder chevron ──
  'featureTree.treeRow.folder.expand': 'Expand folder',
  'featureTree.treeRow.folder.collapse': 'Collapse folder',

  // ── TreeRow: drag grip ──
  'featureTree.treeRow.grip.dragToReorder': 'Drag to reorder',

  // ── TreeRow: region badge ──
  'featureTree.treeRow.badge.region.include': 'include',
  'featureTree.treeRow.badge.region.exclude': 'exclude',
  'featureTree.treeRow.badge.region.includeTooltip': 'Include region — adds this area to the active region mask.',
  'featureTree.treeRow.badge.region.excludeTooltip': 'Exclude region — subtracts this area from the active region mask.',

  // ── TreeRow: construction badge ──
  'featureTree.treeRow.badge.construction.label': 'ref',
  'featureTree.treeRow.badge.construction.tooltip': 'Construction — sketch reference geometry. Snap, mirror, and dimension against it; never machined.',

  // ── TreeRow: linked-instance badge ──
  'featureTree.treeRow.badge.linked': 'Linked — {count} instances share this definition',

  // ── TreeRow: show / hide all ──
  'featureTree.treeRow.showAll.features': 'Show all features',
  'featureTree.treeRow.showAll.regions': 'Show all regions',
  'featureTree.treeRow.showAll.construction': 'Show all construction geometry',
  'featureTree.treeRow.showAll.tabs': 'Show all tabs',
  'featureTree.treeRow.showAll.clamps': 'Show all clamps',
  'featureTree.treeRow.hideAll.features': 'Hide all features',
  'featureTree.treeRow.hideAll.regions': 'Hide all regions',
  'featureTree.treeRow.hideAll.construction': 'Hide all construction geometry',
  'featureTree.treeRow.hideAll.tabs': 'Hide all tabs',
  'featureTree.treeRow.hideAll.clamps': 'Hide all clamps',

  // ── TreeRow: add folder ──
  'featureTree.treeRow.addFolder.default': 'Add folder',
  'featureTree.treeRow.addFolder.regions': 'Add region folder',
  'featureTree.treeRow.addFolder.construction': 'Add construction folder',

  // ── TreeRow: add entry (tab / clamp) ──
  'featureTree.treeRow.addEntry.tab': 'Add tab',
  'featureTree.treeRow.addEntry.tabAround': 'Tabs are not used on the around face',
  'featureTree.treeRow.addEntry.clamp': 'Add clamp',

  // ── TreeRow: operation button tooltips ──
  'featureTree.treeRow.operation.lineClosedTooltip': 'Line — closed path usable by engrave and V-carve operations',
  'featureTree.treeRow.operation.lineOpenTooltip': 'Line — open profile (line ↔ construction only)',
  'featureTree.treeRow.operation.modelTooltip': 'Model — imported 3D object (locked)',
  'featureTree.treeRow.operation.addFirstSolidTooltip': 'Add — first solid (subtract unavailable; convert to a non-solid role to unlock)',
  'featureTree.treeRow.operation.addTooltip': 'Feature adds material',
  'featureTree.treeRow.operation.subtractTooltip': 'Feature subtracts material',
  'featureTree.treeRow.operation.constructionTooltip': 'Construction — sketch reference geometry (never machined)',
  'featureTree.treeRow.operation.regionTooltip': 'Region — limits where operations may cut (not machined)',
  'featureTree.treeRow.operation.modelLockedAria': 'Model — operation locked',
  'featureTree.treeRow.operation.changeAria': 'Change operation',

  // ── TreeRow: operation menu item labels ──
  'featureTree.operation.add': 'Add',
  'featureTree.operation.subtract': 'Subtract',
  'featureTree.operation.line': 'Line',
  'featureTree.operation.region': 'Region mask',
  'featureTree.operation.construction': 'Construction',

  // ── TreeRow: operation menu item tooltips ──
  'featureTree.treeRow.operation.menuLineOpenTooltip': 'Line — open path machined by engrave operations',
  'featureTree.treeRow.operation.menuAddTooltip': 'Add — feature adds material',
  'featureTree.treeRow.operation.menuSubtractTooltip': 'Subtract — feature removes material',
  'featureTree.treeRow.operation.menuSubtractDisabledTooltip': 'Subtract unavailable — this would become the first solid, which must be add. Place an add feature above it first',
  'featureTree.treeRow.operation.menuLineClosedTooltip': 'Line — closed path machined by engrave or V-carve operations',
  'featureTree.treeRow.operation.menuRegionTooltip': 'Region mask — feature filters machining operations',
  'featureTree.treeRow.operation.menuConstructionTooltip': 'Construction — sketch reference geometry, never machined',

  // ── TreeRow: other buttons ──
  'featureTree.treeRow.selectAllInFolder': 'Select all features in folder',
  'featureTree.treeRow.selectAllTabs': 'Select all tabs',
  'featureTree.treeRow.selectAllClamps': 'Select all clamps',
  'featureTree.treeRow.group': 'Group features',
  'featureTree.treeRow.ungroup': 'Ungroup features',
  'featureTree.treeRow.editSketch': 'Edit sketch',
  'featureTree.treeRow.moreActions': 'More actions',
  'featureTree.treeRow.hideEntry': 'Hide entry',
  'featureTree.treeRow.showEntry': 'Show entry',

  // ── Properties: common field labels ──
  'featureTree.properties.name': 'Name',
  'featureTree.properties.units': 'Units',
  'featureTree.properties.width': 'Width',
  'featureTree.properties.height': 'Height',
  'featureTree.properties.thickness': 'Thickness',
  'featureTree.properties.color': 'Color',
  'featureTree.properties.visible': 'Visible',
  'featureTree.properties.locked': 'Locked',
  'featureTree.properties.z': 'Z',
  'featureTree.properties.zTop': 'Z top',
  'featureTree.properties.zBottom': 'Z bottom',
  'featureTree.properties.zRange': 'Z range',
  'featureTree.properties.image': 'Image',
  'featureTree.properties.opacity': 'Opacity',
  'featureTree.properties.angle': 'Angle',
  'featureTree.properties.folder': 'Folder',
  'featureTree.properties.folders': 'Folders',
  'featureTree.properties.features': 'Features',
  'featureTree.properties.clamps': 'Clamps',
  'featureTree.properties.tabs': 'Tabs',
  'featureTree.properties.operation': 'Operation',
  'featureTree.properties.selection': 'Selection',
  'featureTree.properties.editSketch': 'Edit sketch',
  'featureTree.properties.text': 'Text',
  'featureTree.properties.text.summary': 'Text · “{text}” · {size}',
  'featureTree.properties.text.edit': 'Edit text…',
  'featureTree.properties.text.path.refresh': 'Refresh path',
  'featureTree.properties.text.path.refreshUnavailable': 'The source path no longer exists. Pick a new guide to refresh this run.',
  'featureTree.properties.style': 'Style',
  'featureTree.properties.font': 'Font',
  'featureTree.properties.sourceFeature': 'Source feature',
  'featureTree.properties.expanded': 'Expanded',

  // ── Properties: project-specific ──
  'featureTree.properties.safeZ': 'Safe Z',
  'featureTree.properties.opClearZ': 'Op clear Z',
  'featureTree.properties.clampClearXY': 'Clamp clear XY',
  'featureTree.properties.clampClearZ': 'Clamp clear Z',
  'featureTree.properties.maxSpoilboardCutDepth': 'Max spoilboard cut depth',
  'featureTree.properties.machine': 'Machine',
  'featureTree.properties.gridExtent': 'Grid extent',
  'featureTree.properties.majorLines': 'Major lines',
  'featureTree.properties.minorLines': 'Minor lines',
  'featureTree.properties.snapIncrement': 'Snap increment',
  'featureTree.properties.showFeatureInfo': 'Show feature info in sketch',

  // ── Properties: units ──
  'featureTree.properties.units.mm': 'Millimeters',
  'featureTree.properties.units.inch': 'Inches',

  // ── Properties: project type (issue #1028) ──
  'featureTree.properties.projectType': 'Project type',
  'featureTree.properties.projectType.milling': 'Milling / routing',
  'featureTree.properties.projectType.plasma': 'Plasma',
  'featureTree.properties.projectType.rotary': 'Rotary',

  // ── Properties: machine ──
  'featureTree.properties.machine.none': 'None',
  'featureTree.properties.machine.updateAvailable': 'Update available',
  'featureTree.properties.machine.notInLibrary': 'Not in my machines',
  'featureTree.properties.machine.manage': 'Manage machines…',
  'featureTree.properties.machine.builtin': 'Built-in',
  'featureTree.properties.machine.custom': 'Custom',
  'featureTree.properties.machine.duplicateHint': 'duplicate to edit',
  'featureTree.properties.machine.groupOther': 'Other machines',
  'featureTree.properties.machine.mismatch': 'This is not a {type} machine. Export is disabled until you pick one.',
  'featureTree.properties.machine.rotaryMmRequired': '{machine} turns the rotary in millimetres only. Change the project units to mm to export rotary operations.',

  // ── Properties: origin ──
  'featureTree.properties.origin.placeOrigin': 'Place origin',
  'featureTree.properties.origin.presets': 'Presets',
  'featureTree.properties.origin.topLeft': 'Top left',
  'featureTree.properties.origin.centerTop': 'Center top',
  'featureTree.properties.origin.bottomLeft': 'Bottom left',

  // ── Properties: stock ──
  'featureTree.properties.stock.editSketch': 'Edit sketch',
  'featureTree.properties.stock.resetToRect': 'Reset to rectangle',
  'featureTree.properties.stock.nameDisabled': 'Stock',
  'featureTree.properties.stock.block': 'Block',
  'featureTree.properties.stock.roundBar': 'Round bar',
  'featureTree.properties.stock.squareBlank': 'Square blank',
  'featureTree.properties.side': 'Side',
  'featureTree.properties.diameter': 'Diameter',
  'featureTree.properties.length': 'Length',
  'featureTree.properties.axis': 'Axis',
  'featureTree.properties.axis.x': 'X',
  'featureTree.properties.axis.y': 'Y',

  // ── Properties: backdrop ──
  'featureTree.properties.backdrop.noImage': 'No image loaded',
  'featureTree.properties.backdrop.loadImage': 'Load image',
  'featureTree.properties.backdrop.replaceImage': 'Replace image',
  'featureTree.properties.backdrop.loading': 'Loading image…',
  'featureTree.properties.backdrop.move': 'Move',
  'featureTree.properties.backdrop.resize': 'Resize',
  'featureTree.properties.backdrop.rotate': 'Rotate',
  'featureTree.properties.backdrop.delete': 'Delete',
  'featureTree.properties.backdrop.decoding': 'Decoding backdrop image…',
  'featureTree.properties.backdrop.mustBeImage': 'Backdrop must be a PNG or JPEG image.',
  'featureTree.properties.backdrop.readFailed': 'Failed to read backdrop image.',
  'featureTree.properties.backdrop.decodeFailed': 'Failed to decode backdrop image.',

  // ── Properties: single feature ──
  'featureTree.properties.shape': 'Shape',
  'featureTree.properties.shapeShared.one': 'Shape (shared with {count} instance)',
  'featureTree.properties.shapeShared.other': 'Shape (shared with {count} instances)',
  'featureTree.properties.instance': 'Instance',
  'featureTree.properties.expandText': 'Expand text to features',
  'featureTree.properties.canned.edit': 'Edit {shape}…',
  'featureTree.properties.canned.editUnavailable': 'This shape’s editor is not available yet',
  'featureTree.properties.canned.expand': 'Expand to features',
  'featureTree.properties.canned.label': 'Canned feature',
  'featureTree.properties.canned.note': 'The sketch is generated from this shape’s parameters. Expand to features to edit it, cut, join, trim or offset it.',
  'featureTree.properties.canned.noteBadge': 'Generated',
  'featureTree.properties.canned.modelNote': 'This model is generated from its parameters. Changing them rebuilds its mesh; it cannot be expanded to plain features.',
  'featureTree.properties.canned.sketchDisabled': 'Expand to features before editing the sketch',
  'featureTree.properties.canned.unknown': 'Shape parameters from a newer version',
  // A Thread and Flutes own their Z span, so Properties offers no Z control and
  // names the Depth the Edit panel writes on the shape's own summary line — one
  // line, with the Edit button right under it, instead of a second read-only
  // line under Instance (issue #1112 rt6-a, rt7-d). A Turn and a Polygon own
  // theirs too but report no Depth: their summary already shows the
  // diameter/across flats and its surface Z (rt7-b).
  'featureTree.properties.canned.depth': 'depth {value}',
  // A Thread/Flutes Depth is measured from a surface, so the same clause names it
  // with its diameter and Z, and repeats the warning for a surface that is not
  // one diameter (issue #1112 rt6-c).
  'featureTree.properties.canned.depth.surface': 'depth {value} {surface}',
  'featureTree.properties.canned.surface.onTurn': 'below {name} (Ø {diameter}, surface at Z {value})',
  'featureTree.properties.canned.surface.bar': 'below the bar (Ø {diameter}, surface at Z {value})',
  'featureTree.properties.canned.surface.warned': 'below the bar (Ø {diameter}, surface at Z {value}) · {warning}',
  // The Z a Turn's diameter or a Polygon's across-flats reaches: the bar axis
  // plus the radius, appended to the summary line (issue #1112 rt6-c).
  'featureTree.properties.canned.surface.turn': 'surface at Z {value}',
  'featureTree.properties.canned.surface.flats': 'flats at Z {value}',
  // ── Canned shape names and one-line summaries (issue #1112) ──
  'canned.ellipse.name': 'ellipse',
  'canned.ellipse.summary': 'Ellipse · {rx} × {ry}',
  'canned.slot.name': 'slot',
  'canned.slot.summary': 'Slot · length {length} · width {width}',
  'canned.ngon.name': 'regular polygon',
  'canned.ngon.summary': 'Regular polygon · {sides} sides · size {size} · rotation {rotation}°',
  'canned.roundrect.name': 'rounded rectangle',
  'canned.roundrect.summary': 'Rounded rectangle · {width} × {height} · corner radius {radius}',
  'canned.chamferrect.name': 'chamfered rectangle',
  'canned.chamferrect.summary': 'Chamfered rectangle · {width} × {height} · chamfer {chamfer}',
  'canned.gear.name': 'Gear',
  'canned.gear.summary': 'Gear · {teeth} teeth · module {module}',
  'canned.thread.name': 'thread',
  'canned.thread.summary': 'Thread · {starts}-start · pitch {pitch} · length {length}',
  'canned.flutes.name': 'flutes',
  'canned.flutes.summary': 'Flutes · {count} · twist {twist} turns · length {length}',
  'canned.turn.name': 'turn',
  'canned.turn.summary': 'Turn · start {start} · length {length} · Ø{diameter}',
  'canned.polygon.name': 'polygon',
  'canned.polygon.summary': 'Polygon · start {start} · length {length} · {sides} sides · across flats {acrossFlats} · rotation {rotation}°',
  'featureTree.properties.makeUnique': 'Make unique',
  'featureTree.properties.deleteFeature': 'Delete feature',
  'featureTree.properties.deleteSelected': 'Delete selected',
  'featureTree.properties.editSketchDisabledMulti': 'Disabled for multi-select',

  // ── Properties: multi-select ──
  'featureTree.properties.multi.group': 'Group',
  'featureTree.properties.multi.ungroup': 'Ungroup',
  'featureTree.properties.multi.deleteGroup': 'Delete group',
  'featureTree.properties.multi.featuresCount': '{count} Features',
  'featureTree.properties.multi.tabsCount': '{count} Tabs',
  'featureTree.properties.multi.clampsCount': '{count} Clamps',
  'featureTree.properties.multi.editSketchDisabled': 'Edit sketch is only available for a single feature',
  'featureTree.properties.multi.openProfiles': 'Open profiles',
  'featureTree.properties.multi.containsModel': 'Contains model features',
  'featureTree.properties.multi.modelLockedTooltip': 'Model entries cannot change operation type here',

  // ── Properties: select values ──
  'featureTree.properties.select.mixedFolders': 'Mixed folders',
  'featureTree.properties.select.root': 'Root',
  'featureTree.properties.select.mixedOperations': 'Mixed operations',
  'featureTree.properties.select.mixedModes': 'Mixed modes',
  'featureTree.properties.select.mixedValues': 'Mixed values',

  // ── Properties: operation select ──
  'featureTree.properties.operation.subtract': 'Subtract',
  'featureTree.properties.operation.add': 'Add',
  'featureTree.properties.operation.line': 'Line',
  'featureTree.properties.operation.region': 'Region mask',
  'featureTree.properties.operation.construction': 'Construction',
  'featureTree.properties.operation.model': 'Model',
  'featureTree.properties.operation.modelLockedTooltip': 'Model features are imported 3D objects and cannot change operation type',

  // ── Properties: imported model 3D orientation ──
  'featureTree.properties.model.orientation': '3D orientation',
  'featureTree.properties.model.rotateX': 'Rotate X',
  'featureTree.properties.model.rotateY': 'Rotate Y',
  'featureTree.properties.model.rotateZ': 'Rotate Z',
  'featureTree.properties.model.rotateMinus90': 'Rotate this axis a quarter turn backwards',
  'featureTree.properties.model.rotatePlus90': 'Rotate this axis a quarter turn forwards',
  'featureTree.properties.model.lift': 'Lift',
  'featureTree.properties.model.liftTooltip': 'Height of the model base. Moves the whole model up or down without changing its size.',
  'featureTree.properties.model.heightHint': 'Model height: {height}',
  'featureTree.properties.model.linkedHint.one': 'Orientation is part of the shared shape, so {count} copy rotates with it.',
  'featureTree.properties.model.linkedHint.other': 'Orientation is part of the shared shape, so all {count} copies rotate together. Use make unique to orient one on its own.',
  'featureTree.properties.model.busy': 'Repositioning model…',
  'featureTree.properties.model.rotateFailed': 'Could not rotate this model. Its mesh may be missing or invalid.',
  'featureTree.properties.model.resetOrientation': 'Reset orientation',
  'featureTree.findCavities.command': 'Find pockets and holes…',
  'featureTree.findCavities.sectionTitle': 'Pockets and holes',
  'featureTree.findCavities.sectionHint': "Draws this model's flat-floored pockets and straight holes as 2D shapes, so pocket and drilling operations can cut them.",
  'featureTree.findCavities.title': 'Find pockets and holes: {name}',
  'featureTree.findCavities.running': 'Looking through the model…',
  'featureTree.findCavities.failed': 'Could not read this model. Its mesh may be missing or invalid.',
  'featureTree.findCavities.noneFound': 'No pockets or holes open to the top were found.',
  'featureTree.findCavities.intro': 'Checked rows are drawn as shapes in a new folder after the model.',
  'featureTree.findCavities.col.shape': 'Shape',
  'featureTree.findCavities.col.size': 'Size',
  'featureTree.findCavities.col.depth': 'Depth',
  'featureTree.findCavities.col.z': 'Z range',
  'featureTree.findCavities.kind.throughHole': 'Through hole',
  'featureTree.findCavities.kind.blindHole': 'Hole',
  'featureTree.findCavities.kind.throughPocket': 'Through pocket',
  'featureTree.findCavities.kind.pocket': 'Pocket',
  'featureTree.findCavities.kind.island': 'Boss',
  'featureTree.findCavities.note.alreadyDrawn': 'Already drawn',
  'featureTree.findCavities.note.flared': 'Chamfered or rounded rim',
  'featureTree.findCavities.note.taper': 'Bottom is not flat',
  'featureTree.findCavities.note.open': 'Opens into a wider cavity',
  'featureTree.findCavities.skipped.title': 'Not drawn',
  'featureTree.findCavities.skipped.taperedWalls.one': '{count} cavity has walls that are not vertical',
  'featureTree.findCavities.skipped.taperedWalls.other': '{count} cavities have walls that are not vertical',
  'featureTree.findCavities.skipped.undercut.one': '{count} cavity is covered from above',
  'featureTree.findCavities.skipped.undercut.other': '{count} cavities are covered from above',
  'featureTree.findCavities.skipped.openMesh.one': '{count} cavity is next to a gap in the mesh',
  'featureTree.findCavities.skipped.openMesh.other': '{count} cavities are next to a gap in the mesh',
  'featureTree.findCavities.meshOpen': 'This mesh has gaps, so some pockets or holes may be missing.',
  'featureTree.findCavities.truncated': 'This model has too many flat levels to check them all, so some pockets or holes may be missing.',
  'featureTree.findCavities.add.one': 'Add {count} shape',
  'featureTree.findCavities.add.other': 'Add {count} shapes',
  'featureTree.findCavities.name.hole': 'Hole {size}',
  'featureTree.findCavities.name.pocket': 'Pocket',
  'featureTree.findCavities.name.island': 'Boss',
  'featureTree.findCavities.folderName': '{model} pockets and holes',
  'featureTree.findCavities.preview': 'Top view of the shapes found',
  'featureTree.findCavities.include': 'Draw {name}',
  'featureTree.findCavities.group.solids': 'Solids',
  'featureTree.findCavities.group.cavities': 'Pockets and holes',
  'featureTree.findCavities.kind.solid': 'Solid',
  'featureTree.findCavities.name.solid': 'Solid',
  'featureTree.findCavities.solidSkipped.taperedWalls.one': '{count} part of the body has walls that are not vertical',
  'featureTree.findCavities.solidSkipped.taperedWalls.other': '{count} parts of the body have walls that are not vertical',
  'featureTree.findCavities.solidSkipped.undercut.one': '{count} part of the body overhangs empty space',
  'featureTree.findCavities.solidSkipped.undercut.other': '{count} parts of the body overhang empty space',
  'featureTree.findCavities.solidSkipped.openMesh.one': '{count} part of the body is next to a gap in the mesh',
  'featureTree.findCavities.solidSkipped.openMesh.other': '{count} parts of the body are next to a gap in the mesh',

  // ── Properties: mask mode ──
  'featureTree.properties.maskMode': 'Mask mode',
  'featureTree.properties.maskMode.include': 'Include',
  'featureTree.properties.maskMode.exclude': 'Exclude',

  // ── Properties: text feature ──
  'featureTree.properties.text.skeleton': 'Skeleton',
  'featureTree.properties.text.outline': 'Outline',

  // ── Properties: Z locked fields ──
  'featureTree.properties.z.notMachined': 'Not machined',
  'featureTree.properties.z.notMachinedTooltip': 'Construction geometry is a sketch reference — it has no machining depth',
  'featureTree.properties.z.followsStock': 'Follows stock ({thickness} to 0)',
  'featureTree.properties.z.followsStockTooltip': 'Regions are vertical filters through the stock; their Z range follows the stock automatically',

  // ── Properties: role notes ──
  'featureTree.properties.regionNote.badge': 'mask',
  'featureTree.properties.regionNote.text': 'A region is a filter: it limits where operations may cut, not a shape to machine.',
  'featureTree.properties.constructionNote.badge': 'ref',
  'featureTree.properties.constructionNote.text': 'Construction geometry is a sketch reference: snap, mirror, and dimension against it. It is never machined.',

  // ── Properties: warnings ──
  'featureTree.properties.warning.selfIntersect': 'This profile self-intersects. 3D/CAM results may be invalid.',
  'featureTree.properties.warning.exceedsStock': 'This profile extends outside the stock boundary.',

  // ── Properties: constraints ──
  'featureTree.properties.constraints.title': 'Constraints',
  'featureTree.properties.constraints.delete': 'Delete constraint',
  'featureTree.properties.constraints.type.intersect': 'intersect',
  'featureTree.properties.constraints.type.perp': 'perp',
  'featureTree.properties.constraints.type.line': 'line',
  'featureTree.properties.constraints.type.midpt': 'midpt',
  'featureTree.properties.constraints.type.center': 'center',
  'featureTree.properties.constraints.type.point': 'point',
  'featureTree.properties.constraints.tooltip.distanceIntersection': 'Distance to intersection',
  'featureTree.properties.constraints.tooltip.perpendicularSegment': 'Perpendicular distance to segment',
  'featureTree.properties.constraints.tooltip.pointOnSegment': 'Distance to point on segment ({percent}%)',
  'featureTree.properties.constraints.tooltip.segmentMidpoint': 'Distance to segment midpoint',
  'featureTree.properties.constraints.tooltip.featureCenter': 'Distance to feature center',
  'featureTree.properties.constraints.tooltip.distanceVertex': 'Distance to vertex',
  'featureTree.properties.constraints.tooltip.invalid': 'Invalid',
  'featureTree.properties.constraints.world': 'World',

  // ── Properties: empty state ──
  'featureTree.properties.empty': 'Select project, grid, stock, or a feature in the tree to edit its properties.',

  // ── Properties: name disabled placeholders ──
  'featureTree.properties.name.grid': 'Grid',
  'featureTree.properties.name.features': 'Features',
  'featureTree.properties.name.clamps': 'Clamps',
  'featureTree.properties.name.tabs': 'Tabs',

  // ── Properties: actions (folder/clamp/tab) ──
  'featureTree.properties.actions.addFolder': 'Add folder',
  'featureTree.properties.actions.addTab': 'Add tab',
  'featureTree.properties.actions.addClamp': 'Add clamp',
  'featureTree.properties.actions.deleteFolder': 'Delete folder',
  'featureTree.properties.actions.deleteClamp': 'Delete clamp',
  'featureTree.properties.actions.deleteTab': 'Delete tab',

  // ── Context menu: top-level items ──
  'featureTree.contextMenu.makeUnique': 'Make unique',
  'featureTree.contextMenu.selectLinked': 'Select linked instances',
  'featureTree.contextMenu.createOperation': 'Create operation',
  'featureTree.contextMenu.addToOperation': 'Add to operation',
  'featureTree.contextMenu.removeFromOperation': 'Remove from operation',
  'featureTree.contextMenu.editSketch': 'Edit sketch',
  'featureTree.contextMenu.addConstraint': 'Add constraint',
  'featureTree.contextMenu.copy': 'Copy',
  'featureTree.contextMenu.copySelected': 'Copy selected',
  'featureTree.contextMenu.copyGroup': 'Copy group',
  'featureTree.contextMenu.move': 'Move',
  'featureTree.contextMenu.moveSelected': 'Move selected',
  'featureTree.contextMenu.moveGroup': 'Move group',
  'featureTree.contextMenu.resize': 'Resize',
  'featureTree.contextMenu.rotate': 'Rotate',
  'featureTree.contextMenu.mirror': 'Mirror',
  'featureTree.contextMenu.offset': 'Offset',
  'featureTree.contextMenu.addToFolder': 'Add to folder',
  'featureTree.contextMenu.createNewFolder': 'Create new…',
  'featureTree.contextMenu.group': 'Group',
  'featureTree.contextMenu.join': 'Join',
  'featureTree.contextMenu.cut': 'Cut',
  'featureTree.contextMenu.useAsStock': 'Use as stock',
  'featureTree.contextMenu.delete': 'Delete',
  'featureTree.contextMenu.deleteSelected': 'Delete selected',
  'featureTree.contextMenu.deleteGroup': 'Delete group',

  // ── Context menu: tooltips ──
  'featureTree.contextMenu.lockedTooltip': 'Locked features cannot be moved',
  'featureTree.contextMenu.groupDisabledTooltip': 'Select two or more features to group',
  'featureTree.contextMenu.sectionsMixedTooltip': 'Features, regions, and construction geometry only group with their own kind',
  'featureTree.contextMenu.addToFolderMixedTooltip': 'Features, regions, and construction geometry keep separate folders — select one kind',
  'featureTree.contextMenu.joinDisabledTooltip': 'Select two or more features to join',
  'featureTree.contextMenu.useAsStockDisabledTooltip': 'Feature must be an add operation with a closed profile',
  'featureTree.contextMenu.addToOperationEmptyTooltip': 'No compatible operations',
  'featureTree.contextMenu.removeFromOperationEmptyTooltip': 'Not used in any operation',
  'featureTree.contextMenu.removeWouldInvalidateTooltip': 'Removing this would make the operation invalid',
  'featureTree.contextMenu.resizeCannedTooltip': 'Change the size in {edit}',

  // ── Properties: tab shape ──
  'featureTree.properties.tabShape': 'Shape',
  'featureTree.properties.tabShape.rect': 'Rectangular',
  'featureTree.properties.tabShape.smooth': 'Smooth',
  'featureTree.properties.tabShape.hint': 'Smooth reduces abrupt Z motion but leaves less material than Rectangular at the same size.',

  // ── Properties: clamp type (#392) ──
  'featureTree.properties.clampType': 'Type',
  'featureTree.properties.clampType.clamp': 'Clamp',
  'featureTree.properties.chuckSize': 'Chuck size',
  'featureTree.properties.chuckExisting': 'Existing size',
  'featureTree.properties.chuckMin': 'Minimum grip diameter',
  'featureTree.properties.chuckMax': 'Maximum grip diameter',
  'featureTree.properties.chuckJaws': 'Jaws',
  'featureTree.properties.chuckUnknownRange': 'Capacity unknown. Enter limits or pick a size.',
  'featureTree.properties.chuckSquareRange': 'Square blank: across flats with 4 jaws; corner circle with 3 or 6.',
  'featureTree.properties.chuckOutOfRange': 'Bar is outside the chuck’s clamping range.',
  'featureTree.properties.clampType.chuck': 'Chuck',
  'featureTree.properties.clampType.tailstock': 'Tailstock',

  // ── Z-range slider ──
  'featureTree.zRange.zTop': 'Z top',
  'featureTree.zRange.zBottom': 'Z bottom',
  'featureTree.zRange.handleTopAria': 'Z top handle',
  'featureTree.zRange.handleBottomAria': 'Z bottom handle',

  // ── Stock faces: tree layers, face-local depth, changing a face (issue #945) ──
  'featureTree.face.topFace': 'Top face',
  'featureTree.face.bottomFace': 'Bottom face',
  'featureTree.face.aroundLayer': 'Around',
  'featureTree.face.empty': 'Nothing here yet',
  'featureTree.face.chipTop': 'TOP',
  'featureTree.face.chipBottom': 'BOTTOM',
  'featureTree.face.chipAround': 'AROUND',
  'featureTree.face.chipThrough': 'THRU',
  'featureTree.face.throughTooltip': 'Reaches both faces, so either side can cut it',
  'featureTree.face.ghostRowTop': 'On the top face. Switch to the top face to edit it.',
  'featureTree.face.ghostRowBottom': 'On the bottom face. Switch to the bottom face to edit it.',
  'featureTree.face.ghostRowAround': 'On the around face. Switch to it to edit.',
  'featureTree.face.switchToTopToEdit': 'Switch to top face to edit',
  'featureTree.face.switchToBottomToEdit': 'Switch to bottom face to edit',
  'featureTree.face.switchToAroundToEdit': 'Switch to around face to edit',
  'featureTree.face.changeAuthoringFace': 'Change authoring face…',
  'featureTree.face.authoringFace': 'Authoring face',
  'featureTree.face.change': 'Change…',
  'featureTree.face.stockSpan': 'Stock Z span',
  'featureTree.face.zHintBottom': 'Z is shown as the stock sits flipped, bottom face up, so it reads like a top feature. The stored stock span is shown for reference and is never swapped.',
  'featureTree.face.dialog.titleOneToTop': 'Move “{name}” to the top face?',
  'featureTree.face.dialog.titleOneToBottom': 'Move “{name}” to the bottom face?',
  'featureTree.face.dialog.titleManyToTop': 'Move {count} features to the top face?',
  'featureTree.face.dialog.titleManyToBottom': 'Move {count} features to the bottom face?',
  'featureTree.face.dialog.intro': 'The feature stays where it is in the stock. Only the face it is drawn and measured from changes.',
  'featureTree.face.dialog.feature': 'Feature',
  'featureTree.face.dialog.now': 'Now',
  'featureTree.face.dialog.after': 'After',
  'featureTree.face.dialog.measuredFrom': 'Measured from',
  'featureTree.face.dialog.more': 'and {count} more',
  'featureTree.face.dialog.spanUnchanged': 'Every stock Z span stays as it is.',
  'featureTree.face.dialog.lockedSkipped': 'Locked features are not moved ({count}).',
  'featureTree.face.dialog.notThrough': '{count} not moved: only features that go through the whole stock can change face.',
  'featureTree.face.dialog.moveToTop': 'Move to top face',
  'featureTree.face.dialog.moveToBottom': 'Move to bottom face',
  'featureTree.face.changeBusy': 'Finish the current edit before changing the face',
  'featureTree.face.changeNotThrough': 'Only features that go through the whole stock (a through hole or a full-height solid) can change face.',
  'featureTree.face.linkedOtherFace.top.one': 'This shape is shared with {count} linked copy on the top face. Editing the shape changes that copy too.',
  'featureTree.face.linkedOtherFace.top.other': 'This shape is shared with {count} linked copies on the top face. Editing the shape changes them too.',
  'featureTree.face.linkedOtherFace.bottom.one': 'This shape is shared with {count} linked copy on the bottom face. Editing the shape changes that copy too.',
  'featureTree.face.linkedOtherFace.bottom.other': 'This shape is shared with {count} linked copies on the bottom face. Editing the shape changes them too.',
  'featureTree.face.linkedOtherFace.around.one': 'This shape is shared with {count} linked copy on another face. Editing the shape changes that copy too.',
  'featureTree.face.linkedOtherFace.around.other': 'This shape is shared with {count} linked copies on another face. Editing the shape changes them too.',
  'featureTree.face.dialog.linkedStay.top.one': '{count} linked copy stays on the top face. It keeps sharing this shape, so editing the shape on either face changes both.',
  'featureTree.face.dialog.linkedStay.top.other': '{count} linked copies stay on the top face. They keep sharing this shape, so editing the shape on either face changes all of them.',
  'featureTree.face.dialog.linkedStay.bottom.one': '{count} linked copy stays on the bottom face. It keeps sharing this shape, so editing the shape on either face changes both.',
  'featureTree.face.dialog.linkedStay.bottom.other': '{count} linked copies stay on the bottom face. They keep sharing this shape, so editing the shape on either face changes all of them.',
} as const satisfies Record<string, string>
