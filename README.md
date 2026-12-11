# Medallion Studio

A lightweight data-modeling workspace for organizing domains and visualizing table relationships across Bronze, Silver standardized, Silver integrated, and Gold layers.

## Run with SQLite

Python 3.9+ is sufficient for the default SQLite setup:

```sh
python3 server.py
```

Open [http://127.0.0.1:8000](http://127.0.0.1:8000). The app creates `medallion.db` in the project directory and seeds it with example domains. To store the SQLite database elsewhere, set `SQLITE_PATH=/path/to/medallion.db`.

## Run with PostgreSQL

Install the optional PostgreSQL driver and set a connection URL:

```sh
python3 -m pip install -r requirements.txt
DATABASE_URL=postgresql://user:password@localhost:5432/medallion python3 server.py
```

The database user needs permission to create and update the `architecture_state` table. The SQLite and PostgreSQL backends use the same JSON document format, so the modeling experience is identical with either database.

## Model in the UI

- Add and edit data domains, with multiple source systems (one per line) and description metadata. Each Bronze table is assigned to exactly one of its domain's source systems.
- Use the architecture map to compare each domain across Bronze and Silver, then review Gold data products in the column to the right. Arrows connect each contributing domain's Silver integrated model to its product.
- Create data products with one or more contributing domains. A domain can feed multiple products; each product owns its own Gold tables and relationships.
- Switch between Bronze, Silver standardized, and Silver integrated within each domain. Open a data product's Gold model from its card or from a contributing domain's Gold tab.
- Toggle **Silver lineage** from either Silver sublayer to explore standardized-to-integrated table references across all domains. Arrows show direct lineage, and selecting a table highlights its connections; use **Back to ERD** to return to the current domain's diagram.
- Click a column in the ERD, or use **View lineage** in the inspector, to open an ERD-style lineage view with its table and linked column highlighted. The view starts with one level upstream and downstream; use **+** on a table to expand another level. Table-only references are distinguished from exact column mappings.
- Add and edit tables and columns, mark primary/foreign keys, select source tables and columns, document transformations, save a raw SQL expression per column, and show that SQL on demand in the inspector.
- In the ERD designer, click a table header or its expand control to show every column, then drag a column by its grip to change the order. Use the trash control to delete a column; deletion is blocked while column lineage or a relationship depends on it.
- Zoom the ERD with the canvas controls, or use **Fit view** to scale all tables into view without changing their saved positions.
- Add a Jira task link to a data domain; it appears below the source-systems summary on every ERD page for that domain and opens in a new tab.
- Bulk import tables and column details with a CSV: each row specifies a domain or data product and layer, while rows sharing a model and table name are grouped into that table. Download the header template from **Import CSV**.
- Use **Copy layer** in the ERD toolbar to copy all tables, columns, table positions, and relationships between domains and layers. The destination's existing tables and relationships are replaced, with a confirmation warning before the copy.
- Connect tables with a cardinality and inspect table details in the side panel. Use **Manage** in the ERD toolbar to review or remove relationships. Relationship table and column pickers search on demand instead of opening potentially large native dropdowns; choose cardinality with a quick-select button.
- Changes are saved automatically to the configured database.
- Create named architecture versions to snapshot every domain, data product, layer, ERD table, column, relationship, and table position. Browse the version history and restore a saved snapshot without removing the history.
- Use **Export STTM** to download the currently saved architecture as an Excel workbook with one sheet per layer. Each sheet uses the same fields as the CSV import template, with one row per column.
- Use **Export draw.io** in the ERD toolbar to download the current domain and layer as an editable `.drawio` diagram with all columns, table positions, and relationships.

Versions are stored in the `architecture_versions` database table and are shared by all users of the configured database. Creating a version captures the last successfully saved architecture; restoring one replaces the current working architecture but keeps all saved versions.

Existing architectures that use the original single Silver layer are migrated automatically to **Silver standardized** when the server starts. **Silver integrated** is added as an empty layer.

## Column lineage

For Silver standardized, Silver integrated, and Gold columns, select one or more source tables and columns in the column editor, describe the transformation applied, and optionally enter its raw SQL expression. **Edit upstream sources** opens a table-wide mapping dialog: choose upstream tables, review suggested source columns for each destination column, accept or reject suggestions, or type an exact source-column name to override one. Accepting saves the table and returns to the editor. Click a column in the ERD or select **View lineage** in the inspector to see an ERD-style lineage view with connected tables and linked columns highlighted. It starts with one level upstream and downstream; expand any table with **+** to reveal the next level. Table-only references are shown as such rather than implying a specific column mapping. When SQL is present, **Show SQL** in the ERD inspector reveals it as code; SQL can be hidden again with **Hide SQL**. The app stores and displays this expression but does not execute it. Sources can come from any domain in the current or a preceding layer; source columns can only be selected from the chosen source tables. Self-table references and references to later layers are not allowed. The API validates that every referenced table and column exists before saving, including imported architecture updates.

## Bulk CSV import

Use **Import CSV** in the ERD designer and select a UTF-8 CSV file. The template includes these headers:

```csv
domain,data_product,layer,source_system,table_name,table_description,column_name,data_type,column_description,is_primary_key,is_foreign_key,is_cde,is_nullable,source_tables,source_columns,transformation_applied,transformation_sql
```

Add one row per column. Repeat the domain or data product, layer, table name, table description, and (for Bronze tables) source system for each column in the same table. Set `domain` for Bronze and Silver rows, or `data_product` for Gold rows; only the relevant field needs a value. `layer` accepts `bronze`, `silver_standardized`, `silver_integrated`, or `gold`. `source_system` must match one of that domain's configured source systems for Bronze tables; leave it blank for other layers. Key, CDE, and nullable fields accept `true`/`false`, `yes`/`no`, or `1`/`0`; blank key and CDE flags default to false and blank nullable flags default to true. The source lineage and transformation fields are optional; older CSVs without them remain supported. Separate multiple `source_tables` and `source_columns` references with semicolons. Use `model / layer / table` for each source table and `model / layer / table / column` for each source column, where model is a domain or data product name. Every source column must also list its table in `source_tables`. Source references are resolved against existing models and tables in the same import, and must point to a current or preceding layer. `transformation_applied` is free text and `transformation_sql` is a raw SQL expression displayed on demand; the app does not execute this SQL. A table must not already exist in its domain or data product and layer. The import validates the whole file before saving, so invalid data does not partially import.
