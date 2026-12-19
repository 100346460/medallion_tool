const layerInfo = {
  bronze: "Raw, unrefined data as ingested from source systems.",
  silver_standardized: "Cleaned, validated, and standardized data within each source domain.",
  silver_integrated: "Integrated data models combining standardized entities across source domains.",
  gold: "Business-ready models shaped for reporting and analytics."
};
const layerStatuses = {
  not_started: "Not started",
  in_progress: "In progress",
  completed: "Completed",
  being_refactored: "Being refactored"
};
const defaultLayerLabels = {
  bronze: "Bronze",
  silver_standardized: "Silver standardized",
  silver_integrated: "Silver integrated",
  gold: "Gold",
  use_case: "Use cases"
};
const layerNames = () => state.architecture.layer_names ?? {};
const layerLabel = layer => layerNames()[layer] ?? defaultLayerLabels[layer];
const customLayers = () => Object.keys(layerNames()).filter(layer => layer.startsWith("layer-"));
const domainLayers = () => state.architecture.domain_layer_order ?? ["bronze", "silver_standardized", "silver_integrated", ...customLayers()];
const silverLayers = ["silver_standardized", "silver_integrated"];
const groupedSilver = layers => {
  const index = layers.indexOf(silverLayers[0]);
  return index >= 0 && layers[index + 1] === silverLayers[1];
};
const architectureLayers = () => [...domainLayers(), "gold", "use_case"];
const emptyLayer = () => ({ tables: [], relationships: [] });

const state = { architecture: null, domainId: null, dataProductId: null, useCaseId: null, focusedOutputId: null, layer: "bronze", selectedTableId: null, expandedTableId: null, relationshipStart: null, diagramZoom: 1, silverFlow: false, silverFlowSelected: null, view: "overview", saveQueue: Promise.resolve(), lastSaveError: null, versions: [] };
const $ = (selector, root = document) => root.querySelector(selector);
const makeId = () => crypto.randomUUID();
const currentDomain = () => state.architecture.domains.find(domain => domain.id === state.domainId);
const currentDataProduct = () => state.architecture.data_products.find(product => product.id === state.dataProductId);
const useCases = () => state.architecture.use_cases ?? [];
const currentUseCase = () => useCases().find(item => item.id === state.useCaseId);
const modelContainers = () => [...state.architecture.domains, ...state.architecture.data_products, ...useCases()];
const modelContainer = id => modelContainers().find(container => container.id === id);
const currentModelContainer = () => state.layer === "use_case" ? currentUseCase() : state.layer === "gold" ? currentDataProduct() : currentDomain();
const currentModelId = () => currentModelContainer()?.id ?? state.domainId;
const currentLayer = () => currentModelContainer()?.layers[state.layer];
const esc = value => String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
const titleCase = value => value.charAt(0).toUpperCase() + value.slice(1);

function taskLinkUrl(value) {
  const link = typeof value === "string" ? value.trim() : "";
  if (!link) return null;
  try {
    const url = new URL(link);
    return ["http:", "https:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function useCaseSourceAllowed(useCase, layer, id) {
  return Boolean(useCase && ((layer === "gold" && useCase.product_ids.includes(id)) || (layer === "use_case" && id === useCase.id)));
}

function sourceTableEntries(layerName, excludedTableId = null) {
  const maxLayer = architectureLayers().indexOf(layerName);
  return modelContainers().flatMap(domain => architectureLayers().slice(0, maxLayer + 1).flatMap(layer => (
    (layerName === "use_case" && !useCaseSourceAllowed(currentUseCase(), layer, domain.id) ? [] : domain.layers[layer]?.tables ?? [])
      .filter(table => !(domain.id === currentModelId() && layer === state.layer && table.id === excludedTableId))
      .map(table => ({ domain, layer, table }))
  )));
}

function tableReference(entry) {
  return { domain_id: entry.domain.id, layer: entry.layer, table_id: entry.table.id };
}

function columnReference(entry, column) {
  return { ...tableReference(entry), column_id: column.id };
}

function sameTableReference(left, right) {
  return left.domain_id === right.domain_id && left.layer === right.layer && left.table_id === right.table_id;
}

function sourceTableLabel(entry) {
  return `${entry.domain.name} / ${layerLabel(entry.layer)} / ${entry.table.name}`;
}

function selectedJsonValues(select) {
  return [...select.selectedOptions].map(option => JSON.parse(option.value));
}

function updateSourceColumnOptions(row, layerName, excludedTableId) {
  const tableSelect = $(".source-tables-input", row);
  const columnSelect = $(".source-columns-input", row);
  const selectedTables = selectedJsonValues(tableSelect);
  const previous = new Set([...columnSelect.selectedOptions].map(option => option.value));
  const tableKeys = new Set(selectedTables.map(reference => JSON.stringify(reference)));
  const options = sourceTableEntries(layerName, excludedTableId)
    .filter(entry => tableKeys.has(JSON.stringify(tableReference(entry))))
    .flatMap(entry => entry.table.columns.map(column => {
      const reference = columnReference(entry, column);
      return `<option value="${esc(JSON.stringify(reference))}" ${previous.has(JSON.stringify(reference)) ? "selected" : ""}>${esc(sourceTableLabel(entry))} · ${esc(column.name)}</option>`;
    }));
  columnSelect.innerHTML = options.join("");
}

function referenceDisplay(reference, includeColumn = false) {
  const domain = modelContainer(reference.domain_id);
  const table = domain?.layers[reference.layer]?.tables.find(item => item.id === reference.table_id);
  if (!domain || !table) return "Missing source";
  const column = includeColumn ? table.columns.find(item => item.id === reference.column_id) : null;
  return `${sourceTableLabel({ domain, layer: reference.layer, table })}${includeColumn ? ` · ${column?.name ?? "Missing column"}` : ""}`;
}

function issueBadge(text = "Known issue") {
  return `<span class="known-issue-badge" title="${esc(text)}" aria-label="${esc(text)}">!</span>`;
}

function renderInspectorColumn(column) {
  const sourceTables = column.source_tables ?? [];
  const sourceColumns = column.source_columns ?? [];
  const sql = column.transformation_sql ?? "";
  return `<div class="inspector-field"><span class="${column.fk ? "fk-badge" : ""}">${column.pk ? "PK" : column.fk ? "FK" : ""}</span>${column.cde ? '<span class="cde-badge">CDE</span>' : ""}<code title="${esc(column.description ?? "")}">${esc(column.name)}</code><span>${esc(column.type)}</span><button type="button" class="mini-button view-column-lineage" data-column-id="${esc(column.id)}">View lineage</button>${column.known_issue ? `<small class="known-issue-note"><strong>Known issue</strong> ${esc(column.known_issue)}</small>` : ""}${column.description ? `<small>${esc(column.description)}</small>` : ""}${sourceTables.length ? `<small><strong>Source tables:</strong> ${sourceTables.map(reference => esc(referenceDisplay(reference))).join("; ")}</small>` : ""}${sourceColumns.length ? `<small><strong>Source columns:</strong> ${sourceColumns.map(reference => esc(referenceDisplay(reference, true))).join("; ")}</small>` : ""}${column.transformation_applied ? `<small><strong>Transformation:</strong> ${esc(column.transformation_applied)}</small>` : ""}${sql ? `<button type="button" class="mini-button show-column-sql" aria-expanded="false">Show SQL</button><pre class="column-sql-preview" hidden><code>${esc(sql)}</code></pre>` : ""}</div>`;
}

function columnLineageKey(reference) {
  return JSON.stringify({
    domain_id: reference.domain_id,
    layer: reference.layer,
    table_id: reference.table_id,
    column_id: reference.column_id
  });
}

function columnLineageEntry(domainId, layer, table, column) {
  const domain = modelContainer(domainId);
  return { domain, layer, table, column, key: columnLineageKey(columnReference({ domain, layer, table }, column)) };
}

function columnLineageLabel(entry) {
  return `${entry.domain.name} / ${layerLabel(entry.layer)} / ${entry.table.name}.${entry.column.name}`;
}

function openColumnLineage(domainId, layerName, tableId, columnId) {
  const trigger = document.activeElement;
  const entries = new Map();
  const upstream = new Map();
  const downstream = new Map();
  const tableEntries = new Map();
  for (const domain of modelContainers()) {
    for (const layer of architectureLayers()) {
      for (const table of domain.layers[layer]?.tables ?? []) {
        const tableKey = JSON.stringify({ domain_id: domain.id, layer, table_id: table.id });
        tableEntries.set(tableKey, { domain, layer, table, key: tableKey });
        for (const column of table.columns) {
          const entry = columnLineageEntry(domain.id, layer, table, column);
          entries.set(entry.key, entry);
          upstream.set(entry.key, []);
          downstream.set(entry.key, []);
        }
      }
    }
  }

  for (const entry of entries.values()) {
    for (const reference of entry.column.source_columns ?? []) {
      const sourceKey = columnLineageKey(reference);
      if (!entries.has(sourceKey)) continue;
      upstream.get(entry.key).push(sourceKey);
      downstream.get(sourceKey).push(entry.key);
    }
  }

  const selectedReference = { domain_id: domainId, layer: layerName, table_id: tableId, column_id: columnId };
  const selectedKey = columnLineageKey(selectedReference);
  const selected = entries.get(selectedKey);
  if (!selected) return;

  const root = $("#modal-root");
  const selectedTableKey = JSON.stringify({ domain_id: domainId, layer: layerName, table_id: tableId });
  const nodeKey = (key, depth) => `${key}@${depth}`;
  const nodes = new Map();
  const edges = new Map();
  const expanded = new Set();
  let nextNodeId = 0;
  const tableKeyFor = entry => JSON.stringify({
    domain_id: entry.domain.id,
    layer: entry.layer,
    table_id: entry.table.id
  });
  const resolveTableReference = reference => tableEntries.get(JSON.stringify({
    domain_id: reference.domain_id,
    layer: reference.layer,
    table_id: reference.table_id
  }));
  const nodeFor = (key, depth, columnKey = null) => {
    const identity = nodeKey(key, depth);
    if (!nodes.has(identity)) {
      const tableEntry = tableEntries.get(key);
      if (!tableEntry) return null;
      nodes.set(identity, { ...tableEntry, id: `lineage-node-${nextNodeId++}`, depth, columns: new Set() });
    }
    if (columnKey) nodes.get(identity).columns.add(columnKey);
    return identity;
  };
  const addEdge = (sourceNode, targetNode, kind = "column") => {
    if (!sourceNode || !targetNode || sourceNode === targetNode) return;
    const identity = `${sourceNode}->${targetNode}:${kind}`;
    if (!edges.has(identity)) edges.set(identity, { sourceNode, targetNode, kind });
  };
  const tableOnlySources = entry => (entry.column.source_tables ?? []).filter(reference => (
    !(entry.column.source_columns ?? []).some(sourceColumn => sameTableReference(reference, sourceColumn))
  ));
  const tableOnlyDependents = tableReference => [...entries.values()].filter(entry => (
    (entry.column.source_tables ?? []).some(reference => sameTableReference(reference, tableReference)) &&
    !(entry.column.source_columns ?? []).some(reference => sameTableReference(reference, tableReference))
  ));

  root.innerHTML = `<div class="modal-backdrop column-lineage-backdrop"><section class="modal column-lineage-modal" role="dialog" aria-modal="true" aria-labelledby="column-lineage-title" tabindex="-1"><div class="modal-head"><div><h2 id="column-lineage-title">Column lineage</h2><p class="column-lineage-subtitle">${esc(columnLineageLabel(selected))}</p></div><button type="button" class="modal-close" aria-label="Close">×</button></div><div class="modal-body column-lineage-body"><div class="lineage-focus-summary"><span>Selected column</span><strong>${esc(selected.table.name)}.${esc(selected.column.name)}</strong><small>${esc(selected.domain.name)} · ${esc(layerLabel(selected.layer))}</small></div><div class="lineage-graph"></div></div><div class="modal-foot"><span class="lineage-direction-legend">← Upstream <span>Selected</span> Downstream →</span><button type="button" class="button button-quiet modal-cancel">Close</button></div></section></div>`;

  const renderTableCard = node => {
    const isSelected = node.key === selectedTableKey && node.depth === 0;
    const heading = `${node.domain.name} / ${layerLabel(node.layer)}`;
    const columns = node.table.columns.map(column => {
      const key = columnLineageKey(columnReference(node, column));
      const active = node.columns.has(key);
      return `<div class="lineage-column${active ? " active" : ""}"${active ? ' aria-current="true"' : ""}><span class="lineage-column-key ${column.fk ? "fk-badge" : ""}">${column.pk ? "PK" : column.fk ? "FK" : ""}</span><span class="lineage-column-name">${esc(column.name)}</span><span class="lineage-column-type">${esc(column.type)}</span>${column.cde ? '<span class="cde-badge">CDE</span>' : ""}</div>`;
    }).join("");
    const focusColumns = node.columns.size
      ? [...node.columns].map(key => entries.get(key)).filter(Boolean)
      : node.table.columns.map(column => entries.get(columnLineageKey(columnReference(node, column)))).filter(Boolean);
    const tableReference = { domain_id: node.domain.id, layer: node.layer, table_id: node.table.id };
    const identity = nodeKey(node.key, node.depth);
    const hasUpstream = focusColumns.some(entry => (
      (upstream.get(entry.key) ?? []).some(key => {
        const neighbor = entries.get(key);
        return neighbor && !edges.has(`${nodeKey(tableKeyFor(neighbor), node.depth - 1)}->${identity}:column`);
      }) ||
      tableOnlySources(entry).some(reference => {
        const source = resolveTableReference(reference);
        return source && !edges.has(`${nodeKey(source.key, node.depth - 1)}->${identity}:table`);
      })
    ));
    const hasDownstream = focusColumns.some(entry => (
      (downstream.get(entry.key) ?? []).some(key => {
        const neighbor = entries.get(key);
        return neighbor && !edges.has(`${identity}->${nodeKey(tableKeyFor(neighbor), node.depth + 1)}:column`);
      })
    )) || tableOnlyDependents(tableReference).some(entry => (
      !edges.has(`${identity}->${nodeKey(tableKeyFor(entry), node.depth + 1)}:table`)
    ));
    const upstreamDone = expanded.has(`${identity}:upstream`);
    const downstreamDone = expanded.has(`${identity}:downstream`);
    return `<article class="lineage-table-card${isSelected ? " selected" : ""}" data-node-id="${node.id}"><header class="lineage-table-head"><span class="table-type-icon">▤</span><div class="lineage-table-heading"><strong>${esc(node.table.name)}</strong><small>${esc(heading)}</small></div><div class="lineage-expand-actions"><button type="button" class="lineage-expand" data-expand="upstream" aria-label="Expand upstream from ${esc(node.table.name)}" title="Expand upstream" ${!hasUpstream || upstreamDone ? "disabled" : ""}>←+</button><button type="button" class="lineage-expand" data-expand="downstream" aria-label="Expand downstream from ${esc(node.table.name)}" title="Expand downstream" ${!hasDownstream || downstreamDone ? "disabled" : ""}>+→</button></div></header>${node.layer === "bronze" && node.table.source_system ? `<div class="lineage-source-system">⌘ ${esc(node.table.source_system)}</div>` : ""}<div class="lineage-columns">${columns || '<div class="lineage-no-columns">No columns</div>'}</div><footer class="lineage-table-foot">${node.columns.size ? `${node.columns.size} linked column${node.columns.size === 1 ? "" : "s"}` : "Table-level reference"}${isSelected ? " · selected" : ""}</footer></article>`;
  };

  const drawEdges = () => {
    const board = $(".lineage-board", root);
    const svg = $(".lineage-links", root);
    if (!board || !svg) return;
    const bounds = board.getBoundingClientRect();
    svg.setAttribute("viewBox", `0 0 ${board.scrollWidth} ${board.scrollHeight}`);
    svg.setAttribute("width", String(board.scrollWidth));
    svg.setAttribute("height", String(board.scrollHeight));
    svg.innerHTML = '<defs><marker id="lineage-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto"><path d="M 0 0 L 10 5 L 0 10 z"></path></marker></defs>';
    for (const edge of edges.values()) {
      const sourceId = nodes.get(edge.sourceNode)?.id;
      const targetId = nodes.get(edge.targetNode)?.id;
      const source = sourceId ? $(`[data-node-id="${sourceId}"]`, root) : null;
      const target = targetId ? $(`[data-node-id="${targetId}"]`, root) : null;
      if (!source || !target) continue;
      const sourceRect = source.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const forward = targetRect.left >= sourceRect.left;
      const fromX = (forward ? sourceRect.right : sourceRect.left) - bounds.left + board.scrollLeft;
      const fromY = sourceRect.top + sourceRect.height / 2 - bounds.top + board.scrollTop;
      const toX = (forward ? targetRect.left : targetRect.right) - bounds.left + board.scrollLeft;
      const toY = targetRect.top + targetRect.height / 2 - bounds.top + board.scrollTop;
      const bend = Math.max(24, Math.abs(toX - fromX) / 2) * (forward ? 1 : -1);
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", `M ${fromX} ${fromY} C ${fromX + bend} ${fromY}, ${toX - bend} ${toY}, ${toX} ${toY}`);
      path.setAttribute("class", `lineage-link${edge.kind === "table" ? " table-level" : ""}`);
      path.setAttribute("marker-end", "url(#lineage-arrow)");
      svg.append(path);
    }
  };

  const renderGraph = () => {
    const graph = $(".lineage-graph", root);
    if (!graph) return;
    const depths = [...new Set([...nodes.values()].map(node => node.depth))].sort((a, b) => a - b);
    const levels = depths.map(depth => {
      const depthNodes = [...nodes.values()].filter(node => node.depth === depth);
      const label = depth === 0 ? "Selected column" : depth < 0 ? `Upstream · level ${Math.abs(depth)}` : `Downstream · level ${depth}`;
      return `<section class="lineage-level"><h3>${esc(label)}</h3><div class="lineage-level-tables">${depthNodes.map(renderTableCard).join("")}</div></section>`;
    }).join("");
    const levelCount = Math.max(1, depths.length);
    graph.innerHTML = `<div class="lineage-graph-legend"><span><i></i>Column-level mapping</span><span><i class="table-level-key"></i>Table-level reference; source column not specified</span></div><div class="lineage-scroll"><div class="lineage-board" style="min-width:${levelCount * 280}px;grid-template-columns:repeat(${levelCount},minmax(255px,1fr))"><svg class="lineage-links" aria-hidden="true"></svg>${levels}</div></div><p class="lineage-expand-hint">Use + on either side of a table to reveal one more level of its lineage.</p>`;
    root.querySelectorAll(".lineage-expand").forEach(button => button.addEventListener("click", event => {
      const card = event.currentTarget.closest("[data-node-id]");
      const node = [...nodes.values()].find(item => item.id === card.dataset.nodeId);
      if (node) addAdjacent(nodeKey(node.key, node.depth), button.dataset.expand);
    }));
    requestAnimationFrame(drawEdges);
  };

  const addAdjacent = (tableNodeKey, direction) => {
    const node = nodes.get(tableNodeKey);
    if (!node) return;
    const marker = `${tableNodeKey}:${direction}`;
    if (expanded.has(marker)) return;
    expanded.add(marker);
    const depth = node.depth + (direction === "upstream" ? -1 : 1);
    const focusColumns = node.columns.size
      ? [...node.columns].map(key => entries.get(key)).filter(Boolean)
      : node.table.columns.map(column => entries.get(columnLineageKey(columnReference(node, column)))).filter(Boolean);

    for (const entry of focusColumns) {
      const neighbors = direction === "upstream" ? upstream.get(entry.key) ?? [] : downstream.get(entry.key) ?? [];
      for (const neighborKey of neighbors) {
        const neighbor = entries.get(neighborKey);
        const neighborNode = nodeFor(tableKeyFor(neighbor), depth, neighborKey);
        if (direction === "upstream") addEdge(neighborNode, tableNodeKey);
        else addEdge(tableNodeKey, neighborNode);
      }

      if (direction === "upstream") {
        for (const reference of tableOnlySources(entry)) {
          const sourceTable = resolveTableReference(reference);
          if (sourceTable) addEdge(nodeFor(sourceTable.key, depth), tableNodeKey, "table");
        }
      } else {
        const tableReference = { domain_id: node.domain.id, layer: node.layer, table_id: node.table.id };
        for (const dependent of tableOnlyDependents(tableReference)) {
          addEdge(tableNodeKey, nodeFor(tableKeyFor(dependent), depth, dependent.key), "table");
        }
      }
    }
    renderGraph();
  };

  const initialNode = nodeFor(selectedTableKey, 0, selectedKey);
  addAdjacent(initialNode, "upstream");
  addAdjacent(initialNode, "downstream");
  renderGraph();
  const close = () => {
    window.removeEventListener("keydown", onKeyDown);
    root.innerHTML = "";
    trigger?.focus();
  };
  const onKeyDown = event => {
    if (event.key === "Escape") close();
  };
  $(".modal-close", root).addEventListener("click", close);
  $(".modal-cancel", root).addEventListener("click", close);
  $(".modal-backdrop", root).addEventListener("click", event => {
    if (event.target.classList.contains("modal-backdrop")) close();
  });
  window.addEventListener("keydown", onKeyDown);
  $(".column-lineage-modal", root).focus();
}

function lineageDependents(target, columnId = null, excludedContainerId = null) {
  const dependents = [];
  for (const domain of modelContainers()) {
    if (domain.id === excludedContainerId) continue;
    for (const layer of architectureLayers()) {
      for (const table of domain.layers[layer]?.tables ?? []) {
        if (transformations.depends(table, target, columnId)) {
          dependents.push(`${domain.name} / ${layerLabel(layer)} / ${table.name} transformation`);
        }
        for (const column of table.columns) {
          const usesTable = (column.source_tables ?? []).some(reference => sameTableReference(reference, target));
          const usesColumn = (column.source_columns ?? []).some(reference => (
            sameTableReference(reference, target) && (columnId === null || reference.column_id === columnId)
          ));
          if (usesTable && (columnId === null || usesColumn) || usesColumn) {
            dependents.push(`${domain.name} / ${layerLabel(layer)} / ${table.name}.${column.name}`);
          }
        }
      }
    }
  }
  return dependents;
}

async function initialize() {
  try {
    const response = await fetch("/api/architecture");
    if (!response.ok) throw new Error(await response.text() || `Request failed (${response.status})`);
    state.architecture = await response.json();
    state.domainId = state.architecture.domains[0]?.id ?? null;
    $("#connection-label").textContent = "Database connected";
    $("#footer-source").textContent = state.architecture.storage === "postgres" ? "PostgreSQL workspace" : "SQLite workspace";
    render();
    await loadVersions();
  } catch (error) {
    $("#connection-label").textContent = "Database unavailable";
    $(".status-dot").classList.add("error");
    $("#domain-title").textContent = "Could not load architecture";
    $("#domain-subtitle").textContent = error.message;
    const overviewStatus = $("#architecture-load-status");
    if (overviewStatus) overviewStatus.textContent = `Could not load architecture. ${error.message}`;
    $("#save-state").classList.add("error");
    $("#save-state").innerHTML = '<span class="save-dot"></span>Connection error';
  }
}

function render() {
  if (!state.architecture) return;
  $("#current-version").textContent = state.architecture.restored_version?.name ?? "Working model";
  if (!architectureLayers().includes(state.layer)) {
    state.layer = architectureLayers()[0];
    state.selectedTableId = null;
    state.expandedTableId = null;
  }
  if (!currentDomain()) state.domainId = state.architecture.domains[0]?.id ?? null;
  if (state.layer === "gold") {
    const productsForDomain = state.architecture.data_products.filter(product => product.domain_ids.includes(state.domainId));
    if (!productsForDomain.some(product => product.id === state.dataProductId)) {
      state.dataProductId = productsForDomain[0]?.id ?? null;
    }
    if (currentDataProduct()) state.domainId = currentDataProduct().domain_ids[0];
  } else {
    state.dataProductId = null;
  }
  if (state.layer === "use_case") {
    if (!currentUseCase()) state.useCaseId = useCases()[0]?.id ?? null;
  }
  const domain = currentDomain();
  const product = currentDataProduct();
  const useCase = state.layer === "use_case" ? currentUseCase() : null;
  const context = useCase ?? product ?? domain;
  const productsForDomain = domain
    ? state.architecture.data_products.filter(item => item.domain_ids.includes(domain.id))
    : [];
  renderDomains();
  renderArchitectureOverview();
  $("#copy-layer").disabled = !domain || !domainLayers().includes(state.layer);
  $("#export-drawio").disabled = !currentLayer();
  $("#add-table").disabled = !currentLayer();
  $("#add-relationship").disabled = !currentLayer();
  $("#manage-relationships").disabled = !currentLayer();
  $("#edit-domain").hidden = Boolean(product) || state.layer === "use_case";
  $("#edit-use-case").hidden = !useCase;
  $("#edit-data-product").hidden = !product;
  $("#domain-title").textContent = state.layer === "use_case" ? useCase?.name ?? "Use cases" : context?.name ?? "Create your first domain";
  $("#domain-subtitle").textContent = state.layer === "use_case"
    ? useCase ? `Consumes ${useCase.product_ids.map(id => modelContainer(id)?.name).filter(Boolean).join(", ")}.${useCase.description ? ` ${useCase.description}` : ""}` : "Define how Gold data products are used."
    : product
    ? `${layerLabel("gold")} data product · Fed by ${product.domain_ids.map(id => modelContainer(id)?.name).filter(Boolean).join(", ")}.${product.description ? ` ${product.description}` : ""}`
    : domain?.source_systems?.length
      ? `Source systems · ${domain.source_systems.join(", ")}`
      : "Organize your data models across the medallion layers.";
  const taskLinkText = typeof domain?.task_link === "string" ? domain.task_link.trim() : "";
  const taskLinkHref = taskLinkUrl(taskLinkText);
  const taskLinkContent = taskLinkHref
    ? `<a class="domain-task-link-value" href="${esc(taskLinkHref)}" target="_blank" rel="noopener noreferrer" title="${esc(taskLinkText)}">Open Jira ticket ↗</a>`
    : taskLinkText
      ? '<span class="domain-task-link-invalid" title="Edit the domain to replace this invalid link">Invalid link</span>'
      : '<span class="domain-task-link-empty">No link added</span>';
  $("#domain-task-link").innerHTML = domain && !product && state.layer !== "use_case"
    ? `<div class="domain-task-link"><span class="domain-task-link-label">Task link</span>${taskLinkContent}<button type="button" id="domain-task-link-edit" class="domain-task-link-edit" aria-label="${taskLinkHref ? "Edit" : "Add"} task link for ${esc(domain.name)}">${taskLinkHref ? "Edit" : "Add link"}</button></div>`
    : "";
  if (domain && !product && state.layer !== "use_case") $("#domain-task-link-edit").addEventListener("click", () => openDomainModal(domain));
  const model = currentLayer();
  $("#erd-layer-status-control").hidden = !model;
  if (model) $("#erd-layer-status").value = modelLayerStatus(model);
  $("#layer-description").textContent = state.layer === "use_case"
    ? "Models that consume Gold data products."
    : product
    ? `${layerLabel("gold")} data product · ${product.domain_ids.map(id => modelContainer(id)?.name).filter(Boolean).join(", ")}`
    : state.layer === "gold"
      ? `Business-ready ${layerLabel("gold")} outputs combine data from one or more domains.`
      : layerInfo[state.layer] ?? "Domain modeling layer.";
  const layers = domainLayers();
  const silverGrouped = groupedSilver(layers);
  const tableCount = layer => domain?.layers[layer]?.tables.length ?? 0;
  const renderTab = (layer, count, group = false) => {
    const active = group ? silverLayers.includes(state.layer) : state.layer === layer;
    const color = layer.startsWith("silver") ? "silver" : layer;
    const symbol = ["bronze", "silver", "gold"].includes(color)
      ? `<span class="layer-symbol ${color}-symbol" aria-hidden="true">◈</span>`
      : "";
    const target = group ? 'data-layer-group="silver"' : `data-layer="${layer}"`;
    return `<button type="button" class="layer-tab${active ? " active" : ""}" ${target}>${symbol}${group ? "Silver" : esc(layerLabel(layer))}<span class="layer-count">${count}</span></button>`;
  };
  $("#layer-tabs").innerHTML = layers.map(layer => {
    if (silverGrouped && layer === silverLayers[0]) return renderTab("silver", silverLayers.reduce((total, id) => total + tableCount(id), 0), true);
    if (silverGrouped && layer === silverLayers[1]) return "";
    return renderTab(layer, tableCount(layer));
  }).join("") + renderTab("gold", productsForDomain.length) + renderTab("use_case", useCases().length);
  $("#silver-subtabs").hidden = !silverGrouped || !silverLayers.includes(state.layer);
  $("#silver-subtabs").innerHTML = silverGrouped ? silverLayers.map(layer => `<button type="button" class="silver-subtab${layer === state.layer ? " active" : ""}" data-layer="${layer}">${esc(layerLabel(layer))}<span class="layer-count">${tableCount(layer)}</span></button>`).join("") : "";
  $("#gold-subtabs").hidden = state.layer !== "gold";
  $("#gold-subtabs").innerHTML = productsForDomain.length
    ? productsForDomain.map(item => `<button class="gold-subtab${item.id === product?.id ? " active" : ""}" type="button" data-product="${esc(item.id)}">${esc(item.name)}<span class="layer-count">${item.layers.gold.tables.length}</span></button>`).join("")
    : '<span class="gold-subtabs-empty">No data products for this domain.</span><button class="gold-subtab-add" type="button" data-add-data-product>＋ Create data product</button>';
  $("#use-case-subtabs").hidden = state.layer !== "use_case";
  $("#use-case-subtabs").innerHTML = useCases().map(item => `<button type="button" class="gold-subtab${item.id === useCase?.id ? " active" : ""}" data-use-case="${esc(item.id)}">${esc(item.name)}<span class="layer-count">${item.layers.use_case.tables.length}</span></button>`).join("")
    + '<button type="button" class="gold-subtab-add" data-add-use-case>＋ Add use case</button>';
  if (state.layer === "use_case" && !useCase) {
    $("#empty-state h2").textContent = "Create a use case";
    $("#empty-state p").textContent = "Choose the Gold data products the use case consumes.";
    $("#empty-add-table").textContent = "＋ Create use case";
  } else if (state.layer === "gold" && !product) {
    $("#empty-state h2").textContent = `Create a ${layerLabel("gold")} data product`;
    $("#empty-state p").textContent = `${layerLabel("gold")} tables belong to data products, which can combine multiple domains.`;
    $("#empty-add-table").textContent = "＋ Create data product";
  } else {
    $("#empty-state h2").textContent = "This layer is ready for its first model";
    $("#empty-state p").innerHTML = `Add a table to start mapping the structure of your <span id="empty-layer">${esc(layerLabel(state.layer).toLowerCase())}</span> data.`;
    $("#empty-add-table").textContent = "＋ Add your first table";
  }
  renderDiagram();
  renderSilverFlow();
  setView(state.view);
}

function setView(view) {
  state.view = view;
  const overview = view === "overview";
  $("#designer-view").hidden = overview;
  $("#architecture-view").hidden = !overview;
  $("#show-overview").hidden = overview;
  $("#show-designer").hidden = !overview;
  $("#show-overview").setAttribute("aria-pressed", String(overview));
  $("#show-designer").setAttribute("aria-pressed", String(!overview));
  if (overview) {
    setRelationshipStart(null);
    $("#architecture-grid-scroll").scrollLeft = 0;
    requestAnimationFrame(renderArchitectureLinks);
  } else if (state.architecture) {
    requestAnimationFrame(renderConnections);
    requestAnimationFrame(renderSilverFlowLinks);
  }
  $(".footer > span:first-child").innerHTML = overview
    ? 'MEDALLION STUDIO <span class="footer-separator">·</span> ARCHITECTURE MAP'
    : 'MEDALLION STUDIO <span class="footer-separator">·</span> MODEL DESIGNER';
}

function renderDomains() {
  const list = $("#domain-list");
  if (!state.architecture.domains.length) {
    list.innerHTML = '<div class="subtle-hint" style="padding:8px;color:#9297a0">No domains yet</div>';
    return;
  }
  list.innerHTML = state.architecture.domains.map((domain, index) => {
    const count = domainLayers().reduce((sum, layer) => sum + domain.layers[layer].tables.length, 0);
    const isProductSource = state.layer === "gold" && currentDataProduct()?.domain_ids.includes(domain.id);
    return `<button class="domain-item ${domain.id === state.domainId || isProductSource ? "active" : ""}" data-domain="${esc(domain.id)}"><span class="domain-glyph">${["◉", "◌", "◇", "▦"][index % 4]}</span><span>${esc(domain.name)}</span><span class="domain-table-count">${count}</span></button>`;
  }).join("");
}

function modelLayerStatus(layer) {
  return Object.hasOwn(layerStatuses, layer.status) ? layer.status : "not_started";
}

function overviewScope() {
  const allProducts = state.architecture.data_products;
  const allUseCases = useCases();
  const product = allProducts.find(item => item.id === state.focusedOutputId);
  const useCase = allUseCases.find(item => item.id === state.focusedOutputId);
  const products = useCase ? allProducts.filter(item => useCase.product_ids.includes(item.id)) : allProducts;
  const feedingProducts = product ? [product] : products;
  const domainIds = new Set(feedingProducts.flatMap(item => item.domain_ids));
  const domains = product || useCase
    ? state.architecture.domains.filter(domain => domainIds.has(domain.id))
    : state.architecture.domains;
  return { focused: useCase ?? product, product, useCase, domains, products, cases: useCase ? [useCase] : allUseCases };
}

function renderArchitectureOverview() {
  const { focused, useCase, domains, products, cases } = overviewScope();
  $("#architecture-issue-count").textContent = architectureIssues().length;
  $("#map-domain-focus").hidden = !focused;
  $("#map-domain-focus-status").textContent = focused
    ? useCase
      ? `${products.length} Gold data product${products.length === 1 ? "" : "s"} and ${domains.length} upstream domain${domains.length === 1 ? "" : "s"} feed ${useCase.name}`
      : `${domains.length} of ${state.architecture.domains.length} domains feed ${focused.name}`
    : "";
  $("#overview-show-all-domains").textContent = useCase ? "Show full map" : "Show all domains";
  const summary = $("#architecture-summary");
  summary.hidden = Boolean(focused);
  if (!focused) {
    const layers = modelContainers().flatMap(container => Object.values(container.layers));
    const tableCount = layers.reduce((count, layer) => count + layer.tables.length, 0);
    summary.innerHTML = [
      [domains.length, "domain", "domains"],
      [products.length, "data product", "data products"],
      [cases.length, "use case", "use cases"],
      [tableCount, "table", "tables"]
    ].map(([count, singular, plural]) => `<span>${count} ${count === 1 ? singular : plural}</span>`).join("");
  }

  const grid = $("#architecture-grid");
  const emptyDomains = domains.length ? "" : '<div class="architecture-empty"><strong>No data domains yet</strong><p>Add a domain to start mapping its layers.</p><button class="button button-primary" id="empty-overview-add-domain">＋ Add your first domain</button></div>';
  const subtitles = { bronze: "Raw ingestion", silver_standardized: "Cleaned per domain", silver_integrated: "Cross-domain models" };
  const renameButton = layer => `<button type="button" class="mini-button" data-rename-layer="${layer}" aria-label="Rename ${esc(layerLabel(layer))} layer">Rename</button>`;
  const layerMenu = (layer, actions) => `<details class="overview-layer-menu" name="overview-layer-menu" data-layer-menu="${layer}"><summary class="mini-button" aria-label="Actions for ${esc(layerLabel(layer))}">…</summary><div class="overview-layer-actions">${actions}</div></details>`;
  const layers = domainLayers();
  const headers = layers.map((layer, index) => {
    const name = esc(layerLabel(layer));
    const moveButton = (direction, label, arrow, disabled) => `<button type="button" class="mini-button" data-move-layer="${layer}" data-direction="${direction}" aria-label="Move ${name} ${label}" title="Move ${label}" ${disabled ? "disabled" : ""}>${arrow}</button>`;
    const removeButton = `<button type="button" class="mini-button delete" data-remove-layer="${layer}" aria-label="Remove ${name} layer" title="Remove layer">×</button>`;
    const actions = renameButton(layer) + moveButton(-1, "left", "←", index === 0)
      + moveButton(1, "right", "→", index === layers.length - 1) + removeButton;
    return `<div class="overview-column-header"><span><strong>${name}</strong><small>${subtitles[layer] ?? ""}</small></span>${layerMenu(layer, actions)}</div>`;
  });
  const header = `<div class="overview-grid-header"><div class="overview-domain-header">DATA DOMAIN</div><div class="overview-column-header source-system"><span class="layer-symbol">⌘</span><span><strong>Source systems</strong><small>Origins of data</small></span></div><div class="overview-header-flow" aria-hidden="true"></div>${headers.map((item, index) => `${item}${index < headers.length - 1 ? '<div class="overview-header-flow" aria-hidden="true"></div>' : ""}`).join("")}</div>`;
  const rows = domains.map((domain, index) => {
    const total = domainLayers().reduce((count, layer) => count + domain.layers[layer].tables.length, 0);
    const domainCell = `<div class="overview-domain-cell"><div class="overview-domain-identity"><span class="domain-glyph">${["◉", "◌", "◇", "▦"][index % 4]}</span><span><strong>${esc(domain.name)}</strong></span></div><span class="overview-domain-total">${total} table${total === 1 ? "" : "s"}</span></div>`;
    const sourceSystems = domain.source_systems ?? (domain.source ? [domain.source] : []);
    const sourceItems = sourceSystems.length
      ? `<div class="overview-source-list">${sourceSystems.map(source => `<span class="overview-source-tag">${esc(source)}</span>`).join("")}</div>`
      : '<span class="overview-source-empty">No source systems added</span>';
    const sourceCell = `<div class="overview-source-system"><span class="overview-source-icon" aria-hidden="true">⌘</span>${sourceItems}</div>`;
    const layerCell = layer => {
      const model = domain.layers[layer];
      const tables = model.tables;
      const names = tables.slice(0, 3).map(table => `<span class="overview-table-name" title="${esc(table.name)}"><span>▤</span>${esc(table.name)}</span>`).join("");
      const more = tables.length > 3 ? `<span class="overview-more">+${tables.length - 3} more</span>` : "";
      const empty = tables.length ? "" : '<span class="overview-no-tables">No tables modeled</span>';
      const status = modelLayerStatus(model);
      const name = `${domain.name} / ${layerLabel(layer)}`;
      return `<button type="button" class="overview-layer ${layer}" data-domain="${esc(domain.id)}" data-layer="${layer}" data-status="${status}" aria-label="Open ${esc(name)} ERD. Status ${layerStatuses[status]}">
        <span class="overview-layer-meta"><strong>${tables.length} table${tables.length === 1 ? "" : "s"}</strong><span>${model.relationships.length} rel.</span></span>
        <span class="overview-table-list">${names}${more}${empty}</span>
      </button>`;
    };
    return `<div class="overview-row" data-domain-row="${esc(domain.id)}">${domainCell}${sourceCell}${domainLayers().map(layer => `<div class="overview-flow-arrow" aria-hidden="true"><span>→</span></div>${layerCell(layer)}`).join("")}</div>`;
  }).join("");
  const renderOutputCard = (item, layer, sourceIds) => {
    const isUseCase = layer === "use_case";
    const sources = sourceIds.map(id => modelContainer(id)).filter(Boolean);
    const model = item.layers[layer];
    const tables = model.tables;
    const status = modelLayerStatus(model);
    const preview = tables.slice(0, 3).map(table => `<span class="overview-table-name" title="${esc(table.name)}"><span>▤</span>${esc(table.name)}</span>`).join("");
    const more = tables.length > 3 ? `<span class="overview-more">+${tables.length - 3} more</span>` : "";
    const current = item.id === focused?.id;
    const focusTitle = current ? "Clear focus" : isUseCase ? "Show upstream products and domains" : "Show feeding domains";
    const title = `<button type="button" class="overview-product-focus" data-focus-output aria-label="${esc(item.name)}. Status ${layerStatuses[status]}" aria-pressed="${current}" title="${focusTitle}"><strong>${esc(item.name)}</strong></button>`;
    return `<article class="overview-product-card${isUseCase ? " overview-use-case-card" : ""}${current ? " overview-product-focused" : ""}" data-output-id="${esc(item.id)}" data-output-layer="${layer}" data-status="${status}"><div class="overview-product-main"><div class="overview-product-heading-row"><span class="overview-product-icon" aria-hidden="true">${isUseCase ? "⌘" : "◇"}</span><div class="overview-product-identity">${title}<small>${esc(item.description || (isUseCase ? "Use case" : `${layerLabel("gold")} data product`))}</small></div></div><div class="overview-product-actions-row"><span class="overview-product-count">${tables.length} table${tables.length === 1 ? "" : "s"}</span><div class="overview-product-actions"><button type="button" class="mini-button" data-output-open>Open ERD <span aria-hidden="true">↗</span></button><button type="button" class="mini-button" data-output-edit>Edit</button></div></div></div><div class="overview-product-sources"><strong>${isUseCase ? "Consumes" : "Fed by"}</strong><div class="overview-product-source-list">${sources.map(source => `<span class="overview-product-source">${esc(source.name)}</span>`).join("")}</div></div>${tables.length ? `<div class="overview-product-tables">${preview}${more}</div>` : '<div class="overview-no-tables">No tables yet</div>'}</article>`;
  };
  const productCards = products.map(product => renderOutputCard(product, "gold", product.domain_ids)).join("");
  const useCaseCards = cases.map(item => renderOutputCard(item, "use_case", item.product_ids)).join("");
  grid.innerHTML = `<div class="architecture-map-layout" style="--map-min-width: ${Math.max(970, 675 + layers.length * 145)}px"><svg class="architecture-flow-links" aria-hidden="true"><defs><marker id="architecture-flow-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto"><path d="M 0 0 L 10 5 L 0 10 z"></path></marker></defs></svg><div class="architecture-domain-map">${header}${rows}${emptyDomains}</div><section class="overview-products"><div class="overview-products-heading"><div><h2>${esc(layerLabel("gold"))} data products</h2><p>Arrows show feeding domains.</p></div>${layerMenu("gold", renameButton("gold"))}</div>${productCards ? `<div class="overview-products-grid">${productCards}</div>` : '<div class="overview-products-empty">Create a data product to define a cross-domain output.</div>'}</section><section class="overview-products" id="overview-use-cases"><div class="overview-products-heading"><div><h2>Use cases</h2><p>Consume one or more Gold data products.</p></div></div>${useCaseCards ? `<div class="overview-products-grid">${useCaseCards}</div>` : '<div class="overview-products-empty">Add a use case to show what your data products support.</div>'}</section></div>`;
  requestAnimationFrame(renderArchitectureLinks);
}

function renderArchitectureLinks() {
  const layout = $(".architecture-map-layout");
  const svg = $(".architecture-flow-links");
  if (!layout || !svg || $("#architecture-view").hidden) return;
  const bounds = layout.getBoundingClientRect();
  const width = layout.scrollWidth;
  const height = layout.scrollHeight;
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  svg.querySelectorAll(".architecture-flow-link").forEach(path => path.remove());

  const finalDomainLayer = domainLayers().at(-1);
  const sources = finalDomainLayer
    ? [...layout.querySelectorAll(".overview-layer")].filter(card => card.dataset.layer === finalDomainLayer)
    : [...layout.querySelectorAll(".overview-row")];
  const outputs = new Map([...layout.querySelectorAll("[data-output-id]")].map(card => [card.dataset.outputId, card]));
  const domainSources = new Map(sources.map(card => [card.dataset.domain ?? card.dataset.domainRow, card]));
  const { product, products, cases } = overviewScope();
  const links = [
    ...(product ? [product] : products).map(item => ({ id: item.id, sources: item.domain_ids, cards: domainSources })),
    ...cases.map(item => ({ id: item.id, sources: item.product_ids, cards: outputs })),
  ];
  for (const link of links) {
    const target = outputs.get(link.id);
    if (!target) continue;
    const targetBounds = target.getBoundingClientRect();
    for (const sourceId of link.sources) {
      const source = link.cards.get(sourceId);
      if (!source) continue;
      const sourceBounds = source.getBoundingClientRect();
      const fromX = sourceBounds.right - bounds.left;
      const fromY = sourceBounds.top + sourceBounds.height / 2 - bounds.top;
      const toX = targetBounds.left - bounds.left;
      const toY = targetBounds.top + targetBounds.height / 2 - bounds.top;
      const bend = Math.max(24, (toX - fromX) / 2);
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("class", "architecture-flow-link");
      path.setAttribute("d", `M ${fromX} ${fromY} C ${fromX + bend} ${fromY}, ${toX - bend} ${toY}, ${toX} ${toY}`);
      path.setAttribute("marker-end", "url(#architecture-flow-arrow)");
      svg.append(path);
    }
  }
}

function updateDiagramViewport() {
  const canvas = $("#canvas");
  const frame = $("#diagram-frame");
  const content = $("#diagram-content");
  const zoom = state.diagramZoom;
  const cards = [...content.querySelectorAll(".table-card")];
  const contentWidth = Math.max(
    canvas.clientWidth / zoom,
    ...cards.map(card => Number.parseFloat(card.style.left) + card.offsetWidth + 32),
    1
  );
  const contentHeight = Math.max(
    canvas.clientHeight / zoom,
    ...cards.map(card => Number.parseFloat(card.style.top) + card.offsetHeight + 32),
    1
  );
  content.style.width = `${contentWidth}px`;
  content.style.height = `${contentHeight}px`;
  content.style.transform = `scale(${zoom})`;
  frame.style.width = `${Math.max(canvas.clientWidth, contentWidth * zoom)}px`;
  frame.style.height = `${Math.max(canvas.clientHeight, contentHeight * zoom)}px`;
  $("#diagram-zoom-level").textContent = `${Math.round(zoom * 100)}%`;
}

function setDiagramZoom(zoom, preserveCenter = true) {
  const canvas = $("#canvas");
  const previousZoom = state.diagramZoom;
  const centerX = (canvas.scrollLeft + canvas.clientWidth / 2) / previousZoom;
  const centerY = (canvas.scrollTop + canvas.clientHeight / 2) / previousZoom;
  state.diagramZoom = Math.max(0.1, Math.min(2, Math.round(zoom * 100) / 100));
  updateDiagramViewport();
  if (preserveCenter) {
    canvas.scrollLeft = Math.max(0, centerX * state.diagramZoom - canvas.clientWidth / 2);
    canvas.scrollTop = Math.max(0, centerY * state.diagramZoom - canvas.clientHeight / 2);
  } else {
    canvas.scrollLeft = 0;
    canvas.scrollTop = 0;
  }
  renderConnections();
}

function fitDiagramToView() {
  const canvas = $("#canvas");
  const cards = [...$("#diagram-content").querySelectorAll(".table-card")];
  if (!cards.length) {
    setDiagramZoom(1, false);
    return;
  }
  const right = Math.max(...cards.map(card => Number.parseFloat(card.style.left) + card.offsetWidth + 32));
  const bottom = Math.max(...cards.map(card => Number.parseFloat(card.style.top) + card.offsetHeight + 32));
  const zoom = Math.min(2, (canvas.clientWidth - 48) / right, (canvas.clientHeight - 48) / bottom);
  setDiagramZoom(zoom, false);
}

function setRelationshipStart(selection, button) {
  state.relationshipStart = selection;
  const selected = $(".column-relationship[aria-pressed=true]", $("#diagram-content"));
  selected?.setAttribute("aria-pressed", "false");
  button?.setAttribute("aria-pressed", "true");
  $("#relationship-selection-status").textContent = selection
    ? `Selected ${selection.table.name}.${selection.column.name}. Choose a column in another table, or press Esc to cancel.`
    : "";
}

function selectRelationshipColumn(table, columnId, button) {
  const layer = currentLayer();
  const column = table.columns.find(item => item.id === columnId);
  if (!column) return;
  const start = state.relationshipStart?.layer === layer ? state.relationshipStart : null;
  if (start?.column === column && start.table === table) {
    setRelationshipStart(null);
  } else if (start && start.table !== table) {
    openRelationshipModal(start, { table, column });
  } else {
    setRelationshipStart({ layer, table, column }, button);
  }
}

function renderDiagram() {
  const layer = currentLayer();
  const content = $("#diagram-content");
  const tables = layer?.tables ?? [];
  const start = state.relationshipStart;
  if (start && (start.layer !== layer || !tables.includes(start.table) || !start.table.columns.includes(start.column))) {
    setRelationshipStart(null);
  }
  $("#empty-state").classList.toggle("hidden", tables.length > 0);
  $("#diagram-summary").textContent = `${tables.length} table${tables.length === 1 ? "" : "s"} · ${layer?.relationships.length ?? 0} relationship${layer?.relationships.length === 1 ? "" : "s"}`;
  $("#relationship-count").textContent = layer?.relationships.length ?? 0;
  $("#diagram-issue-count").textContent = diagramIssues().length;
  if (!tables.some(table => table.id === state.selectedTableId)) state.selectedTableId = null;
  content.querySelectorAll(".table-card").forEach(card => card.remove());
  tables.forEach((table, index) => {
    const card = document.createElement("article");
    const expanded = state.expandedTableId === table.id;
    card.className = `table-card${state.selectedTableId === table.id ? " selected" : ""}${expanded ? " expanded" : ""}`;
    card.dataset.id = table.id;
    card.style.left = `${table.x ?? 30 + (index % 3) * 260}px`;
    card.style.top = `${table.y ?? 28 + Math.floor(index / 3) * 230}px`;
    const visibleColumns = expanded ? table.columns : table.columns.slice(0, 7);
    const columns = visibleColumns.map(column => {
      const selected = state.relationshipStart?.table === table && state.relationshipStart?.column === column;
      return `<div class="column-row" data-column-id="${esc(column.id)}">${expanded ? '<span class="column-drag-handle" aria-hidden="true" title="Drag to reorder">⠿</span>' : ""}<button type="button" class="column-relationship" aria-label="Select ${esc(table.name)}.${esc(column.name)} for a relationship" aria-pressed="${selected}" title="Select ${esc(column.name)} for a relationship"><span class="key-badge ${column.fk ? "fk-badge" : ""}">${column.pk ? "PK" : column.fk ? "FK" : ""}</span>${column.cde ? '<span class="cde-badge">CDE</span>' : ""}<span class="column-name">${esc(column.name)}</span>${column.known_issue ? issueBadge() : ""}<span class="column-type">${esc(column.type)}</span></button><details class="column-options"><summary aria-label="Options for ${esc(column.name)}" title="Column options">…</summary><div class="column-actions"><button type="button" class="button button-outline column-lineage-button">View lineage</button></div></details>${expanded ? `<button type="button" class="column-delete" title="Delete column" aria-label="Delete column ${esc(column.name)}">🗑</button>` : ""}</div>`;
    }).join("");
    const expandLabel = expanded ? `Collapse ${table.name} columns` : `Expand ${table.name} to show all columns`;
    card.innerHTML = `<div class="table-card-head"><span class="table-type-icon">▤</span><span class="table-name">${esc(table.name)}</span>${table.known_issue ? issueBadge() : table.columns.some(column => column.known_issue) ? issueBadge("Contains columns with known issues") : ""}<button class="table-expand" type="button" aria-expanded="${expanded}" title="${esc(expandLabel)}" aria-label="${esc(expandLabel)}">☝︎</button><button class="table-menu" title="Edit table" aria-label="Edit table">···</button></div>${state.layer === "bronze" && table.source_system ? `<div class="table-source-system-label">⌘ ${esc(table.source_system)}</div>` : ""}${columns}${!expanded && table.columns.length > 7 ? `<div class="column-row"><span class="key-badge empty"></span><span class="column-name">+ ${table.columns.length - 7} more columns</span></div>` : ""}<div class="table-card-foot">${table.transformation?.length ? `<button class="tf-badge" type="button" title="View transformation">${transformations.counts(table)}</button>` : ""}${table.columns.length} column${table.columns.length === 1 ? "" : "s"}</div>`;
    card.addEventListener("click", event => {
      if (card.dataset.tableDragged) { delete card.dataset.tableDragged; return; }
      if (card.dataset.columnReordered) { delete card.dataset.columnReordered; return; }
      if (event.target.closest(".tf-badge")) { transformations.open(table); return; }
      if (event.target.closest(".table-menu")) { openTableModal(table); return; }
      if (event.target.closest(".table-expand, .table-card-head")) {
        state.selectedTableId = table.id;
        state.expandedTableId = expanded ? null : table.id;
        renderDiagram();
        return;
      }
      if (event.target.closest(".column-delete")) {
        const column = table.columns.find(item => item.id === event.target.closest(".column-row").dataset.columnId);
        if (column) deleteTableColumn(table, column);
        return;
      }
      if (event.target.closest(".column-drag-handle")) return;
      const columnRow = event.target.closest(".column-row[data-column-id]");
      if (columnRow) {
        const options = event.target.closest(".column-options");
        if (options) {
          if (event.target.closest(".column-lineage-button")) {
            options.open = false;
            $("summary", options).focus();
            openColumnLineage(currentModelId(), state.layer, table.id, columnRow.dataset.columnId);
          }
        } else {
          selectRelationshipColumn(table, columnRow.dataset.columnId, $(".column-relationship", columnRow));
        }
        return;
      }
      state.selectedTableId = table.id;
      renderDiagram();
    });
    card.addEventListener("keydown", event => {
      if (!expanded || !event.target.matches(".column-relationship") || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
      const row = event.target.closest(".column-row");
      const movingUp = event.key === "ArrowUp";
      const targetRow = movingUp ? row.previousElementSibling : row.nextElementSibling;
      if (!targetRow?.matches(".column-row[data-column-id]")) return;
      event.preventDefault();
      if (reorderTableColumns(card, table, row, targetRow, movingUp)) {
        event.target.focus();
        save();
        renderInspector();
      }
    });
    attachDrag(card, table);
    attachColumnReorder(card, table);
    content.append(card);
  });
  updateDiagramViewport();
  renderConnections();
  renderInspector();
}

function silverFlowData() {
  const standardized = state.architecture.domains.flatMap(domain => domain.layers.silver_standardized.tables.map(table => ({
    domain,
    layer: "silver_standardized",
    table
  })));
  const integrated = state.architecture.domains.flatMap(domain => domain.layers.silver_integrated.tables.map(table => ({
    domain,
    layer: "silver_integrated",
    table
  })));
  const standardizedByKey = new Map(standardized.map(entry => [JSON.stringify(tableReference(entry)), entry]));
  const integratedSources = new Map(integrated.map(entry => {
    const references = new Map();
    for (const column of [...entry.table.columns, { source_tables: transformations.refs(entry.table) }]) {
      for (const reference of [...(column.source_tables ?? []), ...(column.source_columns ?? [])]) {
        if (reference.layer === "silver_standardized") {
          const source = standardizedByKey.get(JSON.stringify({
            domain_id: reference.domain_id,
            layer: reference.layer,
            table_id: reference.table_id
          }));
          if (source) references.set(JSON.stringify(tableReference(source)), source);
        }
      }
    }
    return [JSON.stringify(tableReference(entry)), [...references.values()]];
  }));
  const standardizedDependents = new Map(standardized.map(entry => [JSON.stringify(tableReference(entry)), []]));
  for (const [targetKey, sources] of integratedSources) {
    for (const source of sources) standardizedDependents.get(JSON.stringify(tableReference(source)))?.push(targetKey);
  }
  return { standardized, integrated, integratedSources, standardizedDependents };
}

function renderSilverFlow() {
  const enabled = silverLayers.includes(state.layer) && silverLayers.every(layer => domainLayers().includes(layer));
  if (!enabled) state.silverFlow = false;
  const toggle = $("#toggle-silver-flow");
  toggle.hidden = !enabled;
  toggle.setAttribute("aria-pressed", String(state.silverFlow));
  toggle.title = state.silverFlow ? "Return to the ERD" : "View Silver table lineage";
  $("span", toggle).textContent = state.silverFlow ? "Back to ERD" : "Silver lineage";
  $("#work-area").hidden = state.silverFlow && enabled;
  $("#silver-flow-view").hidden = !state.silverFlow || !enabled;
  if (!state.silverFlow || !enabled) return;

  const { standardized, integrated, integratedSources, standardizedDependents } = silverFlowData();
  const standardizedByKey = new Map(standardized.map(entry => [JSON.stringify(tableReference(entry)), entry]));
  const integratedByKey = new Map(integrated.map(entry => [JSON.stringify(tableReference(entry)), entry]));
  const selected = state.silverFlowSelected;
  const selectedEntry = selected
    ? (selected.layer === "silver_standardized" ? standardizedByKey : integratedByKey).get(selected.key)
    : null;
  const connectedKeys = new Set();
  if (selectedEntry?.layer === "silver_standardized") {
    for (const targetKey of standardizedDependents.get(selected.key) ?? []) connectedKeys.add(targetKey);
  } else if (selectedEntry) {
    for (const source of integratedSources.get(selected.key) ?? []) connectedKeys.add(JSON.stringify(tableReference(source)));
  }

  const renderLane = (entries, lane, elementId) => {
    const container = $(`#${elementId}`);
    container.innerHTML = state.architecture.domains.map(domain => {
      const domainEntries = entries.filter(entry => entry.domain.id === domain.id);
      if (!domainEntries.length) return "";
      const cards = domainEntries.map(entry => {
        const key = JSON.stringify(tableReference(entry));
        const isSelected = selected?.key === key;
        const isConnected = connectedKeys.has(key);
        const sources = lane === "integrated" ? integratedSources.get(key) ?? [] : [];
        const usedByCount = lane === "standardized"
          ? (standardizedDependents.get(key) ?? []).length
          : 0;
        const lineageLabel = lane === "standardized"
          ? (usedByCount ? `Used by ${usedByCount} integrated table${usedByCount === 1 ? "" : "s"}` : "No integrated references")
          : (sources.length ? `${sources.length} standardized source${sources.length === 1 ? "" : "s"}` : "No standardized sources");
        const sourceList = sources.length
          ? `<div class="silver-flow-sources">${sources.map(source => `<span title="${esc(source.domain.name)} / ${esc(source.table.name)}">← ${esc(source.domain.name)} / ${esc(source.table.name)}</span>`).join("")}</div>`
          : "";
        return `<button type="button" class="silver-flow-table${isSelected ? " selected" : ""}${isConnected ? " connected" : ""}" data-flow-layer="${lane === "standardized" ? "silver_standardized" : "silver_integrated"}" data-flow-key="${esc(key)}" aria-pressed="${isSelected}"><span class="silver-flow-table-name">${esc(entry.table.name)}</span><span class="silver-flow-table-meta">${lineageLabel}</span>${sourceList}</button>`;
      }).join("");
      return `<section class="silver-flow-domain"><h3>${esc(domain.name)}</h3><div class="silver-flow-domain-tables">${cards}</div></section>`;
    }).join("") || '<p class="silver-flow-empty">No tables in this Silver layer yet.</p>';
  };
  renderLane(standardized, "standardized", "silver-flow-standardized");
  renderLane(integrated, "integrated", "silver-flow-integrated");
  $("#silver-flow-standardized-count").textContent = `${standardized.length} table${standardized.length === 1 ? "" : "s"}`;
  $("#silver-flow-integrated-count").textContent = `${integrated.length} table${integrated.length === 1 ? "" : "s"}`;

  const selection = $("#silver-flow-selection");
  if (!selectedEntry) {
    selection.textContent = "Select a table to see its direct Silver lineage.";
  } else if (selectedEntry.layer === "silver_standardized") {
    selection.textContent = connectedKeys.size
      ? `${selectedEntry.domain.name} / ${selectedEntry.table.name} is referenced by ${connectedKeys.size} Silver integrated table${connectedKeys.size === 1 ? "" : "s"}.`
      : `${selectedEntry.domain.name} / ${selectedEntry.table.name} has no Silver integrated references.`;
  } else {
    selection.textContent = connectedKeys.size
      ? `${selectedEntry.domain.name} / ${selectedEntry.table.name} references ${connectedKeys.size} Silver standardized source${connectedKeys.size === 1 ? "" : "s"}.`
      : `${selectedEntry.domain.name} / ${selectedEntry.table.name} has no Silver standardized sources.`;
  }
  renderSilverFlowLinks();
}

function renderSilverFlowLinks() {
  const svg = $("#silver-flow-links");
  if (!state.silverFlow || $("#silver-flow-view").hidden) return;
  const bounds = $(".silver-flow-lanes").getBoundingClientRect();
  svg.setAttribute("viewBox", `0 0 ${bounds.width} ${bounds.height}`);
  svg.setAttribute("width", String(bounds.width));
  svg.setAttribute("height", String(bounds.height));
  svg.querySelectorAll(".silver-flow-link").forEach(path => path.remove());

  const selected = state.silverFlowSelected;
  const { integratedSources } = silverFlowData();
  for (const [targetKey, sources] of integratedSources) {
    const target = [...$("#silver-flow-integrated").querySelectorAll("[data-flow-key]")]
      .find(button => button.dataset.flowKey === targetKey);
    if (!target) continue;
    for (const source of sources) {
      const sourceKey = JSON.stringify(tableReference(source));
      const sourceButton = [...$("#silver-flow-standardized").querySelectorAll("[data-flow-key]")]
        .find(button => button.dataset.flowKey === sourceKey);
      if (!sourceButton) continue;
      const sourceBounds = sourceButton.getBoundingClientRect();
      const targetBounds = target.getBoundingClientRect();
      const x1 = sourceBounds.right - bounds.left;
      const y1 = sourceBounds.top + sourceBounds.height / 2 - bounds.top;
      const x2 = targetBounds.left - bounds.left;
      const y2 = targetBounds.top + targetBounds.height / 2 - bounds.top;
      const midpoint = (x1 + x2) / 2;
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      const selectedLink = selected && (selected.key === sourceKey || selected.key === targetKey);
      path.setAttribute("class", `silver-flow-link${selectedLink ? " active" : ""}`);
      path.setAttribute("d", `M ${x1} ${y1} C ${midpoint} ${y1}, ${midpoint} ${y2}, ${x2} ${y2}`);
      path.setAttribute("marker-end", `url(#silver-flow-arrow${selectedLink ? "-active" : ""})`);
      svg.append(path);
    }
  }
}

function renderConnections() {
  if (!state.architecture) return;
  updateDiagramViewport();
  const svg = $("#connections");
  svg.innerHTML = "";
  const layer = currentLayer();
  const content = $("#diagram-content");
  const byId = Object.fromEntries((layer?.tables ?? []).map(table => [table.id, table]));
  (layer?.relationships ?? []).forEach(relation => {
    const from = byId[relation.fromTable], to = byId[relation.toTable];
    if (!from || !to) return;
    const fromCard = content.querySelector(`[data-id="${CSS.escape(from.id)}"]`);
    const toCard = content.querySelector(`[data-id="${CSS.escape(to.id)}"]`);
    if (!fromCard || !toCard) return;
    const fromLeft = fromCard.offsetLeft, toLeft = toCard.offsetLeft;
    const rightward = fromLeft + fromCard.offsetWidth / 2 <= toLeft + toCard.offsetWidth / 2;
    const endpointY = (card, columnId) => {
      const row = card.querySelector(`[data-column-id="${CSS.escape(String(columnId))}"]`) ?? $(".table-card-foot", card);
      return card.offsetTop + row.offsetTop + row.offsetHeight / 2;
    };
    const x1 = fromLeft + (rightward ? fromCard.offsetWidth : 0);
    const x2 = toLeft + (rightward ? 0 : toCard.offsetWidth);
    const y1 = endpointY(fromCard, relation.fromColumn);
    const y2 = endpointY(toCard, relation.toColumn);
    const midpoint = (x1 + x2) / 2;
    const group = document.createElementNS(svg.namespaceURI, "g");
    group.setAttribute("class", "relation-control");
    group.setAttribute("role", "button");
    group.setAttribute("tabindex", "0");
    const label = `Edit relationship ${relationshipDescription(relation, layer.tables)}`;
    group.setAttribute("aria-label", label);
    const title = document.createElementNS(svg.namespaceURI, "title");
    title.textContent = label;
    group.append(title);
    const geometry = `M ${x1} ${y1} C ${midpoint} ${y1}, ${midpoint} ${y2}, ${x2} ${y2}`;
    for (const className of ["relation-hit", "relation-line"]) {
      const path = document.createElementNS(svg.namespaceURI, "path");
      path.setAttribute("class", className);
      path.setAttribute("d", geometry);
      group.append(path);
    }
    const text = document.createElementNS(svg.namespaceURI, "text");
    text.setAttribute("class", "relation-label");
    text.setAttribute("x", String(midpoint));
    text.setAttribute("y", String((y1 + y2) / 2 - 5));
    text.setAttribute("text-anchor", "middle");
    text.textContent = relation.cardinality || "1 : N";
    group.append(text);
    group.addEventListener("click", () => openRelationshipModal(null, null, relation));
    group.addEventListener("keydown", event => {
      if (!["Enter", " "].includes(event.key)) return;
      event.preventDefault();
      group.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    svg.append(group);
  });
}

function renderInspector() {
  const inspector = $("#inspector");
  const table = currentLayer()?.tables.find(item => item.id === state.selectedTableId);
  if (!table) {
    inspector.innerHTML = '<div class="inspector-empty"><div class="inspector-empty-icon">⌖</div><strong>Select a table</strong><p>Click a table on the canvas to inspect its columns and properties.</p></div>';
    return;
  }
  const rels = currentLayer().relationships.filter(relation => relation.fromTable === table.id || relation.toTable === table.id);
  inspector.innerHTML = `<div class="inspector-heading"><h2><span class="table-type-icon">▤</span>${esc(table.name)}</h2><div class="inspector-actions"><button class="mini-button" data-edit>Edit</button><button class="mini-button delete" data-delete>Delete</button></div></div>
    ${state.layer === "bronze" ? `<div class="inspector-label">SOURCE SYSTEM</div><div class="inspector-description">${esc(table.source_system || "Not assigned")}</div>` : ""}
    ${transformations.inspector(table)}
    <div class="inspector-label">DESCRIPTION</div><div class="inspector-description">${esc(table.description || "No description added.")}</div>
    ${table.known_issue ? `<p class="known-issue-note"><strong>Known issue</strong> ${esc(table.known_issue)}</p>` : ""}
    <div class="inspector-label">OVERVIEW</div><div class="inspector-stat"><span>Columns</span><strong>${table.columns.length}</strong></div><div class="inspector-stat"><span>Relationships</span><strong>${rels.length}</strong></div>
    <div class="inspector-label">COLUMNS</div><div class="inspector-fields">${table.columns.map(renderInspectorColumn).join("")}</div>
    ${rels.length ? `<div class="inspector-label">RELATIONSHIPS</div>${rels.map(relation => { const from = currentLayer().tables.find(item => item.id === relation.fromTable); const to = currentLayer().tables.find(item => item.id === relation.toTable); const fromColumn = from?.columns.find(column => column.id === relation.fromColumn); const toColumn = to?.columns.find(column => column.id === relation.toColumn); return `<div class="inspector-rel"><span>${esc(relation.cardinality || "1 : N")} · ${esc(from?.name ?? "Unknown table")}.${esc(fromColumn?.name ?? "?")} → ${esc(to?.name ?? "Unknown table")}.${esc(toColumn?.name ?? "?")}</span><button type="button" class="mini-button delete remove-relationship" data-relationship-id="${esc(relation.id)}" aria-label="Remove relationship">Remove</button></div>`; }).join("")}` : ""}`;
  inspector.querySelectorAll("[data-tf]").forEach(button => {
    button.onclick = () => transformations.open(table, button.dataset.tf);
  });
  $("[data-edit]", inspector).addEventListener("click", () => openTableModal(table));
  $("[data-delete]", inspector).addEventListener("click", () => deleteTable(table));
  inspector.querySelectorAll(".remove-relationship").forEach(button => button.addEventListener("click", () => {
    const relation = rels.find(item => item.id === button.dataset.relationshipId);
    if (!relation || !confirm("Remove this relationship? The tables and columns will be kept.")) return;
    currentLayer().relationships = currentLayer().relationships.filter(item => item.id !== relation.id);
    mutateAndRender();
  }));
  inspector.querySelectorAll(".show-column-sql").forEach(button => button.addEventListener("click", () => {
    const preview = button.closest(".inspector-field").querySelector(".column-sql-preview");
    preview.hidden = !preview.hidden;
    button.textContent = preview.hidden ? "Show SQL" : "Hide SQL";
    button.setAttribute("aria-expanded", String(!preview.hidden));
  }));
  inspector.querySelectorAll(".view-column-lineage").forEach(button => button.addEventListener("click", () => {
    openColumnLineage(currentModelId(), state.layer, table.id, button.dataset.columnId);
  }));
}

function attachDrag(card, table) {
  let startX, startY, originalX, originalY, moved = false;
  card.addEventListener("pointerdown", event => {
    if (event.target.closest("button, .column-row[data-column-id]")) return;
    startX = event.clientX; startY = event.clientY; originalX = table.x; originalY = table.y; moved = false;
    card.setPointerCapture(event.pointerId);
    card.classList.add("dragging");
  });
  card.addEventListener("pointermove", event => {
    if (!card.hasPointerCapture(event.pointerId)) return;
    const dx = (event.clientX - startX) / state.diagramZoom, dy = (event.clientY - startY) / state.diagramZoom;
    if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
    table.x = Math.max(8, originalX + dx); table.y = Math.max(8, originalY + dy);
    card.style.left = `${table.x}px`; card.style.top = `${table.y}px`;
    renderConnections();
  });
  card.addEventListener("pointerup", event => {
    if (!card.hasPointerCapture(event.pointerId)) return;
    card.releasePointerCapture(event.pointerId); card.classList.remove("dragging");
    if (moved) {
      card.dataset.tableDragged = "true";
      setTimeout(() => delete card.dataset.tableDragged, 0);
      save();
    }
  });
}

function reorderTableColumns(card, table, sourceRow, targetRow, insertBefore) {
  if (!targetRow || sourceRow === targetRow) return false;
  const sourceIndex = table.columns.findIndex(column => column.id === sourceRow.dataset.columnId);
  if (sourceIndex < 0) return false;
  const originalOrder = table.columns.map(column => column.id);
  const [column] = table.columns.splice(sourceIndex, 1);
  const targetIndex = table.columns.findIndex(item => item.id === targetRow.dataset.columnId);
  if (targetIndex < 0) {
    table.columns.splice(sourceIndex, 0, column);
    return false;
  }
  table.columns.splice(targetIndex + (insertBefore ? 0 : 1), 0, column);
  if (table.columns.every((item, index) => item.id === originalOrder[index])) return false;

  const rowsByColumnId = new Map([...card.querySelectorAll(".column-row[data-column-id]")].map(row => [row.dataset.columnId, row]));
  const foot = $(".table-card-foot", card);
  for (const item of table.columns) {
    const row = rowsByColumnId.get(item.id);
    if (row) card.insertBefore(row, foot);
  }
  return true;
}

function attachColumnReorder(card, table) {
  let pending = null, draggedRow = null, dropTarget = null, insertBefore = false;
  const clearDropTarget = () => card.querySelectorAll(".drop-before, .drop-after").forEach(row => row.classList.remove("drop-before", "drop-after"));
  const finish = (event, shouldReorder) => {
    if (!pending || event.pointerId !== pending.pointerId) return;
    const changed = shouldReorder && draggedRow && dropTarget
      ? reorderTableColumns(card, table, draggedRow, dropTarget, insertBefore)
      : false;
    if (pending.handle.hasPointerCapture(event.pointerId)) pending.handle.releasePointerCapture(event.pointerId);
    draggedRow?.classList.remove("column-dragging");
    clearDropTarget();
    pending = null; draggedRow = null; dropTarget = null;
    if (changed) {
      card.dataset.columnReordered = "true";
      setTimeout(() => delete card.dataset.columnReordered, 0);
      save();
      renderInspector();
    }
  };
  card.addEventListener("pointerdown", event => {
    const handle = event.target.closest(".column-drag-handle");
    if (!handle || event.button !== 0) return;
    const row = handle.closest(".column-row[data-column-id]");
    if (!row) return;
    event.preventDefault();
    pending = { row, handle, pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    handle.setPointerCapture(event.pointerId);
  });
  card.addEventListener("pointermove", event => {
    if (!pending || event.pointerId !== pending.pointerId) return;
    if (!draggedRow) {
      if (Math.hypot(event.clientX - pending.x, event.clientY - pending.y) < 4) return;
      draggedRow = pending.row;
      draggedRow.classList.add("column-dragging");
    }
    event.preventDefault();
    clearDropTarget();
    const targetRow = card.ownerDocument.elementFromPoint(event.clientX, event.clientY)?.closest(".column-row[data-column-id]") ?? null;
    if (!targetRow || !card.contains(targetRow) || targetRow === draggedRow) {
      dropTarget = null;
      return;
    }
    dropTarget = targetRow;
    insertBefore = event.clientY < targetRow.getBoundingClientRect().top + targetRow.offsetHeight / 2;
    targetRow.classList.add(insertBefore ? "drop-before" : "drop-after");
  });
  card.addEventListener("pointerup", event => finish(event, true));
  card.addEventListener("pointercancel", event => finish(event, false));
}

function save() {
  const status = $("#save-state");
  status.classList.remove("error"); status.classList.add("saving");
  status.innerHTML = '<span class="save-dot"></span>Saving changes…';
  state.saveQueue = state.saveQueue.then(async () => {
    const response = await fetch("/api/architecture", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(state.architecture) });
    if (!response.ok) throw new Error(await response.text() || `Save failed (${response.status})`);
  }).then(() => {
    state.lastSaveError = null;
    status.classList.remove("saving", "error");
    status.innerHTML = '<span class="save-dot"></span>All changes saved';
  }).catch(error => {
    state.lastSaveError = error;
    status.classList.remove("saving"); status.classList.add("error");
    status.innerHTML = '<span class="save-dot"></span>Save failed';
    console.error("Could not save architecture:", error);
  });
}

function mutateAndRender() { render(); save(); }

function showModal(title, content, onSubmit, submitLabel = "Save changes") {
  const root = $("#modal-root");
  root.innerHTML = `<div class="modal-backdrop"><form class="modal"><div class="modal-head"><h2>${esc(title)}</h2><button type="button" class="modal-close" aria-label="Close">×</button></div><div class="modal-body">${content}<div class="form-error" hidden></div></div><div class="modal-foot"><button type="button" class="button button-quiet modal-cancel">Cancel</button><button type="submit" class="button button-primary">${esc(submitLabel)}</button></div></form></div>`;
  const close = () => { root.innerHTML = ""; };
  $(".modal-close", root).addEventListener("click", close);
  $(".modal-cancel", root).addEventListener("click", close);
  $(".modal-backdrop", root).addEventListener("click", event => { if (event.target.classList.contains("modal-backdrop")) close(); });
  $(".modal", root).addEventListener("submit", async event => {
    event.preventDefault();
    const submit = $(".modal-foot [type=submit]", root);
    submit.disabled = true;
    try { await onSubmit(new FormData(event.currentTarget)); close(); } catch (error) {
      const errorBox = $(".form-error", root); errorBox.textContent = error.message; errorBox.hidden = false;
    } finally {
      if (root.contains(submit)) submit.disabled = false;
    }
  });
}

async function loadVersions() {
  const response = await fetch("/api/versions");
  if (!response.ok) throw new Error(await response.text() || `Could not load versions (${response.status})`);
  const data = await response.json();
  state.versions = data.versions;
  $("#version-count").textContent = state.versions.length;
}

function openCreateVersionModal() {
  const nextVersion = state.versions.length + 1;
  const content = `<p class="version-modal-intro">Create a named snapshot of the entire architecture, including domains, data products, layers, tables, columns, relationships, and diagram positions.</p><label class="field-label">Version name</label><input class="field-input" name="name" required maxlength="80" placeholder="e.g. Q4 analytics baseline" value="Version ${nextVersion}"><label class="field-label">Notes <span class="optional-label">optional</span></label><textarea class="field-textarea" name="description" maxlength="500" placeholder="What changed in this version?"></textarea>`;
  showModal("Create architecture version", content, async form => {
    const name = form.get("name").trim();
    if (!name) throw new Error("Enter a name for this version.");
    await state.saveQueue;
    if (state.lastSaveError) throw new Error("The current architecture has unsaved changes. Resolve the save error before creating a version.");
    const response = await fetch("/api/versions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, description: form.get("description").trim() })
    });
    if (!response.ok) throw new Error(await response.text() || `Could not create version (${response.status})`);
    await loadVersions();
  });
}

function renderVersionHistory() {
  const root = $("#modal-root");
  const versions = state.versions;
  const list = versions.length ? versions.map((version, index) => {
    const date = new Date(version.created_at);
    const timestamp = Number.isNaN(date.getTime()) ? version.created_at : date.toLocaleString();
    return `<article class="version-card"><div class="version-card-top"><div><div class="version-name">${esc(version.name)}${index === 0 ? '<span class="latest-badge">LATEST</span>' : ""}</div><div class="version-date">${esc(timestamp)}</div></div><button class="button button-quiet restore-version" data-version-id="${esc(version.id)}">Restore</button></div>${version.description ? `<p class="version-description">${esc(version.description)}</p>` : ""}<div class="version-stats"><span>${version.domain_count} domain${version.domain_count === 1 ? "" : "s"}</span><span>${version.data_product_count ?? 0} data product${version.data_product_count === 1 ? "" : "s"}</span><span>${version.use_case_count ?? 0} use cases</span><span>${version.table_count} tables</span><span>${version.relationship_count} relationships</span></div></article>`;
  }).join("") : '<div class="versions-empty"><div class="inspector-empty-icon">↺</div><strong>No saved versions yet</strong><p>Create a version to preserve a complete snapshot of your medallion architecture.</p></div>';
  root.innerHTML = `<div class="modal-backdrop"><section class="modal version-modal"><div class="modal-head"><div><h2>Architecture versions</h2><p class="version-modal-intro">Each version preserves the complete architecture, across every domain and layer.</p></div><button type="button" class="modal-close" aria-label="Close">×</button></div><div class="modal-body version-list">${list}</div><div class="modal-foot"><button type="button" class="button button-quiet modal-cancel">Close</button><button type="button" class="button button-primary" id="history-create-version">＋ Create version</button></div></section></div>`;
  const close = () => { root.innerHTML = ""; };
  $(".modal-close", root).addEventListener("click", close);
  $(".modal-cancel", root).addEventListener("click", close);
  $(".modal-backdrop", root).addEventListener("click", event => { if (event.target.classList.contains("modal-backdrop")) close(); });
  $("#history-create-version", root).addEventListener("click", openCreateVersionModal);
  root.querySelectorAll(".restore-version").forEach(button => button.addEventListener("click", async () => {
    const version = state.versions.find(item => item.id === button.dataset.versionId);
    if (!version || !confirm(`Restore "${version.name}"? This replaces the current working architecture. The saved version history will be kept.`)) return;
    button.disabled = true;
    try {
      await state.saveQueue;
      if (state.lastSaveError) throw new Error("The current architecture has unsaved changes. Resolve the save error before restoring a version.");
      const response = await fetch(`/api/versions/${encodeURIComponent(version.id)}/restore`, { method: "POST" });
      if (!response.ok) throw new Error(await response.text() || `Could not restore version (${response.status})`);
      const result = await response.json();
      state.architecture = result.architecture;
      state.focusedOutputId = null;
      state.domainId = state.architecture.domains[0]?.id ?? null;
      state.dataProductId = null;
      state.layer = "bronze";
      state.selectedTableId = null;
      state.lastSaveError = null;
      $("#save-state").classList.remove("saving", "error");
      $("#save-state").innerHTML = '<span class="save-dot"></span>Version restored';
      close();
      render();
      try {
        await loadVersions();
      } catch (error) {
        alert(`Version restored, but the history could not be refreshed: ${error.message}`);
      }
    } catch (error) {
      const errorBox = document.createElement("div");
      errorBox.className = "form-error version-error";
      errorBox.textContent = error.message;
      $(".version-list", root)?.prepend(errorBox);
      button.disabled = false;
    }
  }));
}

async function openVersionHistory() {
  try {
    await loadVersions();
    renderVersionHistory();
  } catch (error) {
    alert(`Could not load version history: ${error.message}`);
  }
}

function openLayerNameModal(layer = null) {
  const title = layer ? "Rename layer" : "Add layer";
  const content = `<label class="field-label" for="layer-name">Layer name</label><input class="field-input" id="layer-name" name="name" required maxlength="80" value="${esc(layer ? layerLabel(layer) : "")}">${layer ? "" : '<p class="copy-layer-intro">Adds a column to every domain before the data products.</p>'}`;
  showModal(title, content, form => {
    const name = form.get("name").trim();
    if (!name) throw new Error("Enter a layer name.");
    if (/[\x00-\x1f]/.test(name)) throw new Error("Enter a layer name on a single line.");
    if (architectureLayers().some(id => id !== layer && layerLabel(id).toLowerCase() === name.toLowerCase())) {
      throw new Error("A layer with that name already exists.");
    }
    const id = layer ?? `layer-${makeId()}`;
    if (!layer) state.architecture.domain_layer_order = [...domainLayers(), id];
    (state.architecture.layer_names ??= {})[id] = name;
    if (!layer) {
      for (const domain of state.architecture.domains) domain.layers[id] = emptyLayer();
    }
    mutateAndRender();
    const button = $(`[data-layer-menu="${id}"] summary`);
    if (button) button.focus();
  }, layer ? "Save name" : "Add layer");
  $("#layer-name").focus();
  $("#layer-name").select();
}

function moveDomainLayer(layer, direction) {
  const order = [...domainLayers()];
  const index = order.indexOf(layer);
  const target = index + direction;
  if (index < 0 || target < 0 || target >= order.length) return;
  [order[index], order[target]] = [order[target], order[index]];
  const positions = new Map([...order, "gold", "use_case"].map((id, position) => [id, position]));
  for (const container of modelContainers()) {
    for (const [targetLayer, model] of Object.entries(container.layers)) {
      for (const table of model.tables) {
        const invalid = transformations.refs(table).some(r => positions.get(r.layer) > positions.get(targetLayer)) || table.columns.some(column =>
          [...(column.source_tables ?? []), ...(column.source_columns ?? [])]
            .some(reference => positions.get(reference.layer) > positions.get(targetLayer))
        );
        if (invalid) {
          alert(`This move would put a source layer after "${table.name}" in ${layerLabel(targetLayer)}. Update its lineage before moving the layer.`);
          return;
        }
      }
    }
  }
  state.architecture.domain_layer_order = order;
  mutateAndRender();
  const menu = $(`[data-layer-menu="${layer}"]`);
  if (menu) {
    menu.open = true;
    const moveButton = $(`[data-direction="${direction}"]:enabled`, menu);
    (moveButton ?? $("summary", menu)).focus();
  }
}

function removeDomainLayer(layer) {
  const order = domainLayers();
  const index = order.indexOf(layer);
  if (index < 0) return;
  for (const container of modelContainers()) {
    for (const [targetLayer, model] of Object.entries(container.layers)) {
      if (targetLayer === layer) continue;
      const dependent = model.tables.find(table => transformations.refs(table).some(r => r.layer === layer) || table.columns.some(column =>
        [...(column.source_tables ?? []), ...(column.source_columns ?? [])].some(reference => reference.layer === layer)
      ));
      if (dependent) {
        alert(`"${dependent.name}" in ${layerLabel(targetLayer)} uses ${layerLabel(layer)} as a lineage source. Remove that reference before deleting the layer.`);
        return;
      }
    }
  }
  const tables = state.architecture.domains.reduce((count, domain) => count + domain.layers[layer].tables.length, 0);
  const contents = tables ? ` This also deletes its ${tables} table${tables === 1 ? "" : "s"} and any relationships in the layer.` : "";
  if (!confirm(`Remove "${layerLabel(layer)}" from all domains?${contents}`)) return;
  state.architecture.domain_layer_order = order.filter(id => id !== layer);
  if (state.architecture.layer_names) delete state.architecture.layer_names[layer];
  for (const domain of state.architecture.domains) delete domain.layers[layer];
  mutateAndRender();
  const neighbor = state.architecture.domain_layer_order[Math.min(index, order.length - 2)];
  $(neighbor ? `[data-layer-menu="${neighbor}"] summary` : "#overview-add > summary")?.focus();
}

function openDomainModal(domain = null) {
  const existingSources = domain?.source_systems ?? (domain?.source ? [domain.source] : []);
  const content = `<label class="field-label">Domain name</label><input class="field-input" name="name" required maxlength="80" placeholder="e.g. Customer" value="${esc(domain?.name ?? "")}"><label class="field-label">Source systems <span class="optional-label">one per line</span></label><textarea class="field-textarea" name="source_systems" placeholder="e.g. Salesforce&#10;Shopify">${esc(existingSources.join("\n"))}</textarea><p class="subtle-hint">Each Bronze table is assigned to exactly one of these source systems.</p><label class="field-label" for="domain-task-link-input">Task link</label><input class="field-input" id="domain-task-link-input" name="task_link" maxlength="2048" placeholder="https://your-team.atlassian.net/browse/PROJ-123" value="${esc(domain?.task_link ?? "")}"><label class="field-label">Description</label><textarea class="field-textarea" name="description" placeholder="What business area does this domain cover?">${esc(domain?.description ?? "")}</textarea>${domain ? '<div style="margin-top:16px"><button type="button" class="mini-button delete" id="delete-domain">Delete this domain</button></div>' : ""}`;
  showModal(domain ? "Edit data domain" : "Add data domain", content, form => {
    const name = form.get("name").trim();
    if (!name) throw new Error("Enter a domain name.");
    const taskLinkValue = form.get("task_link").trim();
    const taskLink = taskLinkUrl(taskLinkValue);
    if (taskLinkValue && !taskLink) throw new Error("Enter a valid HTTP or HTTPS task link.");
    if (state.architecture.domains.some(item => item.id !== domain?.id && item.name.toLowerCase() === name.toLowerCase())) throw new Error("A domain with this name already exists.");
    const sourceSystems = [...new Set(form.get("source_systems").split(/\r?\n/).map(source => source.trim()).filter(Boolean))];
    if (new Set(sourceSystems.map(source => source.toLowerCase())).size !== sourceSystems.length) throw new Error("Source system names must be unique.");
    if (domain) {
      const retainedSources = new Set(sourceSystems.map(source => source.toLowerCase()));
      const removedSourcesInUse = (domain.layers.bronze?.tables ?? [])
        .map(table => table.source_system)
        .filter(source => source && !retainedSources.has(source.toLowerCase()));
      if (removedSourcesInUse.length) throw new Error("A source system cannot be removed while Bronze tables still use it. Reassign or remove those tables first.");
      Object.assign(domain, { name, source: sourceSystems.join(", "), source_systems: sourceSystems, task_link: taskLink ?? "", description: form.get("description").trim() });
    }
    else {
      const fresh = { id: makeId(), name, source: sourceSystems.join(", "), source_systems: sourceSystems, task_link: taskLink ?? "", description: form.get("description").trim(), layers: Object.fromEntries([...domainLayers(), "gold"].map(layer => [layer, emptyLayer()])) };
      state.architecture.domains.push(fresh); state.domainId = fresh.id; state.dataProductId = null; state.layer = "bronze"; state.selectedTableId = null;
    }
    mutateAndRender();
  });
  if (domain) $("#delete-domain").addEventListener("click", () => {
    if (state.architecture.data_products.some(product => product.domain_ids.includes(domain.id))) {
      alert("This domain feeds one or more data products. Remove it from those products before deleting the domain.");
      return;
    }
    const referencedTables = architectureLayers().flatMap(layer => (domain.layers[layer]?.tables ?? []).filter(table => lineageDependents({ domain_id: domain.id, layer, table_id: table.id }).length));
    if (referencedTables.length) {
      alert("This domain contains tables referenced by lineage or a transformation. Remove those source references before deleting the domain.");
      return;
    }
    if (!confirm(`Delete the "${domain.name}" domain and all of its layer models?`)) return;
    state.architecture.domains = state.architecture.domains.filter(item => item.id !== domain.id);
    state.domainId = state.architecture.domains[0]?.id ?? null;
    state.selectedTableId = null;
    $("#modal-root").innerHTML = "";
    mutateAndRender();
  });
}

function openDataProductModal(product = null) {
  if (!state.architecture.domains.length) {
    alert("Add at least one data domain before creating a data product.");
    return;
  }
  const selectedDomainIds = new Set(product?.domain_ids ?? []);
  const domainOptions = state.architecture.domains.map(domain => `<label class="data-product-domain-option"><input type="checkbox" name="domain_ids" value="${esc(domain.id)}" ${selectedDomainIds.has(domain.id) ? "checked" : ""}><span>${esc(domain.name)}</span></label>`).join("");
  const content = `<label class="field-label">Data product name</label><input class="field-input" name="name" required maxlength="80" placeholder="e.g. Retail customer activity and risk" value="${esc(product?.name ?? "")}"><label class="field-label">Description <span class="optional-label">optional</span></label><textarea class="field-textarea" name="description" maxlength="500" placeholder="Describe the product's purpose and consumers">${esc(product?.description ?? "")}</textarea><fieldset class="data-product-domain-fieldset"><legend class="field-label">Feeding domains</legend><p class="subtle-hint">Choose every domain that contributes to this data product. A domain can feed multiple products.</p><div class="data-product-domain-options">${domainOptions}</div></fieldset>${product ? '<div style="margin-top:16px"><button type="button" class="mini-button delete" id="delete-data-product">Delete this data product</button></div>' : ""}`;
  showModal(product ? "Edit data product" : "Add data product", content, form => {
    const name = form.get("name").trim();
    const domainIds = [...new Set(form.getAll("domain_ids").map(String))];
    if (!name) throw new Error("Enter a data product name.");
    if (!domainIds.length) throw new Error("Select at least one feeding domain.");
    if (state.architecture.data_products.some(item => item.id !== product?.id && item.name.trim().toLowerCase() === name.toLowerCase())) {
      throw new Error("A data product with this name already exists.");
    }
    if (product) {
      Object.assign(product, { name, description: form.get("description").trim(), domain_ids: domainIds });
      if (state.dataProductId === product.id) state.domainId = domainIds[0];
    } else {
      const fresh = { id: makeId(), name, description: form.get("description").trim(), domain_ids: domainIds, layers: { gold: { tables: [], relationships: [] } } };
      state.architecture.data_products.push(fresh);
      state.dataProductId = fresh.id;
      state.domainId = domainIds[0];
      state.layer = "gold";
      state.selectedTableId = null;
    }
    mutateAndRender();
  });
  if (product) $("#delete-data-product").addEventListener("click", () => {
    const consumers = useCases().filter(item => item.product_ids.includes(product.id));
    if (consumers.length) {
      alert(`This data product is consumed by ${consumers.map(item => item.name).join(", ")}. Update those use cases before deleting it.`);
      return;
    }
    const dependents = product.layers.gold.tables.flatMap(table => lineageDependents({
      domain_id: product.id,
      layer: "gold",
      table_id: table.id
    }, null, product.id));
    if (dependents.length) {
      alert(`Cannot delete this data product because its Gold tables are referenced by downstream lineage or transformations:\n${dependents.join("\n")}\nRemove those source references first.`);
      return;
    }
    if (!confirm(`Delete the "${product.name}" data product and its Gold tables?`)) return;
    state.architecture.data_products = state.architecture.data_products.filter(item => item.id !== product.id);
    if (state.dataProductId === product.id) {
      state.dataProductId = null;
      state.layer = "bronze";
      state.domainId = product.domain_ids[0];
      state.selectedTableId = null;
    }
    $("#modal-root").innerHTML = "";
    mutateAndRender();
  });
}

function openUseCaseModal(useCase = null) {
  if (!state.architecture?.data_products.length) {
    alert("Add at least one Gold data product before creating a use case.");
    return;
  }
  const sources = new Set(useCase?.product_ids ?? []);
  const options = state.architecture.data_products.map(product => `<label class="data-product-domain-option"><input type="checkbox" name="product_ids" value="${esc(product.id)}" ${sources.has(product.id) ? "checked" : ""}><span>${esc(product.name)}</span></label>`).join("");
  const content = `<label class="field-label" for="use-case-name">Use case name</label><input class="field-input" id="use-case-name" name="name" required maxlength="80" value="${esc(useCase?.name ?? "")}"><label class="field-label" for="use-case-description">Description</label><textarea class="field-textarea" id="use-case-description" name="description" maxlength="500">${esc(useCase?.description ?? "")}</textarea><fieldset class="data-product-domain-fieldset"><legend class="field-label">Gold data products consumed</legend><p class="subtle-hint">Select every Gold data product this use case consumes.</p><div class="data-product-domain-options">${options}</div></fieldset>${useCase ? '<div class="use-case-delete"><button type="button" class="mini-button delete" id="delete-use-case">Delete this use case</button></div>' : ""}`;
  showModal(useCase ? "Edit use case" : "Add use case", content, form => {
    const name = form.get("name").trim();
    const productIds = [...new Set(form.getAll("product_ids"))];
    if (!name) throw new Error("Enter a use case name.");
    if (!productIds.length) throw new Error("Select at least one Gold data product.");
    if (useCases().some(item => item.id !== useCase?.id && item.name.trim().toLowerCase() === name.toLowerCase())) {
      throw new Error("A use case with this name already exists.");
    }
    if (useCase?.layers.use_case.tables.some(table => transformations.refs(table).some(r => r.layer === "gold" && !productIds.includes(r.domain_id)) || table.columns.some(column =>
      (column.source_tables ?? []).some(reference => reference.layer === "gold" && !productIds.includes(reference.domain_id))
    ))) throw new Error("Update lineage and transformations before removing a Gold data product used by it.");
    const fields = { name, description: form.get("description").trim(), product_ids: productIds };
    if (useCase) {
      Object.assign(useCase, fields);
    } else {
      const item = { id: makeId(), ...fields, layers: { use_case: emptyLayer() } };
      (state.architecture.use_cases ??= []).push(item);
      state.useCaseId = item.id;
      state.layer = "use_case";
      state.selectedTableId = null;
    }
    mutateAndRender();
    if (!useCase && state.view === "overview") {
      requestAnimationFrame(() => {
        $("#overview-use-cases")?.scrollIntoView({ block: "nearest", inline: "nearest" });
        $(`[data-output-id="${CSS.escape(state.useCaseId)}"] [data-output-open]`)?.focus({ preventScroll: true });
      });
    }
  });
  $("#use-case-name")?.focus();
  if (useCase) $("#delete-use-case").addEventListener("click", () => {
    if (!confirm(`Delete "${useCase.name}" and its modeled tables?`)) return;
    state.architecture.use_cases = useCases().filter(item => item.id !== useCase.id);
    if (state.useCaseId === useCase.id) {
      state.useCaseId = null;
      state.selectedTableId = null;
    }
    $("#modal-root").innerHTML = "";
    mutateAndRender();
  });
}

function openCopyLayerModal() {
  if (!domainLayers().includes(state.layer)) return;
  const currentIndex = domainLayers().indexOf(state.layer);
  const targetLayer = state.layer === "bronze"
    ? domainLayers()[Math.min(currentIndex + 1, domainLayers().length - 1)]
    : state.layer;
  const domainOptions = state.architecture.domains.map(domain => (
    `<option value="${esc(domain.id)}">${esc(domain.name)}</option>`
  )).join("");
  const layerOptions = domainLayers().map(layer => (
    `<option value="${layer}">${esc(layerLabel(layer))}</option>`
  )).join("");
  const content = `<p class="copy-layer-intro">Copy every table, column, relationship, and table position from one layer into another. Column metadata, including keys, descriptions, lineage, and transformations, is copied too.</p><div class="form-row"><div><label class="field-label" for="copy-source-domain">Copy from domain</label><select class="field-select" id="copy-source-domain" name="source_domain" required>${domainOptions}</select></div><div><label class="field-label" for="copy-source-layer">Source layer</label><select class="field-select" id="copy-source-layer" name="source_layer" required>${layerOptions}</select></div></div><div class="form-row"><div><label class="field-label" for="copy-target-domain">Destination domain</label><select class="field-select" id="copy-target-domain" name="target_domain" required>${domainOptions}</select></div><div><label class="field-label" for="copy-target-layer">Destination layer</label><select class="field-select" id="copy-target-layer" name="target_layer" required>${layerOptions}</select></div></div><div class="copy-layer-warning" id="copy-layer-warning" role="alert"></div>`;
  showModal("Copy tables to another layer", content, async form => {
    const sourceDomainId = form.get("source_domain");
    const sourceLayerName = form.get("source_layer");
    const targetDomainId = form.get("target_domain");
    const targetLayerName = form.get("target_layer");
    if (sourceDomainId === targetDomainId && sourceLayerName === targetLayerName) {
      throw new Error("Choose a different destination from the source layer.");
    }

    await state.saveQueue;
    if (state.lastSaveError) throw new Error("The current architecture has unsaved changes. Resolve the save error before copying a layer.");

    const sourceDomain = state.architecture.domains.find(domain => domain.id === sourceDomainId);
    const targetDomain = state.architecture.domains.find(domain => domain.id === targetDomainId);
    const source = sourceDomain?.layers[sourceLayerName];
    const target = targetDomain?.layers[targetLayerName];
    if (!sourceDomain || !targetDomain || !source || !target) {
      throw new Error("The selected source or destination layer no longer exists.");
    }
    const copiedLayer = JSON.parse(JSON.stringify(source));
    transformations.checkCopy(copiedLayer, { domain_id: sourceDomainId, layer: sourceLayerName },
      { domain_id: targetDomainId, layer: targetLayerName });
    if (targetLayerName === "bronze") {
      const targetSources = new Set((targetDomain.source_systems ?? []).map(item => item.toLowerCase()));
      const incompatibleTables = copiedLayer.tables.filter(table => (
        !table.source_system || !targetSources.has(table.source_system.toLowerCase())
      ));
      if (incompatibleTables.length) {
        throw new Error("The destination domain must include each copied Bronze table's source system. Add the missing source systems to the destination domain, then retry.");
      }
    }
    const copiedTableIds = new Set(copiedLayer.tables.map(table => table.id));
    const copiedTablesById = new Map(copiedLayer.tables.map(table => [table.id, table]));
    const copiedColumnsByTable = new Map(copiedLayer.tables.map(table => [
      table.id,
      new Set(table.columns.map(column => column.id))
    ]));
    const targetLayerIndex = architectureLayers().indexOf(targetLayerName);
    for (const table of copiedLayer.tables) {
      for (const column of table.columns) {
        const sourceTables = column.source_tables ?? [];
        for (const reference of sourceTables) {
          if (!architectureLayers().includes(reference.layer) || architectureLayers().indexOf(reference.layer) > targetLayerIndex) {
            throw new Error("The copied column lineage points to a later layer. Choose a destination that is the same or later than its source references.");
          }
          if (reference.domain_id === targetDomainId && reference.layer === targetLayerName
              && reference.table_id === table.id) {
            throw new Error(`The copied table "${table.name}" has a source reference to itself in the destination layer.`);
          }
          const referencedTable = reference.domain_id === targetDomainId && reference.layer === targetLayerName
            ? copiedTablesById.get(reference.table_id)
            : modelContainer(reference.domain_id)
              ?.layers[reference.layer]?.tables.find(candidate => candidate.id === reference.table_id);
          if (!referencedTable) {
            throw new Error("The copied column lineage points to a table that will not exist in the destination architecture.");
          }
        }
        for (const reference of column.source_columns ?? []) {
          if (!sourceTables.some(sourceReference => (
            sourceReference.domain_id === reference.domain_id
            && sourceReference.layer === reference.layer
            && sourceReference.table_id === reference.table_id
          ))) {
            throw new Error("The copied column lineage is missing a source table reference.");
          }
          const referencedTable = reference.domain_id === targetDomainId && reference.layer === targetLayerName
            ? copiedTablesById.get(reference.table_id)
            : modelContainer(reference.domain_id)
              ?.layers[reference.layer]?.tables.find(candidate => candidate.id === reference.table_id);
          if (!architectureLayers().includes(reference.layer) || architectureLayers().indexOf(reference.layer) > targetLayerIndex
              || !referencedTable?.columns.some(candidate => candidate.id === reference.column_id)) {
            throw new Error("The copied column lineage points to a column that will not exist in the destination architecture.");
          }
        }
      }
    }
    const brokenReferences = [];
    for (const domain of modelContainers()) {
      for (const layer of architectureLayers()) {
        if (domain.id === targetDomainId && layer === targetLayerName) continue;
        for (const table of domain.layers[layer]?.tables ?? []) {
          for (const column of table.columns) {
            for (const reference of column.source_tables ?? []) {
              if (reference.domain_id === targetDomainId && reference.layer === targetLayerName
                  && !copiedTableIds.has(reference.table_id)) {
                brokenReferences.push(`${table.name}.${column.name}`);
              }
            }
            for (const reference of column.source_columns ?? []) {
              if (reference.domain_id === targetDomainId && reference.layer === targetLayerName
                  && !copiedColumnsByTable.get(reference.table_id)?.has(reference.column_id)) {
                brokenReferences.push(`${table.name}.${column.name}`);
              }
            }
          }
        }
      }
    }
    if (brokenReferences.length) {
      throw new Error(`Cannot replace this layer because ${brokenReferences.length} existing column lineage reference${brokenReferences.length === 1 ? "" : "s"} would point to missing tables or columns. Update those references first.`);
    }

    target.tables = copiedLayer.tables;
    target.relationships = copiedLayer.relationships;
    state.domainId = targetDomainId;
    state.dataProductId = null;
    state.layer = targetLayerName;
    state.selectedTableId = null;
    mutateAndRender();
  }, "Replace destination");

  const root = $("#modal-root");
  const sourceDomainSelect = $("#copy-source-domain", root);
  const sourceLayerSelect = $("#copy-source-layer", root);
  const targetDomainSelect = $("#copy-target-domain", root);
  const targetLayerSelect = $("#copy-target-layer", root);
  const warning = $("#copy-layer-warning", root);
  sourceDomainSelect.value = state.domainId;
  sourceLayerSelect.value = domainLayers().includes("bronze") ? "bronze" : state.layer;
  targetDomainSelect.value = state.domainId;
  targetLayerSelect.value = targetLayer;
  const updateWarning = () => {
    const target = state.architecture.domains.find(domain => domain.id === targetDomainSelect.value);
    const layer = target?.layers[targetLayerSelect.value];
    const tableCount = layer?.tables.length ?? 0;
    const relationshipCount = layer?.relationships.length ?? 0;
    warning.innerHTML = `<strong>This will replace everything in ${esc(target?.name ?? "the destination")} / ${esc(layerLabel(targetLayerSelect.value))}.</strong><span>The destination currently has ${tableCount} table${tableCount === 1 ? "" : "s"} and ${relationshipCount} relationship${relationshipCount === 1 ? "" : "s"}. All will be removed and replaced with the source layer's contents.</span>`;
  };
  [targetDomainSelect, targetLayerSelect].forEach(select => select.addEventListener("change", updateWarning));
  updateWarning();
}

function saveTableForm(form, table) {
  const name = form.get("name").trim();
  if (!name) throw new Error("Enter a table name.");
  const sourceSystems = currentDomain()?.source_systems ?? (currentDomain()?.source ? [currentDomain().source] : []);
  const sourceSystem = state.layer === "bronze" ? form.get("source_system") : null;
  if (state.layer === "bronze" && !sourceSystems.includes(sourceSystem)) throw new Error("Choose one of this domain's source systems for the Bronze table.");
  if (currentLayer().tables.some(item => item.id !== table?.id && item.name.toLowerCase() === name.toLowerCase())) throw new Error("A table with this name already exists in this layer.");
  const rows = [...$("#column-editor").querySelectorAll(".column-editor-row")];
  if (!rows.length) throw new Error("Add at least one column.");
  const names = new Set();
  for (const row of rows) {
    const input = $(".column-name-input", row);
    const name = input.value.trim();
    const key = name.toLowerCase();
    if (!name || names.has(key)) {
      const message = name ? `Column "${name}" appears more than once. Use a unique name.` : "Enter a name for this column.";
      if (row.hidden) {
        const search = $("#table-column-search");
        search.value = "";
        search.dispatchEvent(new Event("input"));
      }
      row.open = true;
      input.setAttribute("aria-invalid", "true");
      const error = $(".column-name-error", row);
      error.textContent = message;
      error.hidden = false;
      input.focus();
      throw new Error(message);
    }
    names.add(key);
  }
  const parsedColumns = rows.map(row => ({
    id: row.dataset.id || makeId(), name: $(".column-name-input", row).value.trim(), type: $(".column-type-input", row).value.trim() || "TEXT",
    description: $(".column-description-input", row).value.trim(),
    known_issue: $(".column-issue-input", row).value.trim(),
    source_tables: selectedJsonValues($(".source-tables-input", row)),
    source_columns: selectedJsonValues($(".source-columns-input", row)),
    transformation_applied: $(".transformation-input", row).value.trim(),
    transformation_sql: $(".transformation-sql-input", row).value.trim(),
    pk: $(".column-pk", row).checked, fk: $(".column-fk", row).checked, nullable: $(".column-nullable", row).checked,
    cde: $(".column-cde", row).checked
  }));
  if (table) {
    const target = { domain_id: currentModelId(), layer: state.layer, table_id: table.id };
    for (const column of table.columns) {
      if (!parsedColumns.some(item => item.id === column.id)) {
        if (lineageDependents(target, column.id).length) {
          throw new Error(`Column "${column.name}" is referenced by lineage or a transformation. Remove those references first.`);
        }
        if (currentLayer().relationships.some(relation => (
          relation.fromTable === table.id && relation.fromColumn === column.id
          || relation.toTable === table.id && relation.toColumn === column.id
        ))) {
          throw new Error(`Column "${column.name}" is used by a table relationship. Remove the relationship first.`);
        }
      }
    }
  }
  for (const column of parsedColumns) {
    if (column.source_columns.some(source => !column.source_tables.some(tableRef => sameTableReference(source, tableRef)))) {
      throw new Error(`Select the source table for every source column on "${column.name}".`);
    }
  }
  const fields = {
    name, description: form.get("description").trim(), known_issue: form.get("known_issue").trim(),
    transformation: JSON.parse(form.get("transformation")),
    columns: parsedColumns, ...(state.layer === "bronze" ? { source_system: sourceSystem } : {})
  };
  let savedTable = table;
  if (savedTable) Object.assign(savedTable, fields);
  else {
    savedTable = { id: makeId(), x: 30 + currentLayer().tables.length % 3 * 260, y: 28 + Math.floor(currentLayer().tables.length / 3) * 230, ...fields };
    currentLayer().tables.push(savedTable);
  }
  state.selectedTableId = savedTable.id;
  mutateAndRender();
  return savedTable;
}

function openTableModal(table = null) {
  let activeTable = table;
  const columns = (activeTable?.columns ?? [{ name: "id", type: "INTEGER", pk: true, fk: false, nullable: false }]).map(column => ({ ...column }));
  const sourceSystems = currentDomain()?.source_systems ?? (currentDomain()?.source ? [currentDomain().source] : []);
  const sourceSystemField = state.layer === "bronze"
    ? `<label class="field-label" for="table-source-system">Source system</label><select class="field-select" id="table-source-system" name="source_system" required><option value="">Select one source system</option>${sourceSystems.map(source => `<option value="${esc(source)}" ${source === activeTable?.source_system ? "selected" : ""}>${esc(source)}</option>`).join("")}</select>${sourceSystems.length ? "" : '<p class="form-error">Add a source system to this domain before creating Bronze tables.</p>'}`
    : "";
  const content = `<div class="table-editor-metadata">
    <label class="field-label" for="table-editor-name">Table name</label>
    <input class="field-input" id="table-editor-name" name="name" required maxlength="100" placeholder="e.g. customer" value="${esc(activeTable?.name ?? "")}">
    ${sourceSystemField}
    <label class="field-label" for="table-editor-description">Description</label>
    <textarea class="field-textarea" id="table-editor-description" name="description" placeholder="Describe this table">${esc(activeTable?.description ?? "")}</textarea>
    <label class="field-label" for="table-editor-issue">Known issue <span class="optional-label">optional</span></label>
    <textarea class="field-textarea" id="table-editor-issue" name="known_issue" rows="2" placeholder="Describe what someone should watch for">${esc(activeTable?.known_issue ?? "")}</textarea>
  </div>
  <section class="table-column-section" aria-labelledby="table-columns-title">
    <div class="table-column-toolbar">
      <h3 id="table-columns-title">Columns <span id="table-column-count"></span></h3>
      <div class="table-editor-actions">
        <input type="hidden" name="transformation" value="${esc(JSON.stringify(activeTable?.transformation ?? []))}">
        <button type="button" class="button button-outline" id="edit-transformation">Transformation</button>
        <button type="button" class="button button-outline" id="edit-upstream-sources">Edit upstream sources</button>
        <button type="button" class="button button-primary" id="add-column">＋ Add column</button>
      </div>
    </div>
    <input type="search" class="field-input" id="table-column-search" aria-label="Search column details" aria-controls="column-editor" placeholder="Search column details">
    <div id="column-editor">${columns.map((column, index) => columnRow(column, state.layer, activeTable?.id, !activeTable && index === 0)).join("")}</div>
    <p id="table-columns-empty" class="subtle-hint" role="status" hidden></p>
  </section>`;
  showModal(activeTable ? "Edit table" : "Add table to " + layerLabel(state.layer), content, form => saveTableForm(form, activeTable), activeTable ? "Save changes" : "Create table");
  const editor = $("#column-editor");
  $("#edit-transformation").onclick = () => {
    const draft = $('input[name="transformation"]');
    const columns = [...editor.querySelectorAll(".source-tables-input")].map(select => ({ source_tables: selectedJsonValues(select) }));
    transformations.open({ id: activeTable?.id, name: $("#table-editor-name").value, columns,
      transformation: JSON.parse(draft.value) }, "Edit", steps => {
      draft.value = JSON.stringify(steps);
      $("#edit-transformation").textContent = "Transformation · " + steps.length + " steps";
    });
  };
  const addColumn = $("#add-column");
  const search = $("#table-column-search");
  const filterColumns = () => {
    const query = search.value.trim().toLowerCase();
    const rows = [...editor.children];
    let matches = 0;
    for (const row of rows) {
      const details = query ? [
        ...[...row.querySelectorAll("input:not([type=checkbox]), textarea")].map(field => field.value),
        $(".column-summary-type", row).textContent,
        $(".column-summary-flags", row).textContent,
        ...[...row.querySelectorAll('input[type="checkbox"]:checked')].map(input => input.closest("label").textContent.trim()),
        $(".column-nullable", row).checked ? "" : "Not nullable",
        ...[...row.querySelectorAll("option:checked")].map(option => option.textContent)
      ] : [];
      row.hidden = Boolean(query) && !details.some(detail => detail.toLowerCase().includes(query));
      if (!row.hidden) matches++;
    }
    $("#table-column-count").textContent = query ? `(${matches} of ${rows.length})` : `(${rows.length})`;
    const empty = $("#table-columns-empty");
    empty.textContent = query ? "No columns match your search." : "No columns yet. Select Add column to create one.";
    empty.hidden = matches > 0;
  };
  search.addEventListener("input", filterColumns);
  search.addEventListener("keydown", event => {
    if (event.key === "Enter") event.preventDefault();
  });
  editor.addEventListener("focusout", event => {
    if (search.value && !event.target.closest(".column-editor-row")?.contains(event.relatedTarget)) filterColumns();
  });
  const refreshSummary = row => {
    const name = $(".column-name-input", row).value.trim();
    $(".column-summary-name", row).textContent = name || "New column";
    $(".column-summary-type", row).textContent = $(".column-type-input", row).value.trim() || "TEXT";
    $(".column-summary-flags", row).textContent = [["pk", "PK"], ["fk", "FK"], ["cde", "CDE"]]
      .filter(([flag]) => $(`.column-${flag}`, row).checked).map(([, label]) => label).join(" · ");
    $(".column-summary-issue", row).hidden = !$(".column-issue-input", row).value.trim();
    $(".column-remove", row).setAttribute("aria-label", name ? `Delete column ${name}` : "Delete new column");
  };
  filterColumns();
  addColumn.addEventListener("click", () => {
    editor.insertAdjacentHTML("beforeend", columnRow({ name: "", type: "TEXT" }, state.layer, activeTable?.id));
    const row = editor.lastElementChild;
    search.value = "";
    row.open = true;
    filterColumns();
    $(".column-name-input", row).focus();
  });
  editor.addEventListener("click", event => {
    if (!event.target.closest(".column-remove")) return;
    event.preventDefault();
    const row = event.target.closest(".column-editor-row");
    const savedColumn = activeTable?.columns.find(column => column.id === row.dataset.id);
    if (savedColumn && !canDeleteTableColumn(activeTable, savedColumn, editor.children.length)) return;
    if (!confirmColumnDeletion($(".column-name-input", row).value.trim() || savedColumn?.name)) return;
    row.remove();
    filterColumns();
    ($(".column-editor-row:not([hidden]) > summary", editor) ?? addColumn).focus();
  });
  editor.addEventListener("input", event => {
    if (event.target.matches(".column-name-input, .column-type-input, .column-pk, .column-fk, .column-cde, .column-issue-input")) {
      const row = event.target.closest(".column-editor-row");
      if (event.target.matches(".column-name-input")) {
        event.target.removeAttribute("aria-invalid");
        $(".column-name-error", row).hidden = true;
      }
      refreshSummary(row);
    }
  });
  editor.addEventListener("change", event => {
    if (event.target.matches(".source-tables-input")) updateSourceColumnOptions(event.target.closest(".column-editor-row"), state.layer, activeTable?.id);
  });
  $("#edit-upstream-sources").addEventListener("click", () => openUpstreamSourcesModal(activeTable, savedTable => { activeTable = savedTable; }));
}

function columnNameParts(name) {
  return String(name ?? "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function columnNameMatchScore(destinationName, sourceName) {
  const destinationParts = columnNameParts(destinationName);
  const sourceParts = columnNameParts(sourceName);
  const left = destinationParts.join("");
  const right = sourceParts.join("");
  if (!left || !right) return 0;
  if (left === right) return 1;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row++) {
    const current = [row];
    for (let column = 1; column <= right.length; column++) {
      current[column] = Math.min(
        current[column - 1] + 1,
        previous[column] + 1,
        previous[column - 1] + (left[row - 1] === right[column - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  const editSimilarity = 1 - previous[right.length] / Math.max(left.length, right.length);
  const destinationTokens = new Set(destinationParts);
  const sourceTokens = new Set(sourceParts);
  const sharedTokens = [...destinationTokens].filter(token => sourceTokens.has(token)).length;
  const tokenSimilarity = sharedTokens / new Set([...destinationTokens, ...sourceTokens]).size;
  return Math.max(editSimilarity, tokenSimilarity);
}

function bestColumnMatch(destinationName, entry) {
  return entry.table.columns
    .map(column => ({ column, score: columnNameMatchScore(destinationName, column.name) }))
    .sort((left, right) => right.score - left.score)[0] ?? null;
}

function openUpstreamSourcesModal(table, onTableSaved) {
  const root = $("#modal-root");
  const parentForm = root.querySelector(".modal-backdrop:not(.upstream-source-backdrop) .modal");
  const candidateEntries = sourceTableEntries(state.layer, table?.id);
  const candidateKeys = new Set(candidateEntries.map(entry => JSON.stringify(tableReference(entry))));
  const editorRows = [...$("#column-editor").querySelectorAll(".column-editor-row")];
  const targets = editorRows.map((row, index) => ({
    row,
    index,
    name: $(".column-name-input", row).value.trim(),
    type: $(".column-type-input", row).value.trim() || "TEXT"
  })).filter(target => target.name);
  const existingByTarget = new Map(targets.map(target => [target.index, {
    tables: selectedJsonValues($(".source-tables-input", target.row)),
    columns: selectedJsonValues($(".source-columns-input", target.row))
  }]));
  const initiallySelectedKeys = new Set([...existingByTarget.values()].flatMap(value => value.tables.map(reference => JSON.stringify(reference))));
  const choices = new Map();
  const overlay = document.createElement("div");
  overlay.className = "modal-backdrop upstream-source-backdrop";
  overlay.innerHTML = `<form class="modal upstream-source-modal upstream-source-form"><div class="modal-head"><div><h2>Edit upstream sources</h2><p class="upstream-source-subtitle">Choose source tables, then accept, reject, or override the suggested source columns. Accepting saves the table and returns to the table editor.</p></div><button type="button" class="modal-close upstream-source-close" aria-label="Close">×</button></div><div class="modal-body upstream-source-body"><div class="upstream-source-layout"><section class="upstream-source-table-picker"><h3>Upstream tables</h3><p>Select every table that feeds this table.</p><div class="upstream-source-table-list">${candidateEntries.length ? candidateEntries.map(entry => {
    const reference = tableReference(entry);
    const key = JSON.stringify(reference);
    return `<label class="upstream-source-table-option"><input class="upstream-source-table-check" type="checkbox" value="${esc(key)}" ${initiallySelectedKeys.has(key) ? "checked" : ""}><span>${esc(sourceTableLabel(entry))}<small>${entry.table.columns.length} column${entry.table.columns.length === 1 ? "" : "s"}</small></span></label>`;
  }).join("") : '<p class="upstream-source-empty">No upstream tables are available in this or a preceding layer.</p>'}</div></section><section class="upstream-source-mapping"><h3>Column matches</h3><p>Suggestions are based on column-name similarity. Low-confidence matches start unchecked.</p><div class="upstream-source-mapping-list"></div></section></div><div class="form-error upstream-source-error" hidden></div></div><div class="modal-foot"><button type="button" class="button button-quiet upstream-source-cancel">Cancel</button><button type="submit" class="button button-primary upstream-source-submit" ${candidateEntries.length && targets.length ? "" : "disabled"}>Accept mappings &amp; save table</button></div></form>`;
  root.append(overlay);
  const mappingList = $(".upstream-source-mapping-list", overlay);
  const errorBox = $(".upstream-source-error", overlay);
  const submitButton = $(".upstream-source-submit", overlay);
  const proposalKey = (targetIndex, tableKey, sourceColumnId) => `${targetIndex}|${tableKey}|${sourceColumnId}`;
  const readSelectedEntries = () => {
    const selectedKeys = new Set([...overlay.querySelectorAll(".upstream-source-table-check:checked")].map(input => input.value));
    return candidateEntries.filter(entry => selectedKeys.has(JSON.stringify(tableReference(entry))));
  };
  const captureChoices = () => {
    for (const proposal of overlay.querySelectorAll(".upstream-source-proposal")) {
      const key = proposal.dataset.proposalKey;
      const previous = choices.get(key) ?? {};
      choices.set(key, {
        ...previous,
        sourceColumnName: $(".upstream-source-column", proposal).value.trim(),
        accepted: $(".upstream-source-accept", proposal).checked
      });
    }
  };
  const renderMappings = () => {
    const selectedEntries = readSelectedEntries();
    if (!selectedEntries.length) {
      mappingList.innerHTML = targets.length
        ? '<p class="upstream-source-empty">Select one or more upstream tables to see column suggestions.</p>'
        : '<p class="upstream-source-empty">Add names to the destination columns before mapping sources.</p>';
      return;
    }
    mappingList.innerHTML = targets.map(target => {
      const existing = existingByTarget.get(target.index);
      const tableGroups = selectedEntries.map(entry => {
        const tableKey = JSON.stringify(tableReference(entry));
        if (!entry.table.columns.length) return `<div class="upstream-source-table-group"><strong>${esc(sourceTableLabel(entry))}</strong><p class="upstream-source-empty">This table has no columns to map.</p></div>`;
        const existingRefs = existing.columns.filter(reference => sameTableReference(reference, tableReference(entry)));
        const proposals = existingRefs.length
          ? existingRefs.map(reference => {
            const column = entry.table.columns.find(item => item.id === reference.column_id);
            return column ? { id: reference.column_id, column, score: columnNameMatchScore(target.name, column.name), existing: true } : null;
          }).filter(Boolean)
          : (() => {
            const suggestion = bestColumnMatch(target.name, entry);
            return suggestion ? [{ id: "suggestion", ...suggestion, existing: false }] : [];
          })();
        return `<div class="upstream-source-table-group"><strong>${esc(sourceTableLabel(entry))}</strong>${proposals.map(proposal => {
          const key = proposalKey(target.index, tableKey, proposal.id);
          const prior = choices.get(key);
          const sourceName = prior?.sourceColumnName ?? proposal.column.name;
          const accepted = prior?.accepted ?? (proposal.existing || proposal.score >= 0.72);
          const matchLabel = proposal.existing && !prior
            ? "Existing mapping"
            : proposal.score >= 0.72
              ? `Strong match · ${Math.round(proposal.score * 100)}%`
              : proposal.score >= 0.45
                ? `Review match · ${Math.round(proposal.score * 100)}%`
                : `Low match · ${Math.round(proposal.score * 100)}%`;
          const datalistId = `upstream-columns-${target.index}-${candidateEntries.indexOf(entry)}`;
          return `<div class="upstream-source-proposal" data-proposal-key="${esc(key)}" data-target-index="${target.index}" data-table-key="${esc(tableKey)}"><label class="upstream-source-accept-label"><input class="upstream-source-accept" type="checkbox" ${accepted ? "checked" : ""}>Accept</label><input class="field-input upstream-source-column" list="${esc(datalistId)}" aria-label="Source column for ${esc(target.name)} from ${esc(entry.table.name)}" value="${esc(sourceName)}"><datalist id="${esc(datalistId)}">${entry.table.columns.map(column => `<option value="${esc(column.name)}" label="${esc(sourceTableLabel(entry))} · ${esc(column.name)}"></option>`).join("")}</datalist><span class="upstream-source-match">${matchLabel}</span></div>`;
        }).join("")}</div>`;
      }).join("");
      return `<article class="upstream-source-target"><header><strong>${esc(target.name)}</strong><span>${esc(target.type)} · current column</span></header>${tableGroups || '<p class="upstream-source-empty">No column suggestions are available.</p>'}</article>`;
    }).join("");
  };
  const close = () => overlay.remove();
  $(".upstream-source-close", overlay).addEventListener("click", close);
  $(".upstream-source-cancel", overlay).addEventListener("click", close);
  overlay.addEventListener("click", event => { if (event.target === overlay) close(); });
  overlay.querySelector(".upstream-source-table-list").addEventListener("change", () => {
    captureChoices();
    renderMappings();
  });
  mappingList.addEventListener("input", event => {
    const proposal = event.target.closest(".upstream-source-proposal");
    if (!proposal || !event.target.matches(".upstream-source-column")) return;
    const key = proposal.dataset.proposalKey;
    choices.set(key, { ...(choices.get(key) ?? {}), sourceColumnName: event.target.value.trim() });
  });
  mappingList.addEventListener("change", event => {
    const proposal = event.target.closest(".upstream-source-proposal");
    if (!proposal || !event.target.matches(".upstream-source-accept")) return;
    const key = proposal.dataset.proposalKey;
    choices.set(key, {
      ...(choices.get(key) ?? {}),
      sourceColumnName: $(".upstream-source-column", proposal).value.trim(),
      accepted: event.target.checked
    });
  });
  $(".upstream-source-form", overlay).addEventListener("submit", async event => {
    event.preventDefault();
    errorBox.hidden = true;
    captureChoices();
    submitButton.disabled = true;
    try {
      const acceptedByTarget = new Map(targets.map(target => [target.index, []]));
      for (const proposal of overlay.querySelectorAll(".upstream-source-proposal")) {
        if (!$(".upstream-source-accept", proposal).checked) continue;
        const tableKey = proposal.dataset.tableKey;
        const entry = candidateEntries.find(item => JSON.stringify(tableReference(item)) === tableKey);
        const sourceName = $(".upstream-source-column", proposal).value.trim();
        const matchingColumns = entry?.table.columns.filter(column => column.name.trim().toLowerCase() === sourceName.toLowerCase()) ?? [];
        if (matchingColumns.length !== 1) {
          const target = targets.find(item => item.index === Number(proposal.dataset.targetIndex));
          throw new Error(`Choose an exact source column in "${entry?.table.name ?? "the selected table"}" for "${target?.name ?? "the destination column"}".`);
        }
        const targetIndex = Number(proposal.dataset.targetIndex);
        acceptedByTarget.get(targetIndex).push(columnReference(entry, matchingColumns[0]));
      }
      const selectedKeys = new Set(readSelectedEntries().map(entry => JSON.stringify(tableReference(entry))));
      for (const target of targets) {
        const tableSelect = $(".source-tables-input", target.row);
        const columnSelect = $(".source-columns-input", target.row);
        const existingTables = selectedJsonValues(tableSelect);
        const existingColumns = selectedJsonValues(columnSelect);
        const preservedTables = existingTables.filter(reference => (
          !candidateKeys.has(JSON.stringify(reference))
          || (selectedKeys.has(JSON.stringify(reference)) && !existingColumns.some(column => sameTableReference(column, reference)))
        ));
        const preservedColumns = existingColumns.filter(reference => !candidateKeys.has(JSON.stringify({
          domain_id: reference.domain_id, layer: reference.layer, table_id: reference.table_id
        })));
        const mappedColumns = acceptedByTarget.get(target.index);
        const nextColumns = [...preservedColumns, ...mappedColumns];
        const nextTables = [...preservedTables];
        for (const reference of mappedColumns) {
          if (!nextTables.some(existingReference => sameTableReference(existingReference, reference))) {
            nextTables.push({ domain_id: reference.domain_id, layer: reference.layer, table_id: reference.table_id });
          }
        }
        const nextTableKeys = new Set(nextTables.map(reference => JSON.stringify(reference)));
        for (const option of tableSelect.options) option.selected = nextTableKeys.has(option.value);
        updateSourceColumnOptions(target.row, state.layer, table?.id);
        const nextColumnKeys = new Set(nextColumns.map(reference => JSON.stringify(reference)));
        for (const option of columnSelect.options) option.selected = nextColumnKeys.has(option.value);
      }
      const savedTable = saveTableForm(new FormData(parentForm), table);
      onTableSaved(savedTable);
      await state.saveQueue;
      if (state.lastSaveError) throw new Error("The table could not be saved. Check the save status and try again.");
      root.innerHTML = "";
      openTableModal(savedTable);
    } catch (error) {
      errorBox.textContent = error.message;
      errorBox.hidden = false;
    } finally {
      if (overlay.isConnected) submitButton.disabled = false;
    }
  });
  renderMappings();
}

function columnRow(column, layerName, excludedTableId = null, open = false) {
  const sourceTables = sourceTableEntries(layerName, excludedTableId);
  const selectedTableRefs = column.source_tables ?? [];
  const selectedTableKeys = new Set(selectedTableRefs.map(reference => JSON.stringify(reference)));
  const selectedColumnRefs = column.source_columns ?? [];
  const selectedColumnKeys = new Set(selectedColumnRefs.map(reference => JSON.stringify(reference)));
  const tableOptions = sourceTables.map(entry => {
    const reference = tableReference(entry);
    return `<option value="${esc(JSON.stringify(reference))}" ${selectedTableKeys.has(JSON.stringify(reference)) ? "selected" : ""}>${esc(sourceTableLabel(entry))}</option>`;
  }).join("");
  const columnOptions = sourceTables
    .filter(entry => selectedTableKeys.has(JSON.stringify(tableReference(entry))))
    .flatMap(entry => entry.table.columns.map(sourceColumn => {
      const reference = columnReference(entry, sourceColumn);
      return `<option value="${esc(JSON.stringify(reference))}" ${selectedColumnKeys.has(JSON.stringify(reference)) ? "selected" : ""}>${esc(sourceTableLabel(entry))} · ${esc(sourceColumn.name)}</option>`;
    })).join("");
  const flags = [column.pk ? "PK" : "", column.fk ? "FK" : "", column.cde ? "CDE" : ""].filter(Boolean).join(" · ");
  const name = column.name || "New column";
  return `<details class="column-editor-row" name="table-column-editor" data-id="${esc(column.id ?? "")}"${open ? " open" : ""}>
    <summary>
      <strong class="column-summary-name">${esc(name)}</strong>
      <span class="column-summary-type">${esc(column.type || "TEXT")}</span>
      <span class="column-summary-flags">${flags}</span>
      <span class="column-summary-issue"${column.known_issue ? "" : " hidden"}>${issueBadge()}</span>
      <button type="button" class="column-delete column-remove" title="Delete column" aria-label="${esc(column.name ? `Delete column ${column.name}` : "Delete new column")}">🗑</button>
    </summary>
    <div class="column-editor-panel">
      <div class="column-editor">
        <label>Column name<input class="field-input column-name-input" placeholder="column_name" value="${esc(column.name)}"><span class="form-error column-name-error" hidden></span></label>
        <label>Data type<input class="field-input column-type-input" placeholder="TEXT" value="${esc(column.type)}"></label>
        <label class="column-description-field">Description <span class="optional-label">optional</span><textarea class="field-textarea column-description-input" rows="2" placeholder="Describe this column">${esc(column.description ?? "")}</textarea></label>
        <label class="column-description-field">Known issue <span class="optional-label">optional</span><textarea class="field-textarea column-issue-input" rows="2" placeholder="Describe what someone should watch for">${esc(column.known_issue ?? "")}</textarea></label>
      </div>
      <fieldset class="column-flags">
        <legend>Column properties</legend>
        <label><input class="column-pk" type="checkbox" ${column.pk ? "checked" : ""}> Primary key</label>
        <label><input class="column-fk" type="checkbox" ${column.fk ? "checked" : ""}> Foreign key</label>
        <label><input class="column-nullable" type="checkbox" ${column.nullable !== false ? "checked" : ""}> Nullable</label>
        <label><input class="column-cde" type="checkbox" ${column.cde ? "checked" : ""}> Critical data element</label>
      </fieldset>
      <details class="column-advanced">
        <summary>Lineage and transformation</summary>
        <div class="column-lineage">
          <label class="lineage-field">Source tables<select class="field-select source-tables-input" multiple>${tableOptions}</select></label>
          <label class="lineage-field">Source columns <span class="optional-label">Select source tables first</span><select class="field-select source-columns-input" multiple>${columnOptions}</select></label>
          <label class="lineage-field transformation-field">Transformation applied<textarea class="field-textarea transformation-input" placeholder="Describe the transformation">${esc(column.transformation_applied ?? "")}</textarea></label>
          <label class="lineage-field transformation-field">Raw SQL expression<textarea class="field-textarea transformation-sql-input" spellcheck="false" placeholder="e.g. LOWER(TRIM(source.email))">${esc(column.transformation_sql ?? "")}</textarea></label>
        </div>
      </details>
    </div>
  </details>`;
}

function drawioXmlEscape(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&apos;"
  }[char]));
}

function drawioDiagramXml(domain, layerName) {
  const layer = domain.layers[layerName];
  const cellWidth = 250;
  const tableCells = new Map(layer.tables.map((table, index) => [table.id, `table-${index + 1}`]));
  const layout = layer.tables.map((table, index) => {
    const columns = table.columns ?? [];
    const sourceHeight = layerName === "bronze" && table.source_system ? 22 : 0;
    const height = 34 + sourceHeight + columns.length * 24 + 22;
    return {
      table,
      cellId: tableCells.get(table.id),
      x: Number.isFinite(table.x) ? Math.max(0, Math.round(table.x)) : 30 + index % 3 * 260,
      y: Number.isFinite(table.y) ? Math.max(0, Math.round(table.y)) : 28 + Math.floor(index / 3) * 230,
      width: cellWidth,
      height
    };
  });
  const pageWidth = Math.max(1169, ...layout.map(item => item.x + item.width + 40));
  const pageHeight = Math.max(827, ...layout.map(item => item.y + item.height + 40));
  const vertices = layout.map(({ table, cellId, x, y, width, height }) => {
    const sourceSystem = layerName === "bronze" && table.source_system
      ? `<tr><td style="border-top:1px solid #edf0f2;padding:5px 8px;color:#8a6749;font-size:10px;">Source system · ${esc(table.source_system)}</td></tr>`
      : "";
    const columns = (table.columns ?? []).map(column => {
      const markers = [column.pk ? "PK" : column.fk ? "FK" : "", column.cde ? "CDE" : ""].filter(Boolean).join(" ");
      return `<tr><td style="border-top:1px solid #edf0f2;padding:5px 8px;"><span style="font-weight:bold;color:#94643f;">${markers ? `${esc(markers)} ` : ""}</span>${esc(column.name)}<span style="float:right;color:#9297a0;font-family:monospace;font-size:10px;">${esc(column.type)}</span></td></tr>`;
    }).join("");
    const value = `<table style="width:100%;border-collapse:collapse;font-family:Arial,sans-serif;font-size:12px;color:#454a54;"><tbody><tr><td style="background-color:#f8f3ef;border:1px solid #dfe2e7;padding:8px;font-size:13px;font-weight:bold;">${esc(table.name)}</td></tr>${sourceSystem}${columns}<tr><td style="border-top:1px solid #edf0f2;padding:5px 8px;background-color:#fbfbfc;color:#9297a0;font-size:10px;">${(table.columns ?? []).length} column${(table.columns ?? []).length === 1 ? "" : "s"}</td></tr></tbody></table>`;
    return `<mxCell id="${cellId}" value="${drawioXmlEscape(value)}" style="rounded=1;whiteSpace=wrap;html=1;fillColor=#FFFFFF;strokeColor=#D3D7DE;align=left;verticalAlign=top;spacing=0;" vertex="1" parent="1"><mxGeometry x="${x}" y="${y}" width="${width}" height="${height}" as="geometry"/></mxCell>`;
  }).join("");
  const edges = layer.relationships.map((relation, index) => {
    const sourceId = tableCells.get(relation.fromTable);
    const targetId = tableCells.get(relation.toTable);
    if (!sourceId || !targetId) throw new Error(`Cannot export relationship "${relation.id ?? index + 1}" because one of its tables is missing.`);
    const sourceTable = layer.tables.find(table => table.id === relation.fromTable);
    const targetTable = layer.tables.find(table => table.id === relation.toTable);
    const sourceColumn = sourceTable?.columns.find(column => column.id === relation.fromColumn);
    const targetColumn = targetTable?.columns.find(column => column.id === relation.toColumn);
    const columnMapping = sourceColumn || targetColumn
      ? `${sourceColumn?.name ?? "?"} → ${targetColumn?.name ?? "?"}`
      : "";
    const label = [relation.cardinality, columnMapping].filter(Boolean).join(" · ");
    return `<mxCell id="edge-${index + 1}" value="${drawioXmlEscape(esc(label))}" style="edgeStyle=orthogonalEdgeStyle;rounded=0;orthogonalLoop=1;jettySize=auto;html=1;endArrow=block;endFill=1;strokeColor=#B9A38E;fontSize=11;" edge="1" parent="1" source="${sourceId}" target="${targetId}"><mxGeometry relative="1" as="geometry"/></mxCell>`;
  }).join("");
  const diagramName = `${domain.name} - ${layerLabel(layerName)}`;
  const diagramId = `erd-${makeId()}`;
  const model = `<mxGraphModel dx="${pageWidth}" dy="${pageHeight}" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="${pageWidth}" pageHeight="${pageHeight}" math="0" shadow="0"><root><mxCell id="0"/><mxCell id="1" parent="0"/>${vertices}${edges}</root></mxGraphModel>`;
  return `<?xml version="1.0" encoding="UTF-8"?><mxfile host="app.diagrams.net" modified="${new Date().toISOString()}" agent="Medallion Studio" version="24.7.17" type="device"><diagram id="${drawioXmlEscape(diagramId)}" name="${drawioXmlEscape(diagramName)}">${model}</diagram></mxfile>`;
}

function downloadDrawioDiagram() {
  const container = currentModelContainer();
  if (!container || !currentLayer()) throw new Error("Select a model before exporting its ERD.");
  const xml = drawioDiagramXml(container, state.layer);
  const blobUrl = URL.createObjectURL(new Blob([xml], { type: "application/vnd.jgraph.mxfile;charset=utf-8" }));
  const link = document.createElement("a");
  const safeDomainName = container.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "model";
  link.href = blobUrl;
  link.download = `${safeDomainName}-${state.layer}.drawio`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
}

const csvRequiredHeaders = ["domain", "layer", "table_name", "table_description", "column_name", "data_type", "column_description", "is_primary_key", "is_foreign_key", "is_nullable"];
const csvHeaders = ["domain", "data_product", "layer", "source_system", ...csvRequiredHeaders.slice(2, 9), "is_cde", ...csvRequiredHeaders.slice(9), "source_tables", "source_columns", "transformation_applied", "transformation_sql", "use_case"];

function downloadCsvTemplate() {
  const csv = `${csvHeaders.join(",")}\r\n`;
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "medallion-tables-template.csv";
  link.click();
  URL.revokeObjectURL(url);
}

function parseCsv(text) {
  const rows = [];
  let row = [], field = "", quoted = false, quoteClosed = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') { field += '"'; index += 1; }
      else if (char === '"') { quoted = false; quoteClosed = true; }
      else field += char;
    } else if (quoteClosed && char !== "," && char !== "\n" && char !== "\r" && char !== " " && char !== "\t") {
      throw new Error("CSV contains unexpected text after a quoted field.");
    } else if (char === '"' && field === "" && !quoteClosed) quoted = true;
    else if (char === '"' && !quoteClosed) throw new Error("CSV contains a quote inside an unquoted field.");
    else if (char === ",") { row.push(field); field = ""; quoteClosed = false; }
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      row.push(field);
      if (row.some(value => value.trim() !== "")) rows.push(row);
      row = []; field = ""; quoteClosed = false;
    } else field += char;
  }
  if (quoted) throw new Error("CSV contains an unclosed quoted field.");
  row.push(field);
  if (row.some(value => value.trim() !== "")) rows.push(row);
  if (rows.length < 2) throw new Error("CSV must include a header row and at least one data row.");
  const headers = rows[0].map((header, index) => header.trim().replace(/^\uFEFF/, "").toLowerCase() || `column_${index + 1}`);
  const duplicateHeaders = headers.filter((header, index) => headers.indexOf(header) !== index);
  if (duplicateHeaders.length) throw new Error(`Duplicate CSV header: ${duplicateHeaders[0]}.`);
  const missingHeaders = csvRequiredHeaders.filter(header => !headers.includes(header));
  if (missingHeaders.length) throw new Error(`Missing CSV column${missingHeaders.length === 1 ? "" : "s"}: ${missingHeaders.join(", ")}.`);
  if (headers.length > 50) throw new Error("CSV cannot have more than 50 columns.");
  if (rows.length - 1 > 10000) throw new Error("CSV cannot contain more than 10,000 data rows.");
  return rows.slice(1).map((values, index) => {
    if (values.length > headers.length && values.slice(headers.length).some(value => value.trim())) {
      throw new Error(`Row ${index + 2} has more values than the header.`);
    }
    const record = Object.fromEntries(headers.map((header, column) => [header, (values[column] ?? "").trim()]));
    return { ...record, csvRow: index + 2 };
  });
}

function parseCsvBoolean(value, field, row, defaultValue = false) {
  if (value === "") return defaultValue;
  const normalized = value.toLowerCase();
  if (["true", "yes", "y", "1"].includes(normalized)) return true;
  if (["false", "no", "n", "0"].includes(normalized)) return false;
  throw new Error(`Row ${row}: ${field} must be true/false, yes/no, or 1/0.`);
}

function normalizeCsvLayer(value, row) {
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (architectureLayers().includes(value.trim().toLowerCase())) return value.trim().toLowerCase();
  const namedLayer = architectureLayers().find(layer => layerLabel(layer).toLowerCase() === value.trim().toLowerCase());
  if (namedLayer) return namedLayer;
  if (domainLayers().includes("silver_standardized") && ["silver_standardized", "silverstandardized"].includes(normalized)) return "silver_standardized";
  if (domainLayers().includes("silver_integrated") && ["silver_integrated", "silverintegrated"].includes(normalized)) return "silver_integrated";
  if (normalized === "use_cases") return "use_case";
  if (normalized === "silver") throw new Error(`Row ${row}: use "silver_standardized" or "silver_integrated" for the Silver layer.`);
  throw new Error(`Row ${row}: use an existing layer name or layer ID.`);
}

function csvReferenceParts(value, expectedParts, fieldName, row) {
  if (!value) return [];
  return value.split(";").map(reference => {
    const parts = reference.split("/").map(part => part.trim());
    if (parts.length !== expectedParts || parts.some(part => !part)) {
      throw new Error(`Row ${row}: ${fieldName} entries must use ${expectedParts === 3 ? "domain / layer / table" : "domain / layer / table / column"} format, separated by semicolons.`);
    }
    return parts;
  });
}

function resolveCsvSourceTable(parts, candidates, targetLayer, targetTable, row, fieldName) {
  const [containerName, rawLayer, tableName] = parts;
  const layer = normalizeCsvLayer(rawLayer, row);
  let matches = candidates.filter(item => (
    item.domain.name.trim().toLowerCase() === containerName.toLowerCase()
    && item.layer === layer
    && item.table.name.trim().toLowerCase() === tableName.toLowerCase()
  ));
  if (!matches.length && layer === "gold") {
    const legacyDomain = state.architecture.domains.find(item => item.name.trim().toLowerCase() === containerName.toLowerCase());
    if (legacyDomain) {
      matches = candidates.filter(item => (
        state.architecture.data_products.some(product => product.id === item.domain.id && product.domain_ids.includes(legacyDomain.id))
        && item.layer === layer
        && item.table.name.trim().toLowerCase() === tableName.toLowerCase()
      ));
    }
  }
  if (!matches.length) throw new Error(`Row ${row}: ${fieldName} refers to a missing domain or data product table "${containerName} / ${layerLabel(layer)} / ${tableName}".`);
  if (matches.length > 1) throw new Error(`Row ${row}: ${fieldName} is ambiguous for "${containerName} / ${layerLabel(layer)} / ${tableName}". Use the data product name.`);
  const entry = matches[0];
  if (targetLayer === "use_case" && !useCaseSourceAllowed(targetTable.domain, layer, entry.domain.id)) {
    throw new Error(`Row ${row}: ${fieldName} must come from a selected Gold data product or the same use case.`);
  }
  if (architectureLayers().indexOf(layer) > architectureLayers().indexOf(targetLayer)) {
    throw new Error(`Row ${row}: ${fieldName} must refer to the current or a preceding layer.`);
  }
  if (entry.domain.id === targetTable.domain.id && entry.layer === targetTable.layer && entry.table.id === targetTable.table.id) {
    throw new Error(`Row ${row}: ${fieldName} cannot refer to the column's own table.`);
  }
  return tableReference(entry);
}

function prepareCsvImport(text) {
  const records = parseCsv(text);
  const errors = [];
  const grouped = new Map();
  const pendingSources = [];
  const domainsByName = new Map(state.architecture.domains.map(domain => [domain.name.trim().toLowerCase(), domain]));
  for (const record of records) {
    const csvRow = record.csvRow;
    let layerName;
    try { layerName = normalizeCsvLayer(record.layer, csvRow); }
    catch (error) { errors.push(error.message); continue; }
    let domain;
    if (layerName === "use_case") {
      domain = useCases().find(item => item.name.trim().toLowerCase() === (record.use_case ?? "").toLowerCase());
      if (!domain) {
        errors.push(`Row ${csvRow}: name an existing use case in use_case.`);
        continue;
      }
    } else if (layerName === "gold") {
      const productName = (record.data_product || record.domain).toLowerCase();
      domain = state.architecture.data_products.find(item => item.name.trim().toLowerCase() === productName);
      if (!domain && !record.data_product) {
        const sourceDomain = domainsByName.get(record.domain.toLowerCase());
        const products = sourceDomain
          ? state.architecture.data_products.filter(item => item.domain_ids.includes(sourceDomain.id))
          : [];
        if (products.length === 1) domain = products[0];
        else if (products.length > 1) errors.push(`Row ${csvRow}: several Gold products use "${record.domain}". Specify one in data_product.`);
      }
      if (!domain) {
        errors.push(`Row ${csvRow}: Gold rows must name an existing data product in data_product.`);
        continue;
      }
    } else {
      domain = domainsByName.get(record.domain.toLowerCase());
      if (!domain) { errors.push(`Row ${csvRow}: unknown domain "${record.domain}".`); continue; }
    }
    if (!record.table_name) { errors.push(`Row ${csvRow}: table_name is required.`); continue; }
    if (!record.column_name) { errors.push(`Row ${csvRow}: column_name is required.`); continue; }
    if (!record.data_type) { errors.push(`Row ${csvRow}: data_type is required.`); continue; }
    let sourceSystem = "";
    if (layerName === "bronze") {
      sourceSystem = domain.source_systems?.find(item => item.toLowerCase() === record.source_system.toLowerCase()) ?? "";
      if (!record.source_system || !sourceSystem) {
        errors.push(`Row ${csvRow}: source_system must match one of ${domain.name}'s source systems for Bronze tables.`);
        continue;
      }
    }
    const key = `${domain.id}\u0000${layerName}\u0000${record.table_name.toLowerCase()}`;
    if (!grouped.has(key)) grouped.set(key, { id: makeId(), domain, layerName, name: record.table_name, description: record.table_description, sourceSystem, columns: [], columnNames: new Set(), firstRow: csvRow });
    const table = grouped.get(key);
    if (table.description !== record.table_description && (table.description || record.table_description)) errors.push(`Row ${csvRow}: table_description must be consistent for table "${table.name}".`);
    if (table.sourceSystem !== sourceSystem) errors.push(`Row ${csvRow}: source_system must be consistent for every row in table "${table.name}".`);
    const columnKey = record.column_name.toLowerCase();
    if (table.columnNames.has(columnKey)) { errors.push(`Row ${csvRow}: duplicate column "${record.column_name}" in table "${table.name}".`); continue; }
    table.columnNames.add(columnKey);
    try {
      table.columns.push({
        id: makeId(),
        name: record.column_name,
        type: record.data_type,
        description: record.column_description,
        source_tables: [],
        source_columns: [],
        transformation_applied: record.transformation_applied ?? "",
        transformation_sql: record.transformation_sql ?? "",
        pk: parseCsvBoolean(record.is_primary_key, "is_primary_key", csvRow),
        fk: parseCsvBoolean(record.is_foreign_key, "is_foreign_key", csvRow),
        nullable: parseCsvBoolean(record.is_nullable, "is_nullable", csvRow, true),
        cde: parseCsvBoolean(record.is_cde ?? "", "is_cde", csvRow)
      });
      pendingSources.push({ column: table.columns.at(-1), table, source_tables: record.source_tables, source_columns: record.source_columns, row: csvRow });
    } catch (error) {
      errors.push(error.message);
    }
  }
  for (const table of grouped.values()) {
    const duplicate = table.domain.layers[table.layerName].tables.some(existing => existing.name.trim().toLowerCase() === table.name.toLowerCase());
    if (duplicate) errors.push(`Row ${table.firstRow}: table "${table.name}" already exists in ${table.domain.name} / ${layerLabel(table.layerName)}.`);
  }
  const candidates = modelContainers().flatMap(domain => architectureLayers().flatMap(layer => (
    (domain.layers[layer]?.tables ?? []).map(table => ({ domain, layer, table }))
  )));
  for (const table of grouped.values()) candidates.push({ domain: table.domain, layer: table.layerName, table });
  for (const pending of pendingSources) {
    try {
      const current = { domain: pending.table.domain, layer: pending.table.layerName, table: pending.table };
      const sourceTables = csvReferenceParts(pending.source_tables, 3, "source_tables", pending.row)
        .map(parts => resolveCsvSourceTable(parts, candidates, current.layer, current, pending.row, "source_tables"));
      const sourceColumns = csvReferenceParts(pending.source_columns, 4, "source_columns", pending.row)
        .map(parts => {
          const [domainName, rawLayer, tableName, columnName] = parts;
          const sourceTableRef = resolveCsvSourceTable([domainName, rawLayer, tableName], candidates, current.layer, current, pending.row, "source_columns");
          const entry = candidates.find(item => item.domain.id === sourceTableRef.domain_id && item.layer === sourceTableRef.layer && item.table.id === sourceTableRef.table_id);
          const column = entry?.table.columns.find(item => item.name.trim().toLowerCase() === columnName.toLowerCase());
          if (!column) throw new Error(`Row ${pending.row}: source_columns refers to missing column "${parts.join(" / ")}".`);
          return columnReference(entry, column);
        });
      if (sourceColumns.some(source => !sourceTables.some(tableRef => sameTableReference(source, tableRef)))) {
        throw new Error(`Row ${pending.row}: add each source column's table to source_tables as well.`);
      }
      pending.column.source_tables = sourceTables;
      pending.column.source_columns = sourceColumns;
    } catch (error) {
      errors.push(error.message);
    }
  }
  if (errors.length) throw new Error(`No tables were imported. Fix these CSV issues and retry:\n${errors.slice(0, 25).join("\n")}${errors.length > 25 ? `\n…and ${errors.length - 25} more issue(s).` : ""}`);
  if (!grouped.size) throw new Error("CSV does not contain any valid table rows.");
  return [...grouped.values()];
}

function openCsvImportModal() {
  const content = `<p class="csv-intro">Upload one CSV containing table columns. Specify the domain, Gold data product, or use case. Rows with the same model, layer, and table name are grouped into one table.</p><div class="csv-template-row"><span>Need the column headers?</span><button type="button" class="mini-button" id="download-csv-template">Download CSV template</button></div><label class="field-label" for="csv-file">CSV file</label><input class="field-input csv-file-input" id="csv-file" name="csvFile" type="file" accept=".csv,text/csv" required><div class="csv-format"><strong>Headers (CDE, source, and transformation fields are optional)</strong><code>${csvHeaders.join(", ")}</code><span>Use domain for domain layers, data_product for Gold, and use_case for use cases. Use the layer name shown on the map or its stable ID. Boolean values: true/false, yes/no, or 1/0. Blank is_nullable defaults to true; blank key and is_cde flags default to false. Bronze rows require source_system to match one of the selected domain's source systems.</span><span>Separate multiple source references with semicolons. Use model / layer / table for source_tables and model / layer / table / column for source_columns, where model is a domain, data product, or use case name. Every source column must also list its table in source_tables.</span><span>transformation_applied is a descriptive note; transformation_sql is the raw SQL expression, shown on demand in the ERD inspector. SQL is stored for reference and is not executed by the app.</span><span>Table names must be new within the selected model and layer. The import is all-or-nothing.</span></div>`;
  showModal("Import tables from CSV", content, async form => {
    const file = form.get("csvFile");
    if (!(file instanceof File) || !file.size) throw new Error("Choose a CSV file to import.");
    if (file.size > 5_000_000) throw new Error("CSV file must be smaller than 5 MB.");
    const tables = prepareCsvImport(await file.text());
    await state.saveQueue;
    if (state.lastSaveError) throw new Error("The current architecture has unsaved changes. Resolve the save error before importing.");
    const updatedArchitecture = structuredClone(state.architecture);
    const containerById = new Map([...updatedArchitecture.domains, ...updatedArchitecture.data_products, ...(updatedArchitecture.use_cases ?? [])].map(container => [container.id, container]));
    const positionCounts = new Map();
    for (const table of tables) {
      const domain = containerById.get(table.domain.id);
      const layer = domain.layers[table.layerName];
      const positionKey = `${domain.id}\u0000${table.layerName}`;
      const index = positionCounts.get(positionKey) ?? layer.tables.length;
      positionCounts.set(positionKey, index + 1);
      layer.tables.push({
        id: table.id,
        name: table.name,
        description: table.description,
        x: 30 + index % 3 * 260,
        y: 28 + Math.floor(index / 3) * 230,
        columns: table.columns,
        ...(table.layerName === "bronze" ? { source_system: table.sourceSystem } : {})
      });
    }
    const serializedArchitecture = JSON.stringify(updatedArchitecture);
    if (new Blob([serializedArchitecture]).size > 5_000_000) throw new Error("Imported architecture would exceed the 5 MB save limit. Split the CSV into smaller imports.");
    const response = await fetch("/api/architecture", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: serializedArchitecture
    });
    if (!response.ok) throw new Error(await response.text() || `Import failed (${response.status})`);
    state.architecture = updatedArchitecture;
    state.dataProductId = tables[0].layerName === "gold" ? tables[0].domain.id : null;
    if (tables[0].layerName === "use_case") state.useCaseId = tables[0].domain.id;
    else state.domainId = state.dataProductId
      ? containerById.get(state.dataProductId).domain_ids[0]
      : tables[0].domain.id;
    state.layer = tables[0].layerName;
    state.selectedTableId = null;
    render();
    $("#save-state").classList.remove("saving", "error");
    $("#save-state").innerHTML = `<span class="save-dot"></span>Imported ${tables.length} table${tables.length === 1 ? "" : "s"}`;
  }, "Import tables");
  $("#download-csv-template").addEventListener("click", downloadCsvTemplate);
}

function canDeleteTableColumn(table, column, columnCount = table.columns.length) {
  const target = { domain_id: currentModelId(), layer: state.layer, table_id: table.id };
  const dependents = lineageDependents(target, column.id);
  if (dependents.length) {
    alert(`Cannot delete column "${column.name}" because it is referenced by downstream lineage or transformations:\n${dependents.join("\n")}\nRemove those references first.`);
    return false;
  }
  const relationshipDependents = currentLayer().relationships.filter(relation => (
    relation.fromTable === table.id && relation.fromColumn === column.id
    || relation.toTable === table.id && relation.toColumn === column.id
  ));
  if (relationshipDependents.length) {
    alert(`Cannot delete column "${column.name}" because it is used by a table relationship. Remove the relationship first.`);
    return false;
  }
  if (columnCount <= 1) {
    alert(`Cannot delete "${column.name}" because a table must have at least one column.`);
    return false;
  }
  return true;
}

function confirmColumnDeletion(name) {
  return confirm(name ? `Delete column "${name}"?` : "Delete this column?");
}

function deleteTableColumn(table, column) {
  if (!canDeleteTableColumn(table, column) || !confirmColumnDeletion(column.name)) return;
  table.columns = table.columns.filter(item => item.id !== column.id);
  mutateAndRender();
}

function deleteTable(table) {
  const dependents = lineageDependents({ domain_id: currentModelId(), layer: state.layer, table_id: table.id });
  if (dependents.length) {
    alert(`Cannot delete "${table.name}" while it is referenced by lineage or a transformation. Remove those source references first.`);
    return;
  }
  if (!confirm(`Delete table "${table.name}" and its relationships?`)) return;
  const layer = currentLayer();
  layer.tables = layer.tables.filter(item => item.id !== table.id);
  layer.relationships = layer.relationships.filter(relation => relation.fromTable !== table.id && relation.toTable !== table.id);
  state.selectedTableId = null;
  mutateAndRender();
}

function relationshipDescription(relation, tables) {
  const from = tables.find(item => item.id === relation.fromTable);
  const to = tables.find(item => item.id === relation.toTable);
  const fromColumn = from?.columns.find(column => column.id === relation.fromColumn);
  const toColumn = to?.columns.find(column => column.id === relation.toColumn);
  return `${relation.cardinality || "1 : N"} · ${from?.name ?? "Unknown table"}.${fromColumn?.name ?? "?"} → ${to?.name ?? "Unknown table"}.${toColumn?.name ?? "?"}`;
}

function renderRelationshipManagerList(root) {
  const container = $(".relationship-manager-list", root);
  const relationships = currentLayer()?.relationships ?? [];
  const tables = currentLayer()?.tables ?? [];
  if (!relationships.length) {
    container.innerHTML = '<div class="relationship-manager-empty">No relationships in this layer yet.</div>';
    return;
  }
  container.innerHTML = relationships.map(relation => `<div class="relationship-manager-item"><span>${esc(relationshipDescription(relation, tables))}</span><button type="button" class="mini-button delete manager-remove-relationship" data-relationship-id="${esc(relation.id)}">Remove</button></div>`).join("");
}

function openRelationshipManager() {
  const content = `<p class="relationship-manager-intro">Relationships in ${esc(currentModelContainer()?.name ?? "this model")} / ${esc(layerLabel(state.layer))}. Removing a relationship keeps both tables and columns.</p><div class="relationship-manager-list"></div>`;
  showModal("Manage relationships", content, () => {}, "Done");
  const root = $("#modal-root");
  renderRelationshipManagerList(root);
  $(".relationship-manager-list", root).addEventListener("click", event => {
    const button = event.target.closest(".manager-remove-relationship");
    if (!button) return;
    const relation = currentLayer().relationships.find(item => item.id === button.dataset.relationshipId);
    if (!relation || !confirm(`Remove ${relationshipDescription(relation, currentLayer().tables)}? The tables will be kept.`)) return;
    currentLayer().relationships = currentLayer().relationships.filter(item => item.id !== relation.id);
    save();
    renderDiagram();
    renderRelationshipManagerList(root);
  });
}

function relationshipSearchMarkup(type, side, initialText, initialId, hint) {
  const field = type === "table" ? "Table" : "Column";
  return `<div class="relationship-column-search-wrap"><input class="field-input relationship-column-search" data-${type}-search="${side}" type="search" autocomplete="off" placeholder="Type to search ${type}s…" aria-label="${side === "from" ? "From" : "To"} ${type}" aria-autocomplete="list" value="${esc(initialText)}"><input type="hidden" name="${side}${field}" value="${esc(initialId)}"><div class="relationship-column-results" data-${type}-results="${side}" role="listbox"><span class="relationship-column-hint">${esc(hint)}</span></div></div>`;
}

function attachRelationshipSearch({ root, side, type, items, selectedId, onSelect }) {
  const search = $(`[data-${type}-search="${side}"]`, root);
  const results = $(`[data-${type}-results="${side}"]`, root);
  const hidden = $(`[name="${side}${type === "table" ? "Table" : "Column"}"]`, root);
  let availableItems = items;
  const setHint = text => {
    results.replaceChildren();
    const hint = document.createElement("span");
    hint.className = "relationship-column-hint";
    hint.textContent = text;
    results.append(hint);
  };
  const choose = item => {
    hidden.value = item.id;
    search.value = item.name;
    setHint(`Selected: ${item.name}`);
    onSelect?.(item);
  };
  const renderResults = () => {
    const query = search.value.trim().toLowerCase();
    results.replaceChildren();
    if (!query) {
      setHint(`Type a ${type} name to search.`);
      return;
    }
    const matches = availableItems.filter(item => item.name.toLowerCase().includes(query));
    if (!matches.length) {
      setHint(`No matching ${type}s.`);
      return;
    }
    const fragment = document.createDocumentFragment();
    matches.slice(0, 50).forEach(item => {
      const option = document.createElement("button");
      option.type = "button";
      option.className = "relationship-column-option";
      option.dataset[`${type}Id`] = item.id;
      option.setAttribute("role", "option");
      option.textContent = item.name;
      fragment.append(option);
    });
    results.append(fragment);
    if (matches.length > 50) {
      const more = document.createElement("span");
      more.className = "relationship-column-hint";
      more.textContent = `Showing 50 of ${matches.length} matches. Refine your search.`;
      results.append(more);
    }
  };
  const reset = (nextItems, hint) => {
    availableItems = nextItems;
    hidden.value = "";
    search.value = "";
    setHint(hint ?? `Type a ${type} name to search.`);
  };
  if (selectedId) {
    const selected = availableItems.find(item => item.id === selectedId);
    if (selected) {
      hidden.value = selectedId;
      search.value = selected.name;
      setHint(`Selected: ${selected.name}`);
    }
  } else {
    setHint(`Type a ${type} name to search.`);
  }
  search.addEventListener("input", () => {
    hidden.value = "";
    renderResults();
    onSelect?.(null);
  });
  search.addEventListener("focus", () => {
    if (search.value.trim() && hidden.value) renderResults();
  });
  search.addEventListener("keydown", event => {
    if (event.key === "Escape") results.replaceChildren();
    if (event.key === "ArrowDown") {
      event.preventDefault();
      $(".relationship-column-option", results)?.focus();
    }
    if (event.key === "Enter" && !event.isComposing) {
      const firstMatch = $(".relationship-column-option", results);
      if (firstMatch) {
        event.preventDefault();
        firstMatch.click();
      }
    }
  });
  results.addEventListener("click", event => {
    const option = event.target.closest(`[data-${type}-id]`);
    if (!option) return;
    const item = availableItems.find(candidate => candidate.id === option.dataset[`${type}Id`]);
    if (item) choose(item);
  });
  return { reset, hidden, search, results };
}

function sameRelationshipPair(a, b) {
  return (a.fromTable === b.fromTable && a.fromColumn === b.fromColumn &&
    a.toTable === b.toTable && a.toColumn === b.toColumn) ||
    (a.fromTable === b.toTable && a.fromColumn === b.toColumn &&
      a.toTable === b.fromTable && a.toColumn === b.fromColumn);
}

function openRelationshipModal(fromSelection, toSelection, existing) {
  setRelationshipStart(null);
  const layer = currentLayer();
  const tables = layer?.tables ?? [];
  if (tables.length < 2) { alert("Add at least two tables to create a relationship."); return; }
  if (fromSelection && toSelection) {
    const pair = {
      fromTable: fromSelection.table.id, fromColumn: fromSelection.column.id,
      toTable: toSelection.table.id, toColumn: toSelection.column.id
    };
    existing = layer.relationships.find(relation => sameRelationshipPair(relation, pair));
  }
  const first = tables.find(table => table.id === existing?.fromTable) ?? fromSelection?.table ?? tables[0];
  const second = tables.find(table => table.id === existing?.toTable) ?? toSelection?.table ?? tables[1];
  const firstColumn = existing ? first.columns.find(column => column.id === existing.fromColumn) : fromSelection?.column;
  const secondColumn = existing ? second.columns.find(column => column.id === existing.toColumn) : toSelection?.column;
  const cardinality = ["1 : N", "1 : 1", "N : N"].includes(existing?.cardinality) ? existing.cardinality : "1 : N";
  const fromTable = relationshipSearchMarkup("table", "from", first.name, first.id, `Selected: ${first.name}`);
  const toTable = relationshipSearchMarkup("table", "to", second.name, second.id, `Selected: ${second.name}`);
  const fromColumn = relationshipSearchMarkup("column", "from", firstColumn?.name ?? "", firstColumn?.id ?? "", "Choose a table, then search for a column.");
  const toColumn = relationshipSearchMarkup("column", "to", secondColumn?.name ?? "", secondColumn?.id ?? "", "Choose a table, then search for a column.");
  const content = `<div class="form-row"><div><label class="field-label">From table</label>${fromTable}</div><div><label class="field-label">To table</label>${toTable}</div></div><div class="form-row"><div><label class="field-label">From column</label>${fromColumn}</div><div><label class="field-label">To column</label>${toColumn}</div></div><label class="field-label">Cardinality</label><div class="relationship-cardinality" role="group" aria-label="Relationship cardinality">${["1 : N", "1 : 1", "N : N"].map(value => `<button type="button" class="relationship-cardinality-option${value === cardinality ? " active" : ""}" data-cardinality="${value}" aria-pressed="${value === cardinality}">${value}</button>`).join("")}</div><input type="hidden" name="cardinality" value="${cardinality}">${(firstColumn && secondColumn) ? "" : '<p class="subtle-hint">Type to search for each table and column, then select a result.</p>'}`;
  showModal(existing ? "Edit relationship" : "Add relationship", content, form => {
    const fromTable = form.get("fromTable"), toTable = form.get("toTable");
    if (fromTable === toTable) throw new Error("Choose two different tables.");
    if (!form.get("fromColumn") || !form.get("toColumn")) throw new Error("Search for and select a column from each table.");
    if (!form.get("fromTable") || !form.get("toTable")) throw new Error("Search for and select both tables.");
    const relation = { fromTable, fromColumn: form.get("fromColumn"), toTable, toColumn: form.get("toColumn"), cardinality: form.get("cardinality") };
    if (layer.relationships.some(item => item !== existing && sameRelationshipPair(item, relation))) {
      throw new Error("These columns already have a relationship. Click its line in the diagram to edit it.");
    }
    if (existing) Object.assign(existing, relation);
    else layer.relationships.push({ id: makeId(), ...relation });
    mutateAndRender();
  });
  const root = $("#modal-root");
  const formElement = $(".modal", root);
  for (const side of ["from", "to"]) {
    const initialTable = side === "from" ? first : second;
    const initialColumn = side === "from" ? firstColumn : secondColumn;
    const columnSearch = attachRelationshipSearch({
      root,
      side,
      type: "column",
      items: initialTable.columns,
      selectedId: initialColumn?.id
    });
    attachRelationshipSearch({
      root,
      side,
      type: "table",
      items: tables,
      selectedId: initialTable.id,
      onSelect: selectedTable => {
        columnSearch.reset(
          selectedTable?.columns ?? [],
          selectedTable ? "Type a column name to search." : "Choose a table, then search for a column."
        );
      }
    });
  }
  formElement.addEventListener("click", event => {
    const button = event.target.closest("[data-cardinality]");
    if (!button) return;
    root.querySelectorAll("[data-cardinality]").forEach(option => {
      const active = option === button;
      option.classList.toggle("active", active);
      option.setAttribute("aria-pressed", String(active));
    });
    $("[name=cardinality]", root).value = button.dataset.cardinality;
  });
  if (firstColumn && secondColumn) $(".relationship-cardinality-option.active", root).focus();
}

function openSearchDestination(result) {
  const target = result.target;
  if (!state.architecture) throw new Error("The current architecture has not loaded.");
  const selector = (attribute, value) => `[${attribute}="${CSS.escape(String(value))}"]`;
  const reveal = element => {
    if (!element) return;
    element.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (!element.matches("button, summary, [tabindex]")) element.tabIndex = -1;
    element.focus({ preventScroll: true });
    element.classList.add("search-destination");
    setTimeout(() => element.classList.remove("search-destination"), 2500);
  };
  if (result.kind === "Layer") {
    if (!architectureLayers().includes(target.layer)) throw new Error("This layer is no longer available.");
    setView("overview");
    requestAnimationFrame(() => reveal(target.layer === "use_case" ? $("#overview-use-cases") : $(selector("data-layer-menu", target.layer))?.parentElement));
    return;
  }
  const container = modelContainer(target.container);
  const layer = target.layer ?? (target.product ? "gold" : domainLayers()[0]);
  if (!container || (target.layer && !container.layers[layer])) throw new Error("This model is no longer available.");
  if (!layer) {
    setView("overview");
    requestAnimationFrame(() => reveal($(selector("data-domain-row", container.id))));
    return;
  }
  const table = container.layers[layer]?.tables.find(item => item.id === target.table);
  if ((target.table && !table) || (target.column && !table.columns.some(column => column.id === target.column))
      || (target.relationship && !container.layers[layer].relationships.some(item => item.id === target.relationship))) {
    throw new Error("This record is no longer available.");
  }
  state.layer = layer;
  if (layer === "use_case") state.useCaseId = container.id;
  else state.domainId = target.product ? container.domain_ids[0] : container.id;
  state.dataProductId = target.product ? container.id : null;
  state.selectedTableId = table?.id ?? null;
  state.expandedTableId = target.column ? table.id : null;
  state.silverFlow = false;
  setView("designer");
  render();
  requestAnimationFrame(() => {
    if (target.relationship) {
      openRelationshipManager();
      reveal($(selector("data-relationship-id", target.relationship), $("#modal-root"))?.closest(".relationship-manager-item"));
    } else if (table) {
      const card = $(selector("data-id", table.id), $("#diagram-content"));
      reveal(target.column && card ? $(selector("data-column-id", target.column), card) : card);
      if (target.column) {
        const inspectorField = $(selector("data-column-id", target.column), $("#inspector"))?.closest(".inspector-field");
        if (result.snippets?.some(item => item.field === "transformation_sql")) {
          if (inspectorField) $(".show-column-sql", inspectorField)?.click();
        }
        inspectorField?.scrollIntoView({ block: "nearest" });
      }
    } else {
      reveal($("#domain-title"));
    }
  });
}

function architectureIssues(containers = modelContainers(), onlyLayer) {
  const issues = [];
  for (const container of containers) {
    for (const [layer, model] of Object.entries(container.layers)) {
      if (onlyLayer && layer !== onlyLayer) continue;
      for (const table of model.tables) {
        const target = { container: container.id, layer, table: table.id, product: layer === "gold" };
        const context = `${container.name} / ${layerLabel(layer)}`;
        if (table.known_issue) {
          issues.push({ name: table.name, kind: "Table", context, note: table.known_issue, target });
        }
        for (const column of table.columns) {
          if (column.known_issue) {
            issues.push({ name: `${table.name}.${column.name}`, kind: "Column", context, note: column.known_issue,
              target: { ...target, column: column.id } });
          }
        }
      }
    }
  }
  return issues;
}

function diagramIssues() {
  const container = currentModelContainer();
  return container ? architectureIssues([container], state.layer) : [];
}

function initializeArchitectureIssues() {
  const dialog = $("#architecture-issues");
  const list = $("#architecture-issue-list");
  const status = $("#architecture-issue-status");
  let issues = [];
  const open = scoped => {
    if (!state.architecture) return;
    issues = scoped ? diagramIssues() : architectureIssues();
    $("#architecture-issues-title").textContent = scoped ? "Known issues in this ERD" : "Known issues";
    status.textContent = issues.length ? "" : scoped ? "No known issues in this ERD." : "No known issues recorded.";
    list.innerHTML = issues.map((issue, index) => `<details class="architecture-issue-item">
      <summary>
        <span><strong>${esc(issue.name)}</strong><small>${esc(issue.context)}</small></span>
        <span class="issue-kind">${issue.kind}</span>
      </summary>
      <div class="architecture-issue-detail">
        <p class="known-issue-note">${esc(issue.note)}</p>
        <button type="button" class="button button-outline" data-open-issue="${index}">Open ERD ↗</button>
      </div>
    </details>`).join("");
    dialog.showModal();
  };
  $("#show-architecture-issues").addEventListener("click", () => open(false));
  $("#show-diagram-issues").addEventListener("click", () => open(true));
  $(".modal-close", dialog).addEventListener("click", () => dialog.close());
  list.addEventListener("click", event => {
    const button = event.target.closest("[data-open-issue]");
    if (!button) return;
    try {
      openSearchDestination(issues[Number(button.dataset.openIssue)]);
      dialog.close();
    } catch (error) {
      status.textContent = error.message;
    }
  });
}

function initializeArchitectureSearch() {
  const dialog = $("#architecture-search");
  const form = $("form", dialog);
  const input = $("#architecture-search-query");
  const status = $(".search-status", dialog);
  const list = $(".search-results", dialog);
  const pager = $(".search-pager", dialog);
  let request;
  let timer;
  let offset = 0;

  const formatField = name => name.replaceAll("_", " ");
  async function search() {
    clearTimeout(timer);
    request?.abort();
    list.replaceChildren();
    pager.hidden = true;
    const query = input.value.trim();
    if (!query) {
      status.textContent = "Enter a word or phrase to search.";
      return;
    }
    const controller = new AbortController();
    request = controller;
    status.textContent = "Searching…";
    try {
      await state.saveQueue;
      if (controller.signal.aborted) return;
      if (state.lastSaveError) throw new Error("Search is unavailable until the current architecture changes are saved.");
      const params = new URLSearchParams({ q: query, scope: "current", offset });
      const response = await fetch(`/api/search?${params}`, { signal: controller.signal });
      if (!response.ok) {
        const details = await response.json().catch(() => null);
        if (response.status === 404) throw new Error("The running server does not have the search endpoint. Restart the application server and reload this page.");
        throw new Error(details?.error ?? `Search failed (HTTP ${response.status}). Try again.`);
      }
      const { results, total } = await response.json();
      if (controller.signal.aborted) return;
      status.textContent = total ? `Showing ${offset + 1}–${offset + results.length} of ${total} results` : "No matches found.";
      pager.hidden = total <= 25;
      $(".search-previous", pager).disabled = offset === 0;
      $(".search-next", pager).disabled = offset + results.length >= total;
      for (const result of results) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "search-result";
        const context = [result.kind, result.context].filter(Boolean).join(" / ");
        button.innerHTML = `<strong>${esc(result.title)}</strong><small>${esc(context)}</small>${result.snippets.map(item => `<span><b>${esc(formatField(item.field))}</b> ${esc(item.value)}</span>`).join("")}`;
        button.addEventListener("click", () => {
          try {
            openSearchDestination(result);
            dialog.close();
          } catch (error) {
            status.textContent = error.message;
          }
        });
        list.append(button);
      }
    } catch (error) {
      if (!controller.signal.aborted) status.textContent = error.message;
    }
  }

  $("#show-search").addEventListener("click", () => {
    dialog.showModal();
    offset = 0;
    search();
    input.focus();
    input.select();
  });
  $(".modal-close", dialog).addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", event => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => {
    clearTimeout(timer);
    request?.abort();
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    offset = 0;
    search();
  });
  input.addEventListener("input", () => {
    clearTimeout(timer);
    request?.abort();
    list.replaceChildren();
    pager.hidden = true;
    status.textContent = "Searching…";
    offset = 0;
    timer = setTimeout(search, 250);
  });
  $(".search-previous", pager).addEventListener("click", () => {
    offset = Math.max(0, offset - 25);
    search();
  });
  $(".search-next", pager).addEventListener("click", () => {
    offset += 25;
    search();
  });
}

$("#add-domain").addEventListener("click", () => openDomainModal());
$("#import-csv").addEventListener("click", openCsvImportModal);
$("#overview-add-layer").addEventListener("click", () => { if (state.architecture) openLayerNameModal(); });
$("#overview-add-domain").addEventListener("click", () => openDomainModal());
$("#overview-add-use-case").addEventListener("click", () => openUseCaseModal());
$("#overview-add-product").addEventListener("click", () => openDataProductModal());
$("#overview-add").addEventListener("click", event => {
  if (event.target.closest(".architecture-add-actions button")) event.currentTarget.open = false;
});
$("#show-overview").addEventListener("click", () => setView("overview"));
$("#show-designer").addEventListener("click", () => setView("designer"));
$("#toggle-silver-flow").addEventListener("click", () => {
  setRelationshipStart(null);
  state.silverFlow = !state.silverFlow;
  renderSilverFlow();
});
$("#create-version").addEventListener("click", openCreateVersionModal);
$("#show-versions").addEventListener("click", openVersionHistory);
$("#export-drawio").addEventListener("click", event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    downloadDrawioDiagram();
  } catch (error) {
    alert(error.message);
    console.error("Could not export draw.io diagram:", error);
  } finally {
    button.disabled = false;
  }
});
$("#export-sttm").addEventListener("click", async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await state.saveQueue;
    if (state.lastSaveError) throw new Error("Export stopped because the latest architecture changes could not be saved.");
    const response = await fetch("/api/export/sttm");
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new Error(body?.error || `Export failed (${response.status}).`);
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "medallion-sttm-export.xlsx";
    link.click();
    URL.revokeObjectURL(url);
  } catch (error) {
    alert(error.message);
    console.error("Could not export STTM workbook:", error);
  } finally {
    button.disabled = false;
  }
});
$("#edit-domain").addEventListener("click", () => { if (currentDomain()) openDomainModal(currentDomain()); });
$("#edit-use-case").addEventListener("click", () => { if (currentUseCase()) openUseCaseModal(currentUseCase()); });
$("#edit-data-product").addEventListener("click", () => { if (currentDataProduct()) openDataProductModal(currentDataProduct()); });
$("#add-table").addEventListener("click", () => {
  if (!currentLayer() && state.layer === "gold") openDataProductModal();
  else if (!currentLayer() && state.layer === "use_case") openUseCaseModal();
  else if (!currentDomain()) openDomainModal();
  else openTableModal();
});
$("#empty-add-table").addEventListener("click", () => {
  if (!currentLayer() && state.layer === "gold") openDataProductModal();
  else if (!currentLayer() && state.layer === "use_case") openUseCaseModal();
  else if (!currentDomain()) openDomainModal();
  else openTableModal();
});
$("#domain-list").addEventListener("click", event => {
  const button = event.target.closest("[data-domain]");
  if (!button) return;
  if (state.layer === "use_case") state.layer = domainLayers()[0] ?? "gold";
  state.domainId = button.dataset.domain; state.dataProductId = null; state.selectedTableId = null; setView("designer"); render();
});
$("#overview-show-all-domains").addEventListener("click", () => {
  const { focused } = overviewScope();
  state.focusedOutputId = null;
  renderArchitectureOverview();
  if (focused) $(`[data-output-id="${CSS.escape(focused.id)}"] [data-focus-output]`)?.focus({ preventScroll: true });
});
$("#architecture-grid").addEventListener("click", event => {
  if (event.target.closest("#empty-overview-add-domain")) {
    openDomainModal();
    return;
  }
  const move = event.target.closest("[data-move-layer]");
  if (move) {
    moveDomainLayer(move.dataset.moveLayer, Number(move.dataset.direction));
    return;
  }
  const remove = event.target.closest("[data-remove-layer]");
  if (remove) {
    removeDomainLayer(remove.dataset.removeLayer);
    return;
  }
  const rename = event.target.closest("[data-rename-layer]");
  if (rename) {
    rename.closest(".overview-layer-menu").open = false;
    openLayerNameModal(rename.dataset.renameLayer);
    return;
  }
  const productOpen = event.target.closest("[data-output-open]");
  const productEdit = event.target.closest("[data-output-edit]");
  if (productOpen || productEdit) {
    const card = event.target.closest("[data-output-id]");
    const item = modelContainer(card.dataset.outputId);
    if (!item) return;
    const isUseCase = card.dataset.outputLayer === "use_case";
    if (productEdit) {
      if (isUseCase) openUseCaseModal(item);
      else openDataProductModal(item);
      return;
    }
    state.focusedOutputId = item.id;
    if (isUseCase) state.useCaseId = item.id;
    else {
      state.dataProductId = item.id;
      state.domainId = item.domain_ids[0];
    }
    state.layer = card.dataset.outputLayer;
    state.selectedTableId = null;
    setView("designer");
    render();
    return;
  }
  const outputCard = event.target.closest("[data-output-id]");
  if (outputCard) {
    const id = outputCard.dataset.outputId;
    state.focusedOutputId = state.focusedOutputId === id ? null : id;
    renderArchitectureOverview();
    $(`[data-output-id="${CSS.escape(id)}"] [data-focus-output]`)?.focus({ preventScroll: true });
    return;
  }
  const tile = event.target.closest(".overview-layer");
  if (!tile) return;
  state.dataProductId = null;
  state.domainId = tile.dataset.domain;
  state.layer = tile.dataset.layer;
  state.selectedTableId = null;
  setView("designer");
  render();
});
$("#erd-layer-status").innerHTML = Object.entries(layerStatuses).map(([value, label]) =>
  `<option value="${value}">${label}</option>`
).join("");
$("#erd-layer-status").addEventListener("change", event => {
  const model = currentLayer();
  const status = event.currentTarget.value;
  if (!model || !Object.hasOwn(layerStatuses, status)) return;
  model.status = status;
  renderArchitectureOverview();
  save();
});
document.addEventListener("click", event => {
  const menu = $(".overview-layer-menu[open]");
  if (menu && !event.target.closest(".overview-layer-menu")) menu.open = false;
});
$("#architecture-grid").addEventListener("keydown", event => {
  if (event.key !== "Escape") return;
  const menu = $(".overview-layer-menu[open]");
  if (menu) {
    menu.open = false;
    $("summary", menu).focus();
  }
});
$("#use-case-subtabs").addEventListener("click", event => {
  if (event.target.closest("[data-add-use-case]")) {
    openUseCaseModal();
    return;
  }
  const tab = event.target.closest("[data-use-case]");
  if (!tab) return;
  state.useCaseId = tab.dataset.useCase;
  state.selectedTableId = null;
  render();
});
$("#gold-subtabs").addEventListener("click", event => {
  if (event.target.closest("[data-add-data-product]")) {
    openDataProductModal();
    return;
  }
  const tab = event.target.closest("[data-product]");
  if (!tab) return;
  state.dataProductId = tab.dataset.product;
  state.selectedTableId = null;
  render();
});
$("#layer-tabs").addEventListener("click", event => {
  const tab = event.target.closest("[data-layer]");
  if (tab) {
    state.layer = tab.dataset.layer; state.selectedTableId = null; render();
    return;
  }
  if (event.target.closest("[data-layer-group='silver']")) {
    state.layer = state.layer.startsWith("silver_") ? state.layer : "silver_standardized";
    state.selectedTableId = null;
    render();
  }
});
$("#silver-subtabs").addEventListener("click", event => {
  const tab = event.target.closest("[data-layer]");
  if (!tab) return;
  state.layer = tab.dataset.layer; state.selectedTableId = null; render();
});
$("#silver-flow-view").addEventListener("click", event => {
  const table = event.target.closest("[data-flow-key]");
  if (!table) return;
  state.silverFlowSelected = { layer: table.dataset.flowLayer, key: table.dataset.flowKey };
  renderSilverFlow();
});
$("#add-relationship").addEventListener("click", () => openRelationshipModal());
document.addEventListener("click", event => {
  document.querySelectorAll(".diagram-options[open], .column-options[open], .architecture-add[open]").forEach(options => {
    if (!options.contains(event.target)) options.open = false;
  });
});
document.addEventListener("keydown", event => {
  if (event.key !== "Escape" || $("#modal-root").firstElementChild) return;
  const options = $(".column-options[open], .architecture-add[open]");
  if (options) {
    options.open = false;
    $("summary", options).focus();
  } else if (state.relationshipStart) {
    setRelationshipStart(null);
  }
});
$("#manage-relationships").addEventListener("click", openRelationshipManager);
$("#copy-layer").addEventListener("click", openCopyLayerModal);
$("#fit-diagram").addEventListener("click", fitDiagramToView);
$("#diagram-zoom-out").addEventListener("click", () => setDiagramZoom(state.diagramZoom - 0.1));
$("#diagram-zoom-in").addEventListener("click", () => setDiagramZoom(state.diagramZoom + 0.1));
$(".help-button").addEventListener("click", () => alert("Medallion Studio helps you map data domains and visualize Bronze, Silver standardized, Silver integrated, and Gold layers. Your architecture is stored in the configured database."));
window.addEventListener("resize", renderConnections);
window.addEventListener("resize", renderArchitectureLinks);
window.addEventListener("resize", renderSilverFlowLinks);
$("#silver-flow-standardized").addEventListener("scroll", renderSilverFlowLinks, { passive: true });
$("#silver-flow-integrated").addEventListener("scroll", renderSilverFlowLinks, { passive: true });

initializeArchitectureSearch();
initializeArchitectureIssues();
initialize();
