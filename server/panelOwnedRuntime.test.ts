import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Runs the real ownership functions of the panel installers against stub
// package-manager commands, so no packages are touched on the host.
const source = fs.readFileSync(path.join(process.cwd(), "scripts/install-panel-local.sh"), "utf8");
const dockerSource = fs.readFileSync(path.join(process.cwd(), "scripts/install-panel-docker.sh"), "utf8");
const slice = (text: string, from: string, to: string) => {
  const a = text.indexOf(from); const b = text.indexOf(to, a + from.length);
  assert.ok(a >= 0 && b > a, `missing section ${from}`);
  return text.slice(a, b);
};
const functions = slice(source, 'PANEL_OWNED_LIST="${PANEL_OWNED_LIST', "download_panel_bundle() {");
const localUninstall = slice(source, "uninstall_panel() {", "\nreset_admin_password() {");
const nodeMajor = slice(source, "node_major_version() {", "has_local_base_deps() {");
const sharedBlock = (text: string) => slice(text, "# >>> panel ownership helpers", "# <<< panel ownership helpers");

function stub(dir: string, name: string, body: string) {
  fs.writeFileSync(path.join(dir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
}

// Answers for panel_ask/confirm_yes come from state/answers ("y", "n" or
// empty for Enter); every question is logged so ordering can be checked.
const askStubs = (state: string) => `
tty_usable() { return 1; }
panel_ask() {
  local answer=""
  echo "ASK [$2] $1" >> "${state}/log"
  if [ -s "${state}/answers" ]; then answer="$(head -n1 "${state}/answers")"; sed -i 1d "${state}/answers"; fi
  case "${"$"}{answer:-$2}" in y|Y) return 0 ;; *) return 1 ;; esac
}
confirm_yes() { echo "ASK [N] $1" >> "${state}/log"; return 0; }`;

function run(script: string, options: { answers?: string[]; prelude?: string } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-panel-owned-"));
  const bin = path.join(root, "bin");
  const state = path.join(root, "state");
  fs.mkdirSync(bin); fs.mkdirSync(state);
  // Packages already on the host; installs append to this file.
  fs.writeFileSync(path.join(state, "installed"), "curl\nuserapp\nlibshared\n");
  fs.writeFileSync(path.join(state, "answers"), (options.answers || []).map(a => `${a}\n`).join(""));
  stub(bin, "dpkg-query", `
if [ "$1" = "-W" ] && [ "$#" -ge 3 ]; then grep -qx "$3" "${state}/installed" && printf "ii"; exit 0; fi
while read -r p; do echo "ii  $p"; done < "${state}/installed" | awk '{print $1 " " $2}'`);
  stub(bin, "apt-get", `
[ -t 0 ] || timeout 1 cat > /dev/null
echo "apt-get $*" >> "${state}/log"
if [ "$1" = "install" ]; then for p in "$@"; do case "$p" in -*|install) ;; *) echo "$p" >> "${state}/installed" ;; esac; done; echo libnode >> "${state}/installed"; echo libshared >> "${state}/installed"; exit 0; fi
if [ "$1" = "-s" ]; then shift 3; for p in "$@"; do echo "Purg $p [1.0]"; [ "$p" = libnode ] && [ -f "${state}/libnode-shared" ] && echo "Remv userapp [1.0]"; done; exit 0; fi
if [ "$1" = "purge" ]; then shift 3; for p in "$@"; do sed -i "/^$p$/d" "${state}/installed"; done; fi`);
  stub(bin, "curl", `echo 'echo nodesource-setup >> "${state}/log"; mkdir -p "${root}/etc"; touch "${root}/etc/nodesource.list"'`);
  stub(bin, "node", `grep -qx nodejs "${state}/installed" && echo 22 || echo 18`);
  stub(bin, "corepack", `[ -t 0 ] || timeout 1 cat > /dev/null; echo "corepack $*" >> "${state}/log"; [ "$1" = "disable" ] || touch "${state}/pnpm"`);
  stub(bin, "npm", `[ -t 0 ] || timeout 1 cat > /dev/null; echo "npm $*" >> "${state}/log"; [ "$1" = "ls" ] && { echo /usr/lib/node_modules; echo /usr/lib/node_modules/npm; echo /usr/lib/node_modules/corepack; [ -f "${state}/globals" ] && cat "${state}/globals"; }; exit 0`);
  stub(bin, "pnpm", `[ -f "${state}/pnpm" ]`);
  stub(bin, "docker", `echo "docker $*" >> "${state}/log"; [ "$1" = ps ] && { [ -f "${state}/no-docker" ] && exit 1; cat "${state}/containers" 2>/dev/null; }; exit 0`);
  const result = spawnSync("bash", ["-c", `set -euo pipefail
PNPM_VERSION=9.0.0
PANEL_OWNED_LIST="${state}/owned.list"
PANEL_DOCKER_OWNED_LIST="${state}/docker-owned.list"
STATE="${state}"
${nodeMajor}
${functions.replace(/NODESOURCE_FILES="[^"]*"/, () => `NODESOURCE_FILES="${root}/etc/nodesource.list"`).replace(/NODESOURCE_PATH_RE='[^']*'/, () => `NODESOURCE_PATH_RE='^${root}/etc/nodesource\\.list$'`)}
${options.prelude || ""}
${askStubs(state)}
command() { if [ "$1" = "-v" ]; then case "$2" in rpm|apk|pacman|dnf|yum|zypper) return 1 ;; pnpm) [ -f "${state}/pnpm" ] && return 0 || return 1 ;; esac; builtin command "$@"; else builtin command "$@"; fi; }
${script}`], { env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf8" });
  const read = (name: string) => fs.existsSync(path.join(state, name)) ? fs.readFileSync(path.join(state, name), "utf8") : "";
  const out = { status: result.status, stdout: result.stdout, stderr: result.stderr, owned: read("owned.list"), installed: read("installed"), log: read("log"), nodesource: fs.existsSync(path.join(root, "etc/nodesource.list")) };
  fs.rmSync(root, { recursive: true, force: true });
  return out;
}

const installNode = `
ensure_node_runtime
if corepack enable && corepack prepare "pnpm@$PNPM_VERSION" --activate; then panel_own "$PANEL_OWNED_LIST" pnpm corepack; fi
cat "$PANEL_OWNED_LIST"
echo ---
`;
// The real uninstall flow with the service steps stubbed out.
const uninstallLocal = `
require_root() { :; }
remove_service() { echo "STEP remove_service" >> "$STATE/log"; }
unregister_panel_management() { echo "STEP unregister" >> "$STATE/log"; }
APP_DIR="$STATE/app"; mkdir -p "$APP_DIR"
${localUninstall}
echo keep-me > "$STATE/stdin"
{ uninstall_panel; IFS= read -r answer || answer=""; echo "prompt-answer=$answer"; } < "$STATE/stdin"`;

test("panel install records only what it added and uninstall removes it by default", () => {
  const result = run(installNode + uninstallLocal);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const [ownedAtInstall] = result.stdout.split("---");
  // nodejs and libnode are new; libshared was already installed; curl is protected anyway.
  assert.match(ownedAtInstall, /^pkg apt nodejs$/m);
  assert.match(ownedAtInstall, /^pkg apt libnode$/m);
  assert.doesNotMatch(ownedAtInstall, /libshared|userapp|curl/);
  assert.match(ownedAtInstall, /^pnpm corepack$/m);
  assert.match(ownedAtInstall, /^file \S+\/etc\/nodesource\.list$/m, "NodeSource files created by setup are recorded");
  assert.match(result.log, /^ASK \[Y\] Remove the Node\.js runtime installed by ForwardX \(packages: (nodejs libnode|libnode nodejs); NodeSource repository\)\?$/m);
  assert.match(result.log, /^ASK \[Y\] Remove pnpm installed by ForwardX\?$/m);
  assert.match(result.log, /corepack disable pnpm pnpx/);
  assert.match(result.log, /^apt-get purge -y -q (libnode nodejs|nodejs libnode) ?$/m);
  assert.doesNotMatch(result.installed, /^nodejs$|^libnode$/m, "owned packages are purged");
  assert.match(result.installed, /^userapp$/m);
  assert.match(result.installed, /^libshared$/m, "pre-existing packages are kept");
  assert.equal(result.nodesource, false);
  assert.equal(result.owned, "", "the ownership list is cleared after uninstall");
  assert.match(result.stdout, /prompt-answer=keep-me/, "uninstall tools must not consume the user's pending answers");
  // Every question is asked before anything is stopped or removed.
  const lines = result.log.split("\n");
  const lastAsk = lines.map((l, i) => l.startsWith("ASK") ? i : -1).reduce((a, b) => Math.max(a, b));
  const firstAction = lines.findIndex(l => /^STEP |^corepack disable|^apt-get purge/.test(l));
  assert.ok(lastAsk >= 0 && firstAction > lastAsk, result.log);
});

test("declining a category keeps it while the others are still removed", () => {
  const keepNode = run(installNode + uninstallLocal, { answers: ["n", ""] });
  assert.equal(keepNode.status, 0, keepNode.stderr + keepNode.stdout);
  assert.doesNotMatch(keepNode.log, /apt-get purge/);
  assert.match(keepNode.installed, /^nodejs$/m);
  assert.equal(keepNode.nodesource, true, "the NodeSource repository stays with Node.js");
  assert.match(keepNode.log, /corepack disable pnpm pnpx/);
  assert.equal(keepNode.owned, "", "the list is cleared either way");

  const keepPnpm = run(installNode + uninstallLocal, { answers: ["y", "n"] });
  assert.equal(keepPnpm.status, 0, keepPnpm.stderr + keepPnpm.stdout);
  assert.doesNotMatch(keepPnpm.log, /corepack disable/);
  assert.match(keepPnpm.log, /apt-get purge/);
});

test("uninstall keeps owned packages that other software or global npm packages still need", () => {
  const shared = run(`
printf 'pkg apt nodejs\\npkg apt libnode\\n' > "$PANEL_OWNED_LIST"
echo nodejs >> "$STATE/installed"; echo libnode >> "$STATE/installed"
touch "$STATE/libnode-shared"
choose_owned_runtime_removal; remove_owned_runtime`);
  assert.equal(shared.status, 0, shared.stderr + shared.stdout);
  assert.match(shared.log, /^apt-get purge -y -q nodejs ?$/m, "only the self-contained package is purged");
  assert.match(shared.installed, /^libnode$/m);
  assert.match(shared.stdout, /Kept 1 package/);

  const globals = run(`
printf 'pkg apt nodejs\\n' > "$PANEL_OWNED_LIST"
echo nodejs >> "$STATE/installed"
echo /usr/lib/node_modules/pm2 > "$STATE/globals"
choose_owned_runtime_removal; remove_owned_runtime`);
  assert.equal(globals.status, 0, globals.stderr + globals.stdout);
  assert.doesNotMatch(globals.log, /apt-get purge|^ASK .*Node\.js/m, "no question when Node.js must be kept");
  assert.match(globals.installed, /^nodejs$/m);
  assert.match(globals.stdout, /Node\.js installed by ForwardX will be kept: global npm packages are installed \(pm2\)/);
});

test("uninstall never deletes files outside the allowed locations", () => {
  const result = run(`
target="$STATE/precious"
touch "$target"
printf 'file %s\\nfile /etc/passwd\\ndir /etc\\n' "$target" > "$PANEL_OWNED_LIST"
panel_remove_owned_paths "$PANEL_OWNED_LIST" "$NODESOURCE_PATH_RE"
[ -f "$target" ] && echo kept-precious`);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /kept-precious/);
});

test("both panel installers share the ownership helpers verbatim", () => {
  assert.equal(sharedBlock(dockerSource), sharedBlock(source));
});

const dockerUninstall = slice(dockerSource, "uninstall_panel() {", "\nreset_admin_password() {");
const dockerPrelude = `
${slice(dockerSource, 'PANEL_DOCKER_OWNED_LIST="${PANEL_DOCKER_OWNED_LIST', "# >>> panel ownership helpers")}
require_root() { :; }
systemctl() { echo "systemctl $*" >> "$STATE/log"; }
load_existing_env() { :; }
uninstall_data_volume_names() { :; }
persist_uninstall_data_volume_names() { :; }
compose_cmd() { :; }
remove_existing_panel_containers() { echo "STEP remove containers" >> "$STATE/log"; }
unregister_panel_management() { echo "STEP unregister" >> "$STATE/log"; }
CONTAINER_NAME=forwardx-panel; PROJECT_NAME=forwardx
APP_DIR="$STATE/docker-app"; mkdir -p "$APP_DIR"
printf 'pkg apt docker-ce\\npkg apt containerd.io\\ndir %s/var-lib-docker\\n' "$STATE" > "$PANEL_DOCKER_OWNED_LIST"
echo docker-ce >> "$STATE/installed"; echo containerd.io >> "$STATE/installed"
mkdir -p "$STATE/var-lib-docker"
${dockerUninstall}`;

test("Docker removal defaults to yes only when no other containers exist", () => {
  // A dockerd from elsewhere on PATH (CI runners ship one) must not block removal.
  const empty = run(`DOCKER_OWNED_PATH_RE="^$STATE/var-lib-docker$"\nuninstall_panel`, { prelude: dockerPrelude + "\nprintf 'forwardx-panel|forwardx\\n' > \"$STATE/containers\"\nprintf '#!/bin/sh\\n' > \"$STATE/../bin/dockerd\"; chmod +x \"$STATE/../bin/dockerd\"" });
  assert.equal(empty.status, 0, empty.stderr + empty.stdout);
  assert.match(empty.log, /^ASK \[Y\] Remove Docker installed by ForwardX \(packages: docker-ce containerd\.io; .*\)\? Other containers on this host: 0\.$/m);
  assert.match(empty.log, /^apt-get purge -y -q docker-ce containerd\.io ?$/m);
  assert.match(empty.stdout, /Removed \S+var-lib-docker/);
  const lines = empty.log.split("\n");
  assert.ok(lines.findIndex(l => l.startsWith("ASK [Y]")) < lines.findIndex(l => l.startsWith("STEP")), "asked before anything is removed");

  const busy = run(`uninstall_panel`, { prelude: dockerPrelude + "\nprintf 'forwardx-panel|forwardx\\nuser-db|\\nweb|site\\n' > \"$STATE/containers\"" });
  assert.equal(busy.status, 0, busy.stderr + busy.stdout);
  assert.match(busy.log, /^ASK \[N\] .*Other containers on this host: 2\.$/m);
  assert.doesNotMatch(busy.log, /apt-get purge/);
  assert.match(busy.installed, /^docker-ce$/m);
  assert.match(busy.stdout, /Docker was installed by ForwardX and has been kept \(other containers on this host: 2\)/);

  const unknown = run(`uninstall_panel`, { prelude: dockerPrelude + "\ntouch \"$STATE/no-docker\"" });
  // An engine package that other software still needs keeps Docker's data.
  const pinned = run(`DOCKER_OWNED_PATH_RE="^$STATE/var-lib-docker$"\nuninstall_panel\n[ -d "$STATE/var-lib-docker" ] && echo data-kept`, { prelude: dockerPrelude
    + "\nprintf 'forwardx-panel|forwardx\\n' > \"$STATE/containers\"\npanel_safe_purge_set() { shift; for p in \"$@\"; do [ \"$p\" = docker-ce ] || printf '%s\\n' \"$p\"; done; }" });
  assert.equal(pinned.status, 0, pinned.stderr + pinned.stdout);
  assert.match(pinned.installed, /^docker-ce$/m);
  assert.match(pinned.stdout, /Docker is still installed \(other software depends on it\); its data was kept/);
  assert.match(pinned.stdout, /data-kept/);
  assert.match(unknown.log, /^ASK \[N\] .*Other containers on this host: unknown\.$/m, "an unanswerable count never defaults to removal");
});

test("Docker install records the packages and paths it added", () => {
  const result = run(`
install_base_deps() { :; }
start_docker_service() { :; }
command() { if [ "$1" = "-v" ]; then case "$2" in docker) [ -f "$STATE/docker-installed" ] && return 0 || return 1 ;; apt-get|dpkg-query|curl) builtin command "$@"; return ;; *) return 1 ;; esac; fi; builtin command "$@"; }
curl() { echo "echo docker-ce >> '$STATE/installed'; echo containerd.io >> '$STATE/installed'; touch '$STATE/docker-installed'"; }
DOCKER_DATA_DIRS="/var/lib/docker $STATE/user-data"; mkdir -p "$STATE/user-data"; touch "$STATE/user-data/keep"
${slice(dockerSource, "install_docker() {", "\nwrite_compose_file() {").replace(/\/etc\/apt\/sources\.list\.d\/docker\.list /, () => '"$STATE/docker.list" ')}
install_docker
cat "$PANEL_DOCKER_OWNED_LIST"`, { prelude: slice(dockerSource, 'PANEL_DOCKER_OWNED_LIST="${PANEL_DOCKER_OWNED_LIST', "# >>> panel ownership helpers") });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /^pkg apt docker-ce$/m);
  assert.match(result.stdout, /^pkg apt containerd\.io$/m);
  assert.doesNotMatch(result.stdout, /userapp|libshared|curl/);
  assert.match(result.stdout, /^dir \/var\/lib\/docker$/m, "an absent or empty data directory is claimed");
  assert.doesNotMatch(result.stdout, /user-data/, "a data directory that already holds data is never claimed");
});

test("installers treat a /dev/tty that cannot be opened as non-interactive", () => {
  for (const file of ["scripts/install-panel-local.sh", "scripts/install-panel-docker.sh", "scripts/forwardx-manage.sh"]) {
    const text = fs.readFileSync(path.join(process.cwd(), file), "utf8");
    const helper = /^tty_usable\(\) \{.*\}$/m.exec(text)?.[0];
    assert.ok(helper, `${file} defines tty_usable`);
    assert.doesNotMatch(text, /\[ !? ?-[rw] \/dev\/tty \]/, `${file} must not judge the terminal by permissions alone`);
    // setsid detaches the controlling terminal; /dev/tty still has rw permissions.
    const result = spawnSync("setsid", ["-w", "bash", "-c", `${helper}\n[ -r /dev/tty ] && [ -w /dev/tty ] && echo perms-ok; tty_usable && echo usable || echo not-usable`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /not-usable/, file);
  }
});

test("panel_ask takes the default on Enter, honours an answer, and needs no terminal", t => {
  if (spawnSync("python3", ["--version"]).status !== 0) { t.skip("python3 unavailable"); return; }
  const helpers = `${/^tty_usable\(\) \{.*\}$/m.exec(source)![0]}\n${sharedBlock(source)}`;
  const harness = `${helpers}
panel_ask "First?" Y && echo R1=yes || echo R1=no
panel_ask "Second?" Y && echo R2=yes || echo R2=no
panel_ask "Third?" N && echo R3=yes || echo R3=no`;
  const tty = spawnSync("python3", ["-c", `
import os, pty, sys
pid, fd = pty.fork()
if pid == 0:
    os.execvp("bash", ["bash", "-c", sys.argv[1]])
answers, out, seen = [b"\\n", b"n\\n", b"\\n"], b"", b""
while True:
    try: data = os.read(fd, 4096)
    except OSError: break
    if not data: break
    out += data; seen += data
    if seen.rstrip().endswith((b"[Y/n]", b"[y/N]")) and answers:
        os.write(fd, answers.pop(0)); seen = b""
os.waitpid(pid, 0)
sys.stdout.write(out.decode())`, harness], { encoding: "utf8", timeout: 20000 });
  assert.match(tty.stdout, /First\? \[Y\/n\]/);
  assert.match(tty.stdout, /Third\? \[y\/N\]/);
  assert.match(tty.stdout, /R1=yes[\s\S]*R2=no[\s\S]*R3=no/, tty.stdout);
  const detached = spawnSync("setsid", ["-w", "bash", "-c", harness], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.match(detached.stdout, /R1=yes\nR2=yes\nR3=no/, "without a terminal every default applies");
  assert.doesNotMatch(detached.stdout, /\[Y\/n\]/);
});
