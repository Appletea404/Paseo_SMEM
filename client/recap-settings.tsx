import { usePaseo, useRpc, type PluginHostProps } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import type { z } from "zod";
import {
  defaultRecapSettings, recapDelete, recapModels, recapSearch, recapSettings,
  type RecapRetentionDays, type RecapSettings,
} from "../shared/recaps.ts";
import { ActionButton, Badge, Banner, Field, font, Row, Section, Segmented, SettingRow, SwitchRow } from "./controls.tsx";
import type { Language } from "./memory.tsx";
import { OptionPicker } from "./option-picker.tsx";

type SearchResult = z.output<typeof recapSearch.output>;
type ModelCatalog = z.output<typeof recapModels.output>;
type ScopeFilter = "all" | "project" | "workspace";

const ko = {
  settingsTitle: "작업 요약 (Opt-in)",
  enabledTitle: "작업 요약 사용",
  enabledHint: "대화창 위에 ‘요약 후 보관’ 버튼과 /recap 명령을 표시하고, 필요할 때 과거 맥락을 찾는 memory_recap_lookup 도구를 연결합니다. 기존 장기기억과 분리되며, 아래에서 최근 제목 표시를 켜지 않으면 새 대화에 아무것도 자동 주입되지 않습니다.",
  autoTitle: "아카이브 시 자동 요약",
  autoHint: "대화를 보관(아카이브)하면 백그라운드에서 AI 요약을 만들어 저장합니다. 보관할 때마다 구독제 CLI 사용량이 소모되며, 대화 내용이 요약을 위해 선택한 CLI로 전송됩니다. 프로젝트에 속한 대화만 지원합니다.",
  indexTitle: "새 대화에 최근 요약 제목 표시",
  indexHint: "프로젝트의 새 대화를 시작할 때 최근 작업 요약 제목을 최대 5개(전체 400자 이내) 알려 줍니다. 본문과 파일명은 전달하지 않으며, 400자는 글자 수 기준이고 토큰 수가 아닙니다.",
  retentionTitle: "자동 보관 기간",
  retentionHint: "오래된 작업 맥락이 쌓이지 않도록 기간이 지난 요약은 조회에서 숨기고 다음 저장 때 삭제합니다.",
  days: (n: number) => `${n}일`,
  cliTitle: "AI 요약 / 기억 정리 CLI 모델 (구독제)",
  customModelTitle: "별도 CLI 모델 지정",
  customModelHint: "별도 API Key 없이 Paseo에 로그인된 구독제 CLI(Claude, Codex, OMP, Antigravity 등)를 도구 권한을 제한한 백그라운드 helper로 1회 실행해 요약합니다. 끄면 현재 대화와 같은 모델을 사용합니다. 기억 정리의 AI 검토는 작업 요약이 꺼져 있어도 여기서 지정한 모델이 필요합니다.",
  disableThinkingTitle: "Thinking 최소화",
  disableThinkingHint: "켜면 선택한 모델의 가장 낮은 thinking 단계를 사용해 요약 속도를 높이고 구독 사용량을 줄입니다.",
  providerLabel: "CLI Provider",
  modelLabel: "Model",
  thinkingLabel: "Thinking 단계",
  loadingModels: "사용 가능한 CLI 모델 목록을 불러오는 중입니다…",
  noProviders: "활성화된 CLI provider가 없습니다.",
  catalogError: (detail: string) => `CLI 모델 목록을 불러오지 못했습니다: ${detail}`,
  refreshError: (detail: string) => `CLI 모델 목록을 새로 고치지 못해 기존 목록을 표시합니다: ${detail}`,
  refreshDeclined: "Paseo가 새로고침 요청을 처리하지 않았습니다.",
  missingModel: "현재 목록에 없는 모델입니다. 목록에서 다시 선택해 주세요.",
  missingThinking: "현재 목록에 없는 Thinking 단계입니다. 목록에서 다시 선택해 주세요.",
  defaultThinking: "기본값",
  unsupportedHint: "도구 권한을 제한할 수 없어 AI 요약에 사용할 수 없습니다.",
  picker: { placeholder: "선택해 주세요", search: "이름 또는 ID 검색", noMatch: "검색 결과가 없습니다.", close: "닫기" },
  unsupported: "(미지원)",
  unsupportedSelected: "선택한 provider는 도구 권한을 제한할 수 없어 AI 요약에 사용할 수 없습니다. 다른 provider를 선택해 주세요.",
  noModels: "선택한 provider에서 사용 가능한 모델이 없습니다.",
  connect: "작업 요약을 저장·조회하려면 먼저 ‘DB·안내’에서 데이터베이스를 열어 주세요.",
  loading: "작업 요약 설정을 불러오는 중입니다.",
  loadError: "작업 요약 설정을 불러오지 못했습니다.",
  saveError: "작업 요약 설정을 저장하지 못했습니다.",
  listTitle: "저장된 작업 요약",
  scope: "범위",
  all: "전체",
  project: "프로젝트",
  workspace: "워크스페이스",
  search: "검색",
  searchPlaceholder: "제목·요약·파일명 검색",
  refresh: "새로고침",
  listLoading: "목록을 불러오는 중입니다.",
  listError: (detail: string) => `목록을 불러오지 못했습니다: ${detail}`,
  empty: "저장된 작업 요약이 없습니다. 대화창의 ‘요약 후 보관’ 버튼이나 /recap으로 필요한 작업만 남겨 보세요.",
  summary: (total: number, shown: number, truncated: boolean) => `${total}개 일치${truncated ? ` · 최근 ${shown}개만 표시합니다.` : ""}`,
  origin: { manual: "직접 저장", agent: "AI 요약" },
  scopes: { project: "프로젝트", workspace: "워크스페이스" },
  remove: "삭제",
  confirmDelete: "삭제 확인",
  cancel: "취소",
  deleted: "작업 요약을 삭제했습니다.",
  conflict: "목록이 변경되었습니다. 새로 불러온 뒤 다시 확인해 주세요.",
  notFound: "이미 삭제된 작업 요약입니다.",
};

const en: typeof ko = {
  settingsTitle: "Session recaps (Opt-in)",
  enabledTitle: "Enable session recaps",
  enabledHint: "Shows Recap & Archive above the composer, enables /recap, and attaches memory_recap_lookup for on-demand context lookup. Stored separately from standing memories. Nothing is injected at startup unless you turn on recent titles below.",
  autoTitle: "Recap automatically on archive",
  autoHint: "Creates and saves an AI recap in the background when you archive a conversation. Each archive uses your CLI subscription quota and sends the conversation to the selected CLI for summarizing. Only conversations that belong to a project are supported.",
  indexTitle: "Show recent recap titles in new conversations",
  indexHint: "New conversations in a project receive up to five recent recap titles (400 characters in total). Summaries and file names are not included. The limit counts characters, not tokens.",
  retentionTitle: "Retention period",
  retentionHint: "Older session recaps are hidden from lookup and deleted on the next save so stale context does not accumulate.",
  days: (n) => `${n}d`,
  cliTitle: "AI recap / memory cleanup CLI model (subscription)",
  customModelTitle: "Use a custom CLI model",
  customModelHint: "Runs a tool-restricted background helper using a subscription CLI already signed into Paseo (Claude, Codex, OMP, Antigravity) with no extra API key. When off, uses the current conversation’s model. The AI review in Memory cleanup needs a model chosen here, even while recaps are off.",
  disableThinkingTitle: "Minimize thinking",
  disableThinkingHint: "Uses the model’s lowest thinking level for faster recaps and lower quota usage.",
  providerLabel: "CLI Provider",
  modelLabel: "Model",
  thinkingLabel: "Thinking level",
  loadingModels: "Loading available CLI models…",
  noProviders: "No enabled CLI providers were found.",
  catalogError: (detail) => `Could not load CLI models: ${detail}`,
  refreshError: (detail) => `Could not refresh CLI models. Showing the existing list: ${detail}`,
  refreshDeclined: "Paseo did not accept the refresh request.",
  missingModel: "This model is not in the current list. Choose one from the list again.",
  missingThinking: "This thinking level is not in the current list. Choose one from the list again.",
  defaultThinking: "Default",
  unsupportedHint: "Tool permissions cannot be restricted, so AI recaps cannot use it.",
  picker: { placeholder: "Select an option", search: "Search name or ID", noMatch: "No matching options.", close: "Close" },
  unsupported: "(unsupported)",
  unsupportedSelected: "The selected provider cannot run with restricted tool permissions, so AI recaps cannot use it. Choose another provider.",
  noModels: "No selectable models were returned for this provider.",
  connect: "Open a database in Setup & help to save and browse session recaps.",
  loading: "Loading session recap settings…",
  loadError: "Could not load session recap settings.",
  saveError: "Could not save session recap settings.",
  listTitle: "Saved session recaps",
  scope: "Scope",
  all: "All",
  project: "Project",
  workspace: "Workspace",
  search: "Search",
  searchPlaceholder: "Search title, summary, or files",
  refresh: "Refresh",
  listLoading: "Loading recaps…",
  listError: (detail) => `Could not load recaps: ${detail}`,
  empty: "No session recaps yet. Use Recap & Archive above the composer or /recap to save selected work.",
  summary: (total, shown, truncated) => `${total} matches${truncated ? ` · showing the ${shown} most recent.` : ""}`,
  origin: { manual: "Saved manually", agent: "AI summary" },
  scopes: { project: "Project", workspace: "Workspace" },
  remove: "Delete",
  confirmDelete: "Confirm delete",
  cancel: "Cancel",
  deleted: "Session recap deleted.",
  conflict: "The list or database changed. Reloaded the latest list.",
  notFound: "This recap was already deleted.",
};

type Props = Pick<PluginHostProps, "theme"> & {
  compact: boolean;
  language: Language;
  connected: boolean;
  projectNames: Record<string, string>;
  workspaceNames: Record<string, string>;
};

export function RecapSettingsSection({ theme, compact, language, connected, projectNames, workspaceNames }: Props) {
  const paseo = usePaseo();
  const rpcSettings = useRpc(recapSettings);
  const rpcModels = useRpc(recapModels);
  const rpcSearch = useRpc(recapSearch);
  const rpcDelete = useRpc(recapDelete);
  const t = language === "en" ? en : ko;
  const { colors } = theme;
  const [config, setConfig] = useState<RecapSettings>();
  const [configError, setConfigError] = useState<string>();
  const [savingConfig, setSavingConfig] = useState(false);
  const [catalog, setCatalog] = useState<ModelCatalog>();
  const [catalogError, setCatalogError] = useState<{ source: "catalogError" | "refreshError"; detail?: string }>();
  const [loadingCatalog, setLoadingCatalog] = useState(false);
  const [scope, setScope] = useState<ScopeFilter>("all");
  const [query, setQuery] = useState("");
  const [applied, setApplied] = useState("");
  const [result, setResult] = useState<SearchResult>();
  const [listError, setListError] = useState<string>();
  const [deleting, setDeleting] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "success" | "warning" | "danger"; text: string }>();
  const requestId = useRef(0);
  const catalogRequestId = useRef(0);
  const scopeRef = useRef(scope);
  const appliedRef = useRef(applied);
  scopeRef.current = scope;
  appliedRef.current = applied;

  useEffect(() => {
    let active = true;
    void rpcSettings({}).then(
      (loaded) => { if (active) { setConfig(loaded); setConfigError(undefined); } },
      () => { if (active) { setConfig(defaultRecapSettings); setConfigError(t.loadError); } },
    );
    return () => { active = false; };
  }, [rpcSettings, t.loadError]);

  const loadCatalog = useCallback(async (provider: string, refresh?: () => Promise<{ acknowledged: boolean }>) => {
    const current = ++catalogRequestId.current;
    let next: ModelCatalog | undefined;
    let error: typeof catalogError;
    setLoadingCatalog(true);
    try {
      if ((await refresh?.())?.acknowledged === false) error = { source: "refreshError" };
    } catch (e) { error = { source: "refreshError", detail: String(e) }; }
    if (current !== catalogRequestId.current) return;
    try { next = await rpcModels({ provider }); } catch (e) { error = { source: "catalogError", detail: String(e) }; }
    if (current !== catalogRequestId.current) return;
    setCatalog(next);
    setCatalogError(error);
    setLoadingCatalog(false);
  }, [rpcModels]);

  useEffect(() => {
    if (config?.customModel) void loadCatalog(config.provider);
  }, [config?.customModel, config?.provider, loadCatalog]);

  const refreshList = useCallback(async (nextScope: ScopeFilter, nextQuery: string) => {
    if (!connected) { setResult(undefined); return; }
    const current = ++requestId.current;
    try {
      const next = await rpcSearch({
        query: nextQuery,
        scope: nextScope === "all" ? undefined : { kind: nextScope },
      });
      if (current === requestId.current) {
        setResult(next);
        setListError(undefined);
        setDeleting(undefined);
      }
    } catch (e) {
      if (current === requestId.current) {
        setResult(undefined);
        setListError(String(e));
      }
    }
  }, [connected, rpcSearch]);

  useEffect(() => { void refreshList(scope, applied); }, [refreshList, scope, applied]);

  async function updateConfig(patch: Partial<RecapSettings>) {
    if (!config || savingConfig) return;
    setSavingConfig(true);
    setConfigError(undefined);
    try {
      const updated = await rpcSettings(patch);
      setConfig(updated);
      if (patch.retentionDays !== undefined) void refreshList(scopeRef.current, appliedRef.current);
    } catch {
      setConfigError(t.saveError);
    } finally {
      setSavingConfig(false);
    }
  }

  async function handleDelete(id: string) {
    if (!result?.generation || busy) return;
    setBusy(true);
    setNotice(undefined);
    try {
      const outcome = await rpcDelete({ generation: result.generation, id });
      if (outcome.status === "deleted") setNotice({ tone: "success", text: t.deleted });
      else if (outcome.status === "conflict") setNotice({ tone: "warning", text: t.conflict });
      else setNotice({ tone: "warning", text: t.notFound });
      void refreshList(scopeRef.current, appliedRef.current);
    } catch (e) {
      setNotice({ tone: "danger", text: String(e) });
    } finally {
      setBusy(false);
    }
  }

  function scopeBadge(item: SearchResult["recaps"][number]) {
    const map = item.scope.kind === "project" ? projectNames : workspaceNames;
    const name = map[item.scope.id];
    const kindLabel = t.scopes[item.scope.kind];
    return name ? `${kindLabel} · ${name}` : `${kindLabel} · ${item.scope.id}`;
  }

  function formatDate(ms: number) {
    return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
  }

  const selectedModel = catalog?.models.find((item) => item.id === config?.model);
  const listed = !loadingCatalog && catalog && !catalog.error;
  const missingModel = Boolean(listed && config?.provider && config.model && !selectedModel);
  const missingThinking = Boolean(listed && selectedModel && config?.thinkingOptionId &&
    !selectedModel.thinkingOptions.some((item) => item.id === config.thinkingOptionId));

  return <>
    <Section theme={theme} title={t.settingsTitle}>
      {!config ? <SettingRow theme={theme} compact={compact} description={t.loading} /> : <>
        <SwitchRow theme={theme} compact={compact} title={t.enabledTitle} description={t.enabledHint}
          value={config.enabled} disabled={savingConfig} onToggle={() => void updateConfig({ enabled: !config.enabled })} />
        <SwitchRow theme={theme} compact={compact} title={t.autoTitle} description={t.autoHint}
          value={config.autoOnArchive} disabled={savingConfig || !config.enabled}
          onToggle={() => void updateConfig({ autoOnArchive: !config.autoOnArchive })} />
        <SwitchRow theme={theme} compact={compact} title={t.indexTitle} description={t.indexHint}
          value={config.startupIndex} disabled={savingConfig || !config.enabled}
          onToggle={() => void updateConfig({ startupIndex: !config.startupIndex })} />
        <SettingRow theme={theme} compact={compact} title={t.retentionTitle} description={t.retentionHint}
          control={<Segmented<`${RecapRetentionDays}`> theme={theme} value={`${config.retentionDays}`} disabled={savingConfig}
            options={([30, 60, 90] as const).map((days) => ({ value: `${days}` as `${RecapRetentionDays}`, label: t.days(days) }))}
            onChange={(value) => void updateConfig({ retentionDays: Number(value) as RecapRetentionDays })} />} />
      </>}
      {configError && <SettingRow theme={theme} compact={compact}><Banner theme={theme} tone="danger" text={configError} /></SettingRow>}
    </Section>
    {config && <Section theme={theme} title={t.cliTitle}
      trailing={<ActionButton theme={theme} variant="subtle" size="sm" label={t.refresh} disabled={loadingCatalog || !config.customModel}
        onPress={() => void loadCatalog(config.provider, () => paseo.providers.refresh(config.provider ? { providers: [config.provider] } : undefined))} />}>
      <SwitchRow theme={theme} compact={compact} title={t.customModelTitle} description={t.customModelHint}
        value={config.customModel} disabled={savingConfig}
        onToggle={() => void updateConfig({ customModel: !config.customModel })} />
      <SwitchRow theme={theme} compact={compact} title={t.disableThinkingTitle} description={t.disableThinkingHint}
        value={config.disableThinking} disabled={savingConfig}
        onToggle={() => void updateConfig({ disableThinking: !config.disableThinking })} />
      {config.customModel && <>
        <SettingRow theme={theme} compact={compact} title={t.providerLabel}>
          {(config.provider || Boolean(catalog?.providers.length)) && <OptionPicker theme={theme} title={t.providerLabel} labels={t.picker}
            value={config.provider} disabled={savingConfig || !catalog?.providers.length}
            options={(catalog?.providers ?? []).map((providerId) => {
              const unsupported = catalog?.unsupportedProviders.includes(providerId);
              const label = catalog?.providerLabels[providerId] || providerId;
              return {
                value: providerId, provider: providerId, label: unsupported ? `${label} ${t.unsupported}` : label,
                description: unsupported ? t.unsupportedHint : undefined, disabled: unsupported,
              };
            })}
            onSelect={(provider) => void updateConfig({ provider, model: "", thinkingOptionId: "" })} />}
          {loadingCatalog ? <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{t.loadingModels}</Text>
            : catalogError ? <Banner theme={theme} tone="danger" text={t[catalogError.source](catalogError.detail ?? t.refreshDeclined)} /> : undefined}
          {!loadingCatalog && catalog?.providers.length === 0 && <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{t.noProviders}</Text>}
          {catalog?.unsupportedProviders.includes(config.provider) && <Banner theme={theme} tone="warning" text={t.unsupportedSelected} />}
        </SettingRow>
        {config.provider ? <SettingRow theme={theme} compact={compact} title={t.modelLabel}>
          <OptionPicker theme={theme} title={t.modelLabel} labels={t.picker}
            value={config.model} disabled={savingConfig || loadingCatalog || !catalog?.models.length}
            options={(catalog?.models ?? []).map((item) => ({ value: item.id, label: item.label, description: item.label === item.id ? undefined : item.id }))}
            onSelect={(model) => void updateConfig({
              model, thinkingOptionId: catalog?.models.find((item) => item.id === model)?.defaultThinkingOptionId ?? "",
            })} />
          {!loadingCatalog && catalog?.error && <Banner theme={theme} tone="warning" text={catalog.error} />}
          {listed && catalog.models.length === 0 && <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{t.noModels}</Text>}
          {missingModel && <Banner theme={theme} tone="warning" text={t.missingModel} />}
        </SettingRow> : undefined}
        {!config.disableThinking && config.model ? <SettingRow theme={theme} compact={compact} title={t.thinkingLabel}>
          <OptionPicker theme={theme} title={t.thinkingLabel} labels={t.picker}
            value={config.thinkingOptionId} disabled={savingConfig || loadingCatalog}
            options={[{ value: "", label: t.defaultThinking }, ...(selectedModel?.thinkingOptions ?? []).map((item) => ({ value: item.id, label: item.label }))]}
            onSelect={(thinkingOptionId) => void updateConfig({ thinkingOptionId })} />
          {missingThinking && <Banner theme={theme} tone="warning" text={t.missingThinking} />}
        </SettingRow> : undefined}
      </>}
    </Section>}
    {!connected ? <Banner theme={theme} tone="warning" text={t.connect} /> : <Section theme={theme} title={t.listTitle}
      trailing={<ActionButton theme={theme} variant="subtle" size="sm" label={t.refresh} disabled={busy} onPress={() => void refreshList(scope, applied)} />}>
      <SettingRow key="scope" theme={theme} compact={compact} title={t.scope}
        control={<Segmented<ScopeFilter> theme={theme} value={scope} disabled={busy}
          options={[{ value: "all", label: t.all }, { value: "project", label: t.project }, { value: "workspace", label: t.workspace }]}
          onChange={(next) => { setScope(next); setNotice(undefined); }} />} />
      <SettingRow key="search" theme={theme} compact={compact} title={t.search}>
        <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
          <Field theme={theme} value={query} maxLength={200} accessibilityLabel={t.search} placeholder={t.searchPlaceholder}
            onChangeText={setQuery} onSubmitEditing={() => { setApplied(query); setNotice(undefined); }} style={{ flex: compact ? undefined : 1 }} />
          <ActionButton theme={theme} variant="secondary" size="md" label={t.search} onPress={() => { setApplied(query); setNotice(undefined); }} />
        </View>
        {notice && <Banner theme={theme} tone={notice.tone} text={notice.text} />}
        {listError && <Banner theme={theme} tone="danger" text={t.listError(listError)} />}
        {!result && !listError && <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{t.listLoading}</Text>}
        {result && <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>
          {result.total ? t.summary(result.total, result.recaps.length, result.truncated) : t.empty}
        </Text>}
      </SettingRow>
      {result?.recaps.map((item) => <SettingRow key={item.id} theme={theme} compact={compact}>
        <Row>
          <Badge theme={theme} singleLine label={scopeBadge(item)} />
          <Badge theme={theme} label={t.origin[item.origin]} />
          <Badge theme={theme} label={formatDate(item.createdAtMs)} />
        </Row>
        <Text style={{ color: colors.foreground, fontSize: font(theme), fontWeight: "600" }}>{item.title}</Text>
        <Text style={{ color: colors.foreground, fontSize: 13, lineHeight: 20 }}>{item.summary}</Text>
        {item.files.length > 0 && <Row>{item.files.map((file) => <Badge key={file} theme={theme} singleLine label={file} />)}</Row>}
        <Row>
          {deleting === item.id ? <>
            <ActionButton theme={theme} variant="danger" size="sm" label={t.confirmDelete} disabled={busy} onPress={() => void handleDelete(item.id)} />
            <ActionButton theme={theme} variant="subtle" size="sm" label={t.cancel} disabled={busy} onPress={() => setDeleting(undefined)} />
          </> : <ActionButton theme={theme} variant="danger" size="sm" label={t.remove} disabled={busy} onPress={() => setDeleting(item.id)} />}
        </Row>
      </SettingRow>)}
    </Section>}
  </>;
}
