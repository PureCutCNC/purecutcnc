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

import { bandFrame } from '../../engine/zBands'
import { useLayerDraft, type Draft } from './layerDraft'
import { useI18n } from '../../i18n/i18nContext'
import { useProjectStore } from '../../store/projectStore'
import { activeSetup, isFaceEditInProgress } from '../../store/helpers/activeFace'
import { editBands, layerRows } from '../../store/helpers/bandEdits'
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
  const valid = draft && editBands(project, { ...draft, confirmed: true })
  const numbers = (i: number) => {
    const low = splits[i - 1] ?? 0
    const high = splits[i] ?? stock.thickness
    return 'Z ' + fmt(low) + '–' + fmt(high) + ' ' + units + ' · ' + t('featureTree.properties.thickness') + ' ' + fmt(high - low)
  }
  return <section className="stock-layers" aria-label={t('cam.bands.title')}>
    <strong>{t('cam.bands.title')}</strong>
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
        <label className="properties-field"><span>{t('cam.bands.layer')} {i + 1}</span>
          <input value={row.name} onChange={e => set({ ...draft, layers: layers.map((r, j) =>
            i === j ? { ...r, name: e.target.value } : r) })} />
        </label>
        <span className="properties-hint">{numbers(i)}</span>
        <div className="layer-actions">
          <button type="button" className="feat-btn" onClick={() => split(i)}>{t('cam.bands.add')}</button>
          {i < splits.length && <button type="button" className="feat-btn" onClick={() => merge(i, 2)}>{t('cam.bands.merge')}</button>}
        </div>
        {i < splits.length && <label className="properties-field">
          <span>{t('cam.bands.split')} {i + 1}</span>
          <DraftNumberInput key={splits[i]} units={units} value={splits[i]}
            validate={v => v > (splits[i - 1] ?? 0) && v < (splits[i + 1] ?? stock.thickness)}
            onCommit={v => set({ ...draft, splits: splits.map((z, j) => i === j ? v : z) })} />
        </label>}
      </div>)}
      {splits.length > 0 && <LayerZeroField datum={datum} onChange={next => set({ ...draft, datum: next })} />}
      {bands && splits.length > 0 && <button type="button" className="feat-btn" onClick={() => merge(0, layers.length)}>
        {t('cam.bands.single')}</button>}
      {combining && <>
        {project.setups.map(s => <div key={s.id} className="properties-hint">
          <strong>{s.name}</strong> · {s.orientation.axis.toUpperCase()} · {s.registration.length} {t('cam.bands.references')}
          {' · '}{bands?.layerTabs[s.band ?? 0].length} {t('cam.operation.tabs')}
          <div>{project.operations.filter(op => op.setupId === s.id).map(op => op.name).join(', ')}</div>
        </div>)}
        <div>Z0 · {t(bands?.datum === 'table' ? 'cam.bands.table' : 'cam.bands.surface')} → {splits.length
          ? t(datum === 'table' ? 'cam.bands.table' : 'cam.bands.surface') : fmt(project.origin.z) + ' ' + units}</div>
        <label className="properties-check"><input type="checkbox" checked={draft.confirmed}
          onChange={e => set({ ...draft, confirmed: e.target.checked })} />{t('cam.bands.confirm')}</label>
      </>}
      {!valid && <span className="cam-field-message" role="alert">{t('cam.bands.invalid')}</span>}
      <div className="layer-actions">
        <button type="button" className="btn-secondary" onClick={() => set(null)}>{t('dialogs.common.cancel')}</button>
        <button type="button" className="btn-primary" disabled={!valid || (combining && !draft.confirmed)}
          onClick={() => { store.editBands(draft); set(null) }}>{t('dialogs.common.apply')}</button>
      </div>
    </>}
  </section>
}
