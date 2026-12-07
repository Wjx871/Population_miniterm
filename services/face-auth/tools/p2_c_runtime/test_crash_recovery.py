"""Offline evidence checks for P2-C.1; no models, sockets, or Docker."""

import json

import pytest

import crash_recovery_checks as c


def test_completed_analysis_preserves_only_safe_contract_observations():
    request_id = "synthetic-client-correlation"
    diagnostic = "synthetic-private-diagnostic"
    body = json.dumps({
        "status": "REJECT",
        "errorCode": "NO_FACE",
        "requestId": request_id,
        "testField": diagnostic,
    }).encode()
    row = c.record_http(422, body, request_id)

    assert row["status"] == 422
    assert row["idEcho"] is True
    assert row["embeddingPresent"] is False
    assert request_id not in json.dumps(row)
    assert diagnostic not in json.dumps(row)
    assert c.record_http(422, body, "different-synthetic-id")["idEcho"] is False


def test_even_null_embedding_is_reported_without_serializing_the_value():
    for payload in (b'null', b'[123456789]'):
        row = c.record_http(200, b'{"status":"PASS","embedding":' + payload + b'}')
        assert row["status"] == 200
        assert row["embeddingPresent"] is True
        assert "123456789" not in json.dumps(row)


def test_worker_observation_counts_only_new_threads():
    assert c.worker_delta([100, 155, 390], [100, 390, 299, 204, 299]) == [204, 299]
    assert c.worker_delta([100, 155], [155, 100]) == []


def _transport(outcome="RemoteDisconnected", **fields):
    return {"status": None, "outcome": outcome, "idEcho": False, "embeddingPresent": False, **fields}


@pytest.mark.parametrize("outcome", [
    "RemoteDisconnected", "ConnectionResetError", "BrokenPipeError", "IncompleteRead",
])
def test_both_in_flight_requests_must_show_a_transport_interruption(outcome):
    assert c.validate_interrupted([_transport(), _transport(outcome)]) is None


@pytest.mark.parametrize("results", [
    [],
    [_transport()],
    [_transport(), _transport(), _transport()],
    [_transport(), _transport("ConnectionRefusedError")],
    [_transport(), _transport("TimeoutError")],
    [_transport(), _transport(status=200)],
    [_transport(), _transport(status=422)],
    [_transport(), _transport(embeddingPresent=True)],
])
def test_in_flight_evidence_rejects_wrong_counts_completed_http_and_ambiguous_errors(results):
    with pytest.raises(ValueError):
        c.validate_interrupted(results)


def _exit(**fields):
    return {"Running": False, "ExitCode": 137, "OOMKilled": False, **fields}


def test_forced_exit_receipt_omits_raw_diagnostic():
    diagnostic = "synthetic-docker-error-detail"
    receipt = c.check_exit(_exit(Error=diagnostic), 0)
    assert isinstance(receipt, dict)
    assert diagnostic not in json.dumps(receipt)


@pytest.mark.parametrize(("state", "restart_count"), [
    (_exit(Running=True), 0),
    (_exit(ExitCode=0), 0),
    (_exit(ExitCode=143), 0),
    (_exit(ExitCode="137"), 0),
    (_exit(OOMKilled=True), 0),
    (_exit(), 1),
    (_exit(), "0"),
    ({"Running": False, "ExitCode": 137}, 0),
])
def test_graceful_exit_oom_restarts_and_incomplete_evidence_do_not_pass(state, restart_count):
    with pytest.raises(ValueError):
        c.check_exit(state, restart_count)
