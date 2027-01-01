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
 * The page side of the height-image worker (issue #1606), against a stand-in
 * worker that runs the real worker module and copies messages as a browser does.
 *
 * Run with: npx tsx src/import/heightImage/heightImageClient.test.ts
 */

import { pngFile } from '../../test/pngFixtures'
import { HeightImageError, type HeightImageErrorCode } from './errors'
import { readHeightImage } from './heightImage'
import type { HeightImageResponse, HeightImageWorkerRequest } from './heightImageClient'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

async function rejects(run: Promise<unknown>, code: HeightImageErrorCode, message: string): Promise<HeightImageError> {
  try {
    await run
  } catch (error: unknown) {
    assert(error instanceof HeightImageError && error.code === code, `${message}: got ${String(error)}`)
    return error
  }
  throw new Error(`Assertion failed: ${message}: nothing was thrown`)
}

interface WorkerScope {
  onmessage: ((event: { data: HeightImageWorkerRequest }) => void) | null
  postMessage: (message: HeightImageResponse, transfer?: Transferable[]) => void
}

const globals = globalThis as unknown as { self?: WorkerScope; Worker?: unknown; OffscreenCanvas?: unknown }
// One request runs at a time here, so the newest worker is the one answered.
const scope: WorkerScope = {
  onmessage: null,
  postMessage: (message, transfer = []) => FakeWorker.instances.at(-1)?.answer(structuredClone(message, { transfer })),
}

class FakeWorker {
  static instances: FakeWorker[] = []
  /** Leaves requests unanswered, like a worker that is still busy. */
  static silent = false
  terminated = false
  onmessage: ((event: { data: HeightImageResponse }) => void) | null = null
  onerror: ((event: { message: string }) => void) | null = null

  constructor() {
    FakeWorker.instances.push(this)
  }

  postMessage(message: HeightImageWorkerRequest, transfer: Transferable[] = []): void {
    const data = structuredClone(message, { transfer })
    if (!FakeWorker.silent) scope.onmessage?.({ data })
  }

  answer(data: HeightImageResponse): void {
    if (!this.terminated) this.onmessage?.({ data })
  }

  terminate(): void {
    this.terminated = true
  }
}

globals.self = scope
globals.Worker = FakeWorker
await import('./heightImage.worker')
const { meshHeightImageInWorker, readHeightImageInWorker } = await import('./heightImageClient')

const last = (): FakeWorker => {
  const worker = FakeWorker.instances.at(-1)
  assert(worker, 'a worker was started')
  return worker
}

const picture = pngFile({ width: 20, height: 10, bitDepth: 16, colorType: 4, pixel: (x, y) => [x * 3000 + y, x < 5 ? 0 : 65535] }).buffer

// ── A picture read in the worker is the same as one read here ───────────
{
  const before = new Uint8Array(picture.slice(0))
  const image = await readHeightImageInWorker(picture)
  const here = await readHeightImage(picture)
  assert(JSON.stringify(image) === JSON.stringify(here), 'the samples, size and flags match a direct read')
  assert(image.alpha !== null && image.gray.length === 200, 'opacity comes back too')
  assert(last().terminated, 'the worker ends after a read')
  // The import dialog saves these bytes with the project.
  assert(picture.byteLength === before.length && before.every((byte, i) => byte === new Uint8Array(picture)[i]), 'the file bytes stay usable')

  const settings = { width: 40, relief: 5, base: 2, smoothing: 0, invert: false }
  const mesh = await meshHeightImageInWorker({ image, settings, units: 'mm' })
  assert(mesh.index.length > 0 && mesh.bounds.maxX > mesh.bounds.minX, 'the read picture still meshes')
  assert(image.gray.length === 200 && last().terminated, 'meshing keeps the samples and ends its worker')
}

// ── Typed errors arrive unchanged, and the worker still ends ────────────
{
  await rejects(readHeightImageInWorker(picture.slice(0, 60)), 'unreadable', 'a file cut short')
  assert(last().terminated, 'the worker ends after a failure')
  const huge = picture.slice(0)
  new DataView(huge).setUint32(16, 8001)
  new DataView(huge).setUint32(20, 8001)
  const error = await rejects(readHeightImageInWorker(huge), 'too-large', 'a picture over the limit')
  assert(error.limit === 64, 'the limit arrives with the error')
}

// ── Cancelling, and a worker that fails on its own ──────────────────────
{
  FakeWorker.silent = true
  const controller = new AbortController()
  const pending = readHeightImageInWorker(picture, controller.signal)
  assert(!last().terminated, 'the worker runs until it is cancelled')
  controller.abort()
  await rejects(pending, 'cancelled', 'an aborted read')
  assert(last().terminated, 'the worker ends on abort')

  const started = FakeWorker.instances.length
  await rejects(readHeightImageInWorker(picture, controller.signal), 'cancelled', 'a read aborted before it starts')
  assert(FakeWorker.instances.length === started, 'no worker starts for an aborted read')

  const broken = readHeightImageInWorker(picture)
  last().onerror?.({ message: 'boom' })
  await rejects(broken, 'worker-failed', 'a worker that fails to run')
  assert(last().terminated, 'the worker ends after it fails')
  FakeWorker.silent = false
}

// ── JPG: in the worker only where it has a canvas ───────────────────────
{
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]).buffer
  const started = FakeWorker.instances.length
  assert(globals.OffscreenCanvas === undefined, 'Node has no OffscreenCanvas')
  await rejects(readHeightImageInWorker(jpeg), 'unreadable', 'Node cannot decode a JPG')
  assert(FakeWorker.instances.length === started, 'without OffscreenCanvas a JPG is read on the main thread')
  globals.OffscreenCanvas = class {}
  await rejects(readHeightImageInWorker(jpeg), 'unreadable', 'Node cannot decode a JPG in the worker either')
  assert(FakeWorker.instances.length === started + 1, 'with OffscreenCanvas a JPG goes to the worker')
}

console.log('heightImageClient tests passed')
