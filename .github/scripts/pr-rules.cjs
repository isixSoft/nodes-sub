// PR 规则检查。由 .github/workflows/pr-rules.yml 通过 actions/github-script 调用。
//
// 检查的是 AGENTS.md 里"能机器判断"的那几条。规则本身写在 AGENTS.md,这里只负责执行;
// 两边改动要同步。任何一条不过,这个检查就是红的,而它是 main 的必需检查,PR 合不进去。
//
// 导出一个纯函数 checkPr() 方便本地测试,再导出 github-script 入口。

const BRANCH_RE = /^(claude|opencode|owner)\//;
const ISSUE_RE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/i;
const TEST_FILE_RE = /(^|\/)(tests?\/|__tests__\/)|[._-]test\.(ts|tsx|js|mjs|cjs)$|\.spec\.(ts|tsx|js)$|_test\.(ts|rs|py)$|(^|\/)test_[^/]+\.py$/;
const NO_TEST_RE = /无需测试[:：]\s*[^\s][^\n]{3,}/;

// 取 "## 标题" 到下一个同级标题之间的内容
function section(body, title) {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s+/.test(l) && l.replace(/^##\s+/, '').trim().startsWith(title));
  if (start < 0) return null;
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) break;
    out.push(lines[i]);
  }
  return out.join('\n');
}

// 去掉 HTML 注释和空的列表项,剩下的才算"写了东西"
function meaningful(text) {
  return text
    .replace(/<!--[\s\S]*?-->/g, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^[-*]\s*$/.test(l) && !/^###\s+/.test(l));
}

function subsection(text, title) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^###\s+/.test(l) && l.replace(/^###\s+/, '').trim().startsWith(title));
  if (start < 0) return null;
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^###?\s+/.test(lines[i])) break;
    out.push(lines[i]);
  }
  return out.join('\n');
}

/**
 * @param {{branch:string,title:string,body:string,labels:string[],files:string[],issueState:(n:number)=>Promise<string|null>}} pr
 * @returns {Promise<string[]>} 不通过的原因;空数组表示通过
 */
async function checkPr(pr) {
  const errors = [];
  const body = (pr.body || '').replace(/\r\n/g, '\n');

  // 1. 分支命名:谁干的活一眼看出来,审查工作流也靠前缀决定由谁来审
  if (!BRANCH_RE.test(pr.branch)) {
    errors.push(`分支名 \`${pr.branch}\` 不符合规则:必须以 claude/、opencode/ 或 owner/ 开头。`);
  }

  // 2. 必须从 Issue 开工
  const issueSec = section(body, '关联 Issue');
  const m = issueSec && issueSec.match(ISSUE_RE);
  if (!m) {
    errors.push('「## 关联 Issue」里没有 `Closes #编号`。每个 PR 必须对应一个 Issue。');
  } else {
    const state = await pr.issueState(Number(m[1]));
    if (state === null) errors.push(`关联的 #${m[1]} 不存在,或者它是 PR 不是 Issue。`);
  }

  // 3. 验收清单:至少一条,且全部勾上
  const acc = section(body, '验收清单');
  if (acc === null) {
    errors.push('缺少「## 验收清单」一节。');
  } else {
    const items = acc.replace(/<!--[\s\S]*?-->/g, '').match(/^\s*[-*]\s+\[[ xX]\]\s*\S.*$/gm) || [];
    const open = items.filter((l) => /\[ \]/.test(l));
    if (items.length === 0) errors.push('「## 验收清单」是空的:把 Issue 里的验收标准逐条抄过来。');
    if (open.length) errors.push(`「## 验收清单」还有 ${open.length} 条没勾:\n${open.map((l) => '  ' + l.trim()).join('\n')}`);
  }

  // 4. 验证记录:跑了什么、没跑什么,两块都要写
  const ver = section(body, '验证记录');
  if (ver === null) {
    errors.push('缺少「## 验证记录」一节。');
  } else {
    const ran = subsection(ver, '实际跑过');
    const notRan = subsection(ver, '没有跑');
    if (ran === null || meaningful(ran).length === 0) errors.push('「### 实际跑过」是空的:写出跑过的命令和结果。');
    if (notRan === null || meaningful(notRan).length === 0) errors.push('「### 没有跑」是空的:没跑的要写出来和原因;全跑了就写"无"。');
  }

  // 5. 修 bug 必须带测试(或写明为什么不需要)
  const isFix = /^fix\b|^修复/i.test(pr.title.trim()) || pr.labels.includes('bug');
  if (isFix && !pr.files.some((f) => TEST_FILE_RE.test(f)) && !NO_TEST_RE.test(body)) {
    errors.push('这是修 bug 的 PR,但没有改动任何测试文件。加一个能复现这个 bug 的测试;确实无法测试时,在正文写「无需测试:<具体理由>」。');
  }

  return errors;
}

module.exports = async ({ github, context, core }) => {
  const pr = context.payload.pull_request;
  const { owner, repo } = context.repo;
  const files = await github.paginate(github.rest.pulls.listFiles, { owner, repo, pull_number: pr.number, per_page: 100 });
  const errors = await checkPr({
    branch: pr.head.ref,
    title: pr.title,
    body: pr.body || '',
    labels: (pr.labels || []).map((l) => l.name),
    files: files.map((f) => f.filename),
    issueState: async (n) => {
      try {
        const { data } = await github.rest.issues.get({ owner, repo, issue_number: n });
        return data.pull_request ? null : data.state;
      } catch {
        return null;
      }
    },
  });
  if (errors.length) {
    core.summary.addHeading('PR 规则检查没通过', 3).addList(errors).addRaw('规则见仓库根目录 AGENTS.md。改 PR 正文后这个检查会自动重跑。');
    await core.summary.write();
    core.setFailed(errors.join('\n'));
  } else {
    core.info('PR 规则检查通过');
  }
};
module.exports.checkPr = checkPr;
