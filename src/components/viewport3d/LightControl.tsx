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

import { LIGHT_EXPOSURE_DEFAULT, LIGHT_EXPOSURE_MAX, LIGHT_EXPOSURE_MIN } from '../../engine/sceneLighting'
import { useI18n } from '../../i18n/i18nContext'
import { useLightExposure } from './lightExposure'

/**
 * The Light slider of the 3D view and the Simulation view (issue #1331). Both
 * views share one value; double-click returns it to the default.
 */
export function LightControl() {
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
