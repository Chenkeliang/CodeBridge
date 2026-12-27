import { useId } from "react";
import { markPaths } from "./brand-mark";

/** The eyes are true cutouts so the mark also works on colored surfaces. */
export function PixelMark({ className = "size-4" }: { className?: string }) {
  const eyeMask = useId();
  return <svg className={className} aria-hidden="true" fill="currentColor" viewBox="0 0 32 32">
    <defs><mask id={eyeMask}>
      <rect width="32" height="32" fill="white"/>
      <g className="cb-mark-eyes" fill="black">
        <rect x="9.65" y="11.7" width="4.1" height="5.8" rx="2"/>
        <rect x="18.2" y="11.7" width="4.1" height="5.8" rx="2"/>
      </g>
    </mask></defs>
    <g mask={`url(#${eyeMask})`}>
      <g transform="scale(.37209) translate(-5 0)">
        <path d={markPaths[0]}/>
        <path d={markPaths[1]}/>
      </g>
    </g>
  </svg>;
}

export function PixelWordmark({ className = "font-brand text-sm" }: { className?: string }) {
  return <span className={className}>CodeBridge</span>;
}

const arms = {
  hello: ["M21 58Q3 56 2 40", "M76 48Q87 54 90 62"],
  focus: ["M18 53Q5 62 10 70", "M76 53Q90 62 86 70"],
  file: ["M19 48Q8 54 6 62", "M75 55Q90 61 94 50"],
  work: ["M19 48Q8 54 6 62", "M75 55Q90 61 94 50"],
  wait: ["M18 59Q4 69 4 52", "M76 48Q87 54 90 62"],
  joy: ["M21 54Q7 46 5 36", "M75 54Q89 46 91 36"],
  sleep: ["M19 48Q8 54 6 62", "M76 48Q87 54 90 62"],
  hmm: ["M19 48Q8 54 6 62", "M76 49Q89 50 87 31"],
} as const;

/** The application owns the state. The illustration has no timer or network listener. */
export function Mascot({ pose = "hello" }: { pose?: keyof typeof arms }) {
  const [left, right] = arms[pose];
  const closed = pose === "joy" ? "M34 43q5-9 10 0M52 43q5-9 10 0"
    : pose === "sleep" ? "M35 43h8M53 43h8" : pose === "hmm" ? "M35 40l8 3M53 43l8-3" : "";
  return <span aria-hidden="true" className={`cb-qiao cb-qiao-${pose}`} data-pose={pose}>
    <svg viewBox="-14 -7 124 104" fill="none" strokeLinecap="round" strokeLinejoin="round" focusable="false">
      <ellipse className="q-shadow" cx="48" cy="87" rx="34" ry="3.25" fill="currentColor" opacity=".11"/>
      <g className="q-body">
        <g stroke="currentColor" strokeWidth="12">
          <path className="q-left" d={left}/>
          <path className="q-right" d={right}/>
        </g>
        <path className="q-sprout" fill="currentColor" d={markPaths[0]}/>
        <path fill="currentColor" d="M17 38C18.5 21 30 11 48 11S77 21 79 38L83 60Q86 78 74 83H55Q52.5 83 51.5 81Q48 77 44.5 81Q43 83 40 83H22Q10 78 13 60Z"/>
        <g className="q-look">
          {closed ? <path d={closed} stroke="var(--q-face)" strokeWidth="4.7"/> :
            <g className="q-eyes" fill="var(--q-face)">
              <rect x="34" y="32" width="9" height="15.5" rx="4.5"/>
              <rect x="53" y="32" width="9" height="15.5" rx="4.5"/>
            </g>}
          <path d="m44.5 52 2.8 1.9-2.8 1.8m4.8 0h3.2" opacity=".43" stroke="var(--q-face)" strokeWidth="1.4"/>
        </g>
      </g>
      <g fill="var(--cb-signal)">
        {pose === "joy" && <path className="q-spark" d="M11 15l5 3-5 3-3 5-3-5-5-3 5-3 3-5ZM92 3l4 8 8 4-8 4-4 8-4-8-8-4 8-4Z"/>}
        {pose === "hello" && <path className="q-spark" d="M-3 26l-5-5M6 24l-1-7" stroke="var(--cb-signal)" strokeWidth="4.6"/>}
        {pose === "work" && <g className="q-code" stroke="var(--cb-signal)" fill="none" strokeWidth="4.2">
          <path d="M-1 23l-7 7 7 7"/><path d="M96 22l7 7-7 7"/>
        </g>}
        {pose === "wait" && <g className="q-dots"><circle cx="-5" cy="37" r="2.6"/><circle cx="3" cy="37" r="2.6"/><circle cx="11" cy="37" r="2.6"/></g>}
        {pose === "file" && <g className="q-page">
          <path d="M80 17h15l8 8v22H80z"/><path d="M94 18v8h8M86 33h11M86 39h7" fill="none" stroke="var(--q-face)" strokeWidth="2.5"/>
        </g>}
        {pose === "sleep" && <path className="q-zzz" stroke="var(--cb-signal)" fill="none" strokeWidth="3" d="M79 19h7l-7 8h7M90 3h11L90 15h11"/>}
        {pose === "hmm" && <path className="q-spark" d="M92 13l4-7M99 17l6-2" stroke="var(--cb-signal)" strokeWidth="4"/>}
      </g>
    </svg>
  </span>;
}
