function comparisonInventory(payload) {
  const snapshot = payload?.architecture ?? payload;
  if (!Array.isArray(snapshot?.domains)) {
    throw new Error("This saved version did not return a valid architecture snapshot.");
  }
  const labels = { ...defaultLayerLabels, ...snapshot.layer_names };
  const order = snapshot.domain_layer_order ?? [
    "bronze", "silver_standardized", "silver_integrated",
    ...Object.keys(snapshot.layer_names ?? {}).filter(id => id.startsWith("layer-"))
  ];
  const layerIds = [...new Set([...order, "gold", ...(snapshot.use_cases?.length ? ["use_case"] : [])])];
  return {
    snapshot,
    layers: layerIds.map(id => ({ id, name: labels[id] ?? id })),
    domains: snapshot.domains
  };
}

function defaultComparisonMatches(reference, comparison) {
  const nameKey = item => item.name.toLowerCase();
  const byName = items => {
    const groups = new Map();
    for (const item of items) {
      const key = nameKey(item);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    return groups;
  };
  const referenceNames = byName(reference);
  const comparisonNames = byName(comparison);
  const matches = new Map();
  for (const [name, items] of referenceNames) {
    const candidates = comparisonNames.get(name);
    if (items.length === 1 && candidates?.length === 1) matches.set(items[0].id, candidates[0].id);
  }
  return matches;
}

function comparisonMatchesTable(reference, comparison, matches, kind, editable) {
  const assigned = new Set(matches.values());
  const byId = new Map(comparison.map(item => [item.id, item]));
  const singular = kind === "layers" ? "layer" : "domain";
  const rows = reference.map(item => {
    const selected = matches.get(item.id);
    const equivalent = editable
      ? `<select class="field-select" data-match-reference="${esc(item.id)}" aria-label="${esc(`Comparison ${singular} for ${item.name}`)}">
          <option value="">No equivalent</option>
          ${comparison.map(candidate => `<option value="${esc(candidate.id)}"${selected === candidate.id ? " selected" : ""}${selected !== candidate.id && assigned.has(candidate.id) ? " disabled" : ""}>${esc(candidate.name)}</option>`).join("")}
        </select>`
      : esc(byId.get(selected)?.name ?? "No equivalent");
    return `<tr><th scope="row">${esc(item.name)}</th><td>${equivalent}</td></tr>`;
  }).join("");
  const unmatched = comparison.filter(item => !assigned.has(item.id));
  return `<table class="comparison-matches">
    <thead><tr><th scope="col">Reference version</th><th scope="col">Comparison version</th></tr></thead>
    <tbody>${rows || `<tr><td colspan="2">No ${kind} in the reference version.</td></tr>`}</tbody>
  </table>
  ${unmatched.length ? `<p class="comparison-note">Unmatched in the comparison version</p><ul class="comparison-unmatched">${unmatched.map(item => `<li>${esc(item.name)}</li>`).join("")}</ul>` : ""}`;
}

function comparisonPairs(reference, comparison, matches) {
  const rightById = new Map(comparison.map(item => [item.id, item]));
  if (!matches) {
    matches = new Map(reference.filter(item => rightById.has(item.id)).map(item => [item.id, item.id]));
    const assigned = new Set(matches.values());
    for (const [left, right] of defaultComparisonMatches(
      reference.filter(item => !matches.has(item.id)), comparison.filter(item => !assigned.has(item.id))
    )) matches.set(left, right);
  }
  const assigned = new Set(matches.values());
  return [
    ...reference.map(item => [item, rightById.get(matches.get(item.id))]),
    ...comparison.filter(item => !assigned.has(item.id)).map(item => [undefined, item])
  ];
}

function comparisonSources(snapshot) {
  const containers = new Map([...snapshot.domains, ...(snapshot.data_products ?? []), ...(snapshot.use_cases ?? [])]
    .map(container => [container.id, container]));
  return refs => [...new Set((refs ?? []).map(ref => {
    const container = containers.get(ref.domain_id);
    const table = container?.layers?.[ref.layer]?.tables.find(item => item.id === ref.table_id);
    const column = table?.columns.find(item => item.id === ref.column_id);
    const layer = snapshot.layer_names?.[ref.layer] ?? defaultLayerLabels[ref.layer] ?? ref.layer;
    return [container?.name ?? ref.domain_id, layer, table?.name ?? ref.table_id, column?.name ?? ref.column_id]
      .filter(Boolean).join(" / ");
  }))].sort().join("\n");
}

function comparisonTransformation(steps = [], sources) {
  const numbers = new Map(steps.map((step, i) => [step.id, i + 1]));
  const column = ([id, column_id]) => {
    const source = steps[numbers.get(id) - 1];
    return source.alias + " · " + sources([{ ...source.ref, column_id }]);
  };
  return steps.map((step, i) => {
    const description = step.kind === "SOURCE" ? sources([step.ref]) + " AS " + step.alias :
      step.inputs.map(id => "#" + numbers.get(id)).join(" + ") + " · " +
      step.conditions.map((c, j) => (j ? c.logic + " " : "") +
        (c.sql ?? (column(c.left) + " = " + column(c.right)))).join(" ");
    return [i + 1, step.kind, description, step.note].filter(Boolean).join(" ");
  }).join("\n");
}

function comparisonKeys(column) {
  return [["pk", "Primary key"], ["fk", "Foreign key"], ["cde", "Critical data element"]]
    .filter(([key]) => column[key]).map(([, label]) => label).join(", ");
}

function comparisonColumnFields(column, sources) {
  if (!column) return [];
  return [
    ["Name", column.name], ["Data type", column.type], ["Flags", comparisonKeys(column)],
    ["Nullable", column.nullable == null ? "" : column.nullable ? "Yes" : "No"],
    ["Description", column.description], ["Known issue", column.known_issue], ["Source tables", sources(column.source_tables)],
    ["Source columns", sources(column.source_columns)], ["Transformation", column.transformation_applied],
    ["Transformation SQL", column.transformation_sql]
  ];
}

function comparisonFields(left, right) {
  const labels = new Map([...left, ...right]);
  const before = new Map(left), after = new Map(right);
  return [...labels.keys()].map(label => {
    const reference = String(before.get(label) ?? "");
    const comparison = String(after.get(label) ?? "");
    return { label, reference, comparison, changed: reference !== comparison };
  });
}

function comparisonModels(snapshot, domain, layer) {
  if (!domain || !layer) return [];
  if (layer.id === "gold" || layer.id === "use_case") {
    const products = (snapshot.data_products ?? []).filter(product => product.domain_ids.includes(domain.id));
    if (layer.id === "gold") return products;
    const productIds = new Set(products.map(product => product.id));
    return (snapshot.use_cases ?? []).filter(useCase => useCase.product_ids.some(id => productIds.has(id)));
  }
  return domain.layers?.[layer.id] ? [domain] : [];
}

function comparisonRelationships(model) {
  const tables = new Map((model?.tables ?? []).map(table => [table.id, table]));
  const endpoint = (tableId, columnId) => {
    const table = tables.get(tableId);
    const column = table?.columns.find(item => item.id === columnId);
    return `${table?.name ?? tableId}.${column?.name ?? columnId ?? "?"}`;
  };
  return (model?.relationships ?? []).map(relation => {
    const from = endpoint(relation.fromTable, relation.fromColumn);
    const to = endpoint(relation.toTable, relation.toColumn);
    const cardinality = relation.cardinality || "1 : N";
    return cardinality !== "1 : N" && from > to ? `${to} → ${from} (${cardinality})` : `${from} → ${to} (${cardinality})`;
  });
}

function comparisonState(left, right, changed) {
  if (!left) return "Added";
  if (!right) return "Removed";
  return changed ? "Changed" : "Unchanged";
}

function compareModelScope(inventories, sources, domains, layers) {
  const models = inventories.map((inventory, index) => comparisonModels(inventory.snapshot, domains[index], layers[index]));
  const shared = layers.some(layer => layer?.id === "gold" || layer?.id === "use_case");
  const modelPairs = !shared ? [models.map(side => side[0])] : comparisonPairs(...models);
  // A domain layer can be explicitly mapped to an output layer with several models.
  const mixed = shared && layers.every(Boolean) && layers.some(layer => !["gold", "use_case"].includes(layer.id));
  const groups = mixed ? [models] : modelPairs.map(pair => pair.map(model => model ? [model] : []));
  const tables = [];
  const relationships = [[], []];
  groups.forEach(group => {
    const items = group.map((containers, index) => containers.flatMap(container => {
      const model = container.layers?.[layers[index]?.id];
      relationships[index].push(...comparisonRelationships(model).map(name => shared ? `${container.name} / ${name}` : name));
      return (model?.tables ?? []).map(table => ({ ...table, id: mixed ? JSON.stringify([container.id, table.id]) : table.id, container: shared ? container.name : "", containerId: container.id, layerId: layers[index].id, tableId: table.id }));
    }));
    for (const [left, right] of comparisonPairs(...items)) {
      const fields = comparisonFields(...[left, right].map((table, index) => table ? [
        ["Name", table.name], ["Description", table.description], ["Known issue", table.known_issue], ["Source system", table.source_system],
        ["Table transformation", comparisonTransformation(table.transformation, sources[index])]
      ] : []));
      const columns = comparisonPairs(left?.columns ?? [], right?.columns ?? []).map(([reference, comparison]) => {
        const fields = comparisonFields(comparisonColumnFields(reference, sources[0]), comparisonColumnFields(comparison, sources[1]));
        return { reference, comparison, fields, status: comparisonState(reference, comparison, fields.some(field => field.changed)) };
      });
      const status = comparisonState(left, right, fields.some(field => field.changed) || columns.some(column => column.status !== "Unchanged"));
      tables.push({ reference: left, comparison: right, fields, columns, status });
    }
  });
  const [before, after] = relationships.map(items => new Set(items));
  return {
    domains, layers, tables,
    removedRelationships: [...before].filter(item => !after.has(item)),
    addedRelationships: [...after].filter(item => !before.has(item))
  };
}

function buildComparisonResults({ inventories, matches }) {
  const sources = inventories.map(({ snapshot }) => comparisonSources(snapshot));
  const domains = comparisonPairs(...inventories.map(item => item.domains), matches.domains);
  const layers = comparisonPairs(...inventories.map(item => item.layers), matches.layers);
  const scopes = [];
  const groups = domains.map(pair => ({
    pair,
    scopes: layers.map(layerPair => {
      const scope = compareModelScope(inventories, sources, pair, layerPair);
      scope.index = scopes.push(scope) - 1;
      return scope;
    })
  }));
  return { groups, scopes, layers };
}

const comparisonStatuses = ["Unchanged", "Changed", "Added", "Removed"];
const comparisonCounts = items => Object.fromEntries(comparisonStatuses.map(status =>
  [status, items.filter(item => item.status === status).length]
));
const comparisonCountsMarkup = counts => `<span class="comparison-counts">${comparisonStatuses.map(status =>
  `<span data-status="${status}"><strong>${counts[status]}</strong> ${status.toLowerCase()}</span>`
).join("")}</span>`;
const comparisonPairLabel = ([left, right]) => left?.name === right?.name
  ? left.name
  : `${left?.name ?? "No equivalent"} → ${right?.name ?? "No equivalent"}`;
const comparisonStatusMarkup = status => `<span class="comparison-state" data-status="${status}">${status}</span>`;

function comparisonResultsMarkup(results, selectedScope) {
  const totals = comparisonCounts(results.scopes.flatMap(scope => scope.tables));
  const matched = pairs => pairs.filter(pair => pair.every(Boolean)).length;
  return `<div class="comparison-section-heading"><h3 tabindex="-1">Version comparison</h3>
    <button type="button" class="button button-outline" data-comparison-step="review">Review matches</button></div>
    <p class="comparison-note">${matched(results.groups.map(group => group.pair))} matched domains · ${matched(results.layers)} matched layers</p>
    <h4>Tables across domain and layer groups</h4>
    ${comparisonCountsMarkup(totals)}
    <p class="comparison-note">Tables and columns are paired by ID first, then by unique exact name regardless of case. Shared output tables appear in each associated domain.</p>
    ${results.groups.map(({ pair, scopes }) => `<details class="comparison-domain"${scopes.some(scope => scope.index === selectedScope) ? " open" : ""}>
      <summary><strong>${esc(comparisonPairLabel(pair))}</strong>${comparisonCountsMarkup(comparisonCounts(scopes.flatMap(scope => scope.tables)))}</summary>
      ${scopes.map(scope => `<button type="button" class="comparison-scope" data-comparison-scope="${scope.index}">
        <span>${esc(comparisonPairLabel(scope.layers))}${scope.addedRelationships.length || scope.removedRelationships.length
          ? `<small>Relationships · +${scope.addedRelationships.length} / −${scope.removedRelationships.length}</small>` : ""}</span>
        ${comparisonCountsMarkup(comparisonCounts(scope.tables))}
      </button>`).join("")}
    </details>`).join("") || '<p class="comparison-note">Neither version has domains.</p>'}`;
}

function comparisonSideTable(rows, labels) {
  return `<table class="comparison-matches comparison-detail-table">
    <thead><tr>${labels.map(label => `<th scope="col">${esc(label)}</th>`).join("")}</tr></thead>
    <tbody>${rows}</tbody></table>`;
}

function comparisonFieldMarkup(fields) {
  return comparisonSideTable(fields.map(({ label, reference, comparison, changed }) => `<tr${changed ? ' class="comparison-difference"' : ""}>
    <th scope="row">${esc(label)}${changed ? '<small>Changed</small>' : ""}</th>
    <td>${esc(reference || "—")}</td><td>${esc(comparison || "—")}</td>
  </tr>`).join(""), ["Property", "Reference version", "Comparison version"]);
}

function comparisonScopeMarkup(scope) {
  const tableName = table => table ? esc([table.container, table.name].filter(Boolean).join(" / ")) : "—";
  return `<button type="button" class="button button-outline" data-comparison-step="results">← Overview</button>
    <h3 tabindex="-1">${esc(comparisonPairLabel(scope.domains))} / ${esc(comparisonPairLabel(scope.layers))}</h3>
    ${comparisonCountsMarkup(comparisonCounts(scope.tables))}
    ${scope.tables.length ? comparisonSideTable(scope.tables.map((table, index) => `<tr>
      <td>${tableName(table.reference)}</td><td>${tableName(table.comparison)}</td>
      <td>${comparisonStatusMarkup(table.status)}</td>
      <td><button type="button" class="button button-outline" data-comparison-table="${index}" aria-label="${esc(`Compare columns in ${table.reference?.name ?? table.comparison.name}`)}">Compare columns</button></td>
    </tr>`).join(""), ["Reference table", "Comparison table", "Status", "Columns"]) : '<p class="comparison-note">No tables in this domain and layer group.</p>'}
    ${scope.removedRelationships.length || scope.addedRelationships.length ? `<h4>Relationship changes</h4>${
      comparisonSideTable([...scope.removedRelationships.map(name => ["Removed", name]), ...scope.addedRelationships.map(name => ["Added", name])]
        .map(([status, name]) => `<tr><th scope="row">${esc(name)}</th><td>${comparisonStatusMarkup(status)}</td></tr>`).join(""), ["Relationship", "Status"])
    }` : ""}`;
}

function comparisonTableMarkup(scope, table) {
  const field = column => column ? esc([column.name, column.type, comparisonKeys(column)].filter(Boolean).join(" · ")) : "—";
  return `<button type="button" class="button button-outline" data-comparison-scope="${scope.index}">← Tables</button>
    <h3 tabindex="-1">${esc(comparisonPairLabel([table.reference, table.comparison]))}</h3>
    <p class="comparison-note">${esc(comparisonPairLabel(scope.domains))} / ${esc(comparisonPairLabel(scope.layers))}</p>
    <details class="comparison-metadata"><summary>Table properties</summary>${comparisonFieldMarkup(table.fields)}</details>
    <h4>Columns</h4>
    ${comparisonCountsMarkup(comparisonCounts(table.columns))}
    ${table.columns.length ? comparisonSideTable(table.columns.map(({ reference, comparison, status }, index) => `<tr>
      <td>${field(reference)}</td><td>${field(comparison)}</td><td>${comparisonStatusMarkup(status)}</td>
      <td><button type="button" class="button button-outline" data-comparison-column="${index}" aria-label="${esc(`Compare ${reference?.name ?? comparison.name}`)}">Details</button></td>
    </tr>`).join(""), ["Reference column", "Comparison column", "Status", "Properties"]) : '<p class="comparison-note">No columns in this table.</p>'}`;
}

function comparisonLineageKey(container, layer, table, column = null) {
  return JSON.stringify([container, layer, table, column]);
}

function comparisonLineageGraph({ snapshot }) {
  const labels = { ...defaultLayerLabels, ...snapshot.layer_names };
  const containers = [...snapshot.domains, ...(snapshot.data_products ?? []), ...(snapshot.use_cases ?? [])];
  const domainNames = new Map(snapshot.domains.map(domain => [domain.id, domain.name]));
  const products = new Map((snapshot.data_products ?? []).map(product => [product.id, product]));
  const nodes = new Map();
  const upstream = new Map();
  const downstream = new Map();
  const add = (index, key, edge) => {
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(edge);
  };
  for (const container of containers) {
    const domainIds = container.domain_ids ?? container.product_ids?.flatMap(id => products.get(id)?.domain_ids ?? []) ?? [container.id];
    const domains = [...new Set(domainIds.map(id => domainNames.get(id)).filter(Boolean))];
    for (const [layer, model] of Object.entries(container.layers ?? {})) {
      for (const table of model.tables) {
        const tableKey = comparisonLineageKey(container.id, layer, table.id);
        const base = { domain: container.name, domains, layer: labels[layer] ?? layer, table, tableKey };
        nodes.set(tableKey, { ...base, key: tableKey });
        for (const column of table.columns) {
          const key = comparisonLineageKey(container.id, layer, table.id, column.id);
          nodes.set(key, { ...base, column, key });
        }
      }
    }
  }
  const referenceKey = ref => comparisonLineageKey(ref.domain_id, ref.layer, ref.table_id, ref.column_id);
  const tableReferenceKey = ref => comparisonLineageKey(ref.domain_id, ref.layer, ref.table_id);
  for (const target of nodes.values()) {
    if (!target.column) continue;
    const refs = target.column.source_columns ?? [];
    const referencedTables = new Set(refs.map(tableReferenceKey));
    const tableRefs = (target.column.source_tables ?? []).filter(ref => !referencedTables.has(tableReferenceKey(ref)));
    const seen = new Set();
    for (const ref of [...refs, ...tableRefs]) {
      const key = referenceKey(ref);
      if (seen.has(key)) continue;
      seen.add(key);
      const source = nodes.get(key) ?? { key, unresolved: true, domain: containers.find(item => item.id === ref.domain_id)?.name ?? ref.domain_id,
        layer: labels[ref.layer] ?? ref.layer, table: { name: ref.table_id }, column: ref.column_id ? { name: ref.column_id } : null };
      const edge = { source, target, tableOnly: !ref.column_id };
      add(upstream, target.key, edge);
      add(downstream, source.key, edge);
    }
  }
  return { nodes, upstream, downstream };
}

function traceComparisonLineage(graph, root, direction) {
  if (!root) return [];
  const upstream = direction === "upstream";
  const queue = [{ node: root, depth: 0 }];
  const visited = new Set([root.key]);
  const edges = new Map();
  for (let index = 0; index < queue.length; index++) {
    const { node, depth } = queue[index];
    const next = upstream ? graph.upstream.get(node.key) ?? [] : [
      ...(graph.downstream.get(node.key) ?? []), ...(graph.downstream.get(node.tableKey) ?? [])
    ];
    for (const edge of next) {
      if (!edges.has(edge)) edges.set(edge, { ...edge, depth: depth + 1 });
      const neighbor = upstream ? edge.source : edge.target;
      if (edge.tableOnly || neighbor.unresolved || visited.has(neighbor.key)) continue;
      visited.add(neighbor.key);
      queue.push({ node: neighbor, depth: depth + 1 });
    }
  }
  return [...edges.values()];
}

function comparisonLineageIdentities(results) {
  const candidates = [new Map(), new Map()];
  const add = (left, right) => {
    for (const [index, key, other] of [[0, left, right], [1, right, left]]) {
      if (!candidates[index].has(key)) candidates[index].set(key, new Set());
      candidates[index].get(key).add(other);
    }
  };
  const keyFor = (table, column) => comparisonLineageKey(table.containerId, table.layerId, table.tableId, column?.id);
  for (const scope of results.scopes) {
    for (const table of scope.tables) {
      if (!table.reference || !table.comparison) continue;
      add(keyFor(table.reference), keyFor(table.comparison));
      for (const column of table.columns) {
        if (column.reference && column.comparison) add(keyFor(table.reference, column.reference), keyFor(table.comparison, column.comparison));
      }
    }
  }
  const identities = [new Map(), new Map()];
  for (const [left, counterparts] of candidates[0]) {
    if (counterparts.size !== 1) continue;
    const [right] = counterparts;
    if (candidates[1].get(right)?.size !== 1) continue;
    const id = identities[0].size;
    identities[0].set(left, id);
    identities[1].set(right, id);
  }
  return identities;
}

function comparisonLineageNodeMarkup(node) {
  const source = node.table.source_system;
  return `<div class="comparison-lineage-node">
    <small>${esc([node.domain, node.layer].filter(Boolean).join(" / "))}</small>
    <strong>${esc([node.table.name, node.column?.name].filter(Boolean).join("."))}</strong>
    ${node.column?.type ? `<span>${esc(node.column.type)}</span>` : ""}
    ${node.domains?.length && !node.domains.includes(node.domain) ? `<small>Domains · ${esc(node.domains.join(", "))}</small>` : ""}
    ${source ? `<small>Source system · ${esc(source)}</small>` : ""}
    ${node.unresolved ? '<small>Reference unavailable</small>' : ""}
    ${node.column?.transformation_applied || node.column?.transformation_sql ? `<details><summary>Transformation</summary>
      ${node.column.transformation_applied ? `<p>${esc(node.column.transformation_applied)}</p>` : ""}
      ${node.column.transformation_sql ? `<pre>${esc(node.column.transformation_sql)}</pre>` : ""}</details>` : ""}
  </div>`;
}

function comparisonLineageEdgeMarkup(edge) {
  return edge ? `<div class="comparison-lineage-edge">
    ${comparisonLineageNodeMarkup(edge.source)}
    <span class="comparison-lineage-arrow" aria-label="flows to">${edge.tableOnly ? "⇢" : "→"}</span>
    ${comparisonLineageNodeMarkup(edge.target)}
    ${edge.tableOnly ? '<small class="comparison-lineage-edge-note">Table-level reference</small>' : ""}
  </div>` : '<span class="comparison-note">—</span>';
}

function comparisonLineageRoutes(graphs, roots, identities, direction) {
  const pairs = new Map();
  graphs.forEach((graph, index) => {
    const identify = node => node.key === roots[index]?.key && roots.every(Boolean)
      ? "selected"
      : identities[index].get(node.key) ?? [index, node.key];
    for (const edge of traceComparisonLineage(graph, roots[index], direction)) {
      const key = JSON.stringify([identify(edge.source), identify(edge.target), edge.tableOnly]);
      if (!pairs.has(key)) pairs.set(key, []);
      pairs.get(key)[index] = edge;
    }
  });
  const describe = node => [node.table.name, node.table.source_system ?? "",
    node.column?.name, node.column?.type, node.column?.transformation_applied ?? "", node.column?.transformation_sql ?? ""];
  return [...pairs.values()].map(([left, right]) => ({
    left, right, depth: Math.min(left?.depth ?? Infinity, right?.depth ?? Infinity),
    status: comparisonState(left, right, !!left && !!right &&
      JSON.stringify([describe(left.source), describe(left.target)]) !== JSON.stringify([describe(right.source), describe(right.target)]))
  })).sort((a, b) => a.depth - b.depth || (a.left ?? a.right).source.domain.localeCompare((b.left ?? b.right).source.domain));
}

function comparisonLineageMarkup(current, table, column, versionNames) {
  current.lineageGraphs ??= current.inventories.map(comparisonLineageGraph);
  current.lineageIdentities ??= comparisonLineageIdentities(current.results);
  const roots = ["reference", "comparison"].map((side, index) => {
    const parent = table[side], field = column[side];
    return parent && field ? current.lineageGraphs[index].nodes.get(comparisonLineageKey(parent.containerId, parent.layerId, parent.tableId, field.id)) : null;
  });
  const header = `<div class="comparison-lineage-pair">${versionNames.map(name => `<strong>${esc(name)}</strong>`).join("")}</div>`;
  const domains = new Set();
  const systems = new Set();
  const directions = ["upstream", "downstream"].map(direction => {
    const rows = comparisonLineageRoutes(current.lineageGraphs, roots, current.lineageIdentities, direction);
    const hops = new Map();
    for (const { left, right, status, depth } of rows) {
      if (!hops.has(depth)) hops.set(depth, []);
      const endpoints = [left, right].filter(Boolean).flatMap(edge => [edge.source, edge.target]).map(node => {
        const names = node.domains?.length ? node.domains : [node.domain];
        names.filter(Boolean).forEach(name => domains.add(name));
        if (node.table.source_system) systems.add(node.table.source_system);
        return [names, node.table.source_system ?? ""];
      });
      hops.get(depth).push(`<div class="comparison-lineage-route" data-lineage-endpoints="${esc(JSON.stringify(endpoints))}">
        ${comparisonStatusMarkup(status)}
        <div class="comparison-lineage-pair">${comparisonLineageEdgeMarkup(left)}${comparisonLineageEdgeMarkup(right)}</div>
      </div>`);
    }
    return `<section class="comparison-lineage-direction"><h4>${direction === "upstream" ? "Upstream sources" : "Downstream consumers"}</h4>
      ${[...hops].map(([hop, entries]) => `<div class="comparison-lineage-hop">
        <h5>${hop === 1 ? "Direct connections" : `Hop ${hop}`}</h5>${entries.join("")}
      </div>`).join("") || '<p class="comparison-note">No recorded connections in either version.</p>'}</section>`;
  });
  const filter = (values, id, label, empty) => values.size ? `<label>${label}
    <select class="field-select" id="${id}" data-lineage-filter><option value="">${empty}</option>
      ${[...values].sort((a, b) => a.localeCompare(b)).map(value => `<option>${esc(value)}</option>`).join("")}
    </select></label>` : "";
  return `<button type="button" class="button button-outline" data-comparison-step="column">← Column details</button>
    <h3 tabindex="-1">Compare lineage</h3>
    <p class="comparison-note">Follow recorded flows from source to consumer. Connections are aligned by the matched domains, layers, tables, and columns. Dashed arrows indicate table-level references.</p>
    <div class="comparison-lineage-filters">
      ${filter(domains, "comparison-lineage-domain", "Domain", "All domains")}
      ${filter(systems, "comparison-lineage-source", "Source system", "All source systems")}
    </div>
    ${header}
    <div class="comparison-lineage-pair comparison-lineage-focus">${roots.map(root => root ? comparisonLineageNodeMarkup(root) : '<span class="comparison-note">Column absent in this version</span>').join("")}</div>
    ${directions.join("")}<p class="comparison-note" data-lineage-empty hidden>No connections match these filters.</p>`;
}

function initializeVersionComparison() {
  const dialog = $("#version-comparison");
  const trigger = $("#show-compare");
  const selectors = [$("#compare-left-version"), $("#compare-right-version")];
  const status = $("#comparison-status");
  const content = $("#comparison-content");
  const drafts = new Map();
  let request;
  let current;

  function renderStep(step, focus = false) {
    current.step = step;
    const [reference, comparison] = current.inventories;
    const table = (kind, editable) => comparisonMatchesTable(reference[kind], comparison[kind], current.matches[kind], kind, editable);
    if (["results", "scope", "table", "column", "lineage"].includes(step)) {
      current.results ??= buildComparisonResults(current);
      const scope = current.results.scopes[current.scope];
      const selectedTable = scope?.tables[current.table];
      const column = selectedTable?.columns[current.column];
      let markup;
      if (step === "results") markup = comparisonResultsMarkup(current.results, current.scope);
      else if (step === "scope") markup = comparisonScopeMarkup(scope);
      else if (step === "table") markup = comparisonTableMarkup(scope, selectedTable);
      else if (step === "lineage") markup = comparisonLineageMarkup(current, selectedTable, column, selectors.map(selector =>
        state.versions.find(version => version.id === selector.value)?.name ?? selector.selectedOptions[0].textContent
      ));
      else markup = `<button type="button" class="button button-outline" data-comparison-table="${current.table}">← Columns</button>
        <h3 tabindex="-1">${esc(comparisonPairLabel([column.reference, column.comparison]))}</h3>
        <p class="comparison-note">${esc(comparisonPairLabel([selectedTable.reference, selectedTable.comparison]))} · ${column.status}</p>
        <button type="button" class="button button-primary" data-comparison-step="lineage">Compare lineage</button>
        ${comparisonFieldMarkup(column.fields)}`;
      content.innerHTML = `<section class="comparison-section comparison-results">${markup}</section>`;
    } else if (step === "review") {
      content.innerHTML = `<section class="comparison-section">
        <h3 tabindex="-1">Review matches</h3>
        <div class="comparison-section-heading"><h4>Layers</h4><button type="button" class="button button-outline" data-comparison-step="layers">Edit layers</button></div>
        ${table("layers", false)}
        <div class="comparison-section-heading"><h4>Domains</h4><button type="button" class="button button-outline" data-comparison-step="domains">Edit domains</button></div>
        ${table("domains", false)}
        <div class="comparison-navigation">
          <button type="button" class="button button-primary" data-comparison-step="results">Compare matched versions</button>
        </div>
      </section>`;
    } else {
      const layers = step === "layers";
      content.innerHTML = `<section class="comparison-section">
        <h3 tabindex="-1">Match ${step}</h3>
        <p class="comparison-note">Unique exact name matches are preselected regardless of case. Change any match or choose “No equivalent”.</p>
        ${table(step, true)}
        <div class="comparison-navigation">
          ${layers ? "" : '<button type="button" class="button button-outline" data-comparison-step="layers">Back to layers</button>'}
          <button type="button" class="button button-primary" data-comparison-step="${layers ? "domains" : "review"}">${layers ? "Continue to domains" : "Review matches"}</button>
        </div>
      </section>`;
    }
    if (focus) $("h3", content).focus();
  }

  async function loadComparison() {
    request?.abort();
    current = null;
    content.replaceChildren();
    const ids = selectors.map(selector => selector.value);
    if (!ids.every(Boolean) || ids[0] === ids[1]) {
      status.textContent = "Choose two different saved versions.";
      return;
    }
    const key = JSON.stringify(ids);
    if (drafts.has(key)) {
      current = drafts.get(key);
      status.textContent = "";
      renderStep(current.step);
      return;
    }
    const controller = new AbortController();
    request = controller;
    status.textContent = "Loading saved versions…";
    try {
      const inventories = await Promise.all(ids.map(async id => {
        const response = await fetch(`/api/versions/${encodeURIComponent(id)}`, { signal: controller.signal });
        if (!response.ok) throw new Error("Could not load the saved version.");
        return comparisonInventory(await response.json());
      }));
      if (controller.signal.aborted) return;
      const [reference, comparison] = inventories;
      current = {
        inventories,
        matches: {
          layers: defaultComparisonMatches(reference.layers, comparison.layers),
          domains: defaultComparisonMatches(reference.domains, comparison.domains)
        }
      };
      drafts.set(key, current);
      status.textContent = "";
      renderStep("layers");
    } catch (error) {
      if (!controller.signal.aborted) status.textContent = error.message;
    }
  }

  trigger.addEventListener("click", async () => {
    dialog.showModal();
    content.replaceChildren();
    status.textContent = "Loading versions…";
    for (const selector of selectors) {
      selector.replaceChildren();
      selector.disabled = true;
    }
    try {
      await loadVersions();
      if (!dialog.open) return;
      const options = state.versions.map(version => `<option value="${esc(version.id)}">${esc(version.name)} · ${esc(new Date(version.created_at).toLocaleDateString())}</option>`).join("");
      for (const selector of selectors) {
        selector.innerHTML = '<option value="">Choose a saved version</option>' + options;
        selector.disabled = state.versions.length < 2;
      }
      if (state.versions.length < 2) {
        status.textContent = "Create at least two saved versions to compare.";
        return;
      }
      selectors[0].value = state.versions[1].id;
      selectors[1].value = state.versions[0].id;
      loadComparison();
    } catch (error) {
      status.textContent = error.message;
    }
  });
  selectors.forEach(selector => selector.addEventListener("change", loadComparison));
  content.addEventListener("click", event => {
    if (!current) return;
    const button = event.target.closest("button");
    if (!button) return;
    const { comparisonStep, comparisonScope, comparisonTable, comparisonColumn } = button.dataset;
    if (comparisonStep) {
      renderStep(comparisonStep, true);
    } else if (comparisonScope !== undefined) {
      current.scope = Number(comparisonScope);
      renderStep("scope", true);
    } else if (comparisonTable !== undefined) {
      current.table = Number(comparisonTable);
      renderStep("table", true);
    } else if (comparisonColumn !== undefined) {
      current.column = Number(comparisonColumn);
      renderStep("column", true);
    }
  });
  content.addEventListener("change", event => {
    const selector = event.target;
    if (!current) return;
    if (selector.matches("[data-lineage-filter]")) {
      const domain = $("#comparison-lineage-domain", content)?.value;
      const source = $("#comparison-lineage-source", content)?.value;
      const routes = [...content.querySelectorAll("[data-lineage-endpoints]")];
      for (const route of routes) {
        route.hidden = !JSON.parse(route.dataset.lineageEndpoints).some(([domains, system]) =>
          (!domain || domains.includes(domain)) && (!source || system === source));
      }
      for (const hop of content.querySelectorAll(".comparison-lineage-hop")) {
        hop.hidden = !hop.querySelector("[data-lineage-endpoints]:not([hidden])");
      }
      $("[data-lineage-empty]", content).hidden = routes.some(route => !route.hidden);
      return;
    }
    if (!selector.matches("[data-match-reference]")) return;
    const id = selector.dataset.matchReference;
    const matches = current.matches[current.step];
    if (selector.value) matches.set(id, selector.value);
    else matches.delete(id);
    current.results = null;
    current.lineageIdentities = null;
    current.scope = null;
    renderStep(current.step);
    $(`[data-match-reference="${CSS.escape(id)}"]`, content)?.focus({ preventScroll: true });
  });
  $(".modal-close", dialog).addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => request?.abort());
}

initializeVersionComparison();
