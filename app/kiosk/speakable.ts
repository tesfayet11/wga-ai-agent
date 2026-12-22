// Built with RegExp() because the project targets ES5, where TypeScript rejects
// the `u` flag in regex literals.
const EMOJI = new RegExp(
  "[\\p{Extended_Pictographic}\\p{Regional_Indicator}\\u{1F3FB}-\\u{1F3FF}\\u200D\\uFE0F\\u20E3]",
  "gu"
);

// Very short fragments (e.g. "Dr.") are merged with the next sentence so speech
// doesn't sound choppy.
const MIN_CHUNK_CHARS = 40;

/** Splits text into sentence-sized chunks for incremental text-to-speech. */
export function splitSentences(text: string) {
  // A sentence ends at . ! ? only when followed by whitespace, so emails,
  // web addresses and decimals ("epc.com", "2.5") stay intact.
  const parts =
    text.match(/(?:[^.!?\n]|[.!?]+(?=\S))+(?:[.!?]+(?=\s|$)|\n|$)/g) ?? [text];
  const chunks: string[] = [];
  let buffer = "";
  for (const part of parts) {
    buffer += part;
    if (buffer.trim().length >= MIN_CHUNK_CHARS) {
      chunks.push(buffer.trim());
      buffer = "";
    }
  }
  const rest = buffer.trim();
  if (rest) {
    if (chunks.length) chunks[chunks.length - 1] += " " + rest;
    else chunks.push(rest);
  }
  return chunks;
}

/** Removes emoji and Markdown symbols so text-to-speech reads it like a person would. */
export function toSpeakable(text: string) {
  return text
    .replace(EMOJI, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`#>~]+/g, "")
    .replace(/^\s*[-•]\s+/gm, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ +([!?.,;:])/g, "$1")
    .replace(/[ \t]+$/gm, "")
    .trim();
}
