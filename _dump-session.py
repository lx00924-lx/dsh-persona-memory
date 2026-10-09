"""解压 DSH 的 session 文件，看真实的事件序列。

目的：搞清为什么写回时拿不到角色（assistant）的消息。
Node 的 zstd 只解第一帧（文件是多帧的），Python 3.14 的 compression.zstd 可以。
"""
import json
import os
import sys
from pathlib import Path

try:
    from compression import zstd
except ImportError:
    import zstandard as zstd  # 回落

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

root = Path(os.environ["USERPROFILE"]) / ".dsh" / "sessions" / "--F-ai-flutter-123--"
cands = []
for d in root.iterdir():
    if not d.is_dir():
        continue
    f = d / "session.v3.jsonl.zstd"
    if f.exists():
        cands.append((f.stat().st_mtime, d.name, f))
cands.sort(reverse=True)

print(f"找到 {len(cands)} 个 session，按时间倒序前 5 个：")
for mt, name, f in cands[:5]:
    import datetime
    t = datetime.datetime.fromtimestamp(mt).strftime("%H:%M:%S")
    print(f"  {t}  {f.stat().st_size:>10,}B  {name}")
print()

# 取最新的那个（用户刚测试的）
target = cands[0]
print(f"════ 解析最新的：{target[1]} ════")
raw = target[2].read_bytes()
print(f"  压缩 {len(raw):,} 字节")

try:
    # 多帧解压
    text = zstd.decompress(raw).decode("utf-8", errors="replace")
except Exception as e:
    print(f"  一次性解压失败（{e}），改用流式")
    dctx = zstd.ZstdDecompressor()
    text = dctx.decompressobj().decompress(raw).decode("utf-8", errors="replace")

print(f"  解压 {len(text):,} 字符")

lines = [l for l in text.split("\n") if l.strip()]
print(f"  事件 {len(lines)} 条\n")

events = []
for line in lines:
    try:
        events.append(json.loads(line))
    except Exception:
        pass

# 只看最后两轮
INTERESTING = {"turn/start", "turn/end", "step/start", "step/end",
               "user/message", "assistant/message", "tool/result"}
tail = events[-400:]
# 从最后一个 turn/start 往前找一轮
last_turn_start = None
for i in range(len(tail) - 1, -1, -1):
    if tail[i].get("type") == "turn/start":
        last_turn_start = i
        break
seg = tail[last_turn_start:] if last_turn_start is not None else tail[-60:]

print(f"════ 最后一个 turn 的事件（{len(seg)} 条） ════")
for ev in seg:
    t = ev.get("type", "?")
    if t not in INTERESTING:
        continue
    seq = ev.get("seq", "?")
    d = ev.get("data", {}) or {}
    extra = ""
    if t == "turn/start":
        extra = f" turn={d.get('turn')}"
    elif t == "turn/end":
        extra = f" turn={d.get('turn')} reason={d.get('reason')}"
    elif t == "user/message":
        src = d.get("source", {}) or {}
        c = d.get("content")
        if isinstance(c, list):
            c = "+".join(b.get("type", "?") for b in c)
        extra = f" src={src.get('kind')}{'/' + src['plugin'] if src.get('plugin') else ''} [{str(c)[:50]}]"
    elif t == "assistant/message":
        c = d.get("content")
        if isinstance(c, list):
            types = "+".join(b.get("type", "?") for b in c)
            txt = "".join(b.get("text", "") for b in c if b.get("type") == "text")
            extra = f" blocks=[{types}] text={txt[:60]!r}"
        else:
            extra = f" content={str(c)[:60]!r}"
    print(f"  seq={seq:<5} {t}{extra}")

print()
print("════ 本轮各类型事件计数 ════")
from collections import Counter
cnt = Counter(ev.get("type") for ev in seg)
for t, n in cnt.most_common():
    print(f"  {n:>4}  {t}")
