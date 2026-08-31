"""Smoke tests for the normalized types in modules/audio/base.py.

Two things get disproportionate attention here, because both are the kind of
bug that ships silently and shows up in front of a congregation:

* the ``-inf`` → ``null`` substitution at the IPC boundary. ``json.dumps``
  emits ``-Infinity``, JavaScript's ``JSON.parse`` rejects it, and the renderer
  crashes the first time an operator pulls a fader to the bottom;
* :class:`WriteReceipt` having no truth value, so ``if await set_mute(...)``
  cannot compile a lie into the call site.

Run with:
    cd py_backend && python3 -m unittest discover -s tests -v
"""

import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(
    os.path.dirname(os.path.abspath(__file__)))))

from modules.audio import (  # noqa: E402
    DB_MAX, DB_MIN, METER_MAX, MINUS_INF,
    Capability, ConfigField, Confidence, ConfigurationRequired, DenyRule,
    DeviceInfo, Dynamics, EQBand, MeterFrame, MonitorBusConfig, MonitorPlan,
    MonitorStep, Reading, SceneRef, Send, SubscriptionHandle, TARGET_KINDS,
    Tap, Target, UnsupportedOperation, VendorApp, WriteOp, WriteReceipt,
    WriteRejected, check_capability_invariants, clamp_db, clamp_meter_dbfs,
    clamp_pan, db_from_json, db_to_json, json_dumps, to_json_safe,
)


class TestTarget(unittest.TestCase):
    def test_path_and_str(self):
        self.assertEqual(Target("ch", 3).path, ("ch", 3))
        self.assertEqual(str(Target("ch", 3)), "ch/3")
        self.assertEqual(str(Target("main", 0)), "main")

    def test_parse_round_trip(self):
        for text in ("ch/3", "dca/2", "mtx/1", "bus/16", "main"):
            self.assertEqual(str(Target.parse(text)), text)

    def test_rejects_unknown_kind(self):
        with self.assertRaises(ValueError):
            Target("channel", 1)

    def test_index_is_one_based_except_main(self):
        with self.assertRaises(ValueError):
            Target("ch", 0)
        self.assertEqual(Target("main", 0).index, 0)

    def test_rejects_non_int_index(self):
        with self.assertRaises(ValueError):
            Target("ch", "3")
        # bool is an int subclass and would silently address channel 1.
        with self.assertRaises(ValueError):
            Target("ch", True)

    def test_required_capability_gates_the_awkward_kinds(self):
        self.assertEqual(Target("mtx", 1).required_capability, Capability.MATRIX)
        self.assertEqual(Target("dca", 1).required_capability, Capability.DCA)
        self.assertIsNone(Target("ch", 1).required_capability)

    def test_is_hashable_and_ordered(self):
        # The mirror keys on target paths, so Target must behave in a dict.
        self.assertEqual(len({Target("ch", 1), Target("ch", 1)}), 1)
        self.assertLess(Target("ch", 1), Target("ch", 2))

    def test_every_kind_constructs(self):
        for kind in TARGET_KINDS:
            Target(kind, 0 if kind == "main" else 1)


class TestDbNormalization(unittest.TestCase):
    def test_clamps_rather_than_wraps(self):
        self.assertEqual(clamp_db(12.0), DB_MAX)
        self.assertEqual(clamp_db(-200.0), DB_MIN)
        self.assertEqual(clamp_db(-20.5), -20.5)

    def test_minus_inf_passes_through(self):
        self.assertEqual(clamp_db(MINUS_INF), MINUS_INF)

    def test_nan_raises_rather_than_poisoning_the_mirror(self):
        with self.assertRaises(ValueError):
            clamp_db(float("nan"))

    def test_ceiling_is_plus_ten(self):
        # Not arbitrary: X32's level type, Qu's 7-bit fader and Yamaha RCP's
        # maximum of 1000 in hundredths of a dB all land here independently.
        self.assertEqual(DB_MAX, 10.0)

    def test_meters_do_not_clamp_at_unity(self):
        # X32 meter floats carry headroom to ~+18 dBFS. Clamping at 0 would
        # hide clipping, which is the one thing a remote operator needs to see.
        self.assertEqual(clamp_meter_dbfs(12.0), 12.0)
        self.assertEqual(clamp_meter_dbfs(30.0), METER_MAX)
        self.assertEqual(METER_MAX, 18.0)

    def test_pan_range(self):
        self.assertEqual(clamp_pan(-4.0), -1.0)
        self.assertEqual(clamp_pan(0.0), 0.0)
        self.assertEqual(clamp_pan(4.0), 1.0)


class TestJsonBoundary(unittest.TestCase):
    """The renderer-crash tests. Verified behaviour, not theory."""

    def test_stdlib_emits_invalid_json_for_minus_inf(self):
        # Pinning the trap this layer exists to avoid: this string is not
        # valid JSON and Node's JSON.parse rejects it outright.
        self.assertEqual(json.dumps({"db": MINUS_INF}), '{"db": -Infinity}')

    def test_our_serializer_emits_null(self):
        self.assertEqual(json_dumps({"db": MINUS_INF}), '{"db": null}')
        self.assertIsNone(json.loads(json_dumps({"db": MINUS_INF}))["db"])

    def test_every_non_finite_becomes_null(self):
        payload = json.loads(json_dumps({
            "neg": MINUS_INF, "pos": float("inf"), "nan": float("nan")}))
        self.assertEqual(payload, {"neg": None, "pos": None, "nan": None})

    def test_db_to_json_and_back(self):
        self.assertIsNone(db_to_json(MINUS_INF))
        self.assertEqual(db_to_json(-20.5), -20.5)
        self.assertEqual(db_from_json(None), MINUS_INF)
        self.assertEqual(db_from_json(-20.5), -20.5)

    def test_nested_structures_are_scrubbed(self):
        reading = Reading(value=MINUS_INF, confidence=Confidence.CONFIRMED,
                          path=("ch", 1, "fader"))
        payload = json.loads(json_dumps({"readings": [reading]}))
        self.assertIsNone(payload["readings"][0]["value"])
        self.assertEqual(payload["readings"][0]["confidence"], "confirmed")
        self.assertEqual(payload["readings"][0]["path"], ["ch", 1, "fader"])

    def test_enums_and_targets_serialize(self):
        self.assertEqual(to_json_safe(Capability.FADER), "fader")
        self.assertEqual(to_json_safe(Tap.PRE_FADER), "pre_fader")
        self.assertEqual(to_json_safe(Target("ch", 3)), "ch/3")

    def test_bytes_serialize_as_hex_not_garbage(self):
        self.assertEqual(to_json_safe(b"\xf0\x7f"), "f07f")

    def test_allow_nan_is_off_so_an_escapee_fails_loudly(self):
        class Sneaky:
            def to_json(self):
                # Deliberately returns a raw non-finite through a path
                # to_json_safe re-walks — it must still be scrubbed.
                return {"v": float("-inf")}
        self.assertEqual(json_dumps(Sneaky()), '{"v": null}')


class TestReading(unittest.TestCase):
    def test_unknown_is_the_answer_to_everything_unknowable(self):
        reading = Reading.unknown(path=("ch", 1, "fader"))
        self.assertIsNone(reading.value)
        self.assertIs(reading.confidence, Confidence.UNKNOWN)
        self.assertFalse(reading.is_known)
        self.assertFalse(reading.is_usable)

    def test_optimistic_and_confirmed_are_usable_stale_is_not(self):
        self.assertTrue(Reading(1.0, Confidence.CONFIRMED).is_usable)
        self.assertTrue(Reading(1.0, Confidence.OPTIMISTIC).is_usable)
        self.assertFalse(Reading(1.0, Confidence.STALE).is_usable)
        # STALE still carries its last value — the UI greys it, not blanks it.
        self.assertTrue(Reading(1.0, Confidence.STALE).is_known)

    def test_to_json(self):
        payload = Reading(-20.5, Confidence.CONFIRMED, updated_at=1.0,
                          source="x32", path=("ch", 1, "fader")).to_json()
        self.assertEqual(payload["value"], -20.5)
        self.assertEqual(payload["confidence"], "confirmed")
        self.assertEqual(payload["path"], ["ch", 1, "fader"])


class TestWriteReceipt(unittest.TestCase):
    def test_has_no_truth_value(self):
        # `if await console.set_fader(...)` is a question UDP cannot answer.
        receipt = WriteReceipt(accepted=True, verified=False)
        with self.assertRaises(TypeError):
            bool(receipt)
        with self.assertRaises(TypeError):
            if receipt:  # pragma: no cover - the raise is the assertion
                pass

    def test_accepted_and_verified_are_separate_questions(self):
        receipt = WriteReceipt(accepted=True, verified=False,
                               reason="no NAK on this protocol")
        self.assertTrue(receipt.accepted)
        self.assertFalse(receipt.verified)
        self.assertIn("NAK", receipt.reason)

    def test_to_json(self):
        payload = WriteReceipt(accepted=True, verified=True,
                               path=("ch", 1, "mute"), value=True).to_json()
        self.assertEqual(payload["path"], ["ch", 1, "mute"])
        self.assertTrue(payload["verified"])


class TestValueObjects(unittest.TestCase):
    def test_eq_band_json(self):
        payload = EQBand(freq_hz=1000.0, gain_db=-3.0, q=1.4).to_json()
        self.assertEqual(payload["freq_hz"], 1000.0)
        self.assertEqual(payload["gain_db"], -3.0)

    def test_dynamics_leaves_unreachable_fields_none(self):
        # CL/QL gives type and threshold only. None means "the protocol does
        # not expose this", which is not the same as zero.
        dyn = Dynamics(threshold_db=-18.0)
        self.assertIsNone(dyn.ratio)
        self.assertIsNone(dyn.to_json()["attack_ms"])

    def test_send_defaults_to_off_at_minus_inf(self):
        send = Send()
        self.assertEqual(send.db, MINUS_INF)
        self.assertFalse(send.on)
        self.assertIsNone(send.to_json()["db"])

    def test_scene_ref_carries_blank(self):
        # Blank SQ scenes exist and recalling one fails silently.
        self.assertTrue(SceneRef(3, "", blank=True).to_json()["blank"])

    def test_meter_frame_keeps_headroom_in_json(self):
        frame = MeterFrame("ch", (MINUS_INF, 12.0), at=1.0)
        payload = frame.to_json()
        self.assertIsNone(payload["values"][0])
        self.assertEqual(payload["values"][1], 12.0)

    def test_device_info_and_config_field_json(self):
        self.assertEqual(DeviceInfo(model="X32").to_json()["model"], "X32")
        field = ConfigField(key="fader_law", label="NRPN Fader Law",
                            kind="choice", choices=("linear_taper",),
                            reason="MIDI cannot read it")
        self.assertEqual(field.to_json()["choices"], ["linear_taper"])
        self.assertIn("MIDI", field.to_json()["reason"])

    def test_subscription_handle_json(self):
        self.assertEqual(SubscriptionHandle(1, "meters").to_json(),
                         {"id": 1, "kind": "meters"})


class TestMonitorPlan(unittest.TestCase):
    def _plan(self):
        return MonitorPlan(
            config=MonitorBusConfig(source="mix_bus", index=16),
            steps=(
                MonitorStep("Feed channels pre-fader", "set_send_tap"),
                MonitorStep("Patch to rec 01-02", "patch_output", derived=True),
            ),
            warnings=("Bus Pre/Post moves in pairs.",),
        )

    def test_describe_marks_derived_steps_for_hardware_verification(self):
        text = self._plan().describe()
        self.assertIn("Feed channels pre-fader", text)
        self.assertIn("[derived — verify on hardware]", text)
        self.assertIn("Bus Pre/Post moves in pairs.", text)

    def test_unsupported_plan_states_why(self):
        plan = MonitorPlan(config=MonitorBusConfig(source="matrix"),
                           supported=False, reason="Qu-16 has no matrix")
        self.assertIn("UNSUPPORTED: Qu-16 has no matrix", plan.describe())

    def test_json_includes_the_human_step_list(self):
        payload = self._plan().to_json()
        self.assertEqual(len(payload["steps"]), 2)
        self.assertTrue(payload["steps"][1]["derived"])
        self.assertIn("description", payload)


class TestDenyRule(unittest.TestCase):
    def test_address_prefix_matches_the_subtree(self):
        rule = DenyRule("x32_prefs_ip", "bricks the network config",
                        address_prefix="/-prefs/ip/")
        self.assertTrue(rule.matches("/-prefs/ip/addr"))
        self.assertFalse(rule.matches("/ch/01/mix/fader"))

    def test_byte_prefix_matches_sysex(self):
        rule = DenyRule("qu_shutdown", "powers the desk down mid-service",
                        byte_prefix=bytes.fromhex("F000001A50"))
        self.assertTrue(rule.matches(bytes.fromhex("F000001A5011017F")))
        self.assertFalse(rule.matches(bytes.fromhex("F07E00060100")))

    def test_address_rule_also_screens_ascii_payloads_sent_as_bytes(self):
        rule = DenyRule("x32_showdump", "overruns the UDP buffer",
                        address_prefix="/showdump")
        self.assertTrue(rule.matches(b"/showdump"))

    def test_rule_matching_nothing_is_a_construction_error(self):
        with self.assertRaises(ValueError):
            DenyRule("useless", "matches nothing")

    def test_json_renders_bytes_as_hex(self):
        rule = DenyRule("qu_shutdown", "x", byte_prefix=b"\xf0\x00")
        self.assertEqual(rule.to_json()["byte_prefix"], "f000")


class TestErrors(unittest.TestCase):
    def test_unsupported_operation_carries_the_capability(self):
        err = UnsupportedOperation(Capability.MATRIX, board="Qu-16")
        self.assertEqual(err.capability, Capability.MATRIX)
        self.assertIn("matrix", str(err))
        self.assertEqual(err.to_json()["capability"], "matrix")

    def test_unsupported_operation_carries_the_vendor_app_for_the_ui(self):
        app = VendorApp(name="SQ MixPad", vendor="Allen & Heath",
                        platforms=frozenset({"ipados"}), console_ports=(51325,),
                        launch_hint="Open SQ MixPad")
        err = UnsupportedOperation(Capability.EQ, board="SQ-6", vendor_app=app)
        self.assertIn("SQ MixPad", str(err))
        self.assertEqual(err.to_json()["vendor_app"]["platforms"], ["ipados"])

    def test_configuration_required_names_the_fields(self):
        field = ConfigField(key="fader_law", label="NRPN Fader Law")
        err = ConfigurationRequired([field], board="SQ-6")
        self.assertIn("fader_law", str(err))
        self.assertEqual(err.to_json()["fields"][0]["key"], "fader_law")

    def test_write_rejected_carries_the_rule(self):
        rule = DenyRule("x32_stat_lock", "unrecoverable onsite",
                        address_prefix="/-stat/lock")
        err = WriteRejected("denied", rule=rule)
        self.assertEqual(err.to_json()["rule"]["name"], "x32_stat_lock")

    def test_errors_serialize_through_the_ipc_serializer(self):
        err = UnsupportedOperation(Capability.MATRIX, board="Qu-16")
        self.assertEqual(json.loads(json_dumps(err.to_json()))["board"], "Qu-16")


class TestCapabilityInvariants(unittest.TestCase):
    def test_native_wins_over_vendor(self):
        problems = check_capability_invariants(
            frozenset({Capability.EQ, Capability.EQ_VIA_VENDOR_APP}))
        self.assertEqual(len(problems), 1)
        self.assertIn("native wins", problems[0])

    def test_partial_native_must_coexist_with_a_vendor_route(self):
        self.assertTrue(check_capability_invariants(
            frozenset({Capability.COMP_PARTIAL})))
        self.assertFalse(check_capability_invariants(
            frozenset({Capability.COMP_PARTIAL, Capability.COMP_VIA_VENDOR_APP})))

    def test_partial_and_full_comp_are_mutually_exclusive(self):
        problems = check_capability_invariants(frozenset({
            Capability.COMP, Capability.COMP_PARTIAL,
            Capability.COMP_VIA_VENDOR_APP}))
        self.assertTrue(any("mutually exclusive" in p for p in problems))

    def test_a_plain_native_set_is_clean(self):
        self.assertEqual(check_capability_invariants(
            frozenset({Capability.FADER, Capability.MUTE, Capability.EQ})), ())


class TestWriteOp(unittest.TestCase):
    def test_json(self):
        op = WriteOp(kind="fader", path=("ch", 1, "fader"), value=MINUS_INF,
                     target=Target("ch", 1), capability=Capability.FADER)
        payload = op.to_json()
        self.assertEqual(payload["target"], "ch/1")
        self.assertEqual(payload["capability"], "fader")
        self.assertIsNone(payload["value"])


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
