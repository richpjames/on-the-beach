import { generateKeyPairSync } from "node:crypto";
import { expect } from "@playwright/test";
import { testWithEnv } from "./parallel-test";

// A worker whose server has Apple Music configured, so release pages offer the
// MusicKit transport instead of the preview iframe. The server only needs a
// syntactically valid ES256 key to mint developer tokens; the spec stubs the
// browser's MusicKit, so Apple never sees any of this. A throwaway key keeps
// the run independent of real credentials (and of the surrounding machine's).
const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });

export const test = testWithEnv({
  APPLE_MUSIC_TEAM_ID: "TESTTEAM01",
  APPLE_MUSIC_KEY_ID: "TESTKEY001",
  APPLE_MUSIC_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
});

export { expect };
