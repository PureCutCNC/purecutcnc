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
import { VERIFY_TIP_RUBBING_THRESHOLD, type VerifyCutterContactTelemetry } from '../../engine/simulation/cutterContactVerify'
import { useI18n } from '../../i18n/i18nContext'
import { formatLength, type Units } from '../../utils/units'
import { Icon } from '../Icon'

const LATITUDE_LABELS = [
  '0–10°',
  '10–20°',
  '20–30°',
  '30–40°',
  '40–50°',
  '50–60°',
  '60–70°',
  '70–80°',
  '80–90°',
] as const

interface VerifyCutterContactProps {
  telemetry: VerifyCutterContactTelemetry
  tipRubbingColour: string
  units: Units
}

/** Collapsed-by-default 9-bin cutter-contact breakdown rendered inside VerifyPanel (#1481). */
export function VerifyCutterContact({ telemetry, tipRubbingColour, units }: VerifyCutterContactProps) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)

  const binTotal = telemetry.latitudeBins.reduce((sum, value) => sum + value, 0)
  const maxBin = Math.max(...telemetry.latitudeBins, 0)
  const spreadIndex = Math.round(telemetry.contactSpreadIndex)
  const deadTipPct = Math.round(telemetry.deadTipDistanceRatio * 100)
  const climbPct = Math.round(telemetry.climbDistanceRatio * 100)
  const conventionalPct = Math.round(telemetry.conventionalDistanceRatio * 100)
  const downhillPct = Math.round(telemetry.downhillDistanceRatio * 100)
  const highDeadTip = telemetry.deadTipDistanceRatio > VERIFY_TIP_RUBBING_THRESHOLD

  return (
    <div className={`verify-contact${open ? ' verify-contact--open' : ''}`}>
      <button
        type="button"
        className="verify-contact__toggle"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <Icon
          id="chevron-down"
          size={12}
          className={open ? 'verify-contact__chevron verify-contact__chevron--open' : 'verify-contact__chevron'}
        />
        <span className="verify-contact__title">{t('verify.cutterContact.title')}</span>
        {!open && (
          <span className="verify-contact__summary">
            {t('verify.cutterContact.collapsedSummary', { index: spreadIndex })}
          </span>
        )}
      </button>
      {open && (
        <div className="verify-contact__body">
          <div className="verify-contact__stats">
            <div className="verify-contact__stat">
              <span className="verify-contact__stat-label">{t('verify.cutterContact.spread')}</span>
              <span className="verify-contact__stat-value">{spreadIndex} / 100</span>
            </div>
            <div className="verify-contact__stat">
              <span className="verify-contact__stat-label">{t('verify.cutterContact.deadTip')}</span>
              <span
                className="verify-contact__stat-value"
                style={highDeadTip ? { color: tipRubbingColour } : undefined}
              >
                {deadTipPct}%
              </span>
            </div>
            {telemetry.taperFlankDistance > 0 && (
              <div className="verify-contact__stat">
                <span className="verify-contact__stat-label">{t('verify.cutterContact.taperFlank')}</span>
                <span className="verify-contact__stat-value">
                  {formatLength(telemetry.taperFlankDistance, units)} {units}
                </span>
              </div>
            )}
          </div>

          <div className="verify-contact__bins" role="list" aria-label={t('verify.cutterContact.latitudeHeading')}>
            <div className="verify-contact__section-label">{t('verify.cutterContact.latitudeHeading')}</div>
            {telemetry.latitudeBins.map((value, index) => {
              const pct = binTotal > 0 ? Math.round((value / binTotal) * 100) : 0
              const barWidth = maxBin > 0 ? Math.max(pct > 0 ? 2 : 0, (value / maxBin) * 100) : 0
              const isDeadTipBin = index === 0 && highDeadTip
              return (
                <div key={LATITUDE_LABELS[index]} className="verify-contact__bin-row" role="listitem">
                  <span className="verify-contact__bin-angle">{LATITUDE_LABELS[index]}</span>
                  <span className="verify-contact__bin-track" aria-hidden="true">
                    <span
                      className="verify-contact__bin-fill"
                      style={{
                        width: `${barWidth}%`,
                        ...(isDeadTipBin ? { background: tipRubbingColour } : {}),
                      }}
                    />
                  </span>
                  <span className="verify-contact__bin-pct">{pct}%</span>
                </div>
              )
            })}
          </div>

          <div className="verify-contact__breakdown">
            <span>{t('verify.cutterContact.climb', { percent: climbPct })}</span>
            <span>{t('verify.cutterContact.conventional', { percent: conventionalPct })}</span>
            <span>{t('verify.cutterContact.downhill', { percent: downhillPct })}</span>
          </div>
        </div>
      )}
    </div>
  )
}
