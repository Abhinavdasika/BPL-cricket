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

const SECURITY_HEADERS = {
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains; preload',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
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

// roomId -> { hostDeviceId, locked, state, claims: { [teamId]: { deviceId, name } }, activeMatches: { [fixId]: { deviceId, name } }, clients: Map<ws, meta> }
const rooms = new Map();
function getRoom(roomId) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, { hostDeviceId: null, locked: false, state: null, claims: {}, activeMatches: {}, clients: new Map() });
  }
  return rooms.get(roomId);
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8'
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
    res.writeHead(204, SECURITY_HEADERS);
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

  // Serve ONLY allowlisted frontend assets (never expose server.mjs / package.json / data/)
  const cleanPath = pathname === '/' ? '/index.html' : pathname;
  if (!ALLOWED_STATIC.has(cleanPath)) {
    res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }
  const fullPath = path.join(PUBLIC_DIR, cleanPath);
  if (!fs.existsSync(fullPath)) {
    res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('File not found');
  }
  const ext = path.extname(fullPath).toLowerCase();
  res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': MIME[ext] || 'application/octet-stream' });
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
    locked: room.locked,
    peers: room.clients.size,
    claims: room.claims,
    activeMatches: room.activeMatches,
    state: room.state
  }));
  broadcast({ type: 'PEERS', peers: room.clients.size, claims: room.claims, locked: room.locked, activeMatches: room.activeMatches, hostDeviceId: room.hostDeviceId });

  ws.on('message', (buf) => {
    let msg;
    try { msg = JSON.parse(buf.toString()); } catch { return; }

    // 1. CLAIM_TEAM — Permanently locked once claimed OR once auction starts!
    if (msg.type === 'CLAIM_TEAM' && msg.payload?.teamId) {
      const teamId = String(msg.payload.teamId);
      const alreadyOwns = Object.keys(room.claims).find((tid) => room.claims[tid]?.deviceId === deviceId);
      if (alreadyOwns) {
        ws.send(JSON.stringify({ type: 'ERROR_MSG', message: `Your team is permanently locked for this season!` }));
        return;
      }
      if (room.locked && room.claims[teamId]) {
        ws.send(JSON.stringify({ type: 'ERROR_MSG', message: `Team already claimed by ${room.claims[teamId].name}` }));
        return;
      }
      const currentOwner = room.claims[teamId];
      if (currentOwner && currentOwner.deviceId !== deviceId) {
        ws.send(JSON.stringify({ type: 'ERROR_MSG', message: `Team already claimed by ${currentOwner.name}` }));
        return;
      }
      room.claims[teamId] = { deviceId, name: msg.payload.name || name };
      broadcast({ type: 'CLAIMS_UPDATE', claims: room.claims, locked: room.locked });
      return;
    }

    // 2. BID — Strictly verified against claimed team ownership
    if (msg.type === 'BID' && msg.payload?.teamId) {
      const teamId = String(msg.payload.teamId);
      const owner = room.claims[teamId];
      if (!owner || owner.deviceId !== deviceId) {
        logCheat(deviceId, name, roomId, `Attempted unauthorized bid for ${teamId}`);
        ws.send(JSON.stringify({ type: 'ERROR_MSG', message: 'You can only bid for your own locked team!' }));
        return;
      }
      broadcast({ type: 'REMOTE_BID', senderId: connId, teamId });
      return;
    }

    // 3. MATCH_LOCK / MATCH_UNLOCK — Prevent duplicate simultaneous plays of the same fixture
    if (msg.type === 'MATCH_LOCK' && msg.payload?.fixtureId) {
      const fid = String(msg.payload.fixtureId);
      if (room.activeMatches[fid] && room.activeMatches[fid].deviceId !== deviceId) {
        ws.send(JSON.stringify({ type: 'ERROR_MSG', message: `Match already in progress by ${room.activeMatches[fid].name}` }));
        return;
      }
      room.activeMatches[fid] = { deviceId, name };
      broadcast({ type: 'MATCH_LOCKS', activeMatches: room.activeMatches });
      return;
    }
    if (msg.type === 'MATCH_UNLOCK' && msg.payload?.fixtureId) {
      const fid = String(msg.payload.fixtureId);
      if (room.activeMatches[fid]?.deviceId === deviceId || deviceId === room.hostDeviceId) {
        delete room.activeMatches[fid];
        broadcast({ type: 'MATCH_LOCKS', activeMatches: room.activeMatches });
      }
      return;
    }

    // 4. HOST_RESET — Only Host can reset the room & unlock team claims
    if (msg.type === 'HOST_RESET') {
      if (deviceId !== room.hostDeviceId) {
        ws.send(JSON.stringify({ type: 'ERROR_MSG', message: 'Only the Host can reset the online league!' }));
        return;
      }
      room.locked = false;
      room.claims = {};
      room.activeMatches = {};
      room.state = null;
      broadcast({ type: 'ROOM_RESET' });
      return;
    }

    // 5. SYNC_STATE — Host-authoritative during setup & auction; validated during league
    if (msg.type === 'SYNC_STATE' && msg.payload) {
      const isHost = deviceId === room.hostDeviceId;
      const incomingScreen = msg.payload.screen;
      const currentScreen = room.state?.screen || 'setup';

      // During setup or auction, ONLY Host may push authoritative room state
      if ((currentScreen === 'setup' || currentScreen === 'auction' || incomingScreen === 'setup' || incomingScreen === 'auction') && !isHost) {
        return;
      }

      // Lock teams automatically the moment Host starts the auction!
      if (isHost && incomingScreen === 'auction' && !room.locked) {
        room.locked = true;
      }

      // Anti-cheat purse sanity check
      if (Array.isArray(msg.payload.teams)) {
        const maxAllowed = (msg.payload.config?.purseCr || 120) + 50;
        const bad = msg.payload.teams.find((t) => typeof t.purse === 'number' && (t.purse < -0.1 || t.purse > maxAllowed));
        if (bad) {
          logCheat(deviceId, name, roomId, `Suspicious purse value (${bad.purse} Cr) for ${bad.name}`);
          return;
        }
      }

      room.state = msg.payload;
      broadcast({ type: 'STATE_UPDATE', senderId: connId, locked: room.locked, state: room.state }, ws);
    }
  });

  ws.on('close', () => {
    room.clients.delete(ws);
    // Release any match locks held by disconnected player
    let lockChanged = false;
    for (const fid of Object.keys(room.activeMatches)) {
      if (room.activeMatches[fid].deviceId === deviceId) {
        delete room.activeMatches[fid];
        lockChanged = true;
      }
    }
    if (db.players[deviceId]) {
      db.players[deviceId].online = false;
      db.players[deviceId].lastSeen = new Date().toISOString();
      saveDB();
    }
    broadcast({ type: 'PEERS', peers: room.clients.size, claims: room.claims, locked: room.locked, activeMatches: room.activeMatches, hostDeviceId: room.hostDeviceId });
    if (lockChanged) broadcast({ type: 'MATCH_LOCKS', activeMatches: room.activeMatches });
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`BPL Server live on http://localhost:${PORT} (serving ${PUBLIC_DIR})`);
  console.log(`Developer Admin Console: http://localhost:${PORT}/admin.html (PIN: ${ADMIN_SECRET})`);
});
