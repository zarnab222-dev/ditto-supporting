# matchup lab: free linux deploy

a cpu-only container for the matchup lab api: `numpy` + `onnxruntime` + the prizeline ffi `.so`.
no pytorch, cuda, fastenc, agent-lab or `cards_standard.json` inside. it targets a **free hugging
face docker space** (2 vcpu, 16 gb ram, $0, no card) and also runs on cloud run, render or modal,
which set `$PORT`.

```
vercel (ditto-site /api/lab) --X-Lab-Passphrase--> hf space :7860 (matchup_lab.server --onnx)
                                                     |- private hf model repo: model.onnx + meta.json (pulled at boot with HF_TOKEN)
                                                     '- libprizeline_ffi.so + data/ (card map, schema, slim pool)
```

every result the lab returns is a **simulation**: one policy plays both seats.

## 1. export the model (local, cpu)

```powershell
.venv\Scripts\python.exe -m pip install onnx onnxscript onnxruntime   # export-time only; check first, see note
.venv\Scripts\python.exe -m matchup_lab.export_onnx --out-dir .cache\onnx\spec_e_large
```

- `--ckpt` defaults to the newest ledger-promoted checkpoint whose sha16 matches. `--fp16` also
  writes an fp16-weight model with a looser parity gate (|Δlogit| < 5e-2).
- the export clears `CUDA_VISIBLE_DEVICES`, so it never touches a gpu a training run owns.
- the run ends with an ort-vs-pytorch parity check on real prizeline batches and exits non-zero
  unless max |Δlogit| < 1e-3, max |Δvalue| < 1e-4 and the -inf option masks match. the numbers
  are in `meta.json` under `parity`.
- output: `model.onnx` (about 115 mb, fp32) and `meta.json`. large models also get `model.onnx.data`.

note: `.venv` does not ship `onnx` / `onnxscript` / `onnxruntime`. if you'd rather not add them,
install to a side folder and append it to `sys.path`:
`uv pip install --python .venv\Scripts\python.exe --target C:\tmp\ortpkgs onnx onnxscript onnxruntime onnx-ir ml_dtypes protobuf flatbuffers`.

## 2. upload the weights to a private model repo

1. create a **private** model repo: https://huggingface.co/new (type: model, visibility: private).
2. upload `model.onnx`, `meta.json` (and `model.onnx.data` if present):
   ```powershell
   hf upload <you>/ditto-lab-weights .cache\onnx\spec_e_large . --repo-type model
   ```
3. create a **read** token scoped to that repo: https://huggingface.co/settings/tokens (fine-grained, read access to the one repo).

## 3. stage the build context

```powershell
.venv\Scripts\python.exe -m matchup_lab.deploy.stage_context --out ..\ditto-lab-space --prizeline-lib .cache\libprizeline_ffi_cb5160f.so
```

- `--prizeline-lib` ships the prebuilt cb5160f linux `.so` (it matches the cb5160f card map and the
  schema descriptor). `--prizeline-src <workspace or .tar.gz>` makes docker build it with `rust:1.85-slim` instead.
- the folder becomes the space repo. for a public space it is public: prizeline source (if you
  stage it), card map, schema descriptor and deck lists. weights are never staged.

## 4. create the free docker space

1. https://huggingface.co/new-space: sdk **docker**, hardware **cpu basic (free)**, visibility **public**
   (a private space needs an hf token on every request, which the vercel proxy doesn't send; the passphrase is the gate).
2. in the space: settings → variables and secrets:

   | name | kind | value |
   |---|---|---|
   | `HF_TOKEN` | secret | the read token from step 2 |
   | `MODEL_HF_REPO` | variable | `<you>/ditto-lab-weights` |
   | `MATCHUP_LAB_PASSPHRASE` | secret | the friend passphrase |
   | `MODEL_HF_REVISION` | variable (optional) | pin a weights commit |
   | `MATCHUP_LAB_RATE_LIMIT` | variable (optional) | simulate calls per ip per 600 s, default 12, `0` = off |
   | `MATCHUP_LAB_MAX_GAMES` | variable (optional) | default 16 when a passphrase is set |

3. push the staged folder:
   ```powershell
   cd ..\ditto-lab-space; git init; git remote add origin https://huggingface.co/spaces/<you>/ditto-lab; git add -A; git commit -m "matchup lab"; git push -u origin main
   ```
4. check it: `curl https://<you>-ditto-lab.hf.space/api/health` should return `"ok": true` and `"auth_required": true`.

## 5. point the site at it

vercel → ditto-site → settings → environment variables: `LAB_BACKEND_URL = https://<you>-ditto-lab.hf.space`,
then redeploy. `api/lab.js` forwards `X-Lab-Passphrase` and the client ip (`X-Forwarded-For`).

## runtime knobs (env, all optional)

| env | default | meaning |
|---|---|---|
| `PORT` | 7860 | listen port (cloud run / render set it) |
| `MATCHUP_LAB_ONNX` | | model already on disk; skips the download |
| `MATCHUP_LAB_MODEL_DIR` | `/tmp/models` | download folder |
| `MODEL_HF_FILENAME` / `MODEL_HF_SUBDIR` | `model.onnx` / | file layout inside the model repo |
| `MATCHUP_LAB_REPLAY_BACKEND` | `auto` | `auto` = prizeline when the `.so` exports `prizeline_pool_snapshot_json`, else replays off |
| `MATCHUP_LAB_THREADS` / `MATCHUP_LAB_ORT_THREADS` | 1 / 2 | engine threads per game pool / onnxruntime intra-op threads |
| `MATCHUP_LAB_RATE_WINDOW` | 600 | rate-limit window, seconds |

## known limits

- **replays**: the board view comes from `prizeline_pool_snapshot_json`, which no cached prizeline
  build exports yet (cb5160f doesn't). until a `.so` with it is staged, `/api/simulate` returns the
  spread plus `"replay": null, "replay_unavailable": "..."`, and `/api/health` reports `"replay_available": false`.
- **speed** (measured locally, 8 cores, ort 4 threads): a 4-game spread took about 7 s. the free
  tier's 2 vcpu will be slower; `MATCHUP_LAB_MAX_GAMES` keeps requests bounded.
- **sleep**: free spaces sleep after inactivity; the first request after that waits for boot plus
  the weights download (about 115 mb).
- **rate limit**: keyed on the first `X-Forwarded-For` hop, which a direct caller can forge. it is a
  politeness guard behind the passphrase, not abuse protection.
