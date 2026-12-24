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

/** Typed failures of a height-image import (issue #1506). The dialog words them. */

export type HeightImageErrorCode =
  | 'unreadable'
  | 'too-large'
  | 'invalid-size'
  | 'invalid-smoothing'
  | 'too-detailed'
  | 'worker-failed'
  | 'cancelled'

export interface HeightImageErrorPayload {
  code: HeightImageErrorCode
  limit?: number
  detail?: string
}

export class HeightImageError extends Error {
  readonly code: HeightImageErrorCode
  readonly limit?: number
  readonly detail?: string

  constructor(payload: HeightImageErrorPayload) {
    super(payload.detail ?? payload.code)
    this.name = 'HeightImageError'
    this.code = payload.code
    this.limit = payload.limit
    this.detail = payload.detail
  }

  toPayload(): HeightImageErrorPayload {
    return {
      code: this.code,
      ...(this.limit !== undefined ? { limit: this.limit } : {}),
      ...(this.detail !== undefined ? { detail: this.detail } : {}),
    }
  }
}
