import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = fs.existsSync(path.join(__dirname, 'public', 'index.html'))
  ? path.join(__dirname, 'public')
  : __dirname;
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'bpl_admin_db.json');

const PORT = Number(process.env.PORT || 3000);
const ADMIN_SECRET = String(process.env.ADMIN_SECRET || 'BPL-ADMIN-2026');

const ALLOWED_STATIC = new Set(['/index.html', '/admin.html', '/manifest.json', '/icon.svg', '/sw.js']);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

let db = { players: {}, alerts: [] };
try {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(DB_FILE)) {
    const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (parsed && parsed.players) db = parsed;
  }
} catch (_) {}

function saveDB() {
  try { fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2)); } catch (_) {}
}

// roomId -> { hostDeviceId, state, claims: { [teamId]: { deviceId, name } }, clients: Map<ws, meta> }
const rooms = new Map();
function getRoom(roomId) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, { hostDeviceId: null, state: null, claims: {}, clients: new Map() });
  }
  return rooms.get(roomId);
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Secret'
  });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 2_000_000) req.destroy();
    });
    req.on('end', () => {
      try { resolve(JSON.parse(raw || '{}')); } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function forceDisconnectDevice(deviceId, banned, reason) {
  for (const [, room] of rooms) {
    for (const [ws, meta] of room.clients) {
      if (meta.deviceId === deviceId) {
        try {
          ws.send(JSON.stringify({ type: banned ? 'BANNED' : 'KICKED', reason }));
          ws.close(4003, banned ? 'Banned' : 'Kicked');
        } catch (_) {}
      }
    }
  }
}

function logCheat(deviceId, name, roomId, reason) {
  db.alerts.unshift({ ts: new Date().toISOString(), deviceId, name, roomId, reason });
  if (db.alerts.length > 100) db.alerts.pop();
  saveDB();
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Secret'
    });
    return res.end();
  }

  // ---- Developer Admin & Telemetry API (/party/__admin__) ----
  if (pathname === '/party/__admin__') {
    if (req.method === 'POST') {
      const body = await readBody(req);
      const action = String(body.action || '');

      if (action === 'HEARTBEAT' || action === 'INSTALL' || action === 'LEAVE' || action === 'CHEAT_FLAG') {
        const deviceId = String(body.deviceId || '').slice(0, 64);
        if (!deviceId) return sendJson(res, 400, { error: 'missing deviceId' });
        const now = new Date().toISOString();
        const existing = db.players[deviceId];

        if (action === 'CHEAT_FLAG') {
          logCheat(deviceId, String(body.name || existing?.name || 'Unknown'), String(body.roomId || 'OFFLINE'), String(body.reason || 'Suspicious activity'));
          return sendJson(res, 200, { ok: true });
        }

        const rec = existing || {
          deviceId,
          name: String(body.name || 'Player').slice(0, 32),
          installedPWA: false,
          online: true,
          roomId: String(body.roomId || 'OFFLINE'),
          firstSeen: now,
          lastSeen: now,
          sessions: 1,
          banned: false,
          banReason: ''
        };
        if (body.name && body.name !== 'Guest') rec.name = String(body.name).slice(0, 32);
        if (action === 'INSTALL') rec.installedPWA = true;
        if (action === 'HEARTBEAT') {
          if (!rec.online) rec.sessions += 1;
          rec.online = true;
          rec.roomId = String(body.roomId || 'OFFLINE');
        }
        if (action === 'LEAVE') rec.online = false;
        rec.lastSeen = now;
        db.players[deviceId] = rec;
        saveDB();
        return sendJson(res, 200, { ok: true, banned: rec.banned, banReason: rec.banReason || '' });
      }

      const secret = req.headers['x-admin-secret'] || body.secret || '';
      if (secret !== ADMIN_SECRET) return sendJson(res, 401, { error: 'Invalid Developer Admin PIN' });

      if (action === 'BAN' || action === 'UNBAN' || action === 'KICK') {
        const deviceId = String(body.deviceId || '');
        const rec = db.players[deviceId];
        if (!rec) return sendJson(res, 404, { error: 'Player not found' });
        if (action === 'BAN') {
          rec.banned = true;
          rec.online = false;
          rec.banReason = String(body.reason || 'Violated BPL fair-play rules');
          forceDisconnectDevice(deviceId, true, rec.banReason);
        } else if (action === 'UNBAN') {
          rec.banned = false;
          rec.banReason = '';
        } else if (action === 'KICK') {
          rec.online = false;
          forceDisconnectDevice(deviceId, false, 'Removed from room by BPL Developer');
        }
        saveDB();
        return sendJson(res, 200, { ok: true, player: rec });
      }
      return sendJson(res, 400, { error: 'Unknown action' });
    }

    if (req.method === 'GET') {
      const secret = req.headers['x-admin-secret'] || url.searchParams.get('secret') || '';
      if (secret !== ADMIN_SECRET) return sendJson(res, 401, { error: 'Invalid Developer Admin PIN' });
      const cutoff = Date.now() - 5 * 60 * 1000;
      const list = Object.values(db.players).map((p) => ({
        ...p,
        online: p.online && !p.banned && new Date(p.lastSeen).getTime() >= cutoff
      })).sort((a, b) => new Date(b.lastSeen).getTime() - new Date(a.lastSeen).getTime());

      return sendJson(res, 200, {
        totalPlayers: list.length,
        installedCount: list.filter((p) => p.installedPWA).length,
        onlineCount: list.filter((p) => p.online).length,
        bannedCount: list.filter((p) => p.banned).length,
        players: list,
        alerts: db.alerts
      });
    }
  }

  if (pathname === '/health') return sendJson(res, 200, { status: 'ok' });

  // Serve only safe frontend files (never expose server.mjs / package.json / data/)
  const cleanPath = pathname === '/' ? '/index.html' : pathname;
  const safeFile = ALLOWED_STATIC.has(cleanPath) ? cleanPath : '/index.html';
  const fullPath = path.join(PUBLIC_DIR, safeFile);
  if (!fs.existsSync(fullPath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('index.html not found in ' + PUBLIC_DIR);
  }
  const ext = path.extname(fullPath).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  fs.createReadStream(fullPath).pipe(res);
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (!url.pathname.startsWith('/party/')) {
    socket.destroy();
    return;
  }
  const roomId = decodeURIComponent(url.pathname.replace('/party/', '')).toUpperCase() || 'LOBBY';
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req, roomId, url);
  });
});

wss.on('connection', (ws, _req, roomId, url) => {
  const connId = 'C-' + Math.random().toString(36).slice(2, 8);
  const deviceId = url.searchParams.get('deviceId') || connId;
  const name = url.searchParams.get('name') || 'Player';
  const requestedHost = url.searchParams.get('host') === '1';

  const existing = db.players[deviceId];
  if (existing && existing.banned) {
    ws.send(JSON.stringify({ type: 'BANNED', reason: existing.banReason || 'You are banned from BPL.' }));
    ws.close(4003, 'Banned');
    return;
  }

  const now = new Date().toISOString();
  db.players[deviceId] = {
    ...(existing || { deviceId, installedPWA: false, firstSeen: now, sessions: 0, banned: false, banReason: '' }),
    name,
    online: true,
    roomId,
    lastSeen: now,
    sessions: (existing?.sessions || 0) + 1
  };
  saveDB();

  const room = getRoom(roomId);
  if (!room.hostDeviceId && requestedHost) room.hostDeviceId = deviceId;
  if (!room.hostDeviceId && room.clients.size === 0) room.hostDeviceId = deviceId;

  room.clients.set(ws, { connId, deviceId, name });

  const broadcast = (obj, excludeWs = null) => {
    const str = JSON.stringify(obj);
    for (const [client] of room.clients) {
      if (client !== excludeWs && client.readyState === 1) client.send(str);
    }
  };

  ws.send(JSON.stringify({
    type: 'WELCOME',
    roomId,
    connId,
    isHost: room.hostDeviceId === deviceId,
    hostDeviceId: room.hostDeviceId,
    peers: room.clients.size,
    claims: room.claims,
    state: room.state
  }));
  broadcast({ type: 'PEERS', peers: room.clients.size, claims: room.claims, hostDeviceId: room.hostDeviceId });

  ws.on('message', (buf) => {
    let msg;
    try { msg = JSON.parse(buf.toString()); } catch { return; }

    if (msg.type === 'CLAIM_TEAM' && msg.payload?.teamId) {
      const teamId = String(msg.payload.teamId);
      const currentOwner = room.claims[teamId];
      if (currentOwner && currentOwner.deviceId !== deviceId) {
        ws.send(JSON.stringify({ type: 'ERROR_MSG', message: `Team already claimed by ${currentOwner.name}` }));
        return;
      }
      // Release any previous team held by this same device so 1 player = 1 team!
      for (const tid of Object.keys(room.claims)) {
        if (room.claims[tid].deviceId === deviceId) delete room.claims[tid];
      }
      room.claims[teamId] = { deviceId, name: msg.payload.name || name };
      broadcast({ type: 'CLAIMS_UPDATE', claims: room.claims });
      return;
    }

    if (msg.type === 'BID' && msg.payload?.teamId) {
      const teamId = String(msg.payload.teamId);
      const owner = room.claims[teamId];
      // Strict ownership check: a player can ONLY bid for the team they claimed!
      if (!owner || owner.deviceId !== deviceId) {
        logCheat(deviceId, name, roomId, `Attempted unauthorized bid for ${teamId}`);
        ws.send(JSON.stringify({ type: 'ERROR_MSG', message: 'You can only bid for your own claimed team!' }));
        return;
      }
      broadcast({ type: 'REMOTE_BID', senderId: connId, teamId });
      return;
    }

    if (msg.type === 'SYNC_STATE' && msg.payload) {
      if (Array.isArray(msg.payload.teams)) {
        const maxAllowed = (msg.payload.config?.purseCr || 120) + 50;
        const bad = msg.payload.teams.find((t) => typeof t.purse === 'number' && (t.purse < -0.1 || t.purse > maxAllowed));
        if (bad) {
          logCheat(deviceId, name, roomId, `Suspicious purse value (${bad.purse} Cr) for ${bad.name}`);
          return;
        }
      }
      room.state = msg.payload;
      broadcast({ type: 'STATE_UPDATE', senderId: connId, state: room.state }, ws);
    }
  });

  ws.on('close', () => {
    room.clients.delete(ws);
    if (db.players[deviceId]) {
      db.players[deviceId].online = false;
      db.players[deviceId].lastSeen = new Date().toISOString();
      saveDB();
    }
    broadcast({ type: 'PEERS', peers: room.clients.size, claims: room.claims, hostDeviceId: room.hostDeviceId });
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`BPL Server live on http://localhost:${PORT} (serving ${PUBLIC_DIR})`);
  console.log(`Developer Admin Console: http://localhost:${PORT}/admin.html (PIN: ${ADMIN_SECRET})`);
});
