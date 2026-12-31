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

import type { appShellEn } from '../en/appShell'

/**
 * Simplified Chinese app-shell chrome translations. Typed as a complete record
 * of the English appShell module's keys, so adding an English key without its
 * Chinese translation is a compile error — extraction and translation land
 * together. Terminology follows `src/i18n/GLOSSARY.md`; zh has no grammatical
 * plural, so `.one`/`.other` variants intentionally share one string.
 */
export const appShellZhCN: Record<keyof typeof appShellEn, string> = {
  'appShell.toolpath.renderer': '2D 渲染器',
  'appShell.toolpath.gpuSuggestionTitle': '试用 GPU，让导航更流畅',
  'appShell.toolpath.gpuSuggestionBody': 'Canvas 绘制刀路耗时较长。GPU 渲染可能让平移和缩放更流畅。',
  'appShell.toolpath.gpuSuggestionEnable': '启用 GPU',
  'appShell.toolpath.gpuSuggestionDismiss': '暂不启用',
  'appShell.toolpath.rendererCanvas': 'Canvas',
  'appShell.toolpath.rendererGpu': 'GPU',
  'appShell.toolpath.rendererLoading': '正在启动 GPU…',
  'appShell.toolpath.rendererFallback': 'GPU 不可用；正在使用 Canvas。',
  'appShell.toolpath.rendererRetry': '重试 GPU',
  // ── Workspace tabs ──
  'appShell.workspace.sketch': '草图',
  'appShell.workspace.3d': '3D 视图',
  'appShell.workspace.simulation': '仿真',
  'appShell.workspace.tabList': '工作区视图',

  // ── Right sidebar ──
  'appShell.sidebar.operations': '加工操作',
  'appShell.sidebar.tools': '刀具',
  'appShell.sidebar.tabList': '右侧栏',
  'appShell.sidebar.openOperations': '打开加工操作面板',
  'appShell.sidebar.closeOperations': '关闭加工操作面板',

  // ── Panels ──
  'appShell.panel.projectTree': '项目树',
  'appShell.panel.properties': '属性',
  'appShell.panel.expandProperties': '展开属性面板',
  'appShell.panel.closeProject': '关闭项目面板',
  'appShell.panel.cam': 'CAM 面板',
  'appShell.panel.showProject': '显示项目面板',
  'appShell.panel.hideProject': '隐藏项目面板',
  'appShell.panel.showCam': '显示 CAM 面板',
  'appShell.panel.hideCam': '隐藏 CAM 面板',
  'appShell.panel.close': '关闭',
  'appShell.panel.scrollToTop': '滚动到顶部',
  'appShell.panel.scrollToBottom': '滚动到底部',

  // ── Drawer (tablet) ──
  'appShell.drawer.tools': '工具',
  'appShell.drawer.creationTools': '创建工具',

  // ── Status bar — stock dimensions ──
  'appShell.status.stockDim': '毛坯：{width} × {height} × {thickness} {units}',
  'appShell.status.stockDimRound': '毛坯：Ø{diameter} × {length} {units}',
  'appShell.status.stockDimSquare': '毛坯：▢{side} × {length} {units}',
  'appShell.status.editStockDimensions': '编辑毛坯尺寸',
  'appShell.status.changeUnits': '将项目单位从 {from} 更改为 {to}',

  // ── Status bar — expand/collapse ──
  'appShell.status.expand': '展开状态栏',
  'appShell.status.collapse': '收起状态栏',

  // ── Status bar — visibility section label ──
  'appShell.status.viewVisibility': '视图可见性',

  // ── Status bar — feature labels ──
  'appShell.status.featureLabels': '特征标签',
  'appShell.status.showFeatureLabels': '显示特征标签',
  'appShell.status.hideFeatureLabels': '隐藏特征标签',

  // ── Status bar — grid ──
  'appShell.status.grid': '网格',
  'appShell.status.showGrid': '显示网格',
  'appShell.status.hideGrid': '隐藏网格',

  // ── Status bar — stock ──
  'appShell.status.stock': '毛坯',
  'appShell.status.showStock': '显示毛坯',
  'appShell.status.hideStock': '隐藏毛坯',

  // ── Status bar — backdrop ──
  'appShell.status.backdrop': '背景图',
  'appShell.status.noBackdrop': '未加载背景图',
  'appShell.status.showBackdrop': '显示背景图',
  'appShell.status.hideBackdrop': '隐藏背景图',

  // ── Status bar — origin ──
  'appShell.status.origin': '原点',
  'appShell.status.showOrigin': '显示原点',
  'appShell.status.hideOrigin': '隐藏原点',

  // ── Status bar — regions ──
  'appShell.status.regions': '区域',
  'appShell.status.noRegions': '项目中没有区域',
  'appShell.status.showRegions': '显示区域',
  'appShell.status.hideRegions': '隐藏区域',

  // ── Status bar — construction ──
  'appShell.status.construction': '构造线',
  'appShell.status.noConstruction': '项目中没有构造几何',
  'appShell.status.showConstruction': '显示构造几何',
  'appShell.status.hideConstruction': '隐藏构造几何',

  // ── Status bar — tabs ──
  'appShell.status.tabs': '连接桥',
  'appShell.status.noTabs': '项目中没有连接桥',
  'appShell.status.showTabs': '显示连接桥',
  'appShell.status.hideTabs': '隐藏连接桥',

  // ── Status bar — clamps ──
  'appShell.status.clamps': '夹具',
  'appShell.status.noClamps': '项目中没有夹具',
  'appShell.status.showClamps': '显示夹具',
  'appShell.status.hideClamps': '隐藏夹具',

  // ── Status bar — about ──
  // 生成状态与执行后端（issue #675）。
  'appShell.generation.ready': '刀具路径已是最新',
  'appShell.generation.working': '正在生成（{count}）',
  'appShell.generation.paused': '生成已暂停',
  'appShell.generation.failed': '生成失败',
  'appShell.generation.workerFallback': '后台线程不可用，改用主线程。',
  'appShell.generation.stop': '停止',
  'appShell.generation.stopUnavailable': '“停止”无法中断已在主线程上运行的操作。',
  'appShell.generation.resume': '继续',
  'appShell.generation.retry': '重试',
  'appShell.generation.backend': '计算',
  'appShell.generation.menuAria': '刀具路径生成设置',
  'appShell.generation.display': '显示',
  'appShell.status.about': '关于 PureCutCNC',
  'appShell.status.shellMode': 'Shell 模式（仅开发环境）',

  // ── Tablet ──
  'appShell.tablet.rotatePrompt': '请将设备旋转至横屏模式',

  // ── Empty states ──
  'appShell.empty.camPanel': 'CAM 加工操作和刀路计划在阶段 4 中实现。',

  // ── Toolpath visibility ──
  'appShell.toolpath.show': '显示',
  'appShell.toolpath.cuts': '切削',
  'appShell.toolpath.leadIns': '导入',
  'appShell.toolpath.rapids': '快速移动',
  'appShell.toolpath.plunges': '下刀',
  'appShell.toolpath.retractions': '抬刀',
  'appShell.toolpath.directions': '方向',
  'appShell.toolpath.feedColours': '进给颜色',
  'appShell.toolpath.feedLegend': '进给百分比',
  'appShell.toolpath.level': '刀路层级',
  'appShell.toolpath.levelAll': '全部',

  // ── ToolRail ──
  'appShell.toolRail.expandToolbar': '展开工具栏',
  'appShell.toolRail.collapseToolbar': '收起工具栏',
  'appShell.toolRail.collapse': '收起',
  'appShell.toolRail.shapes': '形状',
  'appShell.toolRail.align': '对齐',
  'appShell.toolRail.distribute': '分布',
  'appShell.toolRail.copy': '复制',
  'appShell.toolRail.move': '移动',
  'appShell.toolRail.delete': '删除',
  'appShell.toolRail.resize': '缩放',
  'appShell.toolRail.rotate': '旋转',
  'appShell.toolRail.mirror': '镜像',
  'appShell.toolRail.offset': '偏移',
  'appShell.toolRail.constraint': '约束',
  'appShell.toolRail.join': '合并',
  'appShell.toolRail.cut': '切割',
  'appShell.toolRail.addPoint': '添加点',
  'appShell.toolRail.deletePoint': '删除点',
  'appShell.toolRail.deleteSegment': '删除线段',
  'appShell.toolRail.disconnect': '断开连接',
  'appShell.toolRail.fillet': '圆角',
  'appShell.toolRail.trim': '修剪',
  'appShell.toolRail.extend': '延伸',

  // ── Workspace face control (issues #945, #1112) ──
  'appShell.face.label': '加工面',
  'appShell.face.top': '顶面',
  'appShell.face.bottom': '底面',
  'appShell.face.around': '环绕',
  'appShell.face.switchToTop': '在顶面上工作',
  'appShell.face.switchToBottom': '在底面上工作',
  'appShell.face.busy': '请先完成当前编辑，再切换加工面',
  'appShell.face.current': '当前加工面：{face}',
  'appShell.face.flippedShort': '绕 {axis} 翻转',
  'appShell.face.otherSide': '另一面',
  'appShell.face.showOtherSide': '以虚影显示另一面',
  'appShell.face.hideOtherSide': '隐藏另一面',
  'appShell.face.showOtherSideItem': '显示另一面',
}
