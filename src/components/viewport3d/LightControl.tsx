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

import { useId, useRef, useState } from 'react'
import { LIGHT_EXPOSURE_DEFAULT, LIGHT_EXPOSURE_MAX, LIGHT_EXPOSURE_MIN } from '../../engine/sceneLighting'
import { useOutsideDismiss } from '../../hooks/useOutsideDismiss'
import { useI18n } from '../../i18n/i18nContext'
import { Icon } from '../Icon'
import { useLightExposure } from './lightExposure'

/**
 * The Light slider of the 3D view and the Simulation view (issue #1331). Both
 * views share one value; double-click returns it to the default.
 */
function LightControl() {
  const { t } = useI18n()
  const [exposure, setExposure] = useLightExposure()
  return (
    <label
      className="viewport-light-control"
      title={t('viewport.lightTitle')}
      onDoubleClick={() => setExposure(LIGHT_EXPOSURE_DEFAULT)}
    >
      <span className="viewport-light-control__label">{t('viewport.lightLabel')}</span>
      <input
        className="viewport-light-control__slider"
        type="range"
        data-testid="light-exposure"
        min={LIGHT_EXPOSURE_MIN}
        max={LIGHT_EXPOSURE_MAX}
        step={0.05}
        value={exposure}
        onChange={(event) => setExposure(Number(event.target.value))}
      />
      <span className="viewport-light-control__value">{`${Math.round(exposure * 100)}%`}</span>
    </label>
  )
}

/** Open the shared slider without changing either viewport's toolbar layout. */
export function LightButton() {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const host = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panelId = useId()
  useOutsideDismiss({ open, refs: host, onDismiss: () => setOpen(false) })

  return (
    <div
      className="viewport-light"
      ref={host}
      onKeyDown={(event) => {
        if (open && event.key === 'Escape') trigger.current?.focus({ preventScroll: true })
      }}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false)
      }}
    >
      <button
        type="button"
        ref={trigger}
        className="simulation-toolbar-toggle"
        aria-label={t('viewport.lightLabel')}
        title={t('viewport.lightLabel')}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen(previous => !previous)}
      >
        <Icon id="light" size={20} />
        <Icon id="chevron-down" size={14} className="viewport-light__chevron" />
      </button>
      {open && (
        <div className="viewport-light__panel" id={panelId}>
          <LightControl />
        </div>
      )}
    </div>
  )
}
