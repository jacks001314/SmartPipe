package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"smartpipe/backend/internal/releasev2"
)

func TestExpandArtifactGlobPlainAndDoubleStar(t *testing.T) {
	root := t.TempDir()
	must := func(rel string) {
		full := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	must("dist/SyntropySetup.exe")
	must("out/nested/deep/app.dmg")
	must("out/readme.txt")

	plain, err := expandArtifactGlob(root, "dist/*.exe")
	if err != nil {
		t.Fatal(err)
	}
	if len(plain) != 1 || filepath.Base(plain[0]) != "SyntropySetup.exe" {
		t.Fatalf("plain glob = %v", plain)
	}

	deep, err := expandArtifactGlob(root, "out/**/*.dmg")
	if err != nil {
		t.Fatal(err)
	}
	if len(deep) != 1 || filepath.Base(deep[0]) != "app.dmg" {
		t.Fatalf("double star glob = %v", deep)
	}

	none, err := expandArtifactGlob(root, "dist/*.msi")
	if err != nil {
		t.Fatal(err)
	}
	if len(none) != 0 {
		t.Fatalf("expected no matches, got %v", none)
	}
}

func TestArtifactKindFallbackDrivesDestinations(t *testing.T) {
	root := t.TempDir()
	file := filepath.Join(root, "dist", "SyntropySetup.exe")
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte("fixture"), 0o644); err != nil {
		t.Fatal(err)
	}
	rule := releasev2.ArtifactRule{Role: "installer", Glob: "dist/*.exe"}
	kind := firstNonEmpty(rule.Kind, rule.Role)
	if got := strings.Join(releasev2.DefaultDestinations(kind, rule.Destinations), ","); got != "github,update:full" {
		t.Fatalf("installer destinations = %q", got)
	}
	rule = releasev2.ArtifactRule{Role: "node-runtime", Kind: "binary", Glob: "dist/*.exe", Destinations: []string{"github", "update:product"}}
	kind = firstNonEmpty(rule.Kind, rule.Role)
	if got := strings.Join(releasev2.DefaultDestinations(kind, rule.Destinations), ","); got != "update:product" {
		t.Fatalf("binary destinations = %q", got)
	}
}
