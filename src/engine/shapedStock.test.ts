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

import { withStartingStock } from './simulation/combinedStock'
import { defaultTool, type Operation } from '../types/project'
import type { ToolpathResult } from './toolpaths/types'

import { THEME_PALETTES } from '../theme/palette'

import { equal, ok, deepStrictEqual, throws } from 'node:assert/strict'
import { useProjectStore } from '../store/projectStore'
import { decodeProjectFormat } from '../store/helpers/projectFormat'
import { polygonProfile, rectProfile, newProject } from '../types/project'
import { getManifoldModule, buildStockMesh } from './csg'
import { sectionContact, shapeFromProfiles, columnAt, sectionStrips, shapedCellTops, unsupportedRanges } from './shapedStock'
import { simulateReplayItemsHeightfield } from './simulation/replay'
import { localBandFrame } from './toolpaths/bandFrame'
import { projectInSetupFrame } from './setupFrameProject'
import { setupFrame } from './setupOrientation'
import { editBands } from '../store/helpers/bandEdits'
import { convertProjectUnits } from '../utils/units'

const current = () => useProjectStore.getState()
useProjectStore.setState({ project: newProject('Neck', 'mm') })
const store = current()
store.addRectFeature('Plan', 0, 0, 100, 20, 10)
const side = [[0,0],[20,0],[30,12],[70,12],[100,2],[100,10],[70,20],[0,20]].map(([x,y]) => ({x,y}))
store.addPolygonFeature('Side', side, 10)
const [a,b] = current().project.features
const alignment = { axis: 'x', reverse: false, offset: 0 } as const
store.setShapedStock(a.id,b.id,alignment)
const p = current().project
equal(p.features.length,0)
equal(p.stock.thickness,20)
deepStrictEqual(columnAt(p.stock,{x:85,y:5}),{low:5,high:13})
equal(columnAt(p.stock,{x:85,y:25}),null)
equal(sectionStrips(p.stock,11).length,2)
const contact = sectionContact(p.stock, 3)
ok(contact(85,22,10))
ok(!contact(85,24,10))
ok(!contact(85,5,2))
ok(!contact(50,5,11))
ok(contact(85,5,11))
deepStrictEqual(unsupportedRanges(p.stock),[[70,100]])
ok(unsupportedRanges(p.stock,0,20,true).length)
const inch = convertProjectUnits(p,'inch')
ok(Math.abs(columnAt(inch.stock,{x:85/25.4,y:5/25.4})!.low - 5/25.4)<1e-6)
const gap = polygonProfile([[0,0],[100,0],[100,4],[50,4],[50,6],[100,6],[100,8],[0,8]].map(([x,y]) => ({x,y})))
equal(shapeFromProfiles(p.stock.profile,gap,b,alignment),'gap')
equal(shapeFromProfiles(p.stock.profile,rectProfile(0,0,80,20),b,alignment),'length')
equal(shapeFromProfiles(p.stock.profile,{...gap,closed:false},b,alignment),'closed')
// A resized side keeps the chosen end or center fixed, even after
// reversing its profile. Older projects retain their exact numeric shift.
for (const axis of ['x', 'y'] as const) {
  const plan = axis === 'x' ? rectProfile(5, 5, 100, 20) : rectProfile(5, 5, 20, 100)
  for (const reverse of [false, true]) {
    for (const align of [undefined, 'center', 'right'] as const) {
      const first = shapeFromProfiles(plan, rectProfile(8, 0, 120, 12), b, { axis, reverse, align, offset: -7 })
      ok(typeof first !== 'string')
      equal(first.shaped.offset, align === 'center' ? -10 : align === 'right' ? -20 : -7)
      const resized = shapeFromProfiles(plan, rectProfile(8, 0, 150, 12), b, first.shaped)
      ok(typeof resized !== 'string')
      const left = align === 'center' ? -25 : align === 'right' ? -50 : -7
      equal(resized.shaped.offset, left)
      equal(Math.min(...resized.shaped.section.map(point => point.x)), 5 + left)
      equal(shapeFromProfiles(plan, rectProfile(8, 0, 99, 12), b, first.shaped), 'length')
    }
  }
}
const yz = shapeFromProfiles(rectProfile(0,0,20,100),polygonProfile(side),b,{...alignment,axis:'y',reverse:true})
ok(typeof yz !== 'string')
deepStrictEqual(columnAt({...p.stock,profile:rectProfile(0,0,20,100),...yz},{x:10,y:15}),{low:5,high:13})
const crossing = polygonProfile([[0,0],[100,10],[100,0],[0,10]].map(([x,y]) => ({x,y})))
equal(shapeFromProfiles(p.stock.profile,crossing,b,alignment),'intersection')
equal(editBands(p, { action: 'split', splits: [10] }), null)
const beforeSplit = current().history
store.editBands({ action: 'split', splits: [10] })
equal(current().project, p)
equal(current().history, beforeSplit)
// Retain coverage for mixed files saved by earlier preview builds.
const flat = editBands({ ...p, stock: { ...p.stock, shaped: undefined } }, { action: 'split', splits: [10] })!
const split = { ...flat, stock: p.stock, version: p.version }
equal(editBands(split, { action: 'split', splits: [9] }), null)

for (const setup of split.setups) {
  const frame = setupFrame(setup.orientation,split.stock)
  const local = localBandFrame(split,setup,projectInSetupFrame(split,frame))
  const {grid,stats} = simulateReplayItemsHeightfield(local,[],{targetLongAxisCells:100})
  equal(stats.removedCellCount,0)
  ok(grid.originalBottomZ && grid.originalTopZ)
  const bottom = setup.orientation.angleDeg === 180
  const x = bottom && setup.orientation.axis === 'y' ? 14 : 85
  const i = x+grid.cols*10
  const col = columnAt(local.stock,{x:x+.5,y:10.5})!
  ok(Math.abs(grid.topZ[i]-col.high)<1e-5)
  ok(Math.abs(grid.bottomZ![i]-col.low)<1e-5)
  if (setup.band === 1) equal(grid.topZ[50+grid.cols*10],0)
}
// Through a raised column, only the actual thickness counts as removal.
// The same hole must be open after turning the blank over.
const tool = defaultTool('mm',1)
const op = {id:'through',name:'Through',enabled:true,toolRef:tool.id,setupId:p.setups[0].id} as Operation
const path: ToolpathResult = {operationId:op.id, moves:[{kind:'cut',from:{x:85.5,y:10.5,z:19},to:{x:85.5,y:10.5,z:0}}],
  warnings:[],bounds:null}
const cut = simulateReplayItemsHeightfield(p, [{operationId:op.id,operationName:op.name,toolRef:tool.id,
  toolType:'flat_endmill',toolRadius:0.4,vBitAngle:null,toolpath:path}],{targetLongAxisCells:100})
equal(cut.stats.removedCellCount,1)
ok(Math.abs(cut.stats.maxRemovedDepth-8)<1e-5)
const back = {...p.setups[0],id:'back',orientation:{axis:'x' as const,angleDeg:180 as const}}
const assembled = {...p,operations:[op],tools:[tool],setups:[p.setups[0],back]}
const replay = withStartingStock(assembled,back,new Map([[op.id,path]]))
const flipped = projectInSetupFrame(replay,setupFrame(back.orientation,p.stock))
const after = simulateReplayItemsHeightfield(flipped,[],{targetLongAxisCells:100})
equal(after.grid.topZ[985],0)
ok(after.grid.originalTopZ![985] > 0)
ok(after.grid.originalBottomZ![985] > 0)
equal(after.stats.removedCellCount,0)
const saved = JSON.parse(store.saveProject())
equal(saved.version,'3.7')
equal(saved.stock,undefined)
const reopened = decodeProjectFormat({ ...saved, bands: split.bands, setups: split.setups, activeSetupId: split.activeSetupId }).project
deepStrictEqual(reopened.bands, split.bands)
equal(reopened.stock.shaped?.side.id, b.id)
equal(decodeProjectFormat(saved).project.stock.shaped?.side.id,b.id)
throws(() => decodeProjectFormat({...saved, shapedBlank: {...saved.shapedBlank,shaped:null}}))
// A dragged segment opens a nested edit for its dimensions. Its snapshot
// still contains the temporary source, which must never be accepted on disk.
for (const source of [a, b]) {
  store.enterStockSketchEdit(source.id)
  const before = current().project
  const draft = { ...saved, features: before.features }
  throws(() => decodeProjectFormat(draft), /Invalid shaped stock sources/)
  store.beginHistoryTransaction()
  store.moveFeatureControl(source.id, { kind: 'anchor', index: 0 }, { x: -5, y: 0 })
  store.commitHistoryTransaction()
  const changed = current().project.featureDefinitions[source.definitionId]
  store.beginHistoryTransaction()
  store.moveFeatureControl(source.id, { kind: 'anchor', index: 0 }, { x: -8, y: 0 })
  store.cancelHistoryTransaction()
  deepStrictEqual(current().project.featureDefinitions[source.definitionId], changed)
  store.undo()
  deepStrictEqual(current().project.featureDefinitions[source.definitionId], before.featureDefinitions[source.definitionId])
  store.redo()
  deepStrictEqual(current().project.featureDefinitions[source.definitionId], changed)
  store.cancelSketchEdit()
  equal(current().sketchEditSession, null)
  equal(current().project.features.length, 0)
  deepStrictEqual(JSON.parse(store.saveProject()).shapedBlank, saved.shapedBlank)
}
store.enterStockSketchEdit(b.id)
store.moveFeatureControl(b.id,{kind:'anchor',index:5},{x:100,y:11})
deepStrictEqual(JSON.parse(store.saveProject()).shapedBlank,saved.shapedBlank)
store.applySketchEdit()
equal(current().sketchEditSession,null)
deepStrictEqual(columnAt(current().project.stock,{x:85,y:5}),{low:4.5,high:13})
store.undo()
deepStrictEqual(columnAt(current().project.stock,{x:85,y:5}),{low:5,high:13})
store.redo()
deepStrictEqual(columnAt(current().project.stock,{x:85,y:5}),{low:4.5,high:13})
store.setStockSourceFeature(null)
equal(current().project.features.length,2)
store.addRectFeature('Part', 1, 1, 10, 10, 5)
const part = current().project.features.find(f => f.name === 'Part')!
store.updateFeature(part.id, { operation: 'add', z_bottom: 0, z_top: 5 })
ok(store.addOperation('edge_route_outside', 'rough', { source: 'features', featureIds: [part.id] }))
const tab = { id: 'bridge', name: 'Bridge', x: 1, y: 1, w: 2, h: 2, z_top: 1, z_bottom: 0, visible: true }
useProjectStore.setState({ project: { ...current().project, tabs: [tab] } })
store.editBands({ action: 'split', splits: [4] })
for (const outline of [false, true]) {
  if (outline) store.setStockSourceFeature(a.id)
  const before = current()
  equal(before.project.stock.sourceFeatureId === a.id, outline)
  deepStrictEqual(before.project.bands?.layerTabs[0], [tab])
  equal(before.project.operations.length, 1)
  const snapshot = structuredClone(before.project)
  store.setShapedStock(a.id, b.id, alignment)
  equal(current().project, before.project)
  equal(current().history, before.history)
  deepStrictEqual(current().project, snapshot)
}
// Cell tops (#1551): never below the real blank anywhere in the cell, on either axis.
{
  const steps = [[0,0],[20,0],[20,8],[50,8],[80,0],[80,6],[50,20],[0,20]].map(([x,y]) => ({x,y}))
  const outline = [[0,0],[80,0],[70,24],[40,17],[0,24]].map(([x,y]) => ({x,y}))
  for (const axis of ['x', 'y'] as const) {
    const plan = axis === 'x' ? outline : outline.map(({x,y}) => ({x:y,y:x}))
    const made = shapeFromProfiles(polygonProfile(plan), polygonProfile(steps), a, { axis, reverse: false, offset: 0 })
    ok(typeof made !== 'string')
    const stock = { ...newProject('Cells','mm').stock, profile: polygonProfile(plan), ...made }
    const grid = { originX: -3.3, originY: -3.3, cellSize: 1.7, width: 52, height: 52 }
    const tops = shapedCellTops(stock, grid, -1)
    const cellOf = (x: number, y: number) =>
      Math.floor((y - grid.originY) / 1.7) * grid.width + Math.floor((x - grid.originX) / 1.7)
    for (let x = 0.05; x < 80; x += 0.21) {
      for (let y = 0.05; y < 80; y += 0.21) {
        const column = columnAt(stock, { x, y })
        if (column) ok(tops[cellOf(x, y)] >= column.high - 1e-5, `${axis} ${x} ${y}`)
      }
    }
    const [low, ledge, off] = [[35,8],[20,8],[35,40]].map(([x,y]) => axis === 'x' ? cellOf(x,y) : cellOf(y,x))
    equal(tops[low], 12)
    equal(tops[ledge], 20)
    equal(tops[off], -1)
  }
}
await getManifoldModule()
const mesh = buildStockMesh(p.stock, THEME_PALETTES.dark.three)
mesh.geometry.computeBoundingBox()
equal(mesh.geometry.boundingBox!.max.y,20)
