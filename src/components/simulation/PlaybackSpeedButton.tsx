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

import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useOutsideDismiss } from '../../hooks/useOutsideDismiss'
import { useI18n } from '../../i18n/i18nContext'
import { Icon } from '../Icon'

/** Space kept between the popout and the window edge, in CSS px. */
const EDGE = 8

interface PlaybackSpeedButtonProps {
  /** The current multiplier, always with one decimal ("2.0×"). */
  multiplier: string
  disabled: boolean
  /** The Speed and Step controls. */
  children: ReactNode
}

/**
 * The playback bar's speed button (issue #1441): shows the current multiplier
 * and opens the Speed and Step controls in a popout, above the bar unless the
 * bar was dragged too near the top of the window for it to fit there.
 */
export function PlaybackSpeedButton({ multiplier, disabled, children }: PlaybackSpeedButtonProps) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const host = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const panelId = useId()
  useOutsideDismiss({ open, refs: host, onDismiss: () => setOpen(false) })

  useLayoutEffect(() => {
    const element = panel.current
    if (!open || !element) return
    const box = element.getBoundingClientRect()
    if (box.top < EDGE) element.dataset.side = 'below'
    const overflow = box.right + EDGE - window.innerWidth
    if (overflow > 0) element.style.marginLeft = `${-overflow}px`
  }, [open])

  return (
    <div
      className="simulation-playback-speed"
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
        className="simulation-playback-bar__btn simulation-playback-speed__button"
        title={t('viewport.sim.speedAndStep')}
        aria-label={`${t('viewport.sim.speedAndStep')} ${multiplier}`}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        disabled={disabled}
        onClick={() => setOpen((previous) => !previous)}
      >
        <Icon id="gauge" size={18} />
        <span className="simulation-playback-speed__value">{multiplier}</span>
        <Icon id="chevron-down" size={14} className="simulation-playback-speed__chevron" />
      </button>
      {open && (
        <div className="simulation-playback-speed__panel" id={panelId} ref={panel}>
          {children}
        </div>
      )}
    </div>
  )
}
