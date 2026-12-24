package releasev2

import (
	"strings"
	"testing"
)

func TestProjectReleaseConfigHostPlatform(t *testing.T) {
	cfg := &ProjectReleaseConfig{ProjectID: "prj_1", Builds: map[string]BuildRecipe{
		"windows-amd64": {Build: "make", HostOS: "DARWIN", HostArch: "AMD64"},
	}}
	if err := cfg.Normalize(); err != nil {
		t.Fatalf("normalize: %v", err)
	}
	recipe := cfg.Builds["windows-amd64"]
	if recipe.HostOS != "darwin" || recipe.HostArch != "amd64" {
		t.Fatalf("host=%q/%q", recipe.HostOS, recipe.HostArch)
	}
}

func TestProjectReleaseConfigHostPlatformMustBePaired(t *testing.T) {
	cfg := &ProjectReleaseConfig{ProjectID: "prj_1", Builds: map[string]BuildRecipe{
		"windows-amd64": {Build: "make", HostOS: "darwin"},
	}}
	if err := cfg.Normalize(); err == nil {
		t.Fatal("expected error for unpaired host platform")
	}
}

func TestProjectReleaseConfigRetiresLegacySyntropyContent(t *testing.T) {
	cfg := &ProjectReleaseConfig{
		ProjectID: "prj_syntropy",
		Builds: map[string]BuildRecipe{
			"windows-amd64": {
				Build: "cd desktop_app && node tools/content-release-check.mjs && pnpm install --frozen-lockfile && node tools/update-bundle.mjs --platform windows-amd64",
				Artifacts: []ArtifactRule{
					{Role: "installer", Kind: "installer", Glob: "desktop_app/dist/installers/windows-amd64/*.exe"},
					{Role: "content-templates", Kind: "content", Glob: "desktop_app/dist/update-bundle/content/templates-*.tar.gz"},
					{Role: "content-skills", Kind: "content", Glob: "desktop_app/dist/update-bundle/content/skills-*.tar.gz"},
				},
			},
		},
		Publishing: map[string]map[string]any{
			"update_service": {
				"component": "product",
				"components": map[string]any{
					"templates": map[string]any{"artifactRole": "content-templates"},
					"skills":    map[string]any{"artifactRole": "content-skills"},
				},
			},
		},
	}
	if err := cfg.Normalize(); err != nil {
		t.Fatalf("normalize legacy config: %v", err)
	}
	recipe := cfg.Builds["windows-amd64"]
	if strings.Contains(recipe.Build, "content-release-check") {
		t.Fatalf("legacy build command survived: %q", recipe.Build)
	}
	if len(recipe.Artifacts) != 1 || recipe.Artifacts[0].Role != "installer" {
		t.Fatalf("legacy content artifacts survived: %+v", recipe.Artifacts)
	}
	update := cfg.Publishing["update_service"]
	if _, ok := update["components"]; ok {
		t.Fatalf("legacy update_service.components survived: %+v", update)
	}
}
