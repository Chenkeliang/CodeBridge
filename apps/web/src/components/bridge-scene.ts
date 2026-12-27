import { markPaths } from "./brand-mark";

// Coordinates are in bridge units. The shell and the engraved mark share one camera.
type Point = [number, number];
type Paint = string | CanvasGradient;
export type BridgeSceneState = {
  paper: boolean;
  routes: { key: string; online: boolean }[][];
  active: string;
  paused: boolean;
};
const turn = Math.PI * 2;
const clamp = (n: number, limit = 1) => Math.max(-limit, Math.min(limit, n));
const ink = (rgb: string, a: number) => "rgba(" + rgb + "," + a + ")";
function rim(half: number, radius: number): Point[] {
  const points: Point[] = [];
  for (let i = 0; i < 4; i++) {
    const x = (i === 0 || i === 3 ? 1 : -1) * (half - radius);
    const z = (i < 2 ? 1 : -1) * (half - radius);
    for (let step = 0; step <= 9; step++) {
      const angle = (i + step / 9) * Math.PI * 0.5;
      points.push([x + Math.cos(angle) * radius, z + Math.sin(angle) * radius]);
    }
  }
  return points;
}
const body = rim(0.86, 0.175),
  bevel = rim(0.837, 0.155),
  inset = rim(0.767, 0.125);
const inner = rim(0.76, 0.153);
const stars = Array.from({ length: 96 }, (_, i) => ({
  x: (i * 0.61803399) % 1,
  y: (i * 0.35517 + Math.cos(i) * 0.13 + 1) % 1,
  phase: i * 1.772,
  size: 0.55 + (i % 6) * 0.135,
}));
const colors = {
  dark: [
    "255,109,69", "255,169,118", "255,125,98", "138,194,254",
    "180,197,255", "255,231,223", "220,160,202", "123,216,242",
  ],
  light: [
    "219,62,31", "220,110,49", "208,89,63", "42,112,194",
    "65,103,181", "110,104,139", "167,73,121", "37,123,161",
  ],
};

// Sample each curve once. Project the silhouette into the same perspective
// as the top plate, including both eye cutouts, on every animation frame.
function emblem(): Point[][] {
  const outline = markPaths.map(d => {
    const curve = document.createElementNS("http://www.w3.org/2000/svg", "path");
    curve.setAttribute("d",d);
    const length = curve.getTotalLength();
    return Array.from({ length: 144 }, (_, n):Point => {
      const { x, y } = curve.getPointAtLength(length*n/144);
      return [x,y];
    });
  });
  for (const x of [36.45,59.7]) {
    outline.push(Array.from({length:32}, (_, n): Point => [
      x + 5.5*Math.cos(n*turn/32), 39.2 + 7.9*Math.sin(n*turn/32),
    ]));
  }
  return outline;
}

export function mountScene(canvas: HTMLCanvasElement, state: () => BridgeSceneState) {
  const ctx = canvas.getContext("2d");
  if (!ctx || !canvas.parentElement || typeof ResizeObserver === "undefined") return;
  const parent = canvas.parentElement;
  const c = ctx;
  const mark = emblem();
  let width = 0,
    height = 0,
    left = 0,
    right = 0,
    insetY = 0,
    scale = 1;
  let frame = 0,
    visible = true,
    last = 0,
    time = 0,
    elapsed = 0;
  let x = 0,
    z = 0,
    px = 0,
    pz = 0,
    lift = 0,
    roll = 0;
  let stopped = false;

  function path(points: Point[], fill?: Paint, stroke?: Paint, line = 1) {
    c.beginPath();
    for (let k = 0; k < points.length; k++) {
      const p = points[k];
      if (!k) c.moveTo(p[0], p[1]);
      else c.lineTo(p[0], p[1]);
    }
    if (fill) {
      c.closePath();
      c.fillStyle = fill;
      c.fill();
    }
    if (stroke) {
      c.lineWidth = line;
      c.strokeStyle = stroke;
      c.stroke();
    }
  }
  function gradient(bounds: [number, number, number, number], stops: string[]) {
    const g = c.createLinearGradient(...bounds);
    stops.forEach((color, i) => g.addColorStop(i / (stops.length - 1), color));
    return g;
  }
  function light(x: number, y: number, r: number, rgb: string, a: number) {
    const g = c.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, ink(rgb, a));
    g.addColorStop(0.35, ink(rgb, a * 0.45));
    g.addColorStop(1, ink(rgb, 0));
    c.fillStyle = g;
    c.fillRect(x - r, y - r, 2 * r, 2 * r);
  }
  function dot(x: number, y: number, r: number, color: string) {
    c.beginPath();
    c.arc(x, y, r, 0, turn);
    c.fillStyle = color;
    c.fill();
  }
  function draw() {
    if (!width || !height) return;
    const { paper, routes, active, paused } = state();
    const still = paused;
    const cx = width * 0.5,
      cy = height * 0.489,
      narrow = width < 680;
    const u = Math.min(height * 0.368, (right - left) * 0.236, width * 0.166, 252);
    const hue = paper ? "231,81,40" : "255,94,48";
    const palette = paper ? colors.light : colors.dark;
    const rise = still ? 0 : 0.66 * Math.exp(-elapsed * 4.7);
    const yaw = 0.72 + 0.17 * Math.sin(time * 0.64) + 0.54 * x + roll - 0.76 * rise;
    const pitch = 0.535 + 0.056 * Math.cos(time * 0.93) + 0.19 * z;
    const sy = Math.sin(yaw),
      cos = Math.cos(yaw),
      cp = Math.cos(pitch),
      sp = Math.sin(pitch);
    const bounce = 0.043 * Math.sin(time * 1.82) + lift * 0.07;
    const gap = 0.315 + Math.sin(time * 1.8 + 0.45) * 0.038 + lift * 0.09 + rise * 0.29;
    function project(a: number, b: number, h: number): Point {
      const rotated = a * cos - b * sy,
        depth = a * sy + b * cos;
      const k = (u * 10) / (10 - depth * cp - h * sp);
      return [cx + rotated * k, cy + (depth * sp - (h + bounce) * cp) * k];
    }
    c.clearRect(0, 0, width, height);
    c.lineCap = "round";
    c.lineJoin = "round";
    c.save();
    c.globalCompositeOperation = paper ? "source-over" : "lighter";
    light(cx, cy, u * 2.28, hue, paper ? 0.09 : 0.07);
    for (const s of stars) {
      const dx = left + (right - left) * s.x,
        dy = height * (s.y * 0.9 + 0.05);
      dot(
        dx + x * 4,
        dy + Math.sin(s.phase + time) * 5,
        s.size * 0.8,
        ink(palette[Math.floor(s.x * 8)], 0.18 + 0.25 * Math.cos(s.phase + time) ** 2),
      );
    }
    // The standing wave is decorative. Only observed runs and pointed nodes select a route.
    for (let side = 0; side < routes.length; side++) {
      const start = side ? right : left;
      const nodes = routes[side];
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        const y0 = insetY + ((height - 2 * insetY) * (i + 0.5)) / nodes.length;
        const color = palette[(i + side * 3) % 8];
        const selected = active === node.key || active === "bridge";
        const energy = selected ? 1.65 : active ? 0.38 : 1;
        const p = i * 1.9 + side * 3;
        const y1 = cy + (i - (nodes.length - 1) / 2) * u * 0.138 - bounce * u * cp;
        if (!node.online) {
          c.setLineDash([3, 7]);
          c.strokeStyle = paper ? "#b2bcc4" : "#475154";
          c.lineWidth = 1;
          c.beginPath();
          c.moveTo(start, y0);
          c.bezierCurveTo((cx + start) * 0.5, y0, (cx + start) * 0.5, y1, cx, y1);
          c.stroke();
          c.setLineDash([]);
          continue;
        }
        const sample = (t: number, k: number): Point => {
          const bell = Math.sin(t * Math.PI);
          const envelope = Math.min(height * 0.135, narrow ? 11 : 39) * bell;
          const wave = Math.sin(t * 7.4 + time * 1.35 + p) * 0.51 + Math.sin(t * 4 - time * 0.83 + p) * 0.28;
          const strand = 0.78 * Math.cos(t * 6.2 + time + p) * k + 0.12 * Math.sin(k * 6 + p + time * 1.39 + t * 8);
          return [
            start + t * (cx - start),
            y0 + (y1 - y0) * t * t * (3 - 2 * t) + envelope * (wave + strand + 0.46 * z),
          ];
        };
        const wires = narrow ? 7 : 15;
        for (let j = 0; j < wires; j++) {
          const k = (j / (wires - 1)) * 2 - 1;
          const spine = j === (wires - 1) / 2;
          c.beginPath();
          for (let v = 0; v <= 32; v++) {
            const a = sample(v / 32, k);
            if (!v) c.moveTo(...a);
            else c.lineTo(...a);
          }
          if (spine) {
            c.strokeStyle = ink(color, energy * 0.05);
            c.lineWidth = selected ? 12 : 7;
            c.stroke();
          }
          c.lineWidth = spine ? (selected ? 1.9 : 1.12) : 0.68;
          c.strokeStyle = ink(color, Math.min(1, energy * (spine ? 0.78 : 0.13 + 0.07 * (j % 3))));
          c.stroke();
          const phase = (j * 0.618 + time * (0.088 + (j % 3) * 0.018) + p * 0.31) % 1;
          const a = sample(side ? phase : 1 - phase, k);
          dot(a[0], a[1], spine ? 1.45 : 0.88, ink(color, Math.min(energy * 0.66, 1)));
        }
        for (let j = 0; j < 2; j++) {
          const t = (time * 0.325 + i * 0.347 + side * 0.23 + j * 0.5) % 1;
          const glow = sample(side ? t : 1 - t, 0);
          const size = Math.min(20, Math.max(u * 0.19, 8));
          light(...glow, size, color, 0.47 * energy);
          dot(...glow, 1.8, paper ? ink(color, 0.92) : ink("237,255,255", 0.91));
          const tail = sample(side ? Math.max(0, t - 0.115) : Math.min(1, 1 - t + 0.115), 0);
          const g = c.createLinearGradient(...tail, ...glow);
          g.addColorStop(0, ink(color, 0));
          g.addColorStop(1, ink(color, Math.min(0.87 * energy, 1)));
          const trace: Point[] = [];
          for (let q = 0; q <= 9; q++) {
            const march = Math.max(0, t - (9 - q) * 0.012);
            trace.push(sample(side ? march : 1 - march, 0));
          }
          path(trace, undefined, g, 1.9);
        }
        light(start, y0, selected ? 23 : 11, color, 0.42 * energy);
      }
    }
    c.restore();

    // Projected orbital arcs share the plate camera; front and back halves bracket the solid geometry.
    function orbit(front: boolean) {
      for (let j = 0; j < 2; j++) {
        const color = j ? palette[3] : hue;
        const ring = (a: number): Point => {
          const radius = 1.51 + j * 0.18;
          return project(
            Math.cos(a - yaw) * radius,
            Math.sin(a - yaw) * radius,
            Math.cos(a + 0.32 * time) * (0.31 - j * 0.64) - 0.015,
          );
        };
        const points: Point[] = [];
        for (let i = 0; i <= 54; i++) points.push(ring((i / 54 + (front ? 0 : 1)) * Math.PI));
        c.setLineDash(j ? [2, 6] : []);
        path(points, undefined, ink(color, j ? 0.31 : 0.24), 0.9);
        c.setLineDash([]);
        const theta = (time * (j ? -0.86 : 1.09) + j * 3.17 + turn * 160) % turn;
        if (theta < Math.PI !== front) continue;
        const head = ring(theta);
        const tail = ring(theta + (j ? 0.81 : -0.81));
        const g = c.createLinearGradient(...tail, ...head);
        g.addColorStop(0, ink(color, 0));
        g.addColorStop(1, ink(color, 0.95));
        path(
          Array.from({ length: 17 }, (_, i) => ring(theta + (j ? 1 : -1) * (16 - i) * 0.05)),
          undefined,
          g,
          1.6,
        );
        light(...head, 12, color, 0.65);
        dot(...head, 2.3, paper ? ink(color, 1) : "#f1fff6");
      }
    }
    orbit(false);
    c.save();
    c.translate(cx, cy + u * 0.71);
    c.scale(1, 0.26);
    light(0, 0, u * 1.27, paper ? "72,92,101" : "0,0,0", paper ? 0.34 : 0.76);
    c.restore();
    const edge = gradient(
      [cx - u * 1.17, cy, cx + u * 1.17, cy],
      paper
        ? ["#939fa9", "#c4cdd5", "#e6ebee", "#ffffff", "#bfcbd7", "#949fad", "#dbe2ea"]
        : ["#545e68", "#10151c", "#29303c", "#667580", "#1b2026", "#0f151c", "#424d58"],
    );
    const base = gradient(
      [cx - u, cy - u, cx + u, cy + u],
      paper ? ["#dfe4e8", "#fff", "#c8d1d9"] : ["#48484c", "#232326", "#0c0c10"],
    );
    const band = gradient(
      [cx - u, cy, cx + u, cy],
      paper ? ["#d32d12", "#ff9d63", "#ed421d"] : ["#ff471f", "#ffe1bf", "#ff9366", "#ff4a27"],
    );
    function plate(shape: Point[], h: number, thickness: number, side: Paint, surface: Paint, stroke: string) {
      const top = shape.map(([x, z]) => project(x, z, h));
      const bottom = shape.map(([x, z]) => project(x, z, h - thickness));
      const first = top.reduce((a, v, i) => (v[0] < top[a][0] ? i : a), 0);
      const last = top.reduce((a, v, i) => (v[0] > top[a][0] ? i : a), 0);
      const wall: Point[] = [];
      for (let i = last; i !== first; i = (i + 1) % top.length) wall.push(top[i]);
      wall.push(top[first]);
      for (let i = first; i !== last; i = (i + bottom.length - 1) % bottom.length) wall.push(bottom[i]);
      wall.push(bottom[last]);
      path(wall, side, stroke, 0.7);
      path(top, surface, stroke, 1);
    }
    for (let n = 0; n < 3; n++) {
      const h = gap * (n - 1) + 0.087;
      if (n > 0) {
        const h0 = h - gap + 0.01;
        plate(inner, h - 0.142, h - 0.142 - h0, edge, base, paper ? "#a6b1ba" : "#111c1a");
        c.save();
        if (!paper) {
          c.shadowColor = ink(hue, 0.78);
          c.shadowBlur = Math.min(17, u * 0.15) * scale;
        }
        plate(inner, h0 + 0.065, 0.067, band, band, paper ? "#ffad85" : "#ffd1ac");
        c.restore();
      }
      plate(body, h, 0.152, edge, base, paper ? "#b5c2cc" : "#515e68");
      plate(bevel, h + 0.018, 0.025, edge, base, paper ? "#fdfefe" : "#63717b");
      const border = inset.map(([a, b]) => project(a, b, h + 0.021));
      path(border, undefined, paper ? "#a2b6c6" : "#53616a", 0.65);
      if (n === 2) {
        c.save();
        c.clip();
        for (let ix = -9; ix <= 9; ix++)
          for (let iz = -9; iz <= 9; iz++) {
            const q = project(ix * 0.081, iz * 0.081, h + 0.022);
            dot(...q, Math.max(0.42, u * 0.0064), paper ? "#5261793a" : "#b4cadd47");
          }
        const glintX = cx + Math.sin(time * 0.795) * u * 1.65;
        const sheen = gradient(
          [glintX - u * 0.56, cy - u * 0.27, glintX + u * 0.56, cy + u * 0.27],
          ["#ffffff00", paper ? "#ffffffa5" : "#e8faff20", "#ffffff00"],
        );
        c.fillStyle = sheen;
        c.fillRect(cx - u * 1.6, cy - u * 2, u * 3.2, u * 4);
        c.restore();
        c.save();
        for (const [index, part] of mark.entries()) {
          const face = part.map(([a, b]) => {
            const horizontal = (a - 48) * 0.0072;
            const vertical = (b - 41) * 0.0081;
            return project(vertical + horizontal, vertical - horizontal, h + 0.044);
          });
          path(face, index < 2 ? (paper ? "#161618" : "#f8f8f7") : (paper ? "#f8f8f7" : "#19191b"));
        }
        c.restore();
      }
    }
    orbit(true);
  }
  function animate(now: number) {
    if (!visible || document.hidden || stopped) return;
    frame = requestAnimationFrame(animate);
    if (now - last < 1000 / 50) return;
    const dt = Math.min(0.064, (now - last) / 1000);
    last = now;
    time += dt;
    elapsed += dt;
    const ease = 1 - Math.exp(-dt * 7.5);
    x += (px - x) * ease;
    z += (pz - z) * ease;
    lift += ((state().active === "bridge" ? 1 : state().active ? 0.42 : 0) - lift) * ease;
    roll *= Math.exp(-dt * 4.3);
    draw();
  }
  function resize() {
    const r = canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    width = r.width;
    height = r.height;
    const ports = parent.querySelectorAll<HTMLElement>(".rail");
    insetY = parent.getBoundingClientRect().top - r.top;
    left = (ports[0]?.getBoundingClientRect().right ?? r.left) - r.left;
    right = (ports[1]?.getBoundingClientRect().left ?? r.right) - r.left;
    scale = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.ceil(width * scale);
    canvas.height = Math.ceil(height * scale);
    c.setTransform(scale, 0, 0, scale, 0, 0);
    draw();
  }
  function resume() {
    cancelAnimationFrame(frame);
    if (!visible || document.hidden || stopped) return;
    last = performance.now();
    resize();
    if (!state().paused) frame = requestAnimationFrame(animate);
  }
  function move(event: PointerEvent) {
    if (state().paused) return;
    const r = parent.getBoundingClientRect();
    px = clamp(((event.clientX - r.left) / width - 0.5) * 2);
    pz = clamp((event.clientY - r.top) / height - 0.5);
  }
  const reset = () => {
    px = 0;
    pz = 0;
  };
  const spin = () => {
    if (!state().paused) roll += 0.23;
  };
  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(canvas);
  const observer =
    typeof IntersectionObserver === "undefined"
      ? null
      : new IntersectionObserver((entries) => {
          visible = !!entries[0]?.isIntersecting;
          resume();
        });
  observer?.observe(canvas);
  parent.addEventListener("pointermove", move);
  parent.addEventListener("pointerleave", reset);
  parent.addEventListener("pointerdown", spin);

  document.addEventListener("visibilitychange", resume);
  resume();
  return {
    resume,
    dispose() {
      stopped = true;
      cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      observer?.disconnect();
      parent?.removeEventListener("pointermove", move);
      parent?.removeEventListener("pointerleave", reset);
      parent?.removeEventListener("pointerdown", spin);
      document.removeEventListener("visibilitychange", resume);
    },
  };
}
