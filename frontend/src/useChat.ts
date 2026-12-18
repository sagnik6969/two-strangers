/** Ephemeral WebSocket lifecycle and conversation state; no browser storage or recovery. */
import { useCallback, useEffect, useRef, useState } from "react";
import { ConversationCipher, createIdentity } from "./encryption";
import type { Envelope, Identity } from "./encryption";

export type Status =
  "connecting" | "waiting" | "securing" | "active" | "idle" | "offline";
export interface ChatMessage {
  id: string;
  text: string;
  author: "you" | "stranger";
  delivery: "pending" | "delivered" | "failed";
}

interface ChatState {
  matchId: string | null;
  status: Status;
  messages: ChatMessage[];
  notice: string;
  verificationCode: string;
}

interface Conversation {
  matchId: string;
  identity: Promise<Identity>;
  cipher?: ConversationCipher;
  ready: boolean;
  deadline: number;
  queue: Promise<void>;
  outgoing: Promise<void>;
  queued: number;
}

type ServerEvent =
  | { type: "waiting" | "ping" }
  | { type: "matched"; match_id: string }
  | { type: "disconnected"; reason: string }
  | { type: "key"; public_key: string; match_id: string }
  | ({
      type: "message" | "ready" | "delivered";
      id: string;
      match_id: string;
    } & Envelope)
  | { type: "delivery_failed"; id: string; match_id: string }
  | { type: "error"; code: string };

const initialState: ChatState = {
  matchId: null,
  status: "connecting",
  messages: [],
  notice: "",
  verificationCode: "",
};

/** Return same-origin WebSocket URL, optionally overridden at build time for split hosting. */
function socketUrl(): string {
  if (import.meta.env.VITE_WS_URL) return import.meta.env.VITE_WS_URL;
  const url = new URL("/ws", window.location.href);
  url.protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

/** Manage one live connection; return its state and explicit send, search, and stop actions. */
export function useChat() {
  const [state, setState] = useState<ChatState>(initialState);
  const [attempt, setAttempt] = useState(0);
  const socketRef = useRef<WebSocket | null>(null);
  const conversationRef = useRef<Conversation | null>(null);
  const matchRef = useRef<string | null>(null);
  const statusRef = useRef<Status>("connecting");
  const stopped = useRef(false);
  const lastEvent = useRef(0);
  const seen = useRef(new Set<string>());
  const pending = useRef(new Map<string, number>());

  /** Forget both visible text and receipt metadata on any conversation boundary. */
  const transition = useCallback((status: Status, notice = "") => {
    if (status !== "active" && status !== "securing")
      conversationRef.current = null;
    statusRef.current = status;
    seen.current.clear();
    pending.current.clear();
    setState({
      status,
      messages: [],
      notice,
      matchId:
        status === "active" || status === "securing" ? matchRef.current : null,
      verificationCode: "",
    });
  }, []);

  useEffect(() => {
    let disposed = false;
    stopped.current = false;
    transition("connecting");
    matchRef.current = null;
    const socket = new WebSocket(socketUrl());
    socketRef.current = socket;
    lastEvent.current = Date.now();

    /** Test identity as well as match ID after every asynchronous cryptographic operation. */
    const current = (conversation: Conversation) =>
      !disposed &&
      !stopped.current &&
      conversationRef.current === conversation &&
      socket.readyState === WebSocket.OPEN;

    /** End the session on encryption failure; plaintext fallback is never permitted. */
    const encryptionFailed = (conversation: Conversation) => {
      if (!current(conversation)) return;
      matchRef.current = null;
      transition(
        "offline",
        "Encryption could not be established or verified. Start a new conversation.",
      );
      socket.close();
    };

    /** Authenticate encrypted events in wire order and acknowledge only valid plaintext. */
    async function encryptedEvent(
      conversation: Conversation,
      event: Extract<
        ServerEvent,
        { type: "key" | "message" | "ready" | "delivered" }
      >,
    ) {
      if (!current(conversation)) return;
      if (event.type === "key") {
        if (conversation.cipher) throw new Error("Unexpected key change");
        const identity = await conversation.identity;
        const cipher = await ConversationCipher.create(
          identity,
          event.public_key,
          conversation.matchId,
        );
        if (!current(conversation)) return;
        conversation.cipher = cipher;
        const id = crypto.randomUUID();
        const envelope = await cipher.encrypt("ready", id, "ready");
        if (!current(conversation)) return;
        socket.send(
          JSON.stringify({
            type: "ready",
            match_id: conversation.matchId,
            id,
            ...envelope,
          }),
        );
        return;
      }
      const cipher = conversation.cipher;
      if (!cipher) throw new Error("Missing peer key");
      if (event.type === "message" && seen.current.has(event.id)) return;
      const purpose = event.type === "delivered" ? "received" : event.type;
      const plaintext = await cipher.decrypt(purpose, event.id, event);
      if (!current(conversation)) return;
      if (event.type === "ready") {
        if (conversation.ready || plaintext !== "ready")
          throw new Error("Invalid key confirmation");
        conversation.ready = true;
        statusRef.current = "active";
        setState((value) => ({
          ...value,
          status: "active",
          verificationCode: cipher.verificationCode,
        }));
      } else if (event.type === "delivered") {
        if (plaintext !== "received") throw new Error("Invalid receipt");
        pending.current.delete(event.id);
        setState((value) => ({
          ...value,
          messages: value.messages.map((item) =>
            item.id === event.id && item.author === "you"
              ? { ...item, delivery: "delivered" }
              : item,
          ),
        }));
      } else {
        if (!conversation.ready || !plaintext.trim() || plaintext.length > 2000)
          throw new Error("Invalid message");
        if (!seen.current.has(event.id)) {
          seen.current.add(event.id);
          if (seen.current.size > 500)
            seen.current.delete(seen.current.values().next().value!);
          setState((value) => ({
            ...value,
            messages: [
              ...value.messages.slice(-499),
              {
                id: event.id,
                text: plaintext,
                author: "stranger",
                delivery: "delivered",
              },
            ],
          }));
        }
        const receipt = await cipher.encrypt("received", event.id, "received");
        if (!current(conversation)) return;
        socket.send(
          JSON.stringify({
            type: "received",
            id: event.id,
            match_id: conversation.matchId,
            ...receipt,
          }),
        );
      }
    }

    /** Handle boundaries immediately; serialize bounded cryptographic work within each match. */
    socket.onmessage = (message: MessageEvent<string>) => {
      if (disposed) return;
      lastEvent.current = Date.now();
      let event: ServerEvent;
      try {
        event = JSON.parse(message.data) as ServerEvent;
      } catch {
        return;
      }
      if (!event || typeof event !== "object") return;
      if (stopped.current && event.type !== "ping") return;
      switch (event.type) {
        case "ping":
          if (socket.readyState === WebSocket.OPEN)
            socket.send(JSON.stringify({ type: "pong" }));
          break;
        case "waiting":
          matchRef.current = null;
          transition("waiting");
          break;
        case "matched": {
          if (matchRef.current === event.match_id) break;
          matchRef.current = event.match_id;
          transition("securing");
          const conversation: Conversation = {
            matchId: event.match_id,
            identity: createIdentity(),
            ready: false,
            deadline: Date.now() + 15000,
            queue: Promise.resolve(),
            outgoing: Promise.resolve(),
            queued: 0,
          };
          conversationRef.current = conversation;
          // Publish before processing the peer key, even if key generation is slow.
          conversation.queue = conversation.identity
            .then((identity) => {
              if (current(conversation))
                socket.send(
                  JSON.stringify({
                    type: "key",
                    match_id: conversation.matchId,
                    public_key: identity.publicKey,
                  }),
                );
            })
            .catch(() => encryptionFailed(conversation));
          break;
        }
        case "disconnected":
          matchRef.current = null;
          transition(
            "idle",
            event.reason === "stranger_left"
              ? "Your stranger has left. This conversation has been cleared."
              : "You disconnected. This conversation has been cleared.",
          );
          break;
        case "key":
        case "ready":
        case "message":
        case "delivered": {
          const conversation = conversationRef.current;
          if (!conversation || event.match_id !== conversation.matchId) return;
          if (++conversation.queued > 64) {
            encryptionFailed(conversation);
            return;
          }
          conversation.queue = conversation.queue
            .then(() => encryptedEvent(conversation, event))
            .catch(() => encryptionFailed(conversation))
            .finally(() => {
              conversation.queued -= 1;
            });
          break;
        }
        case "delivery_failed":
          if (event.match_id !== matchRef.current) return;
          pending.current.delete(event.id);
          setState((value) => ({
            ...value,
            messages: value.messages.map((item) =>
              item.id === event.id && item.author === "you"
                ? { ...item, delivery: "failed" }
                : item,
            ),
          }));
          break;
        case "error":
          setState((value) => ({
            ...value,
            notice:
              event.code === "search_rate_limited"
                ? "A little too quick. Wait a moment, then try again."
                : "That action could not be completed. Please try again.",
          }));
          break;
      }
    };
    /** Treat every transport loss as final; a new search always creates a new session. */
    socket.onclose = () => {
      if (disposed || stopped.current || statusRef.current === "offline")
        return;
      matchRef.current = null;
      transition(
        "offline",
        "Connection lost. Any conversation has been cleared.",
      );
    };
    socket.onerror = () => socket.close();

    const timer = window.setInterval(() => {
      const now = Date.now();
      const conversation = conversationRef.current;
      if (conversation && !conversation.ready && now > conversation.deadline)
        encryptionFailed(conversation);
      if (now - lastEvent.current > 45000) socket.close();
      const expired = new Set(
        [...pending.current]
          .filter(([, deadline]) => deadline < now)
          .map(([id]) => id),
      );
      if (expired.size) {
        expired.forEach((id) => pending.current.delete(id));
        setState((current) => ({
          ...current,
          messages: current.messages.map((item) =>
            expired.has(item.id) ? { ...item, delivery: "failed" } : item,
          ),
        }));
      }
    }, 1000);

    /** Clear volatile state when navigating away, including a browser back/forward cache entry. */
    const leavePage = () => {
      matchRef.current = null;
      transition(
        "offline",
        "This session has ended. Start a new conversation.",
      );
      socket.close();
    };
    window.addEventListener("pagehide", leavePage);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener("pagehide", leavePage);
      socket.close();
      socketRef.current = null;
      matchRef.current = null;
      conversationRef.current = null;
      pending.current.clear();
      seen.current.clear();
    };
  }, [attempt, transition]);

  /** Reserve an outgoing message, encrypt asynchronously, and discard work after any boundary. */
  const send = useCallback(
    (text: string): boolean => {
      const socket = socketRef.current;
      const conversation = conversationRef.current;
      if (
        socket?.readyState !== WebSocket.OPEN ||
        !conversation?.ready ||
        !conversation.cipher ||
        !matchRef.current ||
        matchRef.current !== state.matchId ||
        !text.trim()
      )
        return false;
      if (
        text.length > 2000 ||
        pending.current.size >= 64 ||
        socket.bufferedAmount > 65536
      )
        return false;
      const id = crypto.randomUUID();
      pending.current.set(id, Date.now() + 15000);
      const cipher = conversation.cipher;
      // Preserve send order even when Web Crypto operations complete at different speeds.
      conversation.outgoing = conversation.outgoing
        .then(async () => {
          if (
            conversationRef.current !== conversation ||
            !pending.current.has(id)
          )
            return;
          const envelope = await cipher.encrypt("message", id, text.trim());
          if (
            conversationRef.current !== conversation ||
            stopped.current ||
            socket.readyState !== WebSocket.OPEN ||
            !pending.current.has(id)
          )
            return;
          if (socket.bufferedAmount > 65536)
            throw new Error("Send buffer full");
          socket.send(
            JSON.stringify({
              type: "message",
              id,
              match_id: conversation.matchId,
              ...envelope,
            }),
          );
        })
        .catch(() => {
          if (conversationRef.current !== conversation) return;
          pending.current.delete(id);
          setState((value) => ({
            ...value,
            messages: value.messages.map((item) =>
              item.id === id && item.author === "you"
                ? { ...item, delivery: "failed" }
                : item,
            ),
          }));
        });
      setState((current) => ({
        ...current,
        notice: "",
        messages: [
          ...current.messages.slice(-499),
          {
            id,
            text: text.trim(),
            author: "you",
            delivery: "pending",
          },
        ],
      }));
      return true;
    },
    [state.matchId],
  );

  /** Request a new match; reconnect explicitly if the previous transport has ended. */
  const next = useCallback(() => {
    const socket = socketRef.current;
    stopped.current = false;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "next" }));
      // Keep state until the server accepts the transition (it may rate-limit it).
    } else if (statusRef.current !== "connecting") {
      setAttempt((value) => value + 1);
    }
  }, []);

  /** End the current match or waiting search while leaving the transport available. */
  const stop = useCallback(() => {
    stopped.current = true;
    if (socketRef.current?.readyState === WebSocket.OPEN) {
      socketRef.current.send(JSON.stringify({ type: "stop" }));
    } else {
      socketRef.current?.close();
    }
    matchRef.current = null;
    transition(
      "idle",
      statusRef.current === "active"
        ? "You disconnected. This conversation has been cleared."
        : "Search stopped.",
    );
  }, [transition]);

  return { ...state, send, next, stop };
}
