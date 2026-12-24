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
 * Height images (issue #1506): the PNG reader against known pixels, the
 * picture-to-height mapping, and a closed mesh out of it.
 *
 * Run with: npx tsx src/import/heightImage/heightImage.test.ts
 */

import { pngFile, type PngFixture } from '../../test/pngFixtures'
import { HeightImageError, type HeightImageErrorCode } from './errors'
import { MAX_GRID_SIDE, heightImageGrid, readHeightImage, type HeightImageSettings } from './heightImage'
import { meshHeightImage } from './heightImageMesh'
import { decodePng } from './png'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

function near(actual: number, expected: number, tolerance: number, message: string): void {
  assert(Math.abs(actual - expected) <= tolerance, `${message}: expected ${expected}, got ${actual}`)
}

async function rejects(run: () => unknown, code: HeightImageErrorCode, message: string): Promise<void> {
  try {
    await run()
  } catch (error: unknown) {
    assert(error instanceof HeightImageError && error.code === code, `${message}: got ${String(error)}`)
    return
  }
  throw new Error(`Assertion failed: ${message}: nothing was thrown`)
}

const SETTINGS: HeightImageSettings = { width: 100, relief: 10, base: 4, smoothing: 0, invert: false }
const max = (bits: number): number => 2 ** bits - 1

// ── PNG: every colour type and bit depth, plain and interlaced ──────────
{
  const palette = Array.from({ length: 16 * 3 }, (_, i) => (i * 37) % 256)
  const transparency = Array.from({ length: 10 }, (_, i) => i * 20)
  const layouts: Array<Pick<PngFixture, 'colorType' | 'bitDepth'>> = [
    ...([1, 2, 4, 8, 16] as const).map((bitDepth) => ({ colorType: 0 as const, bitDepth })),
    ...([8, 16] as const).flatMap((bitDepth) => ([2, 4, 6] as const).map((colorType) => ({ colorType, bitDepth }))),
    { colorType: 3, bitDepth: 4 },
    { colorType: 3, bitDepth: 8 },
  ]
  for (const { colorType, bitDepth } of layouts) {
    const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType]
    const limit = colorType === 3 ? 15 : max(bitDepth)
    const pixel = (x: number, y: number): number[] => (
      Array.from({ length: channels }, (_, c) => (x * 7919 + y * 104729 + c * 31 + x * y) % (limit + 1))
    )
    for (const interlaced of [false, true]) {
      const [width, height] = [13, 11]
      const bytes = pngFile({
        width, height, colorType, bitDepth, pixel, interlaced, ...(colorType === 3 ? { palette, transparency } : {}),
      })
      const seen = new Set<number>()
      await decodePng(bytes, (x, y, r, g, b, a) => {
        const label = `type ${colorType}, ${bitDepth}-bit, interlaced ${interlaced}, pixel ${x},${y}`
        seen.add(y * width + x)
        const raw = pixel(x, y)
        const value = (c: number): number => raw[c] / limit
        const expected = colorType === 3
          ? [0, 1, 2].map((c) => palette[raw[0] * 3 + c] / 255).concat((transparency[raw[0]] ?? 255) / 255)
          : channels <= 2
            ? [value(0), value(0), value(0), channels === 2 ? value(1) : 1]
            : [value(0), value(1), value(2), channels === 4 ? value(3) : 1]
        ;[r, g, b, a].forEach((actual, i) => near(actual, expected[i], 1e-9, `${label}, channel ${i}`))
      })
      assert(seen.size === width * height, `type ${colorType}, ${bitDepth}-bit: every pixel is visited once`)
    }
  }
}

// ── 16-bit steps survive; an 8-bit canvas would merge them ──────────────
{
  const image = await readHeightImage(pngFile({
    width: 64, height: 4, bitDepth: 16, colorType: 0, pixel: (x) => [30000 + x],
  }).buffer)
  assert(image.bitDepth === 16 && !image.colored && image.alpha === null, 'a grey 16-bit picture is reported as such')
  assert(new Set(image.gray.subarray(0, 64)).size === 64, 'neighbouring 16-bit levels stay different')
}

// ── Heights: white high, right way up, invert, transparency ─────────────
{
  // Bright top-left corner, dark elsewhere, one fully transparent column.
  const image = await readHeightImage(pngFile({
    width: 20, height: 10, bitDepth: 8, colorType: 4,
    pixel: (x, y) => [x < 5 && y < 5 ? 255 : 0, x === 19 ? 0 : 255],
  }).buffer)
  const grid = heightImageGrid(image, SETTINGS, 'mm')
  const at = (x: number, y: number): number => grid.heights[y * grid.nx + x]
  assert(grid.nx === 20 && grid.ny === 10 && grid.xMax === 100 && grid.yMax === 50, 'the length follows the proportions')
  near(at(0, 9), 14, 1e-5, 'the picture\'s top left is the far left, at base plus relief')
  near(at(0, 0), 4, 1e-5, 'black is the base')
  const inverted = heightImageGrid(image, { ...SETTINGS, invert: true }, 'mm')
  near(inverted.heights[9 * 20], 4, 1e-5, 'inverted white is the base')
  near(inverted.heights[0], 14, 1e-5, 'inverted black is the top')
  near(inverted.heights[19], 4, 1e-5, 'a transparent area stays bare base when inverted')
}

// ── Smoothing softens a step and leaves a flat picture alone ────────────
{
  const step = await readHeightImage(pngFile({
    width: 100, height: 8, bitDepth: 8, colorType: 0, pixel: (x) => [x < 50 ? 0 : 255],
  }).buffer)
  const smooth = heightImageGrid(step, { ...SETTINGS, smoothing: 2 }, 'mm').heights
  near((smooth[49] + smooth[50]) / 2, 9, 1e-3, 'the step stays centred')
  assert(smooth[48] > 4.5 && smooth[51] < 13.5, 'the step is spread out')
  near(smooth[0], 4, 1e-4, 'far from the step the base is unchanged')
  near(smooth[99], 14, 1e-4, 'far from the step the top is unchanged')
  await rejects(() => heightImageGrid(step, { ...SETTINGS, smoothing: 6 }, 'mm'), 'invalid-smoothing', 'too much smoothing')
  await rejects(() => heightImageGrid(step, { ...SETTINGS, base: 0 }, 'mm'), 'invalid-size', 'no base')
  await rejects(() => heightImageGrid(step, { ...SETTINGS, width: Number.NaN }, 'mm'), 'invalid-size', 'blank width')
}

// ── Large pictures are averaged, and colour is noticed ──────────────────
{
  const wide = await readHeightImage(pngFile({
    width: MAX_GRID_SIDE * 2, height: 4, bitDepth: 8, colorType: 0, pixel: (x) => [x % 2 === 0 ? 0 : 200],
  }).buffer)
  assert(wide.cols === MAX_GRID_SIDE && wide.rows === 2 && wide.width === MAX_GRID_SIDE * 2, `reduced to ${wide.cols} × ${wide.rows}`)
  assert(wide.gray.every((value) => Math.abs(value - 100 / 255) < 1e-6), 'each sample is the mean of its pixels')
  const colored = await readHeightImage(pngFile({
    width: 8, height: 8, bitDepth: 8, colorType: 2, pixel: (x) => [200, x * 10, 40],
  }).buffer)
  assert(colored.colored, 'a colour picture is flagged')
}

// ── Files that cannot be read ───────────────────────────────────────────
{
  const good = pngFile({ width: 40, height: 40, bitDepth: 8, colorType: 0, pixel: (x, y) => [(x * y) % 256] })
  await rejects(() => readHeightImage(good.slice(0, good.length - 40).buffer), 'unreadable', 'a file cut short')
  const damaged = good.slice()
  damaged.fill(0, 60, 90)
  await rejects(() => readHeightImage(damaged.buffer), 'unreadable', 'damaged image data')
  const huge = good.slice()
  new DataView(huge.buffer).setUint32(16, 60_000)
  new DataView(huge.buffer).setUint32(20, 60_000)
  await rejects(() => readHeightImage(huge.buffer), 'too-large', 'a picture over the size limit is refused before decoding')
}

// ── Mesh: closed, consistently wound, true to size, within its cap ──────
{
  const image = await readHeightImage(pngFile({
    width: 120, height: 80, bitDepth: 16, colorType: 0,
    pixel: (x, y) => [Math.round(32767 * (1 + Math.sin(x / 9) * Math.cos(y / 7)))],
  }).buffer)
  const mesh = meshHeightImage(image, { ...SETTINGS, width: 60 }, 'mm')
  const edges = new Map<number, number>()
  const vertices = mesh.positions.length / 3
  let volume = 0
  for (let t = 0; t < mesh.index.length; t += 3) {
    const [a, b, c] = mesh.index.subarray(t, t + 3)
    for (const [from, to] of [[a, b], [b, c], [c, a]]) edges.set(from * vertices + to, (edges.get(from * vertices + to) ?? 0) + 1)
    const p = [a, b, c].map((i) => mesh.positions.subarray(i * 3, i * 3 + 3))
    volume += (p[0][0] * (p[1][1] * p[2][2] - p[2][1] * p[1][2])
      - p[0][1] * (p[1][0] * p[2][2] - p[2][0] * p[1][2])
      + p[0][2] * (p[1][0] * p[2][1] - p[2][0] * p[1][1])) / 6
  }
  assert([...edges].every(([key, count]) => (
    count === 1 && edges.get((key % vertices) * vertices + Math.floor(key / vertices)) === 1
  )), 'every edge is shared by exactly two triangles in opposite directions')
  assert(volume > 60 * 40 * 4 && volume < 60 * 40 * 14, `the solid faces outward: volume ${volume}`)
  const zs = mesh.positions.filter((_, i) => i % 3 === 2)
  near(Math.min(...zs), 0, 1e-6, 'it stands on zero')
  near(Math.max(...zs), 14, 0.02, 'it is base plus relief high')

  const settings = { ...SETTINGS, width: 60 }
  const capped = meshHeightImage(image, settings, 'mm', 20_000)
  assert(capped.index.length / 3 <= 20_000 && capped.tolerance > mesh.tolerance, 'the tolerance is raised to stay in the cap')
  await rejects(() => meshHeightImage(image, settings, 'mm', 2000), 'too-detailed', 'a surface that would need more than 0.1 mm of error is refused')

  const inches = meshHeightImage(image, { width: 60 / 25.4, relief: 10 / 25.4, base: 4 / 25.4, smoothing: 0, invert: false }, 'inch')
  near(inches.index.length, mesh.index.length, mesh.index.length * 0.02, 'the same relief in inches has the same detail')
}

console.log('heightImage.test.ts: all tests passed')
