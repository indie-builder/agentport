---
extends: feature
when: 在本仓库实现新功能或修改行为时。
---

# Feature 项目适配

- **In** "Delegate code-writing to a subagent" 保留 model、scope、验收与 arena 规则；子代理工作区改按 [pstack 项目适配](../../docs/SKILLS.md#pstack-项目适配) 与 [docs/DEV-WORKFLOW.md](../../docs/DEV-WORKFLOW.md) §2 执行：默认共享当前任务树按文件边界并行，确需隔离时再建于 `.claude/worktrees/<slug>`。
- **In** "Commit liberally." 按 [pstack 项目适配](../../docs/SKILLS.md#pstack-项目适配) 与 [docs/DEV-WORKFLOW.md](../../docs/DEV-WORKFLOW.md) §2 第 6 步替换为：未获本任务明确 commit 授权时停在已验证的未提交差异，继续完成 review 与验证。
- **Replace** "Rebase into small, ordered commits. Stack follow-ups. Use the **sequence-verifiable-units** principle skill, building, verifying, and committing each small unit before the next." 每个单元仍先构建、验证再进入下一个；提交、rebase、push 与 PR 授权边界统一见 [pstack 项目适配](../../docs/SKILLS.md#pstack-项目适配) 与 [opening-a-pr](./opening-a-pr.md)（commit 不推导 push/PR）。
