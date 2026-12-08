import { ChangeEvent, DragEvent, FormEvent, KeyboardEvent, useEffect, useRef, useState } from "react";
import type { AuthSession } from "./lib/supabase";
import { supabase, supabaseConfigured } from "./lib/supabase";

type FileItem = {
  name: string;
  size: number;
  progress: number;
  file?: File;
  documentId?: string;
  storagePath?: string;
  storageUploaded?: boolean;
};

type Citation = {
  file_name: string;
  page_number: number | null;
  chunk_index?: number;
  snippet?: string;
};

type Message = {
  id: string;
  role: "user" | "bot";
  text: string;
  file?: FileItem;
  citations: Citation[];
};

type DocumentInfo = {
  id: string;
  file_name: string;
  size_bytes: number;
  status: "processing" | "ready" | "failed";
  error_message?: string | null;
};

type Conversation = {
  id: string;
  title: string;
  group: "Today" | "Yesterday" | "Earlier";
  created_at: string;
  messages: Message[];
  document?: DocumentInfo;
};

type DbMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  document_id: string | null;
  citations: Citation[] | null;
};

type DbConversation = {
  id: string;
  title: string;
  created_at: string;
};

function groupFor(dateValue: string): Conversation["group"] {
  const date = new Date(dateValue);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return "Today";
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return "Earlier";
}

function mapConversation(record: DbConversation): Conversation {
  return {
    id: record.id,
    title: record.title,
    group: groupFor(record.created_at),
    created_at: record.created_at,
    messages: [],
  };
}

async function readConversation(userId: string, conversationId: string) {
  const [messageResult, documentResult] = await Promise.all([
    supabase
      .from("messages")
      .select("id,role,content,document_id,citations")
      .eq("conversation_id", conversationId)
      .eq("user_id", userId)
      .order("created_at", { ascending: true }),
    supabase
      .from("documents")
      .select("id,file_name,size_bytes,status,error_message")
      .eq("conversation_id", conversationId)
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(1),
  ]);
  if (messageResult.error) throw messageResult.error;
  if (documentResult.error) throw documentResult.error;

  const document = (documentResult.data?.[0] as DocumentInfo | undefined) || undefined;
  const rows = (messageResult.data || []) as DbMessage[];
  let fileShown = false;
  const messages = rows.map((row) => {
    const file = !fileShown && row.document_id && document?.id === row.document_id
      ? { name: document.file_name, size: document.size_bytes, progress: 100, documentId: document.id }
      : undefined;
    if (file) fileShown = true;
    return {
      id: row.id,
      role: row.role === "assistant" ? "bot" as const : "user" as const,
      text: row.content,
      file,
      citations: row.citations || [],
    };
  });
  return { messages, document };
}

async function callApi<T>(path: string, session: AuthSession, body: unknown): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + session.access_token,
    },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.detail || "The request could not be completed.");
  }
  return payload as T;
}

const icons = {
  plus: <path d="M12 5v14M5 12h14" />,
  menu: <path d="M5 12h.01M12 12h.01M19 12h.01" />,
  panel: <path d="M4 5h16v14H4zM9 5v14" />,
  paperclip: <path d="m21.4 11.6-8.9 8.9a6 6 0 0 1-8.5-8.5l9.6-9.6a4 4 0 0 1 5.7 5.7l-9.6 9.6a2 2 0 1 1-2.8-2.8l8.9-8.9" />,
  arrow: <path d="M12 19V5m-6 6 6-6 6 6" />,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  file: <><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" /></>,
};

function Icon({ name, size = 18 }: { name: keyof typeof icons; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {icons[name]}
    </svg>
  );
}

function formatSize(bytes: number) {
  if (bytes < 1000000) return Math.max(1, Math.round(bytes / 1000)) + " KB";
  return (bytes / 1000000).toFixed(1) + " MB";
}

function contentTypeFor(file: File) {
  if (file.type) return file.type;
  const extension = file.name.split(".").pop()?.toLowerCase();
  const types: Record<string, string> = {
    pdf: "application/pdf",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    txt: "text/plain",
    md: "text/markdown",
  };
  return (extension && types[extension]) || "application/octet-stream";
}

export default function App() {
  const [session, setSession] = useState<AuthSession | null>(null);
  const [authLoading, setAuthLoading] = useState(true);

  useEffect(() => {
    if (!supabaseConfigured) {
      setAuthLoading(false);
      return;
    }
    void supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setAuthLoading(false);
    });
    const { data } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      setSession(nextSession);
      setAuthLoading(false);
    });
    return () => data.subscription.unsubscribe();
  }, []);

  if (!supabaseConfigured) {
    return (
      <div className="auth-page">
        <section className="auth-card">
          <div className="brand">Document chat</div>
          <h1>Connect Supabase to continue</h1>
          <p>Add the Supabase URL and public key to frontend/.env.local, then restart the development server.</p>
        </section>
      </div>
    );
  }
  if (authLoading) {
    return <div className="auth-page"><div className="auth-card">Loading your session…</div></div>;
  }
  return session ? <ChatApp session={session} /> : <AuthScreen />;
}

function AuthScreen() {
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (mode === "signin") {
        const { error: authError } = await supabase.auth.signInWithPassword({ email, password });
        if (authError) throw authError;
      } else {
        const { data, error: authError } = await supabase.auth.signUp({ email, password });
        if (authError) throw authError;
        if (!data.session) {
          setNotice("Check your email to confirm your account, then sign in.");
        }
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Authentication failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-page">
      <section className="auth-card">
        <div className="brand">Document chat</div>
        <h1>{mode === "signin" ? "Welcome back" : "Create your account"}</h1>
        <p>Sign in to upload documents and continue your conversations.</p>
        <form onSubmit={submit}>
          <label htmlFor="auth-email">Email</label>
          <input id="auth-email" type="email" autoComplete="email" required value={email} onChange={(event) => setEmail(event.target.value)} />
          <label htmlFor="auth-password">Password</label>
          <input id="auth-password" type="password" autoComplete={mode === "signin" ? "current-password" : "new-password"} minLength={6} required value={password} onChange={(event) => setPassword(event.target.value)} />
          {error && <div className="inline-error" role="alert">{error}</div>}
          {notice && <div className="auth-notice" role="status">{notice}</div>}
          <button className="primary auth-submit" disabled={busy}>{busy ? "Please wait…" : mode === "signin" ? "Sign in" : "Create account"}</button>
        </form>
        <button className="auth-switch" onClick={() => { setMode(mode === "signin" ? "signup" : "signin"); setError(""); setNotice(""); }}>
          {mode === "signin" ? "Create an account" : "Already have an account? Sign in"}
        </button>
      </section>
    </div>
  );
}

function ChatApp({ session }: { session: AuthSession }) {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [upload, setUpload] = useState<FileItem | null>(null);
  const [uploadError, setUploadError] = useState("");
  const [waiting, setWaiting] = useState(false);
  const [replyError, setReplyError] = useState("");
  const [listError, setListError] = useState("");
  const [menuId, setMenuId] = useState<string | null>(null);
  const [renameId, setRenameId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const active = conversations.find((item) => item.id === activeId);

  useEffect(() => {
    let cancelled = false;
    async function loadList() {
      setListError("");
      const { data, error } = await supabase
        .from("conversations")
        .select("id,title,created_at")
        .eq("user_id", session.user.id)
        .order("updated_at", { ascending: false });
      if (cancelled) return;
      if (error) {
        setListError(error.message);
        return;
      }
      const rows = (data || []) as DbConversation[];
      if (rows.length) {
        setConversations(rows.map(mapConversation));
        setActiveId((current) => current && rows.some((item) => item.id === current) ? current : rows[0].id);
        return;
      }
      const { data: created, error: createError } = await supabase
        .from("conversations")
        .insert({ title: "New conversation" })
        .select("id,title,created_at")
        .single();
      if (cancelled) return;
      if (createError) {
        setListError(createError.message);
        return;
      }
      const conversation = mapConversation(created as DbConversation);
      setConversations([conversation]);
      setActiveId(conversation.id);
    }
    void loadList();
    return () => { cancelled = true; };
  }, [session.user.id]);

  useEffect(() => {
    if (!activeId) return;
    let live = true;
    const channel = supabase
      .channel("conversation-" + activeId)
      .on("postgres_changes", { event: "*", schema: "public", table: "messages", filter: "conversation_id=eq." + activeId }, () => { void refresh(); })
      .on("postgres_changes", { event: "*", schema: "public", table: "documents", filter: "conversation_id=eq." + activeId }, () => { void refresh(); })
      .subscribe();

    async function refresh() {
      try {
        const details = await readConversation(session.user.id, activeId);
        if (!live) return;
        setConversations((items) => items.map((item) => item.id === activeId ? { ...item, ...details } : item));
      } catch (error) {
        if (live) setListError(error instanceof Error ? error.message : "Could not load this conversation.");
      }
    }
    void refresh();
    return () => {
      live = false;
      void supabase.removeChannel(channel);
    };
  }, [activeId, session.user.id]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [active?.messages.length, waiting]);

  async function newChat() {
    setListError("");
    const { data, error } = await supabase
      .from("conversations")
      .insert({ title: "New conversation" })
      .select("id,title,created_at")
      .single();
    if (error) {
      setListError(error.message);
      return;
    }
    const conversation = mapConversation(data as DbConversation);
    setConversations((items) => [conversation, ...items]);
    setActiveId(conversation.id);
    setInput("");
    setUpload(null);
    setDrawerOpen(false);
  }

  function selectConversation(id: string) {
    setActiveId(id);
    setDrawerOpen(false);
    setMenuId(null);
    setReplyError("");
  }

  function handleFile(file?: File) {
    setUploadError("");
    if (!file) return;
    const extension = file.name.split(".").pop()?.toLowerCase();
    if (!extension || !["pdf", "docx", "txt", "md"].includes(extension)) {
      setUpload(null);
      setUploadError("This file type isn’t supported. Choose a PDF, DOCX, TXT, or MD file.");
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      setUpload(null);
      setUploadError("This file is larger than 10 MB. Choose a smaller file.");
      return;
    }
    setUpload({ name: file.name, size: file.size, progress: 0, file });
  }

  function onFileChange(event: ChangeEvent<HTMLInputElement>) {
    handleFile(event.target.files?.[0]);
    event.target.value = "";
  }

  function onDrop(event: DragEvent) {
    event.preventDefault();
    setDragging(false);
    handleFile(event.dataTransfer.files?.[0]);
  }

  async function uploadAndIndex(fileItem: FileItem, conversationId: string): Promise<string> {
    if (fileItem.documentId) return fileItem.documentId;
    if (!fileItem.file) throw new Error("Choose a document to upload.");
    const safeName = fileItem.name.replace(/[^a-zA-Z0-9._-]/g, "_");
    const storagePath = fileItem.storagePath || session.user.id + "/" + conversationId + "/" + crypto.randomUUID() + "-" + safeName;
    let next = { ...fileItem, storagePath };
    setUpload(next);
    if (!fileItem.storageUploaded) {
      const { error } = await supabase.storage
        .from("documents")
        .upload(storagePath, fileItem.file, { contentType: contentTypeFor(fileItem.file), upsert: true });
      if (error) throw new Error(error.message);
      next = { ...next, progress: 45, storageUploaded: true };
      setUpload(next);
    }
    const document = await callApi<DocumentInfo>("/api/documents/ingest", session, {
      conversation_id: conversationId,
      storage_path: storagePath,
      file_name: fileItem.name,
      content_type: contentTypeFor(fileItem.file),
      size_bytes: fileItem.size,
    });
    setUpload({ ...next, progress: 100, documentId: document.id });
    setConversations((items) => items.map((item) => item.id === conversationId ? { ...item, document } : item));
    return document.id;
  }

  async function sendMessage(event?: FormEvent) {
    event?.preventDefault();
    if (!activeId || waiting || (!input.trim() && !upload)) return;
    const conversationId = activeId;
    const question = input.trim() || "Please summarize this document.";
    setWaiting(true);
    setReplyError("");
    setUploadError("");
    try {
      const documentId = upload
        ? await uploadAndIndex(upload, conversationId)
        : active?.document?.id;
      if (!documentId) throw new Error("Upload a document before asking a question.");
      await callApi<{ user_message: Record<string, unknown>; assistant_message: Record<string, unknown> }>(
        "/api/conversations/" + conversationId + "/messages",
        session,
        { text: question, document_id: documentId },
      );
      setInput("");
      setUpload(null);
      const details = await readConversation(session.user.id, conversationId);
      setConversations((items) => items.map((item) => item.id === conversationId
        ? {
            ...item,
            title: item.title === "New conversation" ? question.slice(0, 60) : item.title,
            ...details,
          }
        : item));
    } catch (error) {
      setReplyError(error instanceof Error ? error.message : "The reply couldn’t be completed. Try again.");
    } finally {
      setWaiting(false);
    }
  }

  function onInputKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void sendMessage();
    }
  }

  async function saveRename(event: FormEvent) {
    event.preventDefault();
    if (!renameId || !renameValue.trim()) return;
    const { error } = await supabase
      .from("conversations")
      .update({ title: renameValue.trim() })
      .eq("id", renameId)
      .eq("user_id", session.user.id);
    if (error) {
      setListError(error.message);
      return;
    }
    setConversations((items) => items.map((item) => item.id === renameId ? { ...item, title: renameValue.trim() } : item));
    setRenameId(null);
  }

  async function confirmDelete() {
    if (!deleteId) return;
    const targetId = deleteId;
    const { data: documents, error: documentsError } = await supabase
      .from("documents")
      .select("storage_path")
      .eq("conversation_id", targetId)
      .eq("user_id", session.user.id);
    if (documentsError) {
      setListError(documentsError.message);
      return;
    }
    const paths = (documents || []).map((item) => item.storage_path).filter(Boolean);
    if (paths.length) {
      const { error: storageError } = await supabase.storage.from("documents").remove(paths);
      if (storageError) {
        setListError(storageError.message);
        return;
      }
    }
    const { error } = await supabase
      .from("conversations")
      .delete()
      .eq("id", targetId)
      .eq("user_id", session.user.id);
    if (error) {
      setListError(error.message);
      return;
    }
    const remaining = conversations.filter((item) => item.id !== targetId);
    setConversations(remaining);
    setDeleteId(null);
    if (activeId === targetId) {
      if (remaining.length) setActiveId(remaining[0].id);
      else {
        setActiveId(null);
        await newChat();
      }
    }
  }

  const sidebar = (
    <aside className={"sidebar " + (drawerOpen ? "sidebar-open" : "")} aria-label="Conversation history">
      <div className="sidebar-top">
        <div className="brand">Document chat</div>
        <button className="mobile-close icon-button" onClick={() => setDrawerOpen(false)} aria-label="Close conversations"><Icon name="close" /></button>
      </div>
      <button className="new-chat" onClick={() => void newChat()} disabled={waiting}><Icon name="plus" size={17} />New chat</button>
      <nav className="history">
        {(["Today", "Yesterday", "Earlier"] as const).map((group) => {
          const items = conversations.filter((conversation) => conversation.group === group);
          if (!items.length) return null;
          return (
            <section className="history-group" key={group}>
              <h2>{group}</h2>
              {items.map((conversation) => (
                <div className={"history-row " + (activeId === conversation.id ? "active" : "")} key={conversation.id}>
                  <button className="history-title" onClick={() => selectConversation(conversation.id)}>{conversation.title}</button>
                  <button className="row-menu-button" onClick={() => setMenuId(menuId === conversation.id ? null : conversation.id)} aria-label={"Actions for " + conversation.title} aria-expanded={menuId === conversation.id}><Icon name="menu" /></button>
                  {menuId === conversation.id && (
                    <div className="row-menu" role="menu">
                      <button role="menuitem" onClick={() => { setRenameId(conversation.id); setRenameValue(conversation.title); setMenuId(null); }}>Rename</button>
                      <button className="danger" role="menuitem" onClick={() => { setDeleteId(conversation.id); setMenuId(null); }}>Delete</button>
                    </div>
                  )}
                </div>
              ))}
            </section>
          );
        })}
      </nav>
      <button className="signout-button" onClick={() => void supabase.auth.signOut()}>Sign out</button>
    </aside>
  );

  const canSend = Boolean(input.trim() || upload) && !waiting && Boolean(upload || active?.document?.status === "ready");

  return (
    <div className="app-shell" onDragEnter={(event) => { event.preventDefault(); setDragging(true); }}>
      {sidebar}
      {drawerOpen && <button className="drawer-backdrop" aria-label="Close conversations" onClick={() => setDrawerOpen(false)} />}
      <main className="main">
        <header className="mobile-header">
          <button className="icon-button" onClick={() => setDrawerOpen(true)} aria-label="Open conversations"><Icon name="panel" /></button>
          <span>{active?.title || "Document chat"}</span>
        </header>

        <div className="conversation" aria-live="polite">
          {listError && <div className="inline-error list-error" role="alert">{listError}</div>}
          {active?.document && (
            <div className={"document-status status-" + active.document.status}>
              <Icon name="file" size={17} />
              <span>{active.document.file_name}</span>
              <small>{active.document.status === "ready" ? "Ready" : active.document.status === "failed" ? "Could not process" : "Processing"}</small>
            </div>
          )}
          {active?.messages.length ? (
            <div className="messages">
              {active.messages.map((message) => (
                <article className={"message " + message.role} key={message.id}>
                  {message.file && (
                    <div className="sent-file"><Icon name="file" size={17} /><span>{message.file.name}</span><small>{formatSize(message.file.size)}</small></div>
                  )}
                  <div className="message-text">{message.text}</div>
                  {message.role === "bot" && message.citations.length > 0 && (
                    <div className="message-sources">
                      Sources: {Array.from(new Set(message.citations.map((item) => item.page_number ? "p. " + item.page_number : item.file_name))).join(", ")}
                    </div>
                  )}
                </article>
              ))}
              {waiting && <div className="waiting" role="status"><span /><span /><span /><em>{upload ? "Reading the document" : "Preparing an answer"}</em></div>}
              {replyError && <div className="inline-error" role="alert">{replyError}<button onClick={() => { setReplyError(""); void sendMessage(); }}>Retry</button></div>}
              <div ref={endRef} />
            </div>
          ) : (
            <div className="empty-state">
              {active?.document?.status === "ready"
                ? "Your document is ready. Ask a question to get started."
                : active?.document?.status === "failed"
                  ? active.document.error_message || "This document could not be processed. Try another file."
                  : "Upload a PDF, DOCX, TXT, or Markdown document to start a conversation."}
            </div>
          )}
        </div>

        <div className="composer-wrap">
          <form className="composer" onSubmit={sendMessage}>
            {upload && (
              <div className="file-chip">
                <div className="file-icon"><Icon name="file" size={17} /></div>
                <div className="file-details">
                  <strong>{upload.name}</strong>
                  <span>{formatSize(upload.size)} · {upload.progress === 0 ? "Ready to upload" : upload.progress < 100 ? "Uploading and indexing" : "Indexed"}</span>
                  {upload.progress > 0 && upload.progress < 100 && <div className="progress"><i style={{ width: upload.progress + "%" }} /></div>}
                </div>
                <button type="button" onClick={() => setUpload(null)} aria-label={"Remove " + upload.name}><Icon name="close" size={16} /></button>
              </div>
            )}
            {uploadError && <div className="upload-error" role="alert">{uploadError}</div>}
            <textarea value={input} onChange={(event) => setInput(event.target.value)} onKeyDown={onInputKeyDown} placeholder={active?.document?.status === "ready" ? "Ask about your document" : "Upload a document to begin"} rows={1} aria-label="Message" />
            <div className="composer-actions">
              <button type="button" className="attach-button" onClick={() => fileInput.current?.click()} aria-label="Attach a document"><Icon name="paperclip" /></button>
              <input ref={fileInput} type="file" accept=".pdf,.docx,.txt,.md" onChange={onFileChange} hidden />
              <span className="input-hint">PDF, DOCX, TXT, or MD · 10 MB max</span>
              <button className="send-button" type="submit" disabled={!canSend}><span>Send</span><Icon name="arrow" size={17} /></button>
            </div>
          </form>
        </div>

        {dragging && (
          <div className="drop-zone" onDragOver={(event) => event.preventDefault()} onDragLeave={(event) => { if (event.currentTarget === event.target) setDragging(false); }} onDrop={onDrop}>
            <div><Icon name="paperclip" size={22} /><strong>Drop your document here</strong><span>PDF, DOCX, TXT, or MD up to 10 MB</span></div>
          </div>
        )}
      </main>

      {renameId && (
        <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setRenameId(null); }}>
          <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="rename-title">
            <h2 id="rename-title">Rename conversation</h2>
            <form onSubmit={saveRename}>
              <label htmlFor="rename">Name</label>
              <input id="rename" autoFocus value={renameValue} onChange={(event) => setRenameValue(event.target.value)} />
              <div className="dialog-actions"><button type="button" className="secondary" onClick={() => setRenameId(null)}>Cancel</button><button className="primary">Save</button></div>
            </form>
          </div>
        </div>
      )}

      {deleteId && (
        <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setDeleteId(null); }}>
          <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="delete-title" aria-describedby="delete-copy">
            <h2 id="delete-title">Delete conversation?</h2>
            <p id="delete-copy">This will permanently remove the conversation and its uploaded documents.</p>
            <div className="dialog-actions"><button className="secondary" onClick={() => setDeleteId(null)}>Cancel</button><button className="delete-button" onClick={() => void confirmDelete()}>Delete</button></div>
          </div>
        </div>
      )}
    </div>
  );
}
