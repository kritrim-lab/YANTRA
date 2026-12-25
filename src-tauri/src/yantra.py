"""Live training charts for Yantra.

    import yantra

    for epoch in range(1, 11):
        ...
        yantra.log(step=epoch, loss=loss, val_loss=val_loss, accuracy=accuracy)

Each call prints one line, which Yantra turns into charts. Outside Yantra it is
just a readable log line. Names that differ only by train, val or test share a chart.
"""

import itertools
import os

__all__ = ["log"]

_steps = itertools.count(1)


def _number(value):
    # Tensors and arrays give their value through item(); float() alone warns on some of them.
    return float(value.item() if hasattr(value, "item") else value)


def log(metrics=None, /, step=None, **more):
    """Chart some numbers. Without a step, calls are counted 1, 2, 3 and so on."""
    values = {**(metrics or {}), **more}
    # In multi-GPU training every process runs this code, but only the first should report.
    if not values or os.environ.get("RANK", "0") != "0":
        return
    step = next(_steps) if step is None else _number(step)
    pairs = [f"step={int(step) if step == int(step) else step}"]
    for name, value in values.items():
        name = "_".join(str(name).replace("=", " ").split())
        pairs.append(f"{name}={_number(value):.6g}")
    print("[yantra]", *pairs, flush=True)
