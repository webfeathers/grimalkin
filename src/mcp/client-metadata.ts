/**
 * Resolving a client from its Client ID Metadata Document (CIMD).
 *
 * The client_id IS the URL of a JSON document describing the client, so there
 * is nothing to register and no client table to keep. The cost is that
 * /authorize, which anyone on the internet can call, makes this server fetch a
 * URL of the caller's choosing. Everything here exists to keep that fetch
 * boring:
 *
 *   - https only, on the default port, to a public address. No loopback, no
 *     private ranges, no link-local (cloud metadata lives there). For IPv6,
 *     only global unicast counts, minus the ranges that carry an IPv4 address.
 *   - The name is resolved once, the answers are checked, and the connection
 *     is made to those checked addresses and nothing else. A DNS answer that
 *     changes between the check and the connect (rebinding) never reaches the
 *     socket, because the socket never asks DNS.
 *   - Redirects are followed by hand, a few at most, each hop resolved, checked
 *     and pinned the same way.
 *   - One timeout covers the whole chain, name resolution included, and the
 *     body is read up to a small cap and no further.
 *   - Results are cached briefly and new fetches draw on a global budget, so a
 *     flood of made-up client_ids cannot turn this server into a request cannon.
 */
import { lookup } from 'node:dns/promises'
import { request } from 'node:https'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'

export interface ResolvedClient {
  name: string
  redirectUris: string[]
}

const MAX_BYTES = 64 * 1024
const MAX_REDIRECTS = 3
const TIMEOUT_MS = 8000
const MAX_NAME_LENGTH = 120
const MAX_REDIRECT_URIS = 50

const CACHE_TTL_MS = 5 * 60_000
const CACHE_MAX = 100
/** New (uncached) documents fetched per minute, across all callers. */
const FETCH_BUDGET_PER_MINUTE = 30

/** An address that passed the check. The connection may use these and no others. */
export interface Pinned {
  address: string
  family: 4 | 6
}

/** Indirection so tests can stub name resolution and the request without touching the network. */
export const net = {
  resolve: async (hostname: string): Promise<string[]> =>
    (await lookup(hostname, { all: true })).map((a) => a.address),
  /** GET `url`, connecting only to `pinned`. The name is never resolved again. */
  get: (url: URL, pinned: Pinned[], signal: AbortSignal): Promise<Response> => pinnedGet(url, pinned, signal),
  /** For the whole redirect chain, name resolution included. */
  timeoutMs: TIMEOUT_MS,
}

/**
 * `https.request` with a `lookup` that answers from the checked addresses, so
 * the socket connects to exactly what was checked. TLS still verifies the
 * certificate against the hostname in the URL.
 */
function pinnedGet(url: URL, pinned: Pinned[], signal: AbortSignal): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      agent: false,
      signal,
      lookup: (_hostname, options, callback) => {
        if (options.all) callback(null, pinned)
        else callback(null, pinned[0]!.address, pinned[0]!.family)
      },
    }, (res) => {
      try {
        const status = res.statusCode ?? 0
        const headers = new Headers()
        for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!)
        const noBody = status === 204 || status === 205 || status === 304
        if (noBody) res.resume()
        const body = noBody ? null : Readable.toWeb(res)
        resolve(new Response(body, { status, headers }))
      } catch (err) {
        res.destroy()
        reject(err)
      }
    })
    req.on('error', reject)
    req.end()
  })
}

/** Rejects as soon as `signal` aborts, whether or not `promise` ever settles. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v) },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e) },
    )
  })
}

function ipv4IsPublic(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number) as [number, number]
  if (a === 0 || a === 10 || a === 127) return false
  if (a === 100 && b >= 64 && b <= 127) return false // CGNAT
  if (a === 169 && b === 254) return false // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && (b === 168 || b === 0)) return false
  if (a === 198 && (b === 18 || b === 19)) return false
  if (a >= 224) return false // multicast, reserved, broadcast
  return true
}

/**
 * The eight 16-bit groups of an IPv6 address, in any of its spellings
 * (compressed, full, or with a dotted IPv4 tail), or null.
 */
function ipv6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase().replace(/%.*$/, '') // drop a zone index
  const dotted = s.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/)
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number) as [number, number, number, number]
    if ([a, b, c, d].some((n) => n > 255)) return null
    s = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const halves = s.split('::')
  if (halves.length > 2) return null
  const parse = (part: string) => (part ? part.split(':').map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN)) : [])
  const head = parse(halves[0]!)
  const tail = halves.length === 2 ? parse(halves[1]!) : []
  const gap = halves.length === 2 ? 8 - head.length - tail.length : 0
  if (gap < 0 || (halves.length === 2 && gap === 0)) return null
  const groups = [...head, ...new Array<number>(gap).fill(0), ...tail]
  return groups.length === 8 && groups.every((g) => !Number.isNaN(g)) ? groups : null
}

function ipv6IsPublic(ip: string): boolean {
  const g = ipv6Groups(ip)
  if (!g) return false
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number]
  // ::ffff:0:0/96 is an IPv4 address in IPv6 clothing: judge the IPv4 address.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return ipv4IsPublic(`${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`)
  }
  // Only global unicast (2000::/3) is public. Everything else is loopback,
  // unspecified, IPv4-compatible (::/96), NAT64 (64:ff9b::/96), discard,
  // unique local (fc00::/7), link- or site-local (fe80::/9) or multicast.
  if ((g0 & 0xe000) !== 0x2000) return false
  if (g0 === 0x2001 && g1 < 0x0200) return false // IETF special purpose, Teredo (2001::/32) among them
  if (g0 === 0x2001 && g1 === 0x0db8) return false // documentation
  if (g0 === 0x2002) return false // 6to4: carries an IPv4 address
  return true
}

export function isPublicAddress(ip: string): boolean {
  const kind = isIP(ip)
  if (kind === 4) return ipv4IsPublic(ip)
  if (kind === 6) return ipv6IsPublic(ip)
  return false
}

/**
 * https, default port, no credentials, and every address the name has is
 * public. Returns the addresses to pin the connection to, or null.
 */
async function vet(url: URL, signal: AbortSignal): Promise<Pinned[] | null> {
  if (url.protocol !== 'https:' || url.port !== '' || url.username || url.password) return null
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const literal = isIP(host)
  if (literal) return isPublicAddress(host) ? [{ address: host, family: literal === 6 ? 6 : 4 }] : null
  let addresses: string[]
  try {
    addresses = await untilAborted(net.resolve(host), signal)
  } catch {
    return null
  }
  if (addresses.length === 0 || !addresses.every(isPublicAddress)) return null
  return addresses.map((address) => ({ address, family: isIP(address) === 6 ? 6 : 4 }))
}

async function readCapped(res: Response): Promise<string | null> {
  const declared = Number(res.headers.get('content-length') ?? 0)
  if (declared > MAX_BYTES) return null
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_BYTES) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function fetchDocument(clientId: string): Promise<ResolvedClient | null> {
  const signal = AbortSignal.timeout(net.timeoutMs)
  let url = new URL(clientId)

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const pinned = await vet(url, signal)
    if (!pinned) return null
    const res = await net.get(url, pinned, signal)

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      await res.body?.cancel().catch(() => undefined)
      if (!location) return null
      url = new URL(location, url)
      continue
    }
    if (!res.ok) return null

    const text = await readCapped(res)
    if (text === null) return null
    const doc = JSON.parse(text) as { client_id?: unknown; client_name?: unknown; redirect_uris?: unknown }
    if (typeof doc !== 'object' || doc === null) return null
    // The document must name itself: a document served at one URL cannot speak
    // for another client_id.
    if (doc.client_id !== clientId) return null

    const name =
      typeof doc.client_name === 'string' && doc.client_name.trim()
        ? doc.client_name.trim().slice(0, MAX_NAME_LENGTH)
        : new URL(clientId).hostname
    const redirectUris = Array.isArray(doc.redirect_uris)
      ? doc.redirect_uris.filter((u): u is string => typeof u === 'string').slice(0, MAX_REDIRECT_URIS)
      : []
    // No declared redirect URIs would leave the redirect unchecked against the client.
    if (redirectUris.length === 0) return null
    return { name, redirectUris }
  }
  return null
}

const cache = new Map<string, { at: number; client: ResolvedClient }>()
let budget = { windowStart: 0, used: 0 }

function takeFetchBudget(now: number): boolean {
  if (now - budget.windowStart >= 60_000) budget = { windowStart: now, used: 0 }
  if (budget.used >= FETCH_BUDGET_PER_MINUTE) return false
  budget.used++
  return true
}

/** For tests: forget cached clients and the spent budget. */
export function resetClientCache(): void {
  cache.clear()
  budget = { windowStart: 0, used: 0 }
}

/**
 * Resolve a client by its CIMD URL. Null means "not a client we can identify":
 * a bad URL, an address we will not fetch, an oversized or malformed document,
 * a document whose `client_id` is not this URL or that declares no
 * `redirect_uris`, or the fetch budget for this minute being spent.
 */
export async function resolveClient(clientId: string): Promise<ResolvedClient | null> {
  if (clientId.length > 2048) return null
  try {
    if (new URL(clientId).protocol !== 'https:') return null
  } catch {
    return null
  }

  const now = Date.now()
  const hit = cache.get(clientId)
  if (hit && now - hit.at < CACHE_TTL_MS) return hit.client

  if (!takeFetchBudget(now)) return null

  let client: ResolvedClient | null
  try {
    client = await fetchDocument(clientId)
  } catch {
    client = null
  }
  if (!client) return null

  // Only real clients are cached, so made-up client_ids cannot evict them.
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!)
  cache.set(clientId, { at: now, client })
  return client
}
