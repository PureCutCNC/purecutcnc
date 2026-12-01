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

import { useEffect, useRef, type PointerEvent, type RefObject } from 'react'
import { MathUtils, Matrix4, Plane, Raycaster, Vector2, Vector3, type PerspectiveCamera } from 'three'

import { ROTATION_AXES, type RotationAxis } from '../../store/helpers/modelLayFlat'

interface Ring {
  normal: Vector3
  first: Vector3
  second: Vector3
}

interface Props {
  cameraRef: RefObject<PerspectiveCamera | null>
  center: Vector3
  radius: number
  axes: Readonly<Record<RotationAxis, Vector3>>
  selected: RotationAxis
  disabled: boolean
  onStart: (axis: RotationAxis) => void
  onTurn: (axis: RotationAxis, degrees: number) => void
  onFinish: () => void
  onCancel: () => void
}

const SEGMENTS = 64
const LABEL_PHASE: Record<RotationAxis, number> = { x: 0.06, y: 0.37, z: 0.69 }

export function ModelRotationRings({
  cameraRef, center, radius, axes, selected, disabled, onStart, onTurn, onFinish, onCancel,
}: Props) {
  const overlayRef = useRef<SVGSVGElement>(null)
  const drag = useRef<{ pointerId: number; axis: RotationAxis; previous: Vector3; radians: number } | null>(null)

  useEffect(() => {
    const overlay = overlayRef.current
    if (!overlay) return
    const rings: Record<RotationAxis, Ring> = {
      x: { normal: axes.x, first: axes.y, second: axes.z },
      y: { normal: axes.y, first: axes.z, second: axes.x },
      z: { normal: axes.z, first: axes.x, second: axes.y },
    }
    const elements = ROTATION_AXES.map((axis) => ({
      axis,
      group: overlay.querySelector<SVGGElement>(`[data-axis="${axis}"]`)!,
      path: overlay.querySelector<SVGPathElement>(`[data-track="${axis}"]`)!,
      hit: overlay.querySelector<SVGPathElement>(`[data-rotation-ring="${axis}"]`)!,
      label: overlay.querySelector<SVGTextElement>(`[data-label="${axis}"]`)!,
    }))
    const cameraPose = new Matrix4()
    const previousProjection = new Matrix4()
    const point = new Vector3()
    const eye = new Vector3()
    let previousWidth = 0
    let previousHeight = 0
    let frame = 0

    function draw() {
      frame = requestAnimationFrame(draw)
      const camera = cameraRef.current
      const surface = overlayRef.current
      if (!camera || !surface) return
      const width = surface.clientWidth
      const height = surface.clientHeight
      if (!(width && height)) return
      if (width === previousWidth && height === previousHeight
        && cameraPose.equals(camera.matrixWorld) && previousProjection.equals(camera.projectionMatrix)) return
      previousWidth = width
      previousHeight = height
      cameraPose.copy(camera.matrixWorld)
      previousProjection.copy(camera.projectionMatrix)
      surface.setAttribute('viewBox', `0 0 ${width} ${height}`)
      const eyeDistance = eye.subVectors(camera.position, center).length()
      eye.normalize()
      const perPixel = 2 * Math.tan(MathUtils.degToRad(camera.fov) / 2) * eyeDistance / height
      const ringRadius = MathUtils.clamp(radius, 42 * perPixel, Math.min(width, height) * 0.39 * perPixel)
      const centerDepth = point.copy(center).project(camera).z
      for (const { axis, group, path, hit, label } of elements) {
        const ring = rings[axis]
        group.setAttribute('data-edge-on', String(Math.abs(eye.dot(ring.normal)) < 0.14))
        group.setAttribute('visibility', centerDepth > 1 || centerDepth < -1 ? 'hidden' : 'visible')
        const coordinates = (phase: number) => {
          const angle = phase * Math.PI * 2
          point.copy(center).addScaledVector(ring.first, Math.cos(angle) * ringRadius)
            .addScaledVector(ring.second, Math.sin(angle) * ringRadius).project(camera)
          return [((point.x + 1) * width / 2).toFixed(1), ((1 - point.y) * height / 2).toFixed(1)]
        }
        const segments: string[] = []
        for (let index = 0; index < SEGMENTS; index++) {
          const [x, y] = coordinates(index / SEGMENTS)
          segments.push(`${index === 0 ? 'M' : 'L'}${x},${y}`)
        }
        const track = `${segments.join(' ')}Z`
        path.setAttribute('d', track)
        hit.setAttribute('d', track)
        const [x, y] = coordinates(LABEL_PHASE[axis])
        label.setAttribute('x', x)
        label.setAttribute('y', y)
      }
    }

    draw()
    return () => cancelAnimationFrame(frame)
  }, [axes, cameraRef, center, radius])

  function pointerVector(event: PointerEvent<SVGPathElement>, axis: RotationAxis) {
    const camera = cameraRef.current
    const bounds = overlayRef.current?.getBoundingClientRect()
    if (!camera || !bounds?.width || !bounds.height) return null
    const ray = new Raycaster()
    ray.setFromCamera(new Vector2(
      (event.clientX - bounds.left) / bounds.width * 2 - 1,
      1 - (event.clientY - bounds.top) / bounds.height * 2,
    ), camera)
    const plane = new Plane().setFromNormalAndCoplanarPoint(axes[axis], center)
    const point = ray.ray.intersectPlane(plane, new Vector3())
    if (!point || point.distanceToSquared(center) < 1e-10) return null
    return point.sub(center).normalize()
  }

  function start(event: PointerEvent<SVGPathElement>, axis: RotationAxis) {
    if (disabled || drag.current || !event.isPrimary || event.button !== 0) return
    const previous = pointerVector(event, axis)
    if (!previous) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { pointerId: event.pointerId, axis, previous, radians: 0 }
    onStart(axis)
  }

  function move(event: PointerEvent<SVGPathElement>) {
    const current = drag.current
    if (!current || current.pointerId !== event.pointerId) return
    const next = pointerVector(event, current.axis)
    if (!next) return
    current.radians += Math.atan2(
      axes[current.axis].dot(new Vector3().crossVectors(current.previous, next)),
      current.previous.dot(next),
    )
    current.previous = next
    onTurn(current.axis, MathUtils.radToDeg(current.radians))
  }

  function finish(event: PointerEvent<SVGPathElement>, commit: boolean) {
    if (drag.current?.pointerId !== event.pointerId) return
    drag.current = null
    if (commit) onFinish()
    else onCancel()
  }

  return (
    <svg className="model-rotation-rings" ref={overlayRef} aria-hidden="true" data-disabled={disabled}>
      {ROTATION_AXES.map((axis) => (
        <g key={axis} data-axis={axis} data-selected={axis === selected} visibility="hidden">
          <path className="model-rotation-ring-track" data-track={axis} />
          <path
            className="model-rotation-ring-hit"
            data-rotation-ring={axis}
            onPointerDown={(event) => start(event, axis)}
            onPointerMove={move}
            onPointerUp={(event) => finish(event, true)}
            onPointerCancel={(event) => finish(event, false)}
            onLostPointerCapture={(event) => finish(event, false)}
          />
          <text data-label={axis}>{axis.toUpperCase()}</text>
        </g>
      ))}
    </svg>
  )
}
