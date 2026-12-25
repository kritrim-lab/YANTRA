"""Train a small character-level GPT from scratch.

Reads data/*.txt, or any .txt in datasets attached on Kaggle. With neither, it
learns from the source code of Python's standard library, so it runs as is.
"""

import os
import pathlib

import torch
from torch import nn
from torch.nn import functional as F

import yantra

device = "cuda" if torch.cuda.is_available() else "cpu"
# Sized to finish in minutes on a CPU. Raise these on a GPU.
STEPS = 5000 if device == "cuda" else 500
BATCH_SIZE = 64 if device == "cuda" else 16
CONTEXT = 256 if device == "cuda" else 64
WIDTH = 384 if device == "cuda" else 128
HEADS = 6 if device == "cuda" else 4
LAYERS = 6 if device == "cuda" else 3
DROPOUT = 0.1
LEARNING_RATE = 1e-3 if device == "cpu" else 3e-4

torch.manual_seed(0)

files = [*pathlib.Path("data").glob("*.txt"), *pathlib.Path("/kaggle/input").rglob("*.txt")]
if not files:
    files = sorted(pathlib.Path(os.__file__).parent.glob("*.py"))
text = "\n".join(f.read_text(encoding="utf-8", errors="ignore") for f in files)

chars = sorted(set(text))
to_id = {c: i for i, c in enumerate(chars)}
data = torch.tensor([to_id[c] for c in text])
split = int(0.9 * len(data))
train_data, val_data = data[:split], data[split:]


def batch(source):
    starts = torch.randint(len(source) - CONTEXT - 1, (BATCH_SIZE,))
    x = torch.stack([source[i : i + CONTEXT] for i in starts])
    y = torch.stack([source[i + 1 : i + CONTEXT + 1] for i in starts])
    return x.to(device), y.to(device)


class Block(nn.Module):
    def __init__(self):
        super().__init__()
        self.norm1 = nn.LayerNorm(WIDTH)
        self.qkv = nn.Linear(WIDTH, 3 * WIDTH, bias=False)
        self.out = nn.Linear(WIDTH, WIDTH)
        self.norm2 = nn.LayerNorm(WIDTH)
        self.mlp = nn.Sequential(
            nn.Linear(WIDTH, 4 * WIDTH),
            nn.GELU(),
            nn.Linear(4 * WIDTH, WIDTH),
            nn.Dropout(DROPOUT),
        )

    def forward(self, x):
        b, t, _ = x.shape
        q, k, v = self.qkv(self.norm1(x)).view(b, t, 3, HEADS, -1).permute(2, 0, 3, 1, 4)
        a = F.scaled_dot_product_attention(
            q, k, v, is_causal=True, dropout_p=DROPOUT if self.training else 0.0
        )
        x = x + self.out(a.transpose(1, 2).reshape(b, t, WIDTH))
        return x + self.mlp(self.norm2(x))


class GPT(nn.Module):
    def __init__(self):
        super().__init__()
        self.token = nn.Embedding(len(chars), WIDTH)
        self.position = nn.Embedding(CONTEXT, WIDTH)
        self.blocks = nn.Sequential(*[Block() for _ in range(LAYERS)])
        self.norm = nn.LayerNorm(WIDTH)
        self.head = nn.Linear(WIDTH, len(chars))

    def forward(self, ids):
        x = self.token(ids) + self.position(torch.arange(ids.shape[1], device=ids.device))
        return self.head(self.norm(self.blocks(x)))

    @torch.no_grad()
    def generate(self, ids, length):
        for _ in range(length):
            logits = self(ids[:, -CONTEXT:])[:, -1]
            ids = torch.cat([ids, torch.multinomial(logits.softmax(-1), 1)], dim=1)
        return ids


def loss_on(source):
    x, y = batch(source)
    return F.cross_entropy(model(x).flatten(0, 1), y.flatten())


model = GPT().to(device)
optimizer = torch.optim.AdamW(model.parameters(), lr=LEARNING_RATE)
print(f"{len(text):,} characters from {len(files)} files, vocabulary of {len(chars)}")
print(f"{sum(p.numel() for p in model.parameters()):,} parameters on {device}")

for step in range(1, STEPS + 1):
    loss = loss_on(train_data)
    optimizer.zero_grad()
    loss.backward()
    nn.utils.clip_grad_norm_(model.parameters(), 1.0)
    optimizer.step()
    if step == 1 or step % (STEPS // 20) == 0:
        model.eval()
        with torch.no_grad():
            val = sum(loss_on(val_data).item() for _ in range(10)) / 10
        model.train()
        # Yantra charts these numbers as the model trains.
        yantra.log(step=step, train_loss=loss, val_loss=val)

torch.save({"model": model.state_dict(), "chars": chars}, "model.pt")
print("Saved model.pt\n")

model.eval()
start = torch.zeros((1, 1), dtype=torch.long, device=device)
print("".join(chars[i] for i in model.generate(start, 400)[0].tolist()))
