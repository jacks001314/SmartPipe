package scheduler

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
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
