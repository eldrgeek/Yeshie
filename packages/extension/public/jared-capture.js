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
      if (grad) p.bg = grad; else if (bg) p.bg = bg;
      // Borders side by side: a table cell often has only a bottom rule, and its other sides keep the text
      // colour with no width, which drew every yeshid People cell as a heavy dark box (2026-11-29).
      const sides = ['Top', 'Right', 'Bottom', 'Left'].map((k) => { const w = parseFloat(cs[`border${k}Width`]) || 0; return w >= 1 && cs[`border${k}Style`] !== 'none' ? { w: Math.round(w), c: solid(cs[`border${k}Color`]) } : null; });
      const drawn = sides.filter((x) => x && x.c);
      if (drawn.length) {
        p.border = drawn[0].c;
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
      if (/nowrap|pre/.test(cs.whiteSpace) || cs.textWrapMode === 'nowrap') p.nowrap = true;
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
      p.size = Math.round(parseFloat(cs.fontSize));
      const wt = parseInt(cs.fontWeight, 10);
      if (wt && wt !== 400) p.weight = wt;
      if (cs.textAlign === 'center' || cs.textAlign === 'right') p.align = cs.textAlign;
      // The page's own line spacing and letter spacing, so stacked lines sit as they do there.
      const lh = parseFloat(cs.lineHeight); if (lh) p.lh = Math.round(lh * 10) / 10;
      const ls = parseFloat(cs.letterSpacing); if (ls) p.ls = Math.round(ls * 100) / 100;
      return p;
    }
    // What a scrolling or clipping box (overflow other than visible) hides is not copied: yeshid's table
    // scrolls sideways inside its card, and its hidden Labels column spilled past the card (2026-11-29).
    let clip = null;
    function meet(a, r) { const c = { left: Math.max(a ? a.left : -1e9, r.left), top: Math.max(a ? a.top : -1e9, r.top), right: Math.min(a ? a.right : 1e9, r.right), bottom: Math.min(a ? a.bottom : 1e9, r.bottom) }; c.width = Math.max(0, c.right - c.left); c.height = Math.max(0, c.bottom - c.top); return c; }
    function walkKids(el, cs, r) {
      const outer = clip;
      if (el !== document.body && el !== document.documentElement && (cs.overflowX !== 'visible' || cs.overflowY !== 'visible')) { clip = meet(clip, r); clip.radius = parseFloat(cs.borderTopLeftRadius) || 0; clip.box = r; }
      for (const child of el.children) walk(child);
      if (el.shadowRoot) for (const child of el.shadowRoot.children) walk(child);
      clip = outer;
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
      const b = box(r);
      const node = { id: uid(label || `${role}`), type: 'shape', props: { role, ...b, ...props } };
      nodes.push(node);
      els.push(el);
      keys.push(keyOf(node.props));
    }

    function walk(el) {
      if (nodes.length >= max || el.nodeType !== 1) return;
      if (opts.skip && el.matches && el.matches(opts.skip)) return;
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
      const role = roleOf(el);
      if (role === 'skip') return;
      const shown = onScreen(r);
      if (shown) pseudoBars(el, r);
      // A control laid out as a card (several lines, or block parts inside: yeshid's "People 34 Active in
      // YeshID") is copied as a clickable box, and its words, icons and inner layout are walked as parts of
      // their own, so the copy keeps its lines and styles instead of one underlined run of text.
      if ((role === 'button' || role === 'link') && shown && (isCard(el) || el.querySelector('svg, img, i[class]'))) {
        const p = look(cs);
        p.box = true;
        const seen = shownText(el), all = clean(el.innerText);
        p.label = (seen || clean(el.getAttribute('aria-label') || el.title) || all).slice(0, 80);
        if (el.getAttribute('aria-label') || el.title) p.title = clean(el.getAttribute('aria-label') || el.title);
        else if (!seen && all) p.title = all;
        if (role === 'link') p.href = el.href;
        emit(el, role, r, p, p.label || role);
        walkKids(el, cs, r);
        return;
      }
      if (role && shown) {
        const p = font(cs, look(cs));
        if ((role === 'link' || role === 'button') && /underline/.test(cs.textDecorationLine || '')) p.underline = true;
        if (role === 'link' || role === 'button') {
          // Where the words sit in the control, as the page lays them out (a flex button's justify-content).
          const flex = /flex/.test(cs.display), j = flex ? cs.justifyContent : cs.textAlign;
          p.justify = /center/.test(j) ? 'center' : /end|right/.test(j) ? 'end' : 'start';
          if (!flex && el.tagName === 'BUTTON' && /^(start|-webkit-auto)?$/.test(cs.textAlign)) p.justify = 'center';
          if (r.height >= (parseFloat(cs.fontSize) || 14) * 2.2 && !/nowrap/.test(cs.whiteSpace)) p.wrap = true;
        }
        if (role === 'button' || role === 'link') {
          // Words only a screen reader gets (an icon button's "Expand nav") become its tooltip, not its label.
          const seen = shownText(el), all = clean(el.innerText);
          p.text = seen || (all ? '' : clean(el.value || ''));
          if (!seen && all && !el.getAttribute('aria-label') && !el.title) p.title = all;
        }
        if (role === 'input') { p.text = clean(el.isContentEditable ? el.innerText : el.value); p.placeholder = clean(el.placeholder || el.getAttribute('aria-placeholder') || el.dataset.placeholder); }
        if (role === 'select') { p.text = clean(el.selectedOptions && el.selectedOptions[0] ? el.selectedOptions[0].textContent : el.value); p.options = el.options ? [...el.options].map(o => clean(o.textContent)) : [...el.querySelectorAll('[role=option]')].slice(0, 50).map(o => clean(o.textContent)); if (!el.options && !p.text) p.text = clean(el.innerText || el.getAttribute('aria-label')); }
        if (role === 'link') p.href = el.href;
        if (role === 'check') p.checked = Boolean(el.checked);
        if (role === 'image' && el.tagName === 'IMG') { p.src = el.currentSrc || el.src; p.text = clean(el.alt); }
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
      // Small filled shapes count too: a 6px status dot, an 8px progress bar.
      if (shown && el !== document.body && el !== document.documentElement && (r.width >= 20 && r.height >= 12 || r.width >= 3 && r.height >= 3 && solid(cs.backgroundColor))) {
        const p = look(cs);
        if (p.bg || p.border || p.shadow) {
          // A panel as big as the screen is the page background, not a part.
          if (!(r.width >= W - 2 && r.height >= H - 2)) emit(el, 'panel', r, p, el.id || el.className && String(el.className).split(' ')[0] || 'panel');
        }
      }
      const kids = [...el.childNodes];
      const ownText = clean(kids.filter(n => n.nodeType === 3).map(n => n.textContent).join(' '));
      // Words flow as one run only when every child is laid out inline. A span made a block or a flex box
      // ("31" over "issues", a title over its date) is a part of its own, and so is a badge with a fill.
      const inlineOnly = kids.every(n => n.nodeType !== 1 || (INLINE.has(n.tagName) && !n.querySelector('button,a,input,select,textarea,img,svg') && runsInline(n)));
      if (shown && inlineOnly && clean(el.innerText)) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const tr = range.getBoundingClientRect();
        const p = oneLine(cs, font(cs, { text: clean(el.innerText) }), el);
        // Words cut with "…" overflow their box; the box is what shows.
        emit(el, 'text', p.ellipsis || !tr.width ? r : tr, p, clean(el.innerText).split(' ').slice(0, 3).join(' '));
        return;
      }
      if (shown && ownText) {
        const range = document.createRange();
        const texts = kids.filter(n => n.nodeType === 3 && clean(n.textContent));
        range.setStartBefore(texts[0]);
        range.setEndAfter(texts[texts.length - 1]);
        emit(el, 'text', range.getBoundingClientRect(), oneLine(cs, font(cs, { text: ownText }), el), ownText.split(' ').slice(0, 3).join(' '));
      }
      walkKids(el, cs, r);
    }

    walk(document.body);
    const bodyCs = getComputedStyle(document.body), htmlCs = getComputedStyle(document.documentElement);
    const pageBg = [bodyCs, htmlCs].map(cs => (cs.backgroundImage !== 'none' && !/url\(/.test(cs.backgroundImage) ? cs.backgroundImage : null) || solid(cs.backgroundColor)).find(Boolean) || '#fff';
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
    el.scrollIntoView({ block: 'center', inline: 'center' });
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
    const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 2 && r.height > 2 && getComputedStyle(el).visibility !== 'hidden'; };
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
})();
