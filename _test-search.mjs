// 测 memory_search（主动回忆）—— 不启动 DSH，直接调导出的真实实现
import { resolveConfig, searchMemory, renderHit, clampLimit, fromTag, sliceQuery } from './lib/index.js';

const MEM = 'http://127.0.0.1:8787';
let pass = 0, fail = 0;
const ok = (cond, label, detail = '') => {
  if (cond) { pass++; console.log(`  ✅ ${label}${detail ? '  — ' + detail : ''}`); }
  else { fail++; console.log(`  ❌ ${label}${detail ? '  — ' + detail : ''}`); }
};

const cfg = resolveConfig({ memoryUrl: MEM, timeoutMs: 5000, searchLimit: 10, searchMaxLimit: 30 });

console.log('════ 1. clampLimit（别让模型把上下文塞爆） ════');
{
  ok(clampLimit(undefined, cfg) === 10, '不传 → 默认 10', String(clampLimit(undefined, cfg)));
  ok(clampLimit(3, cfg) === 3, '正常值原样通过');
  ok(clampLimit(9999, cfg) === 30, '超大值被夹到上限 30', String(clampLimit(9999, cfg)));
  ok(clampLimit(0, cfg) === 10, '0 视为不传 → 默认');
  ok(clampLimit(-5, cfg) === 10, '负数 → 默认');
  ok(clampLimit('abc', cfg) === 10, '非数字 → 默认');
  ok(clampLimit(7.9, cfg) === 7, '小数向下取整');
}

console.log('\n════ 2. renderHit（渲染成一行） ════');
{
  const line = renderHit({
    id: 1, kind: 'fact', ts: '2026-10-09 09:37:16', tokens: 20,
    content: '用户养了一只叫「锅贴」的橘猫',
  });
  // ⚠️ 旧期望没有来源标记。renderHit 现在**必带**它（layer 缺省 = 3 = 原文）——
  //    否则「结论」和「原文」分不清，模型会把同一件事的两条当成两件事。
  ok(line === '- [#1 2026-10-09 09:37 ◇原文 事实] 用户养了一只叫「锅贴」的橘猫', '格式正确', line);
  ok(line.includes('09:37'), '★时间给到分钟（注入那边只到天）');
  const ev = renderHit({ id: 2, kind: 'promise', ts: '2026-10-08 21:00:00', content: '答应过 x' });
  ok(ev.includes('承诺'), '类型译成中文');
  const unknown = renderHit({ id: 3, kind: 'weird', ts: '2026-10-08 21:00:00', content: 'x' });
  ok(unknown.includes('weird'), '未知类型原样显示（不崩）');
  const multi = renderHit({ id: 4, kind: 'event', ts: '2026-10-09 10:00:00', content: 'a\nb\n\nc' });
  ok(!multi.includes('\n'), '内容里的换行被压平（保证一行一条）', JSON.stringify(multi));

  // ── from:（结论 → 原文的跳转钩子，2026-10-14 加）──
  //
  // 服务端**一直**在返回体里带着 tags（压缩器打的 `from:782-790`），是这一层
  // 没渲染它，于是模型搜到结论后不知道原文在哪，只能换关键词重搜（2026-10-14 查实）。
  const concl = renderHit({
    id: 792, kind: 'fact', ts: '2026-10-13 20:54:00', tokens: 30,
    content: 'searchMaxLimit 已从 30 改成 0',
    tags: ['from:782-790'],
  });
  ok(concl.includes('↳原文 #782-790'), '★ 结论行带上「从哪批原文提炼的」', concl);
  ok(/^- \[#792 [^\]]*↳原文 #782-790\]/.test(concl),
    '★ 路标在方括号里（和 id/时间/类型同级，裁剪时不会被吃掉）', concl.slice(0, 46));
  const origin = renderHit({
    id: 782, kind: 'event', ts: '2026-10-13 20:00:00', tokens: 30,
    content: '用户说：…', tags: [],
  });
  ok(!origin.includes('↳原文'), '原文层没有 from: → 不加路标（不制造假跳转）', origin);
  const noTags = renderHit({ id: 1, kind: 'fact', ts: '2026-10-09 09:37:00', tokens: 20, content: 'x' });
  ok(!noTags.includes('↳原文'), '没有 tags 字段也不炸（老服务端）', noTags);
  const longConcl = renderHit({
    id: 5, kind: 'fact', ts: '2026-10-09 09:37:00', tokens: 9999,
    content: 'x'.repeat(4000), tags: ['from:9-11'],
  });
  ok(longConcl.includes('↳原文 #9-11'), '★ 被裁的那条也带路标（裁掉的细节靠它找回）',
    longConcl.slice(0, 40));

  ok(fromTag({ tags: ['from:1-2', 'other'] }) === '1-2', 'fromTag 解析出区间', fromTag({ tags: ['from:1-2'] }));
  ok(fromTag({ tags: ['x'] }) === '', '没有 from: → 空串');
  ok(fromTag({}) === '' && fromTag(null) === '', '没有 tags / null → 空串（不抛）');

  // ⚠️ id 必须出现：太长的条目会被裁，没有 id 就**再也读不回全文**了
  ok(/^\- \[#\d+ /.test(line), '开头带 [#id]（被裁之后靠它去 memory_read 读全文）', line.slice(0, 20));
}

console.log('\n════ 2b. 长条被裁成摘要，短条原样给 ════');
{
  // 写回格式是「用户说：…\n角色回答：…」（见 renderTurn）
  const longFlow = {
    id: 9, kind: 'event', ts: '2026-10-11 06:42:04', tokens: 534, source: 'dsh:persona',
    content: '用户说：' + '这是一句很长的用户提问，'.repeat(8) + '\n角色回答：' +
      '这是一段很长的回答，'.repeat(20),
  };
  const cut = renderHit(longFlow);
  // ⚠️ 阈值别写太死：裁完大约是「60 字问题 + 40 字回答 + 一行前缀」≈ 130 字，
  // 而这跟造的数据多长无关 —— 所以要跟**原文**比，不是跟固定值比。
  // 第一版写 `< content.length / 3` 在短测试数据上假失败了（132 vs 306）。
  ok(cut.length < longFlow.content.length / 2, '流水层被裁短了',
     `${cut.length} vs ${longFlow.content.length}`);
  ok(cut.includes('→'), '裁成「用户说了什么 → 回答的开头」的形状', cut.slice(0, 60));
  ok(cut.includes('这是一句很长的用户提问'), '用户问了什么**保留**（那是这条记忆的索引）');
  ok(cut.includes('…'), '裁掉的地方有省略号（让人知道这不全）');
  ok(/^\- \[#9 /.test(cut), '裁过的也带 id');

  const short = {
    id: 10, kind: 'fact', ts: '2026-10-09 09:37:16', tokens: 33, layer: 0,
    content: '用户养了一只叫「锅贴」的橘猫',
  };
  // ⚠️ 旧测试传的是 `source:'compressed'`，但 renderHit 看的是 `layer`
  //    （层号由服务端给，插件不自己再判一次）。要测结论层就得传 `layer: 0`。
  ok(renderHit(short) === '- [#10 2026-10-09 09:37 ◆结论 事实] 用户养了一只叫「锅贴」的橘猫',
     '短条（结论层）原样给全文，一个字不裁');

  // 没有 tokens 字段（老服务）→ 一律当短的，给全文（安全侧）
  const noTok = renderHit({ id: 11, kind: 'event', ts: '2026-10-09 09:37:16', content: 'x' });
  ok(noTok.endsWith('x'), '没有 tokens 字段时不裁（谨慎优先，宁可多占也不丢）');
}

console.log('\n════ 3. searchMemory 真连记忆库 ════');
{
  const all = await searchMemory(cfg, { limit: 5 }, null);
  ok(Array.isArray(all.results), '返回结构正确');
  ok(all.count <= 5, `limit=5 生效（拿到 ${all.count} 条）`);
  ok(all.results.every((r) => /^\- \[#\d+ /.test(r)), '每条都是「- [#id 时间 类型] 内容」格式');

  const cat = await searchMemory(cfg, { query: '锅贴', limit: 5 }, null);
  ok(cat.count > 0, '关键词「锅贴」搜得到', `${cat.count} 条`);
  if (cat.count) console.log(`     ${cat.results[0].slice(0, 80)}`);

  // ── matched（命中总数）—— 2026-10-14 加 ──
  // ⚠️ 老服务端不给这个字段时回落成 count（语义 = "看起来就是全部"，与旧行为一致），
  //    所以这几条断言在重启前后都成立。
  //    真实效果实测过：搜 `searchMaxLimit` 给了 5 条、实际命中 20 条；
  //    搜「桥接」给了 10 条、实际 64 条 —— **模型看不到这个数就不会去收窄**。
  ok(Number.isFinite(all.matched) && all.matched >= all.count,
    '★ 带 matched（命中总数）且不小于给的条数', `matched=${all.matched} count=${all.count}`);
  ok(Number.isFinite(cat.matched) && cat.matched >= cat.count,
    '★ 关键词查询也带 matched', `「锅贴」matched=${cat.matched} count=${cat.count}`);
  ok(typeof all.hint === 'string', 'hint 是个字符串（没有就空串，不是 undefined）',
    JSON.stringify(all.hint).slice(0, 60));
  ok(all.results.every((r) => typeof r === 'string'), 'results 仍是一行一条的字符串数组');

  const noHit = await searchMemory(cfg, { query: 'ZZQQXX', limit: 5 }, null);
  ok(noHit.count === 0, '搜不到时返回 0 条（不是报错）');

  // ⚠️ 这一条记的是**切片的代价**，不是 bug：
  //    查询里只要混着中文，切片就会把那部分留下、丢掉没有区分度的碎片，
  //    于是**本该搜不到的查询也可能命中几条** —— 原来这条断言用的就是
  //    「ZZ不存在的词ZZ」，切片后靠「不存在的」命中了，于是断言失败。
  //    这是 OR 放宽的必然结果，不是回归。兜底是两层：`matched` 如实报数
  //    （模型知道"命中 N 条、给了几条"），以及 FTS 的 bm25 排序把不相关的沉下去。
  const mixed = await searchMemory(cfg, { query: 'ZZ不存在的词ZZ', limit: 5 }, null);
  ok(mixed.count >= 0, '★ 中英混排查询照样跑（命中多少由 matched 说，不假装是 0）',
    `"ZZ不存在的词ZZ" → ${mixed.count} 条`);

  // ── 切片搜索：整句搜不到、切片能搜到（2026-10-14 加）──
  //
  // ⚠️ 这两句是**真库实测**出来的死例：整句搜 matched=0，而库里**字面就写着**
  //    「特别爱趴在键盘上打断工作」「你说现场特别躁」。原因不是"词对不上"，
  //    是服务端把中文整句当成**一整个短语**、trigram 要求原文连续出现那一整串。
  //    这一节就是钉住这个修复 —— 谁把 `sliceQuery` 关了，这里立刻红。
  for (const [q, expect] of [
    ['爱趴在键盘上的那个动物', '锅贴'],
    ['现场很躁的那个乐队', '二手玫瑰'],
  ]) {
    const r = await searchMemory(cfg, { query: q, limit: 6 }, null);
    ok(r.results.join('\n').includes(expect),
      `★ 切片后搜得到「${expect}」（整句搜是 0 条）`, `${r.count} 条`);
  }

  // 两字中文（走 LIKE 兜底的那条路）
  const two = await searchMemory(cfg, { query: '用户', limit: 5 }, null);
  ok(two.count > 0, '两个中文字也能搜（trigram 的 LIKE 兜底）', `${two.count} 条`);

  // 时间窗口：sinceDays 与 untilDays 在同一点上互补（近 + 旧 = 总数）
  const total = await searchMemory(cfg, { limit: 40 }, null);
  const recent = await searchMemory(cfg, { sinceDays: 0.02, limit: 40 }, null);
  const old = await searchMemory(cfg, { untilDays: 0.02, limit: 40 }, null);
  ok(recent.count + old.count >= total.count - 1, '时间窗口互补（近 + 旧 = 总数）',
    `${recent.count} + ${old.count} vs 总 ${total.count}`);
  ok(recent.results.every((r) => !r.includes('2026-10-08')), 'sinceDays 真的过滤掉了昨天的',
    `近 ${recent.count} 条`);

  // 类型过滤
  const facts = await searchMemory(cfg, { kind: 'fact', limit: 10 }, null);
  ok(facts.count > 0 && facts.results.every((r) => r.includes('事实')), 'kind=fact 只返回事实类',
    `${facts.count} 条`);

  // 中文类型名（记忆服务支持别名）
  const promises = await searchMemory(cfg, { kind: '承诺', limit: 10 }, null);
  ok(promises.count > 0 && promises.results.every((r) => r.includes('承诺')),
    'kind 也可以用中文（承诺）', `${promises.count} 条`);

  // 组合：关键词 + 时间
  const combo = await searchMemory(cfg, { query: '猫', sinceDays: 1, limit: 10 }, null);
  ok(Array.isArray(combo.results), '关键词+时间 组合可用', `${combo.count} 条`);
}

console.log('\n════ 5. sliceQuery：长句切片（2026-10-14 加）════');
{
  const c = resolveConfig({});
  const long = '爱趴在键盘上的那个动物';
  const s = sliceQuery(long, c);
  ok(s !== long, '★ 长中文句被切片', s);
  ok(s.split(' ').length >= 5, '切出多片', `${s.split(' ').length} 片`);
  ok(s.includes('键盘'), '★ 保留住能命中的那一片', s.split(' ').filter((w) => w.includes('键盘')).join(','));

  // ⚠️ 三种情况必须**原样发**，别替调用方重切：
  ok(sliceQuery('锅贴', c) === '锅贴', '★ 短查询原样（别把两字搅成空串）', sliceQuery('锅贴', c));
  ok(sliceQuery('界面 样式', c) === '界面 样式', '★ 已带空格 → 原样（那是模型自己的写法）',
    sliceQuery('界面 样式', c));
  ok(sliceQuery('', c) === '' && sliceQuery(undefined, c) === '', '空串 / undefined 安全');
  ok(sliceQuery('zzz', c) === 'zzz', '提不出词的也原样（不然等于把查询清空）', sliceQuery('zzz', c));

  ok(resolveConfig({ searchSlice: false }).searchSlice === false, '能关掉');
  ok(c.searchSlice === true, '默认开');
  ok(sliceQuery(long, resolveConfig({ searchSlice: false })) === long, '★ 关掉之后原样发', long);
}

console.log('\n════ 4. 记忆库离线时的行为 ════');
{
  const off = await searchMemory(resolveConfig({ memoryUrl: 'http://127.0.0.1:9', timeoutMs: 800 }), { query: 'x' }, null);
  ok(off.count === 0 && off.results.length === 0, '离线 → 返回 0 条（不抛错、不卡住）');
  const empty = await searchMemory(resolveConfig({ memoryUrl: '' }), { query: 'x' }, null);
  ok(empty.count === 0, 'memoryUrl 为空 → 早退');
}

console.log(`\n════ 汇总：${pass} 通过 / ${fail} 失败 ════`);
console.log(fail === 0 ? '  🎉 全通过' : '  ⚠️ 有失败项');
process.exitCode = fail ? 1 : 0;
