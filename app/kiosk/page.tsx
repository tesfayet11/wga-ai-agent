"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { generateClient } from "aws-amplify/data";
import type { Schema } from "@/amplify/data/resource";
import { speakWithPolly, stopPolly, warmUpPolly } from "./polly";
import { toSpeakable } from "./speakable";
import "./kiosk.css";

const client = generateClient<Schema>({ authMode: "identityPool" });

type Phase = "idle" | "listening" | "thinking" | "answer";
type Lang = {
  label: string;
  speech: string;
  start: string;
  talk: string;
  welcomeTo: string;
  welcomeName: string;
  // Shown under the greeting and spoken after it when the visitor taps Start.
  intro: string;
};
type Turn = { role: "user" | "assistant"; text: string };

const LANGUAGES: Lang[] = [
  {
    label: "English",
    speech: "en-US",
    start: "Start",
    talk: "Tap to talk",
    welcomeTo: "Welcome to Windows of Green Africa",
    welcomeName: "Welcome,",
    intro:
      "I'm the WGA virtual assistant. Whenever you need further assistance, just tap the Tap to talk button and ask me your question.",
  },
  {
    label: "Kiswahili",
    speech: "sw-TZ",
    start: "Anza",
    talk: "Gusa uongee",
    welcomeTo: "Karibu Windows of Green Africa",
    welcomeName: "Karibu,",
    intro:
      "Mimi ni msaidizi wa kidijitali wa WGA. Ukihitaji msaada zaidi, gusa kitufe cha Gusa uongee kisha uulize swali lako.",
  },
];

const SLIDES = [
  {
    title: "Green Infrastructure & Construction",
    text: "River, drainage, water and civil works delivered with climate-resilient engineering.",
  },
  {
    title: "Design, Planning & Consultancy",
    text: "Landscape-led master planning that coordinates ecology, mobility, water and urban space.",
  },
  {
    title: "Green Technology Trading",
    text: "Solar PV, e-mobility, IoT sensors and drones for low-carbon development.",
  },
  {
    title: "Manufacturing",
    text: "Local assembly of low-carbon technologies to create jobs and secure supply.",
  },
];

const SLIDE_MS = 8000;
const ANSWER_VISIBLE_MS = 15000;
// After the welcome, return to the Start screen if nobody taps to talk.
const STARTED_IDLE_MS = 30000;
const MAX_HISTORY_TURNS = 6;
// If the voice takes longer than this, show the answer text anyway.
const SHOW_TEXT_FALLBACK_MS = 6000;

type WelcomeMessage = Schema["WelcomeMessage"]["type"];

function isCurrent(m: WelcomeMessage, now: Date) {
  if (m.active === false) return false;
  if (m.startsAt && new Date(m.startsAt) > now) return false;
  if (m.endsAt && new Date(m.endsAt) < now) return false;
  return true;
}

// The Web Speech API is not in TypeScript's DOM types, so it is accessed loosely.
function getRecognitionCtor(): any {
  if (typeof window === "undefined") return null;
  const w = window as any;
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

export default function Kiosk() {
  const [phase, setPhase] = useState<Phase>("idle");
  const [started, setStarted] = useState(false);
  const [lang, setLang] = useState<Lang>(LANGUAGES[0]);
  const [heard, setHeard] = useState("");
  const [answer, setAnswer] = useState("");
  const [notice, setNotice] = useState("");
  const [slide, setSlide] = useState(0);
  const [now, setNow] = useState(() => new Date());
  const [messages, setMessages] = useState<WelcomeMessage[]>([]);
  const [speechSupported, setSpeechSupported] = useState(true);
  const [typed, setTyped] = useState("");

  const recognitionRef = useRef<any>(null);
  const historyRef = useRef<Turn[]>([]);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showAnswerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setSpeechSupported(getRecognitionCtor() !== null);
  }, []);

  // Clock and slide rotation.
  useEffect(() => {
    const clock = setInterval(() => setNow(new Date()), 30_000);
    const slides = setInterval(
      () => setSlide((s) => (s + 1) % SLIDES.length),
      SLIDE_MS
    );
    return () => {
      clearInterval(clock);
      clearInterval(slides);
    };
  }, []);

  // Welcome messages managed by admins; refreshed every 5 minutes.
  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const { data } = await client.models.WelcomeMessage.list();
        if (!cancelled) setMessages(data ?? []);
      } catch (e) {
        console.error("Could not load welcome messages", e);
      }
    }
    load();
    const refresh = setInterval(load, 5 * 60_000);
    return () => {
      cancelled = true;
      clearInterval(refresh);
    };
  }, []);

  useEffect(() => {
    warmUpPolly();
  }, []);

  const clearResetTimer = () => {
    if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    resetTimerRef.current = null;
  };

  const stopSpeaking = () => {
    if (showAnswerTimerRef.current) clearTimeout(showAnswerTimerRef.current);
    showAnswerTimerRef.current = null;
    window.speechSynthesis?.cancel();
    stopPolly();
  };

  const goIdle = useCallback(() => {
    clearResetTimer();
    stopSpeaking();
    recognitionRef.current?.abort?.();
    historyRef.current = [];
    setHeard("");
    setAnswer("");
    setNotice("");
    setPhase("idle");
    setStarted(false);
  }, []);

  const scheduleReset = useCallback(
    (afterMs: number = ANSWER_VISIBLE_MS) => {
      clearResetTimer();
      resetTimerRef.current = setTimeout(goIdle, afterMs);
    },
    [goIdle]
  );

  const speakWithBrowser = useCallback(
    (text: string, language: Lang, resetAfterMs: number) => {
      const synth = window.speechSynthesis;
      if (!synth) {
        scheduleReset(resetAfterMs);
        return;
      }
      synth.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = language.speech;
      utterance.onend = () => scheduleReset(resetAfterMs);
      utterance.onerror = () => scheduleReset(resetAfterMs);
      synth.speak(utterance);
    },
    [scheduleReset]
  );

  // showAnswer is called when the voice starts, so text and sound appear together.
  const speak = useCallback(
    (
      rawText: string,
      language: Lang,
      showAnswer: () => void,
      resetAfterMs: number = ANSWER_VISIBLE_MS
    ) => {
      const text = toSpeakable(rawText);
      if (!text || !language.speech.startsWith("en")) {
        // Browser voice for Swahili (Polly has none); it starts immediately.
        showAnswer();
        if (text) speakWithBrowser(text, language, resetAfterMs);
        else scheduleReset(resetAfterMs);
        return;
      }

      let shown = false;
      const show = () => {
        if (shown) return;
        shown = true;
        if (showAnswerTimerRef.current) clearTimeout(showAnswerTimerRef.current);
        showAnswerTimerRef.current = null;
        showAnswer();
      };
      showAnswerTimerRef.current = setTimeout(show, SHOW_TEXT_FALLBACK_MS);

      speakWithPolly(text, show)
        .then((completed) => {
          if (completed) scheduleReset(resetAfterMs);
        })
        .catch((e) => {
          console.error("Polly failed, using browser voice", e);
          show();
          speakWithBrowser(text, language, resetAfterMs);
        });
    },
    [scheduleReset, speakWithBrowser]
  );

  const ask = useCallback(
    async (question: string, language: Lang) => {
      setHeard(question);
      setPhase("thinking");

      const history = historyRef.current
        .slice(-MAX_HISTORY_TURNS)
        .map((t) => `${t.role}: ${t.text}`)
        .join("\n");

      const { data, errors } = await client.generations.askWga({
        question,
        history,
      });
      if (errors?.length) console.error("askWga failed", errors);

      const reply = toSpeakable(
        data?.answer ??
          "Sorry, I could not answer that right now. Please ask at reception."
      );

      historyRef.current.push(
        { role: "user", text: question },
        { role: "assistant", text: reply }
      );
      setAnswer(reply);
      speak(reply, language, () => setPhase("answer"));
    },
    [speak]
  );

  const startListening = useCallback(() => {
    const Ctor = getRecognitionCtor();
    if (!Ctor) return;

    clearResetTimer();
    stopSpeaking();
    setAnswer("");
    setHeard("");
    setNotice("");

    const recognition = new Ctor();
    recognition.lang = lang.speech;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    let finalText = "";
    let failed = false;

    recognition.onresult = (event: any) => {
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        if (result.isFinal) finalText += result[0].transcript;
        else interim += result[0].transcript;
      }
      setHeard((finalText + interim).trim());
    };

    recognition.onerror = (event: any) => {
      failed = true;
      console.error("Speech recognition error", event.error);
      if (event.error === "not-allowed" || event.error === "service-not-allowed") {
        setNotice("Microphone access is blocked. Please allow the microphone for this page.");
      } else if (event.error === "no-speech") {
        setNotice("I didn't hear anything. Tap the button and try again.");
      } else {
        setNotice("Speech recognition isn't working right now. You can type your question instead.");
      }
    };

    recognition.onend = () => {
      const text = finalText.trim();
      if (text) {
        ask(text, lang);
      } else {
        setPhase("idle");
        if (!failed) setNotice("I didn't catch that. Tap the button and try again.");
        scheduleReset(STARTED_IDLE_MS);
      }
    };

    recognitionRef.current = recognition;
    setPhase("listening");
    try {
      recognition.start();
    } catch (e) {
      console.error(e);
      setPhase("idle");
    }
  }, [ask, lang, scheduleReset]);

  const current = messages.filter((m) => isCurrent(m, now));
  const current0 = current[0];
  const greeting = current0
    ? current0.guestName
      ? `${lang.welcomeName} ${current0.guestName}`
      : current0.title
    : lang.welcomeTo;

  function begin() {
    clearResetTimer();
    stopSpeaking();
    setNotice("");
    setStarted(true);
    speak(`${greeting}! ${lang.intro}`, lang, () => {}, STARTED_IDLE_MS);
  }

  function onTap() {
    if (!started) {
      begin();
    } else if (phase === "listening") {
      recognitionRef.current?.stop?.();
    } else if (phase === "thinking") {
      return;
    } else {
      startListening();
    }
  }

  function onTypedSubmit(e: React.FormEvent) {
    e.preventDefault();
    const text = typed.trim();
    if (!text || phase === "thinking") return;
    setTyped("");
    clearResetTimer();
    stopSpeaking();
    ask(text, lang);
  }

  const subGreeting = !speechSupported
    ? current0?.message ?? "Type your question below."
    : started
      ? lang.intro
      : current0?.message ?? `Tap ${lang.start} to begin.`;

  const buttonLabel = !started
    ? lang.start
    : phase === "listening"
      ? "Listening… tap to stop"
      : phase === "thinking"
        ? "Thinking…"
        : lang.talk;

  return (
    <div className="kiosk">
      <header className="kiosk-header">
        <div className="kiosk-brand">Windows of Green Africa</div>
        <div className="kiosk-clock">
          {now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
        </div>
      </header>

      <main className="kiosk-main">
        {phase === "idle" && (
          <>
            <h1 className="kiosk-greeting">{greeting}</h1>
            <p className="kiosk-sub">{subGreeting}</p>
            {notice && <p className="kiosk-notice">{notice}</p>}
            <div className="kiosk-slide" key={slide}>
              <h2>{SLIDES[slide].title}</h2>
              <p>{SLIDES[slide].text}</p>
            </div>
          </>
        )}

        {phase !== "idle" && (
          <div className="kiosk-conversation">
            {heard && <p className="kiosk-heard">&ldquo;{heard}&rdquo;</p>}
            {phase === "thinking" && <p className="kiosk-answer">Let me check…</p>}
            {phase === "answer" && <p className="kiosk-answer">{answer}</p>}
            {phase === "listening" && !heard && (
              <p className="kiosk-answer">I&apos;m listening…</p>
            )}
          </div>
        )}
      </main>

      <footer className="kiosk-footer">
        <div className="kiosk-langs">
          {LANGUAGES.map((l) => (
            <button
              key={l.speech}
              className={l.speech === lang.speech ? "kiosk-lang active" : "kiosk-lang"}
              onClick={() => setLang(l)}
              disabled={phase === "listening" || phase === "thinking"}
            >
              {l.label}
            </button>
          ))}
        </div>

        {speechSupported ? (
          <button
            className={`kiosk-talk kiosk-talk-${started ? phase : "start"}`}
            onClick={onTap}
            disabled={phase === "thinking"}
          >
            {buttonLabel}
          </button>
        ) : (
          <form className="kiosk-typed" onSubmit={onTypedSubmit}>
            <input
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              placeholder="Voice input isn't supported in this browser. Type your question…"
              maxLength={500}
            />
            <button type="submit" disabled={!typed.trim() || phase === "thinking"}>
              Ask
            </button>
          </form>
        )}

        {phase === "answer" && (
          <button className="kiosk-done" onClick={goIdle}>
            Done
          </button>
        )}
      </footer>
    </div>
  );
}
