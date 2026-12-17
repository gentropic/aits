#!/usr/bin/env node
// aitsd: the aits daemon (see src/daemon/server.js). Normally started by dust-sprites at login, or by `aits --bg`.
import { ensureJSPI } from "../src/index.js";
await ensureJSPI();
const { main } = await import("../src/daemon/server.js");
await main();
