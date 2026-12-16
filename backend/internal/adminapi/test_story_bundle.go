package adminapi

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"sort"
	"strings"

	"github.com/kataras/iris/v12"

	"smartpipe/backend/internal/testlab"
)

// importTestStoryBundle accepts the archive the scheduler builds from a
// repository's story directory. The engine already knows how to run a stories
// input for one job; this endpoint is only the library write path, so authors
// can keep stories in git and still edit them in the console.
func (a *API) importTestStoryBundle(c iris.Context) {
	c.SetMaxRequestBodySize(testlab.MaxStoryBundleBytes + (1 << 20))
	projectID := strings.TrimSpace(c.URLParam("project_id"))
	if projectID == "" {
		a.badRequest(c, "project_id is required")
		return
	}
	body, err := io.ReadAll(io.LimitReader(c.Request().Body, testlab.MaxStoryBundleBytes+1))
	if err != nil || len(body) == 0 || len(body) > testlab.MaxStoryBundleBytes {
		a.badRequest(c, "bundle must be a gzip tar under 16 MiB")
		return
	}
	files, err := testlab.ParseStoryBundle(bytes.NewReader(body))
	if err != nil {
		a.testLabError(c, err)
		return
	}
	defaults := storyImportDefaults{
		Mode: strings.TrimSpace(c.URLParam("mode")), Environment: strings.TrimSpace(c.URLParam("environment")),
		Platform: strings.TrimSpace(c.URLParam("platform")),
	}
	out := make([]storyImportResult, 0, len(files))
	for _, file := range files {
		if file.Err != "" {
			out = append(out, storyImportResult{Slug: file.SlugHint, Action: "rejected", Error: file.Err})
			continue
		}
		out = append(out, a.importStoryContent(c.Request().Context(), projectID, defaults, file.Path, file.Content, file.SlugHint))
	}
	a.audit(c.Request().Context(), c, "test_story.import_bundle", "project", projectID, &projectID, "ok",
		map[string]any{"stories": len(out)})
	c.StatusCode(http.StatusCreated)
	_ = c.JSON(envelope{Data: iris.Map{"items": out}})
}

type storyImportDefaults struct {
	Mode        string
	Environment string
	Platform    string
}

type storyImportResult struct {
	Slug   string         `json:"slug"`
	Action string         `json:"action"`
	Story  *testlab.Story `json:"story,omitempty"`
	Error  string         `json:"error,omitempty"`
}

func (a *API) importStoryContent(ctx context.Context, projectID string, defaults storyImportDefaults,
	filename, content, slugHint string) storyImportResult {
	if len(content) > testlab.MaxStoryBodyBytes {
		slug := slugHint
		if slug == "" {
			slug = filenameSlug(filename)
		}
		return storyImportResult{Slug: slug, Action: "rejected", Error: "story exceeds 512 KiB"}
	}
	parsed := testlab.ParseStoryMarkdown(filename, content)
	if !parsed.SlugFromHeader && slugHint != "" {
		parsed.Slug = slugHint
	}
	if defaults.Mode != "" {
		parsed.Mode = defaults.Mode
	}
	if defaults.Environment != "" {
		parsed.Environment = defaults.Environment
	}
	if defaults.Platform != "" {
		parsed.Platform = defaults.Platform
	}
	story := testlab.Story{ProjectID: projectID, Slug: parsed.Slug, Title: parsed.Title, Body: parsed.Body,
		Mode: parsed.Mode, Environment: parsed.Environment, Platform: parsed.Platform,
		RequiredChecks: parsed.RequiredChecks, Tags: parsed.Tags, Events: parsed.Events,
		TimeoutSeconds: parsed.TimeoutSeconds}
	saved, err := a.store.UpsertImportedTestStory(ctx, story)
	if err != nil {
		return storyImportResult{Slug: parsed.Slug, Action: "rejected", Error: err.Error()}
	}
	return storyImportResult{Slug: saved.Slug, Action: "imported", Story: saved}
}

type storyCheckCoverage struct {
	ID      string   `json:"id"`
	Events  []string `json:"events"`
	Probes  []string `json:"probes"`
	Covered bool     `json:"covered"`
}

type storyEventCoverage struct {
	ID            string `json:"id"`
	Method        string `json:"method"`
	ProbeID       string `json:"probe_id,omitempty"`
	Deterministic bool   `json:"deterministic"`
}

type storyCoverage struct {
	Slug         string               `json:"slug"`
	Mode         string               `json:"mode"`
	OK           bool                 `json:"ok"`
	Checks       []storyCheckCoverage `json:"checks"`
	Events       []storyEventCoverage `json:"events"`
	UnusedProbes []string             `json:"unused_probes"`
	Warnings     []string             `json:"warnings"`
}

// validateTestStory answers the console's question "what will actually be
// judged?" without running anything: every required check is mapped to the
// events and probes that can prove it.
func (a *API) validateTestStory(c iris.Context) {
	story, err := a.store.GetTestStory(c.Request().Context(), c.Params().Get("id"))
	if err != nil {
		a.testLabError(c, err)
		return
	}
	report := storyCoverageReport(*story)
	a.audit(c.Request().Context(), c, "test_story.validate", "test_story", story.ID, &story.ProjectID,
		"ok", map[string]any{"ok": report.OK, "checks": len(report.Checks)})
	_ = c.JSON(envelope{Data: report})
}

// validateDraftTestStory runs the same coverage rules against unsaved edits, so
// the console can warn before a story with an unprovable check is stored.
func (a *API) validateDraftTestStory(c iris.Context) {
	c.SetMaxRequestBodySize(1 << 20)
	var story testlab.Story
	if err := c.ReadJSON(&story); err != nil {
		a.badRequest(c, "invalid story")
		return
	}
	if story.Slug == "" {
		story.Slug = testlab.Slugify(story.Title)
	}
	if err := story.Validate(); err != nil {
		a.testLabError(c, err)
		return
	}
	_ = c.JSON(envelope{Data: storyCoverageReport(story)})
}

func storyCoverageReport(story testlab.Story) storyCoverage {
	required := mergeCheckIDs(story.RequiredChecks, eventMethods(story.Events))
	eventsByMethod := map[string][]string{}
	for _, event := range story.Events {
		eventsByMethod[event.Method] = append(eventsByMethod[event.Method], event.ID)
	}
	probesByCheck := map[string][]string{}
	probeReferenced := map[string]bool{}
	probeIDs := map[string]bool{}
	for _, probe := range story.Probes {
		probeIDs[probe.ID] = true
		if probe.Check != "" {
			probesByCheck[probe.Check] = append(probesByCheck[probe.Check], probe.ID)
		}
	}
	// The repro probe is referenced by the story, not by a check: it must fail
	// before the agent runs, so it never produces a check result of its own.
	if story.ReproProbeID != "" {
		probeReferenced[story.ReproProbeID] = true
	}
	for _, event := range story.Events {
		if event.ProbeID != "" {
			probeReferenced[event.ProbeID] = true
		}
	}
	report := storyCoverage{Slug: story.Slug, Mode: story.Mode, OK: true,
		Checks: make([]storyCheckCoverage, 0, len(required)), Events: make([]storyEventCoverage, 0, len(story.Events)),
		UnusedProbes: []string{}, Warnings: []string{}}
	for _, check := range required {
		item := storyCheckCoverage{ID: check, Events: eventsByMethod[check], Probes: probesByCheck[check]}
		if item.Events == nil {
			item.Events = []string{}
		}
		if item.Probes == nil {
			item.Probes = []string{}
		}
		item.Covered = len(item.Events) > 0 || len(item.Probes) > 0
		if !item.Covered {
			report.OK = false
			report.Warnings = append(report.Warnings, "检查 "+check+" 没有事件或探针覆盖")
		}
		report.Checks = append(report.Checks, item)
	}
	for _, event := range story.Events {
		deterministic := event.ProbeID != "" || len(probesByCheck[event.Method]) > 0
		report.Events = append(report.Events, storyEventCoverage{ID: event.ID, Method: event.Method,
			ProbeID: event.ProbeID, Deterministic: deterministic})
		if !deterministic {
			report.Warnings = append(report.Warnings, "事件 "+event.ID+" 只有 Agent 判定，建议绑定探针")
		}
	}
	requiredSet := map[string]bool{}
	for _, check := range required {
		requiredSet[check] = true
	}
	for _, probe := range story.Probes {
		if probeReferenced[probe.ID] || (probe.Check != "" && requiredSet[probe.Check]) {
			continue
		}
		report.UnusedProbes = append(report.UnusedProbes, probe.ID)
	}
	sort.Strings(report.UnusedProbes)
	if story.Mode == "bug" {
		if story.ReproProbeID == "" {
			report.OK = false
			report.Warnings = append(report.Warnings, "bug 模式必须声明 repro_probe_id，否则无法证明缺陷存在")
		} else if !probeIDs[story.ReproProbeID] {
			report.OK = false
			report.Warnings = append(report.Warnings, "复现探针 "+story.ReproProbeID+" 不在 probes 中")
		}
	}
	return report
}
