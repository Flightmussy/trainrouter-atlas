Thank you for the pull request.

The files in `data/` are exported from the atlas the site is built from, and `mcp/server.mjs` is a copy of the file the hosted server runs, so a change to them here cannot be merged as it is: the next export would overwrite it. It is read all the same, and a correction is made at the source. See CONTRIBUTING.md.

**What does this change?**

**Why?**
