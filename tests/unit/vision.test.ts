import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { extractReleaseInfo, extractReleaseInfoFromWebContext } from "../../adapters/ai/cover-scan";

/** Valid base64 — the SDK decodes the image bytes to sniff its media type. */
const IMAGE_BASE64 = Buffer.from("test-image-bytes").toString("base64");

function mockChatCompletionResponse(
  content: string | Array<{ type: string; text: string }>,
): Response {
  return new Response(
    JSON.stringify({
      id: "cmpl_test_1",
      object: "chat.completion",
      created: 1,
      model: "mistral-small-latest",
      usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
      },
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: {
            role: "assistant",
            content,
          },
        },
      ],
    }),
    {
      headers: { "content-type": "application/json" },
    },
  );
}

function mockAnthropicResponse(text: string): Response {
  return new Response(
    JSON.stringify({
      id: "msg_test_1",
      type: "message",
      role: "assistant",
      model: "claude-test",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5 },
    }),
    {
      headers: { "content-type": "application/json" },
    },
  );
}

/** The URL, headers and JSON body of the single fetch a mocked call made. */
function fetchCall(spy: ReturnType<typeof spyOn>) {
  const [url, init] = spy.mock.calls[0] as [string, RequestInit];
  return {
    url,
    headers: new Headers(init.headers),
    body: JSON.parse(String(init.body)) as Record<string, any>,
  };
}

describe("extractReleaseInfo", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.MISTRAL_API_KEY = "test-key";
    delete process.env.MISTRAL_SCAN_MODEL;
    delete process.env.AI_PROVIDER;
    delete process.env.AI_API_KEY;
    delete process.env.AI_BASE_URL;
    delete process.env.AI_SCAN_MODEL;
    delete process.env.AI_LINK_MODEL;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    mock.restore();
  });

  test("uses chat model by default and parses JSON response", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      mockChatCompletionResponse('{"artist":"Radiohead","title":"OK Computer"}'),
    );

    const result = await extractReleaseInfo(IMAGE_BASE64);
    expect(result).toEqual({
      artist: "Radiohead",
      title: "OK Computer",
      artistConfidence: 0,
      titleConfidence: 0,
    });
  });

  test("supports chat model override via MISTRAL_SCAN_MODEL", async () => {
    process.env.MISTRAL_SCAN_MODEL = "mistral-small-latest";

    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValueOnce(
      mockChatCompletionResponse('{"artist":"Massive Attack","title":"Mezzanine"}'),
    );

    const result = await extractReleaseInfo(IMAGE_BASE64);
    expect(result).toEqual({
      artist: "Massive Attack",
      title: "Mezzanine",
      artistConfidence: 0,
      titleConfidence: 0,
    });
    expect(fetchCall(fetchSpy).body.model).toBe("mistral-small-latest");
  });

  test("AI_SCAN_MODEL wins over MISTRAL_SCAN_MODEL", async () => {
    process.env.MISTRAL_SCAN_MODEL = "mistral-small-latest";
    process.env.AI_SCAN_MODEL = "mistral-medium-2604";

    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValueOnce(
      mockChatCompletionResponse('{"artist":"Burial","title":"Untrue"}'),
    );

    await extractReleaseInfo(IMAGE_BASE64);
    expect(fetchCall(fetchSpy).body.model).toBe("mistral-medium-2604");
  });

  test("returns null without calling the service when no key is configured", async () => {
    delete process.env.MISTRAL_API_KEY;
    const fetchSpy = spyOn(globalThis, "fetch");

    const result = await extractReleaseInfo(IMAGE_BASE64);
    expect(result).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("returns null for non-JSON assistant output", async () => {
    spyOn(globalThis, "fetch").mockResolvedValueOnce(
      mockChatCompletionResponse("I can't identify this cover confidently."),
    );

    const result = await extractReleaseInfo(IMAGE_BASE64);
    expect(result).toBeNull();
  });

  test("returns null when provider request fails", async () => {
    spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("network down"));

    const result = await extractReleaseInfo(IMAGE_BASE64);
    expect(result).toBeNull();
  });

  test("sends the cover to an openai-compatible endpoint when configured", async () => {
    process.env.AI_PROVIDER = "openai-compatible";
    process.env.AI_API_KEY = "compatible-key";
    process.env.AI_BASE_URL = "https://models.example.com/v1";
    process.env.AI_SCAN_MODEL = "qwen-vl-max";

    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValueOnce(
      mockChatCompletionResponse('{"artist":"Bonobo","title":"Migration"}'),
    );

    const result = await extractReleaseInfo(IMAGE_BASE64);
    expect(result).toEqual({
      artist: "Bonobo",
      title: "Migration",
      artistConfidence: 0,
      titleConfidence: 0,
    });

    const call = fetchCall(fetchSpy);
    expect(call.url).toBe("https://models.example.com/v1/chat/completions");
    expect(call.headers.get("authorization")).toBe("Bearer compatible-key");
    expect(call.body.model).toBe("qwen-vl-max");
    const content = call.body.messages[0].content as Array<Record<string, any>>;
    expect(content).toContainEqual({
      type: "image_url",
      image_url: { url: `data:image/jpeg;base64,${IMAGE_BASE64}` },
    });
  });

  test("returns null when openai-compatible has no base URL", async () => {
    process.env.AI_PROVIDER = "openai-compatible";
    const fetchSpy = spyOn(globalThis, "fetch");

    const result = await extractReleaseInfo(IMAGE_BASE64);
    expect(result).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("sends the cover to an anthropic-protocol endpoint when configured", async () => {
    process.env.AI_PROVIDER = "anthropic";
    process.env.AI_API_KEY = "anthropic-key";
    process.env.AI_SCAN_MODEL = "claude-test";

    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValueOnce(
      mockAnthropicResponse('{"artist":"Aphex Twin","title":"Selected Ambient Works"}'),
    );

    const result = await extractReleaseInfo(IMAGE_BASE64);
    expect(result).toEqual({
      artist: "Aphex Twin",
      title: "Selected Ambient Works",
      artistConfidence: 0,
      titleConfidence: 0,
    });

    const call = fetchCall(fetchSpy);
    expect(call.url).toBe("https://api.anthropic.com/v1/messages");
    expect(call.headers.get("x-api-key")).toBe("anthropic-key");
    expect(call.body.model).toBe("claude-test");
    const content = call.body.messages[0].content as Array<Record<string, any>>;
    expect(content).toContainEqual({
      type: "image",
      source: { type: "base64", media_type: "image/jpeg", data: IMAGE_BASE64 },
    });
  });

  test("a PNG cover reaches anthropic labelled image/png, not the declared jpeg", async () => {
    // Upload validation only checks base64, so non-JPEG covers reach the scan
    // path. The seam declares image/jpeg as a fallback, but the SDK sniffs the
    // bytes and overrides the label — anthropic rejects a mismatched media_type.
    const PNG_BASE64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    process.env.AI_PROVIDER = "anthropic";
    process.env.AI_API_KEY = "anthropic-key";
    process.env.AI_SCAN_MODEL = "claude-test";

    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValueOnce(
      mockAnthropicResponse('{"artist":"Burial","title":"Untrue"}'),
    );

    const result = await extractReleaseInfo(PNG_BASE64);
    expect(result).toEqual({
      artist: "Burial",
      title: "Untrue",
      artistConfidence: 0,
      titleConfidence: 0,
    });

    const content = fetchCall(fetchSpy).body.messages[0].content as Array<Record<string, any>>;
    expect(content).toContainEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: PNG_BASE64 },
    });
  });

  test("returns null for an unknown provider", async () => {
    process.env.AI_PROVIDER = "not-a-provider";
    const fetchSpy = spyOn(globalThis, "fetch");

    const result = await extractReleaseInfo(IMAGE_BASE64);
    expect(result).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("extractReleaseInfoFromWebContext", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.MISTRAL_API_KEY = "test-key";
    delete process.env.AI_PROVIDER;
    delete process.env.AI_API_KEY;
    delete process.env.AI_BASE_URL;
    delete process.env.AI_SCAN_MODEL;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    mock.restore();
  });

  test("includes the web context in the prompt alongside the cover", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValueOnce(
      mockChatCompletionResponse('{"artist":"Boards of Canada","title":"Music Has the Right"}'),
    );

    const result = await extractReleaseInfoFromWebContext(
      IMAGE_BASE64,
      "Discogs: Boards of Canada — Music Has the Right to Children",
    );
    expect(result).toEqual({
      artist: "Boards of Canada",
      title: "Music Has the Right",
      artistConfidence: 0,
      titleConfidence: 0,
    });

    const content = fetchCall(fetchSpy).body.messages[0].content as Array<Record<string, any>>;
    const textPart = content.find((part) => part.type === "text");
    expect(textPart?.text).toContain("Discogs: Boards of Canada");
    expect(content.some((part) => part.type === "image_url")).toBe(true);
  });

  test("returns null without calling the service when no key is configured", async () => {
    delete process.env.MISTRAL_API_KEY;
    const fetchSpy = spyOn(globalThis, "fetch");

    const result = await extractReleaseInfoFromWebContext(IMAGE_BASE64, "context");
    expect(result).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("returns null when provider request fails", async () => {
    spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("network down"));

    const result = await extractReleaseInfoFromWebContext(IMAGE_BASE64, "context");
    expect(result).toBeNull();
  });
});
