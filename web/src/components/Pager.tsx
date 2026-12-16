import { useCallback, useMemo, useState } from "react";

export type PagerProps = {
  page: number;
  pages: number;
  total: number;
  size: number;
  sizes: number[];
  label: string;
  onPage: (page: number) => void;
  onSize: (size: number) => void;
};

/** 分页条：列表页共用，保证长表格不会把整页撑开。 */
export function Pager({ page, pages, total, size, sizes, label, onPage, onSize }: PagerProps) {
  return <div className="pager">
    <span className="muted">{label}共 {total} 条 · 第 {page} / {pages} 页</span>
    <div className="row-actions">
      <select aria-label="每页条数" value={size} onChange={e => onSize(Number(e.target.value))}>
        {sizes.map(value => <option key={value} value={value}>每页 {value}</option>)}
      </select>
      <button className="btn small" disabled={page <= 1} onClick={() => onPage(1)}>首页</button>
      <button className="btn small" disabled={page <= 1} onClick={() => onPage(page - 1)}>上一页</button>
      <button className="btn small" disabled={page >= pages} onClick={() => onPage(page + 1)}>下一页</button>
      <button className="btn small" disabled={page >= pages} onClick={() => onPage(pages)}>末页</button>
    </div>
  </div>;
}

/** 客户端分页状态：数据变短时自动夹到最后一页，切每页条数回到第一页。 */
export function usePaging<T>(items: T[], initialSize = 10) {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(initialSize);
  const pages = Math.max(1, Math.ceil(items.length / pageSize));
  const current = Math.min(page, pages);
  const paged = useMemo(
    () => items.slice((current - 1) * pageSize, current * pageSize),
    [items, current, pageSize],
  );
  const reset = useCallback(() => setPage(1), []);
  const goTo = useCallback((next: number) => setPage(next), []);
  const changeSize = useCallback((size: number) => { setPageSize(size); setPage(1); }, []);
  return {
    paged,
    reset,
    pager: {
      page: current,
      pages,
      total: items.length,
      size: pageSize,
      onPage: goTo,
      onSize: changeSize,
    },
  };
}
