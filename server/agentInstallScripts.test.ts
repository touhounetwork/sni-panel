import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import test from "node:test";

import { generateInstallScript } from "./agentInstallScripts";
import { hardenManagedServiceUnit } from "./agentActionCommands";

function scriptSection(script: string, start: string, end: string) {
  const startIndex = script.indexOf(start);
  const endIndex = script.indexOf(end, startIndex + start.length);
  assert.notEqual(startIndex, -1, `missing script section start: ${start}`);
  assert.notEqual(endIndex, -1, `missing script section end: ${end}`);
  return script.slice(startIndex, endIndex);
}

test("Mimic install choice prompts only when needed and reaches the child installer", t => {
  const bash = ["bash", "C:/Program Files/Git/bin/bash.exe"].find(candidate =>
    spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 5000 }).status === 0);
  if (!bash) { t.skip("Bash unavailable for shell execution tests"); return; }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-mimic-choice-"));
  const generated = generateInstallScript("https://panel.example.com");
  const helpers = scriptSection(generated, "install_mimic_optional() {", "panel_asset_url() {")
    .replaceAll("-r /dev/tty", '-r "$MOCK_TTY"')
    .replaceAll("exec 3<>/dev/tty", 'exec 3< "$MOCK_TTY"')
    .replaceAll(">&3", ">/dev/null");
  const terminal = path.join(directory, "tty"), resultFile = path.join(directory, "result");
  const run = (choice: string, answer: string | null) => {
    fs.rmSync(resultFile, { force: true });
    if (answer === null) fs.rmSync(terminal, { force: true });
    else fs.writeFileSync(terminal, `${answer}\n`);
    return spawnSync(bash!, ["-s"], {
      input: `set -eu
${helpers}
mimic_target_ready() { return 1; }
mimic_loaded() { return 1; }
github_url() { printf '%s' "$1"; }
curl() {
  local output=''
  while [ "$#" -gt 0 ]; do
    if [ "$1" = -o ]; then output="$2"; shift 2; else shift; fi
  done
  printf '%s\\n' 'printf "%s\\n" "$FORWARDX_INSTALL_MIMIC" > "$TEST_RESULT"' > "$output"
}
prompt_install_mimic
`, encoding: "utf8", timeout: 15000,
      env: { ...process.env, MSYS_NO_PATHCONV: "1", FORWARDX_INSTALL_MIMIC: choice,
        MOCK_TTY: terminal.replace(/\\/g, "/"), TEST_RESULT: resultFile.replace(/\\/g, "/"),
        FORWARDX_MIMIC_VERSION: "0.7.1", GITHUB_ACCELERATOR_ENABLED: "false", GITHUB_ACCELERATOR_URL: "",
        FORWARDX_CURL_CONNECT_TIMEOUT: "15", FORWARDX_CURL_LOW_SPEED_LIMIT: "1024", FORWARDX_CURL_ASSET_LOW_SPEED_TIME: "60" },
    });
  };
  try {
    for (const [choice, answer, shouldInstall] of [
      ["yes", null, true], ["no", "Y", false], ["ask", "Y", true], ["ask", "", false], ["ask", null, false],
    ] as const) {
      const result = run(choice, answer);
      assert.equal(result.status, 0, `${choice}/${answer}: ${result.stderr}`);
      assert.equal(fs.existsSync(resultFile), shouldInstall, `${choice}/${answer}`);
      if (shouldInstall) assert.equal(fs.readFileSync(resultFile, "utf8").trim(), "yes", "source-build child must inherit approval even after interactive confirmation");
      if (choice !== "ask") assert.doesNotMatch(result.stdout, /默认不安装/);
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("only explicit installation rotates identity; normal upgrades preserve retirement", () => {
  const script = generateInstallScript("https://panel.example.com");
  const install = scriptSection(script, "do_install() {", "do_upgrade() {");
  const upgrade = scriptSection(script, "do_upgrade() {", "# ============ 入口 ============");
  assert.match(install, /rm -f "\$CONFIG_DIR\/installation\.json"/);
  assert.doesNotMatch(upgrade, /rm -f "\$CONFIG_DIR\/installation\.json"/);
});

test("install and upgrade provision optional conntrack and verify persistent source accounting", () => {
  const script = generateInstallScript("https://panel.example.com");
  const packages = scriptSection(script, "install_conntrack_optional() {", "persist_source_accounting_setting() {");
  assert.match(packages, /apt-get install -y -qq conntrack/);
  for (const manager of ["dnf", "yum", "zypper", "apk", "pacman"]) {
    assert.match(packages, new RegExp(`${manager}[^\\n]*conntrack-tools`));
  }
  assert.match(packages, /APK SOCKS downloads are unsupported; not downloading conntrack directly/);
  assert.match(packages, /Agent 将继续安装/);
  const deps = scriptSection(script, "install_deps() {", "install_realm() {");
  assert.match(deps, /\n  install_conntrack_optional\n/);
  const install = scriptSection(script, "do_install() {", "do_upgrade() {");
  const upgrade = scriptSection(script, "do_upgrade() {", "# ============ 入口 ============");
  assert.match(install, /\n  ensure_source_accounting\n/);
  assert.match(upgrade, /\n    install_deps\n    ensure_source_accounting\n/);
  assert.doesNotMatch(install, /sysctl -p|内核参数就绪/);
  const verify = scriptSection(script, "ensure_source_accounting() {", "install_deps() {");
  assert.match(verify, /modprobe nf_conntrack/);
  assert.match(verify, /sysctl -w net.netfilter.nf_conntrack_acct=1/);
  assert.equal((verify.match(/sysctl -n net.netfilter.nf_conntrack_acct/g) || []).length, 2);
  assert.match(verify, /\/etc\/sysctl.d\/99-forwardx-source-accounting.conf/);
  assert.match(verify, /\/etc\/modules-load.d\/forwardx-source-accounting.conf/);
  assert.doesNotMatch(verify, /conntrack -(?:F|D)|systemctl restart|reboot/);
});

test("source accounting shell enables, reads back and persists, while restricted kernels only warn", t => {
  const bash = ["bash", "C:/Program Files/Git/bin/bash.exe"].find(candidate =>
    spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 5000 }).status === 0);
  if (!bash) { t.skip("Bash unavailable for shell execution tests"); return; }
  const generated = generateInstallScript("https://panel.example.com");
  const syntax = spawnSync(bash, ["-n"], { input: generated, encoding: "utf8", timeout: 10000 });
  assert.equal(syntax.status, 0, syntax.stderr);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-accounting-"));
  try {
    const shellDirectory = directory.replace(/\\/g, "/");
    const script = generateInstallScript("https://panel.example.com");
    const helpers = scriptSection(script, "persist_source_accounting_setting() {", "install_deps() {")
      .replaceAll("/etc/sysctl.d", `${shellDirectory}/sysctl.d`)
      .replaceAll("/etc/modules-load.d", `${shellDirectory}/modules-load.d`);
    const harness = `
      sysctl() {
        if [ "$1" = "-n" ]; then cat "$TEST_DIR/state"; return 0; fi
        printf 'write\\n' >> "$TEST_DIR/writes"
        if [ "$TEST_MODE" = "denied" ]; then echo 'permission denied' >&2; return 1; fi
        if [ "$TEST_MODE" != "ineffective" ]; then printf '1' > "$TEST_DIR/state"; fi
      }
      modprobe() { return 0; }
      ${helpers}
      ensure_source_accounting
      ensure_source_accounting
      echo 'INSTALL_CONTINUED'
    `;
    for (const mode of ["success", "denied", "ineffective"]) {
      fs.writeFileSync(path.join(directory, "state"), "0");
      fs.writeFileSync(path.join(directory, "writes"), "");
      const result: SpawnSyncReturns<string> = spawnSync(bash, ["-e", "-s"], { input: harness, encoding: "utf8", timeout: 10000,
        env: { ...process.env, TEST_DIR: shellDirectory, TEST_MODE: mode } });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.match(result.stdout, /INSTALL_CONTINUED/);
      if (mode === "success") {
        assert.match(result.stdout, /已验证 nf_conntrack_acct=1/);
        assert.equal(fs.readFileSync(path.join(directory, "sysctl.d/99-forwardx-source-accounting.conf"), "utf8"), "net.netfilter.nf_conntrack_acct=1\n");
        assert.equal(fs.readFileSync(path.join(directory, "modules-load.d/forwardx-source-accounting.conf"), "utf8"), "nf_conntrack\n");
        assert.equal(fs.readFileSync(path.join(directory, "writes"), "utf8"), "write\n", "already-enabled accounting is not repeatedly changed");
      } else {
        assert.match(result.stdout, /来源流量计数未开启/);
        assert.doesNotMatch(result.stdout, /已验证 nf_conntrack_acct=1/);
      }
    }
    // Persistence failure must not hide that the live setting succeeded.
    fs.writeFileSync(path.join(directory, "state"), "1");
    const failure = spawnSync(bash, ["-e", "-s"], { input: `${helpers}\nsysctl() { printf '1'; }\npersist_source_accounting_setting() { return 1; }\nensure_source_accounting\necho INSTALL_CONTINUED`,
      encoding: "utf8", timeout: 10000, env: { ...process.env, TEST_DIR: shellDirectory } });
    assert.equal(failure.status, 0, failure.stderr);
    assert.match(failure.stdout, /启动配置保存失败/);
    assert.match(failure.stdout, /INSTALL_CONTINUED/);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("Agent uninstall removes pre-DNAT limit hooks with full selectors before deleting counter chains", () => {
  const script = generateInstallScript("https://panel.example.com");
  assert.match(script, /for BASE in PREROUTING OUTPUT; do/);
  assert.match(script, /grep -E -- "-j FWX_PD_\[0-9a-f\]\{20\}\$"/);
  assert.match(script, /FWX_P\[DC\]_\[0-9a-f\]\{20\}/);
  assert.match(script, /\$BIN -w 5 -t mangle \$RULE/);
  const flush = script.indexOf('for CH in $LIMIT_CHAINS; do $BIN -w 5 -t mangle -F');
  const remove = script.indexOf('for CH in $LIMIT_CHAINS; do $BIN -w 5 -t mangle -X');
  assert.ok(flush > 0 && remove > flush);
});

test("panel GitHub accelerator settings reach the Mimic installer", () => {
  const script = generateInstallScript("https://panel.example.com", {
    githubAcceleratorEnabled: true,
    githubAcceleratorUrl: "https://proxy.example.com/",
  });

  assert.match(script, /GITHUB_ACCELERATOR_DEFAULT_ENABLED="true"/);
  assert.match(script, /GITHUB_ACCELERATOR_DEFAULT_URL='https:\/\/proxy\.example\.com'/);
  assert.match(
    script,
    /GITHUB_ACCELERATOR_ENABLED="\$GITHUB_ACCELERATOR_ENABLED" GITHUB_ACCELERATOR_URL="\$GITHUB_ACCELERATOR_URL" FORWARDX_MIMIC_VERSION=/,
  );
});

test("GitHub entry script preserves panel defaults unless explicitly overridden", () => {
  const script = fs.readFileSync(path.join(process.cwd(), "scripts/install-agent.sh"), "utf8");

  assert.match(script, /GITHUB_ACCELERATOR_URL="\$\{GITHUB_ACCELERATOR_URL:-\}"/);
  assert.match(script, /GITHUB_ACCELERATOR_ENABLED="\$\{GITHUB_ACCELERATOR_ENABLED:-\}"/);
  assert.doesNotMatch(script, /GITHUB_ACCELERATOR_ENABLED="\$\{GITHUB_ACCELERATOR_ENABLED:-false\}"/);
});

test("Mimic installer applies the configured accelerator to upstream downloads", () => {
  const script = fs.readFileSync(path.join(process.cwd(), "scripts/install-mimic.sh"), "utf8");

  // Accelerator URL is prepended to every GitHub asset download
  assert.match(script, /url="\$\{GITHUB_ACCELERATOR_URL\}\/\$\{raw_url\}"/);
  // Mirror list combines accelerator with default mirrors
  assert.match(script, /printf '%s\/,%s\\n' "\$GITHUB_ACCELERATOR_URL" "\$mirrors"/);
  // Downloads come directly from hack3ric/mimic releases (no wg-mimic-fabric wrapper)
  assert.match(script, /MIMIC_REPO="hack3ric\/mimic"/);
  assert.doesNotMatch(script, /wg-mimic-fabric/);
  assert.doesNotMatch(script, /WMF_REPO|WMF_REF|WMF_GITHUB_MIRRORS/);
});

test("Agent services avoid duplicate logs and disable core dumps", () => {
  const script = generateInstallScript("https://panel.example.com");

  assert.match(script, /LimitCORE=0/);
  assert.match(script, /StandardOutput=null/);
  assert.match(script, /LogRateLimitBurst=200/);
  assert.match(script, /output_log="\/dev\/null"/);
  assert.match(script, /error_log="\/var\/log\/forwardx-agent\/\$SERVICE_NAME-stderr\.log"/);
  assert.match(script, /ulimit -c 0 2>\/dev\/null \|\| true; exec \$GO_AGENT_BIN/);
  assert.doesNotMatch(script, /output_log="\/var\/log\/forwardx-agent\/\$SERVICE_NAME\.log"/);
});

test("Agent installer uses one service-start function for all supported init systems", () => {
  const script = generateInstallScript("https://panel.example.com");
  assert.doesNotMatch(script, /start_agent_service_systemd_unused/);
  assert.equal((script.match(/^start_agent_service\(\) \{/gm) || []).length, 1);
  const start = scriptSection(script, "start_agent_service() {", "remove_service_by_name() {");
  assert.match(start, /systemctl restart/);
  assert.match(start, /systemctl is-active --quiet/);
  assert.match(start, /rc-service "\$SERVICE_NAME" restart/);
  assert.match(start, /"\/etc\/init\.d\/\$SERVICE_NAME" restart/);
});

test("Agent install and upgrade do not install or modify host time synchronization", () => {
  const script = generateInstallScript("https://panel.example.com");

  assert.doesNotMatch(script, /\btime-sync\.target\b/);
  assert.doesNotMatch(script, /\bsync_system_time\b/);
  assert.doesNotMatch(script, /\b(?:chrony|chronyd|chronyc|systemd-timesyncd|timedatectl|ntpd)\b/);
  assert.doesNotMatch(script, /\bdate\s+-s\b/);
});

test("Agent upgrade atomically normalizes config before replacing and restarting the service", () => {
  const script = generateInstallScript("https://panel.example.com");
  const upgrade = scriptSection(script, "do_upgrade() {", "# ============ 入口 ============");

  const runtimeIndex = upgrade.indexOf("if ! install_runtime; then");
  const configIndex = upgrade.indexOf("if ! normalize_upgrade_agent_config; then");
  const serviceIndex = upgrade.indexOf("    write_agent_service");
  const restartIndex = upgrade.indexOf("    start_agent_service");
  const registerIndex = upgrade.indexOf("    if ! register_agent_once; then");

  assert.ok(runtimeIndex >= 0, "upgrade must finish runtime dependencies before config normalization");
  assert.ok(configIndex > runtimeIndex, "config normalization must follow dependency installation");
  assert.ok(serviceIndex > configIndex, "service definition must be replaced after config normalization");
  assert.ok(restartIndex > serviceIndex, "service restart must follow service definition replacement");
  assert.ok(registerIndex > restartIndex, "upgrade must re-register after the new service is running");
  assert.doesNotMatch(upgrade, /\n\s*migrate_legacy_config\s*\n/);
});

test("Agent binary downloads fail when the downloaded file cannot be installed", () => {
  const script = generateInstallScript("https://panel.example.com");
  const downloader = scriptSection(script, "download_url_binary() {", "download_github_binary() {");

  assert.match(script, /elf_binary_healthy\(\)/);
  assert.match(script, /file -b "\$BIN"/);
  assert.match(script, /MAGIC="\$\(od -An -tx1 -N4/);
  assert.match(script, /MACHINE="\$\(od -An -tx1 -j18 -N2/);
  assert.match(downloader, /elf_binary_healthy "\$TMP_FILE"/);
  assert.match(downloader, /不是当前主机可执行的 ELF 二进制/);
  assert.match(downloader, /TMP_FILE=\"\" STATUS_FILE=\"\"/);
  assert.match(downloader, /mktemp "\$\{DST\}\.tmp\.XXXXXX"/);
  assert.match(downloader, /if ! chmod 0755 "\$TMP_FILE" \|\| ! mv -f "\$TMP_FILE" "\$DST"; then/);
  assert.doesNotMatch(downloader, /install -m 0755 "\$\{DST\}\.tmp" "\$DST"/);
  assert.match(downloader, /echo "\[警告\] \$LABEL 安装失败: \$DST"/);
  assert.match(downloader, /return 1/);
});

test("iperf3 is optional and cannot abort Agent installation", () => {
  const script = generateInstallScript("https://panel.example.com");
  const start = script.indexOf("install_deps() {");
  const end = script.indexOf("install_realm() {", start);
  assert.ok(start >= 0 && end > start, "missing dependency installation section");
  const deps = script.slice(start, end);

  // Core dependency validation must not treat the optional Looking Glass
  // component as a hard requirement.
  assert.match(deps, /for B in curl jq iptables od; do/);
  assert.doesNotMatch(deps, /for B in curl jq iptables iperf3 od; do/);
  assert.match(deps, /单独安装，失败不得阻断 Agent 主流程/);
  assert.match(deps, /未能安装可选依赖: iperf3/);
  assert.match(deps, /Agent 将继续安装/);
});

test("Agent upgrade config normalization preserves unknown fields and applies migration state", () => {
  const script = generateInstallScript("https://panel.example.com", {
    migrationFallbackPanelUrl: "https://old-panel.example.com",
    panelMigrationId: "migration-1",
    panelMigrationStartedAt: 123456,
  });
  const normalizer = scriptSection(script, "normalize_upgrade_agent_config() {", "migrate_legacy_config() {");

  assert.match(normalizer, /SOURCE="\$CONFIG_DIR\/config\.json"/);
  assert.match(normalizer, /SOURCE="\$LEGACY_CONFIG_DIR\/config\.json"/);
  assert.match(normalizer, /mktemp "\$CONFIG_DIR\/config\.json\.tmp\.XXXXXX"/);
  assert.match(normalizer, /if ! jq -e /);
  assert.match(normalizer, /if ! jq -n -e /);
  assert.match(normalizer, /\.panelUrl = \$panelUrl \| \.token = \$token \| \.interval = 30/);
  assert.match(normalizer, /\.migrationFallbackPanelUrl = \$fallback/);
  assert.match(normalizer, /del\(\.migrationFallbackPanelUrl, \.panelMigrationId, \.panelMigrationStartedAt\)/);
  assert.doesNotMatch(normalizer, /\{\s*panelUrl\s*:/);
  assert.match(normalizer, /if ! chmod 600 "\$TMP"; then/);
  assert.match(normalizer, /if ! mv -f "\$TMP" "\$CONFIG_DIR\/config\.json"; then/);
});

test("Agent upgrade keeps a usable existing FXP when its asset is unavailable", () => {
  const script = generateInstallScript("https://panel.example.com");
  const upgrade = scriptSection(script, "do_upgrade() {", "# ============ 入口 ============");

  assert.match(
    upgrade,
    /if ! RELEASE_VERSION="\$FXP_RELEASE_VERSION" download_release_binary "forwardx-fxp-linux-\$\{GO_ARCH\}" "\$FXP_BIN" "ForwardX FXP" "0"; then/,
  );
  assert.match(upgrade, /保留现有 runtime/);
  assert.doesNotMatch(upgrade, /download_release_binary "forwardx-fxp-linux-\$\{GO_ARCH\}" "\$FXP_BIN" "ForwardX FXP" "0" \|\| true/);
});

test("panel-first Agent upgrade falls back to GitHub without deleting SNI runtime state", () => {
  const script = generateInstallScript("https://panel.example.com", { preferPanelInstall: true });
  const downloader = scriptSection(
    script,
    "download_current_release_binary() {",
    "download_release_binary() {",
  );
  const upgrade = scriptSection(script, "do_upgrade() {", "# ============ 入口 ============");
  const panelIndex = downloader.indexOf('URL="$(panel_asset_url "$RELEASE_VERSION" "$ASSET")"');
  const githubIndex = downloader.indexOf(
    'URL="https://github.com/touhounetwork/sni-panel/releases/download/v${RELEASE_VERSION}/${ASSET}"',
  );

  assert.match(script, /FORWARDX_AGENT_PANEL_FIRST_DEFAULT="true"/);
  assert.ok(panelIndex >= 0, "panel asset URL must be available");
  assert.ok(githubIndex > panelIndex, "GitHub fallback must follow the panel asset attempt");
  assert.match(downloader, /面板端暂未提供 \$LABEL，尝试从 GitHub 下载/);
  assert.match(upgrade, /normalize_upgrade_agent_config/);
  assert.doesNotMatch(upgrade, /rm -rf "\$CONFIG_DIR"/);
  assert.doesNotMatch(upgrade, /pgrep -f "\[\/\]usr\/local\/bin\/forwardx-fxp"/);
});

test("gost runtime upgrades validate a same-directory candidate before replacement", () => {
  const script = generateInstallScript("https://panel.example.com");
  const panel = scriptSection(script, "install_runtime_from_panel() {", "install_runtime_from_github() {");
  const github = scriptSection(script, "install_runtime_from_github() {", "install_runtime() {");
  const installer = scriptSection(script, "install_runtime() {", "install_go_agent() {");
  const commit = scriptSection(script, "commit_runtime_candidate() {", "nginx_self_check() {");

  assert.match(panel, /mktemp "\$\{RUNTIME_BIN\}\.candidate\.XXXXXX"/);
  assert.match(panel, /download_panel_binary "\$URL" "\$STAGED_RUNTIME" "ForwardX runtime"/);
  assert.match(panel, /commit_runtime_candidate "\$STAGED_RUNTIME"/);
  assert.doesNotMatch(panel, /download_panel_binary "\$URL" "\$RUNTIME_BIN"/);

  assert.match(github, /download_github_binary "\$URL" "\$STAGED_RUNTIME" "ForwardX runtime"/);
  assert.match(github, /github\.com\/touhounetwork\/sni-panel\/releases\/download/);
  assert.doesNotMatch(github, /github\.com\/go-gost\/gost|gost\.tgz/);
  assert.match(github, /commit_runtime_candidate "\$STAGED_RUNTIME"/);
  assert.doesNotMatch(github, /install -m 0755 "\$GOST_BIN" "\$RUNTIME_BIN"/);

  assert.match(commit, /runtime_self_check "\$CANDIDATE"/);
  assert.match(commit, /mv -f "\$CANDIDATE" "\$RUNTIME_BIN"/);
  assert.doesNotMatch(installer, /rm -f "\$RUNTIME_BIN"/);
  assert.doesNotMatch(installer, /command -v gost|install -m 0755 "\$BIN"/);
  assert.match(installer, /install_runtime_from_github/);
});

test("realm installer validates a staged candidate before replacing the existing binary", () => {
  const script = generateInstallScript("https://panel.example.com");
  const download = scriptSection(script, "install_realm_from_url() {", "is_github_accelerator_enabled() {");
  const commit = scriptSection(script, "commit_realm_candidate() {", "install_realm_from_url() {");
  const installer = scriptSection(script, "install_realm() {", "runtime_self_check() {");

  assert.match(download, /mktemp "\$\{REALM_PATH\}\.candidate\.XXXXXX"/);
  assert.match(download, /install -m 0755 "\$REALM_BIN" "\$STAGED_REALM"/);
  assert.match(download, /commit_realm_candidate "\$STAGED_REALM"/);
  assert.doesNotMatch(download, /install -m 0755 "\$REALM_BIN" "\$REALM_PATH"/);
  assert.doesNotMatch(download, /rm -f "\$REALM_PATH"/);
  assert.match(commit, /realm_binary_healthy "\$CANDIDATE"/);
  assert.match(commit, /mv -f "\$CANDIDATE" "\$REALM_PATH"/);
  assert.match(script, /realm health check:/);
  assert.doesNotMatch(installer, /rm -f "\$REALM_PATH"/);
});

test("realm installer pins the compatible default and preserves an explicit override", () => {
  const script = generateInstallScript("https://panel.example.com");

  assert.match(script, /FORWARDX_REALM_VERSION="\$\{FORWARDX_REALM_VERSION:-2\.9\.4\}"/);
  assert.match(script, /FORWARDX_REALM_VERSION_EXPLICIT=/);
  assert.match(script, /local VERSION="\$\{FORWARDX_REALM_VERSION:-2\.9\.4\}" LATEST_VERSION/);
  assert.match(script, /printf "%s\\n" "v\$\{VERSION#v\}"/);
  assert.match(script, /glibc2\.28 compatibility/);
  assert.match(script, /realm-\$\{REALM_ARCH\}-glibc2\.28\.tar\.gz/);
  assert.match(script, /default target applies to new installs/);
});

test("GitHub Agent entry script forwards the Realm version override", () => {
  const script = fs.readFileSync(path.join(process.cwd(), "scripts/install-agent.sh"), "utf8").replace(/\r\n/g, "\n");

  assert.match(script, /FORWARDX_REALM_VERSION="\$\{FORWARDX_REALM_VERSION:-2\.9\.4\}"/);
  assert.match(script, /FORWARDX_REALM_VERSION_EXPLICIT="false"/);
  assert.match(script, /FORWARDX_REALM_VERSION="\$FORWARDX_REALM_VERSION" \\\n\s+bash "\$tmp_script"/);
  assert.match(script, /FORWARDX_REALM_VERSION_EXPLICIT="\$FORWARDX_REALM_VERSION_EXPLICIT" \\\n\s+FORWARDX_REALM_VERSION=/);
});

test("nginx installer validates a staged candidate and preserves the existing runtime on failure", () => {
  const script = generateInstallScript("https://panel.example.com");
  const nginx = scriptSection(script, "install_nginx_runtime() {", "install_runtime_from_panel() {");
  const commit = scriptSection(script, "commit_nginx_candidate() {", "install_nginx_runtime() {");

  assert.match(nginx, /mktemp "\$\{NGINX_BIN\}\.candidate\.XXXXXX"/);
  assert.match(nginx, /install -m 0755 "\$BIN" "\$STAGED_NGINX"/);
  assert.match(nginx, /commit_nginx_candidate "\$STAGED_NGINX"/);
  assert.doesNotMatch(nginx, /install -m 0755 "\$BIN" "\$NGINX_BIN"/);
  assert.doesNotMatch(nginx, /rm -f "\$NGINX_BIN"/);
  assert.match(commit, /nginx_self_check "\$CANDIDATE"/);
  assert.match(commit, /mv -f "\$CANDIDATE" "\$NGINX_BIN"/);
});

test("Agent install and upgrade always prepare Nginx independently of protocol switches", () => {
  const script = generateInstallScript("https://panel.example.com");
  assert.doesNotMatch(script, /FORWARDX_INSTALL_NGINX/);
  for (const section of [
    scriptSection(script, "do_install() {", "do_upgrade() {"),
    scriptSection(script, "do_upgrade() {", "# ============ 入口 ============"),
  ]) {
    assert.match(section, /ensure_nginx_runtime \|\| echo/);
    assert.doesNotMatch(section, /remove_service_by_name "\$NGINX_SERVICE_NAME"|rm -f "\$NGINX_BIN"|rm -rf \/etc\/forwardx\/nginx/);
  }
  const route = fs.readFileSync(new URL("./agentRoutes.ts", import.meta.url), "utf8");
  assert.doesNotMatch(route, /installNginx|isNginxForwardProtocolEnabled/);
});

test("Managed systemd units receive bounded logging defaults idempotently", () => {
  const unit = [
    "[Unit]",
    "Description=ForwardX runtime",
    "",
    "[Service]",
    "Type=simple",
    "ExecStart=/usr/local/bin/forwardx-runtime -C /etc/forwardx/runtime/gost.json",
    "Restart=always",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");

  const hardened = hardenManagedServiceUnit(unit);
  assert.match(hardened, /LimitCORE=0/);
  assert.match(hardened, /LogRateLimitIntervalSec=30s/);
  assert.match(hardened, /LogRateLimitBurst=200/);
  assert.equal(hardenManagedServiceUnit(hardened), hardened);
});

test("Forwarding service units lift the open file limit", () => {
  const source = fs.readFileSync(path.join(process.cwd(), "server/agentHeartbeatRoute.ts"), "utf8");
  const limits = source.match(/"LimitNOFILE=[^"]*"/g) || [];
  // runtime, tunnel runtime, nginx, realm/socat SNI entries, guarded backends and plain forwarders.
  assert.equal(limits.length, 13);
  assert.ok(limits.every((line) => line === '"LimitNOFILE=infinity"'), limits.join(", "));
});

test("Mimic installer provisions the NIC offload management dependency", () => {
  const script = fs.readFileSync(path.join(process.cwd(), "scripts/install-mimic.sh"), "utf8");

  assert.match(script, /ensure_ethtool\(\)/);
  assert.match(script, /apt-get install -y ethtool/);
  assert.match(script, /ensure_ethtool \|\| log/);
});

test("Mimic installer uses codename-prefixed release assets", () => {
  const script = fs.readFileSync(path.join(process.cwd(), "scripts/install-mimic.sh"), "utf8");

  assert.match(script, /detect_deb_codenames\(\)/);
  assert.match(script, /\$\{codename\}_mimic_\$\{TARGET_VERSION\}-1_\$\{arch\}\.deb/);
  assert.match(script, /\$\{codename\}_mimic-dkms_\$\{TARGET_VERSION\}-1_\$\{arch\}\.deb/);
  assert.match(script, /check_kernel_build_requirements/);
  assert.match(script, /bpftool_bin="\$\(type -P bpftool/);
  assert.match(script, /CHECKSUM_HACK=kprobe/);
  assert.doesNotMatch(script, /matching vmlinux BTF is unavailable[\s\S]*return 1/);
});

test("Mimic source fallback installs a privileged service with stale-hook cleanup", () => {
  const script = fs.readFileSync(path.join(process.cwd(), "scripts/install-mimic.sh"), "utf8");

  assert.match(script, /ExecStartPre=-\$\{modprobe_bin\} -r mimic/);
  assert.match(script, /ExecStartPre=-\$\{ip_bin\} link set dev %i xdp off/);
  assert.match(script, /ExecStartPre=-\$\{sh_bin\} -c 'idx=/);
  assert.match(script, /CapabilityBoundingSet=.*CAP_BPF/);
  assert.match(script, /forwardx-bpf\.conf/);
  assert.doesNotMatch(script, /User=mimic/);
  assert.doesNotMatch(script, /Group=mimic/);
});

test("Agent release always builds the published FXP assets from Go", () => {
  const script = fs.readFileSync(path.join(process.cwd(), "scripts/build-agent-release.sh"), "utf8");

  assert.match(script, /build_fxp amd64 forwardx-fxp-linux-amd64/);
  assert.match(script, /CGO_ENABLED=0 GOOS=linux GOARCH="\$goarch"/);
  // 当前只发布 linux/amd64：产出 arm64 资产会让发布产物与镜像清单校验不一致。
  assert.doesNotMatch(script, /arm64 forwardx-(agent|fxp|runtime)-linux-arm64/);
  assert.doesNotMatch(script, /FXP_IMPLEMENTATION|forwardx-fxp-rust|cargo|cross build/);
});

const shellForTests = () => ["bash", "C:/Program Files/Git/bin/bash.exe"].find(candidate =>
  spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 5000 }).status === 0);
const ownershipBlock = (script: string) => scriptSection(script, 'FORWARDX_OWNED_LIST="${FORWARDX_OWNED_LIST', "remove_service_by_name() {").trimEnd();

test("Agent uninstall delegates cleanup to the Agent and never deletes other software's NAT", () => {
  for (const script of [generateInstallScript("https://panel.example.com"), fs.readFileSync(path.join(process.cwd(), "scripts/install-agent.sh"), "utf8")]) {
    const uninstall = scriptSection(script, "do_uninstall() {", "\n}\n");
    const cleanup = uninstall.indexOf("-uninstall-cleanup");
    const removeBinary = uninstall.indexOf('rm -f "$GO_AGENT_BIN"');
    assert.ok(cleanup > 0 && removeBinary > cleanup, "the Agent cleans up before its binary is removed");
    assert.match(uninstall, /uninstall_basic_cleanup/, "older Agents still get the basic cleanup");
    assert.doesNotMatch(script, /-t nat -S (PRE|POST)ROUTING/, "no wholesale DNAT/MASQUERADE deletion");
    const basic = scriptSection(script, "uninstall_basic_cleanup() {", "\n}\n");
    for (const table of ["forwardx", "forwardx_traffic", "forwardx_connection_limits"]) assert.match(basic, new RegExp(`\\b${table}\\b`));
    assert.match(basic, /99-forwardx-forwarding\.conf/);
    assert.match(basic, /forwardx-mimic-repair/);
    assert.match(uninstall, /\/run\/forwardx-agent \/opt\/forwardx-agent/);
    assert.match(uninstall, /if \[ ! -s \/etc\/forwardx\/manage\/panel-kind \]; then/, "fwxm stays while a panel uses it");
  }
});

test("old-Agent fallback removes only NAT and FORWARD rules matching recorded targets", t => {
  const bash = shellForTests();
  if (!bash) { t.skip("Bash unavailable for shell execution tests"); return; }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-uninstall-nat-"));
  try {
    const dir = directory.replace(/\\/g, "/");
    fs.writeFileSync(path.join(directory, "target_443.info"), "203.0.113.5\n8443\ntcp\n");
    fs.writeFileSync(path.join(directory, "target_53.info"), "2001:db8::1\n53\nudp\n");
    fs.writeFileSync(path.join(directory, "target_99.info"), "bad;name\n1\ntcp\n");
    for (const script of [generateInstallScript("https://panel.example.com"), fs.readFileSync(path.join(process.cwd(), "scripts/install-agent.sh"), "utf8")]) {
      const helper = scriptSection(script, "uninstall_recorded_port_nat() {", "\n}\n") + "\n}\n";
      const harness = `
        STATE_DIR="${dir}"
        log() { printf '%s\\n' "$*" >> "${dir}/calls"; }
        iptables() { log "iptables $*"; [ ! -f "${dir}/once-$(printf '%s' "$*" | md5sum | cut -c1-8)" ] && touch "${dir}/once-$(printf '%s' "$*" | md5sum | cut -c1-8)"; }
        ip6tables() { log "ip6tables $*"; return 1; }
        ${helper.replaceAll("/var/lib/forwardx-agent", dir)}
        uninstall_recorded_port_nat
      `;
      fs.rmSync(path.join(directory, "calls"), { force: true });
      for (const name of fs.readdirSync(directory)) if (name.startsWith("once-")) fs.rmSync(path.join(directory, name));
      const result: SpawnSyncReturns<string> = spawnSync(bash, ["-s"], { input: harness, encoding: "utf8", timeout: 10000 });
      assert.equal(result.status, 0, result.stderr);
      const calls = fs.readFileSync(path.join(directory, "calls"), "utf8").split("\n").filter(Boolean);
      assert.ok(calls.includes("iptables -w 5 -t nat -D PREROUTING -p tcp --dport 443 -j DNAT --to-destination 203.0.113.5:8443"));
      assert.ok(calls.includes("iptables -w 5 -t nat -D POSTROUTING -p tcp -d 203.0.113.5 --dport 8443 -j MASQUERADE"));
      assert.ok(calls.includes("iptables -w 5 -D FORWARD -p tcp -s 203.0.113.5 --sport 8443 -m state --state ESTABLISHED,RELATED -j ACCEPT"));
      assert.ok(calls.includes("ip6tables -w 5 -t nat -D PREROUTING -p udp --dport 53 -j DNAT --to-destination [2001:db8::1]:53"));
      assert.ok(!calls.some(call => / -p udp .*203\.0\.113\.5/.test(call)), "a TCP-only record never touches UDP rules");
      assert.ok(!calls.some(call => call.includes("bad")), "malformed records are skipped");
      // Each matching rule is deleted until none is left, then the loop stops.
      assert.equal(calls.filter(call => call.startsWith("iptables -w 5 -t nat -D PREROUTING")).length, 2);
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("installers record only packages a ForwardX run newly installs, sharing one window", t => {
  const bash = shellForTests();
  if (!bash) { t.skip("Bash unavailable for shell execution tests"); return; }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-pkg-track-"));
  try {
    const dir = directory.replace(/\\/g, "/");
    const block = ownershipBlock(generateInstallScript("https://panel.example.com"));
    const stub = `dpkg-query() { cat "${dir}/installed"; }\nexport -f dpkg-query 2>/dev/null || true\n`;
    const run = (body: string, env: Record<string, string> = {}): SpawnSyncReturns<string> => spawnSync(bash, ["-s"], {
      input: `${stub}FORWARDX_OWNED_LIST="${dir}/owned.list"\n${block}\n${body}`, encoding: "utf8", timeout: 10000,
      env: { ...process.env, PATH: process.env.PATH!, ...env } });
    fs.writeFileSync(path.join(directory, "installed"), "ii jq-old\nii curl-old\n");
    const result = run(`
      fwx_pkg_track_begin
      printf 'ii jq\\nii libjq1\\nii curl\\nii linux-image-6.1.0-18-amd64\\nrc removed-pkg\\n' >> "${dir}/installed"
      fwx_pkg_track_begin   # nested installers (Mimic) share the outer window
      fwx_pkg_track_end
      fwx_pkg_track_end
    `);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(fs.readFileSync(path.join(directory, "owned.list"), "utf8").trim().split("\n"), ["pkg apt jq", "pkg apt libjq1"],
      "pre-existing, protected, kernel and removed packages are never recorded");
    // The discovery bootstrap's earlier snapshot becomes the installer's baseline.
    fs.writeFileSync(path.join(directory, "seed"), "pkg apt curl-old\n");
    fs.rmSync(path.join(directory, "owned.list"));
    fs.writeFileSync(path.join(directory, "installed"), "ii curl-old\nii jq\n");
    const seeded = run("fwx_pkg_track_begin\nfwx_pkg_track_end", { FORWARDX_PKG_SEED: `${dir}/seed` });
    assert.equal(seeded.status, 0, seeded.stderr);
    assert.equal(fs.readFileSync(path.join(directory, "owned.list"), "utf8").trim(), "pkg apt jq");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("Mimic installer and discovery reuse the installer's ownership helpers verbatim", () => {
  const generated = ownershipBlock(generateInstallScript("https://panel.example.com"));
  const mimic = fs.readFileSync(path.join(process.cwd(), "scripts/install-mimic.sh"), "utf8");
  assert.ok(mimic.includes(generated), "install-mimic.sh carries the same ownership block");
  const snapshot = scriptSection(generated, "fwx_pkg_snapshot() {", "\n}\n");
  const discovery = fs.readFileSync(path.join(process.cwd(), "scripts/agent-discovery.sh"), "utf8");
  assert.ok(discovery.includes(snapshot), "agent-discovery.sh snapshots packages the same way");
  assert.ok(discovery.indexOf("FORWARDX_PKG_SEED=") < discovery.indexOf("apt-get install -y jq"), "the seed is taken before jq is installed");
  // Everything Mimic writes is claimed only when it did not exist before.
  for (const claim of ["fwx_own_new_path file /usr/local/bin/mimic", 'fwx_own_new_path file "${unit_path}"', 'fwx_own_new_path file "${dropin_path}"',
    'fwx_own_new_path file "$kmod_dir/mimic.ko"', "fwx_own_new_dkms"]) assert.ok(mimic.includes(claim), claim);
  assert.match(mimic, /main\(\) \{\n  require_root\n[\s\S]{0,200}fwx_pkg_track_begin\n  trap fwx_pkg_track_end EXIT/);
});

test("realm and forwarding settings are claimed only when ForwardX creates them", t => {
  const bash = shellForTests();
  if (!bash) { t.skip("Bash unavailable for shell execution tests"); return; }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-own-realm-"));
  try {
    const dir = directory.replace(/\\/g, "/");
    const script = generateInstallScript("https://panel.example.com");
    const commit = scriptSection(script, "commit_realm_candidate() {", "\n}\n") + "\n}\n";
    const persist = (scriptSection(script, "persist_forwarding_settings() {", "\n}\n") + "\n}\n")
      .replaceAll("/etc/sysctl.d", `${dir}/sysctl.d`).replaceAll("/etc/sysctl.conf", `${dir}/sysctl.conf`);
    const harness = `
      FORWARDX_OWNED_LIST="${dir}/owned.list"
      ${ownershipBlock(script)}
      realm_binary_healthy() { return 0; }
      ${commit}
      ${persist}
      REALM_PATH="${dir}/realm"
      : > "${dir}/candidate1"; commit_realm_candidate "${dir}/candidate1"
      : > "${dir}/candidate2"; commit_realm_candidate "${dir}/candidate2"
      REALM_PATH="${dir}/user-realm"; : > "$REALM_PATH"
      : > "${dir}/candidate3"; commit_realm_candidate "${dir}/candidate3"
      mkdir -p "${dir}/sysctl.d"; printf 'net.ipv4.ip_forward=1\\n' > "${dir}/sysctl.conf"
      persist_forwarding_settings; persist_forwarding_settings
    `;
    const result = spawnSync(bash, ["-s"], { input: harness, encoding: "utf8", timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(path.join(directory, "owned.list"), "utf8"), `file ${dir}/realm\n`,
      "a realm ForwardX placed is claimed once; one already present is the user's");
    assert.equal(fs.readFileSync(path.join(directory, "sysctl.d/99-forwardx-forwarding.conf"), "utf8"), "net.ipv6.conf.all.forwarding=1\n",
      "only missing keys go to the ForwardX drop-in, and only once");
    assert.equal(fs.readFileSync(path.join(directory, "sysctl.conf"), "utf8"), "net.ipv4.ip_forward=1\n", "sysctl.conf is never edited");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("panel uninstall drops only the panel's fwxm metadata and the command once no Agent remains", t => {
  const bash = shellForTests();
  if (!bash) { t.skip("Bash unavailable for shell execution tests"); return; }
  const read = (name: string) => fs.readFileSync(path.join(process.cwd(), "scripts", name), "utf8");
  const local = scriptSection(read("install-panel-local.sh"), "unregister_panel_management() {", "\n}\n");
  assert.equal(scriptSection(read("install-panel-docker.sh"), "unregister_panel_management() {", "\n}\n"), local, "both panel installers share one implementation");
  assert.match(read("install-panel-local.sh"), /remove_service\n  unregister_panel_management/);
  assert.match(read("install-panel-docker.sh"), /rm -rf "\$APP_DIR"\n  unregister_panel_management/, "a failed Docker volume removal keeps fwxm for the retry");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-fwxm-"));
  try {
    const root = directory.replace(/\\/g, "/");
    const fn = (local + "\n}\n").replaceAll("/etc/forwardx", `${root}/etc/forwardx`).replaceAll("/usr/local/bin", `${root}/bin`);
    const setup = (withAgent: boolean) => {
      fs.rmSync(path.join(directory, "etc"), { recursive: true, force: true });
      fs.mkdirSync(path.join(directory, "etc/forwardx/manage"), { recursive: true });
      fs.mkdirSync(path.join(directory, "bin"), { recursive: true });
      for (const name of ["panel-kind", "panel-dir", "panel-proxy", ".panel-proxy.ab12", "install-panel-docker.sh", "agent-proxy.sh", "install-agent.sh", "forwardx-manage.sh"]) {
        fs.writeFileSync(path.join(directory, "etc/forwardx/manage", name), "x");
      }
      fs.writeFileSync(path.join(directory, "bin/fwxm"), "x");
      if (withAgent) { fs.mkdirSync(path.join(directory, "etc/forwardx/agent")); fs.writeFileSync(path.join(directory, "etc/forwardx/agent/config.json"), "{}"); }
    };
    const run = () => { const r = spawnSync(bash, ["-euo", "pipefail", "-s"], { input: `${fn}\nunregister_panel_management\n`, encoding: "utf8", timeout: 10000 }); assert.equal(r.status, 0, r.stderr); };
    setup(true); run();
    assert.deepEqual(fs.readdirSync(path.join(directory, "etc/forwardx/manage")).sort(), ["agent-proxy.sh", "forwardx-manage.sh", "install-agent.sh"]);
    assert.ok(fs.existsSync(path.join(directory, "bin/fwxm")), "fwxm stays for the Agent");
    setup(false); run();
    assert.equal(fs.existsSync(path.join(directory, "etc/forwardx")), false, "nothing of ForwardX remains");
    assert.equal(fs.existsSync(path.join(directory, "bin/fwxm")), false);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("Agent uninstall asks which package groups to keep before stopping anything", t => {
  const local = fs.readFileSync(path.join(process.cwd(), "scripts/install-agent.sh"), "utf8");
  const generated = generateInstallScript("https://panel.example.com");
  const chooser = (script: string) => `${scriptSection(script, "choose_kept_package_groups() {", "\n}\n")}\n}`;
  assert.equal(chooser(generated), chooser(local), "both uninstallers ask the same way");
  for (const script of [generated, local]) {
    const uninstall = scriptSection(script, "do_uninstall() {", "\n}\n");
    const ask = uninstall.indexOf("choose_kept_package_groups");
    assert.ok(ask > 0 && ask < uninstall.indexOf("remove_service_by_name"), "questions come before the service is stopped");
    assert.match(uninstall, /-uninstall-cleanup \$\{KEEP_GROUPS:\+-uninstall-keep-package-groups="\$KEEP_GROUPS"\}/);
  }
  const bash = shellForTests();
  const python = spawnSync("python3", ["--version"]).status === 0;
  if (!bash || !python || process.platform === "win32") { t.skip("Bash/python pty unavailable"); return; }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-uninstall-ask-"));
  try {
    const fake = path.join(directory, "forwardx-agent");
    fs.writeFileSync(fake, `#!/bin/bash
case "$1" in
  -h) echo "  -uninstall-package-plan" ;;
  -uninstall-package-plan) printf 'mimic\\tMimic 流量伪装\\tmimic-dkms\\nbuild\\t内核模块编译环境\\tdkms gcc-12\\ntools\\t转发与诊断工具\\tjq\\n' ;;
esac\n`, { mode: 0o755 });
    const harness = `GO_AGENT_BIN='${fake}'\n${chooser(local)}\nprintf 'KEPT=[%s]\\n' "$(choose_kept_package_groups)"`;
    // No terminal: nothing is asked and nothing is kept (remove by default).
    const detached = spawnSync("setsid", ["-w", bash, "-c", harness], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    assert.match(detached.stdout, /KEPT=\[\]/);
    assert.doesNotMatch(detached.stdout, /\[Y\/n\]/);
    // Terminal: Enter, "n", "N" -> keep build and tools.
    const interactive = spawnSync("python3", ["-c", `
import os, pty, sys, time
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], [sys.argv[1], "-c", sys.argv[2]])
answers, out, seen = [b"\\n", b"n\\n", b"N\\n"], b"", b""
while True:
    try: data = os.read(fd, 4096)
    except OSError: break
    if not data: break
    out += data; seen += data
    if seen.rstrip().endswith(b"[Y/n]") and answers:
        os.write(fd, answers.pop(0)); seen = b""
os.waitpid(pid, 0)
sys.stdout.write(out.decode())`, bash, harness], { encoding: "utf8", timeout: 20000 });
    assert.equal((interactive.stdout.match(/\[Y\/n\]/g) || []).length, 3, interactive.stdout + interactive.stderr);
    assert.match(interactive.stdout, /卸载内核模块编译环境（2 个：dkms gcc-12）？\[Y\/n\]/);
    assert.match(interactive.stdout, /KEPT=\[build,tools\]/);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
