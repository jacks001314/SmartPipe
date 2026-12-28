package releasev2

import (
	"strings"
	"testing"
)

func TestDefaultDestinations(t *testing.T) {
	cases := map[string]string{
		"installer": "github,update:full",
		"thin":      "update:thin",
		"manifest":  "update:manifest",
		"binary":    "update:full",
		"content":   "update:full",
	}
	for kind, want := range cases {
		if got := strings.Join(DefaultDestinations(kind, nil), ","); got != want {
			t.Fatalf("kind %s = %q, want %q", kind, got, want)
		}
	}
	binary := DefaultDestinations("binary", []string{"github"})
	if strings.Join(binary, ",") != "update:full" {
		t.Fatalf("binary explicit github destinations = %v", binary)
	}
	mixed := DefaultDestinations("binary", []string{"github", "update:product"})
	if strings.Join(mixed, ",") != "update:product" {
		t.Fatalf("mixed explicit destinations = %v", mixed)
	}
	installer := DefaultDestinations("installer", []string{"github", "update:full"})
	if strings.Join(installer, ",") != "github,update:full" {
		t.Fatalf("installer explicit destinations = %v", installer)
	}
}

func TestGitHubInstallersOnly(t *testing.T) {
	artifacts := []Artifact{
		{Name: "SyntropySetup.exe", Kind: "installer", Destinations: []string{"github", "update:full"}},
		{Name: "Syntropy-0.5.55.dmg", Kind: "full", Destinations: []string{"github", "update:full"}},
		{Name: "Syntropy.zip", Kind: "update-full", Destinations: []string{"github", "update:full"}},
		{Name: "node-runtime", Kind: "binary", Destinations: []string{"github"}},
		{Name: "update-bundle.json", Kind: "manifest", Destinations: []string{"github"}},
		{Name: "SyntropySetup.exe.thin", Kind: "thin", Destinations: []string{"github"}},
		{Name: "SyntropySetup.exe", Kind: "", Destinations: []string{"github"}},
		{Name: "SyntropySetup.exe", Kind: "installer", Destinations: []string{"update:full"}},
	}
	got := GitHubInstallersOnly(artifacts)
	if len(got) != 3 {
		t.Fatalf("GitHub installers = %+v", got)
	}
	for _, artifact := range got {
		if !IsGitHubInstaller(artifact) {
			t.Fatalf("IsGitHubInstaller(%s) = false", artifact.Name)
		}
	}
	for _, artifact := range artifacts[3:] {
		if IsGitHubInstaller(artifact) {
			t.Fatalf("non-installer %s/%s unexpectedly eligible", artifact.Kind, artifact.Name)
		}
	}
}
