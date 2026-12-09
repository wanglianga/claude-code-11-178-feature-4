#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""会后回访 · 双屏沟通工具本地/容器服务器（修复版）。

完整保留附件复现服务器的全部端点与语义：
  * GET  /archive-status              复盘资料记录数（仅本人显式打开时调用）
  * GET  /archive-search?q=...        按 current + 历史版本命中；「喝水」注入 240ms 慢响应
  * POST /archive-correction          EV-3042 由「温水」v2 更正为「常温水」v3（幂等）
  * GET  /release /received /receipt-deliveries /permission
  * POST /publish /complete /revoke /receipt-status /submit
  * 静态资源统一 Cache-Control: no-store

在附件基础上仅补充工程化能力（不改变题面行为）：
  * --host/--port/--log CLI，兼容附件 `python lab.py dist` 的随机端口用法；
  * /healthz 健康检查（Docker healthcheck 与验证套件使用）；
  * 资源请求 JSONL 计时日志，供验证报告记录“实际等待与取得的资源”。
"""

from contextlib import contextmanager
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import argparse
import json
import sys
import threading
import time
from pathlib import Path
from threading import Event, Thread
from urllib.parse import parse_qs, urlsplit


class LabState:
    def __init__(self, archive, log_path=None):
        self.release = 1
        self.missing = False
        self.attempt = 0
        self.revoked = False
        self.received = {}
        self.receipt_deliveries = []
        self.archive = archive
        self.log_path = Path(log_path) if log_path else None
        if self.log_path:
            self.log_path.parent.mkdir(parents=True, exist_ok=True)
        self._log_lock = threading.Lock()

    def log_request(self, entry):
        if not self.log_path:
            return
        with self._log_lock:
            try:
                with self.log_path.open("a", encoding="utf-8") as fh:
                    fh.write(json.dumps(entry, ensure_ascii=False) + "\n")
            except OSError:
                pass


def make_handler(root, state):
    class Handler(SimpleHTTPRequestHandler):
        def __init__(self, *args):
            super().__init__(*args, directory=str(root))

        def log_message(self, *_):
            pass

        def end_headers(self):
            self.send_header("Cache-Control", "no-store")
            super().end_headers()

        def reply(self, value, status=200):
            data = json.dumps(value, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            started = time.perf_counter()
            url = urlsplit(self.path)
            name = url.path
            try:
                if name == "/healthz":
                    self.reply({"ok": True, "records": len(state.archive)})
                    return
                if name == "/release":
                    self.reply(state.release)
                elif name == "/received":
                    self.reply(list(state.received.values()))
                elif name == "/receipt-deliveries":
                    self.reply(state.receipt_deliveries)
                elif name == "/archive-status":
                    self.reply({"records": len(state.archive)})
                elif name == "/archive-search":
                    query = parse_qs(url.query).get("q", [""])[0]
                    if query == "喝水":
                        # 附件原始延迟注入：快速改查竞态就靠这条慢响应复现。
                        time.sleep(0.24)
                    rows = [
                        row for row in state.archive
                        if query in row["current"]
                        or any(query in term for term in row["revisions"])
                    ]
                    self.reply(rows)
                elif name == "/permission":
                    self.reply(not state.revoked)
                elif name == "/cards/v2-1.png" and state.missing:
                    self.send_error(404)
                else:
                    if name in ("/clip-2.wav", "/badges.svg"):
                        time.sleep(0.35)
                    if name == "/audio-index.json":
                        time.sleep(0.63)
                    super().do_GET()
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
                pass
            finally:
                state.log_request({
                    "t": round(time.time(), 3),
                    "method": "GET",
                    "path": name,
                    "query": url.query,
                    "status": getattr(self, "_status_code", 0) or 200,
                    "ms": round((time.perf_counter() - started) * 1000, 1),
                })

        def send_response(self, code, message=None):
            self._status_code = code
            super().send_response(code, message)

        def do_POST(self):
            started = time.perf_counter()
            url = urlsplit(self.path)
            name = url.path
            try:
                if name == "/publish":
                    state.release, state.missing = 2, True
                    self.reply(state.release)
                elif name == "/complete":
                    state.missing = False
                    self.reply(state.release)
                elif name == "/revoke":
                    state.revoked = True
                    self.reply(True)
                elif name == "/archive-correction":
                    # 附件语义：仅 EV-3042，且只在 v2 时升级一次；重复点击保持幂等。
                    row = next(item for item in state.archive if item["id"] == "EV-3042")
                    if row["version"] == 2:
                        row["revisions"].append(row["current"])
                        row.update(current="常温水", version=3)
                    self.reply(row)
                elif name == "/receipt-status":
                    ids = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    self.reply([receipt_id for receipt_id in ids if receipt_id in state.received])
                elif name == "/submit":
                    rows = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    state.attempt += 1
                    state.receipt_deliveries.append([row["id"] for row in rows])
                    for row in rows[:3] if state.attempt == 1 else rows:
                        state.received.setdefault(
                            row["id"], dict(row, booked=round(time.time() * 1000))
                        )
                    self.reply([row["id"] for row in (rows[:2] if state.attempt == 1 else rows)])
                else:
                    self.send_error(404)
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
                pass
            finally:
                state.log_request({
                    "t": round(time.time(), 3),
                    "method": "POST",
                    "path": name,
                    "query": url.query,
                    "status": getattr(self, "_status_code", 0) or 200,
                    "ms": round((time.perf_counter() - started) * 1000, 1),
                })

    return Handler


def build_server(root, host="127.0.0.1", port=0, log_path=None):
    archive_file = root / "archive.json"
    archive = json.loads(archive_file.read_text(encoding="utf-8")) if archive_file.exists() else []
    state = LabState(archive, log_path)
    server = ThreadingHTTPServer((host, port), make_handler(root, state))
    server.lab_state = state
    return server


@contextmanager
def hosting(root, host="127.0.0.1", port=0, log_path=None):
    """与附件 lab.py 相同的上下文管理器用法（测试可 import）。"""
    root = Path(root).resolve()
    server = build_server(root, host, port, log_path)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://{host}:{server.server_port}"
    finally:
        server.shutdown()
        thread.join()
        server.server_close()


def main(argv=None):
    parser = argparse.ArgumentParser(description="会后回访双屏沟通工具服务器")
    parser.add_argument("root", nargs="?", default="dist", help="静态资源目录（默认 dist）")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0, help="端口；0 表示随机端口（附件默认）")
    parser.add_argument("--log", default=None, help="请求计时 JSONL 日志路径（可选）")
    args = parser.parse_args(argv)

    root = Path(args.root).resolve()
    if not root.is_dir():
        print(f"根目录不存在: {root}", file=sys.stderr)
        return 2

    server = build_server(root, args.host, args.port, args.log)
    url = f"http://{args.host}:{server.server_port}"
    print(url, flush=True)  # 与附件一致：验证脚本按这一行解析端口
    print(f"本人回看入口: {url}/", flush=True)
    print(f"搭档屏入口:   {url}/?peer", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止", flush=True)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
