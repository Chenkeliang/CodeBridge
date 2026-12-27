import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ShieldAlert, Stamp, X } from "@/components/icons";
import { Button } from "./ui/button";
import "./decision-dialog.css";

interface Decision {
  title: string;
  detail: string;
  confirmLabel: string;
  cancelLabel?: string;
  inputLabel?: string;
  danger?: boolean;
}

/** Only the explicit action resolves with a string. Cancellation and unmount resolve with null. */
export function useDecision() {
  const [prompt, setPrompt] = useState<Decision | null>(null);
  const pending = useRef<((answer: string | null) => void) | null>(null);
  const ask = useCallback(
    (next: Decision) =>
      new Promise<string | null>((resolve) => {
        if (pending.current) {
          resolve(null);
          return;
        }
        pending.current = resolve;
        setPrompt(next);
      }),
    [],
  );
  useEffect(
    () => () => {
      pending.current?.(null);
      pending.current = null;
    },
    [],
  );
  const decide = (answer: string | null) => {
    const resolve = pending.current;
    if (!resolve) return;
    pending.current = null;
    setPrompt(null);
    resolve(answer);
  };
  return [ask, prompt && <DecisionDialog key={prompt.title} prompt={prompt} decide={decide} />] as const;
}

function DecisionDialog({ prompt, decide }: { prompt: Decision; decide: (value: string | null) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  const [answer, setAnswer] = useState("");
  useEffect(() => {
    const element = ref.current;
    element?.showModal?.();
    element?.querySelector<HTMLElement>("[data-initial]")?.focus();
    return () => element?.close?.();
  }, []);
  const Icon = prompt.danger ? ShieldAlert : Stamp;
  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      aria-describedby={id + "-detail"}
      className="cb-decision"
      data-caution={!!prompt.danger}
      onCancel={(e) => {
        e.preventDefault();
        decide(null);
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) decide(null);
      }}
    >
      <div>
        <header>
          <div className="decision-mark">
            <Icon size={22} />
          </div>
          <h2 id={id}>{prompt.title}</h2>
          <button type="button" aria-label="关闭确认窗口" onClick={() => decide(null)}>
            <X size={17} />
          </button>
        </header>
        <p id={id + "-detail"}>{prompt.detail}</p>
        {prompt.inputLabel && (
          <label>
            {prompt.inputLabel}
            <input
              data-initial
              value={answer}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setAnswer(e.target.value)}
            />
          </label>
        )}
        <footer>
          <Button
            type="button"
            data-initial={!prompt.inputLabel || undefined}
            variant="outline"
            onClick={() => decide(null)}
          >
            {prompt.cancelLabel ?? "取消"}
          </Button>
          <Button
            type="button"
            variant={prompt.danger ? "destructive" : "secondary"}
            disabled={!!prompt.inputLabel && !answer.trim()}
            onClick={() => decide(answer.trim())}
          >
            {prompt.confirmLabel}
          </Button>
        </footer>
      </div>
    </dialog>
  );
}
