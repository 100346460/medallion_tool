import unittest
from copy import deepcopy

from server import initial_document, normalize_document, validate_document


class TransformationTests(unittest.TestCase):
    def setUp(self):
        self.document = normalize_document(initial_document())
        domain = self.document["domains"][0]
        source = domain["layers"]["bronze"]["tables"][0]
        self.target = domain["layers"]["silver_standardized"]["tables"][0]
        ref = dict(domain_id=domain["id"], layer="bronze", table_id=source["id"])
        column = source["columns"][0]["id"]
        self.steps = self.target["transformation"] = [
            dict(id="a", kind="SOURCE", alias="a", ref=ref),
            dict(id="b", kind="SOURCE", alias="b", ref=ref),
            dict(id="filter", kind="FILTER", inputs=["b"], conditions=[dict(logic="AND", sql="b.id > 0")]),
            dict(id="join", kind="LEFT", inputs=["a", "filter"],
                 conditions=[dict(logic="AND", left=["a", column], right=["b", column])]),
        ]

    def test_legacy_and_round_trip(self):
        validate_document(self.document)
        saved = normalize_document(deepcopy(self.document))
        self.assertEqual(saved, self.document)
        del self.target["transformation"]
        validate_document(self.document)

    def test_invalid_graph_and_lineage(self):
        for index, changes in [
            (0, dict(ref={})),
            (1, dict(alias="A")),
            (2, dict(inputs=["join"])),
            (2, dict(conditions=[dict(logic="AND", sql="  ")])),
            (3, dict(inputs=["a", "b"])),
            (3, dict(inputs=["a", "a"])),
            (3, dict(inputs=["filter", "a"])),
            (3, dict(conditions=[dict(logic="AND", left=["a", "missing"], right=["b", "missing"])])),
        ]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.target["transformation"] = deepcopy(self.steps)
                self.target["transformation"][index].update(changes)
                validate_document(self.document)

    def test_disconnected_branch(self):
        self.steps.pop()
        with self.assertRaisesRegex(ValueError, "one output"):
            validate_document(self.document)

    def test_strict_transformation_keys(self):
        for path, key, value in [
            ((0,), "alais", "x"),
            ((0,), "id", " "),
            ((0,), "note", None),
            ((0, "ref"), "column_id", "unexpected"),
            ((2, "conditions", 0), "left", ["a", "id"]),
            ((3, "conditions", 0), "sql", "a.id = b.id"),
            ((3, "conditions", 0), "operator", "<>"),
        ]:
            with self.subTest(path=path, key=key):
                record = self.target["transformation"] = deepcopy(self.steps)
                for part in path:
                    record = record[part]
                record[key] = value
                with self.assertRaises(ValueError):
                    validate_document(self.document)
