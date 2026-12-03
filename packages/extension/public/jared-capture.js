// Vendored from eldrgeek/soma-jared boot/capture.js. Update with: cp ../../../soma-jared/boot/capture.js public/jared-capture.js (then re-add this line).
// Jared capture: turn the page you are looking at into Jared shapes.
//
// Runs inside any page (a bookmarklet, the Guide extension, or Playwright's page.evaluate). It walks
// what is on screen and copies each part that a person can see or use: panels (anything with a fill
// or a border), words, buttons, links, inputs, checkboxes, menus and pictures. Each becomes a `shape`
// node pinned at the same place, so the mock looks like the page and can be rewired as data.
// Mike, 2026-11-24: "I point at it and Jared abstracts the page."
//
//   window.jaredCapture({ max: 600, skip: '.some-overlay' })
//     -> { url, title, w, h, bg, color, font, nodes: [shape nodes], keys: [diff key per node] }
//   window.__jaredEls holds the element behind each node, so a driver can click node i.
//
// The whole page, not only what is on screen (full: true, the default): positions are page positions.
// Puppet (Mike, 2026-11-28: "as I act on the Jared version, you do the same thing in the live version"):
// once loaded, the page answers Jared through Yeshie: window.jaredAct(key, prefix) clicks the element
// behind that part, waits for the page to settle, and copies it again.
(function () {
  function capture(opts = {}) {
    const max = opts.max || 2500;
    const full = opts.full !== false;
    const nodes = [], keys = [], els = [], ids = new Set();
    const de = document.documentElement;
    const W = full ? Math.max(innerWidth, de.scrollWidth) : innerWidth;
    const H = full ? Math.max(innerHeight, de.scrollHeight, document.body.scrollHeight) : innerHeight;
    const ox = full ? scrollX : 0, oy = full ? scrollY : 0;
    const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'part';
    const uid = (base) => { let id = `${opts.prefix || ''}${slug(base)}`, n = 2; const b = id; while (ids.has(id)) id = `${b}-${n++}`; ids.add(id); return id; };
    const solid = (c) => (!c || c === 'transparent' || /rgba\([^)]*,\s*0\)$/.test(c)) ? null : c;
    const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const INLINE = new Set(['SPAN', 'B', 'STRONG', 'I', 'EM', 'CODE', 'SMALL', 'MARK', 'ABBR', 'SUP', 'SUB', 'BR', 'KBD', 'TIME']);

    function roleOf(el) {
      const t = el.tagName, r = el.getAttribute('role');
      if (t === 'BUTTON' || t === 'SUMMARY' || ['button', 'tab', 'menuitem', 'menuitemradio', 'option', 'treeitem', 'link'].includes(r) && t !== 'A') return 'button';
      if (r === 'switch' || r === 'checkbox' || r === 'radio' || r === 'menuitemcheckbox') return 'check';
      if ((r === 'combobox' || r === 'listbox') && t !== 'INPUT' && t !== 'TEXTAREA') return 'select'; // a typing box that suggests is still a typing box
      if (r === 'textbox' || r === 'searchbox' || el.isContentEditable && (el.parentElement && !el.parentElement.isContentEditable)) return 'input';
      if (t === 'A' && el.hasAttribute('href')) return 'link';
      if (t === 'SELECT') return 'select';
      if (t === 'TEXTAREA') return 'input';
      if (t === 'INPUT') {
        const ty = (el.type || 'text').toLowerCase();
        if (ty === 'hidden') return 'skip';
        if (ty === 'checkbox' || ty === 'radio') return 'check';
        if (ty === 'button' || ty === 'submit' || ty === 'reset') return 'button';
        return 'input';
      }
      if (t === 'IMG' || t === 'CANVAS' || t === 'VIDEO') return 'image';
      if (t === 'svg' || t === 'SVG') return 'icon';
      // A custom control: something that shows a hand and has no clickable parent copied already.
      // A wrapper that holds other controls is not one: React sets a no-op onclick on its root (#root), so
      // without this test a whole React app was copied as one button (playmaker-mw.netlify.app/house, 2026-11-28).
      if ((el.onclick || getComputedStyle(el).cursor === 'pointer') && !holdsParts(el)) {
        if (el.onclick || (!(el.parentElement && getComputedStyle(el.parentElement).cursor === 'pointer') && el.getBoundingClientRect().width < 600)) return 'button';
      }
      return null;
    }

    const PARTS = 'button,a[href],input,select,textarea,[role=button],[role=link],[role=tab],[role=menuitem],[contenteditable=""],[contenteditable=true]';
    function holdsParts(el) {
      const r = el.getBoundingClientRect();
      return !!el.querySelector(PARTS) || (r.width * r.height > 0.5 * innerWidth * innerHeight);
    }
    const BLOCKISH = new Set(['block', 'flex', 'grid', 'inline-flex', 'inline-grid', 'list-item', 'table']);
    function isCard(el) {
      if (!clean(el.innerText)) return false;
      if (/\n/.test(String(el.innerText).trim())) return true;
      return [...el.querySelectorAll('*')].some((c) => BLOCKISH.has(getComputedStyle(c).display) && clean(c.innerText) && clean(c.innerText) !== clean(el.innerText));
    }
    // An inline SVG (icon, donut chart) kept as its markup with its drawn colours, small enough to carry.
    // Jared cleans it again before drawing it (library.js safeSvg).
    function svgMarkup(el, r) {
      try {
        const copy = el.cloneNode(true);
        const src = [el, ...el.querySelectorAll('*')], dst = [copy, ...copy.querySelectorAll('*')];
        src.forEach((n, i) => { const c = getComputedStyle(n); const d = dst[i]; if (!d || !d.setAttribute) return;
          for (const k of ['fill', 'stroke', 'stroke-width', 'stroke-dasharray', 'stroke-dashoffset', 'opacity', 'color']) { const v = c.getPropertyValue(k); if (v && v !== 'none' || k === 'fill') d.style.setProperty(k, v); } });
        copy.setAttribute('width', Math.round(r.width)); copy.setAttribute('height', Math.round(r.height));
        const out = new XMLSerializer().serializeToString(copy);
        return out.length <= 20000 ? out : '';
      } catch { return ''; }
    }
    function shownText(el) {
      if (el.tagName === 'INPUT') return clean(el.value);
      let out = '';
      (function go(n) {
        for (const k of n.childNodes) {
          if (k.nodeType === 3) out += k.textContent;
          else if (k.nodeType === 1) { const c = getComputedStyle(k); if (c.display === 'none' || hidden(k, c, k.getBoundingClientRect())) continue; if (BLOCKISH.has(c.display)) out += ' '; go(k); }
        }
      })(el);
      return clean(out);
    }
    // A filled bar drawn by ::before or ::after (yeshid's active-tab underline is a 2px ::after).
    function pseudoBars(el, r) {
      for (const which of ['::before', '::after']) {
        const c = getComputedStyle(el, which);
        if (!c.content || c.content === 'none' || c.content === 'normal' || c.display === 'none') continue;
        const bg = solid(c.backgroundColor);
        if (!bg || parseFloat(c.opacity) < 0.05 || c.visibility === 'hidden' || (c.position !== 'absolute' && c.position !== 'fixed')) continue;
        const px = (v) => (/px$/.test(v) ? parseFloat(v) : null);
        const L = px(c.left), R = px(c.right), T = px(c.top), B = px(c.bottom);
        let w = px(c.width), h = px(c.height);
        if (w == null && L != null && R != null) w = r.width - L - R;
        if (h == null && T != null && B != null) h = r.height - T - B;
        if (!w || !h || w < 1 || h < 1) continue;
        const x = L != null ? r.left + L : R != null ? r.right - R - w : r.left;
        const y = T != null ? r.top + T : B != null ? r.bottom - B - h : r.top;
        const p = { bg };
        const rad = parseFloat(c.borderTopLeftRadius); if (rad) p.radius = Math.round(rad);
        emit(el, 'panel', { left: x, top: y, width: w, height: h, right: x + w, bottom: y + h }, p, 'bar');
      }
    }
    const glyphs = new Map();
    function glyphPicture(el, cs, r) {
      try {
        const b = getComputedStyle(el, '::before');
        const m = /^"(.+)"$/.exec(b.content || '');
        if (!m || [...m[1]].length > 2 || b.fontFamily === pageFont) return '';
        const size = parseFloat(b.fontSize) || r.height, alpha = parseFloat(cs.opacity) || 1;
        const k = [m[1], b.fontFamily, size, b.color, alpha, Math.round(r.width), Math.round(r.height)].join('|');
        if (glyphs.has(k)) return glyphs.get(k);
        const z = 2, c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(r.width * z)); c.height = Math.max(1, Math.round(r.height * z));
        const g = c.getContext('2d');
        g.scale(z, z); g.globalAlpha = alpha; g.fillStyle = b.color; g.font = `${b.fontWeight} ${size}px ${b.fontFamily}`;
        g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(m[1], r.width / 2, r.height / 2);
        const url = c.toDataURL('image/png');
        glyphs.set(k, url);
        return url;
      } catch { return ''; }
    }
    // Drawn as the page shows it: cropped to fill (object-fit: cover) or letterboxed (contain), and mirrored
    // when the page flips it (a self-view tile is scaleX(-1)). SOMA Rooms call screens, round 2.
    function framePicture(el, r) {
      try {
        const vw = el.videoWidth || el.width, vh = el.videoHeight || el.height;
        if (!vw || !vh || el.tagName === 'VIDEO' && el.readyState < 2 || !r.width || !r.height) return '';
        const cs = getComputedStyle(el), fit = cs.objectFit;
        const z = Math.min(2, 640 / r.width), c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(r.width * z)); c.height = Math.max(1, Math.round(r.height * z));
        const g = c.getContext('2d');
        const m = /matrix\(([^)]+)\)/.exec(cs.transform || '');
        if (m && parseFloat(m[1].split(',')[0]) < 0) { g.translate(c.width, 0); g.scale(-1, 1); }
        if (fit === 'fill') g.drawImage(el, 0, 0, c.width, c.height);
        else {
          const k = fit === 'cover' ? Math.max(c.width / vw, c.height / vh) : Math.min(c.width / vw, c.height / vh, fit === 'scale-down' ? z : Infinity);
          const dw = vw * k, dh = vh * k;
          g.drawImage(el, (c.width - dw) / 2, (c.height - dh) / 2, dw, dh);
        }
        return c.toDataURL('image/jpeg', 0.8); // throws on a cross-origin (tainted) frame: no picture then
      } catch { return ''; }
    }
    // One url() background, as a picture the copy can keep. A blob: address dies with the page, so it is
    // drawn from the loaded <img> beside it (React Native web keeps one) into a data: picture.
    function backgroundPicture(el, cs) {
      const m = /^url\(["']?(.*?)["']?\)$/.exec((cs.backgroundImage || '').trim());
      if (!m || !m[1]) return '';
      const url = m[1];
      if (!/^blob:/.test(url)) return url;
      try {
        const img = [...(el.parentElement || el).querySelectorAll('img')].find((i) => (i.currentSrc || i.src) === url && i.complete && i.naturalWidth);
        if (!img) return '';
        const c = document.createElement('canvas'), z = Math.min(1, 640 / img.naturalWidth);
        c.width = Math.max(1, Math.round(img.naturalWidth * z)); c.height = Math.max(1, Math.round(img.naturalHeight * z));
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        return c.toDataURL('image/jpeg', 0.85);
      } catch { return ''; }
    }
    // A control with a filled part inside it (a theme swatch, a count in a pill) is copied as a box with its
    // parts, or the fill is lost: SOMA Rooms' Settings swatches came out as empty cards (2026-11-29).
    function paintsInside(el) {
      return [...el.querySelectorAll('*')].slice(0, 30).some((c) => { const k = getComputedStyle(c), b = c.getBoundingClientRect(); return b.width >= 3 && b.height >= 3 && (k.backgroundImage !== 'none' && !/url\(/.test(k.backgroundImage) || solid(k.backgroundColor)); });
    }
    // A fixed part that something else covers is not seen on the page, so it is not copied: SOMA Rooms'
    // feedback tab sits under the call's bottom bar, and the copy drew it over the Mute button (round 2).
    // Only fixed parts are tested, and only when the middle and all four corners are covered.
    function underneath(el, r) {
      if (!onScreen(r) || r.width * r.height > 0.25 * innerWidth * innerHeight) return false;
      // Hit testing skips a part that takes no pointer (React Native web sets pointer-events: none on the
      // screens under the top one), so for the test it takes the pointer, and the layers above it show.
      if (getComputedStyle(el).pointerEvents === 'none') {
        const was = el.style.getPropertyValue('pointer-events'), pri = el.style.getPropertyPriority('pointer-events');
        el.style.setProperty('pointer-events', 'auto', 'important');
        try { return covered(el, r); } finally { if (was) el.style.setProperty('pointer-events', was, pri); else el.style.removeProperty('pointer-events'); }
      }
      return covered(el, r);
    }
    function covered(el, r) {
      const root = el.getRootNode && el.getRootNode().elementFromPoint ? el.getRootNode() : document;
      // Points past the window's edge cannot be tested; the ones inside it decide (Seesay's credits line
      // sat half below the fold under Meet V'Howard and was still copied).
      const pts = [[0.5, 0.5], [0.15, 0.15], [0.85, 0.15], [0.15, 0.85], [0.85, 0.85]]
        .map(([fx, fy]) => [r.left + r.width * fx, r.top + r.height * fy])
        .filter(([x, y]) => x >= 0 && y >= 0 && x < innerWidth && y < innerHeight);
      return pts.length > 0 && pts.every(([x, y]) => {
        // Every layer at that point, top first, down to the part: hit testing also stops at see-through
        // boxes (a full-screen host with nothing drawn there), so only a layer that paints counts as a cover.
        for (let hit of root.elementsFromPoint(x, y)) {
          if (hit === el || el.contains(hit) || hit.contains(el)) return false;
          if (paints(hit) || hit.shadowRoot && hit.shadowRoot.elementsFromPoint(x, y).some((d) => d.getRootNode() === hit.shadowRoot && paints(d))) return true;
        }
        return false;
      });
    }
    function seeThrough(c) { const m = /rgba\([^)]*,\s*([\d.]+)\)$/.exec(c || ''); return Boolean(m) && parseFloat(m[1]) < 0.95; }
    function paints(n) {
      const k = getComputedStyle(n);
      if (parseFloat(k.opacity) < 0.9 || k.visibility === 'hidden') return false;
      return /^(IMG|VIDEO|CANVAS|svg)$/.test(n.tagName) || k.backgroundImage !== 'none' || Boolean(solid(k.backgroundColor)) && !seeThrough(k.backgroundColor); // a dimming layer still shows what is under it
    }
    function runsInline(n) {
      if (n.tagName === 'BR') return true;
      const c = getComputedStyle(n);
      if (c.display !== 'inline' && c.display !== 'contents') return false;
      const l = look(c);
      return !(l.bg || l.border) && ![...n.children].some((k) => !runsInline(k));
    }
    function box(r) { return { x: Math.round(r.left + ox), y: Math.round(r.top + oy), w: Math.round(r.width), h: Math.round(r.height) }; }
    function onScreen(r) { return r.width >= 2 && r.height >= 2 && r.bottom + oy > 0 && r.right + ox > 0 && r.top + oy < H && r.left + ox < W; }
    function look(cs) {
      const p = {};
      const bg = solid(cs.backgroundColor);
      const grad = cs.backgroundImage && cs.backgroundImage !== 'none' && !/url\(/.test(cs.backgroundImage) ? cs.backgroundImage : null;
      // A gradient over a colour keeps both layers (SOMA Rooms' backdrop is two glows over its base colour).
      if (grad) p.bg = bg ? `${grad}, ${bg}` : grad; else if (bg) p.bg = bg;
      // Borders side by side: a table cell often has only a bottom rule, and its other sides keep the text
      // colour with no width, which drew every yeshid People cell as a heavy dark box (2026-11-29).
      const sides = ['Top', 'Right', 'Bottom', 'Left'].map((k) => { const w = parseFloat(cs[`border${k}Width`]) || 0; return w >= 1 && cs[`border${k}Style`] !== 'none' ? { w: Math.round(w), c: solid(cs[`border${k}Color`]) } : null; });
      const drawn = sides.filter((x) => x && x.c);
      if (drawn.length) {
        p.border = drawn[0].c;
        if (/^(dashed|dotted)$/.test(cs.borderTopStyle)) p.dash = cs.borderTopStyle; // Seesay's "video is coming" box
        if (drawn.length < 4 || drawn.some((x) => x.w !== 1)) p.borderW = sides.map((x) => (x && x.c ? `${x.w}px` : '0')).join(' ');
      }
      const radius = parseFloat(cs.borderTopLeftRadius) || 0;
      if (radius) p.radius = Math.round(radius);
      if (cs.boxShadow && cs.boxShadow !== 'none') p.shadow = cs.boxShadow.length <= 400 ? cs.boxShadow : true;
      if (cs.transitionDuration && cs.transitionDuration.split(',').some(d => parseFloat(d) > 0)) p.transition = `${cs.transitionProperty} ${cs.transitionDuration}`;
      return p;
    }
    const pageFont = getComputedStyle(document.body).fontFamily;
    // Words kept on one line (white-space: nowrap) or cut with "…" stay that way in the copy: yeshid's
    // workflow rows ran their two lines together without it (2026-11-29).
    function oneLine(cs, p, el) {
      // pre-wrap and pre-line wrap (React Native web sets pre-wrap on every Text: V'Howard's paragraphs ran
      // off the panel on one line); only nowrap and pre keep a line whole.
      if (/^(nowrap|pre)$/.test(cs.whiteSpace) || cs.textWrapMode === 'nowrap') p.nowrap = true;
      // Only words the page really cut: one that fits keeps its whole text in the copy too.
      if (cs.textOverflow === 'ellipsis' && (!el || el.scrollWidth > el.clientWidth + 1)) p.ellipsis = true;
      return p;
    }
    // Words meant only for screen readers ("Expand nav", sr-only): a 1px box that clips them.
    function hidden(el, cs, r) {
      if (/inset\(50%\)|inset\(100%\)/.test(cs.clipPath)) return true;
      if (cs.clip && /rect\(0(px)?,? 0(px)?,? 0(px)?,? 0(px)?\)/.test(cs.clip)) return true;
      return (cs.position === 'absolute' || cs.position === 'fixed') && (r.width <= 1 || r.height <= 1) && cs.overflow !== 'visible';
    }
    function font(cs, p) {
      p.color = cs.color;
      if (cs.fontFamily !== pageFont) p.font = cs.fontFamily;
      // Half pixels count: SOMA Rooms' small text is 12.5px, and 13 ran its footer into its links (2026-11-29).
      p.size = Math.round(parseFloat(cs.fontSize) * 10) / 10;
      let wt = parseInt(cs.fontWeight, 10);
      // Expo apps (Seesay) load Google fonts under names like "Lexend_700Bold" that only that page knows; the
      // copy fell back to a serif. Copy the real family and weight, so Jared can load the same font.
      const expo = /^["']?([A-Z][A-Za-z]+)_(\d{3})[A-Za-z]*["']?(,|$)/.exec(cs.fontFamily);
      if (expo) { p.font = `"${expo[1].replace(/([a-z])([A-Z])/g, '$1 $2')}", system-ui, sans-serif`; wt = parseInt(expo[2], 10); }
      if (wt && wt !== 400) p.weight = wt;
      if (cs.fontStyle === 'italic') p.italic = true;
      if (cs.textAlign === 'center' || cs.textAlign === 'right') p.align = cs.textAlign;
      // The page's own line spacing and letter spacing, so stacked lines sit as they do there.
      const lh = parseFloat(cs.lineHeight); if (lh) p.lh = Math.round(lh * 10) / 10;
      const ls = parseFloat(cs.letterSpacing); if (ls) p.ls = Math.round(ls * 100) / 100;
      return p;
    }
    // What a scrolling or clipping box (overflow other than visible) hides is not copied: yeshid's table
    // scrolls sideways inside its card, and its hidden Labels column spilled past the card (2026-11-29).
    let clip = null, screenBg = null;
    function meet(a, r) { const c = { left: Math.max(a ? a.left : -1e9, r.left), top: Math.max(a ? a.top : -1e9, r.top), right: Math.min(a ? a.right : 1e9, r.right), bottom: Math.min(a ? a.bottom : 1e9, r.bottom) }; c.width = Math.max(0, c.right - c.left); c.height = Math.max(0, c.bottom - c.top); return c; }
    function walkKids(el, cs, r, skip) {
      const outer = clip;
      if (el !== document.body && el !== document.documentElement && (cs.overflowX !== 'visible' || cs.overflowY !== 'visible')) { clip = meet(clip, r); clip.radius = parseFloat(cs.borderTopLeftRadius) || 0; clip.box = r; }
      for (const child of el.children) if (!skip || !skip.has(child)) walk(child);
      if (el.shadowRoot) for (const child of el.shadowRoot.children) walk(child);
      clip = outer;
    }
    // A box's own words, as runs split where a part of their own sits between them: "New here? <a>…</a> ·"
    // is two runs around the link, and a button's "Invite someone" beside its icon is one. Each run is
    // measured on its own, so a run never stretches over the link after it (SOMA Rooms My rooms, 2026-11-29).
    // Inline spans inside a run belong to it and are not walked again.
    function textRuns(el) {
      const runs = []; let cur = null;
      for (const n of el.childNodes) {
        const inline = n.nodeType === 3 || n.nodeType === 1 && INLINE.has(n.tagName) && !n.querySelector('button,a,input,select,textarea,img,svg') && runsInline(n);
        if (!inline) { cur = null; continue; }
        if (!cur) runs.push(cur = []);
        cur.push(n);
      }
      return runs.map((nodes) => {
        while (nodes.length && nodes[0].nodeType === 3 && !clean(nodes[0].textContent)) nodes.shift();
        while (nodes.length && nodes[nodes.length - 1].nodeType === 3 && !clean(nodes[nodes.length - 1].textContent)) nodes.pop();
        return { nodes, text: clean(nodes.map((n) => (n.nodeType === 3 ? n.textContent : n.innerText)).join('')) };
      }).filter((x) => x.nodes.length && x.text);
    }
    // Words in one run can wear different looks ("a rehearsal" bold white, "· Rehearsal Studio" muted) or sit
    // on lines a <br> breaks. Each look and each line is a part of its own, placed by its own range, so the
    // copy keeps the bold, the grey and the line breaks (SOMA Rooms Make and Settings panels, round 2).
    const lookOf = (c) => [c.color, c.fontWeight, c.fontSize, c.fontStyle, c.fontFamily].join('|');
    function pieces(nodes, cs) {
      const out = []; let cur = null;
      for (const n of nodes) {
        if (n.nodeType === 1 && n.tagName === 'BR') { cur = null; continue; }
        if (n.nodeType === 3 && !clean(n.textContent)) { if (cur) cur.nodes.push(n); continue; }
        const c = n.nodeType === 1 ? getComputedStyle(n) : cs, k = lookOf(c);
        if (!cur || cur.key !== k) out.push(cur = { key: k, cs: c, nodes: [] });
        cur.nodes.push(n);
      }
      for (const x of out) {
        while (x.nodes.length && x.nodes[x.nodes.length - 1].nodeType === 3 && !clean(x.nodes[x.nodes.length - 1].textContent)) x.nodes.pop();
        x.text = clean(x.nodes.map((n) => (n.nodeType === 3 ? n.textContent : n.innerText)).join(''));
      }
      const kept = out.filter((x) => x.nodes.length && x.text);
      // A piece that wraps onto several lines would be boxed by all of them and wrap differently in the
      // copy, so a paragraph with a bold word inside it stays one part.
      const wraps = kept.some((x) => { const g = document.createRange(); g.setStartBefore(x.nodes[0]); g.setEndAfter(x.nodes[x.nodes.length - 1]); const tops = [...g.getClientRects()].filter((q) => q.width > 0).map((q) => Math.round(q.top)); return tops.some((t) => Math.abs(t - tops[0]) > 3); });
      return wraps ? null : kept;
    }
    function emitText(el, cs, nodes, text) {
      const range = document.createRange();
      range.setStartBefore(nodes[0]); range.setEndAfter(nodes[nodes.length - 1]);
      const rr = range.getBoundingClientRect();
      if (rr.width && rr.height) emit(el, 'text', rr, oneLine(cs, font(cs, { text }), el), text.split(' ').slice(0, 3).join(' '));
    }
    function emitRuns(el, cs, runs) {
      const used = new Set();
      for (const { nodes } of runs) {
        for (const n of nodes) if (n.nodeType === 1) used.add(n);
        const ps = pieces(nodes, cs);
        if (ps) for (const x of ps) emitText(el, x.cs, x.nodes, x.text);
        else emitText(el, cs, nodes, clean(nodes.map((n) => (n.nodeType === 3 ? n.textContent : n.innerText)).join('')));
      }
      return used;
    }
    function turnOf(el) {
      let m = new DOMMatrix();
      for (let n = el; n && n.nodeType === 1 && n !== document.body; n = n.parentElement) {
        const t = getComputedStyle(n).transform;
        if (t && t !== 'none') { try { const k = new DOMMatrix(t); m = new DOMMatrix([k.a, k.b, k.c, k.d, 0, 0]).multiply(m); } catch { return ''; } }
      }
      const v = [m.a, m.b, m.c, m.d].map((x) => Math.round(x * 100) / 100);
      if (!v.every((x) => x === 0 || Math.abs(x) === 1) || v.join() === '1,0,0,1') return '';
      return `matrix(${v.join(', ')}, 0, 0)`;
    }
    const fades = new Map();
    function fade(el) {
      if (!el || el.nodeType !== 1 || el === document.body) return 1;
      if (fades.has(el)) return fades.get(el);
      const o = (parseFloat(getComputedStyle(el).opacity) || 0) * fade(el.parentElement || (el.getRootNode() && el.getRootNode().host));
      fades.set(el, o); return o;
    }
    function emit(el, role, r, props, label) {
      if (nodes.length >= max) return;
      if (clip) {
        const seen = meet(clip, r);
        if (seen.width < 1 || seen.height < 1) return;
        if (seen.width * seen.height < r.width * r.height - 1) {
          if (role === 'panel' || role === 'text') r = seen;
          else if (seen.width * seen.height < 0.5 * r.width * r.height) return;
        }
      }
      // A picture or icon cut round by the box around it (an avatar in a circle) keeps that roundness.
      if ((role === 'image' || role === 'icon') && clip && clip.radius && !props.radius && clip.box && Math.abs(clip.box.width - r.width) <= 3 && Math.abs(clip.box.height - r.height) <= 3) props = { ...props, radius: Math.round(clip.radius) };
      // A mirrored or quarter-turned icon or picture keeps its turn: Seesay draws "next" as its back chevron
      // inside a View with scaleX(-1), and the copy pointed both arrows back (2026-11-30). Any other angle
      // already shows in the box's size, so only flips and quarter turns are copied.
      if ((role === 'icon' || role === 'image') && props.turn == null) { const t = turnOf(el); if (t) props = { ...props, turn: t }; }
      // A dimmed part (Seesay's pick screen fades the two modes it does not offer) stays dimmed in the copy.
      if (props.opacity == null) { const o = fade(el); if (o < 0.95) props = { ...props, opacity: Math.round(o * 100) / 100 }; }
      const b = box(r);
      const node = { id: uid(label || `${role}`), type: 'shape', props: { role, ...b, ...props } };
      nodes.push(node);
      els.push(el);
      keys.push(keyOf(node.props));
    }

    // A fixed part is not cut by the scrolling boxes it sits in: SOMA Rooms' "+ New" backdrop lives inside the
    // room list's scroller but covers the whole screen, header included (round 3).
    function walk(el) {
      if (el.nodeType === 1 && clip && getComputedStyle(el).position === 'fixed') { const outer = clip; clip = null; try { walkOne(el); } finally { clip = outer; } return; }
      walkOne(el);
    }
    function walkOne(el) {
      if (nodes.length >= max || el.nodeType !== 1) return;
      if (opts.skip && el.matches && el.matches(opts.skip)) return;
      if (el.id === 'jared-cursor') return; // Puppet's mirrored cursor (jaredPoint below) is not part of the page
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') return;
      // A checkbox drawn by an icon beside a see-through input (Vuetify, yeshid People rows): copy it as a
      // check where the icon is.
      if (parseFloat(cs.opacity) < 0.05) {
        if (el.tagName === 'INPUT' && /^(checkbox|radio)$/i.test(el.type)) {
          const seen = el.previousElementSibling || el.parentElement, rr = seen.getBoundingClientRect();
          // The icon beside it is copied as itself (a glyph or an SVG); a second, generic box on top drew
          // every yeshid row's checkbox twice (Codex review, 2026-11-29).
          const drawn = seen !== el.parentElement && (seen.querySelector('svg') || /^"/.test(getComputedStyle(seen, '::before').content || ''));
          if (!drawn && onScreen(rr)) emit(el, 'check', rr, { checked: Boolean(el.checked), color: getComputedStyle(seen).color }, el.getAttribute('aria-label') || 'check');
        }
        return;
      }
      if (['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'LINK', 'META'].includes(el.tagName)) return;
      const r = el.getBoundingClientRect();
      if (hidden(el, cs, r)) return;
      // Anything another painted layer covers is not seen, so it is not copied. React Native web keeps every
      // screen in a stack mounted, one over another: Seesay's camera and home stayed under Meet V'Howard
      // and Saved photos and showed through the copy (Mike, 2026-11-30). Fixed parts were tested before;
      // now every part is, with the same rule (middle and all four corners covered by a layer that paints).
      if (underneath(el, r)) return;
      const role = roleOf(el);
      if (role === 'skip') return;
      const shown = onScreen(r);
      if (shown) pseudoBars(el, r);
      // A control laid out as a card (several lines, or block parts inside: yeshid's "People 34 Active in
      // YeshID") is copied as a clickable box, and its words, icons and inner layout are walked as parts of
      // their own, so the copy keeps its lines and styles instead of one underlined run of text.
      if ((role === 'button' || role === 'link') && shown && (isCard(el) || el.querySelector('svg, img, i[class]') || paintsInside(el))) {
        const p = look(cs);
        p.box = true;
        const seen = shownText(el), all = clean(el.innerText);
        p.label = (seen || clean(el.getAttribute('aria-label') || el.title) || all).slice(0, 80);
        if (el.getAttribute('aria-label') || el.title) p.title = clean(el.getAttribute('aria-label') || el.title);
        else if (!seen && all) p.title = all;
        if (role === 'link') p.href = el.href;
        emit(el, role, r, p, p.label || role);
        walkKids(el, cs, r, emitRuns(el, cs, textRuns(el)));
        return;
      }
      if (role && shown) {
        // The words' own look: a React Native button wraps them in a Text with its colour and weight
        // (Seesay's selected pill is bold, the others grey), which the button itself does not carry.
        let wordsEl = el;
        if (role === 'button' || role === 'link') while (wordsEl.children.length === 1 && clean(wordsEl.children[0].innerText) === clean(wordsEl.innerText) && clean(wordsEl.innerText)) wordsEl = wordsEl.children[0];
        const p = font(wordsEl === el ? cs : getComputedStyle(wordsEl), look(cs));
        if ((role === 'link' || role === 'button') && /underline/.test(cs.textDecorationLine || '')) p.underline = true;
        if (role === 'link' || role === 'button') {
          // Where the words sit in the control, as the page lays them out (a flex button's justify-content).
          const flex = /flex/.test(cs.display), j = flex ? cs.justifyContent : cs.textAlign;
          p.justify = /center/.test(j) ? 'center' : /end|right/.test(j) ? 'end' : 'start';
          if (!flex && el.tagName === 'BUTTON' && /^(start|-webkit-auto)?$/.test(cs.textAlign)) p.justify = 'center';
          // Measured beats guessed: React Native web centres a button's words with align-items in a flex
          // column, and Seesay's segmented pills ("Open | Done | All") came over with their words at the left.
          const words = document.createRange(); words.selectNodeContents(el);
          const wr = words.getBoundingClientRect();
          if (wr.width > 0 && wr.width < r.width - 8) {
            const left = wr.left - r.left, right = r.right - wr.right;
            p.justify = Math.abs(left - right) <= Math.max(3, 0.08 * r.width) ? 'center' : left > right ? 'end' : 'start';
          }
          if (r.height >= (parseFloat(cs.fontSize) || 14) * 2.2 && !/nowrap/.test(cs.whiteSpace)) p.wrap = true;
        }
        if (role === 'button' || role === 'link') {
          // Words only a screen reader gets (an icon button's "Expand nav") become its tooltip, not its label.
          const seen = shownText(el), all = clean(el.innerText);
          p.text = seen || (all ? '' : clean(el.value || ''));
          if (!seen && all && !el.getAttribute('aria-label') && !el.title) p.title = all;
        }
        if (role === 'input') {
          p.text = clean(el.isContentEditable ? el.innerText : el.value); p.placeholder = clean(el.placeholder || el.getAttribute('aria-placeholder') || el.dataset.placeholder);
          // The placeholder's own colour (the value keeps the box's), the box's padding, and a text area's
          // words starting at the top, not the middle (SOMA Rooms, 2026-11-29).
          if (p.placeholder) { const ph = getComputedStyle(el, '::placeholder').color; if (ph && ph !== cs.color) p.phColor = ph; }
          p.pad = ['Top', 'Right', 'Bottom', 'Left'].map((k) => `${Math.round(parseFloat(cs[`padding${k}`]) || 0)}px`).join(' ');
          if (el.tagName === 'TEXTAREA' || el.isContentEditable && r.height >= (parseFloat(cs.fontSize) || 14) * 2.6) p.multi = true;
        }
        if (role === 'select') { p.text = clean(el.selectedOptions && el.selectedOptions[0] ? el.selectedOptions[0].textContent : el.value); p.options = el.options ? [...el.options].map(o => clean(o.textContent)) : [...el.querySelectorAll('[role=option]')].slice(0, 50).map(o => clean(o.textContent)); if (!el.options && !p.text) p.text = clean(el.innerText || el.getAttribute('aria-label')); }
        if (role === 'link') p.href = el.href;
        if (role === 'check') {
          p.checked = Boolean(el.checked);
          // A browser-drawn box looks as the browser draws it: in a dark colour scheme an unchecked box is a
          // filled grey square, not an outline (SOMA Rooms' room list; colours read off Chromium's own).
          if (el.tagName === 'INPUT' && (!cs.appearance || cs.appearance === 'auto' || /checkbox|radio/.test(cs.appearance))) {
            const dark = /dark/.test(cs.colorScheme || ''), accent = cs.accentColor && cs.accentColor !== 'auto' ? cs.accentColor : dark ? 'rgb(153, 200, 255)' : 'rgb(0, 117, 255)';
            p.native = true;
            p.bg = p.checked ? accent : dark ? 'rgb(59, 59, 59)' : 'rgb(255, 255, 255)';
            p.border = p.checked ? accent : dark ? 'rgb(133, 133, 133)' : 'rgb(118, 118, 118)';
            p.color = dark ? 'rgb(27, 27, 27)' : 'rgb(255, 255, 255)';
            p.radius = el.type === 'radio' ? Math.round(r.width / 2) : 2;
          } else if (el.tagName === 'INPUT' && !p.bg && !p.border) p.bare = true; // draws nothing itself: React Native web's Switch lays an unstyled input over the track and knob it draws
        }
        if (role === 'image' && el.tagName === 'IMG') { p.src = el.currentSrc || el.src; p.text = clean(el.alt); }
        // A video or canvas keeps the frame it shows now, as a picture (a call tile was an empty black box).
        if (role === 'image' && el.tagName !== 'IMG') { const src = framePicture(el, r); if (src) p.src = src; }
        if (role === 'icon') { p.text = ''; const svg = svgMarkup(el, r); if (svg) p.svg = svg; }
        if (el.getAttribute('aria-label') || el.title) p.title = clean(el.getAttribute('aria-label') || el.title);
        emit(el, role, r, p, el.getAttribute('aria-label') || p.title || (/[a-z0-9]/i.test(p.text || '') ? p.text : '') || el.title || el.id || (role === 'button' ? 'button' : role));
        return; // a control is copied whole
      }
      if (role === 'image' || role === 'icon') return;
      // An icon-font glyph (Material Design Icons in yeshid: search, chevrons, checkboxes, status dots) is drawn
      // by ::before in a font Jared does not have, so it is copied as a small picture of itself.
      if (!role && shown && !el.children.length && !clean(el.textContent)) {
        const src = glyphPicture(el, cs, r);
        if (src) { emit(el, 'image', r, { src, text: '' }, el.getAttribute('aria-label') || 'icon'); return; }
      }
      // A picture drawn as a background (React Native web draws every <Image> as a div with
      // background-image, and hides the real <img> at opacity 0): Seesay's saved photos came out blank.
      if (shown && !clean(el.textContent) && r.width >= 8 && r.height >= 8) {
        const src = backgroundPicture(el, cs);
        if (src) { emit(el, 'image', r, { src, fit: /contain/.test(cs.backgroundSize) ? 'contain' : /cover/.test(cs.backgroundSize) ? 'cover' : 'fill', radius: Math.round(parseFloat(cs.borderTopLeftRadius) || 0) || undefined, text: '' }, el.getAttribute('aria-label') || 'picture'); return; }
      }
      // Small filled shapes count too: a 6px status dot, an 8px progress bar.
      if (shown && el !== document.body && el !== document.documentElement && (r.width >= 20 && r.height >= 12 || r.width >= 3 && r.height >= 3 && solid(cs.backgroundColor))) {
        const p = look(cs);
        if (p.bg || p.border || p.shadow) {
          // A panel as big as the screen is the page background, not a part.
          if (!(r.width >= W - 2 && r.height >= H - 2)) emit(el, 'panel', r, p, el.id || el.className && String(el.className).split(' ')[0] || 'panel');
          // ...but its fill is the page's: SOMA Rooms paints its glow on a full-screen wrapper, not on body.
          // A see-through layer over the page (a dialog's dimming backdrop) is a part, drawn at its own colour.
          else if (p.bg && /fixed|absolute/.test(cs.position) && (seeThrough(cs.backgroundColor) || parseFloat(cs.opacity) < 0.95)) emit(el, 'panel', r, parseFloat(cs.opacity) < 0.95 ? { ...p, opacity: Math.round(parseFloat(cs.opacity) * 100) / 100 } : p, 'scrim');
          else if (p.bg) screenBg = p.bg;
        }
      }
      const kids = [...el.childNodes];
      const ownText = clean(kids.filter(n => n.nodeType === 3).map(n => n.textContent).join(' '));
      // Words flow as one run only when every child is laid out inline. A span made a block or a flex box
      // ("31" over "issues", a title over its date) is a part of its own, and so is a badge with a fill.
      const inlineOnly = kids.every(n => n.nodeType !== 1 || (INLINE.has(n.tagName) && !n.querySelector('button,a,input,select,textarea,img,svg') && runsInline(n)));
      const looks = shown && inlineOnly && pieces(kids, cs) || [];
      if (looks.length > 1) { for (const x of looks) emitText(el, x.cs, x.nodes, x.text); return; }
      if (shown && inlineOnly && clean(el.innerText)) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const tr = range.getBoundingClientRect();
        const p = oneLine(cs, font(cs, { text: clean(el.innerText) }), el);
        // Words cut with "…" overflow their box; the box is what shows.
        emit(el, 'text', p.ellipsis || !tr.width ? r : tr, p, clean(el.innerText).split(' ').slice(0, 3).join(' '));
        return;
      }
      walkKids(el, cs, r, shown && ownText ? emitRuns(el, cs, textRuns(el)) : null);
    }

    walk(document.body);
    const bodyCs = getComputedStyle(document.body), htmlCs = getComputedStyle(document.documentElement);
    const pageBg = screenBg || [bodyCs, htmlCs].map(cs => (cs.backgroundImage !== 'none' && !/url\(/.test(cs.backgroundImage) ? cs.backgroundImage : null) || solid(cs.backgroundColor)).find(Boolean) || '#fff';
    window.__jaredEls = els;
    window.__jaredKeys = keys;
    return { url: location.href, title: document.title, w: W, h: H, bg: pageBg, color: bodyCs.color, font: bodyCs.fontFamily, nodes, keys };
  }
  // The diff key of a part: same formula as keyOf in capture-doc.js, so Jared can name a part to click.
  function keyOf(p) {
    const t = String(p.text || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    return `${p.role}|${t}|${Math.round(p.x / 8)}|${Math.round(p.y / 8)}|${Math.round(p.w / 8)}|${Math.round(p.h / 8)}`;
  }
  window.jaredCapture = capture;

  // Wait until the page stops changing: 400 ms with no DOM change, or 3 s at most.
  function settle() {
    return new Promise((done) => {
      let quiet; const stop = setTimeout(finish, 3000);
      const mo = new MutationObserver(() => { clearTimeout(quiet); quiet = setTimeout(finish, 400); });
      mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      quiet = setTimeout(finish, 400);
      function finish() { clearTimeout(quiet); clearTimeout(stop); mo.disconnect(); done(); }
    });
  }
  function find(key) {
    const i = (window.__jaredKeys || []).indexOf(key);
    if (i >= 0 && window.__jaredEls[i] && window.__jaredEls[i].isConnected) return window.__jaredEls[i];
    capture({});
    const j = window.__jaredKeys.indexOf(key);
    return j >= 0 ? window.__jaredEls[j] : null;
  }
  function press(el) {
    // Scroll only a part that is off screen: a tap does not scroll, and scrolling one already in view left
    // Seesay's home scrolled past its header after Puppet came back to it (2026-11-30), so it no longer
    // matched the copy and was learned as a second home.
    const q = el.getBoundingClientRect(), cx = q.left + q.width / 2, cy = q.top + q.height / 2;
    if (cx < 0 || cy < 0 || cx >= innerWidth || cy >= innerHeight) el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    const o = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, view: window };
    el.dispatchEvent(new PointerEvent('pointerdown', { ...o, pointerId: 1, isPrimary: true }));
    el.dispatchEvent(new MouseEvent('mousedown', o));
    if (el.focus) el.focus({ preventScroll: true });
    el.dispatchEvent(new PointerEvent('pointerup', { ...o, pointerId: 1, isPrimary: true }));
    el.dispatchEvent(new MouseEvent('mouseup', o));
    el.click();
  }
  // Click the part with this key, wait for the page to settle, and copy it again.
  async function act(key, prefix = '') {
    const el = find(key);
    if (!el) return { ok: false, why: 'That part is not on the real page now.' };
    const before = location.href;
    press(el);
    await settle();
    scrollTo(0, 0);
    return { ok: true, moved: location.href !== before, capture: capture({ prefix }) };
  }
  window.jaredAct = act;

  // Puppet play (Mike, 2026-11-28: "two play modes ... the other when it acts as puppeteer running the
  // app in another window"). A designed part has no copied key, so the real control is found by its
  // words: the button, link or tappable whose text or label best matches, with emoji and case ignored.
  const words = (t) => String(t || '').normalize('NFKD').replace(/[^\p{L}\p{N}\s']/gu, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  function findByText(text) {
    const want = words(text);
    if (!want) return null;
    const seen = new Set(), hits = [];
    const sel = 'button, a[href], [role=button], [role=link], [role=tab], [role=menuitem], [role=option], [role=switch], [role=checkbox], input[type=button], input[type=submit], [onclick], [tabindex]';
    // Seen and pressable now: React Native web keeps the screens under the top one mounted (each with its
    // own Back), so a control a layer covers, or one that takes no pointer, is not the one meant (Mike,
    // 2026-11-30: Back in Jared did not take the real Seesay back).
    const visible = (el) => {
      const r = el.getBoundingClientRect(), k = getComputedStyle(el);
      if (!(r.width > 2 && r.height > 2) || k.visibility === 'hidden' || k.pointerEvents === 'none') return false;
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return true;
      const top = (el.getRootNode().elementFromPoint ? el.getRootNode() : document).elementFromPoint(x, y);
      return !top || top === el || el.contains(top) || top.contains(el);
    };
    const consider = (el) => {
      if (seen.has(el) || !visible(el)) return; seen.add(el);
      const label = words(el.getAttribute('aria-label') || el.value || el.innerText || el.textContent);
      if (!label) return;
      const score = label === want ? 3 : label.startsWith(want) || want.startsWith(label) ? 2 : label.includes(want) ? 1 : 0;
      if (score) hits.push({ el, score, len: label.length });
    };
    document.querySelectorAll(sel).forEach(consider);
    if (!hits.length) for (const el of document.querySelectorAll('body *')) if (getComputedStyle(el).cursor === 'pointer') consider(el);
    hits.sort((a, b) => b.score - a.score || a.len - b.len);
    return hits[0] || null;
  }
  async function actText(text) {
    const el = findByText(text)?.el;
    if (!el) return { ok: false, found: false, why: `No "${text}" on the real page now.` };
    const before = location.href;
    press(el);
    await settle();
    return { ok: true, found: true, moved: location.href !== before, url: location.href };
  }
  window.jaredActText = actText;
  // How well this page (or frame) matches, without clicking, so the caller can pick one frame to click.
  window.jaredFindText = (text) => { const h = findByText(text); return h ? { score: h.score, len: h.len } : null; };

  // The cursor, mirrored (Mike, 2026-12-03: "Puppet mode should also move the cursor in the puppeted
  // page, and that will let us see things like hover and click animations and capture them"). Jared sends
  // page positions as the pointer moves over the copy. This scrolls the spot into view if it is off
  // screen, draws a cursor there so you can watch it, and gives the spot in the window, where Yeshie moves
  // the real mouse (a trusted move, so CSS :hover and hover menus answer). Without Yeshie's trusted move,
  // `fallback` sends the page's own mouse events, which a script's hover handlers hear but CSS does not.
  let hovered = null;
  // The last real mouse move, so Yeshie can check that its moves land where it meant (a zoomed tab).
  addEventListener('mousemove', (e) => { if (e.isTrusted) window.__jaredLastMove = { x: e.clientX, y: e.clientY }; }, true);
  function cursor() {
    let c = document.getElementById('jared-cursor');
    if (!c) {
      c = document.createElement('div');
      c.id = 'jared-cursor';
      c.setAttribute('aria-hidden', 'true');
      c.style.cssText = 'position:fixed;left:0;top:0;width:22px;height:22px;margin:-3px 0 0 -3px;z-index:2147483647;pointer-events:none;transition:transform 60ms linear;filter:drop-shadow(0 1px 2px rgba(0,0,0,.5))';
      c.innerHTML = '<svg width="22" height="22" viewBox="0 0 22 22"><path d="M3 2l14 9-6.2 1.3L14 19l-2.6 1.2-3.2-6.8L3 18z" fill="#ffcc00" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/></svg>';
      (document.body || document.documentElement).append(c);
    }
    return c;
  }
  function point(x, y, { press = false, fallback = false } = {}) {
    let vx = x - scrollX, vy = y - scrollY;
    if (vx < 0 || vy < 0 || vx >= innerWidth || vy >= innerHeight) {
      scrollTo(Math.max(0, x - innerWidth / 2), Math.max(0, y - innerHeight / 2));
      vx = x - scrollX; vy = y - scrollY;
    }
    const c = cursor();
    c.style.transform = `translate(${Math.round(vx)}px, ${Math.round(vy)}px)${press ? ' scale(0.8)' : ''}`;
    if (press) setTimeout(() => { c.style.transform = `translate(${Math.round(vx)}px, ${Math.round(vy)}px)`; }, 180);
    const el = document.elementFromPoint(vx, vy);
    if (fallback && el) {
      const o = { bubbles: true, cancelable: true, composed: true, clientX: vx, clientY: vy, view: window };
      if (el !== hovered) {
        if (hovered && hovered.isConnected) { hovered.dispatchEvent(new PointerEvent('pointerout', { ...o, relatedTarget: el })); hovered.dispatchEvent(new MouseEvent('mouseout', { ...o, relatedTarget: el })); for (let n = hovered; n && !n.contains(el); n = n.parentElement) { n.dispatchEvent(new PointerEvent('pointerleave', { ...o, bubbles: false })); n.dispatchEvent(new MouseEvent('mouseleave', { ...o, bubbles: false })); } }
        el.dispatchEvent(new PointerEvent('pointerover', { ...o, relatedTarget: hovered })); el.dispatchEvent(new MouseEvent('mouseover', { ...o, relatedTarget: hovered }));
        for (let n = el; n && !(hovered && n.contains(hovered)); n = n.parentElement) { n.dispatchEvent(new PointerEvent('pointerenter', { ...o, bubbles: false })); n.dispatchEvent(new MouseEvent('mouseenter', { ...o, bubbles: false })); }
      }
      el.dispatchEvent(new PointerEvent('pointermove', o)); el.dispatchEvent(new MouseEvent('mousemove', o));
    }
    hovered = el;
    return { ok: true, vx: Math.round(vx * 10) / 10, vy: Math.round(vy * 10) / 10, over: el ? (el.getAttribute('aria-label') || el.innerText || el.tagName).trim().slice(0, 40) : '' };
  }
  window.jaredPoint = point;
  // Where a copied part is now, in the window, after scrolling it into view if it was off screen: Yeshie
  // presses there with the real mouse, so the page plays its own press and click animations.
  window.jaredLocate = (key) => {
    const el = find(key);
    if (!el) return { ok: false, why: 'That part is not on the real page now.' };
    const q = el.getBoundingClientRect();
    if (q.left + q.width / 2 < 0 || q.top + q.height / 2 < 0 || q.left + q.width / 2 >= innerWidth || q.top + q.height / 2 >= innerHeight) el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect(), vx = r.left + r.width / 2, vy = r.top + r.height / 2;
    const c = cursor();
    c.style.transform = `translate(${Math.round(vx)}px, ${Math.round(vy)}px) scale(0.8)`;
    setTimeout(() => { c.style.transform = `translate(${Math.round(vx)}px, ${Math.round(vy)}px)`; }, 180);
    return { ok: true, vx, vy, url: location.href };
  };
  window.jaredSettle = async () => { await settle(); return { ok: true, url: location.href }; };
})();
