你是独立复核者，只读。禁止修改、提交、发布、联网和再次委派。用简体中文 Markdown 返回报告，调用方保存。

仓库：/home/user/sni-panel，分支 main。只复核提交 「SNI 随迁稿」（`git show 「SNI 随迁稿」）。背景：/home/user/sni-panel/.scratch/2026-11-28_合并上游v2.3.301-305/spec.md 决定 11（更换隧道主入口时 SNI 规则迁到新入口）；ADR：/home/user/sni-panel/docs/adr/0001、0002、0005、0007。

重点：
1. server/repositories/tunnelRepository.ts 的 moveTunnelSniRulesToEntry／syncTunnelRuleEntryHosts：按端口整组迁移是否正确；冲突检查（端口策略、普通规则、其他资源 SNI、重复域名、端口占用预留）是否完整；排除自身规则 ID 是否会漏查冲突；整次回滚（事务）与删除旧主机修复（formerHostId 跳过冲突）是否正确；入口组成员上的规则是否被误迁；转发组模板／成员副本是否被排除；PROXY 接收设置、分流器端口是否保持；Agent 刷新是否覆盖新旧入口。
2. server/routers/rules.crud.ts 与 ensureTunnelListenerPortPolicy 的 reservedPorts：是否正确避开出口分流器端口，是否影响其他调用方。
3. 新测试 server/tunnelSniEntryMove.test.ts 与两个测试夹具修改是否只是补齐依赖，是否掩盖缺陷。
每项给出证据，证据不足写「未确认」。最后结论「存在阻塞」「无已发现阻塞」或「证据不足」，注明复核的提交编号。
