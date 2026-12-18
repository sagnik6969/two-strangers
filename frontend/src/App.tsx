/** Minimal, accessible chat interface with an explicit and visible connection lifecycle. */
import { useLayoutEffect, useRef, useState } from "react";
import { useChat } from "./useChat";

/** Render the brand's two overlapping conversation bubbles. */
function ChatMark({ large = false }: { large?: boolean }) {
  return (
    <svg
      className={large ? "chat-mark large" : "chat-mark"}
      viewBox="0 0 48 48"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M7 12a6 6 0 0 1 6-6h16a6 6 0 0 1 6 6v11a6 6 0 0 1-6 6H17L7 37V12Z"
        fill="currentColor"
      />
      <path
        d="M35 18h1a6 6 0 0 1 6 6v18l-10-7h-7a6 6 0 0 1-6-6"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinejoin="round"
      />
      <circle cx="15" cy="18" r="1.7" fill="var(--mark-dot, #102b25)" />
      <circle cx="22" cy="18" r="1.7" fill="var(--mark-dot, #102b25)" />
      <circle cx="29" cy="18" r="1.7" fill="var(--mark-dot, #102b25)" />
    </svg>
  );
}

const emptyStates = {
  connecting: {
    title: "Connecting…",
    body: "We’ll start searching as soon as you’re online.",
  },
  waiting: {
    title: "Looking for a stranger…",
    body: "Keep this tab open. Your chat will start automatically when someone joins.",
  },
  securing: {
    title: "Securing your conversation…",
    body: "Exchanging encryption keys with your stranger.",
  },
  active: {
    title: "Say hello.",
    body: "You’re both here. What’s on your mind?",
  },
  idle: {
    title: "Ready for someone new?",
    body: "Start a fresh conversation whenever you like.",
  },
  offline: {
    title: "Connection lost",
    body: "Try again to start a new conversation.",
  },
};

const statusLabels = {
  connecting: "Connecting",
  waiting: "Finding your stranger",
  securing: "Setting up encryption",
  active: "You’re connected",
  idle: "Conversation ended",
  offline: "You’re offline",
};

/** Display session status, volatile messages, and keyboard-accessible chat controls. */
export function App() {
  const chat = useChat();
  const [draft, setDraft] = useState("");
  const [sendError, setSendError] = useState("");
  const bodyRef = useRef<HTMLDivElement>(null);
  const emptyState = emptyStates[chat.status];
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const active = chat.status === "active";
  const waiting =
    chat.status === "waiting" ||
    chat.status === "connecting" ||
    chat.status === "securing";

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (body) body.scrollTop = chat.messages.length ? body.scrollHeight : 0;
  }, [chat.messages.at(-1)?.id, chat.matchId]);

  useLayoutEffect(() => {
    setDraft("");
    setSendError("");
    if (active) inputRef.current?.focus({ preventScroll: true });
  }, [chat.matchId, active]);

  /** Submit the draft and clear it only when the transport accepts the outgoing message. */
  function submit() {
    if (chat.send(draft)) {
      setDraft("");
      setSendError("");
    } else if (draft.trim()) {
      setSendError("Unable to send yet. Wait a moment and try again.");
    }
  }

  return (
    <div className="app-shell">
      <header className="site-header">
        <a className="brand" href="/" aria-label="2Strangers home">
          <ChatMark />
          <span>
            2<span className="brand-light">Strangers</span>
            <span className="brand-period">.</span>
          </span>
        </a>
        <span className="header-note">
          <span className="tiny-lock" aria-hidden="true">
            ↳
          </span>{" "}
          No names. Just conversation.
        </span>
      </header>

      <main className="main-layout">
        <section className="introduction" aria-labelledby="intro-title">
          <div className="eyebrow">A SMALL HELLO. A NEW PERSPECTIVE.</div>
          <h1 id="intro-title">
            Someone new,
            <br /> a conversation
            <br /> <span>away.</span>
          </h1>
          <p className="intro-copy">
            One anonymous text chat with a random stranger.
            <br /> No accounts, no saved conversations.
          </p>
          <div className="conversation-art" aria-hidden="true">
            <div className="art-orbit"></div>
            <div className="art-bubble art-bubble-one">
              <span>hello</span>
              <span className="wave">✳</span>
            </div>
            <div className="art-bubble art-bubble-two">
              <span>hey there.</span>
              <span className="art-dots">•••</span>
            </div>
          </div>
        </section>

        <section className="chat-panel" aria-label="Anonymous conversation">
          <div className="chat-header">
            <div
              className={`avatar ${active ? "connected" : ""}`}
              aria-hidden="true"
            >
              <ChatMark />
            </div>
            <div className="chat-heading">
              <h2>{active ? "You & a stranger" : "Your next conversation"}</h2>
              <p role="status">
                <span
                  className={`status-dot ${active ? "connected" : ""}`}
                ></span>
                {statusLabels[chat.status]}
              </p>
            </div>
            <span className="text-only">TEXT ONLY</span>
          </div>

          {active && (
            <details className="encryption-details">
              <summary>End-to-end encrypted · Verify connection</summary>
              <p>
                Compare this code with your stranger through another trusted
                channel. Matching codes verify the same encryption keys.
              </p>
              <code>{chat.verificationCode}</code>
              <p>
                Without comparing codes, key substitution during setup cannot be
                detected. Your device and the app code must also be trusted.
              </p>
            </details>
          )}

          <div className="chat-body" ref={bodyRef}>
            {chat.messages.length === 0 ? (
              <div className="empty-state">
                <div className={`empty-icon ${waiting ? "searching" : ""}`}>
                  <ChatMark large />
                </div>
                <h3>{emptyState.title}</h3>
                <p>{emptyState.body}</p>
                {waiting && (
                  <div className="waiting-animation" aria-hidden="true">
                    <i></i>
                    <i></i>
                    <i></i>
                  </div>
                )}
              </div>
            ) : (
              <div
                className="messages"
                role="log"
                aria-live="polite"
                aria-label="Messages"
              >
                <p className="conversation-start">
                  You’re connected. Be curious. Be kind.
                </p>
                {chat.messages.map((message) => (
                  <div
                    className={`message ${message.author}`}
                    key={`${message.author}-${message.id}`}
                  >
                    <span className="message-author">
                      {message.author === "you" ? "You" : "Stranger"}
                    </span>
                    <p>{message.text}</p>
                    {message.author === "you" && (
                      <span className={`delivery ${message.delivery}`}>
                        {message.delivery === "pending"
                          ? "Sending…"
                          : message.delivery === "delivered"
                            ? "Delivered"
                            : "Delivery unconfirmed"}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {(chat.notice || sendError) && (
            <p className="notice" role="status">
              {sendError || chat.notice}
            </p>
          )}
          <div className="composer-area">
            <form
              className={`composer ${!active ? "disabled" : ""}`}
              onSubmit={(event) => {
                event.preventDefault();
                submit();
              }}
            >
              <label className="sr-only" htmlFor="message">
                Your message
              </label>
              <textarea
                id="message"
                ref={inputRef}
                rows={1}
                maxLength={2000}
                value={draft}
                disabled={!active}
                placeholder={
                  active
                    ? "Say a little hello…"
                    : "Your conversation will begin here…"
                }
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    event.key === "Enter" &&
                    !event.shiftKey &&
                    !event.nativeEvent.isComposing
                  ) {
                    event.preventDefault();
                    submit();
                  }
                }}
              />
              <button
                className="send-button"
                type="submit"
                disabled={!active || !draft.trim()}
                aria-label="Send message"
              >
                Send
              </button>
            </form>
            <div className="composer-meta">
              <span>
                {active
                  ? "Enter to send · Shift + Enter for a new line"
                  : "No sign-up. No chat history."}
              </span>
              <span>{draft.length}/2000</span>
            </div>
            <div className="chat-controls">
              {(waiting || active) && (
                <button className="secondary-button" onClick={chat.stop}>
                  {waiting ? "Stop searching" : "Disconnect"}
                </button>
              )}
              {!waiting && (
                <button className="next-button" onClick={chat.next}>
                  {active
                    ? "Next stranger"
                    : chat.status === "offline"
                      ? "Try again"
                      : "New conversation"}
                  <svg
                    viewBox="0 0 20 20"
                    width="18"
                    height="18"
                    aria-hidden="true"
                  >
                    <path
                      d="m5 5 7 5-7 5V5Zm10 0v10"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.7"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>
              )}
            </div>
          </div>
          <div className="privacy-note">
            <svg width="13" height="15" viewBox="0 0 16 18" aria-hidden="true">
              <path
                d="M3 8V5a5 5 0 0 1 10 0v3M2 8h12v9H2z"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
              />
            </svg>
            When either of you leaves, the conversation disappears.
          </div>
        </section>
      </main>
      <footer className="site-footer">
        <span>2Strangers</span>
        <span>Be kind. Stay curious. Keep personal details private.</span>
      </footer>
    </div>
  );
}
