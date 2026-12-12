// Serves the mock YeshID app, the SDK bundle and the live-verified add-person recipe on one origin.
// Usage: node demo/server.mjs [port]   then open http://localhost:4317/overview
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const RECIPE = '../../../sites/yeshid/tasks/01-user-add.payload.json';

export function startServer(port = 4317) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
      if (url.pathname === '/yeshie-sdk.js') {
        res.writeHead(200, { 'content-type': 'text/javascript' });
        return res.end(readFileSync(here('../dist/yeshie-sdk.js')));
      }
      if (url.pathname === '/recipes/user-add.json') {
        const recipe = JSON.parse(readFileSync(here(RECIPE), 'utf8'));
        recipe._meta.id = 'user-add';
        recipe._meta.title = recipe._meta.title || 'Add a new person';
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(recipe));
      }
      if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(readFileSync(here('./app.html')));
    } catch (e) {
      res.writeHead(500); res.end(String(e));
    }
  });
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] || 4317);
  await startServer(port);
  console.log(`Mock YeshID with the Yeshie SDK: http://localhost:${port}/overview`);
}
