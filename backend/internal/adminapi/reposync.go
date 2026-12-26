package adminapi

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/kataras/iris/v12"
)

// registerRepoSync 挂载「开跑前同步本地仓库」接口。
//
// 调度器不持有 GitHub 凭据，只能从 admin-api 维护的本地 clone 更新自己的
// mirror。本地 clone 的 origin 是 https 地址，没人带凭据去拉，所以基分支会
// 一直停在克隆那天。调度器每次准备 worktree 之前调用这里，让 admin-api 用
// 凭据把 clone 拉到远端最新，worktree 就总是基于当前 main。
func (a *API) registerRepoSync(party iris.Party) {
	party.Post("/repos/sync", a.syncProjectRepo)
}

type repoSyncResult struct {
	Path        string `json:"path"`
	Branch      string `json:"branch"`
	Head        string `json:"head"`
	Updated     bool   `json:"updated"`
	FetchedAt   string `json:"fetched_at"`
	Fresh       bool   `json:"fresh"`
	Note        string `json:"note,omitempty"`
	Total       int    `json:"total,omitempty"`
	Recent      int    `json:"recent,omitempty"`
	Merges      int    `json:"merges,omitempty"`
	NoMerges    int    `json:"no_merges,omitempty"`
	FirstParent int    `json:"first_parent,omitempty"`
}

func (a *API) syncProjectRepo(c iris.Context) {
	var in struct {
		ProjectID string `json:"project_id"`
	}
	if err := decodeBody(c, &in); err != nil {
		a.badRequest(c, "请求体不是合法 JSON")
		return
	}
	in.ProjectID = strings.TrimSpace(in.ProjectID)
	if in.ProjectID == "" {
		a.badRequest(c, "project_id 必填")
		return
	}
	ctx := c.Request().Context()
	project, err := a.store.GetProject(ctx, in.ProjectID)
	if err != nil {
		a.fail(c, err)
		return
	}
	dir := strings.TrimSpace(project.LocalRepoPath)
	if dir == "" {
		c.StatusCode(http.StatusConflict)
		_ = c.JSON(envelope{Err: &apiError{Code: "repo_not_cloned", Message: "项目还没有本地 clone，先在仓库页完成克隆"}})
		return
	}
	remote := strings.TrimSpace(project.GitHubRepoURL)
	if remote == "" {
		c.StatusCode(http.StatusConflict)
		_ = c.JSON(envelope{Err: &apiError{Code: "repo_not_configured", Message: "项目未配置 GitHub 仓库"}})
		return
	}
	token, terr := gitToken(ctx, a.store, &project.ID, remote)
	if terr != nil {
		c.StatusCode(http.StatusServiceUnavailable)
		_ = c.JSON(envelope{Err: &apiError{Code: "git_credential_unavailable", Message: terr.Error()}})
		return
	}
	branch := strings.TrimSpace(project.GitHubDefaultBranch)
	if branch == "" {
		branch = "main"
	}
	res, err := syncLocalClone(ctx, dir, remote, token, branch)
	if err != nil {
		a.audit(ctx, c, "repo.sync", "project", project.ID, &project.ID, "error", map[string]any{"error": err.Error()})
		c.StatusCode(http.StatusBadGateway)
		_ = c.JSON(envelope{Err: &apiError{Code: "repo_sync_failed", Message: err.Error()}})
		return
	}
	res.Path = dir
	res.FetchedAt = time.Now().Format(time.RFC3339)
	// Note 非空表示远端引用已经更新，但当前工作区为了保留本地改动没有前进。
	// 对聊天来说它仍不是“与远端 HEAD 一致”的快照，必须标成非 fresh。
	res.Fresh = strings.TrimSpace(res.Note) == ""
	fillRepoCommitStats(ctx, dir, branch, res)
	a.audit(ctx, c, "repo.sync", "project", project.ID, &project.ID, "ok",
		map[string]any{"head": res.Head, "branch": res.Branch, "updated": res.Updated,
			"recent": res.Recent, "merges": res.Merges, "no_merges": res.NoMerges})
	_ = c.JSON(envelope{Data: res})
}

// syncLocalClone 用凭据把本地 clone 拉到远端最新：只更新远端跟踪分支，
// 再把当前分支快进到远端；不碰本地未提交改动之外的东西。
func syncLocalClone(ctx context.Context, dir, remote, token, branch string) (*repoSyncResult, error) {
	if st, err := os.Stat(filepath.Join(dir, ".git")); err != nil || !st.IsDir() {
		return nil, fmt.Errorf("本地仓库 %s 不存在或不是 git 目录", dir)
	}
	before, err := gitLine(ctx, dir, "rev-parse", "HEAD")
	if err != nil {
		return nil, err
	}
	res := &repoSyncResult{Branch: branch}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	if _, err := runGitWithToken(ctx, dir, token,
		"fetch", "--no-prune", remote,
		"+refs/heads/*:refs/remotes/origin/*",
		"+refs/tags/*:refs/tags/*"); err != nil {
		return nil, fmt.Errorf("fetch %s: %w", remote, unwrapGitOutput(err))
	}
	target := "refs/remotes/origin/" + branch
	head, err := gitLine(ctx, dir, "rev-parse", "--verify", target)
	if err != nil {
		return nil, fmt.Errorf("远端没有分支 %s：%w", branch, unwrapGitOutput(err))
	}
	// 只有当前分支能快进时才移动它，避免把别人手改过的 clone 覆盖掉。
	res.Head = head
	if _, err := gitLine(ctx, dir, "merge-base", "--is-ancestor", before, head); err != nil {
		res.Note = "本地分支不是远端的祖先，保持原样未快进"
		return res, nil
	}
	// 规范 clone 可能同时被人打开查看或临时修改。快进前先确认工作区能被
	// 安全更新：merge --ff-only 会保留未冲突的本地改动，只在快进会覆盖它们时
	// 失败。失败时保留工作区并只更新 origin/<branch>，不能 reset --hard。
	if _, err := gitLine(ctx, dir, "merge", "--ff-only", head); err != nil {
		res.Note = "本地 clone 有改动或分叉，仅更新远端引用，未移动工作区"
		return res, nil
	}
	res.Updated = before != head
	return res, nil
}

// fillRepoCommitStats 给群聊和仓库状态页一份服务端计算的提交口径。
// 默认统计最近 48 小时，分开总数、合并提交和非合并提交，避免模型把
// 并行分支合并出来的历史总量误当成独立改动数。
func fillRepoCommitStats(ctx context.Context, dir, branch string, res *repoSyncResult) {
	if res == nil || dir == "" {
		return
	}
	ref := strings.TrimSpace(res.Head)
	if ref == "" {
		ref = "refs/remotes/origin/" + branch
	}
	sctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	since := "--since=" + time.Now().Add(-48*time.Hour).Format(time.RFC3339)
	count := func(extra ...string) int {
		args := append([]string{"rev-list", "--count", since}, extra...)
		args = append(args, ref)
		out, err := gitLine(sctx, dir, args...)
		if err != nil {
			return 0
		}
		n, _ := strconv.Atoi(strings.TrimSpace(out))
		return n
	}
	res.Recent = count()
	res.Merges = count("--merges")
	res.NoMerges = count("--no-merges")
	res.FirstParent = count("--first-parent")
	all, err := gitLine(sctx, dir, "rev-list", "--count", ref)
	if err == nil {
		res.Total, _ = strconv.Atoi(strings.TrimSpace(all))
	}
}

func gitLine(ctx context.Context, dir string, args ...string) (string, error) {
	full := append([]string{"-C", dir}, args...)
	out, err := exec.CommandContext(ctx, "git", full...).CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("git %s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return strings.TrimSpace(string(out)), nil
}

// runGitWithToken 用 askpass 把 token 交给 git，token 不出现在命令行里。
func runGitWithToken(ctx context.Context, dir, token string, args ...string) (string, error) {
	full := append([]string{"-C", dir}, args...)
	cmd := exec.CommandContext(ctx, "git", full...)
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
	if token != "" {
		script, err := writeAskpass()
		if err != nil {
			return "", err
		}
		defer os.RemoveAll(filepath.Dir(script))
		cmd.Env = append(cmd.Env, "GIT_ASKPASS="+script, "GIT_USERNAME=x-access-token", "SMARTPIPE_GIT_TOKEN="+token)
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return string(out), fmt.Errorf("%w: %s", err, strings.TrimSpace(string(out)))
	}
	return strings.TrimSpace(string(out)), nil
}

// unwrapGitOutput 让错误信息只保留 git 的原话，便于直接回给调用方。
func unwrapGitOutput(err error) error {
	if err == nil {
		return nil
	}
	msg := err.Error()
	if i := strings.LastIndex(msg, ": "); i >= 0 && i+2 < len(msg) {
		return fmt.Errorf("%s", msg[i+2:])
	}
	return err
}
