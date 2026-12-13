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

import { useEffect, useRef, useState, type RefObject } from 'react'
import * as THREE from 'three'
import { getStockBounds } from '../../types/project'
import { useProjectStore } from '../../store/projectStore'
import { activeSetup } from '../../store/helpers/activeFace'
import { bandFrame, validSplits } from '../../engine/zBands'
import { useTheme } from '../../theme/themeContext'
import { useI18n } from '../../i18n/i18nContext'

export function BandPlanes({ sceneRef, rendererRef, cameraRef, active }: {
  active: boolean
  cameraRef: RefObject<THREE.PerspectiveCamera | null>
  sceneRef: RefObject<THREE.Scene | null>
  rendererRef: RefObject<THREE.WebGLRenderer | null>
}) {
  const { project, editBands } = useProjectStore()
  const color = useTheme().palette.three.meshFeatureSelected
  const { t } = useI18n()
  const handles = useRef<HTMLDivElement>(null)
  const drag = useRef<{ i: number; y: number; z: number; scale: number } | null>(null)
  const [isolated, setIsolated] = useState(false)
  const [draft, setDraft] = useState<number[] | null>(null)
  const { stock, bands } = project
  const splits = draft ?? bands?.splits
  const { low, high, index } = bandFrame(project, activeSetup(project))
  useEffect(() => {
    if (!splits) return
    const group = new THREE.Group()
    const { minX, minY, maxX, maxY } = getStockBounds(stock)
    for (const z of splits) {
      const geometry = new THREE.PlaneGeometry(maxX - minX, maxY - minY)
      const plane = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
        color, side: THREE.DoubleSide, transparent: true, opacity: 0.18, depthWrite: false,
      }))
      plane.rotation.x = -Math.PI / 2
      plane.position.set((minX + maxX) / 2, z, (minY + maxY) / 2)
      plane.add(new THREE.LineSegments(new THREE.EdgesGeometry(geometry), new THREE.LineBasicMaterial({ color })))
      group.add(plane)
    }
    let renderer: THREE.WebGLRenderer | null = null
    const id = requestAnimationFrame(() => {
      sceneRef.current?.add(group)
      renderer = rendererRef.current
      if (renderer) renderer.clippingPlanes = isolated ? [
        new THREE.Plane(new THREE.Vector3(0, 1, 0), -(splits[index - 1] ?? low)),
        new THREE.Plane(new THREE.Vector3(0, -1, 0), splits[index] ?? high),
      ] : []
    })
    return () => {
      cancelAnimationFrame(id)
      group.removeFromParent()
      if (renderer) renderer.clippingPlanes = []
      group.traverse(obj => {
        if (obj instanceof THREE.Mesh || obj instanceof THREE.LineSegments) {
          obj.geometry.dispose()
          obj.material.dispose()
        }
      })
    }
  }, [color, sceneRef, rendererRef, isolated, splits, stock, low, high, index])
  // Anchor the accessible handles at the projected right-hand edge of
  // each split. Pointer moves only update the preview. Release commits once.
  useEffect(() => {
    if (!active || !splits) return
    const bounds = getStockBounds(stock)
    const point = new THREE.Vector3()
    let frame = 0
    const update = () => {
      frame = requestAnimationFrame(update)
      const camera = cameraRef.current
      const container = handles.current
      if (!camera || !container) return
      const { clientWidth: width, clientHeight: height } = container
      for (let i = 0; i < splits.length; i++) {
        const button = container.children.item(i) as HTMLButtonElement | null
        if (!button) continue
        point.set(bounds.maxX, splits[i], (bounds.minY + bounds.maxY) / 2).project(camera)
        const x = (point.x + 1) * width / 2
        const y = (1 - point.y) * height / 2
        button.style.left = x + 'px'
        button.style.top = y + 'px'
        point.set(bounds.maxX, splits[i] + stock.thickness, (bounds.minY + bounds.maxY) / 2).project(camera)
        const dy = (1 - point.y) * height / 2 - y
        button.dataset.scale = String(stock.thickness / (Math.abs(dy) < 15 ? -height / 2 : dy))
      }
    }
    update()
    return () => cancelAnimationFrame(frame)
  }, [active, cameraRef, splits, stock])
  if (!bands || !splits) return null
  const commit = (i: number, z: number) => {
    const next = bands.splits.map((v, j) => j === i ? z : v)
    if (validSplits(stock.thickness, next)) editBands({ action: 'split', splits: next, glued: !!bands.layerTabs })
    setDraft(null)
  }
  return <>
    <div className="band-handles" ref={handles}>
      {splits.map((z, i) => <button type="button" key={i} aria-label={t('cam.bands.split') + ' ' + (i + 1)}
        onPointerDown={e => {
          e.stopPropagation()
          e.currentTarget.setPointerCapture(e.pointerId)
          drag.current = { i, z, y: e.clientY, scale: Number(e.currentTarget.dataset.scale) }
        }}
        onPointerMove={e => {
          const start = drag.current
          if (!start || start.i !== i) return
          const value = start.z + (e.clientY - start.y) * start.scale
          const next = splits.map((v, j) => i === j ? Number(value.toFixed(5)) : v)
          if (validSplits(stock.thickness, next)) setDraft(next)
        }}
        onPointerUp={() => { drag.current = null; commit(i, z) }}
        onPointerCancel={() => { drag.current = null; setDraft(null) }}
        onKeyDown={e => {
          if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
          e.preventDefault()
          commit(i, z + (e.key === 'ArrowUp' ? 1 : -1) * stock.thickness / 1000)
        }}>↕ {Number(z.toFixed(3))}</button>)}
    </div>
    <div className="band-view" onPointerDown={e => e.stopPropagation()}>
    <label><input type="checkbox" checked={isolated} onChange={e => setIsolated(e.target.checked)} />
      {t('cam.bands.isolate')} {index + 1}</label>
    {splits.map((z, i) => <label key={i}>{t('cam.bands.split')} {i + 1}
      <input type="range" min={splits[i - 1] ?? 0} max={splits[i + 1] ?? stock.thickness}
        step={stock.thickness / 1000} value={z}
        onChange={e => setDraft(splits.map((v, j) => i === j ? e.target.valueAsNumber : v))}
        onPointerUp={e => commit(i, e.currentTarget.valueAsNumber)}
        onKeyUp={e => commit(i, e.currentTarget.valueAsNumber)} onPointerCancel={() => setDraft(null)} />
      {Number(z.toFixed(4))} {project.meta.units}
    </label>)}
    </div>
  </>
}
