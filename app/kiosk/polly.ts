import {
  PollyClient,
  SynthesizeSpeechCommand,
  type LanguageCode,
} from "@aws-sdk/client-polly";
import { fetchAuthSession } from "aws-amplify/auth";
import outputs from "@/amplify_outputs.json";
import { splitSentences } from "./speakable";

// Amazon Polly generative voices are used for English. Polly has no Swahili voice.
const POLLY_VOICE = "Matthew";
const POLLY_ENGINE = "generative";
const LANGUAGE: LanguageCode = "en-US";
const MAX_CHARS = 2900;

let client: PollyClient | null = null;
let playbackId = 0;
let current: { audio: HTMLAudioElement; cancel: () => void } | null = null;

function getClient() {
  if (!client) {
    client = new PollyClient({
      region: outputs.auth.aws_region,
      credentials: async () => {
        const { credentials } = await fetchAuthSession();
        if (!credentials) throw new Error("No AWS credentials available for Polly");
        return credentials;
      },
    });
  }
  return client;
}

/** Creates the Polly client and fetches guest credentials ahead of the first question. */
export function warmUpPolly() {
  getClient();
  fetchAuthSession().catch((e) =>
    console.error("Could not prefetch AWS credentials", e)
  );
}

async function synthesize(text: string) {
  const response = await getClient().send(
    new SynthesizeSpeechCommand({
      Text: text,
      OutputFormat: "mp3",
      VoiceId: POLLY_VOICE,
      Engine: POLLY_ENGINE,
      LanguageCode: LANGUAGE,
    })
  );
  if (!response.AudioStream) throw new Error("Polly returned no audio");
  const bytes = await response.AudioStream.transformToByteArray();
  return URL.createObjectURL(new Blob([bytes], { type: "audio/mpeg" }));
}

/** Plays one clip. Resolves true when it finishes, false if stopped. */
function play(url: string, onPlaying: () => void) {
  return new Promise<boolean>((resolve, reject) => {
    const audio = new Audio(url);
    const finish = (completed: boolean) => {
      if (current?.audio === audio) current = null;
      resolve(completed);
    };
    current = { audio, cancel: () => finish(false) };
    audio.onended = () => finish(true);
    audio.onerror = () => reject(new Error("Audio playback failed"));
    audio.play().then(onPlaying, reject);
  });
}

export function stopPolly() {
  playbackId++;
  if (current) {
    current.audio.pause();
    current.cancel();
  }
}

/**
 * Speaks text sentence by sentence: all sentences are synthesized in parallel
 * and playback starts as soon as the first one is ready.
 * Calls onStart when audio first begins. Resolves true when finished, false if
 * stopped. Rejects only if nothing could be played.
 */
export async function speakWithPolly(text: string, onStart?: () => void) {
  stopPolly();
  const id = playbackId;

  const pending = splitSentences(text.slice(0, MAX_CHARS)).map(synthesize);
  pending.forEach((p) => p.catch(() => {}));

  let started = false;
  const markStarted = () => {
    if (!started) {
      started = true;
      onStart?.();
    }
  };

  try {
    for (const clip of pending) {
      try {
        const url = await clip;
        if (id !== playbackId) return false;
        const completed = await play(url, markStarted);
        if (!completed || id !== playbackId) return false;
      } catch (e) {
        if (!started) throw e;
        console.error("Polly playback stopped early", e);
        return true;
      }
    }
    return true;
  } finally {
    pending.forEach((p) => p.then(URL.revokeObjectURL, () => {}));
  }
}
