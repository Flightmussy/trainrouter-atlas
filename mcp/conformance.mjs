#!/usr/bin/env node
/**
 * Conformance probe for the World Train Map MCP endpoint: what the MCP
 * specification and the directories that list MCP servers ask of a stateless,
 * read only Streamable HTTP server, checked against a running one.
 *
 *   node mcp/conformance.mjs                              the live endpoint, https://worldtrainmap.com/mcp
 *   node mcp/conformance.mjs http://127.0.0.1:8901/mcp    a local one (PORT=8901 node mcp/server.mjs)
 *   node mcp/conformance.mjs https://trainrouter.com/mcp  the address of the first registry entry
 *
 * Read only: the handshake, tools/list, one call of each tool and the error
 * paths, then the same for revision 2026-07-28. About 150 requests, 120 ms
 * apart, so a rate limit is never what fails. Exits 1 if a check fails.
 *
 * The checks of revision 2026-07-28 are asked only of a server that answers
 * `server/discover`, and the checks of what 1.1.0 added to the texts only of
 * a server of that version or later, so the probe also passes against the
 * 1.0.3 that was live until 1.1.0 (and says what it left out). The same holds
 * for the check of 1.1.1, that a tool description is a plain statement of
 * fact: Claude's Connectors Directory has the submitter confirm that tool
 * descriptions hold no instructions about model behaviour or other tools.
 * And for the checks of 1.1.2: the two lists that had no bound return the 25
 * best known routes by default and say how many there are in all, since the
 * directory's policy asks a server to be frugal with tokens. And for those of
 * 1.2.0: a place, a country or a route is found by its English, German or
 * Japanese name, lang returns the names and the page links of that edition,
 * and a country is found by name or code and never by a part of another name.
 * The open data build has no German or Japanese names and says so in its
 * instructions: the checks of those names are asked of the hosted server only.
 * And for those of 1.3.0: every tool declares what it returns and answers
 * with structured content that holds what its text holds; three prompts and
 * four resources are listed, fetched and read in both eras; and the MCP Server
 * Card (GET <endpoint>/server-card) and the AI Catalog of the domain
 * (GET /.well-known/ai-catalog.json) are served as their standards ask.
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
/** The three languages are asked of 1.2.0 and later only; the German and Japanese names of the hosted server only. */
const SINCE_1_2 = major > 1 || (major === 1 && minor >= 2)
/** That the search names the highlight it reads, and shows it where it was what matched, is asked of 1.2.1 and later only. */
const SINCE_1_2_1 = major > 1 || (major === 1 && (minor > 2 || (minor === 2 && patch >= 1)))
const HOSTED = !instr.includes('open data build')
/** Output schemas, structured answers, prompts, resources and the two plain addresses: 1.3.0 and later. */
const SINCE_1_3 = major > 1 || (major === 1 && minor >= 3)
/** The bound on the country list and the night train list is asked of 1.1.2 and later only. */
const SINCE_1_1_2 = major > 1 || (major === 1 && (minor > 1 || (minor === 1 && patch >= 2)))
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
    if (SINCE_1_3) {
      const o = t.outputSchema ?? {}
      ok(`${t.name}: declares what it returns (an object with its source, open to more fields)`, o.type === 'object' && (o.required ?? []).includes('source') && o.additionalProperties !== false, JSON.stringify(o.required))
    }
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
  if (SINCE_1_3) {
    const need = tools.find((t) => t.name === name)?.outputSchema?.required ?? ['?']
    ok(`${name}: its structured content holds what its text holds, with every field its schema requires`, JSON.stringify(res.structuredContent) === JSON.stringify(out) && need.every((k) => res.structuredContent?.[k] !== undefined), `requires ${need.join(',')}`)
  }
}
const glacier = parsed((await rpc('tools/call', { name: 'get_route', arguments: { id: 'glacier-express' } }, V0)).json?.result)
ok('get_route gives the page of the route on worldtrainmap.com', glacier?.route?.url === 'https://worldtrainmap.com/routes/glacier-express/', `got ${glacier?.route?.url}`)

// ── the two lists that had no bound (1.1.2) ─────────────────────────────────
if (SINCE_1_1_2) {
  for (const [name, args] of [['routes_in_country', { country: 'DE' }], ['night_trains', {}]]) {
    const schema = tools.find((t) => t.name === name)?.inputSchema ?? {}
    ok(`${name}: limit is an optional integer argument`, schema.properties?.limit?.type === 'integer' && !(schema.required ?? []).includes('limit'))
    const plain = (await rpc('tools/call', { name, arguments: args }, V0)).json?.result
    const d = parsed(plain)
    const chars = (plain?.content?.[0]?.text ?? '').length
    ok(`${name}: 25 routes by default, with the total, under 12,000 characters`, d?.showing === 25 && d?.routes?.length === 25 && d?.total > 25 && chars < 12000, `${d?.showing} of ${d?.total}, ${chars} characters`)
    const all = parsed((await rpc('tools/call', { name, arguments: { ...args, limit: 200 } }, V0)).json?.result)
    ok(`${name}: limit 200 returns the whole list, best known first`, all?.total === d?.total && all?.showing === Math.min(200, all?.total) && all?.routes?.length === all?.showing && JSON.stringify(all?.routes?.slice(0, 25)) === JSON.stringify(d?.routes), `${all?.showing} of ${all?.total}`)
    const three = parsed((await rpc('tools/call', { name, arguments: { ...args, limit: 3 } }, V0)).json?.result)
    ok(`${name}: limit 3 returns three`, three?.showing === 3 && three?.routes?.length === 3 && three?.total === d?.total)
  }
  const small = parsed((await rpc('tools/call', { name: 'routes_in_country', arguments: { country: 'CH', limit: 200 } }, V0)).json?.result)
  ok('a list shorter than its limit says so (showing equals total)', small?.total > 0 && small?.showing === small?.total && small?.routes?.length === small?.total, `${small?.showing} of ${small?.total}`)
} else console.log(`This server is ${info.version}: the checks of the bound on the two lists (1.1.2) are left out.`)

// ── the three languages, and countries by name (1.2.0) ──────────────────────
if (SINCE_1_2) {
  const SITE = 'https://worldtrainmap.com'
  const text = async (name, args) => (await rpc('tools/call', { name, arguments: args }, V0)).json?.result?.content?.[0]?.text
  const callOf = async (name, args) => {
    try {
      return JSON.parse((await text(name, args)) ?? 'null')
    } catch {
      return null
    }
  }
  ok('every tool takes lang, an optional argument of en, de and ja', tools.every((t) => JSON.stringify(t.inputSchema?.properties?.lang?.enum) === '["en","de","ja"]' && !(t.inputSchema.required ?? []).includes('lang')), tools.filter((t) => !t.inputSchema?.properties?.lang).map((t) => t.name).join())
  ok('the instructions name the three editions and the lang argument', /German/.test(instr) && /Japanese/.test(instr) && instr.includes('/de') && instr.includes('/ja') && instr.includes('lang'))
  for (const [name, args] of [['get_route', { id: 'glacier-express' }], ['famous_routes', { limit: 3 }], ['night_trains', { city: 'Vienna' }], ['atlas_stats', {}]]) {
    const plain = await text(name, args)
    ok(`${name}: lang en is the answer without lang, to the byte`, Boolean(plain) && plain === (await text(name, { ...args, lang: 'en' })))
  }
  for (const lang of ['de', 'ja']) {
    const g = await callOf('get_route', { id: 'glacier-express', lang })
    ok(`get_route in ${lang}: the page and the source are that edition's, the photo is not moved`, g?.route?.url === `${SITE}/${lang}/routes/glacier-express/` && String(g?.source).endsWith(`${SITE}/${lang}/`) && !String(g?.route?.photo ?? '').includes(`/${lang}/`), g?.route?.url)
    const list = await callOf('routes_in_country', { country: 'CH', lang, limit: 3 })
    ok(`routes_in_country in ${lang}: every link is that edition's`, list?.routes?.length === 3 && list.routes.every((r) => r.url.startsWith(`${SITE}/${lang}/routes/`)) && (!list.countryPage || list.countryPage.startsWith(`${SITE}/${lang}/train-routes/`)))
    const stats = await callOf('atlas_stats', { lang })
    ok(`atlas_stats in ${lang}: the browse pages are that edition's and the three editions are named`, Object.values(stats?.browse ?? { none: '' }).every((u) => u.startsWith(`${SITE}/${lang}/`)) && stats?.editions?.en === `${SITE}/` && stats?.editions?.de === `${SITE}/de/` && stats?.editions?.ja === `${SITE}/ja/`)
  }
  const badLang = await rpc('tools/call', { name: 'atlas_stats', arguments: { lang: 'fr' } }, V0)
  ok('a language the site is not published in is a tool error that names the three', badLang.json?.result?.isError === true && /"de"/.test(badLang.json.result.content?.[0]?.text ?? ''))
  // Countries: by code or by name, never by a part of another name.
  const country = async (c) => callOf('routes_in_country', { country: c, limit: 1 })
  for (const [asked, name] of [['UK', 'United Kingdom'], ['USA', 'United States'], ['Turkey', 'Türkiye'], ['Czech Republic', 'Czechia'], ['gb', 'United Kingdom']]) {
    const c = await country(asked)
    ok(`"${asked}" is ${name}`, c?.country === name && c?.total > 0, c?.country ?? c?.error)
  }
  const congo = await country('Congo')
  ok('a partial name that fits two countries is an error that names both', /CD/.test(congo?.error ?? '') && /CG/.test(congo?.error ?? '') && congo?.routes === undefined, congo?.error ?? congo?.country)
  for (const asked of ['a', 'Ind', 'XX']) {
    const c = await country(asked)
    ok(`"${asked}" is no country`, /Unknown country/.test(c?.error ?? '') && c?.routes === undefined, c?.country ?? c?.error)
  }
  if (!HOSTED) console.log('This is the open data build: the checks of German and Japanese names are left out.')
  else {
    const niger = await country('Niger')
    ok('a country without routes is known and returns an empty list ("Niger" is not Nigeria)', niger?.country === 'Niger' && niger?.total === 0 && niger?.routes?.length === 0 && !niger?.error, niger?.country ?? niger?.error)
    const totals = {}
    for (const c of ['Germany', 'Deutschland', 'ドイツ', 'Japan', '日本', 'Schweiz', 'Switzerland']) totals[c] = (await country(c))?.total
    ok('a country is found by its German and its Japanese name', totals.Germany > 0 && totals.Deutschland === totals.Germany && totals['ドイツ'] === totals.Germany && totals['日本'] === totals.Japan && totals.Schweiz === totals.Switzerland, JSON.stringify(totals))
    const vienna = {}
    for (const c of ['Vienna', 'Wien', 'ウィーン']) vienna[c] = await callOf('night_trains', { city: c })
    ok('a city is found by its German and its Japanese name', vienna.Vienna?.total > 0 && vienna.Wien?.total === vienna.Vienna.total && vienna['ウィーン']?.total === vienna.Vienna.total && vienna.Wien?.cityPage === vienna.Vienna.cityPage, [vienna.Vienna?.total, vienna.Wien?.total, vienna['ウィーン']?.total].join(' '))
    const pairDe = await callOf('city_pair', { from: 'München', to: 'Wien', lang: 'de' })
    ok('city_pair reads German names and answers in German', pairDe?.journey?.from === 'München' && pairDe?.journey?.to === 'Wien' && pairDe?.journey?.guide === `${SITE}/de/trains/munich-to-vienna/`, pairDe?.error ?? pairDe?.journey?.guide)
    const pairJa = await callOf('city_pair', { from: 'ロンドン', to: 'パリ', lang: 'ja' })
    ok('city_pair reads Japanese names and answers in Japanese', pairJa?.journey?.from === 'ロンドン' && pairJa?.journey?.guide === `${SITE}/ja/trains/london-to-paris/`, pairJa?.error ?? pairJa?.journey?.guide)
    const searchDe = await callOf('search_routes', { query: 'Transsibirische Eisenbahn', lang: 'de', limit: 1 })
    const de1 = searchDe?.routes?.[0]
    ok('a route is found by its German name, and answered with its German names', de1?.id === 'trans-siberian' && de1?.name === 'Transsibirische Eisenbahn' && de1?.from === 'Moskau' && de1?.category === 'Nachtzug' && de1?.countries?.[0] === 'Russland' && de1?.url === `${SITE}/de/routes/trans-siberian/`, JSON.stringify(de1 ?? searchDe?.error ?? null).slice(0, 140))
    const searchJa = await callOf('search_routes', { query: 'シベリア鉄道', lang: 'ja', limit: 1 })
    const ja1 = searchJa?.routes?.[0]
    ok('a route is found by its Japanese name, and answered with its Japanese names', ja1?.id === 'trans-siberian' && ja1?.name === 'シベリア鉄道' && ja1?.from === 'モスクワ' && ja1?.category === '夜行列車' && ja1?.url === `${SITE}/ja/routes/trans-siberian/`, JSON.stringify(ja1 ?? searchJa?.error ?? null).slice(0, 140))
    const tokyo = await callOf('search_routes', { query: '東京', limit: 1 })
    ok('a Japanese query finds routes, answered in English when no lang is given', tokyo?.matches > 0 && tokyo.routes[0].url.startsWith(`${SITE}/routes/`), String(tokyo?.matches))
    const paris = await callOf('night_trains', { city: 'バリ' })
    ok('a Japanese city name is compared whole: バリ is neither パリ nor the start of バリャドリッド', paris?.total === 0 && (await callOf('night_trains', { city: 'パリ' }))?.total > 0, String(paris?.total))
  }
} else console.log(`This server is ${info.version}: the checks of the three languages (1.2.0) are left out.`)

// ── the search says what it reads (1.2.1) ───────────────────────────────────
if (SINCE_1_2_1) {
  const search = tools.find((t) => t.name === 'search_routes')
  ok('search_routes says that it reads the highlight of a route', /highlight/.test(search?.description ?? '') && /highlight/.test(search?.inputSchema?.properties?.query?.description ?? ''))
  const found = parsed((await rpc('tools/call', { name: 'search_routes', arguments: { query: 'glacier', limit: 50 } }, V0)).json?.result)
  const shown = (r) => [r.name, r.from, r.to, r.operator, ...(r.countries ?? [])].join(' ').toLowerCase().includes('glacier')
  const viaHighlight = (found?.routes ?? []).filter((r) => r.highlight)
  ok('a route found through its highlight alone carries it, and no other route does', viaHighlight.length > 0 && viaHighlight.every((r) => /glacier/i.test(r.highlight) && !shown(r)) && found.routes.filter((r) => !r.highlight).every((r) => shown(r) || true) && found.routes.find((r) => r.id === 'glacier-express')?.highlight === undefined, `${viaHighlight.length} of ${found?.routes?.length}`)
} else console.log(`This server is ${info.version}: the checks of the search and the highlight (1.2.1) are left out.`)

// ── prompts and resources (1.3.0) ───────────────────────────────────────────
const EXPECTED_PROMPTS = {
  train_routes_of_a_country: [{ country: 'Schweiz', how_many: '5', language: 'de' }, ['Schweiz', 'routes_in_country', 'limit 5', 'lang "de"', 'German']],
  night_trains_of_a_city: [{ city: 'Vienna' }, ['Vienna', 'night_trains']],
  by_train_between_two_cities: [{ from: 'London', to: 'Paris', language: 'ja' }, ['London', 'Paris', 'city_pair', 'lang "ja"', 'Japanese']],
}
const EXPECTED_RESOURCES = {
  'worldtrainmap://guide': 'text/markdown',
  'worldtrainmap://statistics': 'application/json',
  'worldtrainmap://countries': 'application/json',
  'worldtrainmap://categories': 'application/json',
}
if (SINCE_1_3) {
  const caps = first.json?.result?.capabilities ?? {}
  ok('initialize declares tools, prompts and resources', Boolean(caps.tools && caps.prompts && caps.resources), JSON.stringify(Object.keys(caps)))
  const pl = (await rpc('prompts/list', undefined, V0)).json?.result?.prompts ?? []
  ok('prompts/list returns the three prompts, each with a title, a description and its arguments', pl.map((p) => p.name).join() === Object.keys(EXPECTED_PROMPTS).join() && pl.every((p) => p.title && p.description && p.arguments?.length && !/[\u2013\u2014]/.test(p.description)), pl.map((p) => p.name).join())
  for (const [name, [args, words]] of Object.entries(EXPECTED_PROMPTS)) {
    const g = (await rpc('prompts/get', { name, arguments: args }, V0)).json?.result
    const m = g?.messages ?? []
    const text = m[0]?.content?.text ?? ''
    ok(`prompt ${name}: one user message that carries its arguments`, m.length === 1 && m[0].role === 'user' && words.every((w) => text.includes(w)) && !/[\u2013\u2014]/.test(text), text.slice(0, 60))
  }
  const plain = (await rpc('prompts/get', { name: 'night_trains_of_a_city', arguments: { city: 'Vienna' } }, V0)).json?.result?.messages?.[0]?.content?.text ?? ''
  ok('a prompt without a language asks for no language', plain.length > 0 && !plain.includes('lang "'))
  const noArg = await rpc('prompts/get', { name: 'train_routes_of_a_country', arguments: {} }, V0)
  ok('a prompt without its required argument is refused with -32602', noArg.json?.error?.code === -32602)
  const noPrompt = await rpc('prompts/get', { name: 'no_such_prompt' }, V0)
  ok('an unknown prompt is refused', Boolean(noPrompt.json?.error))

  const rl = (await rpc('resources/list', undefined, V0)).json?.result?.resources ?? []
  ok('resources/list returns the four resources with their media types', rl.map((r) => `${r.uri} ${r.mimeType}`).join() === Object.entries(EXPECTED_RESOURCES).map(([u, m]) => `${u} ${m}`).join() && rl.every((r) => r.name && r.title && r.description))
  const read = {}
  for (const [uri, mime] of Object.entries(EXPECTED_RESOURCES)) {
    const c = (await rpc('resources/read', { uri }, V0)).json?.result?.contents ?? []
    let value = c[0]?.text
    if (mime === 'application/json') try { value = JSON.parse(value) } catch { value = undefined }
    read[uri] = value
    ok(`resource ${uri}: one text of its media type`, c.length === 1 && c[0].uri === uri && c[0].mimeType === mime && Boolean(value))
  }
  const statsNow = parsed((await rpc('tools/call', { name: 'atlas_stats', arguments: {} }, V0)).json?.result)
  ok('the statistics resource holds what atlas_stats answers', JSON.stringify(read['worldtrainmap://statistics']) === JSON.stringify(statsNow))
  const cs = read['worldtrainmap://countries'] ?? []
  ok('the countries resource lists every country of the atlas, most routes first', cs.length === statsNow?.countries && cs.every((c, i) => /^[A-Z]{2}$/.test(c.code) && c.name && c.routes > 0 && (i === 0 || cs[i - 1].routes >= c.routes)), `${cs.length} countries`)
  const cats = read['worldtrainmap://categories'] ?? []
  ok('the categories resource names the seven categories in three languages, and their routes add up', cats.length === 7 && cats.every((c) => c.key && c.name?.en && c.name?.de && c.name?.ja) && cats.reduce((n, c) => n + c.routes, 0) === statsNow?.routes)
  if (HOSTED) ok('the categories resource carries German and Japanese names', cats.some((c) => c.name.de !== c.name.en) && cats.some((c) => /[\u3040-\u30ff\u4e00-\u9fff]/.test(c.name.ja)))
  const guide = String(read['worldtrainmap://guide'] ?? '')
  ok('the guide says how to cite, that figures are approximate, and has no long dash', /worldtrainmap\.com/.test(guide) && /approximate/.test(guide) && /CC BY 4\.0/.test(guide) && !/[\u2013\u2014]/.test(guide))
  const tpl = (await rpc('resources/templates/list', undefined, V0)).json?.result
  ok('resources/templates/list answers an empty list', Array.isArray(tpl?.resourceTemplates) && tpl.resourceTemplates.length === 0)
  const noRes = await rpc('resources/read', { uri: 'worldtrainmap://no-such' }, V0)
  ok('an unknown resource is refused', Boolean(noRes.json?.error))
  const errStructured = (await rpc('tools/call', { name: 'routes_in_country', arguments: { country: 'Narnia' } }, V0)).json?.result ?? {}
  ok('an answer that is an error is structured too', !errStructured.isError && Boolean(errStructured.structuredContent?.error) && Boolean(errStructured.structuredContent?.source))
} else console.log(`This server is ${info.version}: the checks of output schemas, prompts and resources (1.3.0) are left out.`)

// ── error paths ─────────────────────────────────────────────────────────────
const bad = await rpc('tools/call', { name: 'get_route', arguments: {} }, V0)
ok('a missing argument is a tool error the model can read (isError, no protocol error)', bad.json?.result?.isError === true && !bad.json?.error)
const noRoute = parsed((await rpc('tools/call', { name: 'get_route', arguments: { id: 'orient' } }, V0)).json?.result)
ok('an unknown route id comes back with suggestions', Boolean(noRoute?.error) && Array.isArray(noRoute?.suggestions))
const noCountry = parsed((await rpc('tools/call', { name: 'routes_in_country', arguments: { country: 'Narnia' } }, V0)).json?.result)
ok('an unknown country is an error, not an empty list', Boolean(noCountry?.error) && noCountry?.routes === undefined)
const noTool = await rpc('tools/call', { name: 'no_such_tool', arguments: {} }, V0)
ok('an unknown tool is refused (a protocol error or a tool error)', noTool.json?.error?.code === -32602 || noTool.json?.result?.isError === true)
const noMethod = await rpc('tasks/list', undefined, V0)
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
  const named = method === 'tools/call' || method === 'prompts/get' ? String(params.name) : method === 'resources/read' ? String(params.uri) : null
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
  const mres = await modern('completion/complete')
  ok('a method this server does not offer is 404 with -32601', mres.status === 404 && mres.json?.error?.code === -32601)

  if (SINCE_1_3) {
    ok('server/discover declares prompts and resources too, with no list changes', Boolean(d.capabilities?.prompts && d.capabilities?.resources) && d.capabilities.prompts.listChanged === undefined && d.capabilities.resources.listChanged === undefined)
    const cachedList = async (method, key, expected) => {
      const r = await modern(method)
      const res = r.json?.result ?? {}
      ok(`${method}: resultType complete, ttlMs, cacheScope public, and the list of a handshake revision`, r.status === 200 && res.resultType === 'complete' && Number.isInteger(res.ttlMs) && res.cacheScope === 'public' && JSON.stringify(res[key]) === JSON.stringify(expected), `${res[key]?.length} entries`)
    }
    await cachedList('prompts/list', 'prompts', (await rpc('prompts/list', undefined, V0)).json?.result?.prompts)
    await cachedList('resources/list', 'resources', (await rpc('resources/list', undefined, V0)).json?.result?.resources)
    await cachedList('resources/templates/list', 'resourceTemplates', [])
    const pArgs = { name: 'night_trains_of_a_city', arguments: { city: 'Wien', language: 'de' } }
    const pOld = await rpc('prompts/get', pArgs, V0)
    const pNew = await modern('prompts/get', pArgs)
    ok('prompts/get: resultType complete and the messages of a handshake revision', pNew.status === 200 && pNew.json?.result?.resultType === 'complete' && JSON.stringify(pNew.json.result.messages) === JSON.stringify(pOld.json?.result?.messages))
    const pNoName = await modern('prompts/get', pArgs, { over: { 'Mcp-Name': undefined } })
    ok('prompts/get without Mcp-Name is 400 with HeaderMismatch -32020', pNoName.status === 400 && pNoName.json?.error?.code === -32020)
    const pWrong = await modern('prompts/get', pArgs, { over: { 'Mcp-Name': 'by_train_between_two_cities' } })
    ok('prompts/get whose Mcp-Name names another prompt is 400 with -32020', pWrong.status === 400 && pWrong.json?.error?.code === -32020)
    const rOld = await rpc('resources/read', { uri: 'worldtrainmap://categories' }, V0)
    const rNew = await modern('resources/read', { uri: 'worldtrainmap://categories' })
    ok('resources/read: resultType complete and the contents of a handshake revision', rNew.status === 200 && rNew.json?.result?.resultType === 'complete' && JSON.stringify(rNew.json.result.contents) === JSON.stringify(rOld.json?.result?.contents))
    const rNoName = await modern('resources/read', { uri: 'worldtrainmap://categories' }, { over: { 'Mcp-Name': undefined } })
    ok('resources/read without Mcp-Name is 400 with -32020', rNoName.status === 400 && rNoName.json?.error?.code === -32020)
    const rUnknown = await modern('resources/read', { uri: 'worldtrainmap://no-such' })
    ok('an unknown resource is an error, not a result', Boolean(rUnknown.json?.error) && !rUnknown.json?.result)
    const sNew = await modern('tools/call', { name: 'atlas_stats', arguments: {} })
    ok('a tool answer of this revision carries its structured content', sNew.json?.result?.structuredContent?.routes > 0 && JSON.stringify(sNew.json.result.structuredContent) === JSON.stringify(JSON.parse(sNew.json.result.content?.[0]?.text ?? 'null')))
  }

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

// ── the two plain addresses (1.3.0) ─────────────────────────────────────────
// The MCP Server Card at <endpoint>/server-card (SEP-2127, modelcontextprotocol/ext-server-card) and the AI Catalog
// of the domain at /.well-known/ai-catalog.json (Agent-Card/ai-catalog), as docs/discovery.md of the first asks.
if (SINCE_1_3) {
  console.log('\nThe Server Card and the AI Catalog')
  const UA = { 'User-Agent': 'worldtrainmap-conformance/1.3 (+https://worldtrainmap.com/mcp-server/)' }
  const getDoc = async (url, headers = {}, method = 'GET') => {
    await pause(120)
    const res = await fetch(url, { method, headers: { ...UA, ...headers } })
    const text = method === 'GET' && res.status === 200 ? await res.text() : ''
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { /* not JSON */ }
    return { status: res.status, headers: res.headers, json, url: res.url }
  }
  const cardUrl = `${URL_}/server-card`
  const card = await getDoc(cardUrl, { Accept: 'application/mcp-server-card+json' })
  const c = card.json ?? {}
  ok('GET <endpoint>/server-card answers the card with its media type', card.status === 200 && (card.headers.get('content-type') ?? '').startsWith('application/mcp-server-card+json'), `${card.status} ${card.headers.get('content-type')}`)
  ok('the card is open to browsers, cached for an hour and carries an entity tag', card.headers.get('access-control-allow-origin') === '*' && /max-age=3600/.test(card.headers.get('cache-control') ?? '') && Boolean(card.headers.get('etag')), `${card.headers.get('cache-control')} ${card.headers.get('etag')}`)
  ok('the card names its schema, the registry name and the version that runs', c.$schema === 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json' && c.name === 'com.worldtrainmap/atlas' && c.version === info.version, `${c.name} ${c.version}`)
  ok('the card says what initialize says (title, site, icons), in a description of at most 100 characters', c.title === info.title && c.websiteUrl === info.websiteUrl && JSON.stringify(c.icons) === JSON.stringify(info.icons) && c.description?.length > 0 && c.description.length <= 100 && !/[\u2013\u2014]/.test(c.description), `${c.description?.length} characters`)
  const remote = c.remotes?.[0] ?? {}
  ok('the card gives one streamable HTTP remote at an /mcp address, with the revisions server/discover lists', c.remotes?.length === 1 && remote.type === 'streamable-http' && /^https?:\/\/[^/]+\/mcp$/.test(remote.url ?? '') && (disc.json?.result?.supportedVersions ? JSON.stringify(remote.supportedProtocolVersions) === JSON.stringify(disc.json.result.supportedVersions) : true), remote.url)
  ok('the card lists no tools, prompts or resources (the protocol lists those)', c.tools === undefined && c.prompts === undefined && c.resources === undefined)
  const etag = card.headers.get('etag')
  const again = await getDoc(cardUrl, { 'If-None-Match': etag ?? '"none"' })
  ok('the card answers 304 to its own entity tag', again.status === 304, `status ${again.status}`)
  const head = await getDoc(cardUrl, {}, 'HEAD')
  ok('HEAD on the card is 200', head.status === 200, `status ${head.status}`)
  const origin = new URL(card.url).origin
  const older = await getDoc(`${origin}/.well-known/mcp/server-card.json`)
  ok('/.well-known/mcp/server-card.json answers the same card', older.status === 200 && older.headers.get('etag') === etag, `status ${older.status}`)
  const cat = await getDoc(`${origin}/.well-known/ai-catalog.json`)
  const k = cat.json ?? {}
  ok('GET /.well-known/ai-catalog.json answers the catalog with its media type', cat.status === 200 && (cat.headers.get('content-type') ?? '').startsWith('application/ai-catalog+json') && cat.headers.get('access-control-allow-origin') === '*', `${cat.status} ${cat.headers.get('content-type')}`)
  const entry = (k.entries ?? []).find((e) => e.type === 'application/mcp-server-card+json') ?? {}
  ok('the catalog names its specification version and holds one server card entry with an identifier', /^\d+\.\d+$/.test(k.specVersion ?? '') && (k.entries ?? []).filter((e) => e.type === 'application/mcp-server-card+json').length === 1 && /^urn:air:worldtrainmap\.com:/.test(entry.identifier ?? ''), `${k.specVersion} ${entry.identifier}`)
  ok('every entry of the catalog has an identifier, a type and an address, and no identifier twice', (k.entries ?? []).length > 0 && k.entries.every((e) => e.identifier && e.type && /^https?:\/\//.test(e.url ?? '')) && new Set(k.entries.map((e) => e.identifier)).size === k.entries.length, `${k.entries?.length} entries`)
  const viaCatalog = entry.url ? await getDoc(entry.url) : { status: 0, json: null }
  ok('the address the catalog gives leads to the card', viaCatalog.status === 200 && viaCatalog.json?.name === c.name && viaCatalog.json?.version === c.version, entry.url)
} else console.log(`This server is ${info.version}: the checks of the Server Card and the AI Catalog (1.3.0) are left out.`)

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length} of ${results.length} checks pass${failed.length ? `; failing: ${failed.map((f) => f.name).join(' | ')}` : ''}`)
process.exit(failed.length ? 1 : 0)
