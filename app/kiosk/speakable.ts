// Built with RegExp() because the project targets ES5, where TypeScript rejects
// the `u` flag in regex literals.
const EMOJI = new RegExp(
  "[\\p{Extended_Pictographic}\\p{Regional_Indicator}\\u{1F3FB}-\\u{1F3FF}\\u200D\\uFE0F\\u20E3]",
  "gu"
);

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
