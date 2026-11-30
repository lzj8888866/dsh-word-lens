/**
 * dsh-word-lens — 词语解释悬浮窗（host half）
 *
 * 职责：
 *  1. 注册 /_dsh/word-lens/* HTTP 路由，供页面里的悬浮窗调用；
 *  2. 把「词语 → 解释」持久化到 ~/.dsh/dsh-word-lens/store.json（跨会话、跨话题保留）；
 *  3. 调用宿主 llm 服务生成解释（ctx.llm.stream），带超时、去重与错误归一化；
 *  4. 写 debug.json / client-ready.json，便于在没有浏览器调试端口的情况下验证安装结果。
 *
 * 依赖约束：本包不 import 任何 @deepseek-ai/*（profile 的 node_modules 不解析这些包），
 * 只用 Node 内建模块与宿主注入的服务（llm、webServer）。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const PACKAGE_VERSION = '1.0.0'
const ROUTE_PREFIX = '/_dsh/word-lens'
const MAX_WORD_CHARS = 60
const MAX_CONTEXT_CHARS = 600
const MAX_ENTRIES = 2000
const DEFAULT_MAX_TOKENS = 600
const DEFAULT_TIMEOUT_MS = 45000
const SELFTEST_TTL_MS = 24 * 60 * 60 * 1000

const SYSTEM_PROMPT = [
  '你是一位严谨、简洁的中文词语解释助手。',
  '只解释用户给出的词语，不展开无关内容；不确定时明确说明。',
  '输出纯文本（可用短横线列表），不要使用 Markdown 标题，总字数控制在 220 字以内。',
].join('')

/** 服务端与客户端共用的词语归一化：折叠空白、去掉首尾引号/括号、限制长度。 */
export function normalizeWord(raw) {
  if (typeof raw !== 'string') return ''
  let word = raw.replace(/\s+/g, ' ').trim()
  word = word
    .replace(/^[\s"'“”‘’「」『』（）()\[\]【】《》<>·,，。！？!?;；:：]+/u, '')
    .replace(/[\s"'“”‘’「」『』（）()\[\]【】《》<>·,，。！？!?;；:：]+$/u, '')
  if (!word) return ''
  return Array.from(word).slice(0, MAX_WORD_CHARS).join('')
}

/** 解释条目的稳定键：大小写不敏感，供按词去重与持久化。 */
export function wordKey(word) {
  return normalizeWord(word).toLocaleLowerCase('zh-CN')
}

/** 构建给模型的提示词；语境只作为辅助，不要求模型逐字复述。 */
export function buildPrompt(word, context) {
  const lines = ['词语：' + word]
  if (typeof context === 'string' && context.trim()) {
    lines.push('出现语境（节选）：', '"""', context.trim().slice(0, MAX_CONTEXT_CHARS), '"""')
  }
  lines.push(
    '请解释这个词语在中文里的含义。若上述语境赋予它特定含义，优先说明它在语境中的作用。',
    '要求：',
    '1. 第一行用一句话给出核心释义；',
    '2. 如有必要，再用 1–3 条短线要点补充用法、易混点或语境含义；',
    '3. 直接输出正文，不要重复词语本身，不要输出“解释：”之类的前缀。',
  )
  return lines.join('\n')
}

/** 去掉模型可能加上的“解释：/词语：”前缀与首尾多余引号。 */
function cleanExplanation(text, word) {
  let out = String(text || '').trim()
  // 去掉模型偶尔加上的代码围栏（按字符码拼装，避免源码转义）
  out = out
    .split('\n')
    .filter((line) => line.trim().substring(0, 3) !== '```')
    .join('\n')
    .trim()
  const prefixRe = new RegExp('^\\s*(?:' + escapeRegExp(word) + ')?\\s*[:：]\\s*', 'u')
  if (prefixRe.test(out)) out = out.replace(prefixRe, '').trim()
  if (out.length > 4000) out = out.slice(0, 4000) + '…'
  return out
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^$()|[\]\\{}]/gu, '\\$&')
}

function toError(message, status) {
  const err = new Error(message)
  if (status) err.status = status
  return err
}

/** 原子写 JSON：先写临时文件再 rename，避免进程中断留下半个文件。 */
function writeJsonAtomic(filePath, value) {
  const tmp = filePath + '.tmp-' + process.pid + '-' + Date.now()
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  fs.renameSync(tmp, filePath)
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * 按词持久化仓库。同一进程内用 global 缓存，避免插件热重载后出现两份内存副本。
 */
export function createStore(dataDir) {
  const storePath = path.join(dataDir, 'store.json')
  const cacheKey = Symbol.for('dsh-word-lens.store:' + storePath)
  const globalCache = globalThis

  function emptyStore() {
    return { version: 1, entries: {} }
  }

  function load() {
    if (globalCache[cacheKey]) return globalCache[cacheKey]
    fs.mkdirSync(dataDir, { recursive: true })
    let store = emptyStore()
    let raw
    try {
      raw = fs.readFileSync(storePath, 'utf8')
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        try { fs.mkdirSync(dataDir, { recursive: true }) } catch {}
      }
      globalCache[cacheKey] = store
      return store
    }
    try {
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || !parsed.entries || typeof parsed.entries !== 'object') {
        throw new Error('store shape is invalid')
      }
      for (const [key, entry] of Object.entries(parsed.entries)) {
        if (!entry || typeof entry !== 'object') continue
        if (typeof entry.word !== 'string' || typeof entry.explanation !== 'string') continue
        store.entries[key] = {
          key,
          word: entry.word,
          explanation: entry.explanation,
          context: typeof entry.context === 'string' ? entry.context : '',
          provider: typeof entry.provider === 'string' ? entry.provider : '',
          model: typeof entry.model === 'string' ? entry.model : '',
          createdAt: typeof entry.createdAt === 'number' ? entry.createdAt : Date.now(),
          updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : Date.now(),
        }
      }
    } catch {
      // 损坏的仓库：先备份再从空库开始，避免用户数据被静默覆盖。
      try {
        const backup = storePath + '.corrupt-' + Date.now()
        fs.copyFileSync(storePath, backup)
      } catch {}
      store = emptyStore()
    }
    globalCache[cacheKey] = store
    return store
  }

  function save(store) {
    fs.mkdirSync(dataDir, { recursive: true })
    writeJsonAtomic(storePath, store)
  }

  function trim(store) {
    const keys = Object.keys(store.entries)
    if (keys.length <= MAX_ENTRIES) return
    keys
      .sort((a, b) => (store.entries[a].updatedAt || 0) - (store.entries[b].updatedAt || 0))
      .slice(0, keys.length - MAX_ENTRIES)
      .forEach((key) => { delete store.entries[key] })
  }

  return {
    storePath,
    list() {
      const store = load()
      return Object.values(store.entries).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    },
    get(key) {
      return load().entries[key]
    },
    put(entry) {
      const store = load()
      store.entries[entry.key] = entry
      trim(store)
      save(store)
      return entry
    },
    remove(key) {
      const store = load()
      const existed = Boolean(store.entries[key])
      if (existed) {
        delete store.entries[key]
        save(store)
      }
      return existed
    },
    count() {
      return Object.keys(load().entries).length
    },
  }
}

function readJsonBody(req, limitBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limitBytes) {
        reject(toError('请求体过大', 413))
        try { req.destroy() } catch {}
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) return resolve({})
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad body')
        resolve(parsed)
      } catch {
        reject(toError('请求体不是合法的 JSON 对象', 400))
      }
    })
    req.on('error', (error) => reject(error))
  })
}

function sendJson(res, status, value) {
  let body
  try {
    body = JSON.stringify(value)
  } catch {
    body = JSON.stringify({ ok: false, error: '响应序列化失败' })
    status = 500
  }
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

function detectProviderId(provider) {
  if (typeof provider === 'string') return provider
  if (!provider || typeof provider !== 'object') return ''
  return String(provider.id || provider.name || provider.provider || '')
}

function detectModelId(model) {
  if (typeof model === 'string') return model
  if (!model || typeof model !== 'object') return ''
  return String(model.id || model.model || model.name || '')
}

export default {
  name: 'dsh-word-lens',
  inject: ['llm', 'webServer'],

  apply(ctx, config) {
    const cfg = Object.assign({
      dataDir: process.env.DSH_HOME
        ? path.join(process.env.DSH_HOME, 'dsh-word-lens')
        : path.join(os.homedir(), '.dsh', 'dsh-word-lens'),
      provider: '',
      model: '',
      maxTokens: DEFAULT_MAX_TOKENS,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      selftest: true,
      debug: true,
    }, config && typeof config === 'object' ? config : {})

    const dataDir = cfg.dataDir
    const store = createStore(dataDir)
    const debugPath = path.join(dataDir, 'debug.json')
    const clientReadyPath = path.join(dataDir, 'client-ready.json')
    const selftestPath = path.join(dataDir, 'selftest.json')
    const inflight = new Map()
    let disposed = false

    const debugState = {
      plugin: 'dsh-word-lens',
      version: PACKAGE_VERSION,
      pid: process.pid,
      node: process.version,
      platform: process.platform,
      startedAt: new Date().toISOString(),
      dataDir,
      storePath: store.storePath,
      storeCount: store.count(),
      route: { prefix: ROUTE_PREFIX, provider: '', model: '', providers: [] },
      clientReady: null,
      selftest: null,
      lastError: null,
    }

    const logger = (level, ...args) => {
      try {
        const log = ctx && ctx.logger
        if (!log) return
        const fn = log[level] || log.info
        if (typeof fn === 'function') fn.call(log, ...args)
      } catch {}
    }

    function writeDebug(patch) {
      if (cfg.debug === false) return
      try {
        fs.mkdirSync(dataDir, { recursive: true })
        Object.assign(debugState, { updatedAt: new Date().toISOString(), storeCount: store.count() }, patch || {})
        writeJsonAtomic(debugPath, debugState)
      } catch {}
    }

    /** 解析出可用的 provider/model；显式配置优先，其次 deepseek 官方路由，最后取列表第一个。 */
    async function resolveRoute() {
      if (cfg.provider && cfg.model) return { provider: cfg.provider, model: cfg.model }
      const providersRaw = typeof ctx.llm.listProviders === 'function' ? await ctx.llm.listProviders() : []
      let providers = []
      if (Array.isArray(providersRaw)) {
        providers = providersRaw.map(detectProviderId).filter(Boolean)
      } else if (providersRaw && typeof providersRaw === 'object') {
        providers = Object.keys(providersRaw)
      }
      debugState.route.providers = providers
      const provider = cfg.provider
        || (providers.indexOf('deepseek-official') >= 0 ? 'deepseek-official' : providers[0])
      if (!provider) throw toError('没有可用的模型提供方（llm.listProviders 为空）', 503)

      let modelsRaw = []
      try {
        modelsRaw = typeof ctx.llm.listModels === 'function' ? await ctx.llm.listModels(provider) : []
      } catch (error) {
        logger('warn', 'word-lens: listModels failed', error)
      }
      let models = []
      if (Array.isArray(modelsRaw)) {
        models = modelsRaw.map(detectModelId).filter(Boolean)
      } else if (modelsRaw && typeof modelsRaw === 'object') {
        models = Object.keys(modelsRaw)
      }
      const preferred = ['deepseek-v4-flash', 'deepseek-flash', 'deepseek-chat']
      const model = cfg.model
        || preferred.find((id) => models.indexOf(id) >= 0)
        || models.find((id) => !/vision|image|audio|ocr/iu.test(id))
        || models[0]
      if (!model) throw toError('模型提供方 ' + provider + ' 没有可用模型', 503)
      debugState.route.provider = provider
      debugState.route.model = model
      return { provider, model }
    }

    /** 判断错误是否来自“不支持 reasoningEffort”一类参数校验。 */
    function isReasoningEffortRejected(error) {
      const message = String((error && error.message) || error || '')
      if (!/reasoning|effort/iu.test(message)) return false
      return /unsupported|not support|unknown|invalid|unexpected|not allowed|400|bad request/iu.test(message)
    }

    /** 流式调用模型并累积文本；finish 为 error/aborted 时抛出可读错误。 */
    async function generateText(word, context, route, maxTokens) {
      const controller = new AbortController()
      const timeoutMs = Math.max(5000, Number(cfg.timeoutMs) || DEFAULT_TIMEOUT_MS)
      const timer = setTimeout(() => {
        try { controller.abort(toError('解释生成超时', 504)) } catch {}
      }, timeoutMs)

      const base = {
        provider: route.provider,
        model: route.model,
        temperature: 0.2,
        system: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: [{ type: 'text', text: buildPrompt(word, context) }] }],
        maxTokens: Math.max(64, Number(maxTokens) || DEFAULT_MAX_TOKENS),
        signal: controller.signal,
      }
      // 词语解释是轻量任务，关闭思维链以免思考内容挤占输出 token；但并非所有提供方都接受
      // 该参数，所以只对 DeepSeek 模型发送，并在端点明确拒绝时去掉它重试一次。
      const wantsReasoningOff = /deepseek/iu.test(route.provider) || /deepseek/iu.test(route.model)

      const runOnce = async (withReasoningOff) => {
        let text = ''
        try {
          const stream = ctx.llm.stream(withReasoningOff ? Object.assign({}, base, { reasoningEffort: 'off' }) : base)
          for await (const chunk of stream) {
            if (!chunk || typeof chunk !== 'object') continue
            if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
            else if (chunk.type === 'block-end' && !text && chunk.block && chunk.block.type === 'text' && typeof chunk.block.text === 'string') text = chunk.block.text
            else if (chunk.type === 'finish') {
              const reason = chunk.reason || null
              if (reason && reason.kind === 'error') {
                const failure = reason.failure || {}
                throw toError('模型调用失败：' + (failure.message || failure.code || '未知错误'), 502)
              }
              if (reason && reason.kind === 'aborted') throw toError('解释生成被中断', 504)
            }
          }
        } catch (error) {
          if (controller.signal.aborted) throw toError('解释生成超时，请重试', 504)
          throw error
        }
        if (!text.trim()) throw toError('模型没有返回内容，请重试', 502)
        return cleanExplanation(text, word)
      }

      try {
        return await runOnce(wantsReasoningOff)
      } catch (error) {
        if (wantsReasoningOff && isReasoningEffortRejected(error)) {
          logger('warn', 'word-lens: provider rejected reasoningEffort; retrying without it')
          return await runOnce(false)
        }
        throw error
      } finally {
        clearTimeout(timer)
      }
    }

    /** 生成并按词入库；同一词语并发请求共享一个 Promise，避免重复扣费。 */
    async function explain(word, context, force) {
      const clean = normalizeWord(word)
      if (!clean) throw toError('词语为空或格式不正确', 400)
      const key = wordKey(clean)
      const existing = store.get(key)
      if (existing && !force) return { cached: true, entry: existing }
      const inflightKey = key + (force ? '|force' : '')
      if (inflight.has(inflightKey)) return inflight.get(inflightKey)
      const task = (async () => {
        const route = await resolveRoute()
        const explanation = await generateText(clean, context, route, cfg.maxTokens)
        const now = Date.now()
        const entry = {
          key,
          word: clean,
          explanation,
          context: typeof context === 'string' ? context.trim().slice(0, MAX_CONTEXT_CHARS) : '',
          provider: route.provider,
          model: route.model,
          createdAt: existing && typeof existing.createdAt === 'number' ? existing.createdAt : now,
          updatedAt: now,
        }
        store.put(entry)
        writeDebug({ lastExplain: { word: entry.word, at: new Date().toISOString(), model: route.model } })
        return { cached: false, entry }
      })()
      inflight.set(inflightKey, task)
      try {
        return await task
      } finally {
        inflight.delete(inflightKey)
      }
    }

    async function handleRequest(req, res) {
      const url = new URL(req.url || '/', 'http://word-lens.local')
      if (!url.pathname.startsWith(ROUTE_PREFIX)) return sendJson(res, 404, { ok: false, error: 'not found' })
      const suffix = url.pathname.slice(ROUTE_PREFIX.length) || '/'
      const method = String(req.method || 'GET').toUpperCase()

      try {
        if (suffix === '/ping' && method === 'GET') {
          return sendJson(res, 200, {
            ok: true,
            version: PACKAGE_VERSION,
            count: store.count(),
            route: debugState.route,
            clientReady: debugState.clientReady,
            selftest: debugState.selftest,
            uptimeMs: Date.now() - Date.parse(debugState.startedAt),
          })
        }
        if (suffix === '/list' && method === 'GET') {
          const entries = store.list()
          return sendJson(res, 200, { ok: true, entries, count: entries.length })
        }
        if (suffix === '/explain' && method === 'POST') {
          const body = await readJsonBody(req)
          const word = normalizeWord(body.word)
          if (!word) return sendJson(res, 400, { ok: false, error: '请选择 1–' + MAX_WORD_CHARS + ' 个字符的词语' })
          const result = await explain(word, typeof body.context === 'string' ? body.context : '', body.force === true)
          return sendJson(res, 200, { ok: true, ...result })
        }
        if (suffix === '/delete' && method === 'POST') {
          const body = await readJsonBody(req)
          const key = typeof body.key === 'string' ? body.key : wordKey(body.word)
          if (!key) return sendJson(res, 400, { ok: false, error: '缺少要删除的词语' })
          const removed = store.remove(key)
          writeDebug({ lastDelete: { key, removed, at: new Date().toISOString() } })
          return sendJson(res, 200, { ok: true, removed, count: store.count() })
        }
        if (suffix === '/client-ready' && method === 'POST') {
          const body = await readJsonBody(req)
          const beacon = {
            at: new Date().toISOString(),
            href: typeof body.href === 'string' ? body.href.slice(0, 300) : '',
            userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
            clientVersion: typeof body.version === 'string' ? body.version.slice(0, 40) : '',
          }
          debugState.clientReady = beacon
          try {
            fs.mkdirSync(dataDir, { recursive: true })
            writeJsonAtomic(clientReadyPath, beacon)
          } catch {}
          writeDebug()
          logger('info', 'word-lens: client ready')
          return sendJson(res, 200, { ok: true })
        }
        return sendJson(res, 405, { ok: false, error: '不支持的请求：' + method + ' ' + suffix })
      } catch (error) {
        const status = Number(error && error.status) || 500
        const message = String((error && error.message) || '未知错误').slice(0, 400)
        debugState.lastError = { at: new Date().toISOString(), route: method + ' ' + suffix, status, message }
        writeDebug()
        logger(status >= 500 ? 'warn' : 'info', 'word-lens:', message)
        return sendJson(res, status, { ok: false, error: message })
      }
    }

    // 注册路由：重复注册（热重载）时不能让插件 apply 失败。
    ctx.effect(() => {
      let dispose = null
      try {
        dispose = ctx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler: handleRequest })
      } catch (error) {
        logger('warn', 'word-lens: route registration failed', error)
      }
      return () => {
        try { if (typeof dispose === 'function') dispose() } catch {}
      }
    }, 'dsh-word-lens: HTTP routes')

    // 启动自检：确认 llm 路由可用（24 小时内成功过就不再重复调用模型）。
    ctx.effect(() => {
      if (cfg.selftest === false) return () => {}
      const timer = setTimeout(() => {
        if (disposed) return
        runSelftest().catch(() => {})
      }, 2500)
      if (timer && typeof timer.unref === 'function') timer.unref()
      return () => clearTimeout(timer)
    }, 'dsh-word-lens: startup selftest')

    async function runSelftest() {
      let previous
      try { previous = readJsonSafe(selftestPath) } catch {}
      if (previous && previous.ok === true && previous.codeVersion === PACKAGE_VERSION && typeof previous.at === 'number' && Date.now() - previous.at < SELFTEST_TTL_MS) {
        debugState.selftest = Object.assign({ reused: true }, previous)
        writeDebug()
        return
      }
      const startedAt = Date.now()
      try {
        const route = await resolveRoute()
        const sample = await generateText('冒烟测试', '插件安装后的自动自检，可忽略。', route, 160)
        const record = {
          ok: true,
          codeVersion: PACKAGE_VERSION,
          at: Date.now(),
          ms: Date.now() - startedAt,
          provider: route.provider,
          model: route.model,
          sample: String(sample).slice(0, 160),
        }
        debugState.selftest = record
        try { writeJsonAtomic(selftestPath, record) } catch {}
      } catch (error) {
        debugState.selftest = {
          ok: false,
          at: Date.now(),
          ms: Date.now() - startedAt,
          error: String((error && error.message) || error).slice(0, 500),
        }
      }
      writeDebug()
    }

    writeDebug({ mountedAt: new Date().toISOString() })
    logger('info', 'word-lens: mounted; store at ' + store.storePath)

    ctx.effect(() => () => {
      disposed = true
      inflight.clear()
    }, 'dsh-word-lens: dispose')
  },
}
