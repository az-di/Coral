// Supabase's API gateway serves PostgREST under /rest/v1, and supabase-js always calls that path.
// Bare PostgREST doesn't, so this strips the prefix and forwards: the app sees the same URLs it sees
// on Supabase. Usage: node proxy.mjs <listen port> <postgrest port>
import { createServer, request } from "node:http";

const [listen, upstream] = process.argv.slice(2).map(Number);
const PREFIX = "/rest/v1";

createServer((req, res) => {
  if (!req.url.startsWith(PREFIX)) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "Invalid path specified in request URL" }));
    return;
  }
  const headers = { ...req.headers, host: `localhost:${upstream}` };
  const up = request({ host: "localhost", port: upstream, path: req.url.slice(PREFIX.length) || "/", method: req.method, headers }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
  });
  up.on("error", (err) => { res.writeHead(502); res.end(String(err)); });
  req.pipe(up);
}).listen(listen, () => console.log(`proxy :${listen} → postgrest :${upstream}`));
