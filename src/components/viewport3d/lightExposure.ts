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

/**
 * The Light (exposure) preference shared by the 3D view and the Simulation
 * view (issue #1331). An app preference in localStorage, not a project setting.
 * Setting it updates the shared scene rig at once; each view re-renders on its
 * next animation frame.
 */

import { useSyncExternalStore } from 'react'
import { clampLightExposure, LIGHT_EXPOSURE_DEFAULT, setSceneLightExposure } from '../../engine/sceneLighting'
import { readFromStorage, writeToStorage } from '../../hooks/useLocalStorageState'

export const LIGHT_EXPOSURE_STORAGE_KEY = 'purecut.viewport.lightExposure'

const numberCodec = {
  serialize: (value: number) => String(value),
  deserialize: (raw: string) => {
    const value = Number(raw)
    if (!Number.isFinite(value)) throw new Error('not a number')
    return clampLightExposure(value)
  },
}

function storage(): Storage | null {
  return typeof window === 'undefined' ? null : window.localStorage
}

let exposure = readFromStorage(storage(), LIGHT_EXPOSURE_STORAGE_KEY, LIGHT_EXPOSURE_DEFAULT, numberCodec)
setSceneLightExposure(exposure)
const listeners = new Set<() => void>()

export function getLightExposure(): number {
  return exposure
}

export function setLightExposure(value: number): void {
  const next = clampLightExposure(value)
  if (next === exposure) return
  exposure = next
  setSceneLightExposure(next)
  writeToStorage(storage(), LIGHT_EXPOSURE_STORAGE_KEY, next, numberCodec)
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useLightExposure(): [number, (value: number) => void] {
  return [useSyncExternalStore(subscribe, getLightExposure, getLightExposure), setLightExposure]
}
