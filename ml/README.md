# MediCore HMS — Own NLU Model (`/ml`)

Self-trained lightweight transformer encoder (INTENT + BIO ENTITY tagging) exported to ONNX for in-process inference inside the Node.js backend (`onnxruntime-node`).

## Setup
```bash
cd ml
python -m venv .venv
# Windows:
.venv\Scripts\activate
# Linux/macOS:
source .venv/bin/activate

pip install -r requirements.txt
```

## Pipeline
1. **Generate synthetic dataset (8,000+ examples, zero real patient data):**
   ```bash
   python data/generate_dataset.py
   ```
2. **Run baseline & evaluation harness:**
   ```bash
   python model/evaluate.py --baseline
   ```
3. **Train transformer NLU model:**
   ```bash
   python model/train.py
   python model/evaluate.py --checkpoint artifacts/best_model.pt
   ```
4. **Export to ONNX & run parity test:**
   ```bash
   python model/export_onnx.py
   ```

