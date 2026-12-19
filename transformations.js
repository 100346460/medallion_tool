// Steps consume earlier outputs. A source occurrence has its own id for self joins.
const transformations = (() => {
  const joins = ["INNER", "LEFT", "RIGHT", "FULL"];
  const sources = table => (table.transformation ?? []).filter(s => s.kind === "SOURCE");
  const refs = table => sources(table).map(s => s.ref);
  const resolve = ref => modelContainer(ref.domain_id)?.layers[ref.layer]?.tables.find(t => t.id === ref.table_id);
  const byId = (steps, id) => steps.find(s => s.id === id);
  const inputs = step => step.kind === "SOURCE" ? [] : step.inputs;
  const columnsUsed = (steps, id) => steps.flatMap(s => (s.conditions ?? []).flatMap(c =>
    "sql" in c ? [] : [c.left, c.right].filter(pair => pair?.[0] === id).map(pair => pair[1])));
  function depends(table, target, column) {
    return sources(table).some(s => sameTableReference(s.ref, target) &&
      (column == null || columnsUsed(table.transformation, s.id).includes(column)));
  }

  function checkCopy(copy, from, to) {
    for (const table of copy.tables) {
      for (const {ref} of sources(table)) {
        if (ref.domain_id === from.domain_id && ref.layer === from.layer) Object.assign(ref, to);
        if (architectureLayers().indexOf(ref.layer) > architectureLayers().indexOf(to.layer) ||
            sameTableReference(ref, {...to, table_id: table.id})) {
          throw new Error(`Invalid transformation source for ${table.name} in this destination.`);
        }
      }
    }
    function check(table) {
      for (const s of sources(table)) {
        if (s.ref.domain_id !== to.domain_id || s.ref.layer !== to.layer) continue;
        const target = copy.tables.find(t => t.id === s.ref.table_id);
        if (!target || columnsUsed(table.transformation, s.id).some(id => !target.columns.some(c => c.id === id))) {
          throw new Error(`Replacing this layer would break the transformation for ${table.name}.`);
        }
      }
    }
    copy.tables.forEach(check);
    for (const model of modelContainers()) {
      for (const [layer, data] of Object.entries(model.layers)) {
        if (model.id !== to.domain_id || layer !== to.layer) data.tables.forEach(check);
      }
    }
  }

  function counts(table) {
    const steps = table.transformation ?? [];
    const n = sources(table).length, f = steps.filter(s => s.kind === "FILTER").length;
    const label = (num, name) => `${num} ${name}${num === 1 ? "" : "s"}`;
    return n ? [label(n,"source"), label(steps.length-n-f,"join"), label(f,"filter")].join(" · ") : "";
  }

  function analyze(steps) {
    const open = new Map(), aliases = new Set();
    for (const [i,s] of steps.entries()) {
      const fail = message => { throw new Error(`Step ${i+1} — ${message}`); };
      if (s.kind === "SOURCE") {
        if (!s.ref || !resolve(s.ref)) fail("Choose a source table.");
        if (!/^[a-z_]\w*$/i.test(s.alias) || aliases.has(s.alias.toLowerCase())) fail("alias must be unique ignoring case. Use letters, digits and underscores, starting with a letter or underscore.");
        aliases.add(s.alias.toLowerCase());
        open.set(s.id, [s]);
        continue;
      }
      const branches = s.inputs.map((id,j) => {
        const result = open.get(id);
        if (!result) fail(`inputs[${j}] must reference an unused earlier step. Received "${id}".`);
        open.delete(id);
        return result;
      });
      for (const [k,c] of s.conditions.entries()) {
        if ("sql" in c) {
          if (!c.sql.trim()) fail("Enter a SQL condition.");
        } else {
          [c.left,c.right].forEach(([id,col],j) => {
            if (!branches[j].some(src => src.id === id && resolve(src.ref).columns.some(x => x.id === col))) fail(`conditions[${k}].${j ? "right" : "left"} must reference a source and column from this input branch.`);
          });
        }
      }
      open.set(s.id, branches.flat());
    }
    return open;
  }

  function validate(steps) {
    if (analyze(steps).size > 1) throw new Error("Join the remaining branches into a single result.");
  }

  const quote = name => '"' + name.replaceAll('"','""') + '"';
  function predicate(steps, step) {
    const field = ([id,col]) => {
      const src = byId(steps,id);
      return src.alias + "." + quote(resolve(src.ref).columns.find(c => c.id === col).name);
    };
    return step.conditions.map((c,i) => (i ? ` ${c.logic} ` : "") +
      ("sql" in c ? `(${c.sql})` : `${field(c.left)} = ${field(c.right)}`)).join("");
  }

  function sql(steps) {
    const relations = new Map();
    let where = "";
    for (const [i,s] of steps.entries()) {
      if (s.kind === "SOURCE") {
        relations.set(s.id, `${quote(resolve(s.ref).name)} AS ${s.alias}`);
        continue;
      }
      const [left,right] = s.inputs.map(id => relations.get(id));
      const test = predicate(steps,s);
      let result;
      if (right) result = `(${left}\n  ${s.kind} JOIN ${right}\n    ON ${test})`;
      else if (i === steps.length-1) {
        result = left;
        where = "\nWHERE " + test;
      } else {
        const input = byId(steps,s.inputs[0]);
        // A one-row join filters a composite branch without hiding its aliases.
        let guard = "_filter" + i;
        while (steps.some(t => t.alias?.toLowerCase() === guard)) guard += "_";
        result = input.kind === "SOURCE"
          ? `(SELECT * FROM ${left} WHERE ${test}) AS ${input.alias}`
          : `(${left}\n  INNER JOIN (SELECT 1 AS ok) AS ${guard} ON ${test})`;
      }
      relations.set(s.id,result);
    }
    const projection = steps.filter(s => s.kind === "SOURCE").map(s => s.alias + ".*").join(", ");
    return `SELECT ${projection}\nFROM ${relations.get(steps.at(-1).id)}${where};`;
  }

  function describe(steps,s,i) {
    const title = joins.includes(s.kind) ? s.kind+" JOIN" : s.kind;
    const detail = s.kind === "SOURCE" ? referenceDisplay(s.ref)+" AS "+s.alias : predicate(steps,s);
    const label = s.kind === "SOURCE" ? resolve(s.ref).name+" · "+s.alias :
      s.inputs.map(id => {
        const index = steps.findIndex(t => t.id === id);
        return steps[index].alias || "#"+(index+1);
      }).join(" + ");
    return {title: `${i+1}  ${title}`, label, detail};
  }

  function inspector(table) {
    const steps = table.transformation ?? [];
    return `<div class="inspector-label">TRANSFORMATION</div>
      ${steps.length ? `<div class="tf-count">${counts(table)}</div><div class="tf-list">${steps.map((s,i) => {
        const d = describe(steps,s,i);
        return `<details><summary><b>${esc(d.title)}</b> ${esc(d.label)}</summary><code>${esc(d.detail)}</code> ${esc(s.note)}</details>`;
      }).join("")}</div>
      <button class="mini-button" data-tf="Diagram">View transformation</button>
      <button class="mini-button" data-tf="SQL">View SQL</button>` : ""}
      <button class="mini-button" data-tf="Edit">${steps.length ? "Edit" : "Define"} transformation</button>`;
  }

  function diagram(root,steps,name,select) {
    const nodes = [...steps,{kind:"OUTPUT",inputs:[steps.at(-1).id]}];
    const positions = new Map();
    let rows = 0;
    function place(s,depth) {
      const children = inputs(s).map(id => place(byId(steps,id),depth+1));
      const y = children.length ? (children[0].y+children.at(-1).y)/2 : rows++*106+18;
      const pos = {depth,y,children};
      positions.set(s.id,pos);
      return pos;
    }
    place(nodes.at(-1),0);
    const levels = Math.max(...[...positions.values()].map(p => p.depth));
    const width = levels*234+210, height = rows*106+10;
    for (const p of positions.values()) p.x = (levels-p.depth)*234+16;
    let paths = "";
    const cards = nodes.map((s,i) => {
      const {x,y,children} = positions.get(s.id);
      for (const child of children) {
        paths += `<path d="M${child.x+178} ${child.y+36} C${x-25} ${child.y+36} ${x-30} ${y+36} ${x-3} ${y+36}" marker-end="url(#tf-arrow)"/>`;
      }
      const d = s.id ? describe(steps,s,i) : {title:"OUTPUT",label:name,detail:""};
      return `<button class="tf-node ${s.kind}" style="left:${x}px;top:${y}px" data-index="${i}" title="${esc(d.detail)}">
        <b>${esc(d.title)}</b><strong>${esc(d.label)}</strong><small>${esc(s.ref ? layerLabel(s.ref.layer) : d.detail)}</small></button>`;
    }).join("");
    root.innerHTML = `<div class="tf-tools"><button>−</button><button>Fit view</button><button>+</button><span></span>Drag the canvas to pan</div>
      <div class="tf-canvas"><div><div class="tf-board" style="width:${width}px;height:${height}px">
      <svg width="${width}" height="${height}"><defs><marker id="tf-arrow" markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto"><path d="M0 0L6 3L0 6Z" fill="#8794a7"/></marker></defs>
      <g stroke="#8794a7" stroke-width="1.6" fill="none">${paths}</g></svg>${cards}</div></div></div><div class="tf-detail"></div>`;
    const canvas = $(".tf-canvas",root), board = $(".tf-board",root);
    let scale = 1;
    function zoom(value) {
      scale = Math.min(2,value);
      board.style.transform = `scale(${scale})`;
      board.parentElement.style.cssText = `width:${width*scale}px;height:${height*scale}px;overflow:hidden`;
      $(".tf-tools span",root).textContent = Math.round(scale*100)+"%";
    }
    const fit = () => zoom(Math.min(1,canvas.clientWidth/width,canvas.clientHeight/height));
    const [minus,reset,plus] = root.querySelectorAll(".tf-tools button");
    minus.onclick = () => zoom(Math.max(.05,scale/1.25));
    plus.onclick = () => zoom(scale*1.25);
    reset.onclick = fit;
    let drag;
    canvas.onpointerdown = e => {
      if (e.target.closest("button")) return;
      canvas.setPointerCapture(e.pointerId);
      drag = [e.clientX+canvas.scrollLeft,e.clientY+canvas.scrollTop];
    };
    canvas.onpointermove = e => { if (drag) canvas.scrollTo(drag[0]-e.clientX,drag[1]-e.clientY); };
    canvas.onlostpointercapture = () => drag = null;
    for (const btn of board.querySelectorAll("button")) btn.onclick = () => {
      $(".active",board)?.classList.remove("active");
      btn.classList.add("active");
      const i = Number(btn.dataset.index), s = steps[i];
      const detail = $(".tf-detail",root);
      detail.textContent = name;
      if (!s) return;
      const d = describe(steps,s,i);
      detail.innerHTML = `<button>Edit step</button><b>${esc(d.title)} · ${esc(d.label)}</b><code>${esc(d.detail)}</code>${esc(s.note)}`;
      $("button",detail).onclick = () => select(i);
    };
    board.querySelectorAll("button")[steps.length-1].click();
    fit();
  }

  function open(table, tab = "Diagram", onApply) {
    let steps = structuredClone(table.transformation ?? []);
    const dialog = document.createElement("dialog");
    dialog.className = "tf";
    dialog.innerHTML = `<header><div><small>TABLE TRANSFORMATION</small><h2>${esc(table.name || "New table")}</h2></div>
      <nav>${["Diagram","Steps","SQL","Edit"].map(t => `<button>${t}</button>`).join("")}</nav>
      <button aria-label="Close">×</button></header><section></section>
      <footer><span role="alert"></span><button>Cancel</button><button class="tf-save">${onApply ? "Apply to table" : "Save transformation"}</button></footer>`;
    document.body.append(dialog);
    const root = $("section",dialog), error = $("footer span",dialog);
    const close = () => dialog.close();
    dialog.onclose = () => dialog.remove();
    dialog.onkeydown = e => e.stopPropagation();
    $("header > button",dialog).onclick = $("footer button",dialog).onclick = close;
    $(".tf-save",dialog).onclick = () => {
      try {
        validate(steps);
        if (onApply) onApply(steps);
        else {
          table.transformation = steps;
          state.selectedTableId = table.id;
          mutateAndRender();
        }
        close();
      } catch (e) { error.textContent = e.message; }
    };
    for (const b of dialog.querySelectorAll("nav button")) b.onclick = () => show(b.textContent);
    function show(view,index) {
      error.textContent = "";
      if (view !== "Edit") {
        try {
          if (!steps.length) throw new Error("Add a source first.");
          validate(steps);
        } catch(e) { error.textContent = e.message; return; }
      }
      dialog.querySelectorAll("nav button").forEach(b => b.classList.toggle("active",b.textContent === view));
      root.replaceChildren();
      root.scrollTop = 0;
      if (view === "Edit") return editor(root,steps,table,error,index,items => { steps = items; show("Edit"); });
      const edit = i => show("Edit",i);
      if (view === "Diagram") return diagram(root,steps,table.name,edit);
      if (view === "Steps") {
        root.innerHTML = steps.map((s,i) => {
          const d = describe(steps,s,i);
          return `<details><summary><b>${esc(d.title)}</b> ${esc(d.label)} <code>${esc(d.detail)}</code></summary>
            <button>Edit step</button> ${esc(s.note || "No business description")}</details>`;
        }).join("");
        root.querySelectorAll("button").forEach((b,i) => b.onclick = () => edit(i));
        return;
      }
      const query = sql(steps);
      root.innerHTML = `<button>Copy SQL</button> Join and filter preview · All source columns · SQL is never executed
        <pre>${esc(query).replace(/\b(SELECT|AS|FROM|JOIN|LEFT|INNER|RIGHT|FULL|ON|WHERE|AND|OR)\b/g,"<b>$1</b>")}</pre>`;
      $("button",root).onclick = async e => {
        const b = e.currentTarget;
        try { await navigator.clipboard.writeText(query); b.textContent = "Copied"; }
        catch { error.textContent = "Clipboard unavailable. Select the SQL and copy manually."; }
      };
    }
    dialog.showModal();
    show(tab);
  }

  function parseImport(text, entries) {
    const data = JSON.parse(text);
    if (!Array.isArray(data) || !data.length) throw Error("Expected a nonempty JSON array of steps.");
    // JSON.parse keeps only the last occurrence. Inspect key tokens in the
    // original, syntax-checked text so duplicate or escaped keys cannot hide.
    const objects = [];
    for (const match of text.matchAll(/"(?:\\.|[^"\\])*"(\s*:)?|[{}]/g)) {
      const token = match[0];
      if (token === "{") objects.push(new Set());
      else if (token === "}") objects.pop();
      else if (match[1]) {
        const key = JSON.parse(token.slice(0,-match[1].length));
        if (objects.at(-1).has(key)) {
          const line = text.slice(0,match.index).split("\n").length;
          throw Error(`Line ${line} — duplicate key "${key}". Keep one value per key.`);
        }
        objects.at(-1).add(key);
      }
    }
    function fields(obj,path,required,optional=[]) {
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw Error(`${path} must be an object.`);
      const allowed = [...required,...optional];
      for (const key of Object.keys(obj)) {
        if (!allowed.includes(key)) throw Error(`${path}.${key} is unexpected. Allowed keys are ${allowed.join(", ")}.`);
      }
      for (const key of required) {
        if (!Object.hasOwn(obj,key)) throw Error(`${path}.${key} is required.`);
      }
    }
    function string(value,path) {
      if (typeof value !== "string" || !value.trim()) throw Error(`${path} must be a nonempty string.`);
    }
    const ids = new Set();
    for (const [i,s] of data.entries()) {
      const path = `Step ${i+1}`;
      const source = s?.kind === "SOURCE", filter = s?.kind === "FILTER";
      const kinds = ["SOURCE",...joins,"FILTER"];
      if (!kinds.includes(s?.kind)) throw Error(`${path}.kind must be one of ${kinds.join(", ")}.`);
      fields(s,path,["id","kind",...(source ? ["alias","ref"] : ["inputs","conditions"])],["note"]);
      string(s.id,path+".id");
      if (ids.has(s.id)) throw Error(`${path}.id duplicates "${s.id}". Give each step a unique ID.`);
      ids.add(s.id);
      if ("note" in s && typeof s.note !== "string") throw Error(`${path}.note must be a string.`);
      if (source) {
        string(s.alias,path+".alias");
        const keys = ["domain_id","layer","table_id"];
        fields(s.ref,path+".ref",keys);
        let candidates = entries;
        for (const key of keys) {
          string(s.ref[key],path+".ref."+key);
          candidates = candidates.filter(e => tableReference(e)[key] === s.ref[key]);
          if (!candidates.length) throw Error(`${path}.ref.${key} does not match an available source. Check the source IDs below.`);
        }
        continue;
      }
      if (!Array.isArray(s.inputs) || s.inputs.length !== (filter ? 1 : 2)) {
        throw Error(`${path}.inputs must be an array of ${filter ? "one step ID" : "two step IDs"}.`);
      }
      s.inputs.forEach((v,j) => string(v,`${path}.inputs[${j}]`));
      if (!Array.isArray(s.conditions) || !s.conditions.length) throw Error(`${path}.conditions must be a nonempty array.`);
      s.conditions.forEach((c,j) => {
        const at = `${path}.conditions[${j}]`;
        const raw = filter || Object.hasOwn(c ?? {},"sql");
        fields(c,at,raw ? ["logic","sql"] : ["logic","left","right"]);
        if (!["AND","OR"].includes(c.logic)) throw Error(`${at}.logic must be AND or OR.`);
        if (raw) return string(c.sql,at+".sql");
        for (const key of ["left","right"]) {
          const pair = c[key];
          if (!Array.isArray(pair) || pair.length !== 2) throw Error(`${at}.${key} must be [source step ID, column ID].`);
          pair.forEach((v,k) => string(v,`${at}.${key}[${k}]`));
        }
      });
    }
    validate(data);
    return data;
  }

  function downloadJson(data,name) {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:"application/json"}));
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href),1000);
  }

  function importDialog(entries,replace) {
    const dialog = document.createElement("dialog");
    dialog.className = "tf tf-import";
    dialog.setAttribute("aria-labelledby","tf-import-title");
    dialog.innerHTML = `<header><div><small>TABLE TRANSFORMATION</small><h2 id="tf-import-title">Import JSON</h2></div>
      <button aria-label="Close">×</button></header>
      <section>
        <label>Choose a UTF-8 JSON file <input type="file" accept=".json,application/json"></label>
        <p role="status">Validation runs before you replace the draft. Saved data stays unchanged until you save.</p>
        <h3>File structure</h3>
        <p>Use an ordered array of steps. Keys and values are case-sensitive. Each step needs a unique string <code>id</code> and a <code>kind</code>. An optional <code>note</code> holds a description.</p>
        <dl>
          <dt>SOURCE</dt><dd>Supply a unique SQL <code>alias</code> and a <code>ref</code> with <code>domain_id</code>, <code>layer</code> and <code>table_id</code>. Use IDs from the lookup below.</dd>
          <dt>INNER · LEFT · RIGHT · FULL</dt><dd>Give two earlier step IDs in <code>inputs</code>, left first. Each item in <code>conditions</code> needs <code>logic</code> and either a SQL predicate or both <code>left</code> and <code>right</code>. Each side is a pair of strings [source step ID, column ID].</dd>
          <dt>FILTER</dt><dd>Give one earlier step ID in <code>inputs</code>. Each condition needs <code>logic</code> and a nonempty <code>sql</code> predicate without WHERE. SQL text is never executed or checked for correctness.</dd>
        </dl>
        <p>Use each input once and finish with one output. Include at least one condition per join or filter. Use AND or OR for <code>logic</code> on every condition. The first connector is ignored.</p>
        <h3>Available source IDs</h3>
        <select aria-label="Available source IDs"></select><pre></pre>
        <h3>Example file</h3>
        <p>The example illustrates the format. Replace the sample IDs and predicates with your own.</p>
        <button>Download example</button>
        <pre></pre>
      </section>
      <footer><span></span><button>Cancel</button><button class="tf-save" disabled>Replace draft</button></footer>`;
    const example = [
      {id:"orders",kind:"SOURCE",alias:"o",ref:{domain_id:"sales",layer:"bronze",table_id:"orders_raw"}},
      {id:"customers",kind:"SOURCE",alias:"c",ref:{domain_id:"sales",layer:"bronze",table_id:"customers_raw"}},
      {id:"joined",kind:"LEFT",inputs:["orders","customers"],conditions:[
        {logic:"AND",left:["orders","customer_id"],right:["customers","id"]}]},
      {id:"active",kind:"FILTER",inputs:["joined"],conditions:[{logic:"AND",sql:"o.cancelled = 0"}],note:"Exclude cancellations"}
    ];
    const [lookup,sample] = dialog.querySelectorAll("pre");
    sample.textContent = JSON.stringify(example,null,2);
    $("section button",dialog).onclick = () => downloadJson(example,"transformation-example.json");
    const select = $("select",dialog);
    entries.forEach((entry,i) => select.add(new Option(sourceTableLabel(entry),i)));
    select.onchange = () => {
      const entry = entries[select.value];
      lookup.textContent = entry ? JSON.stringify({ref:tableReference(entry)},null,2) + "\n\nColumn name → column ID\n" +
        entry.table.columns.map(c => c.name+" → "+c.id).join("\n") : "No source tables are available for this layer.";
    };
    select.onchange();
    const input = $("input",dialog), status = $('[role="status"]',dialog), apply = $(".tf-save",dialog);
    let pending;
    input.onchange = async () => {
      const file = input.files[0];
      pending = undefined;
      apply.disabled = true;
      if (!file) return;
      status.textContent = "Checking file…";
      input.disabled = true;
      try {
        if (file.size > 5000000) throw Error("File exceeds the 5 MB architecture limit.");
        const text = new TextDecoder("utf-8",{fatal:true}).decode(await file.arrayBuffer());
        pending = parseImport(text,entries);
        status.textContent = `Valid structure · ${counts({transformation:pending})}. Replace the draft to review it before saving.`;
        status.className = "valid";
        apply.disabled = false;
      } catch (e) {
        status.className = "invalid";
        status.textContent = (e instanceof SyntaxError ? "Invalid JSON. " : "Cannot import. ") + e.message;
      } finally {
        input.disabled = false;
      }
    };
    apply.onclick = () => {
      if (!pending) return;
      dialog.close();
      replace(pending);
    };
    $("header button",dialog).onclick = $("footer button",dialog).onclick = () => dialog.close();
    dialog.onclose = () => dialog.remove();
    dialog.onkeydown = e => e.stopPropagation();
    document.body.append(dialog);
    dialog.showModal();
  }


  function editor(root,steps,table,error,index,replace) {
    const suggested = table.columns.flatMap(c => c.source_tables ?? []);
    const rank = entry => suggested.some(r => sameTableReference(r,tableReference(entry))) ? 1 : 0;
    const entries = sourceTableEntries(state.layer,table.id).sort((a,b) => rank(b)-rank(a));
    const condition = raw => raw ? {logic:"AND",sql:""} : {logic:"AND",left:[],right:[]};
    const source = () => {
      let n = steps.length+1;
      while (steps.some(s => s.alias === "t"+n)) n++;
      return {id:makeId(),kind:"SOURCE",alias:"t"+n,ref:null};
    };
    const add = (parent,tag,text) => {
      const el = document.createElement(tag);
      if (text) el.textContent = text;
      parent.append(el);
      return el;
    };
    function button(parent,label,action) {
      const b = add(parent,"button",label);
      b.onclick = () => { error.textContent = ""; action(); };
      return b;
    }
    function pick(parent,title,items,value,change) {
      const el = add(parent,"select");
      el.setAttribute("aria-label",title);
      el.add(new Option(title,""));
      el.options[0].disabled = true;
      for (const [id,label] of items) el.add(new Option(label,id));
      el.value = value ?? "";
      if (el.selectedIndex < 0) el.selectedIndex = 0;
      el.onchange = () => { change(el.value); draw(); };
      return el;
    }
    function input(parent,title,obj,key) {
      const el = add(parent,"input");
      el.placeholder = title;
      el.setAttribute("aria-label",title);
      el.value = obj[key] ?? "";
      el.oninput = () => obj[key] = el.value;
      return el;
    }
    const tools = add(root,"div");
    tools.className = "tf-tools";
    button(tools,"+ Source",() => { steps.push(source()); draw(steps.length-1); });
    function append(kind) {
      const used = new Set(steps.flatMap(inputs));
      const free = steps.filter(s => !used.has(s.id)).map(s => s.id);
      if (!free.length) {
        const first = source();
        steps.push(first);
        free.push(first.id);
      }
      if (kind !== "FILTER" && free.length === 1) {
        const other = source();
        steps.push(other);
        free.push(other.id);
      }
      steps.push({id:makeId(),kind,inputs:free.slice(kind === "FILTER" ? -1 : -2),conditions:[condition(kind === "FILTER")]});
      draw(steps.length-1);
    }
    button(tools,"+ Join",() => append("LEFT"));
    button(tools,"+ Filter",() => append("FILTER"));
    button(tools,"Export JSON",() => {
      if (!steps.length) { error.textContent = "Add a source before exporting, or open Import JSON to download an example."; return; }
      try { validate(steps); } catch(e) { error.textContent = e.message; return; }
      downloadJson(steps,"transformation.json");
    });
    button(tools,"Import JSON",() => importDialog(entries,replace));
    add(root,"p","Start with a source. Join combines two available results. Filter applies to one result. Use separate sources for independent branches. ★ marks column lineage suggestions.");
    const list = add(root,"div");
    function draw(focus) {
      const scroll = root.scrollTop;
      list.replaceChildren();
      const branches = new Map();
      steps.forEach((s,i) => {
        const box = add(list,"article"), head = add(box,"div");
        add(head,"b",`${i+1} · ${joins.includes(s.kind) ? "JOIN" : s.kind}`);
        function move(j) {
          const order = [...steps];
          [order[i],order[j]] = [order[j],order[i]];
          if (order.some((item,k) => inputs(item).some(id => order.findIndex(t => t.id === id) >= k))) {
            error.textContent = "Keep inputs before the steps that use them.";
            return;
          }
          steps.splice(0,steps.length,...order);
          draw(j);
        }
        button(head,"↑",() => move(i-1)).disabled = !i;
        button(head,"↓",() => move(i+1)).disabled = i === steps.length-1;
        button(head,"Filter here",() => {
          const filter = {id:makeId(),kind:"FILTER",inputs:[s.id],conditions:[condition(true)]};
          for (const later of steps.slice(i+1)) {
            if (later.kind !== "SOURCE") later.inputs = later.inputs.map(id => id === s.id ? filter.id : id);
          }
          steps.splice(i+1,0,filter);
          draw(i+1);
        });
        button(head,"Remove",() => {
          const consumer = steps.find(t => inputs(t).includes(s.id));
          if (consumer && s.kind === "SOURCE") { error.textContent = "Remove or change the consuming operation first."; return; }
          if (consumer) consumer.inputs[consumer.inputs.indexOf(s.id)] = s.inputs[0];
          steps.splice(i,1);
          draw();
        });
        const row = add(box,"div");
        if (s.kind === "SOURCE") {
          pick(row,"Choose table",entries.map((e,j) => [j,(rank(e)?"★ ":"")+sourceTableLabel(e)]),
            s.ref && entries.findIndex(e => sameTableReference(tableReference(e),s.ref)), j => s.ref = tableReference(entries[j]));
          const alias = input(row,"Alias",s,"alias");
          alias.oninput = () => {
            s.alias = alias.value;
            for (const opt of list.querySelectorAll("option")) {
              if (opt.value === s.id) opt.textContent = "#" + (i+1) + " " + s.alias;
              if (opt.value.startsWith("[")) {
                const [id,col] = JSON.parse(opt.value);
                if (id === s.id) opt.textContent = s.alias+"."+resolve(s.ref).columns.find(c => c.id === col).name;
              }
            }
          };
          branches.set(s.id,[s]);
        } else {
          const filter = s.kind === "FILTER";
          if (!filter) pick(row,"Type",joins.map(k => [k,k+" JOIN"]),s.kind,k => s.kind = k);
          const opts = steps.slice(0,i).map((t,j) => [t.id,`#${j+1} ${t.alias || t.kind}`]);
          s.inputs.forEach((id,j) => pick(row,filter ? "Filter input" : j ? "Right input" : "Left input",opts,id,v => s.inputs[j] = v));
          branches.set(s.id,[...new Set(s.inputs.flatMap(id => branches.get(id) ?? []))]);
          s.conditions.forEach((c,k) => {
            const line = add(box,"div");
            if (k) pick(line,"Logic",[["AND","AND"],["OR","OR"]],c.logic,v => c.logic = v);
            else add(line,"b",filter ? "WHERE" : "ON");
            if ("sql" in c) input(line,"SQL predicate using aliases",c,"sql");
            else ["left","right"].forEach((side,j) => {
              if (j) add(line,"span","=");
              const choices = (branches.get(s.inputs[j]) ?? []).flatMap(src => src.ref ?
                resolve(src.ref).columns.map(col => [JSON.stringify([src.id,col.id]),src.alias+"."+col.name]) : []);
              pick(line,side+" column",choices,JSON.stringify(c[side]),v => c[side] = JSON.parse(v));
            });
            if (!filter) button(line,"sql" in c ? "Columns" : "SQL",() => {
              s.conditions[k] = {...condition(!("sql" in c)),logic:c.logic};
              draw();
            });
            if (s.conditions.length > 1) button(line,"×",() => { s.conditions.splice(k,1); draw(); });
          });
          button(box,"+ Condition",() => { s.conditions.push(condition(filter)); draw(); });
        }
        input(box,"Business description (optional)",s,"note");
      });
      root.scrollTop = scroll;
      list.children[focus]?.scrollIntoView({block:"center"});
    }
    draw(index);
  }
  return {open,counts,refs,depends,checkCopy,inspector};
})();
