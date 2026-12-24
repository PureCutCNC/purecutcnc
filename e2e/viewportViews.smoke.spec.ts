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

import { test, expect } from './fixtures'
import { seedCamQuickOperationProject } from './camOperations.helpers'

test('hidden 3D viewport skips project-load draws and draws on the first frame shown', async ({ app, ui }) => {
  const canvas = ui.viewport3d.canvas(app.page)
  await expect(ui.panelHandles.sketchStage(app.page)).toBeVisible()
  await expect(canvas).toHaveCount(1)
  await canvas.evaluate((element) => {
    const canvas = element as HTMLCanvasElement
    const gl = canvas.getContext('webgl2')
    if (!gl) throw new Error('3D viewport needs WebGL2 for the render regression')
    const clear = gl.clear.bind(gl)
    canvas.dataset.webglClears = '0'
    gl.clear = (mask) => {
      canvas.dataset.webglClears = String(Number(canvas.dataset.webglClears) + 1)
      clear(mask)
    }
    // The component's RAF is already registered, so this callback observes
    // its draw on the first active frame, without another interaction.
    const firstShownFrame = () => {
      if (canvas.closest('[role="tabpanel"]')?.getAttribute('aria-hidden') === 'false') {
        canvas.dataset.firstShownClears = canvas.dataset.webglClears
      } else {
        requestAnimationFrame(firstShownFrame)
      }
    }
    requestAnimationFrame(firstShownFrame)
  })

  await seedCamQuickOperationProject(app.page)
  // Wait for the asynchronous scene build and camera fit, not an idle delay.
  await expect(ui.viewport3d.overlay(app.page)).toHaveAttribute('data-model-triangles', /^[1-9]\d*$/)
  await expect(canvas).toHaveAttribute('data-webgl-clears', '0')
  await ui.viewMenu.tab3d(app.page).click()
  await expect(canvas).toBeVisible()
  await expect(canvas).toHaveAttribute('data-first-shown-clears', /^[1-9]\d*$/)
})

/**
 * View-preset dropdown smoke test (issue #243).
 *
 * Verifies the single-button dropdown that replaced the 7-button preset row
 * in both the 3D and simulation viewports: opening the menu, switching to a
 * named view, and confirming the trigger title + check-mark update.
 */
test.describe('View preset menu', () => {
  test('3D viewport: switch to Top view and verify the trigger updates', async ({ app, ui }) => {
    await ui.viewMenu.tab3d(app.page).click()

    const trigger = ui.viewMenu.trigger3d(app.page)
    await expect(trigger).toBeVisible()

    await trigger.click()
    const menu = ui.viewMenu.menu3d(app.page)
    await expect(menu).toBeVisible()

    const topOption = ui.viewMenu.option3d(app.page, 'Top view')
    await expect(topOption).toBeVisible()
    await topOption.click()

    await expect(menu).not.toBeVisible()

    await trigger.click()
    await expect(ui.viewMenu.menu3d(app.page)).toBeVisible()
    await expect(ui.viewMenu.option3d(app.page, 'Top view')).toHaveAttribute('aria-checked', 'true')
    await expect(ui.viewMenu.option3d(app.page, 'Isometric view')).toHaveAttribute('aria-checked', 'false')
  })

  test('3D viewport: Fit to model and Reset view actions are available', async ({ app, ui }) => {
    await ui.viewMenu.tab3d(app.page).click()

    const trigger = ui.viewMenu.trigger3d(app.page)
    await trigger.click()
    const menu = ui.viewMenu.menu3d(app.page)
    await expect(menu).toBeVisible()

    await expect(ui.viewMenu.action3d(app.page, 'Fit to model')).toBeVisible()
    await expect(ui.viewMenu.action3d(app.page, 'Reset view')).toBeVisible()

    await ui.viewMenu.action3d(app.page, 'Reset view').click()
    await expect(menu).not.toBeVisible()
  })

  test('simulation viewport: switch to Front view and verify the trigger updates', async ({ app, ui }) => {
    await ui.viewMenu.tabSimulation(app.page).click()

    const trigger = ui.viewMenu.triggerSim(app.page)
    await expect(trigger).toBeVisible()

    await trigger.click()
    const menu = ui.viewMenu.menuSim(app.page)
    await expect(menu).toBeVisible()

    const frontOption = ui.viewMenu.optionSim(app.page, 'Front view')
    await expect(frontOption).toBeVisible()
    await frontOption.click()

    await expect(menu).not.toBeVisible()

    await trigger.click()
    await expect(ui.viewMenu.menuSim(app.page)).toBeVisible()
    await expect(ui.viewMenu.optionSim(app.page, 'Front view')).toHaveAttribute('aria-checked', 'true')
  })
})

test('simulation GPU keeps tab tops and cut-through rims at two angles', async ({ app }) => {
  // The reported tab bridge can be only one sampled cell wide. Render that
  // heightfield through the actual surface geometry and shader in WebGL.
  await app.page.addScriptTag({ type: 'module', content: `
    const THREE = await window.__pcImport('three');
    const { createHeightfieldTexture, createStockPlaneGeometry } = await window.__pcImport('/src/engine/simulation/gpuMesh.ts');
    const { createHeightfieldMaterial } = await window.__pcImport('/src/engine/simulation/heightfieldShader.ts');
    const { createInstancedBoundaryGroup, createWallStripTemplate } = await window.__pcImport('/src/engine/simulation/instancedBoundary.ts');

    const grid = {
      originX: 0, originY: 0, cellSize: 1, cols: 3, rows: 3,
      stockBottomZ: 0, stockTopZ: 10,
      topZ: new Float32Array([0, 0, 0, 0, 3, 0, 0, 0, 0]),
    };
    const texture = createHeightfieldTexture(grid);
    const geometry = createStockPlaneGeometry(grid);
    const material = createHeightfieldMaterial(texture, grid, new THREE.Color('#b9a83c'));
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x000000);
    scene.add(new THREE.Mesh(geometry, material));
    const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
    renderer.setPixelRatio(1);
    renderer.setSize(400, 400, false);
    const gl = renderer.getContext();
    const camera = new THREE.OrthographicCamera(-4, 4, 4, -4, 0.1, 30);
    const sample = (x, y, z) => {
      const ndc = new THREE.Vector3(x, y, z).project(camera);
      const pixel = new Uint8Array(4);
      gl.readPixels(Math.floor((ndc.x + 1) * 200), Math.floor((ndc.y + 1) * 200), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      return pixel[0] + pixel[1] + pixel[2];
    };
    const results = [];
    for (const cameraZ of [6, -3]) {
      camera.position.set(1.5, 5, cameraZ);
      camera.lookAt(1.5, 1, 1.5);
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld();
      renderer.render(scene, camera);
      gl.finish();
      const retained = sample(1.8, 3, 1.5);
      const cleared = sample(0.5, 3, 1.5);
      grid.topZ[4] = 0;
      texture.needsUpdate = true;
      renderer.render(scene, camera);
      gl.finish();
      const cutThrough = sample(1.8, 3, 1.5);
      results.push({ retained, cleared, cutThrough });
      grid.topZ[4] = 3;
      texture.needsUpdate = true;
    }
    // A full-stock → tab-top → cut-through staircase is not a smooth slope.
    // The wall between 3 and 0 must render, or it leaves a dark slit at the tab.
    grid.topZ.set([0, 0, 0, 20, 3, 0, 0, 0, 0]);
    texture.needsUpdate = true;
    const boundary = createInstancedBoundaryGroup(texture, grid, new THREE.Color('#b9a83c'));
    // Isolate the x=2 rim; otherwise the x=1 stock-to-tab wall behind it can
    // fill the same screen pixel and mask a missing outer wall.
    const rimGeometry = createWallStripTemplate(grid, 1, 2);
    const rimPositions = rimGeometry.getAttribute('position');
    for (let vertex = 0; vertex < rimPositions.count; vertex += 1) {
      rimPositions.setX(vertex, 2);
    }
    rimPositions.needsUpdate = true;
    boundary.children[0].geometry.dispose();
    boundary.children[0].geometry = rimGeometry;
    boundary.children[1].visible = false;
    boundary.children[2].visible = false;
    scene.children[0].visible = false;
    scene.add(boundary);
    camera.position.set(5, 1.5, 1.5);
    camera.lookAt(1.5, 1.5, 1.5);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    renderer.render(scene, camera);
    gl.finish();
    document.body.dataset.tab829Wall = String(sample(2, 1.5, 1.5));
    boundary.visible = false;
    scene.children[0].visible = true;
    camera.position.set(1.5, 6, 1.5);
    camera.lookAt(1.5, 0, 1.5);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    renderer.render(scene, camera);
    gl.finish();
    const edgeX = sample(1.5, 3, 1.5);
    grid.topZ.set([0, 20, 0, 0, 3, 0, 0, 0, 0]);
    texture.needsUpdate = true;
    renderer.render(scene, camera);
    gl.finish();
    const edgeZ = sample(1.5, 3, 1.5);
    grid.topZ.set([0, 0, 0, 3, 3, 3, 0, 0, 0]);
    texture.needsUpdate = true;
    renderer.render(scene, camera);
    gl.finish();
    document.body.dataset.tab829TopLighting = JSON.stringify({ edgeX, edgeZ, flatTop: sample(1.5, 3, 1.5) });
    boundary.traverse((object) => {
      if (object.isMesh) {
        object.geometry.dispose();
        object.material.dispose();
      }
    });
    renderer.dispose();
    geometry.dispose();
    material.dispose();
    texture.dispose();
    document.body.dataset.tab829Render = JSON.stringify(results);
  ` })
  await expect(app.page.locator('body')).toHaveAttribute('data-tab829-render', /retained/)
  const samples = await app.page.locator('body').getAttribute('data-tab829-render')
  const results = JSON.parse(samples ?? '[]') as Array<{ retained: number; cleared: number; cutThrough: number }>
  expect(results).toHaveLength(2)
  for (const result of results) {
    expect(result.retained).toBeGreaterThan(70)
    expect(result.cleared).toBeLessThan(10)
    expect(result.cutThrough).toBeLessThan(10)
  }
  const wallSample = Number(await app.page.locator('body').getAttribute('data-tab829-wall'))
  expect(wallSample).toBeGreaterThan(70)
  const topLighting = JSON.parse(await app.page.locator('body').getAttribute('data-tab829-top-lighting') ?? '{}') as {
    edgeX: number; edgeZ: number; flatTop: number
  }
  expect(Math.abs(topLighting.edgeX - topLighting.flatTop)).toBeLessThanOrEqual(2)
  expect(Math.abs(topLighting.edgeZ - topLighting.flatTop)).toBeLessThanOrEqual(2)
})

test('simulation shades a tab rim flat without flattening real slopes', async ({ app }) => {
  // Issue #829: the top-surface normal comes from neighboring cell heights, so
  // a cell beside a step used to be lit as the riser — a dark band across the
  // full width of every tab, on the top surface, at any detail. The rule lives
  // in GLSL, so only a rendered sample can catch a regression in it.
  await app.page.addScriptTag({ type: 'module', content: `
    const THREE = await window.__pcImport('three');
    const { createHeightfieldTexture, createStockPlaneGeometry } = await window.__pcImport('/src/engine/simulation/gpuMesh.ts');
    const { createHeightfieldMaterial } = await window.__pcImport('/src/engine/simulation/heightfieldShader.ts');

    const cols = 7;
    const rows = 7;
    const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
    renderer.setPixelRatio(1);
    renderer.setSize(400, 400, false);
    const gl = renderer.getContext();
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x000000);
    // Straight down, so a sample only has to name the cell it sits in.
    const camera = new THREE.OrthographicCamera(-4, 4, 4, -4, 0.1, 100);
    camera.up.set(0, 0, -1);
    camera.position.set(3.5, 40, 3.5);
    camera.lookAt(3.5, 0, 3.5);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();

    const render = (heights, points) => {
      const grid = {
        originX: 0, originY: 0, cellSize: 1, cols, rows,
        stockBottomZ: 0, stockTopZ: 20,
        topZ: Float32Array.from(heights),
      };
      const texture = createHeightfieldTexture(grid);
      const geometry = createStockPlaneGeometry(grid);
      const material = createHeightfieldMaterial(texture, grid, new THREE.Color('#b9a83c'));
      const mesh = new THREE.Mesh(geometry, material);
      scene.add(mesh);
      renderer.render(scene, camera);
      gl.finish();
      const samples = points.map(([col, row]) => {
        const point = new THREE.Vector3(col + 0.5, grid.topZ[row * cols + col], row + 0.5).project(camera);
        const pixel = new Uint8Array(4);
        gl.readPixels(Math.floor((point.x + 1) * 200), Math.floor((point.y + 1) * 200), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
        return pixel[0] + pixel[1] + pixel[2];
      });
      scene.remove(mesh);
      geometry.dispose();
      material.dispose();
      texture.dispose();
      return samples;
    };
    const rowsOf = (heightAt) => {
      const heights = [];
      for (let row = 0; row < rows; row += 1) {
        for (let col = 0; col < cols; col += 1) heights.push(heightAt(row));
      }
      return heights;
    };

    // Kerf (cut through) → 3 mm tab → 20 mm part: the reported staircase. The
    // two cells straddling each step are flat treads; the riser between them is
    // the wall mesh's job, not the surface sheet's.
    const [partRim, partTop, tabRim, tabTop] = render(
      rowsOf((row) => (row < 2 ? 0 : row < 4 ? 3 : 20)),
      [[3, 4], [3, 5], [3, 2], [3, 3]],
    );

    // A ridge is a slope across many cells, so it must still tilt the normal —
    // otherwise the tab fix would just be "shade every top flat". The sampled
    // flank faces +Z, down the screen and away from the camera-relative key
    // light (issue #1331).
    const [ridgeTop, ridgeFlank] = render(
      rowsOf((row) => 20 - 3 * Math.abs(row - 3)),
      [[3, 3], [3, 5]],
    );

    renderer.dispose();
    document.body.dataset.tab829Shading = JSON.stringify({
      partRim, partTop, tabRim, tabTop, ridgeTop, ridgeFlank,
    });
  ` })
  await expect(app.page.locator('body')).toHaveAttribute('data-tab829-shading', /partRim/)
  const shading = JSON.parse(await app.page.locator('body').getAttribute('data-tab829-shading') ?? '{}') as {
    partRim: number; partTop: number; tabRim: number; tabTop: number; ridgeTop: number; ridgeFlank: number
  }
  // A black frame would satisfy every "matches flat" comparison below, so pin
  // that the surface actually rendered first.
  expect(shading.partTop).toBeGreaterThan(70)
  expect(shading.ridgeTop).toBeGreaterThan(70)
  // Neither side of the tab's step may borrow the riser's normal.
  expect(Math.abs(shading.partRim - shading.partTop)).toBeLessThanOrEqual(2)
  expect(Math.abs(shading.tabRim - shading.tabTop)).toBeLessThanOrEqual(2)
  // The slope shading must survive, and be visibly darker than flat stock.
  expect(shading.ridgeTop - shading.ridgeFlank).toBeGreaterThan(40)
})

test('simulation shades a shallow ball finish smoothly at any zoom', async ({ app }) => {
  // Issue #939: a ball finish on large stock samples each scallop with under
  // three cells. Its edges used to be classified as steps, so the surface
  // rendered as flat squares outlined by wall-lit risers, and moiré when zoomed
  // out. The rule and the lighting live in GLSL, so only rendered pixels can
  // catch a regression in them.
  await app.page.addScriptTag({ type: 'module', content: `
    const THREE = await window.__pcImport('three');
    const { createHeightfieldTexture, createStockPlaneGeometry } = await window.__pcImport('/src/engine/simulation/gpuMesh.ts');
    const { createHeightfieldMaterial } = await window.__pcImport('/src/engine/simulation/heightfieldShader.ts');
    const { createInstancedBoundaryGroup } = await window.__pcImport('/src/engine/simulation/instancedBoundary.ts');

    // Parallel ball passes 2.7 cells apart (ball radius 8.5 cells, as a 1/4"
    // ball is on a 20" top at detail 1360) on a gently tilted base, so edges on
    // both axes carry a small height change.
    const cols = 240;
    const rows = 240;
    const stepover = 2.7;
    const ballRadius = 8.5;
    const heights = new Float32Array(cols * rows);
    for (let row = 0; row < rows; row += 1) {
      const offset = ((row + 0.5) % stepover) - stepover / 2;
      const scallop = ballRadius - Math.sqrt(ballRadius * ballRadius - offset * offset);
      for (let col = 0; col < cols; col += 1) {
        heights[row * cols + col] = 20 + 0.04 * col + scallop;
      }
    }
    const grid = {
      originX: 0, originY: 0, cellSize: 1, cols, rows,
      stockBottomZ: 0, stockTopZ: 40, topZ: heights,
    };
    // Dark enough that the brightest lighting stays below the 8-bit clamp.
    const color = new THREE.Color('#c8c8c8');
    const texture = createHeightfieldTexture(grid);
    const geometry = createStockPlaneGeometry(grid);
    const material = createHeightfieldMaterial(texture, grid, color);
    const boundary = createInstancedBoundaryGroup(texture, grid, color);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x000000);
    scene.add(new THREE.Mesh(geometry, material));
    scene.add(boundary);
    const renderer = new THREE.WebGLRenderer({ antialias: false });
    const target = new THREE.WebGLRenderTarget(400, 400);
    // Measure shading in linear RGB, the space where the shader applies lighting.
    renderer.setRenderTarget(target);

    // Brightness statistics over a central square of pixels, small enough to lie
    // wholly on the finished surface at that zoom.
    const measure = (halfExtent, size) => {
      const camera = new THREE.OrthographicCamera(-halfExtent, halfExtent, halfExtent, -halfExtent, 1, 2000);
      camera.position.set(120 + 150, 21 + 260, 120 + 300);
      camera.lookAt(120, 25, 120);
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld();
      renderer.render(scene, camera);
      const pixels = new Uint8Array(size * size * 4);
      renderer.readRenderTargetPixels(target, 200 - size / 2, 200 - size / 2, size, size, pixels);
      const brightness = new Float32Array(size * size);
      for (let i = 0; i < size * size; i += 1) {
        brightness[i] = pixels[i * 4] + pixels[i * 4 + 1] + pixels[i * 4 + 2];
      }
      const sorted = Float32Array.from(brightness).sort();
      const median = sorted[sorted.length >> 1];
      let maxJump = 0;
      let sum = 0;
      for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
          const value = brightness[y * size + x];
          sum += value;
          if (x > 0) maxJump = Math.max(maxJump, Math.abs(value - brightness[y * size + x - 1]));
          if (y > 0) maxJump = Math.max(maxJump, Math.abs(value - brightness[(y - 1) * size + x]));
        }
      }
      const mean = sum / (size * size);
      let variance = 0;
      for (const value of brightness) variance += (value - mean) * (value - mean);
      return {
        median,
        darkest: sorted[0] / median,
        brightest: sorted[sorted.length - 1] / median,
        maxJump: maxJump / median,
        spread: Math.sqrt(variance / (size * size)) / mean,
      };
    };

    // Close: 40 pixels per cell. Far: more than one cell per pixel.
    const close = measure(5, 160);
    const far = measure(240, 60);

    boundary.traverse((object) => {
      if (object.isMesh) {
        object.geometry.dispose();
        object.material.dispose();
      }
    });
    geometry.dispose();
    material.dispose();
    texture.dispose();
    scene.clear();

    // Which way a slope faces: four ramps of one cell per cell, seen from
    // straight above, each sampled at its middle cell (the same height in all).
    const rampCamera = new THREE.OrthographicCamera(-5, 5, 5, -5, 0.1, 500);
    rampCamera.up.set(0, 0, -1);
    rampCamera.position.set(4.5, 200, 4.5);
    rampCamera.lookAt(4.5, 0, 4.5);
    rampCamera.updateProjectionMatrix();
    rampCamera.updateMatrixWorld();
    const ramp = (slopeX, slopeZ) => {
      const rampHeights = new Float32Array(81);
      for (let row = 0; row < 9; row += 1) {
        for (let col = 0; col < 9; col += 1) {
          rampHeights[row * 9 + col] = 50 + slopeX * (col - 4) + slopeZ * (row - 4);
        }
      }
      const rampGrid = {
        originX: 0, originY: 0, cellSize: 1, cols: 9, rows: 9,
        stockBottomZ: 0, stockTopZ: 100, topZ: rampHeights,
      };
      const rampTexture = createHeightfieldTexture(rampGrid);
      const rampGeometry = createStockPlaneGeometry(rampGrid);
      const rampMaterial = createHeightfieldMaterial(rampTexture, rampGrid, color);
      const mesh = new THREE.Mesh(rampGeometry, rampMaterial);
      scene.add(mesh);
      renderer.render(scene, rampCamera);
      const pixel = new Uint8Array(4);
      renderer.readRenderTargetPixels(target, 200, 200, 1, 1, pixel);
      scene.remove(mesh);
      rampGeometry.dispose();
      rampMaterial.dispose();
      rampTexture.dispose();
      return pixel[0] + pixel[1] + pixel[2];
    };
    const facing = {
      level: ramp(0, 0),
      plusX: ramp(-1, 0),
      minusX: ramp(1, 0),
      plusZ: ramp(0, -1),
      minusZ: ramp(0, 1),
    };

    target.dispose();
    renderer.dispose();
    document.body.dataset.scallop939 = JSON.stringify({ close, far, facing });
  ` })
  await expect(app.page.locator('body')).toHaveAttribute('data-scallop939', /close/)
  const { close, far, facing } = JSON.parse(await app.page.locator('body').getAttribute('data-scallop939') ?? '{}') as {
    close: { median: number; darkest: number; brightest: number; maxJump: number; spread: number }
    far: { median: number; darkest: number; brightest: number; maxJump: number; spread: number }
    facing: { level: number; plusX: number; minusX: number; plusZ: number; minusZ: number }
  }
  // A black frame would pass every ratio below.
  expect(close.median).toBeGreaterThan(300)
  expect(far.median).toBeGreaterThan(300)
  // Close up, no riser may be lit as a wall and no slit may show the underside:
  // either one is a line far darker (or brighter) than the scallop's own shading.
  expect(close.darkest).toBeGreaterThan(0.85)
  expect(close.brightest).toBeLessThan(1.15)
  // The lighting changes continuously across cell borders: one flat shade per
  // cell jumps by 1.6 % between neighboring pixels here, interpolated 0.5 %.
  expect(close.maxJump).toBeLessThan(0.008)
  // The scallops are still there up close — the smoothing has not erased them.
  expect(close.brightest - close.darkest).toBeGreaterThan(0.03)
  // Zoomed out the scallops are narrower than a pixel and must average out
  // instead of aliasing into moiré: without the widened stencil neighboring
  // pixels differ by 3.2 % and the spread is 0.9 %, with it 0.8 % and 0.4 %.
  expect(far.maxJump).toBeLessThan(0.018)
  expect(far.spread).toBeLessThan(0.006)
  // A slope is lit by the side it faces. The key light rides above and left of
  // the camera (issue #1331); seen from above with -Z up the screen, that is
  // toward -X and -Z, so a face turned toward either is much brighter than one
  // turned away. The key stands further up the screen (-Z) than left (-X),
  // which tells the two axes apart.
  expect(facing.level).toBeGreaterThan(300)
  expect(facing.minusX - facing.plusX).toBeGreaterThan(0.15 * facing.level)
  expect(facing.minusZ - facing.plusZ).toBeGreaterThan(0.15 * facing.level)
  expect(facing.minusZ - facing.minusX).toBeGreaterThan(0.015 * facing.level)
})

test('simulation keeps a wall crisp above half a cell and shades a step at or below it as a slope', async ({ app }) => {
  // Issue #939: a height change at or below half a cell is always a slope, so
  // that a coarsely sampled scallop is not drawn as a grid of walls. The same
  // rule applies to a real step that shallow: a shallow pocket, or a tab within
  // half a cell of the part's top. Its riser is still drawn — no slit — but lit
  // as surface rather than as a wall. A wall onto a through cut stays a wall at
  // any height.
  await app.page.addScriptTag({ type: 'module', content: `
    const THREE = await window.__pcImport('three');
    const { createHeightfieldTexture, createStockPlaneGeometry } = await window.__pcImport('/src/engine/simulation/gpuMesh.ts');
    const { createHeightfieldMaterial } = await window.__pcImport('/src/engine/simulation/heightfieldShader.ts');
    const { createInstancedBoundaryGroup } = await window.__pcImport('/src/engine/simulation/instancedBoundary.ts');

    const cols = 8;
    const rows = 8;
    const color = new THREE.Color('#c8c8c8');
    const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
    renderer.setPixelRatio(1);
    renderer.setSize(400, 400, false);
    const gl = renderer.getContext();
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x000000);

    // Heights vary by row only. cameraZ is the side the risers are seen from;
    // points are [x, y, z] samples read back from that view.
    const render = (heightOfRow, cameraZ, lookAtZ, points) => {
      const heights = new Float32Array(cols * rows);
      for (let row = 0; row < rows; row += 1) heights.fill(heightOfRow(row), row * cols, (row + 1) * cols);
      const grid = {
        originX: 0, originY: 0, cellSize: 1, cols, rows,
        stockBottomZ: 0, stockTopZ: 20, topZ: heights,
      };
      const texture = createHeightfieldTexture(grid);
      const geometry = createStockPlaneGeometry(grid);
      const material = createHeightfieldMaterial(texture, grid, color);
      const surface = new THREE.Mesh(geometry, material);
      const boundary = createInstancedBoundaryGroup(texture, grid, color);
      scene.add(surface);
      scene.add(boundary);
      const camera = new THREE.OrthographicCamera(-2, 2, 2, -2, 0.1, 100);
      camera.position.set(4, 26, cameraZ);
      camera.lookAt(4, 20, lookAtZ);
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld();
      renderer.render(scene, camera);
      gl.finish();
      const samples = points.map(([x, y, z]) => {
        const point = new THREE.Vector3(x, y, z).project(camera);
        const pixel = new Uint8Array(4);
        gl.readPixels(Math.floor((point.x + 1) * 200), Math.floor((point.y + 1) * 200), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
        return pixel[0] + pixel[1] + pixel[2];
      });
      scene.remove(surface);
      scene.remove(boundary);
      boundary.traverse((object) => {
        if (object.isMesh) {
          object.geometry.dispose();
          object.material.dispose();
        }
      });
      geometry.dispose();
      material.dispose();
      texture.dispose();
      return samples;
    };

    // A pocket floor "depth" below 20 mm stock from row 4 on, seen from the
    // pocket side: the middle of its riser, the stock top beside the rim, the
    // floor beside it, and stock top well away from it.
    const pocket = (depth) => {
      const [riser, rimTop, floor, flatTop] = render(
        (row) => (row < 4 ? 20 : 20 - depth), 14, 4,
        [[3.5, 20 - Math.min(depth, 0.6) / 2, 4], [3.5, 20, 3.5], [3.5, 20 - depth, 4.5], [3.5, 20, 2.5]],
      );
      return { riser, rimTop, floor, flatTop };
    };

    // A one-cell tab at row 3 between a through cut and the 20 mm part, seen
    // from the cut: the tab's wall up from the cut, the riser from the tab up
    // to the part, the tab's top, and part top well away.
    const tab = (tabHeight) => {
      const [cutWall, partRiser, tabTop, flatTop] = render(
        (row) => (row < 3 ? 0 : row === 3 ? tabHeight : 20), -6.5, 3.5,
        [[3.5, 19, 3], [3.5, (tabHeight + 20) / 2, 4], [3.5, tabHeight, 3.5], [3.5, 20, 5.5]],
      );
      return { cutWall, partRiser, tabTop, flatTop };
    };

    const result = {
      deep: pocket(5),
      above: pocket(0.6),
      at: pocket(0.5),
      below: pocket(0.4),
      plainRim: tab(20),
      nearTopTab: tab(19.8),
      lowerTab: tab(19.4),
    };
    renderer.dispose();
    document.body.dataset.threshold939 = JSON.stringify(result);
  ` })
  await expect(app.page.locator('body')).toHaveAttribute('data-threshold939', /deep/)
  type Pocket = { riser: number; rimTop: number; floor: number; flatTop: number }
  type Tab = { cutWall: number; partRiser: number; tabTop: number; flatTop: number }
  const result = JSON.parse(await app.page.locator('body').getAttribute('data-threshold939') ?? '{}') as {
    deep: Pocket; above: Pocket; at: Pocket; below: Pocket
    plainRim: Tab; nearTopTab: Tab; lowerTab: Tab
  }
  // A deep pocket wall is the reference for "lit as a wall"; it must differ
  // clearly from a flat top or nothing below can tell the two apart.
  const wall = result.deep.riser
  const flat = result.deep.flatTop
  expect(flat).toBeGreaterThan(300)
  expect(wall).toBeGreaterThan(70)
  expect(Math.abs(wall - flat)).toBeGreaterThan(60)
  // Above half a cell: a crisp wall, and flat tops right up to it.
  expect(Math.abs(result.above.riser - wall)).toBeLessThanOrEqual(3)
  expect(Math.abs(result.above.rimTop - flat)).toBeLessThanOrEqual(3)
  // At or below half a cell: the riser is there, lit as surface, not as a wall.
  for (const shallow of [result.at, result.below]) {
    expect(shallow.riser).toBeGreaterThan(0.85 * flat)
    expect(Math.abs(shallow.riser - wall)).toBeGreaterThan(60)
    expect(shallow.floor).toBeGreaterThan(0.85 * flat)
  }
  // A wall onto a through cut is a wall whatever is above it.
  const cutWall = result.plainRim.cutWall
  expect(cutWall).toBeGreaterThan(70)
  expect(Math.abs(result.nearTopTab.cutWall - cutWall)).toBeLessThanOrEqual(3)
  expect(Math.abs(result.lowerTab.cutWall - cutWall)).toBeLessThanOrEqual(3)
  expect(result.nearTopTab.tabTop).toBeGreaterThan(0.85 * flat)
  // The tab-to-part step: a wall when the tab sits more than half a cell
  // below the part, a slope when it is within half a cell of it.
  expect(Math.abs(result.lowerTab.partRiser - cutWall)).toBeLessThanOrEqual(3)
  expect(result.nearTopTab.partRiser).toBeGreaterThan(0.85 * flat)
  expect(Math.abs(result.nearTopTab.partRiser - cutWall)).toBeGreaterThan(60)
})


test('simulation draws a slanted wall straight, with tops, walls and underside sharing its outline', async ({ app }) => {
  // Issue #973: a wall at 45° to the grid is sampled as a one-cell sawtooth.
  // The replay kernel records where the tool's edge crossed between cell
  // centres, the corner pass places the grid corners on that edge, and the
  // tops, both wall strips and the underside read the same texel; only
  // rendered pixels show whether they moved them alike. The cut lands in two
  // halves, the second through a partial refresh, as playback does it.
  await app.page.addScriptTag({ type: 'module', content: `
    const THREE = await window.__pcImport('three');
    const { buildSimulationStockScene } = await window.__pcImport('/src/engine/simulation/simulationScene.ts');
    const { applyMoveToGrid } = await window.__pcImport('/src/engine/simulation/replay.ts');

    // A through cut by a large flat cutter whose edge runs along z = x + 0.5:
    // material where a cell's centre lies past it. Drawn on cell edges the
    // wall zigzags between z - x = 0 and 1; on the tool's edge it is the
    // straight line z - x = 0.5.
    const cols = 24;
    const rows = 24;
    const blank = () => ({
      originX: 0, originY: 0, cellSize: 1, cols, rows, stockBottomZ: 0, stockTopZ: 20,
      topZ: new Float32Array(cols * rows).fill(20), edgeCrossings: new Uint8Array(cols * rows * 4),
    });
    const finished = blank();
    const offset = 0.5 - 50 * Math.SQRT2;
    applyMoveToGrid(finished, {
      kind: 'cut', from: { x: -60, y: -60 + offset, z: -1 }, to: { x: 84, y: 84 + offset, z: -1 },
    }, 50, 'flat_endmill', null);
    const grid = blank();
    // Copy the finished cut's columns in, heights and crossings alike.
    const cut = (colMin, colMax) => {
      for (let row = 0; row < rows; row += 1) {
        for (let col = colMin; col <= colMax; col += 1) {
          const index = row * cols + col;
          grid.topZ[index] = finished.topZ[index];
          grid.edgeCrossings.set(finished.edgeCrossings.subarray(index * 4, index * 4 + 4), index * 4);
        }
      }
    };
    cut(0, 11);
    const built = buildSimulationStockScene(grid, new THREE.Color('#c8c8c8'));
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x000000);
    scene.add(built.group);
    const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
    renderer.setPixelRatio(1);
    renderer.setSize(400, 400, false);
    const gl = renderer.getContext();
    const draw = (camera) => {
      built.outline.update(renderer);
      renderer.render(scene, camera);
      gl.finish();
    };
    const brightnessAt = (camera, x, y, z) => {
      const point = new THREE.Vector3(x, y, z).project(camera);
      const pixel = new Uint8Array(4);
      gl.readPixels(Math.floor((point.x + 1) * 200), Math.floor((point.y + 1) * 200), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      return pixel[0] + pixel[1] + pixel[2];
    };

    const above = new THREE.OrthographicCamera(-12, 12, 12, -12, 0.1, 100);
    above.up.set(0, 0, -1);
    above.position.set(12, 60, 12);
    above.lookAt(12, 0, 12);
    above.updateProjectionMatrix();
    above.updateMatrixWorld();
    draw(above);

    // Cut the second half and refresh only the cells that changed.
    cut(12, cols - 1);
    built.heightfieldTexture.needsUpdate = true;
    built.outline.invalidate({ colMin: 12, colMax: cols - 1, rowMin: 0, rowMax: rows - 1 });
    const pendingAfterCut = built.outline.pending;
    draw(above);
    const pendingAfterDraw = built.outline.pending;

    // From straight above: points 0.2 cell either side of the outline.
    const flatTop = brightnessAt(above, 4.5, 20, 18.5);
    let darkestInside = 1000;
    let brightestOutside = 0;
    const across = 0.2 * Math.SQRT2;
    for (let x = 3; x < 20; x += 0.37) {
      darkestInside = Math.min(darkestInside, brightnessAt(above, x - across / 2, 20, x + 0.5 + across / 2));
      brightestOutside = Math.max(brightestOutside, brightnessAt(above, x + across / 2, 20, x + 0.5 - across / 2));
    }

    // From the cut side, off the wall's normal so an X-facing and a Z-facing
    // riser would be lit differently: the wall at mid height, and the top just
    // inside its rim.
    const side = new THREE.OrthographicCamera(-8, 8, 8, -8, 0.1, 200);
    side.position.set(12 + 30, 15 + 14, 12 - 12);
    side.lookAt(12, 15, 12.5);
    side.updateProjectionMatrix();
    side.updateMatrixWorld();
    draw(side);
    let wallDarkest = 1000;
    let wallBrightest = 0;
    let rimDarkest = 1000;
    for (let x = 8; x < 16; x += 0.31) {
      const wall = brightnessAt(side, x, 10, x + 0.5);
      wallDarkest = Math.min(wallDarkest, wall);
      wallBrightest = Math.max(wallBrightest, wall);
      rimDarkest = Math.min(rimDarkest, brightnessAt(side, x - 0.1, 20, x + 0.5 + 0.1));
    }
    const sideFlatTop = brightnessAt(side, 9.5, 20, 14.5);

    // From straight below, the top hidden: the underside is there under
    // material, in the middle and at the stock's border alike, open under the
    // cut, and its hole ends on the same straight outline.
    const below = new THREE.OrthographicCamera(-12, 12, 12, -12, 0.1, 100);
    below.up.set(0, 0, -1);
    below.position.set(12, -60, 12);
    below.lookAt(12, 0, 12);
    below.updateProjectionMatrix();
    below.updateMatrixWorld();
    built.surface.visible = false;
    draw(below);
    let undersideDarkestInside = 1000;
    let undersideBrightestOutside = 0;
    for (let x = 3; x < 20; x += 0.37) {
      undersideDarkestInside = Math.min(undersideDarkestInside, brightnessAt(below, x - across / 2, 0, x + 0.5 + across / 2));
      undersideBrightestOutside = Math.max(undersideBrightestOutside, brightnessAt(below, x + across / 2, 0, x + 0.5 - across / 2));
    }
    const underside = {
      middle: brightnessAt(below, 4.5, 0, 18.5),
      westBorder: brightnessAt(below, 0.5, 0, 20.5),
      southBorder: brightnessAt(below, 2.5, 0, 23.5),
      underCut: brightnessAt(below, 18.5, 0, 4.5),
      darkestInside: undersideDarkestInside,
      brightestOutside: undersideBrightestOutside,
    };

    built.group.traverse((object) => {
      if (object.isMesh) {
        object.geometry.dispose();
        object.material.dispose();
      }
    });
    built.outline.dispose();
    built.heightfieldTexture.dispose();
    renderer.dispose();
    document.body.dataset.outline973 = JSON.stringify({
      flatTop, darkestInside, brightestOutside, wallDarkest, wallBrightest, rimDarkest, sideFlatTop, underside,
      pendingAfterCut, pendingAfterDraw,
    });
  ` })
  await expect(app.page.locator('body')).toHaveAttribute('data-outline973', /flatTop/)
  const outline = JSON.parse(await app.page.locator('body').getAttribute('data-outline973') ?? '{}') as {
    flatTop: number; darkestInside: number; brightestOutside: number
    wallDarkest: number; wallBrightest: number; rimDarkest: number; sideFlatTop: number
    underside: { middle: number; westBorder: number; southBorder: number; underCut: number; darkestInside: number; brightestOutside: number }
    pendingAfterCut: boolean; pendingAfterDraw: boolean
  }
  expect(outline.pendingAfterCut).toBe(true)
  expect(outline.pendingAfterDraw).toBe(false)
  expect(outline.flatTop).toBeGreaterThan(300)
  expect(outline.sideFlatTop).toBeGreaterThan(300)
  // The top surface ends on the straight outline, across both halves of the
  // cut: flat top everywhere just inside it, nothing just outside. On cell
  // edges a sawtooth tooth or notch crosses one of the two rows of points.
  expect(outline.darkestInside).toBeGreaterThan(0.97 * outline.flatTop)
  expect(outline.brightestOutside).toBeLessThan(10)
  // The wall is one flat face: lit alike along its whole length. A sawtooth
  // alternates two faces at right angles.
  expect(outline.wallDarkest).toBeGreaterThan(70)
  expect(outline.wallBrightest - outline.wallDarkest).toBeLessThanOrEqual(0.03 * outline.wallBrightest)
  // And the top meets it: just inside the rim is flat top, not a notch that
  // shows the wall behind it.
  expect(outline.rimDarkest).toBeGreaterThan(0.97 * outline.sideFlatTop)
  // The underside covers every cell that has material, out to the stock's
  // border, and its hole ends on the same outline.
  expect(outline.underside.middle).toBeGreaterThan(70)
  expect(outline.underside.westBorder).toBe(outline.underside.middle)
  expect(outline.underside.southBorder).toBe(outline.underside.middle)
  expect(outline.underside.underCut).toBeLessThan(10)
  expect(outline.underside.darkestInside).toBeGreaterThan(0.97 * outline.underside.middle)
  expect(outline.underside.brightestOutside).toBeLessThan(10)
})

test('simulation lights a gently sloped wall evenly along its length', async ({ app }) => {
  // Issue #973: a wall at a small angle to the grid is long axis-aligned runs
  // joined by one-cell jogs; drawn on cell edges each jog is a face at right
  // angles to the runs, and lights as a band. Placed and lit from the edge
  // crossings the replay kernel records, it is one straight face. The same
  // heights with no crossings recorded (cell edges) are the comparison.
  await app.page.addScriptTag({ type: 'module', content: `
    const THREE = await window.__pcImport('three');
    const { buildSimulationStockScene } = await window.__pcImport('/src/engine/simulation/simulationScene.ts');
    const { applyMoveToGrid } = await window.__pcImport('/src/engine/simulation/replay.ts');

    // A through cut by a large flat cutter whose edge runs along z = x / 6 + 0.3.
    const cols = 48;
    const rows = 24;
    const grid = {
      originX: 0, originY: 0, cellSize: 1, cols, rows, stockBottomZ: 0, stockTopZ: 20,
      topZ: new Float32Array(cols * rows).fill(20), edgeCrossings: new Uint8Array(cols * rows * 4),
    };
    const normal = { x: 1 / Math.hypot(1, 6), y: -6 / Math.hypot(1, 6) };
    const at = (x) => ({ x: x + 50 * normal.x, y: x / 6 + 0.3 + 50 * normal.y, z: -1 });
    applyMoveToGrid(grid, { kind: 'cut', from: at(-80), to: at(130) }, 50, 'flat_endmill', null);
    const color = new THREE.Color('#c8c8c8');
    const built = buildSimulationStockScene(grid, color);
    const onCellEdges = buildSimulationStockScene({ ...grid, edgeCrossings: new Uint8Array(cols * rows * 4) }, color);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x000000);
    scene.add(built.group);
    const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
    renderer.setPixelRatio(1);
    renderer.setSize(600, 400, false);
    const gl = renderer.getContext();
    const camera = new THREE.OrthographicCamera(-21, 21, 14, -14, 0.1, 300);
    camera.position.set(24 + 25, 10 + 20, 4.5 - 45);
    camera.lookAt(24, 10, 4.5);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    const brightnessAt = (x, y, z) => {
      const point = new THREE.Vector3(x, y, z).project(camera);
      const pixel = new Uint8Array(4);
      gl.readPixels(Math.floor((point.x + 1) * 300), Math.floor((point.y + 1) * 200), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      return pixel[0] + pixel[1] + pixel[2];
    };
    const wallRange = (scene, outline) => {
      outline.update(renderer);
      renderer.render(scene, camera);
      gl.finish();
      let darkest = 1000;
      let brightest = 0;
      for (let x = 10; x < 38; x += 0.29) {
        const value = brightnessAt(x, 10, x / 6 + 0.3);
        darkest = Math.min(darkest, value);
        brightest = Math.max(brightest, value);
      }
      return { darkest, brightest };
    };
    const smoothed = wallRange(scene, built.outline);
    scene.remove(built.group);
    scene.add(onCellEdges.group);
    const faces = wallRange(scene, onCellEdges.outline);

    for (const each of [built, onCellEdges]) {
      each.group.traverse((child) => {
        if (child.isMesh) {
          child.geometry.dispose();
          child.material.dispose();
        }
      });
      each.outline.dispose();
      each.heightfieldTexture.dispose();
    }
    renderer.dispose();
    document.body.dataset.wallLight973 = JSON.stringify({ smoothed, faces });
  ` })
  await expect(app.page.locator('body')).toHaveAttribute('data-wall-light973', /smoothed/)
  const result = JSON.parse(await app.page.locator('body').getAttribute('data-wall-light973') ?? '{}') as {
    smoothed: { darkest: number; brightest: number }
    faces: { darkest: number; brightest: number }
  }
  // Every sample lands on the lit wall, in both renders.
  expect(result.smoothed.darkest).toBeGreaterThan(200)
  expect(result.faces.darkest).toBeGreaterThan(200)
  // On the tool's edge the wall shades evenly along its whole length; on cell
  // edges the jogs band it.
  const smoothedRange = result.smoothed.brightest - result.smoothed.darkest
  const faceRange = result.faces.brightest - result.faces.darkest
  expect(smoothedRange).toBeLessThanOrEqual(0.05 * result.smoothed.brightest)
  expect(faceRange).toBeGreaterThan(4 * Math.max(smoothedRange, 1))
})

test('simulation shades the exact cut inside a cell from its winner moves', async ({ app }) => {
  // Issue #1209: a cell's height is sampled at its centre, so a ball scallop
  // whose passes run along cell edges samples flat, and a through cut that ends
  // inside a cell either hides that cell's remaining material or none of the
  // cut. The flat kernel records the move that set each cell, and the surface
  // shader evaluates those moves exactly at every pixel once a cell spans two
  // pixels or more.
  await app.page.addScriptTag({ type: 'module', content: `
    const THREE = await window.__pcImport('three');
    const { buildSimulationStockScene } = await window.__pcImport('/src/engine/simulation/simulationScene.ts');
    const { applyMoveToGrid } = await window.__pcImport('/src/engine/simulation/replay.ts');
    const { appendMoveTableEntry, createMoveTable, moveTableToolSlot } = await window.__pcImport('/src/engine/simulation/moveTable.ts');

    const cols = 20;
    const rows = 20;
    const grid = {
      originX: 0, originY: 0, cellSize: 1, cols, rows, stockBottomZ: 0, stockTopZ: 10,
      topZ: new Float32Array(cols * rows).fill(10),
      winners: new Uint32Array(cols * rows).fill(0xffffffff),
      moveTable: createMoveTable(),
    };
    const cut = (move, toolType, radius) => {
      const slot = moveTableToolSlot(grid.moveTable, { toolType, toolRadius: radius, vBitAngle: null });
      const index = appendMoveTableEntry(grid.moveTable, move, slot);
      applyMoveToGrid(grid, move, radius, toolType, null, move, 1, index);
    };
    // Ball passes 1 apart along the cell edges x = k: every cell centre sits
    // halfway between two passes, so every cell samples the same height.
    for (let k = -1; k <= cols + 1; k += 1) {
      cut({ kind: 'cut', from: { x: k, y: -2, z: 7 }, to: { x: k, y: rows + 2, z: 7 } }, 'ball_endmill', 1);
    }
    // A flat through cut that ends at x = 4.7: cell 4's centre is cut through,
    // the strip x = 4.7 .. 5 of that cell is not.
    cut({ kind: 'cut', from: { x: 1.7, y: -5, z: -1 }, to: { x: 1.7, y: rows + 5, z: -1 } }, 'flat_endmill', 3);

    const built = buildSimulationStockScene(grid, new THREE.Color('#c8c8c8'));
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x000000);
    scene.add(built.group);
    const renderer = new THREE.WebGLRenderer({ antialias: false });
    const target = new THREE.WebGLRenderTarget(400, 400);
    const above = new THREE.OrthographicCamera(-5, 5, 5, -5, 0.1, 100);
    above.up.set(0, 0, -1);
    above.position.set(6, 60, 10);
    above.lookAt(6, 0, 10);
    above.updateProjectionMatrix();
    above.updateMatrixWorld();
    built.outline?.update(renderer);
    built.winners?.update(renderer);
    // Read linear RGB so the lighting assertions use the shader's working space.
    renderer.setRenderTarget(target);
    renderer.render(scene, above);
    const brightnessAt = (x, z) => {
      const point = new THREE.Vector3(x, 7, z).project(above);
      const pixel = new Uint8Array(4);
      renderer.readRenderTargetPixels(target, Math.floor((point.x + 1) * 200), Math.floor((point.y + 1) * 200), 1, 1, pixel);
      return pixel[0] + pixel[1] + pixel[2];
    };
    const result = {
      hasWinners: built.winners !== null,
      sampledFlat: grid.topZ[10 * cols + 7] === grid.topZ[10 * cols + 8],
      // One scallop, on either side of its bottom: opposite slopes.
      scallopWest: brightnessAt(8.2, 10),
      scallopEast: brightnessAt(8.8, 10),
      // Cell 4: material past x = 4.7, cut through before it.
      skin: brightnessAt(4.85, 10),
      cut: brightnessAt(4.55, 10),
      top: brightnessAt(7.5, 10),
    };
    built.group.traverse((object) => {
      if (object.isMesh) {
        object.geometry.dispose();
        object.material.dispose();
      }
    });
    built.outline?.dispose();
    built.winners?.dispose();
    built.heightfieldTexture.dispose();
    target.dispose();
    renderer.dispose();
    document.body.dataset.winners1209 = JSON.stringify(result);
  ` })
  await expect(app.page.locator('body')).toHaveAttribute('data-winners1209', /scallopWest/)
  const result = JSON.parse(await app.page.locator('body').getAttribute('data-winners1209') ?? '{}') as {
    hasWinners: boolean; sampledFlat: boolean; scallopWest: number; scallopEast: number; skin: number; cut: number; top: number
  }
  expect(result.hasWinners).toBe(true)
  // The cell samples cannot see the scallop: every centre has the same height.
  expect(result.sampledFlat).toBe(true)
  expect(result.top).toBeGreaterThan(200)
  // The exact surface does: the two flanks of one scallop are lit differently.
  expect(Math.abs(result.scallopWest - result.scallopEast)).toBeGreaterThan(0.04 * result.top)
  // The material left inside a through-cut cell is drawn, and the cut beside it
  // inside the same cell is open.
  expect(result.skin).toBeGreaterThan(0.5 * result.top)
  expect(result.cut).toBeLessThan(10)
})

test('simulation shades curved ball-carved rim without flat blotches and orbits smoothly under grazing light', async ({ app }) => {
  // Issue #1492: under shallow/grazing angles with #1331's camera-relative light
  // rig, partial-winner rim fragments bordering uncut stock must not stamp flat
  // (0, 1, 0) stock-top normals when vHeight is cut below stockTopZ, and smooth
  // camera orbits/dollies across the cellsPerPixel transition must blend
  // continuously without an abrupt LOD lighting pop.
  await app.page.addScriptTag({ type: 'module', content: `
    const THREE = await window.__pcImport('three');
    const { buildSimulationStockScene } = await window.__pcImport('/src/engine/simulation/simulationScene.ts');
    const { replayItemsIntoGrid } = await window.__pcImport('/src/engine/simulation/replay.ts');
    const { createMoveTable } = await window.__pcImport('/src/engine/simulation/moveTable.ts');

    const WIDTH = 480;
    const HEIGHT = 360;
    const cols = 96;
    const rows = 96;
    const cellSize = 0.5;
    const stockTopZ = 12;
    const stockBottomZ = 0;

    const grid = {
      originX: 0,
      originY: 0,
      cellSize,
      cols,
      rows,
      stockBottomZ,
      stockTopZ,
      topZ: new Float32Array(cols * rows).fill(stockTopZ),
      edgeCrossings: new Uint8Array(cols * rows * 4),
      winners: new Uint32Array(cols * rows).fill(0xffffffff),
      moveTable: createMoveTable(),
    };

    // Carve a smooth concave spherical bowl (R = 12, depth = 3.2) centered at
    // (24, 24) with a 4 mm ball endmill so curved rim cells border uncut stock.
    const cx = 24;
    const cz = 24;
    const bowlRadius = 12;
    const bowlDepth = 3.2;
    const ballRadius = 2;
    const sphereRadius = (bowlRadius * bowlRadius + bowlDepth * bowlDepth) / (2 * bowlDepth);
    const sphereCenterZ = stockTopZ - bowlDepth + sphereRadius;
    const effectiveRadius = sphereRadius - ballRadius;
    const maxCenterDist = bowlRadius * (effectiveRadius / sphereRadius);
    const bowlTipZ = (x, y) => {
      const dx = x - cx;
      const dy = y - cz;
      const d2 = dx * dx + dy * dy;
      const dz = Math.sqrt(Math.max(0, effectiveRadius * effectiveRadius - d2));
      return sphereCenterZ - dz - ballRadius;
    };
    const bowlSurfaceZ = (x, y) => {
      const dx = x - cx;
      const dy = y - cz;
      const d2 = dx * dx + dy * dy;
      if (d2 >= bowlRadius * bowlRadius) return stockTopZ;
      return sphereCenterZ - Math.sqrt(Math.max(0, sphereRadius * sphereRadius - d2));
    };

    const moves = [];
    const stepover = 0.35;
    const segLen = 1.0;
    let direction = 1;
    for (let y = cz - maxCenterDist; y <= cz + maxCenterDist + 1e-6; y += stepover) {
      const dy = y - cz;
      const halfSpanSq = maxCenterDist * maxCenterDist - dy * dy;
      if (halfSpanSq <= 0.04) continue;
      const halfSpan = Math.sqrt(halfSpanSq);
      const xStart = direction > 0 ? cx - halfSpan : cx + halfSpan;
      const xEnd = direction > 0 ? cx + halfSpan : cx - halfSpan;
      const steps = Math.max(2, Math.ceil((2 * halfSpan) / segLen));
      let prev = { x: xStart, y, z: Math.min(stockTopZ, bowlTipZ(xStart, y)) };
      for (let i = 1; i <= steps; i += 1) {
        const t = i / steps;
        const x = xStart + (xEnd - xStart) * t;
        const next = { x, y, z: Math.min(stockTopZ, bowlTipZ(x, y)) };
        moves.push({ kind: 'cut', from: prev, to: next });
        prev = next;
      }
      direction = -direction;
    }

    replayItemsIntoGrid(grid, [{
      operationId: 'op-grazing-bowl-1492',
      operationName: 'Grazing bowl',
      toolRef: 'ball-4mm',
      toolType: 'ball_endmill',
      toolRadius: ballRadius,
      vBitAngle: null,
      toolpath: {
        operationId: 'op-grazing-bowl-1492',
        moves,
        bounds: {
          minX: cx - bowlRadius,
          minY: cz - bowlRadius,
          minZ: stockTopZ - bowlDepth,
          maxX: cx + bowlRadius,
          maxY: cz + bowlRadius,
          maxZ: stockTopZ,
        },
        warnings: [],
      },
    }]);

    const color = new THREE.Color('#d8d8d8');
    const built = buildSimulationStockScene(grid, color);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x000000);
    scene.add(built.group);

    const renderer = new THREE.WebGLRenderer({ antialias: false });
    renderer.setPixelRatio(1);
    renderer.setSize(WIDTH, HEIGHT, false);
    const target = new THREE.WebGLRenderTarget(WIDTH, HEIGHT);
    const pixels = new Uint8Array(WIDTH * HEIGHT * 4);

    const lumAtPx = (px, py) => {
      const ix = Math.max(0, Math.min(WIDTH - 1, Math.round(px)));
      const iy = Math.max(0, Math.min(HEIGHT - 1, Math.round(py)));
      const o = (iy * WIDTH + ix) * 4;
      return 0.2126 * pixels[o] + 0.7152 * pixels[o + 1] + 0.0722 * pixels[o + 2];
    };
    const projectToPx = (cam, x, y, z) => {
      const p = new THREE.Vector3(x, y, z).project(cam);
      return {
        x: (p.x + 1) * 0.5 * WIDTH,
        y: (p.y + 1) * 0.5 * HEIGHT,
        inView: p.x > -0.95 && p.x < 0.95 && p.y > -0.95 && p.y < 0.95 && p.z > -1 && p.z < 1,
      };
    };
    const renderView = (cam) => {
      cam.updateProjectionMatrix();
      cam.updateMatrixWorld();
      renderer.setRenderTarget(target);
      renderer.render(scene, cam);
      renderer.readRenderTargetPixels(target, 0, 0, WIDTH, HEIGHT, pixels);
    };

    let result;
    try {
      if (!renderer.capabilities.isWebGL2) {
        throw new Error('Expected WebGL2 context for winner grazing shading test');
      }
      built.outline?.update(renderer);
      built.winners?.update(renderer);

      const fovDeg = 40;
      const camera = new THREE.PerspectiveCamera(fovDeg, WIDTH / HEIGHT, 0.1, 1000);
      // Shallow 15° grazing view from +Z looking toward the sunlit (+X, -Z) bowl
      // rim/flank, whose inward normal tilts toward #1331's camera-left key light.
      const rimTarget = new THREE.Vector3(28.5, 11.2, 17.5);
      const closeDist = 22;
      const closeEl = (15 * Math.PI) / 180;
      camera.position.set(
        rimTarget.x,
        rimTarget.y + closeDist * Math.sin(closeEl),
        rimTarget.z + closeDist * Math.cos(closeEl),
      );
      camera.lookAt(rimTarget);
      renderView(camera);

      // Reference luminance on flat uncut stock top right outside the sunlit rim.
      const flatSamples = [];
      for (const [fx, fz] of [[35.5, 14.5], [36.5, 16.0], [34.5, 12.5], [37.0, 18.0], [32.5, 10.5]]) {
        const sp = projectToPx(camera, fx, stockTopZ, fz);
        if (sp.inView) flatSamples.push(lumAtPx(sp.x, sp.y));
      }
      const flatStockLum = flatSamples.reduce((a, b) => a + b, 0) / Math.max(1, flatSamples.length);

      // Sample sunlit bowl flank and partial-winner rim cells bordering uncut stock.
      const sunlitSamples = [];
      const partialRimLums = [];
      let blotchCount = 0;
      const blotchCeiling = flatStockLum + 6;

      for (let row = 1; row < rows - 1; row += 1) {
        for (let col = 1; col < cols - 1; col += 1) {
          const idx = row * cols + col;
          const cellH = grid.topZ[idx];
          if (cellH >= stockTopZ - 0.01) continue;
          const xCenter = (col + 0.5) * cellSize;
          const zCenter = (row + 0.5) * cellSize;
          // Sunlit (+X, -Z) quadrant where bowl normal faces camera-left key light.
          if (xCenter < 25.5 || zCenter > 22.0) continue;
          const r = Math.hypot(xCenter - cx, zCenter - cz);
          if (r < 6.5 || r > 11.95) continue;

          const spCenter = projectToPx(camera, xCenter, bowlSurfaceZ(xCenter, zCenter), zCenter);
          if (spCenter.inView) {
            const lum = lumAtPx(spCenter.x, spCenter.y);
            sunlitSamples.push(lum);
            if (lum <= blotchCeiling) blotchCount += 1;
          }

          // Specifically probe outer sub-cell points on cut rim cells that border
          // an uncut (WINNER_NONE) neighbor cell, where best < 0 && anyWinner triggers.
          const bordersUncut =
            grid.winners[idx + 1] === 0xffffffff ||
            grid.winners[idx - 1] === 0xffffffff ||
            grid.winners[idx + cols] === 0xffffffff ||
            grid.winners[idx - cols] === 0xffffffff;
          if (bordersUncut && cellH < stockTopZ - 0.03) {
            const ux = (xCenter - cx) / r;
            const uz = (zCenter - cz) / r;
            const px = xCenter + ux * 0.2 * cellSize;
            const pz = zCenter + uz * 0.2 * cellSize;
            const spRim = projectToPx(camera, px, cellH, pz);
            if (spRim.inView) {
              const rimLum = lumAtPx(spRim.x, spRim.y);
              partialRimLums.push(rimLum);
              if (rimLum <= blotchCeiling) blotchCount += 1;
            }
          }
        }
      }

      const sunlitMeanLum = sunlitSamples.reduce((a, b) => a + b, 0) / Math.max(1, sunlitSamples.length);
      const minPartialRimLum = partialRimLums.length > 0 ? Math.min(...partialRimLums) : 0;

      // Smooth orbit + dolly sequence across the [0.30, 0.50] winnerBlend
      // transition band from full winner precision (< 0.25 cells/px) to zoomed
      // out (> 2.5 cells/px).
      const radPerPx = (2 * Math.tan((fovDeg * Math.PI) / 360)) / HEIGHT;
      const orbitFrames = [];
      const stepsCount = 14;
      for (let i = 0; i < stepsCount; i += 1) {
        const u = i / (stepsCount - 1);
        const dist = 14 + u * 176; // 14 mm -> 190 mm
        const az = ((12 - u * 24) * Math.PI) / 180;
        const el = ((16 - u * 2) * Math.PI) / 180;
        camera.position.set(
          rimTarget.x + dist * Math.cos(el) * Math.sin(az),
          rimTarget.y + dist * Math.sin(el),
          rimTarget.z + dist * Math.cos(el) * Math.cos(az),
        );
        camera.lookAt(rimTarget);
        renderView(camera);

        let sumLum = 0;
        let count = 0;
        for (let x = 27.0; x <= 30.0; x += 0.75) {
          for (let z = 16.0; z <= 19.0; z += 0.75) {
            const sp = projectToPx(camera, x, bowlSurfaceZ(x, z), z);
            if (!sp.inView) continue;
            sumLum += lumAtPx(sp.x, sp.y);
            count += 1;
          }
        }
        const minCellsPerPx = (radPerPx * dist) / cellSize;
        const maxCellsPerPx = minCellsPerPx / Math.sin(el);
        orbitFrames.push({
          meanLum: count > 0 ? sumLum / count : 0,
          sampleCount: count,
          minCellsPerPx,
          maxCellsPerPx,
        });
      }

      let maxOrbitJump = 0;
      for (let i = 1; i < orbitFrames.length; i += 1) {
        const jump = Math.abs(orbitFrames[i].meanLum - orbitFrames[i - 1].meanLum);
        if (jump > maxOrbitJump) maxOrbitJump = jump;
      }

      // Shallow flat-cutter circular pocket (depth 0.18 < 0.5*cellSize so
      // edgeIsStep is false): uncut border cells must stay flat stock top
      // without jagged grid-normal smear from the sloped-rim fallback.
      const flatGrid = {
        originX: 0,
        originY: 0,
        cellSize,
        cols: 48,
        rows: 48,
        stockBottomZ,
        stockTopZ,
        topZ: new Float32Array(48 * 48).fill(stockTopZ),
        edgeCrossings: new Uint8Array(48 * 48 * 4),
        winners: new Uint32Array(48 * 48).fill(0xffffffff),
        moveTable: createMoveTable(),
      };
      const flatMoves = [];
      const fcx = 12, fcy = 12;
      for (let r = 0; r <= 4; r += 1.0) {
        if (r === 0) {
          flatMoves.push({ kind: 'cut', from: { x: fcx, y: fcy, z: stockTopZ - 0.18 }, to: { x: fcx, y: fcy, z: stockTopZ - 0.18 } });
        } else {
          for (let s = 0; s < 48; s += 1) {
            const a0 = (s / 48) * Math.PI * 2;
            const a1 = ((s + 1) / 48) * Math.PI * 2;
            flatMoves.push({
              kind: 'cut',
              from: { x: fcx + r * Math.cos(a0), y: fcy + r * Math.sin(a0), z: stockTopZ - 0.18 },
              to: { x: fcx + r * Math.cos(a1), y: fcy + r * Math.sin(a1), z: stockTopZ - 0.18 },
            });
          }
        }
      }
      replayItemsIntoGrid(flatGrid, [{
        operationId: 'op-flat-shallow-1492',
        operationName: 'Flat shallow pocket',
        toolRef: 'flat-4mm',
        toolType: 'flat_endmill',
        toolRadius: 2,
        vBitAngle: null,
        toolpath: {
          operationId: 'op-flat-shallow-1492',
          moves: flatMoves,
          bounds: { minX: 6, minY: 6, minZ: stockTopZ - 0.18, maxX: 18, maxY: 18, maxZ: stockTopZ },
          warnings: [],
        },
      }]);
      const builtFlat = buildSimulationStockScene(flatGrid, color);
      const flatScene = new THREE.Scene();
      flatScene.background = new THREE.Color(0x000000);
      flatScene.add(builtFlat.group);
      builtFlat.outline?.update(renderer);
      builtFlat.winners?.update(renderer);
      const flatCam = new THREE.PerspectiveCamera(fovDeg, WIDTH / HEIGHT, 0.1, 1000);
      const flatTarget = new THREE.Vector3(16, stockTopZ, 12);
      flatCam.position.set(16, stockTopZ + 12 * Math.sin((35 * Math.PI) / 180), 12 + 12 * Math.cos((35 * Math.PI) / 180));
      flatCam.lookAt(flatTarget);
      flatCam.updateProjectionMatrix();
      flatCam.updateMatrixWorld();
      renderer.setRenderTarget(target);
      renderer.render(flatScene, flatCam);
      renderer.readRenderTargetPixels(target, 0, 0, WIDTH, HEIGHT, pixels);
      const flatRefSp = projectToPx(flatCam, 20.5, stockTopZ, 12.0);
      const flatBorderRefLum = lumAtPx(flatRefSp.x, flatRefSp.y);
      let flatBorderMaxDev = 0;
      let flatBorderChecked = 0;
      for (let row = 1; row < 47; row += 1) {
        for (let col = 1; col < 47; col += 1) {
          const idx = row * 48 + col;
          if (flatGrid.winners[idx] !== 0xffffffff) continue;
          const touchesCut =
            flatGrid.winners[idx + 1] !== 0xffffffff ||
            flatGrid.winners[idx - 1] !== 0xffffffff ||
            flatGrid.winners[idx + 48] !== 0xffffffff ||
            flatGrid.winners[idx - 48] !== 0xffffffff;
          if (!touchesCut) continue;
          const sp = projectToPx(flatCam, (col + 0.5) * cellSize, stockTopZ, (row + 0.5) * cellSize);
          if (!sp.inView) continue;
          flatBorderChecked += 1;
          flatBorderMaxDev = Math.max(flatBorderMaxDev, Math.abs(lumAtPx(sp.x, sp.y) - flatBorderRefLum));
        }
      }
      builtFlat.group.traverse((object) => {
        if (object.isMesh) {
          object.geometry.dispose();
          object.material.dispose();
        }
      });
      builtFlat.outline?.dispose();
      builtFlat.winners?.dispose();
      builtFlat.heightfieldTexture.dispose();

      result = {
        hasWinners: built.winners !== null,
        flatSampleCount: flatSamples.length,
        flatStockLum,
        sunlitSampleCount: sunlitSamples.length,
        sunlitMeanLum,
        partialRimCount: partialRimLums.length,
        minPartialRimLum,
        blotchCount,
        orbitFrames,
        maxOrbitJump,
        flatBorderChecked,
        flatBorderMaxDev,
      };
    } finally {
      built.group.traverse((object) => {
        if (object.isMesh) {
          object.geometry.dispose();
          object.material.dispose();
        }
      });
      built.outline?.dispose();
      built.winners?.dispose();
      built.heightfieldTexture.dispose();
      target.dispose();
      renderer.dispose();
    }
    document.body.dataset.winnerGrazing1492 = JSON.stringify(result);
  ` })

  await expect(app.page.locator('body')).toHaveAttribute('data-winner-grazing1492', /orbitFrames/)
  const result = JSON.parse(await app.page.locator('body').getAttribute('data-winner-grazing1492') ?? '{}') as {
    hasWinners: boolean
    flatSampleCount: number
    flatStockLum: number
    sunlitSampleCount: number
    sunlitMeanLum: number
    partialRimCount: number
    minPartialRimLum: number
    blotchCount: number
    orbitFrames: Array<{ meanLum: number; sampleCount: number; minCellsPerPx: number; maxCellsPerPx: number }>
    maxOrbitJump: number
    flatBorderChecked: number
    flatBorderMaxDev: number
  }

  expect(result.hasWinners).toBe(true)
  expect(result.flatSampleCount).toBe(5)
  expect(result.sunlitSampleCount).toBeGreaterThan(80)
  expect(result.partialRimCount).toBeGreaterThan(10)
  // Key-lit curved bowl flank and partial-winner rim cells stay clearly brighter
  // than flat stock top with zero flat (0, 1, 0) normal fallback blotches.
  expect(result.sunlitMeanLum).toBeGreaterThan(result.flatStockLum + 20)
  expect(result.minPartialRimLum).toBeGreaterThan(result.flatStockLum + 6)
  expect(result.blotchCount).toBe(0)

  // Uncut stock bordering a shallow flat-cutter pocket stays uniform flat top
  // (no jagged grid-normal smear).
  expect(result.flatBorderChecked).toBeGreaterThan(10)
  expect(result.flatBorderMaxDev).toBeLessThan(2)

  // Trajectory spans from close-up winner shading (< 0.25 cells/px, below the
  // 0.30..0.50 blend band) through full zoomed-out grid shading (> 2.5 cells/px)
  // with smooth, pop-free luminance transitions.
  expect(result.orbitFrames).toHaveLength(14)
  expect(result.orbitFrames[0].maxCellsPerPx).toBeLessThan(0.25)
  expect(result.orbitFrames[result.orbitFrames.length - 1].maxCellsPerPx).toBeGreaterThan(2.5)
  for (const frame of result.orbitFrames) {
    expect(frame.sampleCount).toBeGreaterThanOrEqual(16)
  }
  expect(result.maxOrbitJump).toBeLessThan(10)
})
