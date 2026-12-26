package main

import (
	"testing"

	"smartpipe/backend/internal/store"
)

func TestToProjectFallsBackToModelDefaults(t *testing.T) {
	defaults := modelDefaults{ProviderID: "mpr-default", Model: "vendor/default-model", Effort: "high"}

	// 项目未绑定供应商：应回退到配置台默认模型，不能再带着空供应商启动 Codex。
	p := toProject(&store.Project{ID: "prj-a", Name: "A"}, nil, defaults)
	if p.ProviderID != "mpr-default" || p.Model != "vendor/default-model" || p.Effort != "high" {
		t.Fatalf("project without provider should inherit defaults, got %+v", p)
	}

	// 项目显式绑定了供应商：优先用项目自己的选择。
	p = toProject(&store.Project{ID: "prj-b", Name: "B", CodexModelProvider: "mpr-proj", CodexModel: "proj/model"}, nil, defaults)
	if p.ProviderID != "mpr-proj" || p.Model != "proj/model" {
		t.Fatalf("explicit provider must win, got %+v", p)
	}
	if p.Effort != "high" {
		t.Fatalf("empty effort should fall back to default, got %q", p.Effort)
	}

	// 项目绑定了默认供应商但没选模型：用默认模型补位。
	p = toProject(&store.Project{ID: "prj-c", Name: "C", CodexModelProvider: "mpr-default"}, nil, defaults)
	if p.Model != "vendor/default-model" {
		t.Fatalf("same provider should inherit default model, got %+v", p)
	}
}
