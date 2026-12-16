package testlab

import (
	"archive/tar"
	"compress/gzip"
	"fmt"
	"io"
	"path"
	"strings"
)

const (
	MaxStoryBundleFiles = 200
	MaxStoryBundleBytes = 16 << 20
)

// BundleStoryFile is one Markdown story extracted from a scheduler-owned
// archive. Path keeps the repository-relative name so the operator can tell
// where a story came from; SlugHint turns that path into a stable library id.
type BundleStoryFile struct {
	Path     string
	SlugHint string
	Content  string
	Err      string
}

// SlugifyPath maps tests/stories/hotswap/restore.md to hotswap-restore.
func SlugifyPath(rel string) string {
	rel = strings.ReplaceAll(rel, "\\", "/")
	rel = strings.TrimSuffix(rel, path.Ext(rel))
	return Slugify(rel)
}

// ParseStoryBundle reads a gzipped tar produced by the scheduler. It never
// follows links, never escapes the archive root, and caps both the number of
// stories and the total bytes so one bad bundle cannot exhaust the console.
func ParseStoryBundle(r io.Reader) ([]BundleStoryFile, error) {
	gz, err := gzip.NewReader(r)
	if err != nil {
		return nil, fmt.Errorf("%w: bundle must be a gzip tar", ErrInvalid)
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	var out []BundleStoryFile
	var total int64
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("%w: broken bundle: %v", ErrInvalid, err)
		}
		if hdr.Typeflag != tar.TypeReg {
			continue
		}
		name := strings.ReplaceAll(hdr.Name, "\\", "/")
		name = strings.TrimPrefix(name, "./")
		clean := path.Clean(name)
		if clean == "." || path.IsAbs(clean) || strings.HasPrefix(clean, "../") ||
			strings.HasPrefix(clean, ".") || strings.Contains(clean, "/.") {
			continue
		}
		if !strings.EqualFold(path.Ext(clean), ".md") {
			continue
		}
		if len(out) >= MaxStoryBundleFiles {
			return nil, fmt.Errorf("%w: bundle has more than %d stories", ErrInvalid, MaxStoryBundleFiles)
		}
		data, err := io.ReadAll(io.LimitReader(tr, MaxStoryBodyBytes+1))
		if err != nil {
			return nil, fmt.Errorf("%w: cannot read %s: %v", ErrInvalid, clean, err)
		}
		total += int64(len(data))
		if total > MaxStoryBundleBytes {
			return nil, fmt.Errorf("%w: bundle exceeds %d bytes", ErrInvalid, MaxStoryBundleBytes)
		}
		entry := BundleStoryFile{Path: clean, SlugHint: SlugifyPath(clean)}
		if len(data) > MaxStoryBodyBytes {
			entry.Err = fmt.Sprintf("story %s exceeds %d bytes", clean, MaxStoryBodyBytes)
		} else {
			entry.Content = string(data)
		}
		out = append(out, entry)
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("%w: bundle contains no markdown stories", ErrInvalid)
	}
	return out, nil
}
