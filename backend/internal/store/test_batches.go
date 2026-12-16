package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"smartpipe/backend/internal/testlab"
)

// A batch groups the sessions created by one "run these stories" action. The
// strategy decides whether the rest of the batch is abandoned as soon as one
// story does not pass.
type TestBatch struct {
	ID        string `json:"id"`
	ProjectID string `json:"project_id"`
	Strategy  string `json:"strategy"`
	CreatedAt string `json:"created_at"`
}

func init() {
	migrations = append(migrations, migration{version: 67, name: "test_batches", sql: `
CREATE TABLE IF NOT EXISTS test_batches (
 id TEXT PRIMARY KEY,
 project_id TEXT NOT NULL,
 strategy TEXT NOT NULL DEFAULT 'all',
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE test_sessions ADD COLUMN IF NOT EXISTS batch_id TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS test_sessions_batch_idx ON test_sessions(batch_id) WHERE batch_id<>'';
`})
}

func (s *Store) CreateTestBatch(ctx context.Context, id, projectID, strategy string) error {
	if strategy == "" {
		strategy = "all"
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO test_batches(id,project_id,strategy) VALUES($1,$2,$3)`, id, projectID, strategy)
	return err
}

func (s *Store) AssignTestSessionBatch(ctx context.Context, sessionID, batchID string) error {
	res, err := s.db.ExecContext(ctx, `UPDATE test_sessions SET batch_id=$2 WHERE id=$1`, sessionID, batchID)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n != 1 {
		return ErrNotFound
	}
	return nil
}

// GetTestBatch returns the batch and its sessions in creation order so the
// console can show progress without a second query per story.
func (s *Store) GetTestBatch(ctx context.Context, id string) (*TestBatch, []testlab.Session, error) {
	var batch TestBatch
	err := s.db.QueryRowContext(ctx, `SELECT id,project_id,strategy,created_at FROM test_batches WHERE id=$1`, id).
		Scan(&batch.ID, &batch.ProjectID, &batch.Strategy, &batch.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil, ErrNotFound
	}
	if err != nil {
		return nil, nil, err
	}
	rows, err := s.db.QueryContext(ctx, `SELECT id,spec,status,machine_id,verdict,summary,created_at,started_at,finished_at,deadline
 FROM test_sessions WHERE batch_id=$1 ORDER BY created_at`, id)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	out := []testlab.Session{}
	for rows.Next() {
		var item testlab.Session
		var spec []byte
		if err = rows.Scan(&item.ID, &spec, &item.Status, &item.MachineID, &item.Verdict, &item.Summary,
			&item.CreatedAt, &item.StartedAt, &item.FinishedAt, &item.Deadline); err != nil {
			return nil, nil, err
		}
		if err = json.Unmarshal(spec, &item.Spec); err != nil {
			return nil, nil, err
		}
		out = append(out, item)
	}
	return &batch, out, rows.Err()
}
