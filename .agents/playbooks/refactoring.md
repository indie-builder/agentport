---
extends: refactoring
when: 在本仓库做行为保持的结构性改动时。
---

# Refactoring 项目适配

- **Replace** "Pin the behavior contract first." 先用 **how** 技能定位受影响子系统与当前行为，再用获准的现有测试、快照、等价性脚本或真实运行证据固定契约。Type check 与 lint 仍不能作为等价证明。
- **Replace** "Rebase into small ordered commits. A subtraction commit, then the reshape, then any follow-on cleanup. Shape them with the **sequence-verifiable-units** principle skill, so each behavior-preserving slice stays green before the next. Run **Opening a PR**." 结构改动仍逐片保持 green 并验证等价性，不扩新功能；提交、rebase、push 与 PR 授权边界统一见 [pstack 项目适配](../../docs/SKILLS.md#pstack-项目适配) 与 [opening-a-pr](./opening-a-pr.md)（commit 不推导 push/PR）。
