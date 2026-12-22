"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Authenticator } from "@aws-amplify/ui-react";
import { generateClient } from "aws-amplify/data";
import type { Schema } from "@/amplify/data/resource";
import { WGA_SYSTEM_PROMPT } from "@/amplify/data/wga-knowledge";
import { toSpeakable } from "../kiosk/speakable";
import { SonicSession } from "./sonic";
import "../kiosk/kiosk.css";
import "./sonic.css";

const client = generateClient<Schema>({ authMode: "userPool" });

// Nova 2 Sonic voices: "matthew" / "tiffany" (US, can also speak French, Italian,
// German, Spanish, Portuguese and Hindi), "amy" (UK), "olivia" (AU).
const VOICE_ID = "matthew";
// If the assistant keeps interrupting itself because the mic hears the TV
// speakers, set this to false (visitors then can't talk over the assistant).
const ALLOW_BARGE_IN = true;
// End the conversation after this long without anyone speaking.
const INACTIVITY_MS = 30_000;
// A Sonic stream can stay open for at most 8 minutes.
const SESSION_MAX_MS = 7.5 * 60_000;
const SLIDE_MS = 8000;

const WELCOME_TO = "Welcome to Windows of Green Africa";
const INTRO =
  "I'm the WGA virtual assistant. Just speak whenever you're ready, and ask me anything about Windows of Green Africa.";

const SONIC_SYSTEM_PROMPT = `${WGA_SYSTEM_PROMPT}

You are speaking out loud with a visitor at the WGA office reception through a voice kiosk.
- Keep replies to one to three short spoken sentences; offer more detail only if asked.
- Say email addresses and phone numbers naturally and slowly.
- If you did not understand the visitor, politely ask them to repeat.
- If the visitor speaks a language you cannot speak (for example Swahili), apologise briefly and continue in English.
- When the visitor says goodbye or thanks you and is done, say a short friendly goodbye.`;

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

type Status = "idle" | "connecting" | "live";
type WelcomeMessage = Schema["WelcomeMessage"]["type"];

function isCurrent(m: WelcomeMessage, now: Date) {
  if (m.active === false) return false;
  if (m.startsAt && new Date(m.startsAt) > now) return false;
  if (m.endsAt && new Date(m.endsAt) < now) return false;
  return true;
}

function describeError(error: unknown) {
  const name = (error as { name?: string })?.name ?? "";
  const message = (error as { message?: string })?.message ?? String(error);
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Microphone access is blocked. Please allow the microphone for this page.";
  }
  if (name === "NotFoundError") {
    return "No microphone was found. Please connect a microphone.";
  }
  if (name.includes("AccessDenied") || message.includes("not authorized")) {
    return "This account isn't allowed to use the voice assistant. Ask an admin to add it to the KIOSK group, then sign out and in again.";
  }
  return "The voice assistant isn't available right now. Please ask at reception.";
}

export default function SonicKioskPage() {
  return (
    <Authenticator hideSignUp>
      {({ signOut }) => <SonicKiosk onSignOut={signOut} />}
    </Authenticator>
  );
}

function SonicKiosk({ onSignOut }: { onSignOut?: () => void }) {
  const [status, setStatus] = useState<Status>("idle");
  const [speaking, setSpeaking] = useState(false);
  const [heard, setHeard] = useState("");
  const [reply, setReply] = useState("");
  const [notice, setNotice] = useState("");
  const [slide, setSlide] = useState(0);
  const [now, setNow] = useState(() => new Date());
  const [messages, setMessages] = useState<WelcomeMessage[]>([]);

  const sessionRef = useRef<SonicSession | null>(null);
  const inactivityTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const maxTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const clock = setInterval(() => setNow(new Date()), 30_000);
    const slides = setInterval(() => setSlide((s) => (s + 1) % SLIDES.length), SLIDE_MS);
    return () => {
      clearInterval(clock);
      clearInterval(slides);
    };
  }, []);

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

  const current = messages.find((m) => isCurrent(m, now));
  const greeting = current
    ? current.guestName
      ? `Welcome, ${current.guestName}`
      : current.title
    : WELCOME_TO;

  const clearTimers = () => {
    if (inactivityTimerRef.current) clearTimeout(inactivityTimerRef.current);
    if (maxTimerRef.current) clearTimeout(maxTimerRef.current);
    inactivityTimerRef.current = null;
    maxTimerRef.current = null;
  };

  const end = useCallback(() => {
    const session = sessionRef.current;
    sessionRef.current = null;
    clearTimers();
    session?.stop();
    setStatus("idle");
    setSpeaking(false);
    setHeard("");
    setReply("");
  }, []);

  const keepAlive = useCallback(() => {
    if (inactivityTimerRef.current) clearTimeout(inactivityTimerRef.current);
    inactivityTimerRef.current = setTimeout(end, INACTIVITY_MS);
  }, [end]);

  // Stop the stream if the page is closed or navigated away from.
  useEffect(() => () => end(), [end]);

  async function begin() {
    setNotice("");
    setHeard("");
    setReply("");
    setStatus("connecting");

    const session = new SonicSession({
      systemPrompt: SONIC_SYSTEM_PROMPT,
      voiceId: VOICE_ID,
      allowBargeIn: ALLOW_BARGE_IN,
      handlers: {
        onUserText: (text) => {
          setHeard(text);
          setReply("");
          keepAlive();
        },
        onAssistantText: (text) => {
          const clean = toSpeakable(text);
          if (clean) setReply((prev) => (prev ? `${prev} ${clean}` : clean));
          keepAlive();
        },
        onSpeakingChange: (isSpeaking) => {
          setSpeaking(isSpeaking);
          keepAlive();
        },
        onError: (error) => {
          console.error("Nova Sonic error", error);
          setNotice(describeError(error));
        },
        onClosed: () => {
          if (sessionRef.current === session) end();
        },
      },
    });
    sessionRef.current = session;

    try {
      await session.start();
    } catch (error) {
      console.error("Could not start Nova Sonic", error);
      setNotice(describeError(error));
      end();
      return;
    }
    if (sessionRef.current !== session) return;

    setStatus("live");
    session.sendText(
      `A visitor has just tapped Start at the WGA reception kiosk. Greet them by saying exactly: "${greeting}! ${INTRO}" Then wait for their question.`
    );
    keepAlive();
    maxTimerRef.current = setTimeout(end, SESSION_MAX_MS);
  }

  function onMainButton() {
    if (status === "idle") begin();
    else if (status === "live") end();
  }

  const showIntro = status !== "idle" && !heard && !reply;
  const buttonLabel =
    status === "idle" ? "Start" : status === "connecting" ? "Connecting…" : "End conversation";

  return (
    <div className="kiosk">
      <header className="kiosk-header">
        <div className="kiosk-brand">Windows of Green Africa</div>
        <div className="kiosk-header-right">
          {status === "live" && (
            <span className={`sonic-status ${speaking ? "sonic-status-speaking" : ""}`}>
              {speaking ? "Speaking…" : "Listening…"}
            </span>
          )}
          <div className="kiosk-clock">
            {now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
          </div>
        </div>
      </header>

      <main className="kiosk-main">
        {status === "idle" || showIntro ? (
          <>
            <h1 className="kiosk-greeting">{greeting}</h1>
            <p className="kiosk-sub">
              {status === "idle" ? current?.message ?? "Tap Start to begin." : INTRO}
            </p>
            {notice && <p className="kiosk-notice">{notice}</p>}
            {status === "idle" && (
              <div className="kiosk-slide" key={slide}>
                <h2>{SLIDES[slide].title}</h2>
                <p>{SLIDES[slide].text}</p>
              </div>
            )}
          </>
        ) : (
          <div className="kiosk-conversation">
            {heard && <p className="kiosk-heard">&ldquo;{heard}&rdquo;</p>}
            {reply && <p className="kiosk-answer">{reply}</p>}
            {notice && <p className="kiosk-notice">{notice}</p>}
          </div>
        )}
      </main>

      <footer className="kiosk-footer">
        <button
          className={`kiosk-talk ${status === "idle" ? "kiosk-talk-start" : "sonic-end"}`}
          onClick={onMainButton}
          disabled={status === "connecting"}
        >
          {buttonLabel}
        </button>
        {status === "idle" && onSignOut && (
          <button className="sonic-signout" onClick={onSignOut}>
            Sign out
          </button>
        )}
      </footer>
    </div>
  );
}
