package store

import (
	"context"
	"database/sql"
	"smartpipe/backend/internal/testlab"
)

// A runner can expose more than one execution slot. Slots are the unit the
// scheduler leases: slot 0 keeps the legacy machine columns mirrored so older
// consoles and desktop runs keep their meaning, while every slot row is the
// authority for session ownership and lease expiry.
func init() {
	migrations = append(migrations, migration{version: 65, name: "test_session_slots", sql: `
ALTER TABLE desktop_test_machines ADD COLUMN IF NOT EXISTS slots INT NOT NULL DEFAULT 1;
CREATE TABLE IF NOT EXISTS desktop_test_machine_slots (
 machine_id TEXT NOT NULL REFERENCES desktop_test_machines(id) ON DELETE CASCADE,
 slot INT NOT NULL CHECK (slot >= 0 AND slot < 16),
 session_id TEXT NOT NULL DEFAULT '',
 session_generation BIGINT NOT NULL DEFAULT 0,
 lease_until TIMESTAMPTZ,
 PRIMARY KEY (machine_id, slot)
);
CREATE UNIQUE INDEX IF NOT EXISTS desktop_test_machine_slot_session_unique ON desktop_test_machine_slots(session_id) WHERE session_id <> '';
INSERT INTO desktop_test_machine_slots(machine_id,slot) SELECT id,0 FROM desktop_test_machines ON CONFLICT DO NOTHING;
`})
}

// SetDesktopMachineSlots resizes a runner. Slots above the new limit must be
// idle: shrinking under a running job would silently orphan its lease.
func (s *Store) SetDesktopMachineSlots(ctx context.Context, id string, slots int) error {
	if id == "" || slots < 1 || slots > 16 {
		return testlab.ErrInvalid
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var existing int
	if err = tx.QueryRowContext(ctx, `SELECT slots FROM desktop_test_machines WHERE id=$1 FOR UPDATE`, id).Scan(&existing); err != nil {
		if err == sql.ErrNoRows {
			return ErrNotFound
		}
		return err
	}
	var busy int
	if err = tx.QueryRowContext(ctx, `SELECT count(*) FROM desktop_test_machine_slots
 WHERE machine_id=$1 AND slot >= $2 AND session_id <> ''`, id, slots).Scan(&busy); err != nil {
		return err
	}
	if busy > 0 {
		return testlab.ErrState
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO desktop_test_machine_slots(machine_id,slot)
 SELECT $1, generate_series(0,$2-1) ON CONFLICT DO NOTHING`, id, slots); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `DELETE FROM desktop_test_machine_slots WHERE machine_id=$1 AND slot >= $2`, id, slots); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `UPDATE desktop_test_machines SET slots=$2 WHERE id=$1`, id, slots); err != nil {
		return err
	}
	return tx.Commit()
}

// clearSlot frees one slot and keeps the legacy slot-0 mirror consistent.
func clearSlot(ctx context.Context, tx *sql.Tx, machineID string, slot int, sessionID string) error {
	if _, err := tx.ExecContext(ctx, `UPDATE desktop_test_machine_slots
 SET session_id='',session_generation=0,lease_until=NULL WHERE machine_id=$1 AND slot=$2`, machineID, slot); err != nil {
		return err
	}
	if slot == 0 {
		if _, err := tx.ExecContext(ctx, `UPDATE desktop_test_machines
 SET session_id='',session_generation=0,lease_until=NULL,last_seen=now()
 WHERE id=$1 AND session_id=$2`, machineID, sessionID); err != nil {
			return err
		}
	}
	return nil
}

const sessionSlotLeaseSQL = `EXISTS(SELECT 1 FROM desktop_test_machine_slots s
 WHERE s.machine_id=$1 AND s.session_id=$2 AND s.session_generation=$3 AND s.lease_until>now())`
