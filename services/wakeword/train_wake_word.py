"""Train an openWakeWord model for any phrase: the process that produced hey_echo_v0.1.onnx.

Run in the WSL training venv from ~/wakeword (train.sh does both):
    python train_wake_word.py --phrase "hey echo" --slug hey_echo --out /mnt/c/.../wake-words

Each run works in ~/wakeword/models/<slug>/ and resumes there: clips, extra clips and features
already on disk are kept. Progress goes to stdout as JSON lines, which the app parses:
    {"type": "progress", "stage": "generate", "progress": 0.42, "overall": 0.21, "message": "..."}
    {"type": "done", "model": "/mnt/c/.../hey_echo.onnx", "metrics": {...}}
    {"type": "error", "message": "..."}
Everything else (the tools' own logs) goes to stderr.
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
import time
import uuid
from pathlib import Path

HOME = Path.home() / "wakeword"
TRAIN_PY = HOME / "openWakeWord" / "openwakeword" / "train.py"
DATA = HOME / "data"

# Overall progress share of each stage (setup and downloads are reported by train.sh).
STAGES = {"generate": (0.0, 0.5), "extra": (0.5, 0.6), "augment": (0.6, 0.75), "train": (0.75, 1.0)}
# Clip-generation sub-steps, in the order train.py runs them, with their share of the stage.
GENERATE_STEPS = [("positive clips for training", 0.45), ("positive clips for testing", 0.03),
                  ("negative clips for training", 0.49), ("negative clips for testing", 0.03)]


def emit(kind: str, **fields) -> None:
    print(json.dumps({"type": kind, **fields}), flush=True)


def progress(stage: str, fraction: float, message: str) -> None:
    start, end = STAGES[stage]
    fraction = max(0.0, min(1.0, fraction))
    emit("progress", stage=stage, progress=round(fraction, 4), overall=round(start + (end - start) * fraction, 4),
         message=message)


def near_misses(phrase: str, extra: list[str]) -> list[str]:
    """Phrases that sound close to the wake word. For "hey echo", these were what false-triggered
    the first models: "the echo was really loud", "they echo each other"."""
    words = phrase.lower().split()
    last = words[-1]
    found = [last, f"the {last}", f"they {last}", f"a {last}", f"an {last}", f"that {last}", f"this {last}",
             f"{last}s", f"{last} {last}", f"the {last} was really loud", f"they {last} each other",
             f"there's a {last} in here", f"say {last}", f"may {last}"]
    if len(words) > 1:
        head = " ".join(words[:-1])
        found += [head, f"{head} you", f"{head} there", f"{head} go"]
    return list(dict.fromkeys(found + [e.strip().lower() for e in extra if e.strip()]))


def positive_variants(phrase: str) -> list[str]:
    """The phrase with a pause after its first word ("hey, echo"), which plain synthesis rarely makes."""
    words = phrase.lower().split()
    if len(words) < 2:
        return [phrase.lower()]
    head, rest = words[0], " ".join(words[1:])
    return [f"{head}, {rest}", f"{head}... {rest}", phrase.lower()]


def write_config(work: Path, slug: str, phrase: str, negatives: list[str], samples: int, steps: int) -> Path:
    import yaml

    background = [str(p) for p in (DATA / "audioset_16k", DATA / "fma") if p.exists() and any(p.iterdir())]
    config = {
        "model_name": slug,
        "target_phrase": [phrase.lower()],
        "custom_negative_phrases": negatives,
        "n_samples": samples,
        "n_samples_val": max(500, samples // 15),
        "tts_batch_size": 50,
        "augmentation_batch_size": 16,
        "piper_sample_generator_path": str(HOME / "piper-sample-generator"),
        "output_dir": str(work),
        "rir_paths": [str(DATA / "mit_rirs")],
        "background_paths": background,
        "background_paths_duplication_rate": [1] * len(background),
        "false_positive_validation_data_path": str(DATA / "validation_set_features.npy"),
        "augmentation_rounds": 1,
        "feature_data_files": {"ACAV100M_sample": str(DATA / "openwakeword_features_ACAV100M_2000_hrs_16bit.npy")},
        "batch_n_per_class": {"ACAV100M_sample": 1024, "adversarial_negative": 50, "positive": 50},
        # The settings of the shipped hey_echo model (v4 in README.md).
        "model_type": "dnn",
        "layer_size": 64,
        "steps": steps,
        "max_negative_weight": 500,
        "target_false_positives_per_hour": 1.0,
    }
    path = work / "config.yml"
    path.write_text(yaml.safe_dump(config, sort_keys=False))
    return path


def run(args: list[str], on_line) -> None:
    """Run a command, passing each output line (tqdm's \\r updates included) to on_line."""
    proc = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, cwd=HOME)
    buffer = b""
    assert proc.stdout is not None
    while True:
        chunk = proc.stdout.read1(4096) if hasattr(proc.stdout, "read1") else proc.stdout.read(4096)
        if not chunk:
            break
        sys.stderr.buffer.write(chunk)
        buffer += chunk
        parts = re.split(rb"[\r\n]", buffer)
        buffer = parts.pop()
        for part in parts:
            if part.strip():
                on_line(part.decode("utf-8", "replace"))
    if proc.wait() != 0:
        raise RuntimeError(f"{Path(args[1]).name} {' '.join(args[2:4])} failed (exit {proc.returncode})")


def generate(config: Path) -> None:
    state = {"step": 0, "fraction": 0.0}

    def on_line(line: str) -> None:
        for i, (name, _) in enumerate(GENERATE_STEPS):
            if f"Generating {name}" in line:
                state["step"], state["fraction"] = i, 0.0
        match = re.search(r"Batch (\d+)/(\d+) complete", line)
        if match:
            state["fraction"] = int(match.group(1)) / int(match.group(2))
        done = sum(w for _, w in GENERATE_STEPS[: state["step"]])
        name, weight = GENERATE_STEPS[state["step"]]
        progress("generate", done + weight * state["fraction"], f"Synthesizing {name}")

    progress("generate", 0, "Synthesizing clips")
    run([sys.executable, str(TRAIN_PY), "--training_config", str(config), "--generate_clips"], on_line)


def extra_clips(work: Path, slug: str, negatives: list[str], phrase: str, samples: int) -> None:
    marker = work / ".extra_clips_done"
    if marker.exists():
        return
    sys.path.insert(0, str(HOME / "piper-sample-generator"))
    from generate_samples import generate_samples

    clips = work / slug
    # The amounts hey_echo used at 30,000 samples, scaled with the sample count.
    scale = samples / 30000
    plan = [(negatives, "negative_train", 8000, 25), (negatives, "negative_test", 600, 25),
            (positive_variants(phrase), "positive_train", 5000, 50), (positive_variants(phrase), "positive_test", 300, 50)]
    plan = [(texts, folder, max(20, round(n * scale)), batch) for texts, folder, n, batch in plan]
    total = sum(n for _, _, n, _ in plan)
    done = 0
    for texts, folder, n, batch in plan:
        progress("extra", done / total, f"Synthesizing extra {folder.replace('_', ' ')} clips")
        generate_samples(text=texts, max_samples=n, batch_size=batch, noise_scales=[0.98], noise_scale_ws=[0.98],
                         length_scales=[0.75, 1.0, 1.25], output_dir=str(clips / folder), auto_reduce_batch_size=True,
                         file_names=[f"extra_{uuid.uuid4().hex}.wav" for _ in range(n)])
        done += n
    marker.touch()
    progress("extra", 1, "Extra clips done")


def augment(config: Path, work: Path) -> None:
    marker = work / ".augment_done"
    if marker.exists():
        return
    state = {"set": -1, "last": 1.0}

    def on_line(line: str) -> None:
        match = re.search(r"Computing features:\s+(\d+)%", line)
        if match:
            pct = int(match.group(1)) / 100
            if pct < state["last"]:
                state["set"] += 1  # a new feature set started
            state["last"] = pct
            progress("augment", (max(state["set"], 0) + pct) / 4, "Adding noise and reverb, computing features")

    progress("augment", 0, "Adding noise and reverb, computing features")
    run([sys.executable, str(TRAIN_PY), "--training_config", str(config), "--augment_clips", "--overwrite"], on_line)
    marker.touch()


def train(config: Path) -> dict:
    # train.py trains in three passes: the main run, then two shorter fine-tuning passes.
    state = {"phase": 0, "last": 0.0}
    metrics: dict = {}
    weights = [0.8, 0.1, 0.1]

    def on_line(line: str) -> None:
        match = re.search(r"Training:\s+(\d+)%", line)
        if match:
            pct = int(match.group(1)) / 100
            if pct + 0.2 < state["last"]:
                state["phase"] = min(state["phase"] + 1, 2)
            state["last"] = pct
            done = sum(weights[: state["phase"]])
            progress("train", done + weights[state["phase"]] * pct, "Training the model")
        for key, label in (("accuracy", "Accuracy"), ("recall", "Recall"), ("falsePositivesPerHour", "False Positives per Hour")):
            found = re.search(rf"Final Model {label}: ([0-9.eE+-]+)", line)
            if found:
                metrics[key] = round(float(found.group(1)), 4)

    progress("train", 0, "Training the model")
    try:
        run([sys.executable, str(TRAIN_PY), "--training_config", str(config), "--train_model"], on_line)
    except RuntimeError:
        # The TFLite export after the ONNX save fails on a protobuf mismatch; the ONNX model is what we need.
        if "recall" not in metrics:
            raise
    return metrics


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--phrase", required=True)
    ap.add_argument("--slug", required=True)
    ap.add_argument("--out", required=True, type=Path, help="folder for <slug>.onnx and <slug>.json")
    ap.add_argument("--negatives", default="", help="extra near-miss phrases, separated by |")
    ap.add_argument("--samples", type=int, default=30000)
    ap.add_argument("--steps", type=int, default=100000, help="training steps (smaller for a quick smoke test)")
    a = ap.parse_args()

    if not re.fullmatch(r"[a-z][a-z' ]{1,38}[a-z]", a.phrase.lower().strip()) or not re.fullmatch(r"[a-z0-9_]{2,40}", a.slug):
        emit("error", message="The phrase must be 3-40 letters and spaces; the slug lowercase letters, digits and _.")
        sys.exit(2)
    phrase = " ".join(a.phrase.lower().split())
    work = HOME / "models" / a.slug
    work.mkdir(parents=True, exist_ok=True)
    negatives = near_misses(phrase, a.negatives.split("|"))
    started = time.time()
    try:
        config = write_config(work, a.slug, phrase, negatives, a.samples, a.steps)
        generate(config)
        extra_clips(work, a.slug, negatives, phrase, a.samples)
        augment(config, work)
        metrics = train(config)
        model = work / f"{a.slug}.onnx"
        if not model.exists():
            raise RuntimeError("training finished without writing an ONNX model")
        a.out.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(model, a.out / f"{a.slug}.onnx")
        meta = {"phrase": phrase, "slug": a.slug, "metrics": metrics, "nearMisses": negatives,
                "samples": a.samples, "trainedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "durationS": round(time.time() - started)}
        (a.out / f"{a.slug}.json").write_text(json.dumps(meta, indent=1))
        emit("done", model=str(a.out / f"{a.slug}.onnx"), metrics=metrics)
    except Exception as error:  # report, so the app shows why
        emit("error", message=str(error))
        sys.exit(1)


if __name__ == "__main__":
    main()
