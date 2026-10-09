// 测「角色自己写档案」那两个工具（不启动 DSH，直接调真实注册的实现）。
//
// 为什么要有这个：用户插件**没有热重载**，改完 lib/index.js 必须重启 DSH 才生效。
// 而"重启一次才发现工具写错了"代价很大（重启会杀掉正在跑的会话）。
// 这里用一个假的 ctx 把 apply() 跑一遍，把注册出来的工具定义抓下来**真的执行**，
// 于是"模型点下去会发生什么"在重启前就能验完。
//
// 跑法：node _test-archive-tools.mjs
// ⚠️ 需要记忆库在 8787 上跑着，并且 archive_dir 已配置。会**建临时文件再删掉**，
//    不会碰真正的档案内容。

import { apply } from './lib/index.js';

const MEM = process.env.LXAI_MEMORY_URL || 'http://127.0.0.1:8787';
let pass = 0, fail = 0;
const ok = (cond, label, detail = '') => {
  if (cond) { pass++; console.log(`  ✅ ${label}${detail ? '  — ' + detail : ''}`); }
  else { fail++; console.log(`  ❌ ${label}${detail ? '  — ' + detail : ''}`); }
};

// 假的宿主 ctx：只收 tools.register，钩子全部忽略
const tools = new Map();
const hooks = [];
const fakeCtx = {
  tools: { register: (t) => tools.set(t.name, t) },
  on: (name) => hooks.push(name),
};

console.log('════ 1. apply() 注册出了哪些工具 ════');
apply(fakeCtx, { memoryUrl: MEM });
ok(tools.has('memory_search'), 'memory_search 还在（没被改坏）');
ok(tools.has('archive_append'), '注册了 archive_append');
ok(tools.has('archive_remove'), '注册了 archive_remove');
ok(tools.has('archive_replace'), '注册了 archive_replace');
ok(tools.has('archive_read'), '注册了 archive_read');
ok(tools.size === 5, '一共 5 个工具', `实际 ${tools.size} 个：${[...tools.keys()].join(', ')}`);

const append = tools.get('archive_append');
const remove = tools.get('archive_remove');
const replace = tools.get('archive_replace');
const read = tools.get('archive_read');

console.log('\n════ 2. 工具定义的形状（模型看不看得懂） ════');
// ⚠️ defineTool 会把简写的 parameters **规范化成 JSON Schema**：
// 拿到的不是 `{path:{type}}` 而是 `{type:'object', properties:{path:{type}}}`。
// 断言要按规范化之后的形状写（第一版按简写写，两条假失败）。
const props = (t) => t.parameters?.properties || {};
ok(typeof append.description === 'string' && append.description.length > 40,
  'archive_append 有像样的描述', `${append.description.length} 字`);
ok(typeof replace.description === 'string' && replace.description.length > 40,
  'archive_replace 有像样的描述', `${replace.description.length} 字`);
ok(append.parameters?.type === 'object', 'archive_append 的 parameters 是 JSON Schema');
ok(props(append).path?.type === 'string' && props(append).text?.type === 'string',
  'archive_append 的 properties 有 path / text',
  Object.keys(props(append)).join(', '));
ok(props(append).section?.type === 'string', '可选参数 section 也在（模型才知道能指定小节）');
ok(props(replace).find?.type === 'string' && props(replace).replace?.type === 'string',
  'archive_replace 的 properties 有 find / replace',
  Object.keys(props(replace)).join(', '));
ok(props(remove).find?.type === 'string', 'archive_remove 的 properties 有 find',
  Object.keys(props(remove)).join(', '));
ok(props(read).path?.type === 'string' && props(read).tail?.type === 'number',
  'archive_read 的 properties 有 path / tail', Object.keys(props(read)).join(', '));
ok([append, remove, replace, read].every((t) => typeof t.execute === 'function'), '四个都有 execute');

console.log('\n════ 3. 真的执行一遍（打真实记忆库） ════');
// 找一个真实存在的档案文件来复制
const listRes = await fetch(`${MEM}/archive`).then((r) => r.json()).catch(() => null);
const files = listRes?.files || [];
if (!files.length) {
  console.log('  ⚠️ 档案目录里没有 .md，后面的用例需要至少一份 —— 跳过');
} else {
  const src = files.find((f) => !f.path.includes('/')) || files[0];
  const tmp = '_test-tools.md';
  const root = listRes.dir;
  // 用 fs 直接建临时文件（/archive 不提供"新建"接口，这是故意的）
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const tmpPath = path.join(root, tmp);
  await fs.copyFile(path.join(root, src.path), tmpPath);

  try {
    const a1 = await append.execute({ path: tmp, text: '- 测试追加一行' }, {});
    ok(a1.ok === true, 'archive_append 成功', a1.message);
    ok((await fs.readFile(tmpPath, 'utf8')).includes('测试追加一行'), '内容真的落盘了');

    const a2 = await append.execute({ path: tmp, text: 'x', section: '不存在的小节' }, {});
    ok(a2.ok === false, '小节名写错 → ok:false（模型看得见失败）', a2.message.slice(0, 40));

    const r1 = await replace.execute(
      { path: tmp, find: '- 测试追加一行', replace: '- 改过了' }, {});
    ok(r1.ok === true, 'archive_replace 成功', r1.message);

    const r2 = await replace.execute({ path: tmp, find: '根本没有这段', replace: 'x' }, {});
    ok(r2.ok === false, '找不到原文 → ok:false（**不静默成功**）', r2.message.slice(0, 34));

    // 删除：承诺办完了就靠它把那一行去掉
    const d1 = await remove.execute({ path: tmp, find: '- 改过了' }, {});
    ok(d1.ok === true, 'archive_remove 成功', d1.message);
    ok(!(await fs.readFile(tmpPath, 'utf8')).includes('改过了'), '那一行真的没了');

    const d2 = await remove.execute({ path: tmp, find: '根本没有这段' }, {});
    ok(d2.ok === false, '删不存在的 → ok:false（不静默）', d2.message.slice(0, 30));

    const d3 = await remove.execute({ path: tmp, find: '-' }, {});
    ok(d3.ok === false, '匹配到多处 → ok:false（不瞎猜删哪条）', d3.message.slice(0, 30));

    // 只追加的文件：日记改不了删不了，但能追加
    const diary = files.find((f) => f.path.startsWith('日记/'));
    if (diary) {
      const e1 = await replace.execute({ path: diary.path, find: 'x', replace: 'y' }, {});
      ok(e1.ok === false, '改日记 → ok:false（只追加）', e1.message.slice(0, 34));
      const e2 = await remove.execute({ path: diary.path, find: 'x' }, {});
      ok(e2.ok === false, '删日记 → ok:false（只追加）', e2.message.slice(0, 34));
    } else {
      console.log('  （没有 日记/ 下的文件，跳过只追加的用例）');
    }

    // 按需读（日记太长不适合每轮带，靠它读）
    const rd1 = await read.execute({ path: tmp }, {});
    ok(rd1.ok === true && rd1.text.includes('——'), 'archive_read 读得到', `${rd1.text.length} 字`);
    const rd2 = await read.execute({ path: tmp, tail: 2 }, {});
    ok(rd2.ok === true && rd2.text.split('\n').length <= 4, 'tail 参数生效（只要最后几行）',
      `${rd2.text.split('\n').length} 行`);
    const rd3 = await read.execute({ path: '根本没有这个文件.md' }, {});
    ok(rd3.ok === false, '读不存在的 → ok:false', rd3.text.slice(0, 26));

    const r3 = await append.execute({ path: '../越界.md', text: 'x' }, {});
    ok(r3.ok === false, '路径越界 → ok:false', r3.message.slice(0, 30));

    // render 出来的文案：模型实际看到的就是它
    const rendered = append.output.render({}, a1)[0].text;
    ok(typeof rendered === 'string' && rendered.includes(tmp), 'render 出的是人话', rendered);
  } finally {
    for (const p of [tmpPath, tmpPath + '.bak']) {
      await fs.rm(p, { force: true });
    }
    const still = await fs.stat(tmpPath).then(() => true).catch(() => false);
    ok(!still, '临时文件已清理');
  }
}

console.log(`\n════ 汇总：${pass} 通过 / ${fail} 失败 ════`);
console.log(fail === 0 ? '  🎉 全通过' : '  ⚠️ 有失败项');
// ⚠️ 用 exitCode 而不是 process.exit()：后者会在还有 fetch 连接时硬退，
// Node 24 上会打一句 `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`
// 吓人一跳（第一版就这么退的）。
process.exitCode = fail ? 1 : 0;
