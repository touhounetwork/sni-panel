package main

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestParseOwnedManifestKeepsOnlyValidOwnedEntries(t *testing.T) {
	raw := strings.Join([]string{
		"pkg apt mimic-dkms",
		"pkg apt mimic-dkms",        // duplicate
		"pkg brew socat",            // unknown manager
		"pkg apt bad;name",          // not a package name
		"file /usr/local/bin/realm", // allowed
		"file /etc/passwd",          // outside owned roots
		"file /usr/local/bin/../../etc/shadow",
		"dir /usr/src/mimic-0.7.1",
		"dir /",
		"dkms mimic/0.7.1",
		"dkms mimic/0.7.1 --all", // extra field
		"file relative/path",
		"",
	}, "\n")
	got := parseOwnedManifest(strings.NewReader(raw))
	want := []ownedEntry{
		{kind: "pkg", value: "mimic-dkms", extra: "apt"},
		{kind: "file", value: "/usr/local/bin/realm"},
		{kind: "dir", value: "/usr/src/mimic-0.7.1"},
		{kind: "dkms", value: "mimic/0.7.1"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("parseOwnedManifest() = %#v, want %#v", got, want)
	}
}

func TestOwnedPathAllowedRejectsEscapesAndBareRoots(t *testing.T) {
	for path, want := range map[string]bool{
		"/usr/local/bin/mimic":                                   true,
		"/usr/local/lib/forwardx/install-mimic.sh":               true,
		"/etc/systemd/system/mimic@.service":                     true,
		"/etc/systemd/system/mimic@.service.d/forwardx-bpf.conf": true,
		"/lib/modules/6.1.0/updates/forwardx-mimic":              true,
		"/usr/local/bin/":                                        false,
		"/usr/local/bin":                                         false,
		"/usr/local/binx/tool":                                   false,
		"/etc/systemd/system/nginx.service":                      false,
		"/usr/local/bin/../sbin/x":                               false,
		"/usr/src/mimic-1/..":                                    false,
	} {
		if got := ownedPathAllowed(path); got != want {
			t.Errorf("ownedPathAllowed(%q) = %v, want %v", path, got, want)
		}
	}
}

func TestUninstallStatePortsCollectsEveryRecordedPortOnce(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{
		"port_443.rule", "port_443.fwtype", "target_443.info", "traffic_8080.prev",
		"tunnel_20080.id", "port_0.rule", "port_70000.rule", "desired_state_records.json", "service_forwardx-runtime.signature",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("x"), 0644); err != nil {
			t.Fatal(err)
		}
	}
	got := uninstallStatePorts(dir)
	want := []string{"443", "8080", "20080"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("uninstallStatePorts() = %v, want %v", got, want)
	}
	if got := uninstallStatePorts(filepath.Join(dir, "missing")); got != nil {
		t.Fatalf("missing state dir must yield no ports, got %v", got)
	}
}

func TestSafePackageRemovalSetKeepsPackagesOthersDependOn(t *testing.T) {
	// nginx is still needed by a package the user installed later.
	dependents := map[string][]string{"nginx": {"nginx", "user-site"}, "jq": {"jq"}, "libjq1": {"libjq1"}}
	simulate := func(names []string) ([]string, bool) {
		removed := []string{}
		for _, name := range names {
			removed = append(removed, dependents[name]...)
		}
		return removed, true
	}
	got := safePackageRemovalSet([]string{"jq", "libjq1", "nginx"}, simulate)
	if !reflect.DeepEqual(got, []string{"jq", "libjq1"}) {
		t.Fatalf("safePackageRemovalSet() = %v", got)
	}
	all := safePackageRemovalSet([]string{"jq", "libjq1"}, simulate)
	if !reflect.DeepEqual(all, []string{"jq", "libjq1"}) {
		t.Fatalf("self-contained set must be kept whole, got %v", all)
	}
	failing := func(names []string) ([]string, bool) { return nil, false }
	if got := safePackageRemovalSet([]string{"jq"}, failing); len(got) != 0 {
		t.Fatalf("failed simulation must keep everything, got %v", got)
	}
}

func TestProtectedOwnedPackagesAreNeverPurged(t *testing.T) {
	for _, name := range []string{"curl", "ca-certificates", "iptables-nft", "nftables", "iproute2", "systemd", "linux-image-6.1.0-18-amd64", "kernel-core", "linux-lts"} {
		if !protectedOwnedPackage.MatchString(name) {
			t.Errorf("%s must be protected", name)
		}
	}
	for _, name := range []string{"jq", "socat", "mimic", "mimic-dkms", "linux-headers-6.1.0-18-amd64", "kernel-devel", "dkms", "iperf3", "libnginx-mod-stream"} {
		if protectedOwnedPackage.MatchString(name) {
			t.Errorf("%s must be purgeable when ForwardX installed it", name)
		}
	}
}

func TestAptSimulationParsesRemovedPackagesWithoutArchitecture(t *testing.T) {
	out := "NOTE: This is only a simulation!\nPurg jq [1.6-2.1]\nRemv libjq1:amd64 [1.6-2.1]\nInst foo\n"
	matches := aptSimulatedRemoval.FindAllStringSubmatch(out, -1)
	got := []string{}
	for _, match := range matches {
		got = append(got, match[1])
	}
	if !reflect.DeepEqual(got, []string{"jq", "libjq1"}) {
		t.Fatalf("apt simulation parse = %v", got)
	}
}

func TestUninstallCleansSharedAndOnDiskPortServices(t *testing.T) {
	for name, want := range map[string]bool{
		"forwardx-socat-443": true, "forwardx-realm-udp-8443": true, "forwardx-udp2raw-1": true, "forwardx-gost-9": true,
		"forwardx-agent": false, "forwardx-panel": false, "forwardx-runtime": false,
	} {
		if got := portManagedServicePattern.MatchString(name); got != want {
			t.Errorf("portManagedServicePattern(%q) = %v, want %v", name, got, want)
		}
	}
	for _, name := range sharedManagedServiceNames {
		if name == "forwardx-agent" || name == "forwardx-panel" {
			t.Fatalf("uninstall cleanup must never stop %s", name)
		}
	}
}

func TestPluginClearScriptsFindsOnlyPluginsThatCanUndoTheirChanges(t *testing.T) {
	dir := t.TempDir()
	scripts := map[string]string{
		"china-region-whitelist": "case \"${1:-status}\" in\n    apply-config) apply_config ;;\n    clear) clear_rules ;;\nesac\n",
		"bbr-manager":            "case \"$1\" in\n  apply) run ;;\nesac\n",
		"mentions-clear":         "# run clear) later\necho clear\n",
	}
	for name, body := range scripts {
		if err := os.MkdirAll(filepath.Join(dir, name), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, name, "forwardx-agent-run.sh"), []byte(body), 0755); err != nil {
			t.Fatal(err)
		}
	}
	got := pluginClearScripts(dir)
	want := []string{filepath.Join(dir, "china-region-whitelist", "forwardx-agent-run.sh")}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("pluginClearScripts() = %v, want %v", got, want)
	}
}

func TestOwnedPackageGroupsClassifyInstalledUnprotectedPackages(t *testing.T) {
	entries := parseOwnedManifest(strings.NewReader(strings.Join([]string{
		"pkg apt mimic-dkms", "pkg apt dkms", "pkg apt linux-headers-6.1.0-18-amd64", "pkg apt gcc-12",
		"pkg apt jq", "pkg apt socat", "pkg apt libjq1", "pkg apt curl", "pkg apt iperf3",
	}, "\n")))
	installed := func(_, name string) bool { return name != "iperf3" }
	got := ownedPackageGroups(entries, installed)
	want := []ownedPackageGroup{
		{id: "mimic", label: "Mimic 流量伪装", packages: []string{"mimic-dkms"}},
		{id: "build", label: "内核模块编译环境", packages: []string{"dkms", "linux-headers-6.1.0-18-amd64", "gcc-12"}},
		{id: "tools", label: "转发与诊断工具", packages: []string{"jq", "socat"}},
		{id: "other", label: "其他依赖库", packages: []string{"libjq1"}},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("ownedPackageGroups() = %#v, want %#v", got, want)
	}
}

func TestPurgeCandidatesSkipKeptGroups(t *testing.T) {
	entries := parseOwnedManifest(strings.NewReader("pkg apt mimic\npkg apt dkms\npkg apt jq\npkg rpm socat\npkg apt curl\n"))
	got := purgeCandidates(entries, parseKeptPackageGroups(" build, tools "))
	want := map[string][]string{"apt": {"mimic"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("purgeCandidates() = %#v, want %#v", got, want)
	}
	all := purgeCandidates(entries, parseKeptPackageGroups(""))
	if !reflect.DeepEqual(all, map[string][]string{"apt": {"mimic", "dkms", "jq"}, "rpm": {"socat"}}) {
		t.Fatalf("no kept groups must target every owned package, got %#v", all)
	}
}
