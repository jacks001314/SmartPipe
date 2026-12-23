package releasev2

import (
	"errors"
	"strings"
	"testing"
	"time"
)

func bundleFixture() (*Run, []Target, []Artifact, BundleLayout) {
	run := &Run{
		ID: "rrun_1", Version: "0.5.16", BuildVersion: "0.5.16.2026-11-12", Channel: "stable",
		ResolvedCommit: "4e5ed363519a8e9f9edebf7f800f48b5c9837fec", ProfileSHA256: "sha256:abc", Status: RunStaged,
	}
	targets := []Target{
		{TargetID: "darwin-amd64", OS: "darwin", Arch: "amd64", Required: true, Status: TargetReady},
		{TargetID: "windows-amd64", OS: "windows", Arch: "amd64", Required: true, Status: TargetReady},
	}
	digestA := "sha256:" + strings.Repeat("a", 64)
	digestB := "sha256:" + strings.Repeat("b", 64)
	artifacts := []Artifact{
		{ID: 1, RunID: run.ID, TargetID: "windows-amd64", Role: "desktop-installer", Name: "SyntropySetup-0.5.16.exe", Size: 1024, SHA256: digestA, ContentType: "application/x-msdownload"},
		{ID: 2, RunID: run.ID, TargetID: "darwin-amd64", Role: "desktop-installer", Name: "Syntropy-0.5.16.dmg", Size: 2048, SHA256: digestB, ContentType: "application/x-apple-diskimage"},
	}
	layout := BundleLayout{
		Product: "product",
		Slots:   map[string]string{"desktop": "desktop-installer"},
		Sources: BundleSources{Primary: "https://app.example.com", Mirrors: []string{"https://cdn2.example.com", "https://cdn1.example.com"}},
	}
	return run, targets, artifacts, layout
}

// 一台构建机交叉构建其它平台的工具包时，上传端可能把 os/arch 全写成
// target 平台；bundle 必须按产物名把它们分到不同单元格，否则同一 slot
// 会被多份制品争用（生产事故：codex-darwin-amd64.tgz 占住了
// codex/darwin/arm64）。
func TestBuildUpgradeBundleSeparatesCrossPlatformToolBundles(t *testing.T) {
	run, _, _, layout := bundleFixture()
	now := time.Date(2026, 11, 12, 9, 0, 0, 0, time.UTC)
	targets := []Target{{TargetID: "darwin-arm64", OS: "darwin", Arch: "arm64", Required: true, Status: TargetReady}}
	digest := "sha256:" + strings.Repeat("c", 64)
	names := []string{"codex-darwin-amd64.tgz", "codex-darwin-arm64.tgz", "codex-linux-amd64.tgz", "codex-windows-amd64.tgz"}
	artifacts := make([]Artifact, 0, len(names))
	for i, name := range names {
		artifacts = append(artifacts, Artifact{
			ID: int64(i + 1), RunID: run.ID, TargetID: "darwin-arm64", Role: "codex",
			Name: name, OS: "darwin", Arch: "arm64", Size: 16, SHA256: digest,
		})
	}
	layout.Slots = map[string]string{"codex": "codex"}
	bundle, _, _, err := BuildUpgradeBundle(run, targets, artifacts, layout, now)
	if err != nil {
		t.Fatal(err)
	}
	slots := bundle.Components["product"].Slots
	if len(slots) != len(names) {
		t.Fatalf("slots = %+v", slots)
	}
	cells := map[string]string{}
	for _, slot := range slots {
		cells[slot.OS+"/"+slot.Arch] = slot.Name
	}
	want := map[string]string{
		"darwin/amd64":  "codex-darwin-amd64.tgz",
		"darwin/arm64":  "codex-darwin-arm64.tgz",
		"linux/amd64":   "codex-linux-amd64.tgz",
		"windows/amd64": "codex-windows-amd64.tgz",
	}
	for cell, name := range want {
		if cells[cell] != name {
			t.Fatalf("cell %s = %q, want %q (all cells %+v)", cell, cells[cell], name, cells)
		}
	}
}

func TestPlatformFromArtifactName(t *testing.T) {
	cases := []struct {
		name     string
		wantOS   string
		wantArch string
	}{
		{name: "codex-windows-amd64.tgz", wantOS: "windows", wantArch: "amd64"},
		{name: "mbot-linux-arm64", wantOS: "linux", wantArch: "arm64"},
		{name: "node-runtime-x86_64", wantArch: "amd64"},
		{name: "Syntropy-arm64-0.5.18.2026-11-15.dmg", wantArch: "arm64"},
		{name: "SyntropySetup-0.5.18.2026-11-15.exe"},
		{name: "update-bundle.json"},
		{name: "syntropy-app-server"},
	}
	for _, tc := range cases {
		osName, archName := PlatformFromArtifactName(tc.name)
		if osName != tc.wantOS || archName != tc.wantArch {
			t.Fatalf("%s = %q/%q, want %q/%q", tc.name, osName, archName, tc.wantOS, tc.wantArch)
		}
	}
}

func TestBuildUpgradeBundleIsCanonical(t *testing.T) {
	run, targets, artifacts, layout := bundleFixture()
	now := time.Date(2026, 11, 12, 9, 0, 0, 0, time.UTC)
	bundle, raw, digest, err := BuildUpgradeBundle(run, targets, artifacts, layout, now)
	if err != nil {
		t.Fatal(err)
	}
	if bundle.ProductVersion != "0.5.16" || bundle.BuildVersion != "0.5.16.2026-11-12" {
		t.Fatalf("versions = %s/%s", bundle.ProductVersion, bundle.BuildVersion)
	}
	slots := bundle.Components["product"].Slots
	if len(slots) != 2 || slots[0].OS != "darwin" || slots[1].OS != "windows" {
		t.Fatalf("slots = %+v", slots)
	}
	if bundle.Sources.Mirrors[0] != "https://cdn1.example.com" {
		t.Fatalf("mirrors not sorted: %+v", bundle.Sources.Mirrors)
	}
	if !strings.Contains(string(raw), `"schemaVersion":1`) {
		t.Fatalf("raw bundle = %s", raw)
	}
	_, raw2, digest2, err := BuildUpgradeBundle(run, targets, artifacts, layout, now)
	if err != nil {
		t.Fatal(err)
	}
	if digest != digest2 || string(raw) != string(raw2) {
		t.Fatalf("bundle is not deterministic")
	}

	artifacts[0].SHA256 = "sha256:" + strings.Repeat("c", 64)
	_, _, digest3, err := BuildUpgradeBundle(run, targets, artifacts, layout, now)
	if err != nil {
		t.Fatal(err)
	}
	if digest3 == digest {
		t.Fatal("artifact change did not change the bundle digest")
	}
}

func TestBuildUpgradeBundleRejectsMissingAndDuplicateSlots(t *testing.T) {
	run, targets, artifacts, layout := bundleFixture()
	now := time.Date(2026, 11, 12, 9, 0, 0, 0, time.UTC)
	if _, _, _, err := BuildUpgradeBundle(run, targets, artifacts[:1], layout, now); !errors.Is(err, ErrInvalid) {
		t.Fatalf("missing slot err = %v", err)
	}
	dup := append(append([]Artifact{}, artifacts...), artifacts[0])
	dup[2].Name = "SyntropySetup-alt.exe"
	if _, _, _, err := BuildUpgradeBundle(run, targets, dup, layout, now); !errors.Is(err, ErrInvalid) {
		t.Fatalf("duplicate slot err = %v", err)
	}
}

func TestBuildUpgradeBundleRejectsBadDigest(t *testing.T) {
	run, targets, artifacts, layout := bundleFixture()
	artifacts[1].SHA256 = "sha256:nothex"
	now := time.Date(2026, 11, 12, 9, 0, 0, 0, time.UTC)
	if _, _, _, err := BuildUpgradeBundle(run, targets, artifacts, layout, now); !errors.Is(err, ErrInvalid) {
		t.Fatalf("bad digest err = %v", err)
	}
}

func TestCurrentAttemptArtifactsDropsStaleAttempts(t *testing.T) {
	run, targets, artifacts, _ := bundleFixture()
	targets[0].Attempt = 2
	targets[1].Attempt = 1
	artifacts[0].Attempt = 1
	artifacts[1].Attempt = 2
	stale := artifacts[1]
	stale.ID = 3
	stale.Attempt = 1
	artifacts = append(artifacts, stale)
	runLevel := Artifact{ID: 4, RunID: run.ID, Role: "upgrade_bundle", Name: "upgrade-bundle.json"}
	artifacts = append(artifacts, runLevel)

	got := CurrentAttemptArtifacts(targets, artifacts)
	if len(got) != 3 {
		t.Fatalf("kept %d artifacts, want 3: %+v", len(got), got)
	}
	for _, a := range got {
		if a.ID == 3 {
			t.Fatal("stale darwin attempt 1 artifact was kept")
		}
	}
	if got[2].ID != 4 {
		t.Fatalf("run-level artifact was dropped: %+v", got)
	}
}

func TestBuildUpgradeBundleIsStableAcrossRebuilds(t *testing.T) {
	run, targets, artifacts, layout := bundleFixture()
	run.CreatedAt = time.Date(2026, 11, 12, 8, 0, 0, 0, time.UTC)
	targets[0].Attempt = 1
	targets[1].Attempt = 1
	first := time.Date(2026, 11, 12, 9, 0, 0, 0, time.UTC)
	second := time.Date(2026, 11, 12, 11, 30, 0, 0, time.UTC)
	_, rawA, digestA, err := BuildUpgradeBundle(run, targets, artifacts, layout, first)
	if err != nil {
		t.Fatal(err)
	}
	_, rawB, digestB, err := BuildUpgradeBundle(run, targets, artifacts, layout, second)
	if err != nil {
		t.Fatal(err)
	}
	if digestA != digestB || string(rawA) != string(rawB) {
		t.Fatalf("rebuild changed the bundle digest: %s vs %s", digestA, digestB)
	}
}

// 一台构建机可以交叉产出其它平台的组件：槽位平台必须取自制品本身。
func TestBuildUpgradeBundleUsesArtifactPlatformForCrossBuilds(t *testing.T) {
	run, _, _, layout := bundleFixture()
	now := time.Date(2026, 11, 12, 9, 0, 0, 0, time.UTC)
	targets := []Target{{TargetID: "mac-01", OS: "darwin", Arch: "amd64", Required: true, Status: TargetReady}}
	artifacts := []Artifact{
		{ID: 1, RunID: run.ID, TargetID: "mac-01", Role: "desktop-installer", Name: "Syntropy-0.5.16.dmg", Size: 2048, SHA256: "sha256:" + strings.Repeat("d", 64)},
		{ID: 2, RunID: run.ID, TargetID: "mac-01", Role: "desktop-installer", OS: "windows", Arch: "AMD64", Name: "SyntropySetup-0.5.16.exe", Size: 4096, SHA256: "sha256:" + strings.Repeat("e", 64)},
	}
	bundle, _, _, err := BuildUpgradeBundle(run, targets, artifacts, layout, now)
	if err != nil {
		t.Fatal(err)
	}
	slots := bundle.Components["product"].Slots
	if len(slots) != 2 {
		t.Fatalf("slots = %+v", slots)
	}
	if slots[0].OS != "darwin" || slots[0].Arch != "amd64" || slots[1].OS != "windows" || slots[1].Arch != "amd64" {
		t.Fatalf("cross-build slots = %+v", slots)
	}
	if slots[1].Name != "SyntropySetup-0.5.16.exe" {
		t.Fatalf("windows slot = %+v", slots[1])
	}

	// 必需的 target 如果一条制品都没贡献，仍然要报错。
	extra := append(append([]Target{}, targets...), Target{TargetID: "windows-01", OS: "windows", Arch: "amd64", Required: true, Status: TargetReady})
	if _, _, _, err := BuildUpgradeBundle(run, extra, artifacts, layout, now); !errors.Is(err, ErrInvalid) {
		t.Fatalf("uncovered required target err = %v", err)
	}
}

func TestBuildUpgradeBundleDerivesContentVersionFromArtifactName(t *testing.T) {
	run, targets, artifacts, layout := bundleFixture()
	layout.Components = map[string]string{"content-templates": "templates"}
	layout.ComponentVersions = map[string]string{}
	artifacts = append(artifacts, Artifact{
		ID: 9, RunID: run.ID, TargetID: "darwin-amd64", Role: "content-templates",
		Name: "templates-1.2.0.tar.gz", Size: 512, SHA256: "sha256:" + strings.Repeat("f", 64),
	})
	now := time.Date(2026, 11, 12, 9, 0, 0, 0, time.UTC)
	bundle, _, _, err := BuildUpgradeBundle(run, targets, artifacts, layout, now)
	if err != nil {
		t.Fatal(err)
	}
	if got := bundle.Components["templates"].Version; got != "1.2.0" {
		t.Fatalf("templates version = %q", got)
	}

	artifacts[len(artifacts)-1].Name = "templates-latest.tar.gz"
	if _, _, _, err := BuildUpgradeBundle(run, targets, artifacts, layout, now); !errors.Is(err, ErrInvalid) {
		t.Fatalf("unversioned content artifact err = %v", err)
	}
}

func TestWorkerBundleGateRejectsMissingRequiredSlots(t *testing.T) {
	run := &Run{ID: "rrun_worker", Version: "1.2.3", BuildVersion: "1.2.3.2026-01-01", Channel: "stable", ResolvedCommit: "0123456789abcdef0123456789abcdef01234567", Status: RunStaged}
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	digest := "sha256:" + strings.Repeat("a", 64)
	layout := BundleLayout{Product: "product", Slots: map[string]string{
		"nbot": "nbot", "codex": "codex", "node-repl": "node-repl", "node-runtime": "node-runtime", "worker-bootstrap": "worker-bootstrap",
	}}
	makeArtifacts := func(platform string, slots []string) ([]Target, []Artifact) {
		osName, archName := splitTargetID(platform)
		target := Target{TargetID: platform, OS: osName, Arch: archName, Required: true, Status: TargetReady}
		var artifacts []Artifact
		for i, slot := range slots {
			artifacts = append(artifacts, Artifact{
				ID: int64(i + 1), RunID: run.ID, TargetID: platform, Role: slot,
				Name: slot + "-" + platform + ".bin", OS: osName, Arch: archName, Size: 16, SHA256: digest,
			})
		}
		return []Target{target}, artifacts
	}
	for _, platform := range []string{"linux-amd64", "linux-arm64", "windows-amd64"} {
		all := []string{"nbot", "codex", "node-repl", "node-runtime", "worker-bootstrap"}
		localLayout := layout
		if platform == "linux-arm64" {
			all = []string{"nbot", "node-repl", "node-runtime", "worker-bootstrap"}
			localLayout.Slots = map[string]string{
				"nbot": "nbot", "node-repl": "node-repl", "node-runtime": "node-runtime", "worker-bootstrap": "worker-bootstrap",
			}
		}
		targets, artifacts := makeArtifacts(platform, all)
		if _, _, _, err := BuildUpgradeBundle(run, targets, artifacts, localLayout, now); err != nil {
			t.Fatalf("complete %s bundle rejected: %v", platform, err)
		}
		osName, archName := splitTargetIDPair(platform)
		for _, omitted := range RequiredWorkerSlots(osName, archName) {
			var partial []string
			for _, slot := range all {
				if slot != omitted {
					partial = append(partial, slot)
				}
			}
			targets, artifacts := makeArtifacts(platform, partial)
			if _, _, _, err := BuildUpgradeBundle(run, targets, artifacts, localLayout, now); err == nil {
				t.Fatalf("%s bundle missing %s was accepted", platform, omitted)
			}
		}
	}
}

func splitTargetIDPair(platform string) (string, string) {
	parts := strings.SplitN(platform, "-", 2)
	if len(parts) != 2 {
		return platform, ""
	}
	return parts[0], parts[1]
}
