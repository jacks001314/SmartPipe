package scheduler

import (
	"context"
	"errors"
	"fmt"
	"log"
	"strings"
	"time"

	"smartpipe/backend/internal/releasev2"
)

// ReleaseService 访问 admin-api 的发版 v2 门禁。发版动作由服务端统一处理，
// 调度器只持有内部管理员令牌，不直接接触 GitHub 凭据。
type ReleaseService interface {
	CreateRun(ctx context.Context, projectID, version, idempotencyKey, requestedBy string) (*ReleaseRun, error)
	GetRun(ctx context.Context, runID string) (*ReleaseRun, error)
}

// ReleaseRun 是调度器需要的最小发版运行视图。
type ReleaseRun struct {
	ID           string `json:"id"`
	PlanID       string `json:"plan_id,omitempty"`
	ProjectID    string `json:"project_id"`
	Repo         string `json:"repo,omitempty"`
	Status       string `json:"status"`
	Version      string `json:"version"`
	Tag          string `json:"tag"`
	ErrorCode    string `json:"error_code,omitempty"`
	ErrorMessage string `json:"error_message,omitempty"`
}

// ReleaseWatch 把一次发版运行绑定到发起它的机器人和会话。持久化后调度器
// 重启也能继续推送状态变化，不会把发版结果只留在某个进程内存里。
type ReleaseWatch struct {
	RunID              string
	ProjectID          string
	ProjectName        string
	BotID              string
	ChatID             string
	ChatType           string
	SenderID           string
	SenderName         string
	Version            string
	Tag                string
	LastNotifiedStatus string
	CreatedAt          time.Time
	UpdatedAt          time.Time
}

// hasReleaseStatus 判断状态是否已有可展示的值。
func hasReleaseStatus(status string) bool {
	return strings.TrimSpace(status) != ""
}

// parseReleaseCommand 解析群内发版命令。recognized=true 表示这是 /release
// 命令，即使参数不完整也不再交给聊天模型猜测。
func parseReleaseCommand(text string) (version string, recognized bool) {
	t := strings.TrimSpace(text)
	for strings.HasPrefix(t, "@") {
		fields := strings.Fields(t)
		if len(fields) == 0 {
			break
		}
		t = strings.TrimSpace(strings.TrimPrefix(t, fields[0]))
	}
	fields := strings.Fields(t)
	if len(fields) == 0 {
		return "", false
	}
	command := strings.ToLower(fields[0])
	if command != "/release" && !strings.HasPrefix(command, "/release@") {
		return "", false
	}
	if len(fields) != 2 {
		return "", true
	}
	return fields[1], true
}

// answerReleaseCommand 处理 /release <版本>：在已绑定项目的群内，任何成员
// 都可以触发发版；创建 publish 模式运行后登记进度观察。返回 handled=true
// 表示已经截获命令，调用方不再进入 chat worker。
func (s *Scheduler) answerReleaseCommand(ctx context.Context, p *Project, msg Inbound) (bool, error) {
	rawVersion, recognized := parseReleaseCommand(msg.Text)
	if !recognized {
		return false, nil
	}
	usage := "用法：`/release <版本号>`，例如 `/release 0.5.19`。版本号可带 v 前缀；必须在已绑定项目的群聊中发送。"
	if strings.TrimSpace(msg.ChatType) != "group" || strings.TrimSpace(msg.ChatID()) == "" {
		return true, s.replyRelease(ctx, p, msg, "release_failed", "发版命令只支持在已绑定项目的群聊中使用。", false)
	}
	if strings.TrimSpace(rawVersion) == "" {
		return true, s.replyRelease(ctx, p, msg, "release_need_info", usage, false)
	}
	version, err := releasev2.NormalizeVersion(rawVersion)
	if err != nil {
		return true, s.replyRelease(ctx, p, msg, "release_failed", "版本号不合法。\n"+usage, false)
	}
	if s.releases == nil {
		return true, s.replyRelease(ctx, p, msg, "release_failed", "发版服务尚未接入，请联系管理员检查调度器配置。", false)
	}

	requestedBy := "lanxin:" + strings.TrimSpace(msg.SenderID)
	if name := strings.TrimSpace(msg.SenderName); name != "" {
		requestedBy += "(" + name + ")"
	}
	if msg.BotID != "" {
		requestedBy += " bot=" + msg.BotID
	}
	idempotencyKey := releaseIdempotencyKey(msg, p.ID, version)
	run, err := s.releases.CreateRun(ctx, p.ID, version, idempotencyKey, requestedBy)
	if err != nil {
		reason := releaseErrorMessage(err, "发版服务暂时不可用，请稍后重试。")
		return true, s.replyRelease(ctx, p, msg, "release_failed", "发版未创建："+reason, false)
	}
	if run == nil || strings.TrimSpace(run.ID) == "" {
		return true, s.replyRelease(ctx, p, msg, "release_failed", "发版未创建：服务端没有返回运行信息，请到控制台确认。", false)
	}

	watch := &ReleaseWatch{
		RunID: run.ID, ProjectID: p.ID, ProjectName: p.Name,
		BotID: msg.BotID, ChatID: msg.ChatID(), ChatType: "group",
		SenderID: msg.SenderID, SenderName: msg.SenderName,
		Version: firstNonEmpty(run.Version, version), Tag: firstNonEmpty(run.Tag, "v"+version),
		LastNotifiedStatus: strings.ToLower(strings.TrimSpace(run.Status)),
	}
	watchNote := "后续状态变化会通知本群。"
	// 发版观察按“运行 + 会话”保存：同一版本从另一个群再次触发时，
	// admin-api 会复用已有运行，新群也需要登记自己的观察才能收到后续通知。
	existingForChat, _ := s.repo.GetReleaseWatch(ctx, run.ID, watch.ChatID, watch.ChatType, watch.BotID)
	anyWatch, _ := s.repo.HasReleaseWatch(ctx, run.ID)
	if existingForChat != nil {
		watchNote = "该版本已有进行中的发版，本次复用原运行；状态变化会继续通知本群。"
	} else {
		if anyWatch {
			watchNote = "该版本已有进行中的发版，本次复用原运行；状态变化也会通知本群。"
		}
		if err := s.repo.CreateReleaseWatch(ctx, watch); err != nil {
			log.Printf("[scheduler] create release watch run=%s chat=%s: %v", run.ID, watch.ChatID, err)
			watchNote = "状态通知登记失败，请记住运行 ID 并到控制台查看进度。"
		}
	}

	status := firstNonEmpty(run.Status, "queued")
	text := fmt.Sprintf("已受理发版：%s %s（tag %s）\n运行 ID：%s\n当前状态：%s\n%s",
		firstNonEmpty(p.Name, p.ID), firstNonEmpty(run.Version, version), firstNonEmpty(run.Tag, "v"+version),
		run.ID, releaseStatusLabel(status), watchNote)
	if err := s.replyRelease(ctx, p, msg, "release_started", text, true); err != nil {
		return true, err
	}
	return true, nil
}

func releaseIdempotencyKey(msg Inbound, projectID, version string) string {
	if id := strings.TrimSpace(msg.PlatformMessageID); id != "" {
		return "lanxin:" + id
	}
	return fmt.Sprintf("lanxin:%s:%s:%s:%d", projectID, strings.TrimSpace(msg.SenderID), version, time.Now().UnixNano())
}

// replyRelease 发送发版命令的结果。started=true 时先落 Link，确保即使回复
// 发送失败，蓝信重推同一条消息也不会重复创建发版运行。
func (s *Scheduler) replyRelease(ctx context.Context, p *Project, msg Inbound, status, text string, started bool) error {
	if started && strings.TrimSpace(msg.PlatformMessageID) != "" {
		_ = s.repo.PutLink(ctx, Link{
			PlatformMessageID: msg.PlatformMessageID, ProjectID: p.ID, ChatID: msg.ChatID(),
		})
	}
	_ = s.repo.AppendChat(ctx, ChatMessage{ChatID: msg.ChatID(), ProjectID: p.ID, Role: "assistant", Body: text})
	_ = s.repo.MarkMessage(ctx, msg.PlatformMessageID, status, clamp(text, 500), 0, "")
	if err := s.sendChat(ctx, msg.BotID, firstNonEmpty(msg.ChatType, "group"), msg.ChatID(), msg.PlatformMessageID,
		text, senderMentions(msg)...); err != nil {
		if !started {
			_ = s.repo.MarkMessage(ctx, msg.PlatformMessageID, "failed", clamp(err.Error(), 500), 0, "")
		}
		return err
	}
	return nil
}

// WatchReleases 检查观察中的发版运行；状态相对上次通知有变化时推送一条
// 群消息并记录已通知状态。单条失败只记日志，下一轮继续重试。
func (s *Scheduler) WatchReleases(ctx context.Context) error {
	if s.releases == nil || s.repo == nil {
		return nil
	}
	watches, err := s.repo.ListReleaseWatches(ctx, 100)
	if err != nil {
		return err
	}
	for _, w := range watches {
		if w == nil || strings.TrimSpace(w.RunID) == "" {
			continue
		}
		if err := s.checkReleaseWatch(ctx, w); err != nil {
			log.Printf("[scheduler] release watch run=%s: %v", w.RunID, err)
		}
	}
	return nil
}

func (s *Scheduler) checkReleaseWatch(ctx context.Context, w *ReleaseWatch) error {
	callCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	run, err := s.releases.GetRun(callCtx, w.RunID)
	if err != nil {
		if isReleaseRunMissing(err) {
			return s.repo.MarkReleaseWatchNotified(callCtx, w.RunID, w.ChatID, w.ChatType, w.BotID, "missing", s.now())
		}
		return err
	}
	if run == nil || !hasReleaseStatus(run.Status) {
		return nil
	}
	if strings.EqualFold(strings.TrimSpace(run.Status), strings.TrimSpace(w.LastNotifiedStatus)) {
		return nil
	}
	// 运行状态可能在构建、校验、发布之间来回变化，只对关键里程碑发群通知，
	// 避免把每个内部状态都刷到群里。首次创建时已经由命令回复展示当前状态。
	if !releaseStatusNotify(run.Status) {
		return s.repo.MarkReleaseWatchNotified(callCtx, w.RunID, w.ChatID, w.ChatType, w.BotID, strings.ToLower(strings.TrimSpace(run.Status)), s.now())
	}
	text := releaseProgressText(w, run)
	var mentions []Mention
	if releaseStatusNeedsAttention(run.Status) || releaseStatusTerminal(run.Status) {
		if strings.EqualFold(firstNonEmpty(w.ChatType, "group"), "group") && strings.TrimSpace(w.SenderID) != "" {
			mentions = []Mention{{ID: w.SenderID, Name: w.SenderName}}
		}
	}
	if err := s.sendChat(callCtx, w.BotID, firstNonEmpty(w.ChatType, "group"), w.ChatID, "", text, mentions...); err != nil {
		return err
	}
	return s.repo.MarkReleaseWatchNotified(callCtx, w.RunID, w.ChatID, w.ChatType, w.BotID, strings.ToLower(strings.TrimSpace(run.Status)), s.now())
}

func releaseProgressText(w *ReleaseWatch, run *ReleaseRun) string {
	project := firstNonEmpty(w.ProjectName, w.ProjectID)
	version := firstNonEmpty(run.Version, w.Version)
	tag := firstNonEmpty(run.Tag, w.Tag)
	var b strings.Builder
	fmt.Fprintf(&b, "发版状态更新：%s %s", project, version)
	if tag != "" {
		fmt.Fprintf(&b, "（tag %s）", tag)
	}
	fmt.Fprintf(&b, "\n状态：%s\n运行 ID：%s", releaseStatusLabel(run.Status), run.ID)
	if msg := strings.TrimSpace(run.ErrorMessage); msg != "" {
		fmt.Fprintf(&b, "\n原因：%s", clamp(msg, 300))
	}
	return b.String()
}

func releaseStatusLabel(status string) string {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case string(releasev2.RunQueued):
		return "已排队（queued）"
	case string(releasev2.RunPreparing):
		return "准备中（preparing）"
	case string(releasev2.RunBuilding):
		return "正在构建（building）"
	case string(releasev2.RunVerifying):
		return "正在校验（verifying）"
	case string(releasev2.RunArtifactsReady):
		return "制品已就绪（artifacts_ready）"
	case string(releasev2.RunStaged):
		return "已暂存（staged）"
	case string(releasev2.RunPublishing):
		return "正在发布（publishing）"
	case string(releasev2.RunPublished):
		return "发布完成（published）"
	case string(releasev2.RunPartiallyPublished):
		return "部分发布，等待收口（partially_published）"
	case string(releasev2.RunBuilt):
		return "构建完成（built）"
	case string(releasev2.RunNeedsAttention):
		return "需要处理（needs_attention）"
	case string(releasev2.RunRecovering):
		return "自动恢复中（recovering）"
	case string(releasev2.RunFailed):
		return "发布失败（failed）"
	case string(releasev2.RunBlocked):
		return "已阻塞（blocked）"
	case string(releasev2.RunCancelled):
		return "已取消（cancelled）"
	default:
		return status
	}
}

// releaseStatusNotify 只推送用户关心的阶段：开始构建、进入收口、需要处理、
// 部分发布和最终结果。queued/preparing/verifying 等短瞬态只更新游标。
func releaseStatusNotify(status string) bool {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case string(releasev2.RunBuilding), string(releasev2.RunArtifactsReady), string(releasev2.RunPublishing),
		string(releasev2.RunNeedsAttention), string(releasev2.RunPartiallyPublished),
		string(releasev2.RunPublished), string(releasev2.RunBuilt), string(releasev2.RunFailed),
		string(releasev2.RunBlocked), string(releasev2.RunCancelled):
		return true
	default:
		return false
	}
}

func releaseStatusNeedsAttention(status string) bool {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case string(releasev2.RunNeedsAttention), string(releasev2.RunPartiallyPublished),
		string(releasev2.RunFailed), string(releasev2.RunBlocked), string(releasev2.RunCancelled):
		return true
	default:
		return false
	}
}

func releaseStatusTerminal(status string) bool {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case string(releasev2.RunPublished), string(releasev2.RunBuilt), string(releasev2.RunFailed), string(releasev2.RunCancelled), "missing":
		return true
	default:
		return false
	}
}

func releaseWatchActive(status string) bool {
	return !releaseStatusTerminal(status)
}

func releaseErrorMessage(err error, fallback string) string {
	if err == nil {
		return fallback
	}
	var apiErr *ReleaseAPIError
	if errors.As(err, &apiErr) {
		if msg := strings.TrimSpace(apiErr.Message); msg != "" {
			return msg
		}
	}
	msg := strings.TrimSpace(err.Error())
	if msg == "" {
		return fallback
	}
	return msg
}

func isReleaseRunMissing(err error) bool {
	var apiErr *ReleaseAPIError
	return errors.As(err, &apiErr) && apiErr.Status == 404
}
