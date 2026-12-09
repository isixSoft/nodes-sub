// 代理审查的结论判定。由 .github/workflows/agent-review.yml 调用。
//
// 审查结论只认两种:APPROVE / REQUEST_CHANGES。
//   Claude 审查:结论来自 claude-code-action 的结构化输出(structured_output)。
//   OpenCode 审查:OpenCode 没有结构化输出,结论来自它这次运行发出的评论里
//                  最后一行 `REVIEW-VERDICT: APPROVE` 或 `REVIEW-VERDICT: REQUEST_CHANGES`。
// 找不到结论按失败处理 —— 宁可卡住让人看一眼,也不能把没审过的东西放进 main。

const VERDICT_RE = /REVIEW-VERDICT:\s*(APPROVE|REQUEST_CHANGES)/g;

function parseVerdict(text) {
  let last = null;
  for (const m of String(text || '').matchAll(VERDICT_RE)) last = m[1];
  return last;
}

/** 在评论列表里找本次运行(since 之后)由 bot 发出的、最后一个带结论的评论 */
function pickVerdictComment(comments, since) {
  const t = new Date(since).getTime();
  const hits = comments.filter(
    (c) => c.user && c.user.type === 'Bot' && new Date(c.created_at).getTime() >= t && parseVerdict(c.body),
  );
  if (!hits.length) return null;
  const c = hits[hits.length - 1];
  return { verdict: parseVerdict(c.body), url: c.html_url };
}

module.exports = async ({ github, context, core }, { reviewer, since, structured }) => {
  const { owner, repo } = context.repo;
  const pr = context.payload.pull_request;
  let verdict = null;
  let where = '';

  if (reviewer === 'claude') {
    let out = null;
    try {
      out = structured ? JSON.parse(structured) : null;
    } catch {
      out = null;
    }
    if (out && (out.verdict === 'APPROVE' || out.verdict === 'REQUEST_CHANGES')) {
      verdict = out.verdict;
      const issues = Array.isArray(out.blocking_issues) ? out.blocking_issues : [];
      const body = [
        `### Claude 审查:${verdict === 'APPROVE' ? '通过 ✅' : '需要修改 ❌'}`,
        '',
        out.summary || '',
        ...(issues.length ? ['', '**必须修改:**', ...issues.map((i) => `- ${i}`)] : []),
        '',
        `REVIEW-VERDICT: ${verdict}`,
        `<!-- agent-review sha=${pr.head.sha} -->`,
      ].join('\n');
      const { data } = await github.rest.issues.createComment({ owner, repo, issue_number: pr.number, body });
      where = data.html_url;
    }
  } else {
    const comments = await github.paginate(github.rest.issues.listComments, {
      owner,
      repo,
      issue_number: pr.number,
      since,
      per_page: 100,
    });
    const hit = pickVerdictComment(comments, since);
    if (hit) {
      verdict = hit.verdict;
      where = hit.url;
    }
  }

  core.setOutput('verdict', verdict || 'NONE');
  if (verdict === 'APPROVE') {
    core.info(`审查通过:${where}`);
  } else if (verdict === 'REQUEST_CHANGES') {
    core.setFailed(`审查要求修改:${where}`);
  } else {
    core.setFailed('审查器没有给出结论(REVIEW-VERDICT)。看一下本次运行日志;确认是偶发后可以直接 Re-run。');
  }
};
module.exports.parseVerdict = parseVerdict;
module.exports.pickVerdictComment = pickVerdictComment;
