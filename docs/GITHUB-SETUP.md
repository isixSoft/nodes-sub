# nodes-sub:GitHub 设置步骤

这份文档告诉 owner 需要在 GitHub 网页上点哪些设置,才能让 AGENTS.md 里的规则真正生效。
**nodes-sub 不做全自动合并**:main 一更新 Deno Deploy 就上线,所以每个 PR 由你亲手点合并。

整体效果:

- 没人能直接推 main(包括你自己和两个代理),只能走 PR。
- PR 必须同时满足三项检查才能合并:`check`(类型 / lint / 测试)、`pr-rules`(PR 格式)、`agent-review`(OpenCode 审 Claude 的代码)。
- PR 分支落后于 main 时不能合并,必须先更新到最新 main 并重新跑检查。
- 合并按钮只有你点。

## 顺序

1. 先合并 PR 26(它让 `check` 变绿;不先合,后面的必需检查会一直是红的)。
2. 做下面第 1、2 步(仓库设置、密钥)。
3. 合并本 PR(引入 AGENTS.md 和检查工作流)。合并后检查会在 PR 上至少跑一次,第 3 步才能选到它们的名字。
4. 做第 3 步(规则集)。

## 第 1 步:仓库合并设置

打开 <https://github.com/isixSoft/nodes-sub/settings>,停在 **General** 页,往下滚到 **Pull Requests**:

| 选项 | 设成 | 为什么 |
| --- | --- | --- |
| Allow merge commits | 不勾 | 只留一种合并方式,历史干净 |
| Allow squash merging | **勾** | 一个 PR 在 main 上就是一个提交,出事好回滚 |
| Allow rebase merging | 不勾 | 同上 |
| Always suggest updating pull request branches | **勾** | PR 落后时页面上直接出现 **Update branch** 按钮 |
| Allow auto-merge | **不勾** | 合并 = 上线,不允许任何人开自动合并 |
| Automatically delete head branches | **勾** | 合并后自动删分支,不再堆一堆旧分支 |

## 第 2 步:给 OpenCode 审查用的密钥

`agent-review` 检查会调用 OpenCode 审 Claude 的 PR,需要一个模型 API 密钥。

1. 在 <https://opencode.ai> 登录,进入控制台(Zen),生成一个 API key。
2. 打开 <https://github.com/isixSoft/nodes-sub/settings/secrets/actions>,点 **New repository secret**:
   - Name:`OPENCODE_API_KEY`
   - Secret:粘贴刚才的 key
3. (可选)想换模型:同一页切到 **Variables** 标签,点 **New repository variable**,
   Name 填 `OPENCODE_MODEL`,Value 填 `opencode/<模型ID>`。不设就用 `opencode/big-pickle`。

## 第 3 步:main 分支规则集

打开 <https://github.com/isixSoft/nodes-sub/settings/rules>,点 **New ruleset** → **New branch ruleset**。

1. **Ruleset name**:`main 保护`
2. **Enforcement status**:改成 **Active**
3. **Bypass list**:**留空**。不要把 Repository admin 加进去 —— 两个代理用的都是你的账号身份,
   你能绕过,它们也就能绕过。
4. **Target branches**:点 **Add target** → **Include default branch**
5. 勾选下面这些规则:
   - **Restrict deletions**(默认已勾)
   - **Require a pull request before merging**
     - **Required approvals**:**0**(原因见下面「常见问题」)
     - **Allowed merge methods**:只留 **Squash**
   - **Require status checks to pass**
     - 勾 **Require branches to be up to date before merging**
     - 点 **Add checks**,依次搜索并添加:`check`、`pr-rules`、`agent-review`
       (来源选 GitHub Actions。搜不到说明它还没在任何 PR 上跑过,先完成「顺序」第 3 步)
   - **Block force pushes**(默认已勾)
6. 点 **Create**。

## 日常怎么合并

1. 打开 PR,看底部检查区:三项全绿。
2. 看一眼 OpenCode 的审查评论(最后一行是 `REVIEW-VERDICT: APPROVE`)和 PR 正文的「验证记录」。
3. 如果出现 **Update branch**,先点它,等检查重新跑绿。
4. 点 **Squash and merge**。这一下就是上线。
5. 需要你线上验证的项目(PR 里写在「没有跑」),部署完你测一下。

## 常见问题

**为什么 Required approvals 设 0,而不是要求你点 Approve?**
Claude 和 OpenCode 都是用你的 GitHub 账号开 PR 的,GitHub 不允许作者批准自己的 PR。
设成 1 会让所有 PR 都永远合不进去。在这个仓库里,**你点合并按钮本身就是批准**。

**代理会不会自己点合并?**
AGENTS.md 明确禁止;Claude 的运行环境本身也拒绝执行合并。但因为它们用的是你的账号令牌,
GitHub 层面无法从技术上区分"你点的"和"代理调接口点的"。如果以后要做到技术上隔离,
需要给代理单独的 GitHub 账号或 GitHub App,那是另一件事。

**检查红了谁修?**
PR 的作者修。nodes-sub 的 PR 基本都是 Claude 开的,Claude 会盯着自己 PR 的 CI 和审查结果。
同一个 PR 修 3 次还不过,Claude 会停下并在 PR 里找你。
