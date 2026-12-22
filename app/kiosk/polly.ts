import {
  PollyClient,
  SynthesizeSpeechCommand,
  type LanguageCode,
} from "@aws-sdk/client-polly";
import { fetchAuthSession } from "aws-amplify/auth";
import outputs from "@/amplify_outputs.json";

// Amazon Polly generative voices are used for English. Polly has no Swahili voice.
const POLLY_VOICE = "Matthew";
const POLLY_ENGINE = "generative";
const MAX_CHARS = 2900;

let current: { audio: HTMLAudioElement; url: string } | null = null;

export function stopPolly() {
  if (!current) return;
  current.audio.pause();
  URL.revokeObjectURL(current.url);
  current = null;
}

/** Speaks text with Polly. Resolves when playback ends; rejects on any failure. */
export async function speakWithPolly(
  text: string,
  languageCode: LanguageCode = "en-US"
) {
  stopPolly();

  const { credentials } = await fetchAuthSession();
  if (!credentials) throw new Error("No AWS credentials available for Polly");

  const client = new PollyClient({
    region: outputs.auth.aws_region,
    credentials,
  });

  const response = await client.send(
    new SynthesizeSpeechCommand({
      Text: text.slice(0, MAX_CHARS),
      OutputFormat: "mp3",
      VoiceId: POLLY_VOICE,
      Engine: POLLY_ENGINE,
      LanguageCode: languageCode,
    })
  );
  if (!response.AudioStream) throw new Error("Polly returned no audio");

  const bytes = await response.AudioStream.transformToByteArray();
  const url = URL.createObjectURL(new Blob([bytes], { type: "audio/mpeg" }));
  const audio = new Audio(url);
  current = { audio, url };

  await new Promise<void>((resolve, reject) => {
    audio.onended = () => resolve();
    audio.onerror = () => reject(new Error("Audio playback failed"));
    audio.play().catch(reject);
  });

  if (current?.audio === audio) {
    URL.revokeObjectURL(url);
    current = null;
  }
}
