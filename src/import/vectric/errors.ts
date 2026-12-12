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

export type VectricImportErrorCode =
  | 'invalid-tolerance'
  | 'invalid-container'
  | 'unsupported-version'
  | 'corrupt-archive'
  | 'lzma-failed'
  | 'no-geometry'
  | 'too-many-triangles'
  | 'out-of-memory'
  | 'worker-failed'
  | 'worker-crashed'
  | 'cancelled'

export interface VectricImportErrorPayload {
  code: VectricImportErrorCode
  detail?: string
  limit?: number
}

export class VectricImportError extends Error {
  readonly code: VectricImportErrorCode
  readonly detail?: string
  readonly limit?: number

  constructor(payload: VectricImportErrorPayload) {
    super(payload.detail ? `${payload.code}: ${payload.detail}` : payload.code)
    this.name = 'VectricImportError'
    this.code = payload.code
    this.detail = payload.detail
    this.limit = payload.limit
  }

  toPayload(): VectricImportErrorPayload {
    return {
      code: this.code,
      ...(this.detail !== undefined ? { detail: this.detail } : {}),
      ...(this.limit !== undefined ? { limit: this.limit } : {}),
    }
  }
}

export function toVectricImportErrorPayload(err: unknown): VectricImportErrorPayload {
  if (err instanceof VectricImportError) {
    return err.toPayload()
  }
  if (err instanceof RangeError) {
    return { code: 'out-of-memory', detail: err.message || undefined }
  }
  if (err instanceof DOMException && err.name === 'AbortError') {
    return { code: 'cancelled' }
  }
  if (err instanceof Error) {
    return { code: 'worker-failed', detail: err.message || undefined }
  }
  return { code: 'worker-failed', detail: String(err) }
}

