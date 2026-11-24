/* ============================================================
   局域网双人枪战服务器：静态网页 + WebSocket房间 + 权威战斗
   大厅系统：无需房间码，在线玩家互见，可邀请或申请加入
   ============================================================ */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { randomUUID } = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { Match } = require('./game-core');

const root = path.resolve(__dirname);
const PORT = Number(process.env.PORT) || 8765;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
};

// ---------- 静态网页：只提供项目目录内的游戏文件 ----------
const server = http.createServer((req, res) => {
  let urlPath;
  try { urlPath = decodeURIComponent((req.url || '/').split('?')[0]); }
  catch { res.statusCode = 400; res.end('Bad request'); return; }
  if (urlPath === '/') urlPath = '/index.html';
  const filePath = path.resolve(root, '.' + urlPath);
  if (!filePath.startsWith(root + path.sep)) { res.statusCode = 403; res.end('Forbidden'); return; }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) { res.statusCode = 404; res.end('Not found'); return; }
    res.setHeader('Content-Type', MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-cache');
    fs.createReadStream(filePath).pipe(res);
  });
});

// ---------- 房间：短代码对应一场比赛，每个WebSocket占用一个玩家位置 ----------
const rooms = new Map();
const wss = new WebSocketServer({ server, maxPayload: 2048 });

function send(ws, data) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
}
function cleanRoomCode(value) {
  return typeof value === 'string' ? value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12) : '';
}
function cleanName(value) {
  const name = typeof value === 'string' ? value.replace(/[<>\x00-\x1f]/g, '').trim().slice(0, 10) : '';
  return name || '玩家';
}
function broadcast(room, data) {
  const message = JSON.stringify(data);
  for (const ws of room.sockets.keys()) if (ws.readyState === WebSocket.OPEN) ws.send(message);
}
function snapshot(room) {
  if (room.match.players.length) broadcast(room, { type: 'snapshot', ...room.match.snapshot() });
}
function lanAddress() {
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const item of addresses || []) {
      if (item.family === 'IPv4' && !item.internal && !item.address.startsWith('169.254.') && !item.address.startsWith('192.168.254.') && item.address !== '192.168.29.1') return item.address;
    }
  }
  return null;
}
function lanOrigin() {
  const ip = lanAddress();
  return ip ? `http://${ip}:${PORT}` : null;
}

// ---------- 大厅广播：把在线玩家与房间列表推给所有连接，2秒兜底刷新 ----------
function findClient(id) {
  for (const ws of wss.clients) if (ws.playerId === id && ws.readyState === WebSocket.OPEN) return ws;
  return null;
}
function lobbyStatus(ws) {
  const room = ws.room;
  if (!room) return 'lobby';
  const phase = room.match.phase;
  if (phase === 'countdown' || phase === 'playing') return 'playing';
  return room.match.players.length >= 2 ? 'readyup' : 'waiting';
}
function broadcastLobby() {
  const players = [];
  const roomList = [];
  for (const ws of wss.clients) {
    if (ws.readyState !== WebSocket.OPEN) continue;
    players.push({ id: ws.playerId, name: ws.lobbyName, status: lobbyStatus(ws) });
  }
  for (const room of rooms.values()) {
    const host = findClient(room.hostId);
    roomList.push({
      code: room.code, hostId: room.hostId, hostName: host ? host.lobbyName : '玩家',
      count: room.match.players.length, phase: room.match.phase,
    });
  }
  const message = JSON.stringify({ type: 'lobby', players, rooms: roomList });
  for (const ws of wss.clients) if (ws.readyState === WebSocket.OPEN) ws.send(message);
}

// ---------- 安置玩家：入座房间并广播，房间满员给明确错误 ----------
function seat(ws, room) {
  if (room.match.players.length >= 2) { send(ws, { type: 'error', message: '这个房间已经有两名玩家' }); return false; }
  const p = room.match.addPlayer(ws.playerId, ws.lobbyName);
  if (!p) { send(ws, { type: 'error', message: '这个房间已经有两名玩家' }); return false; }
  ws.room = room;
  ws.lastSeq = 0;
  room.sockets.set(ws, ws.playerId);
  send(ws, { type: 'joined', id: ws.playerId, room: room.code, lanOrigin: lanOrigin() });
  snapshot(room);
  broadcastLobby();
  return true;
}
// ---------- 离开房间：对战中断线视为认输；空房自动删除 ----------
function leaveRoom(ws) {
  const room = ws.room;
  if (!room) return;
  room.sockets.delete(ws);
  const leaving = room.match.getPlayer(ws.playerId);
  const other = room.match.players.find(p => p.id !== ws.playerId);
  if (other && ['playing', 'countdown'].includes(room.match.phase)) room.match.finish(other.id, 'disconnect');
  room.match.players = room.match.players.filter(p => p !== leaving);
  if (other) other.ready = false;
  ws.room = null;
  if (!room.sockets.size) rooms.delete(room.code);
  else snapshot(room);
}
// ---------- 房主创建房间：生成短码，房主永远坐1号位 ----------
function genRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  while (true) {
    let code = '';
    for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
    if (!rooms.has(code)) return code;
  }
}

wss.on('connection', ws => {
  ws.isAlive = true;
  ws.room = null;
  ws.playerId = randomUUID();
  ws.lobbyName = '玩家';
  ws.lastSeq = 0;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); }
    catch { return; }
    if (!msg || typeof msg.type !== 'string') return;

    // ---------- 大厅身份：注册昵称，服务端据此生成在线列表 ----------
    if (msg.type === 'presence') {
      ws.lobbyName = cleanName(msg.name);
      send(ws, { type: 'presence_ok', id: ws.playerId });
      broadcastLobby();
      return;
    }
    // ---------- 建房：房主注册新房间并直接入座 ----------
    if (msg.type === 'host_room') {
      if (ws.room) return;
      const room = { code: genRoomCode(), match: new Match(), sockets: new Map(), hostId: ws.playerId };
      rooms.set(room.code, room);
      seat(ws, room);
      return;
    }
    // ---------- 加入：只能进入已存在的房间（房间码链接兜底用） ----------
    if (msg.type === 'join' && !ws.room) {
      const code = cleanRoomCode(msg.room);
      const room = rooms.get(code);
      if (!room) { send(ws, { type: 'error', message: '房间不存在或已解散' }); return; }
      seat(ws, room);
      return;
    }
    // ---------- 邀请：房主向大厅中的玩家发出邀请 ----------
    if (msg.type === 'invite') {
      const room = ws.room;
      if (!room || room.match.players.length >= 2) return;
      const target = findClient(msg.targetId);
      if (target && !target.room) send(target, { type: 'invite', fromId: ws.playerId, fromName: ws.lobbyName, room: room.code });
      return;
    }
    // ---------- 接受邀请：进入邀请人所在房间 ----------
    if (msg.type === 'invite_accept') {
      if (ws.room) return;
      const host = findClient(msg.fromId);
      if (host && host.room) seat(ws, host.room);
      else send(ws, { type: 'error', message: '对方已经不在房间里了' });
      return;
    }
    // ---------- 申请加入：向等待中的房主发送申请 ----------
    if (msg.type === 'request_join') {
      if (ws.room) return;
      const host = findClient(msg.hostId);
      if (host && host.room && host.room.match.players.length < 2 && lobbyStatus(host) === 'waiting') {
        send(host, { type: 'join_request', fromId: ws.playerId, fromName: ws.lobbyName });
      } else {
        send(ws, { type: 'error', message: '对方房间已满或正在对战' });
      }
      return;
    }
    // ---------- 处理申请：只有房主可以接受或拒绝 ----------
    if (msg.type === 'request_accept' || msg.type === 'request_decline') {
      const room = ws.room;
      if (!room || room.hostId !== ws.playerId) return;
      const requester = findClient(msg.fromId);
      if (!requester || requester.room) return;
      if (msg.type === 'request_accept' && room.match.players.length < 2) seat(requester, room);
      else send(requester, { type: 'declined', message: '房主拒绝了你' });
      return;
    }
    const room = ws.room;
    if (!room) return;

    // ---------- 输入只含操作，不接受客户端提交位置、血量或伤害；序号过期则丢弃。
    if (msg.type === 'input' && room.match.phase === 'playing') {
      const seq = Number(msg.seq);
      const angle = Number(msg.angle);
      if (!Number.isSafeInteger(seq) || seq <= ws.lastSeq || !Number.isFinite(angle)) return;
      ws.lastSeq = seq;
      room.match.setInput(ws.playerId, {
        up: msg.up === true, down: msg.down === true, left: msg.left === true, right: msg.right === true,
        sprint: msg.sprint === true, fire: msg.fire === true, reload: msg.reload === true, angle,
      });
    } else if (msg.type === 'ready' || msg.type === 'rematch') {
      // 准备：开局前与结算后共用，双方都就绪即开新局。
      room.match.setReady(ws.playerId);
      snapshot(room);
    } else if (msg.type === 'leave_room') {
      leaveRoom(ws);
      send(ws, { type: 'left_room' });
      broadcastLobby();
    }
  });

  // 断线离开房间并刷新在线列表。
  ws.on('close', () => {
    leaveRoom(ws);
    broadcastLobby();
  });
  ws.on('error', () => {});
});

// ---------- 固定步长模拟：精确30Hz判定并逐帧广播，不受Windows定时器误差影响 ----------
const STEP = 1 / 30;
let accumulator = 0;
let lastTick = Date.now();
setInterval(() => {
  const now = Date.now();
  accumulator += Math.min(.1, (now - lastTick) / 1000);
  lastTick = now;
  let changed = false;
  while (accumulator >= STEP) {
    accumulator -= STEP;
    for (const room of rooms.values()) {
      room.match.update(STEP);
      snapshot(room);
    }
  }
}, 10);

// ---------- 大厅列表兜底刷新：防止广播消息在弱网下丢失 ----------
setInterval(broadcastLobby, 2000);

// 清理网络中断却没有正常关闭的连接。
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

// ---------- 启动：监听所有网卡，并打印可发给好友的局域网地址 ----------
server.listen(PORT, '0.0.0.0', () => {
  console.log(`本机入口: http://127.0.0.1:${PORT}`);
  const ip = lanAddress();
  if (ip) console.log(`局域网入口: http://${ip}:${PORT}`);
  console.log('联机大厅已就绪：同一局域网玩家无需房间码即可互相看到。');
});
