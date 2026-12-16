package testlab

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"strings"
	"testing"
)

func storyBundle(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	names := make([]string, 0, len(files))
	for name := range files {
		names = append(names, name)
	}
	for _, name := range names {
		body := []byte(files[name])
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(body)), Typeflag: tar.TypeReg}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(body); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestParseStoryBundleUsesDirectoryAsSlug(t *testing.T) {
	data := storyBundle(t, map[string]string{
		"tests/stories/hotswap/restore.md": "---\ntitle: Restore\n---\nbody",
		"tests/stories/README.md":          "# not a story directory\n",
		"tests/stories/notes.txt":          "ignored",
		"../evil.md":                       "traversal",
		"tests/stories/.hidden/secret.md":  "hidden",
	})
	files, err := ParseStoryBundle(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 2 {
		t.Fatalf("expected two stories, got %+v", files)
	}
	byPath := map[string]BundleStoryFile{}
	for _, file := range files {
		byPath[file.Path] = file
	}
	if got := byPath["tests/stories/hotswap/restore.md"].SlugHint; got != "tests-stories-hotswap-restore" {
		t.Fatalf("slug hint: %q", got)
	}
	if byPath["tests/stories/README.md"].SlugHint != "tests-stories-readme" {
		t.Fatalf("readme slug: %q", byPath["tests/stories/README.md"].SlugHint)
	}
}

func TestParseStoryBundleRejectsBrokenInput(t *testing.T) {
	if _, err := ParseStoryBundle(strings.NewReader("not gzip")); err == nil {
		t.Fatal("non-gzip bundle must fail")
	}
	empty := storyBundle(t, map[string]string{"notes.txt": "x"})
	if _, err := ParseStoryBundle(bytes.NewReader(empty)); err == nil {
		t.Fatal("bundle without markdown must fail")
	}
}

func TestParseStoryBundleFlagsOversizedStory(t *testing.T) {
	huge := strings.Repeat("x", MaxStoryBodyBytes+1)
	data := storyBundle(t, map[string]string{"a.md": huge, "b.md": "ok"})
	files, err := ParseStoryBundle(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	flagged := false
	for _, file := range files {
		if file.Path == "a.md" && file.Err != "" {
			flagged = true
		}
		if file.Path == "b.md" && file.Err != "" {
			t.Fatalf("small story must stay readable: %+v", file)
		}
	}
	if len(files) != 2 || !flagged {
		t.Fatalf("oversized story must be flagged: %+v", files)
	}
}
