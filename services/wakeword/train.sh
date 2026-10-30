#!/usr/bin/env bash
# Train a wake word end to end, installing and downloading what is missing first.
# Usage (inside WSL): train.sh "<phrase>" <slug> <output folder> ["near miss|another near miss"]
# The app runs this through wsl.exe and reads the JSON progress lines on stdout.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
note() { printf '{"type":"progress","stage":"%s","progress":0,"overall":0,"message":"%s"}\n' "$1" "$2"; }

if [ ! -x ~/wakeword/.venv/bin/python ]; then
  note setup "Installing the training tools (first run only)"
  bash "$HERE/setup.sh" >&2
fi
if [ ! -f ~/wakeword/data/openwakeword_features_ACAV100M_2000_hrs_16bit.npy ] || [ -z "$(ls -A ~/wakeword/data/audioset_16k 2>/dev/null)" ]; then
  note download "Downloading the training data, about 20 GB (first run only)"
  (cd ~/wakeword && .venv/bin/python "$HERE/download_data.py" >&2)
fi
cd ~/wakeword
exec .venv/bin/python "$HERE/train_wake_word.py" --phrase "$1" --slug "$2" --out "$3" --negatives "${4:-}"
