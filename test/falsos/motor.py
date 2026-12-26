"""Un Whisper de mentira: contesta como motor/verba_motor.py sin cargar nada.
El nombre del audio dice qué hace: «largo» tarda, «falla» da error, «muere» se cae."""
import json, os, sys, time
sys.stdout.reconfigure(encoding="utf-8")
def d(o): sys.stdout.write(json.dumps(o) + "\n"); sys.stdout.flush()
d({"ev": "arranco"}); d({"ev": "listo", "gpu": "Placa de prueba"})
for l in sys.stdin:
    op = json.loads(l); i = op["id"]; n = os.path.basename(op["audio"])
    d({"ev": "audio", "id": i, "dur": 10, "picos": [1, 2, 3]})
    if "muere" in n: sys.stderr.write("CUDA out of memory\n"); sys.exit(3)
    if "falla" in n: d({"ev": "error", "id": i, "msg": "no se pudo"}); continue
    for k in range(200 if "largo" in n else 2):
        d({"ev": "progreso", "id": i, "p": k / 200}); time.sleep(0.05)
    d({"ev": "hecho", "id": i, "dur": 10, "tardo": .1, "modelo": "falso", "dispositivo": "cuda",
       "segs": [{"s": 0, "e": 5, "t": "Texto nuevo. " + op["prompt"], "lp": -.1, "ns": 0, "cr": 1, "vz": 40}]})
