# World Train Map MCP server

[![World Train Map MCP server on Glama](https://glama.ai/mcp/servers/Flightmussy/trainrouter-atlas/badges/score.svg)](https://glama.ai/mcp/servers/Flightmussy/trainrouter-atlas)

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-flightmussy-trainrouter-atlas-1efd7bab/badge.svg)](https://www.tensorblock.co/mcp/servers/github-flightmussy-trainrouter-atlas-1efd7bab)

The atlas as tools for AI assistants: search routes, pull route facts, list night trains, check city-to-city journey times.

**You don't need to run this.** A free hosted instance is live:

```
https://worldtrainmap.com/mcp
```

The site was TrainRouter until 11 August 2026; `https://trainrouter.com/mcp`, the address of the first registry entry, keeps answering directly (JSON-RPC clients do not follow redirects), so nothing configured earlier has broken.

- **Claude (claude.ai):** Settings → Connectors → *Add custom connector* → paste the URL
- **Claude Code:** `claude mcp add --transport http worldtrainmap https://worldtrainmap.com/mcp`
- **Gemini CLI:** `gemini extensions install https://github.com/Flightmussy/trainrouter-atlas` (this repository carries a `gemini-extension.json`)
- **Any MCP client:** `{ "mcpServers": { "worldtrainmap": { "type": "http", "url": "https://worldtrainmap.com/mcp" } } }`

Registry entry: [`com.worldtrainmap/atlas`](https://registry.modelcontextprotocol.io/v0/servers?search=worldtrainmap) (until 26 December 2026 `com.trainrouter/atlas`, now deprecated there) · Details: [worldtrainmap.com/mcp-server](https://worldtrainmap.com/mcp-server/)

## Run it yourself

From the repo root:

```bash
npm install
npm start                     # Streamable HTTP on http://127.0.0.1:8901/mcp (PORT / HOST env to change)
node mcp/server.mjs --stdio   # the same tools over stdio, for local MCP clients
```

Or without a clone, straight from GitHub (the first start takes some seconds):

```bash
npx -y github:Flightmussy/trainrouter-atlas --stdio
```

## About this code

`server.mjs` is the exact source of the hosted server: plain Node ≥ 18, stateless Streamable-HTTP JSON-RPC, no auth, read-only. Hosted, it loads `data.json`, a snapshot generated from the site's source at deploy time. It includes per-route stories that are not part of the open dataset, so that snapshot is not in this repo. Without it, the server derives its data from the open dataset in [`../data/`](../data/) automatically: every tool works; route stories, photos and the city-to-city journey guides stay exclusive to the hosted endpoint.

## Tools

| Tool | What it does |
| --- | --- |
| `search_routes` | Free text search over every route (name, cities, train, operator, countries), with optional category and country filters |
| `get_route` | One route in full by its id: distance, fastest time, top speed, operator, rolling stock, opening year and its page |
| `famous_routes` | The best known train journeys in the atlas's order of renown |
| `routes_in_country` | The routes crossing one country, best known first: 25 by default with the total, up to 200 with `limit` |
| `night_trains` | The sleepers, all of them or those from one city, best known first: 25 by default with the total, up to 200 with `limit` |
| `city_pair` | Journey facts between two European cities (hosted server only) and the atlas routes on that corridor |
| `atlas_stats` | What the atlas covers: totals, categories and the site's browse pages |

All seven are read only, and every answer names the route's page on worldtrainmap.com as its source. Their descriptions state what each returns; which tool answers which question is said in the server's instructions (the rule of Claude's Connectors Directory for tool descriptions, followed since 1.1.1).

## Languages

World Train Map is published in English, German and Japanese, every page at the same path under `/de` and `/ja`. Since 1.2.0 the hosted server works in all three:

- A place, a country or a route is found by its English, German or Japanese name: night trains from `Wien` or `ウィーン`, routes in `Deutschland` or `日本`, a search for `Transsibirische Eisenbahn` or `シベリア鉄道`.
- Every tool takes `lang` (`"de"` or `"ja"`) and then answers with the names and the page links of that edition. Without it the answer is the English one. A route's texts (story, highlight, sights) are English in every language.
- A country is found by its ISO code or its name among all countries and territories (`UK`, `USA`, `Turkey`, `Tschechien`, `トルコ`); a country the atlas has no route in returns an empty list, and a partial name that fits several returns an error that names them.

The German and Japanese names are the ones the site's own pages show (read from German and Japanese Wikipedia and Wikidata, not translated). They are part of the hosted snapshot, not of the open dataset: run from this repository, `lang` changes the page links and the names stay English.

## Protocol

The server speaks two eras of the Model Context Protocol on one endpoint since 1.1.0: the handshake revisions (2025-11-25 and older, through the MCP SDK) and revision 2026-07-28, which has no handshake and puts the version and the client's capabilities into every request. A client of either era gets the same tools and the same answers. Over stdio it speaks the handshake revisions.

[`conformance.mjs`](conformance.mjs) checks a running copy against both eras, about 150 read only requests:

```bash
node mcp/conformance.mjs http://127.0.0.1:8901/mcp   # a local copy
node mcp/conformance.mjs                             # the hosted server
```
