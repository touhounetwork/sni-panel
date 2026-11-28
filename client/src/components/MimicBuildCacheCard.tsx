import { Cpu, RefreshCw } from "lucide-react";
import { t as translateText } from "@/i18n";
import { trpc } from "@/lib/trpc";
import { toast } from "@/lib/localizedToast";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";

function formatSize(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "-";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function formatTime(value: string | null) {
  if (!value) return "-";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "-" : date.toLocaleString();
}

function statusBadge(status: string): { label: string; variant: "default" | "secondary" | "destructive" | "outline" } {
  if (status === "pending") return { label: translateText("待批准"), variant: "secondary" };
  if (status === "approved") return { label: translateText("已批准"), variant: "default" };
  if (status === "changed") return { label: translateText("内容已变化"), variant: "destructive" };
  return { label: translateText("已损坏"), variant: "destructive" };
}

/**
 * Mimic 编译缓存审批：主机上传的内核模块和 CLI 先进入待批准，
 * 管理员核对来源 Token、内核、架构、大小和 SHA-256 后批准，其他主机才会下载。
 */
export function MimicBuildCacheCard() {
  const utils = trpc.useUtils();
  const confirmDialog = useConfirmDialog();
  const query = trpc.mimicCache.list.useQuery(undefined, { refetchOnWindowFocus: false });
  const approve = trpc.mimicCache.approve.useMutation({
    onSuccess: async () => {
      toast.success(translateText("已批准，其他主机安装时将直接下载"));
      await utils.mimicCache.list.invalidate();
    },
    onError: (error) => toast.error(error.message),
  });
  const remove = trpc.mimicCache.delete.useMutation({
    onSuccess: async () => {
      toast.success(translateText("缓存条目已删除"));
      await utils.mimicCache.list.invalidate();
    },
    onError: (error) => toast.error(error.message),
  });
  const entries = query.data || [];

  const handleApprove = async (entry: (typeof entries)[number]) => {
    if (!entry.sha256) return;
    const confirmed = await confirmDialog({
      title: translateText("批准 Mimic 编译产物"),
      description: translateText("批准后，同内核、同架构的主机安装 Mimic 时会直接下载并以 root 加载此产物。请确认来源可信。SHA-256：{0}", [entry.sha256]),
      confirmText: translateText("批准"),
    });
    if (confirmed) approve.mutate({ id: entry.id, sha256: entry.sha256 });
  };

  const handleDelete = async (entry: (typeof entries)[number]) => {
    const confirmed = await confirmDialog({
      title: translateText("删除缓存条目"),
      description: translateText("删除后，下一台同内核主机会在本机编译并重新上传，需要再次批准。"),
      confirmText: translateText("删除"),
      tone: "destructive",
    });
    if (confirmed) remove.mutate({ id: entry.id });
  };

  return (
    <Card className="border-border/40 bg-card/60 backdrop-blur-md">
      <CardHeader>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <CardTitle className="flex items-center gap-2 text-base">
              <Cpu className="h-4 w-4 text-primary" />{translateText("Mimic 编译缓存")}</CardTitle>
            <CardDescription>{translateText("主机本机编译的 Mimic 产物会上传到面板，批准后同内核主机安装时直接下载；未批准时照常本机编译。")}</CardDescription>
          </div>
          <Button type="button" size="sm" variant="outline" className="shrink-0" disabled={query.isFetching}
            onClick={() => void query.refetch()}>
            <RefreshCw className="h-3.5 w-3.5" />{translateText("刷新")}</Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {query.isLoading ? (
          <p className="text-sm text-muted-foreground">{translateText("加载中...")}</p>
        ) : entries.length === 0 ? (
          <p className="text-sm text-muted-foreground">{translateText("暂无缓存条目")}</p>
        ) : entries.map((entry) => {
          const status = statusBadge(entry.status);
          const target = entry.kind === "kmod"
            ? translateText("内核模块 · {0}", [entry.kernelRelease || "-"])
            : entry.kind === "cli" ? translateText("命令行程序 · {0}", [entry.libc || "-"]) : "-";
          const source = entry.sourceKnown
            ? [
              entry.sourceDescription || translateText("未填写描述"),
              entry.sourceTokenRecordId ? translateText("Token ID {0}", [entry.sourceTokenRecordId]) : translateText("主机 Token"),
              entry.sourceHostNames.length ? entry.sourceHostNames.join("、") : translateText("尚未绑定主机"),
            ].join(" · ")
            : translateText("来源 Token 已删除或已失效");
          return (
            <div key={entry.id} className="space-y-2 rounded-lg border border-border/40 bg-muted/20 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <Badge variant={status.variant}>{status.label}</Badge>
                  <span className="break-all text-sm font-medium">{target}</span>
                </div>
                <div className="flex shrink-0 gap-2">
                  {entry.status === "pending" && (
                    <Button type="button" size="sm" disabled={approve.isPending} onClick={() => void handleApprove(entry)}>
                      {translateText("批准")}</Button>
                  )}
                  <Button type="button" size="sm" variant="outline" disabled={remove.isPending} onClick={() => void handleDelete(entry)}>
                    {translateText("删除")}</Button>
                </div>
              </div>
              <div className="grid gap-1 text-xs text-muted-foreground sm:grid-cols-2">
                <p className="break-words">{translateText("来源：{0}", [source])}</p>
                <p>{translateText("版本 {0} · 架构 {1} · 变体 {2}", [entry.version || "-", entry.arch || "-", entry.hack || "-"])}</p>
                <p>{translateText("大小：{0}", [formatSize(entry.size)])}</p>
                <p>{translateText("上传时间：{0}", [formatTime(entry.uploadedAt)])}</p>
                <p className="break-all font-mono sm:col-span-2">SHA-256: {entry.sha256 || "-"}</p>
                {entry.status === "changed" && entry.actualSha256 && (
                  <p className="break-all font-mono text-destructive sm:col-span-2">{translateText("当前文件 SHA-256：{0}", [entry.actualSha256])}</p>
                )}
              </div>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
