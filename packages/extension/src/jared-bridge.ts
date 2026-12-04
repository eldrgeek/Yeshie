// Jared bridge (2026-11-28). Jared, the show-and-tell prototyper (eldrgeek/soma-jared), copies a real
// page and then drives it: a click on the copy clicks the real page, which settles and is copied again,
// so Jared learns the app's screens. Mike: "as I act on the Jared version, you do the same thing in the
// live version." Yeshie does the page side here because an extension is exempt from the page's CSP and
// keeps working when the page navigates; the bookmarklet route can do neither.
//
// Safety: only Jared's own pages can ask (jared-bridge.content.ts runs nowhere else and the sender's
// origin is checked again here). Jared never sees your tab list: "pick" opens Yeshie's own picker
// window, and only the tab you choose there is granted to that Jared tab, until either tab closes.
// "arrange" can also open an https address fresh (puppet play), and grants only that new tab.

export const JARED_ORIGINS = [/^https:\/\/soma-jared\.netlify\.app$/, /^https:\/\/[a-z0-9-]+--soma-jared\.netlify\.app$/, /^http:\/\/localhost(:\d+)?$/, /^http:\/\/127\.0\.0\.1(:\d+)?$/];
export const isJaredOrigin = (url?: string) => { try { return !!url && JARED_ORIGINS.some((re) => re.test(new URL(url).origin)); } catch { return false; } };

const granted = new Map<number, Set<number>>();          // Jared tab -> tabs it may drive
const picking = new Map<number, (r: any) => void>();     // Jared tab -> waiting "pick" answer

chrome.tabs.onRemoved.addListener((id) => {
  granted.delete(id);
  for (const set of granted.values()) set.delete(id);
  picking.get(id)?.({ ok: false, why: 'Jared was closed.' });
  picking.delete(id);
});

// Jared tabs that were open before Yeshie was installed or reloaded have no bridge (content scripts only
// arrive on page load), so Jared said "Yeshie did not answer" (Mike, 2026-11-28). Give them one now.
chrome.runtime.onInstalled.addListener(async () => {
  for (const tab of await chrome.tabs.query({})) {
    if (!tab.id || !isJaredOrigin(tab.url)) continue;
    chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content-scripts/jared-bridge.js'] }).catch(() => {});
  }
});

async function inject(tabId: number) {
  const [{ result: has }] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: () => typeof (window as any).jaredAct === 'function' });
  if (!has) await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', files: ['jared-capture.js'] });
}

// Puppet play: every frame of the tab, because an app may run inside a frame (a claude.ai artifact does).
async function injectAll(tabId: number) {
  const has = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: 'MAIN', func: () => typeof (window as any).jaredActText === 'function' });
  const missing = has.filter((r) => !r.result).map((r) => r.frameId);
  if (missing.length) await chrome.scripting.executeScript({ target: { tabId, frameIds: missing }, world: 'MAIN', files: ['jared-capture.js'] }).catch(() => {});
}

// Click the control with these words, in one frame: every frame says how well it matches, the closest
// match wins, and an inner frame (where an embedded app runs) wins a tie with the page around it.
async function actText(tabId: number, text: string) {
  await injectAll(tabId);
  const finds = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: 'MAIN', func: (t: string) => (window as any).jaredFindText?.(t) || null, args: [text] });
  const best = finds.filter((r) => r.result).sort((a, b) => b.result.score - a.result.score || (a.frameId === 0 ? 1 : 0) - (b.frameId === 0 ? 1 : 0) || a.result.len - b.result.len)[0];
  if (!best) return { ok: false, found: false, why: `Yeshie found no "${text}" in the real app.` };
  const [run] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [best.frameId] }, world: 'MAIN', func: (t: string) => (window as any).jaredActText(t), args: [text] });
  return { ...(run?.result || { ok: false }), frame: best.frameId };
}

// Arrange (as SOMA Guide does for SOMA Rooms, Mike 2026-11-17 and 2026-11-28): Jared's window on the left
// half of the screen, the real app in a window of its own on the right half. The app is either a tab you
// already granted with "pick", or an https address Jared asks for, which Yeshie opens fresh, so Jared
// never reaches a tab you did not give it.
// Per-tab zoom resets when the tab loads a new page, so it is set again after each load.
const zoomed = new Map<number, number>();
async function keepZoom(tabId: number) {
  const zoom = zoomed.get(tabId);
  if (!zoom) return;
  await chrome.tabs.setZoomSettings(tabId, { mode: 'automatic', scope: 'per-tab' }).catch(() => {});
  if (Math.abs((await chrome.tabs.getZoom(tabId).catch(() => 1)) - zoom) > 0.005) await chrome.tabs.setZoom(tabId, zoom).catch(() => {});
}
chrome.tabs.onUpdated.addListener((id, info) => { if (info.status && zoomed.has(id)) keepZoom(id); });
chrome.tabs.onRemoved.addListener((id) => zoomed.delete(id));

async function arrange(jaredTab: number, msg: any) {
  const n = (v: any, lo: number, hi: number) => { const x = Math.round(Number(v)); return Number.isFinite(x) && x >= lo && x <= hi ? x : null; };
  const a = msg.area || {};
  const al = n(a.al, -20000, 20000), at = n(a.at, -20000, 20000), aw = n(a.aw, 800, 20000), ah = n(a.ah, 400, 20000);
  if (al === null || at === null || aw === null || ah === null) return { ok: false, why: 'Jared did not say where the screen is.' };
  const half = Math.floor(aw / 2);
  const left = { left: al, top: at, width: half, height: ah };
  const right = { left: al + half, top: at, width: aw - half, height: ah };
  const jt = await chrome.tabs.get(jaredTab);
  let tabId: number | undefined;
  if (msg.tabId) {
    if (!granted.get(jaredTab)?.has(msg.tabId)) return { ok: false, why: 'Pick that tab in Yeshie first.' };
    tabId = msg.tabId;
  } else {
    let u: URL | null = null; try { u = new URL(String(msg.url || '')); } catch {}
    const local = u && u.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/.test(u.hostname); // an app you run yourself
    if (!u || (u.protocol !== 'https:' && !local)) return { ok: false, why: 'Jared can only open an https address.' };
    // Straight into a window of its own: opening it as a tab in Jared's window and moving it out left
    // Jared's window showing some other tab (Mike, 2026-11-28: "it lost the Jared window").
    const w = await chrome.windows.create({ url: u.href, type: 'normal', focused: false, ...right }).catch(() => null) || await chrome.windows.create({ url: u.href, type: 'normal', focused: false });
    tabId = w.tabs![0].id!;
  }
  // A tab that shares Jared's window moves out into its own window; one already alone just moves.
  const t = await chrome.tabs.get(tabId);
  let winId = t.windowId;
  // Chrome refuses bounds it thinks are off screen; the app still opens and is driven, just not placed.
  let placed = true;
  const place = async (id: number, b: any) => { await chrome.windows.update(id, { state: 'normal' }).catch(() => {}); await chrome.windows.update(id, b).catch(() => { placed = false; }); };
  if (t.windowId === jt.windowId) {
    const w = await chrome.windows.create({ tabId, type: 'normal', focused: false, ...right }).catch(() => null) || await chrome.windows.create({ tabId, type: 'normal', focused: false });
    winId = w.id!;
  }
  await place(jt.windowId, left);
  await place(winId, right);
  // A copy needs the page as a wide screen draws it: yeshid hides its sidebar in a half-screen window
  // (Mike, 2026-11-29). Zoom this tab out until its page is at least minWidth CSS pixels wide, for this
  // tab only, so the real app still fits beside Jared and other tabs of that site keep their zoom.
  const minWidth = n(msg.minWidth, 320, 4000);
  if (minWidth) {
    const zoom = Math.max(0.33, Math.min(1, Math.floor((right.width / minWidth) * 100) / 100));
    zoomed.set(tabId, zoom);
    await keepZoom(tabId);
  }
  if (!granted.has(jaredTab)) granted.set(jaredTab, new Set());
  granted.get(jaredTab)!.add(tabId);
  // Jared stays the tab you see on the left, and its window comes to the front.
  await chrome.tabs.update(jaredTab, { active: true }).catch(() => {});
  await chrome.windows.update(jt.windowId, { state: 'normal', focused: true }).catch(() => {});
  return { ok: true, tabId, placed };
}

async function capture(tabId: number, prefix = '') {
  await inject(tabId);
  const [{ result }] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: (p: string) => (window as any).jaredCapture({ prefix: p }), args: [prefix] });
  return result;
}

function loaded(tabId: number, ms = 15000) {
  return new Promise<void>((done) => {
    const stop = setTimeout(finish, ms);
    function listen(id: number, info: chrome.tabs.TabChangeInfo) { if (id === tabId && info.status === 'complete') finish(); }
    function finish() { clearTimeout(stop); chrome.tabs.onUpdated.removeListener(listen); done(); }
    chrome.tabs.onUpdated.addListener(listen);
    chrome.tabs.get(tabId).then((t) => { if (t.status === 'complete') setTimeout(finish, 600); }).catch(finish);
  });
}

async function act(tabId: number, key: string, prefix: string) {
  await inject(tabId);
  const before = (await chrome.tabs.get(tabId)).url;
  try {
    const [{ result }] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: (k: string, p: string) => (window as any).jaredAct(k, p), args: [key, prefix] });
    if (result) return result;
  } catch { /* the click loaded a new page, which ended the script: copy the new page below */ }
  await loaded(tabId);
  await new Promise((r) => setTimeout(r, 500));
  const after = (await chrome.tabs.get(tabId)).url;
  return { ok: true, moved: after !== before, capture: await capture(tabId, prefix) };
}

// The mirrored cursor (Mike, 2026-12-03: "Puppet mode should also move the cursor in the puppeted page,
// and that will let us see things like hover and click animations and capture them"). Jared sends page
// positions; the page (jaredPoint in jared-capture.js) scrolls the spot into view, draws a cursor there and
// gives the spot in the window; here the real mouse moves there through chrome.debugger, so the page gets
// trusted events and CSS :hover, hover menus, press and click animations all play. Only tabs granted to
// that Jared tab, and only while it is in Puppet: Jared sends "release" when it leaves, which detaches.
// Chrome shows its "being debugged" bar while attached. If attaching fails, the page's own mouse events
// stand in, which script hover handlers hear but CSS does not.
const attached = new Set<number>();
const scale = new Map<number, number>(); // tab -> factor from page pixels to the debugger's (a zoomed tab)
chrome.tabs.onRemoved.addListener((id) => { attached.delete(id); scale.delete(id); });
chrome.debugger?.onDetach?.addListener((src) => { if (src.tabId) attached.delete(src.tabId); });
async function attach(tabId: number) {
  if (attached.has(tabId)) return;
  try { await chrome.debugger.attach({ tabId }, '1.3'); }
  catch (e: any) { if (!/already attached/i.test(String(e?.message || e))) throw e; }
  attached.add(tabId);
}
const mouse = (tabId: number, type: string, x: number, y: number) => chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
  type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: type === 'mouseMoved' ? 0 : 1
});
const inPage = async (tabId: number, func: (...a: any[]) => any, args: any[] = []) => (await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func, args }))[0]?.result;

// Move the real mouse to (vx, vy) in the window. The first move on a tab checks where it landed and keeps
// the factor, because a zoomed tab (Jared zooms a copied page out to draw it wide) can count differently.
export async function moveTo(tabId: number, vx: number, vy: number) {
  await attach(tabId);
  let f = scale.get(tabId);
  await mouse(tabId, 'mouseMoved', vx * (f ?? 1), vy * (f ?? 1));
  if (f === undefined) {
    const got = await inPage(tabId, () => (window as any).__jaredLastMove || null).catch(() => null);
    f = got && got.x > 4 && Math.abs(got.x - vx) > 2 ? vx / got.x : 1;
    if (!Number.isFinite(f) || f < 0.25 || f > 4) f = 1;
    scale.set(tabId, f);
    if (f !== 1) await mouse(tabId, 'mouseMoved', vx * f, vy * f);
  }
  return f;
}

async function pointer(tabId: number, x: number, y: number) {
  await inject(tabId);
  const spot = await inPage(tabId, (px: number, py: number) => (window as any).jaredPoint(px, py), [x, y]);
  if (!spot?.ok) return spot || { ok: false, why: 'The real page did not answer.' };
  try { await moveTo(tabId, spot.vx, spot.vy); return { ...spot, trusted: true }; }
  catch (e: any) {
    const fb = await inPage(tabId, (px: number, py: number) => (window as any).jaredPoint(px, py, { fallback: true }), [x, y]);
    return { ...fb, trusted: false, why: `Yeshie could not move the real mouse (${e?.message || e}), so the page's own events stand in.` };
  }
}

// A click with the real mouse on a copied part: move there, press, release, then wait for the page to
// settle (or load) and copy it again, as act() does. Falls back to act()'s scripted press.
async function actTrusted(tabId: number, key: string, prefix: string) {
  await inject(tabId);
  const before = (await chrome.tabs.get(tabId)).url;
  const at = await inPage(tabId, (k: string) => (window as any).jaredLocate(k), [key]);
  if (!at?.ok) return at || { ok: false, why: 'That part is not on the real page now.' };
  try {
    const f = await moveTo(tabId, at.vx, at.vy);
    await mouse(tabId, 'mousePressed', at.vx * f, at.vy * f);
    await new Promise((r) => setTimeout(r, 90));
    await mouse(tabId, 'mouseReleased', at.vx * f, at.vy * f);
  } catch { return act(tabId, key, prefix); }
  await new Promise((r) => setTimeout(r, 150));
  let settled = false;
  try { settled = !!(await inPage(tabId, () => (window as any).jaredSettle?.()))?.ok; } catch { /* a new page loaded */ }
  if (!settled) { await loaded(tabId); await new Promise((r) => setTimeout(r, 500)); }
  const after = (await chrome.tabs.get(tabId)).url;
  await inject(tabId);
  await inPage(tabId, () => scrollTo(0, 0)).catch(() => {});
  return { ok: true, trusted: true, moved: after !== before, capture: await capture(tabId, prefix) };
}

// Explore (Mike, 2026-12-04: "a mode called explore where the AI goes to the next level"): Jared clicks
// through the app on its own, and before each try it brings the page back to the start by loading the
// address it was copied from, then replays the clicks to the screen it wants. Only an address on the site
// the tab is already on, so Explore can never send a tab somewhere new.
async function goto(tabId: number, url: string) {
  let u: URL | null = null; try { u = new URL(url); } catch {}
  const now = (await chrome.tabs.get(tabId)).url || '';
  let here: URL | null = null; try { here = new URL(now); } catch {}
  if (!u || !here || u.origin !== here.origin) return { ok: false, why: 'Jared can only send the app tab to an address on the same site.' };
  // Chrome can refuse a navigation it is asked for from outside ("Navigation rejected"), for one while the
  // page is still settling from the last click (Explore's end-to-end test, 2026-12-04). The page itself can
  // always go to its own site, so that is the fallback.
  const same = u.href === now || u.href.split('#')[0] === now.split('#')[0] && u.hash === here.hash;
  try { if (same) await chrome.tabs.reload(tabId); else await chrome.tabs.update(tabId, { url: u.href }); }
  catch {
    await new Promise((r) => setTimeout(r, 400));
    // The page may be gone mid-call because it is already loading; the address is checked below.
    await inPage(tabId, (href: string, again: boolean) => { setTimeout(() => { if (again) location.reload(); else location.assign(href); }, 0); }, [u.href, same]).catch(() => {});
  }
  await new Promise((r) => setTimeout(r, 300));
  await loaded(tabId);
  await keepZoom(tabId);
  await new Promise((r) => setTimeout(r, 400));
  const got = (await chrome.tabs.get(tabId)).url || '';
  if (got.split('#')[0] !== u.href.split('#')[0]) return { ok: false, why: `Yeshie could not take the app back to ${u.href} (it is on ${got}).` };
  return { ok: true, url: got };
}

async function release(tabId: number) {
  if (!attached.has(tabId)) return { ok: true };
  attached.delete(tabId);
  await chrome.debugger.detach({ tabId }).catch(() => {});
  await inPage(tabId, () => document.getElementById('jared-cursor')?.remove()).catch(() => {});
  return { ok: true };
}

// From Jared's page (through jared-bridge.content.ts).
export async function handleJared(msg: any, sender: chrome.runtime.MessageSender) {
  const jaredTab = sender.tab?.id;
  if (!jaredTab || !isJaredOrigin(sender.url)) return { ok: false, why: 'Only Jared can use the Jared bridge.' };
  const may = (tabId: number) => granted.get(jaredTab)?.has(tabId);
  switch (msg.type) {
    case 'hello':
      return { ok: true, version: chrome.runtime.getManifest().version };
    case 'pick': {
      picking.get(jaredTab)?.({ ok: false, why: 'Replaced by a newer request.' });
      const answer = new Promise((done) => picking.set(jaredTab, done));
      await chrome.windows.create({ url: chrome.runtime.getURL(`/jared-pick.html?jared=${jaredTab}`), type: 'popup', width: 460, height: 600, focused: true });
      return answer;
    }
    case 'capture':
      if (!may(msg.tabId)) return { ok: false, why: 'Pick that tab in Yeshie first.' };
      return { ok: true, capture: await capture(msg.tabId, msg.prefix || '') };
    case 'act':
      if (!may(msg.tabId)) return { ok: false, why: 'Pick that tab in Yeshie first.' };
      if (msg.text) return actText(msg.tabId, String(msg.text).slice(0, 200));
      if (msg.trusted) return actTrusted(msg.tabId, String(msg.key || ''), String(msg.prefix || ''));
      return act(msg.tabId, String(msg.key || ''), String(msg.prefix || ''));
    case 'pointer': {
      if (!may(msg.tabId)) return { ok: false, why: 'Pick that tab in Yeshie first.' };
      const x = Number(msg.x), y = Number(msg.y);
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 100000 || y > 100000) return { ok: false, why: 'Jared sent no place on the page.' };
      return pointer(msg.tabId, x, y);
    }
    case 'release':
      if (!may(msg.tabId)) return { ok: false, why: 'Pick that tab in Yeshie first.' };
      return release(msg.tabId);
    case 'goto':
      if (!may(msg.tabId)) return { ok: false, why: 'Pick that tab in Yeshie first.' };
      return goto(msg.tabId, String(msg.url || '').slice(0, 2000));
    case 'arrange':
      return arrange(jaredTab, msg);
    default:
      return { ok: false, why: `Unknown Jared request ${msg.type}` };
  }
}

// From Yeshie's own picker page: the person chose a tab (or closed the picker).
export async function handlePicked(msg: any) {
  const jaredTab = Number(msg.jaredTab);
  const done = picking.get(jaredTab);
  if (!done) return { ok: false };
  picking.delete(jaredTab);
  if (!msg.tabId) { done({ ok: false, why: 'No tab was picked.' }); return { ok: true }; }
  try {
    const cap = await capture(msg.tabId);
    if (!granted.has(jaredTab)) granted.set(jaredTab, new Set());
    granted.get(jaredTab)!.add(msg.tabId);
    done({ ok: true, tabId: msg.tabId, capture: cap });
    chrome.tabs.update(jaredTab, { active: true }).catch(() => {});
  } catch (e: any) {
    done({ ok: false, why: `Yeshie could not read that tab: ${e?.message || e}` });
  }
  return { ok: true };
}
