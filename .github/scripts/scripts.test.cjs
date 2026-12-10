// .github/scripts 下判定脚本的测试。运行:node --test .github/scripts/scripts.test.cjs
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { checkPr } = require('./pr-rules.cjs');

const good = `## 关联 Issue
Closes #12

## 改了什么
x

## 验收清单
- [x] 免费池页面显示健康度

## 验证记录
### 实际跑过
- deno test -A → 101 passed
### 没有跑(以及原因)
- 线上冒烟:归 owner
`;
const base = { branch: 'claude/12-x', title: 'feat: x', body: good, labels: [], files: ['a.ts'], issueState: (n) => Promise.resolve(n === 12 ? 'open' : null) };
const errs = (over) => checkPr({ ...base, ...over });
const has = async (over, s) => assert.ok((await errs(over)).some((e) => e.includes(s)), s);

test('合格的 PR 通过', async () => {
  assert.deepStrictEqual(await errs({}), []);
  assert.deepStrictEqual(await errs({ body: good.replace(/\n/g, '\r\n') }), []);
});
test('分支名', () => has({ branch: 'feature/x' }, '分支名'));
test('缺 Closes', () => has({ body: good.replace('Closes #12', '') }, 'Closes'));
test('Issue 不存在', () => has({ body: good.replace('#12', '#99') }, '不存在'));
test('验收项没勾', () => has({ body: good.replace('[x]', '[ ]') }, '没勾'));
test('验收清单为空', () => has({ body: good.replace('- [x] 免费池页面显示健康度', '- [ ] ') }, '是空的'));
test('实际跑过为空', () => has({ body: good.replace('- deno test -A → 101 passed', '- ') }, '实际跑过'));
test('缺没有跑', () => has({ body: good.replace(/### 没有跑[\s\S]*/, '') }, '没有跑'));
test('修 bug 不带测试', () => has({ title: 'fix: y' }, '测试'));
test('bug 标签同样要求测试', () => has({ labels: ['bug'] }, '测试'));
test('修 bug 带测试', async () => {
  assert.deepStrictEqual(await errs({ title: 'fix: y', files: ['pool_test.ts'] }), []);
  assert.deepStrictEqual(await errs({ title: '修复 x', files: ['crates/a/tests/it.rs'] }), []);
  assert.deepStrictEqual(await errs({ title: 'fix: y', files: ['src/a.test.tsx'] }), []);
});
test('写明无需测试的理由', async () => {
  assert.deepStrictEqual(await errs({ title: 'fix: y', body: good + '\n无需测试:只改了 CI 配置文件\n' }), []);
  assert.deepStrictEqual(await errs({ title: 'fix: y', body: good + '\n无需测试：只改了文档\n' }), []);
});
test('原样的 PR 模板不通过', async () => {
  const tpl = fs.readFileSync(path.join(__dirname, '..', 'pull_request_template.md'), 'utf8');
  const e = await errs({ body: tpl });
  assert.ok(e.some((x) => x.includes('Closes')));
  assert.ok(e.some((x) => x.includes('验收清单')));
  assert.ok(e.some((x) => x.includes('实际跑过')));
});

