/*
 * page-render.js — per-page rendering (MathJax, CodeMirror, tables, blanklines)
 *
 * Loaded on every content page, including workbook pages.
 *
 * Split out of the former lib/bootstraplesson.js. Relies on globals loaded by
 * sibling <script> tags; see lib/maker/do-postproc.lua for load wiring.
 */

/*******************************************
 * MATHJAX configuration
 *******************************************/
// for pages that use mathjax, this is the configuration string
// for those that don't, this is basically a no-op
MathJax = {
  loader:  { load: ['a11y/assistive-mml', '[tex]/html'] },
  options: { enableMenu: false, },
  tex:     {
    packages: { '[+]': ['html'] },
    inlineMath: [['$$', '$$'], ['\\(', '\\)']],
    displayMath: [],
    macros: {
      ifsoln: ["\\class{solution}{#1}", 1]
    },
  },
  svg:     { fontCache: 'global' },
  startup: {
    ready: () => {
      MathJax.startup.defaultReady();
      MathJax.startup.promise
        .then(() => {
          window.status = "MathJax Complete!";
        })
        .catch((err) => {
          console.error("MathJax startup failed:", err);
          window.status = "MathJax Failed!";
        });
    }
  }
};

/*******************************************
 * CODEMIRROR
 *******************************************/
// translate all the TEXTAREA nodes into full-blown CM instances, and color TTs with runmode
// (we use the more expensive CM stuff for indenting)
function attachCodeMirror() {
  if(typeof CodeMirror == "undefined") return;
  const codeSnippets = document.querySelectorAll(
    "code.pyret, code.racket, tt.pyret, tt.racket"
  );

  // There are subtle differences between full-blown CM + runMode addon and standalone-runmode
  // CM+runmode emits <br> tags in place of \n, but standalone-runmode preserves the \n
  // With our CSS rules, this winds up causing discrepancies in the output!
  // Fortunately, we can pass in a function that replicates the normal behavior EXCEPT
  // for the way newlines are processed. This function does just that, and wraps the runMode
  // call as runModeToHTML
  function runModeToHTML(code, mode, options) {
    options = options || {};
    var tabSize = options.tabSize || CodeMirror.defaults.tabSize;
    var html = "", col = 0;

    function esc(s) {
      return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }

    CodeMirror.runMode(code, mode, function (text, style) {
      // THIS IS THE ONE LINE THAT FIXES \n!!!
      if (text === "\n") { html += "<br>"; col = 0; return; }
      // EVERYTHING ELSE JUST COPIES THE DEFAULT CODE PATH
      var content = "";
      for (var pos = 0;;) {
        var idx = text.indexOf("\t", pos);
        if (idx === -1) { content += text.slice(pos); col += text.length - pos; break; }
        col += idx - pos;
        content += text.slice(pos, idx);
        var size = tabSize - col % tabSize;
        col += size;
        for (var i = 0; i < size; ++i) content += " ";
        pos = idx + 1;
      }
      content = esc(content);
      html += style
        ? '<span class="cm-' + style.replace(/ +/g, " cm-") + '">' + content + "</span>"
        : content;
    }, options);

    return html;
  }

  try {
    codeSnippets.forEach(function (tt, idx) {
      const node = document.createElement("span");
      node.className = "editbox";
      tt.parentNode.insertBefore(node, tt);
      const mode = tt.className == "racket"? "scheme2" : "pyret";
      node.innerHTML = runModeToHTML(tt.firstChild.nodeValue, mode);
      tt.style.display = "none";
    })
  } catch(e) {
    console.error(e);
  }
}

/*******************************************
 * Stretch Tables
 *******************************************/
// tables with class .stretch need their colgroup settings
// manually-translated into css grid template rules
function fixStretchTables() {
  // if there's no header, use "auto" for row heights
  const tables = document.querySelectorAll('#body.workbookpage table.FillVerticalSpace');
  tables.forEach (t => {
    if(!t.querySelector(':scope > thead')) {
      t.style.gridTemplateRows = 'auto';
    }
    const cols = [...t.querySelector('colgroup').children];
    t.style.gridTemplateColumns = cols.map(c => c.style.width).join(" ")
  });
}

/*******************************************
 * Blanklines
 *******************************************/
function drawBlankLines() {
  document.querySelectorAll('.blanklines').forEach(n => {
    // .blanklines derives its height from .fitb/.fitbruby, which is set
    // via --blank-height (see core.less). Use getComputedStyle instead of
    // getBoundingClientRect to account for browser zoom
    const rowHeight = parseFloat(getComputedStyle(n).lineHeight);

    // How many lines? The @blanklines macro records the
    // count in data-lines; fall back to deriving it from the reserved
    // height, which the macro sets to n * rowHeight.
    const requested = parseInt(n.dataset.lines, 10);
    const nLines = requested > 0 ? requested
      : Math.max(1, Math.round(n.offsetHeight / rowHeight));

    // Draw each rule as a real border-bottom (same "solid thin black" that
    // .fitb uses) rather than an SVG background: in PDF output an SVG
    // background is rasterized and comes out lighter/thinner than the
    // vector border on a neighboring @fitb, and on screen (1.25x zoom) a
    // fixed 1px SVG stroke is heavier than the snapped border.
    n.querySelectorAll(':scope > .blankrule').forEach(r => r.remove());
    const probe = document.createElement('span');
    probe.className = 'fitb';
    n.appendChild(probe);
    const bw = parseFloat(getComputedStyle(probe).borderBottomWidth) || 1;
    probe.remove();
    for (let i = 1; i <= nLines; i++) {
      const rule = document.createElement('div');
      rule.className = 'blankrule';
      rule.style.cssText = `position:absolute; left:0; right:0; height:0; pointer-events:none;` +
        ` top:${(i * rowHeight - bw).toFixed(2)}px; border-bottom:solid thin black;`;
      n.appendChild(rule);
    }

    // Reserve exactly the height of a stack of nLines fitb paragraphs, so
    // the block takes up the same room whether it's drawn as @blanklines
    // or as a run of @fitb lines.
    n.style.height = `${nLines * rowHeight}px`;
    n.style.backgroundImage = 'none';
  });
}

/*******************************************
 * Lesson Plan answer-gating
 *******************************************/
// @A{} content (from @QandA{}) is hidden by default on lesson-plan pages
// (#body.LessonPlan.hide-answers -- see do-postproc.lua/core.less) so
// answers never flash visible before this async check resolves. Reveal
// them once fetchUserHash() confirms the visitor is a logged-in teacher.
async function revealAnswersIfLoggedIn() {
  const body = document.querySelector('#body.LessonPlan.hide-answers');
  if (!body) return;
  const teacherID = await fetchUserHash();
  if (teacherID) {
    body.classList.remove('hide-answers');
  }
}

/*******************************************
 * User Identity
 *******************************************/
// If the user is logged in to bootstrapworld.org, we'll get a salted hash
// about them. Lives here (rather than in graph-pages.js) because this file
// is the one loaded on every page, including workbook pages; graph-pages.js
// is not. graph-pages.js's populateQuizLinks() also calls this, as a global.
async function fetchUserHash() {
  // early-login-check.js, which every page loading this file also loads
  // first thing in <head>, makes the one request and stashes its promise
  // here. If a page ever omits that script, this resolves undefined (treated
  // as not logged in) rather than firing a second request of its own.
  return window.__userHashPromise;
}

// Tag starter-file links with the (salted, hashed) identity of whoever is
// logged in, so we can tell which teacher's students are using a given
// starter file. If nobody's logged in (or the request fails), fetchUserHash
// resolves to undefined and we bail before touching any link, leaving hrefs
// exactly as preproc.rkt generated them.
async function populateStarterFileLinks() {
  const starterFileLinks = document.querySelectorAll('a.starterFileLink');
  if (starterFileLinks.length === 0) return;
  const teacherID = await fetchUserHash();
  if (!teacherID) return;
  starterFileLinks.forEach( link => {
    // Pyret starter-file links point at pyret.bootstrapworld.org/editor#shareurl=<rawUrl>.
    // PBO parses the whole fragment as one query string (url.parse("/?" +
    // location.hash)), so `?` has no special meaning inside it -- it would
    // just get absorbed into the shareurl value instead of becoming a
    // separate key. Any link with a `#` (this shape) or an existing `?`
    // (e.g. a wescheme openEditor URL) needs `&` to add a new key; only a
    // link with neither gets a leading `?`.
    const sep = (link.href.includes('#') || link.href.includes('?')) ? '&' : '?';
    link.href += `${sep}teacherID=${teacherID}`;
  })
}

/*******************************************
 * Pathway-specific content
 *******************************************/
// Elements carry these classes (emitted by @ifpathway / @ifnotpathway):
//   pathway-<p>     visible only on pathway <p>
//   notpathway-<p>  visible everywhere except pathway <p>
//   pathway-only    visible only when viewed within SOME pathway (not standalone)
// graph-pages.js (lesson plans only) calls this again with its validated
// pathway; workbook pages don't load it, so they rely on the call below.
function applyPathwayContent(pathway) {
  document.querySelectorAll('[class*="pathway-"]').forEach(n => {
    const classes = [...n.classList];
    const isOnly = classes.includes('pathway-only');
    const forPathways = classes
      .filter(c => c.startsWith('pathway-') && c !== 'pathway-only')
      .map(c => c.slice('pathway-'.length));
    const notPathways = classes
      .filter(c => c.startsWith('notpathway-'))
      .map(c => c.slice('notpathway-'.length));
    if (!isOnly && forPathways.length === 0 && notPathways.length === 0) return; // not one of ours

    const visible =
      (isOnly && Boolean(pathway)) ||
      forPathways.includes(pathway) ||
      (notPathways.length > 0 && !notPathways.includes(pathway));
    n.style.display = visible ? '' : 'none';
  });
}

// The pathway as named by ?pathway= or, failing that, the page's own
// `var pathway` (see do-postproc.lua), or false for a standalone page.
function currentPathway() {
  const fromUrl = new URLSearchParams(location.search).get('pathway');
  return fromUrl || (typeof pathway !== 'undefined' && pathway) || false;
}

/*******************************************
 * EVENT HANDLERS
 *******************************************/
// These run on every page (workbook pages included).
if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', () => {
    fixStretchTables();
    attachCodeMirror();
    drawBlankLines();
    applyPathwayContent(currentPathway());
    populateStarterFileLinks();
    revealAnswersIfLoggedIn();
  });
}
