#!/usr/bin/env node
// ctx-keeper: one tool to measure, note, recover, compact and rotate the conversation of AI coding agents
// (housho-code, Claude Code, agy / Antigravity) running in tmux panes -- the same way for all of them.
//   ctx-keeper status [--json]           every running agent: conversation size + advice (ok / warn / compact / rotate)
//   ctx-keeper note "text"               append one line to my own notes (survives rotation)
//   ctx-keeper recover                   run after a restart/rotation/compaction: prints notes, handoff memo, role docs, recent activity
//   ctx-keeper handoff <target>          write a handoff memo only
//   ctx-keeper compact <target>          Claude Code only: send /compact
//   ctx-keeper rotate <target> [--dry]   write a memo and restart in a NEW conversation (refuses if active in the last 3 min; never force-kills)
// <target> = tmux session name, pane id (%12) or agent id.
import fs from "node:fs"; import path from "node:path"; import os from "node:os"; import { execFileSync } from "node:child_process"; import { fileURLToPath } from "node:url";
import { measure, recommend, buildHandoff, resumePrompt, relaunchArgs, shq } from "./lib.mjs";
import { t, cols } from "./i18n.mjs";

const HOME = os.homedir(), HERE = path.dirname(fileURLToPath(import.meta.url)), E = process.env;
const BASE = E.CTX_KEEPER_HOME || path.join(HOME, ".ctx-keeper"), HD = path.join(BASE, "handoff"), LOG = path.join(BASE, "ctx-keeper.log");
const TMUXENV = { ...E, ...(E.CTX_KEEPER_TMUX_TMPDIR ? { TMUX_TMPDIR: E.CTX_KEEPER_TMUX_TMPDIR } : {}) };
const HOUSHO_LAUNCH = E.CTX_KEEPER_HOUSHO_LAUNCH || "housho-code";           // e.g. a wrapper that adds --user-id
const sh = (c, a) => { try { return execFileSync(c, a, { encoding: "utf8", env: TMUXENV, stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; } };
const log = (s) => { try { fs.mkdirSync(BASE, { recursive: true, mode: 0o700 }); fs.appendFileSync(LOG, `${new Date().toISOString()} ${s}\n`); } catch { /* logging must never break the tool */ } };
const safe = (s) => String(s).replace(/[^\w.-]/g, "_");

/** Optional: CTX_KEEPER_IDS_CMD prints "<pane>\t<id>" lines, giving panes stable identities (e.g. a mail address). Default id = tmux session name. */
function idMap() {
  const m = new Map(); if (!E.CTX_KEEPER_IDS_CMD) return m;
  try { for (const l of execFileSync("/bin/sh", ["-c", E.CTX_KEEPER_IDS_CMD], { encoding: "utf8", env: TMUXENV, timeout: 20000 }).split("\n")) { const [p, id] = l.split("\t"); if (p && id) m.set(p.trim(), id.trim()); } } catch { /* fall back to tmux names */ }
  return m;
}

/** Agents running in tmux panes on this machine. */
export function agents() {
  const out = [], ids = idMap();
  for (const l of sh("tmux", ["list-panes", "-a", "-F", "#{pane_id} #{pane_pid} #{session_name}"]).split("\n").filter(Boolean)) {
    const [pane, pp, ...nm] = l.split(" ");
    for (const cp of [pp, ...sh("pgrep", ["-P", pp]).split("\n").filter(Boolean)]) {   // the pane process itself, or its children
      let args, cwd; try { args = fs.readFileSync(`/proc/${cp}/cmdline`, "utf8").split("\0").filter((x, i, a) => i < a.length - 1 || x); cwd = fs.readlinkSync(`/proc/${cp}/cwd`); } catch { continue; }
      const kind = args.some((x) => /housho_code\.py$|housho-code$/.test(x)) ? "housho" : /(^|\/)agy$/.test(args[0]) ? "agy" : /(^|\/)claude$/.test(args[0]) ? "claude" : null; if (!kind) continue;
      const name = nm.join(" "), id = ids.get(pane) ?? `${name}-p${pane.slice(1)}`;
      out.push({ id, name, pane, pid: +cp, kind, cwd, args });
    }
  }
  return out;
}

/** Read only the last 48 MB of a huge JSONL (compaction counts are then "within this window"). */
const TAIL = 48 * 1024 * 1024;
function tailLines(file) {
  const st = fs.statSync(file), n = Math.min(st.size, TAIL), b = Buffer.alloc(n), fd = fs.openSync(file, "r");
  try { fs.readSync(fd, b, 0, n, st.size - n); } finally { fs.closeSync(fd); }
  const ls = b.toString("utf8").split("\n"); if (st.size > n) ls.shift();   // drop the cut first line
  return ls.filter(Boolean);
}

/** The conversation an agent is in: file, mtime, id, and a function returning its JSONL lines. */
function sessionOf(a) {
  if (a.kind === "housho") {
    const hd = path.join(E.HOUSHO_SESSIONS || path.join(HOME, ".housho", "sessions")), ri = a.args.findIndex((y) => y === "-r" || y === "--resume"), sid = ri >= 0 ? a.args[ri + 1] ?? "" : "";
    if (!fs.existsSync(hd)) return null;
    let best = null;
    for (const x of fs.readdirSync(hd).filter((y) => y.endsWith(".jsonl") && y !== "parent.jsonl")) {
      const fp = path.join(hd, x); let meta; try { const fd = fs.openSync(fp, "r"), b = Buffer.alloc(4096); fs.readSync(fd, b, 0, 4096, 0); fs.closeSync(fd); meta = JSON.parse(b.toString("utf8").split("\n")[0]).meta; } catch { continue; }
      if (sid) { if (!x.startsWith(sid)) continue; }   // -r names the conversation: use it whatever the cwd
      else if (!meta || meta.cwd !== a.cwd || a.cwd === HOME) continue;
      const mt = fs.statSync(fp).mtimeMs; if (!best || mt > best.mtime) best = { file: fp, mtime: mt, id: x.slice(0, 8) };
    }
    return best && { ...best, lines: () => tailLines(best.file) };
  }
  if (a.kind === "claude") {
    const dir = path.join(HOME, ".claude", "projects", a.cwd.replace(/[\/_.]/g, "-")); if (!fs.existsSync(dir)) return null;
    // ~/.claude/sessions/<pid>.json names the conversation this process uses (so several agents in one folder are not confused)
    try { const sid = JSON.parse(fs.readFileSync(path.join(HOME, ".claude", "sessions", `${a.pid}.json`), "utf8")).sessionId, fp = path.join(dir, sid + ".jsonl"); if (sid && fs.existsSync(fp)) { const st = fs.statSync(fp); return { file: fp, mtime: st.mtimeMs, id: sid.slice(0, 8), lines: () => tailLines(fp) }; } } catch { /* fall back to the newest file */ }
    let best = null; for (const x of fs.readdirSync(dir).filter((y) => y.endsWith(".jsonl"))) { const mt = fs.statSync(path.join(dir, x)).mtimeMs; if (!best || mt > best.mtime) best = { file: path.join(dir, x), mtime: mt, id: x.slice(0, 8) }; }
    return best && { ...best, lines: () => tailLines(best.file) };
  }
  // agy: the newest conversation whose workspace equals the cwd (not identifiable when the cwd is $HOME)
  if (a.cwd === HOME) return null;
  const exporter = path.join(HERE, "..", "scripts", "agy_export.py"); let map = {};
  try { map = JSON.parse(execFileSync("python3", [exporter, "--list"], { encoding: "utf8" })); } catch { return null; }
  const cd = path.join(HOME, ".gemini", "antigravity-cli", "conversations"); let best = null;
  for (const [id, ws] of Object.entries(map)) { if (ws.replace(/\/$/, "") !== a.cwd || !fs.existsSync(`${cd}/${id}.db`)) continue; const mt = fs.statSync(`${cd}/${id}.db`).mtimeMs; if (!best || mt > best.mtime) best = { file: `${cd}/${id}.db`, mtime: mt, id: id.slice(0, 8) }; }
  return best && { ...best, lines: () => execFileSync("python3", [exporter, best.file], { encoding: "utf8", maxBuffer: 1 << 29 }).split("\n").filter(Boolean) };
}

const conns = (pid) => sh("ss", ["-tnp"]).split("\n").filter((l) => l.includes(`pid=${pid},`)).length;
const pick = (list, q) => list.find((a) => a.name === q || a.pane === q || a.id === q || safe(a.id) === q || a.id.toLowerCase().startsWith(String(q).toLowerCase()));

function report(a) {
  const s = sessionOf(a); if (!s) return { ...a, args: undefined, session: null, level: "?", why: t("noSession") };
  const m = measure(a.kind, s.lines()), r = recommend(a.kind, m);
  return { name: a.name, id: a.id, pane: a.pane, kind: a.kind, cwd: a.cwd, session: s.id, idle_min: Math.round((Date.now() - s.mtime) / 60000), chars: m.chars, since: m.since, compactions: m.compactions, msgs: m.msgs, empty: m.empty, trailing_empty: m.trailing_empty, level: r.level, why: r.why, _m: m, _s: s };
}

function writeHandoff(a, rep) {
  fs.mkdirSync(HD, { recursive: true, mode: 0o700 });
  const nf = path.join(HD, `${safe(a.id)}.notes.md`), notes = fs.existsSync(nf) ? fs.readFileSync(nf, "utf8") : "";
  const ts = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12), p = path.join(HD, `${safe(a.id)}-${ts}.md`);
  fs.writeFileSync(p, buildHandoff({ name: a.name, id: a.id, kind: a.kind, cwd: a.cwd, measured: rep._m, notes, at: new Date().toISOString() }), { mode: 0o600 });
  return p;
}

/** Env vars that only the agent process has (model settings etc.): the difference from its parent shell. */
function carriedEnv(pid) {
  const rd = (p) => { try { return Object.fromEntries(fs.readFileSync(`/proc/${p}/environ`, "utf8").split("\0").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])); } catch { return {}; } };
  let ppid; try { ppid = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[1]; } catch { return {}; }
  const me = rd(pid), parent = rd(ppid), out = {};
  for (const [k, v] of Object.entries(me)) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && parent[k] !== v && !["_", "SHLVL", "OLDPWD", "PWD", "TMUX_PANE"].includes(k)) out[k] = v;
  return out;
}

/** Who am I? CTX_KEEPER_ID, else the id of my tmux pane. */
function myId() {
  if (E.CTX_KEEPER_ID) return E.CTX_KEEPER_ID;
  const me = E.TMUX_PANE && agents().find((a) => a.pane === E.TMUX_PANE);
  if (me) return me.id;
  return E.TMUX_PANE ? `${sh("tmux", ["display", "-p", "-t", E.TMUX_PANE, "#{session_name}"])}-p${E.TMUX_PANE.slice(1)}` : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
function die(m) { console.error("ctx-keeper: " + m); process.exit(1); }

const [cmd, ...rest] = process.argv.slice(2), flags = new Set(rest.filter((x) => x.startsWith("--"))), pos = rest.filter((x) => !x.startsWith("--"));
const main = {
  async status() {
    const rows = agents().map(report);
    if (flags.has("--json")) return console.log(JSON.stringify(rows.map(({ _m, _s, ...r }) => r)));
    const c = cols();
    console.table(rows.map(({ _m, _s, ...r }) => ({ [c.name]: r.name, [c.kind]: r.kind, [c.conv]: r.session, [c.kchars]: Math.round((r.kind === "claude" ? r.since : r.chars) / 1000), [c.comp]: r.compactions, [c.empty]: r.trailing_empty, [c.idle]: r.idle_min, [c.rec]: r.level, [c.why]: r.why })));
  },
  async note() {
    const text = pos.join(" ").trim(); if (!text) { console.error(t("noteUsage")); process.exit(2); }
    const id = myId(); if (!id) die(t("noId"));
    fs.mkdirSync(HD, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(HD, `${safe(id)}.notes.md`), `- (${new Date().toISOString().slice(0, 16)}Z) ${text.replace(/\n/g, " ")}\n`, { mode: 0o600 });
    console.log(t("noteOk"));
  },
  async handoff() { const a = pick(agents(), pos[0]); if (!a) die(t("noTarget", pos[0])); const r = report(a); if (!r._m) die(r.why); console.log(writeHandoff(a, r)); },
  async compact() {
    const a = pick(agents(), pos[0]); if (!a) die(t("noTarget", pos[0])); if (a.kind !== "claude") die(t("compactOnly"));
    const r = report(a); if (r.idle_min < 3 && !flags.has("--dry")) die(t("busy", r.idle_min));
    const msg = E.CTX_KEEPER_COMPACT_MESSAGE || "/compact Keep: the role, work in progress, decisions, promises and unanswered messages. Anything recoverable with `ctx-keeper recover` may be dropped.";
    if (flags.has("--dry")) return console.log("would send:", msg);
    sh("tmux", ["send-keys", "-t", a.pane, "-l", msg]); sh("tmux", ["send-keys", "-t", a.pane, "Enter"]); log(`compact ${a.id} ${a.kind} since=${r.since}`); console.log(t("compactSent"));
  },
  async rotate() {
    const a = pick(agents(), pos[0]); if (!a) die(t("noTarget", pos[0]));
    const r = report(a); if (!r._m) die(r.why);
    if (r.idle_min < 3 && !flags.has("--dry")) die(t("busy", r.idle_min));          // never interrupt a live conversation
    if (a.kind === "housho" && conns(a.pid) > 0 && !flags.has("--dry")) die(t("housoBusy"));
    const memo = writeHandoff(a, r), prompt = resumePrompt(memo), ts = Date.now();
    let argv;
    if (a.kind === "housho") {
      const i = a.args.findIndex((x) => /housho_code\.py$|housho-code$/.test(x)); let o = relaunchArgs(a.args.slice(i + 1));
      if (path.basename(HOUSHO_LAUNCH) !== "housho-code") { const o2 = []; for (let k = 0; k < o.length; k++) { if (o[k] === "--user-id") { k++; continue; } if (o[k] === "--require-user-id") continue; o2.push(o[k]); } o = o2; }   // a launcher wrapper re-adds them
      argv = [HOUSHO_LAUNCH, ...o, prompt];
    } else argv = [a.args[0], ...relaunchArgs(a.args.slice(1)), ...(a.kind === "agy" ? ["-i"] : []), prompt];
    const script = path.join(HD, `${safe(a.id)}-${ts}.sh`);
    // The script deletes itself first, so secrets carried in env vars are not left on disk.
    const exports = Object.entries(carriedEnv(a.pid)).map(([k, v]) => `export ${k}=${shq(v)}`).join("\n");
    fs.writeFileSync(script, `#!/bin/bash\nrm -f -- "$0"\n${exports}\ncd ${shq(a.cwd)} || exit 1\nexec ${argv.map(shq).join(" ")}\n`, { mode: 0o700 });
    if (flags.has("--dry")) { const L = fs.readFileSync(script, "utf8").split("\n"); fs.rmSync(script); return console.log(t("dry", a.name, a.kind, r.level, memo, L.filter((x) => x.startsWith("export ")).map((x) => x.split("=")[0].slice(7)).join(", "), L.at(-2).slice(0, 160))); }
    log(`rotate ${a.id} ${a.kind} ${r.session} level=${r.level} memo=${memo}`);
    if (a.kind === "housho") process.kill(a.pid, "SIGINT"); else { sh("tmux", ["send-keys", "-t", a.pane, "C-c"]); await sleep(700); sh("tmux", ["send-keys", "-t", a.pane, "C-c"]); }
    for (let i = 0; i < 40; i++) { if (!alive(a.pid)) break; await sleep(500); }
    if (alive(a.pid)) die(t("notExit", a.name, memo));   // no force kill
    await sleep(1000);
    sh("tmux", ["send-keys", "-t", a.pane, `bash ${shq(script)}`, "Enter"]);
    console.log(t("rotated", a.name, a.kind, memo, r.session));
  },
  async recover() {
    const opt = (n) => { const i = rest.indexOf(n); return i >= 0 ? (rest[i + 1] ?? "") : ""; };   // --query "text" / --memory-budget N: handed to the recover hook as CTX_KEEPER_QUERY / CTX_KEEPER_MEMORY_BUDGET (ctx-keeper itself does not interpret them)
    const id = myId(), me = agents().find((a) => a.id === id), out = [];
    out.push(t("recMe", id, me ? ` (${me.kind} / ${me.cwd})` : ""));
    const nf = path.join(HD, `${id ? safe(id) : "?"}.notes.md`);
    out.push("", t("recNotes"), fs.existsSync(nf) ? fs.readFileSync(nf, "utf8").slice(-4000) : t("recNoNotes"));
    const memos = fs.existsSync(HD) ? fs.readdirSync(HD).filter((x) => x.endsWith(".md") && !x.endsWith(".notes.md") && id && x.startsWith(safe(id) + "-")).sort() : [];
    if (memos.length) out.push("", t("recMemo", memos.at(-1)), fs.readFileSync(path.join(HD, memos.at(-1)), "utf8").slice(0, 6000));
    const cwd = me?.cwd ?? process.cwd();
    for (const f of (E.CTX_KEEPER_DOCS || "ROLE.md,CLAUDE.md,AGENTS.md,README.md").split(",")) { const p = path.join(cwd, f); if (fs.existsSync(p)) out.push("", t("recDoc", p), fs.readFileSync(p, "utf8").slice(0, f === "ROLE.md" ? 3000 : 800)); }
    // Extension point: anything a project wants shown after a reset (recent mail, tickets, ...). Its stdout is appended.
    if (E.CTX_KEEPER_RECOVER_HOOK) { try { out.push("", execFileSync("/bin/sh", ["-c", E.CTX_KEEPER_RECOVER_HOOK], { encoding: "utf8", env: { ...E, CTX_KEEPER_ID: id ?? "", CTX_KEEPER_QUERY: opt("--query"), CTX_KEEPER_MEMORY_BUDGET: opt("--memory-budget") }, timeout: 30000 }).trim()); } catch (e) { out.push("", `(recover hook failed: ${e.message.split("\n")[0]})`); } }
    console.log(out.join("\n"));
  },
};

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!main[cmd]) { console.error(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 11).join("\n")); process.exit(2); }
  await main[cmd]();
}
