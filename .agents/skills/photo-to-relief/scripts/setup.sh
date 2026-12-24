#!/bin/bash
# Installs the models and Python environment under ~/.cache/photo-to-relief. --check only reports.
set -euo pipefail
C="$HOME/.cache/photo-to-relief"; REV=3d835ec1a5802d64a8b8b15f817a1ab54809bfe4
DA3=7a799a7f95eb8d4c404c2ca8be3dc3276b350a417ddc4420db72ba850cc0e960
BIR=5600024376f572a557870a5eb0afb1e5961636bef4e1e22132025467d0f03333
miss=0
[ -x "$C/venv/bin/python" ] && "$C/venv/bin/python" -c 'import torch,cv2,scipy,onnxruntime,addict,omegaconf,einops,safetensors' 2>/dev/null || { echo "missing: python packages"; miss=1; }
[ -d "$C/da3/src" ] || { echo "missing: depth code"; miss=1; }
[ -f "$C/da3.safetensors" ] || { echo "missing: depth model"; miss=1; }
[ -f "$C/birefnet.onnx" ] || { echo "missing: cutout model"; miss=1; }
[ $miss = 0 ] && { echo ready; exit 0; }
[ "${1:-}" = "--check" ] && exit 1
mkdir -p "$C"
get(){ [ -f "$2" ] && return 0; curl -sSfL -o "$2.part" "$1"; echo "$3  $2.part" | shasum -a 256 -c -; mv "$2.part" "$2"; }
get https://huggingface.co/depth-anything/DA3MONO-LARGE/resolve/main/model.safetensors "$C/da3.safetensors" $DA3 & p1=$!
get https://huggingface.co/onnx-community/BiRefNet_lite-ONNX/resolve/main/onnx/model.onnx "$C/birefnet.onnx" $BIR & p2=$!
if [ ! -d "$C/da3/src" ]; then rm -rf "$C/da3"; git clone -q https://github.com/bytedance-seed/depth-anything-3 "$C/da3"; git -C "$C/da3" checkout -q $REV; fi
PY=$(command -v python3.12 || command -v python3.13 || command -v python3.11) || { echo "Python 3.11 to 3.13 is needed"; exit 1; }
"$PY" -m venv "$C/venv"
"$C/venv/bin/pip" -q install addict==2.4.0 einops==0.8.2 numpy==2.5.5 omegaconf==2.4.0 onnxruntime==1.32.0 opencv-python-headless==5.1.0.95 safetensors==0.8.0 scipy==1.18.1 torch==2.16.0 torchvision==0.29.2 tqdm==4.70.2
wait $p1; wait $p2; echo ready
