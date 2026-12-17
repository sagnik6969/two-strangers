// @vitest-environment-options {"url":"http://127.0.0.1:8080/"}
/** Opt-in test of two React clients using the real local Compose WebSocket gateway. */
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { App } from "./App";

afterEach(cleanup);

/** Mount one independent chat and return queries scoped to its own document subtree. */
function openChat() {
  return within(render(<App />).container);
}

it.skipIf(import.meta.env.VITE_TEST_STACK !== "1")(
  "matches two clients, confirms delivery, clears both screens and rematches",
  async () => {
    const first = openChat();
    const options = { timeout: 5000 };
    await first.findByText("Finding your stranger", {}, options);
    const second = openChat();
    for (const chat of [first, second]) {
      await chat.findByText("You’re connected", {}, options);
    }
    const text = "Hello 👋 <b>stranger</b>";
    const input = first.getByRole("textbox");
    fireEvent.change(input, { target: { value: text } });
    fireEvent.keyDown(input, { key: "Enter" });
    await second.findByText(text, {}, options);
    await first.findByText("Delivered", {}, options);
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
    fireEvent.click(second.getByRole("button", { name: "Disconnect" }));
    await first.findByText("Conversation ended", {}, options);
  },
  25000,
);
