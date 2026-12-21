#!/usr/bin/env python3
"""A mock Claude Remote bridge that serves three fictional sessions.

For driving the app (dev server, simulator, browser) with no Claude login and
nothing real to steer, and for staging the store screenshots in assets/store/
(the repo is public, so never shoot real sessions). It implements the read side
of the bridge API with the shapes in src/rc/types.ts, answers side questions
and session info with canned replies, hears the same sentence in every bridge
dictation, carries out a `/clear` send the way a real worker does, pins and
unpins, accepts (and ignores) every other POST, and takes any token.

    python3 scripts/mock-bridge.py [--port 8791] [--question | --multi]
    VITE_BRIDGE_URL=http://localhost:8791 VITE_BRIDGE_TOKEN=x npm run dev

Sessions: api-refactor (running), docs-site (idle, with a finished background
task), and payment-service, blocked on a Bash permission, or on an
AskUserQuestion with --question (pick one) or --multi (pick any).
"""

from __future__ import annotations

import argparse
import json
import re
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, ClassVar
from urllib.parse import parse_qs, urlparse


def _ago(minutes: int) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - minutes * 60))


def _session(
    sid: str, title: str, worker: str, model: str, minutes_ago: int, *, effort: str, context: int, summary: str,
    needs_action: str | None = None,
) -> dict[str, Any]:
    return {
        "id": sid,
        "title": title,
        "status": "active",
        "workerStatus": worker,
        "connectionStatus": "connected",
        "statusBucket": None,
        "model": model,
        "permissionMode": "default",
        "lastEventAt": _ago(minutes_ago),
        "unread": False,
        "pinned": False,
        "userMessageCount": 2,
        "pendingAction": None,
        "effort": effort,
        "context": {"usedTokens": context * 10_000, "maxTokens": 1_000_000, "percent": context},
        "rateLimit": {"status": "allowed", "resetsAt": None},
        "summary": summary,
        "needsAction": needs_action,
        "ccVersion": "2.1.301",
    }


def _event(seq: int, kind: str, **f: Any) -> dict[str, Any]:
    control = f.get("control")
    return {
        "type": kind,
        "subtype": f.get("subtype"),
        "role": kind if kind in ("user", "assistant") else None,
        "text": f.get("text", ""),
        "toolUses": [
            {"name": name, "input": inp, "id": f"toolu_{seq}_{i}"} for i, (name, inp) in enumerate(f.get("tools", []))
        ],
        "sequenceNum": seq,
        "id": f"ev-{seq}",
        "timestamp": None,
        "model": f.get("model"),
        "isTurnEnd": kind == "result",
        "isTerminal": False,
        "isBlockingControl": control is not None,
        "blockingSubtype": "can_use_tool" if control else None,
        "requestId": f"req-{seq}" if control else None,
        "settlesPrompt": False,
        "toolUseId": f"toolu_{seq}" if control else None,
        "permissionRequest": control,
        "usage": f.get("usage"),
        "source": f.get("source") or ("client" if kind == "user" else "worker"),
        "workerState": f.get("state"),
        "tasks": f.get("tasks"),
    }


def _state(model: str, effort: str, mode: str) -> dict[str, Any]:
    return {"model": model, "effort": effort, "permissionMode": mode, "ccVersion": "2.1.301"}


def _permission(tool: str, inp: dict[str, Any], questions: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    return {
        "subtype": "can_use_tool",
        "toolName": tool,
        "toolUseId": None,
        "input": inp,
        "suggestions": None,
        "dialogKind": None,
        "questions": questions or [],
        "prompt": None,
        "raw": {},
    }


def _usage(turns: int, seconds: float, cost: float) -> dict[str, Any]:
    return {"costUsd": cost, "numTurns": turns, "durationMs": int(seconds * 1000), "isError": False}


RATE_LIMIT_QUESTION = {
    "header": "Rate limit",
    "question": "How should I rate-limit checkout?",
    "multiSelect": False,
    "options": [
        {"label": "Token bucket", "description": "smooth bursts"},
        {"label": "Fixed window", "description": "simplest"},
        {"label": "Sliding window", "description": "needs Redis"},
    ],
}


CHECKS_QUESTION = {
    "header": "Checks",
    "question": "Which checks should gate the staging deploy?",
    "multiSelect": True,
    "options": [
        {"label": "Unit tests", "description": "fast, already green"},
        {"label": "Load test", "description": "ten minutes against staging"},
        {"label": "Smoke test", "description": "after the deploy lands"},
    ],
}

# What a worker posts when a background command finishes: a note in the user
# slot, which the app renders as a system line rather than a message.
TASK_NOTIFICATION = (
    "<task-notification>\n<task-id>b7xk2m9qa</task-id>\n<tool-use-id>toolu_mock</tool-use-id>\n"
    "<output-file>/tmp/claude/tasks/b7xk2m9qa.output</output-file>\n<status>completed</status>\n"
    '<summary>Background command "Link check on the built site" completed (exit code 0)</summary>\n'
    "</task-notification>"
)


def build_world(question: dict[str, Any] | None) -> tuple[list[dict[str, Any]], dict[str, list[dict[str, Any]]]]:
    sessions = [
        _session("session_mock_api", "api-refactor", "running", "claude-opus-5-5", 0, effort="xhigh", context=62,
                 summary="Checkout API on the new session store; fixing the coupon totals test"),
        _session("session_mock_docs", "docs-site", "idle", "claude-sonnet-5-5", 42, effort="medium", context=9,
                 summary="Getting-started guide proofread: four typos, one broken link"),
        _session("session_mock_pay", "payment-service", "requires_action", "claude-opus-5-5", 3, effort="high",
                 context=31, summary="Rate limiter passes tests; staging deploy waiting on approval",
                 needs_action="approve the staging deploy (./scripts/deploy.sh staging)"),
    ]
    if question:
        blocker = _permission("AskUserQuestion", {"questions": [question]}, [question])
    else:
        blocker = _permission("Bash", {"command": "./scripts/deploy.sh staging", "description": "Deploy to staging"})
        blocker["sessionRule"] = "Bash(./scripts/deploy.sh staging)"
    events = {
        "session_mock_api": [
            _event(1, "system", subtype="init", model="claude-opus-5-5",
                   state=_state("claude-opus-5-5", "xhigh", "acceptEdits")),
            _event(2, "user", text="Refactor the checkout API to use the new session store"),
            _event(
                3,
                "assistant",
                text="Swapped the checkout routes onto the new session store and updated all three call sites.",
                tools=[("Edit", {"file_path": "src/api/checkout.ts"}), ("Bash", {"command": "npx tsc --noEmit"})],
            ),
            _event(4, "result", subtype="success", usage=_usage(4, 92.0, 0.31)),
            _event(5, "system", subtype="background_tasks_changed",
                   tasks=[{"id": "b7xk2m9qa", "type": "local_bash", "description": "Dev server on :3000"}]),
            _event(6, "user", text="Fix the failing checkout tests"),
            _event(
                7,
                "assistant",
                text="Found it - the coupon total is added before tax, so the assertion is off by the tax "
                "amount. Patching the totals helper.",
                tools=[("Edit", {"file_path": "src/cart/totals.ts"}), ("Bash", {"command": "npm test"})],
            ),
        ],
        "session_mock_docs": [
            _event(1, "system", subtype="init", model="claude-sonnet-5-5",
                   state=_state("claude-sonnet-5-5", "medium", "default")),
            _event(2, "user", text="Proofread the getting-started guide"),
            _event(
                3,
                "assistant",
                text="Fixed four typos and a broken link to the install page.",
                tools=[
                    ("Read", {"file_path": "docs/getting-started.md"}),
                    ("Edit", {"file_path": "docs/getting-started.md"}),
                ],
            ),
            _event(4, "result", subtype="success", usage=_usage(3, 41.5, 0.12)),
            _event(5, "user", text=TASK_NOTIFICATION, source="worker"),
        ],
        "session_mock_pay": [
            _event(1, "system", subtype="init", model="claude-opus-5-5",
                   state=_state("claude-opus-5-5", "high", "default")),
            _event(2, "user", text="Ship the rate limiter to staging"),
            _event(3, "assistant", text="Tests pass. Deploying to staging next."),
            _event(4, "control_request", control=blocker),
        ],
    }
    return sessions, events


_R_SESSION = re.compile(r"^/api/sessions/(?P<sid>[^/]+)(?P<rest>/events|/stream|/info)?$")

ASIDE_ANSWER = (
    "Fixing the coupon totals test: the discount was applied before tax. "
    "One more test run, then I'll summarize the diff."
)
# What bridge dictation hears, whatever the mic picks up: the first sentence
# final, the second interim until the dictation is finished.
DICTATION = ("Continue refining the checkout service.", "Run the unit tests after the changes and report any failures.")
INFO = {
    "usage": {
        "limits": [
            {"kind": "session", "percent": 38, "resetsAt": None, "model": None},
            {"kind": "weekly_all", "percent": 12, "resetsAt": None, "model": None},
            {"kind": "weekly_scoped", "percent": 3, "resetsAt": None, "model": "Fable"},
        ],
        "costUsd": 1.42,
    },
    "diff": {"files": 3, "added": 118, "removed": 41},
}


class _Handler(BaseHTTPRequestHandler):
    sessions: ClassVar[list[dict[str, Any]]] = []
    events: ClassVar[dict[str, list[dict[str, Any]]]] = {}

    def log_message(self, fmt: str, *args: Any) -> None:
        pass

    def _cors(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

    def _json(self, obj: Any, status: int = 200) -> None:
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_POST(self) -> None:
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        path = urlparse(self.path).path
        if path.startswith("/api/stt/"):
            return self._dictate(path)
        if path.endswith("/send") and json.loads(body).get("text") == "/clear":
            self._clear(path.split("/")[3])
        if path.endswith("/aside"):
            time.sleep(1.5)  # a side question is one model call
            return self._json({"answer": ASIDE_ANSWER})
        if path.endswith("/effort"):
            return self._json({"ok": True, "via": "control"})
        if path.endswith("/pin"):
            session = next(s for s in self.sessions if s["id"] == path.split("/")[3])
            session["pinned"] = json.loads(body or b"{}").get("pinned") is not False
            return self._json({"ok": True, "pinned": session["pinned"]})
        self._json({"ok": True})

    def do_GET(self) -> None:
        path = urlparse(self.path).path
        if path == "/api/whoami":
            return self._json({"logged_in": True, "subscription": "max", "local_stt": True})
        if path in ("/api/sessions", "/api/sessions/"):
            return self._json({"sessions": self.sessions})
        m = _R_SESSION.match(path)
        if not m:
            return self._json({"error": "not found", "status": 404}, status=404)
        session = next((s for s in self.sessions if s["id"] == m["sid"]), None)
        if not session:
            return self._json({"error": "session not active", "status": 409}, status=409)
        if m["rest"] == "/events":
            events = self.events.get(session["id"], [])
            query = parse_qs(urlparse(self.path).query)
            if "before" in query:
                events = [e for e in events if e["sequenceNum"] < int(query["before"][0])]
            limit = max(1, int(query.get("limit", ["200"])[0]))
            page = events[-limit:]
            return self._json({"events": page, "before": page[0]["sequenceNum"] if len(events) > limit else None})
        if m["rest"] == "/stream":
            return self._stream(session["id"])
        if m["rest"] == "/info":
            section = parse_qs(urlparse(self.path).query).get("section", ["all"])[0]
            if section == "context":
                return self._json({"context": {**session["context"], "categories": [
                    {"name": "Messages", "tokens": session["context"]["usedTokens"]}]}, "usage": None, "diff": None})
            return self._json({**INFO, "diff": None} if section == "usage" else INFO)
        return self._json({"session": session})

    def _dictate(self, path: str) -> None:
        """Bridge dictation with no speech model: DICTATION, in the real replies' shapes."""
        if path.endswith("/start"):
            # "loading" keeps the app asking once a second with or without
            # audio, so the words arrive in a simulator that has no mic.
            return self._json({"id": "0" * 16, "model": "loading", "protocol": 1})
        if path.endswith("/cancel"):
            return self._json({"ok": True})
        seq = int(parse_qs(urlparse(self.path).query)["seq"][0])
        first, rest = DICTATION
        final = ([first] if seq == 0 else []) + ([rest] if path.endswith("/finish") else [])
        interim = "" if path.endswith("/finish") else rest
        self._json({"seq": seq, "final": final, "interim": interim, "model": "ready"})

    def _clear(self, sid: str) -> None:
        """What a worker persists for `/clear`: the reset, then a zero-turn result."""
        events = self.events[sid]
        seq = events[-1]["sequenceNum"]
        events.append(_event(seq + 1, "conversation_reset"))
        events.append(_event(seq + 2, "result", subtype="success", usage=_usage(0, 0, 0)))

    def _stream(self, sid: str) -> None:
        """An SSE stream of whatever is new since it opened, pinging like the bridge."""
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self._cors()
        self.end_headers()
        try:
            self.wfile.write(b"retry: 3000\n\n")
            sent = len(self.events[sid])
            while True:
                self.wfile.write(b"event: ping\ndata: 1\n\n")
                self.wfile.flush()
                time.sleep(0.5)
                for ev in self.events[sid][sent:]:
                    self.wfile.write(f"id: {ev['sequenceNum']}\ndata: {json.dumps(ev)}\n\n".encode())
                sent = len(self.events[sid])
        except (BrokenPipeError, ConnectionResetError):
            pass


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--port", type=int, default=8791, help="port (default 8791)")
    kind = ap.add_mutually_exclusive_group()
    kind.add_argument("--question", action="store_true", help="block payment-service on a question, not a permission")
    kind.add_argument("--multi", action="store_true", help="block it on a pick-any (multi-select) question")
    args = ap.parse_args()
    question = CHECKS_QUESTION if args.multi else RATE_LIMIT_QUESTION if args.question else None
    _Handler.sessions, _Handler.events = build_world(question)
    server = ThreadingHTTPServer(("127.0.0.1", args.port), _Handler)
    server.daemon_threads = True
    print(f"mock bridge on http://localhost:{args.port} (any token)", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
