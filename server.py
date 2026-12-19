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
from urllib.parse import parse_qs, urlparse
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
                "source_systems": ["Salesforce"],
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
                "source_systems": ["Shopify"],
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
                "source_systems": ["Product catalog"],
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


DEFAULT_LAYER_NAMES = {
    "bronze": "Bronze",
    "silver_standardized": "Silver standardized",
    "silver_integrated": "Silver integrated",
    "gold": "Gold",
    "use_case": "Use cases",
}


def ordered_layers(document):
    custom_layers = [layer for layer in document.get("layer_names", {}) if layer not in DEFAULT_LAYER_NAMES]
    domain_order = document.get("domain_layer_order", ["bronze", "silver_standardized", "silver_integrated", *custom_layers])
    return [*domain_order, "gold", "use_case"]


def build_sttm_workbook(document):
    workbook = Workbook()
    layer_labels = {**DEFAULT_LAYER_NAMES, **document.get("layer_names", {})}
    layer_order = ordered_layers(document)
    has_use_cases = bool(document.get("use_cases"))
    if not has_use_cases:
        layer_order.remove("use_case")
    headers = [
        "domain", "data_product", "layer", "source_system", "table_name", "table_description", "column_name", "data_type",
        "column_description", "is_primary_key", "is_foreign_key", "is_cde", "is_nullable",
        "source_tables", "source_columns", "transformation_applied", "transformation_sql",
    ]
    containers = [*document["domains"], *document.get("data_products", []), *document.get("use_cases", [])]
    containers_by_id = {container["id"]: container for container in containers}
    tables_by_reference = {}
    for container in containers:
        for layer in layer_order:
            for table in container.get("layers", {}).get(layer, {}).get("tables", []):
                tables_by_reference[(container["id"], layer, table["id"])] = (container, table)

    def reference_label(reference, column=None):
        key = (reference["domain_id"], reference["layer"], reference["table_id"])
        source_domain = containers_by_id.get(reference["domain_id"])
        source_entry = tables_by_reference.get(key)
        if not source_domain or not source_entry:
            return ""
        source_table = source_entry[1]
        label = f"{source_domain['name']} / {reference['layer']} / {source_table['name']}"
        if column:
            source_column = next(
                (item for item in source_table["columns"] if item["id"] == reference["column_id"]),
                None,
            )
            if not source_column:
                return ""
            label += f" / {source_column['name']}"
        return label

    product_ids = {product["id"] for product in document.get("data_products", [])}
    widths = [22, 30, 24, 24, 26, 38, 26, 18, 38, 16, 16, 15, 15, 60, 60, 42, 60]
    use_case_ids = {case["id"] for case in document.get("use_cases", [])}
    output_ids = product_ids | use_case_ids
    if has_use_cases:
        headers.append("use_case")
        widths.append(30)
    workbook.remove(workbook.active)
    sheet_names = set()
    for layer in layer_order:
        label = re.sub(r"[\[\]:*?/\\]", "_", layer_labels[layer]).strip("'") or "Layer"
        title = label[:31].rstrip("'")
        suffix = 2
        while title.lower() in sheet_names:
            tail = f" ({suffix})"
            title = label[:31 - len(tail)] + tail
            suffix += 1
        sheet_names.add(title.lower())
        sheet = workbook.create_sheet(title)
        sheet.append(headers)
        for cell in sheet[1]:
            cell.fill = PatternFill("solid", fgColor="30343D")
            cell.font = Font(color="FFFFFF", bold=True)
            cell.alignment = Alignment(vertical="center", wrap_text=True)
        sheet.row_dimensions[1].height = 32
        sheet.freeze_panes = "A2"
        for index, width in enumerate(widths, start=1):
            sheet.column_dimensions[get_column_letter(index)].width = width

        for domain in containers:
            for table in domain.get("layers", {}).get(layer, {}).get("tables", []):
                for column in table["columns"]:
                    values = [
                        "" if domain["id"] in output_ids else domain["name"],
                        domain["name"] if domain["id"] in product_ids else "",
                        layer,
                        table.get("source_system", "") if layer == "bronze" else "",
                        table["name"],
                        table.get("description", ""),
                        column["name"],
                        column.get("type", ""),
                        column.get("description", ""),
                        str(bool(column.get("pk", False))).lower(),
                        str(bool(column.get("fk", False))).lower(),
                        str(bool(column.get("cde", False))).lower(),
                        str(bool(column.get("nullable", True))).lower(),
                        "; ".join(
                            reference_label(reference)
                            for reference in column.get("source_tables", [])
                        ),
                        "; ".join(
                            reference_label(reference, column=True)
                            for reference in column.get("source_columns", [])
                        ),
                        column.get("transformation_applied", ""),
                        column.get("transformation_sql", ""),
                    ]
                    if has_use_cases:
                        values.append(domain["name"] if domain["id"] in use_case_ids else "")
                    sheet.append(["" if value is None else value for value in values])

        sheet.auto_filter.ref = f"A1:{get_column_letter(len(headers))}{sheet.max_row}"
        for row in sheet.iter_rows(min_row=2):
            for cell in row:
                cell.alignment = Alignment(vertical="top", wrap_text=True)
                if isinstance(cell.value, str):
                    cell.data_type = "s"

    output = io.BytesIO()
    workbook.save(output)
    output.seek(0)
    return output.getvalue()


def search_fields(record, excluded=()):
    fields = {}
    for key, value in record.items():
        if key in excluded or value is None or value == "" or value == [] or value == {}:
            continue
        fields[key] = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    return fields


def architecture_search_records(document):
    labels = {**DEFAULT_LAYER_NAMES, **document.get("layer_names", {})}
    for layer in ordered_layers(document):
        yield "Layer", labels[layer], "", {"layer": layer}, {"name": labels[layer], "id": layer}
    domains = {domain["id"]: domain["name"] for domain in document["domains"]}
    products = {product["id"]: product["name"] for product in document.get("data_products", [])}
    containers = [*document["domains"], *document.get("data_products", []), *document.get("use_cases", [])]
    for container in containers:
        name = container["name"]
        kind = "Use case" if "product_ids" in container else "Data product" if "domain_ids" in container else "Domain"
        target = {"container": container["id"], "product": kind == "Data product"}
        fields = search_fields(container, ("layers",))
        if target["product"]:
            fields["source_domains"] = ", ".join(domains.get(key, key) for key in container["domain_ids"])
        if kind == "Use case":
            target["layer"] = "use_case"
            fields["source_products"] = ", ".join(products.get(key, key) for key in container["product_ids"])
        yield kind, name, "", target, fields
        for layer, model in container["layers"].items():
            layer_target = {**target, "layer": layer}
            context = f"{name} / {labels.get(layer, layer)}"
            tables_by_id = {table["id"]: table for table in model["tables"]}
            for table in model["tables"]:
                table_target = {**layer_target, "table": table["id"]}
                yield "Table", table["name"], context, table_target, search_fields(table, ("columns",))
                for column in table["columns"]:
                    yield "Column", column["name"], f"{context} / {table['name']}", {
                        **table_target, "column": column["id"],
                    }, search_fields(column)
            for relation in model["relationships"]:
                source = tables_by_id.get(relation.get("fromTable"), {})
                destination = tables_by_id.get(relation.get("toTable"), {})
                def endpoint(table, column_id):
                    column = next((item for item in table.get("columns", []) if item["id"] == column_id), {})
                    return ".".join(part for part in (table.get("name"), column.get("name")) if part)
                title = f"{endpoint(source, relation.get('fromColumn'))} → {endpoint(destination, relation.get('toColumn'))}"
                yield "Relationship", title, context, {
                    **layer_target, "table": relation.get("fromTable"), "relationship": relation["id"],
                }, search_fields(relation)


def architecture_search(connection, query, offset):
    row = connection.execute("SELECT document FROM architecture_state WHERE id = 1").fetchone()
    if not row:
        return {"total": 0, "results": []}
    document = normalize_document(json.loads(row[0]))
    phrase = query.casefold()
    terms = tuple(dict.fromkeys(phrase.split()))
    matches = []

    for kind, title, context, target, fields in architecture_search_records(document):
        title_key = title.casefold()
        fields_key = [(field, value, value.casefold()) for field, value in fields.items()]
        haystack = " ".join([title_key, kind.casefold(), context.casefold(),
                             *(f"{field} {value}" for field, _, value in fields_key)])
        if not all(term in haystack for term in terms):
            continue
        content = [(field, value, folded) for field, value, folded in fields_key
                   if any(term in folded or term in field.casefold() for term in terms)]
        content.sort(key=lambda item: (phrase in item[2], sum(term in item[2] for term in terms)), reverse=True)
        snippets = []
        for field, value, folded in content[:3]:
            positions = [folded.find(term) for term in terms if term in folded]
            start = max(0, min(positions, default=0) - 45)
            snippet = ("…" if start else "") + value[start:start + 180]
            snippets.append({"field": field, "value": snippet + ("…" if len(value) > start + 180 else "")})
        score = (title_key == phrase, title_key.startswith(phrase), phrase in title_key,
                 sum(term in title_key for term in terms))
        matches.append((score, {
            "kind": kind, "title": title, "context": context, "target": target,
            "snippets": snippets,
        }))

    matches.sort(key=lambda item: item[0], reverse=True)
    return {"total": len(matches), "results": [item[1] for item in matches[offset:offset + 25]]}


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
        if path == "/api/search":
            try:
                params = parse_qs(urlparse(self.path).query)
                query = params.get("q", [""])[0].strip()
                offset = int(params.get("offset", ["0"])[0])
                if len(query) > 120 or offset < 0:
                    raise ValueError("Invalid search parameters.")
                if not query:
                    self.send_json(200, {"results": [], "total": 0})
                    return
                connection, _, _ = connect()
                try:
                    result = architecture_search(connection, query, offset)
                finally:
                    connection.close()
                self.send_json(200, result)
            except ValueError as error:
                self.send_json(400, {"error": str(error)})
            except Exception as error:
                self.log_error("Architecture search failed: %s", error)
                self.send_json(500, {"error": "Architecture search failed. Check the application server log for details."})
            return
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
                    if row is None:
                        raise RuntimeError("Architecture data has not been initialized.")
                    document = normalize_document(json.loads(row[0]))
                    if not document.get("restored_version"):
                        version = connection.execute(
                            "SELECT id, name FROM architecture_versions WHERE document = " + placeholder +
                            " ORDER BY created_at DESC, id DESC LIMIT 1",
                            (row[0],),
                        ).fetchone()
                        if version:
                            document["restored_version"] = {"id": version[0], "name": version[1]}
                finally:
                    connection.close()
                document["storage"] = dialect
                self.send_json(200, document)
            except Exception as error:
                self.send_json(500, {"error": str(error)})
            return
        snapshot = re.fullmatch(r"/api/versions/([a-fA-F0-9]+)", path)
        if snapshot:
            try:
                connection, placeholder, _ = connect()
                try:
                    row = connection.execute(
                        "SELECT document FROM architecture_versions WHERE id = " + placeholder,
                        (snapshot.group(1),),
                    ).fetchone()
                finally:
                    connection.close()
                if row is None:
                    self.send_json(404, {"error": "Saved version not found."})
                    return
                self.send_json(200, normalize_document(json.loads(row[0])))
            except Exception as error:
                self.log_error("Could not read saved version: %s", error)
                self.send_json(500, {"error": "Could not read the saved version."})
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
                    document = normalize_document(document)
                    containers = [*document["domains"], *document.get("data_products", []), *document.get("use_cases", [])]
                    tables = [
                        table
                        for container in containers
                        for layer in container["layers"].values()
                        for table in layer["tables"]
                    ]
                    relationships = [
                        relationship
                        for container in containers
                        for layer in container["layers"].values()
                        for relationship in layer["relationships"]
                    ]
                    versions.append({
                        "id": version_id,
                        "name": name,
                        "description": description,
                        "created_at": created_at,
                        "domain_count": len(document["domains"]),
                        "data_product_count": len(document.get("data_products", [])),
                        "use_case_count": len(document.get("use_cases", [])),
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
                    document.pop("restored_version", None)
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
                    "SELECT document, name FROM architecture_versions WHERE id = " + placeholder,
                    (version_id,),
                ).fetchone()
                if row is None:
                    self.send_json(404, {"error": "Version not found."})
                    return
                document = normalize_document(json.loads(row[0]))
                validate_document(document)
                document["restored_version"] = {"id": version_id, "name": row[1]}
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
        if not isinstance(domain, dict):
            continue
        source_systems = domain.get("source_systems")
        if source_systems is None:
            legacy_source = domain.get("source", "")
            source_systems = re.split(r"[,\r\n]+", legacy_source) if isinstance(legacy_source, str) else []
        elif isinstance(source_systems, str):
            source_systems = re.split(r"[,\r\n]+", source_systems)
        if isinstance(source_systems, list):
            domain["source_systems"] = list(dict.fromkeys(
                item.strip() for item in source_systems if isinstance(item, str) and item.strip()
            ))
            domain["source"] = ", ".join(domain["source_systems"])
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
        domain_order = document.get("domain_layer_order")
        for layer in ("silver_standardized", "silver_integrated"):
            if not isinstance(domain_order, list) or layer in domain_order:
                layers.setdefault(layer, {"tables": [], "relationships": []})
        layers.setdefault("gold", {"tables": [], "relationships": []})
        if isinstance(layers.get("bronze"), dict) and domain.get("source_systems"):
            default_source = domain["source_systems"][0]
            for table in layers["bronze"].get("tables", []):
                if isinstance(table, dict) and not table.get("source_system"):
                    table["source_system"] = default_source
    data_products = document.setdefault("data_products", [])
    if not isinstance(data_products, list):
        return document
    use_cases = document.setdefault("use_cases", [])
    if not isinstance(use_cases, list):
        return document
    used_ids = {
        container["id"]
        for container in [*document["domains"], *data_products, *use_cases]
        if isinstance(container, dict) and isinstance(container.get("id"), str)
    }
    used_product_names = {
        product["name"].strip().casefold()
        for product in data_products
        if isinstance(product, dict) and isinstance(product.get("name"), str) and product["name"].strip()
    }
    migrated_ids = {}
    for domain in document["domains"]:
        if not isinstance(domain, dict) or not isinstance(domain.get("id"), str):
            continue
        layers = domain.get("layers")
        gold = layers.get("gold") if isinstance(layers, dict) else None
        if not isinstance(gold, dict) or not (gold.get("tables") or gold.get("relationships")):
            continue
        product_id = f"migrated-gold-{domain['id']}"
        suffix = 2
        while product_id in used_ids:
            product_id = f"migrated-gold-{domain['id']}-{suffix}"
            suffix += 1
        used_ids.add(product_id)
        base_name = f"{domain.get('name', 'Domain')} Gold"
        product_name = base_name
        suffix = 2
        while product_name.strip().casefold() in used_product_names:
            product_name = f"{base_name} ({suffix})"
            suffix += 1
        used_product_names.add(product_name.strip().casefold())
        data_products.append({
            "id": product_id,
            "name": product_name,
            "description": "Migrated from this domain's former Gold layer.",
            "domain_ids": [domain["id"]],
            "layers": {"gold": gold},
        })
        layers["gold"] = {"tables": [], "relationships": []}
        migrated_ids[domain["id"]] = product_id

    if migrated_ids:
        for container in [*document["domains"], *data_products, *use_cases]:
            layers = container.get("layers") if isinstance(container, dict) else None
            if not isinstance(layers, dict):
                continue
            for layer in layers.values():
                if not isinstance(layer, dict):
                    continue
                for table in layer.get("tables", []):
                    if not isinstance(table, dict):
                        continue
                    for column in table.get("columns", []):
                        if not isinstance(column, dict):
                            continue
                        for field in ("source_tables", "source_columns"):
                            references = column.get(field, [])
                            if not isinstance(references, list):
                                continue
                            for reference in references:
                                if isinstance(reference, dict) and reference.get("layer") == "gold":
                                    reference["domain_id"] = migrated_ids.get(
                                        reference.get("domain_id"),
                                        reference.get("domain_id"),
                                    )
    for container in [*document["domains"], *data_products, *use_cases]:
        layers = container.get("layers") if isinstance(container, dict) else None
        if not isinstance(layers, dict):
            continue
        for layer in layers.values():
            relations = layer.get("relationships") if isinstance(layer, dict) else None
            if not isinstance(relations, list):
                continue
            pairs = set()
            unique = []
            for relation in relations:
                if isinstance(relation, dict):
                    source = (relation.get("fromTable"), relation.get("fromColumn"))
                    target = (relation.get("toTable"), relation.get("toColumn"))
                    if all(isinstance(value, str) and value for value in (*source, *target)):
                        pair = frozenset((source, target))
                        if pair in pairs:
                            continue
                        pairs.add(pair)
                unique.append(relation)
            layer["relationships"] = unique
    return document


def check_transform_keys(record, required, optional=()):
    unknown = record.keys() - set(required) - set(optional)
    missing = set(required) - record.keys()
    if unknown:
        raise ValueError(f"Unknown transformation field {sorted(unknown)[0]!r}.")
    if missing:
        raise ValueError(f"Missing transformation field {sorted(missing)[0]!r}.")


def transformation_sources(steps):
    """Validate the operation tree and expose its references to normal lineage checks."""
    if not isinstance(steps, list):
        raise ValueError("Transformation steps must be a list.")
    available, sources, aliases, seen = {}, {}, set(), set()
    for step in steps:
        if not isinstance(step, dict) or not isinstance(step.get("note", ""), str):
            raise ValueError("Invalid transformation step or description.")
        key, kind = step.get("id"), step.get("kind")
        if not isinstance(key, str) or not key.strip() or key in seen:
            raise ValueError("Transformation steps need unique ids.")
        seen.add(key)
        fields = ("alias", "ref") if kind == "SOURCE" else ("inputs", "conditions")
        check_transform_keys(step, ("id", "kind", *fields), ("note",))
        if kind == "SOURCE":
            alias = step.get("alias")
            if (not isinstance(alias, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]*", alias)
                    or alias.lower() in aliases or not isinstance(step.get("ref"), dict)):
                raise ValueError("Each source needs a table and a unique SQL alias.")
            check_transform_keys(step["ref"], ("domain_id", "layer", "table_id"))
            aliases.add(alias.lower())
            sources[key] = {"source_tables": [step["ref"]], "source_columns": []}
            available[key] = {key}
            continue
        inputs, conditions = step.get("inputs"), step.get("conditions")
        if (kind not in ("INNER", "LEFT", "RIGHT", "FULL", "FILTER")
                or not isinstance(inputs, list) or len(inputs) != (1 if kind == "FILTER" else 2)
                or not isinstance(conditions, list) or not conditions):
            raise ValueError("Invalid transformation operation, inputs or conditions.")
        branches = []
        for item in inputs:
            if not isinstance(item, str) or item not in available:
                raise ValueError("Each input must be an unused earlier step.")
            branches.append(available.pop(item))
        for condition in conditions:
            if not isinstance(condition, dict) or condition.get("logic") not in ("AND", "OR"):
                raise ValueError("Invalid transformation condition.")
            if "sql" in condition:
                check_transform_keys(condition, ("logic", "sql"))
                if not isinstance(condition["sql"], str) or not condition["sql"].strip():
                    raise ValueError("Enter a SQL predicate.")
                continue
            if kind == "FILTER":
                raise ValueError("Filters require a SQL predicate.")
            check_transform_keys(condition, ("logic", "left", "right"))
            for field, branch in zip(("left", "right"), branches):
                pair = condition.get(field)
                if (not isinstance(pair, list) or len(pair) != 2 or not all(isinstance(v, str) for v in pair)
                        or pair[0] not in branch):
                    raise ValueError("Select columns from the corresponding join inputs.")
                source = sources[pair[0]]
                column = dict(source["source_tables"][0], column_id=pair[1])
                if column not in source["source_columns"]:
                    source["source_columns"].append(column)
        available[key] = set.union(*branches)
    if len(available) > 1:
        raise ValueError("Connect all transformation steps to one output.")
    return list(sources.values())


def validate_document(document):
    if not isinstance(document, dict) or not isinstance(document.get("domains"), list):
        raise ValueError("Architecture must contain a domains list.")
    if len(document["domains"]) > 500:
        raise ValueError("Architecture cannot contain more than 500 domains.")
    data_products = document.get("data_products", [])
    if not isinstance(data_products, list) or len(data_products) > 500:
        raise ValueError("Architecture cannot contain more than 500 data products.")
    use_cases = document.get("use_cases", [])
    if not isinstance(use_cases, list) or len(use_cases) > 500:
        raise ValueError("Architecture cannot contain more than 500 use cases.")
    layer_names = document.get("layer_names", {})
    if not isinstance(layer_names, dict):
        raise ValueError("Layer names must be an object.")
    for layer_id, name in layer_names.items():
        if (layer_id == "use_case" or layer_id not in DEFAULT_LAYER_NAMES) and not re.fullmatch(
            r"layer-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", layer_id
        ):
            raise ValueError("Invalid layer ID.")
        if not isinstance(name, str) or not name.strip() or len(name) > 80 or re.search(r"[\x00-\x1f]", name):
            raise ValueError("Layer names must contain 1 to 80 characters on a single line.")
    if "domain_layer_order" in document:
        order = document["domain_layer_order"]
        allowed = (set(DEFAULT_LAYER_NAMES) | set(layer_names)) - {"gold", "use_case"}
        if (not isinstance(order, list) or any(not isinstance(layer, str) or layer not in allowed for layer in order)
                or len(order) != len(set(order)) or set(layer_names) - {*order, "gold"}):
            raise ValueError("Domain layer order must list each active domain layer once.")
    layer_order = ordered_layers(document)
    names = {layer: layer_names.get(layer, DEFAULT_LAYER_NAMES.get(layer)) for layer in layer_order if layer != "use_case"}
    if len({name.strip().lower() for name in names.values()}) != len(names):
        raise ValueError("Layer names must be unique.")
    domain_ids = set()
    container_ids = set()
    table_index = {}

    def validate_layer(container, layer_name, layer, source_systems=None):
        if not isinstance(layer, dict) or not isinstance(layer.get("tables"), list) or not isinstance(layer.get("relationships"), list):
            raise ValueError("Every model layer needs tables and relationships.")
        if layer.get("status", "not_started") not in ("not_started", "in_progress", "completed", "being_refactored"):
            raise ValueError("Layer status must be not started, in progress, completed, or being refactored.")
        if len(layer["tables"]) > 2000:
            raise ValueError("A layer cannot contain more than 2,000 tables.")
        table_ids = set()
        for table in layer["tables"]:
            if not isinstance(table, dict) or not table.get("id") or not table.get("name") or not isinstance(table.get("columns"), list):
                raise ValueError("Every table must have an id, name, and columns list.")
            if layer_name == "bronze":
                source_system = table.get("source_system")
                if not isinstance(source_system, str) or not source_system.strip() or source_system.strip().casefold() not in source_systems:
                    raise ValueError("Every Bronze table source_system must match one of its domain's source systems.")
            if "known_issue" in table and not isinstance(table["known_issue"], str):
                raise ValueError("Table known issues must be text.")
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
                if "known_issue" in column and not isinstance(column["known_issue"], str):
                    raise ValueError("Column known issues must be text.")
                if "transformation_sql" in column and not isinstance(column["transformation_sql"], str):
                    raise ValueError("Column transformation_sql must be text.")
            table_index[(container["id"], layer_name, table["id"])] = (table, column_ids)
        for relation in layer["relationships"]:
            if not isinstance(relation, dict) or relation.get("fromTable") not in table_ids or relation.get("toTable") not in table_ids:
                raise ValueError("Relationships must point to tables in their layer.")

    for domain in document["domains"]:
        if not isinstance(domain, dict) or not isinstance(domain.get("id"), str) or not domain["id"] or not isinstance(domain.get("name"), str) or not domain["name"]:
            raise ValueError("Every domain must have an id and name.")
        source_systems = domain.get("source_systems")
        if not isinstance(source_systems, list) or any(
            not isinstance(source, str) or not source.strip() for source in source_systems
        ):
            raise ValueError("Every domain's source_systems must be a list of non-empty names.")
        normalized_sources = [source.strip().casefold() for source in source_systems]
        if len(normalized_sources) != len(set(normalized_sources)):
            raise ValueError("Source system names must be unique within a domain.")
        if domain["id"] in container_ids:
            raise ValueError("Domain ids must be unique.")
        domain_ids.add(domain["id"])
        container_ids.add(domain["id"])
        layers = domain.get("layers")
        if not isinstance(layers, dict):
            raise ValueError("Every domain must define its layers.")
        for layer_name in layers.keys() - (set(layer_order) - {"use_case"}):
            if layer_name in DEFAULT_LAYER_NAMES or layer_name.startswith("layer-"):
                raise ValueError("A domain contains a layer outside the active layer order.")
        for layer_name in layer_order:
            if layer_name == "use_case":
                continue
            layer = layers.get(layer_name)
            validate_layer(domain, layer_name, layer, set(normalized_sources))
            if layer_name == "gold" and (layer["tables"] or layer["relationships"]):
                raise ValueError("Gold tables must belong to a data product.")

    product_names = set()
    for product in data_products:
        if not isinstance(product, dict) or not isinstance(product.get("id"), str) or not product["id"] or not isinstance(product.get("name"), str) or not product["name"].strip():
            raise ValueError("Every data product must have an id and name.")
        if not isinstance(product.get("description", ""), str) or len(product.get("description", "")) > 500:
            raise ValueError("Data product descriptions must be text of 500 characters or fewer.")
        if product["id"] in container_ids:
            raise ValueError("Domain and data product ids must be unique.")
        container_ids.add(product["id"])
        normalized_name = product["name"].strip().casefold()
        if normalized_name in product_names:
            raise ValueError("Data product names must be unique.")
        product_names.add(normalized_name)
        source_domain_ids = product.get("domain_ids")
        if not isinstance(source_domain_ids, list) or not source_domain_ids or any(
            not isinstance(domain_id, str) or domain_id not in domain_ids for domain_id in source_domain_ids
        ):
            raise ValueError("Every data product must reference at least one existing source domain.")
        if len(source_domain_ids) != len(set(source_domain_ids)):
            raise ValueError("Data product source domains must be unique.")
        layers = product.get("layers")
        if not isinstance(layers, dict) or set(layers) != {"gold"}:
            raise ValueError("Every data product must define a Gold layer.")
        validate_layer(product, "gold", layers["gold"])

    product_ids = {product["id"] for product in data_products}
    use_case_names = set()
    for use_case in use_cases:
        if not isinstance(use_case, dict):
            raise ValueError("Every use case must be an object.")
        case_id = use_case.get("id")
        name = use_case.get("name")
        description = use_case.get("description", "")
        if not isinstance(case_id, str) or not case_id or case_id in container_ids:
            raise ValueError("Every use case must have a unique id.")
        if not isinstance(name, str) or not name.strip() or len(name) > 80 or name.strip().casefold() in use_case_names:
            raise ValueError("Every use case must have a unique name of up to 80 characters.")
        if not isinstance(description, str) or len(description) > 500:
            raise ValueError("Use case descriptions must be text of 500 characters or fewer.")
        sources = use_case.get("product_ids")
        if (not isinstance(sources, list) or not sources
                or any(not isinstance(source, str) or source not in product_ids for source in sources)
                or len(sources) != len(set(sources))):
            raise ValueError("Every use case must select one or more distinct Gold data products.")
        layers = use_case.get("layers")
        if not isinstance(layers, dict) or set(layers) != {"use_case"}:
            raise ValueError("Every use case must define a use case layer.")
        container_ids.add(case_id)
        use_case_names.add(name.strip().casefold())
        validate_layer(use_case, "use_case", layers["use_case"])

    containers = [*document["domains"], *data_products, *use_cases]
    for container in containers:
        for layer_name in layer_order:
            layer = container.get("layers", {}).get(layer_name)
            for table in layer["tables"] if isinstance(layer, dict) else []:
                sources = transformation_sources(table.get("transformation", []))
                for column in [*table["columns"], *sources]:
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
                        if layer_name == "use_case" and not (
                            (key[1] == "gold" and key[0] in container["product_ids"])
                            or (key[1] == "use_case" and key[0] == container["id"])
                        ):
                            raise ValueError("Use case lineage must come from selected Gold products or the same use case.")
                        if key == (container["id"], layer_name, table["id"]):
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
