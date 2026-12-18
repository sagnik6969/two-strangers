/** Browser lifecycle tests verify volatile history, delivery receipts, and stale-event fencing. */
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChat } from "./useChat";
import { App } from "./App";
import { ConversationCipher, createIdentity } from "./encryption";

/** A controllable WebSocket double that records outgoing protocol frames. */
class MockSocket {
  static OPEN = 1;
  static instances: MockSocket[] = [];
  readyState = MockSocket.OPEN;
  bufferedAmount = 0;
  sent: Record<string, unknown>[] = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor() {
    MockSocket.instances.push(this);
  }

  /** Record a JSON frame without contacting a server. */
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }

  /** Close the transport and notify the hook. */
  close() {
    this.readyState = 3;
    this.onclose?.();
  }

  /** Deliver a server event inside React's update boundary. */
  event(data: Record<string, unknown>) {
    act(() => this.onmessage?.({ data: JSON.stringify(data) }));
  }
}

/** Complete a real key exchange with a simulated remote browser. */
async function match(socket: MockSocket, matchId: string) {
  socket.event({ type: "matched", match_id: matchId });
  await waitFor(() =>
    expect(
      socket.sent.some(
        (event) => event.type === "key" && event.match_id === matchId,
      ),
    ).toBe(true),
  );
  const localKey = [...socket.sent]
    .reverse()
    .find((event) => event.type === "key" && event.match_id === matchId)!;
  const remote = await createIdentity();
  const cipher = await ConversationCipher.create(
    remote,
    localKey.public_key as string,
    matchId,
  );
  socket.event({
    type: "key",
    match_id: matchId,
    public_key: remote.publicKey,
  });
  const ready = await cipher.encrypt("ready", "ready-id", "ready");
  socket.event({ type: "ready", match_id: matchId, id: "ready-id", ...ready });
  await waitFor(() =>
    expect(
      socket.sent.some(
        (event) => event.type === "ready" && event.match_id === matchId,
      ),
    ).toBe(true),
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return cipher;
}

/** Wait for asynchronous encryption to put the newest message on the wire. */
async function lastMessage(socket: MockSocket) {
  await waitFor(() =>
    expect(socket.sent.some((event) => event.type === "message")).toBe(true),
  );
  return [...socket.sent].reverse().find((event) => event.type === "message")!;
}

beforeEach(() => {
  MockSocket.instances = [];
  vi.stubGlobal("WebSocket", MockSocket);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ephemeral chat", () => {
  it("clears a draft when an immediate rematch skips the waiting screen", async () => {
    const view = render(<App />);
    const socket = MockSocket.instances[0];
    await match(socket, "first");
    const input = view.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "private draft" } });
    expect(input.value).toBe("private draft");
    await match(socket, "second");
    expect(input.value).toBe("");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(socket.sent.filter((event) => event.type === "message")).toEqual([]);
  });

  it("ignores an in-flight match after stopping a search", async () => {
    const { result } = renderHook(useChat);
    const socket = MockSocket.instances[0];
    socket.event({ type: "waiting" });
    act(() => result.current.stop());
    socket.event({ type: "matched", match_id: "too-late" });
    expect(result.current.status).toBe("idle");
    expect(result.current.matchId).toBeNull();
    act(() => result.current.next());
    await match(socket, "fresh");
    expect(result.current.matchId).toBe("fresh");
  });

  it("automatically connects and discards all text when the stranger leaves", async () => {
    const { result } = renderHook(useChat);
    const socket = MockSocket.instances[0];
    expect(MockSocket.instances).toHaveLength(1);
    socket.event({ type: "waiting" });
    expect(result.current.status).toBe("waiting");
    const cipher = await match(socket, "first");
    act(() => {
      result.current.send("Hello");
    });
    expect(result.current.messages[0].delivery).toBe("pending");
    const id = (await lastMessage(socket)).id as string;
    const receipt = await cipher.encrypt("received", id, "received");
    socket.event({ type: "delivered", match_id: "first", id, ...receipt });
    await waitFor(() =>
      expect(result.current.messages[0].delivery).toBe("delivered"),
    );
    socket.event({ type: "disconnected", reason: "stranger_left" });
    expect(result.current.messages).toEqual([]);
    expect(result.current.status).toBe("idle");
  });

  it("acknowledges received messages, suppresses duplicates, and ignores old matches", async () => {
    const { result } = renderHook(useChat);
    const socket = MockSocket.instances[0];
    const cipher = await match(socket, "first");
    const envelope = await cipher.encrypt(
      "message",
      "one",
      "<script>text</script>",
    );
    socket.event({
      type: "message",
      match_id: "first",
      id: "one",
      ...envelope,
    });
    socket.event({
      type: "message",
      match_id: "first",
      id: "one",
      ...envelope,
    });
    await waitFor(() => expect(result.current.messages).toHaveLength(1));
    await waitFor(() =>
      expect(socket.sent.some((event) => event.type === "received")).toBe(true),
    );
    expect(
      socket.sent.find((event) => event.type === "received"),
    ).toMatchObject({
      type: "received",
      match_id: "first",
      id: "one",
    });
    await match(socket, "second");
    socket.event({
      type: "message",
      match_id: "first",
      id: "late",
      text: "old text",
    });
    expect(result.current.messages).toEqual([]);
  });

  it("clears history on transport loss and reconnects only after an explicit search", async () => {
    const { result } = renderHook(useChat);
    const socket = MockSocket.instances[0];
    await match(socket, "first");
    act(() => {
      result.current.send("temporary");
      socket.close();
    });
    expect(result.current.status).toBe("offline");
    expect(result.current.messages).toEqual([]);
    expect(MockSocket.instances).toHaveLength(1);
    act(() => result.current.next());
    expect(MockSocket.instances).toHaveLength(2);
    expect(result.current.status).toBe("connecting");
  });

  it("shows unconfirmed delivery when no receipt arrives", async () => {
    const { result } = renderHook(useChat);
    await match(MockSocket.instances[0], "first");
    const now = Date.now();
    act(() => {
      result.current.send("hello");
    });
    vi.spyOn(Date, "now").mockReturnValue(now + 16000);
    await waitFor(
      () => expect(result.current.messages[0].delivery).toBe("failed"),
      { timeout: 2000 },
    );
    expect(result.current.messages[0].delivery).toBe("failed");
  });

  it("clears the conversation immediately when the user stops", async () => {
    const { result } = renderHook(useChat);
    const socket = MockSocket.instances[0];
    await match(socket, "first");
    act(() => {
      result.current.send("hello");
      result.current.stop();
    });
    expect(result.current.messages).toEqual([]);
    expect(result.current.status).toBe("idle");
    expect(socket.sent.at(-1)).toEqual({ type: "stop" });
  });

  it("forgets history on pagehide so browser navigation cannot restore a conversation", async () => {
    const { result } = renderHook(useChat);
    await match(MockSocket.instances[0], "first");
    act(() => {
      result.current.send("hello");
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(result.current.messages).toEqual([]);
    expect(result.current.status).toBe("offline");
  });

  it("keeps sending disabled until the encrypted key confirmation arrives", async () => {
    const { result } = renderHook(useChat);
    const socket = MockSocket.instances[0];
    socket.event({ type: "matched", match_id: "first" });
    expect(result.current.status).toBe("securing");
    expect(result.current.send("must stay private")).toBe(false);
    expect(socket.sent.some((event) => event.type === "message")).toBe(false);
  });

  it("fails closed when Web Crypto is unavailable", async () => {
    vi.stubGlobal("crypto", { randomUUID: () => "unused" });
    const { result } = renderHook(useChat);
    const socket = MockSocket.instances[0];
    socket.event({ type: "matched", match_id: "first" });
    await waitFor(() => expect(result.current.status).toBe("offline"));
    expect(result.current.notice).toContain("Encryption");
    expect(socket.readyState).toBe(3);
    expect(socket.sent).toEqual([]);
  });

  it("ends a stalled key exchange after fifteen seconds", async () => {
    const { result } = renderHook(useChat);
    const socket = MockSocket.instances[0];
    socket.event({ type: "matched", match_id: "first" });
    await waitFor(() =>
      expect(socket.sent.some((event) => event.type === "key")).toBe(true),
    );
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16000);
    await waitFor(() => expect(result.current.status).toBe("offline"), {
      timeout: 2000,
    });
    expect(result.current.messages).toEqual([]);
  });

  it("rejects a forged delivery receipt instead of displaying Delivered", async () => {
    const { result } = renderHook(useChat);
    const socket = MockSocket.instances[0];
    const cipher = await match(socket, "first");
    act(() => {
      result.current.send("private text");
    });
    const message = await lastMessage(socket);
    const forged = await cipher.encrypt(
      "message",
      message.id as string,
      "received",
    );
    socket.event({
      type: "delivered",
      match_id: "first",
      id: message.id,
      ...forged,
    });
    await waitFor(() => expect(result.current.status).toBe("offline"));
    expect(result.current.messages).toEqual([]);
    expect(JSON.stringify(socket.sent)).not.toContain("private text");
  });

  it("does not acknowledge plaintext masquerading as an encrypted message", async () => {
    const { result } = renderHook(useChat);
    const socket = MockSocket.instances[0];
    await match(socket, "first");
    socket.event({
      type: "message",
      match_id: "first",
      id: "bad",
      text: "plaintext",
    });
    await waitFor(() => expect(result.current.status).toBe("offline"));
    expect(socket.sent.some((event) => event.type === "received")).toBe(false);
    expect(result.current.messages).toEqual([]);
  });

  it("discards encryption and decryption that complete after a conversation ends", async () => {
    const { result } = renderHook(useChat);
    const socket = MockSocket.instances[0];
    const cipher = await match(socket, "first");
    const incoming = await cipher.encrypt("message", "late", "late plaintext");
    const originalEncrypt = ConversationCipher.prototype.encrypt;
    const originalDecrypt = ConversationCipher.prototype.decrypt;
    let releaseEncrypt!: () => void;
    let releaseDecrypt!: () => void;
    const encryptionGate = new Promise<void>((resolve) => {
      releaseEncrypt = resolve;
    });
    const decryptionGate = new Promise<void>((resolve) => {
      releaseDecrypt = resolve;
    });
    vi.spyOn(ConversationCipher.prototype, "encrypt").mockImplementation(
      async function (this: ConversationCipher, ...args) {
        await encryptionGate;
        return originalEncrypt.apply(this, args);
      },
    );
    const decrypt = vi
      .spyOn(ConversationCipher.prototype, "decrypt")
      .mockImplementation(async function (this: ConversationCipher, ...args) {
        await decryptionGate;
        return originalDecrypt.apply(this, args);
      });
    act(() => {
      result.current.send("outgoing secret");
    });
    socket.event({
      type: "message",
      match_id: "first",
      id: "late",
      ...incoming,
    });
    await waitFor(() => expect(decrypt).toHaveBeenCalled());
    act(() => {
      result.current.stop();
    });
    await act(async () => {
      releaseEncrypt();
      releaseDecrypt();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(result.current.status).toBe("idle");
    expect(result.current.messages).toEqual([]);
    expect(
      socket.sent.some(
        (event) => event.type === "message" || event.type === "received",
      ),
    ).toBe(false);
  });

  it("closes the conversation if its peer key changes after setup", async () => {
    const { result } = renderHook(useChat);
    const socket = MockSocket.instances[0];
    await match(socket, "first");
    const replacement = await createIdentity();
    socket.event({
      type: "key",
      match_id: "first",
      public_key: replacement.publicKey,
    });
    await waitFor(() => expect(result.current.status).toBe("offline"));
    expect(result.current.verificationCode).toBe("");
  });

  it("sends messages in order even when encryption is delayed", async () => {
    const { result } = renderHook(useChat);
    const socket = MockSocket.instances[0];
    const cipher = await match(socket, "first");
    const original = ConversationCipher.prototype.encrypt;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const encrypt = vi
      .spyOn(ConversationCipher.prototype, "encrypt")
      .mockImplementation(async function (this: ConversationCipher, ...args) {
        if (args[2] === "first text") await gate;
        return original.apply(this, args);
      });
    act(() => {
      expect(result.current.send("first text")).toBe(true);
      expect(result.current.send("second text")).toBe(true);
    });
    await waitFor(() => expect(encrypt).toHaveBeenCalledTimes(1));
    expect(socket.sent.some((event) => event.type === "message")).toBe(false);
    release();
    await waitFor(() =>
      expect(
        socket.sent.filter((event) => event.type === "message"),
      ).toHaveLength(2),
    );
    const messages = socket.sent.filter((event) => event.type === "message");
    const decoded = await Promise.all(
      messages.map((event) =>
        cipher.decrypt(
          "message",
          event.id as string,
          event as unknown as { nonce: string; ciphertext: string },
        ),
      ),
    );
    expect(decoded).toEqual(["first text", "second text"]);
  });
});
