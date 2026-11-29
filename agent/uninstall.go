package main

import (
	"bufio"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// `forwardx-agent -uninstall-cleanup` undoes what this Agent set up on the
// host. The uninstall scripts stop the Agent service, run this, then delete
// the Agent's own files. It only touches state the Agent recorded, resources
// named for ForwardX, and entries in the ownership manifest the installers
// append to when they create something that did not exist before. Anything a
// user had installed beforehand is left alone.

// One line per owned resource:
//
//	pkg <apt|rpm|apk|pacman> <name>  package newly installed by a ForwardX installer
//	file <path>                       file created by a ForwardX installer
//	dir <path>                        directory created by a ForwardX installer
//	dkms <module>/<version>           dkms module added by a ForwardX installer
var ownedManifestPath = filepath.Join(agentStateDir, "owned.list")

// Package manager tools and widely shared system utilities are never purged,
// even when a ForwardX installer was first to install them: other software and
// the user's own scripts commonly rely on them. Kernel images are excluded in
// case a concurrent upgrade landed one during an install window.
var protectedOwnedPackage = regexp.MustCompile(`^(ca-certificates|curl|openssl|iproute2?|procps(-ng)?|iptables(-nft|-legacy)?|nftables|systemd|openrc|coreutils|kmod|linux-image.*|linux-modules.*|linux-firmware.*|kernel(-core|-modules.*)?|linux|linux-lts)$`)

// ForwardX-named nftables tables; deleting them removes everything inside.
var ownedNftTables = []string{"forwardx", nftProcessTrafficTable, connectionLimitTable}

// Services the Agent writes under a fixed name, independent of any port.
var sharedManagedServiceNames = []string{"forwardx-runtime", "forwardx-tunnel-runtime", "forwardx-nginx", "forwardx-gost", "forwardx-tunnels", "forwardx-mimic-repair"}

// Per-port services that may outlive their state files.
var portManagedServicePattern = regexp.MustCompile(`^forwardx-(socat|realm|gost|udp2raw)-[a-z0-9-]+$`)

var statePortPattern = regexp.MustCompile(`^(?:port|target|tunnel|traffic)_([0-9]{1,5})\.`)

type ownedEntry struct {
	kind  string
	value string
	extra string
}

func parseOwnedManifest(r io.Reader) []ownedEntry {
	seen := map[string]bool{}
	entries := []ownedEntry{}
	scanner := bufio.NewScanner(r)
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) == 0 || seen[strings.Join(fields, " ")] {
			continue
		}
		var entry ownedEntry
		switch {
		case fields[0] == "pkg" && len(fields) == 3 && validPackageName(fields[2]):
			switch fields[1] {
			case "apt", "rpm", "apk", "pacman":
				entry = ownedEntry{kind: "pkg", value: fields[2], extra: fields[1]}
			}
		case (fields[0] == "file" || fields[0] == "dir") && len(fields) == 2 && ownedPathAllowed(fields[1]):
			entry = ownedEntry{kind: fields[0], value: filepath.Clean(fields[1])}
		case fields[0] == "dkms" && len(fields) == 2 && validDkmsEntry(fields[1]):
			entry = ownedEntry{kind: "dkms", value: fields[1]}
		}
		if entry.kind != "" {
			seen[strings.Join(fields, " ")] = true
			entries = append(entries, entry)
		}
	}
	return entries
}

var packageNamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9+._-]{0,127}$`)
var dkmsEntryPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}/[A-Za-z0-9._~+-]{1,64}$`)

func validPackageName(name string) bool { return packageNamePattern.MatchString(name) }
func validDkmsEntry(value string) bool  { return dkmsEntryPattern.MatchString(value) }

// Installers may only claim paths under these roots; a damaged or tampered
// manifest can therefore never make uninstall delete arbitrary files.
var ownedPathRoots = []string{
	"/usr/local/bin/",
	"/usr/local/lib/forwardx",
	"/etc/systemd/system/mimic@",
	"/usr/src/mimic-",
	"/lib/modules/",
	"/usr/lib/modules/",
	"/etc/sysctl.d/99-forwardx-",
}

func ownedPathAllowed(path string) bool {
	if !strings.HasPrefix(path, "/") || strings.Contains(path, "/../") || strings.HasSuffix(path, "/..") {
		return false
	}
	clean := filepath.Clean(path)
	for _, root := range ownedPathRoots {
		if strings.HasPrefix(clean, root) && len(clean) > len(strings.TrimSuffix(root, "/")) {
			return true
		}
	}
	return false
}

// Ports the Agent recorded runtime state for. Each one is cleaned with the
// same per-port commands the Agent uses when a rule is removed.
func uninstallStatePorts(stateDir string) []string {
	entries, err := os.ReadDir(stateDir)
	if err != nil {
		return nil
	}
	set := map[int]bool{}
	for _, entry := range entries {
		match := statePortPattern.FindStringSubmatch(entry.Name())
		if match == nil {
			continue
		}
		if port, err := strconv.Atoi(match[1]); err == nil && port > 0 && port <= 65535 {
			set[port] = true
		}
	}
	ports := make([]int, 0, len(set))
	for port := range set {
		ports = append(ports, port)
	}
	sort.Ints(ports)
	out := make([]string, len(ports))
	for i, port := range ports {
		out[i] = strconv.Itoa(port)
	}
	return out
}

// Reports what a purge would remove. Returning names that are not in the
// requested set means other installed software still depends on them.
type packageRemovalSimulator func(names []string) (removed []string, ok bool)

// Picks owned packages that can be purged without removing anything else.
// The whole set is tried first; when it would take other packages with it,
// each package is tried on its own and only self-contained ones are kept.
func safePackageRemovalSet(names []string, simulate packageRemovalSimulator) []string {
	if len(names) == 0 {
		return nil
	}
	owned := map[string]bool{}
	for _, name := range names {
		owned[name] = true
	}
	onlyOwned := func(removed []string) bool {
		for _, name := range removed {
			if !owned[name] {
				return false
			}
		}
		return true
	}
	if removed, ok := simulate(names); ok && onlyOwned(removed) {
		return names
	}
	safe := []string{}
	for _, name := range names {
		if removed, ok := simulate([]string{name}); ok && onlyOwned(removed) {
			safe = append(safe, name)
		}
	}
	if len(safe) > 1 {
		if removed, ok := simulate(safe); !ok || !onlyOwned(removed) {
			// Never expected after individual checks; stay conservative.
			return safe[:1]
		}
	}
	return safe
}

var aptSimulatedRemoval = regexp.MustCompile(`(?m)^(?:Purg|Remv) ([^ :\n]+)`)

func aptRemovalSimulator(names []string) ([]string, bool) {
	out, err := commandCombinedOutputWithTimeout(actionShellTimeout, "apt-get", append([]string{"-s", "-q", "purge"}, names...)...)
	if err != nil {
		return nil, false
	}
	removed := []string{}
	for _, match := range aptSimulatedRemoval.FindAllStringSubmatch(string(out), -1) {
		removed = append(removed, match[1])
	}
	return removed, true
}

// rpm never cascades: the test fails when anything else still needs a package.
func rpmRemovalSimulator(names []string) ([]string, bool) {
	_, err := commandCombinedOutputWithTimeout(actionShellTimeout, "rpm", append([]string{"-e", "--test"}, names...)...)
	return names, err == nil
}

func packageInstalled(manager, name string) bool {
	switch manager {
	case "apt":
		out, err := commandCombinedOutputWithTimeout(actionShellTimeout, "dpkg-query", "-W", "-f=${db:Status-Abbrev}", name)
		return err == nil && len(out) >= 2 && out[1] == 'i'
	case "rpm":
		_, err := commandCombinedOutputWithTimeout(actionShellTimeout, "rpm", "-q", name)
		return err == nil
	case "apk":
		raw, err := os.ReadFile("/etc/apk/world")
		if err != nil {
			return false
		}
		for _, line := range strings.Fields(string(raw)) {
			if parts := strings.FieldsFunc(line, func(r rune) bool { return strings.ContainsRune("<>=~", r) }); len(parts) > 0 && parts[0] == name {
				return true
			}
		}
		return false
	case "pacman":
		_, err := commandCombinedOutputWithTimeout(actionShellTimeout, "pacman", "-Q", name)
		return err == nil
	}
	return false
}

var packageManagerTool = map[string]string{"apt": "apt-get", "rpm": "rpm", "apk": "apk", "pacman": "pacman"}

// Uninstall asks about owned packages one group at a time. Installers record
// packages by diffing the package list, so groups are recognized by name;
// whatever matches no named group (pulled-in libraries) is "other".
type packageGroup struct {
	id      string
	label   string
	pattern *regexp.Regexp
}

var packageGroups = []packageGroup{
	{"mimic", "Mimic 流量伪装", regexp.MustCompile(`^mimic(-dkms|-tools)?$`)},
	{"build", "内核模块编译环境", regexp.MustCompile(`^(dkms|linux-headers.*|linux-(lts|edge|virt)-dev|kernel-(devel|headers).*|gcc.*|g\+\+.*|cpp.*|make|clang.*|llvm.*|bpftool|pahole|dwarves|bubblewrap|libbpf.*|elfutils.*|libelf.*|zlib.*-dev(el)?|zlib1g-dev|libffi.*-dev(el)?|pkgconf.*|pkg-config|build-essential|build-base|base-devel|musl-dev|binutils.*)$`)},
	{"tools", "转发与诊断工具", regexp.MustCompile(`^(jq|socat|conntrack(-tools)?|iperf3|ethtool)$`)},
}

const otherPackageGroup = "other"

func packageGroupOf(name string) string {
	for _, group := range packageGroups {
		if group.pattern.MatchString(name) {
			return group.id
		}
	}
	return otherPackageGroup
}

func packageGroupLabel(id string) string {
	for _, group := range packageGroups {
		if group.id == id {
			return group.label
		}
	}
	return "其他依赖库"
}

type ownedPackageGroup struct {
	id       string
	label    string
	packages []string
}

// Owned packages that are still installed and not protected, by group, in
// the fixed group order. Groups with nothing to remove are omitted.
func ownedPackageGroups(entries []ownedEntry, installed func(manager, name string) bool) []ownedPackageGroup {
	byGroup := map[string][]string{}
	for _, entry := range entries {
		if entry.kind != "pkg" || protectedOwnedPackage.MatchString(entry.value) || !installed(entry.extra, entry.value) {
			continue
		}
		id := packageGroupOf(entry.value)
		byGroup[id] = append(byGroup[id], entry.value)
	}
	groups := []ownedPackageGroup{}
	for _, id := range append(packageGroupIDs(), otherPackageGroup) {
		if names := byGroup[id]; len(names) > 0 {
			groups = append(groups, ownedPackageGroup{id: id, label: packageGroupLabel(id), packages: names})
		}
	}
	return groups
}

func packageGroupIDs() []string {
	ids := make([]string, len(packageGroups))
	for i, group := range packageGroups {
		ids[i] = group.id
	}
	return ids
}

func parseKeptPackageGroups(value string) map[string]bool {
	kept := map[string]bool{}
	for _, id := range strings.Split(value, ",") {
		if id = strings.TrimSpace(id); id != "" {
			kept[id] = true
		}
	}
	return kept
}

func printUninstallPackagePlan(out io.Writer) int {
	for _, group := range ownedPackageGroups(readOwnedManifestFile(ownedManifestPath), packageInstalled) {
		fmt.Fprintf(out, "%s\t%s\t%s\n", group.id, group.label, strings.Join(group.packages, " "))
	}
	return 0
}

// Packages purgeOwnedPackages may target, per manager: owned, unprotected and
// not in a group the user chose to keep.
func purgeCandidates(entries []ownedEntry, kept map[string]bool) map[string][]string {
	byManager := map[string][]string{}
	for _, entry := range entries {
		if entry.kind != "pkg" || protectedOwnedPackage.MatchString(entry.value) || kept[packageGroupOf(entry.value)] {
			continue
		}
		byManager[entry.extra] = append(byManager[entry.extra], entry.value)
	}
	return byManager
}

func purgeOwnedPackages(entries []ownedEntry, kept map[string]bool, out io.Writer) {
	byManager := purgeCandidates(entries, kept)
	for _, manager := range []string{"apt", "rpm", "apk", "pacman"} {
		names := byManager[manager]
		if len(names) == 0 || !commandExists(packageManagerTool[manager]) {
			continue
		}
		installed := []string{}
		for _, name := range names {
			if packageInstalled(manager, name) {
				installed = append(installed, name)
			}
		}
		if len(installed) == 0 {
			continue
		}
		var targets []string
		var cmd *exec.Cmd
		switch manager {
		case "apt":
			targets = safePackageRemovalSet(installed, aptRemovalSimulator)
			if len(targets) > 0 {
				cmd = exec.Command("apt-get", append([]string{"purge", "-y", "-q"}, targets...)...)
				cmd.Env = append(os.Environ(), "DEBIAN_FRONTEND=noninteractive", "NEEDRESTART_MODE=l")
			}
		case "rpm":
			targets = safePackageRemovalSet(installed, rpmRemovalSimulator)
			if len(targets) > 0 {
				cmd = exec.Command("rpm", append([]string{"-e"}, targets...)...)
			}
		case "apk":
			// Removing from the world set never breaks other world packages;
			// orphaned dependencies and their files go with --purge.
			targets = installed
			cmd = exec.Command("apk", append([]string{"del", "--purge"}, targets...)...)
		case "pacman":
			// -Rns refuses when another package still needs one; then go one by one.
			targets = installed
			cmd = exec.Command("pacman", append([]string{"-Rns", "--noconfirm"}, targets...)...)
		}
		skipped := len(installed) - len(targets)
		if cmd != nil {
			fmt.Fprintf(out, "[信息] 清理 ForwardX 安装的软件包（%s）：%s\n", manager, strings.Join(targets, " "))
			if output, err := cmd.CombinedOutput(); err != nil {
				if manager == "pacman" {
					for _, name := range targets {
						_ = exec.Command("pacman", "-Rns", "--noconfirm", name).Run()
					}
				} else {
					fmt.Fprintf(out, "[警告] 软件包清理未完成：%s\n", compactLogOutput(string(output)))
				}
			}
		}
		if skipped > 0 {
			fmt.Fprintf(out, "[信息] %d 个软件包仍被其他软件依赖，已保留\n", skipped)
		}
	}
}

func removeOwnedFiles(entries []ownedEntry, out io.Writer) {
	for _, entry := range entries {
		switch entry.kind {
		case "dkms":
			if commandExists("dkms") {
				parts := strings.SplitN(entry.value, "/", 2)
				_ = exec.Command("dkms", "remove", "-m", parts[0], "-v", parts[1], "--all").Run()
			}
		case "file":
			if err := os.Remove(entry.value); err == nil {
				fmt.Fprintf(out, "[信息] 已删除 %s\n", entry.value)
			}
		case "dir":
			if _, err := os.Stat(entry.value); err == nil {
				_ = os.RemoveAll(entry.value)
				fmt.Fprintf(out, "[信息] 已删除 %s\n", entry.value)
			}
		}
	}
}

func readOwnedManifestFile(path string) []ownedEntry {
	file, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer file.Close()
	return parseOwnedManifest(file)
}

func managedServiceNamesOnDisk() []string {
	set := map[string]bool{}
	for _, pattern := range []string{"/etc/systemd/system/forwardx-*.service", "/etc/init.d/forwardx-*"} {
		matches, _ := filepath.Glob(pattern)
		for _, match := range matches {
			name := strings.TrimSuffix(filepath.Base(match), ".service")
			if portManagedServicePattern.MatchString(name) {
				set[name] = true
			}
		}
	}
	names := make([]string, 0, len(set))
	for name := range set {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

func anyMimicServiceActive() bool {
	if !commandExists("systemctl") {
		return false
	}
	out, err := commandCombinedOutputWithTimeout(actionShellTimeout, "systemctl", "list-units", "--state=active", "--no-legend", "--plain", "mimic@*")
	return err == nil && strings.TrimSpace(string(out)) != ""
}

// Plugins change the host outside the Agent's own state: firewall whitelists,
// their services and config files. A plugin's run script undoes all of it with
// `clear`; run that while the script still exists.
var pluginClearAction = regexp.MustCompile(`(?m)^\s*clear\)`)

func pluginClearScripts(pluginsDir string) []string {
	scripts, _ := filepath.Glob(filepath.Join(pluginsDir, "*", "forwardx-agent-run.sh"))
	supported := []string{}
	for _, script := range scripts {
		raw, err := os.ReadFile(script)
		if err == nil && pluginClearAction.Match(raw) {
			supported = append(supported, script)
		}
	}
	sort.Strings(supported)
	return supported
}

func undoPluginHostChanges(out io.Writer) {
	for _, script := range pluginClearScripts(filepath.Join(agentStateDir, "plugins")) {
		name := filepath.Base(filepath.Dir(script))
		if output, err := commandCombinedOutputWithTimeout(actionShellTimeout, "bash", script, "clear"); err != nil {
			fmt.Fprintf(out, "[警告] 插件 %s 的主机规则清理未完成：%s\n", name, compactLogOutput(string(output)))
		} else {
			fmt.Fprintf(out, "[信息] 已清理插件 %s 应用到主机的规则\n", name)
		}
	}
	// The BBR plugin keeps the kernel parameters it replaced; put them back.
	if _, err := os.Stat(newBBRManager(bbrLinuxBackend{}, "/").state); err == nil {
		if err := runBBRPlugin([]string{"restore"}, io.Discard); err != nil {
			fmt.Fprintf(out, "[警告] BBR 参数还原未完成：%v\n", err)
		} else {
			fmt.Fprintln(out, "[信息] 已还原 BBR 插件修改前的内核参数")
		}
	}
}

func runUninstallCleanup(out io.Writer, keptPackageGroups map[string]bool) int {
	if os.Geteuid() != 0 {
		fmt.Fprintln(out, "[错误] 需要 root 权限")
		return 1
	}
	owned := readOwnedManifestFile(ownedManifestPath)
	undoPluginHostChanges(out)

	// Mimic interfaces the Agent configured: stop them, restore NIC offloads.
	for _, service := range managedMimicServicesFromConfigDir(mimicConfigDir) {
		iface := strings.TrimPrefix(service, "mimic@")
		runShell(managedServiceCleanupShell(service))
		_ = os.Remove(filepath.Join(mimicConfigDir, iface+".conf"))
		if _, failure := restoreMimicNetworkOffloads(iface); failure != "" {
			fmt.Fprintf(out, "[警告] %s 网卡卸载设置恢复失败：%s\n", iface, failure)
		}
	}
	restoreUnusedMimicNetworkCompatibility()

	// Every port the Agent recorded: processes, services, realm/nginx
	// configs, counters, native iptables/nftables forwarding and its NAT.
	ports := uninstallStatePorts(agentStateDir)
	for _, port := range ports {
		for _, cmd := range managedPortCleanupCmds(port) {
			runShell(cmd)
		}
	}
	if len(ports) > 0 {
		fmt.Fprintf(out, "[信息] 已清理 %d 个端口的转发与防火墙规则\n", len(ports))
	}
	for _, name := range append(append([]string{}, sharedManagedServiceNames...), managedServiceNamesOnDisk()...) {
		runShell(managedServiceCleanupShell(name))
	}
	for _, binary := range []string{"forwardx-fxp", "forwardx-runtime", "forwardx-nginx", "forwardx-udp2raw"} {
		runShell("for pid in $(pgrep -f '[/]usr/local/bin/" + binary + "' 2>/dev/null || true); do kill \"$pid\" 2>/dev/null || true; done")
	}

	if err := configureIPAccessLimits(nil, false); err != nil {
		fmt.Fprintf(out, "[警告] IP 限制清理未完成：%v\n", err)
	}
	if err := syncConnectionLimits(nil, false); err != nil {
		fmt.Fprintf(out, "[警告] 连接数限制清理未完成：%v\n", err)
	}
	if commandExists("nft") {
		for _, table := range ownedNftTables {
			_ = exec.Command("nft", "delete", "table", "inet", table).Run()
		}
	}

	// Packages first: package scripts (e.g. mimic-dkms) undo their own setup.
	for _, group := range ownedPackageGroups(owned, packageInstalled) {
		if keptPackageGroups[group.id] {
			fmt.Fprintf(out, "[信息] 按选择保留%s：%s\n", group.label, strings.Join(group.packages, " "))
		}
	}
	purgeOwnedPackages(owned, keptPackageGroups, out)
	removeOwnedFiles(owned, out)

	// Always ForwardX's, whatever the manifest says.
	for _, path := range []string{
		"/etc/sysctl.d/99-forwardx-source-accounting.conf",
		"/etc/sysctl.d/99-forwardx-forwarding.conf",
		"/etc/modules-load.d/forwardx-source-accounting.conf",
	} {
		_ = os.Remove(path)
	}
	_ = os.RemoveAll("/usr/local/lib/forwardx")
	kmodDirs, _ := filepath.Glob("/lib/modules/*/updates/forwardx-mimic")
	for _, dir := range kmodDirs {
		_ = os.RemoveAll(dir)
	}
	if len(kmodDirs) > 0 && commandExists("depmod") {
		_ = exec.Command("depmod", "-a").Run()
	}
	if !anyMimicServiceActive() && commandExists("modprobe") {
		_ = exec.Command("modprobe", "-r", "mimic").Run()
	}
	if commandExists("systemctl") {
		_ = exec.Command("systemctl", "daemon-reload").Run()
	}
	fmt.Fprintln(out, "[信息] Agent 托管的运行时、防火墙规则与依赖已清理")
	return 0
}
