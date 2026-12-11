---
extends: shipping
when: 在本仓库合入已验证的 PR 或处理落栈时。
---

# Shipping 项目适配

- **In** "Resolve the forge, then verify each PR independently before it lands." 保留独立审查与真实验证：由未写该代码的代理按用户方式验证；只有获授权才把 verdict 发到 PR，否则在本地记录。
- **In** "Merge it once its checks pass and its verdict survives." 按 [docs/DEV-WORKFLOW.md](../../docs/DEV-WORKFLOW.md) §2 第 5、6 步及 §5 完成对应档位本地验证与风险分级独立评审后，按 [pstack 项目适配](../../docs/SKILLS.md#pstack-项目适配) 执行已授权合并（无远端 CI，不等待），保留原 head 条件与目标确认。一次明确请求仅授权指定 PR 或链，仍逐个执行并读回实际状态。
- **Replace** "Leave the stack alone while it lands." 普通合并不运行 watcher、loop 或 CI 等待；只有用户明确要求监控时才启用对应 watcher，监控范围仍受本任务授权约束。保留 step 4 的链顺序、retarget/replay、lease 与 pending 取消等状态安全步骤；合并停滞先查原因。
- **In** "Always merge the run's lowest unmerged PR under a service-enforced head condition" 保留真正的合并前 head 条件与合并后状态读回；跳过 CI 等待不等于跳过这两项确认。
