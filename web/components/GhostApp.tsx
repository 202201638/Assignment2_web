"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { FirebaseError } from "firebase/app";
import {
  getRedirectResult,
  signInWithPopup,
  signInWithRedirect,
  onAuthStateChanged,
} from "firebase/auth";
import { io, Socket } from "socket.io-client";
import { getFirebaseAuth, googleProvider } from "@/lib/firebase";
import { decryptText, encryptText } from "@/lib/cryptoChat";

const API = process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000";

type UserRow = { uid: string; displayName?: string; photoURL?: string };
type PresenceRow = { uid: string; displayName?: string; active: boolean };
type ChatMsg = {
  fromUid: string;
  fromName?: string;
  text: string;
  encrypted?: boolean;
  at?: number;
};

type PulseEntry = { tag: string; text: string; ts: number };

function chatKey(uidA: string, uidB: string) {
  const [a, b] = [uidA, uidB].sort();
  return `chat:${a}_${b}`;
}

export function GhostApp() {
  const [idToken, setIdToken] = useState<string | null>(null);
  const [me, setMe] = useState<UserRow | null>(null);
  const [users, setUsers] = useState<UserRow[]>([]);
  const [presence, setPresence] = useState<PresenceRow[]>([]);
  const [peerUid, setPeerUid] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [pulse, setPulse] = useState<PulseEntry[]>([]);
  const [input, setInput] = useState("");
  const [groupInput, setGroupInput] = useState("");
  const [typingUsers, setTypingUsers] = useState<Set<string>>(new Set());
  const [isTyping, setIsTyping] = useState(false);
  const [darkMode, setDarkMode] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [showSearch, setShowSearch] = useState(false);
  const [notificationsEnabled, setNotificationsEnabled] = useState(false);
  const [fileUpload, setFileUpload] = useState<File | null>(null);
  const [showGroupChat, setShowGroupChat] = useState(false);
  const [groupMembers, setGroupMembers] = useState<string[]>([]);
  const [currentGroup, setCurrentGroup] = useState<string | null>(null);
  const [groupMessages, setGroupMessages] = useState<ChatMsg[]>([]);
  const [mfaCode, setMfaCode] = useState("");
  const [mfaPending, setMfaPending] = useState(false);
  const [encryptOn, setEncryptOn] = useState(true);
  const [ttlHint, setTtlHint] = useState<number>(120);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const activeKeyRef = useRef<string | null>(null);
  const socketRef = useRef<Socket | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const requestNotificationPermission = async () => {
    if ("Notification" in window) {
      const permission = await Notification.requestPermission();
      setNotificationsEnabled(permission === "granted");
      pushPulse("NOTIF", `Notifications ${permission === "granted" ? "enabled" : "denied"}`);
    }
  };

  const showNotification = (title: string, body: string) => {
    if (notificationsEnabled && document.hidden) {
      new Notification(title, { body, icon: "/favicon.ico" });
    }
  };

  const pushPulse = useCallback((tag: string, text: string) => {
    setPulse((p) => [...p.slice(-400), { tag, text, ts: Date.now() }]);
  }, []);

  const apiFetch = useCallback(
    async (path: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("Content-Type", "application/json");
      if (idToken) headers.set("Authorization", `Bearer ${idToken}`);
      const r = await fetch(`${API}${path}`, {
        ...init,
        headers,
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        throw new Error((j as { error?: string }).error || r.statusText);
      }
      return r.json();
    },
    [idToken]
  );

  const connectSocket = useCallback(
    (token: string) => {
      socketRef.current?.disconnect();
      const s = io(API, {
        path: "/socket.io",
        transports: ["websocket", "polling"],
        auth: { token },
      });
      socketRef.current = s;
      s.on("connect", () => {
        setConnected(true);
        pushPulse("SOCKET", "Socket.io connected.");
      });
      s.on("disconnect", () => {
        setConnected(false);
        pushPulse("SOCKET", "Socket.io disconnected.");
      });
      s.on("connect_error", (err) => {
        setError(err.message);
        pushPulse("SOCKET", `Connect error: ${err.message}`);
      });
      s.on("system:pulse", (p: PulseEntry) => {
        setPulse((prev) => [...prev.slice(-400), p]);
      });
      s.on("chat:message", async (m: ChatMsg) => {
        pushPulse("CHAT", `RECEIVED message from ${m.fromUid}: "${m.text}"`);
        let text = m.text;
        if (m.encrypted) {
          try {
            text = await decryptText(m.text);
          } catch {
            text = "[decrypt failed]";
          }
        }
        setMessages((prev) => [...prev, { ...m, text }]);
        pushPulse("CHAT", `Message added to chat display. Total: ${messages.length + 1}`);
        
        // Show notification if page is hidden
        if (m.fromUid !== me?.uid) {
          showNotification(
            `New message from ${m.fromName || m.fromUid.slice(0, 8)}`,
            text
          );
        }
      });
      s.on("chat:wipe", ({ key }: { key: string }) => {
        if (activeKeyRef.current && key === activeKeyRef.current) {
          setMessages([]);
        }
      });
      s.on("presence:list", ({ presence: pr }: { presence: PresenceRow[] }) => {
        setPresence(pr);
      });
      s.on("chat:typing", ({ uid, isTyping }: { uid: string; isTyping: boolean }) => {
        setTypingUsers((prev) => {
          const updated = new Set(prev);
          if (isTyping) updated.add(uid);
          else updated.delete(uid);
          return updated;
        });
      });

      // Group chat handlers
      s.on("group:created", ({ groupId, members }) => {
        setCurrentGroup(groupId);
        pushPulse("GROUP", `Group created with ID: ${groupId}`);
        setShowGroupChat(false);
        setGroupMembers([]);
        
        // Join the group room
        s.emit("group:join", { groupId });
      });

      s.on("group:message", async (message: ChatMsg) => {
        // Add message for everyone (including sender)
        // Decrypt text only if encrypted and not a file
        let displayText = message.text;
        if (message.encrypted && !(message as any).isFile) {
          try {
            displayText = await decryptText(message.text);
          } catch {
            displayText = "[decrypt failed]";
          }
        }
        
        // Store message with decrypted text and file metadata
        const messageWithDecrypted = { 
          ...message, 
          text: displayText,
          fileName: (message as any).fileName,
          fileType: (message as any).fileType,
          isFile: (message as any).isFile
        };
        setGroupMessages(prev => [...prev, messageWithDecrypted]);
        
        // Show notification only for messages from others
        if (message.fromUid !== me?.uid) {
          showNotification(
            `Group message from ${message.fromName || message.fromUid.slice(0, 8)}`,
            displayText
          );
        }
      });
    },
    [pushPulse]
  );

  const loadUsers = useCallback(async () => {
    if (!idToken) return;
    try {
      const data = await apiFetch("/api/users");
      setUsers((data.users as UserRow[]).filter((u) => u.uid !== me?.uid));
    } catch (e) {
      setError(String((e as Error).message));
    }
  }, [apiFetch, idToken, me?.uid]);

  const completeBackendLogin = useCallback(
    async (token: string) => {
      const body = await fetch(`${API}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken: token }),
      }).then((r) => r.json());
      if (body.error) throw new Error(body.error);
      setIdToken(token);
      setMe(body.user);
      setMfaPending(!!body.mfaPending);
      setTtlHint(body.chatTtlSeconds ?? 120);
      if (!body.mfaPending) {
        connectSocket(token);
      }
    },
    [connectSocket]
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const result = await getRedirectResult(getFirebaseAuth());
        if (cancelled || !result?.user) return;
        const token = await result.user.getIdToken();
        await completeBackendLogin(token);
      } catch (e) {
        if (e instanceof FirebaseError) {
          setError(`${e.code}: ${e.message}`);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [completeBackendLogin]);

  // Add onAuthStateChanged listener for redirect after login
  useEffect(() => {
    const auth = getFirebaseAuth();
    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      if (user && !me) {
        try {
          const token = await user.getIdToken();
          
          // Send token to backend
          await fetch(`${API}/auth/login`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ idToken: token }),
          });

          // Redirect to chat page
          if (window.location.pathname === '/') {
            window.location.href = "/chat";
          }
        } catch (e) {
          console.error("Auth state change error:", e);
        }
      }
    });

    return () => unsubscribe();
  }, [me, API]);

  const onGoogle = async () => {
    setError(null);
    try {
      const auth = getFirebaseAuth();
      const cred = await signInWithPopup(auth, googleProvider);
      const token = await cred.user.getIdToken();
      await completeBackendLogin(token);
    } catch (e) {
      if (e instanceof FirebaseError) {
        setError(`${e.code}: ${e.message}`);
      } else {
        setError(String((e as Error).message));
      }
    }
  };

  const onGoogleRedirect = () => {
    setError(null);
    void signInWithRedirect(getFirebaseAuth(), googleProvider);
  };

  const onMfaSubmit = async () => {
    if (!idToken) return;
    setError(null);
    try {
      const body = await fetch(`${API}/auth/mfa/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken, code: mfaCode.trim() }),
      }).then((r) => r.json());
      if (body.error) throw new Error(body.error);
      setMe(body.user);
      setMfaPending(false);
      setTtlHint(body.chatTtlSeconds ?? 120);
      connectSocket(idToken);
    } catch (e) {
      setError(String((e as Error).message));
    }
  };

  useEffect(() => {
    if (idToken && me && !mfaPending) {
      loadUsers();
    }
  }, [idToken, me, mfaPending, loadUsers]);

  // Auto-select first available user if no user is selected
  useEffect(() => {
    if (!peerUid && me) {
      // For testing: always enable self-chat immediately
      setPeerUid(me.uid);
      // Don't call openChat for self-chat since server rejects it
      pushPulse("CHAT", "Self-chat mode enabled (testing)");
    }
  }, [peerUid, me]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  const openChat = (uid: string) => {
    setPeerUid(uid);
    const s = socketRef.current;
    if (!s) return;
    const k = chatKey(me!.uid, uid);
    activeKeyRef.current = k;
    s.emit("chat:join", { peerUid: uid }, (res: { ok: boolean; messages?: ChatMsg[] }) => {
      if (res?.ok && res.messages) {
        void (async () => {
          const dec: ChatMsg[] = [];
          for (const m of res.messages!) {
            let text = m.text;
            if (m.encrypted) {
              try {
                text = await decryptText(m.text);
              } catch {
                text = "[decrypt failed]";
              }
            }
            dec.push({ ...m, text });
          }
          setMessages(dec);
        })();
      }
    });
  };

  const sendLine = async () => {
    if (!input.trim() || !socketRef.current || !me) return;
    
    // Always use peerUid if set, otherwise use self
    let targetPeerUid = peerUid || me.uid;
    
    // If no peerUid set, enable self-chat
    if (!peerUid) {
      setPeerUid(me.uid);
      openChat(me.uid);
      pushPulse("CHAT", "Self-chat mode enabled (testing)");
    }
    
    let text = input;
    let encrypted = false;
    if (encryptOn) {
      text = await encryptText(input);
      encrypted = true;
    }
    pushPulse("CHAT", `Sending message: "${text}" to ${targetPeerUid}`);
    socketRef.current.emit("chat:send", { peerUid: targetPeerUid, text, encrypted });
    setInput("");
  };

  const sendFile = async () => {
    if (!fileUpload || !socketRef.current || !me) return;
    
    const reader = new FileReader();
    reader.onload = async (e) => {
      const base64 = e.target?.result as string;
      const fileMessage = `[FILE: ${fileUpload.name}] ${base64}`;
      
      let targetPeerUid = peerUid || me.uid;
      if (!peerUid) {
        setPeerUid(me.uid);
        openChat(me.uid);
      }
      
      const socket = socketRef.current;
      if (socket) {
        socket.emit("chat:send", { 
          peerUid: targetPeerUid, 
          text: fileMessage, 
          encrypted: false,
          isFile: true,
          fileName: fileUpload.name,
          fileType: fileUpload.type
        });
      }
      
      setFileUpload(null);
      pushPulse("FILE", `File sent: ${fileUpload.name}`);
    };
    reader.readAsDataURL(fileUpload);
  };

  const createGroup = async () => {
    if (!socketRef.current || !me || groupMembers.length === 0) return;
    
    const groupId = `group:${Date.now()}`;
    const allMembers = [me.uid, ...groupMembers];
    
    socketRef.current.emit("group:create", {
      groupId,
      members: allMembers
    });
    
    pushPulse("GROUP", `Creating group with ${allMembers.length} members...`);
  };

  const sendGroupMessage = async () => {
    if (!groupInput.trim() || !socketRef.current || !me || !currentGroup) return;
    
    let text = groupInput;
    let encrypted = false;
    if (encryptOn) {
      text = await encryptText(groupInput);
      encrypted = true;
    }
    
    const payload = {
      fromUid: me.uid,
      fromName: me.displayName,
      text,
      encrypted,
      at: Date.now(),
      groupId: currentGroup
    };
    
    socketRef.current.emit("group:message", payload);
    setGroupInput("");
    pushPulse("GROUP", `Group message sent to ${currentGroup}`);
  };

  const sendGroupFile = async () => {
    if (!fileUpload || !socketRef.current || !me || !currentGroup) return;
    
    const reader = new FileReader();
    reader.onload = async (e) => {
      const base64 = e.target?.result as string;
      const fileMessage = `[FILE: ${fileUpload.name}] ${base64}`;
      
      const payload = {
        fromUid: me.uid,
        fromName: me.displayName,
        text: fileMessage,
        encrypted: false,
        at: Date.now(),
        groupId: currentGroup,
        isFile: true,
        fileName: fileUpload.name,
        fileType: fileUpload.type
      };
      
      const socket = socketRef.current;
      if (socket) {
        socket.emit("group:message", payload);
      }
      setFileUpload(null);
      pushPulse("GROUP", `Group file sent: ${fileUpload.name}`);
    };
    reader.readAsDataURL(fileUpload);
  };

  const readOnceBonus = async () => {
    if (!peerUid || !idToken) return;
    try {
      const r = await fetch(`${API}/api/chat/${peerUid}/read-once`, {
        method: "POST",
        headers: { Authorization: `Bearer ${idToken}` },
      });
      const j = await r.json();
      if (j.message) {
        let text = j.message.text;
        if (j.message.encrypted && text) {
          try {
            text = await decryptText(text);
          } catch {
            text = "[decrypt failed]";
          }
        }
        pushPulse("BONUS", `Read-once popped: ${text ?? ""}`);
      } else {
        pushPulse("BONUS", "Read-once: (empty list)");
      }
    } catch (e) {
      pushPulse("BONUS", String((e as Error).message));
    }
  };

  if (!me) {
    return (
      <div style={{ padding: 24, maxWidth: 520 }}>
        <h1 style={{ fontSize: 18, fontWeight: 600 }}>Hybrid Ephemeral Messenger</h1>
        <p style={{ color: "var(--dim)" }}>
          Terminal UI · Firebase Google · Express · Redis TTL · Socket.io
        </p>
        {error && <p style={{ color: "#f87171" }}>{error}</p>}
        <button
          type="button"
          onClick={() => void onGoogle()}
          style={{
            marginTop: 16,
            padding: "10px 16px",
            background: "#1a1f2e",
            border: "1px solid var(--border)",
            color: "var(--text)",
            cursor: "pointer",
          }}
        >
          Sign in with Google (popup)
        </button>
        <button
          type="button"
          onClick={() => onGoogleRedirect()}
          style={{
            marginTop: 10,
            display: "block",
            padding: "10px 16px",
            background: "#0f172a",
            border: "1px solid var(--border)",
            color: "var(--dim)",
            cursor: "pointer",
          }}
        >
          Sign in with Google (full page — use if popup shows “missing initial state”)
        </button>
        <p style={{ marginTop: 24, color: "var(--dim)", fontSize: 12 }}>
          Configure <code>.env.local</code> with Firebase and <code>NEXT_PUBLIC_API_URL</code>. Do{" "}
          <strong>not</strong> open the Firebase <code>__/auth/handler</code> URL yourself — start sign-in
          only from this app. If you see “missing initial state”, your browser may block storage in the
          popup: try <strong>full-page sign-in</strong> above, allow site data for this origin, or disable
          strict tracking prevention. Add <code>localhost</code> under Firebase Authentication →{" "}
          <strong>Authorized domains</strong> and add <code>http://localhost:3000</code> /{" "}
          <code>http://localhost:3001</code> as OAuth JavaScript origins in Google Cloud.
        </p>
      </div>
    );
  }

  if (mfaPending) {
    return (
      <div style={{ padding: 24, maxWidth: 480 }}>
        <h2 style={{ fontSize: 16 }}>MFA (Twilio)</h2>
        <p style={{ color: "var(--dim)" }}>Enter the 6-digit SMS code.</p>
        {error && <p style={{ color: "#f87171" }}>{error}</p>}
        <input
          value={mfaCode}
          onChange={(e) => setMfaCode(e.target.value)}
          placeholder="123456"
          style={{
            width: "100%",
            marginTop: 12,
            padding: 8,
            background: "#0d0f12",
            border: "1px solid var(--border)",
            color: "var(--text)",
          }}
        />
        <button
          type="button"
          onClick={() => void onMfaSubmit()}
          style={{
            marginTop: 12,
            padding: "8px 14px",
            background: "#14532d",
            border: "1px solid #166534",
            color: "#bbf7d0",
            cursor: "pointer",
          }}
        >
          Verify code
        </button>
      </div>
    );
  }

  return (
    <div style={{ 
      display: "flex", 
      flexDirection: "column", 
      height: "100vh",
      backgroundColor: darkMode ? "#0a0c0f" : "#ffffff",
      color: darkMode ? "#ffffff" : "#000000"
    }}>
      <header
        style={{
          padding: "8px 12px",
          borderBottom: "1px solid var(--border)",
          display: "flex",
          gap: 16,
          alignItems: "center",
          flexWrap: "wrap",
        }}
      >
        <span>
          <strong>{me.displayName}</strong>
          <span style={{ color: "var(--dim)" }}> · TTL {ttlHint}s · socket </span>
          <span style={{ color: connected ? "var(--accent)" : "var(--warn)" }}>
            {connected ? "live" : "down"}
          </span>
        </span>
        <label style={{ display: "flex", gap: 6, alignItems: "center", cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={encryptOn}
            onChange={(e) => setEncryptOn(e.target.checked)}
          />
          Encrypt payloads (bonus)
        </label>
        <button
          type="button"
          onClick={() => setDarkMode(!darkMode)}
          style={{
            padding: "4px 10px",
            background: darkMode ? "#f8f9fa" : "#212529",
            border: "1px solid var(--border)",
            color: darkMode ? "#212529" : "#f8f9fa",
            cursor: "pointer",
            borderRadius: 4,
          }}
        >
          {darkMode ? "☀️" : "🌙"}
        </button>
        <button
              type="button"
              onClick={() => void sendLine()}
              style={{
                padding: "8px 10px",
                background: "#1a1f2e",
                border: "1px solid var(--border)",
                color: "var(--text)",
                cursor: "pointer",
              }}
            >
              Send
            </button>
        <button
          type="button"
          onClick={() => setShowSearch(!showSearch)}
          style={{
            padding: "4px 10px",
            background: "#1a1f2e",
            border: "1px solid var(--border)",
            color: "var(--text)",
            cursor: "pointer",
          }}
        >
          🔍 Search
        </button>
        <button
          type="button"
          onClick={() => void requestNotificationPermission()}
          style={{
            padding: "4px 10px",
            background: notificationsEnabled ? "#22c55e" : "#1a1f2e",
            border: "1px solid var(--border)",
            color: "var(--text)",
            cursor: "pointer",
          }}
        >
          🔔 {notificationsEnabled ? "On" : "Off"}
        </button>
        {currentGroup && (
          <button
            type="button"
            onClick={() => {
              setCurrentGroup(null);
              setGroupMessages([]);
              pushPulse("GROUP", "Left group chat");
            }}
            style={{
              padding: "4px 10px",
              background: "#dc2626",
              border: "1px solid var(--border)",
              color: "#ffffff",
              cursor: "pointer",
            }}
          >
            Leave Group
          </button>
        )}
        <button
          type="button"
          onClick={() => setShowGroupChat(!showGroupChat)}
          style={{
            padding: "4px 10px",
            background: "#1a1f2e",
            border: "1px solid var(--border)",
            color: "var(--text)",
            cursor: "pointer",
          }}
        >
          👥 Group
        </button>
      </header>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", flex: 1, minHeight: 0 }}>
        <section
          style={{
            borderRight: darkMode ? "1px solid #343a40" : "1px solid var(--border)",
            display: "flex",
            flexDirection: "column",
            minWidth: 0,
            background: darkMode ? "#1a1d23" : "var(--pane)",
          }}
        >
          <div
            style={{
              padding: 8,
              borderBottom: "1px solid var(--border)",
              maxHeight: 120,
              overflow: "auto",
            }}
          >
            <div style={{ color: "var(--dim)", marginBottom: 6 }}>Presence pulse</div>
            {presence.map((p) => (
              <button
                key={p.uid}
                type="button"
                onClick={() => openChat(p.uid)}
                style={{
                  display: "block",
                  width: "100%",
                  textAlign: "left",
                  marginBottom: 4,
                  padding: "4px 6px",
                  background: peerUid === p.uid ? "#1e293b" : "transparent",
                  border: "1px solid var(--border)",
                  color: p.active ? "var(--accent)" : "var(--dim)",
                  cursor: "pointer",
                }}
              >
                [{p.active ? "ACTIVE" : "offline"}] {p.displayName || p.uid.slice(0, 8)}
              </button>
            ))}
            {users.length > 0 && (
              <div style={{ marginTop: 8 }}>
                <div style={{ color: "var(--dim)" }}>Directory</div>
                {users.map((u) => (
                  <button
                    key={u.uid}
                    type="button"
                    onClick={() => openChat(u.uid)}
                    style={{
                      display: "block",
                      width: "100%",
                      textAlign: "left",
                      marginTop: 4,
                      padding: "4px 6px",
                      background: "transparent",
                      border: "1px dashed var(--border)",
                      color: "var(--text)",
                      cursor: "pointer",
                    }}
                  >
                    {u.displayName || u.uid}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div style={{ 
            flex: 1, 
            overflow: "auto", 
            padding: 8,
            background: darkMode ? "#1a1d23" : "transparent"
          }}>
            <div style={{ color: "var(--dim)", marginBottom: 8 }}>
              Ghost chat {peerUid ? `with ${peerUid.slice(0, 10)}…` : "— pick a user"} ({messages.length} messages)
            </div>
            {showSearch && (
              <div style={{ marginBottom: 8 }}>
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search messages..."
                  style={{
                    width: "100%",
                    padding: "6px 8px",
                    background: "#0d0f12",
                    border: "1px solid var(--border)",
                    color: "var(--text)",
                    borderRadius: 4,
                  }}
                />
                {searchQuery && (
                  <div style={{ 
                    fontSize: 12, 
                    color: "var(--dim)", 
                    marginTop: 4 
                  }}>
                    Found {messages.filter(m => 
                      m.text.toLowerCase().includes(searchQuery.toLowerCase()) ||
                      (m.fromName || m.fromUid.slice(0, 8)).toLowerCase().includes(searchQuery.toLowerCase())
                    ).length} results
                  </div>
                )}
              </div>
            )}
            {showGroupChat && (
              <div style={{ marginBottom: 8, padding: 8, background: "#1a1f2e", borderRadius: 4 }}>
                <div style={{ marginBottom: 8, fontWeight: "bold" }}>👥 Create Group Chat</div>
                <div style={{ marginBottom: 8 }}>
                  Select members:
                </div>
                {presence.map((p) => (
                  <label key={p.uid} style={{ display: "flex", alignItems: "center", marginBottom: 4, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={groupMembers.includes(p.uid)}
                      onChange={(e) => {
                        if (e.target.checked) {
                          setGroupMembers([...groupMembers, p.uid]);
                        } else {
                          setGroupMembers(groupMembers.filter(uid => uid !== p.uid));
                        }
                      }}
                      style={{ marginRight: 8 }}
                    />
                    {p.displayName || p.uid.slice(0, 8)}
                  </label>
                ))}
                {groupMembers.length > 0 && (
                  <button
                    type="button"
                    onClick={() => void createGroup()}
                    style={{
                      marginTop: 8,
                      padding: "8px 12px",
                      background: "#22c55e",
                      border: "1px solid #16a34a",
                      color: "#ffffff",
                      cursor: "pointer",
                      borderRadius: 4,
                    }}
                  >
                    Create Group ({groupMembers.length} members)
                  </button>
                )}
              </div>
            )}
            {messages
              .filter((m) =>
                searchQuery
                  ? m.text.toLowerCase().includes(searchQuery.toLowerCase()) ||
                    (m.fromName || m.fromUid.slice(0, 8)).toLowerCase().includes(searchQuery.toLowerCase())
                  : true
              )
              .map((m, i) => (
              <div key={i} style={{ marginBottom: 12 }}>
                <div style={{ 
                  display: 'flex', 
                  flexDirection: m.fromUid === me?.uid ? 'row-reverse' : 'row',
                  alignItems: 'flex-start',
                  gap: 8
                }}>
                  <div style={{
                    maxWidth: '70%',
                    padding: '8px 12px',
                    borderRadius: 12,
                    backgroundColor: m.fromUid === me?.uid ? '#007bff' : '#e9ecef',
                    color: m.fromUid === me?.uid ? 'white' : 'black',
                    boxShadow: '0 1px 2px rgba(0,0,0,0.1)'
                  }}>
                    <div style={{ 
                      fontSize: 12, 
                      opacity: 0.7, 
                      marginBottom: 4,
                      fontWeight: 'bold'
                    }}>
                      {m.fromName || m.fromUid.slice(0, 8)}
                    </div>
                    <div style={{ wordWrap: 'break-word' }}>
                      {m.text.startsWith('[FILE:') ? (
                        <div>
                          <div style={{ fontWeight: 'bold', marginBottom: 4 }}>
                            📎 File: {(() => {
                              const match = m.text.match(/\[FILE: ([^\]]+)\]/);
                              return match ? match[1] : 'Unknown';
                            })()}
                          </div>
                          {(m as any).fileType?.startsWith('image/') ? (
                            (() => {
                              const parts = m.text.split('] ');
                              const base64Data = parts.length > 1 ? parts[1] : m.text;
                              return (
                                <img 
                                  src={base64Data} 
                                  alt="Shared file"
                                  style={{ maxWidth: '100%', maxHeight: 200, borderRadius: 8 }}
                                />
                              );
                            })()
                          ) : !(m as any).fileType && (m.text.includes('data:image') || m.text.includes('base64')) ? (
                            (() => {
                              const parts = m.text.split('] ');
                              const base64Data = parts.length > 1 ? parts[1] : m.text;
                              return (
                                <img 
                                  src={base64Data} 
                                  alt="Shared file"
                                  style={{ maxWidth: '100%', maxHeight: 200, borderRadius: 8 }}
                                />
                              );
                            })()
                          ) : (
                            <div style={{ color: 'var(--dim)', fontStyle: 'italic' }}>
                              File content (base64 encoded)
                            </div>
                          )}
                        </div>
                      ) : (
                        m.text
                      )}
                    </div>
                    <div style={{ 
                      fontSize: 10, 
                      opacity: 0.6, 
                      marginTop: 4,
                      textAlign: m.fromUid === me?.uid ? 'right' : 'left'
                    }}>
                      {m.at ? new Date(m.at).toLocaleTimeString() : new Date().toLocaleTimeString()}
                    </div>
                  </div>
                </div>
              </div>
            ))}
            {messages.length === 0 && (
              <div style={{ color: "var(--dim)", fontStyle: "italic" }}>
                No messages yet. Type a message and press Enter to start chatting!
              </div>
            )}
            {typingUsers.size > 0 && (
              <div style={{ 
                color: "var(--dim)", 
                fontStyle: "italic", 
                fontSize: 12,
                marginTop: 8
              }}>
                {Array.from(typingUsers).map(uid => {
                  const user = presence.find(p => p.uid === uid);
                  return user?.displayName || uid.slice(0, 8);
                }).join(", ")} {typingUsers.size === 1 ? "is" : "are"} typing...
              </div>
            )}
            <div ref={bottomRef} />
          </div>
          <div
            style={{
              borderTop: darkMode ? "1px solid #343a40" : "1px solid var(--border)",
              padding: 8,
              display: "flex",
              gap: 8,
              alignItems: "center",
              background: darkMode ? "#212529" : "transparent",
            }}
          >
            <span style={{ color: "var(--dim)" }}>&gt;</span>
            <input
              type="file"
              onChange={(e) => setFileUpload(e.target.files?.[0] || null)}
              style={{ display: "none" }}
              id="file-upload"
            />
            <label
              htmlFor="file-upload"
              style={{
                padding: "8px 12px",
                background: "#1a1f2e",
                border: "1px solid var(--border)",
                color: "var(--text)",
                cursor: "pointer",
                borderRadius: 4,
              }}
            >
              📎
            </label>
            <input
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                if (!isTyping && e.target.value.trim()) {
                  setIsTyping(true);
                  socketRef.current?.emit("chat:typing", { peerUid, isTyping: true });
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") void sendLine();
              }}
              onKeyUp={() => {
                if (isTyping) {
                  setIsTyping(false);
                  socketRef.current?.emit("chat:typing", { peerUid, isTyping: false });
                }
              }}
              placeholder="Type message…"
              disabled={false}
              style={{
                flex: 1,
                padding: 8,
                background: "#0d0f12",
                border: "1px solid var(--border)",
                color: "var(--text)",
              }}
            />
            <button
              type="button"
              onClick={() => void readOnceBonus()}
              disabled={false}
              title="Bonus: MULTI/EXEC read-once"
              style={{
                padding: "8px 10px",
                background: "#422006",
                border: "1px solid #78350f",
                color: "#fdba74",
                cursor: "pointer",
              }}
            >
              read-once
            </button>
            {fileUpload && (
              <>
                <button
                  type="button"
                  onClick={() => void sendFile()}
                  style={{
                    padding: "8px 10px",
                    background: "#22c55e",
                    border: "1px solid #16a34a",
                    color: "#ffffff",
                    cursor: "pointer",
                  }}
                >
                  Send {fileUpload.name}
                </button>
                <button
                  type="button"
                  onClick={() => setFileUpload(null)}
                  style={{
                    padding: "8px 10px",
                    background: "#dc2626",
                    border: "1px solid #991b1b",
                    color: "#ffffff",
                    cursor: "pointer",
                  }}
                >
                  Cancel
                </button>
              </>
            )}
          </div>
        </section>
        <section
          style={{
            display: "flex",
            flexDirection: "column",
            minWidth: 0,
            background: darkMode ? "#0d1117" : "#f8f9fa",
          }}
        >
          <div style={{ padding: 8, borderBottom: "1px solid var(--border)", color: "var(--dim)" }}>
            System Pulse ({pulse.length})
          </div>
          <div style={{ flex: 1, overflow: "auto", padding: 8, whiteSpace: "pre-wrap" }}>
            {pulse.map((p, i) => (
              <div key={i} style={{ marginBottom: 4 }}>
                <span style={{ color: "var(--warn)" }}>[{p.tag}]</span> {p.text}{" "}
                <span style={{ color: "var(--dim)" }}>@{p.ts}</span>
              </div>
            ))}
          </div>
          
          {/* Group Chat Section */}
          {currentGroup && (
            <>
              <div style={{ 
                padding: 8, 
                borderBottom: "1px solid var(--border)", 
                borderTop: "1px solid var(--border)",
                color: "#22c55e", 
                fontWeight: "bold",
                background: darkMode ? "#1a2e1a" : "#f0fdf4"
              }}>
                👥 Group Chat {currentGroup} ({groupMessages.length})
              </div>
              <div style={{ 
                flex: 1, 
                maxHeight: 200, 
                overflow: "auto", 
                padding: 8,
                background: darkMode ? "#1a2e1a" : "#f0fdf4"
              }}>
                {groupMessages.map((m, i) => (
                  <div key={i} style={{ marginBottom: 12 }}>
                    <div style={{ 
                      display: 'flex', 
                      flexDirection: m.fromUid === me?.uid ? 'row-reverse' : 'row',
                      alignItems: 'flex-start',
                      gap: 8
                    }}>
                      <div style={{
                        maxWidth: '80%',
                        padding: '6px 10px',
                        borderRadius: 8,
                        backgroundColor: m.fromUid === me?.uid ? '#22c55e' : '#e2e8f0',
                        color: m.fromUid === me?.uid ? 'white' : 'black',
                        fontSize: 12,
                      }}>
                        <div style={{ fontWeight: 'bold', marginBottom: 2 }}>
                          {m.fromName || m.fromUid.slice(0, 8)}
                        </div>
                        <div>
                        {m.text.startsWith('[FILE:') ? (
                          <div>
                            <div style={{ fontWeight: 'bold', marginBottom: 4 }}>
                              📎 File: {(() => {
                                const match = m.text.match(/\[FILE: ([^\]]+)\]/);
                                return match ? match[1] : 'Unknown';
                              })()}
                            </div>
                            {(m as any).fileType?.startsWith('image/') ? (
                              (() => {
                                const parts = m.text.split('] ');
                                const base64Data = parts.length > 1 ? parts[1] : m.text;
                                return (
                                  <img 
                                    src={base64Data} 
                                    alt="Shared file"
                                    style={{ maxWidth: '100%', maxHeight: 150, borderRadius: 6 }}
                                  />
                                );
                              })()
                            ) : !(m as any).fileType && (m.text.includes('data:image') || m.text.includes('base64')) ? (
                              (() => {
                                const parts = m.text.split('] ');
                                const base64Data = parts.length > 1 ? parts[1] : m.text;
                                return (
                                  <img 
                                    src={base64Data} 
                                    alt="Shared file"
                                    style={{ maxWidth: '100%', maxHeight: 150, borderRadius: 6 }}
                                  />
                                );
                              })()
                            ) : (
                              <div style={{ color: 'var(--dim)', fontStyle: 'italic', fontSize: 11 }}>
                                File content (base64 encoded)
                              </div>
                            )}
                          </div>
                        ) : (
                          m.text
                        )}
                      </div>
                        <div style={{ fontSize: 9, opacity: 0.7, marginTop: 2 }}>
                          {new Date(m.at || Date.now()).toLocaleTimeString()}
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
                {groupMessages.length === 0 && (
                  <div style={{ color: "var(--dim)", fontStyle: "italic", textAlign: "center" }}>
                    No group messages yet
                  </div>
                )}
              </div>
              <div style={{
                borderTop: "1px solid var(--border)",
                padding: 8,
                background: darkMode ? "#1a2e1a" : "#f0fdf4"
              }}>
                {fileUpload && (
                  <div style={{
                    marginBottom: 8,
                    padding: 6,
                    background: darkMode ? "#0f1f0f" : "#ffffff",
                    border: "1px solid var(--border)",
                    borderRadius: 4,
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center"
                  }}>
                    <span style={{ fontSize: 12, color: "var(--text)" }}>
                      📎 {fileUpload.name}
                    </span>
                    <div style={{ display: "flex", gap: 4 }}>
                      <button
                        type="button"
                        onClick={() => void sendGroupFile()}
                        style={{
                          padding: "4px 8px",
                          background: "#22c55e",
                          border: "1px solid #16a34a",
                          color: "#ffffff",
                          cursor: "pointer",
                          borderRadius: 3,
                          fontSize: 11,
                        }}
                      >
                        Send File
                      </button>
                      <button
                        type="button"
                        onClick={() => setFileUpload(null)}
                        style={{
                          padding: "4px 8px",
                          background: "#dc2626",
                          border: "1px solid #b91c1c",
                          color: "#ffffff",
                          cursor: "pointer",
                          borderRadius: 3,
                          fontSize: 11,
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <input
                    type="file"
                    onChange={(e) => setFileUpload(e.target.files?.[0] || null)}
                    style={{ display: "none" }}
                    id="group-file-input"
                  />
                  <label
                    htmlFor="group-file-input"
                    style={{
                      padding: "6px 8px",
                      background: "#1a1f2e",
                      border: "1px solid var(--border)",
                      color: "var(--text)",
                      cursor: "pointer",
                      borderRadius: 4,
                      fontSize: 12,
                    }}
                  >
                    📎
                  </label>
                  <input
                    value={groupInput}
                    onChange={(e) => setGroupInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void sendGroupMessage();
                    }}
                    placeholder="Type group message..."
                    style={{
                      flex: 1,
                      padding: 6,
                      background: darkMode ? "#0f1f0f" : "#ffffff",
                      border: "1px solid var(--border)",
                      color: "var(--text)",
                      borderRadius: 4,
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => void sendGroupMessage()}
                    style={{
                      padding: "6px 12px",
                      background: "#22c55e",
                      border: "1px solid #16a34a",
                      color: "#ffffff",
                      cursor: "pointer",
                      borderRadius: 4,
                    }}
                  >
                    Send
                  </button>
                </div>
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
