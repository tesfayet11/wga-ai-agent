"use client";

import { useState, type FormEvent } from "react";
import { generateClient } from "aws-amplify/data";
import type { Schema } from "@/amplify/data/resource";

const client = generateClient<Schema>({ authMode: "identityPool" });

type Message = { role: "user" | "assistant"; text: string };

const MAX_HISTORY_MESSAGES = 6;

export default function AskWga() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);

  async function ask(event: FormEvent) {
    event.preventDefault();
    const question = input.trim();
    if (!question || loading) return;

    const history = messages
      .slice(-MAX_HISTORY_MESSAGES)
      .map((m) => `${m.role}: ${m.text}`)
      .join("\n");

    setMessages((prev) => [...prev, { role: "user", text: question }]);
    setInput("");
    setLoading(true);

    const { data, errors } = await client.generations.askWga({
      question,
      history,
    });

    if (errors?.length) console.error("askWga failed", errors);

    const answer =
      data?.answer ??
      (errors?.length
        ? "Sorry, something went wrong. Please try again."
        : "Sorry, I don't have an answer for that.");

    setMessages((prev) => [...prev, { role: "assistant", text: answer }]);
    setLoading(false);
  }

  return (
    <main className="chat">
      <h1>Ask WGA</h1>
      <p className="chat-intro">
        Hi! I&apos;m the Windows of Green Africa assistant. Ask me anything
        about our businesses.
      </p>

      <div className="chat-messages">
        {messages.map((m, i) => (
          <div key={i} className={`chat-message chat-message-${m.role}`}>
            {m.text}
          </div>
        ))}
        {loading && (
          <div className="chat-message chat-message-assistant">Thinking…</div>
        )}
      </div>

      <form className="chat-form" onSubmit={ask}>
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Type your question…"
          maxLength={1000}
          disabled={loading}
        />
        <button type="submit" disabled={loading || !input.trim()}>
          Send
        </button>
      </form>
    </main>
  );
}
