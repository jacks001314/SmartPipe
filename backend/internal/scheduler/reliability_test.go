package scheduler

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"smartpipe/backend/internal/codexrunner"
)

// TestMessageFailureSettledAfterContextExpiry 回归：外层 context 到期后，
// HandleMessage 仍必须用全新的收尾上下文把 processing 落成 failed 并通知用户，
// 不能复用已经过期的 ctx。
func TestMessageFailureSettledAfterContextExpiry(t *testing.T) {
	h := newHarness(t, Config{})
	h.s.runner = RunnerFunc(func(ctx context.Context, spec codexrunner.Spec) (*codexrunner.Result, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	})

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	err := h.s.HandleMessage(ctx, msg("m-expire", "你好"))
	if err == nil {
		t.Fatal("expected timeout error")
	}
	rec := messageStatusByID(t, h, "m-expire")
	if rec.Status != "failed" {
		t.Fatalf("message must be settled as failed after timeout, got %q (%s)", rec.Status, rec.Reason)
	}
	if !strings.Contains(rec.Reason, "deadline exceeded") {
		t.Fatalf("reason should keep timeout cause, got %q", rec.Reason)
	}
	if len(h.notifier.all()) != 1 {
		t.Fatalf("failure notice should still be sent after timeout, got %#v", h.notifier.all())
	}
}

// TestSettleContextIgnoresParentCancellation 确保收尾上下文不受父 ctx 影响。
func TestSettleContextIgnoresParentCancellation(t *testing.T) {
	parent, cancel := context.WithCancel(context.Background())
	cancel()
	ctx, settleCancel := settleContext(parent)
	defer settleCancel()
	if ctx.Err() != nil {
		t.Fatalf("settle context must survive parent cancellation, err=%v", ctx.Err())
	}
	if _, ok := ctx.Deadline(); !ok {
		t.Fatal("settle context must carry a short deadline")
	}
}

// TestMessageTimeoutCoversTurnTimeout 回归：外层消息时限必须覆盖 TurnTimeout，
// 否则 runner 还没到自身上限就被外层掐断。
func TestMessageTimeoutCoversTurnTimeout(t *testing.T) {
	h := newHarness(t, Config{TurnTimeout: 30 * time.Minute})
	if got := h.s.messageTimeout(); got < 30*time.Minute {
		t.Fatalf("message timeout %s must cover turn timeout 30m", got)
	}
	if got := h.s.claimTTL(); got < h.s.messageTimeout() {
		t.Fatalf("claim ttl %s must cover message timeout %s", got, h.s.messageTimeout())
	}
}

// TestResolveModelEnvFailsFast 回归：缺少模型供应商或 base_url 时必须报错，
// 不能带着空环境启动 Codex 去连不可达的内置地址。
func TestResolveModelEnvFailsFast(t *testing.T) {
	h := newHarness(t, Config{})
	p := &Project{ID: "prj-1"}
	// 测试里默认不挂 ModelEnv 时保持放行。
	if env, err := h.s.resolveModelEnv(context.Background(), p); err != nil || env != nil {
		t.Fatalf("nil modelEnv should pass through, got env=%v err=%v", env, err)
	}

	h.s.modelEnv = func(ctx context.Context, projectID, providerID string) ([]string, error) {
		return []string{"OPENAI_BASE_URL=https://api.example.com/v1"}, nil
	}
	if _, err := h.s.resolveModelEnv(context.Background(), p); err == nil {
		t.Fatal("missing provider binding must be rejected")
	}

	p.ProviderID = "mpr-1"
	h.s.modelEnv = func(ctx context.Context, projectID, providerID string) ([]string, error) {
		return nil, errors.New("provider disabled")
	}
	if _, err := h.s.resolveModelEnv(context.Background(), p); err == nil {
		t.Fatal("provider lookup failure must be rejected")
	}

	h.s.modelEnv = func(ctx context.Context, projectID, providerID string) ([]string, error) {
		return []string{"OPENAI_API_KEY=k"}, nil
	}
	if _, err := h.s.resolveModelEnv(context.Background(), p); err == nil {
		t.Fatal("missing base_url must be rejected")
	}

	h.s.modelEnv = func(ctx context.Context, projectID, providerID string) ([]string, error) {
		return []string{"OPENAI_BASE_URL=https://api.example.com/v1", "OPENAI_API_KEY=k"}, nil
	}
	env, err := h.s.resolveModelEnv(context.Background(), p)
	if err != nil || len(env) != 2 {
		t.Fatalf("valid provider env should pass, got env=%v err=%v", env, err)
	}
}

// TestRecoverSettlesInFlightProcessingMessages 回归：调度器重启后，上次进程遗留的
// processing 消息不会再有人收尾，必须在启动时落成 failed。
func TestRecoverSettlesInFlightProcessingMessages(t *testing.T) {
	h := newHarness(t, Config{})
	now := time.Now()
	h.repo.messages = []MessageRecord{
		{PlatformMessageID: "m-inflight", Status: "processing", CreatedAt: now.Add(-time.Minute), UpdatedAt: now.Add(-time.Minute)},
		{PlatformMessageID: "m-answered", Status: "answered", CreatedAt: now.Add(-time.Minute), UpdatedAt: now.Add(-time.Minute)},
	}
	if err := h.s.Recover(context.Background()); err != nil {
		t.Fatalf("recover: %v", err)
	}
	if got := messageStatusByID(t, h, "m-inflight"); got.Status != "failed" || !strings.Contains(got.Reason, "重启") {
		t.Fatalf("in-flight message should be failed after restart, got %+v", got)
	}
	if got := messageStatusByID(t, h, "m-answered"); got.Status != "answered" {
		t.Fatalf("settled message must not be touched, got %s", got.Status)
	}
}

// TestReconcileMarksStaleProcessingMessagesFailed 回归：历史卡在 processing 的
// 消息应被调度器识别并落成 failed，仍在时限内的消息不受影响。
func TestReconcileMarksStaleProcessingMessagesFailed(t *testing.T) {
	h := newHarness(t, Config{TurnTimeout: 30 * time.Minute})
	now := time.Now()
	h.repo.messages = []MessageRecord{
		{PlatformMessageID: "m-stale", Status: "processing", CreatedAt: now.Add(-2 * time.Hour), UpdatedAt: now.Add(-2 * time.Hour)},
		{PlatformMessageID: "m-fresh", Status: "processing", CreatedAt: now.Add(-time.Minute), UpdatedAt: now.Add(-time.Minute)},
		{PlatformMessageID: "m-done", Status: "answered", CreatedAt: now.Add(-2 * time.Hour), UpdatedAt: now.Add(-2 * time.Hour)},
		{PlatformMessageID: "m-stale-recent-update", Status: "processing", CreatedAt: now.Add(-2 * time.Hour), UpdatedAt: now.Add(-time.Minute)},
	}
	if err := h.s.Reconcile(context.Background()); err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	if got := messageStatusByID(t, h, "m-stale"); got.Status != "failed" || got.Reason == "" {
		t.Fatalf("stale message should be failed with reason, got %+v", got)
	}
	if got := messageStatusByID(t, h, "m-fresh"); got.Status != "processing" {
		t.Fatalf("fresh message must stay processing, got %s", got.Status)
	}
	if got := messageStatusByID(t, h, "m-done"); got.Status != "answered" {
		t.Fatalf("settled message must not be touched, got %s", got.Status)
	}
	if got := messageStatusByID(t, h, "m-stale-recent-update"); got.Status != "processing" {
		t.Fatalf("recently updated message must stay processing, got %s", got.Status)
	}
}
