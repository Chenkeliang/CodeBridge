import { useEffect, useRef } from "react";
import type { Theme } from "./workbench-shared";

type Dot = [number, number, number, number];
let hands: Dot[][] | undefined;

// The gradient is a depth field, sampled once. Only the projected dots animate.
function sculpture(right: boolean): Dot[] {
  const c = document.createElement("canvas");
  c.width = 640;
  c.height = 410;
  const g = c.getContext("2d", { willReadFrequently: true });
  if (!g) return [];
  const fill = (d: string, axis: [number, number, number, number], colors: number[]) => {
    const p = new Path2D(d), s = g.createLinearGradient(...axis);
    colors.forEach((v, j) => s.addColorStop(j / (colors.length - 1), "rgb(" + [v, v, v] + ")"));
    g.fillStyle = s;
    g.fill(p);
    return p;
  };
  const mark = (d: string, width = 3, tone = 10, alpha = .55) => {
    g.lineCap = "round";
    g.strokeStyle = "rgba(" + [tone, tone, tone, alpha] + ")";
    g.lineWidth = width;
    g.stroke(new Path2D(d));
  };
  const shade = (x: number, y: number, w: number, h: number, r: number, v: number, a: number) => {
    g.save();
    g.translate(x, y);
    g.rotate(r);
    g.scale(w, h);
    const s = g.createRadialGradient(0, 0, 0, 0, 0, 1);
    s.addColorStop(0, "rgba(" + [v, v, v, a] + ")");
    s.addColorStop(1, "rgba(" + [v, v, v, 0] + ")");
    g.fillStyle = s;
    g.fillRect(-1, -1, 2, 2);
    g.restore();
  };
  if (!right) {
    // 掌背朝上，食指放松。小指、无名指与中指有不同的弯曲角度。
    fill(
      "M255 158 Q312 163 330 217 L348 263 Q351 275 364 287 Q375 310 354 314 Q333 314 318 286 L289 249 Q259 231 230 194Z",
      [325, 270, 362, 250],
      [30, 105, 161, 71, 10],
    );
    fill("M277 148 Q334 155 355 195 L384 243 L405 299 C418 334 390 344 375 315 L344 269 Q301 231 279 195Z", [
      342,
      282,
      388,
      253,
    ], [12, 39, 127, 169, 43, 27]);
    fill(
      "M278 130 L369 140 Q391 153 399 181 L436 228 Q448 235 451 258 L472 313 C477 332 456 343 440 325 L406 276 L356 239 Q322 210 283 197Z",
      [396, 270, 437, 223],
      [15, 40, 100, 172, 153, 64],
    );
    mark("M405 276q7 -14 26 -17 M439 316q5 -12 17 -10 M375 303q5 -10 13 -9", 3, 20);
    // 拇指在前景，末节有轻微回勾
    fill(
      "M179 142 Q238 144 286 200 Q313 214 328 249 Q341 265 354 270 C378 279 376 298 351 302 Q318 305 280 272 Q264 257 247 255 Q184 243 156 200Z",
      [280, 278, 327, 215],
      [15, 54, 120, 190, 158, 78],
    );
    mark("M301 267q-3 -12 17 -20 M326 280q11 -7 22 -7", 4, 0, .5);
    const palm = fill(
      "M-20 190 C79 150 108 120 185 103 C231 92 255 64 309 69 Q339 60 365 78 Q396 73 419 93 Q436 88 454 111 C481 135 512 148 533 164 Q550 165 563 184 Q588 202 613 217 C641 234 616 255 589 244 Q560 235 532 214 Q519 213 500 201 Q467 188 441 172 Q421 168 397 156 Q380 164 399 185 L416 209 Q383 245 337 220 Q282 192 253 222 Q214 198 187 208 C134 216 82 314 -20 380Z",
      [187, 75, 240, 220],
      [46, 92, 190, 143, 59, 12],
    );
    g.save();
    g.clip(palm);
    shade(90, 186, 210, 43, -.48, 251, .8);
    shade(62, 238, 220, 43, -.63, 16, .9);
    shade(78, 258, 190, 22, -.8, 189, .54);
    shade(274, 104, 114, 39, -.27, 254, .8);
    shade(322, 163, 165, 37, -.16, 37, .84);
    shade(356, 183, 100, 29, .54, 146, .92);
    shade(367, 103, 36, 29, .2, 218, .84);
    shade(417, 114, 23, 22, .2, 213, .97);
    shade(437, 148, 37, 22, .4, 16, .96);
    shade(510, 174, 146, 18, .53, 220, .96);
    shade(563, 201, 48, 13, .62, 232, .87);
    shade(594, 221, 41, 14, .58, 190, .7);
    shade(304, 196, 54, 37, .2, 200, .71);
    shade(337, 211, 28, 21, .2, 190, .72);
    mark("M138 143 Q224 130 283 94 M171 155 Q254 147 347 110 M231 158 Q310 143 375 134", 5, 246, .35);
    mark(
      "M340 92 q15 -12 25 -12 M397 124q4 -21 22 -28 M511 190 q1 -13 20 -23 M541 214 q1 -11 14 -19 M578 209q9 -5 31 11q-9 6 -21 1Z",
      3,
    );
    mark("M397 156 Q368 141 355 147 M433 154 Q494 187 514 190 M529 204 Q557 222 572 226", 6, 10, .75);
    g.restore();
  } else {
    // 另一只手从画面右侧伸入
    fill("M215 140 L335 168 Q361 204 352 250 L321 285 Q300 307 277 292 Q268 277 283 266 L300 237 L244 214Z", [
      309,
      215,
      336,
      287,
    ], [33, 120, 44, 7, 58]);
    fill(
      "M281 147 Q371 165 398 202 Q407 215 385 256 L353 310 Q343 331 316 316 L303 306 Q291 291 316 279 L341 232 L305 211Z",
      [332, 263, 382, 287],
      [29, 130, 180, 65, 18],
    );
    fill(
      "M313 161 L417 162 Q464 194 432 240 Q421 259 403 286 L374 332 Q358 351 337 342 Q312 331 339 307 L359 276 L388 214 Q353 202 316 210Z",
      [372, 255, 425, 279],
      [37, 156, 198, 90, 22],
    );
    mark("M346 297 q16 0 33 13 M362 270 q16 0 34 17 M313 279q20 -1 26 13", 4, 23, .9);
    const palm = fill(
      "M-20 47 C58 69 137 110 202 112 Q252 115 278 120 Q309 115 342 124 Q361 129 386 127 Q409 118 440 139 L506 162 Q533 166 551 180 L586 196 C618 202 640 212 617 233 Q590 246 552 225 Q529 217 504 210 L435 195 Q410 190 391 210 Q359 227 337 243 Q291 263 254 247 L184 223 Q91 208 -20 233Z",
      [238, 115, 217, 232],
      [80, 197, 143, 115, 57, 18],
    );
    g.save();
    g.clip(palm);
    shade(20, 91, 255, 32, .32, 229, .81);
    shade(90, 170, 143, 34, .25, 220, .61);
    shade(106, 207, 160, 28, .04, 4, .86);
    shade(176, 137, 112, 19, .35, 40, .58);
    shade(307, 139, 48, 21, .33, 240, .74);
    shade(320, 202, 69, 53, -.53, 34, .94);
    shade(376, 213, 128, 39, -.4, 0, .89);
    shade(430, 144, 54, 22, .42, 255, .81);
    shade(504, 173, 93, 12, .29, 244, .89);
    shade(557, 202, 79, 15, .35, 245, .82);
    shade(556, 220, 90, 14, .27, 45, .8);
    shade(605, 218, 32, 17, 0, 189, .76);
    shade(301, 216, 30, 33, .4, 154, .58);
    mark(
      "M401 138 q21 -7 32 4 M440 162 q34 -3 68 13 M501 206 q1 -22 13 -30 M509 206 q4 -16 11 -25 M558 223q-6 -15 4 -29 M583 204 q10 -2 32 9q-23 9 -32 -2z",
      3,
      7,
    );
    mark("M201 120 Q251 128 308 145 M151 166q97 24 161 6 M357 150q39 0 67 -11", 6, 247, .4);
    g.restore();
    const thumb = fill(
      "M211 146 C268 182 288 185 321 182 Q372 174 405 206 Q437 235 447 271 C455 292 438 307 423 294 Q400 278 394 261 L367 237 Q326 238 302 249 Q270 260 213 224 L185 211Z",
      [310, 173, 289, 252],
      [40, 165, 212, 139, 34, 15],
    );
    g.save();
    g.clip(thumb);
    shade(400, 242, 70, 21, .8, 192, .82);
    shade(422, 254, 22, 38, -.56, 235, .68);
    shade(249, 212, 90, 31, .3, 33, .71);
    shade(209, 185, 69, 61, .17, 125, .9);
    mark("M392 261 Q401 239 420 242 M408 269 q18 -17 29 -7l4 20q-7 11 -16 0z M315 207Q339 194 376 204", 3, 11);
    g.restore();
  }
  const src = g.getImageData(0, 0, 640, 410).data, points: Dot[] = [];
  // 存储表面采样，暗面颗粒密，亮面颗粒小。
  for (let y = 1; y < 406; y += 5.7) {
    for (let x = 0; x < 638; x += 5.7) {
      const idx = (Math.floor(y) * 640 + Math.floor(x)) * 4;
      if (src[idx + 3] < 70) continue;
      const d = 1 - src[idx] / 255;
      points.push([x, y, .39 + 2.42 * Math.pow(d, 1.27), .5 + Math.sin(.011 * x + .019 * y) * .3 + src[idx] / 680]);
    }
  }
  return points;
}

export function Hands({ paused, theme }: { paused: boolean; theme: Theme }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const age = useRef(0);
  useEffect(() => {
    const el = canvas.current, hero = el?.parentElement;
    if (!el || !hero || typeof ResizeObserver === "undefined" || typeof Path2D === "undefined") return;
    const context = el.getContext("2d");
    if (!context) return;
    const surfaces = hands ??= [sculpture(false), sculpture(true)];
    let width = 0, height = 0, frame = 0, last = 0, visible = true;
    let x = 0, y = 0, reach = 0, over = false, targetX = 0, targetY = 0;
    const palette = getComputedStyle(el);
    const ink = palette.getPropertyValue("--agnet-ink"), signal = palette.getPropertyValue("--cb-signal");
    const dots: [number[], number[]] = [[], []];
    const draw = () => {
      if (!width || !height) return;
      const t = age.current * .001, mobile = width <= 740;
      const scale = Math.min(width * (mobile ? .454 : .412) / 620, height / (mobile ? 535 : 362));
      const baseline = height * (mobile ? .81 : .646);
      context.clearRect(0, 0, width, height);
      for (let side = 0; side < 2; side++) {
        const top = baseline - (side ? 216 : 229) * scale;
        const range = Math.sin(t * 1.55 + side * .7);
        const scan = (t % 9) / 9 * 1480 - 240 - side * 255;
        const advance = reach * 20 + 9 * range;
        const clip = mobile ? 0 : Math.min(0, (width * .5 - 112) / scale - 620 - advance);
        dots[0].length = dots[1].length = 0;
        for (const [a, b, r, z] of surfaces[side]) {
          const u = a / 640, spread = Math.max(0, 1 - Math.abs(a - scan) / 122), depth = z * (.2 + u * .8);
          const px = (a + (advance + clip) * u + x * (side ? -1 : 1) * depth * 18 + spread * 11 * Math.cos(b * .11)) *
            scale;
          const py = (b + y * depth * 22 + Math.sin(t * 1.22 + a * .008 + side) * 7 * u + 2.2 * range +
            spread * 4 * Math.sin(t * 4 + a * .03)) * scale;
          const radius = r * scale * (1 - spread * .52 + .11 * Math.sin(t * 1.8 + a * .016 + side)) *
            (scale < .32 ? 1.1 : 1);
          const bright = (spread > .6 && (b * 3 + a * .15) % 17 < 5) ||
            (reach > .15 && a > 612 - reach * 58 && b % 12 > 4);
          dots[bright ? 1 : 0].push(side ? width - px : px, top + py, radius);
        }
        for (let color = 0; color < 2; color++) {
          const points = dots[color];
          context.beginPath();
          for (let i = 0; i < points.length; i += 3) {
            const a = points[i], b = points[i + 1], r = points[i + 2];
            context.moveTo(a + r, b);
            context.arc(a, b, r, 0, Math.PI * 2);
          }
          context.fillStyle = color ? signal : ink;
          context.fill();
        }
      }
    };
    const play = (now: number) => {
      frame = 0;
      if (!visible || document.hidden || paused) return;
      if (!last || now - last >= 40) {
        age.current += last ? Math.min(80, now - last) : 40;
        last = now;
        reach += ((over ? 1 : 0) - reach) * .2;
        x += (targetX - x) * .16;
        y += (targetY - y) * .16;
        draw();
      }
      frame = requestAnimationFrame(play);
    };
    function resume() {
      cancelAnimationFrame(frame);
      last = 0;
      if (!paused && visible && !document.hidden) frame = requestAnimationFrame(play);
    }
    const resize = new ResizeObserver(() => {
      width = el.clientWidth;
      height = el.clientHeight;
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      el.width = width * ratio;
      el.height = height * ratio;
      context.scale(ratio, ratio);
      draw();
    });
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(([entry]) => {
      if (!entry) return;
      visible = entry.isIntersecting;
      resume();
    });
    const move = (event: PointerEvent) => {
      const rect = hero.getBoundingClientRect();
      targetX = (event.clientX - rect.left) / rect.width * 2 - 1;
      targetY = (event.clientY - rect.top) / rect.height * 2 - 1;
      over = !!(event.target as Element).closest("button");
    };
    const leave = () => {
      targetX = targetY = 0;
      over = false;
    };
    if (!paused) hero.addEventListener("pointermove", move);
    hero.addEventListener("pointerleave", leave);
    resize.observe(el);
    if (observer) observer.observe(hero);
    else resume();
    document.addEventListener("visibilitychange", resume);
    return () => {
      hero.removeEventListener("pointermove", move);
      hero.removeEventListener("pointerleave", leave);
      document.removeEventListener("visibilitychange", resume);
      observer?.disconnect();
      resize.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [paused, theme]);
  return <canvas ref={canvas} className="cb-scene" aria-hidden="true" />;
}
