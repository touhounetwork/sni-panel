import { t } from "./index";
import { isPaymentCryptoError } from "../../../shared/paymentErrors";

// Some existing API responses use English instead of the catalog's Chinese
// source text. Normalize only known, exact messages at the presentation layer;
// do not change API errors, match arbitrary substrings, or translate diagnostics.
const messageAliases: Readonly<Record<string, string>> = {
  "User not found": "用户不存在",
  "renewal order requires a plan": "续费订单需要选择套餐",
  "subscription does not exist or is not owned by this user": "订阅不存在或不属于当前用户",
  "renewal plan does not match the target subscription": "续费套餐与当前订阅不一致",
  "cancelled subscriptions cannot be renewed": "已取消的订阅不能续费",
  "administrator-assigned subscriptions must be renewed by an administrator": "管理员分配的订阅需由管理员续费",
};

// Server messages that embed values. Each pattern maps to a catalog key with
// {0}, {1}... in capture order; captured text stays as sent (names, ports).
const messageTemplates: ReadonlyArray<readonly [RegExp, string, ReadonlyArray<number>?]> = [
  [/^无法迁移转发规则 (.+) \(#(\d+)\)：新入口 (.+) 的端口 (\d+) 不可用$/, "无法迁移转发规则 {0} (#{1})：新入口 {2} 的端口 {3} 不可用"],
  // The reason after the colon is itself a server message; translate it too.
  [/^无法迁移 SNI 分流规则 (.+?)：(.+)$/, "无法迁移 SNI 分流规则 {0}：{1}", [1]],
  [/^新入口 (.+) 不允许使用端口 (\d+)$/, "新入口 {0} 不允许使用端口 {1}"],
  [/^新入口 (.+) 的端口 (\d+) 不可用$/, "新入口 {0} 的端口 {1} 不可用"],
  [/^新入口 (.+) 的端口 (\d+) 已被占用$/, "新入口 {0} 的端口 {1} 已被占用"],
  [/^待迁移的 SNI 分流规则中域名 (.+) 重复$/, "待迁移的 SNI 分流规则中域名 {0} 重复"],
  [/^出口 Agent (.+) 已无可用 SNI 分流器端口$/, "出口 Agent {0} 已无可用 SNI 分流器端口"],
  [/^GOST TLS 反向隧道需要将入口和出口 Agent 升级到 (\S+) 或更高版本$/, "GOST TLS 反向隧道需要将入口和出口 Agent 升级到 {0} 或更高版本"],
  [/^GOST TLS 反向隧道需要将入口 Agent 升级到 (\S+) 或更高版本$/, "GOST TLS 反向隧道需要将入口 Agent 升级到 {0} 或更高版本"],
  [/^购买期数必须为 1 至 (\d+) 的整数$/, "购买期数必须为 1 至 {0} 的整数"],
  [/^购买数量必须为 1 至 (\d+) 的整数$/, "购买数量必须为 1 至 {0} 的整数"],
  [/^旧版备份的「双向」计费已按原扣量改为「单向（上下行）」：套餐 (\d+) 个，订阅 (\d+) 个$/, "旧版备份的「双向」计费已按原扣量改为「单向（上下行）」：套餐 {0} 个，订阅 {1} 个"],
];

export function translateNotificationText(message: string): string {
  const discordValidation = /^Discord Token 校验失败 \(HTTP ([1-5]\d{2})\)，原配置未修改$/.exec(message);
  if (discordValidation) return t("Discord Token 校验失败 (HTTP {0})，原配置未修改", [discordValidation[1]]);
  for (const [pattern, key, nested = []] of messageTemplates) {
    const match = pattern.exec(message);
    if (!match) continue;
    const values = match.slice(1).map((value, index) => (nested.includes(index) ? translateNotificationText(value) : value));
    return t(key, values);
  }
  const source = Object.hasOwn(messageAliases, message) ? messageAliases[message] : message;
  const amount = /^(最低|最高)支付金额为 (\d+(?:\.\d+)?)$/.exec(source);
  if (amount) return t(amount[1] === "最低" ? "最低支付金额为 {0}" : "最高支付金额为 {0}", [amount[2]]);
  return t(source);
}

// Only normalize recognizable low-level errors in error toasts. Logs, custom
// Agent/plugin output and user-defined content are not rewritten.
export function translateErrorNotificationText(message: string): string {
  if (isPaymentCryptoError(message)) return t("密钥或证书无法解析，请检查格式或联系管理员查看日志。");
  if (/^(?:fetch failed|Failed to fetch|NetworkError when attempting to fetch resource\.|Load failed)$/.test(message)) {
    return t("网络请求失败，请检查连接后重试。");
  }
  if (/^(?:Unknown error|Internal server error|INTERNAL_SERVER_ERROR)$/i.test(message)) {
    return t("操作失败，请稍后重试或联系管理员查看日志。");
  }
  return translateNotificationText(message);
}
