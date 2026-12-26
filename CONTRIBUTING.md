# Contributing

Thank you for wanting to make this atlas better.

This repository holds two things: the open dataset of World Train Map (`data/`) and the source of its MCP server (`mcp/`). Both are copies. The data files are exported from the atlas the site is built from, and `mcp/server.mjs` is the file the hosted server runs, so a pull request that edits them here cannot be merged as it is: the next export would overwrite it. An issue reaches the source, and the fix comes back here with the next export.

## A route is wrong

Open an issue with the route's `id` (the first column of `routes.csv`, also the last part of its page address), what is wrong, and a source that says so: the operator's page, a timetable, a press release. A wrong distance, a service that no longer runs, a wrong opening year, a line drawn on the wrong rails: all of it is welcome.

A line that is drawn wrongly usually comes from the route's relation on OpenStreetMap. A fix made there reaches every map that reads OpenStreetMap, this one included.

## A route is missing

Open an issue with both ends, the operator or the line's name and, if you know it, its OpenStreetMap route relation. Two rules decide most requests: each railway is drawn once (a service that runs entirely over track another route already draws is turned down), and every route carries the year its line opened, from a source.

## The MCP server

For a problem with the server, please name the client you used, the tool you called with its arguments, and what came back. For a change:

* Tool descriptions state plain facts: what a tool takes and what it returns. No instructions to the model and no names of other tools; guidance belongs in the server's instructions.
* Tool names and arguments stay as they are: clients built on the endpoint depend on them. A field may be added to an answer, never renamed or removed.
* `node mcp/conformance.mjs http://127.0.0.1:8901/mcp` checks a running copy (`npm install && npm start`). Please say that it passed.

## Anything else

Open an issue: a column that is unclear, a file that does not load, a question about the two licences (facts CC BY 4.0, lines ODbL 1.0).
