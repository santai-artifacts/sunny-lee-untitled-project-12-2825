import Database from "bun:sqlite";
import Anthropic from "@anthropic-ai/sdk";

const publicDir = `${import.meta.dir}/public`;

// --- Database ---------------------------------------------------------------
import { mkdirSync } from "fs";
const dbPath = process.env.DATABASE_URL || `${import.meta.dir}/data/app.db`;
try {
  mkdirSync(dbPath.substring(0, dbPath.lastIndexOf("/")), { recursive: true });
} catch {}
const db = new Database(dbPath);
db.exec(`
  CREATE TABLE IF NOT EXISTS conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL DEFAULT 'New chat',
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id)
  );
`);

// --- AI ---------------------------------------------------------------------
const SYSTEM_PROMPT =
  "You are a warm, sharp, and concise assistant. Answer clearly, use markdown when it helps, and keep a friendly tone.";

// Prefer the author's own Anthropic key when set; otherwise use the platform broker.
const useOwnKey = Boolean(process.env.ANTHROPIC_API_KEY);

const MODEL = useOwnKey
  ? "claude-sonnet-4-6" // real Anthropic model id (your account, your billing)
  : "anthropic-claude-bedrock4.5-haiku"; // platform broker model id

const ai = new Anthropic(
  useOwnKey
    ? { apiKey: process.env.ANTHROPIC_API_KEY }
    : {
        baseURL: process.env.SANTAI_AI_BASE_URL,
        apiKey: process.env.SANTAI_AI_TOKEN || "placeholder",
      }
);

const aiEnabled =
  useOwnKey || Boolean(process.env.SANTAI_AI_TOKEN && process.env.SANTAI_AI_BASE_URL);

// --- Helpers ----------------------------------------------------------------
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

function createConversation(title = "New chat") {
  return db
    .query("INSERT INTO conversations (title, created_at) VALUES (?, ?) RETURNING *")
    .get(title, Date.now()) as any;
}

function addMessage(conversationId: number, role: string, content: string) {
  return db
    .query(
      "INSERT INTO messages (conversation_id, role, content, created_at) VALUES (?, ?, ?, ?) RETURNING *"
    )
    .get(conversationId, role, content, Date.now()) as any;
}

// --- Routes -----------------------------------------------------------------
async function handleApi(req: Request, pathname: string): Promise<Response> {
  // List conversations
  if (pathname === "/api/conversations" && req.method === "GET") {
    const rows = db
      .query("SELECT * FROM conversations ORDER BY created_at DESC")
      .all();
    return json(rows);
  }

  // Create conversation
  if (pathname === "/api/conversations" && req.method === "POST") {
    return json(createConversation());
  }

  // Get one conversation's messages
  const msgMatch = pathname.match(/^\/api\/conversations\/(\d+)\/messages$/);
  if (msgMatch && req.method === "GET") {
    const id = Number(msgMatch[1]);
    const rows = db
      .query("SELECT * FROM messages WHERE conversation_id = ? ORDER BY id ASC")
      .all(id);
    return json(rows);
  }

  // Delete conversation
  const delMatch = pathname.match(/^\/api\/conversations\/(\d+)$/);
  if (delMatch && req.method === "DELETE") {
    const id = Number(delMatch[1]);
    db.query("DELETE FROM messages WHERE conversation_id = ?").run(id);
    db.query("DELETE FROM conversations WHERE id = ?").run(id);
    return json({ ok: true });
  }

  // Chat: send a message, get assistant reply
  if (pathname === "/api/chat" && req.method === "POST") {
    const body = (await req.json()) as {
      conversationId?: number;
      message?: string;
    };
    const message = (body.message || "").trim();
    if (!message) return json({ error: "Empty message" }, 400);

    let conversationId = body.conversationId;
    let conversation: any;
    if (!conversationId) {
      conversation = createConversation(message.slice(0, 50));
      conversationId = conversation.id;
    }

    addMessage(conversationId!, "user", message);

    // Update title if this is the first user message
    const count = db
      .query("SELECT COUNT(*) as c FROM messages WHERE conversation_id = ? AND role = 'user'")
      .get(conversationId!) as any;
    if (count.c === 1) {
      db.query("UPDATE conversations SET title = ? WHERE id = ?").run(
        message.slice(0, 50),
        conversationId!
      );
    }

    if (!aiEnabled) {
      const fallback =
        "AI isn't configured in this environment. Once deployed (or in the preview with the AI broker available), I'll respond for real.";
      const saved = addMessage(conversationId!, "assistant", fallback);
      return json({ conversationId, message: saved });
    }

    // Build history for the model
    const history = db
      .query("SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY id ASC")
      .all(conversationId!) as { role: string; content: string }[];

    try {
      const resp = await ai.messages.create({
        model: MODEL,
        max_tokens: 2048,
        system: SYSTEM_PROMPT,
        messages: history.map((m) => ({
          role: m.role === "assistant" ? "assistant" : "user",
          content: m.content,
        })),
      });
      const text =
        resp.content.map((b: any) => (b.type === "text" ? b.text : "")).join("").trim() ||
        "(no response)";
      const saved = addMessage(conversationId!, "assistant", text);
      return json({ conversationId, message: saved });
    } catch (err: any) {
      const errText = `Sorry — I hit an error reaching the model: ${err?.message || "unknown error"}`;
      const saved = addMessage(conversationId!, "assistant", errText);
      return json({ conversationId, message: saved }, 200);
    }
  }

  return json({ error: "Not found" }, 404);
}

// --- Server -----------------------------------------------------------------
export default {
  port: process.env.PORT || 3000,
  async fetch(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);

    if (pathname.startsWith("/api/")) {
      return handleApi(req, pathname);
    }

    // Static files
    const filePath = `${publicDir}${pathname === "/" ? "/index.html" : pathname}`;
    const file = Bun.file(filePath);
    if (await file.exists()) {
      return new Response(file);
    }
    // SPA fallback
    return new Response(Bun.file(`${publicDir}/index.html`));
  },
};
