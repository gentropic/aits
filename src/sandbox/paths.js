// Paths only (no unkernel import), so thin clients can use them without loading the sandbox.
import { homedir } from "node:os";
import { join } from "node:path";
export const cacheDir = () => process.env.AITS_CACHE || join(homedir(), ".cache", "aits");
