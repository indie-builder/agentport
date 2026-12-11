---
extends: pause-safely
when: 用户明确要求暂停并保存进度时。
---

# Pause safely 项目适配

- **Replace** "Make the work durable." 按 [docs/DEV-WORKFLOW.md](../../docs/DEV-WORKFLOW.md) §3 留存 pstack 原生 checkpoint 并结合实际 Git 状态续做（不建固定任务记录目录）；`wip:` 提交同样受 [pstack 项目适配](../../docs/SKILLS.md#pstack-项目适配) 提交授权约束，未授权时保留 diff 并在状态说明写清。
