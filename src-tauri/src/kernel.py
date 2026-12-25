"""Runs a Jupyter kernel in this Python for Yantra, speaking one JSON message per line."""

import json
import subprocess
import sys
import threading
from queue import Empty

from jupyter_client import KernelManager
from jupyter_client.kernelspec import KernelSpec, KernelSpecManager

FORWARD = {
    "stream", "display_data", "update_display_data", "execute_result",
    "execute_input", "error", "clear_output", "status",
}  # fmt: skip


class ThisPython(KernelSpecManager):
    """Always this project's interpreter, whatever kernels the user has registered."""

    def get_kernel_spec(self, kernel_name):
        argv = [sys.executable, "-m", "ipykernel_launcher", "-f", "{connection_file}"]
        return KernelSpec(argv=argv, display_name="Python 3", language="python")


def send(**message):
    print(json.dumps(message, default=str), flush=True)


def forward(client, cells):
    while True:
        try:
            message = client.get_iopub_msg(timeout=1)
        except Empty:
            if not manager.is_alive():
                send(type="dead")
                return
            continue
        cell = cells.get(message["parent_header"].get("msg_id"))
        if cell and message["msg_type"] in FORWARD:
            send(type=message["msg_type"], cell=cell, content=message["content"])


manager = KernelManager(kernel_spec_manager=ThisPython())
# The kernel's own streams would corrupt the messages; cell output arrives over its sockets.
manager.start_kernel(stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    client = manager.client()
    client.start_channels()
    client.wait_for_ready(timeout=60)
    cells = {}
    threading.Thread(target=forward, args=(client, cells), daemon=True).start()
    send(type="ready")
    for line in sys.stdin:
        request = json.loads(line)
        if request["type"] == "interrupt":
            manager.interrupt_kernel()
            continue
        while client.shell_channel.msg_ready():
            client.get_shell_msg()
        content = {
            "code": request["code"], "silent": False, "store_history": True,
            "user_expressions": {}, "allow_stdin": False, "stop_on_error": True,
        }  # fmt: skip
        message = client.session.msg("execute_request", content)
        # Recorded before sending, so the first output already knows its cell.
        cells[message["header"]["msg_id"]] = request["cell"]
        client.shell_channel.send(message)
finally:
    manager.shutdown_kernel(now=True)
