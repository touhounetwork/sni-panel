#!/usr/bin/env bash
# Root-only check of the Agent connection limit nftables plans.
#
# Every firewall change happens inside a fresh network namespace (unshare --net);
# the tests refuse to run if they share the host namespace, so the host's
# nftables rules are never read or modified.
#
# Usage (from any directory):
#   sudo bash scripts/test-connection-limits-root.sh
#
# The test binary is compiled as the invoking user (SUDO_USER), so root needs
# neither Go nor write access to the module cache.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "[错误] 需要 root：sudo bash $0" >&2
  exit 1
fi
for tool in nft unshare ip; do
  command -v "$tool" >/dev/null 2>&1 || { echo "[错误] 缺少命令：$tool（nftables / util-linux / iproute2）" >&2; exit 1; }
done

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
builder="${SUDO_USER:-}"
work="$(mktemp -d)"
chmod 755 "$work"
if [ -n "$builder" ] && [ "$builder" != "root" ]; then chown "$builder" "$work"; fi
trap 'rm -rf "$work"' EXIT
bin="$work/agent.test"

echo "== 1/3 编译 Agent 测试程序"
if [ -n "$builder" ] && [ "$builder" != "root" ]; then
  # Run go as the normal user with that user's PATH and caches.
  sudo -u "$builder" -H bash -lc 'cd "$1/agent" && go test -c -o "$2" .' _ "$repo" "$bin"
else
  command -v go >/dev/null 2>&1 || { echo "[错误] 以 root 直接运行时需要 go；建议改用 sudo 从普通用户运行" >&2; exit 1; }
  (cd "$repo/agent" && go test -c -o "$bin" .)
fi

echo "== 2/3 nftables 基本行为：非空链必须先 flush 才能 delete（隔离命名空间）"
unshare --net bash -s <<'EOF'
set -eu
nft -f - <<'NFT'
add table inet fwx_probe
add chain inet fwx_probe c
add rule inet fwx_probe c ct count over 4 ct state new counter drop
NFT
if printf 'delete chain inet fwx_probe c\n' | nft -f - 2>/dev/null; then
  echo "   本机 nft 允许直接删除非空链（旧写法在此内核上不会失败）"
  # Recreate the non-empty chain so the flush-then-delete path is still exercised.
  nft add chain inet fwx_probe c
  nft add rule inet fwx_probe c ct count over 4 ct state new counter drop
else
  echo "   直接删除非空链失败（符合预期，说明需要先 flush）"
fi
printf 'flush chain inet fwx_probe c\ndelete chain inet fwx_probe c\n' | nft -f -
if nft list chain inet fwx_probe c >/dev/null 2>&1; then
  echo "   [失败] 先 flush 再 delete 后链仍存在" >&2
  exit 1
fi
echo "   先 flush 再 delete：成功"
nft delete table inet fwx_probe
EOF

echo "== 3/3 连接数限制隔离测试（TCP/UDP、IPv4/IPv6、改阈值、移除其中一个用户）"
cd "$repo/agent"
FORWARDX_TEST_CONNECTION_LIMITS=1 "$bin" \
  -test.run '^TestConnectionLimits(NetworkNamespace|RetireUserNetworkNamespace)$' \
  -test.v -test.timeout 180s

echo
echo "全部通过。请把以上完整输出发回。"
