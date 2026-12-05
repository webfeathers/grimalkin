/**
 * The client metadata fetch connects only to addresses it has checked.
 *
 * No database and no network: name resolution and the request are stubbed,
 * except in the one test where a local socket shows that the real request
 * connects to the pinned address without asking DNS.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { isPublicAddress, net, resetClientCache, resolveClient, type Pinned } from '../src/mcp/client-metadata.ts'

const callback = 'https://claude.ai/api/mcp/auth_callback'
const doc = (clientId: string) =>
  new Response(JSON.stringify({ client_id: clientId, client_name: 'Pinned', redirect_uris: [callback] }))
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } })

test('IPv6 is public only in global unicast, and never when it carries an internal IPv4 address', () => {
  for (const ip of ['::7f00:1', '::127.0.0.1', '0:0:0:0:0:ffff:7f00:1', '::ffff:169.254.169.254', '64:ff9b::a00:1',
    '2002:a00:1::', '2001::1', '2001:db8::1', 'fec0::1', '100::1', 'ff02::1', 'fe80::1%eth0']) {
    assert.equal(isPublicAddress(ip), false, ip)
  }
  for (const ip of ['2606:4700::1111', '2001:4860:4860::8888', '::ffff:93.184.216.34']) assert.ok(isPublicAddress(ip), ip)
})

test('each hop connects to the addresses that were checked, and DNS is asked once per name', async (t) => {
  const realResolve = net.resolve
  const lookups: string[] = []
  // A rebinding name answers publicly the first time and internally after that,
  // so a second lookup anywhere would end on loopback.
  net.resolve = async (host) => {
    lookups.push(host)
    if (host === 'internal.example') return ['10.0.0.7']
    return lookups.filter((h) => h === host).length === 1 ? ['93.184.216.34', '2606:4700::1111'] : ['127.0.0.1']
  }
  const requests: [string, Pinned[]][] = []
  try {
    resetClientCache()
    const get = t.mock.method(net, 'get', async (url: URL, pinned: Pinned[]) => {
      requests.push([url.href, pinned])
      return url.pathname === '/start.json' ? redirect('https://cdn.example/doc.json') : doc('https://client.example/start.json')
    })
    assert.deepEqual(await resolveClient('https://client.example/start.json'), { name: 'Pinned', redirectUris: [callback] })
    const both = [{ address: '93.184.216.34', family: 4 }, { address: '2606:4700::1111', family: 6 }]
    assert.deepEqual(requests, [['https://client.example/start.json', both], ['https://cdn.example/doc.json', both]])
    assert.deepEqual(lookups, ['client.example', 'cdn.example'])

    // A hop to a name with an internal address is refused before any request to it.
    requests.length = 0
    get.mock.mockImplementation(async (url: URL, pinned: Pinned[]) => {
      requests.push([url.href, pinned])
      return redirect('https://internal.example/latest/meta-data/')
    })
    assert.equal(await resolveClient('https://other.example/c.json'), null)
    assert.deepEqual(requests.map(([u]) => u), ['https://other.example/c.json'])
  } finally {
    net.resolve = realResolve
    resetClientCache()
  }
})

test('the real request connects to the pinned address and never resolves the name', { timeout: 10_000 }, async () => {
  let connections = 0
  const server = createServer((socket) => { connections++; socket.destroy() })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  try {
    // .invalid never resolves (RFC 6761), so reaching this socket at all means
    // the pinned address was used. The TLS handshake then fails, as it should.
    await assert.rejects(net.get(new URL(`https://pinned.invalid:${port}/c.json`),
      [{ address: '127.0.0.1', family: 4 }], AbortSignal.timeout(5000)))
    assert.equal(connections, 1)
  } finally {
    server.close()
  }
})

test('a name that never resolves still gives up within the timeout', { timeout: 5000 }, async () => {
  const realResolve = net.resolve
  const realTimeout = net.timeoutMs
  net.resolve = () => new Promise<string[]>(() => {})
  net.timeoutMs = 50
  // AbortSignal.timeout does not hold the event loop open; a running server
  // does, and this stands in for it.
  const keepAlive = setInterval(() => {}, 1000)
  try {
    resetClientCache()
    const started = Date.now()
    assert.equal(await resolveClient('https://slow.example/c.json'), null)
    assert.ok(Date.now() - started < 2000, 'resolution counts against the timeout')
  } finally {
    clearInterval(keepAlive)
    net.resolve = realResolve
    net.timeoutMs = realTimeout
    resetClientCache()
  }
})
