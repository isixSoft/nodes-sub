# DB 集成测试（Neon）

用于连真实 Neon（**测试分支/测试库**）验证 pools/pool_store/pools API。默认跳过，不影响现有无 DB 测试。

## 安全规则
- 只使用**测试库** `DATABASE_URL`，不要指向生产库。
- 测试仅创建/删除 `it-` 前缀临时池（不会写 `paid-primary/free-published/free-candidate`）。
- 必须显式设置 `ALLOW_DB_TESTS=1` 才会执行；否则测试会被忽略。
- 不要在仓库/日志中记录 `DATABASE_URL` 明文。

## 运行（PowerShell）
```powershell
cd D:\sources\nodes-sub
$env:DATABASE_URL="postgres://<neon-test-branch-connection-string>"
$env:PUSH_KEY="test-key"
$env:ALLOW_DB_TESTS="1"

deno task migrate:pools
deno test -A --unstable-kv pool_store_db_test.ts routes/pools_db_test.ts

# 免费池实测结果的 SQL(Issue #61):只写一个 example.invalid 假节点,结束时删掉
deno test -A --unstable-kv free/store_checks_db_test.ts
```

## 说明
- 无 `DATABASE_URL` 或无 `ALLOW_DB_TESTS=1` 时，这两个测试会 `ignored`。
- 全量测试（含现有无 DB 测试）：
```powershell
$env:PUSH_KEY="test-key"
deno test -A --unstable-kv
```
