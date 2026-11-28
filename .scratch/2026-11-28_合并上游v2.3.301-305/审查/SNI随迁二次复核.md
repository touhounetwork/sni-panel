复核提交：「SNI 随迁修补」。

1. **P1：已正确解决。**  
   对含启用规则的待迁端口组，[迁移代码](/home/user/sni-panel/server/repositories/tunnelRepository.ts:818)仅将共享候选中实际 `hostId` 等于新主入口的规则加入排除名单，随后调用 `reserveSpecificHostPort` 和 `isPortUsedOnHost`，不再因入口组其他成员上的共享规则跳过检查。纯内存 SQL 探针确认：另一隧道占用新入口端口时拒绝迁移，实际执行占用检查；已有临时预留时同样拒绝。全禁用组沿用既有的不预留行为。

2. **排除共享规则未发现漏查其他占用，也未发现正常共享被误拒。**  
   [共享候选](/home/user/sni-panel/server/sniEntryPort.ts:96)限定同端口、同隧道的启用 SNI 规则；普通规则、其他资源 SNI 和重复域名在排除共享监听前检查。[占用查询](/home/user/sni-panel/server/repositories/tunnelRepository.ts:2229)仍独立检查其他规则、分流器及隧道监听。探针确认：新入口已有同隧道、不同域名的 SNI 规则时迁移成功；同时存在另一隧道监听、另一分流器、普通规则或其他资源 SNI 时仍被拒绝。正常修改路径也[禁止入口与出口相同](/home/user/sni-panel/server/routers/tunnels.ts:1423)，未发现因排除共享规则而漏掉自身出口监听的有效配置场景。

3. **P2：已正确解决。**  
   [新增集合检查](/home/user/sni-panel/server/repositories/tunnelRepository.ts:810)在排除整组 ID 查询之前，逐条检查待迁组内规范化域名，包含禁用规则。[规范化函数](/home/user/sni-panel/shared/sni.ts:32)统一处理大小写、首尾空白及尾点。探针确认上述等价域名和重复 `*` 均被拒绝，且未更新规则；不同源端口上的同名域名仍允许迁移。

4. **删除旧主机修复路径仍正确。**  
   [旧主机筛选](/home/user/sni-panel/server/repositories/tunnelRepository.ts:736)保留 `formerHostId` 限制；[冲突处理](/home/user/sni-panel/server/repositories/tunnelRepository.ts:846)仍跳过整个端口组。留下的规则继续被[删除依赖检查](/home/user/sni-panel/server/hostDeletion.ts:28)发现并阻止删除。探针确认：占用冲突组留在旧主机，其他端口可迁移，解除冲突后重试成功；组内重复域名也会保留整组。

5. **新增测试确实覆盖原 P1、P2，但覆盖范围有限。**  
   [P1 测试](/home/user/sni-panel/server/tunnelSniEntryMove.test.ts:74)构造入口组成员共享规则与新入口上的另一隧道监听，断言拒绝迁移且规则位置不变；旧逻辑会跳过检查，无法满足断言。[P2 测试](/home/user/sni-panel/server/tunnelSniEntryMove.test.ts:88)构造大小写不同的同名域名，并匹配新增查重错误，直接覆盖原缺口。测试未覆盖已有新入口共享监听的成功路径、临时预留、尾点、重复 `*` 及跨旧主机重复域名；本次内存探针补查了这些边界。P2 测试未单独断言规则保持原状。

本次仅只读检查并执行了 12 组纯内存 SQLite 探针，使用提取的生产迁移、状态判断、占用查询和预留代码，替换事务及外围依赖。会写临时文件的仓库测试未运行，其完整通过状态及真实 Agent 生效情况均为「未确认」。

**结论：无已发现阻塞。复核提交：「SNI 随迁修补」。**