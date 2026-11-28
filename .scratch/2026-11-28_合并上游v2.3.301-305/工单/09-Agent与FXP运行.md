# 09: Agent 心跳、上报、探测与 FXP

Status: resolved（2026-11-28 本地实施完成，全部合完后统一测试、单次提交）

**上游来源：** v2.3.301–305

**Blocked by:** 01、06、08

**依据：** [本轮规格](../spec.md)

**What to build:** 合并 `server/agentHeartbeatRoute.ts`、`server/agentReportRoutes.ts`、`server/agentActionCommands.ts`、`agent/main.go`、`agent/gost_additive_sync.go`、`forwardx-fxp/main.go`：探测按目标去重、主机瞬时流量、FXP 增量更新、nftables 计数改到 `forward` 钩子、低延迟出口策略、诊断日志、链路测速细粒度。

- [x] 保留 SNI 分流（PROXY 头、默认去向、按分流器采集来源 IP）、批量命令、安装后命令、首次离线通知
- [x] nftables 改动后 ADR-0009 Docker 共存放行仍成立
- [x] 新增加密端点加入 `AGENT_TUNNEL_PATHS`
- [x] 上游修改的 `server/agentInstallation.fixture.ts` 本地不存在：核对本地等价夹具后迁移相关改动
