# Can a headless browser run inside the sandbox? (probe, 2026-12-29)

Script: [bench/browser-probe.mjs](../bench/browser-probe.mjs). It builds a throwaway snapshot with Alpine's
`chromium` in its own cache dir (never the shared `~/.cache/aits`), screenshots a small page (a canvas and a
`console.log`) twice, dumps the DOM, and samples the machine's `MemAvailable` meanwhile. One machine, aarch64, on
zero-gravitas (Ryzen AI 9 HX 370), unkernel 0.3.

**Verdict: feasible, but slow and heavy.** Chromium 158 runs, renders the canvas, runs the script and prints its
console output. It needs a 3 GiB machine, doubles the snapshot, and each cold start costs 20-40 s. Not something to
put in the default snapshot. If it's wanted, it should be opt-in, with one browser kept running across calls.

## Numbers

| | |
|---|---|
| Package | `chromium` 158.0.8127.107 (Alpine, aarch64) + `font-dejavu`: **305 MiB installed** (`/usr/lib/chromium` 308 M) |
| Machine memory needed | **3072 MiB**. 1536 (the default) and 2048 fail the install with `No space left on device`: the root disk lives in the machine's memory |
| Snapshot | **1581 MB** at 3072 MiB vs **796 MB** for the default base at 1536 MiB. Part of the difference is the larger memory image itself |
| Snapshot build | 258 s (warm Python 170 s of it), against ~70-90 s for the default |
| `chromium --version` | 0.5 s |
| First `--screenshot` (cold) | **35.1 s**, `12713 bytes written to file /work/shot.png` |
| Second `--screenshot` | **22.9 s** (another cold start: every call is a fresh machine) |
| `--dump-dom` | **39 s**, with the script's effect in the DOM (`hello from the sandbox (script ran)`) |
| Console output | `INFO:CONSOLE:6] "probe: canvas drawn 42", source: file:///work/test.html (6)` |
| Pixels | 800x600 PNG; the red circle is there (`(300,140) = (238, 51, 51)`) |
| Guest memory | MemAvailable fell from ~1.53 GB to ~1.26 GB of 3.08 GB: Chromium takes ~270 MB on top |
| Host process RSS | ~6.4 GB with the 3 GiB machine and the 1.6 GB snapshot loaded |

## Errors, verbatim, and what fixed them

1. Default machine (1536 MiB), then 2048:
   `ERROR: chromium-158.0.8127.107-r0: failed to extract usr/lib/chromium/chromium: No space left on device`.
   Fixed by a 3072 MiB machine.
2. With a 3072 MiB machine, Chromium starts but aborts:
   `Failed to bind() /tmp/org.chromium.Chromium.LFnGJk/SingletonSocket: Not supported (95)` /
   `Failed to create a ProcessSingleton for your profile directory ... Aborting now`.
   `/tmp` and `/work` are host-backed mounts, so a Unix socket can't be bound there. Fixed by putting the profile and
   `TMPDIR` on the guest's own root file system: `--user-data-dir=/run/aits/chrome/profile`, `TMPDIR=/run/aits/chrome`.
   `/var` is root-only; `/run/aits` is the one guest directory the user owns.
3. Harmless, every run: no GPU (`EGL display types failed`, `Extension not supported: VK_KHR_surface`, `Exiting GPU
   process due to errors during initialization`). Chromium falls back to software rendering, and the canvas still
   draws.
4. Warnings only: `process type 'renderer' should be created through the zygote` (from `--no-zygote`), `drmGetDevices2()
   has not found any devices`, `InitializeSandbox() called with multiple threads` (`--no-sandbox`).

No seccomp, `/dev/shm` (avoided with `--disable-dev-shm-usage`) or missing-syscall failures showed up, and threads
work.

Flags that worked: `--headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage --no-first-run --no-zygote
--window-size=800,600 --user-data-dir=/run/aits/chrome/profile`.

## Playwright

Playwright's own Chromium builds are glibc builds for Ubuntu/Debian (x64 and arm64). They won't run on Alpine's musl,
and Playwright doesn't support Alpine. What could work is `playwright-core` (no bundled browser) driving the system
`chromium` through `executablePath` or `connectOverCDP`. The sandbox has Node, but that path is untested here: not
installed, since the bare browser was the question.

## If it's wanted

- **In the sandbox, opt-in**: a second snapshot (`aits --browser`, or a config switch) with chromium at 3 GiB, and a
  browser started once per session in a kept machine (`chromium --remote-debugging-port`, like any server left
  running). Only the first start would pay the ~35 s, and later screenshots would be page loads. Unmeasured: the next
  probe should time a page load in an already-running browser.
- **On the host instead (fallback)**: a host command (`shoot FILE.html`, like `look` or `websearch`) that copies the
  page and its assets out of `/work` into a temp folder and runs the host's own headless Chrome or Edge
  (`msedge --headless=new --screenshot` exists on every Windows machine), then puts the PNG back in `/work`. Fast and
  no snapshot cost, but it runs a browser outside the sandbox, so the page must stay offline: no network, or fetch's
  approval for every site it loads. It's also Windows-only unless a browser is found elsewhere.

The probe's cache (`%TEMP%\aits-browser-probe`, 1.6 GB) was deleted after the run.
