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

/** The picture and settings kept with a relief's mesh so it can be edited later (issue #1508). */

import { decodeBase64Data, encodeBytesToBase64 } from '../../engine/persistedMeshCodec'
import type { PersistedHeightImage, PersistedImportedMesh } from '../../types/project'
import { isHeightCurve, isLinearHeightCurve } from './heightCurve'
import type { HeightImageSettings } from './heightImage'

/** Larger pictures still import, but are not kept in the project. */
export const MAX_SAVED_PICTURE_BYTES = 10 * 1024 * 1024

export interface HeightImageFile {
  fileName: string
  bytes: ArrayBuffer
}

export function saveHeightImage(file: HeightImageFile, settings: HeightImageSettings): PersistedHeightImage | undefined {
  if (file.bytes.byteLength > MAX_SAVED_PICTURE_BYTES) return undefined
  return { fileName: file.fileName, data: encodeBytesToBase64(new Uint8Array(file.bytes)), settings: persistedSettings(settings) }
}

export function persistedSettings(settings: HeightImageSettings): PersistedHeightImage['settings'] {
  const { width, relief, base, smoothing, invert, curve } = settings
  return {
    width, relief, base, smoothing, invert,
    ...(curve && !isLinearHeightCurve(curve) ? { curve: curve.map(([level, height]): [number, number] => [level, height]) } : {}),
  }
}

/** The saved picture of a mesh, or null when it has none or a file was edited into nonsense. */
export function savedHeightImage(asset: PersistedImportedMesh | null | undefined): PersistedHeightImage | null {
  const saved = asset?.heightImage
  if (!saved || typeof saved.data !== 'string' || typeof saved.fileName !== 'string' || !saved.settings) return null
  const { width, relief, base, smoothing, invert, curve } = saved.settings
  if (![width, relief, base, smoothing].every(Number.isFinite) || typeof invert !== 'boolean') return null
  return curve === undefined || isHeightCurve(curve) ? saved : null
}

/** The same picture for a mesh scaled by `scale`. */
export function scaledHeightImage(saved: PersistedHeightImage, scale: number): PersistedHeightImage {
  if (scale === 1) return saved
  const { width, relief, base, smoothing } = saved.settings
  return {
    ...saved,
    settings: { ...saved.settings, width: width * scale, relief: relief * scale, base: base * scale, smoothing: smoothing * scale },
  }
}

export function savedHeightImageBytes(saved: PersistedHeightImage): ArrayBuffer | null {
  return decodeBase64Data(saved.data)
}
