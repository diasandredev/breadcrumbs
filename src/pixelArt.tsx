import { useEffect, useRef } from "preact/hooks";
import type { JSX } from "preact";

export type PaletteId =
  | "espresso"
  | "nordic"
  | "carbon"
  | "matcha"
  | "latte"
  | "auto";

export type ConcretePaletteId = Exclude<PaletteId, "auto">;
export type AgentSpriteKind = "oc" | "cc" | "pi" | "agy" | "openbot";

export interface PaletteOption {
  id: PaletteId;
  label: string;
  description: string;
  swatches: [string, string, string];
}

export const PALETTE_OPTIONS: PaletteOption[] = [
  {
    id: "espresso",
    label: "1. Graphite & Chalk",
    description: "Neutral graphite + monochrome chalk + mint (Default)",
    swatches: ["#16191d", "#e2e8f0", "#34d399"],
  },
  {
    id: "nordic",
    label: "2. Nordic Pine & Slate",
    description: "Cold slate + Nordic teal + mint",
    swatches: ["#121a1d", "#2dd4bf", "#34d399"],
  },
  {
    id: "carbon",
    label: "3. Carbon & Ice",
    description: "Matte graphite + ice blue + emerald",
    swatches: ["#111418", "#60a5fa", "#4ade80"],
  },
  {
    id: "matcha",
    label: "4. Stone & Matcha",
    description: "Olive stone + matcha leaf + sage",
    swatches: ["#161916", "#86efac", "#5eead4"],
  },
  {
    id: "latte",
    label: "5. Latte Paper (Light)",
    description: "Tactile light mode on cream paper + espresso ink",
    swatches: ["#f3efe6", "#3a322c", "#157347"],
  },
  {
    id: "auto",
    label: "Auto (System)",
    description: "Switches between Graphite & Chalk (Dark) and Latte Paper (Light)",
    swatches: ["#16191d", "#e2e8f0", "#f3efe6"],
  },
];

const MUG_BGS: Record<ConcretePaletteId, RGB> = {
  espresso: [15, 17, 20],
  nordic: [11, 16, 18],
  carbon: [10, 12, 15],
  matcha: [14, 16, 14],
  latte: [235, 229, 216],
};

// ============================================================================
// Minimal Browser-Native Codixel Core (Zero Node builtins)
// ============================================================================
type RGB = [number, number, number];
type ColorInput = number | RGB;

const clamp = (v: number, a = 0, b = 1): number => (v < a ? a : v > b ? b : v);

const rgb = (r: number, g: number, b: number): number =>
  (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;

const col = (c: ColorInput): number =>
  typeof c === "number" ? c : rgb(c[0] | 0, c[1] | 0, c[2] | 0);

const unpack = (c: number): RGB => [c & 255, (c >>> 8) & 255, (c >>> 16) & 255];

const mix = (a: RGB, b: RGB, u: number): RGB => {
  const t = clamp(u);
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
};

const ramp = (cols: RGB[], u: number): RGB => {
  const scaled = clamp(u) * (cols.length - 1);
  const i = Math.min(cols.length - 2, Math.floor(scaled));
  return mix(cols[i], cols[i + 1], scaled - i);
};

const BT = new Float32Array(
  [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(
    (v) => (v + 0.5) / 16
  )
);

const bt = (x: number, y: number): number => BT[((y & 3) << 2) | (x & 3)];

const ditherIndex = (
  v: number,
  n: number,
  x: number,
  y: number,
  width = 0.35
): number => {
  const scaled = clamp(v, 0, 0.9999) * (n - 1);
  let k = Math.floor(scaled);
  const f = scaled - k;
  if ((f - (1 - width)) / width > bt(x, y)) k++;
  return Math.min(n - 1, k);
};

const band = (
  v: number,
  n: number,
  x: number,
  y: number,
  strip = 1 / 3
): number => {
  const f = clamp(v) * (n - 1);
  const k = Math.floor(f);
  const fr = f - k;
  return Math.min(n - 1, k + (bt(x, y) < clamp((fr - 0.5) / strip + 0.5) ? 1 : 0));
};

const hsl = (h: number, s: number, l: number): RGB => {
  const hn = (((h % 360) + 360) % 360) / 60;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs((hn % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] =
    hn < 1
      ? [c, x, 0]
      : hn < 2
      ? [x, c, 0]
      : hn < 3
      ? [0, c, x]
      : hn < 4
      ? [0, x, c]
      : hn < 5
      ? [x, 0, c]
      : [c, 0, x];
  return [
    Math.round((r + m) * 255),
    Math.round((g + m) * 255),
    Math.round((b + m) * 255),
  ];
};

const hueRamp = (
  n: number,
  opt: {
    hue?: number;
    shift?: number;
    sat?: number;
    satDrop?: number;
    light?: [number, number];
  } = {}
): number[] => {
  const hue = opt.hue ?? 110;
  const shift = opt.shift ?? 60;
  const sat = opt.sat ?? 0.55;
  const drop = opt.satDrop ?? 0.35;
  const [l0, l1] = opt.light ?? [0.12, 0.62];
  const toward = (h: number, target: number, amt: number) => {
    const d = ((target - h + 540) % 360) - 180;
    return h + Math.sign(d) * Math.min(Math.abs(d), amt);
  };
  return Array.from({ length: n }, (_, i) => {
    const t = n > 1 ? i / (n - 1) : 0.5;
    const e = Math.abs(2 * t - 1);
    const h = toward(hue, t < 0.5 ? 240 : 60, shift * e);
    return col(hsl(h, sat * (1 - drop * e), l0 + (l1 - l0) * t));
  });
};

const hash = (a: number, b: number, s = 0): number => {
  let h =
    Math.imul(a | 0, 374761393) +
    Math.imul(b | 0, 668265263) +
    Math.imul(s | 0, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

const noise = (x: number, y: number, s = 0): number => {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const a = hash(ix, iy, s);
  const b = hash(ix + 1, iy, s);
  const c = hash(ix, iy + 1, s);
  const d = hash(ix + 1, iy + 1, s);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
};

const fbm = (x: number, y: number, oct = 4, s = 0): number => {
  let v = 0;
  let amp = 0.5;
  let f = 1;
  let sum = 0;
  for (let i = 0; i < oct; i++) {
    v += noise(x * f, y * f, s + i * 17) * amp;
    sum += amp;
    amp *= 0.5;
    f *= 2;
  }
  return v / sum;
};

class Buf {
  w: number;
  h: number;
  px: Uint32Array;
  ox = 0;
  oy = 0;

  constructor(w: number, h: number) {
    this.w = w;
    this.h = h;
    this.px = new Uint32Array(w * h);
  }

  clear(c: ColorInput = 0): void {
    this.px.fill(c ? col(c) : 0);
  }

  put(i: number, c: number): void {
    this.px[i] = c;
  }

  pset(x: number, y: number, c: ColorInput): void {
    const rx = Math.round(x) - this.ox;
    const ry = Math.round(y) - this.oy;
    if (rx < 0 || ry < 0 || rx >= this.w || ry >= this.h) return;
    this.put(ry * this.w + rx, col(c));
  }

  sprite(s: Buf, x: number, y: number): void {
    for (let j = 0; j < s.h; j++) {
      for (let i = 0; i < s.w; i++) {
        const c = s.px[j * s.w + i];
        if (c >>> 24) this.pset(x + i, y + j, c);
      }
    }
  }
}

const smoothMask = (
  m: Uint8Array,
  w: number,
  h: number,
  passes = 1
): Uint8Array => {
  const g = (a: Uint8Array, x: number, y: number) =>
    x < 0 || y < 0 || x >= w || y >= h ? 0 : a[y * w + x];
  let cur: Uint8Array = Uint8Array.from(m);
  for (let pass = 0; pass < passes; pass++) {
    const ero = new Uint8Array(w * h);
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        ero[y * w + x] =
          g(cur, x, y) &&
          g(cur, x - 1, y) &&
          g(cur, x + 1, y) &&
          g(cur, x, y - 1) &&
          g(cur, x, y + 1)
            ? 1
            : 0;
      }
    }
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        out[y * w + x] =
          g(cur, x, y) &&
          (g(ero, x, y) ||
            g(ero, x - 1, y) ||
            g(ero, x + 1, y) ||
            g(ero, x, y - 1) ||
            g(ero, x, y + 1))
            ? 1
            : 0;
      }
    }
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (!out[y * w + x]) continue;
        const l = g(out, x - 1, y);
        const r = g(out, x + 1, y);
        const u = g(out, x, y - 1);
        const d = g(out, x, y + 1);
        if (l + r + u + d <= 1 || (l && r && !u && !d) || (u && d && !l && !r)) {
          out[y * w + x] = 0;
        }
      }
    }
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        if (
          !out[y * w + x] &&
          g(out, x - 1, y) +
            g(out, x + 1, y) +
            g(out, x, y - 1) +
            g(out, x, y + 1) >=
            3
        ) {
          out[y * w + x] = 1;
        }
      }
    }
    cur = out;
  }
  return cur;
};

const selout = (
  buf: Buf,
  lit: ColorInput,
  shade: ColorInput,
  dir: [number, number] = [-1, -1]
): Buf => {
  const [dx, dy] = dir;
  const W = buf.w + 2;
  const H = buf.h + 2;
  const out = new Buf(W, H);
  for (let y = 0; y < buf.h; y++) {
    for (let x = 0; x < buf.w; x++) {
      out.px[(y + 1) * W + x + 1] = buf.px[y * buf.w + x];
    }
  }
  const src = out.px.slice();
  const s = (x: number, y: number) =>
    x >= 0 && y >= 0 && x < W && y < H && (src[y * W + x] >>> 24) > 0;
  const cl = col(lit);
  const cs = col(shade);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (s(x, y)) continue;
      const away = Boolean((dx && s(x - dx, y)) || (dy && s(x, y - dy)));
      const toward = Boolean((dx && s(x + dx, y)) || (dy && s(x, y + dy)));
      if (away || toward) out.px[y * W + x] = away && !toward ? cl : cs;
    }
  }
  return out;
};

interface SmokeOpts {
  cols: RGB[];
  alpha: number[];
  height: number;
  width: number;
  speed: number;
  sway: number;
  swayAmp: number;
  warp: number;
  calm: number;
}

class Smoke {
  private o: Required<SmokeOpts> & {
    fx: number;
    fy: number;
    rough: number;
    cut: number;
    gain: number;
    dither: number;
  };
  private rgbCols: RGB[];
  private pal: number[];

  constructor(opt: SmokeOpts) {
    this.o = {
      fx: 0.12,
      fy: 0.09,
      rough: 1.3,
      cut: 0.02,
      gain: 1.1,
      dither: 0.5,
      ...opt,
    };
    this.rgbCols = this.o.alpha.map((_, i) =>
      ramp(
        this.o.cols,
        this.o.alpha.length > 1 ? i / (this.o.alpha.length - 1) : 0
      ).map(Math.round) as RGB
    );
    this.pal = this.rgbCols.map(col);
  }

  private value(dx: number, h: number): number {
    return 0.8 - h * 0.5 - dx * dx * 0.65 - Math.max(0, h - 0.4) * 0.9;
  }

  private profile(h: number): number {
    return h < -0.02 ? 0 : 0.8 + h * 5.5;
  }

  draw(buf: Buf, x: number, ground: number, t: number): void {
    const o = this.o;
    const n = this.pal.length;
    const top = ground - o.height * 1.35;
    const bot = ground + o.height * 0.12;
    let wide = 0;
    for (let k = 0; k <= 16; k++) {
      wide = Math.max(wide, this.profile(-0.12 + (k / 16) * 1.47));
    }
    const reach = o.width * wide * 1.6 + o.swayAmp + o.warp;
    const X0 = Math.max(buf.ox, Math.floor(x - reach));
    const X1 = Math.min(buf.ox + buf.w - 1, Math.ceil(x + reach));
    const Y0 = Math.max(buf.oy, Math.floor(top));
    const Y1 = Math.min(buf.oy + buf.h - 1, Math.ceil(bot));

    for (let wy = Y0; wy <= Y1; wy++) {
      const h = (ground - wy) / o.height;
      const pw = this.profile(h);
      if (pw <= 0) continue;
      const sway = (fbm(h * 1.5, t * o.sway, 2, 7) - 0.5) * o.swayAmp * h * h;
      const hw = Math.max(0.5, o.width * pw);
      for (let wx = X0; wx <= X1; wx++) {
        let sx = wx - sway;
        if (o.warp) {
          sx +=
            (fbm(
              sx * o.fx * 0.6,
              wy * o.fy * 0.6 + t * o.speed * 0.6,
              2,
              3
            ) -
              0.5) *
            o.warp *
            Math.max(0, h);
        }
        const dx = (sx - x) / hw;
        const nz = fbm(sx * o.fx, wy * o.fy + t * o.speed, 3, 1);
        const v = this.value(dx, h) + (nz - 0.5) * o.rough * (o.calm + h);
        if (v <= o.cut) continue;
        const k = ditherIndex(clamp(v * o.gain), n, wx, wy, o.dither);
        const i = (wy - buf.oy) * buf.w + wx - buf.ox;
        if (buf.px[i] >>> 24) {
          buf.put(i, col(mix(unpack(buf.px[i]), this.rgbCols[k], o.alpha[k])));
        } else {
          buf.put(
            i,
            ((Math.round(o.alpha[k] * 255) << 24) |
              (this.pal[k] & 0xffffff)) >>>
              0
          );
        }
      }
    }
  }
}

const blit = (buf: Buf, ctx: CanvasRenderingContext2D): void => {
  const bytes = new Uint8ClampedArray(buf.px.buffer.slice(0));
  ctx.putImageData(new ImageData(bytes, buf.w, buf.h), 0, 0);
};

// ============================================================================
// Approved Codixel Sprites (Toast & Crumbs Logo, 4 Agent Keycaps, Coffee Mug)
// ============================================================================
function makeToastLogo(): Buf {
  const b = new Buf(30, 30);
  const crustRamp = hueRamp(6, {
    hue: 23,
    shift: 38,
    sat: 0.74,
    light: [0.15, 0.52],
  });
  const crumbRamp = hueRamp(6, {
    hue: 41,
    shift: 30,
    sat: 0.56,
    light: [0.5, 0.88],
  });
  const butterRamp = hueRamp(4, {
    hue: 49,
    shift: 20,
    sat: 0.85,
    light: [0.6, 0.94],
  });

  const inBread = (x: number, y: number): boolean => {
    if (Math.hypot(x - 21.6, y - 19.2) < 3.1) return false;
    if (Math.hypot(x - 19.2, y - 21.8) < 2.7) return false;
    const domeL = Math.hypot((x - 8.7) / 5.7, (y - 8.3) / 4.8) <= 1.0;
    const domeR = Math.hypot((x - 17.3) / 5.7, (y - 8.3) / 4.8) <= 1.0;
    let body = false;
    if (x >= 4.5 && x <= 21.5 && y >= 8.5 && y <= 22.5) {
      if (x < 7.2 && y > 19.8) body = Math.hypot(x - 7.2, y - 19.8) <= 2.7;
      else if (x > 18.8 && y > 19.8)
        body = Math.hypot(x - 18.8, y - 19.8) <= 2.7;
      else body = true;
    }
    return domeL || domeR || body;
  };

  const mask = new Uint8Array(900);
  for (let y = 0; y < 30; y++) {
    for (let x = 0; x < 30; x++) mask[y * 30 + x] = inBread(x, y) ? 1 : 0;
  }
  const clean = smoothMask(mask, 30, 30, 1);
  const inside = (x: number, y: number) =>
    x >= 0 && y >= 0 && x < 30 && y < 30 && clean[y * 30 + x] === 1;
  const distOut = (x: number, y: number) => {
    let md = 99;
    for (let dy = -3; dy <= 3; dy++) {
      for (let dx = -3; dx <= 3; dx++) {
        if (!inside(x + dx, y + dy)) md = Math.min(md, Math.hypot(dx, dy));
      }
    }
    return md;
  };
  const pores: [number, number][] = [
    [8, 11],
    [16, 9],
    [9, 18],
    [14, 18],
    [17, 14],
  ];

  for (let y = 0; y < 30; y++) {
    for (let x = 0; x < 30; x++) {
      if (!inside(x, y)) continue;
      const d = distOut(x, y);
      const light = clamp(1.0 - ((x - 4) * 0.52 + (y - 3) * 0.62) / 21);
      const inBiteEdge =
        x >= 17 &&
        y >= 16 &&
        (Math.hypot(x - 21.6, y - 19.2) < 5.0 ||
          Math.hypot(x - 19.2, y - 21.8) < 4.6);
      if (d <= 2.05 && !inBiteEdge) {
        b.pset(
          x,
          y,
          crustRamp[band(clamp(0.2 + light * 0.78), crustRamp.length, x, y, 0.25)]
        );
      } else {
        let idx = band(clamp(0.22 + light * 0.76), crumbRamp.length, x, y, 0.28);
        if (inBiteEdge && d <= 1.5) idx = Math.max(1, idx - 1);
        for (const [px, py] of pores) {
          if (x === px && y === py) idx = Math.max(0, idx - 2);
        }
        b.pset(x, y, crumbRamp[idx]);
      }
    }
  }

  for (let y = 11; y <= 16; y++) {
    for (let x = 10; x <= 15; x++) {
      if ((x === 10 && y === 11) || (x === 15 && y === 16)) continue;
      const bv = clamp(0.92 - (x - 10) * 0.11 - (y - 11) * 0.11);
      b.pset(x, y, butterRamp[band(bv, butterRamp.length, x, y, 0.2)]);
    }
  }
  b.pset(15, 17, crumbRamp[1]);
  b.pset(14, 17, crumbRamp[1]);

  const out = selout(b, crustRamp[3], crustRamp[0], [-1, -1]);
  const makeCrumb = (w: number, h: number, bright: boolean) => {
    const cb = new Buf(w, h);
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        if (w === 3 && h === 2 && i === 2 && j === 0) continue;
        cb.pset(
          i,
          j,
          i === 0 && j === 0
            ? bright
              ? butterRamp[3]
              : crumbRamp[5]
            : crumbRamp[3]
        );
      }
    }
    return selout(cb, crustRamp[3], crustRamp[0], [-1, -1]);
  };
  out.sprite(makeCrumb(3, 2, true), 21, 20);
  out.sprite(makeCrumb(2, 2, true), 26, 22);
  out.sprite(makeCrumb(2, 1, false), 23, 26);
  return out;
}

function makeAgentIcon(kind: AgentSpriteKind): Buf {
  const b = new Buf(14, 14);
  const cfg = {
    oc: { hue: 152, sat: 0.62 },
    cc: { hue: 26, sat: 0.68 },
    pi: { hue: 205, sat: 0.65 },
    agy: { hue: 190, sat: 0.72 },
    openbot: { hue: 278, sat: 0.6 },
  }[kind];

  const bgRamp = hueRamp(5, {
    hue: cfg.hue,
    shift: 28,
    sat: cfg.sat,
    light: [0.16, 0.56],
  });
  const fg = rgb(245, 250, 252);

  for (let y = 1; y <= 12; y++) {
    for (let x = 1; x <= 12; x++) {
      if ((x === 1 || x === 12) && (y === 1 || y === 12)) continue;
      const v = clamp(0.88 - (x - 1) * 0.055 - (y - 1) * 0.055);
      b.pset(x, y, bgRamp[band(v, bgRamp.length, x, y, 0.22)]);
    }
  }

  if (kind === "oc") {
    b.pset(4, 5, fg);
    b.pset(5, 6, fg);
    b.pset(6, 7, fg);
    b.pset(5, 8, fg);
    b.pset(4, 9, fg);
    b.pset(8, 9, fg);
    b.pset(9, 9, fg);
    b.pset(10, 9, fg);
  } else if (kind === "cc") {
    for (let k = 4; k <= 9; k++) {
      b.pset(k, 7, fg);
      b.pset(7, k, fg);
    }
    b.pset(5, 5, fg);
    b.pset(9, 5, fg);
    b.pset(5, 9, fg);
    b.pset(9, 9, fg);
  } else if (kind === "pi") {
    for (let x = 4; x <= 10; x++) b.pset(x, 5, fg);
    for (let y = 6; y <= 9; y++) {
      b.pset(5, y, fg);
      b.pset(8, y, fg);
    }
    b.pset(9, 9, fg);
  } else if (kind === "openbot") {
    b.pset(7, 3, fg);
    b.pset(7, 4, fg);
    b.pset(5, 6, fg);
    b.pset(9, 6, fg);
    for (let x = 5; x <= 9; x++) b.pset(x, 9, fg);
    b.pset(3, 7, fg);
    b.pset(11, 7, fg);
  } else {
    b.pset(7, 4, fg);
    b.pset(6, 5, fg);
    b.pset(8, 5, fg);
    b.pset(5, 6, fg);
    b.pset(9, 6, fg);
    for (let x = 5; x <= 9; x++) b.pset(x, 7, fg);
    b.pset(4, 8, fg);
    b.pset(10, 8, fg);
    b.pset(4, 9, fg);
    b.pset(10, 9, fg);
  }

  return selout(b, bgRamp[3], bgRamp[0], [-1, -1]);
}

function makeCoffeeMugSprite(): Buf {
  const b = new Buf(26, 22);
  const ceramicRamp = hueRamp(5, {
    hue: 34,
    shift: 22,
    sat: 0.24,
    light: [0.35, 0.88],
  });
  const coffeeRamp = hueRamp(4, {
    hue: 22,
    shift: 20,
    sat: 0.65,
    light: [0.12, 0.34],
  });

  for (let y = 6; y <= 13; y++) {
    for (let x = 18; x <= 22; x++) {
      const outer = !(x === 22 && (y === 6 || y === 13));
      const hole = x >= 19 && x <= 20 && y >= 8 && y <= 11;
      if (outer && !hole) {
        b.pset(x, y, y <= 8 ? ceramicRamp[3] : ceramicRamp[1]);
      }
    }
  }

  for (let y = 4; y <= 16; y++) {
    for (let x = 5; x <= 18; x++) {
      if ((y === 16 || y === 15) && (x === 5 || x === 18)) continue;
      const u = (x - 5) / 13;
      const v = clamp(0.92 - u * 0.68 - (y - 4) * 0.02);
      b.pset(x, y, ceramicRamp[band(v, ceramicRamp.length, x, y, 0.25)]);
    }
  }

  for (let x = 6; x <= 17; x++) {
    b.pset(x, 4, ceramicRamp[4]);
    b.pset(x, 5, x <= 9 ? coffeeRamp[2] : coffeeRamp[1]);
  }

  for (let x = 3; x <= 20; x++) {
    b.pset(x, 17, x < 11 ? ceramicRamp[3] : ceramicRamp[1]);
  }
  for (let x = 5; x <= 18; x++) {
    b.pset(x, 18, ceramicRamp[0]);
  }

  return selout(b, ceramicRamp[2], coffeeRamp[0], [-1, -1]);
}

const TOAST_LOGO_SPRITE = makeToastLogo();
const AGENT_SPRITES: Record<AgentSpriteKind, Buf> = {
  oc: makeAgentIcon("oc"),
  cc: makeAgentIcon("cc"),
  pi: makeAgentIcon("pi"),
  agy: makeAgentIcon("agy"),
  openbot: makeAgentIcon("openbot"),
};
const COFFEE_MUG_SPRITE = makeCoffeeMugSprite();

const DARK_STEAM = new Smoke({
  cols: [
    [160, 155, 148],
    [235, 230, 220],
  ],
  alpha: [0.06, 0.13, 0.22, 0.3],
  height: 20,
  width: 1.8,
  speed: 0.75,
  sway: 0.55,
  swayAmp: 3.2,
  warp: 8,
  calm: 0.02,
});

const LIGHT_STEAM = new Smoke({
  cols: [
    [140, 128, 114],
    [102, 90, 78],
  ],
  alpha: [0.08, 0.15, 0.24, 0.32],
  height: 20,
  width: 1.8,
  speed: 0.75,
  sway: 0.55,
  swayAmp: 3.2,
  warp: 8,
  calm: 0.02,
});

export function agentToSpriteKind(agent?: string): AgentSpriteKind {
  if (agent === "claude-code" || agent === "claude" || agent === "cc") return "cc";
  if (agent === "pi") return "pi";
  if (agent === "agy") return "agy";
  if (agent === "openbot") return "openbot";
  return "oc";
}

export function ToastLogo({ size = 32 }: { size?: number }): JSX.Element {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const ctx = ref.current?.getContext("2d");
    if (ctx) blit(TOAST_LOGO_SPRITE, ctx);
  }, []);

  return (
    <canvas
      ref={ref}
      class="px-canvas"
      width={32}
      height={32}
      style={{ width: `${size}px`, height: `${size}px` }}
    />
  );
}

export function AgentPixelIcon({
  agent,
  size = 16,
}: {
  agent?: string;
  size?: number;
}): JSX.Element {
  const ref = useRef<HTMLCanvasElement>(null);
  const kind = agentToSpriteKind(agent);

  useEffect(() => {
    const ctx = ref.current?.getContext("2d");
    if (ctx) blit(AGENT_SPRITES[kind], ctx);
  }, [kind]);

  return (
    <canvas
      ref={ref}
      class="px-canvas"
      width={16}
      height={16}
      style={{ width: `${size}px`, height: `${size}px` }}
    />
  );
}

export function SteamingCoffeeMug({
  palette,
}: {
  palette: ConcretePaletteId;
}): JSX.Element {
  const ref = useRef<HTMLCanvasElement>(null);
  const paletteRef = useRef<ConcretePaletteId>(palette);
  paletteRef.current = palette;

  useEffect(() => {
    const cv = ref.current;
    const ctx = cv?.getContext("2d");
    if (!ctx) return;

    const frameBuf = new Buf(44, 44);
    let tick = 0;

    const renderFrame = () => {
      tick++;
      const pal = paletteRef.current;
      frameBuf.clear(MUG_BGS[pal] || MUG_BGS.espresso);
      const steam = pal === "latte" ? LIGHT_STEAM : DARK_STEAM;
      steam.draw(frameBuf, 21, 22, tick * 0.04);
      frameBuf.sprite(COFFEE_MUG_SPRITE, 9, 19);
      blit(frameBuf, ctx);
    };

    renderFrame();
    const timer = window.setInterval(renderFrame, 75);
    return () => window.clearInterval(timer);
  }, []);

  return <canvas ref={ref} class="px-canvas" width={44} height={44} />;
}
