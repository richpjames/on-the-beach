import { generateText, type UserContent } from "ai";
import type { AiFeature } from "./config";
import { resolveAiModel } from "./model";

/**
 * The one seam the AI features call: a prompt — and optionally a cover image —
 * goes to whichever model the environment names, and the answer's text comes
 * back. Callers parse the JSON themselves, tolerantly: not every model honours
 * a JSON-only instruction the same way, and the parsers already read fenced
 * and stray-text answers.
 *
 * Returns null when the answer carries no text. Throws when the service call
 * itself fails, so callers can tell an unreadable answer from a service down.
 */
export async function completeJsonPrompt(
  feature: AiFeature,
  prompt: string,
  imageBase64?: string,
): Promise<string | null> {
  const content: UserContent = [];
  if (imageBase64) {
    // image/jpeg is the fallback label for bytes the SDK can't recognise;
    // for known formats it sniffs the bytes and overrides the label, so a
    // PNG cover reaches providers that validate media_type (anthropic) as PNG.
    content.push({ type: "image", image: `data:image/jpeg;base64,${imageBase64}` });
  }
  content.push({ type: "text", text: prompt });

  const result = await generateText({
    model: resolveAiModel(feature),
    temperature: 0,
    // No retries: a failed call degrades gracefully at the caller, and
    // retrying here would double the wait on an already slow scan.
    maxRetries: 0,
    messages: [{ role: "user", content }],
  });

  const text = result.text.trim();
  return text.length > 0 ? text : null;
}
