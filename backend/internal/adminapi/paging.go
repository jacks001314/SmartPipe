package adminapi

import (
	"strconv"

	"github.com/kataras/iris/v12"
)

// queryPaging 解析控制台列表的 limit/offset；超上限的 limit 夹到 maxLimit。
func queryPaging(c iris.Context, defLimit, maxLimit int) (limit, offset int) {
	limit = defLimit
	if v := c.URLParam("limit"); v != "" {
		if parsed, err := strconv.Atoi(v); err == nil && parsed > 0 {
			limit = parsed
		}
	}
	if limit > maxLimit {
		limit = maxLimit
	}
	if v := c.URLParam("offset"); v != "" {
		if parsed, err := strconv.Atoi(v); err == nil && parsed > 0 {
			offset = parsed
		}
	}
	return limit, offset
}

// wantsPaged 表示调用方要 {items,total} 形态；不带参数时保持旧的数组响应。
func wantsPaged(c iris.Context) bool {
	return c.URLParam("paged") == "1" || c.URLParam("paged") == "true"
}
