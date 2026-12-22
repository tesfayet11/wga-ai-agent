import {
  BedrockRuntimeClient,
  InvokeModelWithBidirectionalStreamCommand,
  type InvokeModelWithBidirectionalStreamInput,
} from "@aws-sdk/client-bedrock-runtime";
import { fetchAuthSession } from "aws-amplify/auth";
import outputs from "@/amplify_outputs.json";

// Nova 2 Sonic is documented; "amazon.nova-2-5-sonic" is also enabled on the
// account and allowed by the KIOSK role if you want to try it.
export const SONIC_MODEL_ID = "amazon.nova-2-sonic-v1:0";

const INPUT_SAMPLE_RATE = 16000;
const OUTPUT_SAMPLE_RATE = 24000;
// Mic audio is sent in ~64 ms chunks.
const INPUT_CHUNK_SAMPLES = 1024;

// Runs on the audio thread and hands raw microphone samples to the page.
const MIC_WORKLET = `
class WgaMicProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) this.port.postMessage(channel.slice(0));
    return true;
  }
}
registerProcessor("wga-mic", WgaMicProcessor);
`;

export type SonicHandlers = {
  /** Final transcript of what the visitor said. */
  onUserText: (text: string) => void;
  /** Text of what the assistant is saying (arrives just before the audio). */
  onAssistantText: (text: string) => void;
  onSpeakingChange: (speaking: boolean) => void;
  onError: (error: unknown) => void;
  /** The stream ended (closed by us, by timeout or by an error). */
  onClosed: () => void;
};

export type SonicOptions = {
  systemPrompt: string;
  voiceId: string;
  /** When false, the mic is muted while the assistant speaks (no barge-in). */
  allowBargeIn: boolean;
  handlers: SonicHandlers;
};

type StreamChunk = InvokeModelWithBidirectionalStreamInput;

/** Async iterable of outgoing events, fed to the SDK as the request body. */
class EventQueue implements AsyncIterable<StreamChunk> {
  private items: Uint8Array[] = [];
  private wake: (() => void) | null = null;
  private closed = false;
  private encoder = new TextEncoder();

  push(event: object) {
    if (this.closed) return;
    this.items.push(this.encoder.encode(JSON.stringify(event)));
    this.notify();
  }

  close() {
    this.closed = true;
    this.notify();
  }

  private notify() {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  [Symbol.asyncIterator](): AsyncIterator<StreamChunk> {
    return {
      next: async (): Promise<IteratorResult<StreamChunk>> => {
        while (this.items.length === 0 && !this.closed) {
          await new Promise<void>((resolve) => (this.wake = resolve));
        }
        const bytes = this.items.shift();
        if (!bytes) return { value: undefined, done: true };
        return { value: { chunk: { bytes } }, done: false };
      },
    };
  }
}

function toBase64(bytes: Uint8Array) {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(
      null,
      Array.prototype.slice.call(bytes, i, i + step) as number[]
    );
  }
  return btoa(binary);
}

function floatToPcm16(samples: Float32Array) {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return new Uint8Array(pcm.buffer);
}

function pcm16Base64ToFloat(base64: string) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const pcm = new Int16Array(bytes.buffer, 0, Math.floor(bytes.length / 2));
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 0x8000;
  return out;
}

function newId() {
  return crypto.randomUUID();
}

type ContentInfo = { role?: string; type?: string; stage?: string };

/** One live voice conversation with Nova Sonic (max ~8 minutes per stream). */
export class SonicSession {
  private queue = new EventQueue();
  private promptName = newId();
  private audioContentName = newId();
  private contents: Record<string, ContentInfo> = {};

  private micStream: MediaStream | null = null;
  private micContext: AudioContext | null = null;
  private micBuffer: number[] = [];

  private playContext: AudioContext | null = null;
  private playing: AudioBufferSourceNode[] = [];
  private nextPlayTime = 0;
  private speaking = false;

  private active = false;
  private stopped = false;

  constructor(private options: SonicOptions) {}

  async start() {
    const { handlers } = this.options;

    this.micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    this.playContext = new AudioContext({ sampleRate: OUTPUT_SAMPLE_RATE });
    this.micContext = new AudioContext({ sampleRate: INPUT_SAMPLE_RATE });

    const workletUrl = URL.createObjectURL(
      new Blob([MIC_WORKLET], { type: "application/javascript" })
    );
    await this.micContext.audioWorklet.addModule(workletUrl);
    URL.revokeObjectURL(workletUrl);

    this.active = true;
    this.queueSessionSetup();

    const source = this.micContext.createMediaStreamSource(this.micStream);
    const worklet = new AudioWorkletNode(this.micContext, "wga-mic");
    worklet.port.onmessage = (e: MessageEvent<Float32Array>) =>
      this.onMicSamples(e.data);
    source.connect(worklet);
    // The worklet outputs silence; connecting it keeps the audio graph running.
    worklet.connect(this.micContext.destination);

    const client = new BedrockRuntimeClient({
      region: outputs.auth.aws_region,
      credentials: async () => {
        const { credentials } = await fetchAuthSession();
        if (!credentials) throw new Error("Not signed in");
        return credentials;
      },
    });

    client
      .send(
        new InvokeModelWithBidirectionalStreamCommand({
          modelId: SONIC_MODEL_ID,
          body: this.queue,
        })
      )
      .then((response) => this.readResponses(response.body))
      .catch((error) => {
        if (!this.stopped) handlers.onError(error);
      })
      .finally(() => {
        this.cleanup();
        handlers.onClosed();
      });
  }

  /** Sends a text message as if the visitor typed it (e.g. to make Sonic speak first). */
  sendText(text: string) {
    if (!this.active) return;
    const contentName = newId();
    this.queue.push({
      event: {
        contentStart: {
          promptName: this.promptName,
          contentName,
          type: "TEXT",
          interactive: true,
          role: "USER",
          textInputConfiguration: { mediaType: "text/plain" },
        },
      },
    });
    this.queue.push({
      event: { textInput: { promptName: this.promptName, contentName, content: text } },
    });
    this.queue.push({
      event: { contentEnd: { promptName: this.promptName, contentName } },
    });
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.active) {
      this.active = false;
      this.queue.push({
        event: {
          contentEnd: { promptName: this.promptName, contentName: this.audioContentName },
        },
      });
      this.queue.push({ event: { promptEnd: { promptName: this.promptName } } });
      this.queue.push({ event: { sessionEnd: {} } });
    }
    // Give the final events a moment to be sent before closing the stream.
    await new Promise((resolve) => setTimeout(resolve, 300));
    this.queue.close();
    this.cleanup();
  }

  private queueSessionSetup() {
    const { systemPrompt, voiceId } = this.options;
    const systemContentName = newId();

    this.queue.push({
      event: {
        sessionStart: {
          inferenceConfiguration: { maxTokens: 1024, topP: 0.9, temperature: 0.7 },
          turnDetectionConfiguration: { endpointingSensitivity: "MEDIUM" },
        },
      },
    });
    this.queue.push({
      event: {
        promptStart: {
          promptName: this.promptName,
          textOutputConfiguration: { mediaType: "text/plain" },
          audioOutputConfiguration: {
            audioType: "SPEECH",
            encoding: "base64",
            mediaType: "audio/lpcm",
            sampleRateHertz: OUTPUT_SAMPLE_RATE,
            sampleSizeBits: 16,
            channelCount: 1,
            voiceId,
          },
        },
      },
    });
    this.queue.push({
      event: {
        contentStart: {
          promptName: this.promptName,
          contentName: systemContentName,
          type: "TEXT",
          interactive: false,
          role: "SYSTEM",
          textInputConfiguration: { mediaType: "text/plain" },
        },
      },
    });
    this.queue.push({
      event: {
        textInput: {
          promptName: this.promptName,
          contentName: systemContentName,
          content: systemPrompt,
        },
      },
    });
    this.queue.push({
      event: { contentEnd: { promptName: this.promptName, contentName: systemContentName } },
    });
    this.queue.push({
      event: {
        contentStart: {
          promptName: this.promptName,
          contentName: this.audioContentName,
          type: "AUDIO",
          interactive: true,
          role: "USER",
          audioInputConfiguration: {
            audioType: "SPEECH",
            encoding: "base64",
            mediaType: "audio/lpcm",
            sampleRateHertz: INPUT_SAMPLE_RATE,
            sampleSizeBits: 16,
            channelCount: 1,
          },
        },
      },
    });
  }

  private onMicSamples(samples: Float32Array) {
    if (!this.active) return;
    // Without barge-in, send silence while speaking so the stream stays alive
    // but the assistant can't hear (and interrupt) itself through the speakers.
    const muted = !this.options.allowBargeIn && this.speaking;
    for (let i = 0; i < samples.length; i++) this.micBuffer.push(muted ? 0 : samples[i]);

    while (this.micBuffer.length >= INPUT_CHUNK_SAMPLES) {
      const chunk = Float32Array.from(this.micBuffer.splice(0, INPUT_CHUNK_SAMPLES));
      this.queue.push({
        event: {
          audioInput: {
            promptName: this.promptName,
            contentName: this.audioContentName,
            content: toBase64(floatToPcm16(chunk)),
          },
        },
      });
    }
  }

  private async readResponses(body: AsyncIterable<any> | undefined) {
    if (!body) return;
    const decoder = new TextDecoder();
    const iterator = body[Symbol.asyncIterator]();
    while (true) {
      const { value, done } = await iterator.next();
      if (done || this.stopped) return;

      if (value?.chunk?.bytes) {
        let message: any;
        try {
          message = JSON.parse(decoder.decode(value.chunk.bytes));
        } catch {
          continue;
        }
        this.handleEvent(message?.event ?? {});
        continue;
      }

      const errorKey = Object.keys(value ?? {}).find((k) => k.endsWith("Exception"));
      if (errorKey) throw Object.assign(new Error(value[errorKey]?.message ?? errorKey), { name: errorKey });
    }
  }

  private handleEvent(event: any) {
    const { handlers } = this.options;

    if (event.contentStart) {
      const c = event.contentStart;
      let stage: string | undefined;
      try {
        stage = c.additionalModelFields
          ? JSON.parse(c.additionalModelFields).generationStage
          : undefined;
      } catch {
        stage = undefined;
      }
      this.contents[c.contentId] = { role: c.role, type: c.type, stage };
      return;
    }

    if (event.textOutput) {
      const t = event.textOutput;
      const info = this.contents[t.contentId] ?? {};
      const content: string = t.content ?? "";
      if (content.includes('"interrupted"')) {
        this.interruptPlayback();
        return;
      }
      if (info.role === "USER") handlers.onUserText(content);
      // SPECULATIVE text arrives just before its audio, so it is shown while speaking.
      else if (info.role === "ASSISTANT" && info.stage !== "FINAL") handlers.onAssistantText(content);
      return;
    }

    if (event.audioOutput) {
      this.playAudio(pcm16Base64ToFloat(event.audioOutput.content));
      return;
    }

    if (event.contentEnd) {
      if (event.contentEnd.stopReason === "INTERRUPTED") this.interruptPlayback();
      delete this.contents[event.contentEnd.contentId];
    }
  }

  private playAudio(samples: Float32Array) {
    const ctx = this.playContext;
    if (!ctx || samples.length === 0) return;

    const buffer = ctx.createBuffer(1, samples.length, OUTPUT_SAMPLE_RATE);
    buffer.getChannelData(0).set(samples);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);

    const startAt = Math.max(ctx.currentTime, this.nextPlayTime);
    source.start(startAt);
    this.nextPlayTime = startAt + buffer.duration;
    this.playing.push(source);
    this.setSpeaking(true);

    source.onended = () => {
      this.playing = this.playing.filter((s) => s !== source);
      if (this.playing.length === 0) this.setSpeaking(false);
    };
  }

  private interruptPlayback() {
    const sources = this.playing;
    this.playing = [];
    sources.forEach((s) => {
      try {
        s.stop();
      } catch {
        // Already stopped.
      }
    });
    this.nextPlayTime = 0;
    this.setSpeaking(false);
  }

  private setSpeaking(speaking: boolean) {
    if (this.speaking === speaking) return;
    this.speaking = speaking;
    this.options.handlers.onSpeakingChange(speaking);
  }

  private cleanup() {
    this.active = false;
    this.interruptPlayback();
    this.micStream?.getTracks().forEach((t) => t.stop());
    this.micStream = null;
    this.micContext?.close().catch(() => {});
    this.micContext = null;
    this.playContext?.close().catch(() => {});
    this.playContext = null;
  }
}
