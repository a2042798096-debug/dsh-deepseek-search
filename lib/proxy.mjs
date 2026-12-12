/**
 * DeepSeek 搜索 —— 可配置代理（网络出口层）。
 *
 * 为什么启用代理时要换成 undici 自己的 fetch：Node 自带的 global fetch 不接受
 * 外部 undici 的 dispatcher（两边的 kDispatch symbol 不同，传进去直接报
 * UND_ERR_INVALID_ARG）。因此代理生效时走 `undici.fetch(url, { ...init, dispatcher })`；
 * 代理未配置、或目标命中 bypass 时仍然走 global fetch，行为与旧版本完全一致。
 *
 * 配置来自 config.network（由 configureNetwork 注入），模块级单例缓存一个
 * ProxyAgent：配置指纹不变就复用，配置变了先 close 旧的再按需重建。超时与取消
 * 继续由调用方通过 init.signal 传入，本模块不自造超时（固定白名单探针除外）。
 */
import { toBooleanFlag } from './config.mjs'

/** 空网络配置（未启用代理）。 */
function emptyNetwork() {
  return {
    proxyURL: '',
    proxyTLSServername: '',
    proxyTLSInsecure: false,
    proxyBypass: '',
  }
}

/** 当前生效的网络配置（configureNetwork 规整后的副本）。 */
let activeNetwork = emptyNetwork()
/** bypass 列表（小写、去空、去重）。 */
let activeBypass = []
/** 缓存的 undici 运行时：{ key, undiciFetch, dispatcher }，配置指纹一致才复用。 */
let runtime = null
/** 进行中的运行时建立任务：{ key, promise }，避免并发请求重复建连接池。 */
let building = null
/** undici 是否可用（动态 import 失败后置 false）。 */
let undiciAvailable = true
/** 最近一次运行期警告（中文，供设置页展示；绝不含密码）。 */
let runtimeWarning = ''

/** 解析 http(s) 代理地址，非法或非 http(s)（socks 等）返回 null。 */
function parseProxyURL(value) {
  try {
    const url = new URL(String(value ?? ''))
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url
  } catch {
    return null
  }
}

function splitBypass(value) {
  const parts = String(value ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
  return [...new Set(parts)]
}

function configFingerprint() {
  return `${activeNetwork.proxyURL}\u0000${activeNetwork.proxyTLSServername}\u0000${activeNetwork.proxyTLSInsecure ? 'i' : ''}`
}

/** 把文本里可能出现的代理 userinfo 密码遮成 ••••（兜底，用于警告文案）。 */
function redactProxySecrets(text) {
  return String(text ?? '').replace(/\/\/([^/@\s]+)@/g, (match, userinfo) => {
    const colon = userinfo.indexOf(':')
    if (colon === -1) return match
    return `//${userinfo.slice(0, colon)}:••••@`
  })
}

function errorMessage(error) {
  const message = error instanceof Error ? error.message : String(error ?? '未知错误')
  return message.replace(/^Error:\s*/u, '').trim() || '未知错误'
}

/**
 * 注入 config.network（设置页保存后与插件启动时各调一次）。
 * 同步执行：只保存规整结果，并让配置指纹不一致的缓存运行时失效；
 * 真正的 ProxyAgent 建立推迟到下一次请求，这里不做任何 await。改配置无需重启。
 */
export function configureNetwork(network) {
  const source = network !== null && typeof network === 'object' && !Array.isArray(network) ? network : {}
  const proxyURL = typeof source.proxyURL === 'string' ? source.proxyURL.trim().slice(0, 500) : ''
  const next = emptyNetwork()
  if (proxyURL !== '' && parseProxyURL(proxyURL)) {
    next.proxyURL = proxyURL
    next.proxyTLSServername =
      typeof source.proxyTLSServername === 'string' ? source.proxyTLSServername.trim().slice(0, 200) : ''
    const insecure = toBooleanFlag(source.proxyTLSInsecure)
    next.proxyTLSInsecure = insecure === true
    next.proxyBypass = typeof source.proxyBypass === 'string' ? source.proxyBypass : ''
  }
  if (!next.proxyURL.startsWith('https://')) next.proxyTLSInsecure = false
  activeNetwork = next
  activeBypass = splitBypass(next.proxyBypass)
  if (runtime && runtime.key !== configFingerprint()) closeRuntime()
}

/** 关闭当前 dispatcher 并清缓存（配置保存后调用；下次请求按新配置重建）。 */
export function closeNetwork() {
  closeRuntime()
  building = null
  runtimeWarning = ''
}

function closeRuntime() {
  const current = runtime
  runtime = null
  if (!current) return
  try {
    const closing = current.dispatcher?.close?.()
    if (closing && typeof closing.catch === 'function') closing.catch(() => {})
  } catch {
    /* 关闭失败不影响下一次重建 */
  }
}

async function buildRuntime(key) {
  if (!activeNetwork.proxyURL) return null
  if (!undiciAvailable) return null
  let undici
  try {
    undici = await import('undici')
  } catch (error) {
    undiciAvailable = false
    runtimeWarning = `代理已启用但 undici 模块加载失败（${errorMessage(error)}），已退回直连访问。`
    return null
  }
  try {
    const options = { uri: activeNetwork.proxyURL }
    const proxyTls = {}
    if (activeNetwork.proxyTLSServername) proxyTls.servername = activeNetwork.proxyTLSServername
    if (activeNetwork.proxyTLSInsecure) proxyTls.rejectUnauthorized = false
    if (Object.keys(proxyTls).length > 0) options.proxyTls = proxyTls
    // ProxyAgent 会自动把 uri 里的 user:pass 转成 Proxy-Authorization 头。
    const dispatcher = new undici.ProxyAgent(options)
    runtime = { key, undiciFetch: undici.fetch, dispatcher }
    runtimeWarning = ''
    return runtime
  } catch (error) {
    runtimeWarning = redactProxySecrets(`代理配置无法建立连接池（${errorMessage(error)}），本次直连访问。`)
    return null
  }
}

async function getRuntime() {
  const key = configFingerprint()
  if (runtime && runtime.key === key) return runtime
  if (building && building.key === key) return await building.promise
  const task = { key, promise: null }
  task.promise = buildRuntime(key)
  building = task
  try {
    return await task.promise
  } finally {
    if (building === task) building = null
  }
}

/**
 * fetch 的替代入口，参数与 fetch 相同。未启用代理或目标命中 bypass 时直接
 * 走 globalThis.fetch（行为零变化）；否则用 undici 的 fetch + 缓存的 ProxyAgent。
 * 超时/取消由调用方在 init.signal 里传入。
 */
export async function networkRequest(url, init) {
  if (activeNetwork.proxyURL === '') return globalThis.fetch(url, init)
  const hostname = targetHostname(url)
  if (hostname !== '' && bypassesProxy(hostname, activeBypass)) return globalThis.fetch(url, init)
  const active = await getRuntime()
  if (!active) return globalThis.fetch(url, init)
  return active.undiciFetch(url, { ...init, dispatcher: active.dispatcher })
}

function targetHostname(url) {
  try {
    return new URL(String(url ?? '')).hostname.toLowerCase()
  } catch {
    return ''
  }
}

/**
 * bypass 匹配：逗号分隔列表已在外部拆成数组。支持 `example.com`（后缀匹配，含子域）、
 * `*.example.com`（含主域自身）与 `*`（全匹配）；空列表返回 false；不区分大小写。
 */
export function bypassesProxy(hostname, bypassList) {
  const host = String(hostname ?? '').trim().toLowerCase()
  if (host === '' || !Array.isArray(bypassList) || bypassList.length === 0) return false
  for (const raw of bypassList) {
    const pattern = String(raw ?? '').trim().toLowerCase()
    if (pattern === '') continue
    if (pattern === '*') return true
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(2)
      if (suffix !== '' && (host === suffix || host.endsWith(`.${suffix}`))) return true
      continue
    }
    if (host === pattern || host.endsWith(`.${pattern}`)) return true
  }
  return false
}

/** 当前网络出口的只读状态；任何字段都不含密码（只有 hasAuth 布尔）。 */
export function networkStatus() {
  return {
    enabled: Boolean(activeNetwork.proxyURL),
    undiciAvailable,
    warning: runtimeWarning,
    proxy: describeProxy(),
    bypass: [...activeBypass],
  }
}

function describeProxy() {
  const url = parseProxyURL(activeNetwork.proxyURL)
  if (!url) return null
  const secure = url.protocol === 'https:'
  return {
    scheme: secure ? 'https' : 'http',
    host: url.hostname,
    port: Number(url.port) || (secure ? 443 : 80),
    hasAuth: Boolean(url.username || url.password),
    servername: activeNetwork.proxyTLSServername,
    insecure: Boolean(activeNetwork.proxyTLSInsecure) && secure,
  }
}

/**
 * 连通性探针：只跑这组固定白名单（不接受外部传入的 URL，防 SSRF）。
 * 每个探针独立 12s 超时；失败只记录进结果，不向外抛。
 */
const PROBE_TARGETS = [
  { label: 'google-204', url: 'https://www.google.com/generate_204' },
  { label: 'cloudflare-trace', url: 'https://www.cloudflare.com/cdn-cgi/trace' },
  { label: 'ipify-exit-ip', url: 'https://api.ipify.org?format=json' },
]

const PROBE_TIMEOUT_MS = 12000

export async function probeNetwork() {
  const probes = []
  let exitIP = ''
  for (const target of PROBE_TARGETS) {
    const started = Date.now()
    const probe = { label: target.label, url: target.url, status: 0, elapsedMs: 0, error: '' }
    try {
      const response = await networkRequest(target.url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      })
      probe.status = response.status
      if (target.url.startsWith('https://api.ipify.org')) {
        try {
          const parsed = JSON.parse(await response.text())
          if (typeof parsed?.ip === 'string') exitIP = parsed.ip
        } catch {
          /* 出口 IP 解析失败不影响探针结果 */
        }
      }
    } catch (error) {
      probe.error = redactProxySecrets(errorMessage(error))
    } finally {
      probe.elapsedMs = Date.now() - started
    }
    probes.push(probe)
  }
  return {
    ok: probes.some((probe) => probe.status > 0 && probe.status < 400),
    probes,
    exitIP,
    warning: runtimeWarning,
  }
}
