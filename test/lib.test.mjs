process.env.CTX_KEEPER_LANG = "en";
const { test } = await import("node:test"); import assert from "node:assert/strict";
const { measure, recommend, buildHandoff, relaunchArgs, resumePrompt, shq } = await import("../src/lib.mjs");
const J = (o) => JSON.stringify(o);
const cl = (type, text) => J({ type, message: { content: [{ type: "text", text }] } });
const long = "あ".repeat(500);

test("claude: 圧縮の目印で数え直し、画像(base64)は数えない", () => {
  const lines = [cl("user", long), J({ type: "system", subtype: "compact_boundary" }), cl("assistant", long),
    J({ type: "user", message: { content: [{ type: "image", source: { data: "A".repeat(1_000_000) } }] } })];
  const m = measure("claude", lines);
  assert.equal(m.compactions, 1); assert.equal(m.since, 500); assert.equal(m.chars, 1000);
});
test("housho: 空返答の連続を数える", () => {
  const lines = [J({ role: "user", content: long }), J({ role: "assistant", content: "ok ok ok ok ok ok" }), J({ role: "assistant", content: "" }), J({ role: "assistant", content: "" }), J({ role: "assistant", content: " " })];
  const m = measure("housho", lines);
  assert.equal(m.trailing_empty, 3); assert.equal(recommend("housho", m).level, "rotate");
});
test("agy: user/assistant だけを『やりとり』に数える", () => {
  const m = measure("agy", [J({ kind: "user", text: long }), J({ kind: "tool_result", text: "x".repeat(100) }), J({ kind: "assistant", text: long })]);
  assert.equal(m.recent.length, 2); assert.equal(m.chars, 1100);
});
test("勧めの段階: ok → warn → compact(claude) / rotate", () => {
  assert.equal(recommend("claude", { since: 1000, chars: 1000, compactions: 0, assistant: 0, empty: 0, trailing_empty: 0 }).level, "ok");
  assert.equal(recommend("claude", { since: 310_000, chars: 1, compactions: 0, assistant: 0, empty: 0, trailing_empty: 0 }).level, "warn");
  assert.equal(recommend("claude", { since: 460_000, chars: 1, compactions: 1, assistant: 0, empty: 0, trailing_empty: 0 }).level, "compact");
  assert.equal(recommend("claude", { since: 310_000, chars: 1, compactions: 5, assistant: 0, empty: 0, trailing_empty: 0 }).level, "rotate");
  assert.equal(recommend("agy", { chars: 460_000, since: 0, compactions: 0, assistant: 0, empty: 0, trailing_empty: 0 }).level, "rotate");
});
test("引き継ぎメモ: 覚え書きと直近のやりとりと再開の手順を含む", () => {
  const m = measure("claude", [cl("user", "承認待ちの件をお願いします。" + long), cl("assistant", "対応します。" + long)]);
  const t = buildHandoff({ name: "x", id: "a", kind: "claude", cwd: "/w", measured: m, notes: "- 約束: 毎朝9時に報告", at: "t" });
  for (const s of ["約束: 毎朝9時に報告", "承認待ちの件", "ctx-keeper recover"]) assert.ok(t.includes(s), s);
});
test("再起動の引数: 会話の指定(-r など)を外し、引用は安全", () => {
  assert.deepEqual(relaunchArgs(["--dangerously-skip-permissions", "-r", "abc", "--model", "m", "-c"]), ["--dangerously-skip-permissions", "--model", "m"]);
  assert.deepEqual(relaunchArgs(["--dangerously-skip-permissions", "-i", "最初にオンボーディング", "--model", "m"]), ["--dangerously-skip-permissions", "--model", "m"]);
  assert.deepEqual(relaunchArgs(["--model", "deepseek", "--dangerously-skip-permissions", "【役割と仕事】長い最初の発言"]), ["--model", "deepseek", "--dangerously-skip-permissions"]);
  assert.equal(shq("it's"), `'it'\\''s'`);
  assert.ok(resumePrompt("/p.md").includes("ctx-keeper recover"));
});
test("messages follow CTX_KEEPER_LANG (English here; Japanese via a fresh import)", async () => {
  assert.match(recommend("housho", { trailing_empty: 3, assistant: 0, empty: 0, chars: 0, since: 0, compactions: 0 }).why, /empty replies/);
  const ja = await import("../src/i18n.mjs?ja"); assert.equal(ja.lang, "en");   // the env var was fixed at first import
});
