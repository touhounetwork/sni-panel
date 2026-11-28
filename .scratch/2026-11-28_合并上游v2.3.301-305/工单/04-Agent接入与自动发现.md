# 04: Agent Token、自动发现与已注册主机鉴权

Status: resolved（2026-11-28 本地实施完成，全部合完后统一测试、单次提交）

**上游来源：** v2.3.301、302

**Blocked by:** 01

**依据：** [本轮规格](../spec.md)

**What to build:** 自动发现（默认关闭）、首次上线时间、批量 Token 兼容列（不恢复 301 批量注册界面）；保留手动新建与重置 Token（决定 5）。

- [x] `configureAgentDiscovery` 首次创建 `enabled=false`
- [x] 合并 `server/routers/agentTokens.ts`、`server/repositories/tokenRepository.ts`、`server/agentRoutes.ts`、`client/src/components/AgentTokenManager.tsx`：保留 `create`、`reset`、`getInstallToken` 和安装后命令
- [x] 已注册主机只要求所属账号启用；未绑定 Token 须启用管理员签发；发现所有者停用或降权后拒绝新注册
- [x] 测试：默认关闭、开关与换密钥、手动新建和重置可用、普通账号已有主机重启注册成功
