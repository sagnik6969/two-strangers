/** Browser lifecycle tests verify volatile history, delivery receipts, and stale-event fencing. */
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChat } from "./useChat";
import { App } from "./App";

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

beforeEach(() => {
  MockSocket.instances = [];
  vi.stubGlobal("WebSocket", MockSocket);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("ephemeral chat", () => {
  it("clears a draft when an immediate rematch skips the waiting screen", () => {
    const view = render(<App />);
    const socket = MockSocket.instances[0];
    socket.event({ type: "matched", match_id: "first" });
    const input = view.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "private draft" } });
    expect(input.value).toBe("private draft");
    socket.event({ type: "matched", match_id: "second" });
    expect(input.value).toBe("");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(socket.sent).toEqual([]);
  });

  it("ignores an in-flight match after stopping a search", () => {
    const { result } = renderHook(useChat);
    const socket = MockSocket.instances[0];
    socket.event({ type: "waiting" });
    act(() => result.current.stop());
    socket.event({ type: "matched", match_id: "too-late" });
    expect(result.current.status).toBe("idle");
    expect(result.current.matchId).toBeNull();
    act(() => result.current.next());
    socket.event({ type: "matched", match_id: "fresh" });
    expect(result.current.matchId).toBe("fresh");
  });

  it("automatically connects and discards all text when the stranger leaves", () => {
    const { result } = renderHook(useChat);
    const socket = MockSocket.instances[0];
    expect(MockSocket.instances).toHaveLength(1);
    socket.event({ type: "waiting" });
    expect(result.current.status).toBe("waiting");
    socket.event({ type: "matched", match_id: "first" });
    act(() => {
      result.current.send("Hello");
    });
    expect(result.current.messages[0].delivery).toBe("pending");
    const id = socket.sent[0].id;
    socket.event({ type: "delivered", match_id: "first", id });
    expect(result.current.messages[0].delivery).toBe("delivered");
    socket.event({ type: "disconnected", reason: "stranger_left" });
    expect(result.current.messages).toEqual([]);
    expect(result.current.status).toBe("idle");
  });

  it("acknowledges received messages, suppresses duplicates, and ignores old matches", () => {
    const { result } = renderHook(useChat);
    const socket = MockSocket.instances[0];
    socket.event({ type: "matched", match_id: "first" });
    socket.event({
      type: "message",
      match_id: "first",
      id: "one",
      text: "<script>text</script>",
    });
    socket.event({
      type: "message",
      match_id: "first",
      id: "one",
      text: "<script>text</script>",
    });
    expect(result.current.messages).toHaveLength(1);
    expect(socket.sent[0]).toEqual({
      type: "received",
      match_id: "first",
      id: "one",
    });
    socket.event({ type: "matched", match_id: "second" });
    socket.event({
      type: "message",
      match_id: "first",
      id: "late",
      text: "old text",
    });
    expect(result.current.messages).toEqual([]);
  });

  it("clears history on transport loss and reconnects only after an explicit search", () => {
    const { result } = renderHook(useChat);
    const socket = MockSocket.instances[0];
    socket.event({ type: "matched", match_id: "first" });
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

  it("shows unconfirmed delivery when no receipt arrives", () => {
    vi.useFakeTimers();
    const { result } = renderHook(useChat);
    MockSocket.instances[0].event({ type: "matched", match_id: "first" });
    act(() => {
      result.current.send("hello");
    });
    act(() => vi.advanceTimersByTime(16000));
    expect(result.current.messages[0].delivery).toBe("failed");
  });

  it("clears the conversation immediately when the user stops", () => {
    const { result } = renderHook(useChat);
    const socket = MockSocket.instances[0];
    socket.event({ type: "matched", match_id: "first" });
    act(() => {
      result.current.send("hello");
      result.current.stop();
    });
    expect(result.current.messages).toEqual([]);
    expect(result.current.status).toBe("idle");
    expect(socket.sent.at(-1)).toEqual({ type: "stop" });
  });

  it("forgets history on pagehide so browser navigation cannot restore a conversation", () => {
    const { result } = renderHook(useChat);
    MockSocket.instances[0].event({ type: "matched", match_id: "first" });
    act(() => {
      result.current.send("hello");
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(result.current.messages).toEqual([]);
    expect(result.current.status).toBe("offline");
  });
});
