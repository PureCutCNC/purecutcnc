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
 * Reads a PNG or JPG into brightness samples and turns those into a height
 * grid (issue #1506). White is high and black is low, unless inverted.
 */

import type { Units } from '../../utils/units'
import type { DecodedReliefGrid } from '../vectric/clip3d'
import { HeightImageError } from './errors'
import { heightCurveLookup, isHeightCurve, isLinearHeightCurve, type HeightCurve } from './heightCurve'
import { decodePng, isPng, readPngHeader } from './png'

/** Largest picture read, in pixels. */
export const MAX_IMAGE_PIXELS = 64_000_000
/** Longest side of the height grid; larger pictures are averaged down to it. */
export const MAX_GRID_SIDE = 2048
/** A pixel this far from grey counts as coloured, and this share of them makes a colour picture. */
const COLOR_DIFFERENCE = 0.06
const COLOR_SHARE = 0.02

export interface HeightImage {
  /** Size of the picture itself. */
  width: number
  height: number
  bitDepth: number
  /** The picture has real colour, so its brightness is probably not a height. */
  colored: boolean
  /** Size of the sample arrays, row 0 at the top. */
  cols: number
  rows: number
  /** Brightness times opacity, 0 to 1. */
  gray: Float32Array
  /** Opacity 0 to 1, or null when the picture is fully opaque. */
  alpha: Float32Array | null
}

/** All lengths in project units. */
export interface HeightImageSettings {
  /** Finished width; the length follows the picture's proportions. */
  width: number
  /** Height of white above black. */
  relief: number
  /** Solid material under black. */
  base: number
  /** Gaussian blur radius (one standard deviation); 0 is off. */
  smoothing: number
  invert: boolean
  /** Grey level to height; absent is a straight line. Applied after invert and smoothing. */
  curve?: HeightCurve
}

/** Averages pixels into a grid no longer than `MAX_GRID_SIDE` as they arrive. */
function createSampler(width: number, height: number) {
  const scale = Math.min(1, MAX_GRID_SIDE / Math.max(width, height))
  const cols = Math.max(1, Math.round(width * scale))
  const rows = Math.max(1, Math.round(height * scale))
  const gray = new Float32Array(cols * rows)
  const alpha = new Float32Array(cols * rows)
  const count = new Uint32Array(cols * rows)
  let coloredPixels = 0
  let transparent = false
  return {
    add(x: number, y: number, r: number, g: number, b: number, a: number): void {
      const at = Math.floor((y * rows) / height) * cols + Math.floor((x * cols) / width)
      gray[at] += (0.2126 * r + 0.7152 * g + 0.0722 * b) * a
      alpha[at] += a
      count[at] += 1
      if (a < 1) transparent = true
      if (a > 0 && Math.max(r, g, b) - Math.min(r, g, b) > COLOR_DIFFERENCE) coloredPixels += 1
    },
    finish(bitDepth: number): HeightImage {
      for (let i = 0; i < count.length; i += 1) {
        gray[i] /= count[i]
        alpha[i] /= count[i]
      }
      return {
        width, height, bitDepth, cols, rows, gray,
        alpha: transparent ? alpha : null,
        colored: coloredPixels > width * height * COLOR_SHARE,
      }
    },
  }
}

function assertSize(width: number, height: number): void {
  if (width < 2 || height < 2) throw new HeightImageError({ code: 'unreadable', detail: 'the picture is too small' })
  if (width * height > MAX_IMAGE_PIXELS) throw new HeightImageError({ code: 'too-large', limit: MAX_IMAGE_PIXELS / 1e6 })
}

/** A page has a canvas element; a worker only has `OffscreenCanvas`. */
function readableCanvas(width: number, height: number): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null {
  if (typeof document === 'undefined') {
    return new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true })
  }
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  return canvas.getContext('2d', { willReadFrequently: true })
}

/** JPG, through the browser: 8 bits is all the format holds. */
async function decodeWithBrowser(bytes: Uint8Array): Promise<HeightImage> {
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(new Blob([bytes as BlobPart]), { colorSpaceConversion: 'none' })
  } catch (error: unknown) {
    throw new HeightImageError({ code: 'unreadable', detail: error instanceof Error ? error.message : undefined })
  }
  try {
    const { width, height } = bitmap
    assertSize(width, height)
    const sampler = createSampler(width, height)
    // Read in strips, so a large photo never needs a canvas of its own size.
    const strip = Math.min(height, 512)
    const context = readableCanvas(width, strip)
    if (!context) throw new HeightImageError({ code: 'unreadable' })
    for (let top = 0; top < height; top += strip) {
      const lines = Math.min(strip, height - top)
      context.drawImage(bitmap, 0, -top)
      const { data } = context.getImageData(0, 0, width, lines)
      for (let y = 0; y < lines; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const at = (y * width + x) * 4
          sampler.add(x, top + y, data[at] / 255, data[at + 1] / 255, data[at + 2] / 255, 1)
        }
      }
    }
    return sampler.finish(8)
  } finally {
    bitmap.close()
  }
}

export async function readHeightImage(buffer: ArrayBuffer): Promise<HeightImage> {
  const bytes = new Uint8Array(buffer)
  if (!isPng(bytes)) return decodeWithBrowser(bytes)
  const { width, height } = readPngHeader(bytes)
  assertSize(width, height)
  const sampler = createSampler(width, height)
  const header = await decodePng(bytes, sampler.add)
  return sampler.finish(header.bitDepth)
}

/** Throws a typed error for the first setting that cannot be used. */
export function assertHeightImageSettings(settings: HeightImageSettings): void {
  const { width, relief, base, smoothing } = settings
  if (![width, relief, base].every((value) => Number.isFinite(value) && value > 0)) {
    throw new HeightImageError({ code: 'invalid-size' })
  }
  if (!Number.isFinite(smoothing) || smoothing < 0 || smoothing > width / 20) {
    throw new HeightImageError({ code: 'invalid-smoothing' })
  }
  if (settings.curve && !isHeightCurve(settings.curve)) throw new Error('The height curve is not valid.')
}

/** Separable Gaussian blur; edges repeat, so a flat picture stays flat to its border. */
function blur(values: Float32Array, cols: number, rows: number, sigma: number): Float32Array {
  const radius = Math.ceil(sigma * 3)
  if (!(sigma > 0.2)) return values
  const kernel = Float32Array.from({ length: radius * 2 + 1 }, (_, i) => Math.exp(-((i - radius) ** 2) / (2 * sigma * sigma)))
  const total = kernel.reduce((sum, weight) => sum + weight, 0)
  const pass = (source: Float32Array, length: number, lines: number, step: number, lineStep: number): Float32Array => {
    const out = new Float32Array(source.length)
    for (let line = 0; line < lines; line += 1) {
      const start = line * lineStep
      for (let i = 0; i < length; i += 1) {
        let sum = 0
        for (let k = -radius; k <= radius; k += 1) {
          const at = i + k
          sum += source[start + (at < 0 ? 0 : at >= length ? length - 1 : at) * step] * kernel[k + radius]
        }
        out[start + i * step] = sum / total
      }
    }
    return out
  }
  return pass(pass(values, cols, rows, 1, cols), rows, cols, cols, 1)
}

/** Every sample's height, 0 to 1, row 0 at the top. */
export function heightImageLevels(image: HeightImage, settings: HeightImageSettings): Float32Array {
  const { cols, rows, gray, alpha } = image
  const sigma = settings.smoothing / (settings.width / cols)
  // Transparent areas are bare base either way round.
  const level = blur(settings.invert ? gray.map((value, i) => (alpha ? alpha[i] : 1) - value) : gray, cols, rows, sigma)
  if (!settings.curve || isLinearHeightCurve(settings.curve)) return level
  const curve = heightCurveLookup(settings.curve)
  if (!alpha) return level.map(curve)
  // The curve reads the grey level itself, then opacity brings it down to the base.
  const opacity = blur(alpha, cols, rows, sigma)
  return level.map((value, i) => (opacity[i] > 1e-6 ? curve(value / opacity[i]) * opacity[i] : 0))
}

/** The picture as heights above the underside, in the file's world frame (Y up, row 0 at the bottom). */
export function heightImageGrid(image: HeightImage, settings: HeightImageSettings, units: Units): DecodedReliefGrid {
  assertHeightImageSettings(settings)
  const { cols, rows } = image
  const levels = heightImageLevels(image, settings)
  const heights = new Float32Array(cols * rows)
  let zMin = Infinity
  let zMax = -Infinity
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < cols; x += 1) {
      const z = settings.base + Math.min(1, Math.max(0, levels[(rows - 1 - y) * cols + x])) * settings.relief
      heights[y * cols + x] = z
      if (z < zMin) zMin = z
      if (z > zMax) zMax = z
    }
  }
  const length = heightImageLength(image, settings.width)
  return {
    version: 0, units, nx: cols, ny: rows,
    xMin: 0, yMin: 0, xMax: settings.width, yMax: length,
    dx: settings.width / Math.max(1, cols - 1), dy: length / Math.max(1, rows - 1),
    ox: 0, oy: 0, zMin, zMax, heights,
  }
}

export function heightImageLength(image: Pick<HeightImage, 'width' | 'height'>, width: number): number {
  return (width * image.height) / image.width
}
