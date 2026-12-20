const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS_PER_ROOM = 4;
const SCORES_FILE = path.join(__dirname, 'scores.json');

const app = express();
app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '16kb' }));

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  }
});

// =====================================================================
// BẢNG XẾP HẠNG (LƯU TRONG RAM + FILE scores.json)
// =====================================================================
function loadScores() {
  try {
    if (fs.existsSync(SCORES_FILE)) {
      const raw = JSON.parse(fs.readFileSync(SCORES_FILE, 'utf8'));
      if (Array.isArray(raw)) return raw;
    }
  } catch (err) {
    console.warn('Không đọc được scores.json:', err.message);
  }
  return [];
}

let scores = loadScores();

function saveScores() {
  try {
    fs.writeFileSync(SCORES_FILE, JSON.stringify(scores, null, 2), 'utf8');
  } catch (err) {
    console.warn('Không ghi được scores.json:', err.message);
  }
}

function cleanText(val, maxLen, fallback) {
  const s = String(val ?? '').replace(/[<>]/g, '').trim().slice(0, maxLen);
  return s || fallback;
}

function clampInt(val, min, max, fallback = min) {
  const n = Math.floor(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

// =====================================================================
// PHÒNG CHƠI CHUNG TỐI ĐA 4 NGƯỜI (WEBSOCKET / SOCKET.IO)
// =====================================================================
// rooms: Map<roomCode, Map<socketId, { id, name, slot, updatedAt }>>
const rooms = new Map();

function getRoomList(roomCode) {
  const r = rooms.get(roomCode);
  if (!r) return [];
  return Array.from(r.values())
    .sort((a, b) => a.slot - b.slot)
    .map(p => ({ id: p.id, name: p.name, slot: p.slot }));
}

function pickFreeSlot(roomMap) {
  const used = new Set(Array.from(roomMap.values()).map(p => p.slot));
  for (let s = 1; s <= MAX_PLAYERS_PER_ROOM; s++) {
    if (!used.has(s)) return s;
  }
  return MAX_PLAYERS_PER_ROOM;
}

function leaveCurrentRoom(socket) {
  const code = socket.data.room;
  if (!code) return;
  const r = rooms.get(code);
  if (r) {
    r.delete(socket.id);
    if (r.size === 0) {
      rooms.delete(code);
    } else {
      socket.to(code).emit('partner_left', { id: socket.id, name: socket.data.name || 'Lượm' });
      io.to(code).emit('room_state', {
        room: code,
        maxPlayers: MAX_PLAYERS_PER_ROOM,
        players: getRoomList(code)
      });
    }
  }
  socket.leave(code);
  socket.data.room = null;
}

// =====================================================================
// HTTP API ENDPOINTS
// =====================================================================
app.get('/', (req, res) => {
  res.json({
    ok: true,
    game: 'Chú Bé Lượm 2D Server',
    version: '1.2.0 (4P + Spectator)',
    maxPlayersPerRoom: MAX_PLAYERS_PER_ROOM,
    playersOnline: io.engine.clientsCount,
    activeRooms: rooms.size,
    totalScores: scores.length,
    endpoints: {
      health: '/health',
      scores: '/api/scores'
    }
  });
});

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    version: '1.2.0',
    maxPlayersPerRoom: MAX_PLAYERS_PER_ROOM,
    uptimeSec: Math.floor(process.uptime()),
    playersOnline: io.engine.clientsCount,
    activeRooms: rooms.size
  });
});

app.get('/api/scores', (req, res) => {
  const limit = clampInt(req.query.limit, 1, 50, 20);
  res.json(scores.slice(0, limit));
});

app.post('/api/scores', (req, res) => {
  const name = cleanText(req.body?.name, 20, 'Lượm');
  const score = clampInt(req.body?.score, 1, 50000000, 0);
  const stage = clampInt(req.body?.stage, 1, 1000, 1);
  const lv = clampInt(req.body?.lv, 1, 50, 1);

  if (score <= 0) {
    return res.status(400).json({ ok: false, error: 'Điểm không hợp lệ' });
  }

  const entry = { name, score, stage, lv, ts: Date.now() };
  scores.push(entry);
  scores.sort((a, b) => b.score - a.score);
  scores = scores.slice(0, 50);
  saveScores();

  io.emit('scores_updated', scores.slice(0, 10));
  res.json({ ok: true, entry, top: scores.slice(0, 10) });
});

// =====================================================================
// SOCKET.IO EVENTS
// =====================================================================
io.on('connection', (socket) => {
  socket.data.room = null;
  socket.data.name = 'Lượm';
  socket.data.slot = 1;

  socket.on('join_room', (payload = {}) => {
    const code = cleanText(payload.room, 8, '1234').toUpperCase();
    const name = cleanText(payload.name, 20, 'Lượm');

    if (socket.data.room && socket.data.room !== code) {
      leaveCurrentRoom(socket);
    }

    if (!rooms.has(code)) rooms.set(code, new Map());
    const r = rooms.get(code);

    if (!r.has(socket.id) && r.size >= MAX_PLAYERS_PER_ROOM) {
      socket.emit('room_full', {
        room: code,
        message: `Phòng đã đủ ${MAX_PLAYERS_PER_ROOM} người chơi!`
      });
      return;
    }

    const slot = r.has(socket.id) ? r.get(socket.id).slot : pickFreeSlot(r);
    socket.data.room = code;
    socket.data.name = name;
    socket.data.slot = slot;
    r.set(socket.id, { id: socket.id, name, slot, updatedAt: Date.now() });
    socket.join(code);

    io.to(code).emit('room_state', {
      room: code,
      maxPlayers: MAX_PLAYERS_PER_ROOM,
      players: getRoomList(code)
    });
  });

  socket.on('leave_room', () => {
    leaveCurrentRoom(socket);
  });

  socket.on('player_state', (state = {}) => {
    const code = socket.data.room;
    if (!code) return;
    socket.to(code).emit('partner_state', {
      id: socket.id,
      name: socket.data.name,
      slot: socket.data.slot,
      y: Number(state.y) || 0,
      vy: Number(state.vy) || 0,
      score: clampInt(state.score, 0, 50000000, 0),
      stage: clampInt(state.stage, 1, 1000, 1),
      lv: clampInt(state.lv, 1, 50, 1),
      hp: clampInt(state.hp, 0, 25, 5),
      maxHp: clampInt(state.maxHp, 1, 25, 5),
      fanSwing: Number(state.fanSwing) || 0,
      dead: Boolean(state.dead),
      ts: Date.now()
    });
  });

  socket.on('player_action', (action = {}) => {
    const code = socket.data.room;
    if (!code) return;
    socket.to(code).emit('partner_action', {
      id: socket.id,
      name: socket.data.name,
      slot: socket.data.slot,
      type: cleanText(action.type, 16, 'shoot'),
      ts: Date.now()
    });
  });

  socket.on('disconnect', () => {
    leaveCurrentRoom(socket);
  });
});

server.listen(PORT, () => {
  console.log(`Chú Bé Lượm 2D Server (4P) đang chạy tại cổng ${PORT}`);
});
