# AGENTS.md — nodes-sub 协作规则

本文件是 Claude、OpenCode 以及任何在本仓库工作的代理**必须遵守**的规则。
OpenCode 会自动读取本文件;Claude 通过 `CLAUDE.md` 指向本文件。
规则里能由机器检查的部分,已经由 GitHub 规则集和 `.github/workflows/` 强制执行;
设置方法见 `docs/GITHUB-SETUP.md`。

## 0. 本仓库

**nodes-sub 是家人每天在用的订阅服务。main 一更新,Deno Deploy 就自动部署上线。**
所以本仓库**不做全自动合并**:每个 PR 都由 owner 看过之后亲手点合并。

| 角色 | 负责 |
| --- | --- |
| Claude | 写 Issue(范围、验收标准、验证方法);开发服务端;修自己 PR 的 CI;审查 OpenCode 的 PR |
| OpenCode | 按 Issue 开发(如有分配) |
| owner(isixSoft) | 确认验收标准;审查 Claude 的 PR;**合并 PR(= 上线)**;线上冒烟测试;决定发版 |

- **代理一律不合并 PR,不开启 auto-merge。** 合并就是上线,只有 owner 能做。
- **线上 Deno 冒烟测试只由 owner 做。** 代理只跑本地测试,并在验证记录的「没有跑」里写明。
- main 的必需检查:`check`(检查 Deno 服务)、`pr-rules`(PR 规则检查)。
  (2026-12-10 起去掉了自动代理审查 `agent-review`:OpenCode 的 API 密钥没配,owner 决定改为人工审查。)

本地检查命令(提 PR 前至少跑这三条,结果写进验证记录):

```bash
deno check main.ts free/*.ts routes/*.ts
deno lint
PUSH_KEY=test deno test -A --unstable-kv
```

## 1. 每件事的流程

1. **从 Issue 开工。** 没有 Issue 的活不做。Issue 里必须有「范围」「验收标准」「验证方法」三节;
   缺了就先在 Issue 里补齐并等 owner 确认,不要自己脑补。
2. **一个 Issue = 一个分支 = 一个 PR。** 分支名:
   - Claude:`claude/<issue号>-<简短描述>`
   - OpenCode:`opencode/<issue号>-<简短描述>`
   - owner 本人:`owner/<随意>`
3. **从最新的 main 拉分支。** 永远不直接推 main(main 有规则保护,推也推不上去)。
4. **PR 按模板写**(`.github/pull_request_template.md`):关联 Issue、验收清单逐条打勾、
   验证记录写清「实际跑过」和「没有跑」。「PR 规则检查」会逐项检查,不过就合不进去。
5. **等检查全绿 + 审查通过。** 见第 3 节。
6. **合并后收尾:** Issue 被 `Closes #` 自动关闭;如果这件事改变了项目状态,
   在同一个 PR 里更新 `docs/STATUS.md` 对应的那一行。

## 2. 硬规则

- **验证记录必须真实。** 没跑过的不许写成跑过。跑不了的(例如需要 owner 的线上环境)写进「没有跑」并说明原因。
- **修 bug 必须带测试。** 先写一个能复现 bug 的测试(修之前失败、修之后通过),再修。
  确实无法自动化测试的,在 PR 正文写「无需测试:<具体理由>」,审查者会判断理由是否成立。
- **不许为了过检查而降低检查。** 不删测试、不跳过测试、不放宽断言、不改 `.github/` 来绕过。
  `.github/`、`AGENTS.md`、`CLAUDE.md` 的改动只能来自 owner 明确要求的 Issue。
- **规格文档必须进仓库。** 代码里引用的规格、接口约定,放在 `docs/` 下并提交,不能只存在聊天记录或本机。
- **不编造外部地址。** 节点源 URL、第三方接口地址等,只用 owner 给的或仓库里已有的。
- **不碰别人的分支。** 不往对方的 PR 分支推代码,除非是第 4 节的自动修复流程。
- **不发版。** 打 tag、发 Release 只在 owner 明确要求时做。

## 3. 审查与合并

- 谁写谁不审:`claude/*` 由 owner 审(合并前看一眼 PR 正文和验证记录),`opencode/*` 由 Claude 审。
  不再有自动审查的 GitHub Actions 工作流。
- 审查只给两种结论:`APPROVE` 或 `REQUEST_CHANGES`。只有「不改就不能合」的问题才算 blocking。
  审查要核对:验收标准是否真的满足、正确性、回归风险、bug 修复是否带测试、是否违反本文件。
- main 的必需检查(缺一不可):见下面「本仓库」一节。
- **main 要求「合并前分支必须是最新的」。** 所以先合了 A,B 就必须先把 A 合进自己的分支、
  重新跑完全部检查才能合。**谁后合并,谁负责把冲突和因此出现的失败修好。** 这保证了每次合进 main
  的代码都是和 main 上已有的所有改动一起测过的。

## 4. 失败了怎么办

- CI 红了:PR 的作者负责修。先找根因,不要盲目重跑。
- 审查要求修改:作者按意见修,修完推上去后请审查者再看。有异议就在 PR 里回复说明,不要硬推。
- **同一个 PR 修了 3 次还不过,停手**,在 PR 里写清楚卡在哪里,@owner,等人来决定。不要无限循环。
