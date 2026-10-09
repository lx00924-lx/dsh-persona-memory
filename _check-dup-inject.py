"""统计会话里注入了多少份记忆快照 —— 验证"不重复注入"有没有生效。

如果 hasMemorySnapshot 正常工作，一个长会话里应该只有**很少几份**快照
（DSH 压缩掉旧的之后才会补一份新的）。
如果每个 turn 都有一份，说明那个判断没生效 —— history 会被快照堆满。
"""
import json
import os
import sys
from collections import Counter
from pathlib import Path

try:
    from compression import zstd
except ImportError:
    import zstandard as zstd

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

root = Path(os.environ["USERPROFILE"]) / ".dsh" / "sessions" / "--F-ai-flutter-123--"
cands = []
for d in root.iterdir():
    if d.is_dir():
        f = d / "session.v3.jsonl.zstd"
        if f.exists():
            cands.append((f.stat().st_mtime, d.name, f))
cands.sort(reverse=True)

# 看最大的那个（= 当前这个长会话）
biggest = max(cands, key=lambda c: c[2].stat().st_size)
print(f"会话: {biggest[1]}  ({biggest[2].stat().st_size:,} 字节)")
print()

raw = biggest[2].read_bytes()
text = zstd.decompress(raw).decode("utf-8", errors="replace")
lines = [l for l in text.split("\n") if l.strip()]
print(f"事件 {len(lines):,} 条")

snapshots = []          # (seq, 内容长度)
turns = set()
plugin_msgs = Counter()
for line in lines:
    try:
        ev = json.loads(line)
    except Exception:
        continue
    t = ev.get("type")
    if t == "turn/start":
        turns.add((ev.get("data") or {}).get("turn"))
    if t != "user/message":
        continue
    src = (ev.get("data") or {}).get("source") or {}
    if src.get("kind") == "plugin":
        plugin_msgs[src.get("plugin")] += 1
        if src.get("plugin") == "persona-memory":
            c = (ev.get("data") or {}).get("content")
            if isinstance(c, list):
                c = "".join(b.get("text", "") for b in c if b.get("type") == "text")
            snapshots.append((ev.get("seq"), len(c or "")))

print(f"turn 总数: {len(turns)}")
print()
print("════ 插件注入的消息统计 ════")
for name, n in plugin_msgs.most_common():
    print(f"  {name:<24} {n} 条")

print()
print("════ persona-memory 的快照 ════")
print(f"  共 {len(snapshots)} 份")
if snapshots:
    print(f"  第一份在 seq={snapshots[0][0]}（{snapshots[0][1]} 字符）")
    print(f"  最后一份在 seq={snapshots[-1][0]}（{snapshots[-1][1]} 字符）")
    lens = [s[1] for s in snapshots]
    print(f"  长度范围 {min(lens)}~{max(lens)} 字符")
print()
# 判据：快照数应该**远小于** turn 数。
# 每轮都注入的话两者会接近 1:1（那才是 bug）；
# 实测 405 turn / 11 快照 —— 那 11 份是 DSH 压缩历史（compact）后补的，
# 正是设计意图：不靠"第几轮"计数，而是看"上下文里现在到底有没有"。
if len(snapshots) == 0:
    print("  ⚠️ 一份都没有：插件没在注入？（没重启 DSH？memoryUrl 没配？）")
elif len(snapshots) < max(3, len(turns) * 0.2):
    print(f"  ✅ 正常：{len(turns)} 个 turn 只有 {len(snapshots)} 份快照"
          f"（约每 {len(turns) // max(1, len(snapshots))} 轮一份）")
    print("     → 「历史里有快照就跳过」生效了，history 没被快照堆满")
else:
    print(f"  ❌ 可疑：{len(turns)} 个 turn 却有 {len(snapshots)} 份快照"
          f" → hasMemorySnapshot 可能没生效，history 在被堆满")
