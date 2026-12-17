#!/usr/bin/env node
//
// author-server.mjs -- a single dev server for the whole distribution/ tree.
//
// Serves distribution/$NATLANG as one origin (so quizzes, self-guided
// lessons, and plain pages are all reachable from one running process
// instead of each needing their own bespoke local-preview script), watches
// the rest of the repo, and re-runs `make` (+ build-mdquiz) whenever
// something changes, live-reloading the browser when the rebuild succeeds.
//
// Self-guided lessons are special-cased: rather than serving their (broken,
// as of this writing -- see README) production vite build, each one gets
// its own vite dev server mounted in middleware mode at its own URL prefix,
// so authors get real HMR on the React source while previewing.

import http from 'node:http';
import http2 from 'node:http2';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import dns from 'node:dns/promises';
import readline from 'node:readline';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import chokidar from 'chokidar';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOPDIR = path.resolve(__dirname, '..', '..');

const RELOAD_PATH = '/__author/reload';

// A real hostname bootstrapworld.org's WordPress CORS allow-list can trust
// (see README-author.adoc), as opposed to bare 127.0.0.1/localhost -- which
// isn't a trustworthy identity to allow-list with credentials at all, since
// it's just "whatever's listening on that port on that machine". This
// domain deliberately has no public DNS record; it only resolves at all on
// a machine where an author has added it to /etc/hosts themselves, which is
// what makes it safe to allow-list. If it's not set up, teacher-hash and
// quiz-link fetches just keep failing the same way they always have --
// nothing else here depends on this succeeding.
const DEV_HOSTNAME = 'dev-author.bootstrapworld.org';

async function detectDevHostname() {
  try {
    // /etc/hosts is checked before any real DNS query, so this resolves
    // near-instantly when it's set up; bounded with a timeout so a slow or
    // absent network (this domain has no public DNS record, so a real
    // lookup means a slow NXDOMAIN, not a fast one) can't stall startup.
    const lookup = dns.lookup(DEV_HOSTNAME);
    const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 1500));
    const result = await Promise.race([lookup, timeout]);
    return result && (result.address === '127.0.0.1' || result.address === '::1') ? DEV_HOSTNAME : null;
  } catch {
    return null;
  }
}

const CERT_DIR = path.join(TOPDIR, '.author-certs');

// Generates (once, cached in .author-certs/) a locally-trusted TLS cert for
// DEV_HOSTNAME via mkcert, so `author` can serve HTTPS -- which turns out to
// be required, not optional, for the WordPress login cookie to be sent at
// all. Browsers now treat http:// and https:// as different "sites" for
// SameSite cookie purposes ("schemeful same-site"), so even with the right
// CORS origin and /etc/hosts entry, a SameSite=Lax cookie set by
// https://bootstrapworld.org is never attached to a fetch from a plain
// http:// origin, regardless of how the two hosts' domains relate.
//
// Returns {key, cert} buffers, or null if mkcert isn't installed (or its
// local CA hasn't been trusted yet via `mkcert -install`, which this
// deliberately never runs itself -- installing a root CA is a system trust
// change, not something to do without the author doing it themselves).
async function ensureDevCert(hostname) {
  const keyPath = path.join(CERT_DIR, `${hostname}-key.pem`);
  const certPath = path.join(CERT_DIR, `${hostname}.pem`);
  if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    return { key: await fsp.readFile(keyPath), cert: await fsp.readFile(certPath) };
  }
  await fsp.mkdir(CERT_DIR, { recursive: true });
  const ok = await new Promise((resolve) => {
    const mkcert = spawn('mkcert', ['-cert-file', certPath, '-key-file', keyPath, hostname], { stdio: 'inherit' });
    mkcert.on('error', () => resolve(false)); // mkcert not on PATH
    mkcert.on('exit', (code) => resolve(code === 0));
  });
  if (!ok || !fs.existsSync(keyPath) || !fs.existsSync(certPath)) return null;
  return { key: await fsp.readFile(keyPath), cert: await fsp.readFile(certPath) };
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.shtml': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.jsx': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.eot': 'application/vnd.ms-fontobject',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.zip': 'application/zip',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
};

const COLOR = { red: '\x1b[31m', green: '\x1b[32m', cyan: '\x1b[36m', yellow: '\x1b[33m', reset: '\x1b[0m' };
const log = {
  info: (msg) => console.log(`${COLOR.cyan}➤${COLOR.reset} ${msg}`),
  ok: (msg) => console.log(`${COLOR.green}✓${COLOR.reset} ${msg}`),
  warn: (msg) => console.log(`${COLOR.yellow}!${COLOR.reset} ${msg}`),
  err: (msg) => console.log(`${COLOR.red}✗${COLOR.reset} ${msg}`),
};

function parseArgs(argv) {
  const opts = {
    port: parseInt(process.env.PORT, 10) || 8000,
    natlang: process.env.NATLANG || 'en-us',
    build: true,
    clean: true,
    open: true,
    openChanged: true,
    watch: true,
    fastpath: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') opts.port = parseInt(argv[++i], 10);
    else if (a === '--nomake') opts.build = false;
    else if (a === '--noclean') opts.clean = false;
    else if (a === '--no-open') opts.open = false;
    else if (a === '--no-watch') opts.watch = false;
    else if (a === '--fastpath') opts.fastpath = true;
    else if (a === '--no-open-changed') opts.openChanged = false;
    else if (a === '--help' || a === '-h') {
      console.log(`Usage: author [--port N] [--nomake] [--noclean] [--no-open] [--no-open-changed] [--no-watch] [--fastpath]

  --port N     serve on port N (default 8000, or $PORT)
  --nomake     skip the initial build; serve whatever's already in distribution/
  --noclean    keep distribution/ (and any PDFs or book already built there) and run an incremental
               make on startup, instead of wiping it first
  --no-open    don't open a browser window on startup (also stops pages opening on edit)
  --no-open-changed
               don't open a tab for each page whose .adoc you edit (by default one is
               opened after the rebuild, unless that page is already open)
  --no-watch   don't watch the repo or hot-rebuild on changes
  --fastpath   (experimental) rebuild just the edited page or lesson plan when only 1-3 existing
               ones changed (~1s instead of ~7s), falling back to a full make whenever that
               isn't safe. Off by default.

  NATLANG env var selects the language tree to serve (default en-us).`);
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${a}`);
      process.exit(1);
    }
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Build pipeline: `make` (pages + self-guided scaffolding) then build-mdquiz
// (quizzes). Overlapping triggers are coalesced: if changes arrive while a
// build is running, exactly one more build runs after it finishes.
// ---------------------------------------------------------------------------

// Fast path: when only a few existing workbook pages changed, lib/maker/fast-rebuild.sh
// rebuilds just those (~1s instead of ~7s). It exits 3 if the change isn't eligible and 4 if it
// tried and rolled back (distribution/ is untouched either way); both fall through to a normal
// `make`. Only used with `author --fastpath`.
let fastPathEnabled = false;
// True once a fast rebuild has run since the last full make: other generated files (the dependency
// graph, other lessons' pages that link to this page's title) may lag until a full make catches up.
// The build queue below runs one after FAST_IDLE_MS without edits.
let fastDirty = false;
const FAST_IDLE_MS = (parseInt(process.env.AUTHOR_FAST_IDLE_MS, 10) || 30) * 1000; // seconds; env override is for testing
function tryFastBuild(natlang, changedPaths) {
  return new Promise((resolve) => {
    if (!fastPathEnabled || !changedPaths || changedPaths.size === 0 || changedPaths.size > 3) return resolve(false);
    const files = [...changedPaths];
    const t0 = Date.now();
    const p = spawn(path.join(TOPDIR, 'lib', 'maker', 'fast-rebuild.sh'), files,
      { cwd: TOPDIR, env: { ...process.env, NATLANG: natlang }, stdio: ['ignore', 'ignore', 'inherit'] });
    p.on('error', () => resolve(false));
    p.on('exit', (code) => {
      if (code === 0) {
        log.ok(`Fast rebuild of ${files.length} page(s) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
        fastDirty = true;
        return resolve(true);
      }
      log.info('Fast rebuild not applicable -- running full make');
      resolve(false);
    });
  });
}

async function runBuild(natlang, changedPaths) {
  if (await tryFastBuild(natlang, changedPaths)) return true;
  return runMake(natlang, changedPaths);
}

function runMake(natlang, changedPaths) {
  return new Promise((resolve0) => {
    const resolve = (ok) => { if (ok) fastDirty = false; resolve0(ok); };
    const env = { ...process.env, NATLANG: natlang };
    // Tell dir-hoist-timestamp.sh exactly which files our chokidar watcher
    // saw change, so it can skip re-stating every file under lessons/ and
    // pathways/ just to rediscover what we already know. Unset (e.g. the
    // very first build, called from main() before any watch events exist)
    // falls back to its normal full scan.
    if (changedPaths && changedPaths.size > 0) {
      env.AUTHOR_CHANGED_PATHS = [...changedPaths].join('\n');
    }
    const make = spawn('make', [], { cwd: TOPDIR, env, stdio: 'inherit' });
    make.on('error', (e) => { log.err(`Could not run make: ${e.message}`); resolve(false); });
    make.on('exit', (code) => {
      if (code !== 0) return resolve(false);
      const quiz = spawn('./build-mdquiz', ['--skip-make'], { cwd: TOPDIR, env, stdio: 'inherit' });
      quiz.on('error', (e) => { log.err(`Could not run build-mdquiz: ${e.message}`); resolve(false); });
      quiz.on('exit', (qcode) => resolve(qcode === 0));
    });
  });
}

// make itself touches things inside the directories we watch on every run
// (dir-hoist-timestamp.sh bumps every lessons//pathways/ lesson directory's
// mtime -- filtered out in startWatcher below since those are addDir/unlinkDir
// events -- and the `phases` target unconditionally touches
// pathways/__sample/langs/en-us/lesson-order.txt). Left unchecked, either one
// re-triggers the watcher once the build that touched it finishes, forever,
// with no real edits involved. The lesson-order.txt touch is ignored by path
// in startWatcher; this cooldown is a general backstop for that plus any
// other such self-touch: events arriving within COOLDOWN_MS of a build
// finishing are assumed to be an echo of that build and are dropped rather
// than queued.
const COOLDOWN_MS = 2000;

// `busy` is shared with the hotkey commands (see runMakeVariant/startHotkeys
// below) so a watch-triggered build and a `b`/`f` keypress can never spawn
// `make` at the same time -- `force` in particular starts with `rm -fr
// distribution`, which would race a concurrent incremental build.
function makeBuildQueue(natlang, { onStart, onSuccess, onFailure }, busy) {
  let timer = null;
  let cooldownUntil = 0;
  let currentBuildPaths = new Set(); // paths folded into the in-flight build
  let pendingPaths = new Set();      // paths seen since, not yet folded into a build
  let idleTimer = null;

  // After fast rebuilds, run one full make once edits have stopped, so everything the fast path
  // doesn't touch (dependency graph, other lessons linking to a retitled page) catches up.
  function armIdle() {
    clearTimeout(idleTimer);
    if (!fastDirty) return;
    idleTimer = setTimeout(async () => {
      if (!fastDirty || busy.building || pendingPaths.size > 0) return armIdle();
      busy.building = true;
      log.info(`No edits for ${FAST_IDLE_MS / 1000}s -- running a full make to bring everything up to date`);
      // grey "syncing" badge while it runs, green "refresh to pick up changes" badge after; never an
      // automatic reload, which would throw away whatever they have open (e.g. unsaved code in an editor)
      onStart('sync');
      const ok = await runMake(natlang);
      busy.building = false;
      cooldownUntil = Date.now() + COOLDOWN_MS;
      if (ok) { log.ok('Full make complete (pages were not reloaded; refresh to see any catch-up changes)'); broadcastEvent('synced'); }
      else { log.err('Full make failed -- see errors above'); onFailure('watch'); }
      if (pendingPaths.size > 0 && !busy.building) runNow();
    }, FAST_IDLE_MS);
  }

  async function runNow() {
    busy.building = true;
    currentBuildPaths = pendingPaths;
    pendingPaths = new Set();
    log.info(`Rebuilding (${new Date().toLocaleTimeString()})…`);
    onStart('watch');
    const builtPaths = currentBuildPaths;
    const ok = await runBuild(natlang, builtPaths);
    busy.building = false;
    cooldownUntil = Date.now() + COOLDOWN_MS;
    currentBuildPaths = new Set();
    if (ok) {
      log.ok('Rebuild complete -- reloading browser');
      onSuccess(builtPaths);
    } else {
      log.err('Rebuild failed -- see errors above; not reloading');
      onFailure('watch');
    }
    if (pendingPaths.size > 0 && !busy.building) runNow();
    else armIdle();
  }

  return {
    // changedPath lets a change to a file already folded into the in-flight
    // build be recognized as an echo of that same save rather than a new
    // edit worth a follow-up rebuild -- Sublime (confirmed) writes a saved
    // file's content more than once per save, and without this, the second
    // write alone was enough to queue an entirely redundant second rebuild
    // every time.
    schedule(changedPath) {
      clearTimeout(idleTimer); // activity: wait for a quiet period again (runNow re-arms it)
      if (busy.building) {
        if (currentBuildPaths.has(changedPath)) return;
        pendingPaths.add(changedPath); // picked up by runNow's trailing check once this build finishes
        return;
      }
      if (Date.now() < cooldownUntil) { armIdle(); return; } // self-touch echo of the build that just finished (see COOLDOWN_MS)
      pendingPaths.add(changedPath);
      clearTimeout(timer);
      timer = setTimeout(() => { if (!busy.building) runNow(); }, 500);
    },
    runNow,
  };
}

// ---------------------------------------------------------------------------
// Hotkeys: `b` runs `make book` and `f` runs `make force` immediately, from
// the terminal the server is running in, without waiting for a file change.
// Shares `busy` with the file-watch build queue above so the two can't ever
// spawn `make` concurrently.
// ---------------------------------------------------------------------------

function runMakeVariant(natlang, args, label, kind, { onStart, onSuccess, onFailure }, busy) {
  return new Promise((resolve) => {
    busy.building = true;
    log.info(`${label} (${new Date().toLocaleTimeString()})…`);
    onStart(kind);
    const env = { ...process.env, NATLANG: natlang };
    const make = spawn('make', args, { cwd: TOPDIR, env, stdio: 'inherit' });
    make.on('error', (e) => {
      log.err(`Could not run make: ${e.message}`);
      busy.building = false;
      onFailure(kind);
      resolve(false);
    });
    make.on('exit', (code) => {
      busy.building = false;
      if (code === 0) {
        log.ok(`${label} complete -- reloading browser`);
        fastDirty = false;
        onSuccess();
        resolve(true);
      } else {
        log.err(`${label} failed -- see errors above; not reloading`);
        onFailure(kind);
        resolve(false);
      }
    });
  });
}

function startHotkeys(natlang, hooks, busy) {
  if (!process.stdin.isTTY) return null; // no terminal to read keys from (e.g. piped/CI)

  readline.emitKeypressEvents(process.stdin);

  // Raw mode switches off the terminal's own handling of Ctrl+C and Ctrl+Z, so
  // we have to do what the terminal would have done for us. For Ctrl+Z that is:
  // put the terminal back the way the shell expects it, then stop the whole
  // foreground process group (kill(0, ...) -- us AND any `make` we spawned, just
  // like a cooked terminal would). Not available on Windows (no job control).
  //
  // Resuming has two cases, and both send us SIGCONT: `fg` puts us in the
  // foreground (take the terminal back), but `bg` leaves us in the background,
  // where touching the terminal -- changing its mode, or reading from it --
  // makes the OS stop us again. So in the background we leave the terminal alone
  // (hotkeys off) and just keep serving; `fg` turns them back on.
  const canSuspend = process.platform !== 'win32';
  let rawOn = false;

  // `ps` flags a process with "+" while it is in the terminal's foreground group
  // (the shell makes it so before it sends SIGCONT for `fg`). If `ps` can't tell
  // us, assume foreground.
  function inForeground() {
    if (!canSuspend) return true;
    try {
      return execFileSync('ps', ['-o', 'stat=', '-p', String(process.pid)], { encoding: 'utf8' }).includes('+');
    } catch { return true; }
  }
  function takeTerminal() {
    process.stdin.setRawMode(true);
    rawOn = true;
    process.stdin.resume();
  }
  function releaseTerminal() {
    if (rawOn) { process.stdin.setRawMode(false); rawOn = false; } // only if we set it: no tty calls from the background
    process.stdin.pause(); // and stop reading it, or a background read stops us
  }
  function suspend() {
    releaseTerminal();
    process.kill(0, 'SIGTSTP');
  }
  function onContinue() {
    if (inForeground()) takeTerminal();
  }

  // Launched as `./author &`: leave the terminal alone, and keep stdin explicitly
  // paused (attaching a keypress listener would otherwise start reading it, and the
  // first keystroke typed into the shell would stop us).
  if (inForeground()) takeTerminal(); else process.stdin.pause();
  if (canSuspend) process.on('SIGCONT', onContinue);
  log.info('Hotkeys: b = make book, f = make force (full rebuild), Ctrl+Z = suspend, Ctrl+C = quit');

  process.stdin.on('keypress', (str, key) => {
    if (!key) return;
    if (key.ctrl && key.name === 'c') { process.emit('SIGINT'); return; }
    if (key.ctrl && key.name === 'z' && canSuspend) { suspend(); return; }
    if (key.ctrl || key.meta) return; // don't fire on Ctrl/Alt combos that happen to use b/f
    if (busy.building) {
      if (key.name === 'b' || key.name === 'f') {
        log.warn(`Already building -- ignoring "${key.name}" (try again once it finishes)`);
      }
      return;
    }
    if (key.name === 'b') runMakeVariant(natlang, ['book'], 'make book', 'book', hooks, busy);
    else if (key.name === 'f') runMakeVariant(natlang, ['force'], 'make force', 'force', hooks, busy);
  });

  return {
    stop() {
      if (canSuspend) process.off('SIGCONT', onContinue);
      releaseTerminal();
    },
    inForeground,
  };
}

// ---------------------------------------------------------------------------
// Live reload + build-status HUD, both over one trivial SSE channel. The
// injected client script reconnects on its own (that's just how EventSource
// behaves), so a server restart is enough to pick back up once it's back.
// ---------------------------------------------------------------------------

const reloadClients = new Map(); // SSE response -> normalized path of the page showing it

function handleReloadSSE(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
  });
  res.write('\n');
  // The injected script reports which page it is on, so the server knows which
  // pages are open right now (see makeAutoOpener).
  const page = normalizePage(new URL(req.url, 'http://localhost').searchParams.get('page') || '');
  reloadClients.set(res, page);
  req.on('close', () => reloadClients.delete(res));
}

// ---------------------------------------------------------------------------
// Auto-open changed pages: after a rebuild, open a tab for the page built from
// each .adoc that was edited -- unless that page is already open (a tab on it is
// connected to the SSE channel above, so we know), in which case it simply
// reloads. Pure logic with injected `open`/`isOpen`/`now`, so it can be tested
// without a browser.
// ---------------------------------------------------------------------------

const AUTO_OPEN_MAX = 5;               // tabs per rebuild: a git checkout can touch hundreds of files
const AUTO_OPEN_COOLDOWN_MS = 15000;   // a tab we just opened hasn't connected yet; don't open it twice

// `/lessons/x/index.shtml` and `/lessons/x/` are the same page.
function normalizePage(p) {
  try { p = decodeURIComponent(p); } catch { /* keep as is */ }
  return p.replace(/index\.s?html$/, '');
}

// The set of pages that have a tab open right now.
function openPages() {
  return new Set(reloadClients.values());
}

// Source .adoc (absolute path) -> URL path of the page built from it, or null
// if it has no page of its own (fragments/, authoring/, pyret/ and wescheme/
// variants, ...) or isn't in the language being served.
function pageUrlForSource(absPath, natlang) {
  const rel = path.relative(TOPDIR, absPath).split(path.sep).join('/');
  if (!rel.endsWith('.adoc')) return null;

  let m = rel.match(/^lessons\/(?:.*\/)?([^/]+)\/langs\/([^/]+)\/(.+)$/);
  if (m) {
    const [, lesson, lang, rest] = m;
    if (lang !== natlang) return null;
    if (rest === 'index.adoc') return `/lessons/${lesson}/`;
    const pg = rest.match(/^(pages|solution-pages)\/([^/]+)\.adoc$/);
    return pg ? `/lessons/${lesson}/${pg[1]}/${pg[2]}.html` : null;
  }
  m = rel.match(/^pathways\/([^/]+)\/langs\/([^/]+)\/(.+)$/);
  if (m) {
    const [, pathway, lang, rest] = m;
    if (lang !== natlang) return null;
    if (rest === 'index.adoc') return `/courses/${pathway}/`;
    if (rest === 'resources/index.adoc') return `/courses/${pathway}/resources/`;
    const pg = rest.match(/^(resources|front-matter|back-matter)\/pages\/([^/]+)\.adoc$/);
    return pg ? `/courses/${pathway}/${pg[1]}/pages/${pg[2]}.html` : null;
  }
  return null;
}

function builtPageExists(webRoot, urlPath) {
  const fsPath = path.join(webRoot, urlPath);
  if (urlPath.endsWith('/')) {
    return ['index.shtml', 'index.html'].some((f) => fs.existsSync(path.join(fsPath, f)));
  }
  return fs.existsSync(fsPath);
}

function makeAutoOpener({ natlang, webRoot, baseUrl, open = openBrowser, isOpen = (u) => openPages().has(u), now = Date.now }) {
  const recentlyOpened = new Map(); // url path -> time we opened it
  return function autoOpen(changedPaths) {
    const urls = new Set();
    const noPage = [];
    for (const p of changedPaths) {
      if (!p.endsWith('.adoc') || !fs.existsSync(p)) continue; // not an adoc, or deleted
      const u = pageUrlForSource(p, natlang);
      if (u && builtPageExists(webRoot, u)) urls.add(u);
      else if (!u) noPage.push(path.relative(TOPDIR, p));
    }
    if (noPage.length) {
      const shown = noPage.slice(0, 3).join(', ') + (noPage.length > 3 ? `, +${noPage.length - 3} more` : '');
      log.info(`No page of its own, not opening: ${shown}`);
    }
    const fresh = [...urls].filter((u) => !isOpen(u) && !(now() - (recentlyOpened.get(u) ?? -Infinity) < AUTO_OPEN_COOLDOWN_MS));
    for (const u of fresh.slice(0, AUTO_OPEN_MAX)) {
      recentlyOpened.set(u, now());
      log.info(`Opening ${u}`);
      open(baseUrl + u);
    }
    if (fresh.length > AUTO_OPEN_MAX) {
      log.info(`${fresh.length - AUTO_OPEN_MAX} more changed pages not opened (limit ${AUTO_OPEN_MAX} per rebuild)`);
    }
  };
}

function broadcastEvent(name, data = {}) {
  const payload = JSON.stringify(data);
  for (const res of reloadClients.keys()) res.write(`event: ${name}\ndata: ${payload}\n\n`);
}

const RELOAD_SNIPPET = `
<script>
(function () {
  var hud = document.createElement('div');
  hud.style.cssText = 'position:fixed;bottom:14px;right:14px;z-index:2147483647;' +
    'font:13px/1.4 -apple-system,BlinkMacSystemFont,sans-serif;padding:7px 14px;' +
    'border-radius:6px;color:#fff;box-shadow:0 2px 10px rgba(0,0,0,.25);display:none;';
  document.addEventListener('DOMContentLoaded', function () { document.body.appendChild(hud); });

  function show(text, color) {
    hud.textContent = text;
    hud.style.background = color;
    hud.style.display = 'block';
  }

  var timer = null;
  function stopTimer() { clearInterval(timer); clearTimeout(timer); timer = null; }

  // Per-kind label/color so a file-watch rebuild, a hotkey "make book",
  // and a hotkey "make force" are visually distinguishable at a glance,
  // not just three identical blue boxes.
  var KIND_STYLE = {
    watch: { label: 'Rebuilding',           color: '#2563eb' }, // blue
    book:  { label: '📖 Building book',     color: '#7c3aed' }, // purple
    force: { label: '🧹 Force rebuilding',  color: '#ea580c' }, // orange
    sync:  { label: 'Syncing other pages',  color: '#64748b' }, // grey: idle full make after fast rebuilds
  };
  function styleFor(e) {
    var kind = 'watch';
    try { kind = JSON.parse(e.data).kind || 'watch'; } catch (_) {}
    return KIND_STYLE[kind] || KIND_STYLE.watch;
  }

  var es = new EventSource(${JSON.stringify(RELOAD_PATH)} + '?page=' + encodeURIComponent(location.pathname));
  es.addEventListener('building', function (e) {
    stopTimer();
    var style = styleFor(e);
    var startedAt = Date.now();
    show('⟳ ' + style.label + '… 0s', style.color);
    timer = setInterval(function () {
      show('⟳ ' + style.label + '… ' + Math.round((Date.now() - startedAt) / 1000) + 's', style.color);
    }, 1000);
  });
  es.addEventListener('build-failed', function (e) {
    stopTimer();
    show('✗ ' + styleFor(e).label + ' failed -- see terminal', '#dc2626');
  });
  // the idle full make (after fast rebuilds) finished: other pages may have changed, but this one is
  // not reloaded on its own, so tell the user and let them refresh when convenient
  es.addEventListener('synced', function () {
    stopTimer();
    show('✓ Full rebuild finished -- refresh to pick up any changes', '#16a34a');
    timer = setTimeout(function () { hud.style.display = 'none'; timer = null; }, 12000);
  });
  es.addEventListener('reload', function () { stopTimer(); location.reload(); });
})();
</script>`;

// Port that marks a server instance as the "review" one: every page it serves
// gets a narrow band across the top (set in main(), from the --port in use).
const REVIEW_PORT = 9000;
let reviewMode = false;

// Plain HTML + inline style (no script) so it shows even if a page's own JS
// breaks. Fixed to the top of the viewport, and click-through so it never
// blocks the page underneath it.
const REVIEW_BAND = `
<div id="__author_review_band" style="position:fixed;top:0;left:0;right:0;height:22px;` +
  `z-index:2147483646;pointer-events:none;background:#fecaca;color:#7f1d1d;` +
  `font:600 12px/22px -apple-system,BlinkMacSystemFont,sans-serif;` +
  `letter-spacing:.08em;text-align:center;text-transform:uppercase;` +
  `border-bottom:1px solid #f87171;">Review</div>`;

function injectReloadSnippet(html) {
  // Use the LAST </body>, not the first: bundled single-file pages (e.g.
  // quizzes) inline hundreds of KB of JS that can contain a literal
  // "</body>" inside a string, and splicing a <script> in there truncates
  // the bundle and dumps the rest of it onto the page as text. (Slicing
  // rather than String.replace also avoids `$&`-style patterns being
  // interpreted in the replacement.)
  const inject = RELOAD_SNIPPET + (reviewMode ? REVIEW_BAND : '');
  const i = html.lastIndexOf('</body>');
  if (i !== -1) return html.slice(0, i) + inject + '\n' + html.slice(i);
  return html + inject;
}

// ---------------------------------------------------------------------------
// Self-guided lessons: mount a vite dev server (middleware mode) per lesson,
// lazily, the first time it's requested. Lessons whose self-guided/ has
// already been through a (production) vite build -- no vite.config.js left,
// just static dist output -- fall through to the plain static file server.
// ---------------------------------------------------------------------------

function makeSelfGuidedMounter(httpServer, webRoot) {
  const servers = new Map(); // absolute self-guided dir -> ViteDevServer | null

  return async function mount(req, res, next) {
    const url = new URL(req.url, 'http://localhost');

    // Two URL shapes can reach a lesson's self-guided app: the public one
    // (matching where lesson pages actually link to it) and an internal
    // one used only for vite's own injected asset/HMR URLs. They're kept
    // different on purpose -- a vite `base` that happens to exactly match
    // its dev server's own root path (root is .../lessons/<lsn>/self-guided,
    // and the "natural" base /lessons/<lsn>/self-guided/ reproduces that
    // same path exactly) breaks .jsx module transforms: requests for
    // main.jsx/SelfGuided.jsx come back as inert application/octet-stream
    // instead of transformed JS. Confirmed by bisecting against several
    // base strings of the same shape that *don't* coincide with root's own
    // path (all fine) -- root cause not fully pinned down beyond that, but
    // giving vite a synthetic base that can't coincide with any real
    // filesystem path sidesteps it entirely.
    const publicMatch = url.pathname.match(/^\/lessons\/([^/]+)\/self-guided(\/.*)?$/);
    const internalMatch = url.pathname.match(/^\/__self_guided__\/([^/]+)(\/.*)?$/);
    let lsn;
    if (publicMatch) {
      lsn = publicMatch[1];
      req.url = `/__self_guided__/${lsn}${publicMatch[2] || ''}${url.search}`;
    } else if (internalMatch) {
      lsn = internalMatch[1];
    } else {
      return next();
    }

    const dir = path.join(webRoot, 'lessons', lsn, 'self-guided');
    const configFile = path.join(dir, 'vite.config.js');
    if (!fs.existsSync(configFile)) return next(); // already built to static dist -- serve normally

    if (!servers.has(dir)) {
      const base = `/__self_guided__/${lsn}/`;
      log.info(`Starting self-guided dev server for ${lsn}`);
      try {
        // Deliberately not loading the lesson's own vite.config.js: its
        // serveFromEnUs plugin reaches outside the vite root for sibling
        // en-us/ assets (pages/, lib/, ...) by hand-checking `req.url`
        // against the filesystem, using its own tiny extension->mimetype
        // map (no .jsx entry). That's needed when the dev server runs
        // standalone (try-self-guided) with base '/', but here it's
        // mounted at a base that mirrors this lesson's real position in
        // the tree, so `req.url` (which includes the base) *also* happens
        // to resolve under en-us/ -- and the plugin ends up shadowing
        // vite's own module transform for main.jsx/SelfGuided.jsx,
        // serving them as inert application/octet-stream instead of
        // transformed JS. Our own static handler already serves the
        // whole en-us/ tree, so that plugin is redundant here anyway --
        // build the vite config inline instead of via configFile, minus
        // that plugin, and let requests it would have handled just fall
        // through to `next()` (our static handler) as normal.
        const { createServer } = await import('vite');
        const { default: react } = await import('@vitejs/plugin-react');
        const vite = await createServer({
          root: dir,
          base,
          configFile: false, // else vite auto-discovers dir/vite.config.js anyway
                              // (configFile only overrides *which* file, it doesn't
                              // disable the search) and merges its plugins with
                              // ours below, double-registering @vitejs/plugin-react's
                              // transform and duplicating its injected HTML preamble.
          plugins: [react()],
          logLevel: 'warn',
          server: {
            middlewareMode: { server: httpServer },
            open: false,
            fs: { allow: [webRoot] },
          },
        });
        servers.set(dir, vite);
      } catch (e) {
        log.err(`Self-guided dev server failed to start for ${lsn}: ${e.message}`);
        servers.set(dir, null);
      }
    }

    const vite = servers.get(dir);
    if (!vite) { res.writeHead(500); res.end(`Self-guided dev server for ${lsn} failed to start -- see terminal.`); return; }
    vite.middlewares(req, res, next);
  };
}

// ---------------------------------------------------------------------------
// Plain static file serving, with directory listings, live-reload injection
// for HTML, and basic Range support (mainly for PDFs/video).
// ---------------------------------------------------------------------------

function safeResolve(webRoot, pathname) {
  const normalized = path.posix.normalize(pathname);
  if (normalized.split('/').includes('..')) return null;
  return path.join(webRoot, normalized);
}

async function sendDirectoryListing(res, fsPath, pathname) {
  let entries;
  try {
    entries = await fsp.readdir(fsPath, { withFileTypes: true });
  } catch {
    return send404(res, pathname);
  }
  entries = entries.filter((e) => !e.name.startsWith('.'));
  entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1));

  const rows = entries.map((e) => {
    const name = e.name + (e.isDirectory() ? '/' : '');
    return `<li><a href="${encodeURIComponent(e.name)}${e.isDirectory() ? '/' : ''}">${name}</a></li>`;
  }).join('\n');
  const parentLink = pathname !== '/' ? `<li><a href="../">../</a></li>` : '';

  const html = injectReloadSnippet(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Index of ${pathname}</title>
<style>body{font:14px/1.5 -apple-system,sans-serif;margin:2em}li{list-style:none}a{text-decoration:none}a:hover{text-decoration:underline}</style>
</head><body>
<h1>Index of ${pathname}</h1>
<ul>${parentLink}${rows}</ul>
</body></html>`);
  res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
  res.end(html);
}

function send404(res, pathname) {
  res.writeHead(404, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
  res.end(`<h1>404 Not Found</h1><p>${pathname}</p>`);
}

async function sendFile(req, res, fsPath, stat) {
  const ext = path.extname(fsPath).toLowerCase();
  const contentType = MIME[ext] || 'application/octet-stream';

  if (ext === '.html' || ext === '.shtml') {
    const raw = await fsp.readFile(fsPath, 'utf8');
    const html = injectReloadSnippet(raw);
    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }

  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match) {
      const start = match[1] ? parseInt(match[1], 10) : 0;
      const end = match[2] ? parseInt(match[2], 10) : stat.size - 1;
      if (start <= end && end < stat.size) {
        res.writeHead(206, {
          'Content-Type': contentType,
          'Content-Length': end - start + 1,
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        });
        fs.createReadStream(fsPath, { start, end }).pipe(res);
        return;
      }
    }
  }

  res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': stat.size, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' });
  fs.createReadStream(fsPath).pipe(res);
}

function makeStaticHandler(webRoot) {
  return async function serveStatic(req, res, pathname) {
    const fsPath = safeResolve(webRoot, pathname);
    if (!fsPath) { res.writeHead(400); res.end('Bad request'); return; }

    let stat;
    try {
      stat = await fsp.stat(fsPath);
    } catch {
      return send404(res, pathname);
    }

    if (stat.isDirectory()) {
      for (const indexName of ['index.html', 'index.shtml']) {
        const indexPath = path.join(fsPath, indexName);
        if (fs.existsSync(indexPath)) {
          return sendFile(req, res, indexPath, await fsp.stat(indexPath));
        }
      }
      return sendDirectoryListing(res, fsPath, pathname.endsWith('/') ? pathname : pathname + '/');
    }

    return sendFile(req, res, fsPath, stat);
  };
}

// ---------------------------------------------------------------------------
// File watcher: any change under the source directories triggers a rebuild.
// distribution/ itself is never watched, so the rebuild can't retrigger itself.
// ---------------------------------------------------------------------------

function startWatcher(buildQueue) {
  const watchDirs = ['lessons', 'pathways', 'shared', 'lib'].map((d) => path.join(TOPDIR, d));
  // chokidar 4+ dropped glob support (a string is now an exact path), so
  // "everything under lib/maker" has to be a function.
  const libMaker = path.join(TOPDIR, 'lib', 'maker');
  const watcher = chokidar.watch(watchDirs, {
    ignored: [
      (p) => p === libMaker || p.startsWith(libMaker + path.sep),
      /(^|[/\\])\../,
      // touched unconditionally by `make`'s own `phases` target every run
      path.join(TOPDIR, 'pathways', '__sample', 'langs', 'en-us', 'lesson-order.txt'),
    ],
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 },
  });
  // chokidar also reports a "change" when only a file's metadata is touched -- which the build does
  // by reading the files it copies -- so a file edited earlier would trigger rebuild after rebuild.
  // Remember each file's modification time and size, and ignore events that leave both alone.
  const seen = new Map();
  const unchanged = (file) => {
    let stamp;
    try { const s = fs.statSync(file); stamp = `${s.mtimeMs}:${s.size}`; }
    catch { seen.delete(file); return false; } // deleted
    if (seen.get(file) === stamp) return true;
    seen.set(file, stamp);
    return false;
  };
  watcher.on('all', (event, changedPath) => {
    // Directory events only (addDir/unlinkDir) are excluded: `make` itself
    // touches every lessons//pathways/ lesson directory's mtime on *every*
    // run (lib/maker/dir-hoist-timestamp.sh -- that's how it decides what
    // needs rebuilding), which these directories being watched would
    // otherwise pick back up as "changed" and rebuild again, forever, even
    // with no real edits. Only real file changes should trigger a rebuild.
    if (event === 'addDir' || event === 'unlinkDir') return;
    if (unchanged(changedPath)) return;
    console.log(`  ${event}: ${path.relative(TOPDIR, changedPath)}`);
    buildQueue.schedule(changedPath);
  });
  watcher.on('error', (e) => log.err(`Watcher error: ${e.message}`));
  return watcher;
}

function openBrowser(url) {
  const platform = process.platform;
  const cmd = platform === 'darwin' ? 'open' : platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = platform === 'win32' ? ['/c', 'start', '""', url] : [url];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true }).unref();
  } catch (e) {
    log.warn(`Could not auto-open browser: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  fastPathEnabled = opts.fastpath;
  if (fastPathEnabled) log.info("Fast path enabled (--fastpath): small edits rebuild just the changed page");
  reviewMode = opts.port === REVIEW_PORT;
  if (reviewMode) log.info(`Port ${REVIEW_PORT}: pages will show a "Review" band across the top.`);
  const webRoot = path.join(TOPDIR, 'distribution', opts.natlang);
  const devHostnamePromise = detectDevHostname(); // kicked off early, awaited near the end

  if (opts.build) {
    if (opts.clean) {
      // Start from a clean slate
      log.info('Cleaning distribution/ before the initial build…');
      const cleanOk = await new Promise((resolve) => {
        const clean = spawn('make', ['clean'], { cwd: TOPDIR, env: process.env, stdio: 'inherit' });
        clean.on('error', (e) => { log.err(`Could not run make clean: ${e.message}`); resolve(false); });
        clean.on('exit', (code) => resolve(code === 0));
      });
      if (!cleanOk) {
        log.err('make clean failed -- fix the error above and try again (or pass --nomake to serve what exists).');
        process.exit(1);
      }
    } else {
      log.info('--noclean: keeping distribution/ (PDFs and books included); make will only rebuild what is stale');
    }
    log.info('Building distribution/ before starting the server…');
    const ok = await runBuild(opts.natlang);
    if (!ok) {
      log.err('Initial build failed -- fix the error above and try again (or pass --nomake to serve what exists).');
      process.exit(1);
    }
  } else if (!fs.existsSync(webRoot)) {
    log.err(`${path.relative(TOPDIR, webRoot)} does not exist -- drop --nomake, or run make first.`);
    process.exit(1);
  }

  const devHostname = await devHostnamePromise;
  // HTTPS is only worth pursuing when the dev hostname is actually in play --
  // it exists solely so bootstrapworld.org's login cookie (SameSite=Lax) gets
  // attached to cross-site fetches, which "schemeful same-site" means only
  // happens scheme-for-scheme (https page -> https target). Plain 127.0.0.1
  // browsing keeps working exactly as before, over plain HTTP.
  const devCert = devHostname ? await ensureDevCert(devHostname) : null;
  const scheme = devCert ? 'https' : 'http';

  const serveStatic = makeStaticHandler(webRoot);
  // HTTP/2 (with HTTP/1.1 fallback, which also keeps Vite's websocket upgrade working):
  // every open lesson page holds a long-lived SSE connection (see handleReloadSSE), and
  // HTTP/1.1 lets a browser open only 6 connections per origin, so with 6 pages open the
  // 7th (and every request after it) hangs forever. HTTP/2 multiplexes them on one.
  const httpServer = devCert ? http2.createSecureServer({ ...devCert, allowHTTP1: true }) : http.createServer();
  const mountSelfGuided = makeSelfGuidedMounter(httpServer, webRoot);

  httpServer.on('request', async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === RELOAD_PATH) return handleReloadSSE(req, res);
    await mountSelfGuided(req, res, () => serveStatic(req, res, decodeURIComponent(url.pathname)));
  });

  const busy = { building: false }; // shared between watch-triggered builds and the b/f hotkeys
  const displayHost = devHostname || '127.0.0.1';
  const autoOpen = (opts.open && opts.openChanged)
    ? makeAutoOpener({ natlang: opts.natlang, webRoot, baseUrl: `${scheme}://${displayHost}:${opts.port}` })
    : null;
  const buildHooks = {
    onStart: (kind) => broadcastEvent('building', { kind }),
    onSuccess: (changedPaths) => {
      // Decide what to open BEFORE the reload: reloading drops and re-makes every
      // page's connection, which would briefly make open pages look closed.
      if (autoOpen && changedPaths) autoOpen(changedPaths);
      broadcastEvent('reload');
    },
    onFailure: (kind) => broadcastEvent('build-failed', { kind }),
  };
  const buildQueue = makeBuildQueue(opts.natlang, buildHooks, busy);
  const watcher = opts.watch ? startWatcher(buildQueue) : null;
  const hotkeys = startHotkeys(opts.natlang, buildHooks, busy);

  httpServer.listen(opts.port, '127.0.0.1', () => {
    const url = `${scheme}://${displayHost}:${opts.port}/`;
    log.ok(`Serving ${path.relative(TOPDIR, webRoot)}/ at ${url}`);
    if (opts.watch) log.info('Watching lessons/, pathways/, shared/, lib/ for changes…');
    if (devCert) {
      log.info(`Using ${devHostname} over HTTPS so bootstrapworld.org recognizes this origin and sends its login cookie -- teacher-hash and quiz-link fetches should work.`);
    } else if (devHostname) {
      log.warn(`${devHostname} is set up, but mkcert isn't (or its CA isn't trusted yet) -- serving HTTP, so the WordPress login cookie won't be sent. See README-author.adoc.`);
    } else {
      log.warn('Teacher-hash / quiz-link fetches to bootstrapworld.org will fail (CORS) -- see README-author.adoc to enable them.');
    }
    if (opts.open) openBrowser(url);
  });

  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\nShutting down…');
    if (hotkeys) hotkeys.stop();
    if (watcher) await watcher.close();
    httpServer.close(exit);
    setTimeout(exit, 2000).unref();
  }
  // A normal exit makes Node reset the terminal's settings, and the OS stops any
  // process that does that from the background -- so `kill %1` on a server that
  // was `bg`'d would leave it stopped instead of exiting. We already gave the
  // terminal back before backgrounding, so there is nothing to reset: just end.
  function exit() {
    if (hotkeys && !hotkeys.inForeground()) process.kill(process.pid, 'SIGKILL');
    else process.exit(0);
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// Run only when executed directly, so the helpers above can be imported (tests).
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) main();

export { pageUrlForSource, normalizePage, makeAutoOpener, handleReloadSSE, openPages, reloadClients, startWatcher };
