// Reference frontend server: app.js, a config.js that tells it where the backend is, and index.html for every other path
// so a deep link loads the app.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const port = Number(process.env.WEB_PORT ?? 5173);
const api = `http://127.0.0.1:${process.env.API_PORT ?? 8000}`;
const file = name => readFileSync(new URL(`./public/${name}`, import.meta.url));

createServer((req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (path === '/config.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript' });
    res.end(`window.API_BASE = ${JSON.stringify(api)};`);
  } else if (path === '/app.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript' });
    res.end(file('app.js'));
  } else {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(file('index.html'));
  }
}).listen(port, '127.0.0.1', () => console.log(`frontend on http://127.0.0.1:${port}`));
