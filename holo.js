/* ---- Landing page: the holographic screen ----
   The project pictures sit on the inside of a cylinder that wraps around the
   intro. It is drawn with plain WebGL2 (no library) on a canvas behind the page.

   Three things work together:
     #holoCanvas  the picture wall, a faint grid behind it and some floating dust
     #holoHits    invisible links laid exactly over the pictures, for the mouse and touch
     #holoList    one ordinary link per project, for keyboards and screen readers
                  (and shown as a plain row of thumbnails if WebGL2 is missing)

   Pictures come from data/projects.js. The same per project overrides apply:
     showcaseFit:      'cover' or 'contain'
     showcasePosition: which part stays in view when cropped, e.g. 'center 30%' */
(function () {
  'use strict';

  /* ---- Things worth tweaking ---- */
  const FIRST      = 'centrifuge';  // the wall starts from this project
  const COLS       = 9;             // pictures per turn of the cylinder
  // Which part of the list each row shows, as [first project, turned by this many
  // pictures]. The middle three rows cover every project once (up to 27 of them)
  // and the turns keep repeats on opposite sides of the viewer.
  const LAYOUT     = [[9, 4], [0, 0], [9, 0], [PROJECTS.length > 18 ? 18 : 0, 4], [9, 6]];
  const DRIFT      = 0.045;         // idle spin, radians per second
  const CAM_Z      = 0.35;          // how far back from the middle the viewer stands
  const ROWS       = LAYOUT.length;  // the outer two only show on tall screens
  const TILE_ASPECT = 16 / 10;
  const TEX_W = 768, TEX_H = 480;

  const TAU    = Math.PI * 2;
  const STEP   = TAU / COLS;
  const TILE_W = STEP * 0.96;
  const TILE_H = TILE_W / TILE_ASPECT;
  const ROW_H  = TILE_H + STEP * 0.04;
  const MAX_Y  = ROW_H * 0.8;

  const start = Math.max(0, PROJECTS.findIndex(p => p.id === FIRST));
  const items = PROJECTS.slice(start).concat(PROJECTS.slice(0, start));
  const href  = p => `project.html?id=${encodeURIComponent(p.id)}`;

  const root   = document.documentElement;
  const canvas = document.getElementById('holoCanvas');
  const hits   = document.getElementById('holoHits');
  const list   = document.getElementById('holoList');
  const intro  = document.querySelector('.hero-content');

  /* ---- Links ---- */
  const listLinks = items.map(p => {
    const li = document.createElement('li');
    const a  = document.createElement('a');
    a.href = href(p);
    a.textContent = p.title;
    li.appendChild(a);
    list.appendChild(li);
    return a;
  });

  function useFallback() {
    root.classList.remove('holo-on');
    canvas.hidden = hits.hidden = true;
    items.forEach((p, i) => {
      if (listLinks[i].querySelector('img')) return;
      const img = document.createElement('img');
      img.src = p.thumbnail;
      img.alt = '';
      img.loading = 'lazy';
      listLinks[i].prepend(img);
    });
  }

  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, powerPreference: 'low-power' });
  if (!gl) { useFallback(); return; }
  root.classList.add('holo-on');

  const tiles = [];
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const a = document.createElement('a');
      const item = ((c + LAYOUT[r][1]) % COLS + LAYOUT[r][0]) % items.length;
      a.className = 'holo-hit';
      a.href = href(items[item]);
      a.tabIndex = -1;
      a.draggable = false;
      a.dataset.tile = tiles.length;
      a.style.display = 'none';
      hits.appendChild(a);
      tiles.push({
        a, item, row: r, shown: false, hover: 0,
        angle: (c + (r % 2) * 0.5) * STEP,
        y: ((ROWS - 1) / 2 - r) * ROW_H
      });
    }
  }

  /* ---- Shaders ---- */
  const COMMON = `
    precision highp float;
    uniform mat4 uView;
    uniform vec2 uWall;              // spin, height
    uniform float uTime;
    uniform float uDark;             // 1 dark theme, 0 light
    uniform vec3 uBg, uAccent;
    uniform vec4 uMask;              // the intro text: centre and half size, in pixels
    uniform float uFeather, uMaskOn;
    float wrap(float a) { return mod(a + 3.14159265, 6.2831853) - 3.14159265; }`;
  const FRAG_COMMON = `
    out vec4 outColor;
    float introMask() {
      vec2 q = abs(gl_FragCoord.xy - uMask.xy) - uMask.zw;
      float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
      return uMaskOn * (1.0 - smoothstep(-0.1 * uFeather, uFeather, d));
    }
    vec3 rainbow(float t) { return 0.5 + 0.5 * cos(6.2831853 * (t + vec3(0.0, 0.33, 0.62))); }`;

  const SOURCES = {
    tile: [`#version 300 es
      ${COMMON}
      layout(location=0) in vec2 aUv;
      layout(location=1) in vec3 aTile;   // angle, height, picture
      layout(location=2) in vec2 aState;  // hover, loaded
      out vec2 vUv; out vec2 vWall;
      flat out float vLayer; flat out vec2 vState;
      void main() {
        float grow = 1.0 + 0.045 * aState.x;
        float a = aTile.x + (aUv.x - 0.5) * ${TILE_W.toFixed(5)} * grow;
        float y = aTile.y + (0.5 - aUv.y) * ${TILE_H.toFixed(5)} * grow;
        float r = 1.0 - 0.07 * aState.x + 0.010 * sin(a * 3.0 + y * 4.0 + uTime * 0.7);
        float s = a + uWall.x;
        gl_Position = uView * vec4(sin(s) * r, y + uWall.y, -cos(s) * r, 1.0);
        vUv = aUv; vWall = vec2(a, y); vLayer = aTile.z; vState = aState;
      }`, `#version 300 es
      ${COMMON}
      precision highp sampler2DArray;
      ${FRAG_COMMON}
      uniform sampler2DArray uTex;
      in vec2 vUv; in vec2 vWall;
      flat in float vLayer; flat in vec2 vState;
      void main() {
        // Rounded edge
        vec2 p = (vUv - 0.5) * vec2(${TILE_ASPECT.toFixed(3)}, 1.0);
        vec2 q = abs(p) - vec2(${(TILE_ASPECT / 2).toFixed(3)}, 0.5) + 0.05;
        float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - 0.05;
        float px = fwidth(d) + 1e-5;
        float shape = 1.0 - smoothstep(-px, 0.0, d);
        if (shape <= 0.0) discard;

        float m = introMask();
        float hover = vState.x;

        // Picture, with the colours pulled slightly apart like a projection
        float split = 0.0016 * (1.0 - hover);
        float soft = m * 5.0;
        vec3 c;
        c.r = texture(uTex, vec3(vUv + vec2(split, 0.0), vLayer), soft).r;
        c.g = texture(uTex, vec3(vUv, vLayer), soft).g;
        c.b = texture(uTex, vec3(vUv - vec2(split, 0.0), vLayer), soft).b;

        vec3 sheen = rainbow(vUv.x * 0.45 - vUv.y * 0.3 + vWall.x * 0.5 + uTime * 0.04);
        float shimmer = 0.5 + 0.5 * sin(vWall.x * 9.0 + vWall.y * 6.0 - uTime * 2.0);
        c = mix(mix(uBg, uAccent, 0.18 + 0.12 * shimmer), c, vState.y);

        // Scan lines, fading out before they get fine enough to flicker
        float lines = vUv.y * 110.0;
        float fine = 1.0 - smoothstep(0.25, 0.6, fwidth(lines));
        c *= 1.0 - (0.5 + 0.5 * cos(lines * 6.2831853)) * 0.13 * fine * (1.0 - 0.8 * hover);

        // A band of light travelling round the wall
        float band = wrap(vWall.x + vWall.y * 0.6 - uTime * 0.45);
        float light = 0.16 * exp(-band * band * 9.0);
        float glass = smoothstep(0.35, 1.0, vUv.x * 0.6 + (1.0 - vUv.y) * 0.6) * 0.10;
        c += (sheen * 0.75 + 0.25) * (light + glass * (1.0 - hover)) * mix(0.55, 0.9, uDark);
        c *= mix(1.0, 0.97 + 0.08 * hover, uDark);

        // Black border
        c *= smoothstep(0.012, 0.012 + px, -d);

        float alpha = shape * mix(0.94, 0.95, uDark);
        alpha = mix(alpha, shape, hover);
        alpha *= mix(1.0, mix(0.06, 0.10, uDark), m);
        outColor = vec4(clamp(c, 0.0, 1.0) * alpha, alpha);
      }`],

    grid: [`#version 300 es
      ${COMMON}
      layout(location=0) in vec2 aPos;    // angle, height
      out vec2 vWall;
      void main() {
        gl_Position = uView * vec4(sin(aPos.x) * 1.3, aPos.y, -cos(aPos.x) * 1.3, 1.0);
        vWall = vec2(aPos.x - uWall.x, aPos.y - uWall.y);
      }`, `#version 300 es
      ${COMMON}
      ${FRAG_COMMON}
      in vec2 vWall;
      void main() {
        vec2 g = vWall / ${(TAU / 54).toFixed(6)};
        vec2 l = abs(fract(g - 0.5) - 0.5) / fwidth(g);
        float line = 1.0 - min(min(l.x, l.y), 1.0);
        float alpha = line * 0.13;
        alpha *= 1.0 - 0.75 * introMask();
        vec3 c = mix(uAccent, rainbow(vWall.x * 0.5 + uTime * 0.04), 0.3);
        outColor = vec4(c * alpha, alpha);
      }`],

    dust: [`#version 300 es
      ${COMMON}
      uniform float uPx;
      layout(location=0) in vec4 aDust;   // angle, height, radius, seed
      out float vFade;
      void main() {
        float s = aDust.x + uWall.x + 0.05 * sin(uTime * 0.3 + aDust.w * 40.0);
        float y = mod(aDust.y + uWall.y + uTime * (0.012 + 0.02 * aDust.w) + 1.0, 2.0) - 1.0;
        gl_Position = uView * vec4(sin(s) * aDust.z, y, -cos(s) * aDust.z, 1.0);
        gl_PointSize = uPx * (1.4 + 2.2 * aDust.w) / max(gl_Position.w, 0.3);
        vFade = (1.0 - abs(y)) * (0.45 + 0.55 * sin(uTime * (0.5 + aDust.w) + aDust.w * 90.0));
      }`, `#version 300 es
      ${COMMON}
      ${FRAG_COMMON}
      in float vFade;
      void main() {
        float d = length(gl_PointCoord - 0.5) * 2.0;
        float alpha = max(vFade, 0.0) * (1.0 - smoothstep(0.2, 1.0, d)) * 0.7 * (1.0 - 0.8 * introMask());
        outColor = vec4(uAccent * alpha, alpha);
      }`]
  };

  let P;                  // GL programs and buffers, rebuilt if the context is lost
  let loadRun = 0;
  const ready = items.map(() => 0);
  const loaded = items.map(() => false);
  const stateData = new Float32Array(tiles.length * 2);

  function program([vs, fs]) {
    const prog = gl.createProgram();
    [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]].forEach(([type, src]) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(s));
      gl.attachShader(prog, s);
    });
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(gl.getProgramInfoLog(prog));
    const u = {};
    ['uView', 'uWall', 'uTime', 'uDark', 'uBg', 'uAccent', 'uMask', 'uFeather', 'uMaskOn', 'uTex', 'uPx']
      .forEach(n => { u[n] = gl.getUniformLocation(prog, n); });
    return { prog, u };
  }

  function attrib(data, loc, size, divisor, usage) {
    const b = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, data, usage || gl.STATIC_DRAW);
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(loc, divisor || 0);
    return b;
  }

  function buildScene() {
    P = { tile: program(SOURCES.tile), grid: program(SOURCES.grid), dust: program(SOURCES.dust) };

    // One curved sheet, drawn once per picture
    const NX = 24, NY = 14, sheet = [];
    for (let y = 0; y < NY; y++) for (let x = 0; x < NX; x++) {
      const a = [x / NX, y / NY], b = [(x + 1) / NX, y / NY], c = [x / NX, (y + 1) / NY], d = [(x + 1) / NX, (y + 1) / NY];
      sheet.push(...a, ...b, ...c, ...c, ...b, ...d);
    }
    P.tile.count = sheet.length / 2;
    P.tile.vao = gl.createVertexArray();
    gl.bindVertexArray(P.tile.vao);
    attrib(new Float32Array(sheet), 0, 2);
    attrib(new Float32Array(tiles.flatMap(t => [t.angle, t.y, t.item])), 1, 3, 1);
    P.state = attrib(stateData, 2, 2, 1, gl.DYNAMIC_DRAW);

    const ring = [];
    for (let i = 0; i <= 72; i++) ring.push(i / 72 * TAU, -2.2, i / 72 * TAU, 2.2);
    P.grid.count = ring.length / 2;
    P.grid.vao = gl.createVertexArray();
    gl.bindVertexArray(P.grid.vao);
    attrib(new Float32Array(ring), 0, 2);

    const dust = [];
    for (let i = 0; i < 160; i++) dust.push(Math.random() * TAU, Math.random() * 2, 0.45 + Math.random() * 0.45, Math.random());
    P.dust.count = 160;
    P.dust.vao = gl.createVertexArray();
    gl.bindVertexArray(P.dust.vao);
    attrib(new Float32Array(dust), 0, 4);
    gl.bindVertexArray(null);

    P.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, P.tex);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, Math.floor(Math.log2(TEX_W)) + 1, gl.RGBA8, TEX_W, TEX_H, items.length);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
    if (aniso) gl.texParameterf(gl.TEXTURE_2D_ARRAY, aniso.TEXTURE_MAX_ANISOTROPY_EXT, 4);

    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    loadPictures();
  }

  /* ---- Pictures ---- */
  const paint = document.createElement('canvas');
  paint.width = TEX_W; paint.height = TEX_H;
  const ctx = paint.getContext('2d');
  const tiny = document.createElement('canvas');
  tiny.width = 16; tiny.height = 10;

  // 'center 30%' and friends to a pair of 0..1 fractions
  function position(str) {
    const words = { left: 0, top: 0, center: 0.5, right: 1, bottom: 1 };
    const v = (str || 'center').split(/\s+/).map(s => s in words ? words[s] : parseFloat(s) / 100);
    return [v[0], v.length > 1 ? v[1] : 0.5];
  }

  function place(c, img, w, h, fit, pos) {
    const s = Math[fit === 'cover' ? 'max' : 'min'](w / img.naturalWidth, h / img.naturalHeight);
    const iw = img.naturalWidth * s, ih = img.naturalHeight * s;
    c.drawImage(img, (w - iw) * pos[0], (h - ih) * pos[1], iw, ih);
  }

  function paintPicture(p, img) {
    const ratio = img.naturalWidth / img.naturalHeight;
    // A photo close to the tile's shape fills it; anything much taller or
    // wider is shown whole over a blurred, darkened copy of itself.
    const fit = p.showcaseFit || (ratio > TILE_ASPECT / 1.3 && ratio < TILE_ASPECT * 1.3 ? 'cover' : 'contain');
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#111';
    ctx.fillRect(0, 0, TEX_W, TEX_H);
    if (fit === 'contain') {
      place(tiny.getContext('2d'), img, 16, 10, 'cover', [0.5, 0.5]);
      ctx.drawImage(tiny, 0, 0, TEX_W, TEX_H);
      ctx.fillStyle = 'rgba(0,0,0,0.42)';
      ctx.fillRect(0, 0, TEX_W, TEX_H);
    }
    place(ctx, img, TEX_W, TEX_H, fit, position(p.showcasePosition));

    const g = ctx.createLinearGradient(0, TEX_H - 150, 0, TEX_H);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(1, 'rgba(0,0,0,0.8)');
    ctx.fillStyle = g;
    ctx.fillRect(0, TEX_H - 150, TEX_W, 150);
    let size = 40;
    do { ctx.font = `600 ${size}px "Playfair Display", Georgia, serif`; }
    while (ctx.measureText(p.title).width > TEX_W - 72 && --size > 20);
    ctx.fillStyle = '#fff';
    ctx.fillText(p.title, 36, TEX_H - 34);
  }

  const fontReady = Promise.race([
    document.fonts.load('600 40px "Playfair Display"').catch(() => {}),
    new Promise(r => setTimeout(r, 1500))
  ]);

  async function loadPictures() {
    const run = ++loadRun;
    loaded.fill(false);
    ready.fill(0);
    await fontReady;
    // Whatever is facing the visitor first, the rest a few at a time
    const facing = i => Math.min(...tiles.filter(t => t.item === i)
      .map(t => Math.abs(wrap(t.angle + rot)) + Math.abs(t.y) * 0.8));
    const queue = items.map((_, i) => i).sort((a, b) => facing(a) - facing(b));
    const worker = async () => {
      while (queue.length && run === loadRun) {
        const i = queue.shift();
        const img = new Image();
        img.src = items[i].thumbnail;
        try { await img.decode(); } catch (e) { continue; }
        if (run !== loadRun || gl.isContextLost()) return;
        paintPicture(items[i], img);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, P.tex);
        gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, i, TEX_W, TEX_H, 1, gl.RGBA, gl.UNSIGNED_BYTE, paint);
        gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
        loaded[i] = true;
        wake();
      }
    };
    worker(); worker(); worker();
  }

  /* ---- State ---- */
  const wrap = a => a - TAU * Math.round(a / TAU);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  let W = 1, H = 1, tanX = 1, tanY = 1, scale = 1, quality = 1;
  let rot = -STEP * 0.5, wallY = 0;             // where the wall is
  let vel = 0, velY = 0, direction = -1;        // how it is moving
  let lookX = 0, lookY = 0, aimX = 0, aimY = 0; // the viewer leaning with the pointer
  let hovered = -1, focused = -1, peek = false, press = null, time = 0;
  let dark = 1, maskOn = 1;
  const mask = [0, 0, 1, 1];
  const cam = new Float32Array(16);
  const eye = { x: 0, y: 0, cy: 1, sy: 0, cp: 1, sp: 0 };
  const theme = { bg: [0, 0, 0], accent: [0, 0, 0], now: null };

  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  let calm = motion.matches;
  motion.addEventListener('change', () => { calm = motion.matches; vel = velY = 0; wake(); });

  function readTheme() {
    const css = getComputedStyle(root);
    const rgb = name => {
      const n = parseInt(css.getPropertyValue(name).trim().slice(1), 16);
      return [n >> 16 & 255, n >> 8 & 255, n & 255].map(v => v / 255);
    };
    theme.bg = rgb('--bg');
    theme.accent = rgb('--accent');
    theme.dark = root.getAttribute('data-theme') === 'dark' ? 1 : 0;
    if (!theme.now) { theme.now = { bg: theme.bg.slice(), accent: theme.accent.slice() }; dark = theme.dark; }
    wake();
  }

  function resize() {
    W = root.clientWidth;
    H = window.innerHeight;
    scale = Math.min(window.devicePixelRatio || 1, 1.5) * quality;
    canvas.width  = Math.round(W * scale);
    canvas.height = Math.round(H * scale);
    // Narrow screens see further up and down so the curve still reads
    const aspect = W / H;
    tanY = clamp(0.36 / aspect, 0.49, 0.73);
    tanX = tanY * aspect;
    measureIntro();
  }

  function measureIntro() {
    const r = intro.getBoundingClientRect();
    mask[0] = (r.left + r.right) / 2;
    mask[1] = H - (r.top + r.bottom) / 2;
    mask[2] = r.width / 2 + 6;
    mask[3] = r.height / 2 + 6;
    wake();
  }

  /* ---- Camera ---- */
  function updateCamera() {
    const yaw = lookX * 0.07, pitch = lookY * 0.045;
    eye.x = lookX * 0.07;
    eye.y = lookY * 0.05;
    eye.cy = Math.cos(yaw); eye.sy = Math.sin(yaw);
    eye.cp = Math.cos(pitch); eye.sp = Math.sin(pitch);
    const { cy, sy, cp, sp } = eye;
    // Rows of the view rotation: right, up, back
    const R = [[cy, 0, sy], [sy * sp, cp, -cy * sp], [-sy * cp, sp, cy * cp]];
    eye.R = R;
    const t = R.map(r => -(r[0] * eye.x + r[1] * eye.y + r[2] * CAM_Z));
    for (let c = 0; c < 4; c++) {
      const v = c < 3 ? [R[0][c], R[1][c], R[2][c]] : t;
      cam[c * 4]     = v[0] / tanX;
      cam[c * 4 + 1] = v[1] / tanY;
      cam[c * 4 + 2] = 0;
      cam[c * 4 + 3] = -v[2];
    }
  }

  // Screen point to the angle and height on the cylinder it lands on
  function cast(px, py) {
    const dx = (px / W * 2 - 1) * tanX, dy = (1 - py / H * 2) * tanY, R = eye.R;
    const x = R[0][0] * dx + R[1][0] * dy - R[2][0];
    const y = R[0][1] * dx + R[1][1] * dy - R[2][1];
    const z = R[0][2] * dx + R[1][2] * dy - R[2][2];
    const a = x * x + z * z, b = eye.x * x + CAM_Z * z, c = eye.x * eye.x + CAM_Z * CAM_Z - 1;
    const t = (-b + Math.sqrt(b * b - a * c)) / a;
    return { angle: Math.atan2(eye.x + x * t, -(CAM_Z + z * t)), y: eye.y + y * t };
  }

  // Cylinder point to screen pixels, or null behind the viewer
  const corner = [0, 0];
  function project(angle, y, r) {
    const X = Math.sin(angle) * r, Z = -Math.cos(angle) * r;
    const w = cam[3] * X + cam[7] * y + cam[11] * Z + cam[15];
    if (w < 0.15) return false;
    corner[0] = ((cam[0] * X + cam[4] * y + cam[8] * Z + cam[12]) / w + 1) * W / 2;
    corner[1] = (1 - (cam[1] * X + cam[5] * y + cam[9] * Z + cam[13]) / w) * H / 2;
    return true;
  }

  /* Lay each invisible link over its picture: the transform that sends a
     100px square to the picture's four corners on screen. */
  const HIT = 100;
  function placeHits() {
    for (const t of tiles) {
      const a = wrap(t.angle + rot), y = t.y + wallY, r = 1 - 0.07 * t.hover;
      let ok = Math.abs(a) < 1.6;
      let x0, y0, x1, y1, x2, y2, x3, y3;
      if (ok) ok = project(a - TILE_W / 2, y + TILE_H / 2, r); x0 = corner[0]; y0 = corner[1];
      if (ok) ok = project(a + TILE_W / 2, y + TILE_H / 2, r); x1 = corner[0]; y1 = corner[1];
      if (ok) ok = project(a + TILE_W / 2, y - TILE_H / 2, r); x2 = corner[0]; y2 = corner[1];
      if (ok) ok = project(a - TILE_W / 2, y - TILE_H / 2, r); x3 = corner[0]; y3 = corner[1];
      if (ok) ok = Math.max(x1, x2) > 0 && Math.min(x0, x3) < W && Math.max(y2, y3) > 0 && Math.min(y0, y1) < H;
      if (ok !== t.shown) { t.shown = ok; t.a.style.display = ok ? 'block' : 'none'; }
      if (!ok) continue;
      const dx1 = x1 - x2, dx2 = x3 - x2, sx = x0 - x1 + x2 - x3;
      const dy1 = y1 - y2, dy2 = y3 - y2, sy = y0 - y1 + y2 - y3;
      const det = dx1 * dy2 - dx2 * dy1;
      const g = (sx * dy2 - dx2 * sy) / det, h = (dx1 * sy - sx * dy1) / det;
      const n = v => (v / HIT).toFixed(6);
      t.a.style.transform = `matrix3d(${n(x1 - x0 + g * x1)},${n(y1 - y0 + g * y1)},0,${n(g)},` +
        `${n(x3 - x0 + h * x3)},${n(y3 - y0 + h * y3)},0,${n(h)},0,0,1,0,${x0.toFixed(2)},${y0.toFixed(2)},0,1)`;
    }
  }

  /* ---- Frame ---- */
  let raf = 0, last = 0, slow = 0, frames = 0;

  function wake() {
    if (!raf && !document.hidden && !gl.isContextLost()) {
      last = 0;
      raf = requestAnimationFrame(frame);
    }
  }

  // Ease towards a target; reports whether there is still a way to go
  let moving = false;
  function ease(from, to, rate, dt) {
    if (Math.abs(to - from) < 0.0005) return to;
    moving = true;
    return from + (to - from) * (1 - Math.exp(-rate * dt));
  }

  function frame(now) {
    raf = 0;
    const gap = last ? now - last : 16;
    const dt = Math.min(gap / 1000, 0.05);
    last = now;
    moving = false;
    if (!calm) time += dt;

    if (focused >= 0) {
      // Keyboard: bring the focused picture to the middle
      const t = tiles[focused];
      const turn = rot + wrap(-t.angle - rot);
      rot = calm ? turn : ease(rot, turn, 6, dt);
      wallY = calm ? -t.y : ease(wallY, -t.y, 6, dt);
      vel = velY = 0;
    } else if (!(press && press.dragging)) {
      const drift = calm ? 0 : DRIFT * direction * (hovered >= 0 ? 0.25 : 1);
      vel  = calm ? 0 : vel + (drift - vel) * (1 - Math.exp(-1.5 * dt));
      velY = calm ? 0 : velY * Math.exp(-4 * dt);
      rot += vel * dt;
      wallY = clamp(wallY + velY * dt, -MAX_Y, MAX_Y);
      if (!calm || Math.abs(wallY) > MAX_Y) wallY = ease(wallY, 0, 0.5, dt);
    }

    lookX = calm ? 0 : ease(lookX, aimX, 4, dt);
    lookY = calm ? 0 : ease(lookY, aimY, 4, dt);
    maskOn = ease(maskOn, focused >= 0 ? 0 : peek ? 0.6 : 1, 7, dt);
    dark = ease(dark, theme.dark, 10, dt);
    for (const k of ['bg', 'accent']) for (let i = 0; i < 3; i++) theme.now[k][i] = ease(theme.now[k][i], theme[k][i], 10, dt);
    for (let i = 0; i < ready.length; i++) if (loaded[i]) ready[i] = ease(ready[i], 1, 4, dt);
    tiles.forEach((t, i) => {
      const lit = i === focused || (i === hovered && !(press && press.dragging));
      t.hover = ease(t.hover, lit ? 1 : 0, 9, dt);
      stateData[i * 2] = t.hover;
      stateData[i * 2 + 1] = ready[t.item];
    });

    updateCamera();
    placeHits();
    draw();

    // If the graphics can't keep up, draw fewer pixels
    if (gap < 200 && ++frames > 30) {
      slow = slow * 0.96 + gap * 0.04;
      if (slow > 24 && quality > 0.55 && frames > 120) { quality *= 0.8; frames = 0; slow = 0; resize(); }
    }

    if ((!calm || moving || (press && press.dragging)) && !document.hidden && !raf) {
      raf = requestAnimationFrame(frame);
    }
  }

  function draw() {
    const bg = theme.now.bg;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(bg[0], bg[1], bg[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const use = part => {
      const u = part.u;
      gl.useProgram(part.prog);
      gl.uniformMatrix4fv(u.uView, false, cam);
      gl.uniform2f(u.uWall, rot, wallY);
      gl.uniform1f(u.uTime, time);
      gl.uniform1f(u.uDark, dark);
      gl.uniform3fv(u.uBg, bg);
      gl.uniform3fv(u.uAccent, theme.now.accent);
      gl.uniform4f(u.uMask, mask[0] * scale, mask[1] * scale, mask[2] * scale, mask[3] * scale);
      gl.uniform1f(u.uFeather, (W > 720 ? 70 : 44) * scale);
      gl.uniform1f(u.uMaskOn, maskOn);
      gl.uniform1f(u.uPx, 1.6 * scale);
      gl.bindVertexArray(part.vao);
    };

    use(P.grid);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, P.grid.count);
    use(P.tile);
    gl.bindBuffer(gl.ARRAY_BUFFER, P.state);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, stateData);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, P.tex);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, P.tile.count, tiles.length);
    use(P.dust);
    gl.drawArrays(gl.POINTS, 0, P.dust.count);
  }

  /* ---- Mouse and touch ----
     A press anywhere can become a drag. On touch, CSS touch-action leaves
     up and down swipes to the page and gives sideways ones to us. */
  window.addEventListener('pointerdown', e => {
    if (!e.isPrimary || e.button !== 0) return;
    if (e.clientX >= root.clientWidth) return;   // the scroll bar
    press = {
      id: e.pointerId, touch: e.pointerType !== 'mouse',
      x: e.clientX, y: e.clientY, dragging: false, moved: false
    };
  });

  window.addEventListener('pointermove', e => {
    if (e.pointerType === 'mouse') {
      aimX = e.clientX / W * 2 - 1;
      aimY = 1 - e.clientY / H * 2;
      wake();
    }
    if (!press || e.pointerId !== press.id) return;
    if (!press.dragging) {
      const dx = e.clientX - press.x, dy = e.clientY - press.y;
      if (press.touch ? Math.abs(dx) < 9 : Math.hypot(dx, dy) < 5) return;
      press.dragging = press.moved = true;
      root.classList.add('holo-dragging');
      if (document.activeElement && listLinks.includes(document.activeElement)) document.activeElement.blur();
      try { root.setPointerCapture(e.pointerId); } catch (err) {}
      const p = cast(e.clientX, e.clientY);
      Object.assign(press, { angle: p.angle, wy: p.y, t: e.timeStamp });
      vel = velY = 0;
      return;
    }
    // While dragging every event goes to the root, so look up what is underneath
    if (!press.touch) setPeek(document.elementFromPoint(e.clientX, e.clientY));
    // Keep the grabbed spot under the pointer
    const p = cast(e.clientX, e.clientY);
    const da = wrap(p.angle - press.angle), dy = p.y - press.wy;
    const dt = Math.max((e.timeStamp - press.t) / 1000, 0.001);
    press.angle = p.angle; press.wy = p.y; press.t = e.timeStamp;
    rot += da;
    wallY = clamp(wallY + dy, -MAX_Y, MAX_Y);
    const k = Math.min(1, dt * 25);
    vel  += (clamp(da / dt, -7, 7) - vel) * k;
    velY += (clamp(dy / dt, -3, 3) - velY) * k;
    wake();
  });

  function release(e, cancelled) {
    if (!press || e.pointerId !== press.id) return;
    const p = press;
    press = null;
    root.classList.remove('holo-dragging');
    if (p.dragging) {
      if (e.timeStamp - p.t > 90) vel = velY = 0;   // held still, then let go
      if (Math.abs(vel) > 0.1) direction = Math.sign(vel);
      dragEnded = performance.now();
    } else if (!cancelled) {
      // A click nudges that part of the wall towards the middle
      if (!calm) vel -= cast(e.clientX, e.clientY).angle * 0.7;
    }
    wake();
  }
  let dragEnded = -1e9;
  window.addEventListener('pointerup', e => release(e, false));
  window.addEventListener('pointercancel', e => release(e, true));

  // The click a browser sends at the end of a drag must not open anything.
  // (detail is 0 for keyboard clicks, which always go through.)
  window.addEventListener('click', e => {
    if (e.detail !== 0 && performance.now() - dragEnded < 60) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);

  // No text selection or picture ghost while dragging the wall
  window.addEventListener('selectstart', e => { if (press && !press.touch) e.preventDefault(); });
  window.addEventListener('dragstart', e => e.preventDefault());
  hits.addEventListener('mousedown', e => e.preventDefault());

  // Mouse over the writing or the photo: the intro fades back a little and the
  // pictures behind it come forward. Links and buttons stay solid to aim at.
  function setPeek(el) {
    const on = !!(el && el.closest && el.closest('.hero-content, .hero-photo') && !el.closest('a'));
    if (on === peek) return;
    peek = on;
    root.classList.toggle('holo-peek', on);
    wake();
  }

  window.addEventListener('pointerover', e => {
    if (e.pointerType === 'mouse' && !(press && press.dragging)) setPeek(e.target);
    const hit = e.pointerType === 'mouse' && e.target.closest && e.target.closest('.holo-hit');
    hovered = hit ? +hit.dataset.tile : -1;
    wake();
  });
  root.addEventListener('pointerleave', () => { hovered = -1; setPeek(null); aimX = aimY = 0; wake(); });

  /* ---- Keyboard ---- */
  listLinks.forEach((a, i) => {
    a.addEventListener('focus', () => {
      // Of the copies on the wall, the one needing the smallest turn
      let best = -1, cost = Infinity;
      tiles.forEach((t, n) => {
        const d = Math.abs(wrap(t.angle + rot)) + Math.abs(t.y) * 2;
        if (t.item === i && d < cost) { best = n; cost = d; }
      });
      focused = best;
      root.classList.add('holo-focus');
      wake();
    });
    a.addEventListener('blur', () => { focused = -1; root.classList.remove('holo-focus'); wake(); });
  });

  /* ---- Housekeeping ---- */
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { cancelAnimationFrame(raf); raf = 0; } else wake();
  });
  canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); cancelAnimationFrame(raf); raf = 0; });
  canvas.addEventListener('webglcontextrestored', () => { buildScene(); wake(); });
  window.addEventListener('resize', resize);
  window.addEventListener('scroll', measureIntro, { passive: true });
  new ResizeObserver(measureIntro).observe(intro);
  document.querySelector('.hero').addEventListener('animationend', measureIntro);
  new MutationObserver(readTheme).observe(root, { attributes: true, attributeFilter: ['data-theme'] });

  try {
    resize();
    readTheme();
    updateCamera();
    buildScene();
  } catch (err) {
    console.warn('Holographic screen unavailable:', err);
    cancelAnimationFrame(raf);
    raf = -1;                 // keeps wake() from starting it again
    useFallback();
  }
})();
