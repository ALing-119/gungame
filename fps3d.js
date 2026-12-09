/* ============================================================
   第一人称 3D 渲染模块（原生 WebGL，无第三方依赖）
   业务说明：
   1. 把原本只有长宽的 2D 地图“立”起来：墙体拉成有高度的盒子，
      地面、天花板铺纹理；丧尸、玩家、道具、子弹用始终面向镜头的
      公告板（Billboard）渲染。
   2. 使用真实的透视投影 + 深度缓冲 + 距离雾，得到常规枪战游戏的
      第一人称画面，而不是逐列扫描线的伪 3D。
   3. 模块只负责“画 3D 画面”“鼠标视角”“屏幕叠加层（准星/枪模型/
      血条）”，上帝视角的 2D 渲染完全不受影响。
   ============================================================ */
(function (root) {
  'use strict';

  const GC = root.GameCore;

  // ---------- 场景尺度常量：1 世界单位约等于 2.5cm ----------
  const EYE_H = 66;          // 眼睛离地高度
  const WALL_H = 142;        // 墙体高度
  const FOG_NEAR = 220;      // 雾开始距离
  const FOG_FAR = 1500;      // 完全被雾吞没的距离
  const FOG_COLOR = [0.031, 0.043, 0.067];
  const FOV_Y = 66 * Math.PI / 180; // 垂直视野
  const TEX_SCALE = 64;      // 墙面一张纹理覆盖的世界长度

  // ---------- 视角与输入状态 ----------
  let glView = null;         // WebGL 上下文与所有资源
  let available = false;
  let active = false;        // 当前是否处于第一人称渲染
  let locked = false;        // 鼠标是否已锁定（常规 FPS 视角）
  let yaw = 0;               // 鼠标视角累计朝向
  let pitch = 0;             // 俯仰，仅影响画面
  let recoil = 0;            // 后坐力视觉量
  let camSnapshot = { x: 0, z: 0, vp: null, w: 1, h: 1 };
  let vignetteCache = null;

  // ---------- 数学工具：4x4 矩阵（列主序，直接给 WebGL 用） ----------
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

  function mat4Perspective(fovy, aspect, near, far) {
    const f = 1 / Math.tan(fovy / 2);
    const nf = 1 / (near - far);
    return new Float32Array([
      f / aspect, 0, 0, 0,
      0, f, 0, 0,
      0, 0, (far + near) * nf, -1,
      0, 0, 2 * far * near * nf, 0,
    ]);
  }

  function mat4LookAt(eye, center, up) {
    let zx = eye[0] - center[0], zy = eye[1] - center[1], zz = eye[2] - center[2];
    let l = Math.hypot(zx, zy, zz) || 1;
    zx /= l; zy /= l; zz /= l;
    let xx = up[1] * zz - up[2] * zy;
    let xy = up[2] * zx - up[0] * zz;
    let xz = up[0] * zy - up[1] * zx;
    l = Math.hypot(xx, xy, xz) || 1;
    xx /= l; xy /= l; xz /= l;
    const yx = zy * xz - zz * xy;
    const yy = zz * xx - zx * xz;
    const yz = zx * xy - zy * xx;
    return new Float32Array([
      xx, yx, zx, 0,
      xy, yy, zy, 0,
      xz, yz, zz, 0,
      -(xx * eye[0] + xy * eye[1] + xz * eye[2]),
      -(yx * eye[0] + yy * eye[1] + yz * eye[2]),
      -(zx * eye[0] + zy * eye[1] + zz * eye[2]),
      1,
    ]);
  }

  function mat4Mul(a, b) {
    const o = new Float32Array(16);
    for (let c = 0; c < 4; c++) {
      for (let r = 0; r < 4; r++) {
        o[c * 4 + r] =
          a[r] * b[c * 4] +
          a[4 + r] * b[c * 4 + 1] +
          a[8 + r] * b[c * 4 + 2] +
          a[12 + r] * b[c * 4 + 3];
      }
    }
    return o;
  }

  // ---------- 着色器：静态场景（墙/地板/天花板） ----------
  const STATIC_VS = `
    attribute vec3 aPos;
    attribute vec3 aNormal;
    attribute vec2 aUV;
    uniform mat4 uVP;
    varying vec2 vUV;
    varying vec3 vNormal;
    varying vec3 vWorld;
    varying vec2 vNdc;
    void main() {
      vec4 clip = uVP * vec4(aPos, 1.0);
      gl_Position = clip;
      vNdc = clip.xy / max(clip.w, 0.0001);
      vUV = aUV;
      vNormal = aNormal;
      vWorld = aPos;
    }
  `;
  const STATIC_FS = `
    precision mediump float;
    uniform sampler2D uTex;
    uniform vec3 uLight;
    uniform vec3 uFogColor;
    uniform vec3 uCam;
    uniform float uFogNear;
    uniform float uFogFar;
    varying vec2 vUV;
    varying vec3 vNormal;
    varying vec3 vWorld;
    varying vec2 vNdc;
    void main() {
      vec3 base = texture2D(uTex, vUV).rgb;
      float ndl = max(dot(normalize(vNormal), normalize(uLight)), 0.0);
      float lit = 0.52 + 0.85 * ndl;
      // 手电筒观感：画面中心更亮，边缘轻微压暗
      lit *= 1.0 - 0.20 * clamp(dot(vNdc, vNdc), 0.0, 1.0);
      vec3 col = base * lit;
      float d = length(vWorld - uCam);
      float fog = clamp((d - uFogNear) / (uFogFar - uFogNear), 0.0, 1.0);
      col = mix(col, uFogColor, fog * 0.9);
      gl_FragColor = vec4(col, 1.0);
    }
  `;

  // ---------- 着色器：公告板（角色/道具/子弹） ----------
  const BILL_VS = `
    attribute vec3 aPos;
    attribute vec2 aUV;
    uniform mat4 uVP;
    varying vec2 vUV;
    varying vec3 vWorld;
    void main() {
      gl_Position = uVP * vec4(aPos, 1.0);
      vUV = aUV;
      vWorld = aPos;
    }
  `;
  const BILL_FS = `
    precision mediump float;
    uniform sampler2D uTex;
    uniform vec3 uTint;
    uniform float uAlpha;
    uniform float uAlphaTest;
    uniform float uAdditive;
    uniform vec3 uFogColor;
    uniform vec3 uCam;
    uniform float uFogNear;
    uniform float uFogFar;
    varying vec2 vUV;
    varying vec3 vWorld;
    void main() {
      vec4 tex = texture2D(uTex, vUV);
      if (uAlphaTest > 0.0 && tex.a < 0.5) discard;
      float d = length(vWorld - uCam);
      float fog = clamp((d - uFogNear) / (uFogFar - uFogNear), 0.0, 1.0);
      vec3 col = tex.rgb * uTint;
      if (uAdditive < 0.5) col = mix(col, uFogColor, fog * 0.85);
      float a = tex.a * uAlpha;
      if (uAdditive < 0.5) a *= 1.0 - fog * 0.55;
      gl_FragColor = vec4(col, a);
    }
  `;

  // ---------- WebGL 基础工具 ----------
  function compileShader(gl, type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      console.error('FPS3D 着色器编译失败:', gl.getShaderInfoLog(sh));
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  function createProgram(gl, vsSrc, fsSrc) {
    const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
    if (!vs || !fs) return null;
    const p = gl.createProgram();
    gl.attachShader(p, vs);
    gl.attachShader(p, fs);
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      console.error('FPS3D 着色器链接失败:', gl.getProgramInfoLog(p));
      return null;
    }
    return p;
  }

  function createTexture(gl, canvas, opts) {
    opts = opts || {};
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    const wrap = opts.repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, opts.nearest ? gl.NEAREST : gl.LINEAR);
    if (opts.mipmap) {
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    } else {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, opts.nearest ? gl.NEAREST : gl.LINEAR);
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
    return tex;
  }

  // ---------- 程序化纹理：砖墙 ----------
  function brickCanvas() {
    const S = 128;
    const c = document.createElement('canvas');
    c.width = c.height = S;
    const g = c.getContext('2d');
    g.fillStyle = '#2a3342'; g.fillRect(0, 0, S, S);
    const bh = 32, bw = 64;
    for (let row = 0; row < S / bh; row++) {
      const off = (row % 2) ? bw / 2 : 0;
      for (let i = -1; i <= S / bw; i++) {
        const x = i * bw + off, y = row * bh;
        const k = (row + i + 8) % 3;
        g.fillStyle = k === 0 ? '#4a5570' : k === 1 ? '#414c64' : '#46516b';
        g.fillRect(x + 2, y + 2, bw - 4, bh - 4);
        g.fillStyle = 'rgba(255,255,255,0.07)';
        g.fillRect(x + 2, y + 2, bw - 4, 2);
        g.fillStyle = 'rgba(0,0,0,0.28)';
        g.fillRect(x + 2, y + bh - 4, bw - 4, 2);
      }
    }
    // 污渍让墙面不至于太干净
    g.fillStyle = 'rgba(10,14,20,0.28)';
    for (let i = 0; i < 26; i++) {
      const x = Math.random() * S, y = Math.random() * S;
      g.fillRect(x, y, 2 + Math.random() * 8, 1 + Math.random() * 3);
    }
    return c;
  }

  // ---------- 程序化纹理：金属地面 ----------
  function floorCanvas() {
    const S = 128;
    const c = document.createElement('canvas');
    c.width = c.height = S;
    const g = c.getContext('2d');
    g.fillStyle = '#232b39'; g.fillRect(0, 0, S, S);
    g.strokeStyle = '#334158'; g.lineWidth = 2;
    g.strokeRect(1, 1, S - 2, S - 2);
    g.strokeStyle = '#1a212c'; g.lineWidth = 2;
    g.beginPath();
    g.moveTo(0, S / 2); g.lineTo(S, S / 2);
    g.moveTo(S / 2, 0); g.lineTo(S / 2, S);
    g.stroke();
    // 四角铆钉
    g.fillStyle = '#3d4a60';
    for (const [x, y] of [[8, 8], [S - 8, 8], [8, S - 8], [S - 8, S - 8]]) {
      g.beginPath(); g.arc(x, y, 3, 0, Math.PI * 2); g.fill();
    }
    g.fillStyle = 'rgba(255,255,255,0.025)';
    g.fillRect(0, 0, S, 1);
    return c;
  }

  // ---------- 程序化纹理：天花板 ----------
  function ceilingCanvas() {
    const S = 64;
    const c = document.createElement('canvas');
    c.width = c.height = S;
    const g = c.getContext('2d');
    g.fillStyle = '#1a2130'; g.fillRect(0, 0, S, S);
    g.strokeStyle = '#263043'; g.lineWidth = 2;
    g.strokeRect(2, 2, S - 4, S - 4);
    g.fillStyle = '#212a3a';
    g.fillRect(10, 10, S - 20, S - 20);
    return c;
  }

  // ---------- 像素精灵转纹理：直接复用 GameCore 的字符画网格 ----------
  function spriteCanvas(grid, palette) {
    const w = grid[0].length, h = grid.length;
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const g = c.getContext('2d');
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const color = palette[grid[y][x]];
        if (color) { g.fillStyle = color; g.fillRect(x, y, 1, 1); }
      }
    }
    return c;
  }

  // ---------- 静态几何：把每面矩形墙拉高成立体盒子 ----------
  function buildStaticMesh() {
    const pos = [], nrm = [], uv = [];
    const ts = TEX_SCALE;

    function addQuad(p0, p1, p2, p3, n, u0, v0, u1, v1) {
      const verts = [p0, p1, p2, p0, p2, p3];
      const uvs = [[u0, v0], [u1, v0], [u1, v1], [u0, v0], [u1, v1], [u0, v1]];
      for (let i = 0; i < 6; i++) {
        pos.push(verts[i][0], verts[i][1], verts[i][2]);
        nrm.push(n[0], n[1], n[2]);
        uv.push(uvs[i][0], uvs[i][1]);
      }
    }

    // 一面墙 = 前后左右四个立面（顶面被天花板挡住，无需生成）
    function addBox(w) {
      const x0 = w.x, x1 = w.x + w.w;
      const z0 = w.y, z1 = w.y + w.h;
      const h = WALL_H;
      addQuad([x0, 0, z1], [x1, 0, z1], [x1, h, z1], [x0, h, z1], [0, 0, 1], x0 / ts, 0, x1 / ts, h / ts);
      addQuad([x1, 0, z0], [x0, 0, z0], [x0, h, z0], [x1, h, z0], [0, 0, -1], -x1 / ts, 0, -x0 / ts, h / ts);
      addQuad([x0, 0, z0], [x0, 0, z1], [x0, h, z1], [x0, h, z0], [-1, 0, 0], -z0 / ts, 0, -z1 / ts, h / ts);
      addQuad([x1, 0, z1], [x1, 0, z0], [x1, h, z0], [x1, h, z1], [1, 0, 0], z1 / ts, 0, z0 / ts, h / ts);
    }

    for (const w of GC.WALLS) addBox(w);
    // 地图外圈加一圈“围栏墙”，只用于第一人称观感，不参与碰撞
    const W = GC.WORLD.w, H = GC.WORLD.h;
    addBox({ x: -26, y: -26, w: W + 52, h: 26 });
    addBox({ x: -26, y: H, w: W + 52, h: 26 });
    addBox({ x: -26, y: 0, w: 26, h: H });
    addBox({ x: W, y: 0, w: 26, h: H });

    return { pos, nrm, uv };
  }

  // ---------- 平面几何：地板与天花板 ----------
  function buildPlane(y, normal) {
    const W = GC.WORLD.w, H = GC.WORLD.h;
    const s = 96;
    const pos = [
      0, y, 0, W, y, 0, W, y, H,
      0, y, 0, W, y, H, 0, y, H,
    ];
    const nrm = [];
    for (let i = 0; i < 6; i++) nrm.push(normal[0], normal[1], normal[2]);
    const uv = [
      0, 0, W / s, 0, W / s, H / s,
      0, 0, W / s, H / s, 0, H / s,
    ];
    return { pos, nrm, uv };
  }

  // ---------- 把顶点数据上传成 GPU 缓冲 ----------
  function createMesh(gl, data) {
    function buf(arr) {
      const b = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(arr), gl.STATIC_DRAW);
      return b;
    }
    return { pos: buf(data.pos), nrm: buf(data.nrm), uv: buf(data.uv), count: data.pos.length / 3 };
  }

  // ---------- 初始化：只在第一次进入时创建上下文与资源 ----------
  function init() {
    if (glView) return available;
    const canvas = document.getElementById('fps3d');
    if (!canvas) return false;
    const gl = canvas.getContext('webgl', {
      antialias: true, alpha: false, depth: true, powerPreference: 'high-performance',
    }) || canvas.getContext('experimental-webgl');
    if (!gl) return false;

    const staticProg = createProgram(gl, STATIC_VS, STATIC_FS);
    const billProg = createProgram(gl, BILL_VS, BILL_FS);
    if (!staticProg || !billProg) return false;

    const textures = {
      wall: createTexture(gl, brickCanvas(), { repeat: true, mipmap: true }),
      floor: createTexture(gl, floorCanvas(), { repeat: true, mipmap: true }),
      ceiling: createTexture(gl, ceilingCanvas(), { repeat: true, mipmap: true }),
      glow: createTexture(gl, glowCanvas(), { nearest: false }),
      sprites: new Map(),
    };

    const billboardBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, billboardBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(6 * 5 * 256), gl.DYNAMIC_DRAW);

    glView = {
      canvas, gl, staticProg, billProg, textures, billboardBuffer,
      wallMesh: createMesh(gl, buildStaticMesh()),
      floorMesh: createMesh(gl, buildPlane(0, [0, 1, 0])),
      ceilMesh: createMesh(gl, buildPlane(WALL_H, [0, -1, 0])),
      loc: {
        sPos: gl.getAttribLocation(staticProg, 'aPos'),
        sNrm: gl.getAttribLocation(staticProg, 'aNormal'),
        sUv: gl.getAttribLocation(staticProg, 'aUV'),
        sVP: gl.getUniformLocation(staticProg, 'uVP'),
        sTex: gl.getUniformLocation(staticProg, 'uTex'),
        sLight: gl.getUniformLocation(staticProg, 'uLight'),
        sFogColor: gl.getUniformLocation(staticProg, 'uFogColor'),
        sCam: gl.getUniformLocation(staticProg, 'uCam'),
        sFogNear: gl.getUniformLocation(staticProg, 'uFogNear'),
        sFogFar: gl.getUniformLocation(staticProg, 'uFogFar'),
        bPos: gl.getAttribLocation(billProg, 'aPos'),
        bUv: gl.getAttribLocation(billProg, 'aUV'),
        bVP: gl.getUniformLocation(billProg, 'uVP'),
        bTex: gl.getUniformLocation(billProg, 'uTex'),
        bTint: gl.getUniformLocation(billProg, 'uTint'),
        bAlpha: gl.getUniformLocation(billProg, 'uAlpha'),
        bAlphaTest: gl.getUniformLocation(billProg, 'uAlphaTest'),
        bAdditive: gl.getUniformLocation(billProg, 'uAdditive'),
        bFogColor: gl.getUniformLocation(billProg, 'uFogColor'),
        bCam: gl.getUniformLocation(billProg, 'uCam'),
        bFogNear: gl.getUniformLocation(billProg, 'uFogNear'),
        bFogFar: gl.getUniformLocation(billProg, 'uFogFar'),
      },
    };

    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.CULL_FACE);
    gl.clearColor(FOG_COLOR[0], FOG_COLOR[1], FOG_COLOR[2], 1);

    available = true;
    canvas.style.display = 'none';
    return true;
  }

  // ---------- 发光贴图：子弹、拾取物外圈与枪口火光 ----------
  function glowCanvas() {
    const S = 64;
    const c = document.createElement('canvas');
    c.width = c.height = S;
    const g = c.getContext('2d');
    const grd = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
    grd.addColorStop(0, 'rgba(255,255,255,1)');
    grd.addColorStop(0.28, 'rgba(255,255,255,0.75)');
    grd.addColorStop(0.6, 'rgba(255,255,255,0.18)');
    grd.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grd;
    g.fillRect(0, 0, S, S);
    return c;
  }

  // ---------- 精灵纹理缓存：按角色种类 + 主色复用 ----------
  function getSpriteTexture(kind, color) {
    const gl = glView.gl;
    const key = kind + '|' + color;
    let tex = glView.textures.sprites.get(key);
    if (tex) return tex;
    let grid, palette;
    if (kind === 'zombie') {
      grid = GC.SPRITE_GRID.zombie;
      palette = { o: '#0b0e14', z: color || '#3fb950', w: '#234018', r: '#ff5c5c' };
    } else if (kind === 'player') {
      grid = GC.SPRITE_GRID.player;
      palette = GC.PLAYER_PALETTE;
    } else if (kind === 'enemy') {
      grid = GC.SPRITE_GRID.player;
      palette = GC.ENEMY_PALETTE;
    } else {
      grid = GC.SPRITE_GRID.chip;
      palette = { o: '#0b0e14', c: color || '#ffcf4d', C: '#1a1f2b' };
    }
    tex = createTexture(gl, spriteCanvas(grid, palette), { nearest: true });
    glView.textures.sprites.set(key, tex);
    return tex;
  }

  // ---------- 每帧：渲染整个第一人称场景 ----------
  function render(v) {
    if (!glView || !active) return;
    const gl = glView.gl;
    const canvas = glView.canvas;
    const w = canvas.width, h = canvas.height;
    if (w < 2 || h < 2) return;
    gl.viewport(0, 0, w, h);

    // 后坐力随时间回落
    if (v.dt) recoil *= Math.exp(-v.dt * 9);

    // 相机：位置 + 朝向 + 轻微视角后坐与走动起伏
    const yawV = v.yaw || 0;
    const pitchV = clamp(pitch + recoil * 0.9, -1.05, 1.05);
    const bob = v.moving ? Math.sin(v.walkT || 0) * 1.6 : 0;
    const eye = [v.x, EYE_H + bob, v.y];

    const rightX = -Math.sin(yawV), rightZ = Math.cos(yawV);
    if (v.shakeX) { eye[0] += rightX * v.shakeX; eye[2] += rightZ * v.shakeX; }
    if (v.shakeY) { eye[1] += v.shakeY; }

    const cp = Math.cos(pitchV);
    const fwd = [Math.cos(yawV) * cp, Math.sin(pitchV), Math.sin(yawV) * cp];
    const viewM = mat4LookAt(eye, [eye[0] + fwd[0], eye[1] + fwd[1], eye[2] + fwd[2]], [0, 1, 0]);
    const proj = mat4Perspective(FOV_Y, w / h, 6, 3400);
    const vp = mat4Mul(proj, viewM);

    camSnapshot = { x: eye[0], z: eye[2], vp, w, h };

    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.disable(gl.BLEND);

    // ---- 静态场景：墙、地板、天花板 ----
    drawStatic(vp, eye);

    // ---- 收集所有公告板并按距离从远到近排序 ----
    const bills = [];
    const zs = v.zombies || [];
    for (const z of zs) {
      if (z.hp !== undefined && z.hp <= 0) continue;
      const size = z.r * 3.6;
      bills.push({
        x: z.x, z: z.y, w: size, h: size, y0: 0, dist: dist2(z.x, z.y, eye),
        tex: getSpriteTexture('zombie', z.color), tint: [1, 1, 1], alpha: 1,
        alphaTest: 1, additive: 0, depth: true,
      });
    }
    const ps = v.players || [];
    for (const p of ps) {
      const size = p.r * 4.2;
      bills.push({
        x: p.x, z: p.y, w: size, h: size, y0: 0, dist: dist2(p.x, p.y, eye),
        tex: getSpriteTexture(p.enemy ? 'enemy' : 'player'), tint: [1, 1, 1], alpha: 1,
        alphaTest: 1, additive: 0, depth: true,
      });
    }
    const picks = v.pickups || [];
    for (const p of picks) {
      const size = 26 + Math.sin(p.bob || 0) * 2;
      bills.push({
        x: p.x, z: p.y, w: size, h: size, y0: 20 + Math.sin(p.bob || 0) * 4,
        dist: dist2(p.x, p.y, eye), tex: getSpriteTexture('chip', p.color),
        tint: [1, 1, 1], alpha: 1, alphaTest: 1, additive: 0, depth: true,
      });
    }
    bills.sort((a, b) => b.dist - a.dist);

    drawBillboards(vp, eye, bills, rightX, rightZ);

    // ---- 子弹：始终发光的曳光弹 ----
    drawBullets(vp, eye, v.bullets || [], yawV);

    // ---- 枪口火光：贴在相机前方的一点亮光 ----
    if (v.muzzle > 0) {
      const mx = eye[0] + Math.cos(yawV) * 34 + rightX * 12;
      const mz = eye[2] + Math.sin(yawV) * 34 + rightZ * 12;
      drawBillboards(vp, eye, [{
        x: mx, z: mz, w: 22, h: 22, y0: EYE_H - 16, dist: 0,
        tex: glView.textures.glow, tint: [1, 0.75, 0.3], alpha: clamp(v.muzzle / 0.06, 0, 1),
        alphaTest: 0, additive: 1, depth: false,
      }], rightX, rightZ);
    }

    gl.depthMask(true);
  }

  function dist2(x, z, eye) {
    return Math.hypot(x - eye[0], z - eye[2]);
  }

  // ---------- 绘制静态网格 ----------
  function drawStatic(vp, eye) {
    const gl = glView.gl;
    const L = glView.loc;
    const prog = glView.staticProg;
    gl.useProgram(prog);
    gl.uniformMatrix4fv(L.sVP, false, vp);
    gl.uniform3f(L.sCam, eye[0], eye[1], eye[2]);
    gl.uniform3f(L.sLight, 0.42, 0.86, 0.28);
    gl.uniform3f(L.sFogColor, FOG_COLOR[0], FOG_COLOR[1], FOG_COLOR[2]);
    gl.uniform1f(L.sFogNear, FOG_NEAR);
    gl.uniform1f(L.sFogFar, FOG_FAR);
    gl.uniform1i(L.sTex, 0);
    gl.activeTexture(gl.TEXTURE0);

    const meshes = [
      [glView.wallMesh, glView.textures.wall],
      [glView.floorMesh, glView.textures.floor],
      [glView.ceilMesh, glView.textures.ceiling],
    ];
    for (const [mesh, tex] of meshes) {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.bindBuffer(gl.ARRAY_BUFFER, mesh.pos);
      gl.enableVertexAttribArray(L.sPos);
      gl.vertexAttribPointer(L.sPos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, mesh.nrm);
      gl.enableVertexAttribArray(L.sNrm);
      gl.vertexAttribPointer(L.sNrm, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, mesh.uv);
      gl.enableVertexAttribArray(L.sUv);
      gl.vertexAttribPointer(L.sUv, 2, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLES, 0, mesh.count);
    }
  }

  // ---------- 绘制一批公告板：每张图一次 draw call，画面最多几十个实体 ----------
  function drawBillboards(vp, eye, bills, rightX, rightZ) {
    const gl = glView.gl;
    if (!bills.length) return;
    const L = glView.loc;
    const prog = glView.billProg;
    gl.useProgram(prog);
    gl.uniformMatrix4fv(L.bVP, false, vp);
    gl.uniform3f(L.bCam, eye[0], eye[1], eye[2]);
    gl.uniform3f(L.bFogColor, FOG_COLOR[0], FOG_COLOR[1], FOG_COLOR[2]);
    gl.uniform1f(L.bFogNear, FOG_NEAR);
    gl.uniform1f(L.bFogFar, FOG_FAR);
    gl.uniform1i(L.bTex, 0);
    gl.activeTexture(gl.TEXTURE0);

    gl.bindBuffer(gl.ARRAY_BUFFER, glView.billboardBuffer);
    gl.enableVertexAttribArray(L.bPos);
    gl.vertexAttribPointer(L.bPos, 3, gl.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(L.bUv);
    gl.vertexAttribPointer(L.bUv, 2, gl.FLOAT, false, 20, 12);

    const data = new Float32Array(30);
    for (const b of bills) {
      const hw = b.w / 2;
      const x0 = b.x - rightX * hw, z0 = b.z - rightZ * hw;
      const x1 = b.x + rightX * hw, z1 = b.z + rightZ * hw;
      const y0 = b.y0, y1 = b.y0 + b.h;
      // 两个三角形：左下、右下、右上 / 左下、右上、左上
      data[0] = x0; data[1] = y0; data[2] = z0; data[3] = 0; data[4] = 0;
      data[5] = x1; data[6] = y0; data[7] = z1; data[8] = 1; data[9] = 0;
      data[10] = x1; data[11] = y1; data[12] = z1; data[13] = 1; data[14] = 1;
      data[15] = x0; data[16] = y0; data[17] = z0; data[18] = 0; data[19] = 0;
      data[20] = x1; data[21] = y1; data[22] = z1; data[23] = 1; data[24] = 1;
      data[25] = x0; data[26] = y1; data[27] = z0; data[28] = 0; data[29] = 1;

      gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
      gl.bindTexture(gl.TEXTURE_2D, b.tex);
      gl.uniform3f(L.bTint, b.tint[0], b.tint[1], b.tint[2]);
      gl.uniform1f(L.bAlpha, b.alpha);
      gl.uniform1f(L.bAlphaTest, b.alphaTest || 0);
      gl.uniform1f(L.bAdditive, b.additive || 0);
      if (b.additive) {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
        gl.depthMask(false);
      } else {
        gl.disable(gl.BLEND);
        gl.depthMask(true);
      }
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }
    gl.disable(gl.BLEND);
    gl.depthMask(true);
  }

  // ---------- 子弹：沿飞行方向拉长的发光条 ----------
  function drawBullets(vp, eye, list, yawV) {
    if (!list.length) return;
    const gl = glView.gl;
    const L = glView.loc;
    const prog = glView.billProg;
    gl.useProgram(prog);
    gl.uniformMatrix4fv(L.bVP, false, vp);
    gl.uniform3f(L.bCam, eye[0], eye[1], eye[2]);
    gl.uniform3f(L.bFogColor, FOG_COLOR[0], FOG_COLOR[1], FOG_COLOR[2]);
    gl.uniform1f(L.bFogNear, FOG_NEAR);
    gl.uniform1f(L.bFogFar, FOG_FAR);
    gl.uniform1i(L.bTex, 0);
    gl.uniform1f(L.bAlphaTest, 0);
    gl.uniform1f(L.bAdditive, 1);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, glView.textures.glow);
    gl.bindBuffer(gl.ARRAY_BUFFER, glView.billboardBuffer);
    gl.enableVertexAttribArray(L.bPos);
    gl.vertexAttribPointer(L.bPos, 3, gl.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(L.bUv);
    gl.vertexAttribPointer(L.bUv, 2, gl.FLOAT, false, 20, 12);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
    gl.depthMask(false);

    const rx = -Math.sin(yawV), rz = Math.cos(yawV);
    const data = new Float32Array(30);
    for (const b of list) {
      const spd = Math.hypot(b.vx, b.vy) || 1;
      const dx = b.vx / spd, dz = b.vy / spd;
      const len = Math.min(70, spd * 0.055);
      const hw = 2.2 + (b.size || 3) * 0.35;
      const y = 54;
      const ax = b.x - dx * len, az = b.y - dz * len;
      const bx = b.x + dx * len, bz = b.y + dz * len;
      const x0 = ax - rx * hw, z0 = az - rz * hw;
      const x1 = ax + rx * hw, z1 = az + rz * hw;
      const x2 = bx + rx * hw, z2 = bz + rz * hw;
      const x3 = bx - rx * hw, z3 = bz - rz * hw;
      data[0] = x0; data[1] = y; data[2] = z0; data[3] = 0; data[4] = 0.5;
      data[5] = x1; data[6] = y; data[7] = z1; data[8] = 1; data[9] = 0.5;
      data[10] = x2; data[11] = y; data[12] = z2; data[13] = 1; data[14] = 0.5;
      data[15] = x0; data[16] = y; data[17] = z0; data[18] = 0; data[19] = 0.5;
      data[20] = x2; data[21] = y; data[22] = z2; data[23] = 1; data[24] = 0.5;
      data[25] = x3; data[26] = y; data[27] = z3; data[28] = 0; data[29] = 0.5;
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
      gl.uniform3f(L.bTint, hexToRgb(b.color)[0], hexToRgb(b.color)[1], hexToRgb(b.color)[2]);
      gl.uniform1f(L.bAlpha, 0.9);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }
    gl.disable(gl.BLEND);
    gl.depthMask(true);
  }

  // ---------- 颜色解析 ----------
  function hexToRgb(hex) {
    if (!hex) return [1, 0.8, 0.3];
    if (hex[0] === '#') hex = hex.slice(1);
    if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
    const n = parseInt(hex, 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }

  // ---------- 世界坐标 → 屏幕坐标：用于血条与名字标签 ----------
  function project(x, y, z) {
    const s = camSnapshot;
    if (!s.vp) return null;
    const m = s.vp;
    const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
    const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
    const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
    if (cw <= 0.001) return null;
    const nx = cx / cw, ny = cy / cw;
    if (nx < -1.25 || nx > 1.25 || ny < -1.25 || ny > 1.25) return null;
    return {
      x: (nx * 0.5 + 0.5) * s.w,
      y: (1 - (ny * 0.5 + 0.5)) * s.h,
      dist: Math.hypot(x - s.x, z - s.z),
    };
  }

  // ---------- 视线检测：血条不穿墙 ----------
  function hasLineOfSight(ax, az, bx, bz) {
    const dx = bx - ax, dz = bz - az;
    const d = Math.hypot(dx, dz);
    const steps = Math.min(64, Math.max(2, Math.floor(d / 16)));
    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      if (GC.pointHitWalls(ax + dx * t, az + dz * t)) return false;
    }
    return true;
  }

  // ---------- 屏幕叠加层：准星、枪械模型、血条、受击暗角 ----------
  function drawOverlay(ctx, w, h, o) {
    o = o || {};
    const rec = Math.min(1, recoil * 24);

    // 受击红色暗角
    if (o.hitFlash > 0) {
      ctx.fillStyle = 'rgba(200,30,30,' + Math.min(0.5, o.hitFlash * 3) + ')';
      ctx.fillRect(0, 0, w, h);
    }

    // 暗角：让画面中心更聚焦
    if (!vignetteCache || vignetteCache.w !== w || vignetteCache.h !== h) {
      const g = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.32, w / 2, h / 2, Math.max(w, h) * 0.72);
      g.addColorStop(0, 'rgba(0,0,0,0)');
      g.addColorStop(1, 'rgba(0,0,0,0.42)');
      vignetteCache = { w, h, g };
    }
    ctx.fillStyle = vignetteCache.g;
    ctx.fillRect(0, 0, w, h);

    // 敌方血条（先画，避免压住枪和准星）
    if (o.hpEntities && o.hpEntities.length) {
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      for (const e of o.hpEntities) {
        if (e.hp !== undefined && e.hp <= 0) continue;
        if (!hasLineOfSight(camSnapshot.x, camSnapshot.z, e.x, e.y)) continue;
        const p = project(e.x, (e.height || e.r * 3.6) + 14, e.y);
        if (!p || p.dist > 1400) continue;
        const len = clamp(1500 / p.dist, 26, 88);
        const yy = p.y;
        ctx.fillStyle = 'rgba(0,0,0,0.62)';
        ctx.fillRect(p.x - len / 2, yy, len, 6);
        ctx.fillStyle = e.barColor || '#f85149';
        ctx.fillRect(p.x - len / 2, yy, len * clamp(e.hp / (e.hpMax || 100), 0, 1), 6);
        if (e.name) {
          ctx.font = 'bold 12px "Segoe UI",sans-serif';
          ctx.fillStyle = 'rgba(240,245,255,0.9)';
          ctx.fillText(e.name, p.x, yy - 4);
        }
      }
    }

    // 枪械视图模型
    if (o.weapon) drawViewmodel(ctx, w, h, o, rec);

    // 中央准星：常驻屏幕中心，连射和移动时会张开
    const cx = w / 2, cy = h / 2;
    const gap = 5 + rec * 7 + (o.moving ? 2 : 0);
    ctx.strokeStyle = 'rgba(255,255,255,0.86)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cx - gap - 8, cy); ctx.lineTo(cx - gap, cy);
    ctx.moveTo(cx + gap, cy); ctx.lineTo(cx + gap + 8, cy);
    ctx.moveTo(cx, cy - gap - 8); ctx.lineTo(cx, cy - gap);
    ctx.moveTo(cx, cy + gap); ctx.lineTo(cx, cy + gap + 8);
    ctx.stroke();
    ctx.fillStyle = 'rgba(255,255,255,0.9)';
    ctx.fillRect(cx - 1, cy - 1, 2, 2);

    // 未锁定鼠标时的操作提示
    if (o.showHint) {
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = 'bold 15px "Segoe UI","Microsoft YaHei",sans-serif';
      ctx.fillStyle = 'rgba(255,255,255,0.82)';
      ctx.fillText('点击画面 · 锁定鼠标视角', w / 2, h * 0.63);
      ctx.font = '12px "Segoe UI","Microsoft YaHei",sans-serif';
      ctx.fillStyle = 'rgba(255,255,255,0.45)';
      ctx.fillText('ESC 暂停 · V 切换上帝视角', w / 2, h * 0.63 + 24);
    }
  }

  // ---------- 枪械视图模型：屏幕右下角的 2D 手枪身 ----------
  const GUN_STYLE = {
    rifle: { body: '#2a313b', dark: '#171c24', metal: '#4a535f', accent: '#c9d1d9', barrel: 170, bh: 22, stock: '#4a3a2a' },
    shotgun: { body: '#3a2f26', dark: '#1d1712', metal: '#5a5148', accent: '#bf8700', barrel: 132, bh: 38, stock: '#5c4328' },
    cannon: { body: '#3a2327', dark: '#1d1114', metal: '#5a3a40', accent: '#da3633', barrel: 186, bh: 54, stock: '#3a2620' },
    laser: { body: '#1c2c44', dark: '#0e1726', metal: '#2f4f7a', accent: '#58a6ff', barrel: 205, bh: 16, stock: '#1a2436' },
  };

  function gunStyle(weapon) {
    const base = GUN_STYLE[weapon];
    if (base) return base;
    const cfg = (GC.WEAPONS && GC.WEAPONS[weapon]) || {};
    return {
      body: '#2d2438', dark: '#161220', metal: '#4b3b60',
      accent: cfg.bulletColor || '#ff4d6d', barrel: 195, bh: 30,
      stock: '#2a2133', glow: true,
    };
  }

  function roundRect(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function drawViewmodel(ctx, w, h, o, rec) {
    const st = gunStyle(o.weapon);
    const s = clamp(Math.min(w, h) / 640, 0.7, 2.2);
    const moving = o.moving ? 1 : 0;
    const bobX = Math.sin((o.walkT || 0)) * 9 * moving;
    const bobY = Math.abs(Math.cos((o.walkT || 0))) * 7 * moving;
    const kick = rec * 1;
    const L = st.barrel, BH = st.bh;

    ctx.save();
    ctx.translate(w * 0.655 + bobX, h - 6 * s + bobY + kick * 18);
    ctx.scale(s, s);
    ctx.rotate(-0.045 - kick * 0.02);
    ctx.translate(kick * 26, kick * 16);

    const barrelTop = -60;
    const bc = barrelTop + BH / 2;

    // 枪托贴肩
    ctx.fillStyle = st.stock;
    roundRect(ctx, 78, -56, 116, 66, 8); ctx.fill();
    // 机匣主体
    ctx.fillStyle = st.body;
    roundRect(ctx, -46, -74, 164, 80, 10); ctx.fill();
    // 上导轨
    ctx.fillStyle = st.dark;
    roundRect(ctx, -6, -92, 122, 18, 5); ctx.fill();
    // 枪管
    ctx.fillStyle = st.dark;
    roundRect(ctx, -L, barrelTop, L - 20, BH, BH / 2); ctx.fill();
    // 枪口制退器
    ctx.fillStyle = st.metal;
    roundRect(ctx, -L - 26, barrelTop - 6, 30, BH + 12, 6); ctx.fill();
    // 下护木
    ctx.fillStyle = st.body;
    roundRect(ctx, -L + 34, -20, L * 0.55, 22, 8); ctx.fill();
    // 弹匣
    ctx.fillStyle = st.dark;
    ctx.beginPath();
    ctx.moveTo(4, 2); ctx.lineTo(70, 2); ctx.lineTo(58, 74); ctx.lineTo(-4, 74);
    ctx.closePath(); ctx.fill();
    // 握把
    ctx.fillStyle = st.dark;
    roundRect(ctx, 88, 4, 34, 68, 9); ctx.fill();
    // 顶部高光
    ctx.fillStyle = st.metal;
    roundRect(ctx, -40, -70, 152, 6, 3); ctx.fill();
    // 枪管发光条：激光与合成武器
    if (st.glow || o.weapon === 'laser') {
      ctx.globalCompositeOperation = 'lighter';
      ctx.strokeStyle = st.accent;
      ctx.globalAlpha = 0.55;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(-L + 6, bc);
      ctx.lineTo(-70, bc);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
    }

    // 枪口火光
    if (o.muzzle > 0) {
      const m = clamp(o.muzzle / 0.06, 0, 1);
      ctx.globalCompositeOperation = 'lighter';
      const fx = -L - 30, fy = bc;
      const grd = ctx.createRadialGradient(fx, fy, 0, fx, fy, 46 * m);
      grd.addColorStop(0, 'rgba(255,255,220,' + 0.95 * m + ')');
      grd.addColorStop(0.35, 'rgba(255,190,80,' + 0.7 * m + ')');
      grd.addColorStop(1, 'rgba(255,120,30,0)');
      ctx.fillStyle = grd;
      ctx.beginPath(); ctx.arc(fx, fy, 46 * m, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = 'rgba(255,230,160,' + 0.8 * m + ')';
      ctx.lineWidth = 3;
      ctx.beginPath();
      for (let i = 0; i < 4; i++) {
        const a = i * Math.PI / 2 + 0.4;
        ctx.moveTo(fx + Math.cos(a) * 10, fy + Math.sin(a) * 10);
        ctx.lineTo(fx + Math.cos(a) * 38 * m, fy + Math.sin(a) * 38 * m);
      }
      ctx.stroke();
      ctx.globalCompositeOperation = 'source-over';
    }

    ctx.restore();
  }

  // ---------- 视角输入：鼠标移动量 → 朝向/俯仰 ----------
  function look(dx, dy) {
    const sens = 0.0022;
    yaw += dx * sens;
    pitch = clamp(pitch - dy * sens, -0.95, 0.95);
  }

  // ---------- 生命周期：进入/离开第一人称，锁定状态同步 ----------
  function enter(seedYaw) {
    yaw = seedYaw || 0;
    pitch = 0;
    recoil = 0;
  }

  function setActive(on) {
    if (!glView) return;
    if (active === on) return;
    active = on;
    glView.canvas.style.display = on ? 'block' : 'none';
    if (!on) { pitch = 0; recoil = 0; }
  }

  function resize(w, h) {
    if (!glView) return;
    if (glView.canvas.width !== w) glView.canvas.width = w;
    if (glView.canvas.height !== h) glView.canvas.height = h;
    vignetteCache = null;
  }

  function addRecoil(amount) {
    recoil = Math.min(2.2, recoil + (amount || 0.012));
  }
  function getRecoil() { return recoil; }
  function getYaw() { return yaw; }
  function setYaw(v) { yaw = v; }
  function getPitch() { return pitch; }
  function isLocked() { return locked; }
  function setLocked(v) { locked = !!v; }
  function isActive() { return active; }

  // ---------- 对外接口 ----------
  root.FPS3D = {
    init, resize, render, drawOverlay, project,
    enter, setActive, isActive,
    look, addRecoil, getRecoil,
    getYaw, setYaw, getPitch,
    isLocked, setLocked,
    get available() { return available; },
  };
})(window);
