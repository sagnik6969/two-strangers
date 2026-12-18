/** Exercise real Web Crypto keys, context authentication, and key separation. */
import { describe, expect, it } from "vitest";
import { ConversationCipher, createIdentity } from "./encryption";

/** Return two independently derived ciphers for a conversation. */
async function pair(matchId = "match-one") {
  const [a, b] = await Promise.all([createIdentity(), createIdentity()]);
  return Promise.all([
    ConversationCipher.create(a, b.publicKey, matchId),
    ConversationCipher.create(b, a.publicKey, matchId),
  ]);
}

describe("conversation encryption", () => {
  it("exchanges Unicode text and encrypted receipts using non-exportable private keys", async () => {
    const identity = await createIdentity();
    expect(identity.privateKey.extractable).toBe(false);
    await expect(
      crypto.subtle.exportKey("jwk", identity.privateKey),
    ).rejects.toThrow();
    const [a, b] = await pair();
    expect(a.verificationCode).toBe(b.verificationCode);
    const text = "Hello 👋 <script>你好</script>";
    const envelope = await a.encrypt("message", "one", text);
    expect(JSON.stringify(envelope)).not.toContain(text);
    expect(await b.decrypt("message", "one", envelope)).toBe(text);
    const receipt = await b.encrypt("received", "one", "received");
    expect(await a.decrypt("received", "one", receipt)).toBe("received");
    expect((await a.encrypt("message", "one", text)).nonce).not.toBe(
      envelope.nonce,
    );
  });

  it("rejects tampering, reflected messages, wrong IDs, purposes, matches and peers", async () => {
    const [a, b] = await pair();
    const [other] = await pair("match-two");
    const envelope = await a.encrypt("message", "one", "private");
    const tampered = {
      ...envelope,
      ciphertext:
        (envelope.ciphertext[0] === "A" ? "B" : "A") +
        envelope.ciphertext.slice(1),
    };
    await expect(b.decrypt("message", "one", tampered)).rejects.toThrow();
    await expect(a.decrypt("message", "one", envelope)).rejects.toThrow();
    await expect(b.decrypt("message", "two", envelope)).rejects.toThrow();
    await expect(b.decrypt("received", "one", envelope)).rejects.toThrow();
    await expect(other.decrypt("message", "one", envelope)).rejects.toThrow();
    const [first, second] = await Promise.all([
      createIdentity(),
      createIdentity(),
    ]);
    const old = await ConversationCipher.create(first, second.publicKey, "old");
    const fresh = await ConversationCipher.create(
      second,
      first.publicKey,
      "new",
    );
    await expect(
      fresh.decrypt(
        "message",
        "one",
        await old.encrypt("message", "one", "old"),
      ),
    ).rejects.toThrow();
    expect(fresh.verificationCode).not.toBe(old.verificationCode);
  });

  it("rejects message replay and permits sequence gaps caused by lost delivery", async () => {
    const [a, b] = await pair();
    const first = await a.encrypt("message", "one", "first");
    expect(await b.decrypt("message", "one", first)).toBe("first");
    await expect(b.decrypt("message", "one", first)).rejects.toThrow();
    await a.encrypt("message", "lost", "not delivered");
    const third = await a.encrypt("message", "three", "third");
    expect(await b.decrypt("message", "three", third)).toBe("third");
    const maximum = await a.encrypt("message", "maximum", "界".repeat(2000));
    expect(atob(maximum.ciphertext).length).toBeLessThanOrEqual(8016);
    expect(await b.decrypt("message", "maximum", maximum)).toHaveLength(2000);
  });

  it("rejects malformed and reflected public keys", async () => {
    const identity = await createIdentity();
    await expect(
      ConversationCipher.create(identity, identity.publicKey, "match"),
    ).rejects.toThrow();
    await expect(
      ConversationCipher.create(identity, "invalid", "match"),
    ).rejects.toThrow();
  });
});
