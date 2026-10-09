"""看 /context 里到底有没有那条判据记忆（排查用）"""
import json
import sys
import urllib.request

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

BAND = "二手玫瑰"
req = urllib.request.Request("http://127.0.0.1:8787/context?budgetTokens=8000", data=b"", method="POST")
ctx = json.loads(urllib.request.urlopen(req, timeout=10).read().decode("utf-8"))

print(f"  counts     : {ctx['counts']}")
print(f"  tokens     : {ctx['tokens']}")
print(f"  含「{BAND}」: {BAND in ctx['text']}")
print()
print("  ── 完整 text ──")
for l in ctx["text"].split("\n"):
    print(f"    {l}")

# 再看那条记忆本身的时间
import urllib.parse
r = json.loads(
    urllib.request.urlopen(
        "http://127.0.0.1:8787/memory/search?q=" + urllib.parse.quote(BAND) + "&limit=3",
        timeout=8,
    ).read().decode("utf-8")
)
print()
print(f"  ── 检索「{BAND}」得到 {r['count']} 条 ──")
for m in r["results"]:
    print(f"    #{m['id']} ts={m['ts']} createdAt={m['createdAt']}")
    print(f"       {m['content'][:80]}")
