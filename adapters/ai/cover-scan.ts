/**
 * Reading a music release off a cover photo. The prompts and the tolerant
 * parsing are the feature; the model that answers is whichever one
 * `adapters/ai/config.ts` resolves — Mistral by default, but any provider in
 * the registry reads the same cover.
 */
import type { ScanResult } from "../../domain/types";
import { parseScanJson } from "../../domain/scan-parser";
import { completeJsonPrompt } from "./complete";
import { isAiConfigured } from "./config";

const SCAN_PROMPT =
  "You are reading a photo of a music release cover. " +
  "Respond with JSON only using keys artist, title, artistConfidence, and titleConfidence. " +
  "artistConfidence and titleConfidence are numbers from 0 to 1 reflecting your certainty about each extracted field independently. " +
  'If uncertain about a field, use null for its value and a low confidence score. Example: {"artist":"Radiohead","title":"OK Computer","artistConfidence":0.95,"titleConfidence":0.9}';

const WEB_CONTEXT_PROMPT =
  "You are reading a photo of a music release cover. Web search results for this image are provided below to help identify the release. " +
  "Respond with JSON only using keys artist, title, artistConfidence, and titleConfidence. " +
  "artistConfidence and titleConfidence are numbers from 0 to 1 reflecting your certainty about each extracted field independently. " +
  'If uncertain about a field, use null for its value and a low confidence score. Example: {"artist":"Radiohead","title":"OK Computer","artistConfidence":0.95,"titleConfidence":0.9}';

export async function extractReleaseInfoFromWebContext(
  base64Image: string,
  webContext: string,
): Promise<ScanResult | null> {
  if (!isAiConfigured()) {
    return null;
  }

  try {
    const textContent = await completeJsonPrompt(
      "scan",
      `${WEB_CONTEXT_PROMPT}\n\nWeb context:\n${webContext}`,
      base64Image,
      { operationName: "scan-cover-with-web-context" },
    );
    if (!textContent) {
      console.error("[vision] web context pass returned no text content");
      return null;
    }

    const result = parseScanJson(textContent);
    console.log("[vision] web context scan result:", result);
    return result;
  } catch (err) {
    console.error("[vision] API error (web context pass):", err);
    return null;
  }
}

export async function extractReleaseInfo(base64Image: string): Promise<ScanResult | null> {
  if (!isAiConfigured()) {
    return null;
  }

  try {
    const textContent = await completeJsonPrompt("scan", SCAN_PROMPT, base64Image, {
      operationName: "scan-cover",
    });
    if (!textContent) {
      console.error("[vision] scan returned no text content");
      return null;
    }

    const result = parseScanJson(textContent);
    console.log("[vision] scan result:", result);
    return result;
  } catch (err) {
    console.error("[vision] API error:", err);
    return null;
  }
}
