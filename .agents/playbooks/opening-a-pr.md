---
extends: opening-a-pr
when: 在本仓库准备提交、推送或开 PR 时。
---

# Opening a PR 项目适配

- **Replace** "Work from a git worktree off trunk, and keep unrelated work out of it." 按 [docs/DEV-WORKFLOW.md](../../docs/DEV-WORKFLOW.md) §2 使用或复用 `.claude/worktrees/<slug>`，脏树按 §2 撤销与续做规则处理（不执行 reset-hard 或重建），并隔离无关改动；操作前仍须确认本任务写入代理已结束并用 `git status` 核对工作树。
- **Replace** "Rebase into small, landable commits." 提交、push 与 PR 授权边界按 [pstack 项目适配](../../docs/SKILLS.md#pstack-项目适配) 与 [docs/DEV-WORKFLOW.md](../../docs/DEV-WORKFLOW.md) §2 第 6 步分别判断（commit 不推导 push/PR），仅在授权内整理可落地提交。
- **Replace** "Run `/deslop` over the diff before commit." 验证与风险分级评审按 [docs/DEV-WORKFLOW.md](../../docs/DEV-WORKFLOW.md) §2 第 5、6 步执行（不强制额外重构）；PR 标题、说明与提交信息使用中文。
