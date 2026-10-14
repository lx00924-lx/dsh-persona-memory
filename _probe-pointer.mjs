// 指针提示的真库端到端探测（只读，不写库）。
//
// 要回答的核心问题不是"能不能命中"，而是**"会不会每轮都命中"** ——
// 一个每轮都出现的提示，模型很快就学会无视它，比不做还糟。
// 所以样本里特意混了"该命中"和"绝不该命中"两类。
import { resolveConfig, pointerTerms, probeMemory, renderPointer } from './lib/index.js';

const cfg = resolveConfig({});

// 该命中的（库里确实有这些东西）
const SHOULD = [
  '锅贴今天不太对劲',
  '我让你记的那个乐队叫什么来着',
  '之前说的那个记忆压缩的事怎么样了',
  '桥接是不是又断了',
  '手机 App 收到消息了吗',
];

// 绝不该命中的（日常寒暄 / 库里没有的话题）
const SHOULD_NOT = [
  '你好',
  '今天天气不错',
  '我先去吃饭了',
  '嗯',
  '好的',
  '随便聊聊吧',
];

// 边界：刚说过的话（上一轮已写回，会命中自己）
const EDGE = [
  '刷新了没有，Windows弹出这个提示',
];

async function run(label, list) {
  console.log(`\n════ ${label} ════`);
  for (const s of list) {
    const terms = pointerTerms(s, cfg);
    if (!terms.length) {
      console.log(`  ○ 提不出词（跳过）    ${s}`);
      continue;
    }
    const p = await probeMemory(cfg, terms, null);
    if (!p) {
      console.log(`  ✗ 探测失败            ${s}`);
      continue;
    }
    const hit = p.count >= cfg.pointerMinHits;
    const mark = hit ? '●' : '○';
    console.log(
      `  ${mark} ${String(p.count).padStart(3)} 条` +
      `（结论 ${p.concluded} / 原文 ${p.originals}${p.saturated ? ' 打满' : ''}）  ${s}`,
    );
    console.log(`        词: ${terms.join(' ')}`);
    if (hit) console.log(`        提示: ${renderPointer(p)}`);
  }
}

console.log(`配置: pointerMaxTerms=${cfg.pointerMaxTerms} probeLimit=${cfg.pointerProbeLimit} ` +
  `minHits=${cfg.pointerMinHits} 停用词=${cfg.pointerStopwordList.length} 个`);

await run('该命中（库里确实有）', SHOULD);
await run('★ 绝不该命中（日常寒暄）—— 这一节的 ● 越多越糟', SHOULD_NOT);
await run('边界（刚说过的话）', EDGE);

console.log('\n判读：第二类里每出现一个 ●，就说明停用词表要补那个词。');
