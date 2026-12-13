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
import { useI18n } from '../../i18n/i18nContext'
import { useProjectStore } from '../../store/projectStore'
import { activeSetup, isFaceEditInProgress } from '../../store/helpers/activeFace'
import { projectType } from '../../store/helpers/projectType'
import { isBarStock } from '../../types/barStock'
import { bandDescription, bandProblem } from '../../engine/zBands'

export function BandControls() {
  const store = useProjectStore()
  const { project, setActiveSetup, editBands } = store
  const { bands, stock, setups } = project
  const { t } = useI18n()
  const [glued, setGlued] = useState(false)
  if (projectType(project) !== 'milling' || isBarStock(stock)) return null
  const current = activeSetup(project)
  const position = setups.findIndex(s => s.id === current.id)
  const issue = project.operations.filter(op => op.enabled && op.setupId === current.id)
    .map(op => bandProblem(project, op)).find(Boolean)
  const split = (splits: number[]) => editBands({ action: 'split', glued: bands ? !!bands.layerTabs : glued, splits })
  return <details className="band-controls">
    <summary>{t('cam.bands.title')}{bands && ' · ' + ((current.band ?? 0) + 1) + ' / ' + (bands.splits.length + 1)}</summary>
    <fieldset disabled={isFaceEditInProgress(store)}>
      {!bands ? <>
        <select aria-label={t('cam.bands.mode')} value={glued ? 'glue' : 'single'} onChange={e => setGlued(e.target.value === 'glue')}>
          <option value="single">{t('cam.bands.single')}</option>
          <option value="glue">{t('cam.bands.glued')}</option>
        </select>
        <button className="feat-btn" onClick={() => split([stock.thickness / 2])}>{t('cam.bands.start')}</button>
      </> : <>
        <strong>{t(bands.layerTabs ? 'cam.bands.glued' : 'cam.bands.single')}</strong>
        {bands.splits.map((z, i) => <label key={i}>
          {t('cam.bands.split')} {i + 1}
          <input key={z} type="number" step="any" defaultValue={z} min={bands.splits[i - 1] ?? 0}
            max={bands.splits[i + 1] ?? stock.thickness}
            onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
            onBlur={e => {
              if (!split(bands.splits.map((v, j) => j === i ? e.target.valueAsNumber : v))) e.target.value = String(z)
            }} /> {project.meta.units}
        </label>)}
        <button className="feat-btn" onClick={() => split([...bands.splits, (bands.splits[bands.splits.length - 1] + stock.thickness) / 2])}>
          {t('cam.bands.add')}
        </button>
        <label>{t('cam.bands.program')}
          <select value={current.id} onChange={e => setActiveSetup(e.target.value)}>
            {setups.map((s, i) => <option key={s.id} value={s.id}>{i + 1}. {s.name}</option>)}
          </select>
          {([-1, 1] as const).map(direction => <button key={direction} className="feat-btn"
            aria-label={t(direction < 0 ? 'cam.bands.up' : 'cam.bands.down')} disabled={!setups[position + direction]}
            onClick={() => editBands({ action: 'order', id: current.id, direction })}>{direction < 0 ? '↑' : '↓'}</button>)}
        </label>
        <span>{bandDescription(project, current)}</span>
        {issue && <span role="alert">{issue}</span>}
      </>}
    </fieldset>
  </details>
}
