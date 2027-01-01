/**
 * Offline parity with the official OpenCode 2 packages (2.7.0): the real
 * `@opencode/client` network client and the real `@opencode/sdk` host type
 * fit the driver's port. Type checks run under `bun run typecheck:all`; the
 * runtime test drives the real client through an in-test `fetch`, so no
 * socket is opened and no server or model is reached.
 */
import { describe, expect, test } from "bun:test";
import { OpenCode as OpenCodeNetwork, type OpenCodeClient } from "@opencode/client";
import type { OpenCode as OpenCodeSdk } from "@opencode/sdk";
import type {
  OpenCodeClientLike,
  OpenCodeSdkHostLike,
} from "../../../src/agents/driver/opencode-client.js";
import { fromOpenCodeSdkHost } from "../../../src/agents/driver/opencode-sdk.js";

// Type level: each line fails `typecheck:all` if the real surface drifts.
type Assert<T extends true> = T;
type _NetworkClientFits = Assert<OpenCodeClient extends OpenCodeClientLike ? true : false>;
type _SdkHostFits = Assert<OpenCodeSdk.Interface extends OpenCodeSdkHostLike ? true : false>;
type _SdkHostMaps = Assert<
  ReturnType<typeof fromOpenCodeSdkHost> extends OpenCodeClientLike ? true : false
>;

describe("OpenCode 2.7.0 parity", () => {
  test("the type assertions compile", () => {
    const checks: [_NetworkClientFits, _SdkHostFits, _SdkHostMaps] = [true, true, true];
    expect(checks).toEqual([true, true, true]);
  });

  test("the real network client calls only the injected fetch", async () => {
    const seen: string[] = [];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      seen.push(`${request.method} ${new URL(request.url).pathname}`);
      return new Response(JSON.stringify({ error: "fixture" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const client: OpenCodeClientLike = OpenCodeNetwork.make({
      baseUrl: "http://opencode.fixture.invalid",
      fetch: fakeFetch,
    });
    await expect(client.session.get({ sessionID: "ses_fixture" })).rejects.toBeDefined();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((line) => line.includes("ses_fixture"))).toBe(true);
  });
});
