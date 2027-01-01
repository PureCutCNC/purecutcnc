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
 * The modules Playwright specs may load in the page (#1357), including the
 * browser probes under `e2e/`. A spec calls
 * `window.__pcImport('/src/…')` rather than `import('/src/…')`: the dev server
 * serves any source file by path, the `vite build --mode e2e` bundle cannot.
 * Each entry is a dynamic import of the module the app itself uses, so a spec
 * reaches the same store and state instances as the app.
 *
 * `main.tsx` loads this file only behind `__PC_TEST_SEAM__`, so release builds
 * never contain it. `src/e2eSeamModules.test.ts` fails when a spec
 * names a module that is missing here.
 */

export const E2E_SEAM_MODULES: Record<string, () => Promise<unknown>> = {
  three: () => import('three'),
  '/e2e/setupSimulationProbe.ts': () => import('../e2e/setupSimulationProbe'),
  '/src/app/simulationCompute.ts': () => import('./app/simulationCompute'),
  '/src/app/simulationSetup.ts': () => import('./app/simulationSetup'),
  '/src/app/useSimulationModel.ts': () => import('./app/useSimulationModel'),
  '/src/cannedShapes/index.ts': () => import('./cannedShapes'),
  '/src/cannedShapes/registry.ts': () => import('./cannedShapes/registry'),
  '/src/components/canvas/aroundSheet.ts': () => import('./components/canvas/aroundSheet'),
  '/src/components/canvas/canvasPalette.ts': () => import('./components/canvas/canvasPalette'),
  '/src/components/canvas/gpuToolpathRenderer.ts': () => import('./components/canvas/gpuToolpathRenderer'),
  '/src/components/canvas/operationSnapshot.ts': () => import('./components/canvas/operationSnapshot'),
  '/src/components/canvas/previewPrimitives.ts': () => import('./components/canvas/previewPrimitives'),
  '/src/components/canvas/viewTransform.ts': () => import('./components/canvas/viewTransform'),
  '/src/components/plasmaKerfPreview.ts': () => import('./components/plasmaKerfPreview'),
  '/src/components/viewport3d/toolpathOverlay.ts': () => import('./components/viewport3d/toolpathOverlay'),
  '/src/engine/importedMesh.ts': () => import('./engine/importedMesh'),
  '/src/engine/rotaryFrame.ts': () => import('./engine/rotaryFrame'),
  '/src/engine/simulation/gpuMesh.ts': () => import('./engine/simulation/gpuMesh'),
  '/src/engine/simulation/heightfieldShader.ts': () => import('./engine/simulation/heightfieldShader'),
  '/src/engine/simulation/instancedBoundary.ts': () => import('./engine/simulation/instancedBoundary'),
  '/src/engine/simulation/moveTable.ts': () => import('./engine/simulation/moveTable'),
  '/src/engine/simulation/replay.ts': () => import('./engine/simulation/replay'),
  '/src/engine/simulation/sharpStock.ts': () => import('./engine/simulation/sharpStock'),
  '/src/engine/simulation/sharpWindow.ts': () => import('./engine/simulation/sharpWindow'),
  '/src/engine/simulation/simulationScene.ts': () => import('./engine/simulation/simulationScene'),
  '/src/engine/simulation/winnerShading.ts': () => import('./engine/simulation/winnerShading'),
  '/src/engine/toolpaths/generateOperation.ts': () => import('./engine/toolpaths/generateOperation'),
  '/src/engine/toolpaths/geometry.ts': () => import('./engine/toolpaths/geometry'),
  '/src/engine/toolpaths/warningCodes.ts': () => import('./engine/toolpaths/warningCodes'),
  '/src/platform/index.ts': () => import('./platform'),
  '/src/store/helpers/activeFace.ts': () => import('./store/helpers/activeFace'),
  '/src/store/helpers/resolveFeatures.ts': () => import('./store/helpers/resolveFeatures'),
  '/src/store/helpers/rotaryPatterns.ts': () => import('./store/helpers/rotaryPatterns'),
  '/src/store/helpers/stockShape.ts': () => import('./store/helpers/stockShape'),
  '/src/store/projectStore.ts': () => import('./store/projectStore'),
  '/src/store/textEditRequestStore.ts': () => import('./store/textEditRequestStore'),
  '/src/store/workspaceFace.ts': () => import('./store/workspaceFace'),
  '/src/test/bowlTrayVerificationFixture.ts': () => import('./test/bowlTrayVerificationFixture'),
  '/src/test/flatBottomVerificationFixture.ts': () => import('./test/flatBottomVerificationFixture'),
  '/src/test/pointRoundoverFixture.ts': () => import('./test/pointRoundoverFixture'),
  '/src/text/index.ts': () => import('./text'),
  '/src/types/barStock.ts': () => import('./types/barStock'),
  '/src/types/project.ts': () => import('./types/project'),
}

/**
 * Load a seam module by the path a spec names. The extension may be left off,
 * as the dev server allowed.
 */
export function loadE2eSeamModule(path: string): Promise<unknown> {
  for (const key of [path, `${path}.ts`, `${path}.tsx`, `${path}/index.ts`]) {
    const load = E2E_SEAM_MODULES[key]
    if (load) return load()
  }
  return Promise.reject(new Error(`__pcImport: ${path} is not in src/e2eSeamModules.ts`))
}
