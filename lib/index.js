/**
 * dsh-openai-tts — host half.
 *
 * Registers an OpenAI-compatible `/v1/audio/speech` endpoint as a `text-to-speech`
 * provider, then makes it the default provider so DSH's official read-aloud
 * (the "listen" button on assistant replies) speaks through it.
 *
 * Settings (baseUrl, apiKey, model, voice) live in `<DSH_HOME>/openai-tts.json`
 * and are edited from the plugin's settings page in the Web GUI. Two HTTP routes
 * back that page:
 *
 *   GET  /openai-tts/settings   → current settings (never returns the full key)
 *   POST /openai-tts/settings   → save settings, refresh the provider
 *   POST /openai-tts/test       → synthesize a short sample, return PCM to play
 *
 * Audio is requested as `pcm` (24 kHz, 16-bit little-endian mono), which is
 * exactly the PCM shape DSH's synthesis pipeline expects. If a proxy ignores
 * `pcm` and answers WAV, the RIFF header is parsed and the data chunk decoded
 * to the same PCM; any other format is reported as an error.
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const name = 'openai-tts'
// `textToSpeech` is deliberately NOT a hard dependency: that registry is provided
// by the official read-aloud bundle, which may be switched off in the profile.
// A hard inject would leave this plugin PENDING (no routes, no settings page at
// all) whenever the bundle is off; the provider is registered dynamically from
// the `ctx.inject(['textToSpeech'], ...)` scope further down instead.
export const inject = []

const DEFAULT_SAMPLE_RATE = 48_000
const DEFAULT_VOICES = ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer']
const DEFAULT_MODELS = ['tts-1']
const MAX_CHARACTERS = 4_000
const TEST_TEXT = '你好，这是 OpenAI TTS 的试听。'
const LOG = '[openai-tts]'

// read-aloud classifies a failure through `instanceof SpeechSynthesisError` to
// carry its `code` into the UI notice. The class lives in the dsh installation,
// which a profile plugin cannot import by bare name, so load it by path when
// DSH_INSTALL_DIR is known; otherwise a plain Error still reports the message.
let SpeechSynthesisErrorCtor = null
async function loadSpeechSynthesisError() {
  if (SpeechSynthesisErrorCtor !== null) return
  const candidates = []
  const installDir = process.env.DSH_INSTALL_DIR
  if (typeof installDir === 'string' && installDir.length > 0) {
    candidates.push(join(installDir, 'node_modules', '@deepseek-ai', 'dsh-text-to-speech', 'lib', 'index.js'))
  }
  for (const candidate of candidates) {
    try {
      const mod = await import(pathToFileURL(candidate).href)
      if (typeof mod?.SpeechSynthesisError === 'function') { SpeechSynthesisErrorCtor = mod.SpeechSynthesisError; return }
    } catch { /* try next */ }
  }
}

/** Map an HTTP status to the failure class the speech pipeline localizes. */
function failureCodeFor(status) {
  if (status === 401 || status === 403) return 'api-key-invalid'
  if (status === 402) return 'quota-exceeded'
  if (status === 404) return 'service-unavailable'
  if (status === 408 || status === 504) return 'timeout'
  if (status === 413 || status === 400) return 'text-rejected'
  if (status === 429 || status === 503) return 'rate-limited'
  return 'service-error'
}

function toFailure(error) {
  const code = error && typeof error.synthesisCode === 'string' ? error.synthesisCode : undefined
  const message = error && error.message ? error.message : String(error)
  if (SpeechSynthesisErrorCtor !== null && code !== undefined) return new SpeechSynthesisErrorCtor(code, message)
  const plain = new Error(message)
  if (code !== undefined) plain.synthesisCode = code
  return plain
}

function dshHome() {
  const fromEnv = process.env.DSH_HOME
  return typeof fromEnv === 'string' && fromEnv.length > 0 ? fromEnv : join(homedir(), '.dsh')
}

function settingsFile() {
  return join(dshHome(), 'openai-tts.json')
}

function normalizeVoices(input, fallback) {
  const list = Array.isArray(input) ? input : typeof input === 'string' ? input.split(',') : []
  const cleaned = list.map((v) => String(v).trim()).filter((v) => v.length > 0)
  if (cleaned.length === 0) return fallback
  return [...new Set(cleaned)]
}

function mergeSettings(base, incoming) {
  const out = { ...base }
  if (incoming && typeof incoming === 'object') {
    for (const key of ['baseUrl', 'apiKey', 'model', 'voice']) {
      if (typeof incoming[key] === 'string') out[key] = incoming[key].trim()
    }
    if (incoming.sampleRate !== undefined) {
      const sr = Math.round(Number(incoming.sampleRate))
      if (Number.isFinite(sr) && sr >= 8000 && sr <= 192000) out.sampleRate = sr
    }
    if (incoming.responseFormat === 'pcm' || incoming.responseFormat === 'wav') out.responseFormat = incoming.responseFormat
    if (incoming.speed !== undefined) {
      const n = Number(incoming.speed)
      if (Number.isFinite(n)) out.speed = Math.min(4, Math.max(0.25, n))
    }
    if (incoming.voices !== undefined) out.voices = normalizeVoices(incoming.voices, out.voices)
    if (incoming.models !== undefined) out.models = normalizeVoices(incoming.models, out.models)
    if (typeof incoming.autoPlay === 'boolean') out.autoPlay = incoming.autoPlay
  }
  if (!Array.isArray(out.models) || out.models.length === 0) out.models = DEFAULT_MODELS.slice()
  if (!Array.isArray(out.voices) || out.voices.length === 0) out.voices = DEFAULT_VOICES.slice()
  if (typeof out.voice !== 'string' || out.voice.length === 0) out.voice = out.voices[0]
  // `text-to-speech` reads a provider's default voice from `voices[0]` when no
  // preference is saved, so the configured voice must lead the list.
  out.voices = [...new Set([out.voice, ...out.voices.filter((v) => v !== out.voice)])]
  if (typeof out.model !== 'string' || out.model.length === 0) out.model = out.models[0]
  if (typeof out.autoPlay !== 'boolean') out.autoPlay = true
  if (typeof out.speed !== 'number' || !Number.isFinite(out.speed)) out.speed = 1
  if (typeof out.sampleRate !== 'number' || !Number.isFinite(out.sampleRate)) out.sampleRate = DEFAULT_SAMPLE_RATE
  if (out.responseFormat !== 'pcm') out.responseFormat = 'wav'
  return out
}

/**
 * Merge one scan result into settings: replace the lists, then keep model/voice
 * valid. An explicit user choice that the endpoint still offers always wins —
 * the endpoint's `default` is only a fallback when nothing valid is chosen.
 */
function applyScan(result, base) {
  if (!result || result.ok !== true) return base
  const models = result.models && result.models.length > 0 ? result.models : base.models
  const voices = result.voices && result.voices.length > 0 ? result.voices : base.voices
  let model = base.model
  if (Array.isArray(models) && models.length > 0 && !models.includes(model)) model = models[0]
  let voice = base.voice
  const userChose = typeof voice === 'string' && voice.length > 0 && Array.isArray(voices) && voices.includes(voice)
  if (!userChose) {
    if (typeof result.defaultVoice === 'string' && Array.isArray(voices) && voices.includes(result.defaultVoice)) voice = result.defaultVoice
    else if (Array.isArray(voices) && voices.length > 0) voice = voices[0]
  }
  return mergeSettings({ ...base, models, voices, model, voice }, {})
}

function toConfig(config) {
  const c = config !== null && typeof config === 'object' ? config : {}
  return mergeSettings(
    { baseUrl: '', apiKey: '', model: 'tts-1', voice: DEFAULT_VOICES[0], voices: DEFAULT_VOICES.slice(), models: DEFAULT_MODELS.slice(), autoPlay: true, speed: 1, sampleRate: DEFAULT_SAMPLE_RATE, responseFormat: 'wav' },
    { baseUrl: c.baseUrl, apiKey: c.apiKey, model: c.model, voice: c.voice, voices: c.voices },
  )
}

/** Full speech endpoint for a base URL that may be a root, a /v1 root, or the endpoint itself. */
function speechEndpoint(baseUrl) {
  const root = apiRoot(baseUrl)
  return root.length === 0 ? '' : `${root}/audio/speech`
}

/**
 * Reduce a user-typed base URL to the API root (…/v1). Tolerates the shapes
 * people paste: a bare host (`http://host:8000`), a versioned root with or
 * without a trailing slash, and a full endpoint (`/v1/audio/speech`,
 * `/v1/models`, `/v1/voices`).
 */
function apiRoot(baseUrl) {
  let t = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (t.length === 0) return ''
  for (const suffix of ['/audio/speech', '/models', '/voices']) {
    if (t.endsWith(suffix)) { t = t.slice(0, -suffix.length).replace(/\/+$/, ''); break }
  }
  if (/\/v\d+$/i.test(t)) return t
  return `${t}/v1`
}

async function fetchJson(url, apiKey, signal, method = 'GET') {
  const response = await fetch(url, {
    method,
    redirect: 'error',
    signal,
    headers: {
      accept: 'application/json',
      ...(typeof apiKey === 'string' && apiKey.length > 0 ? { authorization: `Bearer ${apiKey}` } : {}),
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
    },
    ...(method === 'POST' ? { body: '{}' } : {}),
  })
  if (!response.ok) {
    const allow = response.headers.get('allow')
    const error = new Error(`HTTP ${response.status}${allow ? ` (allow: ${allow})` : ''}`)
    error.status = response.status
    throw error
  }
  const data = await response.json().catch(() => null)
  if (data === null || typeof data !== 'object') throw new Error(`HTTP ${response.status}，响应不是 JSON`)
  return data
}

function originOf(url) {
  try { return new URL(url).origin } catch { return '' }
}

/**
 * Fetch one listing (`models` or `voices`) from an endpoint, probing the methods
 * and paths such a server may answer on. OpenAI-compatible servers serve
 * `GET /v1/models`, but some GPT-SoVITS-style servers only expose a bare
 * `/models` or require `POST`, and a wrong method answers 405 while a wrong
 * path answers 404 — both are worth one more attempt. Other statuses (401,
 * 403, 5xx) and network errors are real answers and stop the probe.
 * Every attempt is recorded in `notes` so the user sees what was requested.
 */
async function scanPath(root, name, apiKey, signal, notes) {
  const origin = originOf(root)
  const candidates = [[`GET`, `${root}/${name}`], [`POST`, `${root}/${name}`]]
  if (origin.length > 0 && `${origin}/${name}` !== `${root}/${name}`) {
    candidates.push(['GET', `${origin}/${name}`], ['POST', `${origin}/${name}`])
  }
  const tried = new Set()
  for (const [method, url] of candidates) {
    const key = `${method} ${url}`
    if (tried.has(key)) continue
    tried.add(key)
    try {
      const data = await fetchJson(url, apiKey, signal, method)
      notes.push(`${method} ${url} → 200`)
      console.error(LOG, `scan ${name}: ${method} ${url} → 200`)
      return { data, method, url }
    } catch (error) {
      if (signal.aborted) throw error
      const status = typeof error?.status === 'number' ? error.status : null
      const detail = error?.message ?? String(error)
      notes.push(`${method} ${url} → ${status !== null ? detail : `请求失败：${detail}`}`)
      console.error(LOG, `scan ${name}: ${method} ${url} → ${detail}`)
      if (status !== 404 && status !== 405) return { data: null }
    }
  }
  return { data: null }
}

function idList(data) {
  const rows = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : []
  const ids = []
  for (const row of rows) {
    const id = typeof row === 'string' ? row : row && typeof row.id === 'string' ? row.id : null
    if (typeof id === 'string' && id.length > 0 && !ids.includes(id)) ids.push(id)
  }
  return ids
}

/**
 * Ask the endpoint which models and voices it offers. OpenAI-compatible servers
 * publish /v1/models; GPT-SoVITS-style servers also publish /v1/voices. A
 * missing endpoint is not an error: the caller keeps its manual fields.
 */
async function scanRemote(settings, signal) {
  const root = apiRoot(settings.baseUrl)
  if (root.length === 0) return { ok: false, error: '未配置接口地址' }
  const notes = []
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 12_000)
  const combined = AbortSignal.any([signal, controller.signal])
  let models = []
  let voices = []
  let defaultVoice = null
  try {
    const modelsHit = await scanPath(root, 'models', settings.apiKey, combined, notes)
    if (modelsHit.data !== null) models = idList(modelsHit.data)
    const voicesHit = await scanPath(root, 'voices', settings.apiKey, combined, notes)
    if (voicesHit.data !== null) {
      voices = idList(voicesHit.data)
      if (typeof voicesHit.data?.default === 'string' && voicesHit.data.default.length > 0) defaultVoice = voicesHit.data.default
    }
  } finally {
    clearTimeout(timeout)
  }
  if (models.length === 0 && voices.length === 0 && notes.length > 0) {
    return { ok: false, error: `接口不提供模型/音色扫描（${notes.join('；')}）`, notes }
  }
  return { ok: true, models, voices, defaultVoice, notes }
}

/**
 * Learn the endpoint's true sample rate. Endpoints differ (GPT-SoVITS answers
 * 48 kHz while an OpenAI-style service often answers 24 kHz), and playing 48 kHz
 * samples at 24 kHz is half speed. A one-character WAV request reports the rate
 * in its RIFF header.
 */
async function probeSampleRate(settings, signal) {
  try {
    const probe = { ...settings, responseFormat: 'wav' }
    const result = await requestSpeech(probe, '测', settings.voice, signal)
    const rate = Math.round(Number(result?.sampleRate))
    return Number.isFinite(rate) && rate >= 8000 && rate <= 192000 ? rate : null
  } catch (error) {
    console.error(LOG, 'sample-rate probe failed:', error?.message ?? error)
    return null
  }
}

function maskKey(key) {
  if (typeof key !== 'string' || key.length === 0) return ''
  if (key.length <= 8) return '*'.repeat(key.length)
  return `${key.slice(0, 4)}…${key.slice(-4)}`
}

/** Published provider availability; refreshed whenever settings change. */
class Availability {
  constructor() { this.current = { phase: 'unavailable', reason: 'sign-in-required' }; this.listeners = new Set() }
  snapshot() { return this.current }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  set(next) {
    const before = JSON.stringify(this.current)
    this.current = next
    if (before === JSON.stringify(next)) return
    for (const listener of [...this.listeners]) listener()
  }
}

/** Parse a RIFF/WAVE buffer into signed 16-bit little-endian mono PCM. */
function decodeWav(buf) {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null
  let offset = 12
  let fmt = null
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4)
    const size = buf.readUInt32LE(offset + 4)
    const body = offset + 8
    if (id === 'fmt ') {
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      }
    } else if (id === 'data') {
      if (fmt === null) return { error: 'WAV 缺少 fmt 块' }
      if (fmt.format !== 1 || fmt.bits !== 16 || fmt.channels !== 1) {
        return { error: `不支持的 WAV 格式（format=${fmt.format}, bits=${fmt.bits}, channels=${fmt.channels}），需要 16-bit 单声道 PCM` }
      }
      const end = Math.min(buf.length, body + size)
      return { pcm: buf.subarray(body, end), sampleRate: fmt.sampleRate }
    }
    offset = body + size + (size % 2)
  }
  return { error: 'WAV 缺少 data 块' }
}

/** One synthesis call: returns { pcm: Buffer, sampleRate } or throws an Error with a clear message. */
async function requestSpeech(settings, text, voice, signal) {
  const endpoint = speechEndpoint(settings.baseUrl)
  if (endpoint.length === 0) throw new Error('未配置接口地址（baseUrl）')
  if (typeof settings.apiKey !== 'string' || settings.apiKey.length === 0) throw new Error('未配置 API Key')
  const timeout = AbortSignal.timeout(settings.idleTimeoutMs ?? 30_000)
  const combined = AbortSignal.any([signal, timeout])
  const body = {
    model: settings.model,
    input: text,
    voice: voice || settings.voice,
    response_format: settings.responseFormat === 'pcm' ? 'pcm' : 'wav',
  }
  // Playback speed (0.25–4): OpenAI-compatible endpoints that know it slow or
  // quicken the speech; endpoints that ignore it simply return normal speed.
  if (typeof settings.speed === 'number' && settings.speed !== 1) body.speed = settings.speed
  let response
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: combined,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${settings.apiKey}` },
      body: JSON.stringify(body),
    })
  } catch (error) {
    if (signal.aborted) throw error
    const reason = error?.cause?.message ?? error?.message ?? String(error)
    throw new Error(`请求失败：${reason}`)
  }
  if (!response.ok) {
    let detail = ''
    try {
      const text = await response.text()
      try {
        const parsed = JSON.parse(text)
        detail = parsed?.error?.message ?? parsed?.message ?? ''
      } catch { detail = text.slice(0, 200) }
    } catch { /* ignore */ }
    const err = new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`)
    err.status = response.status
    err.synthesisCode = failureCodeFor(response.status)
    throw err
  }
  const buf = Buffer.from(await response.arrayBuffer())
  if (buf.length === 0) throw new Error('接口返回空音频')
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF') {
    const wav = decodeWav(buf)
    if (wav === null || wav.error) throw new Error(wav?.error ?? 'WAV 解析失败')
    return { pcm: Buffer.from(wav.pcm), sampleRate: wav.sampleRate ?? settings.sampleRate ?? DEFAULT_SAMPLE_RATE }
  }
  return { pcm: buf, sampleRate: settings.sampleRate ?? DEFAULT_SAMPLE_RATE }
}

// ── routes ──────────────────────────────────────────────────────────────────

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve) => {
    let raw = ''
    let over = false
    req.on('data', (chunk) => {
      if (over) return
      raw += chunk
      if (raw.length > limit) { over = true; raw = '' }
    })
    req.on('end', () => {
      if (over) return resolve(null)
      if (raw.length === 0) return resolve({})
      try { resolve(JSON.parse(raw)) } catch { resolve(null) }
    })
  })
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(text)
}

function requestRejection(ctx, req) {
  const connection = ctx.get('connection')
  if (connection !== undefined && typeof connection.requestRejection === 'function') {
    const rejection = connection.requestRejection(req)
    if (rejection !== undefined) return rejection
  }
  const fetchSite = req.headers['sec-fetch-site']
  if (typeof fetchSite === 'string' && fetchSite.toLowerCase() === 'cross-site') return 403
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin.length === 0) return undefined
  if (origin === 'null') return 403
  try {
    return new URL(origin).host === req.headers.host ? undefined : 403
  } catch {
    return 403
  }
}

// ── plugin ──────────────────────────────────────────────────────────────────

export function apply(ctx, config) {
  /** Effective settings; replaced (not mutated) on save. */
  let settings = toConfig(config)
  const availability = new Availability()
  let ttsService = null
  let disposeProvider = null
  let lastScanNotes = []
  let loaded = false
  let disposed = false

  const refreshAvailability = () => {
    const ready = typeof settings.baseUrl === 'string' && settings.baseUrl.length > 0
      && typeof settings.apiKey === 'string' && settings.apiKey.length > 0
      && typeof settings.model === 'string' && settings.model.length > 0
    availability.set(ready
      ? { phase: 'ready' }
      : { phase: 'unavailable', reason: 'sign-in-required' })
  }

  async function* synthesize(input, signal) {
    const s = settings
    let result
    try {
      result = await requestSpeech(s, input.text, input.voice, signal)
    } catch (error) {
      if (signal.aborted) throw error
      throw toFailure(error)
    }
    yield new Uint8Array(result.pcm.buffer, result.pcm.byteOffset, result.pcm.byteLength)
  }

  const registerProvider = async () => {
    if (disposeProvider !== null) {
      try { await disposeProvider() } catch { /* ignore */ }
      disposeProvider = null
    }
    if (disposed || ttsService === null) return
    disposeProvider = ttsService.register({
      info: {
        id: 'openai-tts',
        name: 'OpenAI TTS',
        location: 'cloud',
        audio: { encoding: 'pcm-s16le', sampleRate: settings.sampleRate ?? DEFAULT_SAMPLE_RATE },
        maxCharacters: MAX_CHARACTERS,
        voices: settings.voices,
      },
      availability,
      synthesize,
    })
  }

  const applySettings = async (next) => {
    settings = next
    refreshAvailability()
    await registerProvider()
  }

  // The synthesis registry belongs to the optional official read-aloud bundle.
  // When that bundle is off, the plugin still runs its routes and settings page;
  // the provider is simply registered as soon as the registry shows up.
  ctx.inject(['textToSpeech'], (scope) => {
    scope.effect(() => {
      ttsService = scope.textToSpeech
      void registerProvider()
      return () => {
        if (ttsService === scope.textToSpeech) ttsService = null
        if (disposeProvider !== null) { const d = disposeProvider; disposeProvider = null; void d() }
      }
    }, 'openai-tts: provider')
  })

  // Initial load: the plugin row's config is the seed, the saved file wins.
  ctx.effect(() => {
    let cancelled = false
    void (async () => {
      let saved = {}
      try {
        const text = await readFile(settingsFile(), 'utf8')
        const parsed = JSON.parse(text)
        if (parsed !== null && typeof parsed === 'object') saved = parsed
      } catch (error) {
        if (error?.code !== 'ENOENT') console.error(LOG, 'settings read failed:', error?.message ?? error)
      }
      if (cancelled || disposed) return
      loaded = true
      let merged = mergeSettings(settings, saved)
      if (merged.baseUrl.length > 0 && merged.apiKey.length > 0) {
        try {
          merged = applyScan(await scanRemote(merged, AbortSignal.timeout(12_000)), merged)
        } catch (error) {
          console.error(LOG, 'startup scan failed:', error?.message ?? error)
        }
        if (merged.responseFormat === 'wav') {
          const rate = await probeSampleRate(merged, AbortSignal.timeout(30_000))
          if (rate !== null) merged = mergeSettings(merged, { sampleRate: rate })
        }
      }
      await applySettings(merged)
    })()
    return () => { cancelled = true; disposed = true; availability.set({ phase: 'unavailable', reason: 'sign-in-required' })
      if (disposeProvider !== null) { const d = disposeProvider; disposeProvider = null; void d() }
      ttsService = null }
  }, 'openai-tts: settings load')

  ctx.inject(['webServer'], (host) => {
    host.effect(() => host.webServer.register({
      kind: 'exact',
      path: '/openai-tts/settings',
      handler: async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'POST') { res.writeHead(405, { allow: 'GET, POST' }); res.end(); return }
        const rejection = requestRejection(ctx, req)
        if (rejection !== undefined) { sendJson(res, rejection === 401 ? 401 : 403, { ok: false, error: 'forbidden' }); return }
        const view = () => ({
          baseUrl: settings.baseUrl,
          apiKey: maskKey(settings.apiKey),
          apiKeySet: settings.apiKey.length > 0,
          model: settings.model,
          voice: settings.voice,
          models: settings.models,
          voices: settings.voices,
          autoPlay: settings.autoPlay === true,
          speed: settings.speed,
          sampleRate: settings.sampleRate,
          responseFormat: settings.responseFormat,
          endpoint: speechEndpoint(settings.baseUrl),
          autoEndpoint: apiRoot(settings.baseUrl),
          ready: availability.snapshot().phase === 'ready',
          scanNotes: lastScanNotes,
        })
        if (req.method === 'GET') {
          sendJson(res, 200, { ok: true, settings: view(), saved: loaded })
          return
        }
        const body = await readJsonBody(req)
        if (body === null) { sendJson(res, 400, { ok: false, error: 'invalid JSON body' }); return }
        // An untouched masked key (…•) keeps the stored one.
        const incoming = { ...body }
        if (typeof incoming.apiKey === 'string' && incoming.apiKey.includes('…')) delete incoming.apiKey
        let next = mergeSettings(settings, incoming)
        // Saving an endpoint + key scans the server right away, so the model and
        // voice lists are always the ones the endpoint actually offers; the
        // scan result is written back with the settings, never only in the UI.
        if (next.baseUrl.length > 0 && next.apiKey.length > 0) {
          try {
            const scanned = await scanRemote(next, AbortSignal.timeout(12_000))
            lastScanNotes = Array.isArray(scanned?.notes) ? scanned.notes : []
            next = applyScan(scanned, next)
          } catch (error) {
            console.error(LOG, 'auto scan on save failed:', error?.message ?? error)
          }
          if (next.responseFormat === 'wav') {
            const rate = await probeSampleRate(next, AbortSignal.timeout(30_000))
            if (rate !== null) next = mergeSettings(next, { sampleRate: rate })
          }
        }
        try {
          await mkdir(dirname(settingsFile()), { recursive: true })
          await writeFile(settingsFile(), JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
        } catch (error) {
          console.error(LOG, 'settings write failed:', error?.message ?? error)
          sendJson(res, 500, { ok: false, error: `保存失败：${error?.message ?? error}` }); return
        }
        await applySettings(next)
        sendJson(res, 200, { ok: true, settings: view() })
      },
    }), 'openai-tts: settings route')

    host.effect(() => host.webServer.register({
      kind: 'exact',
      path: '/openai-tts/scan',
      handler: async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'POST') { res.writeHead(405, { allow: 'GET, POST' }); res.end(); return }
        const rejection = requestRejection(ctx, req)
        if (rejection !== undefined) { sendJson(res, rejection === 401 ? 401 : 403, { ok: false, error: 'forbidden' }); return }
        let probe = settings
        if (req.method === 'POST') {
          const body = await readJsonBody(req)
          if (body === null) { sendJson(res, 400, { ok: false, error: 'invalid JSON body' }); return }
          const incoming = { ...body }
          if (typeof incoming.apiKey === 'string' && (incoming.apiKey.includes('…') || incoming.apiKey.length === 0)) delete incoming.apiKey
          probe = mergeSettings(settings, incoming)
        }
        const controller = new AbortController()
        req.on('close', () => controller.abort())
        try {
          const result = await scanRemote(probe, controller.signal)
          sendJson(res, 200, { ...result, endpoint: apiRoot(probe.baseUrl) })
        } catch (error) {
          if (controller.signal.aborted) return
          sendJson(res, 200, { ok: false, error: `扫描失败：${error?.message ?? error}` })
        }
      },
    }), 'openai-tts: scan route')

    host.effect(() => host.webServer.register({
      kind: 'exact',
      path: '/openai-tts/test',
      handler: async (req, res) => {
        if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return }
        const rejection = requestRejection(ctx, req)
        if (rejection !== undefined) { sendJson(res, rejection === 401 ? 401 : 403, { ok: false, error: 'forbidden' }); return }
        const body = await readJsonBody(req)
        if (body === null) { sendJson(res, 400, { ok: false, error: 'invalid JSON body' }); return }
        // Test the values in the form when supplied (test before saving), else the saved ones.
        const incoming = { ...body }
        if (typeof incoming.apiKey === 'string' && (incoming.apiKey.includes('…') || incoming.apiKey.length === 0)) delete incoming.apiKey
        const probe = mergeSettings(settings, incoming)
        const text = typeof body.text === 'string' && body.text.trim().length > 0 ? body.text.trim() : TEST_TEXT
        const controller = new AbortController()
        req.on('close', () => controller.abort())
        try {
          const result = await requestSpeech(probe, text, probe.voice, controller.signal)
          const pcm = result.pcm.subarray(0, Math.min(result.pcm.length, 4 * 1024 * 1024))
          sendJson(res, 200, {
            ok: true,
            sampleRate: result.sampleRate,
            bytes: pcm.length,
            pcm: pcm.toString('base64'),
            endpoint: speechEndpoint(probe.baseUrl),
            voice: probe.voice,
            model: probe.model,
          })
        } catch (error) {
          sendJson(res, 200, { ok: false, error: error?.message ?? String(error), status: error?.status ?? null })
        }
      },
    }), 'openai-tts: test route')

    // Streaming speech: the client submits finished sentences of the reply as
    // they stream in, so audio starts before the reply is finalized.
    host.effect(() => host.webServer.register({
      kind: 'exact',
      path: '/openai-tts/speak',
      handler: async (req, res) => {
        if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return }
        const rejection = requestRejection(ctx, req)
        if (rejection !== undefined) { sendJson(res, rejection === 401 ? 401 : 403, { ok: false, error: 'forbidden' }); return }
        const body = await readJsonBody(req)
        if (body === null) { sendJson(res, 400, { ok: false, error: 'invalid JSON body' }); return }
        let text = typeof body.text === 'string' ? body.text.trim() : ''
        if (text.length === 0) { sendJson(res, 400, { ok: false, error: 'text required' }); return }
        if (text.length > MAX_CHARACTERS) text = text.slice(0, MAX_CHARACTERS)
        const controller = new AbortController()
        req.on('close', () => controller.abort())
        try {
          const result = await requestSpeech(settings, text, settings.voice, controller.signal)
          sendJson(res, 200, {
            ok: true,
            sampleRate: result.sampleRate,
            bytes: result.pcm.length,
            pcm: result.pcm.toString('base64'),
            voice: settings.voice,
          })
        } catch (error) {
          if (controller.signal.aborted) return
          sendJson(res, 200, { ok: false, error: error?.message ?? String(error), status: error?.status ?? null })
        }
      },
    }), 'openai-tts: speak route')
  })

  refreshAvailability()
  void loadSpeechSynthesisError()
}
