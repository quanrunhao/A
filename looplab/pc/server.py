import sys, os, re, json, time, queue, random, secrets, threading, subprocess, webbrowser, io, base64
import urllib.request, urllib.error
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, Request, HTTPException
from fastapi.responses import HTMLResponse, JSONResponse, FileResponse, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
import uvicorn

APP_NAME = "LoopLab"
SERVER_VERSION = "1"      # 화면 버전(V00N)은 GitHub의 looplab/index.html 안에 있습니다

GH_REPO = "quanrunhao/A"
GH_RAW = f"https://raw.githubusercontent.com/{GH_REPO}/main/looplab/"
PAGES_URL = "https://quanrunhao.github.io/A/looplab/"
EP_BRANCH, EP_PATH = "endpoint", "looplab/endpoint.json"
WEB_FILES = ["index.html", "studio.js", "studio.css", "manifest.webmanifest", "sw.js", "icon-192.png", "icon-512.png", "apple-touch-icon.png"]

BASE = Path(__file__).parent.resolve()
OUT = BASE / "output"
WEB = BASE / "web"
OUT.mkdir(exist_ok=True)
WEB.mkdir(exist_ok=True)
PORT = int(os.environ.get("PORT", "8000"))
MOCK = os.environ.get("MOCK") == "1"            # 테스트용(모델 없이 가짜 소리)
NO_TUNNEL = os.environ.get("NO_TUNNEL") == "1"


# ---------------------------------------------------------------- 접속 키
def load_key():
    if os.environ.get("ACCESS_KEY"):
        return os.environ["ACCESS_KEY"]
    f = BASE / "key.txt"
    if f.exists() and f.read_text(encoding="utf-8").strip():
        return f.read_text(encoding="utf-8").strip()
    alphabet = "abcdefghjkmnpqrstuvwxyz23456789"
    k = "".join(secrets.choice(alphabet) for _ in range(8))
    f.write_text(k, encoding="utf-8")
    return k


KEY = load_key()
tunnel_url = None
published = False


# ---------------------------------------------------------------- 모델
pipe = None
model = {"ready": False, "error": None}


def load_model():
    global pipe
    try:
        if MOCK:
            time.sleep(1.5)
        else:
            import torch
            from diffusers import StableAudioPipeline
            pipe = StableAudioPipeline.from_pretrained(
                "stabilityai/stable-audio-open-1.0", torch_dtype=torch.float16
            ).to("cuda")
        model["ready"] = True
        print("[모델] 준비 완료")
    except Exception as e:
        model["error"] = str(e)
        print("[모델] 로딩 실패:", e)


def mock_audio(sec, bpm, seed, sr=44100):
    import numpy as np
    rng = np.random.default_rng(seed)
    n = int(sec * sr)
    y = np.zeros(n)
    if not bpm:
        y = rng.normal(0, 0.2, n) * np.exp(-np.arange(n) / sr * 0.8)
        y = np.convolve(y, np.ones(20) / 20, "same")
        return [np.stack([y, y], 1).astype("float32")], sr
    beat = 60 / (bpm or 120)
    t0 = 0.0
    while t0 < sec:
        i = int(t0 * sr)
        m = min(n - i, int(0.25 * sr))
        tt = np.arange(m) / sr
        y[i:i + m] += np.sin(2 * np.pi * (50 + 100 * np.exp(-tt * 30)) * tt) * np.exp(-tt * 12)
        t0 += beat
    y += rng.normal(0, 0.01, n)
    return [np.stack([y, y], 1).astype("float32")], sr


def postprocess(a, sr, post):
    import numpy as np
    if post.get("trim"):
        env = np.abs(a).max(axis=1)
        idx = np.where(env > max(env.max() * 0.02, 1e-4))[0]
        if len(idx):
            pad = int(0.01 * sr)
            a = a[max(idx[0] - pad, 0): idx[-1] + pad]
    n = len(a)
    if post.get("loop") and n > sr:
        x = min(int(0.5 * sr), n // 3)
        head, tail = a[:x], a[-x:]
        w = np.linspace(0, 1, x)[:, None]
        mid = a[x:-x] if n - 2 * x > 0 else a[:0]
        # tail fades into head: result = body + crossfaded seam moved to the start
        seam = tail * (1 - w) + head * w
        a = np.concatenate([seam, a[x:n - x]]) if len(mid) else seam
    elif post.get("fade") and n > 200:
        fi, fo = min(int(0.005 * sr), n // 4), min(int(0.03 * sr), n // 4)
        a = a.copy()
        a[:fi] *= np.linspace(0, 1, fi)[:, None]
        a[-fo:] *= np.linspace(1, 0, fo)[:, None]
    if post.get("norm"):
        pk = float(np.abs(a).max())
        if pk > 1e-4:
            a = a * (0.89 / pk)
    return a.astype("float32")


def generate(p):
    import numpy as np
    import soundfile as sf
    seed = random.randint(0, 2**31 - 1)
    full = p["prompt"]
    post = p.get("post") or {}
    if p.get("kind") == "sample" and post.get("nomusic") and "no music" not in full.lower():
        full += ", no music"
    if p.get("bpm"):
        full += f", {p['bpm']} BPM"
    if p.get("key"):
        full += f", {p['key']}"
    if MOCK:
        arrs, sr = mock_audio(p["seconds"], p.get("bpm"), seed)
        arrs = arrs * p["count"]
    else:
        import torch
        audios = pipe(
            full,
            negative_prompt=p.get("negative") or None,
            guidance_scale=p.get("guidance", 7.0),
            num_inference_steps=p["steps"],
            audio_end_in_s=p["seconds"],
            num_waveforms_per_prompt=p["count"],
            generator=torch.Generator("cuda").manual_seed(seed),
        ).audios
        arrs = [a.T.float().cpu().numpy() for a in audios]
        sr = pipe.vae.sampling_rate
        torch.cuda.empty_cache()
    stamp = time.strftime("%Y%m%d_%H%M%S")
    names = []
    for i, a in enumerate(arrs):
        a = np.clip(a, -1.0, 1.0)
        if p.get("kind") == "sample" and post:
            a = postprocess(a, sr, post)
        name = f"{stamp}_{seed}_{i}"
        sf.write(str(OUT / f"{name}.wav"), a, sr, subtype="PCM_16")
        meta = {
            "name": name, "prompt": p["prompt"], "full": full, "part": p.get("part", ""),
            "bpm": p.get("bpm"), "key": p.get("key", ""), "seconds": round(len(a) / sr, 2) if p.get("kind") == "sample" else p["seconds"],
            "kind": p.get("kind", "loop"),
            "steps": p["steps"], "seed": seed, "created": time.time(),
            "negative": p.get("negative", ""), "guidance": p.get("guidance", 7.0),
        }
        (OUT / f"{name}.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
        names.append(name)
    return names


jobs = {}
order = []
q = queue.Queue()


def worker():
    while True:
        jid = q.get()
        job = jobs[jid]
        while not model["ready"] and not model["error"]:
            time.sleep(0.5)
        job["status"] = "running"
        job["started"] = time.time()
        try:
            if model["error"]:
                raise RuntimeError("모델 로딩 실패: " + model["error"])
            job["files"] = generate(job["params"])
            job["status"] = "done"
        except Exception as e:
            job["status"] = "error"
            job["error"] = str(e)
            print("[생성 오류]", e)
        finally:
            if jid in order:
                order.remove(jid)


# ---------------------------------------------------------------- 앱
app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
fails = {}


def client_ip(request: Request):
    return request.headers.get("cf-connecting-ip") or (request.client.host if request.client else "?")


@app.middleware("http")
async def guard(request: Request, call_next):
    p = request.url.path
    if request.method == "OPTIONS":
        return await call_next(request)
    if (p.startswith("/api/") and p != "/api/version") or p.startswith("/out/"):
        ip = client_ip(request)
        now = time.time()
        lst = [t for t in fails.get(ip, []) if now - t < 600]
        fails[ip] = lst
        if len(lst) >= 10:
            return JSONResponse({"detail": "too many attempts"}, status_code=429)
        k = request.headers.get("x-key") or request.query_params.get("k", "")
        if not secrets.compare_digest(k.encode(), KEY.encode()):
            lst.append(now)
            return JSONResponse({"detail": "unauthorized"}, status_code=401)
    return await call_next(request)


app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"https://quanrunhao\.github\.io|http://127\.0\.0\.1:\d+|http://localhost:\d+",
    allow_methods=["*"], allow_headers=["*"],
)


def is_local(request: Request):
    h = request.headers
    if any(x in h for x in ("cf-connecting-ip", "x-forwarded-for", "cf-ray")):
        return False
    return (request.client.host if request.client else "") in ("127.0.0.1", "::1")


@app.get("/api/version")
def version():
    return {"version": SERVER_VERSION}


@app.get("/api/status")
def status():
    waiting = sum(1 for j in order if jobs[j]["status"] in ("queued", "running"))
    return {"ready": model["ready"], "error": model["error"], "busy": waiting, "mock": MOCK}


class Gen(BaseModel):
    prompt: str
    bpm: Optional[int] = None
    key: str = ""
    seconds: float = 8
    count: int = 1
    steps: int = 100
    part: str = ""
    negative: str = "low quality, noise, distortion"
    guidance: float = 7.0
    kind: str = "loop"
    post: dict = {}


@app.post("/api/generate")
def api_generate(g: Gen):
    prompt = g.prompt.strip()[:300]
    if not prompt:
        raise HTTPException(400, "프롬프트를 입력하세요")
    params = {
        "prompt": prompt,
        "bpm": g.bpm if g.bpm and 40 <= g.bpm <= 240 else None,
        "key": g.key.strip()[:20],
        "seconds": round(min(max(g.seconds, 1.0), 47.0), 2),
        "count": min(max(g.count, 1), 4),
        "steps": min(max(g.steps, 20), 200),
        "part": g.part.strip()[:20],
        "negative": g.negative.strip()[:200],
        "kind": "sample" if g.kind == "sample" else "loop",
        "post": {k: bool(v) for k, v in (g.post or {}).items() if k in ("trim", "fade", "loop", "norm", "nomusic")},
        "guidance": round(min(max(g.guidance, 1.0), 15.0), 1),
    }
    jid = secrets.token_hex(6)
    jobs[jid] = {"id": jid, "status": "queued", "params": params, "created": time.time()}
    order.append(jid)
    q.put(jid)
    return {"id": jid}


@app.get("/api/jobs/{jid}")
def api_job(jid: str):
    j = jobs.get(jid)
    if not j:
        raise HTTPException(404, "없는 작업")
    ahead = 0
    for x in order:
        if x == jid:
            break
        ahead += 1
    return {"id": jid, "status": j["status"], "error": j.get("error"), "files": j.get("files", []),
            "ahead": ahead, "elapsed": (time.time() - j["started"]) if j.get("started") else 0}


NAME_RE = re.compile(r"^[0-9A-Za-z_\-]+$")


@app.get("/api/history")
def api_history():
    items = []
    for f in OUT.glob("*.json"):
        if f.name.startswith("_"):
            continue
        try:
            m = json.loads(f.read_text(encoding="utf-8"))
            if (OUT / f"{m['name']}.wav").exists():
                items.append(m)
        except Exception:
            pass
    items.sort(key=lambda m: m.get("created", 0), reverse=True)
    kept = [m for m in items if m.get("kept")]
    rest = [m for m in items if not m.get("kept")][:300]
    return {"items": sorted(kept + rest, key=lambda m: m.get("created", 0), reverse=True)}


# ---------------- 킵 / 믹서 모음집 / 프로젝트 / 업로드
io_lock = threading.Lock()


def read_json(path, default):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except Exception:
        return default


def write_json(path, data):
    Path(path).write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


class KeepBody(BaseModel):
    kept: bool = True


@app.post("/api/keep/{name}")
def api_keep(name: str, b: KeepBody):
    if not NAME_RE.match(name) or not (OUT / f"{name}.json").exists():
        raise HTTPException(404, "없는 항목")
    with io_lock:
        m = read_json(OUT / f"{name}.json", {})
        m["kept"] = bool(b.kept)
        write_json(OUT / f"{name}.json", m)
    return {"ok": True, "kept": m["kept"]}


MIX_FILE = OUT / "_mixes.json"


class MixBody(BaseModel):
    name: str = ""
    tracks: Optional[list] = None


@app.get("/api/mixes")
def api_mixes():
    return {"items": sorted(read_json(MIX_FILE, []), key=lambda x: x.get("created", 0), reverse=True)}


@app.post("/api/mixes")
def api_mix_new(b: MixBody):
    with io_lock:
        arr = read_json(MIX_FILE, [])
        mid = secrets.token_hex(5)
        arr.append({"id": mid, "name": (b.name.strip() or f"믹스 {len(arr) + 1}")[:60],
                    "tracks": (b.tracks or [])[:32], "created": time.time()})
        write_json(MIX_FILE, arr)
    return {"id": mid}


@app.put("/api/mixes/{mid}")
def api_mix_edit(mid: str, b: MixBody):
    with io_lock:
        arr = read_json(MIX_FILE, [])
        for m in arr:
            if m["id"] == mid:
                if b.name.strip():
                    m["name"] = b.name.strip()[:60]
                if b.tracks is not None:
                    m["tracks"] = b.tracks[:32]
                write_json(MIX_FILE, arr)
                return {"ok": True}
    raise HTTPException(404, "없는 믹스")


@app.delete("/api/mixes/{mid}")
def api_mix_del(mid: str):
    with io_lock:
        arr = [m for m in read_json(MIX_FILE, []) if m["id"] != mid]
        write_json(MIX_FILE, arr)
    return {"ok": True}


PROJ_DIR = OUT / "_projects"
PROJ_DIR.mkdir(exist_ok=True)


class ProjBody(BaseModel):
    name: str = ""
    data: dict = {}


@app.get("/api/projects")
def api_projects():
    items = []
    for f in PROJ_DIR.glob("*.json"):
        d = read_json(f, None)
        if d:
            items.append({"id": d["id"], "name": d.get("name", ""), "updated": d.get("updated", 0)})
    return {"items": sorted(items, key=lambda x: x["updated"], reverse=True)}


@app.post("/api/projects")
def api_proj_new(b: ProjBody):
    pid = secrets.token_hex(5)
    write_json(PROJ_DIR / f"{pid}.json", {"id": pid, "name": b.name.strip()[:60] or "새 프로젝트", "data": b.data, "updated": time.time()})
    return {"id": pid}


@app.get("/api/projects/{pid}")
def api_proj_get(pid: str):
    if not NAME_RE.match(pid) or not (PROJ_DIR / f"{pid}.json").exists():
        raise HTTPException(404, "없는 프로젝트")
    return read_json(PROJ_DIR / f"{pid}.json", {})


@app.put("/api/projects/{pid}")
def api_proj_put(pid: str, b: ProjBody):
    if not NAME_RE.match(pid) or not (PROJ_DIR / f"{pid}.json").exists():
        raise HTTPException(404, "없는 프로젝트")
    write_json(PROJ_DIR / f"{pid}.json", {"id": pid, "name": b.name.strip()[:60] or "새 프로젝트", "data": b.data, "updated": time.time()})
    return {"ok": True}


@app.delete("/api/projects/{pid}")
def api_proj_del(pid: str):
    if NAME_RE.match(pid):
        (PROJ_DIR / f"{pid}.json").unlink(missing_ok=True)
    return {"ok": True}


@app.post("/api/upload")
async def api_upload(request: Request, label: str = "", part: str = "", bpm: Optional[int] = None):
    """브라우저가 만든 wav(녹음, 믹스다운, 가져온 파일)를 라이브러리에 저장."""
    data = await request.body()
    if len(data) > 80 * 1024 * 1024:
        raise HTTPException(413, "파일이 너무 큽니다(80MB 제한)")
    if data[:4] != b"RIFF":
        raise HTTPException(400, "wav 형식이 아닙니다")
    import soundfile as sf
    try:
        seconds = round(float(sf.info(io.BytesIO(data)).duration), 2)
    except Exception:
        raise HTTPException(400, "wav를 읽을 수 없습니다")
    name = f"{time.strftime('%Y%m%d_%H%M%S')}_up{secrets.token_hex(2)}"
    (OUT / f"{name}.wav").write_bytes(data)
    meta = {"name": name, "prompt": (label.strip() or "가져온 소리")[:120], "full": "", "part": part.strip()[:20] or "Import",
            "bpm": bpm if bpm and 40 <= bpm <= 240 else None, "key": "", "seconds": seconds, "steps": 0, "seed": 0,
            "created": time.time(), "negative": "", "guidance": 0, "imported": True}
    write_json(OUT / f"{name}.json", meta)
    return meta


# ---------------------------------------------------------------- 곡 분리 (Demucs, 별도 venv)
SEP_VENV = BASE / "demucs_venv"
SEP_PY = SEP_VENV / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
SEP_HELPER = BASE / "_sep_run.py"
SEP_SCRIPT = r"""
import sys, numpy as np, soundfile as sf, torch
from demucs.pretrained import get_model
from demucs.apply import apply_model
src, outdir, model = sys.argv[1:4]
m = get_model(model); m.eval()
dev = "cuda" if torch.cuda.is_available() else "cpu"
m.to(dev)
x, sr = sf.read(src, dtype="float32", always_2d=True)
if x.shape[1] == 1: x = np.repeat(x, 2, 1)
x = x[:, :2]
wav = torch.from_numpy(np.ascontiguousarray(x.T))
if sr != m.samplerate:
    import torchaudio
    wav = torchaudio.functional.resample(wav, sr, m.samplerate)
ref = wav.mean(0); mu, sd = ref.mean(), ref.std() + 1e-8
wav = (wav - mu) / sd
out = apply_model(m, wav[None], device=dev, split=True, overlap=0.25, progress=False)[0]
out = out * sd + mu
for n, s in zip(m.sources, out):
    sf.write(f"{outdir}/{n}.wav", s.cpu().numpy().T, m.samplerate, subtype="PCM_16")
print("OK")
"""
sepjobs = {}
sep_lock = threading.Lock()
SEP_PARTS = {"beat": "Beat", "drums": "Drums", "bass": "Bass", "melody": "Melody", "vocals": "Vocals"}
SEP_KO = {"beat": "비트", "drums": "드럼", "bass": "베이스", "melody": "멜로디", "vocals": "보컬"}


def ensure_sep_env(job):
    if SEP_PY.exists() and (SEP_VENV / ".ok").exists():
        return
    job["msg"] = "분리 도구 설치 중 (처음 한 번, 5~10분)…"
    if not SEP_PY.exists():
        subprocess.run([sys.executable, "-m", "venv", str(SEP_VENV)], check=True)
    py = str(SEP_PY)
    log = BASE / "install.log"
    for args in (["torch==2.6.0", "torchaudio==2.6.0", "--index-url", "https://download.pytorch.org/whl/cu124"],
                 ["soundfile", "julius", "openunmix", "dora-search", "einops", "pyyaml", "tqdm", "huggingface_hub"],
                 ["demucs==4.0.1", "--no-deps"]):   # lameenc(컴파일 필요)를 피하려고 의존성은 위에서 따로 설치
        r = subprocess.run([py, "-m", "pip", "install", "--disable-pip-version-check"] + args, capture_output=True, text=True)
        with open(log, "a", encoding="utf-8") as f:
            f.write("$ pip install " + " ".join(args) + "\n" + (r.stdout or "") + (r.stderr or "") + "\n")
        if r.returncode:
            tail = [l for l in ((r.stderr or "") + "\n" + (r.stdout or "")).splitlines() if l.strip()][-6:]
            raise RuntimeError("설치 실패 (" + args[0] + "): " + " | ".join(tail)[-500:])
    (SEP_VENV / ".ok").write_text("1")


def mock_separate(src, d):
    import numpy as np
    import soundfile as sf
    x, sr = sf.read(src, dtype="float32", always_2d=True)
    f = np.fft.rfft(x, axis=0)
    cut = int(len(f) * 300 / (sr / 2))
    lo, hi = f.copy(), f.copy()
    lo[cut:] = 0
    hi[:cut] = 0
    lo, hi = np.fft.irfft(lo, len(x), axis=0), np.fft.irfft(hi, len(x), axis=0)
    for n, s in (("drums", hi * 0.5), ("bass", lo), ("other", hi * 0.5), ("vocals", hi * 0.1)):
        sf.write(str(d / f"{n}.wav"), s, sr, subtype="PCM_16")


def run_sep(jid):
    import numpy as np
    import soundfile as sf
    import tempfile
    job = sepjobs[jid]
    with sep_lock:
        job["status"] = "running"
        job["started"] = time.time()
        try:
            src = OUT / f"{job['src']}.wav"
            srcmeta = json.loads((OUT / f"{job['src']}.json").read_text(encoding="utf-8")) if (OUT / f"{job['src']}.json").exists() else {}
            with tempfile.TemporaryDirectory() as td:
                td = Path(td)
                if MOCK:
                    job["msg"] = "분리 중 (목 모드)…"
                    mock_separate(src, td)
                else:
                    ensure_sep_env(job)
                    SEP_HELPER.write_text(SEP_SCRIPT, encoding="utf-8")
                    job["msg"] = "분리 중… (곡 길이에 따라 1~3분)"
                    r = subprocess.run([str(SEP_PY), str(SEP_HELPER), str(src), str(td), "htdemucs_ft"], capture_output=True, text=True)
                    if r.returncode or "OK" not in r.stdout:
                        raise RuntimeError("분리 실패: " + (r.stderr or r.stdout)[-300:])
                stems = {}
                for n in ("drums", "bass", "other", "vocals"):
                    a, sr = sf.read(str(td / f"{n}.wav"), dtype="float32", always_2d=True)
                    stems[n] = a
                mix = {"drums": stems["drums"], "bass": stems["bass"], "melody": stems["other"], "vocals": stems["vocals"]}
                n_ = min(len(v) for v in stems.values())
                mix["beat"] = stems["drums"][:n_] + stems["bass"][:n_]
                base_label = (srcmeta.get("prompt") or "곡")[:60]
                done = []
                stamp = time.strftime("%Y%m%d_%H%M%S")
                for key in job["parts"]:
                    a = np.clip(mix[key], -1.0, 1.0)
                    name = f"{stamp}_sep{secrets.token_hex(2)}_{key}"
                    sf.write(str(OUT / f"{name}.wav"), a, sr, subtype="PCM_16")
                    write_json(OUT / f"{name}.json", {
                        "name": name, "prompt": f"{base_label} · {SEP_KO[key]}", "full": "", "part": SEP_PARTS[key],
                        "bpm": srcmeta.get("bpm"), "key": srcmeta.get("key", ""), "seconds": round(len(a) / sr, 2),
                        "steps": 0, "seed": 0, "created": time.time(), "negative": "", "guidance": 0, "imported": True})
                    done.append(name)
                job["files"] = done
            job["status"] = "done"
        except Exception as e:
            job["status"] = "error"
            job["error"] = str(e)
            print("[분리 오류]", e)


class SepReq(BaseModel):
    parts: list = ["beat", "melody"]


@app.post("/api/separate/{name}")
def api_separate(name: str, b: SepReq):
    if not NAME_RE.match(name) or not (OUT / f"{name}.wav").exists():
        raise HTTPException(404, "없는 소리")
    parts = [p for p in b.parts if p in SEP_PARTS] or ["beat", "melody"]
    jid = secrets.token_hex(4)
    sepjobs[jid] = {"status": "queued", "src": name, "parts": parts, "msg": "대기 중…", "files": []}
    threading.Thread(target=run_sep, args=(jid,), daemon=True).start()
    return {"id": jid}


@app.get("/api/sep/{jid}")
def api_sep(jid: str):
    j = sepjobs.get(jid)
    if not j:
        raise HTTPException(404, "없는 작업")
    return {"status": j["status"], "msg": j.get("msg", ""), "error": j.get("error"), "files": j.get("files", []),
            "elapsed": (time.time() - j["started"]) if j.get("started") else 0}


# ---------------------------------------------------------------- 음질 개선 (Apollo / AudioSR, 분리 도구와 같은 venv)
APOLLO_DIR = BASE / "_apollo"
APOLLO_ZIP = "https://codeload.github.com/JusperLee/Apollo/zip/refs/heads/main"
ENH_APOLLO = BASE / "_enh_apollo.py"
ENH_ASR = BASE / "_enh_audiosr.py"
APOLLO_SCRIPT = r"""
import sys, numpy as np, soundfile as sf, torch, tempfile, os
repo, src, dst = sys.argv[1:4]
sys.path.insert(0, repo)
import inference as I
x, sr = sf.read(src, dtype="float32", always_2d=True)
if x.shape[1] == 1: x = np.repeat(x, 2, 1)
x = x[:, :2]
tmp = None
if sr != 44100:
    import torchaudio
    y = torchaudio.functional.resample(torch.from_numpy(np.ascontiguousarray(x.T)), sr, 44100).numpy().T
    tmp = tempfile.mktemp(suffix=".wav"); sf.write(tmp, y, 44100, subtype="FLOAT"); src = tmp
I.run_inference(src, dst, I.OFFICIAL_CHECKPOINT, "auto", chunk_seconds=10, overlap_seconds=1.0, chunk_batch_size=1, chunk_pad_seconds=1.0)
if tmp: os.unlink(tmp)
print("OK")
"""
ASR_SCRIPT = r"""
import sys, os, tempfile, numpy as np, soundfile as sf, torch
_tl = torch.load
def _load(*a, **k):
    k.setdefault("weights_only", False)
    return _tl(*a, **k)
torch.load = _load
from audiosr import build_model, super_resolution
src, dst = sys.argv[1:3]
x, sr = sf.read(src, dtype="float32", always_2d=True)
mono = x.mean(1)
model = build_model(model_name="basic", device="auto")
OUT = 48000
CH = int(10.24 * sr); OV = int(0.25 * sr)
starts = [0]
while starts[-1] + CH < len(mono):
    starts.append(starts[-1] + CH - OV)
total = int(round(len(mono) / sr * OUT))
acc = np.zeros(total + OUT); wsum = np.zeros(total + OUT)
ovo = int(0.25 * OUT)
for i, s in enumerate(starts):
    seg = mono[s:s + CH]
    tmp = tempfile.mktemp(suffix=".wav"); sf.write(tmp, seg, sr, subtype="FLOAT")
    w = super_resolution(model, tmp, seed=42, ddim_steps=50, guidance_scale=3.5, latent_t_per_second=12.8)
    os.unlink(tmp)
    w = np.asarray(w).reshape(-1)[: int(round(len(seg) / sr * OUT))]
    wt = np.ones(len(w))
    if i > 0: wt[:ovo] = np.linspace(0, 1, min(ovo, len(w)))[: len(wt[:ovo])]
    if i < len(starts) - 1: wt[-ovo:] = np.linspace(1, 0, min(ovo, len(w)))[: len(wt[-ovo:])]
    o = int(round(s / sr * OUT))
    acc[o:o + len(w)] += w * wt; wsum[o:o + len(w)] += wt
    print("chunk", i + 1, "/", len(starts), flush=True)
out = acc[:total] / np.maximum(wsum[:total], 1e-6)
sf.write(dst, np.stack([out, out], 1).astype("float32"), OUT, subtype="FLOAT")
print("OK")
"""


def ensure_apollo(job):
    mark = SEP_VENV / ".apollo_ok"
    if mark.exists() and APOLLO_DIR.exists():
        return
    ensure_sep_env(job)
    job["msg"] = "Apollo 설치 중 (처음 한 번)…"
    py = str(SEP_PY)
    r = subprocess.run([py, "-m", "pip", "install", "-q", "huggingface_hub", "soundfile"], capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError("Apollo 설치 실패: " + (r.stderr or r.stdout)[-300:])
    if not APOLLO_DIR.exists():
        import zipfile
        zp = BASE / "_apollo.zip"
        req = urllib.request.Request(APOLLO_ZIP, headers={"User-Agent": "looplab"})
        with urllib.request.urlopen(req, timeout=120) as r_, open(zp, "wb") as f:
            f.write(r_.read())
        with zipfile.ZipFile(zp) as z:
            z.extractall(BASE / "_apollo_tmp")
        sub = next((BASE / "_apollo_tmp").iterdir())
        sub.rename(APOLLO_DIR)
        (BASE / "_apollo_tmp").rmdir()
        zp.unlink(missing_ok=True)
    mark.write_text("1")


TORCH_PIN = ["torch==2.6.0", "torchaudio==2.6.0", "torchvision==0.21.0", "--index-url", "https://download.pytorch.org/whl/cu124"]


def pip_run(args, what):
    r = subprocess.run([str(SEP_PY), "-m", "pip", "install", "--disable-pip-version-check"] + args, capture_output=True, text=True)
    with open(BASE / "install.log", "a", encoding="utf-8") as f:
        f.write("$ pip install " + " ".join(args) + "\n" + (r.stdout or "") + (r.stderr or "") + "\n")
    if r.returncode:
        tail = [l for l in ((r.stderr or "") + "\n" + (r.stdout or "")).splitlines() if l.strip()][-6:]
        raise RuntimeError(what + " 설치 실패: " + " | ".join(tail)[-500:])


def ensure_audiosr(job):
    mark = SEP_VENV / ".audiosr_ok"
    fixed = SEP_VENV / ".torch260"
    extra = SEP_VENV / ".asr_extra"
    if mark.exists() and fixed.exists() and extra.exists():
        return
    ensure_sep_env(job)
    job["msg"] = "AudioSR 설치 중 (처음 한 번, 몇 분)…"
    if not mark.exists():
        pip_run(["audiosr", "--no-deps"], "AudioSR")
        pip_run(["scipy", "librosa<0.11", "soundfile", "tqdm", "pyyaml", "einops", "chardet", "pandas", "unidecode",
                 "phonemizer", "torchlibrosa", "transformers>=4.46,<4.50", "huggingface_hub", "progressbar", "ftfy", "timm",
                 "regex", "requests", "pillow"], "AudioSR 부품")
    pip_run(["matplotlib", "scikit-learn", "deepdiff", "pillow"], "AudioSR 추가 부품")
    extra.write_text("1")
    if fixed.exists():
        return
    # PyPI의 torch/torchvision이 CUDA 빌드를 덮어쓰면 torchaudio와 버전이 어긋난다 → 세 개를 같은 버전으로 고정
    job["msg"] = "torch 버전 맞추는 중…"
    pip_run(TORCH_PIN, "torch")
    fixed.write_text("1")
    mark.write_text("1")


ENH_LABEL = {"apollo": "Apollo", "audiosr": "AudioSR"}
enhjobs = {}


def run_enh(jid):
    import numpy as np
    import soundfile as sf
    import tempfile
    job = enhjobs[jid]
    with sep_lock:
        job["status"] = "running"
        job["started"] = time.time()
        try:
            src = OUT / f"{job['src']}.wav"
            mf = OUT / f"{job['src']}.json"
            srcmeta = json.loads(mf.read_text(encoding="utf-8")) if mf.exists() else {}
            x, sr0 = sf.read(str(src), dtype="float32", always_2d=True)
            pk_in = float(np.abs(x).max()) or 1.0
            done = []
            for mdl in job["models"]:
                with tempfile.TemporaryDirectory() as td:
                    dst = Path(td) / "out.wav"
                    if MOCK:
                        job["msg"] = f"{ENH_LABEL[mdl]} 처리 중 (목 모드)…"
                        sf.write(str(dst), x * 0.9, sr0, subtype="FLOAT")
                    elif mdl == "apollo":
                        ensure_apollo(job)
                        ENH_APOLLO.write_text(APOLLO_SCRIPT, encoding="utf-8")
                        job["msg"] = "Apollo 처리 중…"
                        r = subprocess.run([str(SEP_PY), str(ENH_APOLLO), str(APOLLO_DIR), str(src), str(dst)], capture_output=True, text=True)
                        if r.returncode or "OK" not in r.stdout:
                            raise RuntimeError("Apollo 실패: " + (r.stderr or r.stdout)[-400:])
                    else:
                        ensure_audiosr(job)
                        ENH_ASR.write_text(ASR_SCRIPT, encoding="utf-8")
                        job["msg"] = "AudioSR 처리 중… (느려요, 10초당 약 20~40초)"
                        r = subprocess.run([str(SEP_PY), str(ENH_ASR), str(src), str(dst)], capture_output=True, text=True)
                        if r.returncode or "OK" not in r.stdout:
                            raise RuntimeError("AudioSR 실패: " + (r.stderr or r.stdout)[-400:])
                    a, sr = sf.read(str(dst), dtype="float32", always_2d=True)
                pk = float(np.abs(a).max()) or 1.0
                a = np.clip(a * (min(pk_in, 0.95) / pk), -1.0, 1.0)
                name = f"{time.strftime('%Y%m%d_%H%M%S')}_enh{secrets.token_hex(2)}_{mdl}"
                sf.write(str(OUT / f"{name}.wav"), a, sr, subtype="PCM_16")
                label = (srcmeta.get("prompt") or "소리")[:60]
                write_json(OUT / f"{name}.json", {
                    "name": name, "prompt": f"{label} · ✨{ENH_LABEL[mdl]}", "full": "", "part": ENH_LABEL[mdl],
                    "bpm": srcmeta.get("bpm"), "key": srcmeta.get("key", ""), "seconds": round(len(a) / sr, 2),
                    "steps": 0, "seed": 0, "created": time.time(), "negative": "", "guidance": 0, "imported": True})
                done.append(name)
            job["files"] = done
            job["status"] = "done"
        except Exception as e:
            job["status"] = "error"
            job["error"] = str(e)
            print("[음질개선 오류]", e)


class EnhReq(BaseModel):
    models: list = ["apollo"]


@app.post("/api/enhance/{name}")
def api_enhance(name: str, b: EnhReq):
    if not NAME_RE.match(name) or not (OUT / f"{name}.wav").exists():
        raise HTTPException(404, "없는 소리")
    models = [m for m in b.models if m in ENH_LABEL] or ["apollo"]
    jid = secrets.token_hex(4)
    enhjobs[jid] = {"status": "queued", "src": name, "models": models, "msg": "대기 중…", "files": []}
    threading.Thread(target=run_enh, args=(jid,), daemon=True).start()
    return {"id": jid}


@app.get("/api/enh/{jid}")
def api_enh(jid: str):
    j = enhjobs.get(jid)
    if not j:
        raise HTTPException(404, "없는 작업")
    return {"status": j["status"], "msg": j.get("msg", ""), "error": j.get("error"), "files": j.get("files", []),
            "elapsed": (time.time() - j["started"]) if j.get("started") else 0}


@app.delete("/api/history/{name}")
def api_delete(name: str):
    if not NAME_RE.match(name):
        raise HTTPException(400, "잘못된 이름")
    for ext in ("wav", "json"):
        (OUT / f"{name}.{ext}").unlink(missing_ok=True)
    return {"ok": True}


@app.get("/out/{name}.wav")
def out_file(name: str):
    if not NAME_RE.match(name) or not (OUT / f"{name}.wav").exists():
        raise HTTPException(404, "없는 파일")
    return FileResponse(OUT / f"{name}.wav", media_type="audio/wav", filename=f"{name}.wav",
                        content_disposition_type="inline")


# ---- PC에서만 열리는 공유 페이지 (QR)
@app.get("/share", response_class=HTMLResponse)
def share(request: Request):
    if not is_local(request):
        raise HTTPException(404, "not found")
    if not tunnel_url:
        body = "<p>외부 주소를 만드는 중입니다…</p><meta http-equiv='refresh' content='3'>"
    else:
        pub = "<p style='color:#20e3b2'>고정 주소가 자동 갱신되었습니다.</p>" if published else \
              "<p style='color:#ffd166'>고정 주소 자동 갱신이 꺼져 있습니다(gh_token.txt 없음). 아래 임시 주소로만 접속됩니다.</p>"
        body = (f"<p>휴대폰 카메라로 QR을 찍으면 바로 로그인됩니다.</p><img src='/share/qr.png' width=260>"
                f"<p>고정 주소: <b>{PAGES_URL}</b></p><p>임시 주소: <b>{tunnel_url}</b></p>"
                f"<p>접속 키: <b style='font-size:28px;letter-spacing:3px'>{KEY}</b></p>{pub}"
                f"<p style='color:#8b95b0'>홈 화면에 추가한 앱에서는 키를 한 번 직접 입력해야 합니다.</p>")
    return HTMLResponse(f"<meta charset=utf-8><body style='font-family:sans-serif;background:#0b0d14;color:#e8ecf7;"
                        f"text-align:center;padding:30px'><h2>{APP_NAME}</h2>{body}")


@app.get("/share/qr.png")
def share_qr(request: Request):
    if not is_local(request) or not tunnel_url:
        raise HTTPException(404, "not found")
    import qrcode
    img = qrcode.make(f"{PAGES_URL}?k={KEY}" if published else f"{tunnel_url}/?k={KEY}")
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return Response(buf.getvalue(), media_type="image/png")


# ---------------------------------------------------------------- GitHub 연동
def sync_web():
    """GitHub에 올라간 최신 화면 파일을 받아 web/ 에 저장 (실패하면 기존 파일 사용)."""
    if os.environ.get("NO_SYNC") == "1":
        return
    ok = 0
    for f in WEB_FILES:
        try:
            req = urllib.request.Request(GH_RAW + f + f"?t={int(time.time())}", headers={"User-Agent": "looplab"})
            data = urllib.request.urlopen(req, timeout=20).read()
            (WEB / f).write_bytes(data)
            ok += 1
        except Exception as e:
            print(f"[동기화] {f} 실패: {e}")
    print(f"[동기화] 화면 파일 {ok}/{len(WEB_FILES)}개 최신화")


def publish_endpoint(url):
    """현재 외부 주소를 GitHub(endpoint 브랜치)에 기록 -> 고정 주소 페이지가 이걸 읽고 찾아옴."""
    global published
    tf = BASE / "gh_token.txt"
    if not tf.exists() or not tf.read_text(encoding="utf-8").strip():
        print("[게시] gh_token.txt 가 없어 고정 주소 자동 갱신을 건너뜁니다.")
        return
    tok = tf.read_text(encoding="utf-8").strip()
    api = os.environ.get("GH_API", "https://api.github.com") + f"/repos/{GH_REPO}/contents/{EP_PATH}"
    hdr = {"Authorization": f"Bearer {tok}", "Accept": "application/vnd.github+json",
           "User-Agent": "looplab", "X-GitHub-Api-Version": "2022-11-28"}
    try:
        sha = None
        try:
            r = urllib.request.urlopen(urllib.request.Request(f"{api}?ref={EP_BRANCH}", headers=hdr), timeout=20)
            sha = json.loads(r.read())["sha"]
        except urllib.error.HTTPError as e:
            if e.code != 404:
                raise
        body = {"message": "endpoint", "branch": EP_BRANCH,
                "content": base64.b64encode(json.dumps({"url": url, "ts": int(time.time())}).encode()).decode()}
        if sha:
            body["sha"] = sha
        req = urllib.request.Request(api, data=json.dumps(body).encode(), headers={**hdr, "Content-Type": "application/json"}, method="PUT")
        urllib.request.urlopen(req, timeout=20).read()
        published = True
        print("[게시] 고정 주소 페이지에 현재 접속 주소를 기록했습니다.")
    except Exception as e:
        print("[게시] 실패:", e, "(토큰 권한/저장소 이름을 확인하세요)")


# ---------------------------------------------------------------- 터널 (외부 주소)
def start_tunnel():
    global tunnel_url
    exe = BASE / "cloudflared.exe"
    try:
        if not exe.exists():
            import urllib.request
            print("[터널] cloudflared 다운로드 중...")
            urllib.request.urlretrieve(
                "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe",
                str(exe))
        proc = subprocess.Popen(
            [str(exe), "tunnel", "--url", f"http://127.0.0.1:{PORT}", "--no-autoupdate"],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="ignore")
        for line in proc.stdout:
            m = re.search(r"https://[a-z0-9-]+\.trycloudflare\.com", line)
            if m and not tunnel_url:
                tunnel_url = m.group(0)
                print("\n" + "=" * 60)
                publish_endpoint(tunnel_url)
                print("  고정 주소 :", PAGES_URL)
                print("  임시 주소 :", tunnel_url)
                print("  접속 키   :", KEY)
                print("  (PC 브라우저에 QR 페이지를 엽니다)")
                print("=" * 60 + "\n")
                webbrowser.open(f"http://127.0.0.1:{PORT}/share")
    except Exception as e:
        print("[터널] 실패:", e)


if __name__ == "__main__":
    sync_web()
    if not (WEB / "index.html").exists():
        raise SystemExit("화면 파일(web/index.html)이 없습니다. 인터넷 연결을 확인하고 다시 실행하세요.")
    app.mount("/", StaticFiles(directory=str(WEB), html=True), name="web")
    threading.Thread(target=load_model, daemon=True).start()
    threading.Thread(target=worker, daemon=True).start()
    if not NO_TUNNEL:
        threading.Thread(target=start_tunnel, daemon=True).start()
    print(f"\n{APP_NAME}  ·  PC 주소: http://127.0.0.1:{PORT}  ·  접속 키: {KEY}\n")
    uvicorn.run(app, host="127.0.0.1", port=PORT, log_level="warning")
