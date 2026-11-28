# 05: Mimic 安装瘦身、修复服务与需批准的面板缓存

Status: resolved（2026-11-28 本地实施完成，全部合完后统一测试、单次提交）

**上游来源：** v2.3.301、302

**Blocked by:** 01、04

**依据：** [本轮规格](../spec.md)

**What to build:** `scripts/install-mimic.sh` 瘦身、`forwardx-mimic-repair.service`、`--mimic y/n`、`server/mimicBuildCache.ts` 加批准（决定 4、10）。

- [x] 上传落为待批准；同 ID 已存在返回 409，并发上传不覆盖
- [x] 元数据记录 `approved`、`approvedSha256`、来源 Token ID；下载只给已批准且 SHA-256 一致的产物，元数据缺失或损坏不可下载
- [x] 管理员接口与页面：列出（来源 Token 描述、ID、绑定主机名或「尚未绑定主机」，内核、架构、大小、SHA-256、上传时间）、批准、删除
- [x] 测试：未批准不可下载、批准后可下载、不可覆盖、内容被替换后失效
