import { BodyPlayer, type ActionId, type BodyExpression } from '@livliv-dev/player/body'
import { VrmBody } from './vrm'
import { inspectVrmBuffer, type ExprMeta } from './vrm-inspect'

interface StoredModelMeta {
  id: string
  name: string
  size: number
  addedAt: number
}

interface ViewState {
  zoom: number
  x: number
  y: number
  rotX: number
  rotY: number
  rotZ: number
}

interface VisualState {
  light: number
  ambient: number
  sharpness: 'auto' | 1 | 2
  fps: 25 | 30 | 60
  blinkCloseAt: number
  camFollow: number
  breathStrength: number
  tuneMouth: number
  tuneBlink: number
  lookX: number
  lookY: number
}

interface AppConfig {
  lastModel: string
  bg: string
  models: Record<string, Partial<ViewState>>
  favExprs: Record<string, string[]>
  visual: VisualState
  calib?: string | null
}

// 精確對應 @livliv-dev/player 內建動作時長（ms），播放中鎖定所有動作按鈕避免互相打架
// 統一風格 24x24 極簡粗線 SVG 圖示（每顆最多 2~3 筆，20px 下清晰易認）
const ICONS = {
  chevronLeft: '<svg viewBox="0 0 24 24"><path d="M15 6l-6 6 6 6"/></svg>',
  pin: '<svg viewBox="0 0 24 24"><path d="M12 17v5M9 10.8V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v5.8l2 2.2v1.5H7V13l2-2.2z"/></svg>',
  mic: '<svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3M8 21h8"/></svg>',
  cam: '<svg viewBox="0 0 24 24"><rect x="3" y="6" width="13" height="12" rx="2"/><path d="M16 10l5-3v10l-5-3z"/></svg>',
  away: '<svg viewBox="0 0 24 24"><path d="M20 14.5A8 8 0 0 1 9.5 4a7 7 0 1 0 10.5 10.5z"/></svg>',
  nod: '<svg viewBox="0 0 24 24"><path d="M5 13l4.5 4.5L19 7.5"/></svg>',
  shake: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  hop: '<svg viewBox="0 0 24 24"><path d="M6 17l6-5 6 5M6 11l6-5 6 5"/></svg>',
}

interface DesktopApi {
  set_topmost(on: boolean): Promise<boolean>
  open_models_dir(): Promise<void>
  open_snapshots_dir(): Promise<void>
  open_config_dir(): Promise<void>
}
function getDesktopApi(): DesktopApi | null {
  const w = window as unknown as { pywebview?: { api?: DesktopApi } }
  return w.pywebview?.api ?? null
}

const ACTIONS: { id: ActionId; label: string; iconSvg: string; durMs: number }[] = [
  { id: 'nod', label: '點頭', iconSvg: ICONS.nod, durMs: 950 },
  { id: 'shake', label: '搖頭', iconSvg: ICONS.shake, durMs: 1050 },
  { id: 'hop', label: '輕跳', iconSvg: ICONS.hop, durMs: 650 },
]

const BG_MAP: Record<string, string> = {
  dark: '#20222b',
  green: '#00ff00',
  blue: '#0000ff',
  magenta: '#ff00ff',
  transparent: 'transparent',
}
const CALIB_ID = 'lite-player-cam'
const DEFAULT_VIEW: ViewState = { zoom: 1, x: 0, y: 0, rotX: 0, rotY: 0, rotZ: 0 }
const DEFAULT_VISUAL: VisualState = {
  light: 3.14, ambient: 0.6, sharpness: 'auto', fps: 30,
  blinkCloseAt: 0.5, camFollow: 0.7, breathStrength: 1,
  tuneMouth: 1, tuneBlink: 1,
  lookX: 0, lookY: 0,
}

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v))
const nativeDpr = () => clamp(Math.round((window.devicePixelRatio || 1) * 100) / 100, 1, 2)

function normalizeConfig(c: unknown): AppConfig {
  if (c && typeof c === 'object') {
    const obj = c as Partial<AppConfig>
    return {
      lastModel: obj.lastModel || '',
      bg: obj.bg || '',
      models: obj.models || {},
      favExprs: obj.favExprs || {},
      visual: { ...DEFAULT_VISUAL, ...(obj.visual || {}) },
      calib: obj.calib ?? null,
    }
  }
  return { lastModel: '', bg: '', models: {}, favExprs: {}, visual: { ...DEFAULT_VISUAL }, calib: null }
}

let config: AppConfig = normalizeConfig(null)
let saveTimer: number | undefined
function flushConfig() {
  config.calib = localStorage.getItem(`lm_calib:${CALIB_ID}`)
  void fetch('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
    keepalive: true,
  }).catch(() => {})
}
function writeConfig() {
  window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(flushConfig, 150)
}
window.addEventListener('beforeunload', () => {
  if (saveTimer !== undefined) {
    window.clearTimeout(saveTimer)
    saveTimer = undefined
    config.calib = localStorage.getItem(`lm_calib:${CALIB_ID}`)
    navigator.sendBeacon('/api/config', new Blob([JSON.stringify(config)], { type: 'application/json' }))
  }
})

const stageWrap = document.getElementById('stageWrap') as HTMLDivElement
const cv = document.getElementById('cv') as HTMLCanvasElement
const fullDrawer = document.getElementById('fullDrawer') as HTMLElement
const railView = document.getElementById('railView') as HTMLDivElement
const railExprList = document.getElementById('railExprList') as HTMLDivElement
const railExprUp = document.getElementById('railExprUp') as HTMLButtonElement
const railExprDown = document.getElementById('railExprDown') as HTMLButtonElement
const collapseBtn = document.getElementById('collapseBtn') as HTMLButtonElement
const modelPicker = document.getElementById('modelPicker') as HTMLDivElement
const modelTrigger = document.getElementById('modelTrigger') as HTMLButtonElement
const modelTriggerLabel = document.getElementById('modelTriggerLabel') as HTMLSpanElement
const modelMenu = document.getElementById('modelMenu') as HTMLDivElement
const importVrmBtn = document.getElementById('importVrmBtn') as HTMLButtonElement
const sideTabs = document.getElementById('sideTabs') as HTMLDivElement
const sideBody = document.getElementById('sideBody') as HTMLDivElement
const emptyState = document.getElementById('emptyState') as HTMLDivElement
const emptyPickBtn = document.getElementById('emptyPickBtn') as HTMLButtonElement
const dropOverlay = document.getElementById('dropOverlay') as HTMLDivElement
const toast = document.getElementById('toast') as HTMLDivElement
const errBox = document.getElementById('err') as HTMLDivElement
const tipPop = document.getElementById('tipPop') as HTMLDivElement
const vrmFileInput = document.getElementById('vrmFileInput') as HTMLInputElement
const importConfigInput = document.getElementById('importConfigInput') as HTMLInputElement

function showTip(anchor: HTMLElement, text: string) {
  tipPop.textContent = text
  tipPop.style.display = 'block'
  const r = anchor.getBoundingClientRect()
  const dr = fullDrawer.getBoundingClientRect()
  const pad = 12
  tipPop.style.maxWidth = `${Math.max(160, Math.round(dr.width - pad * 2))}px`
  const tw = tipPop.offsetWidth
  const th = tipPop.offsetHeight
  // 嚴格限縮在側邊選單面板範圍內，不突出到左側角色畫面，也不被截斷
  let top = r.top - th - 10
  if (top < dr.top + pad) top = r.bottom + 10
  top = clamp(top, dr.top + pad, dr.bottom - th - pad)
  const left = clamp(r.left + r.width / 2 - tw / 2, dr.left + pad, dr.right - tw - pad)
  tipPop.style.left = `${Math.round(left)}px`
  tipPop.style.top = `${Math.round(top)}px`
}
function hideTip() { tipPop.style.display = 'none' }
sideBody.addEventListener('scroll', hideTip, { passive: true })

collapseBtn.onclick = () => fullDrawer.classList.remove('open')

let toastTimer: number | undefined
const showToast = (msg: string, ms = 1800) => {
  toast.textContent = msg
  toast.style.display = 'block'
  window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => { toast.style.display = 'none' }, ms)
}
const showErr = (msg: unknown) => {
  errBox.textContent = String(msg)
  errBox.style.display = 'block'
  console.error('[lite-player]', msg)
}
const clearErr = () => { errBox.style.display = 'none'; errBox.textContent = '' }

let currentBg = config.bg || 'dark'
const bgBtns: Record<string, HTMLButtonElement> = {}
function setBg(name: string, save = false) {
  currentBg = name
  stageWrap.style.background = BG_MAP[name] ?? 'transparent'
  if (save) { config.bg = name; writeConfig() }
  for (const [k, b] of Object.entries(bgBtns)) b.setAttribute('aria-pressed', String(k === name))
}

const vrmBody = new VrmBody()
const vis: VisualState = { ...DEFAULT_VISUAL, ...config.visual }
const player = new BodyPlayer(cv, vrmBody, {
  maxPixelRatio: 1,
  maxFrameRate: vis.fps,
  followPointer: false,
})

let awayOn = false
let topMostOn = false
let actionBusy = false
let btnPin: HTMLButtonElement | null = null
let actionTimer: number | undefined
let currentModelId = ''
let currentModelName = '未載入'
let storedModels: StoredModelMeta[] = []
const cur: ViewState = { ...DEFAULT_VIEW }

let mic: { stop(): void } | null = null
let cam: { stop(): void; calibrate(): void } | null = null
let micBusy = false
let camBusy = false
let faceModelPreloaded = false
let followRestartTimer: number | undefined
let voiceModPromise: Promise<typeof import('@livliv-dev/player/voice')> | null = null
let trackingModPromise: Promise<typeof import('@livliv-dev/player/tracking')> | null = null
const getVoiceMod = () => (voiceModPromise ??= import('@livliv-dev/player/voice'))
const getTrackingMod = () => (trackingModPromise ??= import('@livliv-dev/player/tracking'))
function warmFaceModel() {
  if (faceModelPreloaded) return
  faceModelPreloaded = true
  void getTrackingMod().then((m) => m.preloadFaceModel()).catch(() => { faceModelPreloaded = false })
}
const micBtns: HTMLButtonElement[] = []
const camQuickBtns: HTMLButtonElement[] = []
const awayBtns: HTMLButtonElement[] = []
let btnCalib: HTMLButtonElement | null = null
let exprBox: HTMLDivElement | null = null
let modelListBox: HTMLDivElement | null = null
const actionBtnGroups: { id: ActionId; btn: HTMLButtonElement }[] = []

type SliderCtrl = { range: HTMLInputElement; num: HTMLInputElement; decimals: number }
type VisSliderKey =
  | 'light' | 'ambient' | 'blinkCloseAt' | 'camFollow' | 'breathStrength'
  | 'tuneMouth' | 'tuneBlink'
  | 'lookX' | 'lookY'

const controls: Partial<Record<keyof ViewState, SliderCtrl>> = {}
const visControls: Partial<Record<VisSliderKey, SliderCtrl>> = {}
const sharpBtns: Record<string, HTMLButtonElement> = {}
const fpsBtns: Record<string, HTMLButtonElement> = {}

let lastLoadedExprs: BodyExpression[] = []
let lastExprMeta: ExprMeta | null = null
let exprEditMode = false
let exprSearch = ''
let activeExprId: string | null = null
let resetFavStage: 'idle' | 'wait' | 'armed' = 'idle'
let resetFavSec = 0
let resetFavTimer: number | undefined
const RESET_COOLDOWN_MS = 1000
const RESET_CONFIRM_SEC = 5
const CORE_EXPR_IDS = new Set(['smile', 'happy', 'angry', 'sad', 'relaxed', 'surprised'])

function clearResetFavGuard() {
  window.clearTimeout(resetFavTimer)
  window.clearInterval(resetFavTimer)
  resetFavTimer = undefined
  resetFavStage = 'idle'
  resetFavSec = 0
}

function syncControls() {
  for (const [k, c] of Object.entries(controls) as [keyof ViewState, SliderCtrl][]) {
    const v = cur[k]
    c.range.value = String(v)
    c.num.value = c.decimals ? v.toFixed(c.decimals) : String(Math.round(v))
  }
}

function applyState(next: Partial<ViewState>, save = true) {
  cur.zoom = clamp(Number(next.zoom ?? cur.zoom), 0.2, 2.5)
  cur.x = clamp(Number(next.x ?? cur.x), -1.5, 1.5)
  cur.y = clamp(Number(next.y ?? cur.y), -1.5, 1.5)
  cur.rotX = clamp(Number(next.rotX ?? cur.rotX), -90, 90)
  cur.rotY = clamp(Number(next.rotY ?? cur.rotY), -180, 180)
  cur.rotZ = clamp(Number(next.rotZ ?? cur.rotZ), -180, 180)

  player.view.zoom = cur.zoom
  player.view.x = cur.x
  player.view.y = cur.y
  vrmBody.rotationX = cur.rotX
  vrmBody.rotationY = cur.rotY
  vrmBody.rotationZ = cur.rotZ
  syncControls()

  if (save && currentModelId) {
    config.models[currentModelId] = { ...cur }
    writeConfig()
  }
}

function restoreModelState(id: string) {
  const saved = config.models[id]
  applyState(saved ? { ...DEFAULT_VIEW, ...saved } : { ...DEFAULT_VIEW }, false)
}

function syncVisualControls() {
  for (const [k, c] of Object.entries(visControls) as [VisSliderKey, SliderCtrl][]) {
    c.range.value = String(vis[k])
    c.num.value = vis[k].toFixed(c.decimals)
  }
  for (const [k, b] of Object.entries(sharpBtns)) b.setAttribute('aria-pressed', String(String(vis.sharpness) === k))
  for (const [k, b] of Object.entries(fpsBtns)) b.setAttribute('aria-pressed', String(Number(k) === vis.fps))
}

function applyVisual(next: Partial<VisualState> = {}, save = true) {
  const prevFollow = vis.camFollow
  Object.assign(vis, next)
  vis.light = clamp(Number(vis.light), 0, 6)
  vis.ambient = clamp(Number(vis.ambient), 0, 2)
  vis.sharpness = (['auto', 1, 2] as const).includes(vis.sharpness) ? vis.sharpness : 'auto'
  vis.fps = ([25, 30, 60] as const).includes(Number(vis.fps) as 25 | 30 | 60) ? (Number(vis.fps) as 25 | 30 | 60) : 30
  vis.blinkCloseAt = clamp(Number(vis.blinkCloseAt), 0.1, 1)
  vis.camFollow = clamp(Number(vis.camFollow), 0, 2)
  vis.breathStrength = clamp(Number(vis.breathStrength), 0, 2.5)
  vis.tuneMouth = clamp(Number(vis.tuneMouth), 0, 2)
  vis.tuneBlink = clamp(Number(vis.tuneBlink), 0, 2)
  vis.lookX = clamp(Number(vis.lookX), -1, 1)
  vis.lookY = clamp(Number(vis.lookY), -1, 1)

  vrmBody.lightIntensity = vis.light
  vrmBody.ambientIntensity = vis.ambient
  vrmBody.toneMapping = 'none'
  vrmBody.renderScale = vis.sharpness === 'auto' ? nativeDpr() : Number(vis.sharpness)
  vrmBody.blinkCloseAt = vis.blinkCloseAt
  vrmBody.winkSeparate = true
  vrmBody.breathStrength = vis.breathStrength
  player.maxFrameRate = vis.fps > 0 ? vis.fps : Infinity
  player.setTuning({
    mouth: vis.tuneMouth,
    blink: vis.tuneBlink,
  })
  if (Math.abs(vis.lookX) < 0.01 && Math.abs(vis.lookY) < 0.01) player.lookAt(null)
  else player.lookAt(vis.lookX, vis.lookY)

  syncVisualControls()
  if (save) {
    config.visual = { ...vis }
    writeConfig()
  }
  if (cam && Math.abs(prevFollow - vis.camFollow) > 0.001) {
    window.clearTimeout(followRestartTimer)
    followRestartTimer = window.setTimeout(() => {
      if (!cam || camBusy) return
      cam.stop(); cam = null
      void toggleCam(true)
    }, 300)
  }
}

async function toggleMic(forceOn = false) {
  if (micBusy) return
  if (mic && !forceOn) {
    mic.stop(); mic = null
    for (const b of micBtns) { b.setAttribute('aria-pressed', 'false'); b.classList.remove('live-on', 'is-loading') }
    return
  }
  if (mic) return
  micBusy = true
  for (const b of micBtns) b.classList.add('is-loading')
  try {
    const { startLipSync } = await getVoiceMod()
    mic = await startLipSync(player, undefined, { motion: 1 })
    for (const b of micBtns) {
      b.classList.remove('is-loading')
      b.setAttribute('aria-pressed', 'true')
      b.classList.add('live-on')
    }
  } catch (e) {
    for (const b of micBtns) b.classList.remove('is-loading')
    showErr('麥克風啟動失敗：' + ((e as Error)?.message || e))
  } finally {
    micBusy = false
  }
}

async function toggleCam(forceOn = false) {
  if (camBusy) return
  if (cam && !forceOn) {
    cam.stop(); cam = null
    for (const b of camQuickBtns) { b.setAttribute('aria-pressed', 'false'); b.classList.remove('live-on', 'is-loading') }
    if (btnCalib) btnCalib.disabled = true
    return
  }
  if (cam) return
  camBusy = true
  for (const b of camQuickBtns) b.classList.add('is-loading')
  try {
    const { startFaceTracking } = await getTrackingMod()
    cam = await startFaceTracking(player, {
      maxFps: 25,
      smoothing: 0.5,
      follow: vis.camFollow,
      remember: CALIB_ID,
    })
    for (const b of camQuickBtns) {
      b.classList.remove('is-loading')
      b.setAttribute('aria-pressed', 'true')
      b.classList.add('live-on')
    }
    if (btnCalib) btnCalib.disabled = false
  } catch (e) {
    for (const b of camQuickBtns) b.classList.remove('is-loading')
    showErr('攝影機臉部追蹤啟動失敗：' + ((e as Error)?.message || e))
  } finally {
    camBusy = false
  }
}

function toggleAway() {
  awayOn = !awayOn
  player.setAway(awayOn)
  for (const b of awayBtns) b.setAttribute('aria-pressed', String(awayOn))
}

function triggerAction(act: { id: ActionId; label: string; durMs: number }) {
  if (actionBusy) return
  actionBusy = true
  for (const item of actionBtnGroups) {
    item.btn.disabled = true
    item.btn.setAttribute('aria-pressed', String(item.id === act.id))
  }
  player.act(act.id)
  window.clearTimeout(actionTimer)
  actionTimer = window.setTimeout(() => {
    actionBusy = false
    for (const item of actionBtnGroups) {
      item.btn.disabled = false
      item.btn.setAttribute('aria-pressed', 'false')
    }
  }, act.durMs)
}

async function takeSnapshot() {
  try {
    const dataUrl = player.snapshot()
    const blob = await (await fetch(dataUrl)).blob()
    const stem = currentModelName || 'lite-player'
    const r = await fetch(`/api/snapshot?name=${encodeURIComponent(stem)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: blob,
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const res = (await r.json()) as { filename: string }
    showToast(`已存至 snapshots\\${res.filename}`, 3200)
  } catch (e) {
    showErr('截圖失敗：' + ((e as Error)?.message || e))
  }
}

function calibrateFront() {
  if (!cam) { showToast('請先開啟攝影機再按校正'); return }
  cam.calibrate()
  writeConfig()
  showToast('已校正為正面（已記住此角度）')
}

async function clearCalibration() {
  // 寫入零偏移校正（calibrated = true），回到原始鏡頭角度且不會在靜止 1 秒後又被自動重校正
  const zeroCalib = JSON.stringify({ x: 0, y: 0, z: 0, bl: 0, br: 0, px: 0, py: 0, pz: 0, at: 0 })
  try { localStorage.setItem(`lm_calib:${CALIB_ID}`, zeroCalib) } catch {}
  config.calib = zeroCalib
  writeConfig()
  if (cam) {
    cam.stop(); cam = null
    await toggleCam(true)
  }
  showToast('已清除鏡頭校正（恢復原始鏡頭角度）')
}

function syncActiveExprUi() {
  for (const b of railExprList.querySelectorAll<HTMLButtonElement>('button[data-expr-id]')) {
    if (b.dataset.exprId === activeExprId) b.setAttribute('aria-pressed', 'true')
    else b.removeAttribute('aria-pressed')
  }
  if (!exprBox || exprEditMode) return
  for (const b of exprBox.querySelectorAll<HTMLButtonElement>('.expr-btn[data-expr-id]')) {
    if (b.dataset.exprId === activeExprId) b.setAttribute('aria-pressed', 'true')
    else b.removeAttribute('aria-pressed')
  }
}

function selectExpr(id: string | null) {
  activeExprId = id
  player.setExpression(id)
  syncActiveExprUi()
}

function autoPickExprIds(exprs: BodyExpression[]): string[] {
  const picked: string[] = []
  for (const x of exprs) if (CORE_EXPR_IDS.has(x.id)) picked.push(x.id)
  if (picked.length) return picked

  const meta = lastExprMeta
  const ranked = [...exprs].sort((a, b) => {
    const da = meta?.dispByName.get(a.id) ?? meta?.dispByName.get(a.label) ?? 0
    const db = meta?.dispByName.get(b.id) ?? meta?.dispByName.get(b.label) ?? 0
    return db - da
  })
  const seenSig = new Set<string>()
  for (const x of ranked) {
    if (picked.length >= 6) break
    const sig = meta?.sigByName.get(x.id) || meta?.sigByName.get(x.label)
    if (sig && seenSig.has(sig)) continue
    if (sig) seenSig.add(sig)
    picked.push(x.id)
  }
  return picked
}

function getFavSet(exprs: BodyExpression[]): Set<string> {
  const saved = config.favExprs[currentModelId]
  return new Set(Array.isArray(saved) ? saved : autoPickExprIds(exprs))
}

function toggleFav(id: string) {
  const favs = getFavSet(lastLoadedExprs)
  if (favs.has(id)) favs.delete(id)
  else favs.add(id)
  config.favExprs[currentModelId] = [...favs]
  writeConfig()
  renderExprBox(true)
}

function syncRailScrollBtns() {
  const canUp = railExprList.scrollTop > 2
  const canDown = railExprList.scrollTop + railExprList.clientHeight < railExprList.scrollHeight - 2
  railExprUp.classList.toggle('show', canUp)
  railExprDown.classList.toggle('show', canDown)
}
railExprUp.onclick = () => railExprList.scrollBy({ top: -90, behavior: 'smooth' })
railExprDown.onclick = () => railExprList.scrollBy({ top: 90, behavior: 'smooth' })
railExprList.addEventListener('scroll', syncRailScrollBtns, { passive: true })
window.addEventListener('resize', syncRailScrollBtns, { passive: true })

function renderRailExprs() {
  const prevScroll = railExprList.scrollTop
  railExprList.innerHTML = ''
  const favs = getFavSet(lastLoadedExprs)
  const favList = lastLoadedExprs.filter((x) => favs.has(x.id))
  for (const x of favList) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'rail-expr-btn'
    b.dataset.exprId = x.id
    const label = x.label || x.id
    b.textContent = label
    b.title = label
    if (activeExprId === x.id) b.setAttribute('aria-pressed', 'true')
    b.onclick = () => selectExpr(activeExprId === x.id ? null : x.id)
    railExprList.append(b)
  }
  railExprList.scrollTop = prevScroll
  window.requestAnimationFrame(syncRailScrollBtns)
}

function renderExprBox(preserveScroll = false) {
  renderRailExprs()
  if (!exprBox) return
  const prevGridScroll = preserveScroll
    ? (exprBox.querySelector<HTMLDivElement>('.expr-grid')?.scrollTop ?? 0)
    : 0
  exprBox.innerHTML = ''
  const all = lastLoadedExprs
  const favs = getFavSet(all)
  const qStr = exprSearch.trim().toLowerCase()
  // 平常模式：常用已常駐在右側直條，展開面板內只顯示「其他表情」不重複；
  // 編輯常用模式：顯示完整清單，常用排在最前面並亮暖黃色
  const source = exprEditMode
    ? [...all.filter((x) => favs.has(x.id)), ...all.filter((x) => !favs.has(x.id))]
    : all.filter((x) => !favs.has(x.id))
  const list = source.filter((x) =>
    !qStr || x.id.toLowerCase().includes(qStr) || (x.label || '').toLowerCase().includes(qStr)
  )

  const card = document.createElement('div')
  card.className = 'card expr-card'

  const head = document.createElement('div')
  head.className = 'expr-head'

  const row1 = document.createElement('div')
  row1.className = 'row-btns equal'

  const bEdit = document.createElement('button')
  bEdit.textContent = exprEditMode ? '完成編輯' : '編輯常用'
  bEdit.setAttribute('aria-pressed', String(exprEditMode))
  bEdit.onclick = () => {
    exprEditMode = !exprEditMode
    clearResetFavGuard()
    renderExprBox()
  }

  const bResetFav = document.createElement('button')
  const paintResetFav = () => {
    if (resetFavStage === 'wait') {
      bResetFav.textContent = '稍候…'
      bResetFav.disabled = true
      bResetFav.removeAttribute('aria-pressed')
    } else if (resetFavStage === 'armed') {
      bResetFav.textContent = `確認 (${resetFavSec})`
      bResetFav.disabled = false
      bResetFav.setAttribute('aria-pressed', 'true')
    } else {
      bResetFav.textContent = '重設常用'
      bResetFav.disabled = false
      bResetFav.removeAttribute('aria-pressed')
    }
  }
  paintResetFav()
  bResetFav.onclick = () => {
    if (!currentModelId) return
    if (resetFavStage === 'idle') {
      // 第 1 下先鎖定 1 秒防手滑連點，之後開放 5 秒確認窗，逾時自動復原
      resetFavStage = 'wait'
      paintResetFav()
      resetFavTimer = window.setTimeout(() => {
        resetFavStage = 'armed'
        resetFavSec = RESET_CONFIRM_SEC
        paintResetFav()
        resetFavTimer = window.setInterval(() => {
          resetFavSec--
          if (resetFavSec <= 0) clearResetFavGuard()
          paintResetFav()
        }, 1000)
      }, RESET_COOLDOWN_MS)
    } else if (resetFavStage === 'armed') {
      clearResetFavGuard()
      delete config.favExprs[currentModelId]
      writeConfig()
      renderExprBox()
    }
  }

  row1.append(bEdit, bResetFav)
  head.append(row1)

  const inp = document.createElement('input')
  inp.type = 'search'
  inp.placeholder = '搜尋表情名稱…'
  inp.value = exprSearch
  inp.oninput = () => {
    exprSearch = inp.value
    renderExprBox()
    ;(exprBox?.querySelector('input[type="search"]') as HTMLInputElement | null)?.focus()
  }
  head.append(inp)
  card.append(head)

  const grid = document.createElement('div')
  grid.className = 'expr-grid'
  for (const x of list) {
    const b = document.createElement('button')
    b.className = 'expr-btn'
    const label = x.label || x.id
    b.textContent = label
    if (exprEditMode) {
      if (favs.has(x.id)) b.classList.add('fav-on')
      b.onclick = () => toggleFav(x.id)
    } else {
      b.dataset.exprId = x.id
      if (activeExprId === x.id) b.setAttribute('aria-pressed', 'true')
      b.onclick = () => selectExpr(activeExprId === x.id ? null : x.id)
    }
    grid.append(b)
  }
  card.append(grid)
  exprBox.append(card)
  if (preserveScroll) grid.scrollTop = prevGridScroll
}

function rebuildExprs(expressions: BodyExpression[], meta: ExprMeta | null) {
  activeExprId = null
  exprEditMode = false
  exprSearch = ''
  clearResetFavGuard()
  lastExprMeta = meta
  lastLoadedExprs = meta
    ? expressions.filter((x) => meta.active.has(x.id) || meta.active.has(x.label))
    : expressions
  renderExprBox()
}

function syncModelUI() {
  modelMenu.innerHTML = ''
  if (!storedModels.length) {
    modelTriggerLabel.textContent = '尚無模型（請匯入 .vrm）'
    modelTrigger.disabled = true
    modelPicker.classList.remove('open')
  } else {
    modelTrigger.disabled = false
    const active = storedModels.find((m) => m.id === currentModelId) ?? storedModels[0]
    modelTriggerLabel.textContent = active.name
    for (const m of storedModels) {
      const b = document.createElement('button')
      b.type = 'button'
      b.textContent = `${m.name} (${(m.size / 1048576).toFixed(1)} MB)`
      b.setAttribute('role', 'option')
      b.setAttribute('aria-selected', String(m.id === currentModelId))
      b.onclick = () => {
        modelPicker.classList.remove('open')
        if (m.id !== currentModelId) void loadModelById(m.id, true)
      }
      modelMenu.append(b)
    }
  }
  if (modelListBox) {
    modelListBox.innerHTML = ''
    if (!storedModels.length) {
      const empty = document.createElement('div')
      empty.style.opacity = '0.65'
      empty.textContent = '目前尚未匯入任何本機模型'
      modelListBox.append(empty)
    } else {
      for (const m of storedModels) {
        const item = document.createElement('div')
        item.className = 'model-item'
        const label = document.createElement('span')
        label.textContent = `${m.name} (${(m.size / 1048576).toFixed(1)} MB)`
        const del = document.createElement('button')
        del.textContent = '刪除'
        del.onclick = async () => {
          const fname = m.id.startsWith('disk:') ? m.id.slice(5) : m.id
          await fetch(`/api/models/delete?name=${encodeURIComponent(fname)}`, { method: 'POST' })
          storedModels = await fetchAllModels()
          if (currentModelId === m.id) {
            currentModelId = ''
            currentModelName = '未載入'
            if (storedModels.length) await loadModelById(storedModels[0].id, true)
            else emptyState.style.display = 'flex'
          }
          syncModelUI()
        }
        item.append(label, del)
        modelListBox.append(item)
      }
    }
  }
  emptyState.style.display = storedModels.length ? 'none' : 'flex'
}

async function fetchAllModels(): Promise<StoredModelMeta[]> {
  try {
    const r = await fetch('/api/models')
    if (r.ok) return (await r.json()) as StoredModelMeta[]
  } catch {}
  return []
}

async function loadModelById(id: string, saveLast = true) {
  clearErr()
  try {
    const fname = id.startsWith('disk:') ? id.slice(5) : id
    const r = await fetch(`/models/${encodeURIComponent(fname)}`)
    if (!r.ok) throw new Error(`無法讀取本機模型 ${fname}`)
    const data = await r.arrayBuffer()
    const name = fname.replace(/\.vrm$/i, '')
    currentModelId = id
    currentModelName = name
    if (saveLast) { config.lastModel = id; writeConfig() }
    const meta = inspectVrmBuffer(data)
    const file = new File([data], `${name}.vrm`, { type: 'application/octet-stream' })
    const info = await player.load(file)
    restoreModelState(id)
    applyVisual(vis, false)
    rebuildExprs(info.expressions || [], meta)
    syncModelUI()
  } catch (e) {
    showErr('模型載入失敗：' + ((e as Error)?.message || e))
    throw e
  }
}

async function handleImportVrm(file: File) {
  if (!/\.vrm$/i.test(file.name)) {
    showToast('請選擇 .vrm 格式的模型檔案')
    return
  }
  try {
    const buf = await file.arrayBuffer()
    const r = await fetch(`/api/models/upload?name=${encodeURIComponent(file.name)}`, {
      method: 'POST',
      body: buf,
      headers: { 'Content-Type': 'application/octet-stream' },
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const saved = (await r.json()) as StoredModelMeta
    storedModels = await fetchAllModels()
    await loadModelById(saved.id, true)
  } catch (e) {
    showErr('匯入 .vrm 失敗：' + ((e as Error)?.message || e))
  }
}

importConfigInput.onchange = async () => {
  const file = importConfigInput.files?.[0]
  importConfigInput.value = ''
  if (!file) return
  try {
    const parsed = JSON.parse(await file.text())
    config = {
      lastModel: parsed.lastModel || '',
      bg: parsed.bg || '',
      models: parsed.models || {},
      favExprs: parsed.favExprs || {},
      visual: { ...DEFAULT_VISUAL, ...(parsed.visual || {}) },
    }
    if (parsed.calib) localStorage.setItem(`lm_calib:${CALIB_ID}`, parsed.calib)
    writeConfig()
    if (config.bg) setBg(config.bg, false)
    applyVisual(config.visual, false)
    if (currentModelId) restoreModelState(currentModelId)
    if (lastLoadedExprs.length) renderExprBox()
  } catch (err) {
    showErr('設定檔格式錯誤：' + ((err as Error)?.message || err))
  }
}

modelTrigger.onclick = (e) => {
  e.stopPropagation()
  if (storedModels.length) modelPicker.classList.toggle('open')
}
window.addEventListener('pointerdown', (e) => {
  if (modelPicker.classList.contains('open') && !modelPicker.contains(e.target as Node)) {
    modelPicker.classList.remove('open')
  }
})
importVrmBtn.onclick = () => vrmFileInput.click()
emptyPickBtn.onclick = () => vrmFileInput.click()
vrmFileInput.onchange = () => {
  const f = vrmFileInput.files?.[0]
  vrmFileInput.value = ''
  if (f) void handleImportVrm(f)
}

let dragDepth = 0
window.addEventListener('dragenter', (e) => {
  e.preventDefault()
  dragDepth++
  dropOverlay.style.display = 'flex'
})
window.addEventListener('dragover', (e) => e.preventDefault())
window.addEventListener('dragleave', () => {
  if (--dragDepth <= 0) { dragDepth = 0; dropOverlay.style.display = 'none' }
})
window.addEventListener('drop', (e) => {
  e.preventDefault()
  dragDepth = 0
  dropOverlay.style.display = 'none'
  const f = e.dataTransfer?.files?.[0]
  if (f) void handleImportVrm(f)
})

cv.addEventListener('click', () => {
  if (fullDrawer.classList.contains('open')) fullDrawer.classList.remove('open')
})

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (modelPicker.classList.contains('open')) { modelPicker.classList.remove('open'); return }
    if (fullDrawer.classList.contains('open')) fullDrawer.classList.remove('open')
  }
})

function addSliderRow<K extends string>(
  parent: HTMLElement,
  store: Partial<Record<K, SliderCtrl>>,
  defaults: Record<K, number>,
  onChange: (patch: Partial<Record<K, number>>) => void,
  key: K,
  label: string,
  min: number,
  max: number,
  step: number,
  decimals: number,
  tip?: string,
) {
  const row = document.createElement('div')
  row.className = 'row'
  const lb = document.createElement('label')
  lb.append(document.createTextNode(label))
  if (tip) {
    const info = document.createElement('span')
    info.className = 'tip-i'
    info.textContent = 'i'
    info.addEventListener('mouseenter', () => showTip(info, tip))
    info.addEventListener('mouseleave', hideTip)
    lb.append(info)
  }
  const range = document.createElement('input')
  range.type = 'range'; range.min = String(min); range.max = String(max); range.step = String(step)
  const num = document.createElement('input')
  num.type = 'number'; num.min = String(min); num.max = String(max); num.step = String(step)
  const rst = document.createElement('button')
  rst.className = 'rst'; rst.textContent = '↺'; rst.title = `恢復「${label}」預設`
  range.oninput = () => onChange({ [key]: Number(range.value) } as Partial<Record<K, number>>)
  num.onchange = () => {
    const v = Number(num.value)
    if (Number.isFinite(v)) onChange({ [key]: v } as Partial<Record<K, number>>)
    else { syncControls(); syncVisualControls() }
  }
  rst.onclick = () => onChange({ [key]: defaults[key] } as Partial<Record<K, number>>)
  row.append(lb, range, num, rst)
  parent.append(row)
  store[key] = { range, num, decimals }
}

function buildDrawer() {
  const mk = (parent: HTMLElement, text: string, fn: () => void) => {
    const b = document.createElement('button')
    b.textContent = text
    b.onclick = fn
    parent.append(b)
    return b
  }

  // === 1. 右側超窄 48px 單色線條 SVG 工具條（只放固定內建項目，表情收在展開面板裡） ===
  const mkSvgBtn = (parent: HTMLElement, svg: string, title: string, fn: () => void) => {
    const b = document.createElement('button')
    b.innerHTML = svg
    b.title = title
    b.setAttribute('aria-label', title)
    b.onclick = fn
    parent.append(b)
    return b
  }
  mkSvgBtn(railView, ICONS.chevronLeft, '展開完整設定面板', () => fullDrawer.classList.add('open'))
  btnPin = mkSvgBtn(railView, ICONS.pin, '視窗置頂', async () => {
    const api = getDesktopApi()
    if (!api) return
    topMostOn = !topMostOn
    await api.set_topmost(topMostOn)
    btnPin?.setAttribute('aria-pressed', String(topMostOn))
  })
  btnPin.setAttribute('aria-pressed', 'false')
  micBtns.push(mkSvgBtn(railView, ICONS.mic, '麥克風', () => void toggleMic()))
  const camQuick = mkSvgBtn(railView, ICONS.cam, '攝影機', () => void toggleCam())
  camQuick.addEventListener('mouseenter', warmFaceModel, { once: true })
  camQuickBtns.push(camQuick)
  const rAway = mkSvgBtn(railView, ICONS.away, '打瞌睡', toggleAway)
  rAway.setAttribute('aria-pressed', 'false')
  awayBtns.push(rAway)

  for (const act of ACTIONS) {
    const b = mkSvgBtn(railView, act.iconSvg, act.label, () => triggerAction(act))
    actionBtnGroups.push({ id: act.id, btn: b })
  }
  const sep2 = document.createElement('div'); sep2.className = 'rail-sep'
  railView.append(sep2)

  // === 2. 展開後的完整四分頁側邊欄（卡片式分區，不重複外側已有按鈕） ===
  const mkCard = (parent: HTMLElement, title?: string) => {
    const c = document.createElement('div')
    c.className = 'card'
    if (title) {
      const t = document.createElement('div')
      t.className = 'card-title'
      t.textContent = title
      c.append(t)
    }
    parent.append(c)
    return c
  }

  const panes: [string, HTMLDivElement][] = [
    ['表情', document.createElement('div')],
    ['鏡頭', document.createElement('div')],
    ['畫面', document.createElement('div')],
    ['設定', document.createElement('div')],
  ]
  const tabBtns: HTMLButtonElement[] = []
  panes.forEach(([label, pane], idx) => {
    pane.className = idx === 0 ? 'side-pane' : 'side-pane hidden'
    const b = document.createElement('button')
    b.textContent = label
    b.setAttribute('aria-pressed', String(idx === 0))
    b.onclick = () => {
      tabBtns.forEach((tb, j) => tb.setAttribute('aria-pressed', String(j === idx)))
      panes.forEach(([, p], j) => p.classList.toggle('hidden', j !== idx))
    }
    tabBtns.push(b)
    sideTabs.append(b)
    sideBody.append(pane)
  })

  const [, paneExpr] = panes[0]
  const [, paneCam] = panes[1]
  const [, paneView] = panes[2]
  const [, paneSettings] = panes[3]

  // --- Pane 1: 表情（固定頂部工具列＋搜尋框，只捲動下方表情清單） ---
  paneExpr.classList.add('expr-pane')
  exprBox = document.createElement('div')
  exprBox.style.cssText = 'display:flex;flex-direction:column;flex:1;min-height:0;overflow:hidden'
  paneExpr.append(exprBox)

  // --- Pane 2: 鏡頭 ---
  const camCard1 = mkCard(paneCam, '正面校正')
  const camRow = document.createElement('div'); camRow.className = 'row-btns equal'
  btnCalib = mk(camRow, '校正正面', calibrateFront)
  btnCalib.disabled = true
  mk(camRow, '清除校正', () => void clearCalibration())
  camCard1.append(camRow)

  const camCard2 = mkCard(paneCam, '追蹤靈敏度（開攝影機時生效）')
  const camDef = { blinkCloseAt: DEFAULT_VISUAL.blinkCloseAt, camFollow: DEFAULT_VISUAL.camFollow }
  addSliderRow<'blinkCloseAt' | 'camFollow'>(
    camCard2, visControls, camDef, applyVisual, 'blinkCloseAt', '閉眼門檻', 0.1, 1.0, 0.02, 2,
    '眼睛閉合度達此比例即判為全閉；數值越大越難全閉。',
  )
  addSliderRow<'blinkCloseAt' | 'camFollow'>(
    camCard2, visControls, camDef, applyVisual, 'camFollow', '轉頭帶動身體', 0, 2.0, 0.1, 1,
    '轉頭或移頭時上半身跟著傾斜的連動倍率；數值越大帶動越多。',
  )

  // --- Pane 3: 畫面（位置角度 / 打光畫質 / 動作手感） ---
  const subtabs = document.createElement('div'); subtabs.className = 'subtabs'
  const subDefs: [string, HTMLDivElement][] = [
    ['位置角度', document.createElement('div')],
    ['打光畫質', document.createElement('div')],
    ['動作手感', document.createElement('div')],
  ]
  const subBtns: HTMLButtonElement[] = []
  subDefs.forEach(([label, body], idx) => {
    body.className = idx === 0 ? 'subpane' : 'subpane hidden'
    const b = document.createElement('button')
    b.textContent = label
    b.setAttribute('aria-pressed', String(idx === 0))
    b.onclick = () => {
      subBtns.forEach((sb, j) => sb.setAttribute('aria-pressed', String(j === idx)))
      subDefs.forEach(([, bd], j) => bd.classList.toggle('hidden', j !== idx))
    }
    subBtns.push(b)
    subtabs.append(b)
  })
  paneView.append(subtabs, ...subDefs.map(([, b]) => b))

  const [, bodyPose] = subDefs[0]
  const [, bodyLook] = subDefs[1]
  const [, bodyMotion] = subDefs[2]

  const poseCard1 = mkCard(bodyPose, '位置與大小')
  addSliderRow(poseCard1, controls, DEFAULT_VIEW, applyState, 'zoom', '大小縮放', 0.2, 2.5, 0.02, 2)
  addSliderRow(poseCard1, controls, DEFAULT_VIEW, applyState, 'x', '左右位置', -1.5, 1.5, 0.01, 2)
  addSliderRow(poseCard1, controls, DEFAULT_VIEW, applyState, 'y', '上下位置', -1.5, 1.5, 0.01, 2)

  const poseCard2 = mkCard(bodyPose, '三軸旋轉（度）')
  addSliderRow(poseCard2, controls, DEFAULT_VIEW, applyState, 'rotX', 'X軸 俯仰', -90, 90, 1, 0)
  addSliderRow(poseCard2, controls, DEFAULT_VIEW, applyState, 'rotY', 'Y軸 轉身', -180, 180, 1, 0)
  addSliderRow(poseCard2, controls, DEFAULT_VIEW, applyState, 'rotZ', 'Z軸 歪斜', -180, 180, 1, 0)

  const poseCard3 = mkCard(bodyPose, '背景色')
  const bgRow = document.createElement('div'); bgRow.className = 'row-btns equal'
  for (const [k, label] of [['dark', '深色'], ['green', '綠色'], ['blue', '藍色'], ['magenta', '洋紅']]) {
    const b = mk(bgRow, label, () => setBg(k, true))
    bgBtns[k] = b
  }
  poseCard3.append(bgRow)

  const lookCard1 = mkCard(bodyLook, '3D 打光')
  const lightDef = { light: DEFAULT_VISUAL.light, ambient: DEFAULT_VISUAL.ambient }
  addSliderRow<'light' | 'ambient'>(lookCard1, visControls, lightDef, applyVisual, 'light', '主燈強度', 0, 6, 0.05, 2)
  addSliderRow<'light' | 'ambient'>(lookCard1, visControls, lightDef, applyVisual, 'ambient', '環境光', 0, 2, 0.02, 2)

  const lookCard2 = mkCard(bodyLook, '銳利度')
  const sharpRow = document.createElement('div'); sharpRow.className = 'row-btns equal'
  const dpr = nativeDpr()
  const sharpOpts: ['auto' | 1 | 2, string][] = [['auto', `自動 (${dpr}x)`]]
  if (dpr !== 1) sharpOpts.push([1, '1x'])
  if (dpr !== 2) sharpOpts.push([2, '2x'])
  for (const [val, label] of sharpOpts) {
    const b = mk(sharpRow, label, () => applyVisual({ sharpness: val }))
    sharpBtns[String(val)] = b
  }
  lookCard2.append(sharpRow)

  const lookCard3 = mkCard(bodyLook, '渲染幀率')
  const fpsRow = document.createElement('div'); fpsRow.className = 'row-btns equal'
  for (const [val, label] of [[25, '25fps'], [30, '30fps'], [60, '60fps']] as [25 | 30 | 60, string][]) {
    const b = mk(fpsRow, label, () => applyVisual({ fps: val }))
    fpsBtns[String(val)] = b
  }
  lookCard3.append(fpsRow)

  const motCard1 = mkCard(bodyMotion, '動作幅度（常駐生效）')
  const motionDef = {
    breathStrength: DEFAULT_VISUAL.breathStrength,
    tuneMouth: DEFAULT_VISUAL.tuneMouth,
  }
  addSliderRow(
    motCard1, visControls, motionDef, applyVisual, 'breathStrength', '呼吸起伏', 0, 2.5, 0.1, 1,
    '待機呼吸時身體上下與胸口起伏的幅度倍率；數值越大晃動越明顯。',
  )
  addSliderRow(
    motCard1, visControls, motionDef, applyVisual, 'tuneMouth', '張嘴幅度', 0, 2, 0.05, 2,
    '麥克風收音或開鏡頭張嘴時的嘴型幅度倍率；數值越大張得越開。',
  )

  const motCard2 = mkCard(bodyMotion, '未開鏡頭時（待機／純麥克風）')
  const idleDef = { tuneBlink: DEFAULT_VISUAL.tuneBlink, lookX: 0, lookY: 0 }
  addSliderRow<'tuneBlink' | 'lookX' | 'lookY'>(
    motCard2, visControls, idleDef, applyVisual, 'tuneBlink', '眨眼頻率', 0.2, 2, 0.1, 1,
    '自動眨眼的頻率倍率（1.0 約 2～5.5 秒一次）；數值越大眨越快。',
  )
  addSliderRow<'tuneBlink' | 'lookX' | 'lookY'>(
    motCard2, visControls, idleDef, applyVisual, 'lookX', '視線左右', -1, 1, 0.05, 2,
    '眼珠水平偏移方向（負值向左、正值向右）。',
  )
  addSliderRow<'tuneBlink' | 'lookX' | 'lookY'>(
    motCard2, visControls, idleDef, applyVisual, 'lookY', '視線上下', -1, 1, 0.05, 2,
    '眼珠垂直偏移方向（負值向下、正值向上）。',
  )

  // --- Pane 4: 設定 ---
  const setCard1 = mkCard(paneSettings, '截圖與設定檔')
  const stRow = document.createElement('div'); stRow.className = 'row-btns equal'
  mk(stRow, '透明截圖', () => void takeSnapshot())
  mk(stRow, '開啟截圖資料夾', () => void getDesktopApi()?.open_snapshots_dir())
  const stRow2 = document.createElement('div'); stRow2.className = 'row-btns equal'
  mk(stRow2, '開啟設定檔資料夾', () => void getDesktopApi()?.open_config_dir())
  mk(stRow2, '匯入設定', () => importConfigInput.click())
  setCard1.append(stRow, stRow2)

  const setCard2 = mkCard(paneSettings, '本機模型資料夾')
  mk(setCard2, '開啟 models 資料夾', () => void getDesktopApi()?.open_models_dir())
  modelListBox = document.createElement('div')
  modelListBox.style.cssText = 'display:flex;flex-direction:column;gap:6px'
  setCard2.append(modelListBox)
}

buildDrawer()

// 從執行檔旁的 config.json 載入統一設定
try {
  const r = await fetch('/api/config')
  if (r.ok) {
    config = normalizeConfig(await r.json())
    Object.assign(vis, config.visual)
    if (config.calib) localStorage.setItem(`lm_calib:${CALIB_ID}`, config.calib)
    if (config.bg) currentBg = config.bg
  }
} catch {}

setBg(currentBg, false)
applyVisual(vis, false)

storedModels = await fetchAllModels()
syncModelUI()
const initialId = (config.lastModel && storedModels.some((m) => m.id === config.lastModel))
  ? config.lastModel
  : storedModels[0]?.id
if (initialId) {
  await loadModelById(initialId, false)
}
// 閒置時預先載入語音與追蹤模組（不開啟硬體、不佔 GPU），縮短點擊啟動延遲
window.setTimeout(() => { void getVoiceMod(); void getTrackingMod() }, 400)
