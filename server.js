import http from 'node:http';
import { URL } from 'node:url';

const SPG_GATEWAY_URL = process.env.SPG_GATEWAY_URL;
const SPG_RUN_TOKEN = process.env.SPG_RUN_TOKEN;
const DATABASE_ID = process.env.DATABASE_ID;
const PORT = Number(process.env.PORT || 8080);

if (!SPG_GATEWAY_URL || !SPG_RUN_TOKEN || !DATABASE_ID) {
  console.error('SPG_GATEWAY_URL, SPG_RUN_TOKEN and DATABASE_ID must be set');
  process.exit(1);
}

const MCP_URL = SPG_GATEWAY_URL.replace(/\/+$/, '') + '/mcp';
const BASE_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
  Authorization: `Bearer ${SPG_RUN_TOKEN}`,
};

function parseSSE(body) {
  for (const line of body.split(/\r?\n/)) {
    if (line.startsWith('data:')) {
      const payload = line.slice(5).trim();
      if (payload) {
        try {
          return JSON.parse(payload);
        } catch {
          return { raw: payload };
        }
      }
    }
  }
  try {
    return JSON.parse(body);
  } catch {
    return { raw: body };
  }
}

async function mcpRequest(sessionId, payload) {
  const headers = { ...BASE_HEADERS };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  const res = await fetch(MCP_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`MCP HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return {
    json: parseSSE(text),
    sessionId: res.headers.get('mcp-session-id') || sessionId,
  };
}

async function withMcpSession(fn) {
  const init = await mcpRequest(null, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'team-pulse', version: '1.0.0' },
    },
  });
  const sid = init.sessionId;
  await mcpRequest(sid, { jsonrpc: '2.0', method: 'notifications/initialized' });
  try {
    return await fn(sid);
  } finally {
    // best-effort session close; ignore failures
    fetch(MCP_URL, {
      method: 'DELETE',
      headers: { ...BASE_HEADERS, 'Mcp-Session-Id': sid },
    }).catch(() => {});
  }
}

async function spgToolCall(tool, args) {
  return withMcpSession(async (sid) => {
    const { json } = await mcpRequest(sid, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: tool, arguments: args },
    });
    if (json.error) throw new Error(`MCP error: ${JSON.stringify(json.error)}`);
    const content = json?.result?.content;
    if (Array.isArray(content) && content[0]?.text) {
      try {
        return JSON.parse(content[0].text);
      } catch {
        return { raw: content[0].text };
      }
    }
    return json?.result;
  });
}

function queryFeedback() {
  return spgToolCall('query_database', {
    database_id: DATABASE_ID,
    sql: 'select id, title, votes, to_char(created_at, \'YYYY-MM-DD HH24:MI\') as created_fmt from feedback order by votes desc, id',
  });
}

function insertFeedback(title) {
  return spgToolCall('execute_sql', {
    database_id: DATABASE_ID,
    sql: `insert into feedback (title) values (${quoteLiteral(title)}) returning id, title, votes`,
  });
}

function upvoteFeedback(id) {
  return spgToolCall('execute_sql', {
    database_id: DATABASE_ID,
    sql: `update feedback set votes = votes + 1 where id = ${Number(id)} returning id, title, votes`,
  });
}

function quoteLiteral(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderPage(rows) {
  const items = rows
    .map(
      (r) => `
      <li class="card">
        <button class="upvote" data-id="${r.id}" title="Upvote">▲ ${r.votes}</button>
        <div class="body">
          <div class="title">${esc(r.title)}</div>
          <div class="meta">#${r.id} · ${esc(r.created_fmt)}</div>
        </div>
      </li>`
    )
    .join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Team Pulse — Feedback Board</title>
<style>
  :root { --bg:#0f172a; --card:#1e293b; --accent:#38bdf8; --text:#e2e8f0; --muted:#94a3b8; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif; background:var(--bg); color:var(--text); }
  main { max-width:640px; margin:0 auto; padding:32px 16px 64px; }
  h1 { font-size:1.6rem; }
  h1 span { color:var(--accent); }
  form { display:flex; gap:8px; margin:20px 0 28px; }
  input { flex:1; padding:10px 12px; border-radius:8px; border:1px solid #334155; background:#0b1220; color:var(--text); font-size:1rem; }
  button { cursor:pointer; border:none; border-radius:8px; font-size:1rem; }
  .submit { padding:10px 16px; background:var(--accent); color:#082f49; font-weight:600; }
  ul { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:10px; }
  .card { display:flex; gap:12px; align-items:center; background:var(--card); border:1px solid #334155; border-radius:10px; padding:12px 14px; }
  .upvote { background:#0ea5e922; color:var(--accent); font-weight:700; padding:8px 12px; min-width:56px; }
  .upvote:hover { background:#0ea5e944; }
  .title { font-weight:600; }
  .meta { color:var(--muted); font-size:.8rem; margin-top:2px; }
  .empty { color:var(--muted); }
</style>
</head>
<body>
<main>
  <h1>⚡ Team <span>Pulse</span></h1>
  <p class="empty">What should we build next? Vote it up.</p>
  <form id="f">
    <input id="t" name="title" placeholder="Share an idea…" maxlength="200" required>
    <button class="submit" type="submit">Post</button>
  </form>
  <ul id="list">${items || '<li class="empty">No feedback yet — be the first!</li>'}</ul>
</main>
<script>
  const list = document.getElementById('list');
  document.getElementById('f').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = document.getElementById('t');
    const title = input.value.trim();
    if (!title) return;
    await fetch('/api/feedback', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ title }) });
    location.reload();
  });
  list.addEventListener('click', async (e) => {
    const btn = e.target.closest('.upvote');
    if (!btn) return;
    await fetch('/api/feedback/' + btn.dataset.id + '/upvote', { method:'POST' });
    location.reload();
  });
</script>
</body>
</html>`;
}

function rowsFromResult(result) {
  if (Array.isArray(result?.rows)) {
    return result.rows.map((row) =>
      Object.fromEntries(result.columns.map((c, i) => [c, row[i]]))
    );
  }
  return [];
}

function json(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 1e6) req.destroy();
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('200 OK');
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/feedback') {
      const result = await queryFeedback();
      return json(res, 200, rowsFromResult(result));
    }

    if (req.method === 'POST' && url.pathname === '/api/feedback') {
      const raw = await readBody(req);
      let title = '';
      try {
        title = JSON.parse(raw || '{}').title || '';
      } catch {
        title = new URLSearchParams(raw).get('title') || '';
      }
      title = String(title).trim();
      if (!title) return json(res, 400, { error: 'title is required' });
      await insertFeedback(title);
      return json(res, 201, { ok: true });
    }

    const up = url.pathname.match(/^\/api\/feedback\/(\d+)\/upvote$/);
    if (req.method === 'POST' && up) {
      const result = await upvoteFeedback(up[1]);
      const rows = rowsFromResult(result);
      if (!rows.length) return json(res, 404, { error: 'not found' });
      return json(res, 200, rows[0]);
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const result = await queryFeedback();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderPage(rowsFromResult(result)));
      return;
    }

    json(res, 404, { error: 'not found' });
  } catch (err) {
    console.error('request error:', err);
    json(res, 500, { error: 'internal error' });
  }
});

server.listen(PORT, () => console.log(`team-pulse listening on :${PORT}`));
