const comparisonKey = (container, layer, table) => JSON.stringify([container, layer, table]);
const comparisonName = value => (value ?? "").trim().toLowerCase().replace(/[\s_-]+/g, " ");
const comparisonLayerKind = layer => ["gold", "use_case"].includes(layer) ? layer : "domain";
const comparisonText = value => (value ?? "").trim();
const comparisonKeys = table => table.columns.filter(column => column.pk).map(column => column.name);
const sortedComparison = values => JSON.stringify([...new Set(values)].sort());

function readComparisonSnapshot(payload) {
  const snapshot = payload?.architecture ?? payload;
  if (!Array.isArray(snapshot?.domains) || (snapshot.data_products != null && !Array.isArray(snapshot.data_products))) {
    throw new Error("This saved version did not return a valid architecture snapshot.");
  }
  return { ...snapshot, data_products: snapshot.data_products ?? [], use_cases: snapshot.use_cases ?? [] };
}

function indexComparisonSnapshot(snapshot) {
  const entries = new Map();
  const labels = { ...defaultLayerLabels, ...snapshot.layer_names };
  const containers = [...snapshot.data_products, ...snapshot.domains, ...(snapshot.use_cases ?? [])];
  for (const container of containers) {
    for (const [layer, model] of Object.entries(container.layers)) {
      for (const table of model.tables) {
        const key = comparisonKey(container.id, layer, table.id);
        entries.set(key, { key, table, layer, layerName: labels[layer] ?? layer, container, model });
      }
    }
  }
  return entries;
}

function suggestComparisonTable(reference, entries) {
  const left = reference.table;
  const fields = new Set(left.columns.map(column => comparisonName(column.name)));
  const keys = sortedComparison(comparisonKeys(left).map(comparisonName));
  let best;
  let bestScore = 0;
  for (const entry of entries.values()) {
    const right = entry.table;
    const sameName = comparisonName(left.name) === comparisonName(right.name);
    const sameId = left.id === right.id;
    const overlap = right.columns.filter(column => fields.has(comparisonName(column.name))).length;
    const similarity = overlap / Math.max(fields.size, right.columns.length, 1);
    if (!sameId && !sameName && (overlap < 2 || similarity < .5)) continue;
    const sameKey = keys !== "[]" && keys === sortedComparison(comparisonKeys(right).map(comparisonName));
    const score = Number(sameId) * 8 + Number(sameName) * 5 + similarity * 3 + Number(sameKey) * 2
      + Number(entry.layer === reference.layer) + Number(comparisonName(entry.container.name) === comparisonName(reference.container.name));
    if (score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }
  return best;
}

function comparisonSourceRefs(entry, column) {
  const columns = column ? [column] : entry.table.columns;
  return columns.flatMap(field => {
    const sourceColumns = field.source_columns ?? [];
    const sourceTables = (field.source_tables ?? []).filter(table => !sourceColumns.some(source =>
      source.domain_id === table.domain_id && source.layer === table.layer && source.table_id === table.table_id
    ));
    return [...sourceColumns, ...sourceTables];
  });
}

function resolveComparisonSources(entries, entry, column) {
  const sources = [];
  let missing = 0;
  for (const ref of comparisonSourceRefs(entry, column)) {
    const source = entries.get(comparisonKey(ref.domain_id, ref.layer, ref.table_id));
    const field = ref.column_id ? source?.table.columns.find(item => item.id === ref.column_id) : null;
    if (!source || (ref.column_id && !field)) {
      missing++;
    } else {
      sources.push({ entry: source, column: field });
    }
  }
  return { sources, missing };
}

function traceComparison(entries, output, field) {
  const trace = [];
  const nodeKey = node => JSON.stringify([node.entry.key, node.column?.id ?? null]);
  const start = { entry: output, column: field };
  const visited = new Set([nodeKey(start)]);
  let frontier = [start];
  let unresolved = 0;
  while (frontier.length) {
    const next = [];
    for (const node of frontier) {
      // A table-only reference does not establish column-level lineage.
      if (field && !node.column) continue;
      const { sources, missing } = resolveComparisonSources(entries, node.entry, node.column);
      unresolved += missing;
      for (const source of sources) {
        const key = nodeKey(source);
        if (visited.has(key)) continue;
        visited.add(key);
        next.push(source);
      }
    }
    if (next.length) trace.push(next);
    frontier = next;
  }
  return { levels: trace, unresolved };
}

function comparisonFieldChanges(leftEntries, rightEntries, left, right, leftField, rightField) {
  if (!leftField || !rightField) return [];
  const sourceNames = (entries, entry, field) => {
    const resolved = resolveComparisonSources(entries, entry, field);
    return {
      signature: sortedComparison(resolved.sources.map(node => JSON.stringify([
        comparisonName(node.entry.table.name), comparisonName(node.column?.name),
      ]))),
      missing: resolved.missing,
    };
  };
  const a = sourceNames(leftEntries, left, leftField);
  const b = sourceNames(rightEntries, right, rightField);
  const changes = [];
  if (comparisonName(leftField.type) !== comparisonName(rightField.type)) changes.push("Type");
  if (["pk", "fk", "cde"].some(key => Boolean(leftField[key]) !== Boolean(rightField[key]))
      || (leftField.nullable !== false) !== (rightField.nullable !== false)) changes.push("Constraints");
  if (comparisonText(leftField.description) !== comparisonText(rightField.description)) changes.push("Description");
  if (comparisonText(leftField.transformation_applied) !== comparisonText(rightField.transformation_applied)
      || comparisonText(leftField.transformation_sql) !== comparisonText(rightField.transformation_sql)) changes.push("Transformation");
  if (a.signature !== b.signature) changes.push("Documented sources");
  if (a.missing || b.missing) changes.push("Unresolved references");
  return changes;
}

function comparisonFieldPairs(leftEntries, rightEntries, left, right) {
  const available = new Set(right.table.columns);
  const pairs = left.table.columns.map(field => {
    const match = [...available].find(candidate => comparisonName(candidate.name) === comparisonName(field.name));
    if (match) available.delete(match);
    return { left: field, right: match, changes: comparisonFieldChanges(leftEntries, rightEntries, left, right, field, match) };
  });
  return [...pairs, ...[...available].map(field => ({ right: field, changes: [] }))];
}

function comparisonConsumers(entries, target) {
  return [...entries.values()].filter(entry => entry.key !== target.key && comparisonSourceRefs(entry).some(ref =>
    comparisonKey(ref.domain_id, ref.layer, ref.table_id) === target.key
  ));
}

const comparisonTableLabel = entry => `${entry.container.name} / ${entry.layerName} / ${entry.table.name}`;

function comparisonTraceMarkup(leftTrace, rightTrace) {
  const { levels: left, unresolved: leftMissing } = leftTrace;
  const { levels: right, unresolved: rightMissing } = rightTrace;
  const signature = nodes => sortedComparison(nodes.map(({ entry, column }) => JSON.stringify([
    comparisonName(entry.table.name), comparisonName(column?.name),
    comparisonText(column?.transformation_applied), comparisonText(column?.transformation_sql),
  ])));
  const stages = Math.max(left.length, right.length);
  const firstDifference = Array.from({ length: stages }, (_, index) => index)
    .find(index => signature(left[index] ?? []) !== signature(right[index] ?? []));
  const renderNodes = nodes => nodes?.length ? nodes.map(({ entry, column }) =>
    `<li><strong>${esc(entry.table.name)}${column ? `.${esc(column.name)}` : ""}</strong><small>${esc(entry.container.name)} / ${esc(entry.layerName)}${column ? "" : " · table reference"}</small>${column?.transformation_applied ? `<small>${esc(column.transformation_applied)}</small>` : ""}${column?.transformation_sql ? `<details><summary>SQL</summary><pre>${esc(column.transformation_sql)}</pre></details>` : ""}</li>`
  ).join("") : "<li>No documented source at this step</li>";
  return `<div class="comparison-trace">${stages ? Array.from({ length: stages }, (_, index) =>
    `<section class="comparison-step${index === firstDifference ? " comparison-divergence" : ""}"><h4>${index + 1} step${index ? "s" : ""} upstream${index === firstDifference ? " · Nearest upstream difference" : ""}</h4><div class="comparison-columns"><ul>${renderNodes(left[index])}</ul><ul>${renderNodes(right[index])}</ul></div></section>`
  ).join("") : '<p class="comparison-note">Neither selection has documented upstream lineage.</p>'}${leftMissing || rightMissing ? `<p class="comparison-note">Unresolved source references · Reference ${leftMissing}, comparison ${rightMissing}.</p>` : ""}</div>`;
}

function comparisonFindings(leftEntries, rightEntries, left, right, pairs, traces) {
  const findings = [];
  const leftKey = comparisonKeys(left.table);
  const rightKey = comparisonKeys(right.table);
  if (!leftKey.length || !rightKey.length || sortedComparison(leftKey.map(comparisonName)) !== sortedComparison(rightKey.map(comparisonName))) {
    findings.push(["Check row grain", `Primary keys · Reference: ${leftKey.join(", ") || "undocumented"}. Comparison: ${rightKey.join(", ") || "undocumented"}.`,
      "Different or undocumented keys can make joins and metric comparisons ambiguous. Verify what one row represents and test key uniqueness."]);
  } else {
    findings.push(["Shared key names", leftKey.join(", "), "Matching key names give reviewers a starting point for reconciliation. Verify key semantics and uniqueness in both products."]);
  }
  const changes = pairs.filter(pair => pair.changes.includes("Transformation"));
  if (changes.length) {
    findings.push(["Different documented logic", changes.map(pair => pair.left.name).join(", "),
      "The same field name may yield different values. Reconcile representative records, including cases where the source data disagrees."]);
  }
  const consumerCounts = [comparisonConsumers(leftEntries, left).length, comparisonConsumers(rightEntries, right).length];
  if (consumerCounts.some(Boolean)) {
    findings.push(["Reuse and change impact", `Direct downstream models · Reference: ${consumerCounts[0]}. Comparison: ${consumerCounts[1]}.`,
      "Reuse can promote consistency and increases the number of known consumers affected by a change. Check ownership and downstream test coverage."]);
  }
  if (traces.some(trace => !trace.levels.length || trace.unresolved)) {
    findings.push(["Lineage coverage", `Documented upstream steps · Reference: ${traces[0].levels.length}. Comparison: ${traces[1].levels.length}.`,
      "Incomplete lineage limits conclusions about auditability and reuse. Confirm the promotion path with the owning team."]);
  } else {
    findings.push(["Promotion depth", `Documented upstream steps · Reference: ${traces[0].levels.length}. Comparison: ${traces[1].levels.length}.`,
      "Extra steps may create reusable checkpoints and more handoffs to operate. Confirm which models are materialized and measure runtime and freshness separately."]);
  }
  return findings.map(([title, evidence, followup]) => `<article class="comparison-finding"><h4>${esc(title)}</h4><p><strong>${esc(evidence)}</strong></p><p>${esc(followup)}</p></article>`).join("");
}

function comparisonFieldEvidence(entries, entry, field) {
  if (!field) return '<p class="comparison-note">No field selected.</p>';
  const source = resolveComparisonSources(entries, entry, field);
  return `<article class="comparison-evidence"><h4>${esc(field.name)}</h4><p>${esc(field.type || "Type undocumented")}${field.pk ? " · Primary key" : ""}${field.fk ? " · Foreign key" : ""}${field.cde ? " · Critical data element" : ""}${field.nullable === false ? " · Required" : " · Nullable"}</p>
    ${field.description ? `<p>${esc(field.description)}</p>` : ""}
    <p><strong>Documented sources</strong> ${source.sources.map(({ entry, column }) => esc(comparisonTableLabel(entry) + (column ? `.${column.name}` : ""))).join(", ") || "None recorded"}</p>
    <p><strong>Transformation</strong> ${esc(field.transformation_applied || "No note recorded")}</p>
    ${field.transformation_sql ? `<pre>${esc(field.transformation_sql)}</pre>` : '<p class="comparison-note">No SQL recorded.</p>'}</article>`;
}

// Compare product boundaries first, then walk their recorded dependency graphs.
function comparisonInventory(snapshot, entries) {
  const grouped = new Map();
  for (const entry of entries.values()) {
    if (entry.layer !== "gold" && entry.layer !== "use_case") continue;
    if (!grouped.has(entry.container.id)) grouped.set(entry.container.id, []);
    grouped.get(entry.container.id).push(entry);
  }
  const products = snapshot.data_products.map(product => ({
    key: JSON.stringify(["product", product.id]), id: product.id, name: product.name,
    kind: "Data product", outputs: grouped.get(product.id) ?? [],
  }));
  const productNames = new Map(snapshot.data_products.map(product => [product.id, product.name]));
  for (const useCase of snapshot.use_cases ?? []) {
    products.push({
      key: JSON.stringify(["use_case", useCase.id]), id: useCase.id, name: useCase.name,
      kind: "Use case", outputs: grouped.get(useCase.id) ?? [],
      consumes: useCase.product_ids.map(id => productNames.get(id) ?? id),
    });
  }
  const reachable = comparisonGraph(entries, products.flatMap(product => product.outputs)).nodes;
  const unlinked = new Map();
  for (const entry of entries.values()) {
    if (reachable.has(entry.key)) continue;
    if (!unlinked.has(entry.container.id)) unlinked.set(entry.container.id, []);
    unlinked.get(entry.container.id).push(entry);
  }
  return [...products, ...snapshot.domains.filter(domain => unlinked.has(domain.id)).map(domain => ({
    key: JSON.stringify(["domain", domain.id]), id: domain.id, name: domain.name,
    kind: "Outside product lineage", outputs: unlinked.get(domain.id),
  }))];
}

function comparisonGraph(entries, outputs) {
  const nodes = new Map();
  const edges = new Map();
  const impact = new Map();
  const unresolved = new Set();
  for (const output of outputs) {
    const queue = [output];
    const visited = new Set();
    for (let index = 0; index < queue.length; index++) {
      const entry = queue[index];
      if (visited.has(entry.key)) continue;
      visited.add(entry.key);
      nodes.set(entry.key, entry);
      if (!impact.has(entry.key)) impact.set(entry.key, []);
      impact.get(entry.key).push(output);
      if (!edges.has(entry.key)) {
        const resolved = resolveComparisonSources(entries, entry);
        const sources = [...new Map(resolved.sources.map(({ entry: source }) => [source.key, source])).values()];
        edges.set(entry.key, sources);
        if (resolved.missing) unresolved.add(entry.key);
      }
      for (const source of edges.get(entry.key)) {
        if (!visited.has(source.key)) queue.push(source);
      }
    }
  }
  return { nodes, edges, impact, unresolved };
}

// Only unique identities and names establish an automatic alignment. A shape
// match can raise a review candidate without asserting that the models agree.
function alignComparisonItems(left, right, identity, name, similar) {
  const available = new Set(right);
  const pending = new Set(left);
  const pairs = [];
  for (const keyFor of [identity, name]) {
    const byKey = items => {
      const groups = new Map();
      for (const item of items) {
        const key = keyFor(item);
        if (!key) continue;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
      }
      return groups;
    };
    const candidates = byKey(available);
    for (const [key, items] of byKey(pending)) {
      const matches = candidates.get(key);
      if (items.length !== 1 || matches?.length !== 1) continue;
      const [a] = items;
      const [b] = matches;
      pairs.push({ left: a, right: b });
      pending.delete(a);
      available.delete(b);
    }
  }
  const claimed = new Set();
  for (const item of pending) {
    const candidates = [...available].filter(other => name(item) === name(other) || similar(item, other));
    candidates.forEach(candidate => claimed.add(candidate));
    pairs.push({ left: item, candidates });
  }
  for (const item of available) if (!claimed.has(item)) pairs.push({ right: item });
  return pairs;
}

function outputShapeMatches(a, b) {
  const columns = new Set(a.table.columns.map(field => comparisonName(field.name)));
  const shared = b.table.columns.filter(field => columns.has(comparisonName(field.name))).length;
  return shared >= 2 && shared / Math.max(columns.size, b.table.columns.length) >= .6;
}

function alignComparisonGroups(left, right, manual) {
  const reserved = [new Set(), new Set()];
  for (const group of manual) {
    group.forEach((items, side) => items.forEach(item => reserved[side].add(item.key)));
  }
  const pairs = alignComparisonItems(
    left.filter(item => !reserved[0].has(item.key)),
    right.filter(item => !reserved[1].has(item.key)),
    item => item.key,
    item => JSON.stringify([item.kind, comparisonName(item.name)]),
    (a, b) => a.kind === b.kind && a.outputs.some(output =>
      b.outputs.some(other => comparisonName(output.table.name) === comparisonName(other.table.name) || outputShapeMatches(output, other)))
  );
  return [
    ...manual.map(group => ({ groups: group, manual: true, review: [] })),
    ...pairs.map(({ left, right, candidates }) => ({
      groups: [left ? [left] : [], right ? [right] : []], review: candidates ?? [],
    })),
  ];
}

function compareProductGraphs(entries, groups, graphCache) {
  const outputs = groups.map(side => side.flatMap(product => product.outputs));
  const graphs = outputs.map((side, index) => {
    const key = JSON.stringify(side.map(entry => entry.key));
    if (!graphCache[index].has(key)) graphCache[index].set(key, comparisonGraph(entries[index], side));
    return graphCache[index].get(key);
  });
  const pairs = alignComparisonItems(
    [...graphs[0].nodes.values()], [...graphs[1].nodes.values()],
    entry => JSON.stringify([comparisonLayerKind(entry.layer), entry.table.id]),
    entry => JSON.stringify([comparisonLayerKind(entry.layer), comparisonName(entry.table.name)]),
    (a, b) => comparisonLayerKind(a.layer) === comparisonLayerKind(b.layer) && outputShapeMatches(a, b)
  );
  const matched = [new Map(), new Map()];
  for (const [index, pair] of pairs.entries()) {
    if (!pair.left || !pair.right) continue;
    matched[0].set(pair.left.key, index);
    matched[1].set(pair.right.key, index);
  }
  const outputKeys = outputs.map(items => new Set(items.map(item => item.key)));
  const edgeId = (side, entry) => matched[side].get(entry.key) ?? `${side}:${entry.key}`;
  for (const pair of pairs) {
    const sides = [pair.left, pair.right];
    pair.output = sides.some((entry, index) => entry && outputKeys[index].has(entry.key));
    pair.affected = sides.map((entry, index) => entry ? graphs[index].impact.get(entry.key) : []);
    pair.upstream = sides.map((entry, index) => entry ? graphs[index].edges.get(entry.key) : []);
    pair.certainty = pair.candidates?.length ? "review" : pair.left && pair.right ? "matched" : pair.left ? "left" : "right";
    if (pair.certainty !== "matched") continue;
    const fields = comparisonFieldPairs(...entries, ...sides);
    const delta = [];
    const names = sortedComparison(sides[0].table.columns.map(field => comparisonName(field.name)));
    const otherNames = sortedComparison(sides[1].table.columns.map(field => comparisonName(field.name)));
    if (names !== otherNames) delta.push("Field coverage");
    if (sortedComparison(comparisonKeys(pair.left.table).map(comparisonName))
        !== sortedComparison(comparisonKeys(pair.right.table).map(comparisonName))) delta.push("Primary keys");
    for (const label of ["Type", "Constraints", "Description", "Transformation", "Documented sources", "Unresolved references"]) {
      if (fields.some(field => field.changes.includes(label))) delta.push(label);
    }
    if (sortedComparison(pair.upstream[0].map(entry => edgeId(0, entry)))
        !== sortedComparison(pair.upstream[1].map(entry => edgeId(1, entry)))) delta.push("Upstream paths");
    const relationshipSignature = entry => {
      const names = new Map(entry.model.tables.map(table => [table.id, table]));
      const endpoint = (tableId, fieldId) => {
        const table = names.get(tableId);
        return [tableId === entry.table.id ? "(this table)" : comparisonName(table?.name),
          comparisonName(table?.columns.find(field => field.id === fieldId)?.name)];
      };
      return sortedComparison(entry.model.relationships.filter(rel => rel.fromTable === entry.table.id || rel.toTable === entry.table.id)
        .map(rel => JSON.stringify([endpoint(rel.fromTable, rel.fromColumn), endpoint(rel.toTable, rel.toColumn), rel.cardinality])));
    };
    if (relationshipSignature(pair.left) !== relationshipSignature(pair.right)) delta.push("Relationships");
    if (comparisonName(pair.left.table.name) !== comparisonName(pair.right.table.name)) delta.push("Table name");
    if (comparisonName(pair.left.layerName) !== comparisonName(pair.right.layerName)) delta.push("Layer label");
    const broken = graphs.some((graph, index) => graph.unresolved.has(sides[index].key));
    const noContractKey = pair.output && sides.some(entry => !comparisonKeys(entry.table).length);
    const noRecordedSources = pair.output && sides.some((entry, index) => entry.layer === "gold" && !pair.upstream[index].length);
    pair.delta = delta;
    pair.certainty = broken || ((noContractKey || noRecordedSources) && !delta.length) ? "review" : delta.length ? "changed" : "common";
    pair.note = [
      broken ? "Some source references could not be resolved." : "",
      noContractKey ? "A primary key is missing from at least one output." : "",
      noRecordedSources ? "At least one published output has no recorded sources." : "",
    ].filter(Boolean).join(" ");
  }
  return { pairs, graphs, outputs };
}

const comparisonBuckets = {
  changed: "Changed", common: "Common", left: "Reference only", right: "Comparison only", review: "Needs review",
};

function comparisonBucketCounts(pairs) {
  return Object.keys(comparisonBuckets).map(key => [key, pairs.filter(pair => pair.certainty === key).length]);
}

function comparisonGroupTitle(group) {
  return group.groups.map(side => side.map(item => item.name).join(" + ") || "—").join(" ↔ ");
}

function initializeVersionComparison() {
  const dialog = $("#version-comparison");
  const trigger = $("#show-compare");
  const versionSelectors = [$("#compare-left-version"), $("#compare-right-version")];
  const tableSelectors = [$("#compare-left-table"), $("#compare-right-table")];
  const status = $("#comparison-status");
  const content = $("#comparison-content");
  let snapshots = [];
  let request;
  let confirmed = false;
  const cache = new Map();

  const tablePicker = $("#comparison-table-picker");
  let returnGroup = null;

  let inventories = [];
  let manualGroups = [];
  let manualOutputs = new Map();

  function alignmentPicker(items, attribute, label) {
    return `<fieldset class="comparison-choices"><legend>${label}</legend>${items.length ? items.map(item =>
      `<label><input type="checkbox" ${attribute} value="${esc(item.key)}"> ${esc(item.name)}</label>`
    ).join("") : '<p class="comparison-note">No available items.</p>'}</fieldset>`;
  }

  function comparisonRowEvidence(pair, index) {
    const label = entry => entry ? comparisonTableLabel(entry) : "—";
    const sides = [pair.left, pair.right];
    const evidence = sides.map((entry, side) => {
      if (!entry) return '<div class="comparison-note">No aligned table</div>';
      const upstream = pair.upstream[side];
      const affected = pair.affected[side];
      return `<div><strong>${esc(label(entry))}</strong>
        <p>Primary key · ${esc(comparisonKeys(entry.table).join(", ") || "Undocumented")} · ${entry.table.columns.length} fields</p>
        <p>Direct sources · ${esc(upstream.map(label).join(", ") || "None recorded")}</p>
        <p>Affected outputs · ${esc(affected.map(label).join(", ") || "None recorded")}</p>
        <details><summary>Field inventory</summary><ul>${entry.table.columns.map(field => `<li>${esc(field.name)}${field.type ? ` · ${esc(field.type)}` : ""}</li>`).join("")}</ul></details>
      </div>`;
    });
    return `<details class="comparison-model" data-comparison-model="${index}"><summary><span>${esc(sides.map(entry => entry?.table.name ?? "—").join(" ↔ "))}</span><small>${esc(pair.delta?.join(" · ") || pair.note || comparisonBuckets[pair.certainty])}</small></summary>
      <div class="comparison-model-body"><div class="comparison-columns">${evidence.join("")}</div>
      ${pair.note && pair.delta?.length ? `<p class="comparison-note">${esc(pair.note)}</p>` : ""}
      ${pair.candidates?.length ? `<p class="comparison-note">Possible matches · ${esc(pair.candidates.map(label).join(", "))}</p>` : ""}
      <button type="button" class="mini-button" data-model-detail="${index}">${pair.left && pair.right ? "Compare fields and SQL" : "Choose a counterpart"}</button></div></details>`;
  }

  function outputAlignmentMarkup(model, key) {
    const manual = manualOutputs.get(key) ?? [];
    const used = [new Set(), new Set()];
    for (const group of manual) group.forEach((side, index) => side.forEach(entry => used[index].add(entry.key)));
    const descriptions = manual.map((group, index) => `<details class="comparison-model" open>
      <summary><span>${esc(group.map(side => side.map(entry => entry.table.name).join(" + ")).join(" ↔ "))}</span><small>Manually grouped outputs</small></summary>
      <div class="comparison-model-body"><div class="comparison-columns">${group.map(side => `<ul>${side.map(entry =>
        `<li>${esc(comparisonTableLabel(entry))} · ${entry.table.columns.length} fields · Key ${esc(comparisonKeys(entry.table).join(", ") || "undocumented")}</li>`
      ).join("")}</ul>`).join("")}</div><button type="button" class="mini-button" data-remove-output-group="${index}">Clear output grouping</button></div></details>`).join("");
    const candidates = model.outputs.map((side, index) => side.filter(entry => !used[index].has(entry.key))
      .map(entry => ({ key: entry.key, name: comparisonTableLabel(entry) })));
    const editor = candidates.every(side => side.length) ? `<details class="comparison-align"><summary>Align outputs that were split or combined</summary>
      <p class="comparison-note">Select one or more outputs on each side. Grouped outputs retain their individual field and lineage records.</p>
      <div class="comparison-columns">${alignmentPicker(candidates[0], "data-left-output", "Reference outputs")}${alignmentPicker(candidates[1], "data-right-output", "Comparison outputs")}</div>
      <button type="button" class="button button-outline" data-align-outputs>Group selected outputs</button><span class="comparison-note" data-alignment-feedback role="status"></span></details>` : "";
    return descriptions + editor;
  }

  function renderBriefing(openKey = null) {
    if (snapshots.length !== 2) return;
    tablePicker.hidden = true;
    const groups = alignComparisonGroups(...inventories, manualGroups);
    const graphCache = [new Map(), new Map()];
    const models = groups.map(group => compareProductGraphs(snapshots, group.groups, graphCache));
    const changed = new Map();
    const groupKeys = groups.map(group => JSON.stringify(group.groups.map(side => side.map(item => item.key))));
    for (const [index, model] of models.entries()) {
      if (!groups[index].groups.every(side => side.length)) continue;
      for (const [rowIndex, pair] of model.pairs.entries()) {
        if (!pair.delta?.length || !pair.left || !pair.right) continue;
        const key = JSON.stringify([pair.left.key, pair.right.key]);
        if (!changed.has(key)) changed.set(key, { pair, index, rowIndex, affected: [new Set(), new Set()] });
        const item = changed.get(key);
        pair.affected.forEach((side, i) => side.forEach(output => item.affected[i].add(output.key)));
      }
    }
    const topChanges = [...changed.values()].sort((a, b) =>
      b.affected[0].size + b.affected[1].size - a.affected[0].size - a.affected[1].size);
    const aligned = groups.filter(group => group.groups.every(side => side.length)).length;
    const review = groups.filter(group => group.review.length).length;
    const unmatched = groups.length - aligned - review;
    const tradeoffs = [];
    const pathChange = topChanges.find(({ pair }) => pair.delta.includes("Upstream paths"));
    if (pathChange) {
      tradeoffs.push({
        index: pathChange.index, title: "Different upstream dependencies",
        evidence: `${pathChange.pair.left.table.name} reaches ${pathChange.affected[0].size} reference and ${pathChange.affected[1].size} comparison outputs.`,
        question: "Check whether the extra or alternate source provides needed coverage or adds another dependency to operate.",
      });
    }
    const reuse = models.map((model, index) => ({
      index,
      counts: model.graphs.map((graph, side) => {
        const roots = new Set(model.outputs[side].map(entry => entry.key));
        return [...graph.impact].filter(([key, outputs]) => !roots.has(key) && outputs.length > 1).length;
      }),
    })).find(({ index, counts }) => groups[index].groups.every(side => side.length) && counts[0] !== counts[1]);
    if (reuse) {
      tradeoffs.push({
        index: reuse.index, title: "Different patterns of upstream reuse",
        evidence: `${reuse.counts[0]} reference and ${reuse.counts[1]} comparison upstream models feed multiple outputs in this group.`,
        question: "Shared models can improve consistency and widen change impact. Check ownership and downstream tests before choosing a pattern.",
      });
    }
    const contractChange = topChanges.find(({ pair }) => pair.output && pair.delta.some(label => ["Primary keys", "Field coverage", "Transformation"].includes(label)));
    if (contractChange) {
      tradeoffs.push({
        index: contractChange.index, title: "Published contract needs reconciliation",
        evidence: `${contractChange.pair.left.table.name} differs in ${contractChange.pair.delta.join(", ").toLowerCase()}.`,
        question: "Verify what one row represents and reconcile representative records before treating the outputs as interchangeable.",
      });
    }
    const bothSides = inventories.every(side => side.length);
    status.textContent = "Read-only comparison of the two saved versions.";
    content.innerHTML = `<div class="comparison-summary"><span>${aligned} aligned groups</span><span>${unmatched} one-sided groups</span><span>${review} groups need alignment review</span><span>${changed.size} changed aligned models</span></div>
      <section class="comparison-section"><h3>Version briefing</h3>
      <p class="comparison-note">Ranked by the number of distinct selected outputs each documented change reaches. Matching names and keys give reviewers a starting point. Validate business definitions and operational impact with the owning team.</p>
      ${topChanges.length ? `<div class="comparison-briefing-list">${topChanges.slice(0, 6).map(({ pair, index, rowIndex, affected }) =>
        `<button type="button" class="comparison-briefing-finding" data-open-comparison-group="${index}" data-open-comparison-model="${rowIndex}"><strong>${esc(pair.left.table.name)}${pair.left.table.name === pair.right.table.name ? "" : ` ↔ ${esc(pair.right.table.name)}`}</strong>
        <span>${esc(pair.delta.join(" · "))}</span><small>Reached outputs · Reference ${affected[0].size} · Comparison ${affected[1].size}</small></button>`
      ).join("")}</div>` : '<p class="comparison-note">No deltas found among aligned models. Review one-sided and uncertain groups below for scope and alignment differences.</p>'}
      ${tradeoffs.length ? `<h4>Trade-offs to review</h4><div class="comparison-briefing-list">${tradeoffs.map(item =>
        `<button type="button" class="comparison-briefing-finding" data-open-comparison-group="${item.index}"><strong>${esc(item.title)}</strong><span>${esc(item.evidence)}</span><small>${esc(item.question)}</small></button>`
      ).join("")}</div>` : ""}
      ${unmatched || review ? `<button type="button" class="mini-button" data-open-comparison-group="${groups.findIndex(group => !group.groups.every(side => side.length))}">Review unmatched or uncertain products</button>` : ""}</section>
      <section class="comparison-section"><h3>Products and model groups</h3>
      <p class="comparison-note">Expand a group to compare its full documented dependency graph. Common models are collapsed. Domain models outside published product lineage are listed separately.</p>
      ${bothSides ? `<details class="comparison-align"><summary>Align products or model groups manually</summary>
        <p class="comparison-note">Group one or more items on each side when teams split or combined the same business concept. Manual alignments apply to this comparison session.</p>
        <div class="comparison-columns">${alignmentPicker(inventories[0], "data-left-product", "Reference")}${alignmentPicker(inventories[1], "data-right-product", "Comparison")}</div>
        <button type="button" class="button button-outline" data-align-products>Compare selected groups</button><span class="comparison-note" data-product-feedback role="status"></span>
        ${manualGroups.length ? '<button type="button" class="button button-outline" data-reset-alignment>Reset manual product alignment</button>' : ""}</details>` : ""}
      <div class="comparison-groups">${groups.map((group, index) => {
        const model = models[index];
        const counts = comparisonBucketCounts(model.pairs);
        const kind = group.groups.flat()[0]?.kind;
        return `<details class="comparison-group" data-comparison-group="${index}" ${groupKeys[index] === openKey ? "open" : ""}>
          <summary><span><strong>${esc(comparisonGroupTitle(group))}</strong><small>${esc(kind)} · ${group.manual ? "Manual alignment" : group.review.length ? "Alignment needs review" : group.groups.every(side => side.length) ? "Aligned by identity or name" : "One-sided"} · ${model.outputs[0].length} ↔ ${model.outputs[1].length} tables</small></span>
          <span class="comparison-group-counts">${counts.filter(([, count]) => count).map(([bucket, count]) => `<span>${count} ${comparisonBuckets[bucket].toLowerCase()}</span>`).join("")}</span></summary>
          <div class="comparison-group-content"></div></details>`;
      }).join("") || '<p class="comparison-note">These snapshots have no products or modeled tables to compare.</p>'}</div></section>`;

    function hydrate(groupElement) {
      const body = $(".comparison-group-content", groupElement);
      if (body.childElementCount) return;
      const index = Number(groupElement.dataset.comparisonGroup);
      const group = groups[index];
      const model = models[index];
      const key = groupKeys[index];
      const sections = Object.entries(comparisonBuckets);
      const category = (bucket, title, rows) => rows.length ? `<details class="comparison-bucket" ${bucket === "changed" || bucket === "review" ? "open" : ""}><summary>${title} · ${rows.length}</summary>${rows.map(({ pair, index }) => comparisonRowEvidence(pair, index)).join("")}</details>` : "";
      const rows = model.pairs.map((pair, index) => ({ pair, index }));
      const segment = (published, title) => {
        const items = rows.filter(({ pair }) => pair.output === published);
        return items.length ? `<h4>${title}</h4>${sections.map(([bucket, label]) => category(bucket, label, items.filter(({ pair }) => pair.certainty === bucket))).join("")}` : "";
      };
      const consumption = group.groups.map(side => side.flatMap(item => item.consumes ?? []));
      const consumptionMarkup = group.groups.flat().some(item => item.kind === "Use case")
        ? `<p class="comparison-note"><strong>Gold products consumed${sortedComparison(consumption[0]) !== sortedComparison(consumption[1]) ? " · Changed" : ""}</strong> · Reference: ${esc(consumption[0].join(", ") || "—")} · Comparison: ${esc(consumption[1].join(", ") || "—")}</p>`
        : "";
      body.innerHTML = `${group.review.length ? `<p class="comparison-note">Possible comparison groups · ${esc(group.review.map(item => item.name).join(", "))}. Use manual alignment to compare them.</p>` : ""}
        ${consumptionMarkup}${outputAlignmentMarkup(model, key)}${segment(true, "Published or selected outputs")}${segment(false, "Upstream model overlay")}
        ${rows.length ? "" : '<p class="comparison-note">This product has no modeled outputs.</p>'}
        <p class="comparison-note">Common means the compared metadata agrees. It does not establish that values, run costs, or business definitions are equivalent.</p>`;
      body.addEventListener("click", event => {
        const drill = event.target.closest("[data-model-detail]");
        if (drill) {
          const pair = model.pairs[Number(drill.dataset.modelDetail)];
          openTableDrill(pair, key);
          return;
        }
        const remove = event.target.closest("[data-remove-output-group]");
        if (remove) {
          manualOutputs.set(key, manualOutputs.get(key).filter((_, i) => i !== Number(remove.dataset.removeOutputGroup)));
          renderBriefing(key);
          return;
        }
        if (!event.target.closest("[data-align-outputs]")) return;
        const selection = ["left", "right"].map((side, i) => [...body.querySelectorAll(`[data-${side}-output]:checked`)]
          .map(input => snapshots[i].get(input.value)));
        if (!selection.every(side => side.length)) {
          $("[data-alignment-feedback]", body).textContent = "Select at least one output on each side.";
          return;
        }
        manualOutputs.set(key, [...(manualOutputs.get(key) ?? []), selection]);
        renderBriefing(key);
      });
    }
    content.querySelectorAll(".comparison-group").forEach(group => {
      group.addEventListener("toggle", () => { if (group.open) hydrate(group); });
      if (group.open) hydrate(group);
    });
    content.querySelectorAll("[data-open-comparison-group]").forEach(button => button.addEventListener("click", () => {
      const group = $(`[data-comparison-group="${button.dataset.openComparisonGroup}"]`, content);
      group.open = true;
      hydrate(group);
      const model = button.dataset.openComparisonModel === undefined ? null
        : $(`[data-comparison-model="${button.dataset.openComparisonModel}"]`, group);
      if (model) {
        model.closest(".comparison-bucket").open = true;
        model.open = true;
      }
      $("summary", model ?? group).focus();
    }));
    $("[data-align-products]", content)?.addEventListener("click", () => {
      const selection = ["left", "right"].map((side, i) => [...content.querySelectorAll(`[data-${side}-product]:checked`)]
        .map(input => inventories[i].find(item => item.key === input.value)));
      if (!selection.every(side => side.length)) {
        $("[data-product-feedback]", content).textContent = "Select at least one group on each side.";
        return;
      }
      const reserved = selection.map(side => new Set(side.map(item => item.key)));
      manualGroups = manualGroups.map(group => group.map((side, index) => side.filter(item => !reserved[index].has(item.key))))
        .filter(group => group.every(side => side.length));
      manualGroups.push(selection);
      renderBriefing(JSON.stringify(selection.map(side => side.map(item => item.key))));
    });
    $("[data-reset-alignment]", content)?.addEventListener("click", () => {
      manualGroups = [];
      manualOutputs = new Map();
      renderBriefing();
    });
  }

  function openTableDrill(pair, groupKey) {
    returnGroup = groupKey;
    tablePicker.hidden = false;
    const suggested = !pair.right && pair.left ? suggestComparisonTable(pair.left, snapshots[1]) : null;
    populateTables(tableSelectors[0], snapshots[0], pair.left, null);
    populateTables(tableSelectors[1], snapshots[1], pair.right ?? suggested, suggested);
    confirmed = Boolean(pair.left && pair.right);
    renderComparison();
    if (!pair.left) tableSelectors[0].focus();
    else if (!pair.right) tableSelectors[1].focus();
    else $("#compare-field-pair")?.focus();
  }

  function renderComparison() {
    const [left, right] = snapshots.map((entries, index) => entries.get(tableSelectors[index].value));
    if (!left || !right) {
      content.replaceChildren();
      status.textContent = "Choose a table from each version.";
      return;
    }
    status.textContent = confirmed ? "Table pair selected for comparison."
      : "Suggested alignment uses table names, shared fields, and keys. Review the suggestion or choose a different table.";
    const [leftEntries, rightEntries] = snapshots;
    const pairs = comparisonFieldPairs(leftEntries, rightEntries, left, right);
    const traces = [traceComparison(leftEntries, left), traceComparison(rightEntries, right)];
    const changed = pairs.filter(pair => pair.left && pair.right && pair.changes.length).length;
    const shared = pairs.filter(pair => pair.left && pair.right).length;
    const summary = [`${shared} shared field names`, `${changed} with metadata differences`,
      `${left.table.columns.length - shared} reference only`, `${right.table.columns.length - shared} comparison only`];
    const pairOptions = pairs.map((pair, index) => `<option value="${index}">${esc(pair.left?.name ?? "—")} ↔ ${esc(pair.right?.name ?? "—")}${pair.changes.length ? ` · ${esc(pair.changes.join(", "))}` : ""}</option>`).join("");
    const fieldSelect = (entry, side) => `<label class="field-label" for="compare-${side}-field">${side === "left" ? "Reference" : "Comparison"} field</label><select class="field-select" id="compare-${side}-field"><option value="">No field</option>${entry.table.columns.map((column, index) => `<option value="${index}">${esc(column.name)}</option>`).join("")}</select>`;
    content.innerHTML = `${confirmed ? "" : '<button type="button" class="button button-outline" id="confirm-comparison-pair">Confirm table pair</button>'}<div class="comparison-summary">${summary.map(item => `<span>${esc(item)}</span>`).join("")}</div>
      <section class="comparison-section"><h3>Field alignment</h3>
        <p class="comparison-note">Start with matching field names or choose two fields manually to compare a renamed or equivalent concept.</p>
        <details class="comparison-field-diff"><summary>Show field differences</summary>
          <table><thead><tr><th>Reference</th><th>Comparison</th><th>Recorded differences</th></tr></thead><tbody>
          ${pairs.map((pair, index) => `<tr><td>${esc(pair.left?.name ?? "—")}</td><td>${esc(pair.right?.name ?? "—")}</td><td><button type="button" class="mini-button" data-compare-field="${index}">${esc(pair.changes.join(", ") || (pair.left && pair.right ? "No recorded difference" : "Unmatched"))}</button></td></tr>`).join("")}</tbody></table>
        </details>
        <label class="field-label" for="compare-field-pair">Field pair</label>
        <select class="field-select" id="compare-field-pair"><option value="">Table promotion path</option>${pairOptions}</select>
        <div class="comparison-columns"><div>${fieldSelect(left, "left")}</div><div>${fieldSelect(right, "right")}</div></div>
        <div id="comparison-field-evidence"></div>
      </section>
      <section class="comparison-section"><h3>Promotion paths</h3><p class="comparison-note">Follow recorded dependencies from the selected outputs toward their sources. A step is a lineage hop and may cross any named layer.</p><div id="comparison-upstream"></div></section>
      <section class="comparison-section"><h3>Trade-offs to review</h3><div class="comparison-findings">${comparisonFindings(leftEntries, rightEntries, left, right, pairs, traces)}</div></section>`;

    $("#confirm-comparison-pair")?.addEventListener("click", () => {
      confirmed = true;
      status.textContent = "Table pair selected for comparison.";
      $("#confirm-comparison-pair").remove();
      $("#compare-field-pair").focus();
    });
    const pairSelector = $("#compare-field-pair");
    const fieldSelectors = [$("#compare-left-field"), $("#compare-right-field")];
    const renderFields = () => {
      const [leftField, rightField] = [left, right].map((entry, index) =>
        fieldSelectors[index].value === "" ? undefined : entry.table.columns[Number(fieldSelectors[index].value)]
      );
      const selected = leftField || rightField;
      const changes = comparisonFieldChanges(leftEntries, rightEntries, left, right, leftField, rightField);
      $("#comparison-field-evidence").innerHTML = selected
        ? `<p class="comparison-note">${esc(changes.length ? changes.join(" · ") : leftField && rightField ? "No recorded difference in the compared metadata." : "Only one field is selected.")}</p><div class="comparison-columns">${comparisonFieldEvidence(leftEntries, left, leftField)}${comparisonFieldEvidence(rightEntries, right, rightField)}</div>`
        : "";
      const missingField = { levels: [], unresolved: 0 };
      const displayed = selected
        ? [leftField ? traceComparison(leftEntries, left, leftField) : missingField,
          rightField ? traceComparison(rightEntries, right, rightField) : missingField]
        : traces;
      $("#comparison-upstream").innerHTML = comparisonTraceMarkup(...displayed);
    };
    function selectPair(value) {
      pairSelector.value = value;
      const pair = value === "" ? null : pairs[Number(value)];
      fieldSelectors[0].value = pair?.left ? String(left.table.columns.indexOf(pair.left)) : "";
      fieldSelectors[1].value = pair?.right ? String(right.table.columns.indexOf(pair.right)) : "";
      renderFields();
    }
    pairSelector.addEventListener("change", () => selectPair(pairSelector.value));
    fieldSelectors.forEach(selector => selector.addEventListener("change", () => {
      pairSelector.value = "";
      renderFields();
    }));
    content.querySelectorAll("[data-compare-field]").forEach(button => button.addEventListener("click", () => {
      selectPair(button.dataset.compareField);
      pairSelector.focus();
    }));
    renderFields();
  }

  function populateTables(selector, entries, preferred, suggestion) {
    selector.innerHTML = '<option value="">Choose a table</option>' + [...entries.values()].map(entry =>
      `<option value="${esc(entry.key)}">${esc(comparisonTableLabel(entry))}${entry === suggestion ? " · Suggested" : ""}</option>`
    ).join("");
    selector.value = preferred?.key ?? "";
    selector.disabled = !entries.size;
  }

  function suggestRight() {
    const left = snapshots[0].get(tableSelectors[0].value);
    const suggested = left ? suggestComparisonTable(left, snapshots[1]) : null;
    confirmed = false;
    populateTables(tableSelectors[1], snapshots[1], suggested, suggested);
    renderComparison();
  }

  async function loadComparison() {
    request?.abort();
    snapshots = [];
    tablePicker.hidden = true;
    manualGroups = [];
    manualOutputs = new Map();
    content.replaceChildren();
    const ids = versionSelectors.map(selector => selector.value);
    if (!ids.every(Boolean) || ids[0] === ids[1]) {
      status.textContent = "Choose two different saved versions.";
      return;
    }
    const controller = new AbortController();
    request = controller;
    status.textContent = "Loading saved versions…";
    try {
      const loaded = await Promise.all(ids.map(async id => {
        if (cache.has(id)) return cache.get(id);
        const response = await fetch(`/api/versions/${encodeURIComponent(id)}`, { signal: controller.signal });
        if (!response.ok) throw new Error(response.status === 404
          ? "This snapshot could not be opened. If you just updated the app, restart the server and try again."
          : "Could not load the saved version.");
        const document = readComparisonSnapshot(await response.json());
        const entries = indexComparisonSnapshot(document);
        const snapshot = { entries, inventory: comparisonInventory(document, entries) };
        cache.set(id, snapshot);
        return snapshot;
      }));
      if (controller.signal.aborted) return;
      snapshots = loaded.map(snapshot => snapshot.entries);
      inventories = loaded.map(snapshot => snapshot.inventory);
      renderBriefing();
    } catch (error) {
      if (!controller.signal.aborted) status.textContent = error.message;
    }
  }

  trigger.addEventListener("click", async () => {
    dialog.showModal();
    tablePicker.hidden = true;
    status.textContent = "Loading versions…";
    content.replaceChildren();
    for (const selector of [...versionSelectors, ...tableSelectors]) {
      selector.replaceChildren();
      selector.disabled = true;
    }
    try {
      await loadVersions();
      if (!dialog.open) return;
      const options = state.versions.map(version => `<option value="${esc(version.id)}">${esc(version.name)} · ${esc(new Date(version.created_at).toLocaleDateString())}</option>`).join("");
      for (const selector of versionSelectors) {
        selector.innerHTML = '<option value="">Choose a saved version</option>' + options;
        selector.disabled = state.versions.length < 2;
      }
      if (state.versions.length < 2) {
        status.textContent = "Create at least two saved versions to compare their models.";
        return;
      }
      versionSelectors[0].value = state.versions[1].id;
      versionSelectors[1].value = state.versions[0].id;
      loadComparison();
    } catch (error) {
      status.textContent = error.message;
    }
  });
  versionSelectors.forEach(selector => selector.addEventListener("change", loadComparison));
  $("#comparison-back").addEventListener("click", () => {
    renderBriefing(returnGroup);
    $(".comparison-group[open] > summary", content)?.focus();
  });
  tableSelectors[0].addEventListener("change", suggestRight);
  tableSelectors[1].addEventListener("change", () => {
    confirmed = true;
    renderComparison();
  });
  $(".modal-close", dialog).addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => request?.abort());
}

initializeVersionComparison();
