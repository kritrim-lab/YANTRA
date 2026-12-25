# Yantra

A Linux desktop app for writing and training machine learning models, on your own computer or on Kaggle. Built with Rust and Tauri.

- **Projects** start from a small GPT, a neural network, classic models or an empty file.
- **Editor** (Monaco) with Python completion, errors, go to definition, rename and formatting.
- **Notebooks** (`.ipynb`) with code and text cells, run by a real Jupyter kernel, with plots, tables and saved outputs.
- **Training charts** drawn live from the numbers your code logs.
- **Local runs** through [uv](https://docs.astral.sh/uv/), with live output and a terminal.
- **Kaggle runs** with a choice of accelerator, datasets and time limit, live logs, output files and GPU quota.

## Run it

You need Rust, Node.js and [Tauri's Linux packages](https://tauri.app/start/prerequisites/#linux), and [uv](https://docs.astral.sh/uv/), which Yantra uses for everything in Python.

```bash
npm install
npm run tauri dev
```

`npm run tauri build` makes the program at `src-tauri/target/release/yantra`, with `.deb` and `.rpm` packages. `cargo test` in `src-tauri` runs the tests.

## Python packages

Each project is a uv project. Its packages are listed in `pyproject.toml` and installed into its own `.venv`. Add one from Yantra's terminal with `uv add pandas`, or from a notebook cell with `!uv add pandas`. Folders that only have a `requirements.txt` work too.

## Training charts

`import yantra` works in any script or notebook Yantra runs, on this computer or on Kaggle:

```python
import yantra

for epoch in range(1, 11):
    ...
    yantra.log(step=epoch, train_loss=loss, val_loss=val_loss, accuracy=accuracy)
```

Any number works, including PyTorch tensors. Names that differ only by `train`, `val` or `test` share a chart. Each call prints one readable line, so the numbers are in the log too. The package is [one file](src-tauri/src/yantra.py) with no dependencies.

## Kaggle

Yantra drives Kaggle's official command-line tool (tested with 2.2.5), which handles sign-in. Yantra never reads your token. Run settings live in `kernel-metadata.json`, Kaggle's own format.

- Notebooks are created private.
- Kaggle accepts one source file per run, so Yantra packs all the project's `.py` files into the script or notebook it sends. Other files, such as data, need to be a Kaggle dataset.
- Kaggle's API can't stop a run from outside. The Stop button opens the notebook in your browser, and a time limit caps a run you forget about.

## Keys

| Key | Action |
| --- | --- |
| F5 | Run |
| Ctrl+S, Ctrl+Shift+S | Save, save all |
| Ctrl+P, Ctrl+Shift+F | Search file names and contents |
| Shift+Enter, Ctrl+Enter | Run a cell and move on, or stay |
| Ctrl+Shift+I | Format |
| F12, F2 | Go to definition, rename |
| Ctrl+B, Ctrl+J | Toggle sidebar, output |
| F1 | All editor commands |
