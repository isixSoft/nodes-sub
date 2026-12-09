# 项目状态

> 这一页回答"现在做到哪了"。任务明细以 GitHub Issues 为准,这里只记结论。
> 规则(见 AGENTS.md):一个 Issue 完成、且改变了下面的内容时,在同一个 PR 里更新对应的行。

最后更新:2026-12-09

## 当前目标

- v1.0.2 发布验收清单:由 owner 确认后拆成 Issue。

## 进行中

| Issue | 内容 | 负责 | 状态 |
| --- | --- | --- | --- |
| #31 | 订阅合并 0 条时回退 KV | Claude | PR 已开,等 #32(PR 36)先合 |
| #41 | `PATCH /pools/{poolId}` 修改池的 URL 过滤规则(规格见 POOL_MVP_SPEC 4.2) | Claude | PR 已开,待 owner 合并 + 线上冒烟 |
| #42 | P-013 多池链路端到端测试(发布 → 合并 → /l 输出,内存后端,只加测试) | Claude | PR 已开,等 PR 36、38、45 先合 |
| #43 | P-014 现有链路兼容回归测试(/config /push /free/* /l /switch 后台保存;无 DB + 内存池两种情况,只加测试) | Claude | PR 已开,等 PR 36、38、45、47 先合 |
| #44 | 多池 MVP 上线手册 `docs/DEPLOY_POOL_MVP.md`(环境变量、Neon 建表/种子、上线顺序、冒烟 curl、回滚;只写文档) | Claude | PR 已开,等 PR 36、37、38、45、46、47、48 先合;按手册线上走一遍归 owner |

## 已知问题

- 见 Issues 中带 `bug` 标签的条目,以及根目录 KNOWN_ISSUES.md。
