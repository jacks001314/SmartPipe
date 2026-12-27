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
	ID        string `json:"id"`
	PlanID    string `json:"plan_id,omitempty"`
	ProjectID string `json:"project_id"`
	Repo      string `json:"repo,omitempty"`
	Status    string `json:"status"`
	Version   string `json:"version"`
	Tag       string `json:"tag"`
	// NotesMD 是这次发版的发布说明；包含发布 Agent 写入的“主要功能点变化”
	// 或服务端自动生成的更新日志，群通知会从中提炼要点。
	NotesMD      string `json:"notes_md,omitempty"`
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

// parseReleaseCommand 解析群内发版命令。recognized=true 表示这是发版指令，
// 即使参数不完整也不再交给聊天模型猜测。支持两种写法：
//   - 显式命令：/release <版本>
//   - 自然语言：@机器人 发布0.5.54、@机器人 发版 0.5.54、发布版本 0.5.54
//
// 自然语言只匹配“发布/发版/发版本/发布版本 + 版本号”的完整短句，并拒绝
// “发布0.5.54 的时候报错了”“发布失败了”这类描述问题的句子，避免误触。
func parseReleaseCommand(text string) (version string, recognized bool) {
	if raw, ok := parseNaturalReleaseCommand(text); ok {
		return raw, true
	}
	return parseSlashReleaseCommand(text)
}

func stripLeadingMentions(text string) string {
	t := strings.TrimSpace(text)
	for strings.HasPrefix(t, "@") {
		fields := strings.Fields(t)
		if len(fields) == 0 {
			break
		}
		t = strings.TrimSpace(strings.TrimPrefix(t, fields[0]))
	}
	return t
}

func parseSlashReleaseCommand(text string) (version string, recognized bool) {
	fields := strings.Fields(stripLeadingMentions(text))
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

// naturalReleasePrefixes 是明确在要求发版的前缀，按长度从长到短匹配。
var naturalReleasePrefixes = []string{"发布版本", "发一个版本", "发个版本", "发一个", "发个", "发版本", "发版", "发布"}

// naturalReleaseFillers 是“发版/发布”和版本号之间常见的口语填充词。
var naturalReleaseFillers = []string{"一下", "一版"}

// naturalReleaseSuffixes 是发版请求末尾的礼貌用语/语气词，去掉后如果只剩版本号
// 才认为是一条发版指令。
var naturalReleaseSuffixes = []string{"吧", "呀", "啊", "吗", "谢谢", "拜托", "一次", "一下", "啦", "哈"}

func parseNaturalReleaseCommand(text string) (rawVersion string, recognized bool) {
	t := stripLeadingMentions(text)
	if t == "" {
		return "", false
	}
	// 只处理以发版措辞开头的短句，避免把长段讨论误当命令。
	prefix := ""
	for _, candidate := range naturalReleasePrefixes {
		if strings.HasPrefix(t, candidate) {
			prefix = candidate
			break
		}
	}
	if prefix == "" {
		return "", false
	}
	rest := strings.TrimSpace(strings.TrimPrefix(t, prefix))
	if rest == "" {
		return "", false
	}
	// 允许“发布一下 0.5.54”“发布一版 0.5.54”这类口语填充。
	for _, filler := range naturalReleaseFillers {
		if strings.HasPrefix(rest, filler) {
			rest = strings.TrimSpace(strings.TrimPrefix(rest, filler))
			break
		}
	}
	if rest == "" {
		return "", false
	}
	// 前缀后应紧跟版本号；如果后面是“流程说明”等，不是发版指令。
	fields := strings.Fields(rest)
	if len(fields) == 0 {
		return "", false
	}
	candidate := fields[0]
	// 去掉常见尾部语气词，以便“发布0.5.54吧”也能识别。
	version := candidate
	for {
		trimmed := false
		for _, suffix := range naturalReleaseSuffixes {
			if strings.HasSuffix(version, suffix) && len(version) > len(suffix) {
				version = strings.TrimSuffix(version, suffix)
				trimmed = true
			}
		}
		if !trimmed {
			break
		}
	}
	// 版本号后若还跟着描述问题的词（如 “0.5.54的时候报错”），不是命令。
	tail := strings.TrimSpace(strings.Join(fields[1:], " "))
	tail = strings.TrimSpace(strings.TrimSuffix(strings.TrimSuffix(tail, "版本"), "版"))
	for _, suffix := range naturalReleaseSuffixes {
		tail = strings.TrimSpace(strings.TrimSuffix(tail, suffix))
	}
	if tail != "" {
		return "", false
	}
	// 版本号必须是合法版本格式；否则放弃交给模型判断。
	if !looksLikeVersion(version) {
		return "", false
	}
	if _, err := releasev2.NormalizeVersion(version); err != nil {
		return "", false
	}
	return version, true
}

// looksLikeVersion 要求版本号至少包含一个数字，且只由版本常用字符组成，
// 避免把“发布一下”“发布新版本”误判成版本。
func looksLikeVersion(v string) bool {
	if v == "" {
		return false
	}
	hasDigit := false
	for _, r := range v {
		switch {
		case r >= '0' && r <= '9':
			hasDigit = true
		case (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || r == '.' || r == '-' || r == '_':
		default:
			return false
		}
	}
	return hasDigit
}

// answerReleaseCommand 处理 /release <版本>：在已绑定项目的群内，任何成员
// 都可以触发发版；创建 publish 模式运行后登记进度观察。返回 handled=true
// 表示已经截获命令，调用方不再进入 chat worker。
func (s *Scheduler) answerReleaseCommand(ctx context.Context, p *Project, msg Inbound) (bool, error) {
	rawVersion, recognized := parseReleaseCommand(msg.Text)
	if !recognized {
		return false, nil
	}
	_, slashCommand := parseSlashReleaseCommand(msg.Text)
	usage := "用法：`/release <版本号>`，例如 `/release 0.5.19`；也可以直接 @我 发布0.5.19。版本号可带 v 前缀；必须在已绑定项目的群聊中发送。"
	if strings.TrimSpace(msg.ChatType) != "group" || strings.TrimSpace(msg.ChatID()) == "" {
		// 自然语言只在群聊里当作发版指令；私聊里的「发布0.5.54」可能只是提问或讨论。
		if !slashCommand {
			return false, nil
		}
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
	parts := releaseProgressParts(w, run)
	var mentions []Mention
	if releaseStatusNeedsAttention(run.Status) || releaseStatusTerminal(run.Status) {
		if strings.EqualFold(firstNonEmpty(w.ChatType, "group"), "group") && strings.TrimSpace(w.SenderID) != "" {
			mentions = []Mention{{ID: w.SenderID, Name: w.SenderName}}
		}
	}
	for i, part := range parts {
		if strings.TrimSpace(part) == "" {
			continue
		}
		msgMentions := mentions
		if i > 0 {
			// 拆分出来的补充消息不再重复 @，避免群里被多次提醒。
			msgMentions = nil
		}
		if err := s.sendChat(callCtx, w.BotID, firstNonEmpty(w.ChatType, "group"), w.ChatID, "", part, msgMentions...); err != nil {
			// 运行已经结束且目标机器人运行时不存在时，重试不会自愈。
			// 把观察记录标记为 missing 停止轮询，避免每轮都刷同一条错误。
			if releaseStatusTerminal(run.Status) && isBotRuntimeNotFound(err) {
				if markErr := s.repo.MarkReleaseWatchNotified(callCtx, w.RunID, w.ChatID, w.ChatType, w.BotID, "missing", s.now()); markErr != nil {
					return markErr
				}
				log.Printf("[scheduler] release watch run=%s chat=%s bot=%s: bot runtime not found, stop retrying: %v",
					w.RunID, w.ChatID, w.BotID, err)
				return nil
			}
			return err
		}
	}
	return s.repo.MarkReleaseWatchNotified(callCtx, w.RunID, w.ChatID, w.ChatType, w.BotID, strings.ToLower(strings.TrimSpace(run.Status)), s.now())
}

func releaseProgressText(w *ReleaseWatch, run *ReleaseRun) string {
	return strings.Join(releaseProgressParts(w, run), "\n")
}

// releaseProgressParts 生成一次状态更新的群消息。普通阶段只有一条；发布成功后
// 追加这次版本的主要功能点变化，单条消息装不下时拆成后续消息，保证前面
// 状态和运行 ID 不会被截断。
func releaseProgressParts(w *ReleaseWatch, run *ReleaseRun) []string {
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
	head := b.String()
	if !releaseStatusSuccess(run.Status) {
		return []string{head}
	}
	highlights := releaseHighlights(run.NotesMD)
	if len(highlights) == 0 {
		return []string{head}
	}
	budget := groupMessageLimit - len([]rune(head)) - len([]rune(releaseHighlightHeading)) - 2
	shown := make([]string, 0, len(highlights))
	used := 0
	rest := []string{}
	for i, item := range highlights {
		line := "- " + item
		if used+len([]rune(line))+1 > budget {
			rest = highlights[i:]
			break
		}
		shown = append(shown, line)
		used += len([]rune(line)) + 1
	}
	if len(shown) == 0 {
		rest = highlights
		shown = nil
	}
	parts := []string{head}
	if len(shown) > 0 {
		parts[0] = head + "\n" + releaseHighlightHeading + "\n" + strings.Join(shown, "\n")
	}
	if len(rest) > 0 {
		var more strings.Builder
		more.WriteString(releaseHighlightMorePrefix)
		for _, item := range rest {
			more.WriteString("\n- ")
			more.WriteString(item)
		}
		// 极端情况下要点仍然超长，按群消息上限继续拆，避免被 sendChat 截断。
		for _, chunk := range splitMessageRunes(more.String(), groupMessageLimit) {
			parts = append(parts, chunk)
		}
	}
	return parts
}

// splitMessageRunes 按 rune 数把长文本切成不超过 limit 的若干段。
func splitMessageRunes(text string, limit int) []string {
	r := []rune(strings.TrimSpace(text))
	if limit <= 0 || len(r) <= limit {
		return []string{string(r)}
	}
	var out []string
	for len(r) > 0 {
		n := limit
		if n > len(r) {
			n = len(r)
		} else if idx := strings.LastIndex(string(r[:n]), "\n"); idx > 0 {
			n = len([]rune(string(r[:n])[:idx]))
		}
		if n <= 0 {
			n = limit
		}
		out = append(out, strings.TrimSpace(string(r[:n])))
		r = r[n:]
	}
	return out
}

// releaseStatusSuccess 表示发版已经成功收口（发布完成或仅构建完成）。
func releaseStatusSuccess(status string) bool {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case string(releasev2.RunPublished), string(releasev2.RunBuilt):
		return true
	default:
		return false
	}
}

const (
	releaseHighlightHeading    = "主要功能点变化："
	releaseHighlightMorePrefix = "主要功能点变化（续）："
	releaseHighlightMaxItems   = 5
	releaseHighlightMaxRunes   = 72
)

// releaseHighlights 从发布说明里提取“主要功能点变化”。优先取发布 Agent 写入的
// “主要功能点变化 / 更新亮点 / 主要变化”章节；没有时回退到自动更新日志里的
// “新功能”分组，保证用户至少能看到这一版最重要的新能力。
func releaseHighlights(notes string) []string {
	notes = strings.TrimSpace(notes)
	if notes == "" {
		return nil
	}
	preferred := extractMarkdownBullets(notes, func(title string) bool {
		lower := strings.ToLower(strings.TrimSpace(title))
		for _, key := range []string{"主要功能", "功能点", "更新亮点", "主要变化", "主要更新", "版本亮点", "亮点", "highlights", "what's new"} {
			if strings.Contains(lower, key) {
				return true
			}
		}
		return false
	})
	if len(preferred) > 0 {
		return preferred
	}
	return extractMarkdownBullets(notes, func(title string) bool {
		lower := strings.ToLower(strings.TrimSpace(title))
		return strings.Contains(lower, "新功能") || strings.Contains(lower, "新增")
	})
}

type markdownSection struct {
	title string
	lines []string
}

// extractMarkdownBullets 按二级/三级标题切分 Markdown，返回匹配标题下的列表项。
// 忽略代码块内容；超过上限的条目会被截断，避免挤占群消息长度。
func extractMarkdownBullets(markdown string, match func(title string) bool) []string {
	var sections []markdownSection
	var current *markdownSection
	inFence := false
	for _, raw := range strings.Split(strings.ReplaceAll(markdown, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if strings.HasPrefix(line, "```") {
			inFence = !inFence
			continue
		}
		if inFence {
			continue
		}
		if isMarkdownHeading(line) {
			title := strings.TrimSpace(strings.TrimLeft(line, "#"))
			sections = append(sections, markdownSection{title: title})
			current = &sections[len(sections)-1]
			continue
		}
		if current != nil {
			current.lines = append(current.lines, line)
		}
	}
	var out []string
	seen := map[string]bool{}
	for _, sec := range sections {
		if !match(sec.title) {
			continue
		}
		for _, line := range sec.lines {
			item := cleanMarkdownBullet(line)
			if item == "" {
				continue
			}
			key := strings.ToLower(item)
			if seen[key] {
				continue
			}
			seen[key] = true
			out = append(out, item)
			if len(out) >= releaseHighlightMaxItems {
				return out
			}
		}
	}
	return out
}

// isMarkdownHeading 只把「# 标题」「## 标题」这类行当标题，避免把正文里的
// “#3400” 或 “#hashtag” 误判成章节。
func isMarkdownHeading(line string) bool {
	if !strings.HasPrefix(line, "#") {
		return false
	}
	rest := strings.TrimLeft(line, "#")
	if rest == "" {
		return true
	}
	return strings.HasPrefix(rest, " ") || strings.HasPrefix(rest, "\t")
}

func cleanMarkdownBullet(line string) string {
	line = strings.TrimSpace(line)
	if line == "" {
		return ""
	}
	switch {
	case strings.HasPrefix(line, "- "), strings.HasPrefix(line, "* "), strings.HasPrefix(line, "+ "):
		line = strings.TrimSpace(line[2:])
	default:
		if numbered, ok := trimOrderedListMarker(line); ok {
			line = numbered
		} else {
			return ""
		}
	}
	line = strings.ReplaceAll(line, "**", "")
	line = strings.ReplaceAll(line, "__", "")
	line = strings.ReplaceAll(line, "`", "")
	// 去掉提交/PR 引用，群里不需要看编号。
	if idx := strings.LastIndex(line, " (#"); idx > 0 && strings.HasSuffix(line, ")") {
		line = strings.TrimSpace(line[:idx])
	}
	line = strings.Join(strings.Fields(line), " ")
	if line == "" {
		return ""
	}
	r := []rune(line)
	if len(r) > releaseHighlightMaxRunes {
		line = string(r[:releaseHighlightMaxRunes-1]) + "…"
	}
	return line
}

// trimOrderedListMarker 支持 “1. xxx”“2) xxx” 这类编号列表，Agent 偶尔会
// 用编号而不是短横线。
func trimOrderedListMarker(line string) (string, bool) {
	r := []rune(line)
	i := 0
	for i < len(r) && r[i] >= '0' && r[i] <= '9' {
		i++
	}
	if i == 0 || i+1 >= len(r) {
		return "", false
	}
	if r[i] != '.' && r[i] != ')' && r[i] != '、' {
		return "", false
	}
	rest := strings.TrimSpace(string(r[i+1:]))
	if rest == "" {
		return "", false
	}
	return rest, true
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
