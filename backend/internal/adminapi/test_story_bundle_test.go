package adminapi

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"smartpipe/backend/internal/testlab"
)

func zipStories(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for name, content := range files {
		body := []byte(content)
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(body)), Typeflag: tar.TypeReg}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(body); err != nil {
			t.Fatal(err)
		}
	}
	_ = tw.Close()
	_ = gz.Close()
	return buf.Bytes()
}

func TestStoryCoverageReport(t *testing.T) {
	story := testlab.Story{
		Slug: "s", Mode: "story",
		RequiredChecks: []string{"check_a", "check_missing"},
		Events: []testlab.StoryEvent{
			{ID: "a", Title: "A", Method: "check_a"},
			{ID: "b", Title: "B", Method: "check_b"},
			{ID: "c", Title: "C", Method: "check_c", ProbeID: "probe_c"},
		},
		Probes: []testlab.EngineProbe{
			{ID: "probe_c", Kind: "shell", Check: "check_c"},
			{ID: "orphan", Kind: "shell"},
		},
	}
	report := storyCoverageReport(story)
	if report.OK {
		t.Fatal("a required check without evidence must fail the report")
	}
	byID := map[string]storyCheckCoverage{}
	for _, check := range report.Checks {
		byID[check.ID] = check
	}
	if !byID["check_a"].Covered || len(byID["check_a"].Events) != 1 {
		t.Fatalf("check_a coverage: %+v", byID["check_a"])
	}
	if !byID["check_c"].Covered || len(byID["check_c"].Probes) != 1 {
		t.Fatalf("check_c coverage: %+v", byID["check_c"])
	}
	if byID["check_missing"].Covered {
		t.Fatal("check_missing cannot be covered")
	}
	if len(report.UnusedProbes) != 1 || report.UnusedProbes[0] != "orphan" {
		t.Fatalf("unused probes: %+v", report.UnusedProbes)
	}
	if len(report.Warnings) == 0 {
		t.Fatal("expected warnings for uncovered checks")
	}
}

func TestStoryCoverageTreatsReproProbeAsReferenced(t *testing.T) {
	story := testlab.Story{
		Slug: "bug", Mode: "bug", ReproProbeID: "repro",
		RequiredChecks: []string{"fix_verified"},
		Probes: []testlab.EngineProbe{
			{ID: "repro", Kind: "shell", RunWhen: "before_agent"},
			{ID: "fix_verified", Kind: "shell", RunWhen: "after_agent", Check: "fix_verified"},
		},
	}
	report := storyCoverageReport(story)
	if !report.OK {
		t.Fatalf("a covered bug story must validate: %+v", report.Warnings)
	}
	if len(report.UnusedProbes) != 0 {
		t.Fatalf("the repro probe is referenced by the story, not unused: %+v", report.UnusedProbes)
	}
	story.ReproProbeID = ""
	if report := storyCoverageReport(story); report.OK {
		t.Fatal("bug mode without a repro probe must not validate")
	}
}

func TestValidateDraftStoryWithoutSaving(t *testing.T) {
	app, _ := newTestAPI(t, "")
	draft := map[string]any{
		"project_id": "prj_draft", "title": "Draft", "body": "# draft", "mode": "story",
		"environment": "syntropy", "platform": "windows-amd64",
		"required_checks": []string{"missing_check"},
	}
	rec, body := do(t, app, http.MethodPost, "/admin/test-stories/validate", "", draft)
	if rec.Code != http.StatusOK {
		t.Fatalf("validate draft: %d %s", rec.Code, rec.Body.String())
	}
	report := body["data"].(map[string]any)
	if report["ok"] != false {
		t.Fatalf("an uncovered draft must report a gap: %+v", report)
	}
	draft["required_checks"] = []string{}
	rec, body = do(t, app, http.MethodPost, "/admin/test-stories/validate", "", draft)
	if rec.Code != http.StatusOK || body["data"].(map[string]any)["ok"] != true {
		t.Fatalf("a draft without checks must pass: %d %v", rec.Code, body)
	}
}

func TestImportStoryBundleAndValidate(t *testing.T) {
	app, _ := newTestAPI(t, "")
	rec, body := do(t, app, http.MethodPost, "/admin/projects", "",
		map[string]any{"name": fmt.Sprintf("Story bundle %d", time.Now().UnixNano())})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create project: %d %s", rec.Code, rec.Body.String())
	}
	projectID := body["data"].(map[string]any)["id"].(string)

	bundle := zipStories(t, map[string]string{
		"tests/stories/login.md":        "---\ntitle: Login\nrequired_checks: [login_ok]\n---\nbody",
		"tests/stories/deep/restore.md": "---\ntitle: Restore\n---\nbody",
	})
	req := httptest.NewRequest(http.MethodPost,
		"/admin/test-stories/import-bundle?project_id="+projectID+"&environment=syntropy&platform=windows-amd64",
		bytes.NewReader(bundle))
	req.Header.Set("Content-Type", "application/gzip")
	rec = httptest.NewRecorder()
	app.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("import bundle: %d %s", rec.Code, rec.Body.String())
	}
	out := map[string]any{}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	items := out["data"].(map[string]any)["items"].([]any)
	if len(items) != 2 {
		t.Fatalf("imported %d stories, want 2", len(items))
	}
	slugs := map[string]string{}
	for _, raw := range items {
		item := raw.(map[string]any)
		if item["action"] != "imported" {
			t.Fatalf("import failed: %+v", item)
		}
		story := item["story"].(map[string]any)
		slugs[story["slug"].(string)] = story["id"].(string)
	}
	loginID, ok := slugs["tests-stories-login"]
	if !ok {
		t.Fatalf("directory-derived slug missing: %+v", slugs)
	}
	if _, ok := slugs["tests-stories-deep-restore"]; !ok {
		t.Fatalf("nested slug missing: %+v", slugs)
	}

	rec, body = do(t, app, http.MethodPost, "/admin/test-stories/"+loginID+"/validate", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("validate story: %d %s", rec.Code, rec.Body.String())
	}
	report := body["data"].(map[string]any)
	if report["ok"] != false {
		t.Fatalf("uncovered required check must fail validation: %+v", report)
	}
	checks := report["checks"].([]any)
	if len(checks) != 1 || checks[0].(map[string]any)["id"] != "login_ok" {
		t.Fatalf("unexpected coverage: %+v", checks)
	}
}
