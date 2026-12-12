/**
 * 离线测试：用本地假代理，不访问公网。
 * 覆盖 network 配置规整（含脱敏回显防呆）、代理地址遮罩、bypass 匹配，
 * 以及经由本地假代理的端到端请求：绝对形式 GET 与 CONNECT 都会被记录并
 * 校验 Proxy-Authorization。适合在 CI 中运行：node test/proxy.test.mjs
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { Buffer } from 'node:buffer'
import {
  applyConfigPatch,
  defaultConfig,
  maskProxyURL,
  normalizeConfig,
  publicConfig,
} from '../lib/config.mjs'
import {
  bypassesProxy,
  closeNetwork,
  configureNetwork,
  networkRequest,
  networkStatus,
} from '../lib/proxy.mjs'

let passed = 0

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok ${passed} - ${name}`)
  } catch (error) {
    console.error(`not ok - ${name}`)
    throw error
  }
}

/* ------------------------------------------------------------------ */
/* 配置层                                                              */
/* ------------------------------------------------------------------ */

await test('network 字段默认值与非法 proxyURL 被忽略并有中文警告', () => {
  assert.deepEqual(defaultConfig().network, {
    proxyURL: '',
    proxyTLSServername: '',
    proxyTLSInsecure: false,
    proxyBypass: '',
  })

  const socks = normalizeConfig({ network: { proxyURL: 'socks5://127.0.0.1:1080', proxyBypass: 'x.com' } })
  assert.equal(socks.config.network.proxyURL, '')
  assert.equal(socks.config.network.proxyBypass, '')
  assert.ok(socks.warnings.some((warning) => warning.includes('代理地址') && warning.includes('socks')))

  const garbage = normalizeConfig({ network: { proxyURL: '完全不是URL' } })
  assert.equal(garbage.config.network.proxyURL, '')
  assert.ok(garbage.warnings.some((warning) => warning.includes('http(s)')))
})

await test('network 规整：https 保留 insecure，http 强制 false，bypass 去重转小写', () => {
  const secure = normalizeConfig({
    network: { proxyURL: 'https://u:pw123456@proxy.example.com:2227', proxyTLSServername: 'sni.example.com', proxyTLSInsecure: true },
  })
  assert.equal(secure.config.network.proxyTLSServername, 'sni.example.com')
  assert.equal(secure.config.network.proxyTLSInsecure, true)

  const plain = normalizeConfig({
    network: { proxyURL: 'http://u:p@127.0.0.1:8888', proxyTLSInsecure: true, proxyBypass: 'CN.Bing.com, baidu.com,,cn.bing.com' },
  })
  assert.equal(plain.config.network.proxyTLSInsecure, false)
  assert.equal(plain.config.network.proxyBypass, 'cn.bing.com,baidu.com')
})

await test('脱敏回显（含 •）绝不落盘：normalizeConfig 忽略、applyConfigPatch 保留原值', () => {
  const fromDisk = normalizeConfig({ network: { proxyURL: 'https://u:••••@h.example.com:2227' } })
  assert.equal(fromDisk.config.network.proxyURL, '')
  assert.ok(fromDisk.warnings.some((warning) => warning.includes('脱敏回显')))

  const base = normalizeConfig({ network: { proxyURL: 'https://u:pw123456@proxy.example.com:2227' } }).config
  const patched = applyConfigPatch(base, { network: { proxyURL: 'https://u:••••@proxy.example.com:2227' } })
  assert.equal(patched.config.network.proxyURL, 'https://u:pw123456@proxy.example.com:2227')
  assert.ok(patched.warnings.some((warning) => warning.includes('已保留原有代理地址')))
})

await test('applyConfigPatch 能改 network、能清空 network', () => {
  const patched = applyConfigPatch(defaultConfig(), {
    network: { proxyURL: 'https://a:b@h.example.com:8080', proxyTLSServername: 'sni', proxyTLSInsecure: true, proxyBypass: 'A.com,a.com, x.com ' },
  })
  assert.equal(patched.config.network.proxyURL, 'https://a:b@h.example.com:8080')
  assert.equal(patched.config.network.proxyTLSServername, 'sni')
  assert.equal(patched.config.network.proxyTLSInsecure, true)
  assert.equal(patched.config.network.proxyBypass, 'a.com,x.com')

  const cleared = applyConfigPatch(patched.config, { network: { proxyURL: '' } })
  assert.equal(cleared.config.network.proxyURL, '')
  assert.equal(cleared.config.network.proxyTLSServername, '')
  assert.equal(cleared.config.network.proxyTLSInsecure, false)
  assert.equal(cleared.config.network.proxyBypass, '')
})

await test('publicConfig 里代理密码被遮成 •••• 且不出现原密码', () => {
  const config = normalizeConfig({
    network: { proxyURL: 'https://u:pw123456@proxy.example.com:2227', proxyTLSServername: 'sni.example.com', proxyBypass: 'baidu.com' },
  }).config
  const masked = publicConfig(config)
  assert.equal(masked.network.proxyURL, 'https://u:••••@proxy.example.com:2227')
  assert.equal(masked.network.hasPassword, true)
  assert.equal(masked.network.proxyTLSServername, 'sni.example.com')
  assert.equal(masked.network.proxyBypass, 'baidu.com')
  assert.equal(JSON.stringify(masked).includes('pw123456'), false)

  const plain = publicConfig(defaultConfig())
  assert.equal(plain.network.hasPassword, false)
  assert.equal(plain.network.proxyURL, '')
})

/* ------------------------------------------------------------------ */
/* maskProxyURL 与 bypassesProxy                                       */
/* ------------------------------------------------------------------ */

await test('maskProxyURL：有/无 userinfo、百分号转义、非法输入', () => {
  assert.equal(maskProxyURL('https://user:pw@example.com:8080'), 'https://user:••••@example.com:8080')
  assert.equal(maskProxyURL('http://127.0.0.1:2227'), 'http://127.0.0.1:2227')
  assert.equal(maskProxyURL('http://onlyuser@127.0.0.1:2227'), 'http://onlyuser@127.0.0.1:2227')
  assert.equal(maskProxyURL('https://us%40er:p%40ss@127.0.0.1:2227'), 'https://us%40er:••••@127.0.0.1:2227')
  assert.equal(maskProxyURL('https://u:pw@127.0.0.1:2227/path?x=1'), 'https://u:••••@127.0.0.1:2227/path?x=1')
  assert.equal(maskProxyURL('乱串不是URL'), '')
  assert.equal(maskProxyURL(''), '')
  assert.equal(maskProxyURL(null), '')
  assert.equal(maskProxyURL(undefined), '')
})

await test('bypassesProxy：后缀、子域、*. 前缀、* 全匹配、大小写、空列表', () => {
  assert.equal(bypassesProxy('cn.bing.com', ['cn.bing.com']), true)
  assert.equal(bypassesProxy('bing.com', ['bing.com']), true)
  assert.equal(bypassesProxy('www.bing.com', ['bing.com']), true)
  assert.equal(bypassesProxy('notbing.com', ['bing.com']), false)
  assert.equal(bypassesProxy('a.b.example.com', ['*.example.com']), true)
  assert.equal(bypassesProxy('example.com', ['*.example.com']), true)
  assert.equal(bypassesProxy('anything.example.io', ['*']), true)
  assert.equal(bypassesProxy('CN.Bing.COM', ['cn.bing.com']), true)
  assert.equal(bypassesProxy('cn.bing.com', ['CN.Bing.COM']), true)
  assert.equal(bypassesProxy('example.com', []), false)
  assert.equal(bypassesProxy('', ['*']), false)
})

/* ------------------------------------------------------------------ */
/* 端到端：本地假代理（node:net）+ 本地 origin（node:http）              */
/* ------------------------------------------------------------------ */

function startOriginServer() {
  return new Promise((resolve) => {
    let hits = 0
    const server = http.createServer((_request, response) => {
      hits += 1
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ pong: true, origin: server.address().port }))
    })
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        hitCount: () => hits,
      })
    })
  })
}

/**
 * 假代理：记录每个 TCP 连接与解析出的请求行/Proxy-Authorization。
 * 绝对形式 GET 转发给本地 origin 并回传响应；CONNECT 回 200 后立即断开，
 * 让上层在 TLS 握手阶段失败（全程不联网）。
 */
function startFakeProxyServer() {
  const state = { connections: 0, requests: [] }
  const server = net.createServer((socket) => {
    state.connections += 1
    let buffer = Buffer.alloc(0)
    let headParsed = false
    socket.on('data', (chunk) => {
      if (headParsed) return
      buffer = Buffer.concat([buffer, chunk])
      const end = buffer.indexOf('\r\n\r\n')
      if (end === -1) {
        if (buffer.length > 16384) socket.destroy()
        return
      }
      headParsed = true
      const head = buffer.subarray(0, end).toString('latin1')
      const [requestLine, ...headerLines] = head.split('\r\n')
      const [method, target] = requestLine.split(' ')
      const authLine = headerLines.find((line) => line.toLowerCase().startsWith('proxy-authorization:'))
      const proxyAuth = authLine ? authLine.slice('proxy-authorization:'.length).trim() : ''
      state.requests.push({ method, target, proxyAuth })
      if (method === 'CONNECT') {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        socket.end()
        return
      }
      // 绝对形式 GET：把请求转发给真正的本地 origin，再把响应原样回传。
      const upstream = http.get(target, (upstreamResponse) => {
        const chunks = []
        upstreamResponse.on('data', (part) => chunks.push(part))
        upstreamResponse.on('end', () => {
          const body = Buffer.concat(chunks)
          socket.write(
            `HTTP/1.1 ${upstreamResponse.statusCode} OK\r\n` +
              `content-type: ${upstreamResponse.headers['content-type'] ?? 'application/octet-stream'}\r\n` +
              `content-length: ${body.length}\r\nconnection: close\r\n\r\n`,
          )
          socket.end(body)
        })
      })
      upstream.on('error', () => socket.destroy())
    })
    socket.on('error', () => {
      /* 上层断开是预期行为 */
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, state }))
  })
}

async function closeServer(server) {
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
}

await test('端到端：undici 走假代理访问本地 origin（绝对形式 GET + CONNECT + Basic 认证）', async () => {
  const origin = await startOriginServer()
  const proxy = await startFakeProxyServer()
  const expectedAuth = `Basic ${Buffer.from('u:sup3rsecret').toString('base64')}`
  try {
    configureNetwork({
      proxyURL: `http://u:sup3rsecret@127.0.0.1:${proxy.port}`,
      proxyBypass: 'bypass.example',
    })
    const status = networkStatus()
    assert.equal(status.enabled, true)
    assert.equal(status.undiciAvailable, true)
    assert.deepEqual(status.proxy, {
      scheme: 'http',
      host: '127.0.0.1',
      port: proxy.port,
      hasAuth: true,
      servername: '',
      insecure: false,
    })
    assert.deepEqual(status.bypass, ['bypass.example'])
    assert.equal(JSON.stringify(status).includes('sup3rsecret'), false)

    // (a) http 目标：undici 发绝对形式 GET，假代理转发到 origin，响应应原样到达。
    const response = await networkRequest(`http://127.0.0.1:${origin.port}/ping`)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.pong, true)
    assert.equal(body.origin, origin.port)
    assert.equal(origin.hitCount(), 1)
    const forwarded = proxy.state.requests.find((entry) => entry.method === 'GET')
    assert.ok(forwarded, '假代理应收到绝对形式 GET')
    assert.equal(forwarded.target, `http://127.0.0.1:${origin.port}/ping`)
    assert.equal(forwarded.proxyAuth, expectedAuth)

    // (b) https 目标：undici 发 CONNECT；假代理回 200 后立刻断开，握手必然失败。
    await assert.rejects(() => networkRequest(`https://127.0.0.1:${origin.port}/ping`))
    const connected = proxy.state.requests.find((entry) => entry.method === 'CONNECT')
    assert.ok(connected, '假代理应收到 CONNECT')
    assert.equal(connected.target, `127.0.0.1:${origin.port}`)
    assert.equal(connected.proxyAuth, expectedAuth)
    assert.equal(origin.hitCount(), 1) // CONNECT 隧道没打通，origin 不应被再次命中
  } finally {
    closeNetwork()
    await closeServer(proxy.server)
    await closeServer(origin.server)
  }
})

await test('bypass 命中：假代理不应收到任何新连接', async () => {
  const origin = await startOriginServer()
  const proxy = await startFakeProxyServer()
  try {
    configureNetwork({
      proxyURL: `http://u:sup3rsecret@127.0.0.1:${proxy.port}`,
      proxyBypass: '127.0.0.1',
    })
    const before = proxy.state.connections
    const response = await networkRequest(`http://127.0.0.1:${origin.port}/ping`)
    const body = await response.json()
    assert.equal(body.pong, true)
    assert.equal(origin.hitCount(), 1)
    assert.equal(proxy.state.connections, before)
    assert.equal(proxy.state.requests.length, 0)
  } finally {
    closeNetwork()
    await closeServer(proxy.server)
    await closeServer(origin.server)
  }
})

await test('configureNetwork 兜底：非法 proxyURL（socks）等于未启用，closeNetwork 后可重置', () => {
  configureNetwork({ proxyURL: 'socks5://127.0.0.1:1080' })
  assert.equal(networkStatus().enabled, false)
  assert.equal(networkStatus().proxy, null)
  configureNetwork({ proxyURL: 'https://u:p@127.0.0.1:2227', proxyTLSServername: 'sni.example.com' })
  assert.equal(networkStatus().enabled, true)
  assert.equal(networkStatus().proxy.servername, 'sni.example.com')
  closeNetwork()
  configureNetwork(undefined)
  assert.equal(networkStatus().enabled, false)
  assert.equal(networkStatus().bypass.length, 0)
})

console.log(`\nPROXY TEST PASSED (${passed} tests)`)
