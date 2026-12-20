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

import { useState } from 'react'
import { bandFrame } from '../../engine/zBands'
import { useLayerDraft, type Draft } from './layerDraft'
import { useI18n } from '../../i18n/i18nContext'
import { useProjectStore } from '../../store/projectStore'
import { activeSetup, isFaceEditInProgress } from '../../store/helpers/activeFace'
import { previewBandEdit, layerRows, type BandConflict } from '../../store/helpers/bandEdits'
import type { Point, Project, RegistrationTarget } from '../../types/project'
import { formatLength } from '../../utils/units'
import { DraftNumberInput } from './DraftNumberInput'
import { Select } from '../Select'

type Datum = Draft['datum']

function LayerZeroField({ datum, onChange }: { datum: Datum; onChange: (next: Datum) => void }) {
  const { t } = useI18n()
  return (
    <label className="properties-field layer-zero">
      <span>{t('cam.bands.allLayersZero')}</span>
      <Select<Datum> value={datum} options={[
        { value: 'surface', label: t('cam.bands.surface') },
        { value: 'table', label: t('cam.bands.table') },
      ]} onChange={onChange} />
    </label>
  )
}

/** Origin edits the same zero as Stock, without rebuilding layers or touching the single-blank Z. */
export function LayerOrigin() {
  const project = useProjectStore(s => s.project)
  const edit = useProjectStore(s => s.editBands)
  if (!project.bands) return null
  const { name, datum } = bandFrame(project, activeSetup(project))
  const { units } = project.meta
  return <>
    <LayerZeroField datum={project.bands.datum} onChange={next => edit({ action: 'datum', datum: next })} />
    <span className="properties-hint">{name} · Z0 = {formatLength(datum, units)} {units}</span>
  </>
}

export function StockThicknessField({ project, minimum, onCommit }: {
  project: Project
  minimum: number
  onCommit: (next: number) => void
}) {
  const { t } = useI18n()
  const { stock, bands, meta: { units } } = project
  const highest = bands?.splits.at(-1)
  const [rejected, setRejected] = useState<number | null>(null)
  return <>
    <label className="properties-field" onInput={() => setRejected(null)}>
      <span>{t('featureTree.properties.thickness')}</span>
      <DraftNumberInput value={stock.thickness} units={units}
        validate={next => {
          if (highest !== undefined && next <= highest) {
            setRejected(highest)
            return false
          }
          return next >= minimum
        }}
        onCommit={onCommit} />
    </label>
    {highest !== undefined && rejected === highest && (
      <span role="alert" className="cam-field-message">{t('cam.bands.thicknessConflict', {
        split: formatLength(highest, units), units,
      })}</span>
    )}
  </>
}

function ConversionError({ problem }: { problem: BandConflict | null }) {
  const { t } = useI18n()
  function message() {
    switch (problem?.conflict) {
      case 'name': return t('cam.bands.nameConflict', { layer: problem.layer })
      case 'sameFace': return t('cam.bands.sameFace', {
        face: t(problem.bottom ? 'cam.setup.bottom' : 'cam.setup.top'), names: problem.names,
      })
      case 'height': return t('cam.bands.heightConflict')
      case 'tabs': return t('cam.bands.tabConflict', { first: problem.first, second: problem.second })
      case 'setup': {
        const labels = { axis: t('cam.setup.flipAxis'), notes: t('cam.setup.notes'), registration: t('cam.setup.registration') }
        return t('cam.bands.setupConflict', { first: problem.first, second: problem.second,
          fields: problem.fields.map(f => labels[f]).join(', ') })
      }
      default: return t('cam.bands.invalid')
    }
  }
  return <span className="cam-field-message" role="alert">{message()}</span>
}

function MergePreview({ draft }: { draft: Draft }) {
  const { t } = useI18n()
  const { source: project, layers, splits, datum } = draft
  const { bands, meta: { units } } = project
  if (!bands) return null
  const fmt = (v: number) => formatLength(v, units)
  const point = (p: Point) => '(' + fmt(p.x) + ', ' + fmt(p.y) + ')'
  const targetLabel = (target: RegistrationTarget) => {
    if (target.type === 'feature') return project.features.find(f => f.id === target.featureId)?.name ?? target.featureId
    if (target.type === 'point') return point(target.point) + ' ' + units
    return point(target.start) + ' → ' + point(target.end) + ' ' + units
  }
  const reference = (value: Draft['datum'], height: number) => value === 'table'
    ? t('cam.bands.table') + ' 0' : t('cam.bands.surface') + ' ' + fmt(height)
  return <div className="layer-preview">
    <strong>{t('cam.bands.preview')}</strong>
    {layers.map(({ id, sources, name }, dest) => {
      if (sources.length < 2) return null
      const height = (splits[dest] ?? project.stock.thickness) - (splits[dest - 1] ?? 0)
      const nextZero = splits.length ? reference(datum, height) : fmt(project.origin.z)
      return <div key={id}>
        {sources.map(index => {
          const previous = (bands.splits[index] ?? project.stock.thickness) - (bands.splits[index - 1] ?? 0)
          const tabs = bands.layerTabs[index]
          return <div key={index} className="layer-preview__source">
            <strong>{bands.layers[index].name} → {splits.length ? name.trim() : t('cam.bands.oneBlank')}</strong>
            <div>Z0 · {reference(bands.datum, previous)} → {nextZero} {units}</div>
            <div>{t('cam.operation.tabs')} · {tabs.map(tab => tab.name).join(', ') || '—'}</div>
            {project.setups.filter(s => s.band === index).map(setup => {
              const operations = project.operations.filter(op => op.setupId === setup.id)
              const bottom = setup.orientation.angleDeg === 180
              return <div key={setup.id} className="layer-preview__face">
                <strong>{t(bottom ? 'cam.setup.bottom' : 'cam.setup.top')}</strong>
                {bottom && <> · {t('cam.setup.flipAxis')} {setup.orientation.axis.toUpperCase()}</>}
                <div>{t('cam.panel.operations')} · {operations.map(op => op.name).join(', ') || '—'}</div>
                {(bottom || setup.registration.length > 0) && <div>{t('cam.setup.registration')} · {setup.registration.map(ref =>
                  t(`cam.setup.${ref.kind}`) + ' ' + targetLabel(ref.target)).join(', ') || '—'}</div>}
                {setup.notes && <div>{t('cam.setup.notes')} · {setup.notes}</div>}
              </div>
            })}
          </div>
        })}
      </div>
    })}
  </div>
}

export function StockLayers() {
  const { t } = useI18n()
  const store = useProjectStore()
  const { project, setActiveSetup } = store
  const { bands, stock, meta: { units } } = project
  const setup = activeSetup(project)
  const draft = useLayerDraft(s => s.draft?.source === project ? s.draft : null)
  const set = (next: Draft | null) => useLayerDraft.setState({ draft: next })
  const initial: Draft = { source: project, action: 'apply', splits: bands?.splits ?? [],
    layers: bands ? layerRows(project) : [{ ...layerRows(project)[0], name: t('cam.bands.layer') + ' 1' }], datum: bands?.datum ?? 'surface', confirmed: false }
  const current = draft ?? initial
  const { layers, splits, datum } = current
  const fmt = (z: number) => formatLength(z, units)
  const split = (i: number) => {
    const next = layers.slice()
    const boundaries = splits.slice()
    let n = layers.length + 1
    const label = (number: number) => t('cam.bands.layer') + ' ' + number
    while (layers.some(l => l.id === 'layer-' + n || l.name === label(n))) n++
    next.splice(i + 1, 0, { id: 'layer-' + n, name: label(n), sources: [] })
    boundaries.splice(i, 0, ((splits[i - 1] ?? 0) + (splits[i] ?? stock.thickness)) / 2)
    set({ ...current, layers: next, splits: boundaries, confirmed: false })
  }
  const merge = (i: number, count: number) => {
    const rows = layers.slice()
    const sources = rows.slice(i, i + count).flatMap(r => r.sources)
    rows.splice(i, count, { ...rows[i], sources })
    const boundaries = splits.slice()
    boundaries.splice(i, count - 1)
    set({ ...current, layers: rows, splits: boundaries, confirmed: false })
  }
  const combining = layers.some(r => r.sources.length > 1)
  const preview = draft && previewBandEdit(project, { ...draft, confirmed: true })
  const valid = preview && !('conflict' in preview)
  const numbers = (i: number) => {
    const low = splits[i - 1] ?? 0
    const high = splits[i] ?? stock.thickness
    return 'Z ' + fmt(low) + '–' + fmt(high) + ' ' + units + ' · ' + t('featureTree.properties.thickness') + ' ' + fmt(high - low)
  }
  return <section className="stock-layers" aria-label={t('cam.bands.title')}>
    <h3 className="properties-layout-title">{t('cam.bands.title')}</h3>
    {bands && <span className="properties-hint" data-filter-label>{t('featureTree.shape.layerConflict')}</span>}
    {!draft ? <>
      {bands && <span className="properties-hint">{t('cam.bands.table')} 0 · Z0 {t(bands.datum === 'table' ? 'cam.bands.table' : 'cam.bands.surface')}</span>}
      {bands?.layers.map((layer, i) => <button type="button" key={layer.id} className="feat-btn stock-layer"
        aria-pressed={setup.band === i} disabled={isFaceEditInProgress(store)}
        onClick={() => {
          const dest = project.setups.find(s => s.band === i && s.orientation.angleDeg === setup.orientation.angleDeg)
          if (dest) setActiveSetup(dest.id)
        }}><strong>{layer.name}</strong><span>{numbers(i)}</span></button>)}
      <button type="button" className="feat-btn" disabled={isFaceEditInProgress(store)}
        onClick={() => bands ? set(initial) : split(0)}>{t(bands ? 'cam.bands.edit' : 'cam.bands.start')}</button>
    </> : <>
      {layers.map((row, i) => <div className="stock-layer" key={row.id}>
        {splits.length ? <label className="properties-field"><span>{t('cam.bands.layer')} {i + 1}</span>
          <input value={row.name} onChange={e => set({ ...draft, confirmed: false, layers: layers.map((r, j) =>
            i === j ? { ...r, name: e.target.value } : r) })} />
        </label> : <strong>{t('cam.bands.oneBlank')}</strong>}
        <span className="properties-hint">{numbers(i)}</span>
        <div className="layer-actions">
          <button type="button" className="feat-btn" onClick={() => split(i)}>{t('cam.bands.add')}</button>
          {i < splits.length && <button type="button" className="feat-btn" onClick={() => merge(i, 2)}>{t('cam.bands.merge')}</button>}
        </div>
        {i < splits.length && <label className="properties-field">
          <span>{t('cam.bands.split')} {i + 1}</span>
          <DraftNumberInput key={splits[i]} units={units} value={splits[i]}
            validate={v => v > (splits[i - 1] ?? 0) && v < (splits[i + 1] ?? stock.thickness)}
            onCommit={v => set({ ...draft, confirmed: false, splits: splits.map((z, j) => i === j ? v : z) })} />
        </label>}
      </div>)}
      {splits.length > 0 && <LayerZeroField datum={datum} onChange={next => set({ ...draft, confirmed: false, datum: next })} />}
      {bands && splits.length > 0 && <button type="button" className="feat-btn" onClick={() => merge(0, layers.length)}>
        {t('cam.bands.single')}</button>}
      {combining && <>
        <MergePreview draft={draft} />
        <label className="properties-check"><input type="checkbox" disabled={!valid} checked={draft.confirmed}
          onChange={e => set({ ...draft, confirmed: e.target.checked })} />{t('cam.bands.confirm')}</label>
      </>}
      {!valid && <ConversionError problem={preview && 'conflict' in preview ? preview : null} />}
      <div className="layer-actions">
        <button type="button" className="btn-secondary" onClick={() => set(null)}>{t('dialogs.common.cancel')}</button>
        <button type="button" className="btn-primary" disabled={!valid || (combining && !draft.confirmed)}
          onClick={() => { store.editBands(draft); set(null) }}>{t('dialogs.common.apply')}</button>
      </div>
    </>}
  </section>
}
