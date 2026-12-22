"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { generateClient } from "aws-amplify/data";
import type { Schema } from "@/amplify/data/resource";
import { speakWithPolly, stopPolly } from "./polly";
import { toSpeakable } from "./speakable";
import "./kiosk.css";

const client = generateClient<Schema>({ authMode: "identityPool" });

type Phase = "idle" | "listening" | "thinking" | "answer";
type Lang = { label: string; speech: string };
type Turn = { role: "user" | "assistant"; text: string };

const LANGUAGES: Lang[] = [
  { label: "English", speech: "en-US" },
  { label: "Kiswahili", speech: "sw-TZ" },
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
const MAX_HISTORY_TURNS = 6;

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

  const clearResetTimer = () => {
    if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    resetTimerRef.current = null;
  };

  const goIdle = useCallback(() => {
    clearResetTimer();
    window.speechSynthesis?.cancel();
    stopPolly();
    recognitionRef.current?.abort?.();
    historyRef.current = [];
    setHeard("");
    setAnswer("");
    setNotice("");
    setPhase("idle");
  }, []);

  const scheduleReset = useCallback(() => {
    clearResetTimer();
    resetTimerRef.current = setTimeout(goIdle, ANSWER_VISIBLE_MS);
  }, [goIdle]);

  const speakWithBrowser = useCallback(
    (text: string, language: Lang) => {
      const synth = window.speechSynthesis;
      if (!synth) {
        scheduleReset();
        return;
      }
      synth.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = language.speech;
      utterance.onend = scheduleReset;
      utterance.onerror = scheduleReset;
      synth.speak(utterance);
    },
    [scheduleReset]
  );

  const speak = useCallback(
    (rawText: string, language: Lang) => {
      const text = toSpeakable(rawText);
      if (!text) {
        scheduleReset();
        return;
      }
      // Polly (natural voice) for English; browser voice for Swahili or if Polly fails.
      if (language.speech.startsWith("en")) {
        speakWithPolly(text, "en-US")
          .then(scheduleReset)
          .catch((e) => {
            console.error("Polly failed, using browser voice", e);
            speakWithBrowser(text, language);
          });
      } else {
        speakWithBrowser(text, language);
      }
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
      setPhase("answer");
      speak(reply, language);
    },
    [speak]
  );

  const startListening = useCallback(() => {
    const Ctor = getRecognitionCtor();
    if (!Ctor) return;

    clearResetTimer();
    window.speechSynthesis?.cancel();
    stopPolly();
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
  }, [ask, lang]);

  function onTap() {
    if (phase === "listening") {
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
    window.speechSynthesis?.cancel();
    stopPolly();
    ask(text, lang);
  }

  const current = messages.filter((m) => isCurrent(m, now));
  const current0 = current[0];
  const greeting = current0
    ? current0.guestName
      ? `Welcome, ${current0.guestName}`
      : current0.title
    : "Welcome to Windows of Green Africa";
  const subGreeting = current0?.message ?? "Tap the button and ask me anything about WGA.";

  const buttonLabel =
    phase === "listening"
      ? "Listening… tap to stop"
      : phase === "thinking"
        ? "Thinking…"
        : "Tap to talk";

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
            className={`kiosk-talk kiosk-talk-${phase}`}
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
