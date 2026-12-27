import { useEffect, useRef, useState } from "react";
import { AudioLines, Square } from "./icons";
import { Button } from "./ui/button";
import { useDecision } from "./decision-dialog";

interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: (event: { results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void;
  onerror: (event: { error: string }) => void;
  onend: () => void;
  start(): void;
  stop(): void;
  abort(): void;
}
type VoiceWindow = Window & {
  SpeechRecognition?: new () => Recognition;
  webkitSpeechRecognition?: new () => Recognition;
};

export function Dictation({ onText, disabled }: { onText: (text: string) => void; disabled: boolean }) {
  const [ask, prompt] = useDecision();
  const [listening, setListening] = useState(false);
  const [problem, setProblem] = useState("");
  const active = useRef<Recognition | null>(null);
  useEffect(() => {
    const abort = () => {
      const speech = active.current;
      active.current = null;
      speech?.abort();
      setListening(false);
    };
    document.addEventListener("visibilitychange", abort);
    if (disabled) abort();
    return () => {
      document.removeEventListener("visibilitychange", abort);
      abort();
    };
  }, [disabled]);
  const browser = window as VoiceWindow;
  const Speech = browser.SpeechRecognition ?? browser.webkitSpeechRecognition;
  if (!Speech || !window.isSecureContext) return null;

  async function dictate() {
    if (active.current) {
      active.current.stop();
      return;
    }
    if (
      !Speech || await ask({
          title: "开始语音输入？",
          confirmLabel: "使用麦克风",
          detail: "浏览器可能会将音频交给语音识别服务。转写结果只添加到草稿，请检查后手动发送。",
        }) === null
    ) return;
    setProblem("");
    try {
      const speech = new Speech();
      speech.lang = document.documentElement.lang || "zh-CN";
      speech.continuous = false;
      speech.interimResults = false;
      speech.onresult = (event) => {
        if (active.current !== speech) return;
        const transcript = Array.from(event.results).filter((r) => r.isFinal).map((r) => r[0].transcript).join("")
          .trim();
        if (transcript) onText(transcript);
      };
      speech.onerror = (event) => {
        if (active.current === speech) {
          setProblem(event.error === "not-allowed" ? "未获得麦克风权限" : "未听清，请重试或键入");
        }
      };
      speech.onend = () => {
        if (active.current !== speech) return;
        active.current = null;
        setListening(false);
      };
      active.current = speech;
      speech.start();
      setListening(true);
    } catch {
      active.current = null;
      setListening(false);
      setProblem("语音输入暂不可用，请键入");
    }
  }

  const label = listening ? "结束语音输入" : "语音输入";
  return (
    <>
      {prompt}
      {problem && (
        <button className="cb-dictation-error" title="关闭提示" onClick={() => setProblem("")} type="button">
          {problem}
        </button>
      )}
      <Button
        className="cb-voice"
        size="icon"
        variant="ghost"
        aria-label={label}
        title={label}
        type="button"
        aria-pressed={listening}
        disabled={disabled}
        onClick={() => void dictate()}
      >
        {listening ? <Square size={15} /> : <AudioLines />}
      </Button>
    </>
  );
}
