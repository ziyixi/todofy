"""ops/catalog/v1/op_catalog.proto in Python: the runs Todofy's core answers on its Ops entrypoint.

Synthetic values only. A run's input and answer round-trip byte for byte; a strict read (how an app reads Home's input)
refuses whatever breaks a rule of the IDL; a lenient read (how Home reads an app's answer) keeps a newer state code
and refuses free text there.
"""

import copy
import json
import unittest

from proto_test_support import compact
from ziyixi_proto.ops.catalog.v1 import op_catalog_pb as pb
from ziyixi_proto.wire_json import WireJsonError, format_matches, from_wire, to_wire

INPUT = {
    "run_id": "op-2026-01-02-0a1b2c3d",
    "op": "synthetic_op",
    "target": None,
    "until": None,
    "reason": "synthetic_reason",
    "via": "agent",
}
RUN = {
    "run_id": "op-2026-01-02-0a1b2c3d",
    "op": "synthetic_op",
    "state": "succeeded",
    "code": None,
    "started_at": "2026-01-02T03:04:05.678Z",
    "finished_at": "2026-01-02T03:05:00Z",
    "effect_until": None,
    "counters": {"events": 4, "spent_microusd": 1234.5},
}


class OpCatalogWire(unittest.TestCase):
    def test_an_input_and_a_run_round_trip_exactly(self) -> None:
        for cls, value in ((pb.RunOpInput, INPUT), (pb.OpRun, RUN), (pb.GetOpRunRequest, {"run_id": INPUT["run_id"]})):
            for strict in (True, False):
                with self.subTest(cls=cls.__name__, strict=strict):
                    read = from_wire(cls, copy.deepcopy(value), strict=strict)
                    self.assertEqual(read.unrecognized, [])
                    self.assertEqual(compact(to_wire(read.message)), compact(value))

    def test_a_strict_input_read_refuses_what_the_idl_does_not_allow(self) -> None:
        mutations: dict[str, dict[str, object]] = {
            "run id format": {"run_id": "Op_1"},
            "run id short": {"run_id": "op-1"},
            "op free text": {"op": "Retry now"},
            "target format": {"target": "a b"},
            "until offset": {"until": "2026-01-02T03:04:05+00:00"},
            "until separator": {"until": "2026-01-02 03:04:05Z"},
            "reason free text": {"reason": "Because the owner said so"},
            "via unknown": {"via": "someone"},
            "via null": {"via": None},
            "extra field": {"note": "x"},
        }
        for name, change in mutations.items():
            with self.subTest(name), self.assertRaises(WireJsonError):
                from_wire(pb.RunOpInput, INPUT | change, strict=True)
        for name in INPUT:
            with self.subTest(missing=name), self.assertRaises(WireJsonError):
                from_wire(pb.RunOpInput, {key: value for key, value in INPUT.items() if key != name}, strict=True)

    def test_a_lenient_run_read_keeps_a_newer_state(self) -> None:
        # OpRun.state is a published open list without a format: a lenient read keeps any newer state, and the
        # consumer (Home's op-catalog-client.ts) keeps only a Code.
        newer = from_wire(pb.OpRun, RUN | {"state": "paused_by_owner"}, strict=False)
        self.assertEqual(newer.message.state, "paused_by_owner")
        with self.assertRaises(WireJsonError):
            from_wire(pb.OpRun, RUN | {"state": "paused_by_owner"}, strict=True)
        with self.assertRaises(WireJsonError):
            from_wire(pb.OpRun, RUN | {"counters": {f"c{index}": 1 for index in range(9)}}, strict=True)
        with self.assertRaises(WireJsonError):
            from_wire(pb.OpRun, RUN | {"counters": {"Spent USD": 1}}, strict=True)

    def test_a_writer_checks_the_same_rules(self) -> None:
        with self.assertRaises(WireJsonError):
            to_wire(
                pb.OpRun(
                    run_id="op-2026-01-02-0a1b2c3d",
                    op="synthetic_op",
                    state="succeeded",
                    code="Not a code",
                    started_at="2026-01-02T03:04:05Z",
                )
            )
        self.assertTrue(format_matches(pb.FORMATS["Code"], "retry_stuck_events"))
        self.assertEqual(
            json.loads(compact(to_wire(pb.GetOpRunRequest(run_id="op-2026-01-02-0a1b2c3d")))),
            {"run_id": "op-2026-01-02-0a1b2c3d"},
        )


if __name__ == "__main__":
    unittest.main()
