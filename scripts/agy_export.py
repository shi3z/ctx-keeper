#!/usr/bin/env python3
"""antigravity-cli(agy)の会話 DB(~/.gemini/antigravity-cli/conversations/<id>.db)を、読める JSONL にして標準出力へ流す。
形式の解読は https://github.com/shi3z/agent_logviewer (claudelog/antigravity.py) による: steps.step_payload は protobuf(.proto は非公開)で、
  step_type 14=ユーザー(f19.f2) / 15=モデル(f20: f3=思考, f1/f8=本文, f7=ツール呼び出し[id,名前,引数]) / 132=ツール結果(f5.f4=id,名前 / f140.f2.f1=出力) / 101=システム(f114)
各行: {"idx","ts","kind":"user|thinking|assistant|tool_call|tool_result|system","tool","id","text"}。読み取り専用で開く(アクセストークンなどの他のファイルは読まない)。
使い方: agy_export.py <conversation.db>   /  --title <id>  (conversation_summaries.db からタイトルと作業フォルダ)
"""
import datetime, json, os, sqlite3, sys

def varint(b, i):
    shift = val = 0
    while i < len(b):
        x = b[i]; i += 1; val |= (x & 0x7F) << shift
        if not x & 0x80: return val, i
        shift += 7
    return val, i

def fields(b):
    i, out = 0, []
    while i < len(b):
        k, i = varint(b, i); fn, wt = k >> 3, k & 7
        if wt == 0: v, i = varint(b, i)
        elif wt == 2: n, i = varint(b, i); v = b[i:i + n]; i += n
        elif wt == 1: v = b[i:i + 8]; i += 8
        elif wt == 5: v = b[i:i + 4]; i += 4
        else: break
        out.append((fn, wt, v))
    return out

def ts_of(p):
    for fn, wt, v in fields(p):
        if fn == 5 and wt == 2:
            for sf, sw, sv in fields(v):
                if sf == 1 and sw == 2:
                    secs = nanos = 0
                    for tf, tw, tv in fields(sv):
                        if tf == 1: secs = tv
                        elif tf == 2: nanos = tv
                    return datetime.datetime.fromtimestamp(secs + nanos / 1e9, tz=datetime.timezone.utc).isoformat()
    return ""

def dec(v): return v.decode("utf-8", "replace") if isinstance(v, (bytes, bytearray)) else ""

def export(path):
    con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    names = {}
    for idx, st, p in con.execute("SELECT idx, step_type, step_payload FROM steps ORDER BY idx"):
        if not p: continue
        ts, f = ts_of(p), fields(p)
        def emit(kind, text, tool="", cid=""):
            print(json.dumps({"idx": idx, "ts": ts, "kind": kind, "tool": tool, "id": cid, "text": text}, ensure_ascii=False))
        if st == 14:
            text = ""
            for fn, wt, v in f:
                if fn == 19 and wt == 2:
                    for sf, sw, sv in fields(v):
                        if sf == 2 and sw == 2: text = dec(sv); break
                        if sf == 3 and sw == 2:
                            for s2, w2, v2 in fields(sv):
                                if s2 == 1 and w2 == 2: text = dec(v2); break
                if text: break
            if text.strip(): emit("user", text)
        elif st == 15:
            for fn, wt, v in f:
                if fn != 20 or wt != 2: continue
                sub = fields(v)
                for sf, sw, sv in sub:
                    if sf == 3 and sw == 2 and dec(sv).strip(): emit("thinking", dec(sv))
                for sf, sw, sv in sub:
                    if sf == 7 and sw == 2:
                        cid = name = args = ""
                        for tf, tw, tv in fields(sv):
                            if tf == 1: cid = dec(tv)
                            elif tf == 2: name = dec(tv)
                            elif tf == 3: args = dec(tv)
                        names[cid] = name; emit("tool_call", args, name or "?", cid)
                for sf, sw, sv in sub:
                    if sf in (1, 8) and sw == 2 and dec(sv).strip(): emit("assistant", dec(sv)); break
        elif st == 132:
            cid = name = text = ""
            for fn, wt, v in f:
                if fn == 5 and wt == 2:
                    for sf, sw, sv in fields(v):
                        if sf == 4 and sw == 2:
                            for tf, tw, tv in fields(sv):
                                if tf == 1: cid = dec(tv)
                                elif tf == 2: name = dec(tv)
                elif fn == 140 and wt == 2:
                    for sf, sw, sv in fields(v):
                        if sf == 2 and sw == 2:
                            for rf, rw, rv in fields(sv):
                                if rf == 1 and rw == 2: text = dec(rv)
            emit("tool_result", text, name or names.get(cid, ""), cid)
        elif st == 101:
            for fn, wt, v in f:
                if fn == 114 and wt == 2 and dec(v).strip(): emit("system", dec(v))

def title(cid, root=os.path.expanduser("~/.gemini/antigravity-cli/conversation_summaries.db")):
    con = sqlite3.connect(f"file:{root}?mode=ro", uri=True)
    r = con.execute("SELECT title, workspace_uris FROM conversation_summaries WHERE conversation_id = ?", (cid,)).fetchone()
    print(json.dumps({"title": r[0] if r else "", "workspace_uris": json.loads(r[1]) if r and r[1] else []}, ensure_ascii=False))

def listing(root=os.path.expanduser("~/.gemini/antigravity-cli/conversation_summaries.db")):
    con = sqlite3.connect(f"file:{root}?mode=ro", uri=True); out = {}
    for cid, w in con.execute("SELECT conversation_id, workspace_uris FROM conversation_summaries"):
        try: u = json.loads(w or "[]"); out[cid] = u[0][len("file://"):] if u and u[0].startswith("file://") else ""
        except Exception: out[cid] = ""
    print(json.dumps(out))

if __name__ == "__main__":
    if len(sys.argv) == 2 and sys.argv[1] == "--list": listing()
    elif len(sys.argv) == 3 and sys.argv[1] == "--title": title(sys.argv[2])
    elif len(sys.argv) == 2: export(sys.argv[1])
    else: sys.exit(__doc__)
