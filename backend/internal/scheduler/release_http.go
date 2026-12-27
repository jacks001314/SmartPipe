package scheduler

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// ReleaseAPIError 保留 admin-api 返回的 HTTP 状态和可读错误，供命令回复区分
// 版本冲突、发版阻断和网络不可达。
type ReleaseAPIError struct {
	Status  int
	Code    string
	Message string
}

func (e *ReleaseAPIError) Error() string {
	if e == nil {
		return ""
	}
	if strings.TrimSpace(e.Message) != "" {
		return e.Message
	}
	return fmt.Sprintf("admin-api HTTP %d", e.Status)
}

// HTTPReleaseClient 通过 admin-api 的发版 v2 接口创建与查询运行。
// 调度器只使用内部管理员令牌，GitHub/发布凭据仍留在 admin-api。
type HTTPReleaseClient struct {
	BaseURL string
	Token   string
	Client  *http.Client
}

// NewHTTPReleaseClient 构造发版 v2 客户端。
func NewHTTPReleaseClient(baseURL, token string) *HTTPReleaseClient {
	return &HTTPReleaseClient{
		BaseURL: strings.TrimRight(strings.TrimSpace(baseURL), "/"),
		Token:   strings.TrimSpace(token),
		Client:  &http.Client{Timeout: 15 * time.Minute},
	}
}

type releaseAPIEnvelope struct {
	Data  json.RawMessage `json:"data"`
	Error *struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

func (c *HTTPReleaseClient) do(ctx context.Context, method, path string, payload any, out any, headers ...map[string]string) error {
	var body io.Reader
	if payload != nil {
		raw, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		body = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.BaseURL+path, body)
	if err != nil {
		return err
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.Token != "" {
		req.Header.Set("Authorization", "Bearer "+c.Token)
	}
	for _, group := range headers {
		for k, v := range group {
			if strings.TrimSpace(v) != "" {
				req.Header.Set(k, v)
			}
		}
	}
	client := c.Client
	if client == nil {
		client = http.DefaultClient
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	var env releaseAPIEnvelope
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &env)
	}
	if resp.StatusCode >= 300 {
		msg := strings.TrimSpace(string(raw))
		code := ""
		if env.Error != nil {
			code = strings.TrimSpace(env.Error.Code)
			if strings.TrimSpace(env.Error.Message) != "" {
				msg = env.Error.Message
			}
		}
		return &ReleaseAPIError{Status: resp.StatusCode, Code: code, Message: msg}
	}
	if out != nil {
		if len(env.Data) == 0 || string(env.Data) == "null" {
			return fmt.Errorf("scheduler: admin-api %s %s 返回空数据", method, path)
		}
		if err := json.Unmarshal(env.Data, out); err != nil {
			return fmt.Errorf("scheduler: 解析 admin-api %s %s 响应失败: %w", method, path, err)
		}
	}
	return nil
}

// CreateRun 调用 POST /admin/releases/v2/runs，创建 publish 模式运行。
// 版本、tag、commit、构建机、升级服务器均由服务端从项目配置派生。
func (c *HTTPReleaseClient) CreateRun(ctx context.Context, projectID, version, idempotencyKey, requestedBy string) (*ReleaseRun, error) {
	var out struct {
		ID           string `json:"id"`
		PlanID       string `json:"plan_id"`
		ProjectID    string `json:"project_id"`
		Repo         string `json:"repo"`
		Status       string `json:"status"`
		Version      string `json:"version"`
		Tag          string `json:"tag"`
		NotesMD      string `json:"notes_md"`
		ErrorCode    string `json:"error_code"`
		ErrorMessage string `json:"error_message"`
	}
	payload := map[string]any{
		"project_id":              strings.TrimSpace(projectID),
		"version":                 strings.TrimSpace(version),
		"mode":                    "publish",
		"trigger":                 "lanxin",
		"requested_by":            strings.TrimSpace(requestedBy),
		"skip_if_version_running": true,
	}
	headers := map[string]string{"Idempotency-Key": strings.TrimSpace(idempotencyKey)}
	err := c.do(ctx, http.MethodPost, "/admin/releases/v2/runs", payload, &out, headers)
	if err != nil {
		return nil, err
	}
	return &ReleaseRun{
		ID: out.ID, PlanID: out.PlanID, ProjectID: out.ProjectID, Repo: out.Repo,
		Status: out.Status, Version: out.Version, Tag: out.Tag, NotesMD: out.NotesMD,
		ErrorCode: out.ErrorCode, ErrorMessage: out.ErrorMessage,
	}, nil
}

// GetRun 调用 GET /admin/releases/v2/runs/{id}，只取调度器需要的运行摘要。
func (c *HTTPReleaseClient) GetRun(ctx context.Context, runID string) (*ReleaseRun, error) {
	var out struct {
		Run *ReleaseRun `json:"run"`
	}
	path := "/admin/releases/v2/runs/" + url.PathEscape(strings.TrimSpace(runID))
	if err := c.do(ctx, http.MethodGet, path, nil, &out); err != nil {
		return nil, err
	}
	if out.Run == nil {
		return nil, fmt.Errorf("scheduler: admin-api 返回的发版运行为空")
	}
	return out.Run, nil
}
