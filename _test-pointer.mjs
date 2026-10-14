// 测指针提示的提词 / 取话 / 渲染（不启动 DSH，直接调导出的真实实现）。
//
// 这条链路最容易错的地方全在**提词**上：中文没有空格，而库那边的 FTS 是
// trigram（三字滑窗）—— 提错了就是"每轮都命中"（噪音）或"永远不命中"（白做）。
import {
  resolveConfig, pointerTerms, lastUserAsk, renderPointer,
} from './lib/index.js';

let pass = 0, fail = 0;
const ok = (cond, label, detail = '') => {
  if (cond) { pass++; console.log(`  ✅ ${label}${detail ? '  — ' + detail : ''}`); }
  else { fail++; console.log(`  ❌ ${label}${detail ? '  — ' + detail : ''}`); }
};

console.log('════ 1. resolveConfig 的指针配置 ════');
{
  const d = resolveConfig({});
  ok(d.pointerEnabled === true, '默认开');
  ok(d.pointerMaxTerms === 12, '默认最多 12 个词', String(d.pointerMaxTerms));
  ok(d.pointerProbeLimit === 20, '默认探 20 条', String(d.pointerProbeLimit));
  ok(d.pointerMinHits === 1, '默认命中 1 条就提示', String(d.pointerMinHits));
  ok(Array.isArray(d.pointerStopwordList) && d.pointerStopwordList.includes('用户'),
    '停用词预切成数组（提词是每轮都跑的路径）', `${d.pointerStopwordList.length} 个`);

  ok(resolveConfig({ pointerEnabled: false }).pointerEnabled === false, '能关掉');
  ok(resolveConfig({ pointerMaxTerms: -1 }).pointerMaxTerms === 12, '负数回落默认');
  ok(resolveConfig({ pointerProbeLimit: 0 }).pointerProbeLimit === 20, '0 回落默认（探 0 条没意义）');
  // ⚠️ pointerMinHits 的 0 是合法值，别被"非法值回落"的逻辑顺手改掉
  ok(resolveConfig({ pointerMinHits: 0 }).pointerMinHits === 0, '★ 显式 0 不被改成 1');
  ok(resolveConfig({ pointerMinHits: 'x' }).pointerMinHits === 1, '非法值才回落');

  ok(resolveConfig({ pointerStopwords: '' }).pointerStopwordList.length === 0,
    '清空停用词 → 空数组');
  ok(resolveConfig({ pointerStopwords: '   ' }).pointerStopwordList.length === 0,
    '★ 全空白也不留空词（留了空词的话 includes 恒真 → 一个词都提不出来）');
}

console.log('\n════ 2. pointerTerms：中文切 3~4 字窗 ════');
{
  const cfg = resolveConfig({});
  const t = pointerTerms('锅贴今天不太对劲', cfg);
  ok(t.includes('锅贴今') && t.includes('太对劲'), '切出 3 字滑窗', t.join(','));
  ok(t.every((w) => w.length >= 3), '★ 没有 2 字词（trigram 索引不到，提了也白提）',
    t.filter((w) => w.length < 3).join(',') || '无');
  ok(t.length <= cfg.pointerMaxTerms, '不超过上限', String(t.length));
  ok(new Set(t).size === t.length, '没有重复词');

  const t4 = pointerTerms('他昨天说了什么奇怪的话', cfg);
  ok(t4.some((w) => w.length === 4), '4 字窗也提（长一点的词区分度更高）', t4.filter((w) => w.length === 4).join(','));
}

console.log('\n════ 3. pointerTerms：英文不能被切碎（实测踩到） ════');
{
  const cfg = resolveConfig({});
  // 2026-10-14 真库探测实测：不做限制时 `Windows` 被切成 Win/ind/ndo/dow/ows，
  // 全是永远匹配不上的垃圾词，还白占 pointerMaxTerms 的名额。
  const e = pointerTerms('Photoshop弹出这个提示', cfg);
  const frag = e.filter((w) => /^[A-Za-z]+$/.test(w) && w !== 'Photoshop');
  ok(frag.length === 0, '★ 英文没被切成碎片', frag.join(',') || '无碎片');
  ok(e.includes('Photoshop'), '英文整词保留（有区分度）', 'Photoshop');
  ok(e.includes('弹出这'), '同一段里的中文照常切', e.filter((w) => !/^[A-Za-z]/.test(w)).slice(0, 4).join(','));
  ok(!e.some((w) => /[A-Za-z]/.test(w) && /[\u4e00-\u9fa5]/.test(w)),
    '★ 中英混着的窗口不要（`s弹出` 这种搜不出东西）', e.filter((w) => /[A-Za-z]/.test(w) && /[\u4e00-\u9fa5]/.test(w)).join(',') || '无');

  // ⚠️ 但"库里满地都是"的专有词必须按整词挡掉。2026-10-14 真库实测：
  // `刷新了没有，Windows弹出这个提示` 光 Windows 一个词就把探测打满到 20 条，
  // 命中的全是「Windows 版 App 构建」「Windows To Go 休眠」—— 与用户说的毫无关系。
  const win = pointerTerms('Windows弹出这个提示', cfg);
  ok(!win.includes('Windows'), '★ 泛专有词 windows 被挡掉', win.join(',') || '（全挡掉了）');
  const shout = pointerTerms('WINDOWS 又坏了', cfg);
  ok(!shout.some((w) => /windows/i.test(w)), '★ 大小写不敏感（WINDOWS 也挡得住）',
    shout.join(',') || '（全挡掉了）');
}

console.log('\n════ 4. pointerTerms：停用词与边界 ════');
{
  const cfg = resolveConfig({});
  const s = pointerTerms('用户说的记忆模型问题', cfg);
  ok(!s.some((w) => ['用户', '记忆', '模型', '问题'].some((x) => w.includes(x))),
    '★ 泛词被滤掉（不滤就每轮命中 → 提示变噪音）', s.join(',') || '（全滤掉了）');

  const p = pointerTerms('锅贴，今天怎么样', cfg);
  ok(!p.includes('贴今'), '★ 不跨标点造词', p.slice(0, 4).join(','));
  ok(p.includes('锅贴') === false, '标点两边各不足 3 字的那边不提', p.join(','));

  ok(pointerTerms('', cfg).length === 0, '空串 → 空');
  ok(pointerTerms(undefined, cfg).length === 0, 'undefined → 空');
  ok(pointerTerms('好', cfg).length === 0, '单字 → 空');
  ok(pointerTerms('ok', cfg).length === 0, '2 字母 → 空');
  ok(pointerTerms('abc', cfg).includes('abc'), '3 字母整词保留（不在停用词表里的）');
  ok(!pointerTerms('npm', cfg).includes('npm'),
    '★ 停用词表里的英文整词被挡（npm 这种库里满地都是，留着就是噪音）');
  ok(pointerTerms('12345', cfg).includes('12345'), '数字整段保留');

  const long = pointerTerms('一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥', cfg);
  ok(long.length === cfg.pointerMaxTerms, '★ 词数被 pointerMaxTerms 截住',
    `${long.length} / ${cfg.pointerMaxTerms}`);
}

console.log('\n════ 5. lastUserAsk：只认真用户消息 ════');
{
  // ⚠️ 判据必须是 source.kind === 'user'。用"最后一条非 plugin"的排除法，
  // 很可能把 DSH 注入的 runtime context 当成用户的话 —— 那会提出一堆垃圾词。
  const msgs = [
    { source: { kind: 'user' }, content: [{ type: 'text', text: '第一句' }] },
    { source: { kind: 'plugin', plugin: 'persona-memory' }, content: [{ type: 'text', text: '记忆快照' }] },
    { source: { kind: 'user' }, content: [{ type: 'text', text: '最后这句才算' }] },
    { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '运行时上下文' }] },
  ];
  ok(lastUserAsk(msgs) === '最后这句才算', '★ 取最后一条 user，跳过 plugin 与 runtime', lastUserAsk(msgs));
  ok(lastUserAsk([{ source: { kind: 'plugin' }, content: '快照' }]) === '',
    '★ 一条 user 都没有 → 空串（宁可漏一轮，不拿错文本探库）');
  ok(lastUserAsk([]) === '' && lastUserAsk(undefined) === '', '空数组 / undefined 安全');
  ok(lastUserAsk([{ content: '没有 source 字段' }]) === '', '没 source 的消息不算用户消息');

  const noise = lastUserAsk([{
    source: { kind: 'user' },
    content: [{ type: 'text', text: '真说的话<system-reminder>AGENTS.md 那一大坨' }],
  }]);
  ok(noise === '真说的话', '★ 剥掉 system-reminder 噪声', noise);
}

console.log('\n════ 6. renderPointer：一行、不搬内容 ════');
{
  ok(renderPointer(null) === '', 'null → 空串（调用方据此跳过注入）');
  ok(renderPointer({ count: 0 }) === '', '命中 0 条 → 空串');

  const a = renderPointer({ count: 8, concluded: 2, originals: 6, titles: [], saturated: false });
  ok(a.includes('结论 2') && a.includes('原文 6'), '两层都报数', a);
  ok(a.includes('memory_search'), '点名工具（只说"去查"它未必知道用哪个）');
  ok(a.split('\n').length === 1, '★ 就一行（每轮都可能出现，长了是新的负担）');

  const b = renderPointer({ count: 1, concluded: 0, originals: 1, titles: [], saturated: false });
  ok(!b.includes('结论'), '结论层 0 条时不提结论', b);

  const c = renderPointer({ count: 20, concluded: 3, originals: 17, titles: ['某条结论'], saturated: true });
  ok(c.includes('≥'), '★ 打满探测上限时说"≥"（不然报的数会被当成总数）', c);
  ok(c.includes('某条结论'), '结论层点名', c);

  const d = renderPointer({ count: 5, concluded: 0, originals: 0, titles: [], saturated: false });
  ok(d.includes('记忆 5 条'), '来源都不认识时兜底报总数', d);
}

console.log(`\n════ 汇总：${pass} 通过 / ${fail} 失败 ════`);
if (fail) { console.log('  ❌ 有失败'); process.exit(1); }
console.log('  🎉 全通过');
