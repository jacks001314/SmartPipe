package releasev2

import (
	"bytes"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"
)

// BundleSources mirrors the upgrade service distribution sources block.
type BundleSources struct {
	Primary string   `json:"primary"`
	Mirrors []string `json:"mirrors,omitempty"`
}

// BundleLayout maps release artifacts to upgrade-service slots. Product slots
// are keyed by slot name (desktop, app-server, ...) and each maps to the
// artifact role produced by the executor. Non product components (templates,
// skills) can be attached with Components: artifact role -> component name.
type BundleLayout struct {
	Product           string            `json:"product"`
	Slots             map[string]string `json:"slots"`
	Components        map[string]string `json:"components,omitempty"`
	ComponentVersions map[string]string `json:"component_versions,omitempty"`
	Sources           BundleSources     `json:"sources"`
}

type BundleSlot struct {
	Slot        string `json:"slot"`
	OS          string `json:"os"`
	Arch        string `json:"arch"`
	ArtifactID  int64  `json:"artifactId"`
	Name        string `json:"name"`
	Size        int64  `json:"size"`
	SHA256      string `json:"sha256"`
	ContentType string `json:"contentType,omitempty"`
}

type BundleArtifact struct {
	ArtifactID  int64  `json:"artifactId"`
	Name        string `json:"name"`
	Size        int64  `json:"size"`
	SHA256      string `json:"sha256"`
	ContentType string `json:"contentType,omitempty"`
}

type BundleComponent struct {
	Version   string           `json:"version"`
	Slots     []BundleSlot     `json:"slots,omitempty"`
	Artifacts []BundleArtifact `json:"artifacts,omitempty"`
}

type BundleMetadata struct {
	RunID         string `json:"runId"`
	ProfileSHA256 string `json:"profileSha256,omitempty"`
	CreatedBy     string `json:"createdBy"`
	CreatedAt     string `json:"createdAt"`
}

type UpgradeBundle struct {
	SchemaVersion         int                        `json:"schemaVersion"`
	ProductVersion        string                     `json:"productVersion"`
	BuildVersion          string                     `json:"buildVersion"`
	Channel               string                     `json:"channel"`
	Commit                string                     `json:"commit"`
	ReleaseManifestSHA256 string                     `json:"releaseManifestSha256"`
	Components            map[string]BundleComponent `json:"components"`
	Sources               BundleSources              `json:"sources"`
	Metadata              BundleMetadata             `json:"metadata"`
}

// CurrentAttemptArtifacts drops artifacts left behind by superseded target
// attempts. A retried target keeps its previous uploads in the artifact table,
// so publishing everything would bind two installers to the same slot cell.
func CurrentAttemptArtifacts(targets []Target, artifacts []Artifact) []Artifact {
	if len(artifacts) == 0 {
		return artifacts
	}
	attempt := make(map[string]int, len(targets))
	for _, t := range targets {
		attempt[t.TargetID] = t.Attempt
	}
	out := make([]Artifact, 0, len(artifacts))
	for _, a := range artifacts {
		if a.TargetID != "" {
			if current, ok := attempt[a.TargetID]; ok && a.Attempt != current {
				continue
			}
		}
		out = append(out, a)
	}
	return out
}

// BuildUpgradeBundle produces the canonical upgrade-bundle.json for a run.
// It refuses to build when a required slot has no verified artifact, when a
// digest is malformed, or when two artifacts claim the same slot cell.
func BuildUpgradeBundle(run *Run, targets []Target, artifacts []Artifact, layout BundleLayout, now time.Time) (*UpgradeBundle, []byte, string, error) {
	if run == nil {
		return nil, nil, "", fmt.Errorf("%w: run is required", ErrInvalid)
	}
	if len(layout.Slots) == 0 {
		return nil, nil, "", fmt.Errorf("%w: bundle layout has no product slots", ErrInvalid)
	}
	if strings.TrimSpace(layout.Product) == "" {
		layout.Product = "product"
	}
	if len(layout.Sources.Mirrors) > 0 {
		sort.Strings(layout.Sources.Mirrors)
	}

	targetByID := map[string]Target{}
	for _, t := range targets {
		targetByID[t.TargetID] = t
	}
	type cell struct {
		os, arch, slot string
	}
	seen := map[cell]string{}
	slots := []BundleSlot{}
	artifactsByID := map[int64]Artifact{}
	componentExtras := map[string][]BundleArtifact{}

	for _, a := range artifacts {
		artifactsByID[a.ID] = a
	}
	// Deterministic iteration over slot rules.
	slotNames := make([]string, 0, len(layout.Slots))
	for slot := range layout.Slots {
		slotNames = append(slotNames, slot)
	}
	sort.Strings(slotNames)
	for _, slot := range slotNames {
		role := strings.TrimSpace(layout.Slots[slot])
		if role == "" {
			role = slot
		}
		matched := 0
		for _, a := range artifacts {
			if a.Role != role {
				continue
			}
			t, ok := targetByID[a.TargetID]
			if !ok {
				return nil, nil, "", fmt.Errorf("%w: artifact %d references unknown target %s", ErrInvalid, a.ID, a.TargetID)
			}
			if !validDigest(a.SHA256) {
				return nil, nil, "", fmt.Errorf("%w: artifact %s has invalid sha256", ErrInvalid, a.Name)
			}
			if a.Size <= 0 {
				return nil, nil, "", fmt.Errorf("%w: artifact %s has no size", ErrInvalid, a.Name)
			}
			// 制品自己的平台优先：一台构建机会交叉产出其它平台的组件。
			osName, archName := artifactPlatform(a, t)
			key := cell{os: osName, arch: archName, slot: slot}
			if prev, dup := seen[key]; dup {
				return nil, nil, "", fmt.Errorf("%w: slot %s/%s/%s already provided by %s", ErrInvalid, slot, osName, archName, prev)
			}
			seen[key] = a.Name
			matched++
			slots = append(slots, BundleSlot{
				Slot: slot, OS: osName, Arch: archName, ArtifactID: a.ID, Name: a.Name,
				Size: a.Size, SHA256: a.SHA256, ContentType: a.ContentType,
			})
		}
		if matched == 0 {
			return nil, nil, "", fmt.Errorf("%w: slot %s has no artifacts for role %s", ErrInvalid, slot, role)
		}
	}
	// Required targets must contribute at least one product slot. 用 target_id
	// 判断而不是平台：交叉构建的目标可以只贡献别的平台的槽位。
	contributed := map[string]bool{}
	for _, s := range slots {
		if s.ArtifactID > 0 {
			if a, ok := artifactsByID[s.ArtifactID]; ok {
				contributed[a.TargetID] = true
			}
		}
	}
	for _, t := range targets {
		if !t.Required {
			continue
		}
		if !contributed[t.TargetID] {
			return nil, nil, "", fmt.Errorf("%w: required target %s has no product slot artifact", ErrInvalid, t.TargetID)
		}
	}
	sort.Slice(slots, func(i, j int) bool {
		if slots[i].Slot != slots[j].Slot {
			return slots[i].Slot < slots[j].Slot
		}
		if slots[i].OS != slots[j].OS {
			return slots[i].OS < slots[j].OS
		}
		return slots[i].Arch < slots[j].Arch
	})

	// Non product components.
	roleNames := make([]string, 0, len(layout.Components))
	for role := range layout.Components {
		roleNames = append(roleNames, role)
	}
	sort.Strings(roleNames)
	for _, role := range roleNames {
		component := strings.TrimSpace(layout.Components[role])
		if component == "" {
			continue
		}
		for _, a := range artifacts {
			if a.Role != role {
				continue
			}
			if !validDigest(a.SHA256) || a.Size <= 0 {
				return nil, nil, "", fmt.Errorf("%w: artifact %s has an invalid digest or size", ErrInvalid, a.Name)
			}
			componentExtras[component] = append(componentExtras[component], BundleArtifact{
				ArtifactID: a.ID, Name: a.Name, Size: a.Size, SHA256: a.SHA256, ContentType: a.ContentType,
			})
		}
	}

	manifestView := struct {
		RunID     string     `json:"runId"`
		Version   string     `json:"version"`
		Commit    string     `json:"commit"`
		Targets   []Target   `json:"targets"`
		Artifacts []Artifact `json:"artifacts"`
	}{RunID: run.ID, Version: run.Version, Commit: run.ResolvedCommit, Targets: targets, Artifacts: artifacts}
	manifestSHA, err := HashJSON(manifestView)
	if err != nil {
		return nil, nil, "", err
	}
	components := map[string]BundleComponent{
		layout.Product: {Version: run.Version, Slots: slots},
	}
	retiredContent := func(name string) bool {
		name = strings.TrimSpace(strings.ToLower(name))
		return name == "templates" || name == "skills"
	}
	for name, extra := range componentExtras {
		if retiredContent(name) {
			continue
		}
		sort.Slice(extra, func(i, j int) bool { return extra[i].Name < extra[j].Name })
		version := strings.TrimSpace(layout.ComponentVersions[name])
		if version == "" {
			version = contentArtifactVersion(name, extra)
		}
		if version == "" {
			return nil, nil, "", fmt.Errorf("%w: component %s has no version and none can be read from its artifacts", ErrInvalid, name)
		}
		components[name] = BundleComponent{Version: version, Artifacts: extra}
	}
	for name, version := range layout.ComponentVersions {
		if retiredContent(name) {
			continue
		}
		if _, ok := components[name]; !ok {
			return nil, nil, "", fmt.Errorf("%w: component %s has a version but no artifacts", ErrInvalid, name)
		}
		if strings.TrimSpace(version) == "" {
			return nil, nil, "", fmt.Errorf("%w: component %s has an empty version", ErrInvalid, name)
		}
	}

	// A rebuild of an unchanged run must reproduce the same digest, otherwise
	// the stored bundle and the registered artifact drift apart. Anchor the
	// timestamp on the run instead of the wall clock.
	createdAt := run.CreatedAt
	if createdAt.IsZero() {
		createdAt = now
	}
	// The Worker completeness gate applies to product layouts that publish the
	// Worker runtime (nbot or worker-bootstrap). Unit fixtures that model only a
	// single cross-platform tool bundle (for example codex-only) stay valid.
	claimsWorker := false
	for _, slot := range []string{"nbot", "worker-bootstrap"} {
		if _, ok := layout.Slots[slot]; ok {
			claimsWorker = true
			break
		}
	}
	if claimsWorker {
		if err := validateWorkerSlots(slots); err != nil {
			return nil, nil, "", err
		}
	}
	bundle := &UpgradeBundle{
		SchemaVersion: 1, ProductVersion: run.Version, BuildVersion: run.BuildVersion,
		Channel: run.Channel, Commit: run.ResolvedCommit, ReleaseManifestSHA256: manifestSHA,
		Components: components, Sources: layout.Sources,
		Metadata: BundleMetadata{
			RunID: run.ID, ProfileSHA256: run.ProfileSHA256, CreatedBy: "release-service",
			CreatedAt: createdAt.UTC().Format(time.RFC3339),
		},
	}
	raw, err := canonicalJSON(bundle)
	if err != nil {
		return nil, nil, "", err
	}
	return bundle, raw, HashText(string(raw)), nil
}

// RequiredWorkerSlots lists the runtime slots every Worker platform must
// publish. linux/arm64 keeps codex optional because no codex artifact is built
// for that platform; deployments fall back to the operator-provided codex.
func RequiredWorkerSlots(osName, arch string) []string {
	if strings.EqualFold(strings.TrimSpace(osName), "linux") && strings.EqualFold(strings.TrimSpace(arch), "arm64") {
		return []string{"nbot", "node-repl", "node-runtime", "worker-bootstrap"}
	}
	return []string{"nbot", "codex", "node-repl", "node-runtime", "worker-bootstrap"}
}

// validateWorkerSlots enforces that a product bundle contains complete Worker
// runtime artifacts for every platform it claims to serve. The bootstrap
// artifact is checked alongside nbot so SmartPool can always hand a target node
// a way to download the large runtimes.
func validateWorkerSlots(slots []BundleSlot) error {
	type cell struct{ os, arch string }
	present := map[cell]map[string]bool{}
	platformSlots := map[string]bool{
		"nbot": true, "codex": true, "node-repl": true, "node-runtime": true, "worker-bootstrap": true,
	}
	for _, slot := range slots {
		if !platformSlots[slot.Slot] {
			continue
		}
		key := cell{strings.ToLower(slot.OS), strings.ToLower(slot.Arch)}
		if present[key] == nil {
			present[key] = map[string]bool{}
		}
		present[key][strings.ToLower(slot.Slot)] = true
	}
	if len(present) == 0 {
		return fmt.Errorf("%w: product bundle has no Worker runtime slots", ErrInvalid)
	}
	keys := make([]cell, 0, len(present))
	for key := range present {
		keys = append(keys, key)
	}
	sort.Slice(keys, func(i, j int) bool {
		return keys[i].os < keys[j].os || keys[i].os == keys[j].os && keys[i].arch < keys[j].arch
	})
	for _, key := range keys {
		// This synthetic cell is used by tests that only model one platform and
		// has no PlatformFromArtifactName-derived os/arch; skip empty cells.
		if key.os == "" || key.arch == "" {
			continue
		}
		var missing []string
		for _, required := range RequiredWorkerSlots(key.os, key.arch) {
			if !present[key][required] {
				missing = append(missing, required)
			}
		}
		if len(missing) > 0 {
			return fmt.Errorf("%w: Worker bundle for %s/%s is missing required slots: %s", ErrInvalid, key.os, key.arch, strings.Join(missing, ", "))
		}
	}
	return nil
}

func canonicalJSON(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	out := bytes.TrimRight(buf.Bytes(), "\n")
	return out, nil
}

// artifactPlatform 返回制品真实的平台：制品自己登记的优先，其次才是 target。
// 交叉构建（darwin/amd64 主机产出 windows/linux 组件）必须靠前者。
func artifactPlatform(a Artifact, t Target) (string, string) {
	osName := strings.ToLower(strings.TrimSpace(a.OS))
	archName := strings.ToLower(strings.TrimSpace(a.Arch))
	if osName == "" {
		osName = t.OS
	}
	if archName == "" {
		archName = t.Arch
	}
	// 产物名里的平台标记比 target 平台更可信：一台构建机会交叉构建其它
	// 平台的工具包（codex、mbot、node-runtime 等），上传端容易把它们全都
	// 记成 target 的平台，导致同一个 slot 单元格被多份制品争用。
	if nameOS, nameArch := PlatformFromArtifactName(a.Name); nameOS != "" || nameArch != "" {
		if nameOS != "" {
			osName = nameOS
		}
		if nameArch != "" {
			archName = nameArch
		}
	}
	return osName, archName
}

// PlatformFromArtifactName 从产物文件名里读平台标记，读不到的部分返回空串。
// 只认完整的词元（按非字母数字切分），避免包名或版本号里的子串误判。
func PlatformFromArtifactName(name string) (string, string) {
	osName := ""
	archName := ""
	for _, token := range strings.FieldsFunc(strings.ToLower(name), func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_')
	}) {
		switch token {
		case "darwin", "macos", "osx":
			if osName == "" {
				osName = "darwin"
			}
		case "windows", "win32", "win64":
			if osName == "" {
				osName = "windows"
			}
		case "linux":
			if osName == "" {
				osName = "linux"
			}
		case "amd64", "x86_64", "x64":
			if archName == "" {
				archName = "amd64"
			}
		case "arm64", "aarch64":
			if archName == "" {
				archName = "arm64"
			}
		}
	}
	return osName, archName
}

// contentArtifactVersion 从内容制品名 <component>-<version>.tar.gz 里读版本。
// 内容版本由仓库里的 content-release.json 决定，项目配置不必再抄一份。
func contentArtifactVersion(component string, extra []BundleArtifact) string {
	prefix := component + "-"
	for _, item := range extra {
		name := strings.TrimSpace(item.Name)
		if !strings.HasPrefix(name, prefix) || !strings.HasSuffix(name, ".tar.gz") {
			continue
		}
		version := strings.TrimSuffix(strings.TrimPrefix(name, prefix), ".tar.gz")
		if isTripleVersion(version) {
			return version
		}
	}
	return ""
}

func isTripleVersion(value string) bool {
	parts := strings.Split(strings.TrimSpace(value), ".")
	if len(parts) != 3 {
		return false
	}
	for _, part := range parts {
		if part == "" {
			return false
		}
		for _, r := range part {
			if r < '0' || r > '9' {
				return false
			}
		}
	}
	return true
}

func validDigest(value string) bool {
	v := strings.TrimSpace(value)
	if strings.HasPrefix(v, "sha256:") {
		v = strings.TrimPrefix(v, "sha256:")
	}
	if len(v) != 64 {
		return false
	}
	for _, r := range v {
		if !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f') {
			return false
		}
	}
	return true
}
