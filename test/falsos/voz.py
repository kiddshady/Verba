"""Una voz de mentira: medio segundo de tono por tramo. Un texto con «falla» da error."""
import base64, json, math, struct, sys, time
sys.stdin.reconfigure(encoding="utf-8")
def d(o): sys.stdout.write(json.dumps(o) + "\n"); sys.stdout.flush()
print("un aviso suelto de una librería")
d({"ev": "cargando"}); time.sleep(.2); d({"ev": "listo", "gpu": "Placa de prueba"})
pcm = b"".join(struct.pack("<h", int(6000 * math.sin(i / 9))) for i in range(12000))
for l in sys.stdin:
    op = json.loads(l); time.sleep(.6 if "lento" in op["texto"] else .02)
    if "falla" in op["texto"]: d({"ev": "error", "id": op["id"], "msg": "se rompió"}); continue
    d({"ev": "audio", "id": op["id"], "pcm": base64.b64encode(pcm).decode(), "dur": .5, "raro": "raro" in op["texto"]})
