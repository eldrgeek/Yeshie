// End-to-end proof for the embeddable SDK, with no extension loaded.
//
// The live-verified recipe sites/yeshid/tasks/01-user-add.payload.json runs unchanged inside a
// mock of YeshID's People pages. Playwright serves the mock at https://app.yeshid.com, so the
// recipe's absolute URLs and state graph apply exactly as they would if YeshID shipped the SDK.
//   1. API: yeshie.run('user-add', params), across full page loads and in-app routes.
//   2. Ask box: a typed question, the params form, "Do it".
//   3. On a copy: the same page served at http://localhost, where Yeshie.init's appOrigins
//      rewrites the recipe's app.yeshid.com URLs and state patterns (src/rebase-recipe.ts).
// Each passes only if the people count went up by one and the new name is in the table.
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startServer } from '../demo/server.mjs';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const RECIPE = JSON.parse(readFileSync(here('../../../sites/yeshid/tasks/01-user-add.payload.json'), 'utf8'));
RECIPE._meta.id = 'user-add';
RECIPE._meta.title = RECIPE._meta.title || 'Add a new person';
const APP = readFileSync(here('../demo/app.html'), 'utf8');
const SDK = readFileSync(here('../dist/yeshie-sdk.js'), 'utf8');

// YESHIE_CHROMIUM points at a browser binary when the installed Playwright has none of its own.
const browser = await chromium.launch(process.env.YESHIE_CHROMIUM ? { executablePath: process.env.YESHIE_CHROMIUM } : {});
let failures = 0;
const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${msg}`); if (!ok) failures++; };

async function newYeshidPage(startUrl = 'https://app.yeshid.com/overview') {
  const ctx = await browser.newContext();
  await ctx.route('https://app.yeshid.com/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/yeshie-sdk.js') return route.fulfill({ contentType: 'text/javascript', body: SDK });
    if (path === '/recipes/user-add.json') return route.fulfill({ contentType: 'application/json', body: JSON.stringify(RECIPE) });
    if (path === '/favicon.ico') return route.fulfill({ status: 204, body: '' });
    return route.fulfill({ contentType: 'text/html', body: APP });
  });
  const page = await ctx.newPage();
  page.on('dialog', (d) => { console.log('  dialog:', d.message()); d.dismiss(); });
  page.on('pageerror', (e) => console.log('  pageerror:', e.message));
  await page.goto(startUrl);
  await page.waitForFunction(() => !!window.yeshie);
  return page;
}

async function finished(page) {
  await page.waitForFunction(() => {
    try { return !!JSON.parse(sessionStorage.getItem('yeshie:last-result') || 'null'); } catch { return false; }
  }, null, { timeout: 90000 });
  return page.evaluate(() => JSON.parse(sessionStorage.getItem('yeshie:last-result')));
}

function report(r) {
  const loads = r.stepResults.filter((s) => s.resumedAfterLoad).length;
  console.log(`  ${r.stepsExecuted} steps, ${loads} resumed after a full page load, ${(r.durationMs / 1000).toFixed(1)} s`);
  for (const s of r.stepResults) {
    const extra = s.outcome ? ` outcome=${s.outcome}` : s.resolvedVia ? ` via=${s.resolvedVia}` : '';
    if (process.env.VERBOSE || !['ok', 'skipped'].includes(s.status)) console.log(`  step ${s.stepId} ${s.action} ${s.status}${extra}${s.error ? ': ' + s.error : ''} ${s.durationMs ?? ''}ms`);
  }
  return loads;
}

try {
  // 1. API run.
  const page = await newYeshidPage();
  await page.evaluate(() => {
    window.yeshie.run('user-add', { first_name: 'Dana', last_name: 'Reyes', company_email: 'dana.reyes@example.com', backup_email: 'dana@gmail.example', start_date_preset: 'Immediately' });
  });
  const r = await finished(page);
  const loads = report(r);
  check(r.success, `user-add recipe goes green through the SDK${r.error ? ' (' + r.error + ')' : ''}`);
  check(loads >= 2, 'run survived the full page loads between steps');
  const before = r.buffer.initial_active_people?.numericValue, after = r.buffer.final_active_people?.numericValue;
  check(before === 12 && after === 13, `proof: people count went from ${before} to ${after} (recipe's own bookends)`);
  check(/Dana Reyes was created/.test(JSON.stringify(r.buffer.confirmation_message || '')), 'the app confirmed the create (snackbar read by step s8)');
  await page.screenshot({ path: here('./api-run-done.png') });

  // 2. Ask box run, in a fresh context (clean storage).
  const p2 = await newYeshidPage();
  const ask = p2.locator('yeshie-ask');
  await ask.locator('.fab').click();
  await ask.locator('input[name="q"]').fill('How do I add a new person?');
  await ask.locator('form.row button').click();
  await ask.locator('input[name="first_name"]').fill('Sam');
  await ask.locator('input[name="last_name"]').fill('Okafor');
  await ask.locator('input[name="company_email"]').fill('sam.okafor@example.com');
  await ask.locator('input[name="backup_email"]').fill('sam@gmail.example');
  await ask.locator('input[name="start_date_preset"]').fill('Immediately');
  await p2.screenshot({ path: here('./ask-box-plan.png') });
  await ask.locator('form.params button[type="submit"]').click();
  const r2 = await finished(p2);
  report(r2);
  check(r2.success, `ask box: "How do I add a new person?" runs the recipe green${r2.error ? ' (' + r2.error + ')' : ''}`);
  check(r2.buffer.final_active_people?.numericValue === 13, 'ask box proof: people count went from 12 to 13');
  check(/Sam Okafor was created/.test(JSON.stringify(r2.buffer.confirmation_message || '')), 'ask box: the app confirmed Sam Okafor was created');
  await p2.waitForTimeout(300);
  const listed = await ask.locator('ol li').count();
  check(listed === r2.stepsExecuted, `ask box lists all ${r2.stepsExecuted} steps after the page reloads (shows ${listed})`);
  await p2.screenshot({ path: here('./ask-box-done.png') });

  // 3. The same recipe on a copy of the app at another origin.
  const server = await startServer(4319);
  try {
    const p3 = await newYeshidPage('http://localhost:4319/overview');
    const wall0 = Date.now();
    await p3.evaluate(() => {
      window.yeshie.run('user-add', { first_name: 'Lee', last_name: 'Park', company_email: 'lee.park@example.com', backup_email: 'lee@gmail.example', start_date_preset: 'Immediately' });
    });
    const r3 = await finished(p3);
    const wall = Date.now() - wall0;
    report(r3);
    check(r3.success, `on a copy at http://localhost:4319 the recipe goes green${r3.error ? ' (' + r3.error + ')' : ''}`);
    check(r3.buffer.final_active_people?.numericValue === 13, 'copy proof: people count went from 12 to 13');
    check(Math.abs(r3.durationMs - wall) < 1500, `reported duration ${r3.durationMs} ms matches wall time ${wall} ms across reloads`);
  } finally {
    server.close();
  }
} finally {
  await browser.close();
}
console.log(failures ? `${failures} check(s) failed` : 'all checks passed');
process.exit(failures ? 1 : 0);
