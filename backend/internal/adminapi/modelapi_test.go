package adminapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/kataras/iris/v12"
)

func TestSetProviderModelEnabledRouteAcceptsEncodedModelIDs(t *testing.T) {
	// Iris 会在匹配后续路由前解码 %2F，含斜杠的模型 ID 不能放在中间路径参数里。
	// 新接口从 JSON 读取 model_id，因此无论模型 ID 是否带 / 都能命中同一条路由。
	app := iris.New()
	party := app.Party("/admin")
	party.Post("/model-providers/{id}/models/enabled", func(c iris.Context) {
		var in struct {
			ModelID string `json:"model_id"`
			Enabled bool   `json:"enabled"`
		}
		if err := decodeBody(c, &in); err != nil {
			t.Fatalf("decode body: %v", err)
		}
		if c.Params().Get("id") != "prov1" || in.ModelID != "qinhua/deepseek-v4.1-flash-1214" || !in.Enabled {
			t.Fatalf("unexpected route params/body: id=%q model_id=%q enabled=%v", c.Params().Get("id"), in.ModelID, in.Enabled)
		}
		_ = c.JSON(envelope{Data: map[string]any{"model_id": in.ModelID, "enabled": in.Enabled}})
	})
	if err := app.Build(); err != nil {
		t.Fatalf("build iris: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/admin/model-providers/prov1/models/enabled",
		strings.NewReader(`{"model_id":"qinhua/deepseek-v4.1-flash-1214","enabled":true}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	app.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", rec.Code, rec.Body.String())
	}
}

func TestProbeModelSuccess(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if r.Header.Get("Authorization") != "Bearer sk-test" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"OK"}}]}`))
	}))
	defer srv.Close()

	ok, message, _ := probeModel(context.Background(), srv.URL+"/v1", "sk-test", "deepseek-v4-flash")
	if !ok {
		t.Fatalf("expected ok, got %q", message)
	}
	if !strings.Contains(message, "OK") {
		t.Fatalf("unexpected message %q", message)
	}
}

func TestProbeModelSurfacesUpstreamError(t *testing.T) {
	secret := "sk-abc-secret"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"error":"Model is blocked","key":"` + secret + `"}`))
	}))
	defer srv.Close()

	ok, message, _ := probeModel(context.Background(), srv.URL, secret, "bad-model")
	if ok {
		t.Fatal("expected failure")
	}
	if strings.Contains(message, secret) {
		t.Fatal("message leaked the key")
	}
	if !strings.Contains(message, "Model is blocked") {
		t.Fatalf("upstream error missing: %q", message)
	}
}

func TestSetProviderModelEnabledAcceptsSlashInModelID(t *testing.T) {
	app, st := newTestAPI(t, "")
	cleanup := func() {
		_, _ = st.DB().Exec(`DELETE FROM model_profiles`)
		_, _ = st.DB().Exec(`DELETE FROM provider_models`)
		_, _ = st.DB().Exec(`DELETE FROM model_providers`)
	}
	cleanup()
	t.Cleanup(cleanup)

	const modelID = "qinhua/deepseek-v4.1-flash-1214"
	rec, body := do(t, app, http.MethodPost, "/admin/model-providers", "", map[string]any{
		"name": "slash-model-provider", "base_url": "https://example.invalid/v1",
		"wire_api": "responses", "models": []string{modelID},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create provider status = %d: %s", rec.Code, rec.Body.String())
	}
	providerID := body["data"].(map[string]any)["id"].(string)
	providerPath := "/admin/model-providers/" + providerID

	for _, enabled := range []bool{false, true} {
		rec, body = do(t, app, http.MethodPost, providerPath+"/models/enabled", "", map[string]any{
			"model_id": modelID, "enabled": enabled,
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("set enabled=%v status = %d: %s", enabled, rec.Code, rec.Body.String())
		}
		model := body["data"].(map[string]any)
		if model["model_id"] != modelID || model["enabled"] != enabled {
			t.Fatalf("set enabled=%v returned %#v", enabled, model)
		}
	}

	rec, body = do(t, app, http.MethodGet, providerPath, "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("get provider status = %d: %s", rec.Code, rec.Body.String())
	}
	models := body["data"].(map[string]any)["models"].([]any)
	if len(models) != 1 || models[0].(map[string]any)["model_id"] != modelID || models[0].(map[string]any)["enabled"] != true {
		t.Fatalf("unexpected provider models: %#v", models)
	}

	rec, body = do(t, app, http.MethodGet, "/admin/model-profiles", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("list profiles status = %d: %s", rec.Code, rec.Body.String())
	}
	profiles := body["data"].([]any)
	if len(profiles) != 1 || profiles[0].(map[string]any)["model"] != modelID || profiles[0].(map[string]any)["enabled"] != true {
		t.Fatalf("unexpected profiles: %#v", profiles)
	}

	rec, _ = do(t, app, http.MethodPost, providerPath+"/models/enabled", "", map[string]any{"enabled": true})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("empty model_id status = %d: %s", rec.Code, rec.Body.String())
	}
	rec, _ = do(t, app, http.MethodDelete, providerPath+"/models", "", map[string]any{"model_id": ""})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("empty delete model_id status = %d: %s", rec.Code, rec.Body.String())
	}

	rec, _ = do(t, app, http.MethodDelete, providerPath+"/models", "", map[string]any{"model_id": modelID})
	if rec.Code != http.StatusNoContent {
		t.Fatalf("delete slash model status = %d: %s", rec.Code, rec.Body.String())
	}
	rec, body = do(t, app, http.MethodGet, "/admin/model-profiles", "", nil)
	if rec.Code != http.StatusOK || len(body["data"].([]any)) != 0 {
		t.Fatalf("profiles after delete: %s", rec.Body.String())
	}

	// Keep the legacy routes working for clients that do not send a model path parameter.
	rec, _ = do(t, app, http.MethodPost, providerPath+"/models", "", map[string]any{"model_id": "plain-model", "enabled": true})
	if rec.Code != http.StatusCreated {
		t.Fatalf("add plain model status = %d: %s", rec.Code, rec.Body.String())
	}
	rec, body = do(t, app, http.MethodPost, providerPath+"/models/plain-model/enabled", "", map[string]any{"enabled": false})
	if rec.Code != http.StatusOK || body["data"].(map[string]any)["enabled"] != false {
		t.Fatalf("legacy toggle status = %d: %s", rec.Code, rec.Body.String())
	}
	rec, _ = do(t, app, http.MethodDelete, providerPath+"/models/plain-model", "", nil)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("legacy delete status = %d: %s", rec.Code, rec.Body.String())
	}
}
