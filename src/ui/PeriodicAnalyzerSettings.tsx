import React, { useEffect, useState } from 'react';
import {
  resolvePeriodicAnalyzerConfig,
  type PeriodicAnalyzerConfig,
  type PeriodicAnalyzerExecutor,
  type PeriodicAnalyzerSubagentModel,
} from '../core/types';

export interface AnalyzerStatusSummary {
  config: PeriodicAnalyzerConfig;
  hasExternalApiKey: boolean;
  hasCardConfig: boolean;
  tableDbEnabled?: boolean;
  cardSummaryProvider?: string;
  storyKey: string;
  activePresetId: string;
  presets: Array<{ id: string; name: string; description: string; taskCount: number }>;
  cycleLength: number;
  currentOrdinal: number;
  currentPosition: number;
  pendingQueueCount: number;
  tasks: Array<{
    taskKey: string;
    id: number;
    displayName: string;
    enabled: boolean;
    manualOnly: boolean;
    cyclePositions: number[];
    outputKey: string;
    outputConstant: boolean;
    keywordScanEnabled: boolean;
    bookmark: number;
  }>;
  entries: Array<{
    uid: string;
    comment: string;
    keys: string[];
    constant: boolean;
    enabled: boolean;
    position: string;
    depth?: number;
    order: number;
    content: string;
  }>;
  lastSnapshot?: { outputKey: string; taskName: string; at: number };
  logs: Array<{
    at: number;
    taskKey: string;
    displayName: string;
    ok: boolean;
    executor: PeriodicAnalyzerExecutor;
    outputKey?: string;
    reason?: string;
    floorsRead?: string;
    sanitizedSummary?: string;
  }>;
}

interface PeriodicAnalyzerSettingsProps {
  status?: AnalyzerStatusSummary;
  onSaveConfig: (payload: Record<string, unknown>) => Promise<void>;
  onRunTasks: (params: { taskSpec?: string; runAll?: boolean }) => Promise<void>;
  onRollback: () => Promise<void>;
  onFetchModels: (params: { url?: string; apiKey?: string }) => Promise<string[]>;
  onUpdateEntry: (params: {
    uid: string;
    content?: string;
    enabled?: boolean;
    deleteEntry?: boolean;
  }) => Promise<void>;
  onRefresh: () => Promise<void>;
  onEnableTableDb?: () => Promise<void>;
}

function formatTime(ts?: number): string {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleTimeString();
  } catch {
    return '';
  }
}

export function PeriodicAnalyzerSettings({
  status,
  onSaveConfig,
  onRunTasks,
  onRollback,
  onFetchModels,
  onUpdateEntry,
  onRefresh,
  onEnableTableDb,
}: PeriodicAnalyzerSettingsProps) {
  const cfg = resolvePeriodicAnalyzerConfig(status?.config);
  const [busy, setBusy] = useState(false);
  const [runningSpec, setRunningSpec] = useState<string | null>(null);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [modelOptions, setModelOptions] = useState<string[]>([]);

  const [extUrl, setExtUrl] = useState(cfg.externalApi.url);
  const [extModel, setExtModel] = useState(cfg.externalApi.model);
  const [extKeyDraft, setExtKeyDraft] = useState('');
  const [extTempDraft, setExtTempDraft] = useState(
    cfg.externalApi.temperature !== undefined ? String(cfg.externalApi.temperature) : '',
  );
  const [extMaxTokensDraft, setExtMaxTokensDraft] = useState(
    cfg.externalApi.maxTokens !== undefined ? String(cfg.externalApi.maxTokens) : '',
  );

  const [editingUid, setEditingUid] = useState<string | null>(null);
  const [editingContent, setEditingContent] = useState('');

  useEffect(() => {
    setExtUrl(cfg.externalApi.url);
    setExtModel(cfg.externalApi.model);
    setExtTempDraft(cfg.externalApi.temperature !== undefined ? String(cfg.externalApi.temperature) : '');
    setExtMaxTokensDraft(cfg.externalApi.maxTokens !== undefined ? String(cfg.externalApi.maxTokens) : '');
  }, [
    cfg.externalApi.url,
    cfg.externalApi.model,
    cfg.externalApi.temperature,
    cfg.externalApi.maxTokens,
  ]);

  const savePatch = async (patch: Record<string, unknown>) => {
    setBusy(true);
    try {
      await onSaveConfig(patch);
    } finally {
      setBusy(false);
    }
  };

  const handleSaveExternalApi = async () => {
    const parsedTemp = extTempDraft.trim() ? Number(extTempDraft.trim()) : null;
    const parsedMax = extMaxTokensDraft.trim() ? Number(extMaxTokensDraft.trim()) : null;
    await savePatch({
      externalApi: {
        url: extUrl.trim(),
        model: extModel.trim(),
        temperature: parsedTemp !== null && Number.isFinite(parsedTemp) ? parsedTemp : null,
        maxTokens: parsedMax !== null && Number.isFinite(parsedMax) ? parsedMax : null,
      },
      ...(extKeyDraft.trim() ? { externalApiKey: extKeyDraft.trim() } : {}),
    });
    setExtKeyDraft('');
  };

  const handleFetchModels = async () => {
    setFetchingModels(true);
    try {
      const list = await onFetchModels({
        url: extUrl.trim() || undefined,
        apiKey: extKeyDraft.trim() || undefined,
      });
      setModelOptions(list);
    } finally {
      setFetchingModels(false);
    }
  };

  const handleRun = async (spec?: string, runAll = false) => {
    setRunningSpec(runAll ? '__all__' : spec ?? '__all__');
    try {
      await onRunTasks({ taskSpec: spec, runAll });
    } finally {
      setRunningSpec(null);
    }
  };

  const hasCardConfig = Boolean(status?.hasCardConfig);
  const entries = status?.entries ?? [];
  const tasks = status?.tasks ?? [];
  const logs = status?.logs ?? [];

  return (
    <div className="card-box">
      <div className="row">
        <strong>周期档案分析（兼容 RUBY v3 配置）</strong>
        <div className="row" style={{ gap: 6 }}>
          <button
            className="btn btn-xs"
            disabled={busy}
            onClick={() => void onRefresh()}
            title="刷新分析状态与动态档案条目"
          >
            刷新
          </button>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
            <input
              type="checkbox"
              checked={cfg.enabled}
              disabled={busy}
              onChange={(e) => void savePatch({ enabled: e.currentTarget.checked })}
            />
            启用
          </label>
        </div>
      </div>

      <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
        {hasCardConfig ? (
          <>
            已识别当前角色卡内嵌配置 · 周期进度：第{' '}
            <strong>
              {status?.currentPosition || 0}/{status?.cycleLength || 0}
            </strong>{' '}
            位（累计序数 {status?.currentOrdinal || 0}） · 动态档案 {entries.length} 条
            {(status?.pendingQueueCount ?? 0) > 0 && ` · 待执行队列 ${status?.pendingQueueCount} 项`}
          </>
        ) : (
          <>当前激活角色卡未携带 RUBY 周期分析配置（导入内嵌 RubyAnalyzer 配置的角色卡后自动生效）。</>
        )}
      </div>

      {/* Preset selector when card carries multiple analyzer presets */}
      {hasCardConfig && (status?.presets?.length ?? 0) > 1 && (
        <div className="row" style={{ marginTop: 8 }}>
          <span className="muted" style={{ fontSize: 12 }}>分析方案</span>
          <select
            className="input"
            style={{ maxWidth: 240 }}
            value={status?.activePresetId || ''}
            disabled={busy}
            onChange={(e) => void savePatch({ activePresetId: e.currentTarget.value })}
          >
            {status?.presets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}（{p.taskCount} 任务）
              </option>
            ))}
          </select>
        </div>
      )}

      {/* Executor selector */}
      <div className="row" style={{ marginTop: 8 }}>
        <span className="muted" style={{ fontSize: 12 }}>分析执行器</span>
        <select
          className="input"
          style={{ maxWidth: 240 }}
          value={cfg.executor}
          disabled={busy}
          onChange={(e) =>
            void savePatch({ executor: e.currentTarget.value as PeriodicAnalyzerExecutor })
          }
        >
          <option value="subagent">AGY 子智能体（零第三方 Key）</option>
          <option value="external_api">外部副模型 API（纯后台异步）</option>
        </select>
      </div>

      {cfg.executor === 'subagent' ? (
        <div style={{ marginTop: 8 }}>
          <div className="row">
            <span className="muted" style={{ fontSize: 12 }}>子智能体档位</span>
            <select
              className="input"
              style={{ maxWidth: 200 }}
              value={cfg.subagentModel}
              disabled={busy}
              onChange={(e) =>
                void savePatch({
                  subagentModel: e.currentTarget.value as PeriodicAnalyzerSubagentModel,
                })
              }
            >
              <option value="flash">flash（推荐 · 轻量快速）</option>
              <option value="flash_lite">flash_lite（极速低耗）</option>
              <option value="pro">pro（强推理大杯）</option>
              <option value="inherit">inherit（跟随主写手）</option>
            </select>
          </div>
          <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
            在单窗口导演模式下，楼层落笔后若命中到期任务，导演会自动派发一次性分析子智能体（默认{' '}
            <code>story-analyzer</code>，选用加强版时自动联动加强版分析子体）更新当前周目动态档案并立即销毁，主窗零污染。
          </div>
        </div>
      ) : (
        <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div className="row">
            <span className="muted" style={{ fontSize: 12, minWidth: 72 }}>API 地址</span>
            <input
              className="input"
              placeholder="如 https://api.deepseek.com 或 http://127.0.0.1:11434/v1"
              value={extUrl}
              onChange={(e) => setExtUrl(e.currentTarget.value)}
            />
          </div>
          <div className="row">
            <span className="muted" style={{ fontSize: 12, minWidth: 72 }}>API 密钥</span>
            <input
              className="input"
              type="password"
              placeholder={status?.hasExternalApiKey ? '已安全保存在本机（留空保持不变）' : 'sk-...（仅存本机 analyzer-secrets.json）'}
              value={extKeyDraft}
              onChange={(e) => setExtKeyDraft(e.currentTarget.value)}
            />
            {status?.hasExternalApiKey && (
              <button
                className="btn btn-xs"
                disabled={busy}
                onClick={() => void savePatch({ clearExternalApiKey: true })}
              >
                清除
              </button>
            )}
          </div>
          <div className="row">
            <span className="muted" style={{ fontSize: 12, minWidth: 72 }}>模型名称</span>
            <input
              className="input"
              placeholder="自由填写，如 deepseek-chat / gemini-2.5-flash"
              value={extModel}
              onChange={(e) => setExtModel(e.currentTarget.value)}
            />
            <button
              className="btn btn-xs"
              disabled={fetchingModels || !extUrl.trim()}
              onClick={() => void handleFetchModels()}
            >
              {fetchingModels ? '拉取中…' : '拉取模型'}
            </button>
          </div>
          {modelOptions.length > 0 && (
            <div className="row">
              <span className="muted" style={{ fontSize: 12, minWidth: 72 }}>快捷选择</span>
              <select
                className="input"
                value=""
                onChange={(e) => {
                  if (e.currentTarget.value) setExtModel(e.currentTarget.value);
                }}
              >
                <option value="">— 从拉取列表填充（共 {modelOptions.length} 个）—</option>
                {modelOptions.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="row" style={{ gap: 8 }}>
            <input
              className="input"
              style={{ maxWidth: 110 }}
              placeholder="Temperature"
              value={extTempDraft}
              onChange={(e) => setExtTempDraft(e.currentTarget.value)}
            />
            <input
              className="input"
              style={{ maxWidth: 110 }}
              placeholder="Max Tokens"
              value={extMaxTokensDraft}
              onChange={(e) => setExtMaxTokensDraft(e.currentTarget.value)}
            />
            <select
              className="input"
              style={{ maxWidth: 130 }}
              value={cfg.externalApi.reasoningEffort || ''}
              disabled={busy}
              onChange={(e) =>
                void savePatch({
                  externalApi: { reasoningEffort: e.currentTarget.value },
                })
              }
            >
              <option value="">思考强度：默认</option>
              <option value="low">low</option>
              <option value="medium">medium</option>
              <option value="high">high</option>
            </select>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={Boolean(cfg.externalApi.thinkingEnabled)}
                disabled={busy}
                onChange={(e) =>
                  void savePatch({
                    externalApi: { thinkingEnabled: e.currentTarget.checked },
                  })
                }
              />
              DeepSeek 思考
            </label>
          </div>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button
              className="btn btn-xs btn-primary"
              disabled={busy}
              onClick={() => void handleSaveExternalApi()}
            >
              保存外部 API 设置
            </button>
          </div>
        </div>
      )}

      {/* Common pipeline switches & unified summary data source */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 8, fontSize: 12, alignItems: 'center' }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <input
            type="checkbox"
            checked={cfg.enableSanitizer}
            disabled={busy}
            onChange={(e) => void savePatch({ enableSanitizer: e.currentTarget.checked })}
          />
          分析结果反八股清洗
        </label>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <input
            type="checkbox"
            checked={cfg.respectCardFraming}
            disabled={busy}
            onChange={(e) => void savePatch({ respectCardFraming: e.currentTarget.checked })}
          />
          沿用卡片任务格式指令
        </label>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <input
            type="checkbox"
            checked={cfg.unlimitedInputChars}
            disabled={busy}
            onChange={(e) => void savePatch({ unlimitedInputChars: e.currentTarget.checked })}
          />
          无字符上限
        </label>
      </div>

      <div className="row" style={{ marginTop: 8, gap: 6, alignItems: 'center' }}>
        <span className="muted" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>底层总结数据源</span>
        <select
          className="input"
          value={cfg.summarySource ?? (cfg.useMemorySummary ? 'memory_summary' : 'auto')}
          disabled={busy}
          onChange={(e) => {
            const v = e.currentTarget.value as 'auto' | 'off' | 'memory_summary' | 'table_db';
            void savePatch({
              summarySource: v,
              useMemorySummary: v === 'memory_summary',
            });
          }}
        >
          <option value="auto">自动（优先结构化数据库 / 遵循卡内声明）</option>
          <option value="table_db">结构化数据库 (shujuku 边界两段替换)</option>
          <option value="memory_summary">轻量小总结 (memorySummary)</option>
          <option value="off">关闭（纯增量原文，20 楼窗口）</option>
        </select>
      </div>

      {!status?.tableDbEnabled &&
        ((cfg.summarySource === 'table_db') ||
          (cfg.summarySource === 'auto' && status?.cardSummaryProvider === 'shujuku')) && (
          <div
            className="muted"
            style={{
              marginTop: 6,
              padding: '5px 8px',
              borderRadius: 6,
              background: 'rgba(184, 134, 11, 0.14)',
              fontSize: 12,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <span>⚠ 底层结构化数据库未开启，当前将兼容卡内静态条目或回退原文。</span>
            {onEnableTableDb && (
              <button
                className="btn btn-xs btn-primary"
                disabled={busy}
                onClick={() => void onEnableTableDb()}
              >
                一键开启结构化数据库
              </button>
            )}
          </div>
        )}

      {/* Tasks & manual triggers */}
      {hasCardConfig && tasks.length > 0 && (
        <details style={{ marginTop: 10 }}>
          <summary style={{ cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>
            分析任务与手动触发（{tasks.length} 项）
          </summary>
          <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div className="row">
              <button
                className="btn btn-xs btn-primary"
                disabled={runningSpec !== null}
                onClick={() => void handleRun(undefined, true)}
              >
                {runningSpec === '__all__' ? '执行中…' : '▶ 运行全部启用任务'}
              </button>
              {status?.lastSnapshot && (
                <button
                  className="btn btn-xs"
                  disabled={busy}
                  onClick={() => void onRollback()}
                  title={`恢复 ${status.lastSnapshot.outputKey} 至 ${formatTime(status.lastSnapshot.at)} 之前的内容`}
                >
                  ⏪ 回滚上一版快照
                </button>
              )}
            </div>
            {tasks.map((t) => (
              <div
                key={t.taskKey}
                className="row"
                style={{
                  padding: '4px 6px',
                  borderRadius: 4,
                  background: 'rgba(255,255,255,0.03)',
                  fontSize: 12,
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <span>
                    <strong>{t.displayName}</strong>{' '}
                    <span className="muted">
                      位[{t.cyclePositions.join(',')}] · {t.outputConstant ? '蓝灯常驻' : '绿灯触发'}
                      {t.keywordScanEnabled ? ' · 关键词扫描' : ''} · 书签#{t.bookmark}
                    </span>
                  </span>
                </div>
                <button
                  className="btn btn-xs"
                  disabled={runningSpec !== null || !t.enabled}
                  onClick={() => void handleRun(t.taskKey === 'startup' ? 'startup' : String(t.id), false)}
                >
                  {runningSpec === (t.taskKey === 'startup' ? 'startup' : String(t.id)) ? '执行中…' : '运行'}
                </button>
              </div>
            ))}
          </div>
        </details>
      )}

      {/* Dynamic archive entries viewer / editor */}
      {entries.length > 0 && (
        <details style={{ marginTop: 8 }}>
          <summary style={{ cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>
            当前周目动态档案条目（{entries.length} 条 · 自动注入下轮上下文）
          </summary>
          <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
            {entries.map((entry) => (
              <div
                key={entry.uid}
                style={{
                  padding: 6,
                  borderRadius: 4,
                  border: '1px solid rgba(255,255,255,0.08)',
                  fontSize: 12,
                }}
              >
                <div className="row">
                  <span>
                    <strong>{entry.comment || entry.keys[0]}</strong>{' '}
                    <span className="muted">
                      ({entry.constant ? '常驻' : '关键词'} · {entry.position}
                      {entry.position === 'in_chat' ? `@D${entry.depth ?? 4}` : ''} · {entry.content.length}字)
                    </span>
                  </span>
                  <div className="row" style={{ gap: 4 }}>
                    <button
                      className="btn btn-xs"
                      onClick={() =>
                        void onUpdateEntry({ uid: entry.uid, enabled: !entry.enabled })
                      }
                    >
                      {entry.enabled ? '已启' : '已停'}
                    </button>
                    <button
                      className="btn btn-xs"
                      onClick={() => {
                        if (editingUid === entry.uid) {
                          setEditingUid(null);
                        } else {
                          setEditingUid(entry.uid);
                          setEditingContent(entry.content);
                        }
                      }}
                    >
                      {editingUid === entry.uid ? '取消' : '编辑'}
                    </button>
                    <button
                      className="btn btn-xs"
                      onClick={() => void onUpdateEntry({ uid: entry.uid, deleteEntry: true })}
                    >
                      删除
                    </button>
                  </div>
                </div>
                {editingUid === entry.uid ? (
                  <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <textarea
                      className="input"
                      rows={8}
                      style={{ fontFamily: 'monospace', fontSize: 11 }}
                      value={editingContent}
                      onChange={(e) => setEditingContent(e.currentTarget.value)}
                    />
                    <div className="row" style={{ justifyContent: 'flex-end' }}>
                      <button
                        className="btn btn-xs btn-primary"
                        onClick={async () => {
                          await onUpdateEntry({ uid: entry.uid, content: editingContent });
                          setEditingUid(null);
                        }}
                      >
                        保存条目
                      </button>
                    </div>
                  </div>
                ) : (
                  <pre
                    style={{
                      margin: '4px 0 0',
                      whiteSpace: 'pre-wrap',
                      maxHeight: 140,
                      overflow: 'auto',
                      fontSize: 11,
                      opacity: entry.enabled ? 0.88 : 0.45,
                    }}
                  >
                    {entry.content}
                  </pre>
                )}
              </div>
            ))}
          </div>
        </details>
      )}

      {/* Recent run logs */}
      {logs.length > 0 && (
        <details style={{ marginTop: 8 }}>
          <summary style={{ cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>
            最近分析日志（{logs.length} 条）
          </summary>
          <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11 }}>
            {logs.slice(0, 12).map((l, i) => (
              <div key={`${l.at}-${i}`} className="muted">
                [{formatTime(l.at)}] {l.ok ? '✓' : '✗'} {l.displayName} ({l.executor === 'subagent' ? '子智能体' : '外部API'})
                {l.floorsRead ? ` · 楼层 ${l.floorsRead}` : ''}
                {l.sanitizedSummary ? ` · 清洗: ${l.sanitizedSummary}` : ''}
                {l.reason ? ` · ${l.reason}` : ''}
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
