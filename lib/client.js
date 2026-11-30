/**
 * dsh-word-lens — 词语解释悬浮窗（client half）
 *
 * 纯 DOM 实现，不依赖 react：在页面右上侧常驻一个「词语解释」竖排贴片，
 * 选中回答里的文字后可直接解释；面板可展开/收起，不改变对话布局。
 * 所有词条由宿主插件持久化（~/.dsh/dsh-word-lens/store.json），换话题、开新话题都不会丢。
 */
window.__ModuleLoader__.load({
  id: 'dsh-word-lens',
  factory: function (require) {
    var module = { exports: {} }

    var VERSION = '1.0.0'
    var API_BASE = '/_dsh/word-lens'
    var UI_KEY = 'dsh-word-lens:ui'
    var CACHE_KEY = 'dsh-word-lens:cache'
    var ROOT_ID = 'dsh-word-lens-root'
    var STYLE_ID = 'dsh-word-lens-style'
    var MAX_WORD_CHARS = 60
    var MAX_CONTEXT_CHARS = 600
    var CACHE_LIMIT = 120
    var EXPLAIN_TIMEOUT_MS = 75000

    var state = {
      open: false,
      view: 'list',
      entries: [],
      count: 0,
      filter: '',
      hostState: 'unknown',
      hostError: '',
      listLoading: false,
      lastFetch: 0,
      detail: null,
      pendingDeleteKey: '',
      bubbleWord: '',
      bubbleContext: '',
      theme: 'light'
    }

    var refs = {}
    var inflight = {}
    var mounted = false
    var timers = {}
    var listeners = []
    var deleteTimer = null
    var toastTimer = null

    // ------------------------------------------------------------------ utils
    function normalizeWord(raw) {
      if (typeof raw !== 'string') return ''
      var word = raw.replace(/\s+/g, ' ').trim()
      word = word.replace(/^[\s"'“”‘’「」『』（）()\[\]【】《》<>·,，。！？!?;；:：]+/u, '')
      word = word.replace(/[\s"'“”‘’「」『』（）()\[\]【】《》<>·,，。！？!?;；:：]+$/u, '')
      if (!word) return ''
      return Array.from(word).slice(0, MAX_WORD_CHARS).join('')
    }

    function wordKey(word) {
      var clean = normalizeWord(word)
      if (!clean) return ''
      try { return clean.toLocaleLowerCase('zh-CN') } catch (e) { return clean.toLowerCase() }
    }

    function el(tag, className, text) {
      var node = document.createElement(tag)
      if (className) node.className = className
      if (text !== undefined && text !== null) node.textContent = text
      return node
    }

    function formatTime(ts) {
      var d = new Date(typeof ts === 'number' ? ts : Date.now())
      var now = new Date()
      var hh = ('0' + d.getHours()).slice(-2)
      var mm = ('0' + d.getMinutes()).slice(-2)
      if (d.toDateString() === now.toDateString()) return hh + ':' + mm
      return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hh + ':' + mm
    }

    function firstLine(text, limit) {
      var line = String(text || '').split('\n')[0].trim()
      return line.length > limit ? line.slice(0, limit) + '…' : line
    }

    function previewWord(word) {
      return word.length > 12 ? word.slice(0, 11) + '…' : word
    }

    function safeGetStorage(key) {
      try { return window.localStorage.getItem(key) } catch (e) { return null }
    }

    function safeSetStorage(key, value) {
      try { window.localStorage.setItem(key, value) } catch (e) {}
    }

    function readJsonStorage(key) {
      var raw = safeGetStorage(key)
      if (!raw) return null
      try { return JSON.parse(raw) } catch (e) { return null }
    }

    function saveUiState() {
      safeSetStorage(UI_KEY, JSON.stringify({ open: state.open, filter: state.filter }))
    }

    function loadUiState() {
      var saved = readJsonStorage(UI_KEY)
      if (saved && typeof saved === 'object') {
        state.open = saved.open === true
        state.filter = typeof saved.filter === 'string' ? saved.filter : ''
      }
      var cache = readJsonStorage(CACHE_KEY)
      if (cache && cache.entries && cache.entries.length) {
        state.entries = cache.entries.slice(0, CACHE_LIMIT)
        state.count = state.entries.length
      }
    }

    function saveCache() {
      safeSetStorage(CACHE_KEY, JSON.stringify({ savedAt: Date.now(), entries: state.entries.slice(0, CACHE_LIMIT) }))
    }

    function findEntry(key) {
      for (var i = 0; i < state.entries.length; i += 1) {
        if (state.entries[i].key === key) return state.entries[i]
      }
      return null
    }

    function upsertEntry(entry) {
      if (!entry || !entry.key) return
      var next = state.entries.filter(function (item) { return item.key !== entry.key })
      next.unshift(entry)
      next.sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0) })
      state.entries = next.slice(0, CACHE_LIMIT * 4)
      state.count = next.length
    }

    function removeEntry(key) {
      state.entries = state.entries.filter(function (item) { return item.key !== key })
      state.count = state.entries.length
      saveCache()
    }

    // ------------------------------------------------------------- theme aware
    function parseColor(value) {
      if (!value) return null
      var match = /rgba?\(([^)]+)\)/.exec(value)
      if (!match) return null
      var parts = match[1].split(',').map(function (part) { return parseFloat(part) })
      if (parts.length >= 4 && parts[3] === 0) return null
      return parts
    }

    function luminanceOf(node) {
      try {
        var parts = parseColor(window.getComputedStyle(node).backgroundColor)
        if (!parts) return null
        return (0.2126 * parts[0] + 0.7152 * parts[1] + 0.0722 * parts[2]) / 255
      } catch (e) {
        return null
      }
    }

    function detectTheme() {
      var lum = luminanceOf(document.body)
      if (lum === null) lum = luminanceOf(document.documentElement)
      if (lum === null) {
        try {
          if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark'
        } catch (e) {}
        return 'light'
      }
      return lum < 0.45 ? 'dark' : 'light'
    }

    function syncTheme() {
      state.theme = detectTheme()
      if (refs.root) refs.root.setAttribute('data-theme', state.theme)
    }

    // -------------------------------------------------------------------- CSS
    var CSS = [
      '.wl-root{position:fixed;inset:0;pointer-events:none;z-index:2147483000;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;line-height:1.6;color:#111827;--wl-bg:#ffffff;--wl-fg:#111827;--wl-muted:#6b7280;--wl-border:rgba(17,24,39,.12);--wl-soft:rgba(17,24,39,.05);--wl-accent:#2563eb;--wl-accent-soft:rgba(37,99,235,.1);--wl-danger:#dc2626;--wl-shadow:0 18px 48px rgba(15,23,42,.18),0 2px 8px rgba(15,23,42,.1)}',
      '.wl-root[data-theme="dark"]{color:#e5e7eb;--wl-bg:#1f2937;--wl-fg:#e5e7eb;--wl-muted:#9ca3af;--wl-border:rgba(255,255,255,.14);--wl-soft:rgba(255,255,255,.06);--wl-accent:#60a5fa;--wl-accent-soft:rgba(96,165,250,.16);--wl-danger:#f87171;--wl-shadow:0 18px 48px rgba(0,0,0,.5),0 2px 10px rgba(0,0,0,.35)}',
      '.wl-root *{box-sizing:border-box}',
      '.wl-fab{pointer-events:auto;position:fixed;right:0;top:46%;transform:translateY(-50%);display:flex;flex-direction:column;align-items:center;gap:6px;padding:10px 7px;border:1px solid var(--wl-border);border-right:none;border-radius:12px 0 0 12px;background:var(--wl-bg);color:var(--wl-fg);box-shadow:-4px 6px 22px rgba(15,23,42,.16);cursor:pointer;font:inherit;transition:transform .16s ease,box-shadow .16s ease}',
      '.wl-fab:hover{transform:translateY(-50%) translateX(-2px);box-shadow:-6px 8px 26px rgba(15,23,42,.22)}',
      '.wl-fab:focus-visible{outline:2px solid var(--wl-accent);outline-offset:2px}',
      '.wl-fab-glyph{font-size:15px;font-weight:700;line-height:1;color:var(--wl-accent)}',
      '.wl-fab-label{writing-mode:vertical-rl;letter-spacing:2px;font-size:10.5px;color:var(--wl-muted);user-select:none}',
      '.wl-fab-badge{min-width:16px;height:16px;padding:0 4px;border-radius:8px;background:var(--wl-accent);color:#fff;font-size:10px;line-height:16px;text-align:center;font-weight:600}',
      '.wl-root[data-count="0"] .wl-fab-badge{display:none}',
      '.wl-panel{pointer-events:auto;position:fixed;right:16px;top:50%;transform:translateY(-50%);width:380px;max-width:calc(100vw - 32px);max-height:min(72vh,660px);display:flex;flex-direction:column;background:var(--wl-bg);color:var(--wl-fg);border:1px solid var(--wl-border);border-radius:14px;box-shadow:var(--wl-shadow);overflow:hidden;font-size:13.5px}',
      '.wl-root[data-open="false"] .wl-panel{display:none}',
      '.wl-root[data-open="true"] .wl-fab{display:none}',
      '.wl-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px;border-bottom:1px solid var(--wl-border)}',
      '.wl-title{display:flex;align-items:baseline;gap:8px;font-weight:600;font-size:13.5px}',
      '.wl-count{font-weight:400;font-size:11px;color:var(--wl-muted)}',
      '.wl-head-actions{display:flex;gap:4px}',
      '.wl-icon-btn{border:none;background:transparent;color:var(--wl-muted);font:inherit;font-size:12px;padding:4px 7px;border-radius:7px;cursor:pointer}',
      '.wl-icon-btn:hover{background:var(--wl-soft);color:var(--wl-fg)}',
      '.wl-icon-btn:focus-visible{outline:2px solid var(--wl-accent);outline-offset:1px}',
      '.wl-search-row{padding:8px 12px 6px}',
      '.wl-search{width:100%;padding:7px 10px;border:1px solid var(--wl-border);border-radius:8px;background:var(--wl-soft);color:inherit;font:inherit;font-size:12.5px;outline:none}',
      '.wl-search:focus{border-color:var(--wl-accent);background:var(--wl-bg)}',
      '.wl-search::placeholder{color:var(--wl-muted)}',
      '.wl-body{flex:1;min-height:0;overflow:auto;padding:4px 8px 10px;overscroll-behavior:contain}',
      '.wl-body::-webkit-scrollbar{width:8px}',
      '.wl-body::-webkit-scrollbar-thumb{background:var(--wl-border);border-radius:4px}',
      '.wl-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px}',
      '.wl-item{display:flex;flex-direction:column;gap:2px;width:100%;text-align:left;border:none;background:transparent;color:inherit;font:inherit;padding:7px 9px;border-radius:8px;cursor:pointer}',
      '.wl-item:hover{background:var(--wl-soft)}',
      '.wl-item:focus-visible{outline:2px solid var(--wl-accent);outline-offset:-2px}',
      '.wl-item-word{font-weight:600;font-size:13px;color:var(--wl-accent)}',
      '.wl-item-preview{font-size:12px;color:var(--wl-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.wl-empty{padding:18px 12px;text-align:center;color:var(--wl-muted);font-size:12.5px}',
      '.wl-empty strong{color:var(--wl-fg);font-weight:600}',
      '.wl-offline{margin:8px 4px;padding:10px;border:1px dashed var(--wl-border);border-radius:9px;background:var(--wl-soft);font-size:12.5px}',
      '.wl-offline p{margin:0 0 8px}',
      '.wl-detail{padding:8px 4px 4px}',
      '.wl-detail-head{display:flex;align-items:center;gap:8px;margin-bottom:4px}',
      '.wl-back{border:none;background:transparent;color:var(--wl-muted);font:inherit;font-size:12px;padding:3px 5px;border-radius:6px;cursor:pointer}',
      '.wl-back:hover{background:var(--wl-soft);color:var(--wl-fg)}',
      '.wl-detail-word{margin:0;font-size:16px;font-weight:700;line-height:1.4;word-break:break-word}',
      '.wl-detail-meta{color:var(--wl-muted);font-size:11px;margin:2px 0 8px}',
      '.wl-loading{display:flex;align-items:center;gap:8px;color:var(--wl-muted);font-size:12.5px;padding:6px 2px}',
      '.wl-spinner{width:13px;height:13px;border:2px solid var(--wl-border);border-top-color:var(--wl-accent);border-radius:50%;animation:wl-spin .8s linear infinite;flex:none}',
      '@keyframes wl-spin{to{transform:rotate(360deg)}}',
      '.wl-error{margin:6px 0;padding:9px 10px;border-radius:8px;border:1px solid rgba(220,38,38,.28);background:rgba(220,38,38,.07);color:var(--wl-danger);font-size:12.5px;display:flex;align-items:flex-start;justify-content:space-between;gap:8px}',
      '.wl-error span{flex:1;word-break:break-word}',
      '.wl-text-btn{border:none;background:transparent;color:var(--wl-accent);font:inherit;font-size:12px;font-weight:600;padding:2px 4px;border-radius:6px;cursor:pointer;white-space:nowrap}',
      '.wl-text-btn:hover{background:var(--wl-accent-soft)}',
      '.wl-explanation{white-space:pre-wrap;word-break:break-word;font-size:13.5px;line-height:1.75;margin:2px 0 10px}',
      '.wl-ctx{margin:0 0 10px;border:1px solid var(--wl-border);border-radius:8px;overflow:hidden}',
      '.wl-ctx summary{padding:6px 9px;font-size:11.5px;color:var(--wl-muted);cursor:pointer;user-select:none;background:var(--wl-soft)}',
      '.wl-ctx div{padding:8px 9px;font-size:12px;color:var(--wl-muted);max-height:110px;overflow:auto;white-space:pre-wrap;word-break:break-word}',
      '.wl-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:2px}',
      '.wl-btn{border:1px solid var(--wl-border);background:transparent;color:var(--wl-fg);font:inherit;font-size:12px;padding:5px 9px;border-radius:8px;cursor:pointer}',
      '.wl-btn:hover{background:var(--wl-soft)}',
      '.wl-btn:focus-visible{outline:2px solid var(--wl-accent);outline-offset:1px}',
      '.wl-btn.danger{color:var(--wl-danger);border-color:rgba(220,38,38,.3)}',
      '.wl-btn.danger:hover{background:rgba(220,38,38,.08)}',
      '.wl-foot{padding:7px 12px;border-top:1px solid var(--wl-border);color:var(--wl-muted);font-size:10.5px;letter-spacing:.2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.wl-bubble{pointer-events:auto;position:fixed;z-index:2147483001;display:flex;background:var(--wl-accent);color:#fff;border-radius:9px;box-shadow:0 10px 26px rgba(15,23,42,.3);overflow:hidden}',
      '.wl-bubble[hidden]{display:none}',
      '.wl-bubble button{border:none;background:transparent;color:#fff;font:inherit;font-size:12.5px;font-weight:600;padding:7px 12px;cursor:pointer;white-space:nowrap}',
      '.wl-bubble button:hover{background:rgba(255,255,255,.14)}',
      '.wl-toast{pointer-events:none;position:fixed;left:50%;bottom:28px;transform:translateX(-50%);max-width:min(80vw,420px);padding:8px 14px;border-radius:9px;background:rgba(17,24,39,.92);color:#fff;font-size:12.5px;line-height:1.5;box-shadow:0 8px 24px rgba(15,23,42,.3);opacity:0;transition:opacity .16s ease}',
      '.wl-toast[data-visible="true"]{opacity:1}',
      '@media (max-width:520px){.wl-panel{right:12px;left:12px;width:auto;max-width:none;max-height:76vh}.wl-fab{top:40%}}'
    ].join('\n')

    function injectStyle() {
      if (document.getElementById(STYLE_ID)) return
      var style = el('style')
      style.id = STYLE_ID
      style.textContent = CSS
      document.head.appendChild(style)
    }

    // -------------------------------------------------------------------- DOM
    function buildUi() {
      var root = el('div', 'wl-root')
      root.id = ROOT_ID
      root.setAttribute('data-open', 'false')
      root.setAttribute('data-count', '0')
      root.setAttribute('data-theme', state.theme)

      var fab = el('button', 'wl-fab')
      fab.type = 'button'
      fab.setAttribute('data-act', 'toggle')
      fab.setAttribute('aria-label', '打开词语解释窗口（Alt+W）')
      fab.setAttribute('title', '词语解释（Alt+W）')
      fab.appendChild(el('span', 'wl-fab-glyph', '词'))
      fab.appendChild(el('span', 'wl-fab-label', '词语解释'))
      fab.appendChild(el('span', 'wl-fab-badge', '0'))
      root.appendChild(fab)

      var panel = el('section', 'wl-panel')
      panel.setAttribute('role', 'dialog')
      panel.setAttribute('aria-label', '词语解释窗口')
      panel.setAttribute('aria-hidden', 'true')

      var head = el('header', 'wl-head')
      var title = el('div', 'wl-title')
      title.appendChild(el('span', null, '词语解释'))
      var count = el('span', 'wl-count')
      title.appendChild(count)
      head.appendChild(title)
      var headActions = el('div', 'wl-head-actions')
      var refreshBtn = el('button', 'wl-icon-btn', '刷新')
      refreshBtn.type = 'button'
      refreshBtn.setAttribute('data-act', 'refresh')
      refreshBtn.setAttribute('title', '重新读取已保存的词语')
      var closeBtn = el('button', 'wl-icon-btn', '收起')
      closeBtn.type = 'button'
      closeBtn.setAttribute('data-act', 'close')
      closeBtn.setAttribute('title', '收起窗口（Esc），不中断对话')
      headActions.appendChild(refreshBtn)
      headActions.appendChild(closeBtn)
      head.appendChild(headActions)
      panel.appendChild(head)

      var searchRow = el('div', 'wl-search-row')
      var search = el('input', 'wl-search')
      search.type = 'search'
      search.placeholder = '搜索已保存词语，或输入新词后回车解释'
      search.setAttribute('aria-label', '搜索或输入词语')
      searchRow.appendChild(search)
      panel.appendChild(searchRow)

      var bodyWrap = el('div', 'wl-body')
      var list = el('ul', 'wl-list')
      var detail = el('div', 'wl-detail')
      detail.hidden = true
      bodyWrap.appendChild(list)
      bodyWrap.appendChild(detail)
      panel.appendChild(bodyWrap)

      var foot = el('footer', 'wl-foot', 'Alt+W 唤起 · Esc 收起 · 选中回答文字可快速解释')
      panel.appendChild(foot)
      root.appendChild(panel)

      var bubble = el('div', 'wl-bubble')
      bubble.hidden = true
      bubble.setAttribute('role', 'tooltip')
      var bubbleBtn = el('button')
      bubbleBtn.type = 'button'
      bubbleBtn.setAttribute('data-act', 'bubble-explain')
      bubble.appendChild(bubbleBtn)
      root.appendChild(bubble)

      var toast = el('div', 'wl-toast')
      toast.setAttribute('role', 'status')
      toast.setAttribute('aria-live', 'polite')
      root.appendChild(toast)

      document.body.appendChild(root)

      refs.root = root
      refs.fab = fab
      refs.badge = fab.querySelector('.wl-fab-badge')
      refs.panel = panel
      refs.count = count
      refs.search = search
      refs.list = list
      refs.detail = detail
      refs.bubble = bubble
      refs.bubbleBtn = bubbleBtn
      refs.toast = toast
    }

    // ----------------------------------------------------------------- render
    function render() {
      if (!refs.root) return
      refs.root.setAttribute('data-open', state.open ? 'true' : 'false')
      refs.root.setAttribute('data-count', state.count > 0 ? '1' : '0')
      refs.root.setAttribute('data-theme', state.theme)
      refs.badge.textContent = state.count > 99 ? '99+' : String(state.count || 0)
      refs.panel.setAttribute('aria-hidden', state.open ? 'false' : 'true')
      refs.count.textContent = state.count > 0 ? state.count + ' 个已保存' : ''
      if (document.activeElement !== refs.search && refs.search.value !== state.filter) {
        refs.search.value = state.filter
      }
      if (state.view === 'detail' && state.detail) {
        refs.list.hidden = true
        refs.detail.hidden = false
        renderDetail()
      } else {
        refs.list.hidden = false
        refs.detail.hidden = true
        renderList()
      }
    }

    function renderList() {
      var list = refs.list
      while (list.firstChild) list.removeChild(list.firstChild)

      if (state.hostState === 'offline') {
        var offline = el('li', 'wl-offline')
        offline.appendChild(el('p', null, state.hostError || '尚未连接到解释服务。'))
        var retry = el('button', 'wl-btn', '重新连接')
        retry.type = 'button'
        retry.setAttribute('data-act', 'retry-host')
        offline.appendChild(retry)
        list.appendChild(offline)
      } else if (state.hostState === 'checking') {
        var checking = el('li', 'wl-empty', '正在连接解释服务…')
        list.appendChild(checking)
      }

      var query = state.filter.trim().toLowerCase()
      var filtered = state.entries.filter(function (entry) {
        if (!query) return true
        return String(entry.word).toLowerCase().indexOf(query) >= 0
          || String(entry.explanation).toLowerCase().indexOf(query) >= 0
      })

      if (state.listLoading && filtered.length === 0) {
        var loadingRow = el('li', 'wl-loading')
        loadingRow.appendChild(el('span', 'wl-spinner'))
        loadingRow.appendChild(el('span', null, '正在读取已保存的词语…'))
        list.appendChild(loadingRow)
        return
      }

      if (filtered.length === 0) {
        var empty = el('li', 'wl-empty')
        if (query) {
          empty.textContent = '没有匹配「' + state.filter.trim() + '」的词条。'
        } else {
          empty.innerHTML = ''
          empty.appendChild(el('div', null, '还没有保存的词语。'))
          empty.appendChild(el('div', null, '选中回答里的文字，点「解释」即可保存。'))
        }
        list.appendChild(empty)
        return
      }

      filtered.forEach(function (entry) {
        var li = el('li')
        var item = el('button', 'wl-item')
        item.type = 'button'
        item.setAttribute('data-key', entry.key)
        item.setAttribute('title', entry.word)
        item.appendChild(el('span', 'wl-item-word', entry.word))
        item.appendChild(el('span', 'wl-item-preview', firstLine(entry.explanation, 52)))
        li.appendChild(item)
        list.appendChild(li)
      })
    }

    function renderDetail() {
      var detail = refs.detail
      var d = state.detail
      while (detail.firstChild) detail.removeChild(detail.firstChild)
      if (!d) return

      var head = el('div', 'wl-detail-head')
      var back = el('button', 'wl-back', '‹ 返回列表')
      back.type = 'button'
      back.setAttribute('data-act', 'back')
      head.appendChild(back)
      head.appendChild(el('h3', 'wl-detail-word', d.word))
      detail.appendChild(head)

      var meta = el('div', 'wl-detail-meta')
      if (d.entry) {
        meta.textContent = '更新于 ' + formatTime(d.entry.updatedAt) + (d.entry.model ? ' · ' + d.entry.model : '')
      } else if (d.loading) {
        meta.textContent = '一般需要几秒，请稍候'
      }
      if (meta.textContent) detail.appendChild(meta)

      if (d.loading) {
        var loadingRow = el('div', 'wl-loading')
        loadingRow.appendChild(el('span', 'wl-spinner'))
        loadingRow.appendChild(el('span', null, d.entry ? '正在重新生成解释…' : '正在生成解释…'))
        detail.appendChild(loadingRow)
      }

      if (d.error) {
        var errorRow = el('div', 'wl-error')
        errorRow.appendChild(el('span', null, d.error))
        var retry = el('button', 'wl-text-btn', '重试')
        retry.type = 'button'
        retry.setAttribute('data-act', 'retry-detail')
        errorRow.appendChild(retry)
        detail.appendChild(errorRow)
      }

      if (d.entry) {
        detail.appendChild(el('div', 'wl-explanation', d.entry.explanation))
        var context = d.context || d.entry.context
        if (context && context.trim()) {
          var ctx = el('details', 'wl-ctx')
          ctx.appendChild(el('summary', null, '出现语境'))
          ctx.appendChild(el('div', null, context.trim()))
          detail.appendChild(ctx)
        }
        var actions = el('div', 'wl-actions')
        var copyBtn = el('button', 'wl-btn', '复制解释')
        copyBtn.type = 'button'
        copyBtn.setAttribute('data-act', 'copy')
        var forceBtn = el('button', 'wl-btn', '重新解释')
        forceBtn.type = 'button'
        forceBtn.setAttribute('data-act', 'force')
        var deleteBtn = el('button', 'wl-btn danger', state.pendingDeleteKey === d.entry.key ? '确认删除' : '删除')
        deleteBtn.type = 'button'
        deleteBtn.setAttribute('data-act', 'delete')
        actions.appendChild(copyBtn)
        actions.appendChild(forceBtn)
        actions.appendChild(deleteBtn)
        detail.appendChild(actions)
      }
    }

    // -------------------------------------------------------------------- api
    function request(pathname, body, timeoutMs) {
      return new Promise(function (resolve, reject) {
        var controller = typeof AbortController === 'function' ? new AbortController() : null
        var settled = false
        var timer = window.setTimeout(function () {
          if (settled) return
          settled = true
          if (controller) { try { controller.abort() } catch (e) {} }
          reject(new Error('请求超时，请重试'))
        }, timeoutMs || 30000)
        var finish = function (fn, value) {
          if (settled) return
          settled = true
          window.clearTimeout(timer)
          fn(value)
        }
        var options = { method: body ? 'POST' : 'GET', credentials: 'same-origin', headers: {} }
        if (body) {
          options.headers['content-type'] = 'application/json'
          options.body = JSON.stringify(body)
        }
        if (controller) options.signal = controller.signal
        fetch(API_BASE + pathname, options).then(function (response) {
          return response.text().then(function (raw) {
            var data = null
            try { data = raw ? JSON.parse(raw) : null } catch (e) { data = null }
            if (!response.ok) {
              if (response.status === 401) throw new Error('页面认证已失效，请刷新页面后重试')
              throw new Error((data && data.error) || ('请求失败（HTTP ' + response.status + '）'))
            }
            if (!data || data.ok !== true) throw new Error((data && data.error) || '宿主返回了无效响应')
            return data
          })
        }).then(function (data) {
          finish(resolve, data)
        }, function (error) {
          if (error && error.name === 'AbortError') return finish(reject, new Error('请求超时，请重试'))
          finish(reject, new Error((error && error.message) || '无法连接解释服务'))
        })
      })
    }

    function initHost() {
      if (state.hostState === 'checking') return
      state.hostState = 'checking'
      state.hostError = ''
      render()
      request('/ping', null, 8000).then(function (data) {
        state.hostState = 'online'
        state.count = typeof data.count === 'number' ? data.count : state.count
        render()
        sendBeacon()
        refreshList(false)
      }, function (error) {
        state.hostState = 'offline'
        state.hostError = (error && error.message) || '尚未连接到解释服务。'
        render()
      })
    }

    function sendBeacon() {
      request('/client-ready', {
        version: VERSION,
        href: String(window.location.href || '').slice(0, 300)
      }, 8000).then(function () {}, function () {})
    }

    function refreshList(manual) {
      if (state.listLoading && !manual) return
      state.listLoading = true
      render()
      request('/list', null, 12000).then(function (data) {
        var entries = Array.isArray(data.entries) ? data.entries : []
        state.entries = entries
        state.count = typeof data.count === 'number' ? data.count : entries.length
        state.hostState = 'online'
        state.hostError = ''
        state.listLoading = false
        state.lastFetch = Date.now()
        saveCache()
        render()
      }, function (error) {
        state.listLoading = false
        state.hostState = 'offline'
        state.hostError = (error && error.message) || '读取词条失败，请重试。'
        render()
      })
    }

    // ---------------------------------------------------------------- actions
    function openPanel() {
      state.open = true
      saveUiState()
      syncTheme()
      if (state.hostState === 'unknown') initHost()
      else if (state.hostState === 'online' && Date.now() - state.lastFetch > 30000) refreshList(false)
      render()
    }

    function closePanel() {
      state.open = false
      hideBubble()
      saveUiState()
      render()
    }

    function togglePanel() {
      if (state.open) return closePanel()
      openPanel()
      if (!state.detail) focusSearch()
    }

    function focusSearch() {
      if (!refs.search) return
      try { refs.search.focus({ preventScroll: true }) } catch (e) { try { refs.search.focus() } catch (e2) {} }
    }

    function openDetail(key) {
      var entry = findEntry(key)
      if (!entry) return
      state.view = 'detail'
      state.detail = {
        word: entry.word,
        key: entry.key,
        context: entry.context || '',
        entry: entry,
        loading: false,
        error: ''
      }
      render()
    }

    function showToast(message, duration) {
      if (!refs.toast) return
      refs.toast.textContent = message
      refs.toast.setAttribute('data-visible', 'true')
      window.clearTimeout(toastTimer)
      toastTimer = window.setTimeout(function () {
        if (refs.toast) refs.toast.setAttribute('data-visible', 'false')
      }, duration || 2400)
    }

    function explainWord(word, context, force) {
      var clean = normalizeWord(word)
      if (!clean) {
        showToast('请先选中或输入 1–' + MAX_WORD_CHARS + ' 个字符的词语')
        return
      }
      var key = wordKey(clean)
      var existing = findEntry(key)
      var ctx = typeof context === 'string' ? context.trim().slice(0, MAX_CONTEXT_CHARS) : ''

      openPanel()
      state.view = 'detail'
      state.detail = {
        word: clean,
        key: key,
        context: ctx,
        entry: existing || null,
        loading: true,
        error: ''
      }
      render()

      var inflightKey = key + (force ? '|force' : '')
      if (inflight[inflightKey]) return
      var task = request('/explain', { word: clean, context: ctx, force: force === true }, EXPLAIN_TIMEOUT_MS)
      inflight[inflightKey] = task
      task.then(function (data) {
        delete inflight[inflightKey]
        var entry = data && data.entry
        if (!entry || !entry.key) throw new Error('宿主返回的条目无效')
        upsertEntry(entry)
        state.count = state.entries.length
        saveCache()
        if (state.detail && state.detail.key === key) {
          state.detail = {
            word: entry.word,
            key: entry.key,
            context: ctx || entry.context || '',
            entry: entry,
            loading: false,
            error: ''
          }
        }
        render()
        if (data.cached) showToast('「' + entry.word + '」之前已保存过，已直接显示')
      }, function (error) {
        delete inflight[inflightKey]
        if (state.detail && state.detail.key === key) {
          state.detail.loading = false
          state.detail.error = (error && error.message) || '生成解释失败，请重试。'
          if (!state.detail.entry && findEntry(key)) state.detail.entry = findEntry(key)
        }
        render()
      })
    }

    function retryDetail() {
      var d = state.detail
      if (!d) return
      explainWord(d.word, d.context, false)
    }

    function forceExplain() {
      var d = state.detail
      if (!d || !d.entry) return
      explainWord(d.entry.word, d.context || d.entry.context, true)
    }

    function deleteCurrent() {
      var d = state.detail
      if (!d || !d.entry) return
      var key = d.entry.key
      if (state.pendingDeleteKey !== key) {
        state.pendingDeleteKey = key
        window.clearTimeout(deleteTimer)
        deleteTimer = window.setTimeout(function () {
          state.pendingDeleteKey = ''
          render()
        }, 4000)
        render()
        showToast('再点一次「确认删除」即可删除该词条')
        return
      }
      state.pendingDeleteKey = ''
      window.clearTimeout(deleteTimer)
      request('/delete', { key: key }, 12000).then(function (data) {
        removeEntry(key)
        if (data && typeof data.count === 'number') state.count = data.count
        state.view = 'list'
        state.detail = null
        render()
        showToast('已删除该词条')
      }, function (error) {
        showToast((error && error.message) || '删除失败，请重试')
        render()
      })
    }

    function copyExplanation() {
      var d = state.detail
      if (!d || !d.entry) return
      var text = d.entry.explanation
      var done = function () { showToast('解释已复制到剪贴板') }
      var failed = function () { showToast('复制失败，请手动选择文字复制') }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, function () { legacyCopy(text, done, failed) })
      } else {
        legacyCopy(text, done, failed)
      }
    }

    function legacyCopy(text, done, failed) {
      try {
        var area = document.createElement('textarea')
        area.value = text
        area.setAttribute('readonly', 'readonly')
        area.style.position = 'fixed'
        area.style.left = '-9999px'
        document.body.appendChild(area)
        area.select()
        var ok = document.execCommand('copy')
        document.body.removeChild(area)
        if (ok) done()
        else failed()
      } catch (e) {
        failed()
      }
    }

    // ------------------------------------------------------------- selection
    function isEditable(node) {
      var current = node
      while (current && current !== document.body) {
        if (current.nodeType === 1) {
          var tag = current.tagName ? current.tagName.toUpperCase() : ''
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
          if (current.isContentEditable) return true
          var role = current.getAttribute ? current.getAttribute('role') : ''
          if (role === 'textbox') return true
        }
        current = current.parentElement
      }
      return false
    }

    function extractContext(node, word) {
      var current = node && node.nodeType === 1 ? node : (node ? node.parentElement : null)
      while (current && current !== document.body) {
        var text = (current.innerText || current.textContent || '').trim()
        if (text.length >= word.length && text.length <= 1200) return text.slice(0, MAX_CONTEXT_CHARS)
        current = current.parentElement
      }
      if (node) {
        var fallback = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim()
        if (fallback) return fallback.slice(0, MAX_CONTEXT_CHARS)
      }
      return ''
    }

    function hideBubble() {
      if (!refs.bubble) return
      refs.bubble.hidden = true
    }

    function showBubble(word, context, rect) {
      state.bubbleWord = word
      state.bubbleContext = context
      syncTheme()
      refs.bubbleBtn.textContent = '解释「' + previewWord(word) + '」'
      refs.bubble.hidden = false
      refs.bubble.style.visibility = 'hidden'
      var bw = refs.bubble.offsetWidth || 120
      var bh = refs.bubble.offsetHeight || 32
      var left = Math.min(Math.max(rect.left + rect.width / 2 - bw / 2, 8), window.innerWidth - bw - 8)
      var top = rect.bottom + 8
      if (top + bh > window.innerHeight - 8) top = Math.max(8, rect.top - bh - 8)
      refs.bubble.style.left = left + 'px'
      refs.bubble.style.top = top + 'px'
      refs.bubble.style.visibility = 'visible'
    }

    function checkSelection() {
      var selection = window.getSelection()
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return hideBubble()
      var text = selection.toString().replace(/\s+/g, ' ').trim()
      if (!text || text.length > MAX_WORD_CHARS) return hideBubble()
      var anchor = selection.anchorNode
      var anchorEl = anchor && anchor.nodeType === 1 ? anchor : anchor && anchor.parentElement
      if (!anchorEl) return hideBubble()
      if (refs.root && refs.root.contains(anchorEl)) return hideBubble()
      if (isEditable(anchorEl)) return hideBubble()
      var range
      try { range = selection.getRangeAt(0) } catch (e) { return hideBubble() }
      var rect = range.getBoundingClientRect()
      if (!rect || (rect.width === 0 && rect.height === 0)) return hideBubble()
      showBubble(text, extractContext(anchorEl, text), rect)
    }

    function scheduleSelectionCheck() {
      window.clearTimeout(timers.selection)
      timers.selection = window.setTimeout(checkSelection, 130)
    }

    // ---------------------------------------------------------------- events
    function onDocumentClick(event) {
      var target = event.target
      if (!target || !target.closest) return
      var actEl = target.closest('[data-act]')
      if (actEl && refs.root.contains(actEl)) {
        event.preventDefault()
        handleAction(actEl.getAttribute('data-act'))
        return
      }
      var item = target.closest('.wl-item[data-key]')
      if (item && refs.root.contains(item)) {
        event.preventDefault()
        openDetail(item.getAttribute('data-key'))
      }
    }

    function handleAction(action) {
      if (action === 'toggle') return togglePanel()
      if (action === 'close') return closePanel()
      if (action === 'refresh') return refreshList(true)
      if (action === 'back') {
        state.view = 'list'
        state.detail = null
        render()
        return
      }
      if (action === 'copy') return copyExplanation()
      if (action === 'force') return forceExplain()
      if (action === 'delete') return deleteCurrent()
      if (action === 'retry-detail') return retryDetail()
      if (action === 'retry-host') return initHost()
      if (action === 'bubble-explain') {
        hideBubble()
        return explainWord(state.bubbleWord, state.bubbleContext, false)
      }
    }

    function onKeyDown(event) {
      if (event.defaultPrevented) return
      var isAltW = event.altKey && (event.code === 'KeyW' || event.key === 'w' || event.key === 'W')
      if (isAltW) {
        if (event.repeat) return
        event.preventDefault()
        if (state.open) {
          // 再次按 Alt+W 收起窗口，行为与 Esc 一致。
          closePanel()
          return
        }
        var picked = currentPageSelection()
        openPanel()
        if (picked) explainWord(picked.word, picked.context, false)
        else focusSearch()
        return
      }
      if (event.key === 'Escape') {
        if (refs.bubble && !refs.bubble.hidden) {
          event.preventDefault()
          hideBubble()
          return
        }
        if (state.open) {
          // Esc 始终收起整个窗口（无论当前在列表还是详情）。
          event.preventDefault()
          closePanel()
        }
      }
    }

    function currentPageSelection() {
      var selection = window.getSelection()
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null
      var text = selection.toString().replace(/\s+/g, ' ').trim()
      if (!text || text.length > MAX_WORD_CHARS) return null
      var anchor = selection.anchorNode
      var anchorEl = anchor && anchor.nodeType === 1 ? anchor : anchor && anchor.parentElement
      if (!anchorEl || (refs.root && refs.root.contains(anchorEl)) || isEditable(anchorEl)) return null
      return { word: text, context: extractContext(anchorEl, text) }
    }

    function onMouseUp() { scheduleSelectionCheck() }

    function onKeyUp(event) {
      var key = event.key || ''
      if (key === 'Shift' || key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown') {
        scheduleSelectionCheck()
      }
    }

    function onScroll() { hideBubble() }
    function onResize() { hideBubble() }

    function onSearchInput() {
      state.filter = refs.search.value
      saveUiState()
      render()
    }

    function onSearchKeyDown(event) {
      if (event.key !== 'Enter') return
      var value = refs.search.value
      var clean = normalizeWord(value)
      if (!clean) {
        showToast('请输入要解释的词语')
        return
      }
      event.preventDefault()
      var key = wordKey(clean)
      var existing = findEntry(key)
      if (existing) {
        openDetail(key)
        return
      }
      explainWord(clean, '', false)
    }

    function bindEvents() {
      document.addEventListener('click', onDocumentClick, true)
      document.addEventListener('keydown', onKeyDown, true)
      document.addEventListener('keyup', onKeyUp, true)
      document.addEventListener('mouseup', onMouseUp, true)
      window.addEventListener('scroll', onScroll, true)
      window.addEventListener('resize', onResize, true)
      refs.search.addEventListener('input', onSearchInput)
      refs.search.addEventListener('keydown', onSearchKeyDown)
    }

    function unbindEvents() {
      document.removeEventListener('click', onDocumentClick, true)
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('keyup', onKeyUp, true)
      document.removeEventListener('mouseup', onMouseUp, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize, true)
      if (refs.search) {
        refs.search.removeEventListener('input', onSearchInput)
        refs.search.removeEventListener('keydown', onSearchKeyDown)
      }
      listeners.forEach(function (item) {
        try { item.target.removeEventListener(item.type, item.handler, item.options) } catch (e) {}
      })
      listeners = []
    }

    // ----------------------------------------------------------------- mount
    function mount() {
      if (mounted) return
      if (!document.body) {
        window.setTimeout(mount, 60)
        return
      }
      if (document.getElementById(ROOT_ID)) return
      mounted = true
      injectStyle()
      state.theme = detectTheme()
      buildUi()
      loadUiState()
      bindEvents()
      render()
      // 恢复上次展开状态（若有）后连接宿主；initHost 成功时会自动拉取列表。
      if (state.open) render()
      initHost()
      window.__dshWordLens = {
        version: VERSION,
        open: openPanel,
        close: closePanel,
        explain: function (word, context) { return explainWord(word, context || '', false) },
        refresh: function () { return refreshList(true) },
        getState: function () {
          return {
            open: state.open,
            view: state.view,
            count: state.count,
            hostState: state.hostState,
            entries: state.entries.slice(0, 20)
          }
        }
      }
    }

    function unmount() {
      if (!mounted) return
      mounted = false
      unbindEvents()
      if (refs.root && refs.root.parentNode) refs.root.parentNode.removeChild(refs.root)
      try { delete window.__dshWordLens } catch (e) { window.__dshWordLens = undefined }
      refs = {}
    }

    module.exports = {
      name: 'dsh-word-lens',
      inject: [],
      apply: function (ctx) {
        if (mounted) return
        if (document.body) mount()
        else document.addEventListener('DOMContentLoaded', mount, { once: true })
        try {
          if (ctx && typeof ctx.effect === 'function') {
            ctx.effect(function () {
              return function () { unmount() }
            }, 'dsh-word-lens: floating window')
          }
        } catch (e) {}
      },
      mount: mount,
      unmount: unmount
    }

    return module.exports
  }
});
