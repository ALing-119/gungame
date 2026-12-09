/* ============================================================
   双人对战共用规则：服务器负责运行，浏览器只读取配置和画面数据
   ============================================================ */
(function (root, factory) {
  const core = factory();
  if (typeof module === 'object' && module.exports) module.exports = core;
  else root.GameCore = core;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ---------- 地图和武器：沿用单机的地图、射速及全部合成配方 ----------
  const WORLD = { w: 2400, h: 1600 };
  const WALLS = [
    { x: 300, y: 200, w: 140, h: 40 }, { x: 700, y: 360, w: 40, h: 180 },
    { x: 1100, y: 260, w: 220, h: 40 }, { x: 1700, y: 200, w: 40, h: 240 },
    { x: 400, y: 900, w: 240, h: 40 }, { x: 900, y: 800, w: 40, h: 260 },
    { x: 1500, y: 1000, w: 260, h: 40 }, { x: 1900, y: 1200, w: 40, h: 200 },
    { x: 200, y: 1300, w: 200, h: 40 }, { x: 1200, y: 1350, w: 40, h: 180 },
  ];
  const SPAWNS = [{ x: 450, y: 800 }, { x: 1950, y: 800 }];
  const WEAPONS = {
    rifle: { display: '步枪', badgeColor: '#238636', fireRate: .11, damage: 26, bulletSpeed: 900, spread: .04, pellets: 1, pierce: 0, explosive: 0, components: [], bulletColor: '#ffcf4d', bulletSize: 3 },
    shotgun: { display: '分裂弹', badgeColor: '#bf8700', fireRate: .45, damage: 20, bulletSpeed: 780, spread: .28, pellets: 5, pierce: 0, explosive: 0, components: ['shotgun'], bulletColor: '#ffcf4d', bulletSize: 3 },
    cannon: { display: '大炮', badgeColor: '#da3633', fireRate: .85, damage: 75, bulletSpeed: 620, spread: 0, pellets: 1, pierce: 0, explosive: 80, components: ['cannon'], bulletColor: '#ff7b72', bulletSize: 7 },
    laser: { display: '激光', badgeColor: '#1f6feb', fireRate: .05, damage: 14, bulletSpeed: 1400, spread: .02, pellets: 1, pierce: 3, explosive: 0, components: ['laser'], bulletColor: '#58a6ff', bulletSize: 3 },
    blastScatter: { display: '爆裂散射', badgeColor: '#d29922', fireRate: .6, damage: 16, bulletSpeed: 720, spread: .26, pellets: 5, pierce: 0, explosive: 45, components: ['shotgun', 'cannon'], bulletColor: '#ffa657', bulletSize: 5 },
    pierceScatter: { display: '穿透散射', badgeColor: '#39c5cf', fireRate: .2, damage: 16, bulletSpeed: 1200, spread: .24, pellets: 5, pierce: 2, explosive: 0, components: ['shotgun', 'laser'], bulletColor: '#56d4dd', bulletSize: 3 },
    railgun: { display: '磁轨炮', badgeColor: '#a371f7', fireRate: .35, damage: 140, bulletSpeed: 1800, spread: 0, pellets: 1, pierce: 5, explosive: 0, components: ['cannon', 'laser'], bulletColor: '#d2a8ff', bulletSize: 5 },
    destructionStorm: { display: '毁灭风暴', badgeColor: '#f85149', fireRate: .3, damage: 20, bulletSpeed: 1400, spread: .34, pellets: 7, pierce: 0, explosive: 55, components: ['shotgun', 'cannon', 'laser'], bulletColor: '#ff4d6d', bulletSize: 6 },
  };
  const COMPONENT_ORDER = ['shotgun', 'cannon', 'laser'];
  const RECIPES = { 'shotgun+cannon': 'blastScatter', 'shotgun+laser': 'pierceScatter', 'cannon+laser': 'railgun', 'shotgun+cannon+laser': 'destructionStorm' };
  const MATCH_SECONDS = 120;

// ---------- 像素精灵：12格网格字符画，字符映射颜色，浏览器端缓存后按尺寸放大 ----------
// o=描边 h=头盔 s=皮肤 e=眼睛 b=护甲 d=深色 g=枪 k=配件 z=丧尸主体 w=伤口 r=红眼 c=道具色 C=道具暗色
const SPRITE_GRID = {
  player: [
    '............',
    '....oooo....',
    '...ohhhho...',
    '..ohHHHHho..',
    '..osssssso..',
    '...oseseso..',
    '..obbddbbo..',
    '.obbdbbdbkg.',
    '.obbdbbdbg..',
    '..obbddbbo..',
    '...od..do...',
    '...oo..oo...',
  ],
  zombie: [
    '............',
    '..oooo......',
    '.ozzzzo.....',
    '.ozzzzzoo...',
    '.ozrzzrzoo..',
    '.ozzzzzzoo..',
    'oozzzzzzzoo.',
    '.ozzwzwzoo..',
    '..ozzzzzo...',
    '..ozz.zzo...',
    '...oz..zo...',
    '..ooo..ooo..',
  ],
  chip: [
    '..........',
    '.oooooooo.',
    '.occcccCo.',
    '.occcccCo.',
    '.ocCCccCo.',
    '.occcccCo.',
    '.occcccCo.',
    '.oCCCCCCo.',
    '.oooooooo.',
    '..........',
  ],
};
const PLAYER_PALETTE = { o: '#0b0e14', h: '#2f7a3c', H: '#1d5329', s: '#e8c39e', e: '#11151d', b: '#3fb950', d: '#1d5329', g: '#c9d1d9', k: '#484f58' };
const ENEMY_PALETTE = { o: '#0b0e14', h: '#8c211d', H: '#5e1410', s: '#e8c39e', e: '#11151d', b: '#f85149', d: '#7a1f26', g: '#c9d1d9', k: '#484f58' };
const spriteCache = new Map();
function spriteCanvas(grid, palette) {
  const key = grid === SPRITE_GRID.player ? 'p' + palette.b : grid === SPRITE_GRID.zombie ? 'z' + palette.z : 'chip' + palette.c;
  let canvas = spriteCache.get(key);
  if (!canvas) {
    canvas = document.createElement('canvas');
    canvas.width = grid[0].length; canvas.height = grid.length;
    const g = canvas.getContext('2d');
    grid.forEach((row, y) => {
      for (let x = 0; x < row.length; x++) {
        const color = palette[row[x]];
        if (color) { g.fillStyle = color; g.fillRect(x, y, 1, 1); }
      }
    });
    spriteCache.set(key, canvas);
  }
  return canvas;
}
// 以(x,y)为中心按目标尺寸绘制精灵，imageSmoothing关闭保证放大后像素锐利
function drawSprite(ctx, kind, x, y, size, palette, flip) {
  const grid = SPRITE_GRID[kind];
  if (!grid) return;
  const canvas = spriteCanvas(grid, palette);
  const half = size / 2;
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.translate(x, y);
  if (flip) ctx.scale(-1, 1);
  ctx.drawImage(canvas, -half, -half, size, size);
  ctx.restore();
}
// ---------- 像素砖墙贴图：离屏砖纹 + 平铺填充 ----------
function makeWallPattern(ctx) {
  const tile = document.createElement('canvas');
  tile.width = 32; tile.height = 32;
  const g = tile.getContext('2d');
  g.fillStyle = '#262b36'; g.fillRect(0, 0, 32, 32);
  g.fillStyle = '#1b202a';
  g.fillRect(0, 7, 32, 2); g.fillRect(0, 15, 32, 2); g.fillRect(0, 23, 32, 2); g.fillRect(0, 31, 32, 1);
  g.fillRect(7, 0, 2, 7); g.fillRect(23, 0, 2, 7);
  g.fillRect(15, 8, 2, 7); g.fillRect(31, 8, 2, 7);
  g.fillRect(7, 16, 2, 7); g.fillRect(23, 16, 2, 7);
  g.fillRect(15, 24, 2, 7); g.fillRect(31, 24, 2, 7);
  g.fillStyle = '#323947'; g.fillRect(0, 0, 32, 1); g.fillRect(0, 0, 1, 32);
  return ctx.createPattern(tile, 'repeat');
}

  // ---------- 碰撞工具：所有角色和子弹共用同一套墙体规则 ----------
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function circleHitWalls(x, y, r) {
    return WALLS.some(w => {
      const dx = x - clamp(x, w.x, w.x + w.w);
      const dy = y - clamp(y, w.y, w.y + w.h);
      return dx * dx + dy * dy < r * r;
    });
  }
  function pointHitWalls(x, y) {
    return WALLS.some(w => x > w.x && x < w.x + w.w && y > w.y && y < w.y + w.h);
  }
  function distanceSq(a, b) { return (a.x - b.x) ** 2 + (a.y - b.y) ** 2; }
  function comboKey(types) { return COMPONENT_ORDER.filter(type => types.includes(type)).join('+'); }

  // ---------- 一局比赛：保存双方、丧尸、子弹、道具和回合计时 ----------
  class Match {
    constructor(random = Math.random) {
      this.random = random;
      this.players = [];
      this.zombies = [];
      this.bullets = [];
      this.pickups = [];
      this.events = [];
      this.nextEntityId = 1;
      this.eventId = 1;
      this.phase = 'waiting';
      this.countdown = 0;
      this.timeLeft = MATCH_SECONDS;
      this.winnerId = null;
      this.endReason = '';
      this.resetWave();
    }

    emit(type, data = {}) { this.events.push({ id: this.eventId++, type, ...data }); }

    // ---------- 玩家入座：只允许两个位置，名字和输入均不代表可信伤害 ----------
    addPlayer(id, name) {
      if (this.players.length >= 2) return null;
      if (this.phase === 'over') this.resetWorld();
      const index = this.players.some(p => p.index === 0) ? 1 : 0;
      const spawn = SPAWNS[index];
      const p = {
        id, name, index, x: spawn.x, y: spawn.y, r: 16, radiusHit: 14,
        hp: 100, hpMax: 100, speed: 220, sprintMul: 1.65,
        angle: index === 0 ? 0 : Math.PI, weapon: 'rifle',
        weaponLeft: { shotgun: 0, cannon: 0, laser: 0 },
        magSize: 12, ammoInMag: 12, reserve: 60,
        cd: 0, reloadTime: 1.3, reloadCd: 0,
        kills: 0, playerKills: 0, ready: false,
        input: { up: false, down: false, left: false, right: false, sprint: false, fire: false, angle: index === 0 ? 0 : Math.PI },
      };
      this.players.push(p);
      // 人齐后先进入准备阶段，双方都点准备才开始3秒倒计时。
      if (this.players.length === 2) {
        this.phase = 'readyup';
        this.emit('readyup');
      }
      return p;
    }

    getPlayer(id) { return this.players.find(p => p.id === id); }

    setInput(id, input) {
      const p = this.getPlayer(id);
      if (!p || p.hp <= 0) return;
      p.input = input;
      p.angle = input.angle;
      if (input.reload) this.tryReload(p);
    }

    // ---------- 准备流程：准备/取消准备，双方都就绪或结算后再准备时开新局 ----------
    setReady(id) {
      const p = this.getPlayer(id);
      // 两人已经入座时，即使客户端曾收到waiting快照，也允许正常准备。
      if (!p || this.players.length !== 2 || !['waiting', 'readyup', 'over'].includes(this.phase)) return;
      if (this.phase === 'readyup' && p.ready) { p.ready = false; this.emit('ready'); return; }
      p.ready = true;
      if (this.players.length === 2 && this.players.every(player => player.ready)) {
        this.resetWorld();
        this.phase = 'countdown';
        this.countdown = 3;
        this.emit('countdown');
      }
    }
    // 兼容旧消息名：重开复用准备逻辑
    requestRematch(id) { this.setReady(id); }

    resetWorld() {
      this.zombies = [];
      this.bullets = [];
      this.pickups = [];
      this.timeLeft = MATCH_SECONDS;
      this.winnerId = null;
      this.endReason = '';
      this.players.forEach(p => {
        const spawn = SPAWNS[p.index];
        Object.assign(p, { x: spawn.x, y: spawn.y, hp: 100, angle: p.index === 0 ? 0 : Math.PI,
          weapon: 'rifle', weaponLeft: { shotgun: 0, cannon: 0, laser: 0 }, ammoInMag: 12, reserve: 60,
          cd: 0, reloadCd: 0, kills: 0, playerKills: 0, ready: false });
        p.input = { up: false, down: false, left: false, right: false, sprint: false, fire: false, angle: p.angle };
      });
      this.resetWave();
    }

    resetWave() {
      this.wave = 1;
      this.spawned = 0;
      this.waveTotal = 8;
      this.spawnTimer = .5;
      this.wavePause = 0;
      this.waveRewarded = false;
    }

    // ---------- 主模拟：倒计时后更新120秒战斗，最后统一检查胜负 ----------
    update(dt) {
      if (this.phase === 'countdown') {
        this.countdown -= dt;
        if (this.countdown <= 0) { this.phase = 'playing'; this.emit('start'); }
        return;
      }
      if (this.phase !== 'playing' || this.players.length !== 2) return;
      this.timeLeft = Math.max(0, this.timeLeft - dt);
      for (const p of this.players) this.updatePlayer(p, dt);
      this.updateWave(dt);
      this.updateZombies(dt);
      this.updateBullets(dt);
      this.updatePickups(dt);
      const alive = this.players.filter(p => p.hp > 0);
      if (alive.length < 2) this.finish(alive.length === 1 ? alive[0].id : null, 'ko');
      else if (this.timeLeft <= 0) {
        const [a, b] = this.players;
        const winner = a.hp !== b.hp ? (a.hp > b.hp ? a : b) : a.kills !== b.kills ? (a.kills > b.kills ? a : b) : null;
        this.finish(winner ? winner.id : null, 'time');
      }
    }

    finish(winnerId, reason) {
      if (this.phase === 'over') return;
      this.phase = 'over';
      this.winnerId = winnerId;
      this.endReason = reason;
      this.players.forEach(p => { p.input.fire = false; });
      this.emit('gameover', { winnerId, reason });
    }

    // ---------- 当前武器：只由仍有效的原始材料决定，材料到期会自动降级 ----------
    refreshWeapon(p) {
      const components = COMPONENT_ORDER.filter(type => p.weaponLeft[type] > 0);
      const next = components.length > 1 ? RECIPES[comboKey(components)] : (components[0] || 'rifle');
      const changed = p.weapon !== next;
      p.weapon = next;
      return changed;
    }

    // ---------- 玩家操作：三种材料各自递减，互不清空或重置 ----------
    updatePlayer(p, dt) {
      if (p.hp <= 0) return;
      for (const type of COMPONENT_ORDER) p.weaponLeft[type] = Math.max(0, p.weaponLeft[type] - dt);
      if (this.refreshWeapon(p)) this.emit('weapon', { playerId: p.id });
      const input = p.input;
      // 移动输入：上帝视角用四方向按键；第一人称客户端会额外发送
      // 相对视角换算后的世界方向 mx/my，这里优先使用它。
      let dx = Number(input.right) - Number(input.left);
      let dy = Number(input.down) - Number(input.up);
      if (typeof input.mx === 'number' && typeof input.my === 'number') {
        dx = input.mx;
        dy = input.my;
      }
      const len = Math.hypot(dx, dy) || 1;
      dx /= len; dy /= len;
      const step = p.speed * (input.sprint ? p.sprintMul : 1) * dt;
      const nx = p.x + dx * step;
      const ny = p.y + dy * step;
      if (!circleHitWalls(nx, p.y, p.radiusHit)) p.x = clamp(nx, p.radiusHit, WORLD.w - p.radiusHit);
      if (!circleHitWalls(p.x, ny, p.radiusHit)) p.y = clamp(ny, p.radiusHit, WORLD.h - p.radiusHit);
      p.angle = input.angle;
      p.cd = Math.max(0, p.cd - dt);
      if (p.reloadCd > 0) {
        p.reloadCd -= dt;
        if (p.reloadCd <= 0) {
          const take = Math.min(p.magSize - p.ammoInMag, p.reserve);
          p.ammoInMag += take;
          p.reserve -= take;
        }
      } else if (input.fire && p.cd <= 0) {
        if (p.ammoInMag > 0) {
          this.shoot(p);
          p.ammoInMag--;
          p.cd = WEAPONS[p.weapon].fireRate;
          this.emit('shot', { playerId: p.id, x: p.x, y: p.y, weapon: p.weapon });
        } else this.tryReload(p);
      }
      for (let i = this.pickups.length - 1; i >= 0; i--) {
        const item = this.pickups[i];
        if (distanceSq(p, item) < (p.radiusHit + item.r + 4) ** 2) {
          this.applyPickup(p, item);
          this.pickups.splice(i, 1);
        }
      }
    }

    tryReload(p) {
      if (p.reloadCd <= 0 && p.ammoInMag < p.magSize && p.reserve > 0) p.reloadCd = p.reloadTime;
    }

    shoot(p) {
      const w = WEAPONS[p.weapon];
      for (let i = 0; i < w.pellets; i++) {
        const angle = p.angle + (w.pellets > 1
          ? ((i - (w.pellets - 1) / 2) / (w.pellets - 1)) * w.spread * 2
          : (this.random() - .5) * w.spread * 2);
        this.bullets.push({ id: this.nextEntityId++, ownerId: p.id,
          x: p.x + Math.cos(angle) * 22, y: p.y + Math.sin(angle) * 22,
          vx: Math.cos(angle) * w.bulletSpeed, vy: Math.sin(angle) * w.bulletSpeed,
          life: w.explosive > 0 ? 1.4 : .9, dmg: w.damage, pierceLeft: w.pierce,
          explosive: w.explosive, weapon: p.weapon, color: w.bulletColor, size: w.bulletSize,
          hitIds: new Set() });
      }
    }

    // ---------- 武器拾取：同名材料只续自己的时间，新材料保留其他材料余时 ----------
    applyPickup(p, item) {
      if (item.type === 'heal') p.hp = Math.min(p.hpMax, p.hp + 50);
      else if (COMPONENT_ORDER.includes(item.type)) {
        const previousWeapon = p.weapon;
        p.weaponLeft[item.type] = Math.max(0, p.weaponLeft[item.type]) + 15;
        this.refreshWeapon(p);
        if (p.weapon !== previousWeapon) p.cd = 0;
      }
      this.emit('pickup', { playerId: p.id, x: item.x, y: item.y, pickupType: item.type, weapon: p.weapon });
    }

    spawnPickup(x, y) {
      const r = this.random();
      let type, color, label;
      if (r < .22) { type = 'heal'; color = '#f85149'; label = '+'; }
      else if (r < .48) { type = 'shotgun'; color = '#ffcf4d'; label = '散'; }
      else if (r < .74) { type = 'cannon'; color = '#ff7b72'; label = '炮'; }
      else { type = 'laser'; color = '#58a6ff'; label = '激'; }
      this.pickups.push({ id: this.nextEntityId++, x, y, r: 16, type, color, label, life: 20, bob: this.random() * 6.28 });
    }

    updatePickups(dt) {
      for (const p of this.pickups) { p.life -= dt; p.bob += dt * 4; }
      this.pickups = this.pickups.filter(p => p.life > 0);
    }

    // ---------- 丧尸：从玩家视野外生成，避开墙并追击最近的存活玩家 ----------
    spawnZombie(type = 'normal') {
      const mul = 1 + (this.wave - 1) * .12;
      const z = type === 'fast'
        ? { r: 13, hp: 35 * mul, speed: 140 * mul, dmg: 10, color: '#ff7b72' }
        : type === 'tank'
          ? { r: 22, hp: 120 * mul, speed: 65 * mul, dmg: 18, color: '#8957e5' }
          : { r: 16, hp: 60 * mul, speed: 90 * mul, dmg: 12, color: '#3fb950' };
      Object.assign(z, { id: this.nextEntityId++, type, hpMax: z.hp, hitCd: 0,
        wobble: this.random() * 6.28, turn: this.random() < .5 ? -1 : 1 });
      const alive = this.players.filter(p => p.hp > 0);
      const target = alive[Math.floor(this.random() * alive.length)];
      if (!target) return false;
      for (let tries = 0; tries < 48; tries++) {
        const angle = this.random() * Math.PI * 2;
        const radius = 520 + this.random() * 300;
        const x = clamp(target.x + Math.cos(angle) * radius, z.r, WORLD.w - z.r);
        const y = clamp(target.y + Math.sin(angle) * radius, z.r, WORLD.h - z.r);
        if (!circleHitWalls(x, y, z.r) && alive.every(p => (p.x - x) ** 2 + (p.y - y) ** 2 > 420 ** 2)) {
          z.x = x; z.y = y; this.zombies.push(z); return true;
        }
      }
      for (let y = z.r; y < WORLD.h; y += 64) for (let x = z.r; x < WORLD.w; x += 64) {
        if (!circleHitWalls(x, y, z.r) && alive.every(p => (p.x - x) ** 2 + (p.y - y) ** 2 > 420 ** 2)) {
          z.x = x; z.y = y; this.zombies.push(z); return true;
        }
      }
      return false;
    }

    pushZombieOut(z) {
      for (let pass = 0; pass < 4; pass++) {
        let moved = false;
        for (const w of WALLS) {
          const nearX = clamp(z.x, w.x, w.x + w.w), nearY = clamp(z.y, w.y, w.y + w.h);
          const dx = z.x - nearX, dy = z.y - nearY, d2 = dx * dx + dy * dy;
          if (d2 >= z.r * z.r) continue;
          if (d2 > .0001) {
            const d = Math.sqrt(d2), push = z.r - d + .05;
            z.x += dx / d * push; z.y += dy / d * push;
          } else {
            const sides = [Math.abs(z.x - w.x), Math.abs(z.x - w.x - w.w), Math.abs(z.y - w.y), Math.abs(z.y - w.y - w.h)];
            const side = sides.indexOf(Math.min(...sides));
            if (side === 0) z.x = w.x - z.r - .05;
            else if (side === 1) z.x = w.x + w.w + z.r + .05;
            else if (side === 2) z.y = w.y - z.r - .05;
            else z.y = w.y + w.h + z.r + .05;
          }
          z.x = clamp(z.x, z.r, WORLD.w - z.r); z.y = clamp(z.y, z.r, WORLD.h - z.r);
          moved = true;
        }
        if (!moved) break;
      }
    }

    updateZombies(dt) {
      for (const z of this.zombies) {
        if (z.hp <= 0) continue;
        this.pushZombieOut(z);
        z.hitCd = Math.max(0, z.hitCd - dt);
        z.wobble += dt * 5;
        const targets = this.players.filter(p => p.hp > 0).sort((a, b) => distanceSq(a, z) - distanceSq(b, z) || a.index - b.index);
        const target = targets[0];
        if (!target) continue;
        const dx = target.x - z.x, dy = target.y - z.y, dist = Math.hypot(dx, dy) || 1;
        const nx = dx / dist, ny = dy / dist, step = z.speed * dt;
        const side = Math.sin(z.wobble) * .3;
        const mx = z.x + (nx - ny * side) * step, my = z.y + (ny + nx * side) * step;
        const oldX = z.x, oldY = z.y;
        if (!circleHitWalls(mx, z.y, z.r)) z.x = clamp(mx, z.r, WORLD.w - z.r);
        if (!circleHitWalls(z.x, my, z.r)) z.y = clamp(my, z.r, WORLD.h - z.r);
        if (z.x === oldX && z.y === oldY) {
          const sx = z.x - ny * z.turn * step, sy = z.y + nx * z.turn * step;
          if (!circleHitWalls(sx, z.y, z.r)) z.x = clamp(sx, z.r, WORLD.w - z.r);
          if (!circleHitWalls(z.x, sy, z.r)) z.y = clamp(sy, z.r, WORLD.h - z.r);
        }
        if (dist < z.r + target.radiusHit && z.hitCd <= 0) {
          this.damagePlayer(target, z.dmg, null, 'zombie');
          z.hitCd = .6;
          target.x = clamp(target.x - nx * 10, target.radiusHit, WORLD.w - target.radiusHit);
          target.y = clamp(target.y - ny * 10, target.radiusHit, WORLD.h - target.radiusHit);
        }
      }
      this.zombies = this.zombies.filter(z => z.hp > 0);
    }

    // ---------- 波次：清怪后给双方补弹和掉落，下一波逐渐增强 ----------
    updateWave(dt) {
      if (this.spawned < this.waveTotal) {
        this.spawnTimer -= dt;
        if (this.spawnTimer <= 0) {
          const r = this.random();
          const type = this.wave >= 3 && r < .25 ? 'tank' : this.wave >= 2 && r < .5 ? 'fast' : 'normal';
          if (this.spawnZombie(type)) { this.spawned++; this.spawnTimer = .55 + this.random() * .5; }
          else this.spawnTimer = .25;
        }
      } else if (this.zombies.length === 0) {
        this.wavePause += dt;
        if (this.wavePause > 1.2 && !this.waveRewarded) {
          for (const p of this.players) {
            p.reserve = Math.min(96, p.reserve + 24);
            this.spawnPickup(clamp(p.x + 70, 20, WORLD.w - 20), clamp(p.y - 60, 20, WORLD.h - 20));
            this.spawnPickup(clamp(p.x - 70, 20, WORLD.w - 20), clamp(p.y + 60, 20, WORLD.h - 20));
          }
          this.waveRewarded = true;
          this.emit('wave', { wave: this.wave });
        }
        if (this.wavePause > 2.5) {
          this.wave++; this.spawned = 0; this.waveTotal = 5 + this.wave * 3;
          this.spawnTimer = .5; this.wavePause = 0; this.waveRewarded = false;
        }
      }
    }

    // ---------- 子弹和爆炸：分小步防穿墙，可打对手和丧尸，不能打自己 ----------
    updateBullets(dt) {
      for (const b of this.bullets) {
        const steps = Math.max(1, Math.ceil(Math.hypot(b.vx, b.vy) * dt / 12));
        const step = dt / steps;
        for (let n = 0; n < steps && !b.dead; n++) {
          b.x += b.vx * step; b.y += b.vy * step; b.life -= step;
          if (b.life <= 0 || b.x < 0 || b.y < 0 || b.x > WORLD.w || b.y > WORLD.h) { b.dead = true; break; }
          if (pointHitWalls(b.x, b.y)) {
            if (b.explosive) this.explode(b);
            else this.emit('spark', { x: b.x, y: b.y, color: b.color });
            b.dead = true; break;
          }
          const targets = [...this.zombies.filter(z => z.hp > 0), ...this.players.filter(p => p.hp > 0 && p.id !== b.ownerId)];
          for (const target of targets) {
            if (b.hitIds.has(target.id) || distanceSq(b, target) > (target.r || target.radiusHit) ** 2) continue;
            b.hitIds.add(target.id);
            if (target.hpMax !== undefined && target.index !== undefined) this.damagePlayer(target, b.dmg, b.ownerId, 'bullet');
            else this.damageZombie(target, b.dmg, b.ownerId);
            this.emit('hit', { x: b.x, y: b.y, targetId: target.id, color: b.color });
            if (b.explosive) { this.explode(b); b.dead = true; }
            else if (b.pierceLeft > 0) { b.pierceLeft--; if (b.pierceLeft <= 0) b.dead = true; }
            else b.dead = true;
            break;
          }
        }
      }
      this.bullets = this.bullets.filter(b => !b.dead);
      this.zombies = this.zombies.filter(z => z.hp > 0);
    }

    explode(b) {
      this.emit('explosion', { x: b.x, y: b.y, radius: b.explosive });
      for (const z of this.zombies) if (z.hp > 0 && distanceSq(b, z) <= b.explosive ** 2) this.damageZombie(z, b.dmg, b.ownerId);
      for (const p of this.players) if (p.hp > 0 && p.id !== b.ownerId && distanceSq(b, p) <= (b.explosive + p.radiusHit) ** 2) this.damagePlayer(p, b.dmg, b.ownerId, 'explosion');
    }

    // ---------- 伤害结算：丧尸只计一次掉落，双方同帧死亡可判平 ----------
    damageZombie(z, dmg, ownerId) {
      if (z.hp <= 0) return;
      z.hp -= dmg;
      if (z.hp > 0) return;
      const owner = this.getPlayer(ownerId);
      if (owner) { owner.kills++; owner.score = owner.kills; }
      this.emit('zombieDown', { x: z.x, y: z.y, ownerId });
      if (this.random() < .18) this.spawnPickup(z.x, z.y);
    }

    damagePlayer(p, dmg, attackerId, cause) {
      if (p.hp <= 0) return;
      p.hp = Math.max(0, p.hp - dmg);
      this.emit('playerHit', { playerId: p.id, hp: p.hp, cause });
      if (p.hp === 0) {
        const attacker = this.getPlayer(attackerId);
        if (attacker && attacker.id !== p.id) attacker.playerKills++;
        this.emit('playerDown', { playerId: p.id, attackerId, cause });
      }
    }

    // ---------- 网络快照：Set等内部数据不传输，坐标保留1位小数以压缩流量 ----------
    snapshot() {
      const r1 = v => Math.round(v * 10) / 10;
      const data = {
        phase: this.phase, countdown: Math.max(0, r1(this.countdown)), timeLeft: r1(this.timeLeft),
        winnerId: this.winnerId, endReason: this.endReason, wave: this.wave,
        players: this.players.map(p => ({ id: p.id, name: p.name, index: p.index, x: r1(p.x), y: r1(p.y),
          r: p.r, angle: r1(p.angle), hp: Math.ceil(p.hp), hpMax: p.hpMax, weapon: p.weapon,
          weaponLeft: Object.fromEntries(COMPONENT_ORDER.map(type => [type, r1(p.weaponLeft[type])])), 
          ammoInMag: p.ammoInMag, reserve: p.reserve, magSize: p.magSize, reloadCd: r1(p.reloadCd),
          kills: p.kills, playerKills: p.playerKills, ready: p.ready })),
        zombies: this.zombies.map(z => ({ id: z.id, x: r1(z.x), y: r1(z.y), r: z.r, hp: Math.ceil(z.hp), hpMax: r1(z.hpMax),
          color: z.color, wobble: r1(z.wobble) })),
        bullets: this.bullets.map(b => ({ id: b.id, x: r1(b.x), y: r1(b.y), vx: r1(b.vx), vy: r1(b.vy),
          color: b.color, size: b.size, weapon: b.weapon })),
        pickups: this.pickups.map(p => ({ id: p.id, x: r1(p.x), y: r1(p.y), r: p.r, type: p.type,
          color: p.color, label: p.label, bob: r1(p.bob) })),
        events: this.events,
      };
      this.events = [];
      return data;
    }
  }

  return { WORLD, WALLS, WEAPONS, RECIPES, MATCH_SECONDS, Match, circleHitWalls, pointHitWalls, comboKey, SPRITE_GRID, PLAYER_PALETTE, ENEMY_PALETTE, drawSprite, makeWallPattern };
});
