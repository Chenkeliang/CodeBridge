import type { WorkbenchActivity } from "@codebridge/core";

const digits = [
  "0e11131519110e",
  "040c040404040e",
  "0e11010204081f",
  "1e01010e01011e",
  "02060a121f0202",
  "1f10101e01011e",
  "0e10101e11110e",
  "1f010204080808",
  "0e11110e11110e",
  "0e11110f01010e",
];

export function Count({ value }: { value: number }) {
  const text = String(value);
  return (
    <span className="cb-digits">
      <span className="sr-only">{text}</span>
      <svg viewBox={`0 0 ${text.length * 36 - 6} 42`} aria-hidden="true" fill="currentColor">
        {Array.from(text, (v, index) =>
          Array.from({ length: 35 }, (_, pos) => {
            const row = Math.floor(pos / 5), column = pos % 5;
            const bits = parseInt(digits[Number(v)].slice(row * 2, row * 2 + 2), 16);
            return bits & (1 << (4 - column))
              ? <circle key={index * 35 + pos} cx={3 + index * 36 + column * 6} cy={3 + row * 6} r="2.4" />
              : null;
          }))}
      </svg>
    </span>
  );
}

export function Pulse({ ready }: { ready: boolean }) {
  return (
    <svg className="cb-pulse" viewBox="0 0 240 110" aria-hidden="true">
      {Array.from(
        { length: 46 },
        (_, i) => (
          <circle
            key={i}
            cx={120 + 40 * Math.cos(i * Math.PI / 23)}
            cy={55 + 40 * Math.sin(i * Math.PI / 23)}
            r="1.5"
            fill="currentColor"
          />
        ),
      )}
      {Array.from({ length: 39 }, (_, i) => i - 19).filter((n) => Math.abs(n) > 7).map((n) => (
        <g
          key={n}
          style={{ animationDelay: -.12 * (n + 19) + "s" }}
          fill={n > 0 ? "var(--dial-quiet)" : "var(--cb-signal)"}
        >
          {[-2, -1, 0, 1, 2].map((z) => (
            <circle key={z} cx={120 + n * 6.15} cy={55 + z * 4} r="1.6" opacity={1 - Math.abs(z) * .25} />
          ))}
        </g>
      ))}
      <g className="cb-eyes" fill="var(--cb-signal)">
        <rect x="106" y="41" width="6" height="13" rx="3" />
        <rect x="128" y="41" width="6" height="13" rx="3" />
      </g>
      <path
        d={ready ? "M110 65 Q120 74 130 65" : "M112 68 L128 68"}
        fill="none"
        stroke="currentColor"
        strokeWidth="3.3"
        strokeLinecap="round"
        strokeDasharray=".1 5.5"
      />
    </svg>
  );
}

export function DotPlot({ dates, days, now }: { dates: string[]; days: number; now: number }) {
  const bins = Array<number>(24).fill(0);
  for (const date of dates) {
    const offset = Math.floor((now - Date.parse(date)) * bins.length / (days * 86400000));
    if (offset >= 0 && offset < bins.length) bins[bins.length - offset - 1]++;
  }
  const max = Math.max(1, ...bins);
  return (
    <svg viewBox="0 0 238 81" className="cb-plot" aria-hidden="true" preserveAspectRatio="none">
      {bins.map((count, x) => (
        <g key={x} style={{ animationDelay: x * 16 + "ms" }}>
          {Array.from({ length: 10 }, (_, y) => {
            const on = y < Math.round(count * 10 / max);
            return (
              <circle
                key={y}
                cx={4 + x * 10}
                cy={77 - y * 8}
                r={on ? 2.75 : 1.55}
                fill={!on ? "var(--agnet-line)" : count === max ? "var(--cb-signal)" : "currentColor"}
                opacity={on ? .5 + y * .055 : 1}
              />
            );
          })}
        </g>
      ))}
    </svg>
  );
}

export function ChannelShare({ counts, showSlack }: { counts: WorkbenchActivity; showSlack?: boolean }) {
  const entries = [
    { name: "飞书", count: counts.feishu, color: "var(--dial-blue)" },
    { name: "Web", count: counts.web, color: "var(--dial-green)" },
    { name: "Telegram", count: counts.telegram, color: "var(--dial-pink)" },
  ];
  if (showSlack || counts.slack !== undefined) entries.push({
    name: "Slack", count: counts.slack ?? 0, color: "color-mix(in srgb, var(--dial-blue), var(--dial-pink))",
  });
  if (counts.bots) entries.push({name:"机器人",count:counts.bots,color:"var(--cb-signal)"});
  const total = entries.reduce((sum, item) => sum + item.count, 0);
  const narrow = entries.length > 3;
  const stroke = narrow ? 24 : 31;
  return (
    <>
      <Count value={total} />
      <span className="cb-share-legend">
        {entries.map(({ name, count, color }) => (
          <span key={name}>
            <i style={{ background: color }} />
            {name}
            <b>{count}</b>
            <span className="sr-only">占比 {total ? Math.round(count / total * 100) : 0}%</span>
          </span>
        ))}
      </span>
      <svg className="cb-rings" viewBox="0 0 200 175" aria-hidden="true">
        {entries.map(({ color, count, name }, i) => {
          const r = 144 - (narrow ? 30 : 40) * i, fraction = total ? count / total : 0;
          // Only the top-left quadrant is visible in the instrument.
          const a = Math.PI + fraction * 1.57;
          return (
            <g key={name}>
              <circle cx="170" cy="170" r={r} fill="none" stroke="var(--dial-track)" strokeWidth={stroke} />
              {count > 0 && (
                <>
                  <circle
                    cx="170"
                    cy="170"
                    r={r}
                    fill="none"
                    stroke={color}
                    strokeWidth={stroke}
                    strokeLinecap="round"
                    pathLength={100}
                    strokeDasharray={`${fraction * 25} 100`}
                    transform="rotate(180 170 170)"
                  />
                  <text
                    x={170 + r * Math.cos(a)}
                    y={170 + r * Math.sin(a)}
                    dy=".33em"
                    textAnchor="middle"
                    fontSize={fraction === 1 ? (narrow ? 11 : 14) : (narrow ? 15 : 18)}
                    fontWeight="650"
                  >
                    {Math.round(fraction * 100)}
                  </text>
                </>
              )}
            </g>
          );
        })}
        <circle cx="170" cy="170" r="35" fill="currentColor" />
        <text x="170" y="173" textAnchor="middle" fontSize="22">%</text>
      </svg>
    </>
  );
}
