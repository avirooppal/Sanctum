#!/usr/bin/env python3
"""
Sanctum NeuroSleepNet (NSN) loopback-only HTTP sidecar.

Uses Python stdlib http.server + nsn.Runtime so zero extra web dependencies
(FastAPI/uvicorn) are required. Bound strictly to 127.0.0.1 with constant-time
Bearer token auth.
"""
from __future__ import annotations

import argparse
import hmac
import json
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, Optional
from urllib.parse import parse_qs, urlparse

try:
    import nsn
    from nsn.runtime import Runtime
except Exception as exc:  # pragma: no cover
    sys.stderr.write(f"Failed to import nsn: {exc}\n")
    sys.exit(2)


def _json_response(handler: BaseHTTPRequestHandler, status: int, payload: Dict[str, Any]) -> None:
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Content-Length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


def _read_json(handler: BaseHTTPRequestHandler, max_bytes: int = 512 * 1024) -> Dict[str, Any]:
    raw_len = handler.headers.get("Content-Length", "0")
    try:
        length = int(raw_len)
    except ValueError:
        raise ValueError("Invalid Content-Length")
    if length < 0 or length > max_bytes:
        raise ValueError("Payload exceeds size limit")
    data = handler.rfile.read(length) if length > 0 else b"{}"
    parsed = json.loads(data.decode("utf-8"))
    if not isinstance(parsed, dict):
        raise ValueError("Expected JSON object")
    return parsed


def _build_handler(rt: Runtime, token: str, profile: str):
    token_bytes = token.encode("utf-8")

    class NsnHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return  # Keep stdout/stderr quiet

        def _authorized(self) -> bool:
            header = self.headers.get("Authorization", "")
            supplied = header[7:] if header.startswith("Bearer ") else ""
            return bool(token_bytes) and hmac.compare_digest(
                supplied.encode("utf-8"), token_bytes
            )

        def do_GET(self) -> None:  # noqa: N802
            parsed = urlparse(self.path)
            if parsed.path == "/v1/health":
                _json_response(
                    self,
                    200,
                    {
                        "ok": True,
                        "version": getattr(nsn, "__version__", "unknown"),
                        "profile": profile,
                        "dataDir": rt.data_dir,
                    },
                )
                return

            if not self._authorized():
                _json_response(self, 401, {"error": "unauthorized"})
                return

            if parsed.path == "/v1/stats":
                qs = parse_qs(parsed.query)
                ns = (qs.get("namespace") or [rt.default_namespace])[0]
                try:
                    stats = rt.stats(namespace=ns)
                except Exception as exc:
                    _json_response(self, 500, {"error": str(exc)})
                    return
                _json_response(self, 200, {"namespace": ns, "stats": stats})
                return

            if parsed.path == "/v1/export":
                qs = parse_qs(parsed.query)
                ns = (qs.get("namespace") or [rt.default_namespace])[0]
                try:
                    exported = rt.export_memory(namespace=ns)
                except Exception as exc:
                    _json_response(self, 500, {"error": str(exc)})
                    return
                _json_response(self, 200, {"ok": True, "namespace": ns, "data": exported})
                return

            _json_response(self, 404, {"error": "not_found"})

        def do_POST(self) -> None:  # noqa: N802
            if not self._authorized():
                _json_response(self, 401, {"error": "unauthorized"})
                return

            parsed = urlparse(self.path)
            try:
                body = _read_json(self)
            except ValueError as exc:
                _json_response(self, 400, {"error": str(exc)})
                return

            if parsed.path == "/v1/retrieve":
                query = str(body.get("query") or "").strip()
                namespace = str(body.get("namespace") or rt.default_namespace)
                session_id: Optional[str] = (
                    str(body["sessionId"]) if body.get("sessionId") else None
                )
                token_budget = int(body.get("tokenBudget") or 900)
                token_budget = max(64, min(4096, token_budget))
                if not query:
                    _json_response(
                        self,
                        200,
                        {
                            "renderedText": "",
                            "tokenCount": 0,
                            "itemCount": 0,
                            "items": [],
                            "diagnosticExplain": {},
                        },
                    )
                    return
                try:
                    kwargs: Dict[str, Any] = {
                        "namespace": namespace,
                        "max_tokens": token_budget,
                    }
                    if session_id:
                        kwargs["session_id"] = session_id
                    pack = rt.retrieve_pack(query, **kwargs)
                    data = pack.to_dict() if hasattr(pack, "to_dict") else {}
                    items = data.get("items") or []
                    _json_response(
                        self,
                        200,
                        {
                            "renderedText": data.get("rendered_text") or "",
                            "tokenCount": int(data.get("token_count") or 0),
                            "itemCount": len(items),
                            "items": items,
                            "diagnosticExplain": data.get("diagnostic_explain") or {},
                        },
                    )
                except Exception as exc:
                    _json_response(self, 500, {"error": str(exc)})
                return

            if parsed.path == "/v1/observe-turn":
                namespace = str(body.get("namespace") or rt.default_namespace)
                session_id = str(body["sessionId"]) if body.get("sessionId") else None
                user_text = str(body.get("userText") or "").strip()
                assistant_text = str(body.get("assistantText") or "").strip()
                ids: list[str] = []
                try:
                    if user_text:
                        uid = rt.append_event(
                            namespace=namespace,
                            role="user",
                            content=user_text,
                            session_id=session_id,
                            source_identity="sanctum_user",
                        )
                        ids.append(str(uid))
                    if assistant_text:
                        aid = rt.append_event(
                            namespace=namespace,
                            role="assistant",
                            content=assistant_text,
                            session_id=session_id,
                            source_identity="sanctum_assistant",
                        )
                        ids.append(str(aid))
                    flushed = bool(rt.flush(timeout_seconds=5.0))
                    _json_response(self, 200, {"ok": True, "eventIds": ids, "flushed": flushed})
                except Exception as exc:
                    _json_response(self, 500, {"error": str(exc)})
                return

            if parsed.path == "/v1/sleep":
                namespace = str(body.get("namespace") or rt.default_namespace)
                try:
                    result = rt.sleep(namespace=namespace)
                    _json_response(self, 200, {"ok": True, "result": result})
                except Exception as exc:
                    _json_response(self, 500, {"error": str(exc)})
                return

            _json_response(self, 404, {"error": "not_found"})

        def do_DELETE(self) -> None:  # noqa: N802
            if not self._authorized():
                _json_response(self, 401, {"error": "unauthorized"})
                return
            parsed = urlparse(self.path)
            if parsed.path == "/v1/namespace":
                qs = parse_qs(parsed.query)
                ns = (qs.get("namespace") or [rt.default_namespace])[0]
                try:
                    res = rt.delete_namespace(namespace=ns)
                    _json_response(self, 200, {"ok": True, "namespace": ns, "result": res})
                except Exception as exc:
                    _json_response(self, 500, {"error": str(exc)})
                return
            _json_response(self, 404, {"error": "not_found"})

    return NsnHandler


def main() -> None:
    parser = argparse.ArgumentParser(description="Sanctum NSN loopback sidecar")
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--port", type=int, default=7614)
    parser.add_argument("--token-file", required=True)
    parser.add_argument("--profile", choices=["minimal", "semantic_onnx", "graph"], default="minimal")
    args = parser.parse_args()

    os.makedirs(args.data_dir, exist_ok=True)
    with open(args.token_file, "r", encoding="utf-8") as fh:
        token = fh.read().strip()
    if len(token) < 16:
        sys.stderr.write("Token file must contain at least 16 characters.\n")
        sys.exit(2)

    rt = Runtime(
        args.data_dir,
        default_namespace="default",
        graph=(args.profile == "graph"),
        offline=True,
    )
    handler_cls = _build_handler(rt, token, args.profile)
    server = ThreadingHTTPServer(("127.0.0.1", args.port), handler_cls)
    try:
        sys.stdout.write(f"NSN_SIDECAR_READY http://127.0.0.1:{args.port}\n")
        sys.stdout.flush()
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        rt.close()


if __name__ == "__main__":
    main()
