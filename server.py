#!/usr/bin/env python3
import json
import io
import os
import re
import sqlite3
import sys
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from uuid import uuid4
from urllib.parse import urlparse
from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

ROOT = Path(__file__).resolve().parent
DATABASE_URL = os.environ.get("DATABASE_URL", "").strip()
SQLITE_PATH = os.environ.get("SQLITE_PATH", str(ROOT / "medallion.db"))


def connect():
    if DATABASE_URL.startswith(("postgres://", "postgresql://")):
        try:
            import psycopg
        except ImportError as error:
            raise RuntimeError("PostgreSQL support requires psycopg. Install requirements.txt.") from error
        connection = psycopg.connect(DATABASE_URL)
        return connection, "%s", "postgres"
    if DATABASE_URL:
        raise RuntimeError("DATABASE_URL must use postgres:// or postgresql://, or be unset for SQLite.")
    connection = sqlite3.connect(SQLITE_PATH, timeout=10)
    return connection, "?", "sqlite"


def initial_document():
    def layer(tables=None, relationships=None):
        return {"tables": tables or [], "relationships": relationships or []}

    def silver_layers(standardized=None, integrated=None):
        return {
            "silver_standardized": standardized or layer(),
            "silver_integrated": integrated or layer(),
        }

    customer_id, order_id, product_id = "customer", "orders", "product"
    return {
        "domains": [
            {
                "id": customer_id,
                "name": "Customer",
                "source": "Salesforce",
                "description": "Customer and account data",
                "layers": {
                    "bronze": layer([
                        {"id": "raw-contact", "name": "raw_contact", "description": "Unmodified contact records from Salesforce.", "x": 40, "y": 45, "columns": [
                            {"id": "raw-contact-id", "name": "id", "type": "VARCHAR", "pk": True, "fk": False, "nullable": False},
                            {"id": "raw-contact-email", "name": "email", "type": "VARCHAR", "pk": False, "fk": False, "nullable": True},
                            {"id": "raw-contact-account", "name": "account_id", "type": "VARCHAR", "pk": False, "fk": True, "nullable": True},
                            {"id": "raw-contact-created", "name": "created_at", "type": "TIMESTAMP", "pk": False, "fk": False, "nullable": True},
                        ]},
                        {"id": "raw-account", "name": "raw_account", "description": "Unmodified account records from Salesforce.", "x": 330, "y": 145, "columns": [
                            {"id": "raw-account-id", "name": "id", "type": "VARCHAR", "pk": True, "fk": False, "nullable": False},
                            {"id": "raw-account-name", "name": "name", "type": "VARCHAR", "pk": False, "fk": False, "nullable": True},
                        ]},
                    ], [{"id": "raw-contact-account", "fromTable": "raw-contact", "fromColumn": "raw-contact-account", "toTable": "raw-account", "toColumn": "raw-account-id", "cardinality": "N : 1"}]),
                    **silver_layers(layer([
                        {"id": "dim-customer", "name": "dim_customer", "description": "Validated and deduplicated customer records.", "x": 100, "y": 65, "columns": [
                            {"id": "customer-key", "name": "customer_key", "type": "INTEGER", "pk": True, "fk": False, "nullable": False},
                            {"id": "email", "name": "email", "type": "VARCHAR", "pk": False, "fk": False, "nullable": False},
                            {"id": "account-id", "name": "account_id", "type": "VARCHAR", "pk": False, "fk": True, "nullable": True},
                        ]},
                    ])),
                    "gold": layer([
                        {"id": "customer-360", "name": "customer_360", "description": "Unified customer profile for analytics.", "x": 100, "y": 65, "columns": [
                            {"id": "customer-id", "name": "customer_id", "type": "INTEGER", "pk": True, "fk": False, "nullable": False},
                            {"id": "lifetime-value", "name": "lifetime_value", "type": "DECIMAL", "pk": False, "fk": False, "nullable": True},
                        ]},
                    ]),
                },
            },
            {
                "id": order_id,
                "name": "Orders",
                "source": "Shopify",
                "description": "Order lifecycle and fulfillment data",
                "layers": {
                    "bronze": layer([
                        {"id": "raw-order", "name": "raw_order", "description": "Order events as received from Shopify.", "x": 55, "y": 60, "columns": [
                            {"id": "raw-order-id", "name": "id", "type": "VARCHAR", "pk": True, "fk": False, "nullable": False},
                            {"id": "raw-order-customer", "name": "customer_id", "type": "VARCHAR", "pk": False, "fk": False, "nullable": True},
                            {"id": "raw-order-total", "name": "total_price", "type": "DECIMAL", "pk": False, "fk": False, "nullable": True},
                        ]},
                    ]),
                    **silver_layers(),
                    "gold": layer(),
                },
            },
            {
                "id": product_id,
                "name": "Product",
                "source": "Product catalog",
                "description": "Product catalog and inventory",
                "layers": {"bronze": layer(), **silver_layers(), "gold": layer()},
            },
        ]
    }


def initialize_database():
    connection, placeholder, _ = connect()
    try:
        connection.execute("CREATE TABLE IF NOT EXISTS architecture_state (id INTEGER PRIMARY KEY, document TEXT NOT NULL)")
        connection.execute(
            "CREATE TABLE IF NOT EXISTS architecture_versions ("
            "id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, "
            "document TEXT NOT NULL, created_at TEXT NOT NULL)"
        )
        connection.execute(
            "INSERT INTO architecture_state (id, document) VALUES (1, " + placeholder + ") ON CONFLICT (id) DO NOTHING",
            (json.dumps(initial_document()),),
        )
        row = connection.execute("SELECT document FROM architecture_state WHERE id = 1").fetchone()
        original_document = json.loads(row[0])
        normalized_document = normalize_document(json.loads(row[0]))
        if normalized_document != original_document:
            connection.execute(
                "UPDATE architecture_state SET document = " + placeholder + " WHERE id = 1",
                (json.dumps(normalized_document, ensure_ascii=False),),
            )
        connection.commit()
    finally:
        connection.close()


def build_sttm_workbook(document):
    workbook = Workbook()
    overview = workbook.active
    overview.title = "Overview"
    mappings = workbook.create_sheet("Column Mappings")
    catalog = workbook.create_sheet("Table & Column Catalog")

    header_fill = PatternFill("solid", fgColor="30343D")
    header_font = Font(color="FFFFFF", bold=True)
    title_font = Font(size=16, bold=True, color="30343D")
    section_font = Font(bold=True, color="30343D")

    def safe_value(value):
        if value is None:
            return ""
        if isinstance(value, str) and value.startswith(("=", "+", "-", "@")):
            return "'" + value
        return value

    def write_header(sheet, headers):
        sheet.append(headers)
        for cell in sheet[1]:
            cell.fill = header_fill
            cell.font = header_font
            cell.alignment = Alignment(vertical="center", wrap_text=True)
        sheet.row_dimensions[1].height = 32
        sheet.freeze_panes = "A2"
        sheet.auto_filter.ref = f"A1:{get_column_letter(len(headers))}1"

    def finish_sheet(sheet, widths):
        for index, width in enumerate(widths, start=1):
            sheet.column_dimensions[get_column_letter(index)].width = width
        for row in sheet.iter_rows(min_row=2):
            for cell in row:
                cell.alignment = Alignment(vertical="top", wrap_text=True)

    layer_labels = {
        "bronze": "Bronze",
        "silver_standardized": "Silver standardized",
        "silver_integrated": "Silver integrated",
        "gold": "Gold",
    }
    layer_order = ("bronze", "silver_standardized", "silver_integrated", "gold")
    domains_by_id = {domain["id"]: domain for domain in document["domains"]}
    table_index = {}
    table_counts = {layer: 0 for layer in layer_order}
    column_count = 0
    relationship_count = 0
    for domain in document["domains"]:
        for layer in layer_order:
            layer_data = domain["layers"][layer]
            table_counts[layer] += len(layer_data["tables"])
            relationship_count += len(layer_data["relationships"])
            for table in layer_data["tables"]:
                table_index[(domain["id"], layer, table["id"])] = (domain, table)
                column_count += len(table["columns"])

    overview["A1"] = "Medallion Studio — STTM Export"
    overview["A1"].font = title_font
    overview.merge_cells("A1:D1")
    overview["A3"] = "Exported at (UTC)"
    overview["B3"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    overview["A4"] = "Scope"
    overview["B4"] = "Current saved architecture"
    overview["A6"] = "Architecture summary"
    overview["A6"].font = section_font
    overview["A7"] = "Metric"
    overview["B7"] = "Count"
    for cell in overview[7][:2]:
        cell.fill = header_fill
        cell.font = header_font
    for row_index, (label, count) in enumerate([
        ("Domains", len(document["domains"])),
        ("Tables", sum(table_counts.values())),
        ("Columns", column_count),
        ("ERD relationships (not column lineage)", relationship_count),
    ], start=8):
        overview.cell(row_index, 1, label)
        overview.cell(row_index, 2, count)
    overview["A14"] = "Layer"
    overview["B14"] = "Tables"
    for cell in overview[14][:2]:
        cell.fill = header_fill
        cell.font = header_font
    for row_index, layer in enumerate(layer_order, start=15):
        overview.cell(row_index, 1, layer_labels[layer])
        overview.cell(row_index, 2, table_counts[layer])
    overview["D6"] = "How to read this workbook"
    overview["D6"].font = section_font
    overview["D7"] = "Column Mappings contains one row per source-column mapping. Table-level lineage is shown when a source table is selected without a specific source column. Target columns with no recorded source are marked Unmapped."
    overview["D7"].alignment = Alignment(wrap_text=True, vertical="top")
    overview["D9"] = "The catalog includes all domains and layers. ERD relationship definitions are separate from source-to-target column lineage."
    overview["D9"].alignment = Alignment(wrap_text=True, vertical="top")
    overview.column_dimensions["A"].width = 38
    overview.column_dimensions["B"].width = 27
    overview.column_dimensions["C"].width = 4
    overview.column_dimensions["D"].width = 75
    overview.row_dimensions[7].height = 24
    overview.row_dimensions[8].height = 56
    overview.row_dimensions[10].height = 38
    overview.freeze_panes = "A7"

    mapping_headers = [
        "Domain", "Source Layer", "Target Layer", "Target Table", "Target Table Description",
        "Target Column", "Target Type", "Target PK", "Target FK", "Target Nullable",
        "Mapping Type", "Source Domain", "Source Layer", "Source Table", "Source Column",
        "Source Type", "Transformation Applied", "Transformation SQL",
    ]
    write_header(mappings, mapping_headers)
    catalog_headers = [
        "Domain", "Layer", "Table", "Table Description", "Column", "Data Type",
        "Primary Key", "Foreign Key", "Nullable", "Column Description", "Source Tables",
        "Source Columns", "Transformation Applied", "Transformation SQL",
    ]
    write_header(catalog, catalog_headers)

    def source_description(reference, include_column=False):
        key = (reference.get("domain_id"), reference.get("layer"), reference.get("table_id"))
        source_entry = table_index.get(key)
        if not source_entry:
            return "", "", "", ""
        source_domain, source_table = source_entry
        source_column = None
        if include_column:
            source_column = next(
                (item for item in source_table["columns"] if item["id"] == reference.get("column_id")),
                None,
            )
        return (
            source_domain["name"],
            layer_labels.get(key[1], key[1]),
            source_table["name"],
            source_column,
        )

    mapping_rows = 0
    for domain in document["domains"]:
        for layer in layer_order[1:]:
            for table in domain["layers"][layer]["tables"]:
                for column in table["columns"]:
                    source_tables = column.get("source_tables", [])
                    source_columns = column.get("source_columns", [])
                    column_table_keys = {
                        (ref.get("domain_id"), ref.get("layer"), ref.get("table_id"))
                        for ref in source_columns
                    }
                    common = [
                        domain["name"], "", layer_labels[layer], table["name"], table.get("description", ""),
                        column["name"], column.get("type", ""), bool(column.get("pk")), bool(column.get("fk")),
                        column.get("nullable", True), "", "", "", "", "", "",
                        column.get("transformation_applied", ""), column.get("transformation_sql", ""),
                    ]
                    if source_columns:
                        for reference in source_columns:
                            source_domain, source_layer, source_table, source_column = source_description(reference, True)
                            values = list(common)
                            values[1] = source_layer
                            values[10] = "Column mapping"
                            values[11:16] = [
                                source_domain, source_layer, source_table,
                                source_column.get("name", "") if source_column else "",
                                source_column.get("type", "") if source_column else "",
                            ]
                            mappings.append([safe_value(value) for value in values])
                            mapping_rows += 1
                    for reference in source_tables:
                        key = (reference.get("domain_id"), reference.get("layer"), reference.get("table_id"))
                        if key in column_table_keys:
                            continue
                        source_domain, source_layer, source_table, _ = source_description(reference)
                        values = list(common)
                        values[1] = source_layer
                        values[10] = "Table-level lineage"
                        values[11:15] = [source_domain, source_layer, source_table, ""]
                        mappings.append([safe_value(value) for value in values])
                        mapping_rows += 1
                    if not source_columns and not source_tables:
                        values = list(common)
                        values[10] = "Unmapped"
                        mappings.append([safe_value(value) for value in values])
                        mapping_rows += 1

    for domain in document["domains"]:
        for layer in layer_order:
            for table in domain["layers"][layer]["tables"]:
                for column in table["columns"]:
                    source_table_labels = []
                    for reference in column.get("source_tables", []):
                        source_domain, source_layer, source_table, _ = source_description(reference)
                        source_table_labels.append(f"{source_domain} / {source_layer} / {source_table}")
                    source_column_labels = []
                    for reference in column.get("source_columns", []):
                        source_domain, source_layer, source_table, source_column = source_description(reference, True)
                        source_column_labels.append(
                            f"{source_domain} / {source_layer} / {source_table} / "
                            f"{source_column.get('name', '') if source_column else ''}"
                        )
                    values = [
                        domain["name"], layer_labels[layer], table["name"], table.get("description", ""),
                        column["name"], column.get("type", ""), bool(column.get("pk")), bool(column.get("fk")),
                        column.get("nullable", True), column.get("description", ""),
                        "; ".join(source_table_labels), "; ".join(source_column_labels),
                        column.get("transformation_applied", ""), column.get("transformation_sql", ""),
                    ]
                    catalog.append([safe_value(value) for value in values])

    finish_sheet(mappings, [22, 23, 23, 26, 34, 24, 16, 12, 12, 15, 23, 22, 23, 26, 24, 16, 40, 50])
    finish_sheet(catalog, [22, 23, 26, 36, 24, 16, 12, 12, 12, 34, 48, 48, 40, 50])
    mappings.auto_filter.ref = f"A1:{get_column_letter(len(mapping_headers))}{max(mapping_rows + 1, 1)}"
    catalog.auto_filter.ref = f"A1:{get_column_letter(len(catalog_headers))}{catalog.max_row}"

    output = io.BytesIO()
    workbook.save(output)
    output.seek(0)
    return output.getvalue()


class Handler(BaseHTTPRequestHandler):
    server_version = "MedallionStudio/1.0"

    def send_json(self, status, value):
        data = json.dumps(value, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/api/export/sttm":
            try:
                connection, _, _ = connect()
                try:
                    row = connection.execute("SELECT document FROM architecture_state WHERE id = 1").fetchone()
                finally:
                    connection.close()
                if row is None:
                    raise RuntimeError("Architecture data has not been initialized.")
                document = normalize_document(json.loads(row[0]))
                validate_document(document)
                data = build_sttm_workbook(document)
                self.send_response(200)
                self.send_header("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
                self.send_header("Content-Disposition", 'attachment; filename="medallion-sttm-export.xlsx"')
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(data)
            except Exception as error:
                self.send_json(500, {"error": str(error)})
            return
        if path == "/api/architecture":
            try:
                connection, placeholder, dialect = connect()
                try:
                    row = connection.execute("SELECT document FROM architecture_state WHERE id = 1").fetchone()
                finally:
                    connection.close()
                if row is None:
                    raise RuntimeError("Architecture data has not been initialized.")
                document = normalize_document(json.loads(row[0]))
                document["storage"] = dialect
                self.send_json(200, document)
            except Exception as error:
                self.send_json(500, {"error": str(error)})
            return
        if path == "/api/versions":
            try:
                connection, _, _ = connect()
                try:
                    rows = connection.execute(
                        "SELECT id, name, description, document, created_at "
                        "FROM architecture_versions ORDER BY created_at DESC, id DESC"
                    ).fetchall()
                finally:
                    connection.close()
                versions = []
                for version_id, name, description, document_json, created_at in rows:
                    document = json.loads(document_json)
                    tables = [
                        table
                        for domain in document["domains"]
                        for layer in domain["layers"].values()
                        for table in layer["tables"]
                    ]
                    relationships = [
                        relationship
                        for domain in document["domains"]
                        for layer in domain["layers"].values()
                        for relationship in layer["relationships"]
                    ]
                    versions.append({
                        "id": version_id,
                        "name": name,
                        "description": description,
                        "created_at": created_at,
                        "domain_count": len(document["domains"]),
                        "table_count": len(tables),
                        "relationship_count": len(relationships),
                    })
                self.send_json(200, {"versions": versions})
            except Exception as error:
                self.send_json(500, {"error": str(error)})
            return
        relative = "index.html" if path == "/" else path.lstrip("/")
        target = (ROOT / relative).resolve()
        if not target.is_relative_to(ROOT) or not target.is_file():
            self.send_error(404)
            return
        content_type = "text/html; charset=utf-8" if target.suffix == ".html" else "text/css; charset=utf-8" if target.suffix == ".css" else "application/javascript; charset=utf-8" if target.suffix == ".js" else "application/octet-stream"
        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    def do_PUT(self):
        if urlparse(self.path).path != "/api/architecture":
            self.send_error(404)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > 5_000_000:
                self.send_json(413, {"error": "Request must contain architecture JSON under 5 MB."})
                return
            document = normalize_document(json.loads(self.rfile.read(length)))
            validate_document(document)
            connection, placeholder, _ = connect()
            try:
                connection.execute(
                    "UPDATE architecture_state SET document = " + placeholder + " WHERE id = 1",
                    (json.dumps(document, ensure_ascii=False),),
                )
                connection.commit()
            finally:
                connection.close()
            self.send_json(200, {"ok": True})
        except (ValueError, TypeError, KeyError) as error:
            self.send_json(400, {"error": str(error)})
        except Exception as error:
            self.send_json(500, {"error": str(error)})

    def do_POST(self):
        path = urlparse(self.path).path
        if path == "/api/versions":
            try:
                payload = self.read_json_body()
                name_value = payload.get("name", "")
                description_value = payload.get("description", "")
                if not isinstance(name_value, str) or not isinstance(description_value, str):
                    raise ValueError("Version name and notes must be text.")
                name = name_value.strip()
                description = description_value.strip()
                if not name or len(name) > 80:
                    raise ValueError("Version name must be between 1 and 80 characters.")
                if len(description) > 500:
                    raise ValueError("Version notes must be 500 characters or fewer.")
                connection, placeholder, _ = connect()
                version_id = uuid4().hex
                created_at = datetime.now(timezone.utc).isoformat()
                try:
                    row = connection.execute("SELECT document FROM architecture_state WHERE id = 1").fetchone()
                    if row is None:
                        raise RuntimeError("Architecture data has not been initialized.")
                    document = normalize_document(json.loads(row[0]))
                    validate_document(document)
                    document_json = json.dumps(document, ensure_ascii=False)
                    connection.execute(
                        "INSERT INTO architecture_versions (id, name, description, document, created_at) "
                        "VALUES (" + ", ".join([placeholder] * 5) + ")",
                        (version_id, name, description, document_json, created_at),
                    )
                    connection.commit()
                finally:
                    connection.close()
                self.send_json(201, {"id": version_id, "name": name, "created_at": created_at})
            except (ValueError, TypeError, KeyError) as error:
                self.send_json(400, {"error": str(error)})
            except Exception as error:
                self.send_json(500, {"error": str(error)})
            return

        match = re.fullmatch(r"/api/versions/([a-fA-F0-9]+)/restore", path)
        if match:
            version_id = match.group(1)
            connection = None
            try:
                connection, placeholder, _ = connect()
                row = connection.execute(
                    "SELECT document FROM architecture_versions WHERE id = " + placeholder,
                    (version_id,),
                ).fetchone()
                if row is None:
                    self.send_json(404, {"error": "Version not found."})
                    return
                document = normalize_document(json.loads(row[0]))
                validate_document(document)
                connection.execute(
                    "UPDATE architecture_state SET document = " + placeholder + " WHERE id = 1",
                    (json.dumps(document, ensure_ascii=False),),
                )
                connection.commit()
                self.send_json(200, {"architecture": document})
            except (ValueError, TypeError, KeyError) as error:
                if connection:
                    connection.rollback()
                self.send_json(500, {"error": str(error)})
            except Exception as error:
                if connection:
                    connection.rollback()
                self.send_json(500, {"error": str(error)})
            finally:
                if connection:
                    connection.close()
            return

        self.send_error(404)

    def read_json_body(self):
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > 5_000_000:
            raise ValueError("Request must contain JSON under 5 MB.")
        payload = json.loads(self.rfile.read(length))
        if not isinstance(payload, dict):
            raise ValueError("Request body must be a JSON object.")
        return payload

    def log_message(self, format_string, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), format_string % args))


def normalize_document(document):
    if not isinstance(document, dict) or not isinstance(document.get("domains"), list):
        return document
    for domain in document["domains"]:
        layers = domain.get("layers") if isinstance(domain, dict) else None
        if not isinstance(layers, dict):
            continue
        legacy_silver = layers.pop("silver", None)
        if legacy_silver is not None:
            standardized = layers.get("silver_standardized")
            if standardized is None:
                layers["silver_standardized"] = legacy_silver
            elif isinstance(standardized, dict) and isinstance(legacy_silver, dict):
                existing_tables = {table.get("id") for table in standardized.get("tables", []) if isinstance(table, dict)}
                existing_relationships = {relation.get("id") for relation in standardized.get("relationships", []) if isinstance(relation, dict)}
                standardized.setdefault("tables", []).extend(
                    table for table in legacy_silver.get("tables", [])
                    if not isinstance(table, dict) or table.get("id") not in existing_tables
                )
                standardized.setdefault("relationships", []).extend(
                    relation for relation in legacy_silver.get("relationships", [])
                    if not isinstance(relation, dict) or relation.get("id") not in existing_relationships
                )
        layers.setdefault("silver_standardized", {"tables": [], "relationships": []})
        layers.setdefault("silver_integrated", {"tables": [], "relationships": []})
    return document


def validate_document(document):
    if not isinstance(document, dict) or not isinstance(document.get("domains"), list):
        raise ValueError("Architecture must contain a domains list.")
    if len(document["domains"]) > 500:
        raise ValueError("Architecture cannot contain more than 500 domains.")
    domain_ids = set()
    table_index = {}
    for domain in document["domains"]:
        if not isinstance(domain, dict) or not domain.get("id") or not domain.get("name"):
            raise ValueError("Every domain must have an id and name.")
        if domain["id"] in domain_ids:
            raise ValueError("Domain ids must be unique.")
        domain_ids.add(domain["id"])
        layers = domain.get("layers")
        if not isinstance(layers, dict):
            raise ValueError("Every domain must define its layers.")
        for layer_name in ("bronze", "silver_standardized", "silver_integrated", "gold"):
            layer = layers.get(layer_name)
            if not isinstance(layer, dict) or not isinstance(layer.get("tables"), list) or not isinstance(layer.get("relationships"), list):
                raise ValueError("Every domain needs tables and relationships for Bronze, Silver standardized, Silver integrated, and Gold.")
            if len(layer["tables"]) > 2000:
                raise ValueError("A layer cannot contain more than 2,000 tables.")
            table_ids = set()
            for table in layer["tables"]:
                if not isinstance(table, dict) or not table.get("id") or not table.get("name") or not isinstance(table.get("columns"), list):
                    raise ValueError("Every table must have an id, name, and columns list.")
                if table["id"] in table_ids:
                    raise ValueError("Table ids must be unique within a layer.")
                table_ids.add(table["id"])
                column_ids = set()
                for column in table["columns"]:
                    if not isinstance(column, dict) or not column.get("id"):
                        raise ValueError("Every column must have an id.")
                    if column["id"] in column_ids:
                        raise ValueError("Column ids must be unique within a table.")
                    column_ids.add(column["id"])
                    if "transformation_sql" in column and not isinstance(column["transformation_sql"], str):
                        raise ValueError("Column transformation_sql must be text.")
                table_index[(domain["id"], layer_name, table["id"])] = (table, column_ids)
            for relation in layer["relationships"]:
                if not isinstance(relation, dict) or relation.get("fromTable") not in table_ids or relation.get("toTable") not in table_ids:
                    raise ValueError("Relationships must point to tables in their layer.")
    layer_order = ("bronze", "silver_standardized", "silver_integrated", "gold")
    for domain in document["domains"]:
        for layer_name in layer_order:
            for table in domain["layers"][layer_name]["tables"]:
                for column in table["columns"]:
                    source_tables = column.get("source_tables", [])
                    source_columns = column.get("source_columns", [])
                    if not isinstance(source_tables, list) or not isinstance(source_columns, list):
                        raise ValueError("Column source_tables and source_columns must be lists.")
                    source_table_keys = set()
                    for reference in source_tables:
                        if not isinstance(reference, dict):
                            raise ValueError("Source table references must be objects.")
                        key = (reference.get("domain_id"), reference.get("layer"), reference.get("table_id"))
                        if not all(isinstance(part, str) and part for part in key) or key[1] not in layer_order:
                            raise ValueError("Source table references need a domain, valid layer, and table id.")
                        if layer_order.index(key[1]) > layer_order.index(layer_name):
                            raise ValueError("Source tables must be in the current or a preceding layer.")
                        if key == (domain["id"], layer_name, table["id"]):
                            raise ValueError("A column cannot use its own table as a source table.")
                        if key not in table_index:
                            raise ValueError("A source table does not exist in the architecture.")
                        if key in source_table_keys:
                            raise ValueError("Source table references cannot be duplicated.")
                        source_table_keys.add(key)
                    source_column_keys = set()
                    for reference in source_columns:
                        if not isinstance(reference, dict):
                            raise ValueError("Source column references must be objects.")
                        key = (reference.get("domain_id"), reference.get("layer"), reference.get("table_id"))
                        column_id = reference.get("column_id")
                        if not all(isinstance(part, str) and part for part in key) or not isinstance(column_id, str) or not column_id:
                            raise ValueError("Source column references need a domain, layer, table id, and column id.")
                        if key[1] not in layer_order or layer_order.index(key[1]) > layer_order.index(layer_name):
                            raise ValueError("Source columns must be in the current or a preceding layer.")
                        source = table_index.get(key)
                        if source is None or column_id not in source[1]:
                            raise ValueError("A source column does not exist in the architecture.")
                        if key not in source_table_keys:
                            raise ValueError("Every source column must also be listed in source_tables.")
                        column_key = (*key, column_id)
                        if column_key in source_column_keys:
                            raise ValueError("Source column references cannot be duplicated.")
                        source_column_keys.add(column_key)


if __name__ == "__main__":
    initialize_database()
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "8000"))
    print("Medallion Studio running at http://%s:%s" % (host, port))
    ThreadingHTTPServer((host, port), Handler).serve_forever()
