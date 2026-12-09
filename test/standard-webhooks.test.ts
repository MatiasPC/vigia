import { describe, expect, it } from "vitest";
import { generateWebhookSecret, signStandardWebhook } from "../src/lib/standard-webhooks";

describe("standard webhooks signing", () => {
  it("matches the Standard Webhooks reference vector", async () => {
    const sig = await signStandardWebhook(
      "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
      "msg_p5jXN8AQM9LWM0D4loKWxJek",
      1614265330,
      '{"test": 2432232314}',
    );
    expect(sig).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  });
  it("generates whsec_ secrets of 32 random bytes", () => {
    const s = generateWebhookSecret();
    expect(s).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    expect(generateWebhookSecret()).not.toBe(s);
  });
});
