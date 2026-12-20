/**
 * 设置 → 模型：左侧在册模型列表（开放开关），右侧选中模型的规格与渠道偏好。
 *
 * 数据全部来自现有 state / usage 快照；开放与偏好都经 api.commands 立即生效。
 * 窄屏切成「列表 → 详情」的钻取，避免把两栏硬塞进 320px 的内容列。
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Image as ImageIcon, Lock, Search, Type } from "lucide-react";
import { useMemo, useState, type ReactElement } from "react";

import { api } from "../lib/api";
import { errorText, formatTokens } from "../lib/log-format";
import { useNarrow } from "../lib/use-narrow";
import type { UiSnapshot } from "../lib/types";
import { Switch } from "./Switch";
import { useToast } from "./Toast";

type RegistryRow = NonNullable<UiSnapshot["model_registry"]>[number];
type Filter = "all" | "exposed" | "unexposed";

const FILTER_LABEL: Record<Filter, string> = {
  all: "全部",
  exposed: "已开放",
  unexposed: "未开放",
};

/** 模型输入模态图标（与账号池原「模型清单」同款图标语义）。 */
function ModalityIcons({ modalities }: { modalities: readonly string[] }): ReactElement {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-ink-faint">
      <Type className="h-3.5 w-3.5" aria-label="文本输入" />
      {modalities.includes("image") && (
        <>
          <span aria-hidden="true">+</span>
          <ImageIcon className="h-3.5 w-3.5" aria-label="图片输入" />
        </>
      )}
    </span>
  );
}

/**
 * 详情里的一张规格卡（上下文 / 最大输出 / 平均速度）。
 *
 * 弹窗宽度对所有分区恒定（48rem），模型页的两栏因此按这个宽度排布：卡片收小一档，
 * 三格并排仍能容纳「12.8 万」这类最长取值。
 */
function StatTile({ label, value }: { label: string; value: string }): ReactElement {
  return (
    <div className="min-w-0 flex-1 rounded-lg border border-line bg-canvas/25 px-2.5 pb-1.5 pt-1.5">
      <div className="truncate text-[10px] text-ink-faint">{label}</div>
      <div className="mt-0.5 truncate font-mono text-[13px] font-semibold tabular-nums text-ink">{value}</div>
    </div>
  );
}

export function SettingsModels({ snapshot }: { snapshot: UiSnapshot | undefined }): ReactElement {
  const qc = useQueryClient();
  const toast = useToast();
  const narrow = useNarrow(1023);
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [mobileDetail, setMobileDetail] = useState(false);
  const [busyModel, setBusyModel] = useState<string | null>(null);
  const [busyPref, setBusyPref] = useState<string | null>(null);

  const usage = useQuery({
    queryKey: ["usage", "7d"],
    queryFn: () => api.usage("7d"),
    staleTime: 60_000,
    refetchInterval: 60_000,
    placeholderData: (prev) => prev,
  });

  const rows = snapshot?.model_registry ?? [];

  /** TPS 取各渠道近期均值的简单平均，与原「模型清单」同一口径。 */
  const tpsByModel = useMemo(() => {
    const acc = new Map<string, { sum: number; count: number }>();
    for (const row of usage.data?.models ?? []) {
      if (row.avgTps === null) continue;
      const cur = acc.get(row.model) ?? { sum: 0, count: 0 };
      cur.sum += row.avgTps;
      cur.count += 1;
      acc.set(row.model, cur);
    }
    return new Map([...acc].map(([model, v]) => [model, v.sum / v.count]));
  }, [usage.data]);

  const prefsByModel = useMemo(
    () => new Map((snapshot?.model_prefs ?? []).map((p) => [p.model, p])),
    [snapshot?.model_prefs],
  );

  const exposedCount = rows.filter((r) => r.exposed).length;
  const unexposedCount = rows.length - exposedCount;
  const counts: Record<Filter, number> = {
    all: rows.length,
    exposed: exposedCount,
    unexposed: unexposedCount,
  };

  const q = search.trim().toLowerCase();
  const visible = rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => filter === "all" || (filter === "exposed" ? row.exposed : !row.exposed))
    .filter(({ row }) => q === "" || row.model.toLowerCase().includes(q))
    .sort((a, b) => Number(b.row.exposed) - Number(a.row.exposed) || a.index - b.index)
    .map(({ row }) => row);
  const visibleExposed = visible.filter((r) => r.exposed);
  const visibleUnexposed = visible.filter((r) => !r.exposed);

  const selectedRow =
    rows.find((r) => r.model === selected) ??
    rows.find((r) => r.exposed) ??
    rows[0] ??
    null;
  const selectedPref = selectedRow ? prefsByModel.get(selectedRow.model) : undefined;

  const pickModel = (model: string): void => {
    setSelected(model);
    if (narrow) setMobileDetail(true);
  };

  const toggleModel = async (model: string, exposed: boolean): Promise<void> => {
    if (busyModel !== null) return;
    setBusyModel(model);
    try {
      const res = await api.commands.setModelExposed(model, exposed);
      if (!res.ok) {
        toast.error(res.error ?? "模型开关保存失败");
        return;
      }
      void qc.invalidateQueries({ queryKey: ["state"] });
      void qc.invalidateQueries({ queryKey: ["accounts"] });
      void qc.invalidateQueries({ queryKey: ["billing"] });
      void qc.invalidateQueries({ queryKey: ["usage"] });
    } catch (err) {
      toast.error(`模型开关保存失败：${errorText(err)}`);
    } finally {
      setBusyModel(null);
    }
  };

  const setModelPref = async (model: string, cid: string): Promise<void> => {
    if (busyPref !== null) return;
    setBusyPref(model);
    try {
      const res = await api.commands.setModelChannel(model, cid);
      if (!res.ok) {
        toast.error(res.error ?? "渠道偏好保存失败");
        return;
      }
      void qc.invalidateQueries({ queryKey: ["state"] });
      void qc.invalidateQueries({ queryKey: ["accounts"] });
      void qc.invalidateQueries({ queryKey: ["billing"] });
    } catch (err) {
      toast.error(`渠道偏好保存失败：${errorText(err)}`);
    } finally {
      setBusyPref(null);
    }
  };

  const renderItem = (row: RegistryRow): ReactElement => {
    const active = selectedRow?.model === row.model;
    return (
      <div
        key={row.model}
        className={`mb-px flex items-center gap-2 rounded-lg border px-2 py-1.5 ${
          active ? "border-brand/40 bg-brand/12" : "border-transparent"
        }`}
      >
        <button
          type="button"
          onClick={() => pickModel(row.model)}
          aria-current={active ? "true" : undefined}
          aria-label={`查看模型 ${row.model}`}
          className="min-w-0 flex-1 text-left"
        >
          <div
            className={`truncate font-mono text-xs font-semibold ${row.exposed ? "text-ink" : "text-ink-soft"}`}
          >
            {row.model}
          </div>
          <div className="mt-0.5 truncate text-[10.5px] text-ink-faint">
            {row.channels.length} 家渠道 · 上下文 {formatTokens(row.contextWindow)}
          </div>
        </button>
        <Switch
          checked={row.exposed}
          disabled={busyModel !== null}
          onChange={() => void toggleModel(row.model, !row.exposed)}
          label={`模型 ${row.model}，${row.exposed ? "已开放" : "未开放"}`}
        />
      </div>
    );
  };

  const group = (label: string, items: RegistryRow[]): ReactElement | null =>
    items.length === 0 ? null : (
      <div>
        <div className="flex items-center gap-1.5 px-1 pb-1 pt-2 text-[10.5px] text-ink-faint first:pt-0">
          <span>{label}</span>
          <span className="tabular-nums">{items.length}</span>
          <span className="h-px flex-1 bg-line" aria-hidden="true" />
        </div>
        {items.map(renderItem)}
      </div>
    );

  const showList = !narrow || !mobileDetail;
  const showDetail = !narrow || mobileDetail;

  const detailBody = selectedRow ? (
    <>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <span className="font-mono text-[15px] font-semibold leading-tight text-ink">{selectedRow.model}</span>
        <ModalityIcons modalities={selectedRow.inputModalities ?? ["text"]} />
        {selectedRow.exposed ? (
          <span className="ml-auto inline-flex items-center gap-1.5 whitespace-nowrap rounded-md bg-free/10 px-2 py-1 text-[11px] text-free">
            <span className="h-1.5 w-1.5 rounded-full bg-free" aria-hidden="true" />
            已开放 · 可请求
          </span>
        ) : (
          <span className="ml-auto inline-flex items-center gap-1.5 whitespace-nowrap rounded-md bg-overlay/60 px-2 py-1 text-[11px] text-ink-faint">
            <span className="h-1.5 w-1.5 rounded-full bg-ink-faint" aria-hidden="true" />
            未开放 · 请求回 400
          </span>
        )}
      </div>
      <div className="mt-0.5 text-[11px] text-ink-faint">对外规格与近期速度</div>

      <div className="mt-2.5 flex gap-1.5">
        <StatTile label="上下文" value={formatTokens(selectedRow.contextWindow)} />
        <StatTile label="最大输出" value={formatTokens(selectedRow.maxOutput)} />
        <StatTile
          label="平均速度"
          value={tpsByModel.has(selectedRow.model) ? `${Math.round(tpsByModel.get(selectedRow.model) ?? 0)} t/s` : "—"}
        />
      </div>

      <div className="my-3 h-px bg-line" aria-hidden="true" />

      {!selectedRow.exposed && (
        <>
          <div className="flex items-baseline gap-2">
            <h3 className="text-sm font-semibold text-ink">渠道偏好</h3>
            <span className="text-[11px] text-ink-faint">开放后可用</span>
          </div>
          <div className="mt-2 flex flex-wrap gap-1.5 opacity-35" aria-hidden="true">
            <span className="inline-flex h-7 items-center rounded-lg border border-line-strong px-2.5 text-xs text-ink-soft">自动</span>
            {selectedRow.channels.map((cid) => (
              <span key={cid} className="inline-flex h-7 items-center rounded-lg border border-line-strong px-2.5 text-xs text-ink-soft">
                {cid}
              </span>
            ))}
          </div>
          <p className="mt-2 text-[11px] leading-normal text-ink-faint">
            先打开左侧这一行的开关，模型开放后这里才能点选渠道偏好。
          </p>
        </>
      )}

      {selectedRow.exposed && selectedPref === undefined && (
        <p className="text-xs text-ink-faint">正在读取渠道偏好…</p>
      )}

      {selectedRow.exposed && selectedPref !== undefined && selectedPref.channels.length >= 2 && (
        <>
          <div className="flex items-baseline gap-2">
            <h3 className="text-sm font-semibold text-ink">渠道偏好</h3>
            <span className="text-[11px] text-ink-faint">
              <b className="font-medium text-ink-soft">{selectedPref.channels.length}</b> 家可供给
            </span>
          </div>
          <p className="mt-1 text-[11px] leading-normal text-ink-faint">
            自动 = 按剩余额度选路；点选即锁定该家，不可用时才顺延。
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              aria-pressed={selectedPref.preferred === null}
              disabled={busyPref !== null}
              onClick={() => {
                if (selectedPref.preferred !== null) void setModelPref(selectedRow.model, "");
              }}
              className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-xs transition-colors disabled:cursor-default disabled:opacity-60 ${
                selectedPref.preferred === null
                  ? "border-brand bg-brand font-medium text-white"
                  : "border-line-strong text-ink-soft hover:bg-overlay/40"
              }`}
            >
              自动
            </button>
            {selectedPref.channels.map((cid) => {
              const on = selectedPref.preferred === cid;
              return (
                <button
                  key={cid}
                  type="button"
                  aria-pressed={on}
                  disabled={busyPref !== null}
                  onClick={() => {
                    if (!on) void setModelPref(selectedRow.model, cid);
                  }}
                  className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2.5 text-xs transition-colors disabled:cursor-default disabled:opacity-60 ${
                    on
                      ? "border-brand bg-brand font-medium text-white"
                      : "border-line-strong text-ink-soft hover:bg-overlay/40"
                  }`}
                >
                  {on && <Lock className="h-3 w-3" aria-hidden="true" />}
                  {cid}
                </button>
              );
            })}
          </div>
          <p className="mt-2 text-[11px] leading-normal text-ink-faint">
            {selectedPref.preferred === null ? (
              <>当前自动：按剩余额度从 {selectedPref.channels.length} 家里选路。</>
            ) : (
              <>
                当前锁定 <b className="font-medium text-ink-soft">{selectedPref.preferred}</b>，
                它整体不可用时顺延其余 {selectedPref.channels.length - 1} 家。
              </>
            )}
          </p>
        </>
      )}

      {selectedRow.exposed && selectedPref !== undefined && selectedPref.channels.length === 1 && (
        <>
          <div className="flex items-baseline gap-2">
            <h3 className="text-sm font-semibold text-ink">渠道偏好</h3>
            <span className="text-[11px] text-ink-faint">
              <b className="font-medium text-ink-soft">1</b> 家可供给
            </span>
          </div>
          <p className="mt-2 inline-flex h-7 items-center rounded-lg border border-line-strong px-2.5 text-xs text-ink-soft">
            仅 {selectedPref.channels[0]} 可供给
          </p>
          <p className="mt-2 text-[11px] leading-normal text-ink-faint">只有一家候选，没有可切换的渠道偏好。</p>
        </>
      )}

      {selectedRow.exposed && selectedPref !== undefined && selectedPref.channels.length === 0 && (
        <>
          <div className="flex items-baseline gap-2">
            <h3 className="text-sm font-semibold text-ink">渠道偏好</h3>
            <span className="text-[11px] text-ink-faint">
              <b className="font-medium text-ink-soft">0</b> 家可供给
            </span>
          </div>
          <div className="mt-2 rounded-lg border border-warn/30 bg-warn/5 px-3 py-2 text-xs leading-normal text-warn">
            <b className="font-medium">暂无可用渠道</b>：先到账号池登录，或在「渠道」里打开被关闭的渠道。
          </div>
        </>
      )}

      <div className="mt-auto border-t border-line pt-2 text-[10.5px] leading-normal text-ink-faint">
        开关在左侧行尾，写注册表 expose，立即生效；关闭后从 <span className="font-mono">/v1/models</span> 移除、请求回 400。
      </div>
    </>
  ) : null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="mb-2 flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold leading-snug text-ink">模型</h2>
          <p className="mt-0.5 text-[11px] leading-normal text-ink-faint">
            挑要开放的模型；已开放的再决定优先走哪家渠道。
          </p>
        </div>
        <span className="mt-0.5 inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg bg-overlay/50 px-2 py-1 text-[10.5px] text-ink-faint">
          在册 <b className="font-semibold text-ink-soft">{rows.length}</b>
          <span aria-hidden="true">·</span>已开放 <b className="font-semibold text-ink-soft">{exposedCount}</b>
          <span aria-hidden="true">·</span>未开放 <b className="font-semibold text-ink-soft">{unexposedCount}</b>
        </span>
      </div>

      {(snapshot?.registry_error ?? null) !== null && (
        <p className="mb-2 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
          注册表读取失败，当前用随包默认表：{snapshot?.registry_error}
        </p>
      )}

      <div className="flex min-h-0 flex-1">
        {showList && (
          <div className={`flex min-h-0 flex-col ${narrow ? "w-full" : "w-[216px] shrink-0"}`}>
            <div className="relative mb-2">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-faint"
                aria-hidden="true"
              />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索模型…"
                aria-label="搜索模型"
                autoComplete="off"
                className="h-8 w-full rounded-lg border border-line-strong bg-canvas/40 pl-8 pr-2 text-xs text-ink outline-none placeholder:text-ink-faint focus:border-brand/60"
              />
            </div>

            <div className="mb-2 flex flex-wrap items-center gap-1" role="group" aria-label="模型筛选">
              {(Object.keys(FILTER_LABEL) as Filter[]).map((key) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={filter === key}
                  onClick={() => setFilter(key)}
                  className={`h-6 rounded-md px-2 text-[11px] transition-colors ${
                    filter === key ? "bg-overlay text-ink" : "text-ink-faint hover:bg-overlay/40 hover:text-ink-soft"
                  }`}
                >
                  {FILTER_LABEL[key]} <span className="tabular-nums">{counts[key]}</span>
                </button>
              ))}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto pr-1">
              {visible.length === 0 ? (
                <div className="px-2 py-8 text-center text-xs text-ink-faint">
                  没有匹配的模型
                  <button
                    type="button"
                    onClick={() => {
                      setSearch("");
                      setFilter("all");
                    }}
                    className="ml-1 text-brand hover:underline"
                  >
                    清除筛选
                  </button>
                </div>
              ) : (
                <>
                  {group("已开放", visibleExposed)}
                  {group("未开放", visibleUnexposed)}
                </>
              )}
            </div>
          </div>
        )}

        {showDetail && selectedRow && (
          <div
            className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto ${
              narrow ? "" : "border-l border-line pl-4"
            }`}
          >
            {narrow && (
              <button
                type="button"
                onClick={() => setMobileDetail(false)}
                aria-label="返回模型列表"
                className="mb-3 inline-flex h-7 w-fit items-center gap-1 rounded-lg border border-line-strong px-2 text-xs text-ink-soft hover:bg-overlay/40"
              >
                <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                模型
              </button>
            )}
            {detailBody}
          </div>
        )}
      </div>
    </div>
  );
}
