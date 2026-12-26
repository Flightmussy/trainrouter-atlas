#!/usr/bin/env node
/**
 * Conformance probe for the World Train Map MCP endpoint: what the MCP
 * specification and the directories that list MCP servers ask of a stateless,
 * read only, tools only Streamable HTTP server, checked against a running one.
 *
 *   node mcp/conformance.mjs                              the live endpoint, https://worldtrainmap.com/mcp
 *   node mcp/conformance.mjs http://127.0.0.1:8901/mcp    a local one (PORT=8901 node mcp/server.mjs)
 *   node mcp/conformance.mjs https://trainrouter.com/mcp  the address of the first registry entry
 *
 * Read only: the handshake, tools/list, one call of each tool and the error
 * paths, then the same for revision 2026-07-28. About 90 requests, 120 ms
 * apart, so a rate limit is never what fails. Exits 1 if a check fails.
 *
 * The checks of revision 2026-07-28 are asked only of a server that answers
 * `server/discover`, and the checks of what 1.1.0 added to the texts only of
 * a server of that version or later, so the probe also passes against the
 * 1.0.3 that was live until 1.1.0 (and says what it left out). The same holds
 * for the check of 1.1.1, that a tool description is a plain statement of
 * fact: Claude's Connectors Directory has the submitter confirm that tool
 * descriptions hold no instructions about model behaviour or other tools.
 * Written 26 December 2026 after Movie Scene Map's probe of 5 November.
 */
const URL_ = process.argv[2] || 'https://worldtrainmap.com/mcp'
/** The handshake revisions (what SDK 1.32 speaks), newest first. */
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07']
const EXPECTED_TOOLS = ['search_routes', 'get_route', 'famous_routes', 'routes_in_country', 'night_trains', 'city_pair', 'atlas_stats']
/** One honest call per tool, each with an answer the atlas is known to hold, and the field that answer must carry. */
const CALLS = {
  search_routes: [{ query: 'glacier', limit: 3 }, 'routes'],
  get_route: [{ id: 'glacier-express' }, 'route'],
  famous_routes: [{ limit: 5 }, 'routes'],
  routes_in_country: [{ country: 'CH' }, 'routes'],
  night_trains: [{ city: 'Vienna' }, 'routes'],
  city_pair: [{ from: 'London', to: 'Paris' }, 'legendaryRoutesOnThisCorridor'],
  atlas_stats: [{}, 'routes'],
}

const results = []
const ok = (name, pass, detail = '') => {
  results.push({ name, pass })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms))
let nextId = 1
async function post(body, headers = {}) {
  await pause(120)
  const res = await fetch(URL_, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'User-Agent': 'worldtrainmap-conformance/1.1 (+https://worldtrainmap.com/mcp-server/)', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    /* not JSON */
  }
  return { status: res.status, headers: res.headers, text, json }
}
const rpc = (method, params, headers) => post({ jsonrpc: '2.0', id: nextId++, method, ...(params ? { params } : {}) }, headers)
const init = (protocolVersion) =>
  rpc('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'worldtrainmap-conformance', version: '1.1.0' } })
const V0 = { 'MCP-Protocol-Version': VERSIONS[0] }
const parsed = (res) => {
  try {
    return JSON.parse(res?.content?.[0]?.text ?? 'null')
  } catch {
    return null
  }
}

console.log(`MCP conformance against ${URL_}\n`)

// ── the handshake and its versions ──────────────────────────────────────────
for (const v of VERSIONS) {
  const r = await init(v)
  ok(`initialize ${v} is echoed`, r.status === 200 && r.json?.result?.protocolVersion === v, `got ${r.json?.result?.protocolVersion ?? r.status}`)
}
const unknown = await init('2099-01-01')
ok('an unknown version is answered with the newest handshake revision', unknown.json?.result?.protocolVersion === VERSIONS[0], `got ${unknown.json?.result?.protocolVersion}`)

const first = await init(VERSIONS[0])
const info = first.json?.result?.serverInfo ?? {}
const instr = first.json?.result?.instructions ?? ''
/** What 1.1.0 added to the texts is asked of 1.1.0 and later only. */
const [major, minor, patch] = String(info.version ?? '0.0.0').split('.').map(Number)
const SINCE_1_1 = major > 1 || (major === 1 && minor >= 1)
/** Plain fact tool descriptions, and the guidance in the instructions, are asked of 1.1.1 and later only. */
const SINCE_1_1_1 = major > 1 || (major === 1 && (minor > 1 || (minor === 1 && patch >= 1)))
ok('serverInfo.name is worldtrainmap', info.name === 'worldtrainmap', `got ${info.name}`)
ok('serverInfo.version is semver', /^\d+\.\d+\.\d+$/.test(info.version ?? ''), `got ${info.version}`)
ok('capabilities declare tools', Boolean(first.json?.result?.capabilities?.tools))
ok('the instructions name World Train Map and ask for the route page as the source', instr.includes('World Train Map') && instr.includes('worldtrainmap.com'))
ok('answers are application/json', (first.headers.get('content-type') ?? '').startsWith('application/json'))
if (!SINCE_1_1) console.log(`This server is ${info.version}: the checks of what 1.1.0 added to the texts are left out.`)
else {
  ok('serverInfo.title is World Train Map', info.title === 'World Train Map', `got ${info.title}`)
  ok('serverInfo carries a description, the site page and two icons', Boolean(info.description) && /^https:\/\/worldtrainmap\.com\//.test(info.websiteUrl ?? '') && info.icons?.length === 2, `icons ${info.icons?.length ?? 0}`)
  ok('the instructions name all seven categories and hold no long dash', ['high-speed', 'classic', 'night', 'scenic', 'heritage', 'mountain', 'luxury'].every((c) => instr.includes(c)) && !/[\u2013\u2014]/.test(instr))
}
if (SINCE_1_1_1) ok('the instructions say which tool answers which question (all seven by name)', EXPECTED_TOOLS.every((n) => instr.includes(n)))

// ── notifications and ping ──────────────────────────────────────────────────
const note = await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, V0)
ok('a notification gets 202 and no body', note.status === 202 && note.text === '', `status ${note.status}`)
const ping = await rpc('ping', undefined, V0)
ok('ping answers an empty result', ping.status === 200 && ping.json?.result && Object.keys(ping.json.result).length === 0)

// ── tools/list and annotations ──────────────────────────────────────────────
const list = await rpc('tools/list', undefined, V0)
const INSTRUCTION = /\b(you|your|never call|do not|don't|must not|use it|use this|use for|use [a-z_]+ (to|for|with|first)|call it|call this|calling|best first call|treat as|take it from|omit to|try)\b/i
const tools = list.json?.result?.tools ?? []
ok(`tools/list returns the ${EXPECTED_TOOLS.length} tools in their order`, tools.map((t) => t.name).join() === EXPECTED_TOOLS.join(), `got ${tools.map((t) => t.name).join()}`)
for (const t of tools) {
  const a = t.annotations ?? {}
  ok(`${t.name}: title, description, object inputSchema, readOnlyHint true`, Boolean(t.title && t.description && t.inputSchema?.type === 'object') && a.readOnlyHint === true, JSON.stringify(a))
  if (SINCE_1_1) {
    const texts = [t.title ?? '', t.description ?? '', ...Object.values(t.inputSchema?.properties ?? {}).map((p) => p.description ?? '')]
    ok(`${t.name}: destructiveHint false, the title in its annotations, no long dash in its texts`, a.destructiveHint === false && a.title === t.title && !texts.some((x) => /[\u2013\u2014]/.test(x)))
  }
  if (SINCE_1_1_1) {
    // A description states what the tool returns. Guidance for the model and the names of the other tools belong
    // in the server's instructions (the directory's rule; the words are Movie Scene Map's list, plus a few).
    const texts = [t.description ?? '', ...Object.values(t.inputSchema?.properties ?? {}).map((p) => p.description ?? '')]
    const others = EXPECTED_TOOLS.filter((n) => n !== t.name && texts.some((x) => x.includes(n)))
    const said = texts.map((x) => x.match(INSTRUCTION)?.[0]).filter(Boolean)
    ok(`${t.name}: description is plain fact (no instruction, no other tool)`, !others.length && !said.length, [others.length && `names ${others.join(',')}`, said.length && `says "${said[0]}"`].filter(Boolean).join('; '))
  }
}

// ── one call of each tool ───────────────────────────────────────────────────
for (const [name, [args, field]] of Object.entries(CALLS)) {
  const t0 = Date.now()
  const r = await rpc('tools/call', { name, arguments: args }, V0)
  const ms = Date.now() - t0
  const res = r.json?.result ?? {}
  const out = parsed(res)
  ok(`${name}: succeeds, names its source and carries ${field}`, r.status === 200 && !res.isError && Boolean(out) && String(out.source ?? '').includes('worldtrainmap.com') && out[field] !== undefined && !out.error, `${ms} ms`)
}
const glacier = parsed((await rpc('tools/call', { name: 'get_route', arguments: { id: 'glacier-express' } }, V0)).json?.result)
ok('get_route gives the page of the route on worldtrainmap.com', glacier?.route?.url === 'https://worldtrainmap.com/routes/glacier-express/', `got ${glacier?.route?.url}`)

// ── error paths ─────────────────────────────────────────────────────────────
const bad = await rpc('tools/call', { name: 'get_route', arguments: {} }, V0)
ok('a missing argument is a tool error the model can read (isError, no protocol error)', bad.json?.result?.isError === true && !bad.json?.error)
const noRoute = parsed((await rpc('tools/call', { name: 'get_route', arguments: { id: 'orient' } }, V0)).json?.result)
ok('an unknown route id comes back with suggestions', Boolean(noRoute?.error) && Array.isArray(noRoute?.suggestions))
const noCountry = parsed((await rpc('tools/call', { name: 'routes_in_country', arguments: { country: 'Narnia' } }, V0)).json?.result)
ok('an unknown country is an error, not an empty list', Boolean(noCountry?.error) && noCountry?.routes === undefined)
const noTool = await rpc('tools/call', { name: 'no_such_tool', arguments: {} }, V0)
ok('an unknown tool is refused (a protocol error or a tool error)', noTool.json?.error?.code === -32602 || noTool.json?.result?.isError === true)
const noMethod = await rpc('completion/complete', undefined, V0)
ok('a method this server does not offer is -32601', noMethod.json?.error?.code === -32601)
const parse = await post('{not json')
ok('a body that is not JSON is 400 with -32700', parse.status === 400 && parse.json?.error?.code === -32700)
const badHeader = await rpc('ping', undefined, { 'MCP-Protocol-Version': '1999-01-01' })
ok('a version header nobody speaks is 400', badHeader.status === 400, `status ${badHeader.status}`)
const noHeader = await rpc('ping')
ok('no MCP-Protocol-Version header is still served', noHeader.status === 200)

// ── HTTP verbs and CORS ─────────────────────────────────────────────────────
await pause(120)
const get = await fetch(URL_, { method: 'GET', headers: { Accept: 'text/event-stream' } })
ok('GET is 405', get.status === 405, `status ${get.status}`)
if (SINCE_1_1) ok('the 405 names the allowed methods', /POST/.test(get.headers.get('allow') ?? ''), `Allow: ${get.headers.get('allow')}`)
await pause(120)
const opt = await fetch(URL_, {
  method: 'OPTIONS',
  headers: { Origin: 'https://claude.ai', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type, mcp-protocol-version' },
})
ok('OPTIONS preflight is 204 and open to any origin', opt.status === 204 && opt.headers.get('access-control-allow-origin') === '*', `status ${opt.status}`)
const corsHeaders = (opt.headers.get('access-control-allow-headers') ?? '').toLowerCase()
ok('the preflight allows Content-Type and MCP-Protocol-Version', corsHeaders.includes('content-type') && corsHeaders.includes('mcp-protocol-version'))

// ── revision 2026-07-28 (server 1.1.0 and later) ────────────────────────────
// No handshake: every request names its version and the client's capabilities in params._meta, HTTP mirrors the
// version, the method and the tool's name into headers, and every result says resultType.
const MODERN = '2026-07-28'
const META = (version = MODERN, extra = {}) => ({
  'io.modelcontextprotocol/protocolVersion': version,
  'io.modelcontextprotocol/clientInfo': { name: 'worldtrainmap-conformance', version: '1.1.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
  ...extra,
})
/** A well formed request of 2026-07-28; `over` replaces or removes (undefined) a header, `meta` the _meta object. */
const modern = (method, params = {}, { over = {}, meta = META() } = {}) => {
  const named = method === 'tools/call' ? String(params.name) : null
  const headers = { 'MCP-Protocol-Version': MODERN, 'Mcp-Method': method, ...(named !== null ? { 'Mcp-Name': named } : {}), ...over }
  for (const k of Object.keys(headers)) if (headers[k] === undefined) delete headers[k]
  return post({ jsonrpc: '2.0', id: nextId++, method, params: { ...params, ...(meta ? { _meta: meta } : {}) } }, headers)
}
const SERVER_KEY = 'io.modelcontextprotocol/serverInfo'
const disc = await modern('server/discover')
if (disc.status !== 200 || disc.json?.result?.resultType !== 'complete') {
  console.log(`\nThis server speaks the handshake revisions only (it answered server/discover with ${disc.status}${disc.json?.error ? `, ${disc.json.error.code}` : ''}): the checks of revision ${MODERN} are left out.`)
} else {
  console.log(`\nRevision ${MODERN}`)
  const d = disc.json.result
  ok('server/discover lists 2026-07-28 first, then the handshake revisions', JSON.stringify(d.supportedVersions) === JSON.stringify([MODERN, ...VERSIONS]), JSON.stringify(d.supportedVersions))
  ok('server/discover declares tools and gives the instructions of initialize', Boolean(d.capabilities?.tools) && d.instructions === instr)
  ok('server/discover promises no list changes (it offers no subscriptions/listen)', d.capabilities?.tools?.listChanged === undefined)
  ok('server/discover carries ttlMs and cacheScope public', Number.isInteger(d.ttlMs) && d.ttlMs >= 0 && d.cacheScope === 'public', `${d.ttlMs} ${d.cacheScope}`)
  ok('server/discover names the server in _meta exactly as initialize does', JSON.stringify(d._meta?.[SERVER_KEY]) === JSON.stringify(info))

  const mlist = await modern('tools/list')
  const ml = mlist.json?.result ?? {}
  ok('tools/list: resultType complete, ttlMs, cacheScope public, the server in _meta', mlist.status === 200 && ml.resultType === 'complete' && Number.isInteger(ml.ttlMs) && ml.cacheScope === 'public' && ml._meta?.[SERVER_KEY]?.name === info.name)
  ok('tools/list gives the same tools, in the same order, as a handshake revision', JSON.stringify(ml.tools) === JSON.stringify(tools))

  for (const [name, [args]] of Object.entries(CALLS)) {
    const legacy = await rpc('tools/call', { name, arguments: args }, V0)
    const r = await modern('tools/call', { name, arguments: args })
    const res = r.json?.result ?? {}
    ok(`${name}: resultType complete and the answer of a handshake revision`, r.status === 200 && res.resultType === 'complete' && !res.isError && JSON.stringify(res.content) === JSON.stringify(legacy.json?.result?.content) && res._meta?.[SERVER_KEY]?.version === info.version)
  }
  const mbad = await modern('tools/call', { name: 'get_route', arguments: {} })
  ok('a missing argument is a tool error with resultType complete', mbad.status === 200 && mbad.json?.result?.isError === true && mbad.json?.result?.resultType === 'complete')
  const mnoArgs = await modern('tools/call', { name: 'atlas_stats' })
  ok('a call without arguments is served when the tool takes none', mnoArgs.status === 200 && mnoArgs.json?.result?.resultType === 'complete' && !mnoArgs.json.result.isError)
  const mnoTool = await modern('tools/call', { name: 'no_such_tool', arguments: {} })
  ok('an unknown tool is protocol error -32602', mnoTool.json?.error?.code === -32602 && /Unknown tool/.test(mnoTool.json.error.message), `status ${mnoTool.status}`)
  const mOddArgs = await modern('tools/call', { name: 'atlas_stats', arguments: 'x' })
  ok('arguments that are no object are -32602', mOddArgs.json?.error?.code === -32602)
  const mOddName = await post({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name: { toString: 1 }, arguments: {}, _meta: META() } }, { 'MCP-Protocol-Version': MODERN, 'Mcp-Method': 'tools/call', 'Mcp-Name': '' })
  ok('a tool name that is no string is refused, and the server lives', mOddName.status === 400 || mOddName.json?.error?.code === -32602, `${mOddName.status} ${mOddName.json?.error?.code}`)

  const noVersion = await modern('tools/list', {}, { meta: { 'io.modelcontextprotocol/clientCapabilities': {} } })
  ok('a request whose _meta names no version is 400 with -32602', noVersion.status === 400 && noVersion.json?.error?.code === -32602, `${noVersion.status} ${noVersion.json?.error?.code}`)
  const noMeta = await modern('tools/list', {}, { meta: null })
  ok('a request with the header and no _meta is 400 with -32602', noMeta.status === 400 && noMeta.json?.error?.code === -32602, `${noMeta.status} ${noMeta.json?.error?.code}`)
  const noCaps = await modern('tools/list', {}, { meta: { 'io.modelcontextprotocol/protocolVersion': MODERN } })
  ok('a request without clientCapabilities is 400 with -32602', noCaps.status === 400 && noCaps.json?.error?.code === -32602, `${noCaps.status} ${noCaps.json?.error?.code}`)
  const differ = await modern('tools/list', {}, { over: { 'MCP-Protocol-Version': VERSIONS[0] } })
  ok('a version header that differs from the body is 400 with HeaderMismatch -32020', differ.status === 400 && differ.json?.error?.code === -32020, `${differ.status} ${differ.json?.error?.code}`)
  const noVersionHeader = await modern('tools/list', {}, { over: { 'MCP-Protocol-Version': undefined } })
  ok('a missing version header is 400 with -32020', noVersionHeader.status === 400 && noVersionHeader.json?.error?.code === -32020, `${noVersionHeader.status} ${noVersionHeader.json?.error?.code}`)
  const noMethodHeader = await modern('tools/list', {}, { over: { 'Mcp-Method': undefined } })
  ok('a missing Mcp-Method header is 400 with -32020', noMethodHeader.status === 400 && noMethodHeader.json?.error?.code === -32020, `${noMethodHeader.status} ${noMethodHeader.json?.error?.code}`)
  const wrongMethodHeader = await modern('tools/list', {}, { over: { 'Mcp-Method': 'tools/call' } })
  ok('an Mcp-Method header that differs from the body is 400 with -32020', wrongMethodHeader.status === 400 && wrongMethodHeader.json?.error?.code === -32020)
  const noName = await modern('tools/call', { name: 'atlas_stats', arguments: {} }, { over: { 'Mcp-Name': undefined } })
  ok('tools/call without Mcp-Name is 400 with -32020', noName.status === 400 && noName.json?.error?.code === -32020, `${noName.status} ${noName.json?.error?.code}`)
  const wrongName = await modern('tools/call', { name: 'atlas_stats', arguments: {} }, { over: { 'Mcp-Name': 'get_route' } })
  ok('an Mcp-Name header that differs from the body is 400 with -32020', wrongName.status === 400 && wrongName.json?.error?.code === -32020)
  const b64 = await modern('tools/call', { name: 'atlas_stats', arguments: {} }, { over: { 'Mcp-Name': `=?base64?${Buffer.from('atlas_stats').toString('base64')}?=` } })
  ok('an Mcp-Name written as base64 is read', b64.status === 200 && b64.json?.result?.resultType === 'complete', `status ${b64.status}`)

  const future = await modern('tools/list', {}, { over: { 'MCP-Protocol-Version': '2099-01-01' }, meta: META('2099-01-01') })
  const fe = future.json?.error ?? {}
  ok('a version it does not speak is 400 with UnsupportedProtocolVersion -32022 and the list', future.status === 400 && fe.code === -32022 && fe.data?.requested === '2099-01-01' && fe.data?.supported?.includes(MODERN) && fe.data.supported.includes(VERSIONS[0]), `${future.status} ${fe.code}`)
  const oldHeader = await rpc('ping', undefined, { 'MCP-Protocol-Version': '1999-01-01' })
  ok('an unknown version header on a request without _meta draws the same error', oldHeader.status === 400 && oldHeader.json?.error?.code === -32022 && Array.isArray(oldHeader.json.error.data?.supported))

  const mping = await modern('ping')
  ok('ping, which this revision does not have, is 404 with -32601', mping.status === 404 && mping.json?.error?.code === -32601, `${mping.status} ${mping.json?.error?.code}`)
  const mres = await modern('resources/list')
  ok('a method this server does not offer is 404 with -32601', mres.status === 404 && mres.json?.error?.code === -32601)

  const both = await rpc('initialize', { protocolVersion: VERSIONS[0], capabilities: {}, clientInfo: { name: 'worldtrainmap-conformance', version: '1.1.0' } }, { 'MCP-Protocol-Version': MODERN })
  ok('initialize is still answered, whatever header comes with it', both.status === 200 && both.json?.result?.protocolVersion === VERSIONS[0] && both.json.result.resultType === undefined)
  const named = await modern('tools/list', {}, { over: { 'MCP-Protocol-Version': VERSIONS[0] }, meta: META(VERSIONS[0]) })
  ok('a request that names a handshake revision in _meta is served as one', named.status === 200 && Array.isArray(named.json?.result?.tools) && named.json.result.resultType === undefined)
  const plain = await rpc('tools/list', undefined, V0)
  ok('a handshake revision still gets no resultType, ttlMs or _meta', plain.status === 200 && plain.json?.result && Object.keys(plain.json.result).join() === 'tools')
  const mnote = await post({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { _meta: META() } }, { 'MCP-Protocol-Version': MODERN, 'Mcp-Method': 'notifications/cancelled' })
  ok('a notification of this revision gets 202 and no body', mnote.status === 202 && mnote.text === '')
  ok('the preflight allows Mcp-Method and Mcp-Name', corsHeaders.includes('mcp-method') && corsHeaders.includes('mcp-name'))
}

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length} of ${results.length} checks pass${failed.length ? `; failing: ${failed.map((f) => f.name).join(' | ')}` : ''}`)
process.exit(failed.length ? 1 : 0)
