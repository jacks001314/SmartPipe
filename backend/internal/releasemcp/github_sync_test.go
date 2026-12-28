package releasemcp

import (
	"testing"

	"smartpipe/backend/internal/releasepublish"
	"smartpipe/backend/internal/releasev2"
)

func TestGitHubStaleAssetsKeepsOtherVersionsAndExpectedFiles(t *testing.T) {
	release := &releasepublish.GitHubRelease{Assets: []releasepublish.GitHubAsset{
		{ID: 1, Name: "Syntropy-arm64-0.5.17.2026-11-14.dmg"},
		{ID: 2, Name: "Syntropy-arm64-0.5.17.2026-11-13.dmg"},
		{ID: 3, Name: "SHA256SUMS"},
		{ID: 4, Name: "Syntropy-arm64-0.5.16.2026-11-12.dmg"},
	}}
	artifacts := []releasev2.Artifact{
		{Name: "Syntropy-arm64-0.5.17.2026-11-13.dmg", Kind: "installer", Destinations: []string{"github"}},
		{Name: "node-runtime", Kind: "binary", Destinations: []string{"github"}},
		{Name: "update-bundle.json", Destinations: []string{"update:full"}},
	}
	stale := githubStaleAssets(release, artifacts, "0.5.17")
	if len(stale) != 1 || stale[0].ID != 1 {
		t.Fatalf("stale = %+v, want only the 2026-11-14 asset", stale)
	}
}

func TestGitHubStaleAssetsEmptyWithoutVersion(t *testing.T) {
	release := &releasepublish.GitHubRelease{Assets: []releasepublish.GitHubAsset{{ID: 1, Name: "x-0.5.17.dmg"}}}
	if got := githubStaleAssets(release, nil, ""); len(got) != 0 {
		t.Fatalf("stale = %+v, want none without version", got)
	}
}

func TestGitHubStaleAssetsTreatsStaleBinaryWithGitHubAsNotExpected(t *testing.T) {
	release := &releasepublish.GitHubRelease{Assets: []releasepublish.GitHubAsset{
		{ID: 1, Name: "SyntropySetup-0.5.55.2026-12-27.exe"},
		{ID: 2, Name: "node-runtime-0.5.55.2026-12-27"},
	}}
	artifacts := []releasev2.Artifact{
		{Name: "SyntropySetup-0.5.55.2026-12-27.exe", Kind: "installer", Destinations: []string{"github", "update:full"}},
		{Name: "node-runtime-0.5.55.2026-12-27", Kind: "binary", Destinations: []string{"github"}},
	}
	stale := githubStaleAssets(release, artifacts, "0.5.55")
	if len(stale) != 1 || stale[0].ID != 2 {
		t.Fatalf("stale = %+v, want stale binary to be removed", stale)
	}
}

func TestDeliversToGitHubRequiresInstaller(t *testing.T) {
	binary := releasev2.Artifact{Name: "node-runtime", Kind: "binary", Destinations: []string{"github", "update:product"}}
	if deliversTo(binary, "github") {
		t.Fatal("binary must not deliver to GitHub")
	}
	if !deliversTo(binary, "update:product") {
		t.Fatal("binary must keep its non-GitHub delivery rule")
	}
	installer := releasev2.Artifact{Name: "SyntropySetup.exe", Kind: "installer", Destinations: []string{"github", "update:full"}}
	if !deliversTo(installer, "github") {
		t.Fatal("installer should deliver to GitHub")
	}
}
