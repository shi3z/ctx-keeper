// Pure functions behind ctx-keeper (kept separate so they are easy to test):
// measure a conversation, recommend an action, build a handoff memo, rebuild launch arguments.
import { t } from "./i18n.mjs";

/** Thresholds per agent kind, in characters (1 token is roughly 1-2 CJK chars or ~4 Latin chars). housho forgets by itself, so its bar is higher. */
export const LIMITS = {
  housho: { warn: 350_000, rotate: 600_000 },
  claude: { warn: 300_000, rotate: 450_000, maxCompactions: 4 },   // counted since the last compaction; quality decays when compactions stack up
  agy: { warn: 300_000, rotate: 450_000 },
};

const blocksText = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => b.text ?? (typeof b.content === "string" ? b.content : Array.isArray(b.content) ? b.content.map((x) => x.text ?? "").join("") : "")).join("") : "");

/** Extract size and role from one JSONL line. kind: housho | claude | agy */
export function lineInfo(kind, line) {
  let j; try { j = JSON.parse(line); } catch { return null; }
  if (!j || typeof j !== "object") return null;
  if (kind === "claude") {
    if (j.type === "system" && j.subtype === "compact_boundary") return { boundary: true };
    if (j.type !== "user" && j.type !== "assistant") return null;
    const c = j.message?.content, text = blocksText(c);
    // Images (base64) are not counted: only text and tool-call arguments.
    const tools = Array.isArray(c) ? c.reduce((n, b) => n + (b.type === "tool_use" ? JSON.stringify(b.input ?? "").length : 0), 0) : 0;
    return { chars: text.length + tools, role: j.type, text: j.isCompactSummary ? "" : text };
  }
  if (kind === "housho") {
    if (!j.role) return null;
    const t = typeof j.content === "string" ? j.content : JSON.stringify(j.content ?? "");
    return { chars: t.length, role: j.role, text: typeof j.content === "string" ? j.content : "", empty: j.role === "assistant" && t.trim().length <= 2 && !j.tool_calls?.length };
  }
  // agy_export.py output: {"kind":"user|thinking|assistant|tool_call|tool_result|system","text":...}
  const k = j.kind ?? j.type, tx = typeof j.text === "string" ? j.text : typeof j.content === "string" ? j.content : JSON.stringify(j.content ?? j.args ?? j.result ?? "");
  const role = k === "user" ? "user" : k === "assistant" ? "assistant" : "other";
  return { chars: tx.length, role, text: role === "other" ? "" : tx };
}

/** Measure a conversation from its lines. For Claude Code, `since` counts only what followed the last compaction. */
export function measure(kind, lines) {
  let chars = 0, since = 0, compactions = 0, msgs = 0, asst = 0, empty = 0, trailing = 0;
  const recent = [];
  for (const l of lines) {
    const i = lineInfo(kind, l); if (!i) continue;
    if (i.boundary) { since = 0; compactions++; continue; }
    chars += i.chars; since += i.chars; msgs++;
    if (i.role === "assistant") { asst++; if (i.empty) { empty++; trailing++; } else trailing = 0; }
    if (i.text && i.text.trim().length > 20 && (i.role === "user" || i.role === "assistant")) { recent.push({ role: i.role, text: i.text }); if (recent.length > 40) recent.shift(); }
  }
  return { chars, since, compactions, msgs, assistant: asst, empty, trailing_empty: trailing, recent };
}

/** Advice: ok / warn / compact (Claude Code only; /compact is enough) / rotate (restart fresh with a handoff memo) */
export function recommend(kind, m) {
  const L = LIMITS[kind] ?? LIMITS.claude, n = kind === "claude" ? m.since : m.chars;
  if (kind === "housho" && m.trailing_empty >= 3) return { level: "rotate", why: t("emptyTail", m.trailing_empty) };
  if (kind === "housho" && m.assistant >= 10 && m.empty / Math.min(m.assistant, 50) >= 0.15) return { level: "rotate", why: t("emptyMany") };
  if (kind === "claude" && m.compactions >= L.maxCompactions && n >= L.warn) return { level: "rotate", why: t("compactions", m.compactions) };
  if (n >= L.rotate) return { level: kind === "claude" && m.compactions < L.maxCompactions ? "compact" : "rotate", why: t("sizeRotate", Math.round(n / 1000), Math.round(L.rotate / 1000)) };
  if (n >= L.warn) return { level: "warn", why: t("sizeWarn", Math.round(n / 1000), Math.round(L.warn / 1000)) };
  return { level: "ok", why: "" };
}

const clip = (t, n) => { t = String(t).replace(/\s+/g, " ").trim(); return t.length <= n ? t : t.slice(0, n) + "…"; };

/** Handoff memo (Markdown): the agent's own notes plus an automatic excerpt of the last exchanges. */
export function buildHandoff({ name, id, kind, cwd, measured, notes, at }) {
  const keep = measured.recent.slice(-14);
  return [
    t("handoffTitle", name), t("handoffMeta", at, kind, cwd, id), t("handoffIntro"), "",
    t("handoffNotes"), notes?.trim() ? notes.trim() : t("none"), "",
    t("handoffTail"), ...keep.map((r) => `- [${r.role === "user" ? t("roleUser") : t("roleAsst")}] ${clip(r.text, 500)}`), "",
    t("handoffSteps"),
  ].join("\n") + "\n";
}

/** The first message of the fresh conversation (short; the detail comes from `ctx-keeper recover`). */
export const resumePrompt = (memoPath) => t("resume", memoPath);

/** Launch options that take a value (the next word is that value, not a first message). */
const VALUED = new Set(["--model", "--add-dir", "--effort", "--agent", "--mcp-config", "--permission-mode", "--settings", "--append-system-prompt", "--system-prompt", "--name", "-n", "--project", "--mode", "--log-file", "--hub-port", "--allowedTools", "--disallowedTools", "--output-format", "--input-format", "--user-id"]);
/** Strip conversation selectors (-r ...) and the original first message (-i value / trailing word) so the relaunch starts a NEW conversation. */
export function relaunchArgs(args) {
  const out = [], drop = new Set(["-r", "--resume", "--conversation", "--session-id", "-i", "--prompt-interactive", "-p", "--print", "--prompt"]), flag = new Set(["-c", "--continue"]);
  for (let i = 0; i < args.length; i++) {
    const x = args[i];
    if (drop.has(x)) { i++; continue; } if (flag.has(x)) continue;
    if (x.startsWith("-")) { out.push(x); if (VALUED.has(x) && i + 1 < args.length) out.push(args[++i]); continue; }
    // a word that is neither an option nor an option value = the original first message: dropped
  }
  return out;
}

/** Quote a string for the shell. */
export const shq = (s) => "'" + String(s).replace(/'/g, `'\\''`) + "'";
