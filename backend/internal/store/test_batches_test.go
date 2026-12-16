package store

import (
	"context"
	"smartpipe/backend/internal/testlab"
	"strings"
	"testing"
)

func TestFailFastBatchCancelsQueuedSessions(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	p, err := s.CreateProject(ctx, &Project{Name: newID("batch-test")})
	if err != nil {
		t.Fatal(err)
	}
	machine := newID("sm-batch")
	t.Cleanup(func() {
		_, _ = s.db.Exec("DELETE FROM test_sessions WHERE project_id=$1", p.ID)
		_, _ = s.db.Exec("DELETE FROM test_batches WHERE project_id=$1", p.ID)
		_, _ = s.db.Exec("DELETE FROM desktop_test_machines WHERE id=$1", machine)
	})
	if err = s.RegisterDesktopMachine(ctx, machine, "windows-amd64", testlab.TokenDigest(strings.Repeat("b", 64))); err != nil {
		t.Fatal(err)
	}

	failFast := newID("batch")
	if err = s.CreateTestBatch(ctx, failFast, p.ID, "fail_fast"); err != nil {
		t.Fatal(err)
	}
	ids := make([]string, 0, 3)
	for i := 0; i < 3; i++ {
		id := newID("session")
		if _, err = s.CreateTestSession(ctx, id, sessionSpec(p.ID), testlab.TokenDigest(strings.Repeat("x", 64))); err != nil {
			t.Fatal(err)
		}
		if err = s.AssignTestSessionBatch(ctx, id, failFast); err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	lease, err := s.ClaimTestSession(ctx, machine, 0, "syntropy")
	if err != nil {
		t.Fatal(err)
	}
	if lease.SessionID != ids[0] {
		t.Fatalf("expected the oldest story first: %s", lease.SessionID)
	}
	if _, err = s.FinishTestSessionReport(ctx, machine, lease.SessionID, lease.Generation, "FAIL", "boom", nil, nil); err != nil {
		t.Fatal(err)
	}
	for _, id := range ids[1:] {
		session, err := s.GetTestSession(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		if session.Status != "CANCELLED" || session.Verdict != "CANCELLED" {
			t.Fatalf("fail_fast must cancel %s, got %s/%s", id, session.Status, session.Verdict)
		}
	}

	if err = s.ReleaseTestSession(ctx, machine, lease.SessionID, lease.Generation); err != nil {
		t.Fatal(err)
	}
	runAll := newID("batch")
	if err = s.CreateTestBatch(ctx, runAll, p.ID, "all"); err != nil {
		t.Fatal(err)
	}
	first := newID("session")
	keep := newID("session")
	for _, id := range []string{first, keep} {
		if _, err = s.CreateTestSession(ctx, id, sessionSpec(p.ID), testlab.TokenDigest(strings.Repeat("y", 64))); err != nil {
			t.Fatal(err)
		}
		if err = s.AssignTestSessionBatch(ctx, id, runAll); err != nil {
			t.Fatal(err)
		}
	}
	next, err := s.ClaimTestSession(ctx, machine, 0, "syntropy")
	if err != nil {
		t.Fatal(err)
	}
	if next.SessionID != first {
		t.Fatalf("expected %s, got %s", first, next.SessionID)
	}
	if _, err = s.FinishTestSessionReport(ctx, machine, next.SessionID, next.Generation, "FAIL", "boom", nil, nil); err != nil {
		t.Fatal(err)
	}
	if kept, err := s.GetTestSession(ctx, keep); err != nil || kept.Status != "QUEUED" {
		t.Fatalf("strategy=all must keep later stories queued: %+v %v", kept, err)
	}
}
