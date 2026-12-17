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
import { sectionContact, shapeFromProfiles, columnAt, sectionStrips, unsupportedRanges } from './shapedStock'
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
const yz = shapeFromProfiles(rectProfile(0,0,20,100),polygonProfile(side),b,{...alignment,axis:'y',reverse:true})
ok(typeof yz !== 'string')
deepStrictEqual(columnAt({...p.stock,profile:rectProfile(0,0,20,100),...yz},{x:10,y:15}),{low:5,high:13})
const crossing = polygonProfile([[0,0],[100,10],[100,0],[0,10]].map(([x,y]) => ({x,y})))
equal(shapeFromProfiles(p.stock.profile,crossing,b,alignment),'intersection')
const split = editBands(p,{action:'split',splits:[10]})!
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
equal(decodeProjectFormat(saved).project.stock.shaped?.side.id,b.id)
throws(() => decodeProjectFormat({...saved, shapedBlank: {...saved.shapedBlank,shaped:null}}))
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
await getManifoldModule()
const mesh = buildStockMesh(p.stock, THEME_PALETTES.dark.three)
mesh.geometry.computeBoundingBox()
equal(mesh.geometry.boundingBox!.max.y,20)
