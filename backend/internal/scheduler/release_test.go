package scheduler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"

	"smartpipe/backend/internal/releasev2"
)

type fakeReleaseService struct {
	mu          sync.Mutex
	createCalls []fakeReleaseCreateCall
	createRun   *ReleaseRun
	createErr   error
	getRuns     map[string]*ReleaseRun
	getErr      error
	getCalls    int
	onGet       func(runID string) (*ReleaseRun, error)
}

type fakeReleaseCreateCall struct {
	ProjectID, Version, IdempotencyKey, RequestedBy string
}

func (f *fakeReleaseService) CreateRun(ctx context.Context, projectID, version, idempotencyKey, requestedBy string) (*ReleaseRun, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.createCalls = append(f.createCalls, fakeReleaseCreateCall{projectID, version, idempotencyKey, requestedBy})
	if f.createErr != nil {
		return nil, f.createErr
	}
	if f.createRun != nil {
		cp := *f.createRun
		return &cp, nil
	}
	return &ReleaseRun{ID: "rrun_test", ProjectID: projectID, Status: "queued", Version: version, Tag: "v" + version}, nil
}

func (f *fakeReleaseService) GetRun(ctx context.Context, runID string) (*ReleaseRun, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.getCalls++
	if f.getErr != nil {
		return nil, f.getErr
	}
	if f.onGet != nil {
		return f.onGet(runID)
	}
	if f.getRuns != nil {
		if run, ok := f.getRuns[runID]; ok {
			cp := *run
			return &cp, nil
		}
	}
	return nil, &ReleaseAPIError{Status: http.StatusNotFound, Message: "not found"}
}

type failingNotifier struct {
	mu    sync.Mutex
	calls int
	err   error
}

func (f *failingNotifier) SendGroup(ctx context.Context, botID, chatID, replyTo, text string, mentions []Mention) error {
	return f.SendChat(ctx, botID, "group", chatID, replyTo, text, mentions)
}

func (f *failingNotifier) SendChat(ctx context.Context, botID, chatType, targetID, replyTo, text string, mentions []Mention) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	return f.err
}

func (f *failingNotifier) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls
}

func newReleaseHarnessWithNotifier(t *testing.T, svc ReleaseService, notifier Notifier) (*harness, *Scheduler) {
	t.Helper()
	h := newHarness(t, Config{})
	s, err := New(Config{}, Deps{
		Repo: h.repo, Runner: h.runner, Tracker: h.tracker, Notifier: notifier,
		Resolver: multiGroupResolver{project: h.project}, Workspace: h.ws, Committer: h.committer, VCS: h.vcs,
		Releases: svc,
	})
	if err != nil {
		t.Fatal(err)
	}
	return h, s
}

type multiGroupResolver struct{ project *Project }

func (r multiGroupResolver) ByChat(ctx context.Context, chatID string) (*Project, error) {
	switch chatID {
	case "group-1", "group-2", "group-a", "group-b":
		return r.project, nil
	}
	return nil, ErrUnbound
}

func (r multiGroupResolver) ByID(ctx context.Context, projectID string) (*Project, error) {
	if projectID == r.project.ID {
		return r.project, nil
	}
	return nil, ErrUnbound
}

func newReleaseHarness(t *testing.T, svc ReleaseService) (*harness, *Scheduler) {
	t.Helper()
	h := newHarness(t, Config{})
	s, err := New(Config{}, Deps{
		Repo: h.repo, Runner: h.runner, Tracker: h.tracker, Notifier: h.notifier,
		Resolver: multiGroupResolver{project: h.project}, Workspace: h.ws, Committer: h.committer, VCS: h.vcs,
		Releases: svc,
	})
	if err != nil {
		t.Fatal(err)
	}
	return h, s
}

func TestParseReleaseCommand(t *testing.T) {
	cases := []struct {
		text, version string
		recognized    bool
	}{
		{"/release 0.5.19", "0.5.19", true},
		{"  /release   v0.5.19  ", "v0.5.19", true},
		{"@机器人 /release 0.5.19", "0.5.19", true},
		{"/release", "", true},
		{"/release 0.5.19 extra", "", true},
		{"/release@bot 0.5.19", "0.5.19", true},
		{"发一个 0.5.19 版本", "0.5.19", true},
		{"@XTianTian 发布0.5.54", "0.5.54", true},
		{"@XTianTian 发布 0.5.54", "0.5.54", true},
		{"@XTianTian 发版 v0.5.54", "v0.5.54", true},
		{"发布一下 0.5.54", "0.5.54", true},
		{"发布0.5.54吧", "0.5.54", true},
		{"发布版本 0.5.54", "0.5.54", true},
		{"发个版本 1.2.3", "1.2.3", true},
		{"发布0.5.54的时候报错了", "", false},
		{"发布0.5.54失败了", "", false},
		{"发布一下新版本", "", false},
		{"发版流程是什么", "", false},
		{"发布功能有问题", "", false},
		{"能不能发版", "", false},
		{"帮我看下发版流程", "", false},
		{"发布说明要写什么", "", false},
	}
	for _, tc := range cases {
		version, recognized := parseReleaseCommand(tc.text)
		if recognized != tc.recognized || version != tc.version {
			t.Fatalf("parseReleaseCommand(%q) = (%q, %v), want (%q, %v)", tc.text, version, recognized, tc.version, tc.recognized)
		}
	}
}

func TestNaturalLanguageReleaseCreatesPublishRun(t *testing.T) {
	svc := &fakeReleaseService{createRun: &ReleaseRun{
		ID: "rrun_natural", ProjectID: "prj-1", Repo: "acme/core", Status: "queued", Version: "0.5.54", Tag: "v0.5.54",
	}}
	h, s := newReleaseHarness(t, svc)
	if err := s.HandleMessage(context.Background(), msg("release-natural", "@XTianTian 发布0.5.54")); err != nil {
		t.Fatalf("handle: %v", err)
	}
	if len(svc.createCalls) != 1 || svc.createCalls[0].Version != "0.5.54" {
		t.Fatalf("natural language release should create run, calls=%+v", svc.createCalls)
	}
	if h.runner.count("chat") != 0 {
		t.Fatal("natural language release must not call chat worker")
	}
	if got := h.notifier.all(); len(got) != 1 || !strings.Contains(got[0], "rrun_natural") {
		t.Fatalf("reply = %#v", got)
	}
}

func TestNaturalLanguageReleaseQuestionFallsThroughToChat(t *testing.T) {
	svc := &fakeReleaseService{}
	h, s := newReleaseHarness(t, svc)
	h.runner.chatReply = `{"action":"answer","reply":"发版流程是先升级版本号，再由构建机产出制品。"}`
	for _, text := range []string{"@XTianTian 发布0.5.54的时候报错了", "@XTianTian 发版流程是什么", "@XTianTian 发布功能有问题"} {
		if err := s.HandleMessage(context.Background(), msg("release-question-"+text, text)); err != nil {
			t.Fatalf("handle %q: %v", text, err)
		}
	}
	if len(svc.createCalls) != 0 {
		t.Fatalf("questions must not trigger release, calls=%+v", svc.createCalls)
	}
	if h.runner.count("chat") != 3 {
		t.Fatalf("questions should fall through to chat, got %d", h.runner.count("chat"))
	}
}

func TestReleaseCommandCreatesPublishRunAndWatch(t *testing.T) {
	svc := &fakeReleaseService{createRun: &ReleaseRun{
		ID: "rrun_123", ProjectID: "prj-1", Repo: "acme/core", Status: "queued", Version: "0.5.19", Tag: "v0.5.19",
	}}
	h, s := newReleaseHarness(t, svc)
	err := s.HandleMessage(context.Background(), msg("release-1", "/release v0.5.19"))
	if err != nil {
		t.Fatalf("handle: %v", err)
	}
	if len(svc.createCalls) != 1 {
		t.Fatalf("create calls = %d", len(svc.createCalls))
	}
	call := svc.createCalls[0]
	if call.ProjectID != "prj-1" || call.Version != "0.5.19" || call.IdempotencyKey != "lanxin:release-1" {
		t.Fatalf("unexpected create call: %+v", call)
	}
	if !strings.Contains(call.RequestedBy, "lanxin:u1") || !strings.Contains(call.RequestedBy, "张三") {
		t.Fatalf("requested_by = %q", call.RequestedBy)
	}
	reply := h.notifier.all()
	if len(reply) != 1 || !strings.Contains(reply[0], "rrun_123") || !strings.Contains(reply[0], "v0.5.19") {
		t.Fatalf("reply = %#v", reply)
	}
	// 不能进入只读 chat worker。
	if h.runner.count("chat") != 0 {
		t.Fatalf("release command must not call chat worker")
	}
	watches, _ := h.repo.ListReleaseWatches(context.Background(), 10)
	if len(watches) != 1 || watches[0].ChatID != "group-1" || watches[0].LastNotifiedStatus != "queued" {
		t.Fatalf("watches = %+v", watches)
	}
	if link, _ := h.repo.GetLink(context.Background(), "release-1"); link == nil {
		t.Fatal("release command should land a link for idempotency")
	}
}

func TestReleaseCommandRepliesThreadToOriginalMessage(t *testing.T) {
	svc := &fakeReleaseService{createRun: &ReleaseRun{
		ID: "rrun_reply", ProjectID: "prj-1", Status: "queued", Version: "0.5.19", Tag: "v0.5.19",
	}}
	targets := &recordingChatNotifier{}
	h := newHarness(t, Config{})
	s, err := New(Config{}, Deps{
		Repo: h.repo, Runner: h.runner, Tracker: h.tracker, Notifier: targets,
		Resolver: multiGroupResolver{project: h.project}, Workspace: h.ws,
		Committer: h.committer, VCS: h.vcs, Releases: svc,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.HandleMessage(context.Background(), msg("release-thread", "/release 0.5.19")); err != nil {
		t.Fatal(err)
	}
	if len(targets.calls) != 1 {
		t.Fatalf("chat calls = %d", len(targets.calls))
	}
	call := targets.calls[0]
	if call.botID != "bot-1" || call.chatType != "group" || call.targetID != "group-1" || call.replyTo != "release-thread" {
		t.Fatalf("unexpected reply target: %+v", call)
	}
}

type recordingChatNotifier struct {
	calls []recordingChatCall
}

type recordingChatCall struct {
	botID, chatType, targetID, replyTo, text string
	mentions                                 []Mention
}

func (r *recordingChatNotifier) SendGroup(ctx context.Context, botID, chatID, replyTo, text string, mentions []Mention) error {
	r.calls = append(r.calls, recordingChatCall{botID: botID, chatType: "group", targetID: chatID,
		replyTo: replyTo, text: text, mentions: append([]Mention(nil), mentions...)})
	return nil
}

func (r *recordingChatNotifier) SendChat(ctx context.Context, botID, chatType, targetID, replyTo, text string, mentions []Mention) error {
	r.calls = append(r.calls, recordingChatCall{botID: botID, chatType: chatType, targetID: targetID,
		replyTo: replyTo, text: text, mentions: append([]Mention(nil), mentions...)})
	return nil
}

func TestReleaseCommandRejectsPrivateChat(t *testing.T) {
	svc := &fakeReleaseService{}
	_, s := newReleaseHarness(t, svc)
	p2p := msg("release-p2p-2", "/release 0.5.19")
	p2p.ChatType = "p2p"
	p2p.IsAtMe = false
	if err := s.HandleMessage(context.Background(), p2p); err != nil {
		t.Fatal(err)
	}
	if len(svc.createCalls) != 0 {
		t.Fatal("private chat must not create a release")
	}
}

func TestReleaseCommandReusesRunForDuplicateMessage(t *testing.T) {
	svc := &fakeReleaseService{createRun: &ReleaseRun{ID: "rrun_dup", ProjectID: "prj-1", Status: "queued", Version: "0.5.19", Tag: "v0.5.19"}}
	h, s := newReleaseHarness(t, svc)
	if err := s.HandleMessage(context.Background(), msg("release-dup", "/release 0.5.19")); err != nil {
		t.Fatal(err)
	}
	if err := s.HandleMessage(context.Background(), msg("release-dup", "/release 0.5.19")); err != nil {
		t.Fatal(err)
	}
	if len(svc.createCalls) != 1 {
		t.Fatalf("duplicate message created %d runs", len(svc.createCalls))
	}
	if len(h.notifier.all()) != 1 {
		t.Fatalf("duplicate message replied %d times", len(h.notifier.all()))
	}
}

func TestReleaseCommandAllowedForAnyGroupMemberInSmartMode(t *testing.T) {
	svc := &fakeReleaseService{createRun: &ReleaseRun{
		ID: "rrun_smart", ProjectID: "prj-1", Status: "queued", Version: "0.5.20", Tag: "v0.5.20",
	}}
	h, s := newReleaseHarness(t, svc)
	h.project.Policy = ChatPolicy{Mode: "smart", Shadow: true}
	m := msg("release-smart", "/release 0.5.20")
	m.IsAtMe = false
	m.SenderID = "member-any"
	m.SenderName = "普通成员"
	if err := s.HandleMessage(context.Background(), m); err != nil {
		t.Fatal(err)
	}
	if len(svc.createCalls) != 1 {
		t.Fatalf("create calls = %d", len(svc.createCalls))
	}
	if got := svc.createCalls[0].RequestedBy; !strings.Contains(got, "member-any") || !strings.Contains(got, "普通成员") {
		t.Fatalf("requested_by = %q", got)
	}
	if h.runner.count("chat") != 0 || h.runner.count("triage") != 0 {
		t.Fatalf("release command should not enter chat/triage worker")
	}
	if got := h.notifier.all(); len(got) != 1 || !strings.Contains(got[0], "rrun_smart") {
		t.Fatalf("reply = %#v", got)
	}
}

func TestReleaseCommandRejectsEmptyRunID(t *testing.T) {
	svc := &fakeReleaseService{createRun: &ReleaseRun{ProjectID: "prj-1", Status: "queued", Version: "0.5.19"}}
	h, s := newReleaseHarness(t, svc)
	if err := s.HandleMessage(context.Background(), msg("release-empty-id", "/release 0.5.19")); err != nil {
		t.Fatal(err)
	}
	got := h.notifier.all()
	if len(got) != 1 || !strings.Contains(got[0], "没有返回运行信息") {
		t.Fatalf("reply = %#v", got)
	}
	if link, _ := h.repo.GetLink(context.Background(), "release-empty-id"); link != nil {
		t.Fatal("invalid run response must not land a success link")
	}
}

func TestReleaseCommandNeedsVersionAndGroup(t *testing.T) {
	svc := &fakeReleaseService{}
	h, s := newReleaseHarness(t, svc)
	if err := s.HandleMessage(context.Background(), msg("release-empty", "/release")); err != nil {
		t.Fatal(err)
	}
	if len(svc.createCalls) != 0 {
		t.Fatal("missing version must not create run")
	}
	if got := h.notifier.all(); len(got) != 1 || !strings.Contains(got[0], "用法") {
		t.Fatalf("reply = %#v", got)
	}
	p2p := msg("release-p2p", "/release 0.5.19")
	p2p.ChatType = "p2p"
	p2p.GroupID = "group-1" // 会话仍绑定项目，但命令本身不是群聊发起
	if err := s.HandleMessage(context.Background(), p2p); err != nil {
		t.Fatal(err)
	}
	if len(svc.createCalls) != 0 {
		t.Fatal("p2p must not create release run")
	}
}

func TestReleaseCommandRejectsUnsafeVersionAndSurfacesAPIError(t *testing.T) {
	svc := &fakeReleaseService{}
	h, s := newReleaseHarness(t, svc)
	if err := s.HandleMessage(context.Background(), msg("release-bad", "/release ../../etc")); err != nil {
		t.Fatal(err)
	}
	if len(svc.createCalls) != 0 {
		t.Fatal("unsafe version created run")
	}
	if got := h.notifier.all(); len(got) != 1 || !strings.Contains(got[0], "版本号不合法") {
		t.Fatalf("reply = %#v", got)
	}

	svc.createErr = &ReleaseAPIError{Status: 422, Code: "version_prepare_failed", Message: "tag v0.5.19 已存在并指向旧提交"}
	if err := s.HandleMessage(context.Background(), msg("release-conflict", "/release 0.5.19")); err != nil {
		t.Fatal(err)
	}
	got := h.notifier.all()
	if len(got) != 2 || !strings.Contains(got[1], "tag v0.5.19 已存在") {
		t.Fatalf("error reply = %#v", got)
	}
}

func TestReleaseWatchNotifiesOncePerStatusAndPersists(t *testing.T) {
	var mu sync.Mutex
	run := &ReleaseRun{ID: "rrun_watch", ProjectID: "prj-1", Status: "building", Version: "0.5.19", Tag: "v0.5.19"}
	svc := &fakeReleaseService{onGet: func(string) (*ReleaseRun, error) {
		mu.Lock()
		defer mu.Unlock()
		cp := *run
		return &cp, nil
	}}
	h, s := newReleaseHarness(t, svc)
	if err := h.repo.CreateReleaseWatch(context.Background(), &ReleaseWatch{
		RunID: "rrun_watch", ProjectID: "prj-1", ProjectName: "core", BotID: "bot-1", ChatID: "group-1",
		ChatType: "group", SenderID: "u1", SenderName: "张三", Version: "0.5.19", Tag: "v0.5.19",
		LastNotifiedStatus: "queued",
	}); err != nil {
		t.Fatal(err)
	}
	if err := s.WatchReleases(context.Background()); err != nil {
		t.Fatal(err)
	}
	// 状态未变（仍等于上次通知）时不应推送。
	sent := h.notifier.all()
	if len(sent) != 1 || !strings.Contains(sent[0], "building") {
		t.Fatalf("first status = %#v", sent)
	}
	if err := s.WatchReleases(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(h.notifier.all()) != 1 {
		t.Fatal("same status must not notify twice")
	}
	mu.Lock()
	run.Status = "published"
	mu.Unlock()
	if err := s.WatchReleases(context.Background()); err != nil {
		t.Fatal(err)
	}
	sent = h.notifier.all()
	if len(sent) != 2 || !strings.Contains(sent[1], "发布完成") {
		t.Fatalf("published notification missing: %#v", sent)
	}
	// 终态后不再回报，模拟调度器重启。
	watches, _ := h.repo.ListReleaseWatches(context.Background(), 10)
	if len(watches) != 0 {
		t.Fatalf("terminal watch should not remain active: %+v", watches)
	}
}

func TestReleaseWatchTracksEveryChatThatReusedSameRun(t *testing.T) {
	run := &ReleaseRun{ID: "rrun_shared", ProjectID: "prj-1", Status: "queued", Version: "0.5.19", Tag: "v0.5.19"}
	svc := &fakeReleaseService{onGet: func(string) (*ReleaseRun, error) {
		cp := *run
		return &cp, nil
	}}
	h, s := newReleaseHarness(t, svc)

	first := msg("release-group-a", "/release 0.5.19")
	first.GroupID = "group-a"
	first.BotID = "bot-1"
	if err := s.HandleMessage(context.Background(), first); err != nil {
		t.Fatal(err)
	}
	second := msg("release-group-b", "/release 0.5.19")
	second.GroupID = "group-b"
	second.BotID = "bot-2"
	second.SenderID = "u2"
	second.SenderName = "李四"
	if err := s.HandleMessage(context.Background(), second); err != nil {
		t.Fatal(err)
	}
	// 假服务端固定返回同一 run，模拟 skip_if_version_running 复用已有运行。
	if len(svc.createCalls) != 2 {
		t.Fatalf("create calls = %d", len(svc.createCalls))
	}
	watches, _ := h.repo.ListReleaseWatches(context.Background(), 10)
	if len(watches) != 2 {
		t.Fatalf("watches = %+v", watches)
	}
	if got := h.notifier.all(); len(got) != 2 || !strings.Contains(got[1], "状态变化也会通知本群") {
		t.Fatalf("reuse reply = %#v", got)
	}
	run.Status = "published"
	if err := s.WatchReleases(context.Background()); err != nil {
		t.Fatal(err)
	}
	sent := h.notifier.all()
	if len(sent) != 4 || !strings.Contains(sent[2], "发布完成") || !strings.Contains(sent[3], "发布完成") {
		t.Fatalf("both chats should receive terminal status: %#v", sent)
	}
	mentions := h.notifier.allMentions()
	if len(mentions) != 4 || mentions[3][0].ID != "u2" {
		t.Fatalf("terminal status should mention second initiator: %#v", mentions)
	}
}

func TestReleaseWatchNotifiesFailureAndMissingRun(t *testing.T) {
	svc := &fakeReleaseService{getRuns: map[string]*ReleaseRun{
		"rrun_fail": {ID: "rrun_fail", Status: "failed", ErrorMessage: "构建机磁盘已满", Version: "0.5.19"},
	}}
	h, s := newReleaseHarness(t, svc)
	_ = h.repo.CreateReleaseWatch(context.Background(), &ReleaseWatch{
		RunID: "rrun_fail", ProjectID: "prj-1", ProjectName: "core", BotID: "bot-1", ChatID: "group-1",
		ChatType: "group", SenderID: "u1", SenderName: "张三", LastNotifiedStatus: "building",
	})
	if err := s.WatchReleases(context.Background()); err != nil {
		t.Fatal(err)
	}
	sent := h.notifier.all()
	if len(sent) != 1 || !strings.Contains(sent[0], "发布失败") || !strings.Contains(sent[0], "磁盘已满") {
		t.Fatalf("failure notification = %#v", sent)
	}
	mentions := h.notifier.allMentions()
	if len(mentions) != 1 || len(mentions[0]) != 1 || mentions[0][0].ID != "u1" {
		t.Fatalf("failure should mention initiator, got %#v", mentions)
	}
	// 404 说明运行已不存在，标记后不再轮询。
	_ = h.repo.CreateReleaseWatch(context.Background(), &ReleaseWatch{
		RunID: "rrun_gone", ProjectID: "prj-1", ChatID: "group-1", ChatType: "group", LastNotifiedStatus: "queued",
	})
	svc.getRuns = nil
	if err := s.WatchReleases(context.Background()); err != nil {
		t.Fatal(err)
	}
	watches, _ := h.repo.ListReleaseWatches(context.Background(), 10)
	if len(watches) != 0 {
		t.Fatalf("missing run should be retired: %+v", watches)
	}
}

func TestHTTPReleaseClientCreateAndGet(t *testing.T) {
	var gotPath, gotAuth, gotIdempotencyKey string
	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		gotIdempotencyKey = r.Header.Get("Idempotency-Key")
		switch r.Method {
		case http.MethodPost:
			_ = json.NewDecoder(r.Body).Decode(&gotBody)
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"data":{"id":"rrun_1","project_id":"prj-1","status":"queued","version":"0.5.19","tag":"v0.5.19"}}`))
		case http.MethodGet:
			_, _ = w.Write([]byte(`{"data":{"run":{"id":"rrun_1","project_id":"prj-1","status":"published","version":"0.5.19","tag":"v0.5.19"}}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	c := NewHTTPReleaseClient(srv.URL, "tok")
	run, err := c.CreateRun(context.Background(), "prj-1", "0.5.19", "lanxin:m1", "lanxin:u1")
	if err != nil {
		t.Fatal(err)
	}
	if gotPath != "/admin/releases/v2/runs" || gotAuth != "Bearer tok" {
		t.Fatalf("path=%s auth=%s", gotPath, gotAuth)
	}
	if gotIdempotencyKey != "lanxin:m1" || gotBody["idempotency_key"] != nil {
		t.Fatalf("idempotency header=%q body=%#v", gotIdempotencyKey, gotBody)
	}
	if gotBody["mode"] != "publish" || gotBody["trigger"] != "lanxin" || gotBody["version"] != "0.5.19" ||
		gotBody["requested_by"] != "lanxin:u1" || gotBody["skip_if_version_running"] != true {
		t.Fatalf("body = %#v", gotBody)
	}
	if run.ID != "rrun_1" || run.Status != "queued" {
		t.Fatalf("run = %+v", run)
	}
	got, err := c.GetRun(context.Background(), "rrun_1")
	if err != nil {
		t.Fatal(err)
	}
	if gotPath != "/admin/releases/v2/runs/rrun_1" || got.Status != "published" {
		t.Fatalf("get run = %+v path=%s", got, gotPath)
	}

	bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnprocessableEntity)
		_, _ = w.Write([]byte(`{"error":{"code":"version_prepare_failed","message":"tag 已存在"}}`))
	}))
	defer bad.Close()
	_, err = NewHTTPReleaseClient(bad.URL, "").CreateRun(context.Background(), "prj-1", "0.5.19", "k", "u")
	var apiErr *ReleaseAPIError
	if !errors.As(err, &apiErr) || apiErr.Status != 422 || !strings.Contains(apiErr.Message, "tag 已存在") {
		t.Fatalf("api error = %#v", err)
	}
}

func TestReleaseWatchSuppressesTransientStatusButRemembersIt(t *testing.T) {
	run := &ReleaseRun{ID: "rrun_t", Status: "verifying", Version: "0.5.19"}
	svc := &fakeReleaseService{onGet: func(string) (*ReleaseRun, error) {
		cp := *run
		return &cp, nil
	}}
	h, s := newReleaseHarness(t, svc)
	_ = h.repo.CreateReleaseWatch(context.Background(), &ReleaseWatch{
		RunID: "rrun_t", ProjectID: "prj-1", ProjectName: "core", BotID: "bot-1", ChatID: "group-1",
		ChatType: "group", LastNotifiedStatus: "preparing",
	})
	if err := s.WatchReleases(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := h.notifier.all(); len(got) != 0 {
		t.Fatalf("transient status must not notify: %#v", got)
	}
	if !releaseStatusNotify("building") || !releaseStatusNotify("published") || releaseStatusNotify("queued") {
		t.Fatal("notify milestone policy mismatch")
	}
}

func TestReleaseStatusHelpers(t *testing.T) {
	if releaseStatusLabel(string(releasev2.RunPublished)) != "发布完成（published）" {
		t.Fatalf("label = %q", releaseStatusLabel("published"))
	}
	if !releaseStatusTerminal("published") || !releaseStatusTerminal("built") || !releaseStatusTerminal("failed") || !releaseStatusTerminal("cancelled") {
		t.Fatal("terminal statuses mismatch")
	}
	if releaseStatusTerminal("building") || releaseStatusTerminal("needs_attention") {
		t.Fatal("non-terminal status marked terminal")
	}
	if releaseWatchActive("cancelled") || !releaseWatchActive("queued") {
		t.Fatal("watch activity mismatch")
	}
}

func TestReleaseHighlightsPrefersAgentSection(t *testing.T) {
	notes := `## 主要功能点变化

- 项目文件支持带校验的草稿编辑，避免覆盖他人修改
- 节点支持离线归档与更短的 SmartPool 安装流程
- SSH 文件列表支持排序与重命名，重名时有冲突保护

## 更新日志

### 新功能

- files：edit project text with guarded drafts (#3400)
- node：separate offline archive (#3349)
`
	got := releaseHighlights(notes)
	if len(got) != 3 {
		t.Fatalf("highlights = %#v", got)
	}
	if !strings.Contains(got[0], "草稿编辑") || strings.Contains(got[0], "(") {
		t.Fatalf("unexpected first highlight: %q", got[0])
	}
}

func TestReleaseHighlightsAcceptsOrderedAndSubHeadingBullets(t *testing.T) {
	notes := "## 主要更新\n\n1. 支持离线导出报告\n2) 修复会话切换后列表错位\n"
	got := releaseHighlights(notes)
	if len(got) != 2 || got[0] != "支持离线导出报告" || got[1] != "修复会话切换后列表错位" {
		t.Fatalf("ordered bullets = %#v", got)
	}
	// 正文里的 #3400 不能被当成标题截断“主要更新”小节。
	notes2 := "## 主要更新\n\n- 支持草稿编辑 (#3400)\n- 支持重命名 (#3319)\n\n## 修复\n\n- 修复 A\n"
	got2 := releaseHighlights(notes2)
	if len(got2) != 2 || got2[0] != "支持草稿编辑" || got2[1] != "支持重命名" {
		t.Fatalf("hash inside bullet broke section: %#v", got2)
	}
}

func TestReleaseHighlightsFallsBackToChangelogNewFeatures(t *testing.T) {
	notes := `## 更新日志

共 406 个提交；以下按类型列出面向用户的改动。

### 新功能

- files：edit project text with guarded drafts and version-checked writes (#3400)
- node：separate offline archive and short SmartPool install flow (#3349)

### 修复

- approvals：keep pending MCP explanations (#3641)
`
	got := releaseHighlights(notes)
	if len(got) != 2 {
		t.Fatalf("fallback highlights = %#v", got)
	}
	if got[0] != "files：edit project text with guarded drafts and version-checked writes" {
		t.Fatalf("PR reference should be stripped, got %q", got[0])
	}
	if strings.Contains(got[0], "#3400") || strings.Contains(got[0], "…") {
		t.Fatalf("issue reference should be stripped without truncating, got %q", got[0])
	}
	if strings.Contains(got[1], "#3349") || strings.Contains(got[1], "…") {
		t.Fatalf("issue reference should be stripped without truncating, got %q", got[1])
	}
}

func TestReleaseProgressTextAppendsHighlightsOnSuccessOnly(t *testing.T) {
	w := &ReleaseWatch{ProjectID: "prj-1", ProjectName: "core", Version: "0.5.54", Tag: "v0.5.54"}
	notes := "## 主要功能点变化\n\n- 支持更短的节点安装流程\n- 新增交互式离线图例\n\n## 更新日志\n\n### 新功能\n\n- node：flow (#3349)\n"
	published := releaseProgressText(w, &ReleaseRun{ID: "rrun_x", Status: "published", Version: "0.5.54", Tag: "v0.5.54", NotesMD: notes})
	if !strings.Contains(published, "发布完成") || !strings.Contains(published, "主要功能点变化") || !strings.Contains(published, "支持更短的节点安装流程") {
		t.Fatalf("published notice missing highlights: %q", published)
	}
	building := releaseProgressText(w, &ReleaseRun{ID: "rrun_x", Status: "building", Version: "0.5.54", Tag: "v0.5.54", NotesMD: notes})
	if strings.Contains(building, "主要功能点变化") {
		t.Fatalf("in-progress notice should not repeat highlights: %q", building)
	}
	failed := releaseProgressText(w, &ReleaseRun{ID: "rrun_x", Status: "failed", Version: "0.5.54", Tag: "v0.5.54", NotesMD: notes, ErrorMessage: "构建机磁盘已满"})
	if strings.Contains(failed, "主要功能点变化") || !strings.Contains(failed, "构建机磁盘已满") {
		t.Fatalf("failed notice = %q", failed)
	}
}

func TestReleaseProgressTextStaysWithinGroupLimit(t *testing.T) {
	w := &ReleaseWatch{ProjectID: "prj-1", ProjectName: "core", Version: "0.5.54", Tag: "v0.5.54"}
	var b strings.Builder
	b.WriteString("## 主要功能点变化\n\n")
	for i := 0; i < 5; i++ {
		b.WriteString(fmt.Sprintf("- 功能点%d：这是一条足够长的功能点说明，用来触发群消息拆分并验证后续消息不会重复提醒，并且这条说明本身需要覆盖到六十多个字符的上限\n", i+1))
	}
	run := &ReleaseRun{ID: "rrun_long", Status: "published", Version: "0.5.54", Tag: "v0.5.54", NotesMD: b.String()}
	parts := releaseProgressParts(w, run)
	t.Logf("hl=%d headLen=%d parts=%d lens=%v", len(releaseHighlights(b.String())), len([]rune(parts[0])), len(parts), func() []int {
		var xs []int
		for _, x := range parts {
			xs = append(xs, len([]rune(x)))
		}
		return xs
	}())
	if len(parts) < 2 {
		t.Fatalf("long highlights should be split into multiple messages, got %d", len(parts))
	}
	for i, part := range parts {
		if got := len([]rune(part)); got > groupMessageLimit {
			t.Fatalf("part %d length = %d exceeds group limit %d", i, got, groupMessageLimit)
		}
	}
	all := strings.Join(parts, "\n")
	if !strings.Contains(all, "主要功能点变化") || !strings.Contains(all, "发布完成") {
		t.Fatalf("notice lost key content: %q", all)
	}
	if !strings.Contains(parts[1], "主要功能点变化（续）") {
		t.Fatalf("continuation message should carry a continuation heading: %q", parts[1])
	}
}

func TestReleaseWatchNotifiesHighlightsAfterPublished(t *testing.T) {
	notes := "## 主要功能点变化\n\n- 支持更短的节点安装流程\n"
	run := &ReleaseRun{ID: "rrun_hl", ProjectID: "prj-1", Status: "published", Version: "0.5.19", Tag: "v0.5.19", NotesMD: notes}
	svc := &fakeReleaseService{onGet: func(string) (*ReleaseRun, error) {
		cp := *run
		return &cp, nil
	}}
	h, s := newReleaseHarness(t, svc)
	_ = h.repo.CreateReleaseWatch(context.Background(), &ReleaseWatch{
		RunID: "rrun_hl", ProjectID: "prj-1", ProjectName: "core", BotID: "bot-1", ChatID: "group-1",
		ChatType: "group", SenderID: "u1", SenderName: "张三", Version: "0.5.19", Tag: "v0.5.19",
		LastNotifiedStatus: "publishing",
	})
	if err := s.WatchReleases(context.Background()); err != nil {
		t.Fatal(err)
	}
	sent := h.notifier.all()
	if len(sent) != 1 || !strings.Contains(sent[0], "主要功能点变化") || !strings.Contains(sent[0], "支持更短的节点安装流程") {
		t.Fatalf("published notification missing highlights: %#v", sent)
	}
}

func TestHTTPReleaseClientParsesNotes(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"data":{"run":{"id":"rrun_n","project_id":"prj-1","status":"published","version":"0.5.54","tag":"v0.5.54","notes_md":"## 主要功能点变化\n\n- 新能力"}}}`))
	}))
	defer srv.Close()
	run, err := NewHTTPReleaseClient(srv.URL, "tok").GetRun(context.Background(), "rrun_n")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(run.NotesMD, "主要功能点变化") {
		t.Fatalf("notes not parsed: %+v", run)
	}
}

func TestReleaseHighlightsFromRealNotesFixture(t *testing.T) {
	if os.Getenv("SMARTPIPE_NOTES_FIXTURE") == "" {
		t.Skip("set SMARTPIPE_NOTES_FIXTURE to a notes_md file to validate against real release notes")
	}
	raw, err := os.ReadFile(os.Getenv("SMARTPIPE_NOTES_FIXTURE"))
	if err != nil {
		t.Fatal(err)
	}
	got := releaseHighlights(string(raw))
	if len(got) == 0 {
		t.Fatalf("no highlights extracted from fixture")
	}
	w := &ReleaseWatch{ProjectID: "prj-1", ProjectName: "Syntropy", Version: "0.5.54", Tag: "v0.5.54"}
	parts := releaseProgressParts(w, &ReleaseRun{ID: "rrun_fd0f26b4f639d14c", Status: "published", Version: "0.5.54", Tag: "v0.5.54", NotesMD: string(raw)})
	for i, part := range parts {
		if n := len([]rune(part)); n > groupMessageLimit {
			t.Fatalf("notice part %d length %d exceeds group limit", i, n)
		}
	}
	t.Logf("notice (%d parts):\n%s", len(parts), strings.Join(parts, "\n---\n"))
}

func TestReleaseWatchSplitsHighlightsWithoutRepeatedMention(t *testing.T) {
	var notes strings.Builder
	notes.WriteString("## 主要功能点变化\n\n")
	for i := 0; i < 5; i++ {
		notes.WriteString(fmt.Sprintf("- 功能点%d：这是一条足够长的功能点说明，用来触发群消息拆分并验证后续消息不会重复提醒，并且这条说明本身需要覆盖到六十多个字符的上限\n", i+1))
	}
	run := &ReleaseRun{ID: "rrun_multi", ProjectID: "prj-1", Status: "published", Version: "0.5.55", Tag: "v0.5.55", NotesMD: notes.String()}
	svc := &fakeReleaseService{onGet: func(string) (*ReleaseRun, error) {
		cp := *run
		return &cp, nil
	}}
	h, s := newReleaseHarness(t, svc)
	_ = h.repo.CreateReleaseWatch(context.Background(), &ReleaseWatch{
		RunID: "rrun_multi", ProjectID: "prj-1", ProjectName: "core", BotID: "bot-1", ChatID: "group-1",
		ChatType: "group", SenderID: "u1", SenderName: "张三", Version: "0.5.55", Tag: "v0.5.55",
		LastNotifiedStatus: "publishing",
	})
	if err := s.WatchReleases(context.Background()); err != nil {
		t.Fatal(err)
	}
	sent := h.notifier.all()
	if len(sent) < 2 {
		t.Fatalf("expected split notification, got %d messages: %#v", len(sent), sent)
	}
	for i, part := range sent {
		if len([]rune(part)) > groupMessageLimit {
			t.Fatalf("part %d too long: %d", i, len([]rune(part)))
		}
	}
	mentions := h.notifier.allMentions()
	if len(mentions[0]) != 1 || mentions[0][0].ID != "u1" {
		t.Fatalf("first message should mention initiator: %#v", mentions[0])
	}
	for i := 1; i < len(mentions); i++ {
		if len(mentions[i]) != 0 {
			t.Fatalf("continuation message %d should not repeat mention: %#v", i, mentions[i])
		}
	}
}

func TestReleaseWatchRetiresTerminalRunWhenBotRuntimeMissing(t *testing.T) {
	svc := &fakeReleaseService{getRuns: map[string]*ReleaseRun{
		"rrun_stale": {ID: "rrun_stale", Status: "published", Version: "0.5.54", Tag: "v0.5.54"},
	}}
	notifier := &failingNotifier{err: &BotRuntimeNotFoundError{
		StatusCode: http.StatusInternalServerError,
		Body:       `{"error":"bot: runtime not found"}`,
	}}
	h, s := newReleaseHarnessWithNotifier(t, svc, notifier)
	_ = h.repo.CreateReleaseWatch(context.Background(), &ReleaseWatch{
		RunID: "rrun_stale", ProjectID: "prj-1", ProjectName: "Syntropy",
		BotID: "2285568-YwhlAsv8zEDVHGKAmyXiODwMqIjzakm", ChatID: "group-1",
		ChatType: "group", SenderID: "u1", SenderName: "张三", Version: "0.5.54", Tag: "v0.5.54",
		LastNotifiedStatus: "staged",
	})
	if err := s.WatchReleases(context.Background()); err != nil {
		t.Fatal(err)
	}
	watches, _ := h.repo.ListReleaseWatches(context.Background(), 10)
	if len(watches) != 0 {
		t.Fatalf("terminal watch with unknown bot must be retired: %+v", watches)
	}
	w, _ := h.repo.GetReleaseWatch(context.Background(), "rrun_stale", "group-1", "group", "2285568-YwhlAsv8zEDVHGKAmyXiODwMqIjzakm")
	if w == nil || w.LastNotifiedStatus != "missing" {
		t.Fatalf("watch status = %+v, want missing", w)
	}
	// 下一轮不应再尝试发送。
	if err := s.WatchReleases(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := notifier.count(); got != 1 {
		t.Fatalf("notifier calls = %d, want 1", got)
	}
}

func TestReleaseWatchKeepsRetryingActiveRunWhenBotRuntimeMissing(t *testing.T) {
	svc := &fakeReleaseService{getRuns: map[string]*ReleaseRun{
		"rrun_building": {ID: "rrun_building", Status: "building", Version: "0.5.54"},
	}}
	notifier := &failingNotifier{err: &BotRuntimeNotFoundError{StatusCode: http.StatusInternalServerError, Body: "bot: runtime not found"}}
	h, s := newReleaseHarnessWithNotifier(t, svc, notifier)
	_ = h.repo.CreateReleaseWatch(context.Background(), &ReleaseWatch{
		RunID: "rrun_building", ProjectID: "prj-1", BotID: "bot-1", ChatID: "group-1",
		ChatType: "group", LastNotifiedStatus: "queued",
	})
	for i := 0; i < 2; i++ {
		if err := s.WatchReleases(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	watches, _ := h.repo.ListReleaseWatches(context.Background(), 10)
	if len(watches) != 1 {
		t.Fatalf("active watch must stay for retry: %+v", watches)
	}
	if got := notifier.count(); got != 2 {
		t.Fatalf("notifier calls = %d, want 2", got)
	}
}

func TestReleaseWatchRetriesTerminalRunOnTransientBotError(t *testing.T) {
	svc := &fakeReleaseService{getRuns: map[string]*ReleaseRun{
		"rrun_term": {ID: "rrun_term", Status: "published", Version: "0.5.54"},
	}}
	notifier := &failingNotifier{err: fmt.Errorf("scheduler: bot reply 502: bad gateway")}
	h, s := newReleaseHarnessWithNotifier(t, svc, notifier)
	_ = h.repo.CreateReleaseWatch(context.Background(), &ReleaseWatch{
		RunID: "rrun_term", ProjectID: "prj-1", BotID: "bot-1", ChatID: "group-1",
		ChatType: "group", LastNotifiedStatus: "staged",
	})
	if err := s.WatchReleases(context.Background()); err != nil {
		t.Fatal(err)
	}
	watches, _ := h.repo.ListReleaseWatches(context.Background(), 10)
	if len(watches) != 1 {
		t.Fatalf("transient error must keep watch for retry: %+v", watches)
	}
}

func TestHTTPNotifierClassifiesBotRuntimeNotFound(t *testing.T) {
	cases := []struct {
		name      string
		status    int
		body      string
		wantTyped bool
	}{
		{"runtime missing", http.StatusInternalServerError, `{"error":"bot: runtime not found"}`, true},
		{"other 500", http.StatusInternalServerError, `{"error":"lanxin upstream failed"}`, false},
		{"auth error", http.StatusUnauthorized, "unauthorized", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()
			err := NewHTTPNotifier(srv.URL, "tok").SendGroup(context.Background(), "bot-x", "group-1", "", "hi", nil)
			if err == nil {
				t.Fatal("expected error")
			}
			if got := isBotRuntimeNotFound(err); got != tc.wantTyped {
				t.Fatalf("isBotRuntimeNotFound(%v) = %v, want %v", err, got, tc.wantTyped)
			}
		})
	}
}
