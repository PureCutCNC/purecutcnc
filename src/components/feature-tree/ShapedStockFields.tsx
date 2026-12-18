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

import { useEffect, useMemo, useRef, useState } from 'react'
import type { Project } from '../../types/project'
import { loadSTLTransformedGeometry } from '../../engine/csg'
import { useI18n } from '../../i18n/i18nContext'
import { useProjectStore } from '../../store/projectStore'
import { activeSetup } from '../../store/helpers/activeFace'
import { pairedStock } from '../../store/helpers/shapedSource'
import { resolveFeatureInstance, resolveFeatureRow, resolvedProjectFeatures } from '../../store/helpers/resolveFeatures'
import { type Alignment, unsupportedRanges } from '../../engine/shapedStock'
import { bandFrame } from '../../engine/zBands'
import { formatLength } from '../../utils/units'
import { getProfileBounds, getStockBounds } from '../../types/project'
import { DraftNumberInput } from './DraftNumberInput'
import { Select } from '../Select'
import { PropertiesGroup } from '../common/PropertiesLayout'

// Project the actual model triangles into the side sketch. Keeping the
// canvas local means a draft reversal never changes the project or CAM.
function Elevation({ project, start, length, zero }: {
  project: Project; start: number; length: number; zero: number
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current
    const ctx = canvas?.getContext('2d')
    const { shaped, thickness } = project.stock
    if (!canvas || !ctx || !shaped) return
    const { width, height } = canvas
    const scale = Math.min((width-8)/length, (height-8)/thickness)
    const u = (n: number) => width/2 + (n-start-length/2)*scale
    const v = (n: number) => height/2 + (thickness/2-n)*scale
    ctx.clearRect(0,0,width,height)
    ctx.strokeStyle = ctx.fillStyle = getComputedStyle(canvas).color
    ctx.lineWidth = 2
    const outline = new Path2D()
    for (const p of shaped.section) outline.lineTo(u(p.x),v(p.y))
    outline.closePath()
    ctx.globalAlpha = 0.16
    ctx.fill(outline)
    ctx.globalAlpha = 1
    ctx.setLineDash([])
    ctx.stroke(outline)
    const component = shaped.axis === 'x' ? 0 : 1
    for (const feature of resolvedProjectFeatures(project)) {
      if (!feature.visible || feature.kind !== 'stl') continue
      const data = loadSTLTransformedGeometry(feature, project)
      if (!data) continue
      const { index, positions } = data
      for (let i = 0; i < index.length; i += 3) {
        ctx.beginPath()
        for (let j = i; j < i+3; j++) {
          const k = index[j]*3
          ctx.lineTo(u(positions[k+component]),v(positions[k+2]))
        }
        ctx.fill()
      }
    }
    ctx.setLineDash([8,4])
    ctx.beginPath()
    ctx.moveTo(0,v(zero))
    ctx.lineTo(width,v(zero))
    ctx.stroke()
  }, [project,start,length,zero])
  return <canvas ref={ref} width={640} height={180} style={{width:'100%',opacity:0.8}} aria-hidden="true" />
}

type Align = 'left' | 'center' | 'right' | 'custom'

export function ShapedStockFields({ close }: { close: () => void }) {
  const project = useProjectStore(s => s.project)
  const setShapedStock = useProjectStore(s => s.setShapedStock)
  const enterStockSketchEdit = useProjectStore(s => s.enterStockSketchEdit)
  const { t } = useI18n()
  const { stock, meta: { units } } = project
  const pair = stock.shaped
  const [open, setOpen] = useState(false)
  const [a, setA] = useState('')
  const [b, setB] = useState('')
  const [axis, setAxis] = useState(pair?.axis ?? 'x')
  const [reverse, setReverse] = useState(pair?.reverse ?? false)
  const [custom, setCustom] = useState(pair?.offset ?? 0)
  const savedAlign = pair?.align ?? (pair?.offset ? 'custom' : 'left')
  const [align, setAlign] = useState<Align>(savedAlign)
  const top = stock.sourceFeatureId ?? a
  const side = pair?.side.id ?? b
  const fmt = (n: number) => formatLength(n, units)
  const canAlign = useMemo(() => {
    const plan = stock.sourceFeature ? resolveFeatureRow(project, stock.sourceFeature) : resolveFeatureInstance(project, top)
    const elevation = pair ? resolveFeatureRow(project, pair.side) : resolveFeatureInstance(project, side)
    if (!plan || !elevation) return false
    const t = getProfileBounds(plan.sketch.profile)
    const s = getProfileBounds(elevation.sketch.profile)
    return s.maxX - s.minX > (axis === 'x' ? t.maxX - t.minX : t.maxY - t.minY) + 1e-7
  }, [project, stock.sourceFeature, pair, top, side, axis])
  const placement = useMemo<Alignment>(() => ({
    axis, reverse, offset: canAlign && align === 'custom' ? custom : 0,
    align: align === 'center' || align === 'right' ? align : undefined,
  }), [axis, reverse, canAlign, align, custom])
  const next = useMemo(() => top && side ? pairedStock(project, top, side, placement) : null,
    [project, top, side, placement])
  if (project.bands && !pair) return <PropertiesGroup key="layer-conflict">
    <span className="properties-hint">{t('featureTree.shape.layerConflict')}</span>
  </PropertiesGroup>
  if (!open && !pair) return <PropertiesGroup key="start">
    <button type="button" className="feat-btn" data-testid="shaped-start"
      onClick={() => setOpen(true)}>{t('featureTree.shape.title')}</button>
  </PropertiesGroup>
  const options = project.features.filter(f => {
    const row = resolveFeatureInstance(project, f.id)
    return row && row.kind !== 'stl' && row.sketch.profile.closed
  }).map(f => ({ value: f.id, label: f.name }))
  const preview = next && typeof next !== 'string' ? next : null
  // Compare the resolved offset: Center and Right derive it from the sketch lengths.
  // A rejected placement still needs a way back to the saved shape.
  const pending = !!pair && (pair.axis !== axis || pair.reverse !== reverse || pair.align !== placement.align ||
    pair.offset !== (preview?.stock.shaped?.offset ?? placement.offset))
  const canApply = !!preview && (!pair || pending)
  function discard() {
    if (!pair) return
    setAxis(pair.axis)
    setReverse(pair.reverse)
    setAlign(savedAlign)
    setCustom(pair.offset)
  }
  const bounds = preview && getStockBounds(preview.stock)
  const start = bounds ? axis === 'x' ? bounds.minX : bounds.minY : 0
  const length = bounds ? (axis === 'x' ? bounds.maxX : bounds.maxY) - start : 0
  const frame = bandFrame(preview ?? project, activeSetup(project))
  const gaps = preview ? unsupportedRanges(preview.stock, frame.low, frame.high, frame.bottom) : []
  const row = (isTop: boolean) => {
    const current = isTop ? stock.sourceFeature : pair?.side
    const label = t(isTop ? 'featureTree.shape.top' : 'featureTree.shape.side')
    return <div className={current && pair ? 'properties-layout-source' : undefined}
      data-testid={isTop ? 'shaped-top' : 'shaped-side'}>
      <label className="properties-field"><span>{label}</span>
        {current ? <input value={current.name} title={current.name} readOnly /> : <Select value={isTop ? top : side}
          options={[{value:'', label:'—'}, ...options.filter(f => f.value !== (isTop ? side : top))]}
          onChange={isTop ? setA : setB} />}
      </label>
      {pair && current && <button type="button" className="feat-btn"
        aria-label={t('featureTree.shape.editSource', { name: current.name })}
        onClick={() => { enterStockSketchEdit(current.id); close() }}>{t('featureTree.properties.stock.editSketch')}</button>}
    </div>
  }
  return <>
    <PropertiesGroup key="sources" title={t('featureTree.shape.sources')} data-testid="shaped-sources">
      {row(true)}{row(false)}
    </PropertiesGroup>
    <PropertiesGroup key="alignment" title={t('featureTree.shape.alignment')} data-testid="shaped-fields">
      <label className="properties-field"><span>{t('featureTree.shape.plane')}</span>
        <Select<'x'|'y'> value={axis} options={[{value:'x',label:'XZ'}, {value:'y',label:'YZ'}]} onChange={setAxis}/>
      </label>
      <label className="properties-check"><input type="checkbox" checked={reverse} onChange={e => setReverse(e.target.checked)}/>
        {t('featureTree.shape.reverse')}</label>
      {canAlign && <div className="stock-layer" style={{ breakInside: 'avoid' }}>
        <label className="properties-field" data-testid="shaped-align">
          <span>{t('featureTree.shape.align')}</span>
          <Select<Align> value={align} onChange={setAlign} options={[
            { value: 'left', label: t('featureTree.shape.left') },
            { value: 'center', label: t('featureTree.shape.center') },
            { value: 'right', label: t('featureTree.shape.right') },
            { value: 'custom', label: t('featureTree.shape.custom') },
          ]}/>
        </label>
        {align === 'custom' && <>
          <label className="properties-field"><span>{t('featureTree.shape.offset')}</span>
            <DraftNumberInput key={custom} value={custom} units={units} onCommit={setCustom}/></label>
          <span className="properties-hint">{t('featureTree.shape.offsetHint', { axis: axis.toUpperCase() })}</span>
        </>}
      </div>}
      {typeof next === 'string' && <span role="alert" className="cam-field-message">{t(`featureTree.shape.${next}`)}</span>}
      <div className="properties-layout-actions">
        {pending && <span className="properties-hint" role="status">{t('featureTree.shape.pending')}</span>}
        {pair
          ? <button type="button" className="feat-btn" disabled={!pending} onClick={discard}>{t('featureTree.shape.discard')}</button>
          : <button type="button" className="feat-btn" onClick={() => setOpen(false)}>{t('featureTree.modelPlacement.back')}</button>}
        <button type="button" className="feat-btn feat-btn--primary" data-testid="shaped-apply" disabled={!canApply}
          onClick={() => setShapedStock(top, side, placement)}>
          {t(pair ? 'featureTree.shape.apply' : 'featureTree.modelPlacement.apply')}
        </button>
      </div>
    </PropertiesGroup>
    {preview && (
      <PropertiesGroup key="side-view" startColumn title={t('featureTree.shape.sideView')} data-testid="shaped-preview">
        <Elevation project={preview} start={start} length={length} zero={frame.canonicalZero}/>
        <span className="properties-hint">{axis.toUpperCase()} {fmt(start)} → {fmt(start+length)} ({fmt(length)} {units}) · Z0 {fmt(frame.canonicalZero)} · H {fmt(preview.stock.thickness)} {units}</span>
        {gaps.length > 0 && <span role="alert" className="cam-field-message">{t('warnings.shapedSupport')} {axis.toUpperCase()} {gaps.map(([a,b]) => fmt(a)+'–'+fmt(b)).join(', ')} {units}</span>}
      </PropertiesGroup>
    )}
  </>
}
