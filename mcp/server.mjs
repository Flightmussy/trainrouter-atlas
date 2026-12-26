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
// 1.1.2 (26 December 2026): the two lists that had no bound are frugal by
// default (the directory's policy asks that of a server). routes_in_country
// and night_trains return the 25 best known routes with `total` and `showing`,
// and take an optional `limit` up to 200 for the rest: Germany's 151 routes
// were 53,000 characters in one answer, the 140 night trains 50,000. Nothing
// else changed; a caller that passes no limit gets the top of the same list.
// 1.2.0 (26 December 2026): the three languages of the site. Until now the
// server read English names only: night trains from "Wien" were none,
// "Deutschland" and "日本" were unknown countries, and every link went to the
// English page. Now a place, a country or a route is found by its English,
// German or Japanese name, and every tool takes `lang` ("de" or "ja") and
// then answers with the names and the page links of that edition; without
// it the answers are the English ones of before. Countries are found by
// name or ISO code among all countries and territories, no longer by the
// first atlas name that contains the text ("UK" was Ukraine, "Niger" was
// Nigeria; "Turkey", "USA" and "Czech Republic" were unknown). atlas_stats
// names the three editions.
// 1.2.1 (26 December 2026): the search says what it reads. It has always read
// a route's one-line highlight beside its name, cities, train, operator and
// countries, and the description did not say so: "glacier" finds the Empire
// Builder, whose highlight names Glacier National Park, with nothing in the
// answer to show why. The description now names the highlight, and a route
// found through its highlight alone carries it in the answer. Seen in the
// test of the connector in Claude before the directory submission: Claude
// pointed at it.
const VERSION = '1.2.1'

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

/**
 * Accent-insensitive lowercase ("Zürich" → "zurich"). Only the Latin combining marks are dropped: the voicing
 * marks of kana stay, so パリ (Paris) is never バリ (Bali). Half-width kana and full-width letters are read as
 * the usual ones; nothing else is folded ("22¾ miles" must not come to hold "23", which a blanket NFKD does).
 */
const norm = (s) =>
  (/[\uff01-\uff5e\uff61-\uff9f]/.test(s) ? s.normalize('NFKC') : s)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .toLowerCase()
/** True for a text in kana or kanji: such a text is compared whole, a Latin one word by word. */
const isCjk = (s) => /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/.test(s)

// ---- the three languages (since 1.2.0) ---------------------------------------

/**
 * The site is published in English, German and Japanese, every page at the same path under /de and /ja. The
 * snapshot carries the German and Japanese names the pages themselves show (route, place and country names,
 * category labels, durations): the server reads a name in any of the three, and with `lang` it answers with the
 * names and the page links of that edition. A route's texts (story, highlight, sights) stay English: the German
 * ones on the site are machine translated and not read by a native speaker, and a client translates better from
 * the original. The open data build has no such tables: there `lang` changes the links and names stay English.
 */
const LANGS = ['en', 'de', 'ja']
const I18N = DATA.i18n ?? {}
const pick = (lang, table, key, en) => (lang === 'en' ? en : (I18N[lang]?.[table]?.[key] ?? en))
const routeNameIn = (r, lang) => pick(lang, 'routes', r.id, r.name)
const placeIn = (place, lang) => pick(lang, 'places', place, place)
const countryIn = (c, lang) => pick(lang, 'countries', c.code, c.name)
const categoryIn = (key, lang) => pick(lang, 'categories', key, DATA.categories[key] ?? key)
const durationIn = (d, lang) => pick(lang, 'durations', d, d)
/** A page of the site in `lang`: the same path under /de or /ja. Every page a tool links has both twins. */
const pageIn = (url, lang) =>
  lang === 'en' || !url?.startsWith(`${DATA.site.url}/`) ? url : `${DATA.site.url}/${lang}${url.slice(DATA.site.url.length)}`
const OTHER_LANGS = LANGS.filter((l) => l !== 'en' && I18N[l])

/** Every spelling of a place the server knows (English, German, Japanese), ready to compare. */
const FORMS = new Map()
const formsOf = (place) => {
  let forms = FORMS.get(place)
  if (!forms) {
    forms = [...new Set([place, ...OTHER_LANGS.map((l) => placeIn(place, l))].map(norm))]
    FORMS.set(place, forms)
  }
  return forms
}
const wordIn = (hay, needle) => new RegExp(`(^|[^a-z])${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z])`).test(hay)

/**
 * Word-boundary city test in any of the three languages: "Zurich HB" ∋ "Zürich" and "Wien" finds Vienna, but
 * "Venice" ∌ "Nice". A Japanese name has no spaces, so its boundaries are the marks Japanese place names are
 * written with (フランクフルト・アム・マイン, 東京（新宿）): 東京 finds both, with or without 駅 (station) or 市
 * (city) at its end, and バリ is neither パリ nor the start of バリャドリッド. 大阪 also finds 新大阪, as "Osaka"
 * finds "Shin-Osaka".
 */
const JA_EDGE = '[・（）()＝―/\\s]'
const cityMatch = (place, city) => {
  const q = norm(city).trim()
  if (!q) return false
  if (!isCjk(q)) return formsOf(place).some((f) => !isCjk(f) && wordIn(f, q))
  const bare = q.replace(/[駅市]$/u, '') || q
  const whole = new RegExp(`(^|${JA_EDGE})${bare.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|${JA_EDGE})`, 'u')
  return formsOf(place).some((f) => isCjk(f) && (whole.test(f) || f === `新${bare}`))
}
/** True when a caller's text names `place` in any of the three languages ("Wien Hbf" names Vienna). */
const namesPlace = (text, place) => {
  const t = norm(text)
  return formsOf(place).some((f) => (isCjk(f) ? t.includes(f) : wordIn(t, f)))
}

const CATEGORY_KEYS = Object.keys(DATA.categories)
/** The categories as a phrase for the instructions: "high-speed, classic, night, scenic, heritage, mountain and luxury". */
const CATEGORY_PHRASE =
  CATEGORY_KEYS.length > 1 ? `${CATEGORY_KEYS.slice(0, -1).join(', ')} and ${CATEGORY_KEYS[CATEGORY_KEYS.length - 1]}` : String(CATEGORY_KEYS[0])

/** The same without the highlight: what the answer itself shows of a route (1.2.1 tells the two apart). */
const SHOWN = new Map()
const shownHaystack = (r) => {
  let hay = SHOWN.get(r.id)
  if (hay === undefined) {
    hay = norm([r.name, r.from, r.to, r.train, r.operator, r.countries.map((c) => c.name).join(' ')].join(' '))
    SHOWN.set(r.id, hay)
  }
  return hay
}

/** What a free-text search reads of a route in English, as it always did: a word of the query may sit anywhere in it. */
const HAY = new Map()
const routeHaystack = (r) => {
  let hay = HAY.get(r.id)
  if (hay === undefined) {
    hay = norm([r.name, r.from, r.to, r.train, r.operator, r.countries.map((c) => c.name).join(' '), r.highlight].join(' '))
    HAY.set(r.id, hay)
  }
  return hay
}

/**
 * The German and Japanese side of a search (since 1.2.0). A word of the query counts when it is a whole word of a
 * German name ("Wien", "Köln") or a part of a Japanese one (東京): whole words, because a German name read loosely
 * answers English questions wrongly ("ice" is in "Eurostar Continental Route Services", "land" in Deutschland).
 * Places and countries are always read. Route names are read only when the query finds nothing without them:
 * a German route name is often the name of a longer line ("Bahnstrecke Budapest–Belgrad–Skopje–Athen" heads the
 * Belgrade–Niš card), which would put that card among the answers to "Budapest". So a caller who writes English
 * is answered as before, "München" finds the routes of Munich, and "Transsibirische Eisenbahn" finds its route.
 */
const wordsOf = (s) => norm(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean)
const LOCAL = new Map()
const localSide = (r) => {
  let side = LOCAL.get(r.id)
  if (!side) {
    const gather = (texts) => {
      const all = texts.filter(Boolean).map(norm)
      return { words: new Set(all.flatMap((t) => wordsOf(t).filter((w) => !isCjk(w)))), cjk: all.filter(isCjk) }
    }
    side = {
      places: gather(OTHER_LANGS.flatMap((l) => [placeIn(r.from, l), placeIn(r.to, l), ...r.countries.map((c) => countryIn(c, l))])),
      names: gather(OTHER_LANGS.map((l) => routeNameIn(r, l))),
      nameText: norm(OTHER_LANGS.map((l) => routeNameIn(r, l)).join(' | ')),
    }
    LOCAL.set(r.id, side)
  }
  return side
}
const inSide = (side, word) => (isCjk(word) ? side.cjk.some((t) => t.includes(word)) : side.words.has(word))
/** True when one word of the query is a German or Japanese name of the route's places or countries (or, asked for, of the route). */
const localFits = (r, token, withNames) => {
  const side = localSide(r)
  const parts = isCjk(token) ? [token] : wordsOf(token)
  return parts.length > 0 && parts.every((w) => inSide(side.places, w) || (withNames && inSide(side.names, w)))
}
/** True when one word of the query fits the route: anywhere in its English text, or as a German or Japanese name. */
const tokenFits = (r, token, withNames) => routeHaystack(r).includes(token) || localFits(r, token, withNames)

/** Compact route view for list results (full detail lives in get_route), in the language asked for. */
const brief = (r, lang = 'en') => ({
  id: r.id,
  name: routeNameIn(r, lang),
  from: placeIn(r.from, lang),
  to: placeIn(r.to, lang),
  category: categoryIn(r.category, lang),
  countries: r.countries.map((c) => countryIn(c, lang)),
  km: r.km,
  duration: durationIn(r.duration, lang),
  operator: r.operator,
  fameRank: r.fameRank,
  url: pageIn(r.url, lang),
})

const byFame = (a, b) => (a.fameRank ?? 9999) - (b.fameRank ?? 9999)

// ---- countries -------------------------------------------------------------

/** The countries of the atlas: ISO code → the English name the atlas writes. */
const ATLAS_COUNTRIES = new Map()
for (const r of DATA.routes) for (const c of r.countries) ATLAS_COUNTRIES.set(c.code, c.name)

/**
 * Names in use that neither the atlas nor CLDR lists, by ISO code. Until 1.2.0 a country was found by the first
 * atlas name that CONTAINED the caller's text, so "UK" was Ukraine, "Niger" was Nigeria and "a" was France, while
 * "Turkey", "USA" and "Czech Republic" were unknown (the atlas writes Türkiye, United States and Czechia).
 * The four nations of the United Kingdom are read as the United Kingdom, which is what the atlas counts.
 */
const COUNTRY_ALIASES = {
  GB: ['UK', 'U.K.', 'Great Britain', 'Britain', 'England', 'Scotland', 'Wales', 'Northern Ireland', 'Großbritannien', 'Schottland', 'Nordirland', 'イングランド', 'スコットランド', 'ウェールズ'],
  US: ['USA', 'U.S.', 'U.S.A.', 'America', 'United States of America', 'Amerika', 'Vereinigte Staaten von Amerika', '米国'],
  TR: ['Turkey', 'Turkiye'],
  CZ: ['Czech Republic', 'Tschechische Republik'],
  NL: ['Holland', 'The Netherlands'],
  KR: ['Republic of Korea'],
  RU: ['Russian Federation'],
  CI: ['Ivory Coast', 'Elfenbeinküste'],
  MM: ['Burma', 'Birma'],
  BY: ['Weißrussland'],
  MD: ['Moldau', 'Moldawien'],
  MK: ['Macedonia', 'Mazedonien'],
  SZ: ['Swaziland'],
  TL: ['East Timor', 'Osttimor'],
  CV: ['Cape Verde'],
  CD: ['Democratic Republic of the Congo', 'DRC', 'Demokratische Republik Kongo'],
  CN: ["People's Republic of China", 'Volksrepublik China'],
  AE: ['UAE', 'VAE'],
  VA: ['Vatican', 'Vatikan'],
}
/** Two-letter codes in use that are not the ISO code. */
const CODE_ALIASES = { UK: 'GB' }

/** How a country name is compared: accents and case as norm() does, "&" as "and", punctuation as a space, no leading "the". */
const nameKey = (s) =>
  norm(s)
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/^the /, '')

/**
 * Every country the server can be asked for. From the snapshot: all countries and territories by their names in
 * the three languages, so a country without routes is known as one. In the open data build: the countries of the
 * atlas by their English names. Where two countries share a name, the one with routes keeps it.
 */
const REGIONS = (DATA.regions ?? [...ATLAS_COUNTRIES].map(([code, name]) => ({ code, name, names: [name] }))).map((r) => ({
  code: r.code,
  name: ATLAS_COUNTRIES.get(r.code) ?? r.name,
  hasRoutes: ATLAS_COUNTRIES.has(r.code),
  keys: [...new Set([...r.names, ...(COUNTRY_ALIASES[r.code] ?? [])].map(nameKey).filter(Boolean))],
}))
const REGION_BY_CODE = new Map(REGIONS.map((r) => [r.code, r]))
const REGION_BY_KEY = new Map()
for (const r of REGIONS)
  for (const k of r.keys) if (!REGION_BY_KEY.has(k) || (r.hasRoutes && !REGION_BY_KEY.get(k).hasRoutes)) REGION_BY_KEY.set(k, r)

/**
 * The country a caller names: a two-letter ISO code, or a name in English, German or Japanese; else a partial
 * name in Latin script of four letters or more (the start of a name, or a whole word of it) that fits one
 * country only, the countries with routes first. Gives `{ c }` or `{ error }`, the error naming the candidates
 * when a partial name fits several.
 */
function resolveCountry(q) {
  const raw = String(q).trim()
  const unknown = { error: `Unknown country "${raw.slice(0, 60)}"` }
  if (/^[A-Za-z]{2}$/.test(raw)) {
    const code = raw.toUpperCase()
    const c = REGION_BY_CODE.get(CODE_ALIASES[code] ?? code)
    return c ? { c } : unknown
  }
  const key = nameKey(raw)
  if (!key) return unknown
  const exact = REGION_BY_KEY.get(key)
  if (exact) return { c: exact }
  if (key.length < 4 || isCjk(key)) return unknown
  const fits = REGIONS.filter((r) => r.keys.some((k) => !isCjk(k) && (k.startsWith(key) || ` ${k} `.includes(` ${key} `))))
  const withRoutes = fits.filter((r) => r.hasRoutes)
  const pool = withRoutes.length ? withRoutes : fits
  if (pool.length === 1) return { c: pool[0] }
  if (!pool.length) return unknown
  return {
    error: `"${raw.slice(0, 60)}" fits more than one country: ${pool.slice(0, 8).map((r) => `${r.name} (${r.code})`).join(', ')}${pool.length > 8 ? ', ...' : ''}`,
  }
}

const clamp = (v, lo, hi, dflt) => Math.max(lo, Math.min(hi, v ?? dflt))

/** How many routes a country list or the night train list returns when no limit is given, and at most (since 1.1.2). */
const LIST_DEFAULT = 25
const LIST_MAX = 200

/**
 * All tools are read-only lookups over a bundled data snapshot: no side effects.
 * destructiveHint since 1.1.0: the directories that list MCP servers read it
 * beside readOnlyHint, and a client that knows only one of the two is told too.
 */
const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
/** A tool's annotations: the hints, and its title again for clients older than 2025-06-18, which read it there. */
const hints = (title) => ({ title, ...RO })

/** Every reply carries the site as source — the whole point of the exercise. In German or Japanese: that edition's home. */
const reply = (payload, lang = 'en') => ({
  content: [
    {
      type: 'text',
      text: JSON.stringify(
        { source: `${DATA.site.name}, ${lang === 'en' ? DATA.site.url : `${DATA.site.url}/${lang}/`}`, ...payload },
        null,
        1,
      ),
    },
  ],
})

/** The argument every tool takes since 1.2.0. */
const LANG_ARG = () =>
  z
    .enum(LANGS)
    .optional()
    .describe('Language of the names and page links in the answer: "en" (default), "de" for German or "ja" for Japanese. The facts are the same in each.')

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
        'night trains by city, and journey times between European cities. Names and page links in English, German or Japanese.',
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
        `full, by the id a list gave; famous_routes for the best known journeys; routes_in_country for the routes ` +
        `of one country; night_trains for sleepers, all of them or those from one city; city_pair for journey ` +
        `times between two European cities; and atlas_stats for the totals and the site's browse pages. ` +
        // Since 1.1.2, with the bound on the two lists that had none.
        `Lists come best known first; routes_in_country and night_trains return ${LIST_DEFAULT} routes by default ` +
        `with the total count, and more with their limit argument. ` +
        // Since 1.2.0: the three editions of the site.
        `The site is published in English, German and Japanese, every page at the same path under /de and /ja. ` +
        (OTHER_LANGS.length
          ? `Places, countries and routes are understood by their English, German or Japanese names, and the lang ` +
            `argument of every tool ("de" or "ja") returns the names and the page links of that edition; a route's ` +
            `texts (story, highlight, sights) are in English.`
          : `The lang argument of every tool ("de" or "ja") returns the page links of that edition; this open data ` +
            `build knows names in English only.`),
    },
  )

  server.registerTool(
    'search_routes',
    {
      title: 'Search train routes',
      description:
        'Free-text search over every route in the World Train Map atlas: matches route name, cities, train name, ' +
        'operator, countries and the one-line highlight of a route, with names also read in German or Japanese, ' +
        'and with optional category and country filters. Accent-insensitive; every word of the query must match. ' +
        'Returns compact per-route facts with id and worldtrainmap.com URL, sorted by renown with route-name ' +
        'matches first; a route found through its highlight alone carries that highlight. With no query it lists ' +
        'the whole atlas by renown.',
      inputSchema: {
        query: z.string().optional().describe('Free text matched against name, cities, train, operator, countries and highlight, e.g. "glacier", "Tokyo", "München", "Amtrak". Without it, all routes are listed by renown.'),
        category: z.enum(CATEGORY_KEYS).optional().describe('Only routes in this category.'),
        country: z.string().optional().describe('Only routes crossing this country: its name in English, German or Japanese, or its 2-letter ISO code ("Switzerland", "Schweiz", "スイス" or "CH").'),
        limit: z.number().int().optional().describe('Max routes returned. Default 10, max 50.'),
        lang: LANG_ARG(),
      },
      annotations: hints('Search train routes'),
    },
    async ({ query, category, country, limit, lang = 'en' }) => {
      let routes = DATA.routes
      if (category) routes = routes.filter((r) => r.category === category)
      if (country) {
        const { c, error } = resolveCountry(country)
        if (error) return reply({ error }, lang)
        routes = routes.filter((r) => r.countries.some((x) => x.code === c.code))
      }
      if (query) {
        const tokens = norm(query).split(/\s+/).filter(Boolean)
        const qn = norm(query)
        // English text and German or Japanese places first; the German and Japanese route names only when that finds nothing.
        const found = routes.filter((r) => tokens.every((t) => tokenFits(r, t, false)))
        const byName = !found.length && OTHER_LANGS.length > 0
        routes = byName ? routes.filter((r) => tokens.every((t) => tokenFits(r, t, true))) : found
        const onName = (r) => norm(r.name).includes(qn) || (byName && localSide(r).nameText.includes(qn))
        routes = [...routes].sort((a, b) => (onName(a) ? 0 : 1) - (onName(b) ? 0 : 1) || byFame(a, b))
        // Since 1.2.1: a route no word of whose shown facts explains the match was found through its highlight, and says so.
        const seen = (r, t) => shownHaystack(r).includes(t) || localFits(r, t, byName)
        const n = clamp(limit, 1, 50, 10)
        return reply(
          {
            matches: routes.length,
            showing: Math.min(n, routes.length),
            routes: routes.slice(0, n).map((r) => (r.highlight && !tokens.every((t) => seen(r, t)) ? { ...brief(r, lang), highlight: r.highlight } : brief(r, lang))),
          },
          lang,
        )
      } else {
        routes = [...routes].sort(byFame)
      }
      const n = clamp(limit, 1, 50, 10)
      return reply({ matches: routes.length, showing: Math.min(n, routes.length), routes: routes.slice(0, n).map((r) => brief(r, lang)) }, lang)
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
      inputSchema: {
        id: z.string().describe('Exact route id in kebab-case, e.g. "glacier-express", as the route lists of this server give it.'),
        lang: LANG_ARG(),
      },
      annotations: hints('Get one route in full'),
    },
    async ({ id, lang = 'en' }) => {
      const r = DATA.routes.find((x) => x.id === id)
      if (!r) {
        const n = norm(id).replace(/-/g, ' ')
        const near = DATA.routes.filter((x) => norm(x.name).includes(n) || routeHaystack(x).includes(n))
        return reply(
          {
            error: `No route with id "${id}"`,
            suggestions: [...near].sort(byFame).slice(0, 5).map((x) => ({ id: x.id, name: routeNameIn(x, lang), url: pageIn(x.url, lang) })),
          },
          lang,
        )
      }
      const hubs = r.countries
        .map((c) => DATA.countryHubs.find((h) => h.code === c.code))
        .filter(Boolean)
        .map((h) => ({ country: countryIn(h, lang), url: pageIn(h.url, lang) }))
      return reply(
        {
          route: {
            ...r,
            // The names and the page of the edition asked for; the facts and the texts are the atlas's own.
            name: routeNameIn(r, lang),
            from: placeIn(r.from, lang),
            to: placeIn(r.to, lang),
            category: categoryIn(r.category, lang),
            duration: durationIn(r.duration, lang),
            countries: r.countries.map((c) => countryIn(c, lang)),
            url: pageIn(r.url, lang),
          },
          moreInCountry: hubs,
        },
        lang,
      )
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
      inputSchema: {
        limit: z.number().int().optional().describe('How many top-ranked routes. Default 25, max 100.'),
        lang: LANG_ARG(),
      },
      annotations: hints('Most famous train routes'),
    },
    async ({ limit, lang = 'en' }) => {
      const n = clamp(limit, 1, 100, 25)
      const top = [...DATA.routes].sort(byFame).slice(0, n)
      return reply({ routes: top.map((r) => ({ rank: r.fameRank, ...brief(r, lang) })) }, lang)
    },
  )

  server.registerTool(
    'routes_in_country',
    {
      title: 'Train routes in a country',
      description:
        `The atlas routes crossing one country, sorted by renown: the ${LIST_DEFAULT} best known by default, with the ` +
        "total count, plus that country's worldtrainmap.com hub URL when it exists. An unrecognised country " +
        'returns an error; a country the atlas has no route in returns an empty list. Suited to "trains in X" ' +
        'questions.',
      inputSchema: {
        country: z.string().describe('Country name in English, German or Japanese, or 2-letter ISO code, e.g. "Japan", "Schweiz", "日本" or "JP". Accent-insensitive; unambiguous partial names resolve.'),
        limit: z.number().int().optional().describe(`Max routes returned. Default ${LIST_DEFAULT}, max ${LIST_MAX}.`),
        lang: LANG_ARG(),
      },
      annotations: hints('Train routes in a country'),
    },
    async ({ country, limit, lang = 'en' }) => {
      const { c, error } = resolveCountry(country)
      if (error) return reply({ error }, lang)
      const routes = DATA.routes.filter((r) => r.countries.some((x) => x.code === c.code)).sort(byFame)
      const hub = DATA.countryHubs.find((h) => h.code === c.code)
      const n = clamp(limit, 1, LIST_MAX, LIST_DEFAULT)
      return reply(
        {
          country: countryIn(c, lang),
          ...(hub ? { countryPage: pageIn(hub.url, lang) } : {}),
          total: routes.length,
          showing: Math.min(n, routes.length),
          routes: routes.slice(0, n).map((r) => brief(r, lang)),
        },
        lang,
      )
    },
  )

  server.registerTool(
    'night_trains',
    {
      title: 'Night trains / sleepers',
      description:
        `Sleeper routes from the atlas, sorted by renown, with the total count: the ${LIST_DEFAULT} best known by ` +
        'default, from the whole atlas or only those starting or ending in a given city, with the per-city ' +
        'night-train guide URL when one exists. Suited to overnight and sleeper questions.',
      inputSchema: {
        city: z.string().optional().describe('Optional city filter matched against route endpoints (accent-insensitive), by its English, German or Japanese name, e.g. "Vienna", "Wien" or "ウィーン".'),
        limit: z.number().int().optional().describe(`Max routes returned. Default ${LIST_DEFAULT}, max ${LIST_MAX}.`),
        lang: LANG_ARG(),
      },
      annotations: hints('Night trains / sleepers'),
    },
    async ({ city, limit, lang = 'en' }) => {
      let routes = DATA.routes.filter((r) => r.category === 'night')
      const extra = {}
      if (city) {
        routes = routes.filter((r) => cityMatch(r.from, city) || cityMatch(r.to, city))
        const pg = DATA.nightCityPages.find((p) => cityMatch(p.name, city) || namesPlace(city, p.name))
        if (pg) extra.cityPage = pageIn(pg.url, lang)
      }
      routes = [...routes].sort(byFame)
      const n = clamp(limit, 1, LIST_MAX, LIST_DEFAULT)
      return reply(
        {
          ...(city ? { city } : {}),
          ...extra,
          allNightTrains: pageIn(`${DATA.site.url}/night-trains/`, lang),
          total: routes.length,
          showing: Math.min(n, routes.length),
          routes: routes.slice(0, n).map((r) => brief(r, lang)),
        },
        lang,
      )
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
        from: z.string().describe('Origin city by its English, German or Japanese name, e.g. "London", "Mailand" or "ミラノ". City name only, no station needed; accent-insensitive.'),
        to: z.string().describe('Destination city, e.g. "Paris".'),
        lang: LANG_ARG(),
      },
      annotations: hints('City-to-city by train'),
    },
    async ({ from, to, lang = 'en' }) => {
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
        return reply(
          {
            error: `No ${from} → ${to} guide in the atlas (city-pair coverage is European).`,
            tip: 'search_routes lists the routes that serve either city.',
          },
          lang,
        )
      const fmt = (min) => (min >= 60 ? `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}m` : `${min} min`)
      return reply(
        {
          ...(conn
            ? {
                journey: {
                  from: placeIn(conn.from, lang),
                  to: placeIn(conn.to, lang),
                  stations: `${conn.fromStation} → ${conn.toStation}`,
                  fastest: fmt(conn.fastestMin),
                  typical: fmt(conn.medianMin),
                  direct: conn.direct,
                  fewestChanges: conn.minTransfers,
                  operators: conn.operators,
                  guide: pageIn(conn.url, lang),
                },
              }
            : {}),
          ...(corridor.length ? { legendaryRoutesOnThisCorridor: corridor.map((r) => brief(r, lang)) } : {}),
        },
        lang,
      )
    },
  )

  server.registerTool(
    'atlas_stats',
    {
      title: 'Atlas coverage stats',
      description:
        'One-call snapshot of what the World Train Map atlas covers: total route count, countries, combined length ' +
        'in km, the category list, number of city-pair guides, data snapshot date, direct URLs to the main ' +
        'browse pages (world map, all routes, Europe/USA maps, night trains, scenic, by-country, city-to-city) and ' +
        'the English, German and Japanese editions of the site. Returns no individual routes. Suited to questions ' +
        'about what the atlas covers and to citing its totals.',
      inputSchema: { lang: LANG_ARG() },
      annotations: hints('Atlas coverage stats'),
    },
    async ({ lang = 'en' }) => {
      const page = (path) => pageIn(`${DATA.site.url}${path}`, lang)
      return reply(
        {
          about: `${DATA.site.name}: ${DATA.site.tagline}`,
          routes: DATA.stats.routes,
          countries: DATA.stats.countries,
          // Sum of every route's length — corridors shared by several routes
          // count once PER ROUTE here; see lineKm for the physical network.
          totalRouteKm: DATA.stats.totalKm,
          // Deduplicated km of physical line (shared corridors counted once).
          // Absent in the open-dataset fallback build, which has no geometry.
          ...(DATA.stats.lineKm ? { lineKm: DATA.stats.lineKm } : {}),
          categories: Object.fromEntries(CATEGORY_KEYS.map((k) => [k, categoryIn(k, lang)])),
          cityPairGuides: DATA.connections.length,
          browse: {
            interactiveMap: page('/'),
            allRoutes: page('/routes/'),
            europe: page('/europe-train-map/'),
            usa: page('/usa-train-map/'),
            nightTrains: page('/night-trains/'),
            scenic: page('/scenic-train-routes/'),
            luxury: page('/luxury-train-routes/'),
            byCountry: page('/train-routes/'),
            cityToCity: page('/trains/'),
          },
          // Since 1.2.0: the site's three editions, every page at the same path under each.
          editions: { en: `${DATA.site.url}/`, de: `${DATA.site.url}/de/`, ja: `${DATA.site.url}/ja/` },
          dataDate: DATA.generated,
        },
        lang,
      )
    },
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
