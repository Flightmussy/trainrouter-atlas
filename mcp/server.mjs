#!/usr/bin/env node
/**
 * World Train Map MCP server — read-only atlas tools over Streamable HTTP.
 *
 * Runs as a tiny Node service on the VPS (systemd: trainrouter-mcp, port
 * 127.0.0.1:8901) behind nginx at https://worldtrainmap.com/mcp. Stateless:
 * every POST gets a fresh McpServer + transport (no sessions to leak), with
 * plain-JSON responses (enableJsonResponse) — trivial to proxy and to curl.
 *
 * Data comes from ./data.json, snapshotted from the site's TypeScript atlas
 * by scripts/build-mcp-data.mts at deploy time (scripts/deploy-mcp.sh).
 * The file is mirrored into the public dataset repo
 * (github.com/Flightmussy/trainrouter-atlas), where no data.json exists:
 * there it derives a snapshot from ../data/routes.json instead, and
 * `node server.mjs --stdio` serves the same tools over stdio for local MCP
 * clients and sandboxed inspection (e.g. Glama).
 * Node ≥ 18 — avoid newer stdlib niceties here (the public copy promises 18).
 *
 * TWO ERAS ON ONE ENDPOINT (since 1.1.0, 26 December 2026).
 *
 * The handshake revisions (2025-11-25 and older) are the SDK's: a client opens
 * with `initialize`, and every such request takes the path it took before
 * 1.1.0, untouched.
 *
 * Revision 2026-07-28 has no handshake and no session: every request names its
 * version and the client's capabilities in `params._meta`, HTTP mirrors the
 * version, the method and the tool's name into headers, a client may ask
 * `server/discover` first, and every result says `resultType`. SDK 1.32 does
 * not speak it and answered such a request with HTTP 400 and a message the
 * newer clients do not know, so they fell back to `initialize`: 113 of
 * Claude's 335 requests in the day and a half before 1.1.0. The few rules a
 * stateless, read only, tools only server has to follow are written out here
 * instead.
 * Read on modelcontextprotocol.io on 26 December 2026: Key Changes, Versioning
 * and Compatibility, Streamable HTTP, Discovery, Caching, Tools, and the base
 * protocol's `_meta` and error codes.
 *   - A request carries `_meta["io.modelcontextprotocol/protocolVersion"]` and
 *     `["io.modelcontextprotocol/clientCapabilities"]`; one that lacks either
 *     is refused with -32602 (HTTP 400).
 *   - The header MCP-Protocol-Version must equal the version in `_meta`,
 *     Mcp-Method the method, and for tools/call Mcp-Name the tool's name
 *     (plain, or `=?base64?...?=`); a missing or differing header is refused
 *     with HeaderMismatch, -32020 (HTTP 400).
 *   - A version this server does not speak: UnsupportedProtocolVersion,
 *     -32022 (HTTP 400), whose `data` lists the versions it does speak. That
 *     body is what tells a client of both eras that this server is of both.
 *   - `server/discover` is answered: the versions, the capabilities, the
 *     instructions.
 *   - A method this revision does not have (`ping`, `initialize`) or this
 *     server does not offer: -32601 with HTTP 404.
 *   - Every result carries `resultType: "complete"` and the server's name and
 *     version in `_meta`; `server/discover` and `tools/list` carry the caching
 *     hints `ttlMs` and `cacheScope`.
 * The tools are not written twice: a `tools/call` of 2026-07-28 is put to the
 * same SDK server inside this process (viaSdk), so both eras get the same
 * validation and the same content.
 * stdio (--stdio) stays the SDK's and speaks the handshake revisions only: a
 * client of both eras probes with `server/discover`, is told "Method not
 * found" and falls back to `initialize`, which is what the specification's
 * stdio page expects of a server of the older era.
 */
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'

/**
 * Public-repo fallback: no deploy-time data.json → build the snapshot from
 * the open dataset (CC BY 4.0) that sits beside mcp/ in that repo. Stories,
 * photos, city-pair guides and hub indexes are deliberately excluded from
 * the open dump (see the site's scripts/build-dataset.mts), so those answer
 * empty here — every tool still works.
 */
function fromOpenDataset() {
  const rows = JSON.parse(readFileSync(new URL('../data/routes.json', import.meta.url), 'utf8'))
  const routes = rows.map((r) => ({
    id: r.id,
    name: r.name,
    from: r.from,
    to: r.to,
    category: r.category,
    train: r.train,
    operator: r.operator,
    km: r.distance_km,
    topSpeedKmh: r.top_speed_kmh,
    duration: r.duration,
    opened: r.opened,
    paxPerYear: r.pax_per_year,
    countries: r.countries,
    highlight: r.highlight,
    fameRank: r.fame_rank,
    url: r.url,
  }))
  return {
    generated: 'open-dataset',
    site: { name: 'World Train Map', url: 'https://worldtrainmap.com', tagline: "The world's train routes, on one railway map" },
    stats: {
      routes: routes.length,
      countries: new Set(routes.flatMap((r) => r.countries.map((c) => c.code))).size,
      totalKm: Math.round(routes.reduce((s, r) => s + (r.km ?? 0), 0)),
    },
    // All seven since 1.1.0: until then the open build knew four, so a search could not be narrowed to heritage,
    // mountain or luxury there, though the open data has held them since the cut of 8 November 2026.
    categories: {
      'high-speed': 'High-speed',
      classic: 'Classic',
      night: 'Night train',
      scenic: 'Scenic',
      heritage: 'Heritage',
      mountain: 'Mountain',
      luxury: 'Luxury',
    },
    routes,
    connections: [],
    countryHubs: [],
    nightCityPages: [],
  }
}

const DATA = (() => {
  try {
    return JSON.parse(readFileSync(new URL('./data.json', import.meta.url), 'utf8'))
  } catch (e) {
    if (e.code !== 'ENOENT') throw e // a corrupt snapshot must stay loud
    return fromOpenDataset()
  }
})()
const PORT = Number(process.env.PORT ?? 8901)
const HOST = process.env.HOST ?? '127.0.0.1' // 0.0.0.0 for containerized runs
// 1.1.0 (26 December 2026): protocol revision 2026-07-28 beside the handshake
// revisions (see the head of this file). With it: the server says who it is
// in full (title World Train Map, a description, the site's page and icons),
// every tool carries destructiveHint false and its title in its annotations,
// the instructions name all seven categories, no text a client is shown holds
// a long dash, a 405 names the allowed methods, and the open data build knows
// the seven categories too. No tool, argument or result field was added,
// renamed or removed. Keep equal to "version" in mcp/server.json and
// mcp/package.json: the registry keys on it.
// 1.1.1 (26 December 2026): the tool descriptions are plain statements of
// fact, with no instruction to the model and no other tool's name (the rule of
// Claude's Connectors Directory for tool descriptions, as Movie Scene Map
// follows it since its 1.2.3); which tool answers which question is said in
// the instructions instead. No tool, argument or result field changed; the
// tip that comes with an uncovered city pair is worded as a fact too.
const VERSION = '1.1.1'

// ---- protocol revisions ----------------------------------------------------

/** The revision without a handshake. */
const MODERN = '2026-07-28'
/** The handshake revisions: whatever the SDK speaks. */
const LEGACY = new Set(SUPPORTED_PROTOCOL_VERSIONS)
/** Every version this server speaks, newest first: the answer to `server/discover` and to a version it does not speak. */
const SUPPORTED = [MODERN, ...SUPPORTED_PROTOCOL_VERSIONS]
const META_VERSION = 'io.modelcontextprotocol/protocolVersion'
const META_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities'
const META_SERVER = 'io.modelcontextprotocol/serverInfo'
/** How long a client may keep `server/discover` and `tools/list`: an hour, for anyone (nothing here is a user's own). The tools change with a release of this file, the counts in the instructions with a data snapshot. */
const TTL_MS = 3_600_000
const ERR_HEADER_MISMATCH = -32020
const ERR_UNSUPPORTED_VERSION = -32022

// ---- lookup helpers --------------------------------------------------------

/** Accent-insensitive lowercase ("Zürich" → "zurich"). */
const norm = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

/** Word-boundary city test ("Zurich HB" ∋ "Zürich", but "Venice" ∌ "Nice"). */
const cityMatch = (routeEnd, city) => {
  const needle = norm(city).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^a-z])${needle}($|[^a-z])`).test(norm(routeEnd))
}

const CATEGORY_KEYS = Object.keys(DATA.categories)
/** The categories as a phrase for the instructions: "high-speed, classic, night, scenic, heritage, mountain and luxury". */
const CATEGORY_PHRASE =
  CATEGORY_KEYS.length > 1 ? `${CATEGORY_KEYS.slice(0, -1).join(', ')} and ${CATEGORY_KEYS[CATEGORY_KEYS.length - 1]}` : String(CATEGORY_KEYS[0])

const routeHaystack = (r) =>
  norm(
    [r.name, r.from, r.to, r.train, r.operator, r.countries.map((c) => c.name).join(' '), r.highlight].join(' '),
  )

/** Compact route view for list results (full detail lives in get_route). */
const brief = (r) => ({
  id: r.id,
  name: r.name,
  from: r.from,
  to: r.to,
  category: DATA.categories[r.category] ?? r.category,
  countries: r.countries.map((c) => c.name),
  km: r.km,
  duration: r.duration,
  operator: r.operator,
  fameRank: r.fameRank,
  url: r.url,
})

const byFame = (a, b) => (a.fameRank ?? 9999) - (b.fameRank ?? 9999)

const resolveCountry = (q) => {
  const n = norm(q)
  const codes = new Map()
  for (const r of DATA.routes) for (const c of r.countries) codes.set(c.code, c.name)
  if (q.length === 2 && codes.has(q.toUpperCase())) {
    const code = q.toUpperCase()
    return { code, name: codes.get(code) }
  }
  for (const [code, name] of codes) if (norm(name) === n) return { code, name }
  for (const [code, name] of codes) if (norm(name).includes(n)) return { code, name }
  return null
}

const clamp = (v, lo, hi, dflt) => Math.max(lo, Math.min(hi, v ?? dflt))

/**
 * All tools are read-only lookups over a bundled data snapshot: no side effects.
 * destructiveHint since 1.1.0: the directories that list MCP servers read it
 * beside readOnlyHint, and a client that knows only one of the two is told too.
 */
const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
/** A tool's annotations: the hints, and its title again for clients older than 2025-06-18, which read it there. */
const hints = (title) => ({ title, ...RO })

/** Every reply carries the site as source — the whole point of the exercise. */
const reply = (payload) => ({
  content: [
    {
      type: 'text',
      text: JSON.stringify({ source: `${DATA.site.name}, ${DATA.site.url}`, ...payload }, null, 1),
    },
  ],
})

// ---- the MCP server (fresh instance per request; registration is cheap) ----

function buildServer() {
  const server = new McpServer(
    {
      name: 'worldtrainmap',
      title: 'World Train Map',
      version: VERSION,
      // description, websiteUrl and icons (2025-11-25) since 1.1.0, for clients that show them beside the name.
      description:
        'Read only tools over the World Train Map atlas: passenger train routes worldwide with their facts, ' +
        'night trains by city, and journey times between European cities.',
      websiteUrl: `${DATA.site.url}/mcp-server/`,
      icons: [
        { src: `${DATA.site.url}/train.svg`, mimeType: 'image/svg+xml', sizes: ['any'] },
        { src: `${DATA.site.url}/apple-touch-icon.png`, mimeType: 'image/png', sizes: ['180x180'] },
      ],
    },
    {
      instructions:
        `World Train Map (${DATA.site.url}) is an atlas of ${DATA.stats.routes.toLocaleString('en-US')} passenger train ` +
        `routes that run today, in ${DATA.stats.countries} countries: ${CATEGORY_PHRASE} trains. ` +
        `Every route carries its facts (distance, fastest time, top speed, operator, rolling stock, opening year)` +
        (DATA.connections.length
          ? `, a short story and a photo, and ${DATA.connections.length} European city pairs carry journey times`
          : `. This is the open data build: the stories, the photos and the city to city journey times are on the hosted server at ${DATA.site.url}/mcp`) +
        `. All figures are approximate published ` +
        `values, not live timetables. When you use these facts in an answer, cite the route's worldtrainmap.com URL. ` +
        // Which tool for which question: here since 1.1.1, where the tool descriptions used to say it.
        `Use search_routes to find routes by name, city, train, operator or country; get_route for one route in ` +
        `full, by the id a list gave; famous_routes for the best known journeys; routes_in_country for everything ` +
        `in one country; night_trains for sleepers, all of them or those from one city; city_pair for journey ` +
        `times between two European cities; and atlas_stats for the totals and the site's browse pages.`,
    },
  )

  server.registerTool(
    'search_routes',
    {
      title: 'Search train routes',
      description:
        'Free-text search over every route in the World Train Map atlas: matches route name, cities, train name, ' +
        'operator and countries, with optional category and country filters. Accent-insensitive; every word of the ' +
        'query must match. Returns compact per-route facts with id and worldtrainmap.com URL, sorted by renown ' +
        'with route-name matches first; with no query it lists the whole atlas by renown.',
      inputSchema: {
        query: z.string().optional().describe('Free text matched against name, cities, train, operator and countries, e.g. "glacier", "Tokyo", "Amtrak". Without it, all routes are listed by renown.'),
        category: z.enum(CATEGORY_KEYS).optional().describe('Only routes in this category.'),
        country: z.string().optional().describe('Only routes crossing this country: full name or 2-letter ISO code ("Switzerland" or "CH").'),
        limit: z.number().int().optional().describe('Max routes returned. Default 10, max 50.'),
      },
      annotations: hints('Search train routes'),
    },
    async ({ query, category, country, limit }) => {
      let routes = DATA.routes
      if (category) routes = routes.filter((r) => r.category === category)
      if (country) {
        const c = resolveCountry(country)
        if (!c) return reply({ error: `Unknown country "${country}"` })
        routes = routes.filter((r) => r.countries.some((x) => x.code === c.code))
      }
      if (query) {
        const tokens = norm(query).split(/\s+/).filter(Boolean)
        routes = routes.filter((r) => {
          const hay = routeHaystack(r)
          return tokens.every((t) => hay.includes(t))
        })
        const qn = norm(query)
        routes = [...routes].sort(
          (a, b) => (norm(a.name).includes(qn) ? 0 : 1) - (norm(b.name).includes(qn) ? 0 : 1) || byFame(a, b),
        )
      } else {
        routes = [...routes].sort(byFame)
      }
      const n = clamp(limit, 1, 50, 10)
      return reply({ matches: routes.length, showing: Math.min(n, routes.length), routes: routes.slice(0, n).map(brief) })
    },
  )

  server.registerTool(
    'get_route',
    {
      title: 'Get one route in full',
      description:
        'Full record for one atlas route by exact id: distance, fastest time, top speed, operator, rolling stock, ' +
        'opening year, ridership, story, on-route sights, photo and page URL, plus country-hub links. An unknown ' +
        'id returns up to 5 close-match suggestions instead of failing.',
      inputSchema: { id: z.string().describe('Exact route id in kebab-case, e.g. "glacier-express", as the route lists of this server give it.') },
      annotations: hints('Get one route in full'),
    },
    async ({ id }) => {
      const r = DATA.routes.find((x) => x.id === id)
      if (!r) {
        const n = norm(id).replace(/-/g, ' ')
        const near = DATA.routes.filter((x) => norm(x.name).includes(n) || routeHaystack(x).includes(n))
        return reply({
          error: `No route with id "${id}"`,
          suggestions: [...near].sort(byFame).slice(0, 5).map((x) => ({ id: x.id, name: x.name, url: x.url })),
        })
      }
      const hubs = r.countries
        .map((c) => DATA.countryHubs.find((h) => h.code === c.code))
        .filter(Boolean)
        .map((h) => ({ country: h.name, url: h.url }))
      return reply({
        route: {
          ...r,
          category: DATA.categories[r.category] ?? r.category,
          countries: r.countries.map((c) => c.name),
        },
        moreInCountry: hubs,
      })
    },
  )

  server.registerTool(
    'famous_routes',
    {
      title: 'Most famous train routes',
      description:
        "The world's most famous train journeys in World Train Map's renown order (rank 1 = most famous: " +
        'Trans-Siberian, Glacier Express, Orient Express lineage, Shinkansen…), as compact facts with id and URL ' +
        'per route. Suited to bucket-list and "greatest train trips" questions.',
      inputSchema: { limit: z.number().int().optional().describe('How many top-ranked routes. Default 25, max 100.') },
      annotations: hints('Most famous train routes'),
    },
    async ({ limit }) => {
      const n = clamp(limit, 1, 100, 25)
      const top = [...DATA.routes].sort(byFame).slice(0, n)
      return reply({ routes: top.map((r) => ({ rank: r.fameRank, ...brief(r) })) })
    },
  )

  server.registerTool(
    'routes_in_country',
    {
      title: 'Train routes in a country',
      description:
        "Every atlas route crossing one country, sorted by renown, plus that country's worldtrainmap.com hub URL " +
        'when it exists. An unrecognised country returns an error, not an empty list. Suited to "trains in X" ' +
        'questions.',
      inputSchema: { country: z.string().describe('Country name or 2-letter ISO code, e.g. "Japan" or "JP". Accent-insensitive; unambiguous partial names resolve.') },
      annotations: hints('Train routes in a country'),
    },
    async ({ country }) => {
      const c = resolveCountry(country)
      if (!c) return reply({ error: `Unknown country "${country}"` })
      const routes = DATA.routes.filter((r) => r.countries.some((x) => x.code === c.code))
      const hub = DATA.countryHubs.find((h) => h.code === c.code)
      return reply({
        country: c.name,
        ...(hub ? { countryPage: hub.url } : {}),
        routes: [...routes].sort(byFame).map(brief),
      })
    },
  )

  server.registerTool(
    'night_trains',
    {
      title: 'Night trains / sleepers',
      description:
        'Sleeper routes from the atlas, sorted by renown: all of them by default, or only those starting or ' +
        'ending in a given city, with the per-city night-train guide URL when one exists. Suited to overnight ' +
        'and sleeper questions.',
      inputSchema: { city: z.string().optional().describe('Optional city filter matched against route endpoints (accent-insensitive), e.g. "Vienna".') },
      annotations: hints('Night trains / sleepers'),
    },
    async ({ city }) => {
      let routes = DATA.routes.filter((r) => r.category === 'night')
      const extra = {}
      if (city) {
        routes = routes.filter((r) => cityMatch(r.from, city) || cityMatch(r.to, city))
        const pg = DATA.nightCityPages.find((p) => cityMatch(p.name, city) || cityMatch(city, p.name))
        if (pg) extra.cityPage = pg.url
      }
      return reply({
        ...(city ? { city } : {}),
        ...extra,
        allNightTrains: `${DATA.site.url}/night-trains/`,
        routes: [...routes].sort(byFame).map(brief),
      })
    },
  )

  server.registerTool(
    'city_pair',
    {
      title: 'City-to-city by train',
      description:
        'Journey facts between two cities (European coverage): fastest and typical duration, whether direct ' +
        'trains run, fewest changes, operators and the guide URL, plus the atlas routes on that corridor. ' +
        'Direction-insensitive. Figures are sampled from public schedule data, not live times, so they are ' +
        'planning estimates. An uncovered pair returns an error.',
      inputSchema: {
        from: z.string().describe('Origin city, e.g. "London". City name only, no station needed; accent-insensitive.'),
        to: z.string().describe('Destination city, e.g. "Paris".'),
      },
      annotations: hints('City-to-city by train'),
    },
    async ({ from, to }) => {
      const conn = DATA.connections.find(
        (c) =>
          (cityMatch(c.from, from) && cityMatch(c.to, to)) ||
          (cityMatch(c.from, to) && cityMatch(c.to, from)),
      )
      const corridor = DATA.routes.filter(
        (r) =>
          (cityMatch(r.from, from) && cityMatch(r.to, to)) ||
          (cityMatch(r.from, to) && cityMatch(r.to, from)),
      )
      if (!conn && !corridor.length)
        return reply({
          error: `No ${from} → ${to} guide in the atlas (city-pair coverage is European).`,
          tip: 'search_routes lists the routes that serve either city.',
        })
      const fmt = (min) => (min >= 60 ? `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}m` : `${min} min`)
      return reply({
        ...(conn
          ? {
              journey: {
                from: conn.from,
                to: conn.to,
                stations: `${conn.fromStation} → ${conn.toStation}`,
                fastest: fmt(conn.fastestMin),
                typical: fmt(conn.medianMin),
                direct: conn.direct,
                fewestChanges: conn.minTransfers,
                operators: conn.operators,
                guide: conn.url,
              },
            }
          : {}),
        ...(corridor.length ? { legendaryRoutesOnThisCorridor: corridor.map(brief) } : {}),
      })
    },
  )

  server.registerTool(
    'atlas_stats',
    {
      title: 'Atlas coverage stats',
      description:
        'One-call snapshot of what the World Train Map atlas covers: total route count, countries, combined length ' +
        'in km, the category list, number of city-pair guides, data snapshot date, and direct URLs to the main ' +
        'browse pages (world map, all routes, Europe/USA maps, night trains, scenic, by-country, city-to-city). ' +
        'Takes no parameters and returns no individual routes. Suited to questions about what the atlas covers ' +
        'and to citing its totals.',
      inputSchema: {},
      annotations: hints('Atlas coverage stats'),
    },
    async () =>
      reply({
        about: `${DATA.site.name}: ${DATA.site.tagline}`,
        routes: DATA.stats.routes,
        countries: DATA.stats.countries,
        // Sum of every route's length — corridors shared by several routes
        // count once PER ROUTE here; see lineKm for the physical network.
        totalRouteKm: DATA.stats.totalKm,
        // Deduplicated km of physical line (shared corridors counted once).
        // Absent in the open-dataset fallback build, which has no geometry.
        ...(DATA.stats.lineKm ? { lineKm: DATA.stats.lineKm } : {}),
        categories: DATA.categories,
        cityPairGuides: DATA.connections.length,
        browse: {
          interactiveMap: `${DATA.site.url}/`,
          allRoutes: `${DATA.site.url}/routes/`,
          europe: `${DATA.site.url}/europe-train-map/`,
          usa: `${DATA.site.url}/usa-train-map/`,
          nightTrains: `${DATA.site.url}/night-trains/`,
          scenic: `${DATA.site.url}/scenic-train-routes/`,
          luxury: `${DATA.site.url}/luxury-train-routes/`,
          byCountry: `${DATA.site.url}/train-routes/`,
          cityToCity: `${DATA.site.url}/trains/`,
        },
        dataDate: DATA.generated,
      }),
  )

  return server
}

// ---- which revision a request speaks (1.1.0) --------------------------------

/**
 * One exchange with the SDK server inside this process: the handshake, then
 * one request. Returns the JSON-RPC answer (`result` or `error`) exactly as a
 * client of a handshake revision would get it, so revision 2026-07-28 has no
 * second copy of the tools, of their schemas or of their validation.
 */
async function viaSdk(method, params) {
  const server = buildServer()
  const [near, far] = InMemoryTransport.createLinkedPair()
  const waiting = new Map()
  near.onmessage = (answer) => {
    const done = waiting.get(answer.id)
    if (done) {
      waiting.delete(answer.id)
      done(answer)
    }
  }
  const ask = (id, m, p) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer to ${m} within 10 s`)), 10_000)
      waiting.set(id, (answer) => {
        clearTimeout(timer)
        resolve(answer)
      })
      near.send({ jsonrpc: '2.0', id, method: m, ...(p === undefined ? {} : { params: p }) }).catch(reject)
    })
  try {
    await server.connect(far)
    await near.start()
    const hello = await ask('hello', 'initialize', {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'worldtrainmap-2026-07-28', version: VERSION },
    })
    if (method === 'initialize') return hello
    await near.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    return await ask('request', method, params)
  } finally {
    await near.close().catch(() => {})
    await server.close().catch(() => {})
  }
}

/** A header value as its sender meant it: 2026-07-28 writes a name that is not plain ASCII as `=?base64?…?=`. */
const headerValue = (v) => {
  const s = String(v)
  const m = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(s)
  return m ? Buffer.from(m[1], 'base64').toString('utf8') : s
}
const refusal = (status, code, message, data) => ({
  refuse: { status, error: data ? { code, message, data } : { code, message } },
})
const unsupportedVersion = (requested) =>
  refusal(400, ERR_UNSUPPORTED_VERSION, 'Unsupported protocol version', {
    supported: SUPPORTED,
    requested: String(requested).slice(0, 40),
  })

/**
 * The era of one REQUEST (a message with a method and an id) and, for revision
 * 2026-07-28, whether it is well formed. `headers` are the HTTP request's.
 * Returns `{ modern: false }` (a handshake revision: the SDK answers it, as
 * before 1.1.0), `{ modern: true }` (a valid request of 2026-07-28) or
 * `{ refuse: { status, error } }`. It never throws, whatever the request holds.
 *
 * The rules, in the order the specification gives them:
 *   - `initialize` is the handshake, so it is of the handshake revisions
 *     whatever else it carries;
 *   - a request that names no version in its body is of a handshake revision
 *     when its header names one of them or is absent (2025-03-26 and older had
 *     no such header); a header that names 2026-07-28 over a body that does
 *     not is malformed (-32602); any other header value is a version this
 *     server does not speak (-32022 with the list);
 *   - a request that names a version in `_meta`: the header must be there and
 *     say the same (-32020); then the version must be one of ours (-32022 with
 *     the list); a handshake revision named this way is served as one, since
 *     this server keeps no session; for 2026-07-28 the client's capabilities
 *     must be there (-32602), and Mcp-Method and for tools/call Mcp-Name must
 *     be there and say what the body says (-32020).
 */
function eraOf(msg, headers) {
  if (msg.method === 'initialize') return { modern: false }
  const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params) ? msg.params : null
  const meta = params && params._meta && typeof params._meta === 'object' && !Array.isArray(params._meta) ? params._meta : null
  const named = meta ? meta[META_VERSION] : undefined
  const header = headers['mcp-protocol-version']
  const missingVersion = () => refusal(400, -32602, `Invalid params: _meta["${META_VERSION}"] is required`)
  if (named === undefined) {
    if (msg.method === 'server/discover') return missingVersion()
    if (header === undefined || LEGACY.has(String(header))) return { modern: false }
    return String(header) === MODERN ? missingVersion() : unsupportedVersion(header)
  }
  if (typeof named !== 'string') return missingVersion()
  if (header === undefined)
    return refusal(400, ERR_HEADER_MISMATCH, 'Header mismatch: the MCP-Protocol-Version header is missing')
  if (String(header) !== named)
    return refusal(
      400,
      ERR_HEADER_MISMATCH,
      `Header mismatch: MCP-Protocol-Version header value '${String(header).slice(0, 40)}' does not match body value '${named.slice(0, 40)}'`,
    )
  if (named !== MODERN) return LEGACY.has(named) ? { modern: false } : unsupportedVersion(named)
  const caps = meta[META_CAPABILITIES]
  if (!caps || typeof caps !== 'object' || Array.isArray(caps))
    return refusal(400, -32602, `Invalid params: _meta["${META_CAPABILITIES}"] is required`)
  const method = headers['mcp-method']
  if (method === undefined) return refusal(400, ERR_HEADER_MISMATCH, 'Header mismatch: the Mcp-Method header is missing')
  if (String(method) !== msg.method)
    return refusal(
      400,
      ERR_HEADER_MISMATCH,
      `Header mismatch: Mcp-Method header value '${String(method).slice(0, 60)}' does not match body value '${msg.method.slice(0, 60)}'`,
    )
  // Mcp-Name mirrors the tool's name. (It would mirror a prompt's name or a
  // resource's address too; this server offers neither.)
  if (msg.method === 'tools/call') {
    const name = headers['mcp-name']
    const inBody = typeof params.name === 'string' ? params.name : ''
    if (name === undefined) return refusal(400, ERR_HEADER_MISMATCH, 'Header mismatch: the Mcp-Name header is missing')
    if (headerValue(name) !== inBody)
      return refusal(
        400,
        ERR_HEADER_MISMATCH,
        `Header mismatch: Mcp-Name header value '${headerValue(name).slice(0, 80)}' does not match body value '${inBody.slice(0, 80)}'`,
      )
  }
  return { modern: true }
}

// ---- HTTP front door (stateless streamable HTTP) ---------------------------

const readBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > 1 << 20) reject(new Error('body too large'))
      else chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })

const rpcError = (res, status, code, message) => {
  if (!res.headersSent)
    res
      .writeHead(status, { 'content-type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }))
}

const sendJson = (res, status, body) => {
  if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
}

/** What the journal may hold of a client's own words: a method name, cut and cleaned. No argument is ever logged. */
const forLog = (s) => String(s).slice(0, 60).replace(/[^\w./:-]/g, '?')

if (process.argv.includes('--stdio')) {
  // Same tools over stdio, for local MCP clients and sandboxed inspection.
  // stdout is the JSON-RPC channel here — nothing may console.log.
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js')
  await buildServer().connect(new StdioServerTransport())
} else {
  // What the handshake says, asked of the SDK server once at start, so that
  // both eras give the same name, the same instructions and the same tools.
  const HELLO = (await viaSdk('initialize')).result
  const TOOLS = (await viaSdk('tools/list')).result.tools
  const TOOL_NAMES = new Set(TOOLS.map((t) => t.name))

  /**
   * One request of revision 2026-07-28 that eraOf has passed. Returns
   * `{ result }`, or `{ error }` with the HTTP status where it is not 200.
   */
  const answerModern = async ({ method, params }) => {
    const complete = (result) => ({
      resultType: 'complete',
      ...result,
      _meta: { ...(result._meta ?? {}), [META_SERVER]: HELLO.serverInfo },
    })
    if (method === 'server/discover')
      return {
        result: complete({
          supportedVersions: SUPPORTED,
          // No `listChanged`: this server offers no `subscriptions/listen`.
          capabilities: { tools: {} },
          instructions: HELLO.instructions,
          ttlMs: TTL_MS,
          cacheScope: 'public',
        }),
      }
    if (method === 'tools/list') return { result: complete({ tools: TOOLS, ttlMs: TTL_MS, cacheScope: 'public' }) }
    if (method === 'tools/call') {
      const name = typeof params.name === 'string' ? params.name : ''
      if (!TOOL_NAMES.has(name))
        return { error: { code: -32602, message: `Unknown tool: ${name.slice(0, 80) || '(no name)'}` } }
      const args = params.arguments ?? {}
      if (typeof args !== 'object' || Array.isArray(args))
        return { error: { code: -32602, message: 'Invalid params: arguments must be an object' } }
      const answer = await viaSdk('tools/call', { name, arguments: args })
      return answer.error ? { error: answer.error } : { result: complete(answer.result) }
    }
    // `initialize` and `ping` are not methods of this revision; nor is anything this server does not offer.
    return { status: 404, error: { code: -32601, message: `Method not found: ${String(method).slice(0, 60)}` } }
  }

  createServer(async (req, res) => {
    // Permissive CORS: read-only public data; lets browser-based MCP clients in.
    // Mcp-Method and Mcp-Name since 1.1.0: a browser client of 2026-07-28 sends them on every POST.
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Mcp-Method, Mcp-Name, Last-Event-ID',
    )
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id')
    try {
      const path = (req.url ?? '/').split('?')[0]
      if (req.method === 'OPTIONS') return void res.writeHead(204).end()
      if (path === '/healthz' || path === '/mcp/healthz')
        return void res.writeHead(200, { 'content-type': 'text/plain' }).end(`ok ${VERSION} data=${DATA.generated}`)
      if (path !== '/mcp' && path !== '/') return void rpcError(res, 404, -32000, 'not found: the MCP endpoint is /mcp')
      if (req.method !== 'POST') {
        // Allow since 1.1.0: a 405 names the methods that are allowed (RFC 9110).
        res.setHeader('Allow', 'POST, OPTIONS')
        return void rpcError(res, 405, -32000, 'stateless server: POST JSON-RPC to /mcp (no SSE stream, no sessions)')
      }

      let body
      try {
        body = JSON.parse(await readBody(req))
      } catch {
        return void rpcError(res, 400, -32700, 'parse error: body must be JSON')
      }

      // A request of revision 2026-07-28 is answered here. Everything else is
      // the SDK's, exactly as before 1.1.0.
      if (body && typeof body === 'object' && !Array.isArray(body) && typeof body.method === 'string') {
        if (typeof body.id === 'string' || typeof body.id === 'number') {
          const era = eraOf(body, req.headers)
          if (era.refuse) {
            console.log(`mcp refused ${era.refuse.error.code} ${forLog(body.method)}`)
            return void sendJson(res, era.refuse.status, { jsonrpc: '2.0', id: body.id, error: era.refuse.error })
          }
          if (era.modern) {
            const t0 = Date.now()
            let out
            try {
              out = await answerModern(body)
            } catch (e) {
              console.error(e)
              out = { error: { code: -32603, message: 'Internal error' } }
            }
            // The journal shows how many clients have moved to the new revision: the method, a tool of ours by name, the outcome.
            const tool = body.method === 'tools/call' && TOOL_NAMES.has(body.params.name) ? ` ${body.params.name}` : ''
            console.log(`mcp ${MODERN} ${forLog(body.method)}${tool} ${out.error ? out.error.code : 'ok'} ${Date.now() - t0}ms`)
            return void sendJson(
              res,
              out.status ?? 200,
              out.error
                ? { jsonrpc: '2.0', id: body.id, error: out.error }
                : { jsonrpc: '2.0', id: body.id, result: out.result },
            )
          }
        } else if (body.id === undefined && req.headers['mcp-protocol-version'] === MODERN) {
          // A notification under the new revision's header. The revision defines
          // none from a client over HTTP; one that comes is accepted and dropped.
          return void res.writeHead(202).end()
        }
      }

      const server = buildServer()
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined, // stateless
        enableJsonResponse: true, // plain JSON instead of SSE — proxy/curl friendly
      })
      res.on('close', () => {
        transport.close()
        server.close()
      })
      await server.connect(transport)
      await transport.handleRequest(req, res, body)
    } catch (e) {
      console.error(e)
      rpcError(res, 500, -32603, 'internal error')
    }
  }).listen(PORT, HOST, () => {
    console.log(`trainrouter-mcp v${VERSION} on ${HOST}:${PORT}, ${DATA.routes.length} routes, data ${DATA.generated}`)
  })
}
