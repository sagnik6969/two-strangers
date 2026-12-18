// @vitest-environment-options {"url":"http://127.0.0.1:8080/"}
/** Opt-in test of two React clients using the real local Compose WebSocket gateway. */
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "./App";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Mount one independent chat and return queries scoped to its own document subtree. */
function openChat() {
  return within(render(<App />).container);
}

it.skipIf(import.meta.env.VITE_TEST_STACK !== "1")(
  "matches two clients, confirms delivery, clears both screens and rematches",
  async () => {
    const frames: Record<string, unknown>[] = [];
    const originalSend = WebSocket.prototype.send;
    vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (
      this: WebSocket,
      data,
    ) {
      if (typeof data === "string") frames.push(JSON.parse(data));
      originalSend.call(this, data);
    });
    const first = openChat();
    const options = { timeout: 5000 };
    await first.findByText("Finding your stranger", {}, options);
    const second = openChat();
    for (const chat of [first, second]) {
      await chat.findByText("You’re connected", {}, options);
    }
    const codes = document.querySelectorAll(".encryption-details code");
    expect(codes[0].textContent).toBe(codes[1].textContent);
    const oldCode = codes[0].textContent;
    const text = "Hello 👋 <b>stranger</b>";
    const input = first.getByRole("textbox");
    fireEvent.change(input, { target: { value: text } });
    fireEvent.keyDown(input, { key: "Enter" });
    await second.findByText(text, {}, options);
    await first.findByText("Delivered", {}, options);
    const reply = "Secret reply 🔐 " + "界".repeat(1984);
    fireEvent.change(second.getByRole("textbox"), { target: { value: reply } });
    fireEvent.keyDown(second.getByRole("textbox"), { key: "Enter" });
    await first.findByText(reply, {}, options);
    await second.findByText("Delivered", {}, options);
    expect(JSON.stringify(frames)).not.toContain(text);
    expect(JSON.stringify(frames)).not.toContain(reply);
    for (const frame of frames.filter((value) =>
      ["message", "received", "ready"].includes(value.type as string),
    )) {
      expect(frame).toHaveProperty("ciphertext");
      expect(frame).toHaveProperty("nonce");
      expect(frame).not.toHaveProperty("text");
    }
    fireEvent.click(first.getByRole("button", { name: "Next stranger" }));
    await first.findByText("Finding your stranger", {}, options);
    await second.findByText("Conversation ended", {}, options);
    for (const chat of [first, second]) {
      expect(chat.queryByText(text)).toBeNull();
    }
    fireEvent.click(second.getByRole("button", { name: "New conversation" }));
    for (const chat of [first, second]) {
      await chat.findByText("You’re connected", {}, options);
      expect(chat.queryByText(text)).toBeNull();
    }
    const freshCodes = document.querySelectorAll(".encryption-details code");
    expect(freshCodes[0].textContent).toBe(freshCodes[1].textContent);
    expect(freshCodes[0].textContent).not.toBe(oldCode);
    fireEvent.click(second.getByRole("button", { name: "Disconnect" }));
    await first.findByText("Conversation ended", {}, options);
  },
  25000,
);
