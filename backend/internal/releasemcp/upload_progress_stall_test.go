package releasemcp

import (
	"testing"
	"time"
)

func TestUploadProgressStalledFor(t *testing.T) {
	now := time.Now()
	progress := newUploadProgress(nil, "run", "actor", "prefix", "svc", "", 1)
	progress.lastAt = now.Add(-2 * time.Minute)
	if got := progress.stalledFor(now); got != 2*time.Minute {
		t.Fatalf("stalledFor = %s, want 2m", got)
	}
	progress.lastAt = time.Time{}
	if got := progress.stalledFor(now); got != 0 {
		t.Fatalf("zero lastAt stalledFor = %s, want 0", got)
	}
	var nilProgress *uploadProgress
	if got := nilProgress.stalledFor(now); got != 0 {
		t.Fatalf("nil progress stalledFor = %s, want 0", got)
	}
}
