import {
  AUTH_KEY,
  FLOW_KEY,
  FLOW_RUN_KEY,
  STORAGE_KEY,
  SYNC_KEY,
  UI_STATE_KEY,
  assertMergeFlow,
  mergeRequestStatus,
  nextMergeFlowBranch,
  normalizeBaseUrl,
  permissionPattern,
  previousMergeFlowBranch,
  safeMessage,
  searchMatchScore,
  serviceBaseFromLoginUrl,
} from "../shared.js";

const status = document.querySelector("#status");
const projectSelect = document.querySelector("#project");
const sourceSelect = document.querySelector("#source-branch");
const targetSelect = document.querySelector("#target-branch");
const mergeRequestTitle = document.querySelector("#mr-title");
const jobSelect = document.querySelector("#job");
const stageView = document.querySelector("#stage-view");
const stageViewContent = document.querySelector("#stage-view-content");
const projectOptions = document.querySelector("#project-options");
const sourceOptions = document.querySelector("#source-branch-options");
const targetOptions = document.querySelector("#target-branch-options");
const jobOptions = document.querySelector("#job-options");
const mergeRequestList = document.querySelector("#merge-request-list");
const mergeRequestCount = document.querySelector("#merge-request-count");
const branchCompare = document.querySelector("#branch-compare");
const branchCompareList = document.querySelector("#branch-compare-list");
const branchCompareCount = document.querySelector("#branch-compare-count");
const flowList = document.querySelector("#flow-list");
const flowNameInput = document.querySelector("#flow-name");
const flowProjectSelect = document.querySelector("#flow-project");
const flowProjectOptions = document.querySelector("#flow-project-options");
const flowSteps = document.querySelector("#flow-steps");
let projects = [];
let branches = [];
let jobs = [];
let mergeRequests = [];
let mergeStatusPollId = 0;
const MERGE_STATUS_POLL_MS = 1_500;
const MERGE_STATUS_MAX_POLLS = 20;
let lastAutomaticMergeRequestTitle = "";
let branchCompareRequestId = 0;
let stageViewRequestId = 0;
let stagePollId = 0;
let stagePollJobUrl = "";
let latestStageRuns = [];
let latestStageJobUrl = "";
let stageViewDom = null;
let trackedBuild = null;
let autoSyncInProgress = false;
let lastPersistedUiState = {};
let storedStateLoaded = false;
let settingsWritePromise = Promise.resolve();
let flowBranches = [];
let flows = [];
let currentFlow = null;
let deleteFlowTimer = 0;
let flowBranchRequestId = 0;
let flowFieldId = 0;
let latestFlowRun = null;
const activeLoginServices = new Set();
const searchSelectData = new Map();
const persistedControlIds = [
  "mr-title",
  "mr-description",
  "squash",
  "remove-source",
];
const settingControlIds = [
  "gitlab-login-url",
  "gitlab-username",
  "gitlab-password",
  "jenkins-login-url",
  "jenkins-username",
  "jenkins-password",
];

document.querySelectorAll(".tab").forEach((button) => {
  button.addEventListener("click", () => {
    activateTab(button.dataset.tab);
    persistUiState();
  });
});
const SEARCH_SELECT_CHANGE_EVENT = "search-select-change";

projectSelect.addEventListener(SEARCH_SELECT_CHANGE_EVENT, loadBranches);
flowProjectSelect.addEventListener(SEARCH_SELECT_CHANGE_EVENT, changeFlowProject);
flowList.addEventListener("click", handleFlowListAction);
flowNameInput.addEventListener("input", saveFlows);
flowSteps.addEventListener("input", saveFlows);
flowSteps.addEventListener(SEARCH_SELECT_CHANGE_EVENT, saveFlows);
flowSteps.addEventListener("click", removeFlowStep);
projectSelect.addEventListener("input", () => {
  clearBranches();
  clearMergeRequests();
});
jobSelect.addEventListener(SEARCH_SELECT_CHANGE_EVENT, updateSelectedJob);
jobSelect.addEventListener("input", hideStageView);
[sourceSelect, targetSelect].forEach((input) => {
  input.addEventListener(SEARCH_SELECT_CHANGE_EVENT, () => {
    autoFillMergeFlowBranch(input);
    updateDefaultMergeRequestTitle();
    loadBranchComparison();
  });
  input.addEventListener("input", () => {
    updateDefaultMergeRequestTitle();
    if (!selectedBranchPair()) clearBranchComparison();
  });
});
mergeRequestTitle.addEventListener("input", () => {
  if (!mergeRequestTitle.value.trim()) updateDefaultMergeRequestTitle();
});
mergeRequestList.addEventListener("click", handleMergeRequestAction);
[projectSelect, sourceSelect, targetSelect, jobSelect, flowProjectSelect].forEach(setupSearchSelect);
[projectSelect, sourceSelect, targetSelect, jobSelect].forEach((input) => {
  input.addEventListener("input", persistUiState);
  input.addEventListener(SEARCH_SELECT_CHANGE_EVENT, persistUiState);
});
persistedControlIds.forEach((id) => {
  document.querySelector(`#${id}`).addEventListener("input", persistUiState);
});
settingControlIds.forEach((id) => {
  document.querySelector(`#${id}`).addEventListener("input", persistSettings);
});
window.addEventListener("pagehide", () => {
  persistUiState();
  persistSettings();
});
document.querySelector("#create-mr").addEventListener("click", createMergeRequest);
document.querySelector("#trigger-build").addEventListener("click", triggerBuild);
document.querySelector("#open-jenkins").addEventListener("click", openJenkins);
document.querySelector("#new-flow").addEventListener("click", newFlow);
document.querySelector("#delete-flow").addEventListener("click", deleteFlow);
document.querySelector("#add-flow-step").addEventListener("click", addFlowStep);
document.querySelector("#save-flow").addEventListener("click", closeFlowEditor);
document.querySelector("#close-flow-edit").addEventListener("click", closeFlowEditor);
document.querySelector("#test-connections").addEventListener("click", testConnections);
document.querySelector("#login-gitlab").addEventListener("click", () => login("gitlab"));
document.querySelector("#login-jenkins").addEventListener("click", () => login("jenkins"));

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes[AUTH_KEY]) {
    refreshAuthStatus();
    handleAuthenticationChange(changes[AUTH_KEY].newValue);
    const previousAuth = changes[AUTH_KEY].oldValue ?? {};
    const currentAuth = changes[AUTH_KEY].newValue ?? {};
    const becameAuthenticated = Object.entries(currentAuth).some(
      ([service, state]) => state?.authenticated && !previousAuth[service]?.authenticated
    );
    if (becameAuthenticated) {
      runAutomaticSync();
    }
  }
  if (areaName === "local" && changes[SYNC_KEY]) refreshLastSync();
  if (areaName === "local" && changes[FLOW_RUN_KEY]) {
    const wasRunning = latestFlowRun?.status === "running";
    const run = changes[FLOW_RUN_KEY].newValue;
    latestFlowRun = run ?? null;
    renderFlowList();
    if (wasRunning && run?.status === "success") showStatus("Flow đã hoàn tất.", "success");
    if (wasRunning && run?.status === "error") showStatus(`Flow dừng: ${run.error}`, "error");
  }
});

init();

async function init() {
  const stored = await chrome.storage.local.get([STORAGE_KEY, UI_STATE_KEY, FLOW_KEY, FLOW_RUN_KEY]);
  const settings = stored[STORAGE_KEY];
  const uiState = stored[UI_STATE_KEY];
  flows = normalizeFlows(stored[FLOW_KEY]);
  latestFlowRun = stored[FLOW_RUN_KEY] ?? null;
  populateSettings(settings);
  restoreUiState(uiState);
  storedStateLoaded = true;
  renderFlowList();
  await Promise.all([refreshAuthStatus(), refreshLastSync()]);

  if (!settings?.gitlabLoginUrl && !settings?.jenkinsLoginUrl) {
    activateTab("settings");
    showStatus("Hãy cấu hình GitLab hoặc Jenkins để bắt đầu.");
  } else {
    activateTab(uiState?.activeTab || "gitlab");
  }
  startAutomaticSync(uiState);
}

function activateTab(name) {
  closeAllSearchOptions();
  document.querySelectorAll(".tab").forEach((tab) => {
    const active = tab.dataset.tab === name;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", String(active));
  });
  document.querySelector("#gitlab-panel").classList.toggle("hidden", name !== "gitlab");
  document.querySelector("#jenkins-panel").classList.toggle("hidden", name !== "jenkins");
  document.querySelector("#flow-panel").classList.toggle("hidden", name !== "flow");
  document.querySelector("#settings-panel").classList.toggle("hidden", name !== "settings");
  showStatus("");
  // The badge reports a finished run while the popup is closed; viewing the Flow tab acknowledges it.
  if (name === "flow" && latestFlowRun?.status !== "running") void chrome.action.setBadgeText({ text: "" });
  if (name === "settings") refreshAuthStatus();
}

async function loadBranches() {
  clearBranches();
  if (!projectSelect.value.trim()) return;
  let project;
  try {
    project = requireListedValue(
      projectSelect,
      projects,
      (item) => item.path_with_namespace,
      "Project không tồn tại. Hãy chọn project trong danh sách."
    );
  } catch {
    return;
  }
  setSearchLoading(sourceSelect, "Đang tải…");
  setSearchLoading(targetSelect, "Đang tải…");
  stopMergeStatusPolling();
  renderMergeRequestMessage("Đang tải merge request…");

  try {
    const [branchResult, mergeRequestResult] = await Promise.all([
      sendMessage({ type: "GET_BRANCHES", projectId: project.id }),
      sendMessage({ type: "GET_MERGE_REQUESTS", projectId: project.id }),
    ]);
    branches = branchResult;
    fillSearchOptions(sourceSelect, sourceOptions, branches, (item) => item.name, "Chọn source");
    fillSearchOptions(targetSelect, targetOptions, branches, (item) => item.name, "Chọn target");
    updateDefaultMergeRequestTitle();
    showMergeRequests(project.id, mergeRequestResult);
  } catch (error) {
    clearBranches();
    clearMergeRequests("Không tải được merge request.");
    showStatus(safeMessage(error), "error");
  }
}

async function createMergeRequest() {
  const button = document.querySelector("#create-mr");
  await runBusy(button, async () => {
    const project = requireListedValue(
      projectSelect,
      projects,
      (item) => item.path_with_namespace,
      "Project không tồn tại. Hãy chọn project trong danh sách."
    );
    const sourceBranch = requireListedValue(
      sourceSelect,
      branches,
      (item) => item.name,
      "Source branch không tồn tại. Hãy chọn branch trong danh sách."
    );
    const targetBranch = requireListedValue(
      targetSelect,
      branches,
      (item) => item.name,
      "Target branch không tồn tại. Hãy chọn branch trong danh sách."
    );
    assertMergeFlow(sourceBranch.name, targetBranch.name);
    const mergeRequest = await sendMessage({
      type: "CREATE_MERGE_REQUEST",
      payload: {
        projectId: project.id,
        sourceBranch: sourceBranch.name,
        targetBranch: targetBranch.name,
        title: mergeRequestTitle.value,
        description: document.querySelector("#mr-description").value,
        squash: document.querySelector("#squash").checked,
        removeSourceBranch: document.querySelector("#remove-source").checked,
      },
    });
    showStatus(`Đã tạo merge request !${mergeRequest.iid}.`, "success");
    await loadMergeRequests(project.id);
  }, 3_000);
}

async function loadMergeRequests(projectId) {
  stopMergeStatusPolling();
  renderMergeRequestMessage("Đang tải merge request…");
  try {
    showMergeRequests(projectId, await sendMessage({ type: "GET_MERGE_REQUESTS", projectId }));
  } catch (error) {
    renderMergeRequestMessage("Không tải được merge request.", true);
    throw error;
  }
}

function showMergeRequests(projectId, items) {
  mergeRequests = items;
  renderMergeRequests(mergeRequests);
  startMergeStatusPolling(projectId);
}

function startMergeStatusPolling(projectId) {
  stopMergeStatusPolling();
  const pollId = mergeStatusPollId;
  let attempts = 0;

  const poll = async () => {
    if (pollId !== mergeStatusPollId) return;
    const pending = mergeRequests.filter((item) => mergeRequestStatus(item).pending);
    if (!pending.length || attempts >= MERGE_STATUS_MAX_POLLS) return;
    attempts += 1;
    try {
      const updates = await Promise.all(pending.map((item) =>
        sendMessage({ type: "GET_MERGE_REQUEST", projectId, mergeRequestIid: item.iid })
      ));
      if (pollId !== mergeStatusPollId) return;
      const updatesByIid = new Map(updates.map((item) => [String(item.iid), item]));
      mergeRequests = mergeRequests.map((item) => ({ ...item, ...updatesByIid.get(String(item.iid)) }));
      renderMergeRequests(mergeRequests);
    } catch {
      // Lỗi tạm thời: giữ trạng thái cũ, lượt sau thử lại.
    }
    setTimeout(poll, MERGE_STATUS_POLL_MS);
  };

  setTimeout(poll, MERGE_STATUS_POLL_MS);
}

function stopMergeStatusPolling() {
  mergeStatusPollId += 1;
}

function clearMergeRequests(message = "Chọn project để xem merge request.") {
  stopMergeStatusPolling();
  mergeRequests = [];
  mergeRequestCount.textContent = "";
  renderMergeRequestMessage(message);
}

function renderMergeRequestMessage(message, isError = false) {
  mergeRequestCount.textContent = "";
  const element = document.createElement("p");
  element.className = `merge-request-empty${isError ? " error" : ""}`;
  element.textContent = message;
  mergeRequestList.replaceChildren(element);
}

function renderMergeRequests(items) {
  mergeRequestCount.textContent = `${items.length} cần xử lý`;
  if (!items.length) {
    renderMergeRequestMessage("Không có merge request cần merge.");
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const item of items) {
    const card = document.createElement("article");
    card.className = "merge-request-item";

    const top = document.createElement("div");
    top.className = "merge-request-top";
    const title = document.createElement("span");
    title.className = "merge-request-title";
    title.textContent = `!${item.iid} ${item.title}`;
    const state = document.createElement("span");
    const mergeStatus = mergeRequestStatus(item);
    state.className = `merge-request-state ${mergeStatus.tone}`;
    state.textContent = mergeStatus.label;
    top.append(title, state);

    const meta = document.createElement("div");
    meta.className = "merge-request-meta";
    const branchesText = document.createElement("span");
    branchesText.textContent = `${item.source_branch} → ${item.target_branch}`;
    meta.append(branchesText);

    const commits = Array.isArray(item.commits) ? item.commits : [];
    const commitSection = document.createElement("section");
    commitSection.className = "merge-request-commit-section";
    const commitHeading = document.createElement("p");
    commitHeading.className = "merge-request-commit-heading";
    commitHeading.textContent = `Commits (${commits.length})`;
    const commitList = document.createElement("div");
    commitList.className = "merge-request-commit-list";
    if (item.commitsError) {
      const error = document.createElement("p");
      error.className = "merge-request-commit-empty error";
      error.textContent = item.commitsError;
      commitList.append(error);
    } else if (!commits.length) {
      const empty = document.createElement("p");
      empty.className = "merge-request-commit-empty";
      empty.textContent = "Không có commit.";
      commitList.append(empty);
    } else {
      commits.forEach((commit) => commitList.append(createCommitElement(commit)));
    }
    commitSection.append(commitHeading, commitList);

    const actions = document.createElement("div");
    actions.className = "merge-request-actions";
    const mergeButton = mergeRequestActionButton("merge", "Merge", item.iid);
    mergeButton.disabled = !mergeStatus.canMerge;
    if (!mergeStatus.canMerge) mergeButton.title = mergeStatus.label;
    actions.append(
      mergeButton,
      mergeRequestActionButton("close", "Close", item.iid, "danger")
    );
    if (item.web_url) actions.append(mergeRequestActionButton("view", "Xem GitLab", item.iid, "secondary"));

    card.append(top, meta, commitSection, actions);
    fragment.append(card);
  }
  mergeRequestList.replaceChildren(fragment);
}

function mergeRequestActionButton(action, label, iid, variant = "") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `btn small${variant ? ` ${variant}` : ""}`;
  button.dataset.action = action;
  button.dataset.iid = String(iid);
  button.textContent = label;
  return button;
}

async function handleMergeRequestAction(event) {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const mergeRequest = mergeRequests.find((item) => String(item.iid) === button.dataset.iid);
  if (!mergeRequest) return;

  if (button.dataset.action === "view") {
    await openServiceUrl(mergeRequest.web_url);
    return;
  }

  const project = findListedValue(projectSelect.value, projects, (item) => item.path_with_namespace);
  if (!project) {
    showStatus("Project không còn được chọn.", "error");
    return;
  }

  await runBusy(button, async () => {
    const action = button.dataset.action;
    const result = await sendMessage({
      type: action === "merge" ? "MERGE_MERGE_REQUEST" : "CLOSE_MERGE_REQUEST",
      projectId: project.id,
      mergeRequestIid: mergeRequest.iid,
    });
    showStatus(
      action === "merge" ? `Đã merge !${result.iid}.` : `Đã đóng merge request !${result.iid}.`,
      "success"
    );
    await loadMergeRequests(project.id);
  }, 3_000);
}

async function updateSelectedJob() {
  if (!jobSelect.value.trim()) return;
  try {
    const job = requireListedValue(
      jobSelect,
      jobs,
      (item) => item.path,
      "Jenkins job không tồn tại. Hãy chọn job trong danh sách."
    );
    trackedBuild = null;
    startStagePolling(job);
  } catch {
    // Validation is shown by requireListedValue.
  }
}

async function loadStageView(job) {
  const requestId = ++stageViewRequestId;
  stageView.classList.remove("hidden");
  document.querySelector("#jenkins-panel").classList.add("has-stage-view");
  if (!stageViewContent.childElementCount) renderStageViewMessage("Đang tải Stage View…");
  try {
    const runs = await sendMessage({ type: "GET_JENKINS_STAGE_VIEW", jobUrl: job.url });
    if (requestId !== stageViewRequestId) return null;
    latestStageRuns = runs;
    latestStageJobUrl = job.url;
    renderStageView(runs);
    return runs;
  } catch (error) {
    if (requestId !== stageViewRequestId) return null;
    const message = safeMessage(error);
    if (!stageViewDom && stageViewContent.textContent !== message) renderStageViewMessage(message, true);
    return null;
  }
}

function hideStageView() {
  stageViewRequestId += 1;
  stopStagePolling();
  latestStageRuns = [];
  latestStageJobUrl = "";
  stageViewDom = null;
  trackedBuild = null;
  stageView.classList.add("hidden");
  document.querySelector("#jenkins-panel").classList.remove("has-stage-view");
  stageViewContent.replaceChildren();
}

function startStagePolling(job) {
  stopStagePolling();
  const pollId = stagePollId;
  stagePollJobUrl = job.url;
  document.querySelector("#stage-live").classList.remove("hidden");

  const poll = async () => {
    if (pollId !== stagePollId) return;
    const runs = await loadStageView(job);
    if (pollId !== stagePollId) return;
    updateTrackedBuild(job, runs);
    setTimeout(poll, 1_000);
  };

  poll();
}

function stopStagePolling() {
  stagePollId += 1;
  stagePollJobUrl = "";
  document.querySelector("#stage-live").classList.add("hidden");
}

function updateTrackedBuild(job, runs) {
  if (!trackedBuild || trackedBuild.jobUrl !== job.url) return;
  const latestRun = runs?.[0];
  if (!latestRun) {
    showStatus("Đang chờ Jenkins bắt đầu build…");
    return;
  }
  const currentRunKey = pipelineRunKey(latestRun);
  trackedBuild.detected = trackedBuild.detected || (trackedBuild.baselineRunKey
    ? currentRunKey !== trackedBuild.baselineRunKey
    : Number(latestRun.startTimeMillis) >= trackedBuild.triggeredAt - 2_000);
  if (!trackedBuild.detected) {
    showStatus("Đang chờ Jenkins bắt đầu build…");
    return;
  }
  if (isTerminalPipelineStatus(latestRun.status)) {
    const successful = latestRun.status === "SUCCESS";
    showStatus(
      `${latestRun.name || currentRunKey} đã kết thúc: ${latestRun.status}.`,
      successful ? "success" : "error"
    );
    trackedBuild = null;
    return;
  }
  const activeStage = (latestRun.stages ?? []).find((stage) => stage.status === "IN_PROGRESS");
  showStatus(
    `${latestRun.name || currentRunKey}: ${activeStage ? `đang chạy ${activeStage.name}` : latestRun.status || "IN_PROGRESS"}.`
  );
}

function pipelineRunKey(run) {
  return String(run?.id ?? run?.name ?? "");
}

function isTerminalPipelineStatus(statusName) {
  return ["SUCCESS", "FAILED", "ABORTED", "UNSTABLE", "NOT_BUILT"].includes(String(statusName));
}

function renderStageViewMessage(message, isError = false) {
  stageViewDom = null;
  const element = document.createElement("p");
  element.className = `stage-view-message${isError ? " error" : ""}`;
  element.textContent = message;
  stageViewContent.replaceChildren(element);
}

function renderStageView(runs) {
  const stageNames = [];
  for (const run of runs) {
    for (const stage of run.stages ?? []) {
      if (!stageNames.includes(stage.name)) stageNames.push(stage.name);
    }
  }
  if (!runs.length || !stageNames.length) {
    const message = "Job chưa có dữ liệu Pipeline Stage View.";
    if (stageViewContent.textContent !== message) renderStageViewMessage(message);
    return;
  }

  const structureKey = JSON.stringify({
    stageNames,
    runs: runs.map(pipelineRunKey),
  });
  if (stageViewDom?.structureKey === structureKey) {
    updateStageViewDom(runs, stageNames);
    return;
  }

  const table = document.createElement("table");
  table.className = "stage-table";
  const head = document.createElement("thead");
  const headerRow = document.createElement("tr");
  headerRow.append(createStageCell("th", "Build", "build-column"));
  for (const name of stageNames) headerRow.append(createStageCell("th", name));
  head.append(headerRow);
  table.append(head);

  const body = document.createElement("tbody");
  const averageRow = document.createElement("tr");
  averageRow.className = "stage-average";
  const averageTotal = createStageCell("th", "");
  averageRow.append(averageTotal);
  const averageCells = new Map();
  for (const name of stageNames) {
    const cell = createStageCell("td", "");
    averageCells.set(name, cell);
    averageRow.append(cell);
  }
  body.append(averageRow);

  const runRows = new Map();
  for (const run of runs) {
    const row = document.createElement("tr");
    const runHeader = createStageCell("th", run.name || `#${run.id}`);
    const runStatus = document.createElement("span");
    runStatus.className = "stage-run-status";
    const runTime = document.createElement("span");
    runTime.className = "stage-run-time";
    runHeader.append(runStatus, runTime);
    row.append(runHeader);

    const cells = new Map();
    for (const name of stageNames) {
      const cell = createStageCell("td", "", "stage-cell not-executed");
      cells.set(name, cell);
      row.append(cell);
    }
    runRows.set(pipelineRunKey(run), { status: runStatus, time: runTime, cells });
    body.append(row);
  }
  table.append(body);
  stageViewContent.replaceChildren(table);
  stageViewDom = { structureKey, averageTotal, averageCells, runRows };
  updateStageViewDom(runs, stageNames);
}

function updateStageViewDom(runs, stageNames) {
  stageViewDom.averageTotal.textContent = `TB ${formatDuration(average(runs.map((run) => run.durationMillis)))}`;
  for (const name of stageNames) {
    const durations = runs
      .map((run) => (run.stages ?? []).find((stage) => stage.name === name)?.durationMillis)
      .filter(Number.isFinite);
    stageViewDom.averageCells.get(name).textContent = formatDuration(average(durations));
  }

  for (const run of runs) {
    const row = stageViewDom.runRows.get(pipelineRunKey(run));
    if (!row) continue;
    row.status.textContent = run.status || "UNKNOWN";
    row.time.textContent = formatBuildTime(run.startTimeMillis);
    row.time.title = `Thời gian chạy: ${formatDuration(run.durationMillis)}`;
    for (const name of stageNames) {
      const stage = (run.stages ?? []).find((item) => item.name === name);
      updateStageCell(row.cells.get(name), stage);
    }
  }
}

function updateStageCell(cell, stage) {
  const statusName = String(stage?.status ?? "NOT_EXECUTED").toLowerCase().replaceAll("_", "-");
  cell.className = `stage-cell ${statusName}`;
  cell.textContent = formatStageCell(stage);
  cell.title = stage?.status || "NOT_EXECUTED";
}

function formatStageCell(stage) {
  if (!stage) return "—";
  const duration = formatDuration(stage.durationMillis);
  if (stage.status === "IN_PROGRESS") return `Đang chạy · ${duration}`;
  if (stage.status === "FAILED") return `Lỗi · ${duration}`;
  if (stage.status === "ABORTED") return `Đã dừng · ${duration}`;
  if (stage.status === "PAUSED_PENDING_INPUT") return `Đang chờ · ${duration}`;
  return duration;
}

function createStageCell(tagName, text, className = "") {
  const cell = document.createElement(tagName);
  cell.className = className;
  cell.textContent = text;
  return cell;
}

function average(values) {
  const numbers = values.filter(Number.isFinite);
  return numbers.length ? numbers.reduce((total, value) => total + value, 0) / numbers.length : 0;
}

function formatBuildTime(startTimeMillis) {
  const start = Number(startTimeMillis);
  return Number.isFinite(start) && start > 0 ? new Date(start).toLocaleString("vi-VN") : "";
}

function formatDuration(milliseconds) {
  const value = Math.max(0, Number(milliseconds) || 0);
  if (value < 1000) return `${Math.round(value)}ms`;
  if (value < 60_000) return `${Math.round(value / 1000)}s`;
  const minutes = Math.floor(value / 60_000);
  const seconds = Math.round((value % 60_000) / 1000);
  return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

async function triggerBuild() {
  const button = document.querySelector("#trigger-build");
  await runBusy(button, async () => {
    const job = requireListedValue(
      jobSelect,
      jobs,
      (item) => item.path,
      "Jenkins job không tồn tại. Hãy chọn job trong danh sách."
    );
    const baselineRunKey = latestStageJobUrl === job.url ? pipelineRunKey(latestStageRuns[0]) : "";
    const triggeredAt = Date.now();
    await sendMessage({
      type: "TRIGGER_BUILD",
      jobUrl: job.url,
      parameters: "",
    });
    showStatus(`Đã đưa ${job.path} vào Jenkins queue.`, "success");
    trackedBuild = { jobUrl: job.url, baselineRunKey, triggeredAt, detected: false };
    if (stagePollJobUrl !== job.url) startStagePolling(job);
  }, 3_000);
}

async function openJenkins() {
  try {
    const job = jobSelect.value.trim()
      ? requireListedValue(
        jobSelect,
        jobs,
        (item) => item.path,
        "Jenkins job không tồn tại. Hãy chọn job trong danh sách."
      )
      : null;
    const url = job?.url ?? serviceBaseFromLoginUrl(normalizeBaseUrl(value("jenkins-login-url")), "jenkins");
    await openServiceUrl(url);
  } catch (error) {
    showStatus(safeMessage(error), "error");
  }
}

async function openServiceUrl(url) {
  const origin = new URL(url).origin;
  const tabs = (await chrome.tabs.query({ url: `${origin}/*` }))
    .filter((item) => item.url && new URL(item.url).origin === origin);
  const tab = tabs.find((item) => item.url === url)
    ?? tabs.sort((left, right) => (right.lastAccessed ?? 0) - (left.lastAccessed ?? 0))[0];
  if (!tab) {
    await chrome.tabs.create({ url });
    return;
  }
  await chrome.tabs.update(tab.id, tab.url === url ? { active: true } : { url, active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
}

function normalizeFlows(value) {
  if (Array.isArray(value)) return value;
  // Earlier versions kept one unnamed step list per project id.
  return Object.entries(value ?? {}).map(([projectId, steps]) => ({ id: `project-${projectId}`, name: "", projectId, steps }));
}

function createFlow(projectId = null) {
  const flow = { id: crypto.randomUUID(), name: "", projectId, steps: [] };
  flows.push(flow);
  return flow;
}

function flowProject(flow) {
  return projects.find((item) => String(item.id) === String(flow?.projectId)) ?? null;
}

function flowLabel(flow) {
  return [String(flow.name ?? "").trim(), flowProject(flow)?.path_with_namespace].filter(Boolean).join(" · ")
    || "Flow chưa đặt tên";
}

const FLOW_RUN_LABELS = { running: ["Đang chạy", "checking"], success: ["Hoàn tất", "clear"], error: ["Lỗi", "conflict"] };

function flowElement(tagName, className, text = "") {
  const element = document.createElement(tagName);
  element.className = className;
  element.textContent = text;
  return element;
}

function flowCardButton(action, label, flowId, variant = "") {
  const button = flowElement("button", `btn small${variant ? ` ${variant}` : ""}`, label);
  button.type = "button";
  button.dataset.action = action;
  button.dataset.flowId = flowId;
  return button;
}

function describeFlowStep(step) {
  const source = String(step.source ?? "").trim();
  const target = String(step.target ?? "").trim();
  const jobName = String(step.job ?? "").trim().split("/job/").at(-1);
  if (source && jobName) return `Merge ${source} → ${target} rồi build ${jobName}`;
  if (source) return `Merge ${source} → ${target}`;
  if (jobName) return `Build ${jobName}`;
  return "Bước chưa cấu hình";
}

// The last run only colours a configured step while that step is unchanged since the run.
function flowStepRun(flow, step, index) {
  const ran = latestFlowRun?.flowId === flow.id ? latestFlowRun.steps?.[index] : null;
  const unchanged = ran
    && ran.sourceBranch === String(step.source ?? "").trim()
    && ran.targetBranch === String(step.target ?? "").trim()
    && ran.jobPath === String(step.job ?? "").trim();
  return unchanged ? ran : null;
}

function createFlowStage(flow, step, index) {
  const ran = flowStepRun(flow, step, index);
  // idle = not part of the last run of this flow (or edited since).
  const item = flowElement("li", `flow-stage ${ran?.status ?? "idle"}`);
  const body = flowElement("div", "flow-stage-body");
  const title = flowElement("strong", "flow-stage-title", describeFlowStep(step));
  if (step.job) title.title = step.job;
  body.append(title);
  if (ran?.message) body.append(flowElement("span", "flow-stage-message", ran.message));
  if (ran?.status === "error") {
    const error = flowElement("div", "flow-stage-error");
    error.append(flowElement("span", "", ran.error || "Bước này bị lỗi."));
    const url = ran.failedAt === "merge" ? ran.mergeRequestUrl : ran.failedAt === "build" ? ran.buildUrl || ran.jobUrl : "";
    if (url) {
      const open = flowCardButton("open-url", ran.failedAt === "merge" ? "Mở merge request" : "Mở Jenkins", flow.id, "secondary");
      open.dataset.url = url;
      error.append(open);
    }
    body.append(error);
  }
  item.append(flowElement("span", "flow-stage-index", String(index + 1)), body);
  return item;
}

function renderFlowList() {
  if (!flows.length) {
    flowList.replaceChildren(flowElement("p", "merge-request-empty", "Chưa có flow nào. Bấm Flow mới để tạo."));
    return;
  }
  const running = latestFlowRun?.status === "running";
  flowList.replaceChildren(...flows.map((flow) => {
    const run = latestFlowRun?.flowId === flow.id ? latestFlowRun : null;
    const main = flowElement("div", "flow-card-main");
    const meta = flowElement("div", "flow-card-meta");
    meta.append(flowElement(
      "span",
      "",
      flowProject(flow)?.path_with_namespace ?? (flow.projectId ? `Project #${flow.projectId}` : "Chưa chọn project")
    ));
    if (run) {
      const [label, tone] = FLOW_RUN_LABELS[run.status] ?? [run.status, "blocked"];
      meta.append(flowElement("span", `merge-request-state ${tone}`, label), flowElement("span", "", formatBuildTime(run.startedAt)));
    }
    main.append(flowElement("strong", "flow-card-title", String(flow.name ?? "").trim() || "Flow chưa đặt tên"), meta);

    const actions = flowElement("div", "flow-card-actions");
    const runButton = flowCardButton("run", "Chạy", flow.id);
    runButton.disabled = running;
    if (running) runButton.title = "Đang có flow chạy";
    actions.append(runButton, flowCardButton("edit", "Sửa", flow.id, "secondary"));
    const header = flowElement("div", "flow-card-header");
    header.append(main, actions);

    const stages = flowElement("ol", "flow-stages");
    (flow.steps ?? []).forEach((step, index) => stages.append(createFlowStage(flow, step, index)));
    const card = flowElement("article", "flow-card");
    card.append(header, stages);
    // Errors before the first step (e.g. login) belong to no step.
    if (run?.error && !(run.steps ?? []).some((step) => step.status === "error")) {
      card.append(flowElement("p", "flow-card-error", run.error));
    }
    return card;
  }));
}

function handleFlowListAction(event) {
  const button = event.target.closest("button[data-flow-id]");
  const flow = button && flows.find((item) => item.id === button.dataset.flowId);
  if (!flow) return;
  if (button.dataset.action === "open-url") {
    openServiceUrl(button.dataset.url).catch((error) => showStatus(safeMessage(error), "error"));
  } else if (button.dataset.action === "edit") {
    openFlowEditor(flow);
  } else {
    runSavedFlow(flow, button);
  }
}

function showFlowView(view) {
  closeAllSearchOptions();
  document.querySelector("#flow-list-view").classList.toggle("hidden", view !== "list");
  document.querySelector("#flow-edit-view").classList.toggle("hidden", view !== "edit");
}

function openFlowEditor(flow, title = "Sửa flow") {
  currentFlow = flow;
  resetDeleteFlowButton();
  document.querySelector("#flow-edit-title").textContent = title;
  flowNameInput.value = flow.name ?? "";
  flowProjectSelect.value = flowProject(flow)?.path_with_namespace ?? "";
  renderFlowSteps(flow.steps?.length ? flow.steps : [{}]);
  loadFlowBranches();
  showFlowView("edit");
}

function closeFlowEditor() {
  saveFlows();
  const flow = currentFlow;
  currentFlow = null;
  // An untouched "Flow mới" should not clutter the list.
  if (flow && !flow.name.trim() && !flow.projectId && flow.steps.every((step) => !step.source && !step.target && !step.job)) {
    flows = flows.filter((item) => item !== flow);
    saveFlows();
  }
  resetDeleteFlowButton();
  renderFlowList();
  showFlowView("list");
}

function changeFlowProject() {
  const project = findListedValue(flowProjectSelect.value, projects, (item) => item.path_with_namespace);
  if (!project || !currentFlow) return;
  currentFlow.projectId = project.id;
  saveFlows();
  loadFlowBranches();
}

async function loadFlowBranches() {
  flowBranches = [];
  const requestId = ++flowBranchRequestId;
  refreshFlowStepOptions();
  if (!currentFlow?.projectId) return;
  try {
    const result = await sendMessage({ type: "GET_BRANCHES", projectId: currentFlow.projectId });
    if (requestId !== flowBranchRequestId) return;
    flowBranches = result;
    refreshFlowStepOptions();
  } catch (error) {
    if (requestId === flowBranchRequestId) showStatus(safeMessage(error), "error");
  }
}

function newFlow() {
  openFlowEditor(createFlow(), "Flow mới");
  flowNameInput.focus();
}

function deleteFlow() {
  if (!deleteFlowTimer) {
    // Two clicks: a deleted flow cannot be recovered.
    document.querySelector("#delete-flow").textContent = "Bấm lại để xóa";
    deleteFlowTimer = setTimeout(resetDeleteFlowButton, 3_000);
    return;
  }
  flows = flows.filter((flow) => flow !== currentFlow);
  currentFlow = null;
  closeFlowEditor();
}

function resetDeleteFlowButton() {
  clearTimeout(deleteFlowTimer);
  deleteFlowTimer = 0;
  document.querySelector("#delete-flow").textContent = "Xóa flow";
}

function renderFlowSteps(steps) {
  flowSteps.querySelectorAll("input").forEach((input) => searchSelectData.delete(input));
  flowSteps.replaceChildren(...steps.map(createFlowStepRow));
  refreshFlowStepOptions();
}

function createFlowStepRow(step, index) {
  const row = document.createElement("div");
  row.className = "flow-step";
  const number = document.createElement("span");
  number.className = "flow-step-index";
  number.textContent = String(index + 1);
  const arrow = document.createElement("span");
  arrow.className = "muted";
  arrow.textContent = "→";
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "btn small danger";
  remove.dataset.action = "remove-step";
  remove.textContent = "Xóa";
  row.append(
    number,
    createFlowSearchSelect("source", "Source branch", step.source),
    arrow,
    createFlowSearchSelect("target", "Target branch", step.target),
    createFlowSearchSelect("job", "Build job (không bắt buộc)", step.job),
    remove
  );
  return row;
}

function createFlowSearchSelect(field, label, initialValue) {
  const listId = `flow-${field}-${++flowFieldId}-options`;
  const wrapper = document.createElement("div");
  wrapper.className = "search-select";
  const input = document.createElement("input");
  input.dataset.field = field;
  input.autocomplete = "off";
  input.value = initialValue ?? "";
  input.setAttribute("aria-label", label);
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-expanded", "false");
  input.setAttribute("aria-controls", listId);
  const list = document.createElement("div");
  list.id = listId;
  list.className = "search-options hidden";
  list.setAttribute("role", "listbox");
  wrapper.append(input, list);
  setupSearchSelect(input);
  return wrapper;
}

function refreshFlowStepOptions() {
  for (const input of flowSteps.querySelectorAll("input")) {
    const current = input.value;
    const isJob = input.dataset.field === "job";
    fillSearchOptions(
      input,
      input.nextElementSibling,
      isJob ? jobs : flowBranches,
      isJob ? (item) => item.path : (item) => item.name,
      input.getAttribute("aria-label")
    );
    input.value = current;
  }
}

function readFlowSteps() {
  return [...flowSteps.querySelectorAll(".flow-step")].map((row) => {
    const [source, target, job] = row.querySelectorAll("input");
    return { source: source.value, target: target.value, job: job.value };
  });
}

function saveFlows() {
  if (currentFlow) {
    currentFlow.name = flowNameInput.value;
    currentFlow.steps = readFlowSteps();
  }
  void chrome.storage.local.set({ [FLOW_KEY]: flows });
}

function addFlowStep() {
  const steps = readFlowSteps();
  const source = steps.at(-1)?.target ?? "";
  steps.push({ source, target: nextMergeFlowBranch(source) ?? "", job: "" });
  renderFlowSteps(steps);
  saveFlows();
}

function removeFlowStep(event) {
  const row = event.target.closest('[data-action="remove-step"]')?.closest(".flow-step");
  if (!row) return;
  const steps = readFlowSteps();
  steps.splice([...flowSteps.children].indexOf(row), 1);
  renderFlowSteps(steps);
  saveFlows();
}

async function runSavedFlow(flow, button) {
  await runBusy(button, async () => {
    if (!flow.projectId) throw new Error("Flow chưa chọn project. Bấm Sửa để chọn.");
    const steps = flow.steps ?? [];
    if (steps.some((step) => String(step.job ?? "").trim()) && !jobs.length) {
      throw new Error("Đang tải danh sách Jenkins job, hãy thử lại sau vài giây.");
    }
    const branches = await sendMessage({ type: "GET_BRANCHES", projectId: flow.projectId });
    const payload = steps.map((step, index) => {
      const pick = (value, items, getLabel, what) => {
        const text = String(value ?? "").trim();
        const item = findListedValue(text, items, getLabel);
        if (!item) throw new Error(`Bước ${index + 1}: ${text ? `${what} "${text}" không tồn tại.` : `thiếu ${what}.`}`);
        return item;
      };
      // Both branches empty = build-only step.
      const merges = Boolean(String(step.source ?? "").trim() || String(step.target ?? "").trim());
      const job = String(step.job ?? "").trim() ? pick(step.job, jobs, (item) => item.path, "Jenkins job") : null;
      return {
        sourceBranch: merges ? pick(step.source, branches, (item) => item.name, "source branch").name : "",
        targetBranch: merges ? pick(step.target, branches, (item) => item.name, "target branch").name : "",
        jobUrl: job?.url ?? "",
        jobPath: job?.path ?? "",
      };
    });
    await sendMessage({ type: "RUN_FLOW", flowId: flow.id, projectId: flow.projectId, name: flowLabel(flow), steps: payload });
    showStatus("Flow đang chạy nền, có thể đóng popup. Kết quả hiện ở đây và trên icon extension.", "success");
  }, 3_000);
}

function populateSettings(settings) {
  setValue("gitlab-login-url", settings?.gitlabLoginUrl);
  setValue("gitlab-username", settings?.gitlabUsername);
  setValue("gitlab-password", settings?.gitlabPassword);
  setValue("jenkins-login-url", settings?.jenkinsLoginUrl);
  setValue("jenkins-username", settings?.jenkinsUsername);
  setValue("jenkins-password", settings?.jenkinsPassword);
}

function restoreUiState(uiState) {
  if (!uiState) return;
  lastPersistedUiState = uiState;
  projectSelect.value = uiState.projectValue ?? "";
  sourceSelect.value = uiState.sourceBranch ?? "";
  targetSelect.value = uiState.targetBranch ?? "";
  jobSelect.value = uiState.jobValue ?? "";
  lastAutomaticMergeRequestTitle = uiState.automaticMergeRequestTitle ?? "";

  for (const id of persistedControlIds) {
    if (!Object.prototype.hasOwnProperty.call(uiState.controls ?? {}, id)) continue;
    const control = document.querySelector(`#${id}`);
    if (control.type === "checkbox") control.checked = Boolean(uiState.controls[id]);
    else control.value = uiState.controls[id] ?? "";
  }
}

function persistUiState() {
  if (!storedStateLoaded) return;
  const project = findListedValue(projectSelect.value, projects, (item) => item.path_with_namespace);
  const job = findListedValue(jobSelect.value, jobs, (item) => item.path);
  const controls = {};
  for (const id of persistedControlIds) {
    const control = document.querySelector(`#${id}`);
    controls[id] = control.type === "checkbox" ? control.checked : control.value;
  }
  const uiState = {
    activeTab: document.querySelector(".tab.active")?.dataset.tab ?? "gitlab",
    projectId: project?.id ?? (
      projectSelect.value === lastPersistedUiState.projectValue ? lastPersistedUiState.projectId : null
    ),
    projectValue: projectSelect.value,
    sourceBranch: sourceSelect.value,
    targetBranch: targetSelect.value,
    jobUrl: job?.url ?? (jobSelect.value === lastPersistedUiState.jobValue ? lastPersistedUiState.jobUrl : null),
    jobValue: jobSelect.value,
    automaticMergeRequestTitle: lastAutomaticMergeRequestTitle,
    controls,
  };
  lastPersistedUiState = uiState;
  void chrome.storage.local.set({ [UI_STATE_KEY]: uiState });
}

async function login(service) {
  const button = document.querySelector(`#login-${service}`);
  await runBusy(button, async () => {
    await saveServiceSettings(service);
    activeLoginServices.add(service);
    try {
      await sendMessage({
        type: service === "gitlab" ? "LOGIN_GITLAB" : "LOGIN_JENKINS",
      });
      if (activeLoginServices.has(service)) {
        showStatus(`Đang đăng nhập ${service === "gitlab" ? "GitLab" : "Jenkins"} trong nền…`);
      }
    } catch (error) {
      activeLoginServices.delete(service);
      throw error;
    }
  });
}

function handleAuthenticationChange(auth) {
  for (const service of [...activeLoginServices]) {
    const state = auth?.[service];
    const label = service === "gitlab" ? "GitLab" : "Jenkins";
    if (state?.authenticated) {
      activeLoginServices.delete(service);
      showStatus(`Đã đăng nhập ${label}${state.username ? `: ${state.username}` : ""}.`, "success");
    } else if (state && !state.pending && state.error) {
      activeLoginServices.delete(service);
      showStatus(state.error, "error");
    }
  }
}

function startAutomaticSync(initialUiState) {
  runAutomaticSync(initialUiState);
  setInterval(runAutomaticSync, 30_000);
}

async function runAutomaticSync(initialUiState = {}) {
  if (autoSyncInProgress) return;
  if (document.activeElement?.closest(".search-select")) return;
  autoSyncInProgress = true;
  document.querySelector("#gitlab-dot").className = "status-dot syncing";
  document.querySelector("#jenkins-dot").className = "status-dot syncing";
  const selection = {
    projectId: findListedValue(projectSelect.value, projects, (item) => item.path_with_namespace)?.id
      ?? initialUiState.projectId,
    projectValue: projectSelect.value,
    sourceBranch: sourceSelect.value,
    targetBranch: targetSelect.value,
    jobUrl: findListedValue(jobSelect.value, jobs, (item) => item.path)?.url ?? initialUiState.jobUrl,
    jobValue: jobSelect.value,
  };
  try {
    const result = await sendMessage({
      type: "SYNC_ALL",
      projectId: selection.projectId,
    });
    applySyncResult(result, selection);
    await Promise.all([refreshAuthStatus(), refreshLastSync()]);
  } catch (error) {
    if (!trackedBuild) showStatus(safeMessage(error), "error");
  } finally {
    autoSyncInProgress = false;
    await refreshAuthStatus();
  }
}

function applySyncResult(result, selection = {}) {
  if (result.projects) {
    projects = result.projects;
    fillSearchOptions(projectSelect, projectOptions, projects, (item) => item.path_with_namespace, "Chọn project");
    const selectedProjectId = selection.projectId ?? result.projectId;
    const project = projects.find((item) => String(item.id) === String(selectedProjectId));
    if (project) projectSelect.value = project.path_with_namespace;
    else if (selection.projectValue) {
      clearBranches();
      clearMergeRequests();
    }
    fillSearchOptions(flowProjectSelect, flowProjectOptions, projects, (item) => item.path_with_namespace, "Chọn project");
    flowProjectSelect.value = flowProject(currentFlow)?.path_with_namespace ?? "";
    renderFlowList();
  }
  if (result.jobs) {
    jobs = result.jobs;
    fillSearchOptions(jobSelect, jobOptions, jobs, (item) => item.path, "Chọn job");
    const selectedJob = jobs.find((item) => item.url === selection.jobUrl);
    if (selectedJob) {
      jobSelect.value = selectedJob.path;
      if (stagePollJobUrl !== selectedJob.url) startStagePolling(selectedJob);
    } else if (selection.jobUrl) hideStageView();
    refreshFlowStepOptions();
  }
  if (Array.isArray(result.branches) && result.projectId) {
    branches = result.branches;
    fillSearchOptions(sourceSelect, sourceOptions, branches, (item) => item.name, "Chọn source");
    fillSearchOptions(targetSelect, targetOptions, branches, (item) => item.name, "Chọn target");
    if (branches.some((branch) => branch.name === selection.sourceBranch)) sourceSelect.value = selection.sourceBranch;
    if (branches.some((branch) => branch.name === selection.targetBranch)) targetSelect.value = selection.targetBranch;
    updateDefaultMergeRequestTitle();
    loadBranchComparison();
  }
  if (Array.isArray(result.mergeRequests) && result.projectId) {
    showMergeRequests(result.projectId, result.mergeRequests);
  }
  persistUiState();
}

async function testConnections() {
  await runBusy(document.querySelector("#test-connections"), async () => {
    await persistSettings();
    const response = await sendMessage({ type: "TEST_CONNECTIONS" });
    const serviceResult = (label, result) => result.skipped
      ? `${label}: Chưa cấu hình`
      : result.ok ? `${label}: OK (${result.label})` : `${label}: ${result.error}`;
    const gitlab = serviceResult("GitLab", response.gitlab);
    const jenkins = serviceResult("Jenkins", response.jenkins);
    const tested = [response.gitlab, response.jenkins].filter((result) => !result.skipped);
    showStatus(`${gitlab}\n${jenkins}`, tested.length && tested.every((result) => result.ok) ? "success" : "error");
  });
}

function persistSettings() {
  if (!storedStateLoaded) return settingsWritePromise;
  return enqueueSettingsWrite(readSettingsFromUi());
}

async function saveServiceSettings(service) {
  await persistSettings();
  const settings = readSettingsFromUi();
  const label = service === "gitlab" ? "GitLab" : "Jenkins";
  const loginUrlKey = `${service}LoginUrl`;
  const usernameKey = `${service}Username`;
  const passwordKey = `${service}Password`;
  settings[loginUrlKey] = normalizeBaseUrl(settings[loginUrlKey]);
  serviceBaseFromLoginUrl(settings[loginUrlKey], service);
  settings[usernameKey] = settings[usernameKey].trim();
  if (!settings[usernameKey]) throw new Error(`Thiếu tài khoản ${label}.`);
  if (!settings[passwordKey] || settings[passwordKey].length > 1024) throw new Error(`Mật khẩu ${label} không hợp lệ.`);
  const granted = await chrome.permissions.request({ origins: [permissionPattern(settings[loginUrlKey])] });
  if (!granted) throw new Error(`Chrome chưa cấp quyền truy cập ${label} host.`);
  setValue(`${service}-login-url`, settings[loginUrlKey]);
  setValue(`${service}-username`, settings[usernameKey]);
  await enqueueSettingsWrite(settings);
}

function readSettingsFromUi() {
  return {
    gitlabLoginUrl: value("gitlab-login-url"),
    gitlabUsername: value("gitlab-username").trim(),
    gitlabPassword: value("gitlab-password"),
    jenkinsLoginUrl: value("jenkins-login-url"),
    jenkinsUsername: value("jenkins-username").trim(),
    jenkinsPassword: value("jenkins-password"),
  };
}

function enqueueSettingsWrite(settings) {
  settingsWritePromise = settingsWritePromise.then(() => storeSettings(settings));
  return settingsWritePromise;
}

async function storeSettings(settings) {
  const stored = await chrome.storage.local.get([STORAGE_KEY, AUTH_KEY]);
  const previous = stored[STORAGE_KEY] ?? {};
  const auth = { ...(stored[AUTH_KEY] ?? {}) };
  for (const service of ["gitlab", "jenkins"]) {
    const key = `${service}LoginUrl`;
    if (previous[key] !== settings[key]) auth[service] = null;
  }
  await chrome.storage.local.set({ [STORAGE_KEY]: settings, [AUTH_KEY]: auth });
  await removeChangedHostPermissions(previous, settings);
}

async function refreshAuthStatus() {
  try {
    const auth = await sendMessage({ type: "GET_AUTH_STATUS" });
    renderServiceStatus("gitlab", auth.gitlab);
    renderServiceStatus("jenkins", auth.jenkins);
  } catch (error) {
    showStatus(safeMessage(error), "error");
  }
}

function renderServiceStatus(service, auth) {
  let text = "Chưa đăng nhập.";
  let className = "auth-status";
  if (auth?.authenticated) {
    text = `Đã đăng nhập: ${auth.username}`;
    className += " success";
  } else if (auth?.pending) {
    text = "Đang chờ hoàn tất đăng nhập…";
  } else if (auth?.error) {
    text = auth.error;
    className += " error";
  }
  const element = document.querySelector(`#${service}-auth-status`);
  element.textContent = text;
  element.className = className;
  document.querySelector(`#${service}-dot`).className = `status-dot ${auth?.authenticated ? "ok" : "warning"}`;
}

async function refreshLastSync() {
  const sync = (await chrome.storage.local.get(SYNC_KEY))[SYNC_KEY];
  document.querySelector("#last-sync").textContent = sync?.finishedAt
    ? `Lần cuối: ${new Date(sync.finishedAt).toLocaleString("vi-VN")}`
    : "Chưa đồng bộ";
}

async function removeChangedHostPermissions(previous, current) {
  for (const service of ["gitlab", "jenkins"]) {
    const key = `${service}LoginUrl`;
    if (!previous[key] || previous[key] === current[key]) continue;
    try {
      await chrome.permissions.remove({ origins: [permissionPattern(previous[key])] });
    } catch {
      // A partially entered previous URL never received a host permission.
    }
  }
}

function setSearchLoading(input, placeholder) {
  const config = searchSelectData.get(input);
  if (config) {
    config.items = [];
    config.visibleItems = [];
    config.list.replaceChildren();
  }
  closeSearchOptions(input);
  input.value = "";
  input.placeholder = placeholder;
  input.disabled = true;
  input.setCustomValidity("");
}

function fillSearchOptions(input, list, items, getLabel, placeholder) {
  searchSelectData.set(input, { input, list, items, getLabel, visibleItems: [], activeIndex: -1 });
  list.replaceChildren();
  input.value = "";
  input.placeholder = placeholder;
  input.disabled = false;
  input.setCustomValidity("");
}

function setupSearchSelect(input) {
  input.addEventListener("click", () => {
    if (input.getAttribute("aria-expanded") === "true") {
      closeSearchOptions(input);
      return;
    }
    openSearchOptions(input);
  });
  input.addEventListener("input", () => {
    input.setCustomValidity("");
    openSearchOptions(input);
  });
  input.addEventListener("keydown", (event) => handleSearchSelectKeydown(event, input));
  input.addEventListener("blur", () => setTimeout(() => closeSearchOptions(input), 0));
}

function openSearchOptions(input) {
  const config = searchSelectData.get(input);
  if (!config || input.disabled) return;
  renderSearchOptions(config, input.value);
  config.list.classList.remove("hidden");
  input.closest(".search-select")?.classList.add("open");
  input.setAttribute("aria-expanded", "true");
}

function closeSearchOptions(input) {
  const config = searchSelectData.get(input);
  config?.list.classList.add("hidden");
  input.closest(".search-select")?.classList.remove("open");
  input.setAttribute("aria-expanded", "false");
}

function closeAllSearchOptions() {
  for (const input of searchSelectData.keys()) closeSearchOptions(input);
}

function renderSearchOptions(config, query) {
  config.visibleItems = config.items
    .map((item) => ({ item, score: searchMatchScore(config.getLabel(item), query) }))
    .filter((match) => match.score >= 0)
    .sort((left, right) => right.score - left.score || String(config.getLabel(left.item)).localeCompare(config.getLabel(right.item)))
    .slice(0, 150);
  config.visibleItems = config.visibleItems.map((match) => match.item);
  config.activeIndex = -1;
  config.list.replaceChildren();

  if (!config.visibleItems.length) {
    const empty = document.createElement("p");
    empty.className = "search-empty";
    empty.textContent = "Không có kết quả";
    config.list.append(empty);
    return;
  }

  config.visibleItems.forEach((item, index) => {
    const option = document.createElement("div");
    option.id = `${config.list.id}-option-${index}`;
    option.className = "search-option";
    option.setAttribute("role", "option");
    option.setAttribute("aria-selected", "false");
    option.textContent = config.getLabel(item);
    option.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      selectSearchOption(config, item);
    });
    config.list.append(option);
  });
}

function handleSearchSelectKeydown(event, input) {
  const config = searchSelectData.get(input);
  if (!config) return;
  if (event.key === "Escape") {
    closeSearchOptions(input);
    return;
  }
  if (!["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return;
  event.preventDefault();
  if (input.getAttribute("aria-expanded") !== "true") openSearchOptions(input);
  if (!config.visibleItems.length) return;

  if (event.key === "Enter") {
    selectSearchOption(config, config.visibleItems[Math.max(config.activeIndex, 0)]);
    return;
  }
  const direction = event.key === "ArrowDown" ? 1 : -1;
  const nextIndex = config.activeIndex < 0
    ? (direction > 0 ? 0 : config.visibleItems.length - 1)
    : (config.activeIndex + direction + config.visibleItems.length) % config.visibleItems.length;
  setActiveSearchOption(config, nextIndex);
}

function setActiveSearchOption(config, index) {
  config.activeIndex = index;
  [...config.list.querySelectorAll(".search-option")].forEach((option, optionIndex) => {
    const active = optionIndex === index;
    option.classList.toggle("active", active);
    option.setAttribute("aria-selected", String(active));
    if (active) option.scrollIntoView({ block: "nearest" });
  });
}

function selectSearchOption(config, item) {
  config.input.value = config.getLabel(item);
  config.input.setCustomValidity("");
  closeSearchOptions(config.input);
  config.input.dispatchEvent(new Event(SEARCH_SELECT_CHANGE_EVENT, { bubbles: true }));
}

function clearBranches() {
  branches = [];
  sourceOptions.replaceChildren();
  targetOptions.replaceChildren();
  setSearchLoading(sourceSelect, "Chọn project trước");
  setSearchLoading(targetSelect, "Chọn project trước");
  updateDefaultMergeRequestTitle();
  clearBranchComparison();
}

function updateDefaultMergeRequestTitle() {
  const sourceBranch = findListedValue(sourceSelect.value, branches, (item) => item.name);
  const targetBranch = findListedValue(targetSelect.value, branches, (item) => item.name);
  const nextTitle = sourceBranch && targetBranch
    ? `UPDATE_merge branch ${sourceBranch.name} to ${targetBranch.name}`
    : "";
  const currentTitle = mergeRequestTitle.value.trim();
  if (!currentTitle || currentTitle === lastAutomaticMergeRequestTitle) {
    mergeRequestTitle.value = nextTitle;
  }
  lastAutomaticMergeRequestTitle = nextTitle;
}

function autoFillMergeFlowBranch(changedInput) {
  const isSource = changedInput === sourceSelect;
  const changedBranch = findListedValue(changedInput.value, branches, (item) => item.name);
  if (!changedBranch) return;
  const counterpartName = isSource
    ? nextMergeFlowBranch(changedBranch.name)
    : previousMergeFlowBranch(changedBranch.name);
  const counterpart = counterpartName && findListedValue(counterpartName, branches, (item) => item.name);
  if (!counterpart) return;
  (isSource ? targetSelect : sourceSelect).value = counterpart.name;
}

function selectedBranchPair() {
  const project = findListedValue(projectSelect.value, projects, (item) => item.path_with_namespace);
  const sourceBranch = findListedValue(sourceSelect.value, branches, (item) => item.name);
  const targetBranch = findListedValue(targetSelect.value, branches, (item) => item.name);
  if (!project || !sourceBranch || !targetBranch || sourceBranch.name === targetBranch.name) return null;
  return { project, sourceBranch, targetBranch };
}

async function loadBranchComparison() {
  const pair = selectedBranchPair();
  if (!pair) {
    clearBranchComparison();
    return;
  }

  const requestId = ++branchCompareRequestId;
  branchCompare.classList.remove("hidden");
  renderBranchCompareMessage("Đang tải danh sách commit…");
  try {
    const comparison = await sendMessage({
      type: "GET_BRANCH_COMPARE",
      projectId: pair.project.id,
      sourceBranch: pair.sourceBranch.name,
      targetBranch: pair.targetBranch.name,
    });
    if (requestId !== branchCompareRequestId) return;
    renderBranchComparison(comparison);
  } catch (error) {
    if (requestId !== branchCompareRequestId) return;
    renderBranchCompareMessage(safeMessage(error), true);
  }
}

function clearBranchComparison() {
  branchCompareRequestId += 1;
  branchCompare.classList.add("hidden");
  branchCompareCount.textContent = "";
  branchCompareList.replaceChildren();
}

function renderBranchCompareMessage(message, isError = false) {
  branchCompareCount.textContent = "";
  const element = document.createElement("p");
  element.className = `branch-compare-empty${isError ? " error" : ""}`;
  element.textContent = message;
  branchCompareList.replaceChildren(element);
}

function renderBranchComparison(comparison) {
  const commits = Array.isArray(comparison?.commits) ? comparison.commits : [];
  branchCompareCount.textContent = `${commits.length} commit`;
  if (!commits.length) {
    renderBranchCompareMessage("Không có commit khác biệt giữa hai branch.");
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const commit of commits) {
    fragment.append(createCommitElement(commit));
  }
  branchCompareList.replaceChildren(fragment);
}

function createCommitElement(commit) {
  const row = document.createElement("article");
  row.className = "branch-commit";
  const sha = document.createElement("span");
  sha.className = "branch-commit-sha";
  sha.textContent = commit.short_id || String(commit.id ?? "").slice(0, 8);
  const title = document.createElement("span");
  title.className = "branch-commit-title";
  title.textContent = commit.title || "Commit không có tiêu đề";
  const meta = document.createElement("span");
  meta.className = "branch-commit-meta";
  const dateValue = commit.created_at || commit.committed_date || commit.authored_date;
  const date = dateValue ? new Date(dateValue).toLocaleString("vi-VN") : "";
  meta.textContent = [commit.author_name, date].filter(Boolean).join(" · ");
  row.append(sha, title, meta);
  return row;
}

function findListedValue(value, items, getLabel) {
  const normalized = String(value ?? "").trim().toLocaleLowerCase("vi");
  if (!normalized) return null;
  return items.find((item) => String(getLabel(item)).trim().toLocaleLowerCase("vi") === normalized) ?? null;
}

function requireListedValue(input, items, getLabel, errorMessage) {
  const item = findListedValue(input.value, items, getLabel);
  if (!item) {
    input.setCustomValidity(errorMessage);
    input.reportValidity();
    throw new Error(errorMessage);
  }
  input.value = getLabel(item);
  input.setCustomValidity("");
  return item;
}

async function sendMessage(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response?.ok) {
    if (response?.error === "Yêu cầu không được hỗ trợ.") {
      throw new Error("Service worker đang chạy phiên bản cũ. Hãy reload extension tại chrome://extensions rồi mở lại popup.");
    }
    throw new Error(response?.error || "Không nhận được phản hồi từ extension.");
  }
  return response.data;
}

async function runBusy(button, action, cooldownMs = 0) {
  if (button.disabled) return;
  button.disabled = true;
  showStatus("Đang xử lý…");
  let completed = false;
  try {
    await action();
    completed = true;
  } catch (error) {
    showStatus(safeMessage(error), "error");
  } finally {
    if (completed && cooldownMs > 0) {
      setTimeout(() => { button.disabled = false; }, cooldownMs);
    } else {
      button.disabled = false;
    }
  }
}

function value(id) { return document.querySelector(`#${id}`).value; }
function setValue(id, val) { document.querySelector(`#${id}`).value = val ?? ""; }
function showStatus(message, type = "") {
  status.textContent = message;
  status.className = `status ${type}`.trim();
}
