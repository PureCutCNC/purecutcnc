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

import { setup, type Metadata, type Tile } from './stamp'

const canvas = document.createElement('canvas')
canvas.width = canvas.height = 256
const gl = canvas.getContext('webgl2', { alpha: true, antialias: false, depth: false })!
const post = async (key: string, body: unknown) => {
  const response = await fetch(key, { method: 'POST', body: JSON.stringify(body) })
  if (!response.ok) throw Error('Failed to save ' + key)
}
const tolerance = 32 * 2 ** -19 + .75 / (2 ** 24 - 1)
const now = () => performance.now()

// A zero-timeout clientWaitSync only observes a signalled fence on a subsequent
// event-loop turn. MessageChannel avoids the nested setTimeout minimum delay.
function complete() {
  const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)!
  gl.flush()
  const start = now()
  return new Promise<number>((resolve, reject) => {
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = () => {
      const status = gl.clientWaitSync(fence, 0, 0)
      if (status === gl.TIMEOUT_EXPIRED && now() - start < 30000) {
        port2.postMessage(0)
        return
      }
      const end = now()
      port1.close()
      port2.close()
      gl.deleteSync(fence)
      if (status === gl.WAIT_FAILED || status === gl.TIMEOUT_EXPIRED || gl.isContextLost()) reject(Error('GPU fence failed'))
      else resolve(end)
    }
    port2.postMessage(0)
  })
}

function compare(ref: Float32Array, values: Float32Array) {
  const errors = new Float64Array(ref.length)
  let over = 0
  let through = 0
  let boundary = 0
  let holes = 0
  let cuts = 0
  let maxIndex = 0
  for (let i = 0; i < ref.length; i++) {
    const v = values[i]
    if (!(v >= 0 && v <= .750001)) throw Error('Invalid output ' + v)
    errors[i] = Math.abs(v - ref[i])
    if (errors[i] > errors[maxIndex]) maxIndex = i
    if (errors[i] > tolerance) over++
    if (!v) holes++
    if (v < .749999) cuts++
    if ((ref[i] === 0) !== (v === 0)) through++
    if ((i % 256 === 0 || i % 256 === 255) && (errors[i] > tolerance || !v !== !ref[i])) boundary++
  }
  errors.sort()
  return { over, through, boundary, holes, cuts, maxIndex, reference: ref[maxIndex], actual: values[maxIndex],
    p95: errors[Math.ceil(ref.length * .95) - 1], max: errors[errors.length - 1] }
}

// Matched top views. Black is cut through. Error panels use a logarithmic ramp
// from 1e-8 inch to the tolerance, red above it and magenta for through errors.
function panels(ref: Float32Array, p1: Float32Array, p2: Float32Array) {
  const out = document.createElement('canvas')
  out.width = 5 * 256
  out.height = 284
  const c = out.getContext('2d')!
  c.fillStyle = '#101622'
  c.fillRect(0, 0, out.width, out.height)
  c.fillStyle = 'white'
  c.font = '14px system-ui'
  const names = ['CPU reference', 'Winner shading', 'P2 stamp', 'Winner error', 'P2 error']
  ;[ref, p1, p2, p1, p2].forEach((values, col) => {
    c.fillText(names[col], col * 256 + 8, 19)
    const im = c.createImageData(256, 256)
    for (let i = 0; i < ref.length; i++) {
      const z = values[i]
      const error = Math.abs(z - ref[i])
      const v = Math.max(0, Math.log10(error / 1e-8) / Math.log10(tolerance / 1e-8))
      const shade = z ? 36 + 270 * z : 0
      const color = col < 3 ? [shade * .8, shade, shade] : !z !== !ref[i] ? [255, 0, 255]
        : error > tolerance ? [255, 40, 0] : [v * 210, v * 190, v * 80]
      im.data.set([...color, 255], i * 4)
    }
    c.putImageData(im, col * 256, 28)
  })
  return out.toDataURL().split(',')[1]
}

async function run() {
  if (!gl) throw Error('WebGL2 unavailable')
  const debug = gl.getExtension('WEBGL_debug_renderer_info')
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2')
  const renderer = gl.getParameter(debug?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER)
  const hints = (navigator as Navigator & {
    userAgentData?: { getHighEntropyValues: (keys: string[]) => Promise<{ architecture?: string }> }
  }).userAgentData
  const arch = (await hints?.getHighEntropyValues(['architecture']))?.architecture
  const env = { renderer, arch, ua: navigator.userAgent, gpuQueries: !!ext, viewport: [innerWidth, innerHeight],
    dpr: devicePixelRatio, precision: gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT)?.precision, tolerance }
  await post('env', env)
  if (/swiftshader|llvmpipe|software/i.test(renderer)) throw Error('Software renderer')
  const params = new URLSearchParams(location.search)
  const check = params.has('check')
  const load = Number(params.get('load'))
  for (const dataset of ['control', 'guitar']) {
    const meta: Metadata = await (await fetch(dataset + '.json')).json()
    const data = await (await fetch(dataset + '.bin')).arrayBuffer()
    const bench = setup(gl, meta, data)
    const uploadMs = (await complete()) - bench.uploadStart
    if (bench.depthBits < 24) throw Error('Insufficient depth bits')
    const { bytes, setupMs, depthBits } = bench
    await post(dataset, { bytes, setupMs, depthBits, uploadMs })
    for (const [i, area] of meta.cases.entries()) {
      for (const [j, key] of (['base', 'fine', 'adjacent'] as const).entries()) {
        const tile = area[key]
        const ref = bench.reference(i * 3 + j)
        const p2 = bench.pixels(tile)
        const p1 = bench.pixels(tile, true)
        const id = area.label + '-' + key
        const result = { p2: compare(ref, p2), p1: compare(ref, p1) }
        if (id === 'control-fine') {
          const at = (x: number, y: number) => p2[Math.floor(y * 8) * 256 + Math.floor(x * 8)]
          if (!(at(6, 8) < .74 && at(18, 12) === .75 && !at(17, 12) && !at(19, 12)))
            throw Error('Groove or thin tab missing')
        }
        await post(id, result)
        if (!load) await post(id + '-png', panels(ref, p1, p2))
      }
    }
    if (dataset === 'guitar') {
      async function sample(tiles: Tile[]) {
        const q = ext && gl.createQuery()
        if (q) gl.beginQuery(ext.TIME_ELAPSED_EXT, q)
        const start = now()
        for (let k = 0; k < tiles.length; k++) bench.render(tiles[k], k)
        const submit = now() - start
        if (q) gl.endQuery(ext.TIME_ELAPSED_EXT)
        const wall = (await complete()) - start
        let gpu: number | null = null
        if (q) {
          if (gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE) && !gl.getParameter(ext.GPU_DISJOINT_EXT))
            gpu = gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6
          gl.deleteQuery(q)
        }
        if (gl.getError()) throw Error('Draw failed')
        // Reject multi-target timer results longer than the enclosing fence
        // interval (seen with ANGLE Metal). Keep them only as diagnostics.
        if (gpu !== null && gpu > wall + .1) return { wall, submit, gpu: null, invalidGpu: gpu }
        return { wall, submit, gpu }
      }
      for (const area of meta.cases) {
        for (const key of ['fine', 'base', 'cover'] as const) {
          if (check && key === 'cover') continue
          const tiles = key === 'cover' ? area.cover : [area[key]]
          const rows = []
          const warm = check ? 0 : 4
          const n = check ? 1 : 34
          for (let i = -warm; i < n; i++) {
            const row = await sample(tiles)
            if (i >= 0) rows.push(row)
          }
          await post(area.label + '-' + key + '-times', rows)
        }
      }
    }
    bench.dispose()
  }
  if (check || load === 2) {
    document.body.textContent = 'P2 finished. Results saved locally. This tab can be closed.'
    await post('done', true)
  } else {
    location.replace('?load=' + (load + 1))
  }
}

run().catch(error => {
  document.body.textContent = String(error)
  void post('error', String(error))
})
