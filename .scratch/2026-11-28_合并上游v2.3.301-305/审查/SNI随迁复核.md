复核提交：「SNI 随迁稿」。已对照决定 11 及 ADR-0001、0002、0005、0007。发现两项问题，其中第一项构成阻塞。

1. **[P1] 入口组成员上的共享规则，会使新主入口跳过占用及预留检查。**

   [迁移逻辑](/home/user/sni-panel/server/repositories/tunnelRepository.ts:811) 只要发现任何 `shareableRuleIds`，就设置 `sharesExistingListener`；随后[跳过整个预留分支](/home/user/sni-panel/server/repositories/tunnelRepository.ts:822)，连带跳过 `isPortUsedOnHost`。

   但这些共享规则来自[主入口及启用入口组成员的汇总](/home/user/sni-panel/server/sniEntryPort.ts:78)，不保证监听位于新主入口。

   具体场景：待迁规则位于 A；同隧道另一个域名留在入口组成员 C，均使用 443；改主入口为 B，而 B 的 443 已被另一隧道监听占用。C 上的规则让共享判断成立，B 上的隧道监听又不属于普通规则检查范围，最终允许迁移，产生监听冲突。临时端口预留同样会被绕过。

   纯内存执行提交中的迁移函数及状态判断函数、替换数据库依赖后，确认该场景迁移成功，**占用检查次数为 0、预留次数为 0**。数据库集成复现未确认。

   应始终核查新主入口实际占用和预留，不能用其他入口成员的共享资格替代。

2. **[P2] 排除整组规则 ID 后，没有检查待迁组内部的重复域名。**

   [代码](/home/user/sni-panel/server/repositories/tunnelRepository.ts:804) 对每条规则都排除整组 ID；[重复域名查询](/home/user/sni-panel/server/sniEntryPort.ts:90) 因而看不到组内其他规则，迁移前也没有建立规范化域名集合检查。

   如果历史遗留的不同旧主机上存在同隧道、同端口、同域名规则，函数会把它们合并到新入口，而非按决定 11 拒绝；重复 `*` 也有同类问题。纯内存探针确认两条同域名规则均被迁移。正常创建路径能否产生这种遗留状态未确认，因此列为历史配置防护缺口。

   应在整组排除数据库查询之前，单独检查组内规范化域名唯一性。

其余重点的核查结果如下：

| 项目 | 结果与证据 |
|---|---|
| 按端口整组迁移 | 已确认按 `sourcePort` 分组，包含禁用规则；写入前检查整组，见[分组及迁移](/home/user/sni-panel/server/repositories/tunnelRepository.ts:798)。上述两项缺口仍适用。 |
| 端口策略、普通规则、其他资源 SNI | 已确认存在入口主机策略检查；复用的[状态断言](/home/user/sni-panel/server/sniEntryPort.ts:194) 检查启用普通规则、其他资源 SNI，并检查含禁用规则在内的重复域名。 |
| 整次回滚 | 静态确认：隧道修改有[外层事务](/home/user/sni-panel/server/routers/tunnels.ts:1352)，迁移异常向外传播；[嵌套事务共用外层事务](/home/user/sni-panel/server/dbRuntime.ts:864)，预留通过事务结束回调释放。数据库实测未确认。 |
| 删除旧主机修复 | 已确认 `formerHostId` 限定旧主机，冲突时[跳过整个端口组](/home/user/sni-panel/server/repositories/tunnelRepository.ts:831)。保留的规则会进入[删除依赖检查](/home/user/sni-panel/server/hostDeletion.ts:27)，阻止删除；第一项漏检也会影响这条路径。 |
| 入口组成员规则 | [查询条件](/home/user/sni-panel/server/repositories/tunnelRepository.ts:741) 排除当前入口组成员主机上的规则，不会随主入口误迁；该排除也覆盖禁用成员。 |
| 转发组模板及成员副本 | [基础过滤](/home/user/sni-panel/server/repositories/tunnelRepository.ts:706) 排除模板、组关联字段及成员 `ruleId` 引用，未发现误迁。 |
| PROXY 接收设置、出口分流器端口 | [迁移写入](/home/user/sni-panel/server/repositories/tunnelRepository.ts:835) 仅改变 `hostId`、`isRunning`；正常修改流程的 PROXY 设置仍由[隧道配置同步](/home/user/sni-panel/server/repositories/tunnelRepository.ts:890)。单独更换主入口不会触发出口端口重分配。真实 Agent 生效未确认。 |
| Agent 刷新 | 正常修改在提交后刷新[新旧入口及迁移涉及主机](/home/user/sni-panel/server/routers/tunnels.ts:1938)；删除修复也刷新[迁移返回的新旧主机](/home/user/sni-panel/server/repositories/tunnelRepository.ts:853)。实际送达未确认。 |
| `reservedPorts` 修复 | [SNI 调用方](/home/user/sni-panel/server/routers/rules.crud.ts:277) 传入当前分流器端口，经[新增参数透传](/home/user/sni-panel/server/repositories/tunnelRepository.ts:1427)到已有分配器；[旧端口复用及重新分配](/home/user/sni-panel/server/repositories/tunnelRepository.ts:1255)都会避开它。参数可选，未传入的其他调用方行为保持原样。 |

新增测试确实覆盖普通规则冲突、其他资源 SNI 冲突、普通规则随 SNI 回滚、禁用 SNI 随迁、分流器端口保留及删除修复，见[测试主体](/home/user/sni-panel/server/tunnelSniEntryMove.test.ts:36)。但缺少上述两个失败场景，以及端口策略、临时预留、入口组、模板副本和 PROXY 保持验证。

测试还有两个证据边界：它先独立更新隧道主入口，再调用同步函数，**没有验证隧道主入口本身随失败回滚**；“刷新新旧 Agent”的断言实际只检查返回主机 ID，没有观察刷新调用。

两个测试夹具修改未发现削弱断言或掩盖生产缺陷：

- [分页夹具](/home/user/sni-panel/client/src/pages/TunnelsForwardGroupsPagination.test.tsx:66) 注入真实 `tunnelDirection` 模块，补齐页面导入依赖。
- [Token 浏览器夹具](/home/user/sni-panel/client/src/components/AgentTokenManager.browser.test.ts:36) 补齐确认弹窗 Provider 和默认关闭的发现接口，与[组件调用](/home/user/sni-panel/client/src/components/AgentTokenManager.tsx:456)一致；原有错误、取消及确认断言保留。发现开关自身行为未由该固定返回夹具验证。

本次保持只读，未修改、提交、发布或联网。仅运行纯内存探针；会写临时文件和 SQLite 的仓库测试未运行，其通过状态未确认。

**结论：存在阻塞。复核提交：「SNI 随迁稿」。**