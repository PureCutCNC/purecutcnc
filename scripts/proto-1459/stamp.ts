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

import { WINNER_CUT_GLSL, WINNER_SURFACE_GLSL } from '../../src/engine/simulation/winnerShader'

export interface Tile {
  x: number
  y: number
  scale: number
  offset: number
  count: number
}

export interface Metadata {
  count: number
  profiles: number[]
  pitch: number
  top: number
  size: number
  cases: { label: string, base: Tile, fine: Tile, adjacent: Tile, cover: Tile[] }[]
}

const header = `#version 300 es
precision highp float;
precision highp int;
uniform vec4 grid; // coarse cell origin, refinement, pitch
uniform float topZ;
uniform vec3 tools[8];
`
const vertex = `
layout(location=0) in uint entry;
uniform highp sampler2D moves;
flat out vec4 a;
flat out vec3 b;
void main() {
  ivec2 p = ivec2(2u*(entry%1024u), entry/1024u);
  a = texelFetch(moves, p, 0);
  b = texelFetch(moves, p+ivec2(1,0), 0).xyz;
  float r = tools[int(a.w)].y;
  // Pad both bounds before rasterization. Only winnerCutZ decides coverage.
  vec2 lo = (min(a.xy,b.xy)-r)/grid.w;
  vec2 hi = (max(a.xy,b.xy)+r)/grid.w;
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  vec2 pos = (mix(lo,hi,corner)-grid.xy)*grid.z + corner*2.0-1.0;
  gl_Position = vec4(pos/128.0-1.0,0,1);
}`
const stamp = `
flat in vec4 a;
flat in vec3 b;
void main() {
  vec2 p = (grid.xy+gl_FragCoord.xy/grid.z)*grid.w;
  vec3 t = tools[int(a.w)];
  float z = winnerCutZ(a.x,a.y,a.z,b.x,b.y,b.z,t.x,t.y,t.z,p.x,p.y,0.0,1.0);
  if (z >= topZ) discard;
  gl_FragDepth = z/topZ;
}`
const screen = `
void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  gl_Position = vec4(corner*2.0-1.0,0,1);
}`
// Encode float bits in RGBA8. Neither float render targets nor depth readPixels
// are required. This pass never runs inside the timed region.
const pack = `
out vec4 rgba;
vec4 encode(float z) {
  uvec4 v = uvec4(floatBitsToUint(z)) >> uvec4(0,8,16,24);
  return vec4(v & 255u)/255.0;
}`
const readDepth = `
uniform highp sampler2D depths;
void main() { rgba = encode(topZ*texelFetch(depths,ivec2(gl_FragCoord.xy),0).r); }`
const baseline = `
void main() {
  vec2 cell = grid.xy+gl_FragCoord.xy/grid.z;
  float z;
  vec2 slope;
  bool valid = winnerSurface(cell*grid.w,cell,topZ,0.0,z,slope);
  rgba = encode(valid ? z : -1.0);
}`

function link(gl: WebGL2RenderingContext, vs: string, fs: string) {
  const program = gl.createProgram()!
  for (const [kind, source] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
    const shader = gl.createShader(kind)!
    gl.shaderSource(shader, header + source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(String(gl.getShaderInfoLog(shader)))
    gl.attachShader(program, shader)
    gl.deleteShader(shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(String(gl.getProgramInfoLog(program)))
  return program
}

export function setup(gl: WebGL2RenderingContext, meta: Metadata, data: ArrayBuffer) {
  const { top, pitch, count, size, profiles } = meta
  const start = performance.now()
  const draw = link(gl, vertex, WINNER_CUT_GLSL + stamp)
  const read = link(gl, screen, pack + readDepth)
  const winner = link(gl, screen, WINNER_CUT_GLSL + WINNER_SURFACE_GLSL + pack + baseline)
  const resources: WebGLTexture[] = []
  function texture(unit: number, format: number, width: number, height: number) {
    const tex = gl.createTexture()!
    resources.push(tex)
    gl.activeTexture(gl.TEXTURE0 + unit)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, width, height)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    return tex
  }
  // Give each patch in a full-area batch its own depth attachment, so a
  // subsequent clear cannot make the earlier results disposable.
  const targets = Array.from({ length: count > 4 ? 64 : 1 }, () => {
    const depth = texture(2, gl.DEPTH_COMPONENT24, size, size)
    const fbo = gl.createFramebuffer()
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, depth, 0)
    gl.drawBuffers([gl.NONE])
    gl.readBuffer(gl.NONE)
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw Error('Incomplete depth target')
    return { depth, fbo }
  })
  gl.bindTexture(gl.TEXTURE_2D, targets[0].depth)
  const depthBits = gl.getParameter(gl.DEPTH_BITS)
  const vao = gl.createVertexArray()
  gl.bindVertexArray(vao)
  const buffer = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.enableVertexAttribArray(0)
  gl.vertexAttribDivisor(0, 1)
  gl.viewport(0, 0, size, size)
  gl.disable(gl.DITHER)
  gl.depthFunc(gl.LESS)
  for (const program of [draw, read, winner]) {
    gl.useProgram(program)
    const loc = (key: string) => gl.getUniformLocation(program, key)
    gl.uniform1f(loc('topZ'), top)
    gl.uniform3fv(loc('tools'), profiles)
    gl.uniform3fv(loc('uMoveTools'), profiles)
    gl.uniform1i(loc('moves'), 0)
    gl.uniform1i(loc('depths'), 2)
    gl.uniform1i(loc('uMoveTable'), 0)
    gl.uniform1i(loc('uWinners'), 1)
    gl.uniform1i(loc('uMoveCount'), count)
    gl.uniform1i(loc('uMoveCurrent'), count)
  }
  const drawGrid = gl.getUniformLocation(draw, 'grid')
  const winGrid = gl.getUniformLocation(winner, 'grid')
  const uploadStart = performance.now()
  const rows = Math.ceil(count / 1024)
  const moves = new Float32Array(data, 0, rows * 2048 * 4)
  const wins = new Uint32Array(data, moves.byteLength, 1320 * 990)
  const refStart = data.byteLength - meta.cases.length * 3 * size * size * 4
  const offset = moves.byteLength + wins.byteLength
  const ids = new Uint32Array(data, offset, (refStart - offset) / 4)
  texture(0, gl.RGBA32F, 2048, rows)
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2048, rows, gl.RGBA, gl.FLOAT, moves)
  texture(1, gl.R32UI, 1320, 990)
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1320, 990, gl.RED_INTEGER, gl.UNSIGNED_INT, wins)
  gl.bufferData(gl.ARRAY_BUFFER, ids, gl.STATIC_DRAW)
  function render(tile: Tile, index = 0) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, targets[index].fbo)
    gl.enable(gl.DEPTH_TEST)
    gl.clear(gl.DEPTH_BUFFER_BIT)
    gl.useProgram(draw)
    gl.bindVertexArray(vao)
    gl.vertexAttribIPointer(0, 1, gl.UNSIGNED_INT, 4, tile.offset * 4)
    gl.uniform4f(drawGrid, tile.x, tile.y, tile.scale, pitch)
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, tile.count)
  }
  function pixels(tile: Tile, compare = false) {
    if (!compare) render(tile)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.disable(gl.DEPTH_TEST)
    gl.bindVertexArray(null)
    gl.useProgram(compare ? winner : read)
    if (compare) gl.uniform4f(winGrid, tile.x, tile.y, tile.scale, pitch)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    const out = new Uint8Array(size * size * 4)
    gl.readPixels(0, 0, size, size, gl.RGBA, gl.UNSIGNED_BYTE, out)
    const err = gl.getError()
    if (err) throw Error('WebGL ' + err)
    return new Float32Array(out.buffer)
  }
  return {
    render, pixels, uploadStart, setupMs: uploadStart - start, depthBits,
    bytes: { moves: moves.byteLength, ids: ids.byteLength, depthStorage32: size * size * 4 * targets.length, baseline: wins.byteLength },
    reference: (i: number) => new Float32Array(data, refStart + i * size * size * 4, size * size),
    dispose() {
      for (const program of [draw, read, winner]) gl.deleteProgram(program)
      for (const tex of resources) gl.deleteTexture(tex)
      gl.deleteVertexArray(vao)
      gl.deleteBuffer(buffer)
      for (const target of targets) gl.deleteFramebuffer(target.fbo)
    },
  }
}
