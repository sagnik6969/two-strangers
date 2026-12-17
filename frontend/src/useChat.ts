/** Ephemeral WebSocket lifecycle and conversation state; no browser storage or recovery. */
import { useCallback, useEffect, useRef, useState } from "react";

export type Status = "connecting" | "waiting" | "active" | "idle" | "offline";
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
}

type ServerEvent =
  | { type: "waiting" | "ping" }
  | { type: "matched"; match_id: string }
  | { type: "disconnected"; reason: string }
  | { type: "message"; id: string; text: string; match_id: string }
  | { type: "delivered" | "delivery_failed"; id: string; match_id: string }
  | { type: "error"; code: string };

const initialState: ChatState = {
  matchId: null,
  status: "connecting",
  messages: [],
  notice: "",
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
  const matchRef = useRef<string | null>(null);
  const statusRef = useRef<Status>("connecting");
  const stopped = useRef(false);
  const lastEvent = useRef(0);
  const seen = useRef(new Set<string>());
  const pending = useRef(new Map<string, number>());

  /** Forget both visible text and receipt metadata on any conversation boundary. */
  const transition = useCallback((status: Status, notice = "") => {
    statusRef.current = status;
    seen.current.clear();
    pending.current.clear();
    setState({
      status,
      messages: [],
      notice,
      matchId: status === "active" ? matchRef.current : null,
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

    /** Parse trusted service events and fence delayed messages by conversation ID. */
    socket.onmessage = (message: MessageEvent<string>) => {
      if (disposed) return;
      lastEvent.current = Date.now();
      let event: ServerEvent;
      try {
        event = JSON.parse(message.data) as ServerEvent;
      } catch {
        return;
      }
      // A search result may already be in flight when the user stops.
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
        case "matched":
          if (matchRef.current !== event.match_id) {
            matchRef.current = event.match_id;
            transition("active");
          }
          break;
        case "disconnected":
          matchRef.current = null;
          transition(
            "idle",
            event.reason === "stranger_left"
              ? "Your stranger has left. This conversation has been cleared."
              : "You disconnected. This conversation has been cleared.",
          );
          break;
        case "message":
          if (event.match_id !== matchRef.current) return;
          if (!seen.current.has(event.id)) {
            seen.current.add(event.id);
            if (seen.current.size > 500)
              seen.current.delete(seen.current.values().next().value!);
            setState((current) => ({
              ...current,
              messages: [
                ...current.messages.slice(-499),
                {
                  id: event.id,
                  text: event.text,
                  author: "stranger",
                  delivery: "delivered",
                },
              ],
            }));
          }
          socket.send(
            JSON.stringify({
              type: "received",
              id: event.id,
              match_id: event.match_id,
            }),
          );
          break;
        case "delivered":
        case "delivery_failed":
          if (event.match_id !== matchRef.current) return;
          pending.current.delete(event.id);
          setState((current) => ({
            ...current,
            messages: current.messages.map((item) =>
              item.id === event.id && item.author === "you"
                ? {
                    ...item,
                    delivery:
                      event.type === "delivered" ? "delivered" : "failed",
                  }
                : item,
            ),
          }));
          break;
        case "error":
          setState((current) => ({
            ...current,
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
      if (disposed || stopped.current) return;
      matchRef.current = null;
      transition(
        "offline",
        "Connection lost. Any conversation has been cleared.",
      );
    };
    socket.onerror = () => socket.close();

    const timer = window.setInterval(() => {
      const now = Date.now();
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
      pending.current.clear();
      seen.current.clear();
    };
  }, [attempt, transition]);

  /** Send text in the current match; return false when sending is unavailable. */
  const send = useCallback(
    (text: string): boolean => {
      const socket = socketRef.current;
      if (
        socket?.readyState !== WebSocket.OPEN ||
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
      socket.send(
        JSON.stringify({
          type: "message",
          id,
          match_id: matchRef.current,
          text: text.trim(),
        }),
      );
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
