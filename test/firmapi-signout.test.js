// Regression cover: firm sign-out must be local to this browser. supabase-js's
// default "global" scope also revokes the same account's other sessions, which
// logs the Gnosis desktop app out of the portal.
import { describe, expect, it, vi } from "vitest";

const signOut = vi.fn();

vi.mock("../lib/supabaseClient.js", () => ({
  supabase: { auth: { signOut: (...a) => signOut(...a) } },
  PORTAL_FN_URL: "https://example.test/portal",
  SUPABASE_ANON_KEY: "anon",
}));

const { firmApi } = await import("../lib/portalApi.js");

describe("firmApi.signOut", () => {
  it("signOut signs out this browser only", async () => {
    signOut.mockResolvedValue({ error: null });

    await firmApi.signOut();

    expect(signOut).toHaveBeenCalledWith({ scope: "local" });
  });
});
