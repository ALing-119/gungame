/* ============================================================
   末世突围 · 联机客户端
   负责：联机大厅（在线玩家/房间列表/邀请申请）、房间准备、战斗渲染
   所有游戏判定来自服务器快照，本地只做平滑插值与画面呈现
   ============================================================ */
(() => {
  'use strict';
  if (window.__pvpLoaded) return;
  window.__pvpLoaded = true;
  const GC = window.GameCore;

  // ---------- DOM 引用 ----------
  const $ = id => document.getElementById(id);
  const canvas = $('game');
  const ctx = canvas.getContext('2d');
  let W = canvas.width, H = canvas.height;
  // 单机模块负责调整画布分辨率，这里同步摄像机和鼠标的逻辑尺寸。
  window.addEventListener('resize', () => { W = window.innerWidth; H = window.innerHeight; });
  const SCREENS = { menu: $('menuScreen'), lobby: $('lobbyScreen'), room: $('roomScreen') };
  const toastsBox = $('toasts');
  const pvpHud = $('pvpHud'), soloHud = $('soloHud');

  // ---------- 联机状态 ----------
  let socket = null;
  let myId = null;
  let myName = localStorage.getItem('px_name') || '';
  let roomCode = null;
  let pendingRoom = null;            // 通过 ?room= 链接进入时自动加入的房间
  let screen = 'menu';               // menu | lobby | room | game
  let world = null;                  // 最新服务器快照
  let worldAt = 0;
  let lastSnapAt = 0;
  let snapInterval = 50;             // 快照平均到达间隔，插值窗口自适应
  let lobbyData = { players: [], rooms: [] };
  let lastRoomUI = 0;

  // ---------- 战斗渲染状态 ----------
  const renderPlayers = new Map();
  const renderZombies = new Map();
  const renderBullets = new Map();
  const renderPickups = new Map();
  const particles = [];              // 命中/爆炸/死亡像素碎片
  const pvpCamera = { x: 0, y: 0 };
  let cameraReady = false;
  let wallPattern = null;

  // ---------- 本地输入状态 ----------
  const keys = new Set();
  const mouse = { x: W / 2, y: H / 2 };
  let firing = false;
  let reloadQueued = false;
  let inputSeq = 0;
  let inputTimer = 0;
  let pauseOpen = false;           // 只打开本地菜单，不暂停服务器比赛

  // ---------- 屏幕切换：menu/lobby/room/game 四个状态 ----------
  function showScreen(name) {
    if (name !== 'game' && pauseOpen) {
      pauseOpen = false;
      clearLocalInput();
      if (window.closePvpPause) window.closePvpPause();
    }
    // 离开战斗画面时释放第一人称鼠标锁定并隐藏 3D 画布
    if (name !== 'game') {
      if (window.fpsExitLock) window.fpsExitLock();
      if (window.FPS3D) FPS3D.setActive(false);
    }
    screen = name;
    for (const key of Object.keys(SCREENS)) SCREENS[key].classList.toggle('gone', key !== name);
    pvpHud.classList.toggle('gone', name !== 'game');
    soloHud.classList.toggle('gone', name === 'game');
  }

  // ---------- 顶部提示：邀请与申请的气泡，带接受/拒绝按钮 ----------
  function toast(text, actions, opts = {}) {
    for (const old of toastsBox.children) if (old.dataset.text === text) old.remove();
    const el = document.createElement('div');
    el.className = 'toast' + (opts.info ? ' info' : '');
    el.dataset.text = text;
    const span = document.createElement('span');
    span.textContent = text;
    el.appendChild(span);
    for (const a of actions || []) {
      const btn = document.createElement('button');
      btn.className = 'mini-btn' + (a.primary ? ' primary' : '');
      btn.textContent = a.label;
      btn.onclick = () => { el.remove(); a.onClick && a.onClick(); };
      el.appendChild(btn);
    }
    toastsBox.appendChild(el);
    setTimeout(() => el.remove(), opts.info ? 4000 : 15000);
  }

  // ---------- 网络连接：进入大厅时建立，断开则回主页 ----------
  function sendMsg(m) { if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(m)); }
  function connect(cb) {
    if (socket && socket.readyState === WebSocket.OPEN) { cb && cb(); return; }
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    socket = new WebSocket(`${proto}://${location.host}`);
    socket.onopen = () => { sendMsg({ type: 'presence', name: myName }); cb && cb(); };
    socket.onclose = () => {
      socket = null;
      if (screen !== 'menu' && screen !== 'game') {
        toast('与服务器断开连接，请重新进入大厅', null, { info: true });
        backToMenu();
      } else if (screen === 'game') {
        toast('连接已断开', null, { info: true });
        backToMenu();
      }
    };
    socket.onmessage = e => { try { handleMessage(JSON.parse(e.data)); } catch {} };
  }
  function backToMenu() {
    roomCode = null;
    world = null;
    renderPlayers.clear(); renderZombies.clear(); renderBullets.clear(); renderPickups.clear();
    showScreen('menu');
  }

  // ---------- 服务器消息分发 ----------
  function handleMessage(msg) {
    switch (msg.type) {
      case 'presence_ok':
        myId = msg.id;
        renderLobby();
        break;
      case 'joined':
        myId = msg.id;
        roomCode = msg.room;
        world = null;
        renderPlayers.clear(); renderZombies.clear(); renderBullets.clear(); renderPickups.clear();
        showScreen('room');
        break;
      case 'lobby':
        lobbyData = { players: msg.players || [], rooms: msg.rooms || [] };
        if (screen === 'lobby') renderLobby();
        break;
      case 'snapshot':
        applySnapshot(msg);
        break;
      case 'invite':
        toast(`${msg.fromName} 邀请你加入对战`, [
          { label: '接受', primary: true, onClick: () => sendMsg({ type: 'invite_accept', fromId: msg.fromId }) },
          { label: '拒绝', onClick: () => {} },
        ]);
        break;
      case 'join_request':
        toast(`${msg.fromName} 申请加入你的房间`, [
          { label: '接受', primary: true, onClick: () => sendMsg({ type: 'request_accept', fromId: msg.fromId }) },
          { label: '拒绝', onClick: () => sendMsg({ type: 'request_decline', fromId: msg.fromId }) },
        ]);
        break;
      case 'declined':
        toast('对方拒绝了你', null, { info: true });
        break;
      case 'left_room':
        roomCode = null;
        world = null;
        // 暂停菜单主动回主页后，迟到的离开确认不能再把人拉回大厅。
        if (screen !== 'menu') showScreen('lobby');
        break;
      case 'error':
        toast(msg.message || '操作失败', null, { info: true });
        break;
    }
  }

  // ---------- 快照处理：插值、事件、屏幕流转 ----------
  function applySnapshot(msg) {
    const now = performance.now();
    if (lastSnapAt) {
      const gap = Math.min(300, now - lastSnapAt);
      snapInterval = snapInterval * 0.7 + gap * 0.3;
    }
    lastSnapAt = now;
    world = msg;
    worldAt = now;
    syncEntities(renderPlayers, world.players);
    syncEntities(renderZombies, world.zombies);
    syncBulletSnapshots(world.bullets);
    syncEntities(renderPickups, world.pickups);
    for (const effect of world.events) handleEvent(effect);
    updateHud();

    // 房间准备界面的状态流转：开始对战进入战斗，结算回房间
    if (screen === 'room' && world.phase === 'playing') enterGame();
    else if (screen === 'game' && ['waiting', 'readyup', 'over'].includes(world.phase)) exitGame();
    if (screen === 'room' && now - lastRoomUI > 200) { lastRoomUI = now; updateRoomUI(); }
  }
  function enterGame() {
    showScreen('game');
    cameraReady = false;
    particles.length = 0;
  }
  function exitGame() {
    showScreen('room');
    updateRoomUI();
  }

  // ---------- 快照插值：角色/丧尸/道具平滑移动，不修改服务器数值 ----------
  function syncEntities(map, list) {
    const seen = new Set();
    for (const data of list) {
      seen.add(data.id);
      const old = map.get(data.id);
      map.set(data.id, { ...data,
        fromX: old ? old.x : data.x, fromY: old ? old.y : data.y,
        x: old ? old.x : data.x, y: old ? old.y : data.y,
        targetX: data.x, targetY: data.y });
    }
    for (const id of map.keys()) if (!seen.has(id)) map.delete(id);
  }
  // ---------- 子弹本地推进：按速度逐帧移动，偏差过大时才回服务器位置 ----------
  function syncBulletSnapshots(list) {
    const seen = new Set();
    for (const data of list) {
      seen.add(data.id);
      const old = renderBullets.get(data.id);
      if (!old) { renderBullets.set(data.id, { ...data }); continue; }
      const speed = Math.hypot(data.vx, data.vy);
      const drift = Math.hypot(data.x - old.x, data.y - old.y);
      if (drift > Math.max(30, speed * 0.05)) { old.x = data.x; old.y = data.y; }
      old.vx = data.vx; old.vy = data.vy;
      old.color = data.color; old.size = data.size; old.weapon = data.weapon;
    }
    for (const id of renderBullets.keys()) if (!seen.has(id)) renderBullets.delete(id);
  }
  function interpolate(map, now) {
    // 插值窗口随网络抖动自适应：网络越不稳缓冲越长，画面越平滑
    const window = Math.max(55, Math.min(150, snapInterval * 1.6 + 25));
    const t = Math.min(1, (now - worldAt) / window);
    for (const e of map.values()) {
      e.x = e.fromX + (e.targetX - e.fromX) * t;
      e.y = e.fromY + (e.targetY - e.fromY) * t;
    }
  }

  // ---------- 像素粒子：命中/爆炸/死亡反馈 ----------
  function handleEvent(e) {
    if (e.type === 'hit') burst(e.x, e.y, e.color || '#ffcf4d', 6, 150);
    else if (e.type === 'explosion') burst(e.x, e.y, '#ffa657', 20, 280);
    else if (e.type === 'death') burst(e.x, e.y, '#f85149', 14, 230);
  }
  function burst(x, y, color, n, speed) {
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const v = speed * (0.3 + Math.random() * 0.7);
      particles.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, life: 0.35 + Math.random() * 0.2, max: 0.55, color });
    }
    if (particles.length > 300) particles.splice(0, particles.length - 300);
  }

  // ---------- 大厅渲染：在线玩家与房间列表，事件用委托统一处理 ----------
  function renderLobby() {
    const nameInput = $('nameInput');
    if (nameInput.value !== myName) nameInput.value = myName;
    const pl = $('playerList');
    pl.innerHTML = '';
    $('lobbyCount').textContent = lobbyData.players.length + ' 人';
    if (!lobbyData.players.length) { pl.innerHTML = '<div class="empty-tip">暂无其他玩家在线</div>'; }
    const STATUS = { lobby: '大厅中', waiting: '房间等待', readyup: '已满员', playing: '对战中' };
    for (const p of lobbyData.players) {
      const row = document.createElement('div');
      row.className = 'row';
      row.appendChild(avatarCanvas(p.id === myId ? GC.PLAYER_PALETTE : GC.PLAYER_PALETTE));
      const grow = document.createElement('div');
      grow.className = 'grow';
      grow.innerHTML = `<div class="name">${p.id === myId ? p.name + '（你）' : p.name}</div>`;
      row.appendChild(grow);
      const badge = document.createElement('span');
      badge.className = 'badge ' + (STATUS[p.status] === '对战中' ? 'playing' : STATUS[p.status] === '已满员' ? 'readyup' : STATUS[p.status] === '房间等待' ? 'waiting' : 'lobby');
      badge.textContent = STATUS[p.status] || p.status;
      row.appendChild(badge);
      if (p.id !== myId && p.status === 'waiting') {
        const btn = document.createElement('button');
        btn.className = 'mini-btn primary';
        btn.textContent = '申请加入';
        btn.dataset.action = 'request';
        btn.dataset.id = p.id;
        row.appendChild(btn);
      }
      pl.appendChild(row);
    }
    const rl = $('roomLists');
    rl.innerHTML = '';
    const openRooms = lobbyData.rooms.filter(r => r.count < 2);
    $('roomCount').textContent = openRooms.length + ' 间';
    if (!lobbyData.rooms.length) { rl.innerHTML = '<div class="empty-tip">还没有房间，点击“创建房间”开一把</div>'; }
    for (const r of lobbyData.rooms) {
      const row = document.createElement('div');
      row.className = 'row';
      const grow = document.createElement('div');
      grow.className = 'grow';
      const full = r.count >= 2 || ['countdown', 'playing'].includes(r.phase);
      grow.innerHTML = `<div class="name">房间 ${r.code}</div><div class="hint">房主 ${r.hostName} · ${r.count}/2 人</div>`;
      row.appendChild(grow);
      const badge = document.createElement('span');
      badge.className = 'badge ' + (full ? 'playing' : 'waiting');
      badge.textContent = full ? '不可加入' : '等待中';
      row.appendChild(badge);
      if (!full && r.hostId !== myId) {
        const btn = document.createElement('button');
        btn.className = 'mini-btn primary';
        btn.textContent = '申请加入';
        btn.dataset.action = 'request';
        btn.dataset.id = r.hostId;
        row.appendChild(btn);
      }
      rl.appendChild(row);
    }
  }
  // 12x12 像素头像，CSS放大后保持锐利
  function avatarCanvas(palette) {
    const c = document.createElement('canvas');
    c.className = 'avatar';
    c.width = 12; c.height = 12;
    GC.drawSprite(c.getContext('2d'), 'player', 6, 6, 12, palette || GC.PLAYER_PALETTE, false);
    return c;
  }

  // ---------- 房间准备界面：双方槽位、倒计时与结算 ----------
  function updateRoomUI() {
    if (!world) return;
    const host = world.players[0];
    const guest = world.players[1];
    const me = world.players.find(p => p.id === myId);
    const grid = $('slotGrid');
    grid.innerHTML = '';
    grid.appendChild(buildSlot(host, '房主'));
    const vs = document.createElement('div');
    vs.className = 'vs';
    vs.textContent = 'VS';
    grid.appendChild(vs);
    grid.appendChild(buildSlot(guest, '挑战者'));

    // 房间码与分享链接：大厅互见之外的兜底方式
    const link = location.origin;
    $('roomLink').textContent = `${link}/?room=${roomCode || ''}`;
    $('roomLink').style.display = ['waiting', 'readyup', 'over'].includes(world.phase) ? '' : 'none';

    // 倒计时 / 结算 / 准备按钮
    const countdownEl = $('countdownText');
    const resultEl = $('resultText');
    const readyBtn = $('btnReady');
    countdownEl.classList.toggle('gone', world.phase !== 'countdown');
    resultEl.classList.toggle('gone', world.phase !== 'over');
    // 两人入座就显示准备按钮；状态尚未刷新时也允许点击进入准备流程。
    const canReady = me && world.players.length === 2 && ['waiting', 'readyup', 'over'].includes(world.phase);
    readyBtn.classList.toggle('gone', !me || ['countdown', 'playing'].includes(world.phase));
    readyBtn.disabled = !canReady;
    if (world.phase === 'countdown') countdownEl.textContent = Math.ceil(world.countdown);
    if (world.phase === 'over') {
      const win = world.winnerId && myId && world.winnerId === myId;
      const draw = !world.winnerId;
      resultEl.className = 'result-title ' + (draw ? 'draw' : win ? 'win' : 'lose');
      const reason = { ko: '对手被击倒', hp: '超时血量更高', kills: '超时击杀更多', disconnect: '对手离开' }[world.endReason] || '';
      resultEl.textContent = draw ? '平 局' : win ? '胜 利' : '战 败';
      $('roomSub').textContent = draw ? '势均力敌' : win ? `你赢了 · ${reason}` : `${reason}，再来一把？`;
    } else {
      $('roomSub').textContent = world.phase === 'waiting' && world.players.length < 2 ? '把链接发给好友，或在联机大厅等待申请' : '双方都点准备后自动开战';
    }
    if (world.players.length < 2) readyBtn.textContent = '等 待 玩 家 加 入';
    else if (me) readyBtn.textContent = world.phase === 'over' ? (me.ready ? '已就绪，等待对方…' : '再 来 一 局') : (me.ready ? '取消准备' : '准 备 战 斗');
  }
  function buildSlot(p, role) {
    const div = document.createElement('div');
    div.className = 'slot panel' + (p && p.ready ? ' ready' : '');
    if (p) div.appendChild(avatarCanvas(p.index === 0 ? GC.PLAYER_PALETTE : GC.ENEMY_PALETTE));
    else {
      const empty = document.createElement('div');
      empty.style.cssText = 'width:72px;height:72px;border:3px dashed #2a3142;display:flex;align-items:center;justify-content:center;color:#59637a;font-size:24px';
      empty.textContent = '?';
      div.appendChild(empty);
    }
    const nameEl = document.createElement('div');
    nameEl.className = 'slot-name';
    nameEl.textContent = p ? `${role} · ${p.name}${p.id === myId ? '（你）' : ''}` : `${role} · 等待玩家加入`;
    div.appendChild(nameEl);
    const stateEl = document.createElement('div');
    stateEl.className = 'state';
    stateEl.textContent = p ? (p.ready ? '已准备' : '未准备') : '空位';
    div.appendChild(stateEl);
    return div;
  }

  // ---------- 战斗渲染主循环：由单机 loop 调度，接管期间跳过单机模拟 ----------
  window.pvpFrame = function (dt, now) {
    if (screen !== 'lobby' && screen !== 'room' && screen !== 'game') return false;

    // 输入发送：30Hz，只发操作不发位置
    inputTimer += dt;
    if (screen === 'game' && !pauseOpen && world && world.phase === 'playing' && inputTimer >= 1 / 30) {
      inputTimer = 0;
      const fps = window.getViewMode && window.getViewMode() === 'fps';
      const angle = aimAngle();
      const msg = {
        type: 'input', seq: ++inputSeq,
        up: keys.has('KeyW'), down: keys.has('KeyS'), left: keys.has('KeyA'), right: keys.has('KeyD'),
        sprint: keys.has('ShiftLeft') || keys.has('ShiftRight'),
        fire: firing, reload: reloadQueued, angle,
      };
      // 第一人称：把 WASD 换算成“相对视角”的世界方向，服务器照常移动
      if (fps) {
        const f = (keys.has('KeyW') ? 1 : 0) - (keys.has('KeyS') ? 1 : 0);
        const s = (keys.has('KeyD') ? 1 : 0) - (keys.has('KeyA') ? 1 : 0);
        msg.mx = Math.cos(angle) * f - Math.sin(angle) * s;
        msg.my = Math.sin(angle) * f + Math.cos(angle) * s;
      }
      sendMsg(msg);
      reloadQueued = false;
    }

    if (screen === 'game' && world) renderGame(dt, now);
    return true;
  };

  // ---------- 战斗画面：插值 + 摄像机 + 像素精灵 ----------
  function renderGame(dt, now) {
    interpolate(renderPlayers, now);
    interpolate(renderZombies, now);
    interpolate(renderPickups, now);
    for (const b of renderBullets.values()) { b.x += b.vx * dt; b.y += b.vy * dt; }
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.x += p.vx * dt; p.y += p.vy * dt;
      p.vx *= 0.9; p.vy *= 0.9;
      p.life -= dt;
      if (p.life <= 0) particles.splice(i, 1);
    }

    const me = renderPlayers.get(myId);
    if (me) {
      const tx = Math.max(0, Math.min(Math.max(0, GC.WORLD.w - W), me.x - W / 2));
      const ty = Math.max(0, Math.min(Math.max(0, GC.WORLD.h - H), me.y - H / 2));
      if (!cameraReady) { pvpCamera.x = tx; pvpCamera.y = ty; cameraReady = true; }
      pvpCamera.x += (tx - pvpCamera.x) * Math.min(1, dt * 12);
      pvpCamera.y += (ty - pvpCamera.y) * Math.min(1, dt * 12);
    }

    // 根据视角模式选择渲染方式
    const viewMode = window.getViewMode ? window.getViewMode() : 'topdown';
    if (viewMode === 'fps' && me) {
      renderGameFPS(me, dt);
    } else {
      if (window.FPS3D) FPS3D.setActive(false);
      renderGameTopdown();
    }
  }

  // ============ 联机俯视角渲染 ============
  function renderGameTopdown() {
    ctx.fillStyle = '#141821';
    ctx.fillRect(0, 0, W, H);
    // 网格地板
    ctx.strokeStyle = 'rgba(255,255,255,0.045)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    const grid = 60;
    for (let x = -pvpCamera.x % grid; x < W; x += grid) { ctx.moveTo(x, 0); ctx.lineTo(x, H); }
    for (let y = -pvpCamera.y % grid; y < H; y += grid) { ctx.moveTo(0, y); ctx.lineTo(W, y); }
    ctx.stroke();

    ctx.save();
    ctx.translate(-Math.round(pvpCamera.x), -Math.round(pvpCamera.y));
    if (!wallPattern) wallPattern = GC.makeWallPattern(ctx);
    for (const w of GC.WALLS) {
      ctx.fillStyle = wallPattern;
      ctx.fillRect(w.x, w.y, w.w, w.h);
      ctx.strokeStyle = '#484f58';
      ctx.lineWidth = 2;
      ctx.strokeRect(w.x + 0.5, w.y + 0.5, w.w - 1, w.h - 1);
    }
    // 道具
    for (const p of renderPickups.values()) {
      const bob = Math.sin(p.bob) * 3;
      ctx.fillStyle = p.color;
      ctx.globalAlpha = 0.15;
      ctx.fillRect(p.x - p.r - 8, p.y + bob - p.r - 8, (p.r + 8) * 2, (p.r + 8) * 2);
      ctx.globalAlpha = 1;
      GC.drawSprite(ctx, 'chip', p.x, p.y + bob, p.r * 2.6, { o: '#0b0e14', c: p.color, C: '#1a1f2b' });
      ctx.fillStyle = '#fff'; ctx.font = 'bold 13px "Courier New",monospace'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(p.label, p.x, p.y + bob + 1);
    }
    // 像素碎片粒子
    for (const p of particles) {
      ctx.globalAlpha = Math.max(0, p.life / p.max);
      ctx.fillStyle = p.color;
      ctx.fillRect(p.x - 2, p.y - 2, 4, 4);
    }
    ctx.globalAlpha = 1;
    // 丧尸
    for (const z of renderZombies.values()) {
      ctx.fillStyle = 'rgba(0,0,0,0.35)';
      ctx.beginPath(); ctx.ellipse(z.x, z.y + 6, z.r, z.r * 0.35, 0, 0, Math.PI * 2); ctx.fill();
      const bob = Math.sin(z.wobble || 0) * 2;
      GC.drawSprite(ctx, 'zombie', z.x, z.y + bob, z.r * 2.5,
        { o: '#0b0e14', z: z.color, w: '#234018', r: '#ff5c5c' }, false);
      if (z.hp < z.hpMax) {
        const bw = z.r * 2;
        ctx.fillStyle = 'rgba(0,0,0,0.6)';
        ctx.fillRect(z.x - bw / 2, z.y - z.r - 10, bw, 4);
        ctx.fillStyle = '#f85149';
        ctx.fillRect(z.x - bw / 2, z.y - z.r - 10, bw * Math.max(0, z.hp / z.hpMax), 4);
      }
    }
    // 子弹（方形像素弹）
    for (const b of renderBullets.values()) {
      ctx.fillStyle = b.color;
      ctx.fillRect(b.x - b.size, b.y - b.size, b.size * 2, b.size * 2);
      ctx.globalAlpha = 0.35;
      ctx.fillRect(b.x - b.size - 2, b.y - b.size - 2, b.size * 2 + 4, b.size * 2 + 4);
      ctx.globalAlpha = 1;
    }
    // 玩家
    for (const p of renderPlayers.values()) {
      const isMe = p.id === myId;
      const pal = p.index === 0 ? GC.PLAYER_PALETTE : GC.ENEMY_PALETTE;
      ctx.fillStyle = 'rgba(0,0,0,0.35)';
      ctx.beginPath(); ctx.ellipse(p.x, p.y + 8, 16, 6, 0, 0, Math.PI * 2); ctx.fill();
      const bob = Math.sin((worldAt + p.id.length) / 120) * 1.2;
      GC.drawSprite(ctx, 'player', p.x, p.y + bob, p.r * 2.4, pal, Math.cos(p.angle) < 0);
      // 枪管
      ctx.save();
      ctx.translate(p.x, p.y + bob);
      ctx.rotate(p.angle);
      ctx.fillStyle = '#c9d1d9'; ctx.fillRect(14, -3, 22, 6);
      ctx.fillStyle = '#484f58'; ctx.fillRect(14, -5, 6, 10);
      ctx.restore();
      // 名字与身份描边
      if (isMe) {
        ctx.strokeStyle = 'rgba(157,255,60,0.55)';
        ctx.lineWidth = 2;
        ctx.strokeRect(p.x - 20, p.y - 20, 40, 40);
      }
      ctx.fillStyle = isMe ? '#9dff3c' : '#ff7b72';
      ctx.font = 'bold 12px "Courier New",monospace';
      ctx.textAlign = 'center';
      ctx.fillText(p.name, p.x, p.y - 26);
    }
    ctx.restore();

    // 准星
    ctx.strokeStyle = 'rgba(255,255,255,0.7)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(mouse.x - 10, mouse.y); ctx.lineTo(mouse.x - 3, mouse.y);
    ctx.moveTo(mouse.x + 3, mouse.y); ctx.lineTo(mouse.x + 10, mouse.y);
    ctx.moveTo(mouse.x, mouse.y - 10); ctx.lineTo(mouse.x, mouse.y - 3);
    ctx.moveTo(mouse.x, mouse.y + 3); ctx.lineTo(mouse.x, mouse.y + 10);
    ctx.stroke();
  }

  // ============ 联机第一人称渲染：真实透视 3D（与单机共用 FPS3D） ============
  // 业务说明：把服务器同步的丧尸、对手、道具、子弹交给 FPS3D 渲染成
  // 真正的第一人称画面，再叠加准星、枪模型与敌人血条。
  let fpsWalkT = 0;
  let fpsMuzzleT = 0;
  let lastAmmoInMag = -1;

  function renderGameFPS(me, dt) {
    const F = window.FPS3D;
    if (!F || !F.available) { renderGameTopdown(); return; }
    F.setActive(true);

    const moving = keys.has('KeyW') || keys.has('KeyA') || keys.has('KeyS') || keys.has('KeyD');
    fpsWalkT += moving ? dt * 10 : 0;

    // 弹匣数量下降说明刚开了一枪，用它触发枪口火光
    if (me.ammoInMag !== lastAmmoInMag) {
      if (lastAmmoInMag >= 0 && me.ammoInMag < lastAmmoInMag) fpsMuzzleT = 0.06;
      lastAmmoInMag = me.ammoInMag;
    }
    if (fpsMuzzleT > 0) fpsMuzzleT = Math.max(0, fpsMuzzleT - dt);

    const zombies = [];
    for (const z of renderZombies.values()) {
      if (z.hp !== undefined && z.hp <= 0) continue;
      zombies.push({ x: z.x, y: z.y, r: z.r, color: z.color, hp: z.hp, hpMax: z.hpMax });
    }
    const picks = [];
    for (const p of renderPickups.values()) {
      picks.push({ x: p.x, y: p.y, r: p.r, color: p.color, label: p.label, bob: p.bob });
    }
    const bullets = [];
    for (const b of renderBullets.values()) {
      bullets.push({ x: b.x, y: b.y, vx: b.vx, vy: b.vy, color: b.color, size: b.size });
    }
    const foes = [];
    for (const p of renderPlayers.values()) {
      if (p.id === myId || p.hp <= 0) continue;
      foes.push({
        x: p.x, y: p.y, r: p.r, hp: p.hp, hpMax: p.hpMax,
        barColor: '#ff7b72', name: p.name, enemy: true, height: (p.r || 16) * 3.4,
      });
    }

    // 第一人称开一枪就给视角一个后坐，手感和单机一致
    if (lastAmmoInMag >= 0 && me.ammoInMag < lastAmmoInMag) FPS3D.addRecoil(me.weapon === 'cannon' ? 0.07 : 0.012);

    F.render({
      x: me.x, y: me.y, yaw: aimAngle(), dt,
      walkT: fpsWalkT, moving,
      zombies, players: foes, pickups: picks, bullets,
      muzzle: fpsMuzzleT,
    });

    F.drawOverlay(ctx, W, H, {
      weapon: me.weapon,
      walkT: fpsWalkT,
      moving,
      muzzle: fpsMuzzleT,
      hitFlash: 0,
      hpEntities: zombies.concat(foes),
      showHint: !pauseOpen && !F.isLocked(),
    });
  }

  // ---------- 材料倒计时：分别显示三种原始材料的剩余秒数 ----------
  function formatMaterialTimes(times) {
    if (!times) return '';
    const names = { shotgun: '分裂弹', cannon: '大炮', laser: '激光' };
    return Object.keys(names).filter(type => times[type] > 0)
      .map(type => `${names[type]} ${times[type].toFixed(1)}s`).join(' · ');
  }

  // ---------- HUD 数值刷新：血条、弹药、计时与战绩 ----------
  function updateHud() {
    if (!world) return;
    const me = world.players.find(p => p.id === myId);
    const foe = world.players.find(p => p.id !== myId);
    if (me) {
      $('pvpSelfName').textContent = me.name + '（你）';
      $('pvpSelfHp').textContent = `${me.hp} HP`;
      $('pvpSelfFill').style.width = Math.max(0, me.hp / me.hpMax * 100) + '%';
      $('pvpSelfWeapon').textContent = GC.WEAPONS[me.weapon] ? GC.WEAPONS[me.weapon].display : '步枪';
      $('pvpSelfMaterials').textContent = formatMaterialTimes(me.weaponLeft);
      $('pvpSelfKills').textContent = `杀怪 ${me.kills} · 击败 ${me.playerKills}`;
      $('pvpAmmo').textContent = me.ammoInMag;
      $('pvpReserve').textContent = ` / ${me.reserve}`;
      $('pvpReload').classList.toggle('on', me.reloadCd > 0);
    }
    if (foe) {
      $('pvpEnemyName').textContent = foe.name;
      $('pvpEnemyHp').textContent = `${foe.hp} HP`;
      $('pvpEnemyFill').style.width = Math.max(0, foe.hp / foe.hpMax * 100) + '%';
      $('pvpEnemyWeapon').textContent = GC.WEAPONS[foe.weapon] ? GC.WEAPONS[foe.weapon].display : '步枪';
      $('pvpEnemyKills').textContent = `杀怪 ${foe.kills} · 击败 ${foe.playerKills}`;
    }
    const t = Math.max(0, Math.ceil(world.timeLeft));
    $('pvpTime').textContent = `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
    $('pvpWave').textContent = 'WAVE ' + world.wave;
  }

  // ---------- 瞄准角度：第一人称用视角朝向，上帝视角用鼠标世界坐标 ----------
  function aimAngle() {
    const me = renderPlayers.get(myId);
    if (!me) return 0;
    if (window.getViewMode && window.getViewMode() === 'fps' && window.FPS3D && FPS3D.isLocked()) {
      return FPS3D.getYaw();
    }
    return Math.atan2(mouse.y + pvpCamera.y - me.y, mouse.x + pvpCamera.x - me.x);
  }

  // ---------- 联机战术菜单：打开时立刻发空输入，画面和回合计时继续 ----------
  function clearLocalInput() {
    keys.clear();
    firing = false;
    reloadQueued = false;
  }
  function setPause(open) {
    if (screen !== 'game' || pauseOpen === open) return;
    pauseOpen = open;
    clearLocalInput();
    inputTimer = 0;
    if (open) {
      if (world && world.phase === 'playing') {
        sendMsg({ type:'input', seq:++inputSeq,
          up:false, down:false, left:false, right:false,
          sprint:false, fire:false, reload:false, angle:aimAngle() });
      }
      // 打开菜单时释放鼠标锁定，避免视角继续乱转
      if (window.fpsExitLock) window.fpsExitLock();
      if (window.openPvpPause) window.openPvpPause();
    } else {
      if (window.closePvpPause) window.closePvpPause();
      canvas.focus({ preventScroll:true });
      // 继续战斗时重新锁定鼠标，回到常规第一人称操作
      if (window.getViewMode && window.getViewMode() === 'fps' && window.fpsRequestLock) window.fpsRequestLock();
    }
  }
  window.pvpEscape = () => {
    if (screen !== 'game') return false;
    setPause(!pauseOpen);
    return true;
  };
  window.pvpResume = () => setPause(false);
  window.pvpExitToMenu = () => {
    if (screen !== 'game') return;
    if (window.fpsExitLock) window.fpsExitLock();
    clearLocalInput();
    sendMsg({ type: 'leave_room' });
    backToMenu();
  };

  // ---------- 供单机页面使用的联机状态接口 ----------
  // 指针锁定丢失时，联机战斗需要打开本地战术菜单（比赛本身继续）。
  window.pvpHandlePointerUnlock = () => {
    if (screen !== 'game') return false;
    if (!pauseOpen) setPause(true);
    return true;
  };
  window.pvpInGame = () => screen === 'game' && !pauseOpen;
  // 进入第一人称时以当前瞄准方向作为初始视角
  window.fpsSeedProvider = () => (screen === 'game' ? aimAngle() : null);

  // ---------- 键鼠监听：只记录操作，发送在主循环节流 ----------
  canvas.addEventListener('mousemove', e => {
    const rect = canvas.getBoundingClientRect();
    mouse.x = (e.clientX - rect.left) * (W / rect.width);
    mouse.y = (e.clientY - rect.top) * (H / rect.height);
  });
  canvas.addEventListener('mousedown', e => { if (e.button === 0 && screen === 'game' && !pauseOpen) firing = true; });
  window.addEventListener('mouseup', () => { firing = false; });
  canvas.addEventListener('contextmenu', e => e.preventDefault());
  window.addEventListener('keydown', e => {
    if (e.target && e.target.tagName === 'INPUT') return;
    if (e.code === 'KeyF' && !e.repeat) toggleFullscreen();
    // V键切换视角（联机也支持）
    if (screen === 'game' && !pauseOpen && e.code === 'KeyV' && !e.repeat) {
      window.toggleViewMode && window.toggleViewMode();
      e.preventDefault();
    }
    if (screen === 'game' && !pauseOpen && ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ShiftLeft', 'ShiftRight'].includes(e.code)) keys.add(e.code);
    if (screen === 'game' && !pauseOpen && e.code === 'KeyR' && !e.repeat) reloadQueued = true;
  });
  window.addEventListener('keyup', e => keys.delete(e.code));
  window.addEventListener('blur', clearLocalInput);

  // ---------- 全屏切换：F 键或主页按钮 ----------
  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else document.documentElement.requestFullscreen().catch(() => {});
  }

  // ---------- 大厅与房间按钮 ----------
  // 主页全屏按钮与 F 键共用同一个浏览器全屏开关。
  $('btnFullscreen').onclick = toggleFullscreen;
  $('btnLobby').onclick = () => {
    connect(() => {
      showScreen('lobby');
      renderLobby();
      if (pendingRoom) { sendMsg({ type: 'join', room: pendingRoom }); pendingRoom = null; }
    });
  };
  $('btnBackMenu').onclick = () => {
    if (roomCode) sendMsg({ type: 'leave_room' });
    backToMenu();
  };
  $('btnHostRoom').onclick = () => {
    if (!myName) { toast('请先输入昵称', null, { info: true }); return; }
    connect(() => sendMsg({ type: 'host_room' }));
  };
  $('btnReady').onclick = () => sendMsg({ type: 'ready' });
  $('btnLeaveRoom').onclick = () => {
    sendMsg({ type: 'leave_room' });
    roomCode = null;
    world = null;
    showScreen('lobby');
    renderLobby();
  };
  // 大厅列表点击委托：申请加入按钮
  $('lobbyScreen').addEventListener('click', e => {
    const btn = e.target.closest('[data-action="request"]');
    if (!btn) return;
    sendMsg({ type: 'request_join', hostId: btn.dataset.id });
    toast('已发送申请，等待对方同意', null, { info: true });
  });
  // 昵称修改：本地保存并重新注册
  $('nameInput').addEventListener('input', e => {
    myName = e.target.value.replace(/[<>\x00-\x1f]/g, '').trim().slice(0, 10) || '玩家';
    localStorage.setItem('px_name', myName);
    sendMsg({ type: 'presence', name: myName });
  });

  // ---------- 初始化：默认主页，读取昵称与深链房间 ----------
  $('nameInput').value = myName;
  const urlRoom = new URLSearchParams(location.search).get('room');
  if (urlRoom) pendingRoom = urlRoom.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
})();
